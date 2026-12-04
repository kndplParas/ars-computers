-- ============================================================================
-- ARS Computers — Order Payment Follow-ups & Append-Only Promise History
-- Migration: 20261204000001_order_payment_followups.sql
-- ============================================================================
-- OBJECTIVES:
-- 1. Create dedicated append-only public.order_payment_followups table referencing
--    public.orders(id) ON DELETE RESTRICT (zero mutation to orders.paid_amount,
--    orders.payment_status, or order_payments ledger).
-- 2. Enforce database-level immutability (BEFORE UPDATE OR DELETE / TRUNCATE
--    triggers) and revoke all direct table privileges from PUBLIC, anon, and
--    authenticated so all access flows exclusively through SECURITY DEFINER RPCs.
-- 3. Enforce exact 7-role RBAC matrix:
--    - VIEW reminders, active promises, chronological history & CREATE/EXTEND
--      follow-ups: ('superadmin', 'admin', 'hr', 'account').
--    - NO access to payment follow-up data or actions:
--      ('technical', 'engineer', 'inventory_staff').
--    - UPDATE / DELETE history: NOBODY (database trigger enforced).
-- 4. Compute promise fulfillment per promise window [promise.created_at, next_promise.created_at)
--    using actual order_payments so partial installments fulfilled on time do
--    not remain overdue while overall order balance > 0, and historical missed
--    or extended promises are never falsely marked fulfilled if settled later.
-- 5. Use Asia/Kolkata dates consistently; suppress active reminders/overdue
--    indicators for cancelled, binned, removed, and fully paid orders while
--    supporting completed orders with outstanding balances.
-- 6. Preserve all existing order visibility, PII redaction (hr), financial NULL
--    masking (inventory_staff), and actual-payment permissions/workflows intact.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. TABLE: public.order_payment_followups (Append-Only Collection Timeline)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_payment_followups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  sequence_no INTEGER NOT NULL CHECK (sequence_no >= 1),
  entry_kind TEXT NOT NULL CHECK (
    entry_kind IN (
      'initial_promise',
      'followup_call',
      'promise_extension',
      'payment_reminder',
      'dispute_or_hold'
    )
  ),
  promised_amount NUMERIC(12, 2) CHECK (promised_amount IS NULL OR promised_amount > 0),
  promised_date DATE,
  next_followup_date DATE,
  previous_promised_amount NUMERIC(12, 2) CHECK (previous_promised_amount IS NULL OR previous_promised_amount > 0),
  previous_promised_date DATE,
  is_extension BOOLEAN NOT NULL DEFAULT false,
  balance_at_entry NUMERIC(12, 2) NOT NULL CHECK (balance_at_entry >= 0),
  customer_response TEXT CHECK (customer_response IS NULL OR char_length(customer_response) <= 500),
  call_notes TEXT NOT NULL CHECK (char_length(trim(both from call_notes)) >= 3 AND char_length(call_notes) <= 2000),
  created_by UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  created_by_name TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  created_by_employee_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_order_payment_followups_order_seq UNIQUE (order_id, sequence_no),
  CONSTRAINT chk_order_payment_followups_extension_requires_promise CHECK (
    NOT is_extension OR promised_date IS NOT NULL
  ),
  CONSTRAINT chk_order_payment_followups_amount_requires_date CHECK (
    promised_amount IS NULL OR promised_date IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_order_payment_followups_order_seq
  ON public.order_payment_followups (order_id, sequence_no DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_payment_followups_order_promise
  ON public.order_payment_followups (order_id, sequence_no DESC)
  WHERE promised_date IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_payment_followups_dates
  ON public.order_payment_followups (next_followup_date, promised_date);

-- ----------------------------------------------------------------------------
-- 2. IMMUTABILITY & ZERO DIRECT ACCESS LOCKDOWN
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_protect_order_payment_followups_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Payment follow-up and promise history records are append-only and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_order_payment_followups_immutability ON public.order_payment_followups;
CREATE TRIGGER trg_protect_order_payment_followups_immutability
  BEFORE UPDATE OR DELETE ON public.order_payment_followups
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_order_payment_followups_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_order_payment_followups_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Payment follow-up and promise history cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_order_payment_followups_truncate ON public.order_payment_followups;
CREATE TRIGGER trg_prevent_order_payment_followups_truncate
  BEFORE TRUNCATE ON public.order_payment_followups
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_order_payment_followups_truncate();

ALTER TABLE public.order_payment_followups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.order_payment_followups FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3–6. VERSION-GUARDED CONSTRAINT & RPC INSTALLATION (Never downgrades v2)
-- ----------------------------------------------------------------------------
-- If 20261204000002_order_payment_followup_resolution.sql is already applied
-- (e.g. if Migration 1 is re-run later), this guard strictly prevents:
--   * stripping v2 activity types from order_activities_activity_type_check,
--   * reintroducing the dropped 7-arg record_order_payment_followup overload,
--   * downgrading get_order_payment_followups() or get_admin_orders() back to v1.
DO $mig1_guard$
DECLARE
  v_has_v2 BOOLEAN := false;
BEGIN
  SELECT (
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'order_payment_followups'
        AND column_name = 'resolution_outcome'
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('get_orders_followup_badge_status', 'compute_order_followup_state')
    )
    OR to_regprocedure('public.record_order_payment_followup(uuid,text,numeric,date,date,text,text,text)') IS NOT NULL
  ) INTO v_has_v2;

  IF v_has_v2 THEN
    DROP FUNCTION IF EXISTS public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT);
    RAISE NOTICE '20261204000002 already applied; skipping Migration 1 constraint/RPC statements to prevent downgrade.';
    RETURN;
  END IF;

  -- Preserves all existing/legacy activity types across all migrations and adds
  -- ORDER_PAYMENT_FOLLOWUP_LOGGED and ORDER_PAYMENT_PROMISE_EXTENDED.
  ALTER TABLE public.order_activities DROP CONSTRAINT IF EXISTS order_activities_activity_type_check;
  ALTER TABLE public.order_activities ADD CONSTRAINT order_activities_activity_type_check
    CHECK (activity_type = ANY (ARRAY[
      'ORDER_CREATED'::text,
      'ORDER_PROCESSING_STARTED'::text,
      'ORDER_COMPLETION_SUBMITTED'::text,
      'ORDER_COMPLETION_APPROVED'::text,
      'ORDER_CANCELLED'::text,
      'ORDER_PAYMENT_RECORDED'::text,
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
      'ORDER_PAYMENT_PROMISE_EXTENDED'::text
    ]));

