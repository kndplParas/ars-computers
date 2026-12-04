-- ============================================================================
-- ARS Computers — Order-Level Append-Only Notepad
-- Migration: 20261204000003_order_notepad.sql
-- ============================================================================
-- OBJECTIVES:
-- 1. Create dedicated append-only public.order_notepad_entries table referencing
--    public.orders(id) ON DELETE RESTRICT. Zero mutation to orders, order_payments,
--    order_payment_followups, payment_status or any financial field.
-- 2. Enforce database-level immutability (BEFORE UPDATE OR DELETE / TRUNCATE
--    triggers) so a saved note can never be edited or deleted.
-- 3. Lock down direct table access (RLS enabled + revoke PUBLIC/anon/authenticated);
--    every read/write flows through SECURITY DEFINER RPCs.
-- 4. Add SECURE RPCs:
--      public.get_order_notepad_entries(p_order_id UUID)
--      public.record_order_notepad_entry(p_order_id UUID, p_note_text TEXT,
--                                        p_client_token UUID DEFAULT NULL)
-- 5. Access mirrors the existing Order Details visibility matrix exactly:
--      - superadmin, admin                : all orders (incl. bin/removed)
--      - technical, hr, account           : non-bin, non-removed orders
--      - engineer                         : assigned/created scope, non-bin/non-removed
--      - inventory_staff                  : non-bin, non-removed, non-cancelled
--    Unknown/inactive roles are denied with SQLSTATE 42501.
-- 6. Server-generated timestamps (clock_timestamp) are authoritative; the client
--    cannot supply or alter created_at. A unique client_token makes retries
--    idempotent (prevents accidental duplicate submissions) without deduplicating
--    intentional follow-up saves of identical text.
-- 7. Dual audit trail (order_activities + permanent audit_logs) compatible with the
--    existing ARS order audit architecture.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. TABLE: public.order_notepad_entries (Append-Only Note History)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_notepad_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  sequence_no INTEGER NOT NULL CHECK (sequence_no >= 1),
  note_text TEXT NOT NULL CHECK (
    char_length(btrim(note_text)) >= 1
    AND char_length(note_text) <= 10000
  ),
  client_token UUID,
  created_by UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  created_by_name TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  created_by_employee_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT uq_order_notepad_entries_order_seq UNIQUE (order_id, sequence_no)
);

CREATE INDEX IF NOT EXISTS idx_order_notepad_entries_order_seq
  ON public.order_notepad_entries (order_id, sequence_no ASC, created_at ASC);

-- Idempotency guard: the same client save attempt can never produce two rows.
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_notepad_entries_client_token
  ON public.order_notepad_entries (order_id, client_token)
  WHERE client_token IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. IMMUTABILITY & ZERO DIRECT ACCESS LOCKDOWN
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_protect_order_notepad_entries_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Order notepad entries are append-only and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_order_notepad_entries_immutability ON public.order_notepad_entries;
CREATE TRIGGER trg_protect_order_notepad_entries_immutability
  BEFORE UPDATE OR DELETE ON public.order_notepad_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_order_notepad_entries_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_order_notepad_entries_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Order notepad entries cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_order_notepad_entries_truncate ON public.order_notepad_entries;
CREATE TRIGGER trg_prevent_order_notepad_entries_truncate
  BEFORE TRUNCATE ON public.order_notepad_entries
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_order_notepad_entries_truncate();

ALTER TABLE public.order_notepad_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.order_notepad_entries FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. EXTEND order_activities ACTIVITY TYPE CHECK CONSTRAINT (Additive)
-- ----------------------------------------------------------------------------
-- Preserves every existing activity type and adds ORDER_NOTEPAD_NOTE_ADDED.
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
      'ORDER_PAYMENT_FOLLOWUP_COMPLETED'::text,
      'ORDER_NOTEPAD_NOTE_ADDED'::text
    ]));
END $$;

-- ----------------------------------------------------------------------------
-- 4. SECURE RPC: public.get_order_notepad_entries
-- ----------------------------------------------------------------------------
-- Returns the complete chronological (oldest → newest) append-only note history
-- for one order, subject to exact Order Details visibility parity.
CREATE OR REPLACE FUNCTION public.get_order_notepad_entries(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_order RECORD;
  v_notes JSONB;
BEGIN
  -- 1. Authenticate caller
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify active staff role
  v_role := public.get_staff_role();
  IF v_role IS NULL OR v_role NOT IN (
    'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account', 'inventory_staff'
  ) THEN
    RAISE EXCEPTION 'Access denied: Active staff authorization required.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Resolve target order
  SELECT id, status, is_in_bin, is_removed, assigned_engineer_id, created_by
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales order not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  -- 4. Exact order-visibility parity with public.get_admin_orders
  IF v_role = 'inventory_staff' THEN
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR v_order.status = 'cancelled' THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_role = 'engineer' THEN
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR NOT (
         v_order.assigned_engineer_id = v_actor_id
         OR v_order.created_by = v_actor_id
         OR (v_order.assigned_engineer_id IS NULL AND v_order.status IN ('new', 'processing'))
       ) THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_role IN ('technical', 'hr', 'account') THEN
    IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  -- superadmin / admin: unrestricted order visibility

  -- 5. Return complete chronological history (oldest first)
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', n.id,
        'order_id', n.order_id,
        'sequence_no', n.sequence_no,
        'note_text', n.note_text,
        'created_by', n.created_by,
        'created_by_name', n.created_by_name,
        'created_by_role', n.created_by_role,
        'created_by_employee_code', n.created_by_employee_code,
        'created_at', n.created_at
      )
      ORDER BY n.sequence_no ASC, n.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_notes
  FROM public.order_notepad_entries n
  WHERE n.order_id = p_order_id;

  RETURN v_notes;
