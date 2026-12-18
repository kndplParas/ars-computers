-- ============================================================================
-- ARS Computers — Phase 29: Ledger-Safe Payment Adjustments & Reversals
-- Migration: 20261217000004_ledger_safe_payment_adjustments.sql
-- ============================================================================
-- 1. Widens order_activities_activity_type_check additively to include
--    ORDER_PAYMENT_ADJUSTED.
-- 2. Creates append-only public.order_payment_adjustments with immutability
--    trigger (UPDATE/DELETE blocked) and least-privilege RLS.
-- 3. Adds SECURITY DEFINER RPCs:
--      - public.adjust_order_payment(...) (superadmin-only)
--      - public.get_admin_order_payment_adjustments(uuid)
-- 4. Hardens public.update_sales_order(...) so routine order editing cannot
--    silently change paid_amount or generate duplicate order_payments rows.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Widen order_activities activity_type check additively
-- ----------------------------------------------------------------------------
ALTER TABLE public.order_activities
  DROP CONSTRAINT IF EXISTS order_activities_activity_type_check;

ALTER TABLE public.order_activities
  ADD CONSTRAINT order_activities_activity_type_check CHECK (
    activity_type = ANY (ARRAY[
      'ORDER_CREATED'::text,
      'ORDER_PROCESSING_STARTED'::text,
      'ORDER_COMPLETION_SUBMITTED'::text,
      'ORDER_COMPLETION_APPROVED'::text,
      'ORDER_CANCELLED'::text,
      'ORDER_PAYMENT_RECORDED'::text,
      'ORDER_PAYMENT_ADJUSTED'::text,
      'PAYMENT_RECORDED'::text,
      'ORDER_ATTACHMENT_ADDED'::text,
      'ATTACHMENT_UPLOADED'::text,
      'ATTACHMENT_SHARE_REQUESTED'::text,
      'ATTACHMENT_SHARE_REJECTED'::text,
      'ATTACHMENT_MARKED_CUSTOMER_SHAREABLE'::text,
      'ATTACHMENT_MARKED_INTERNAL'::text,
      'ATTACHMENT_SHARE_CREATED'::text,
      'ATTACHMENT_SHARE_REVOKED'::text,
      'ORDER_EDITED'::text,
      'ORDER_ENGINEER_ASSIGNED'::text,
      'ORDER_ENGINEER_REASSIGNED'::text,
      'ORDER_ENGINEER_UNASSIGNED'::text,
      'ORDER_REMOVED'::text,
      'ORDER_RESTORED'::text,
      'ORDER_DELETION_REQUESTED'::text,
      'ORDER_DELETION_REVIEWED'::text,
      'ORDER_AUDIT_RECONCILIATION'::text,
      'SUPERADMIN_ORDER_CORRECTION'::text,
      'ORDER_UPDATED'::text,
      'ORDER_PAYMENT_FOLLOWUP_LOGGED'::text,
      'ORDER_PAYMENT_PROMISE_EXTENDED'::text,
      'ORDER_PAYMENT_FOLLOWUP_RESOLVED'::text,
      'ORDER_PAYMENT_FOLLOWUP_COMPLETED'::text,
      'ORDER_NOTEPAD_NOTE_ADDED'::text
    ])
  );

-- ----------------------------------------------------------------------------
-- 2. Append-Only Payment Adjustments Table & Immutability Trigger
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_payment_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  original_payment_id UUID REFERENCES public.order_payments(id) ON DELETE RESTRICT,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('reversal', 'correction', 'refund')),
  adjustment_amount NUMERIC(12, 2) NOT NULL CHECK (adjustment_amount <> 0),
  reason TEXT NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) >= 5),
  adjusted_by UUID REFERENCES public.admin_users(id) ON DELETE SET NULL,
  adjusted_by_name TEXT,
  adjusted_by_employee_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_order_payment_adjustments_order_created
  ON public.order_payment_adjustments (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_adjustments_orig_pay
  ON public.order_payment_adjustments (original_payment_id)
  WHERE original_payment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.trg_protect_order_payment_adjustments_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Permanent financial record protection: Payment adjustments cannot be deleted.'
      USING ERRCODE = 'check_violation';
  ELSIF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Permanent financial record protection: Payment adjustments are immutable.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_order_payment_adjustments_immutability ON public.order_payment_adjustments;
CREATE TRIGGER trg_protect_order_payment_adjustments_immutability
  BEFORE UPDATE OR DELETE ON public.order_payment_adjustments
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_order_payment_adjustments_immutability();

ALTER TABLE public.order_payment_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_payment_adjustments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.order_payment_adjustments TO authenticated;

DROP POLICY IF EXISTS "Financial staff can view order payment adjustments" ON public.order_payment_adjustments;
CREATE POLICY "Financial staff can view order payment adjustments"
  ON public.order_payment_adjustments
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.admin_users au
      WHERE au.id = auth.uid()
        AND au.is_active = true
        AND au.role IN ('superadmin', 'admin', 'hr', 'account')
    )
  );