-- ----------------------------------------------------------------------------
-- 4. SECURE RPC: public.record_order_payment_followup
-- ----------------------------------------------------------------------------
-- Strictly restricted to ('superadmin', 'admin', 'hr', 'account').
-- Technical, engineer, and inventory_staff are denied access.
  EXECUTE $mig1_ddl$
CREATE OR REPLACE FUNCTION public.record_order_payment_followup(
  p_order_id UUID,
  p_entry_kind TEXT DEFAULT 'followup_call',
  p_promised_amount NUMERIC DEFAULT NULL,
  p_promised_date DATE DEFAULT NULL,
  p_next_followup_date DATE DEFAULT NULL,
  p_customer_response TEXT DEFAULT NULL,
  p_call_notes TEXT DEFAULT NULL
)
RETURNS JSONB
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
  v_remaining_balance NUMERIC(12, 2);
  v_clean_kind TEXT;
  v_clean_response TEXT;
  v_clean_notes TEXT;
  v_clean_promised_amount NUMERIC(12, 2);

  v_prev_promised_amount NUMERIC(12, 2);
  v_prev_promised_date DATE;
  v_prev_balance_at_entry NUMERIC(12, 2);
  v_prev_promise_created_at TIMESTAMPTZ;
  v_prev_paid_toward_promise NUMERIC(12, 2) := 0;
  v_prev_promise_fulfilled BOOLEAN := false;
  v_is_extension BOOLEAN := false;
  v_next_seq INTEGER;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_followup_id UUID;
  v_activity_type TEXT;
  v_activity_summary TEXT;
