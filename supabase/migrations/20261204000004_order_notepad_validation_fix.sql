-- ============================================================================
-- ARS Computers — Order Notepad Validation Hardening
-- Migration: 20261204000004_order_notepad_validation_fix.sql
-- ============================================================================
-- Follow-up to 20261204000003_order_notepad.sql.
--
-- Fixes two real defects found during end-to-end RPC testing:
--
-- 1. Whitespace-only note text was accepted when it contained newlines/tabs.
--    PostgreSQL `btrim(text)` only strips spaces by default, so `btrim(E'\n  ')`
--    still had length 1. Both the table CHECK and the RPC now reject any text
--    that has no non-whitespace character (POSIX [:space:] covers space, tab,
--    newline, carriage return, form feed and vertical tab).
--
-- 2. Engineer visibility could be bypassed for orders where both
--    `assigned_engineer_id` and `created_by` are NULL. In that case the old
--    predicate evaluated to NULL, `NOT (NULL)` is NULL, and `IF NULL THEN` does
--    NOT raise — so an out-of-scope order (e.g. cancelled) was readable/writable.
--    Scope is now computed explicitly and denied unless it is provably true.
--
-- Append-only behavior is unchanged: this migration adds no update/delete path.
-- The table CHECK is added with NOT VALID so a database that already contains a
-- legacy whitespace-only row is not blocked; every new insert is still checked.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. TABLE CHECK: reject whitespace-only text (new inserts/updates only)
-- ----------------------------------------------------------------------------
ALTER TABLE public.order_notepad_entries
  DROP CONSTRAINT IF EXISTS order_notepad_entries_note_text_check;

ALTER TABLE public.order_notepad_entries
  ADD CONSTRAINT order_notepad_entries_note_text_nonblank_check CHECK (
    note_text ~ '[^[:space:]]'
    AND char_length(note_text) <= 10000
  ) NOT VALID;

-- ----------------------------------------------------------------------------
-- 2. SECURE RPC: public.get_order_notepad_entries (engineer scope fix)
-- ----------------------------------------------------------------------------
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
  v_engineer_scope BOOLEAN;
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
    v_engineer_scope := (
      v_order.assigned_engineer_id = v_actor_id
      OR v_order.created_by = v_actor_id
      OR (v_order.assigned_engineer_id IS NULL AND v_order.status IN ('new', 'processing'))
    );
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR (COALESCE(v_engineer_scope, false) IS NOT TRUE) THEN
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
-- 3. SECURE RPC: public.record_order_notepad_entry (whitespace + scope fix)
-- ----------------------------------------------------------------------------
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
  v_engineer_scope BOOLEAN;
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
    v_engineer_scope := (
      v_order.assigned_engineer_id = v_actor_id
      OR v_order.created_by = v_actor_id
      OR (v_order.assigned_engineer_id IS NULL AND v_order.status IN ('new', 'processing'))
    );
    IF COALESCE(v_order.is_in_bin, false)
       OR COALESCE(v_order.is_removed, false)
       OR (COALESCE(v_engineer_scope, false) IS NOT TRUE) THEN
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

  -- 5. Server-side validation. Preserve internal/newline whitespace exactly,
  --    but reject text that contains no non-whitespace character at all.
  v_clean_text := p_note_text;
  IF v_clean_text IS NULL
     OR v_clean_text !~ '[^[:space:]]' THEN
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