-- ----------------------------------------------------------------------------
-- 3. Read RPC: get_admin_order_payment_adjustments
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_order_payment_adjustments(p_order_id UUID)
RETURNS SETOF public.order_payment_adjustments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor_id UUID;
  v_actor_role TEXT;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role INTO v_actor_role
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Financial staff privileges required.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN QUERY
  SELECT *
  FROM public.order_payment_adjustments
  WHERE order_id = p_order_id
  ORDER BY created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_order_payment_adjustments(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_admin_order_payment_adjustments(UUID) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Write RPC: adjust_order_payment (Superadmin-Only, Append-Only, Atomic)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_order_payment(
  p_order_id UUID,
  p_adjustment_amount NUMERIC,
  p_adjustment_type TEXT DEFAULT 'correction',
  p_reason TEXT DEFAULT NULL,
  p_original_payment_id UUID DEFAULT NULL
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
  v_orig_payment RECORD;
  v_clean_type TEXT;
  v_clean_reason TEXT;
  v_already_reversed NUMERIC(12, 2) := 0;
  v_unreversed_remaining NUMERIC(12, 2) := 0;
  v_prev_paid NUMERIC(12, 2);
  v_new_paid NUMERIC(12, 2);
  v_new_status TEXT;
  v_adj_id UUID;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT au.role, au.full_name, au.employee_code, u.email
  INTO v_actor_role, v_actor_name, v_actor_code, v_actor_email
  FROM public.admin_users au
  JOIN auth.users u ON u.id = au.id
  WHERE au.id = v_actor_id AND au.is_active = true;

  IF NOT FOUND OR v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Access denied: Only Super Admin can adjust or reverse recorded payments.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_clean_type := pg_catalog.btrim(pg_catalog.lower(COALESCE(p_adjustment_type, 'correction')));
  IF v_clean_type NOT IN ('reversal', 'correction', 'refund') THEN
    RAISE EXCEPTION 'Validation error: Invalid adjustment type "%".', p_adjustment_type
      USING ERRCODE = 'check_violation';
  END IF;

  v_clean_reason := pg_catalog.btrim(COALESCE(p_reason, ''));
  IF pg_catalog.char_length(v_clean_reason) < 5 THEN
    RAISE EXCEPTION 'Validation error: Adjustment reason must be at least 5 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_adjustment_amount IS NULL OR p_adjustment_amount = 0 THEN
    RAISE EXCEPTION 'Validation error: Adjustment amount must be non-zero.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Lock order row for atomic update
  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Validation error: Order % does not exist.', p_order_id
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot adjust payment on a cancelled order.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
    RAISE EXCEPTION 'Cannot adjust payment on a binned or removed order.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Validate original payment reference & cumulative reversal limit when specified
  IF p_original_payment_id IS NOT NULL THEN
    IF p_adjustment_amount >= 0 THEN
      RAISE EXCEPTION 'Validation error: Reversing or refunding an original payment requires a negative adjustment amount.'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT * INTO v_orig_payment
    FROM public.order_payments
    WHERE id = p_original_payment_id AND order_id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Validation error: Original payment % not found on order %.', p_original_payment_id, p_order_id
        USING ERRCODE = 'no_data_found';
    END IF;

    SELECT COALESCE(SUM(-adjustment_amount), 0)
    INTO v_already_reversed
    FROM public.order_payment_adjustments
    WHERE original_payment_id = p_original_payment_id
      AND adjustment_amount < 0;

    v_unreversed_remaining := v_orig_payment.amount_received - v_already_reversed;
    IF (-p_adjustment_amount) > v_unreversed_remaining THEN
      RAISE EXCEPTION 'Validation error: Reversal amount (₹%) exceeds unreversed balance (₹%) of original payment.', (-p_adjustment_amount), v_unreversed_remaining
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Compute and validate resulting paid amount
  v_prev_paid := COALESCE(v_order.paid_amount, 0);
  v_new_paid := v_prev_paid + p_adjustment_amount;

  IF v_new_paid < 0 THEN
    RAISE EXCEPTION 'Validation error: Adjustment would make paid amount negative (₹%).', v_new_paid
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_new_paid > v_order.total_amount THEN
    RAISE EXCEPTION 'Validation error: Adjusted paid amount (₹%) cannot exceed order total (₹%).', v_new_paid, v_order.total_amount
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_order.total_amount = 0 OR v_new_paid >= v_order.total_amount THEN
    v_new_status := 'paid';
  ELSIF v_new_paid = 0 THEN
    v_new_status := 'pending';
  ELSE
    v_new_status := 'partial';
  END IF;

  -- If order is already completed/approved, authorize superadmin correction for immutability trigger
  IF v_order.completion_approved_at IS NOT NULL OR v_order.status = 'completed' THEN
    PERFORM pg_catalog.set_config('ars.superadmin_order_correction', v_actor_id::text, true);
  END IF;

  INSERT INTO public.order_payment_adjustments (
    order_id,
    original_payment_id,
    adjustment_type,
    adjustment_amount,
    reason,
    adjusted_by,
    adjusted_by_name,
    adjusted_by_employee_code,
    created_at
  ) VALUES (
    p_order_id,
    p_original_payment_id,
    v_clean_type,
    p_adjustment_amount,
    v_clean_reason,
    v_actor_id,
    COALESCE(v_actor_name, v_actor_email),
    v_actor_code,
    v_now
  )
  RETURNING id INTO v_adj_id;

  UPDATE public.orders
  SET
    paid_amount = v_new_paid,
    payment_status = v_new_status,
    updated_at = v_now
  WHERE id = p_order_id;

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
    'ORDER_PAYMENT_ADJUSTED',
    'Payment ' || v_clean_type || ' (' || CASE WHEN p_adjustment_amount > 0 THEN '+₹' ELSE '-₹' END || ABS(p_adjustment_amount)::text || '): Paid revised from ₹' || v_prev_paid::text || ' to ₹' || v_new_paid::text || '. Reason: ' || v_clean_reason,
    pg_catalog.jsonb_build_object(
      'adjustment_id', v_adj_id,
      'adjustment_type', v_clean_type,
      'adjustment_amount', p_adjustment_amount,
      'original_payment_id', p_original_payment_id,
      'previous_paid_amount', v_prev_paid,
      'new_paid_amount', v_new_paid,
      'new_balance', (v_order.total_amount - v_new_paid),
      'payment_status', v_new_status,
      'reason', v_clean_reason
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'adjustment_id', v_adj_id,
    'adjustment_type', v_clean_type,
    'adjustment_amount', p_adjustment_amount,
    'previous_paid_amount', v_prev_paid,
    'paid_amount', v_new_paid,
    'balance_due', (v_order.total_amount - v_new_paid),
    'payment_status', v_new_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.adjust_order_payment(UUID, NUMERIC, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.adjust_order_payment(UUID, NUMERIC, TEXT, TEXT, UUID) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. Harden update_sales_order: block silent paid_amount mutations & duplicates
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_sales_order(
  p_order_id uuid,
  p_customer_name text,
  p_contact_info text,
  p_items jsonb,
  p_customer_email text DEFAULT NULL::text,
  p_customer_phone text DEFAULT NULL::text,
  p_customer_address text DEFAULT NULL::text,
  p_assigned_engineer_id uuid DEFAULT NULL::uuid,
  p_expected_delivery_date timestamptz DEFAULT NULL::timestamptz,
  p_employee_remarks text DEFAULT NULL::text,
  p_discount_amount numeric DEFAULT 0,
  p_tax_amount numeric DEFAULT 0,
  p_order_status text DEFAULT NULL::text,
  p_payment_method text DEFAULT NULL::text,
  p_paid_amount numeric DEFAULT NULL::numeric,
  p_payment_status text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_actor_role TEXT;
  v_actor_name TEXT;
  v_actor_email TEXT;
  v_actor_code TEXT;

  v_order RECORD;
  v_eng_id UUID := NULL;
  v_eng_name TEXT := NULL;
  v_eng_code TEXT := NULL;
  v_eng_phone TEXT := NULL;

  v_calc_subtotal NUMERIC(12,2) := 0.00;
  v_calc_total NUMERIC(12,2) := 0.00;
  v_discount NUMERIC(12,2) := 0.00;
  v_tax NUMERIC(12,2) := 0.00;
  v_target_paid NUMERIC(12,2);
  v_target_payment_method TEXT;
  v_new_payment_status TEXT;
  v_new_status TEXT;
  v_is_approved BOOLEAN := false;

  v_item RECORD;
  v_prod_name TEXT;
  v_prod_brand TEXT;
  v_prod_model TEXT;
  v_prod_sku TEXT;
  v_prod_cost NUMERIC(12,2);
  v_qty INT;
  v_unit_price NUMERIC(12,2);
  v_line_total NUMERIC(12,2);
  v_item_count INT := 0;
  v_existing_costs JSONB;
  v_prev_cost NUMERIC(12,2);

  v_clean_email TEXT := NULL;
  v_clean_phone TEXT := NULL;
  v_clean_address TEXT := NULL;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email, employee_code
  INTO v_actor_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('superadmin', 'hr', 'account', 'technical') THEN
    RAISE EXCEPTION 'Access denied: Order editing is restricted to HR, Accountant, and Technical roles.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.' USING ERRCODE = 'no_data_found';
  END IF;

  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot edit a cancelled order.' USING ERRCODE = 'check_violation';
  END IF;

  v_is_approved := (v_order.completion_approved_at IS NOT NULL OR v_order.status = 'completed');

  IF v_is_approved AND v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Order has been approved by Super Admin. Editing is restricted to Superadministrators.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_is_approved AND v_actor_role = 'superadmin' THEN
    PERFORM pg_catalog.set_config('ars.superadmin_order_correction', v_actor_id::text, true);
  END IF;

  IF p_customer_name IS NULL OR length(trim(p_customer_name)) < 2 THEN
    RAISE EXCEPTION 'Customer Name must be at least 2 characters.' USING ERRCODE = 'check_violation';
  END IF;

  IF p_contact_info IS NULL OR length(trim(p_contact_info)) < 5 THEN
    RAISE EXCEPTION 'Contact Information must be at least 5 characters.' USING ERRCODE = 'check_violation';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one product item.' USING ERRCODE = 'check_violation';
  END IF;

  v_discount := GREATEST(0, COALESCE(p_discount_amount, 0));
  v_tax := GREATEST(0, COALESCE(p_tax_amount, 0));

  IF p_customer_email IS NOT NULL AND trim(p_customer_email) <> '' THEN
    v_clean_email := lower(trim(p_customer_email));
  END IF;
  IF p_customer_phone IS NOT NULL AND trim(p_customer_phone) <> '' THEN
    v_clean_phone := trim(p_customer_phone);
  END IF;
  IF p_customer_address IS NOT NULL AND trim(p_customer_address) <> '' THEN
    v_clean_address := trim(p_customer_address);
  END IF;

  IF p_assigned_engineer_id IS NOT NULL THEN
    SELECT id, full_name, employee_code, phone_number
    INTO v_eng_id, v_eng_name, v_eng_code, v_eng_phone
    FROM public.admin_users
    WHERE id = p_assigned_engineer_id AND is_active = true;

    IF v_eng_id IS NULL THEN
      RAISE EXCEPTION 'Assigned engineer does not exist or is inactive.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(
    product_id uuid,
    product_name text,
    quantity int,
    unit_price numeric
  )
  LOOP
    v_item_count := v_item_count + 1;
    v_qty := COALESCE(v_item.quantity, 0);
    v_unit_price := COALESCE(v_item.unit_price, 0);

    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'Item #% quantity must be at least 1.', v_item_count USING ERRCODE = 'check_violation';
    END IF;
    IF v_unit_price < 0 THEN
      RAISE EXCEPTION 'Item #% unit price cannot be negative.', v_item_count USING ERRCODE = 'check_violation';
    END IF;

    v_calc_subtotal := v_calc_subtotal + (v_qty * v_unit_price);
  END LOOP;

  v_calc_total := GREATEST(0, v_calc_subtotal - v_discount + v_tax);

  -- Ledger-safe payment protection: routine order editing cannot change paid_amount
  -- upward or downward, and cannot reduce total_amount below already recorded paid_amount.
  v_target_paid := COALESCE(v_order.paid_amount, 0);
  IF p_paid_amount IS NOT NULL AND p_paid_amount <> v_target_paid THEN
    RAISE EXCEPTION 'Payment amounts cannot be modified during routine order editing. Use Record Payment or Adjust Payment.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_calc_total < v_target_paid THEN
    RAISE EXCEPTION 'Order total (₹%) cannot be reduced below already paid amount (₹%). Adjust or refund payment first.', v_calc_total, v_target_paid
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_payment_method IS NOT NULL AND trim(p_payment_method) <> '' THEN
    v_target_payment_method := lower(trim(p_payment_method));
    IF v_target_payment_method NOT IN ('cash', 'upi', 'bank_transfer', 'card', 'cheque', 'other') THEN
      v_target_payment_method := 'cash';
    END IF;
  ELSE
    v_target_payment_method := COALESCE(v_order.payment_method, 'cash');
  END IF;

  IF v_calc_total = 0 THEN
    v_new_payment_status := 'paid';
  ELSIF v_target_paid = 0 THEN
    v_new_payment_status := 'pending';
  ELSIF v_target_paid >= v_calc_total THEN
    v_new_payment_status := 'paid';
  ELSE
    v_new_payment_status := 'partial';
  END IF;

  v_new_status := v_order.status;
  IF p_order_status IS NOT NULL AND p_order_status IN ('new', 'processing', 'completion_requested') THEN
    IF NOT v_is_approved THEN
      v_new_status := p_order_status;
    END IF;
  END IF;

  UPDATE public.orders
  SET
    customer_name = trim(p_customer_name),
    contact_info = trim(p_contact_info),
    customer_email = v_clean_email,
    customer_phone = v_clean_phone,
    customer_address = v_clean_address,
    status = v_new_status,
    total_amount = v_calc_total,
    paid_amount = v_target_paid,
    payment_method = v_target_payment_method,
    payment_status = v_new_payment_status,
    discount_amount = v_discount,
    tax_amount = v_tax,
    assigned_engineer_id = CASE WHEN v_is_approved THEN v_order.assigned_engineer_id ELSE v_eng_id END,
    assigned_engineer_name = CASE WHEN v_is_approved THEN v_order.assigned_engineer_name ELSE v_eng_name END,
    assigned_engineer_code = CASE WHEN v_is_approved THEN v_order.assigned_engineer_code ELSE v_eng_code END,
    assigned_engineer_phone = CASE WHEN v_is_approved THEN v_order.assigned_engineer_phone ELSE v_eng_phone END,
    assigned_at = CASE
      WHEN NOT v_is_approved AND v_eng_id IS NOT NULL AND (v_order.assigned_engineer_id IS NULL OR v_order.assigned_engineer_id <> v_eng_id)
        THEN v_now
      ELSE v_order.assigned_at
    END,
    assigned_by = CASE
      WHEN NOT v_is_approved AND v_eng_id IS NOT NULL AND (v_order.assigned_engineer_id IS NULL OR v_order.assigned_engineer_id <> v_eng_id)
        THEN v_actor_id
      ELSE v_order.assigned_by
    END,
    assigned_by_name = CASE
      WHEN NOT v_is_approved AND v_eng_id IS NOT NULL AND (v_order.assigned_engineer_id IS NULL OR v_order.assigned_engineer_id <> v_eng_id)
        THEN COALESCE(v_actor_name, v_actor_email)
      ELSE v_order.assigned_by_name
    END,
    expected_delivery_date = p_expected_delivery_date,
    employee_remarks = trim(p_employee_remarks),
    updated_at = v_now
  WHERE id = p_order_id;

  SELECT COALESCE(
    jsonb_object_agg(product_id::text, cost_price_snapshot),
    '{}'::jsonb
  ) INTO v_existing_costs
  FROM public.order_items
  WHERE order_id = p_order_id
    AND product_id IS NOT NULL
    AND cost_price_snapshot IS NOT NULL;

  DELETE FROM public.order_items WHERE order_id = p_order_id;

  FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items) AS x(
    product_id uuid,
    product_name text,
    brand text,
    model text,
    sku text,
    quantity int,
    unit_price numeric
  )
  LOOP
    v_qty := v_item.quantity;
    v_unit_price := v_item.unit_price;
    v_line_total := v_qty * v_unit_price;

    v_prod_name := NULL;
    v_prod_brand := NULL;
    v_prod_model := NULL;
    v_prod_sku := NULL;
    v_prod_cost := NULL;

    IF v_item.product_id IS NOT NULL THEN
      SELECT name, brand, model, sku, cost_price
      INTO v_prod_name, v_prod_brand, v_prod_model, v_prod_sku, v_prod_cost
      FROM public.products WHERE id = v_item.product_id;

      IF v_existing_costs ? v_item.product_id::text THEN
        v_prev_cost := (v_existing_costs ->> v_item.product_id::text)::numeric;
      ELSE
        v_prev_cost := NULL;
      END IF;
    ELSE
      v_prev_cost := NULL;
    END IF;

    INSERT INTO public.order_items (
      order_id,
      product_id,
      product_name_snapshot,
      brand_snapshot,
      model_snapshot,
      sku_snapshot,
      quantity,
      unit_price,
      line_total,
      cost_price_snapshot,
      created_at
    ) VALUES (
      p_order_id,
      v_item.product_id,
      COALESCE(v_prod_name, v_item.product_name, 'Custom Item'),
      COALESCE(v_prod_brand, v_item.brand, ''),
      COALESCE(v_prod_model, v_item.model, ''),
      COALESCE(v_prod_sku, v_item.sku, ''),
      v_qty,
      v_unit_price,
      v_line_total,
      COALESCE(v_prev_cost, v_prod_cost),
      v_now
    );
  END LOOP;

  IF v_is_approved AND v_actor_role = 'superadmin' THEN
    INSERT INTO public.order_activities (
      order_id, actor_id, actor_email, actor_role, activity_type, content, created_at
    ) VALUES (
      p_order_id, v_actor_id, v_actor_email, v_actor_role, 'SUPERADMIN_ORDER_CORRECTION',
      COALESCE(trim(p_employee_remarks), 'Superadministrator made privileged correction to approved order.'),
      v_now
    );
  ELSE
    INSERT INTO public.order_activities (
      order_id, actor_id, actor_email, actor_role, activity_type, content, created_at
    ) VALUES (
      p_order_id, v_actor_id, v_actor_email, v_actor_role, 'ORDER_UPDATED',
      COALESCE(trim(p_employee_remarks), 'Order updated by ' || upper(v_actor_role)),
      v_now
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'total_amount', v_calc_total,
    'paid_amount', v_target_paid,
    'payment_status', v_new_payment_status,
    'is_superadmin_correction', (v_is_approved AND v_actor_role = 'superadmin'),
    'message', CASE
      WHEN v_is_approved AND v_actor_role = 'superadmin'
        THEN 'Superadministrator privileged correction saved and audited.'
      ELSE 'Order updated successfully.'
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_sales_order(
  uuid, text, text, jsonb, text, text, text, uuid, timestamptz, text, numeric, numeric, text, text, numeric, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.update_sales_order(
  uuid, text, text, jsonb, text, text, text, uuid, timestamptz, text, numeric, numeric, text, text, numeric, text
) TO authenticated, service_role;
