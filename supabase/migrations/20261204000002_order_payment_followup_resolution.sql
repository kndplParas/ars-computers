-- ============================================================================
-- ARS Computers — Additive Order Payment Follow-up Resolution & Dashboard Badge
-- Migration: 20261204000002_order_payment_followup_resolution.sql
-- ============================================================================
-- OBJECTIVES (Additive — preserves 20261204000001_order_payment_followups.sql):
-- 1. Add explicit, append-only `resolution_outcome` column and
--    `'followup_completed'` entry kind to `public.order_payment_followups`:
--    - 'pending'                 : Open/unresolved follow-up or bare promise
--    - 'next_followup_scheduled' : Outcome recorded + future next_followup_date
--    - 'reason_recorded'         : Customer reason & contact outcome recorded
--    - 'completed'               : Explicitly marked completed with notes
-- 2. Keep all historical entries 100% immutable (existing BEFORE UPDATE OR DELETE
--    and BEFORE TRUNCATE triggers preserved).
-- 3. Add role-protected SECURITY DEFINER RPC `public.get_orders_followup_badge_status()`
--    evaluating Asia/Kolkata unresolved follow-up state strictly on the server for
--    ('superadmin', 'admin', 'hr', 'account') while rejecting restricted roles
--    ('technical', 'engineer', 'inventory_staff') with SQLSTATE 42501.
-- 4. Update `public.record_order_payment_followup`, `public.get_order_payment_followups`,
--    and `public.get_admin_orders` to support explicit resolution lifecycle without
--    altering existing actual-payment permissions/ledgers or customer PII redaction.
-- 5. Add `public.order_payment_followups` to `supabase_realtime` if available.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADDITIVE RESOLUTION COLUMNS & CONSTRAINTS ON order_payment_followups
-- ----------------------------------------------------------------------------
ALTER TABLE public.order_payment_followups
  ADD COLUMN IF NOT EXISTS resolution_outcome TEXT NOT NULL DEFAULT 'pending';

DO $$
BEGIN
  ALTER TABLE public.order_payment_followups
    DROP CONSTRAINT IF EXISTS order_payment_followups_resolution_outcome_check;
  ALTER TABLE public.order_payment_followups
    ADD CONSTRAINT order_payment_followups_resolution_outcome_check
    CHECK (resolution_outcome IN ('pending', 'next_followup_scheduled', 'reason_recorded', 'completed'));

  ALTER TABLE public.order_payment_followups
    DROP CONSTRAINT IF EXISTS chk_order_payment_followups_schedule_requires_date;
  ALTER TABLE public.order_payment_followups
    ADD CONSTRAINT chk_order_payment_followups_schedule_requires_date
    CHECK (
      resolution_outcome <> 'next_followup_scheduled'
      OR next_followup_date IS NOT NULL
    );

  ALTER TABLE public.order_payment_followups
    DROP CONSTRAINT IF EXISTS order_payment_followups_entry_kind_check;
  ALTER TABLE public.order_payment_followups
    ADD CONSTRAINT order_payment_followups_entry_kind_check
    CHECK (
      entry_kind IN (
        'initial_promise',
        'followup_call',
        'promise_extension',
        'payment_reminder',
        'dispute_or_hold',
        'followup_completed'
      )
    );
END $$;

CREATE INDEX IF NOT EXISTS idx_order_payment_followups_resolution
  ON public.order_payment_followups (order_id, resolution_outcome, sequence_no DESC);

-- ----------------------------------------------------------------------------
-- 2. EXTEND order_activities ACTIVITY TYPE CHECK CONSTRAINT (Additive)
-- ----------------------------------------------------------------------------
-- Preserves all existing/legacy activity types across active RPCs and adds
-- ORDER_PAYMENT_FOLLOWUP_RESOLVED and ORDER_PAYMENT_FOLLOWUP_COMPLETED.
DO $$
BEGIN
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
      'ORDER_PAYMENT_PROMISE_EXTENDED'::text,
      'ORDER_PAYMENT_FOLLOWUP_RESOLVED'::text,
      'ORDER_PAYMENT_FOLLOWUP_COMPLETED'::text
    ]));
END $$;

