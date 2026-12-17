-- ============================================================================
-- ARS Computers — Phase 15 Corrective Migration: Fix record_order_payment
-- Migration: 20261217000003_fix_record_order_payment_schema.sql
-- ============================================================================
-- Fixes defects introduced in 20261217000001_phase3a_order_audit_and_rpc_hardening.sql:
--   1. Restores correct public.order_payments column mapping (received_by,
--      received_by_name, received_by_employee_code, received_at) instead of
--      non-existent recorded_by.
--   2. Uses valid payment_status 'partial' instead of 'partially_paid' to
--      satisfy chk_orders_payment_status_consistency.
--   3. Preserves positive-amount, overpayment, and payment_method validation
--      alongside the binned/removed/cancelled order guards.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.record_order_payment(
  p_order_id UUID,
  p_amount_received NUMERIC,
  p_payment_method TEXT,
  p_transaction_reference TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID;
  v_actor_role TEXT;
  v_actor_name TEXT;
  v_actor_email TEXT;
  v_actor_code TEXT;
  v_order RECORD;
  v_clean_method TEXT;
  v_new_paid NUMERIC(12, 2);
  v_remaining NUMERIC(12, 2);
  v_new_status TEXT;
  v_payment_id UUID;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- 1. Validate caller authentication
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify active staff identity and role
  SELECT au.role, au.full_name, au.employee_code, u.email
  INTO v_actor_role, v_actor_name, v_actor_code, v_actor_email
  FROM public.admin_users au
  JOIN auth.users u ON u.id = au.id
  WHERE au.id = v_actor_id AND au.is_active = true;

  IF NOT FOUND OR v_actor_role NOT IN ('superadmin', 'admin', 'technical', 'engineer', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Active staff privileges required to record payments.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 3. Lock and retrieve order
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Validation error: Order % does not exist.', p_order_id
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment on a cancelled order.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
    RAISE EXCEPTION 'Cannot record payment on a binned or removed order.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 4. Validate amount received
  IF p_amount_received IS NULL OR p_amount_received <= 0 THEN
    RAISE EXCEPTION 'Validation error: Payment amount must be greater than zero.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 5. Calculate remaining balance and prevent overpayment
  v_remaining := v_order.total_amount - COALESCE(v_order.paid_amount, 0);
  IF p_amount_received > v_remaining THEN
    RAISE EXCEPTION 'Validation error: Payment amount exceeds remaining balance due.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 6. Clean and validate payment method
  v_clean_method := pg_catalog.btrim(pg_catalog.lower(COALESCE(p_payment_method, 'cash')));
  IF v_clean_method NOT IN ('cash', 'upi', 'bank_transfer', 'card', 'cheque', 'other') THEN
    RAISE EXCEPTION 'Validation error: Invalid payment method "%".', p_payment_method
      USING ERRCODE = 'check_violation';
  END IF;

  -- 7. Compute new paid amount and status ('partial' satisfies chk_orders_payment_status_consistency)
  v_new_paid := COALESCE(v_order.paid_amount, 0) + p_amount_received;
  IF v_new_paid >= v_order.total_amount THEN
    v_new_status := 'paid';
  ELSE
    v_new_status := 'partial';
  END IF;

  -- 8. Insert immutable payment transaction
  INSERT INTO public.order_payments (
    order_id,
    amount_received,
    payment_method,
    transaction_reference,
    remarks,
    received_by,
    received_by_name,
    received_by_employee_code,
    received_at,
    created_at
  ) VALUES (
    p_order_id,
    p_amount_received,
    v_clean_method,
    pg_catalog.btrim(p_transaction_reference),
    pg_catalog.btrim(p_remarks),
    v_actor_id,
    COALESCE(v_actor_name, v_actor_email),
    v_actor_code,
    v_now,
    v_now
  )
  RETURNING id INTO v_payment_id;

  -- 9. Update order paid_amount and payment_status
  UPDATE public.orders
  SET
    paid_amount = v_new_paid,
    payment_status = v_new_status,
    updated_at = v_now
  WHERE id = p_order_id;

  -- 10. Record order activity entry
  INSERT INTO public.order_activities (
    order_id,
    actor_id,
    actor_email,
    actor_role,
    activity_type,
    content,
    metadata,
    created_at
  ) VALUES (
    p_order_id,
    v_actor_id,
    v_actor_email,
    v_actor_role,
    'ORDER_PAYMENT_RECORDED',
    'Payment of ₹' || p_amount_received::text || ' received via ' || pg_catalog.upper(v_clean_method),
    pg_catalog.jsonb_build_object(
      'payment_id', v_payment_id,
      'amount_received', p_amount_received,
      'payment_method', v_clean_method,
      'transaction_reference', p_transaction_reference,
      'new_paid_amount', v_new_paid,
      'new_balance', (v_order.total_amount - v_new_paid),
      'payment_status', v_new_status
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'payment_id', v_payment_id,
    'amount_received', p_amount_received,
    'total_amount', v_order.total_amount,
    'paid_amount', v_new_paid,
    'balance_due', (v_order.total_amount - v_new_paid),
    'payment_status', v_new_status,
    'payment_method', v_clean_method
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment(UUID, NUMERIC, TEXT, TEXT, TEXT) TO authenticated, service_role;