BEGIN
  -- 1. Authenticate caller
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify active role authorization (strictly superadmin, admin, hr, account ONLY)
  SELECT role, full_name, email, employee_code
  INTO v_actor_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Payment follow-up actions are restricted to Superadmin, Admin, HR, and Accounts.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Lock target order row to serialize sequence_no and prevent race conditions
  SELECT *
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales order not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  -- 4. Suppress follow-ups for cancelled, binned, removed, and fully paid orders
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Validation error: Cannot record payment follow-up for a cancelled order.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
    RAISE EXCEPTION 'Validation error: Cannot record payment follow-up for a binned or removed order.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_remaining_balance := GREATEST(0, COALESCE(v_order.total_amount, 0) - COALESCE(v_order.paid_amount, 0));
  IF v_remaining_balance <= 0 THEN
    RAISE EXCEPTION 'Validation error: Order has no remaining unpaid balance.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 5. Clean & validate input parameters
  v_clean_kind := pg_catalog.btrim(pg_catalog.lower(COALESCE(p_entry_kind, 'followup_call')));
  IF v_clean_kind NOT IN (
    'initial_promise',
    'followup_call',
    'promise_extension',
    'payment_reminder',
    'dispute_or_hold'
  ) THEN
    RAISE EXCEPTION 'Validation error: Invalid follow-up entry type "%".', p_entry_kind
      USING ERRCODE = 'check_violation';
  END IF;

  v_clean_notes := pg_catalog.btrim(COALESCE(p_call_notes, ''));
  IF pg_catalog.char_length(v_clean_notes) < 3 OR pg_catalog.char_length(v_clean_notes) > 2000 THEN
    RAISE EXCEPTION 'Validation error: Call notes must be between 3 and 2000 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_clean_response := NULLIF(pg_catalog.btrim(COALESCE(p_customer_response, '')), '');
  IF v_clean_response IS NOT NULL AND pg_catalog.char_length(v_clean_response) > 500 THEN
    RAISE EXCEPTION 'Validation error: Customer response cannot exceed 500 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_promised_amount IS NOT NULL THEN
    v_clean_promised_amount := ROUND(p_promised_amount, 2);
    IF v_clean_promised_amount <= 0 THEN
      RAISE EXCEPTION 'Validation error: Promised amount must be greater than zero.'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_clean_promised_amount > v_remaining_balance THEN
      RAISE EXCEPTION 'Validation error: Promised amount (₹%) exceeds remaining unpaid balance (₹%).',
        v_clean_promised_amount, v_remaining_balance
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_promised_date IS NULL THEN
      RAISE EXCEPTION 'Validation error: Promised payment date is required when specifying a promised amount.'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    v_clean_promised_amount := NULL;
  END IF;

  IF v_clean_kind IN ('initial_promise', 'promise_extension') AND p_promised_date IS NULL THEN
    RAISE EXCEPTION 'Validation error: Promised payment date is required for "%".', v_clean_kind
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_promised_date IS NOT NULL AND (p_promised_date < DATE '2024-01-01' OR p_promised_date > DATE '2099-12-31') THEN
    RAISE EXCEPTION 'Validation error: Promised payment date out of supported range.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_next_followup_date IS NOT NULL AND (p_next_followup_date < DATE '2024-01-01' OR p_next_followup_date > DATE '2099-12-31') THEN
    RAISE EXCEPTION 'Validation error: Next follow-up date out of supported range.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 6. Look up latest prior promise & whether that installment was already fulfilled
  SELECT promised_amount, promised_date, balance_at_entry, created_at
  INTO v_prev_promised_amount, v_prev_promised_date, v_prev_balance_at_entry, v_prev_promise_created_at
  FROM public.order_payment_followups
  WHERE order_id = p_order_id
    AND promised_date IS NOT NULL
  ORDER BY sequence_no DESC, created_at DESC
  LIMIT 1;

  IF v_prev_promised_date IS NOT NULL THEN
    SELECT COALESCE(SUM(op.amount_received), 0)
    INTO v_prev_paid_toward_promise
    FROM public.order_payments op
    WHERE op.order_id = p_order_id
      AND op.received_at >= v_prev_promise_created_at;

    v_prev_promise_fulfilled := (
      v_prev_paid_toward_promise >= COALESCE(v_prev_promised_amount, v_prev_balance_at_entry, 0)
    );
  END IF;

  IF p_promised_date IS NOT NULL AND (
    v_clean_kind = 'promise_extension' OR
    (v_prev_promised_date IS NOT NULL AND NOT v_prev_promise_fulfilled)
  ) THEN
    v_is_extension := true;
    IF v_clean_kind = 'initial_promise' THEN
      v_clean_kind := 'promise_extension';
    END IF;
  END IF;

  -- 7. Assign serialized sequence number under FOR UPDATE row lock
  SELECT COALESCE(MAX(sequence_no), 0) + 1
  INTO v_next_seq
  FROM public.order_payment_followups
  WHERE order_id = p_order_id;

  -- 8. Append immutable follow-up record (orders.paid_amount & orders.payment_status untouched)
  INSERT INTO public.order_payment_followups (
    order_id,
    sequence_no,
    entry_kind,
    promised_amount,
    promised_date,
    next_followup_date,
    previous_promised_amount,
    previous_promised_date,
    is_extension,
    balance_at_entry,
    customer_response,
    call_notes,
    created_by,
    created_by_name,
    created_by_role,
    created_by_employee_code,
    created_at
  ) VALUES (
    p_order_id,
    v_next_seq,
    v_clean_kind,
    v_clean_promised_amount,
    p_promised_date,
    p_next_followup_date,
    CASE WHEN v_is_extension THEN v_prev_promised_amount ELSE NULL END,
    CASE WHEN v_is_extension THEN v_prev_promised_date ELSE NULL END,
    v_is_extension,
    v_remaining_balance,
    v_clean_response,
    v_clean_notes,
    v_actor_id,
    COALESCE(v_actor_name, v_actor_email, 'Staff'),
    v_actor_role,
    v_actor_code,
    v_now
  )
  RETURNING id INTO v_followup_id;

  -- 9. Dual Audit Trail (order_activities + permanent audit_logs)
  v_activity_type := CASE
    WHEN v_is_extension THEN 'ORDER_PAYMENT_PROMISE_EXTENDED'
    ELSE 'ORDER_PAYMENT_FOLLOWUP_LOGGED'
  END;

  v_activity_summary := CASE
    WHEN v_is_extension THEN
      'Payment promise extended to ' || p_promised_date::text ||
      COALESCE(' (₹' || v_clean_promised_amount::text || ')', '') ||
      COALESCE(' from ' || v_prev_promised_date::text, '')
    WHEN p_promised_date IS NOT NULL THEN
      'Payment promise recorded for ' || p_promised_date::text ||
      COALESCE(' (₹' || v_clean_promised_amount::text || ')', '')
    ELSE
      'Payment follow-up logged (' || v_clean_kind || ')' ||
      COALESCE(' — next follow-up ' || p_next_followup_date::text, '')
  END;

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
    v_activity_type,
    pg_catalog.substring(v_activity_summary FROM 1 FOR 3000),
    pg_catalog.jsonb_build_object(
      'followup_id', v_followup_id,
      'sequence_no', v_next_seq,
      'entry_kind', v_clean_kind,
      'promised_amount', v_clean_promised_amount,
      'promised_date', p_promised_date,
      'next_followup_date', p_next_followup_date,
      'previous_promised_amount', CASE WHEN v_is_extension THEN v_prev_promised_amount ELSE NULL END,
      'previous_promised_date', CASE WHEN v_is_extension THEN v_prev_promised_date ELSE NULL END,
      'is_extension', v_is_extension,
      'balance_at_entry', v_remaining_balance
    ),
    v_now
  );

  INSERT INTO public.audit_logs (
    actor_id,
    actor_email,
    actor_role,
    action,
    entity_type,
    entity_id,
    old_values,
    new_values,
    created_at
  ) VALUES (
    v_actor_id,
    v_actor_email,
    v_actor_role,
    'INSERT',
    'orders',
    p_order_id::text,
    pg_catalog.jsonb_build_object(
      'previous_promised_amount', v_prev_promised_amount,
      'previous_promised_date', v_prev_promised_date
    ),
    pg_catalog.jsonb_build_object(
      'followup_id', v_followup_id,
      'sequence_no', v_next_seq,
      'entry_kind', v_clean_kind,
      'promised_amount', v_clean_promised_amount,
      'promised_date', p_promised_date,
      'next_followup_date', p_next_followup_date,
      'is_extension', v_is_extension,
      'balance_at_entry', v_remaining_balance
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'followup', pg_catalog.jsonb_build_object(
      'id', v_followup_id,
      'order_id', p_order_id,
      'sequence_no', v_next_seq,
      'entry_kind', v_clean_kind,
      'promised_amount', v_clean_promised_amount,
      'promised_date', p_promised_date,
      'next_followup_date', p_next_followup_date,
      'previous_promised_amount', CASE WHEN v_is_extension THEN v_prev_promised_amount ELSE NULL END,
      'previous_promised_date', CASE WHEN v_is_extension THEN v_prev_promised_date ELSE NULL END,
      'is_extension', v_is_extension,
      'balance_at_entry', v_remaining_balance,
      'customer_response', v_clean_response,
      'call_notes', v_clean_notes,
      'created_by', v_actor_id,
      'created_by_name', COALESCE(v_actor_name, v_actor_email, 'Staff'),
      'created_by_role', v_actor_role,
      'created_by_employee_code', v_actor_code,
      'created_at', v_now
    )
  );
END;
$$;
$mig1_ddl$;

  REVOKE ALL ON FUNCTION public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT) FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. SECURE RPC: public.get_order_payment_followups
