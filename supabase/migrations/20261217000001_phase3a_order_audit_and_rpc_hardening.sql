-- ============================================================================
-- ARS Computers — Phase 3A Forward-Only Migration: Order & Audit Hardening
-- Migration: 20261217000001_phase3a_order_audit_and_rpc_hardening.sql
-- ============================================================================
-- Covers:
--   F-09: Drop obsolete 6-argument public.create_sales_order overload so only
--         the 13-argument role-restricted & cost-snapshotting overload exists.
--   F-14: 1. Revoke PUBLIC and anon EXECUTE grants on order-bin RPCs.
--         2. Prevent record_order_payment on binned or removed orders.
--         3. Add immutable-history triggers on order_activities and
--            enquiry_tracking_history to block UPDATE and DELETE.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. F-09: Drop legacy 6-argument create_sales_order overload
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_sales_order(
  text, text, jsonb, numeric, text, text
);

-- ----------------------------------------------------------------------------
-- 2. F-14a: Enforce least-privilege EXECUTE grants on order-bin RPCs
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.request_order_deletion(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_order_deletion(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.review_order_deletion(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_order_deletion(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.remove_current_month_order(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_current_month_order(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.restore_order_from_bin(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_order_from_bin(uuid, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. F-14b: Block record_order_payment on cancelled, binned, or removed orders
-- ----------------------------------------------------------------------------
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
  v_order RECORD;
  v_new_paid NUMERIC(12, 2);
  v_new_status TEXT;
  v_payment_id UUID;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT au.role, au.full_name, u.email
  INTO v_actor_role, v_actor_name, v_actor_email
  FROM public.admin_users au
  JOIN auth.users u ON u.id = au.id
  WHERE au.id = v_actor_id AND au.is_active = true;

  IF NOT FOUND OR v_actor_role NOT IN ('superadmin', 'admin', 'technical', 'engineer', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Active staff privileges required to record payments.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.' USING ERRCODE = 'no_data_found';
  END IF;

  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment on a cancelled order.' USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
    RAISE EXCEPTION 'Cannot record payment on a binned or removed order.' USING ERRCODE = 'check_violation';
  END IF;

  v_new_paid := COALESCE(v_order.paid_amount, 0) + p_amount_received;
  IF v_new_paid >= v_order.total_amount THEN
    v_new_status := 'paid';
  ELSE
    v_new_status := 'partially_paid';
  END IF;

  UPDATE public.orders
  SET paid_amount = v_new_paid, payment_status = v_new_status, updated_at = v_now
  WHERE id = p_order_id;

  INSERT INTO public.order_payments (
    order_id, amount_received, payment_method, transaction_reference, remarks, recorded_by, created_at
  ) VALUES (
    p_order_id, p_amount_received, p_payment_method, p_transaction_reference, p_remarks, v_actor_id, v_now
  ) RETURNING id INTO v_payment_id;

  INSERT INTO public.order_activities (
    order_id, actor_id, actor_email, actor_role, activity_type, content, created_at
  ) VALUES (
    p_order_id, v_actor_id, v_actor_email, v_actor_role, 'PAYMENT_RECORDED',
    'Payment of Rs ' || p_amount_received || ' recorded via ' || p_payment_method, v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'payment_id', v_payment_id,
    'paid_amount', v_new_paid,
    'payment_status', v_new_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_order_payment(uuid, numeric, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment(uuid, numeric, text, text, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. F-14c: Immutable audit-history triggers (append-only enforcement)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_audit_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'Audit history table "%" is append-only and cannot be modified or deleted.', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_order_activities_immutable ON public.order_activities;
CREATE TRIGGER trg_order_activities_immutable
  BEFORE UPDATE OR DELETE ON public.order_activities
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_history_mutation();

DROP TRIGGER IF EXISTS trg_enquiry_tracking_history_immutable ON public.enquiry_tracking_history;
CREATE TRIGGER trg_enquiry_tracking_history_immutable
  BEFORE UPDATE OR DELETE ON public.enquiry_tracking_history
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_history_mutation();