END;
$$;

REVOKE ALL ON FUNCTION public.get_order_notepad_entries(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_order_notepad_entries(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. SECURE RPC: public.record_order_notepad_entry
-- ----------------------------------------------------------------------------
-- Appends a NEW immutable note. Never updates or deletes an existing entry.
-- The optional client_token makes network retries idempotent.
CREATE OR REPLACE FUNCTION public.record_order_notepad_entry(
  p_order_id UUID,
  p_note_text TEXT,
  p_client_token UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_actor_name TEXT;
  v_actor_email TEXT;
  v_actor_code TEXT;
  v_order RECORD;
  v_existing RECORD;
  v_note_id UUID;
  v_next_seq INTEGER;
  v_clean_text TEXT;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  -- 1. Authenticate caller
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify active staff identity and role
  SELECT role, full_name, email, employee_code
  INTO v_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_role IS NULL OR v_role NOT IN (
    'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account', 'inventory_staff'
  ) THEN
    RAISE EXCEPTION 'Access denied: Active staff authorization required.'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Lock the order row (serializes sequence_no assignment)
  SELECT id, status, is_in_bin, is_removed, assigned_engineer_id, created_by
  INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Sales order not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  -- 4. Exact order-visibility parity with public.get_admin_orders
  IF v_role = 'inventory_staff' THEN
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR v_order.status = 'cancelled' THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_role = 'engineer' THEN
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR NOT (
         v_order.assigned_engineer_id = v_actor_id
         OR v_order.created_by = v_actor_id
         OR (v_order.assigned_engineer_id IS NULL AND v_order.status IN ('new', 'processing'))
       ) THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  ELSIF v_role IN ('technical', 'hr', 'account') THEN
    IF COALESCE(v_order.is_in_bin, false) OR COALESCE(v_order.is_removed, false) THEN
      RAISE EXCEPTION 'Access denied: Order is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  -- superadmin / admin: unrestricted order visibility

  -- 5. Server-side validation. Preserve internal/newline whitespace exactly.
  v_clean_text := p_note_text;
  IF v_clean_text IS NULL OR pg_catalog.char_length(pg_catalog.btrim(v_clean_text)) < 1 THEN
    RAISE EXCEPTION 'Validation error: Note text cannot be empty.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.char_length(v_clean_text) > 10000 THEN
    RAISE EXCEPTION 'Validation error: Note text cannot exceed 10000 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- 6. Idempotency: if this exact client attempt already succeeded, return it.
  IF p_client_token IS NOT NULL THEN
    SELECT *
    INTO v_existing
    FROM public.order_notepad_entries
    WHERE order_id = p_order_id
      AND client_token = p_client_token
    LIMIT 1;

    IF FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'duplicate', true,
        'entry', pg_catalog.jsonb_build_object(
          'id', v_existing.id,
          'order_id', v_existing.order_id,
          'sequence_no', v_existing.sequence_no,
          'note_text', v_existing.note_text,
          'created_by', v_existing.created_by,
          'created_by_name', v_existing.created_by_name,
          'created_by_role', v_existing.created_by_role,
          'created_by_employee_code', v_existing.created_by_employee_code,
          'created_at', v_existing.created_at
        )
      );
    END IF;
  END IF;

  -- 7. Assign serialized sequence number under the order row lock
  SELECT COALESCE(MAX(sequence_no), 0) + 1
  INTO v_next_seq
  FROM public.order_notepad_entries
  WHERE order_id = p_order_id;

  -- 8. Append immutable note (server timestamp; client cannot supply created_at)
  INSERT INTO public.order_notepad_entries (
    order_id,
    sequence_no,
    note_text,
    client_token,
    created_by,
    created_by_name,
    created_by_role,
    created_by_employee_code,
    created_at
  ) VALUES (
    p_order_id,
    v_next_seq,
    v_clean_text,
    p_client_token,
    v_actor_id,
    COALESCE(v_actor_name, v_actor_email, 'Staff'),
    v_role,
    v_actor_code,
    v_now
  )
  RETURNING id INTO v_note_id;

  -- 9. Dual audit trail (generic content only; full text lives in dedicated table)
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
    v_role,
    'ORDER_NOTEPAD_NOTE_ADDED',
    'Order notepad note #' || v_next_seq::text || ' added.',
    pg_catalog.jsonb_build_object(
      'notepad_entry_id', v_note_id,
      'sequence_no', v_next_seq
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
    v_role,
    'INSERT',
    'orders',
    p_order_id::text,
    '{}'::jsonb,
    pg_catalog.jsonb_build_object(
      'notepad_entry_id', v_note_id,
      'sequence_no', v_next_seq
    ),
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'duplicate', false,
    'entry', pg_catalog.jsonb_build_object(
      'id', v_note_id,
      'order_id', p_order_id,
      'sequence_no', v_next_seq,
      'note_text', v_clean_text,
      'created_by', v_actor_id,
      'created_by_name', COALESCE(v_actor_name, v_actor_email, 'Staff'),
      'created_by_role', v_role,
      'created_by_employee_code', v_actor_code,
      'created_at', v_now
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_order_notepad_entry(UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_order_notepad_entry(UUID, TEXT, UUID) TO authenticated;

COMMIT;