-- ----------------------------------------------------------------------------
-- 3. HELPER FUNCTION: Server-Side Per-Order Follow-up State Evaluation (IST)
-- ----------------------------------------------------------------------------
-- Evaluates one order's persisted follow-up state without requiring callers to
-- open Orders & Sales. Kept internal/revoked from direct anon/public usage.
CREATE OR REPLACE FUNCTION public.compute_order_followup_state(
  p_order_id UUID,
  p_order_status TEXT,
  p_is_in_bin BOOLEAN,
  p_is_removed BOOLEAN,
  p_total_amount NUMERIC,
  p_paid_amount NUMERIC,
  p_ist_today DATE DEFAULT (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_is_excluded BOOLEAN;
  v_outstanding NUMERIC(12, 2);
  v_followup_count INTEGER := 0;
  v_promise_count INTEGER := 0;
  v_extension_count INTEGER := 0;

  v_lf RECORD;
  v_lp RECORD;
  v_paid_since_promise NUMERIC(12, 2) := 0;
  v_last_payment_at TIMESTAMPTZ := NULL;
  v_last_order_payment_at TIMESTAMPTZ := NULL;

  v_lp_target NUMERIC(12, 2) := 0;
  v_lp_fulfilled BOOLEAN := false;
  v_is_post_payment_thread BOOLEAN := false;
  v_has_post_payment_unresolved BOOLEAN := false;
  v_is_unresolved BOOLEAN := false;
  v_is_due_today BOOLEAN := false;
  v_is_overdue BOOLEAN := false;
BEGIN
  v_is_excluded := (
    p_order_status = 'cancelled'
    OR COALESCE(p_is_in_bin, false)
    OR COALESCE(p_is_removed, false)
  );
  v_outstanding := GREATEST(0, COALESCE(p_total_amount, 0) - COALESCE(p_paid_amount, 0));

  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE f.promised_date IS NOT NULL),
    COUNT(*) FILTER (WHERE f.is_extension)
  INTO v_followup_count, v_promise_count, v_extension_count
  FROM public.order_payment_followups f
  WHERE f.order_id = p_order_id;

  SELECT
    f.id,
    f.sequence_no,
    f.entry_kind,
    f.resolution_outcome,
    f.next_followup_date,
    f.promised_date,
    f.customer_response,
    f.created_at,
    f.created_by_name,
    f.created_by_role
  INTO v_lf
  FROM public.order_payment_followups f
  WHERE f.order_id = p_order_id
  ORDER BY f.sequence_no DESC, f.created_at DESC
  LIMIT 1;

  SELECT
    f.id,
    f.sequence_no,
    f.promised_amount,
    f.promised_date,
    f.balance_at_entry,
    f.created_at
  INTO v_lp
  FROM public.order_payment_followups f
  WHERE f.order_id = p_order_id
    AND f.promised_date IS NOT NULL
  ORDER BY f.sequence_no DESC, f.created_at DESC
  LIMIT 1;

  SELECT MAX(op.received_at)
  INTO v_last_order_payment_at
  FROM public.order_payments op
  WHERE op.order_id = p_order_id;

  IF v_lp.id IS NOT NULL THEN
    SELECT
      COALESCE(SUM(op.amount_received), 0),
      MAX(op.received_at)
    INTO v_paid_since_promise, v_last_payment_at
    FROM public.order_payments op
    WHERE op.order_id = p_order_id
      AND op.received_at >= v_lp.created_at;

    v_lp_target := COALESCE(v_lp.promised_amount, v_lp.balance_at_entry, 0);
    v_lp_fulfilled := (v_lp_target > 0 AND v_paid_since_promise >= v_lp_target)
      OR (v_lp_target = 0 AND v_outstanding <= 0);
  END IF;

  IF v_is_excluded OR v_lf.id IS NULL THEN
    v_is_unresolved := false;
    v_is_due_today := false;
    v_is_overdue := false;
    v_has_post_payment_unresolved := false;
  ELSIF v_outstanding <= 0 THEN
    -- Fully paid orders stop ordinary collection reminders. Only a separate valid
    -- post-payment follow-up thread (logged after final payment, or a dispute_or_hold
    -- thread on a settled order with zero payment-ledger rows) stays active until resolved.
    IF v_last_order_payment_at IS NOT NULL THEN
      v_is_post_payment_thread := (v_lf.created_at > v_last_order_payment_at);
    ELSE
      SELECT EXISTS (
        SELECT 1
        FROM public.order_payment_followups f_post
        WHERE f_post.order_id = p_order_id
          AND f_post.entry_kind = 'dispute_or_hold'
          AND f_post.sequence_no <= v_lf.sequence_no
      ) INTO v_is_post_payment_thread;
    END IF;

    IF NOT v_is_post_payment_thread THEN
      v_is_unresolved := false;
      v_is_due_today := false;
      v_has_post_payment_unresolved := false;
    ELSIF v_lf.resolution_outcome = 'completed' OR v_lf.entry_kind = 'followup_completed' THEN
      v_is_unresolved := false;
      v_is_due_today := false;
      v_has_post_payment_unresolved := false;
    ELSIF v_lf.resolution_outcome = 'next_followup_scheduled' THEN
      IF v_lf.next_followup_date IS NULL OR v_lf.next_followup_date <= p_ist_today THEN
        v_is_unresolved := true;
        v_is_due_today := true;
      ELSE
        v_is_unresolved := false;
        v_is_due_today := false;
      END IF;
      v_has_post_payment_unresolved := v_is_unresolved;
    ELSIF v_lf.resolution_outcome = 'reason_recorded' THEN
      IF v_lf.next_followup_date IS NOT NULL AND v_lf.next_followup_date <= p_ist_today THEN
        v_is_unresolved := true;
        v_is_due_today := true;
      ELSE
        v_is_unresolved := false;
        v_is_due_today := false;
      END IF;
      v_has_post_payment_unresolved := v_is_unresolved;
    ELSE
      -- 'pending' post-payment follow-up stays unresolved regardless of next_followup_date
      v_is_unresolved := true;
      v_is_due_today := (v_lf.next_followup_date IS NULL OR v_lf.next_followup_date <= p_ist_today);
      v_has_post_payment_unresolved := true;
    END IF;
    v_is_overdue := false;
  ELSE
    -- Outstanding unpaid balance exists (includes active, completion_requested, and completed orders).
    IF v_lf.resolution_outcome = 'completed' OR v_lf.entry_kind = 'followup_completed' THEN
      v_is_unresolved := false;
      v_is_due_today := false;
      v_is_overdue := false;
    ELSIF v_lf.resolution_outcome = 'reason_recorded' THEN
      -- Explicit reason/outcome resolved the alert unless a follow-up date on the row itself is due now.
      IF v_lf.next_followup_date IS NOT NULL AND v_lf.next_followup_date <= p_ist_today THEN
        v_is_unresolved := true;
        v_is_due_today := true;
      ELSE
        v_is_unresolved := false;
        v_is_due_today := false;
      END IF;
      v_is_overdue := (
        v_lf.next_followup_date IS NOT NULL
        AND v_lf.next_followup_date <= p_ist_today
        AND v_lp.id IS NOT NULL
        AND NOT v_lp_fulfilled
        AND v_lp.promised_date < p_ist_today
      );
    ELSIF v_lf.resolution_outcome = 'next_followup_scheduled' THEN
      -- Future scheduled follow-up suppresses active alert until scheduled IST date arrives.
      IF v_lf.next_followup_date IS NULL OR v_lf.next_followup_date <= p_ist_today THEN
        v_is_unresolved := true;
        v_is_due_today := true;
      ELSE
        v_is_unresolved := false;
        v_is_due_today := false;
      END IF;

      v_is_overdue := (
        v_lp.id IS NOT NULL
        AND NOT v_lp_fulfilled
        AND v_lp.promised_date < p_ist_today
        AND (v_lf.next_followup_date IS NULL OR v_lf.next_followup_date <= p_ist_today)
      );
    ELSE
      -- 'pending': Opening an order, viewing history, partial payments, or merely recording
      -- a bare promise with resolution_outcome = 'pending' NEVER auto-resolves a pending follow-up.
      v_is_unresolved := true;
      v_is_due_today := (
        (v_lf.next_followup_date IS NOT NULL AND v_lf.next_followup_date <= p_ist_today)
        OR (v_lp.id IS NOT NULL AND v_lp.promised_date = p_ist_today AND NOT v_lp_fulfilled)
      );
      v_is_overdue := (
        v_lp.id IS NOT NULL
        AND NOT v_lp_fulfilled
        AND v_lp.promised_date < p_ist_today
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'ist_today', p_ist_today,
    'outstanding_balance', v_outstanding,
    'is_eligible', (NOT v_is_excluded AND v_outstanding > 0),
    'followup_count', v_followup_count,
    'promise_count', v_promise_count,
    'extension_count', v_extension_count,
    'latest_promised_amount', v_lp.promised_amount,
    'latest_promised_date', v_lp.promised_date,
    'latest_promise_paid_amount', CASE WHEN v_lp.id IS NULL THEN NULL ELSE v_paid_since_promise END,
    'latest_promise_remaining_amount', CASE
      WHEN v_lp.id IS NULL THEN NULL
      ELSE GREATEST(0, v_lp_target - v_paid_since_promise)
    END,
    'is_latest_promise_fulfilled', v_lp_fulfilled,
    'has_open_unfulfilled_promise', (
      NOT v_is_excluded
      AND v_outstanding > 0
      AND v_lp.id IS NOT NULL
      AND NOT v_lp_fulfilled
    ),
    'next_followup_date', v_lf.next_followup_date,
    'last_followup_at', v_lf.created_at,
    'last_followup_by_name', v_lf.created_by_name,
    'last_followup_by_role', v_lf.created_by_role,
    'last_entry_kind', v_lf.entry_kind,
    'last_customer_response', v_lf.customer_response,
    'last_resolution_outcome', v_lf.resolution_outcome,
    'latest_resolution_outcome', v_lf.resolution_outcome,
    'has_post_payment_unresolved', v_has_post_payment_unresolved,
    'is_followup_unresolved', v_is_unresolved,
    'is_followup_due_today', v_is_due_today,
    'is_promise_overdue', v_is_overdue
  );
END;
$$;

REVOKE ALL ON FUNCTION public.compute_order_followup_state(UUID, TEXT, BOOLEAN, BOOLEAN, NUMERIC, NUMERIC, DATE) FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. UPDATE RPC: public.record_order_payment_followup (With Explicit Outcomes)
-- ----------------------------------------------------------------------------
-- Drop 7-arg signature safely only before recreating 8-arg signature (with DEFAULT
-- on 8th arg so existing 7-arg callers continue working seamlessly).
DROP FUNCTION IF EXISTS public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.record_order_payment_followup(
  p_order_id UUID,
  p_entry_kind TEXT DEFAULT 'followup_call',
  p_promised_amount NUMERIC DEFAULT NULL,
  p_promised_date DATE DEFAULT NULL,
  p_next_followup_date DATE DEFAULT NULL,
  p_customer_response TEXT DEFAULT NULL,
  p_call_notes TEXT DEFAULT NULL,
  p_resolution_outcome TEXT DEFAULT 'pending'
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
  v_clean_outcome TEXT;
  v_clean_response TEXT;
  v_clean_notes TEXT;
  v_clean_promised_amount NUMERIC(12, 2);
  v_ist_today DATE := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;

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
  v_has_open_post_payment_followup BOOLEAN := false;
  v_last_payment_at TIMESTAMPTZ := NULL;
BEGIN
  -- 1. Authenticate caller
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Strictly enforce role scope: superadmin, admin, hr, account ONLY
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

  -- 4. Suppress follow-ups for cancelled, binned, and removed orders
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'Validation error: Cannot record payment follow-up for a cancelled order.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
    RAISE EXCEPTION 'Validation error: Cannot record payment follow-up for a binned or removed order.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_remaining_balance := GREATEST(0, COALESCE(v_order.total_amount, 0) - COALESCE(v_order.paid_amount, 0));

  -- Clean entry kind and resolution outcome early to evaluate paid-order separate follow-up rules
  v_clean_kind := pg_catalog.btrim(pg_catalog.lower(COALESCE(p_entry_kind, 'followup_call')));
  IF v_clean_kind NOT IN (
    'initial_promise',
    'followup_call',
    'promise_extension',
    'payment_reminder',
    'dispute_or_hold',
    'followup_completed'
  ) THEN
    RAISE EXCEPTION 'Validation error: Invalid follow-up entry type "%".', p_entry_kind
      USING ERRCODE = 'check_violation';
  END IF;

  v_clean_outcome := pg_catalog.btrim(pg_catalog.lower(COALESCE(p_resolution_outcome, 'pending')));
  IF v_clean_outcome NOT IN ('pending', 'next_followup_scheduled', 'reason_recorded', 'completed') THEN
    RAISE EXCEPTION 'Validation error: Invalid resolution outcome "%".', p_resolution_outcome
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_clean_kind = 'followup_completed' THEN
    v_clean_outcome := 'completed';
  ELSIF v_clean_outcome = 'completed'
    AND p_promised_date IS NULL
    AND (
      p_entry_kind IS NULL
      OR pg_catalog.btrim(p_entry_kind) = ''
      OR v_clean_kind IN ('initial_promise', 'followup_call')
    ) THEN
    v_clean_kind := 'followup_completed';
  END IF;

  -- On fully paid orders, never accept payment promises; only allow closing/recording
  -- a separate valid post-payment follow-up reason (dispute_or_hold / reason_recorded / completed).
  IF v_remaining_balance <= 0 THEN
    IF p_promised_amount IS NOT NULL OR p_promised_date IS NOT NULL OR v_clean_kind IN ('initial_promise', 'promise_extension') THEN
      RAISE EXCEPTION 'Validation error: Cannot record a payment promise for a fully paid order.'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT MAX(op.received_at) INTO v_last_payment_at
    FROM public.order_payments op
    WHERE op.order_id = p_order_id;

    SELECT EXISTS (
      SELECT 1
      FROM public.order_payment_followups f
      WHERE f.order_id = p_order_id
        AND f.resolution_outcome <> 'completed'
        AND f.entry_kind <> 'followup_completed'
        AND (
          (v_last_payment_at IS NOT NULL AND f.created_at > v_last_payment_at)
          OR (
            v_last_payment_at IS NULL
            AND EXISTS (
              SELECT 1
              FROM public.order_payment_followups f_post
              WHERE f_post.order_id = p_order_id
                AND f_post.entry_kind = 'dispute_or_hold'
                AND f_post.sequence_no <= f.sequence_no
            )
          )
        )
        AND f.sequence_no = (
          SELECT MAX(f2.sequence_no)
          FROM public.order_payment_followups f2
          WHERE f2.order_id = p_order_id
        )
    ) INTO v_has_open_post_payment_followup;

    IF NOT v_has_open_post_payment_followup AND v_clean_kind <> 'dispute_or_hold' THEN
      RAISE EXCEPTION 'Validation error: Order has no remaining unpaid balance.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- 5. Validate notes, customer response, dates, and outcome requirements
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

  IF v_clean_outcome = 'next_followup_scheduled' THEN
    IF p_next_followup_date IS NULL OR p_next_followup_date <= v_ist_today THEN
      RAISE EXCEPTION 'Validation error: Next follow-up date must be a valid future date (after today IST) when scheduling the next follow-up.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_clean_outcome = 'reason_recorded' THEN
    IF v_clean_response IS NULL OR pg_catalog.char_length(v_clean_response) < 3 THEN
      RAISE EXCEPTION 'Validation error: Meaningful customer response/reason (at least 3 characters) is required when resolving with reason recorded.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_clean_outcome = 'completed' THEN
    IF pg_catalog.char_length(v_clean_notes) < 5 THEN
      RAISE EXCEPTION 'Validation error: Completion notes/reason (at least 5 characters) are required to mark a follow-up completed.'
        USING ERRCODE = 'check_violation';
    END IF;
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
    resolution_outcome,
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
    v_clean_outcome,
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
    WHEN v_clean_outcome = 'completed' THEN 'ORDER_PAYMENT_FOLLOWUP_COMPLETED'
    WHEN v_is_extension THEN 'ORDER_PAYMENT_PROMISE_EXTENDED'
    WHEN v_clean_outcome IN ('next_followup_scheduled', 'reason_recorded') THEN 'ORDER_PAYMENT_FOLLOWUP_RESOLVED'
    ELSE 'ORDER_PAYMENT_FOLLOWUP_LOGGED'
  END;

  v_activity_summary := CASE
    WHEN v_clean_outcome = 'completed' THEN
      'Collection follow-up marked COMPLETED: ' || pg_catalog.left(v_clean_notes, 200)
    WHEN v_is_extension THEN
      'Payment promise extended to ' || p_promised_date::text ||
      COALESCE(' (₹' || v_clean_promised_amount::text || ')', '') ||
      COALESCE(' from ' || v_prev_promised_date::text, '') ||
      CASE WHEN v_clean_outcome <> 'pending' THEN ' [' || v_clean_outcome || ']' ELSE '' END
    WHEN p_promised_date IS NOT NULL THEN
      'Payment promise recorded for ' || p_promised_date::text ||
      COALESCE(' (₹' || v_clean_promised_amount::text || ')', '') ||
      CASE WHEN v_clean_outcome <> 'pending' THEN ' [' || v_clean_outcome || ']' ELSE '' END
    ELSE
      'Payment follow-up logged (' || v_clean_kind || ' • ' || v_clean_outcome || ')' ||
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
      'resolution_outcome', v_clean_outcome,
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
      'resolution_outcome', v_clean_outcome,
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
      'resolution_outcome', v_clean_outcome,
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

REVOKE ALL ON FUNCTION public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_payment_followup(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. UPDATE RPC: public.get_order_payment_followups (Expose resolution_outcome)
-- ----------------------------------------------------------------------------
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
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_role := public.get_staff_role();
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Payment follow-up history is restricted to Superadmin, Admin, HR, and Accounts.'
      USING ERRCODE = '42501';
  END IF;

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
        'resolution_outcome', f.resolution_outcome,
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

REVOKE ALL ON FUNCTION public.get_order_payment_followups(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_order_payment_followups(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. UPDATE RPC: public.get_admin_orders (Uses compute_order_followup_state)
-- ----------------------------------------------------------------------------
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
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_role := public.get_staff_role();
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'Access denied: Active staff authorization required.'
      USING ERRCODE = '42501';
  END IF;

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

  v_effective_offset := GREATEST(COALESCE(p_offset, 0), 0);
  v_effective_limit := CASE
    WHEN p_limit IS NOT NULL AND p_limit > 0 THEN p_limit
    ELSE v_total_count
  END;
  v_has_more := (v_effective_offset + v_effective_limit) < v_total_count;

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
        ELSE public.compute_order_followup_state(
          o.id,
          o.status,
          o.is_in_bin,
          o.is_removed,
          o.total_amount,
          o.paid_amount,
          v_ist_today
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

REVOKE ALL ON FUNCTION public.get_admin_orders(text, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_admin_orders(text, integer, integer) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. SERVER-SIDE DASHBOARD BADGE RPC: public.get_orders_followup_badge_status
-- ----------------------------------------------------------------------------
-- Returns aggregate unresolved/due-today/overdue counts across all orders with
-- persisted follow-up rows without requiring the caller to open Orders & Sales.
-- Strictly restricted to ('superadmin', 'admin', 'hr', 'account').
CREATE OR REPLACE FUNCTION public.get_orders_followup_badge_status()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_ist_today DATE := (pg_catalog.now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_unresolved_count INTEGER := 0;
  v_overdue_count INTEGER := 0;
  v_due_today_count INTEGER := 0;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  v_role := public.get_staff_role();
  IF v_role IS NULL OR v_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Orders follow-up badge summary is restricted to Superadmin, Admin, HR, and Accounts.'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE COALESCE((state->>'is_followup_unresolved')::boolean, false)),
    COUNT(*) FILTER (WHERE COALESCE((state->>'is_promise_overdue')::boolean, false)),
    COUNT(*) FILTER (WHERE COALESCE((state->>'is_followup_due_today')::boolean, false))
  INTO v_unresolved_count, v_overdue_count, v_due_today_count
  FROM (
    SELECT
      public.compute_order_followup_state(
        o.id,
        o.status,
        o.is_in_bin,
        o.is_removed,
        o.total_amount,
        o.paid_amount,
        v_ist_today
      ) AS state
    FROM public.orders o
    WHERE o.status <> 'cancelled'
      AND COALESCE(o.is_in_bin, false) = false
      AND COALESCE(o.is_removed, false) = false
      AND EXISTS (
        SELECT 1
        FROM public.order_payment_followups f
        WHERE f.order_id = o.id
      )
  ) eval;

  RETURN pg_catalog.jsonb_build_object(
    'has_unresolved_followups', (v_unresolved_count > 0),
    'unresolved_count', v_unresolved_count,
    'overdue_count', v_overdue_count,
    'due_today_count', v_due_today_count,
    'ist_today', v_ist_today,
    'role', v_role
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_orders_followup_badge_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_orders_followup_badge_status() TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. REALTIME PUBLICATION SUPPORT (Idempotent, if supabase_realtime exists)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'order_payment_followups'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.order_payment_followups;
    END IF;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