-- ----------------------------------------------------------------------------
-- Restricted strictly to ('superadmin', 'admin', 'hr', 'account') on orders
-- within their authorized visibility scope. Technical, engineer, and
-- inventory_staff are denied all access.
-- Computes per-promise installment fulfillment from order_payments within each
-- promise's active time window without ever altering immutable history rows.
  EXECUTE $mig1_ddl$
CREATE OR REPLACE FUNCTION public.get_order_payment_followups(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_order RECORD;
  v_followups JSONB;
  v_ist_today DATE := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  -- 1. Validate caller authentication
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify authorized staff role (superadmin, admin, hr, account ONLY)
  v_role := public.get_staff_role();
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Payment follow-up history is restricted to Superadmin, Admin, HR, and Accounts.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Verify target order exists and caller has exact row visibility parity
  SELECT id, status, is_in_bin, is_removed
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales order not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_role IN ('hr', 'account') AND (
    COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false)
  ) THEN
    RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Return complete chronological append-only history with per-promise window evaluation
  WITH ordered_entries AS (
    SELECT f.*
    FROM public.order_payment_followups f
    WHERE f.order_id = p_order_id
  ),
  promise_windows AS (
    SELECT
      f.id,
      f.created_at AS window_start,
      LEAD(f.created_at) OVER (ORDER BY f.sequence_no ASC, f.created_at ASC) AS window_end,
      LEAD((f.created_at AT TIME ZONE 'Asia/Kolkata')::date) OVER (ORDER BY f.sequence_no ASC, f.created_at ASC) AS next_promise_ist_date,
      f.promised_date,
      COALESCE(f.promised_amount, f.balance_at_entry) AS target_amount
    FROM ordered_entries f
    WHERE f.promised_date IS NOT NULL
  ),
  promise_eval AS (
    SELECT
      pw.id,
      pw.window_end,
      pw.next_promise_ist_date,
      pw.promised_date,
      pw.target_amount,
      COALESCE((
        SELECT SUM(op.amount_received)
        FROM public.order_payments op
        WHERE op.order_id = p_order_id
          AND op.received_at >= pw.window_start
          AND (pw.window_end IS NULL OR op.received_at < pw.window_end)
      ), 0::numeric) AS paid_in_window,
      COALESCE((
        SELECT SUM(op.amount_received)
        FROM public.order_payments op
        WHERE op.order_id = p_order_id
          AND op.received_at >= pw.window_start
          AND (pw.window_end IS NULL OR op.received_at < pw.window_end)
          AND (op.received_at AT TIME ZONE 'Asia/Kolkata')::date <= pw.promised_date
      ), 0::numeric) AS paid_on_time,
      (
        SELECT MAX(op.received_at)
        FROM public.order_payments op
        WHERE op.order_id = p_order_id
          AND op.received_at >= pw.window_start
          AND (pw.window_end IS NULL OR op.received_at < pw.window_end)
      ) AS fulfilled_or_last_payment_at
    FROM promise_windows pw
  )
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'order_id', f.order_id,
        'sequence_no', f.sequence_no,
        'entry_kind', f.entry_kind,
        'promised_amount', f.promised_amount,
        'promised_date', f.promised_date,
        'next_followup_date', f.next_followup_date,
        'previous_promised_amount', f.previous_promised_amount,
        'previous_promised_date', f.previous_promised_date,
        'is_extension', f.is_extension,
        'balance_at_entry', CASE
          WHEN v_role = 'inventory_staff' THEN NULL
          ELSE f.balance_at_entry
        END,
        'customer_response', f.customer_response,
        'call_notes', f.call_notes,
        'created_by', f.created_by,
        'created_by_name', f.created_by_name,
        'created_by_role', f.created_by_role,
        'created_by_employee_code', f.created_by_employee_code,
        'created_at', f.created_at,
        'promise_paid_amount', CASE WHEN pe.id IS NULL THEN NULL ELSE pe.paid_in_window END,
        'promise_remaining_amount', CASE
          WHEN pe.id IS NULL THEN NULL
          ELSE GREATEST(0, pe.target_amount - pe.paid_in_window)
        END,
        'promise_fulfilled_at', CASE
          WHEN pe.id IS NOT NULL AND pe.paid_in_window >= pe.target_amount THEN pe.fulfilled_or_last_payment_at
          ELSE NULL
        END,
        'promise_status', CASE
          WHEN pe.id IS NULL THEN NULL
          WHEN pe.paid_in_window >= pe.target_amount THEN
            CASE WHEN pe.paid_on_time >= pe.target_amount THEN 'fulfilled' ELSE 'fulfilled_late' END
          WHEN pe.window_end IS NOT NULL THEN
            CASE
              WHEN pe.promised_date < COALESCE(pe.next_promise_ist_date, v_ist_today) THEN 'missed'
              ELSE 'extended'
            END
          WHEN v_order.status = 'cancelled' OR COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN 'closed_unfulfilled'
          WHEN pe.promised_date < v_ist_today THEN 'overdue'
          WHEN pe.promised_date = v_ist_today THEN 'due_today'
          ELSE 'pending'
        END
      )
      ORDER BY f.sequence_no ASC, f.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_followups
  FROM ordered_entries f
  LEFT JOIN promise_eval pe ON pe.id = f.id;

  RETURN v_followups;
END;
$$;
$mig1_ddl$;

  REVOKE ALL ON FUNCTION public.get_order_payment_followups(UUID) FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.get_order_payment_followups(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. UPDATE RPC: public.get_admin_orders (Add Role-Protected Follow-up Summary)
-- ----------------------------------------------------------------------------
-- Preserves all visibility filters, PII redactions (hr), financial masking
-- (inventory_staff), and cost_price_snapshot access from 20261120000023.
-- Projects payment_followup_summary (Asia/Kolkata calendar math + installment
-- fulfillment against order_payments) strictly for ('superadmin', 'admin', 'hr',
-- 'account'); strictly NULL for ('technical', 'engineer', 'inventory_staff').
  EXECUTE $mig1_ddl$
CREATE OR REPLACE FUNCTION public.get_admin_orders(
  p_status text DEFAULT NULL::text,
  p_limit integer DEFAULT NULL::integer,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_total_count INTEGER;
  v_effective_limit INTEGER;
  v_effective_offset INTEGER;
  v_has_more BOOLEAN;
  v_orders JSONB;
  v_ist_today DATE := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  -- 1. Verify caller session
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify active staff role
  v_role := public.get_staff_role();
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Access denied: Active staff authorization required.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Compute total count for reliable pagination under exact role-visibility rules
  SELECT count(*)
  INTO v_total_count
  FROM public.orders o
  WHERE
    (v_role != 'inventory_staff' OR (
      o.is_in_bin = false AND o.is_removed = false AND o.status != 'cancelled'
    ))
    AND (v_role != 'engineer' OR (
      o.is_in_bin = false AND o.is_removed = false AND (
        o.assigned_engineer_id = v_actor_id OR
        o.created_by = v_actor_id OR
        (o.assigned_engineer_id IS NULL AND o.status IN ('new', 'processing'))
      )
    ))
    AND (v_role NOT IN ('technical', 'hr') OR (
      o.is_in_bin = false AND o.is_removed = false
    ))
    AND (v_role != 'account' OR (
      o.is_in_bin = false AND o.is_removed = false
    ))
    AND (p_status IS NULL OR o.status = p_status);

  -- 4. Calculate pagination offsets & limits
  v_effective_offset := GREATEST(COALESCE(p_offset, 0), 0);
  v_effective_limit := CASE
    WHEN p_limit IS NOT NULL AND p_limit > 0 THEN p_limit
    ELSE v_total_count
  END;
  v_has_more := (v_effective_offset + v_effective_limit) < v_total_count;

  -- 5. Query and project role-tailored order records
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', o.id,
      'order_number', o.order_number,
      'customer_name', o.customer_name,
      'contact_info', CASE
        WHEN v_role = 'hr' THEN '[REDACTED: HR Privacy Policy]'
        ELSE o.contact_info
      END,
      'customer_email', CASE
        WHEN v_role = 'hr' THEN '[REDACTED: HR Privacy Policy]'
        ELSE o.customer_email
      END,
      'customer_phone', CASE
        WHEN v_role = 'hr' THEN '[REDACTED: HR Privacy Policy]'
        ELSE o.customer_phone
      END,
      'customer_address', CASE
        WHEN v_role = 'hr' THEN '[REDACTED: HR Privacy Policy]'
        ELSE o.customer_address
      END,
      'status', o.status,
      'payment_status', CASE
        WHEN v_role = 'inventory_staff' THEN NULL
        ELSE o.payment_status
      END,
      'payment_method', CASE
        WHEN v_role = 'inventory_staff' THEN NULL
        ELSE o.payment_method
      END,
      'total_amount', CASE
        WHEN v_role = 'inventory_staff' THEN NULL
        ELSE o.total_amount
      END,
      'paid_amount', CASE
        WHEN v_role = 'inventory_staff' THEN NULL
        ELSE o.paid_amount
      END,
      'assigned_engineer_id', o.assigned_engineer_id,
      'assigned_engineer_name', o.assigned_engineer_name,
      'assigned_engineer_code', o.assigned_engineer_code,
      'assigned_engineer_phone', CASE
        WHEN v_role = 'hr' THEN '[REDACTED: HR Privacy Policy]'
        ELSE o.assigned_engineer_phone
      END,
      'assigned_at', o.assigned_at,
      'assigned_by', o.assigned_by,
      'assigned_by_name', o.assigned_by_name,
      'expected_delivery_date', o.expected_delivery_date,
      'created_by', o.created_by,
      'created_by_name', o.created_by_name,
      'created_by_employee_code', o.created_by_employee_code,
      'created_at', o.created_at,
      'completion_requested_by', o.completion_requested_by,
      'completion_requested_at', o.completion_requested_at,
      'completed_by_name', o.completed_by_name,
      'completed_by_employee_code', o.completed_by_employee_code,
      'employee_remarks', o.employee_remarks,
      'completion_approved_by', o.completion_approved_by,
      'completion_approved_at', o.completion_approved_at,
      'approved_by_name', o.approved_by_name,
      'approved_by_employee_code', o.approved_by_employee_code,
      'head_remarks', o.head_remarks,
      'cancelled_by', o.cancelled_by,
      'cancelled_at', o.cancelled_at,
      'cancelled_by_name', o.cancelled_by_name,
      'cancellation_reason', o.cancellation_reason,
      'is_archived', o.is_archived,
      'archived_at', o.archived_at,
      'is_in_bin', o.is_in_bin,
      'is_removed', o.is_removed,
      'updated_at', o.updated_at,
      'payment_followup_summary', CASE
        WHEN v_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN NULL
        ELSE (
          SELECT pg_catalog.jsonb_build_object(
            'ist_today', v_ist_today,
            'outstanding_balance', GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)),
          'followup_count', COALESCE(stats.followup_count, 0),
          'promise_count', COALESCE(stats.promise_count, 0),
          'extension_count', COALESCE(stats.extension_count, 0),
          'latest_promised_amount', lp.promised_amount,
          'latest_promised_date', lp.promised_date,
          'latest_promise_paid_amount', CASE
            WHEN lp.promised_date IS NULL THEN NULL
            ELSE COALESCE(lp_pay.paid_since_promise, 0)
          END,
          'latest_promise_remaining_amount', CASE
            WHEN lp.promised_date IS NULL THEN NULL
            ELSE GREATEST(0, COALESCE(lp.promised_amount, lp.balance_at_entry, 0) - COALESCE(lp_pay.paid_since_promise, 0))
          END,
          'is_latest_promise_fulfilled', (
            lp.promised_date IS NOT NULL
            AND COALESCE(lp_pay.paid_since_promise, 0) >= COALESCE(lp.promised_amount, lp.balance_at_entry, 0)
          ),
          'has_open_unfulfilled_promise', (
            o.status <> 'cancelled'
            AND NOT COALESCE(o.is_in_bin, false)
            AND NOT COALESCE(o.is_removed, false)
            AND GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) > 0
            AND lp.promised_date IS NOT NULL
            AND COALESCE(lp_pay.paid_since_promise, 0) < COALESCE(lp.promised_amount, lp.balance_at_entry, 0)
          ),
          'next_followup_date', lf.next_followup_date,
          'last_followup_at', lf.created_at,
          'last_followup_by_name', lf.created_by_name,
          'last_followup_by_role', lf.created_by_role,
          'last_entry_kind', lf.entry_kind,
          'last_customer_response', lf.customer_response,
          'is_followup_due_today', (
            o.status <> 'cancelled'
            AND NOT COALESCE(o.is_in_bin, false)
            AND NOT COALESCE(o.is_removed, false)
            AND GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) > 0
            AND (
              (
                lf.next_followup_date IS NOT NULL
                AND lf.next_followup_date <= v_ist_today
                AND NOT (
                  lp.promised_date IS NOT NULL
                  AND COALESCE(lp_pay.paid_since_promise, 0) >= COALESCE(lp.promised_amount, lp.balance_at_entry, 0)
                  AND lp_pay.last_payment_at IS NOT NULL
                  AND lp_pay.last_payment_at >= lf.created_at
                )
              )
              OR (
                lp.promised_date IS NOT NULL
                AND lp.promised_date = v_ist_today
                AND COALESCE(lp_pay.paid_since_promise, 0) < COALESCE(lp.promised_amount, lp.balance_at_entry, 0)
              )
            )
          ),
          'is_promise_overdue', (
            o.status <> 'cancelled'
            AND NOT COALESCE(o.is_in_bin, false)
            AND NOT COALESCE(o.is_removed, false)
            AND GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) > 0
            AND lp.promised_date IS NOT NULL
            AND COALESCE(lp_pay.paid_since_promise, 0) < COALESCE(lp.promised_amount, lp.balance_at_entry, 0)
            AND lp.promised_date < v_ist_today
          )
        )
        FROM (
          SELECT
            COUNT(*) AS followup_count,
            COUNT(*) FILTER (WHERE f.promised_date IS NOT NULL) AS promise_count,
            COUNT(*) FILTER (WHERE f.is_extension) AS extension_count
          FROM public.order_payment_followups f
          WHERE f.order_id = o.id
        ) stats
        LEFT JOIN LATERAL (
          SELECT
            f1.next_followup_date,
            f1.created_at,
            f1.created_by_name,
            f1.created_by_role,
            f1.entry_kind,
            f1.customer_response
          FROM public.order_payment_followups f1
          WHERE f1.order_id = o.id
          ORDER BY f1.sequence_no DESC, f1.created_at DESC
          LIMIT 1
        ) lf ON true
        LEFT JOIN LATERAL (
          SELECT
            f2.promised_amount,
            f2.promised_date,
            f2.balance_at_entry,
            f2.created_at
          FROM public.order_payment_followups f2
          WHERE f2.order_id = o.id
            AND f2.promised_date IS NOT NULL
          ORDER BY f2.sequence_no DESC, f2.created_at DESC
          LIMIT 1
        ) lp ON true
        LEFT JOIN LATERAL (
          SELECT
            COALESCE(SUM(op.amount_received), 0) AS paid_since_promise,
            MAX(op.received_at) AS last_payment_at
          FROM public.order_payments op
          WHERE op.order_id = o.id
            AND lp.created_at IS NOT NULL
            AND op.received_at >= lp.created_at
        ) lp_pay ON true
        )
      END,
      'order_items', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', oi.id,
            'order_id', oi.order_id,
            'product_id', oi.product_id,
            'product_name_snapshot', oi.product_name_snapshot,
            'brand_snapshot', oi.brand_snapshot,
            'model_snapshot', oi.model_snapshot,
            'sku_snapshot', oi.sku_snapshot,
            'quantity', oi.quantity,
            'unit_price', CASE
              WHEN v_role = 'inventory_staff' THEN NULL
              ELSE oi.unit_price
            END,
            'line_total', CASE
              WHEN v_role = 'inventory_staff' THEN NULL
              ELSE oi.line_total
            END,
            'cost_price_snapshot', CASE
              WHEN v_role IN ('superadmin', 'admin', 'account') THEN oi.cost_price_snapshot
              ELSE NULL
            END,
            'created_at', oi.created_at
          ) ORDER BY oi.created_at ASC
        )
        FROM public.order_items oi
        WHERE oi.order_id = o.id
      ), '[]'::jsonb)
    )
  ), '[]'::jsonb)
  INTO v_orders
  FROM (
    SELECT o_inner.*
    FROM public.orders o_inner
    WHERE
      (v_role != 'inventory_staff' OR (
        o_inner.is_in_bin = false AND o_inner.is_removed = false AND o_inner.status != 'cancelled'
      ))
      AND (v_role != 'engineer' OR (
        o_inner.is_in_bin = false AND o_inner.is_removed = false AND (
          o_inner.assigned_engineer_id = v_actor_id OR
          o_inner.created_by = v_actor_id OR
          (o_inner.assigned_engineer_id IS NULL AND o_inner.status IN ('new', 'processing'))
        )
      ))
      AND (v_role NOT IN ('technical', 'hr') OR (
        o_inner.is_in_bin = false AND o_inner.is_removed = false
      ))
      AND (v_role != 'account' OR (
        o_inner.is_in_bin = false AND o_inner.is_removed = false
      ))
      AND (p_status IS NULL OR o_inner.status = p_status)
    ORDER BY o_inner.created_at DESC
    LIMIT v_effective_limit
    OFFSET v_effective_offset
  ) o;

  RETURN jsonb_build_object(
    'orders', v_orders,
    'total_count', v_total_count,
    'has_more', v_has_more,
    'limit', p_limit,
    'offset', v_effective_offset,
    'role', v_role
  );
END;
$$;
$mig1_ddl$;

  REVOKE ALL ON FUNCTION public.get_admin_orders(text, integer, integer) FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.get_admin_orders(text, integer, integer) TO authenticated;
END $mig1_guard$;

COMMIT;
