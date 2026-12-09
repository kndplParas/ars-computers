-- ============================================================================
-- ARS Computers — Enquiry Received Items & Accessories Register
-- Migration: 20261209000001_enquiry_received_items.sql
-- ============================================================================
-- OBJECTIVES:
-- 1. Create dedicated append-only public.enquiry_received_items table
--    referencing public.enquiries(id) ON DELETE RESTRICT.
-- 2. Preserve full audit history of additions, corrections, and removals
--    without ever overwriting or deleting historical receipt records.
-- 3. Lock down direct table access (RLS enabled + revoke PUBLIC/anon/authenticated);
--    all reads and writes go through SECURITY DEFINER RPCs.
-- 4. Mirror existing enquiry permissions:
--      - Authorized roles: superadmin, admin, technical, engineer, hr, account
--      - Denied roles: inventory_staff, unknown/inactive
--      - Engineer scope: assigned_employee_id = actor OR (unassigned AND status = 'new')
--      - Completed/closed/rejected edits: superadmin only
--      - Bin/removed enquiries: denied for edits
-- 5. Support idempotent submissions via client_token under FOR UPDATE lock.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. TABLE: public.enquiry_received_items (Append-Only Receipt Evidence)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.enquiry_received_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  enquiry_id UUID NOT NULL REFERENCES public.enquiries(id) ON DELETE RESTRICT,
  item_group_id UUID NOT NULL DEFAULT gen_random_uuid(),
  supersedes_item_id UUID REFERENCES public.enquiry_received_items(id) ON DELETE RESTRICT,
  action_type TEXT NOT NULL DEFAULT 'ADDED' CHECK (
    action_type IN ('ADDED', 'CORRECTED', 'REMOVED')
  ),
  sequence_no INTEGER NOT NULL CHECK (sequence_no >= 1),
  item_name TEXT NOT NULL CHECK (
    char_length(btrim(item_name)) >= 1
    AND char_length(item_name) <= 160
  ),
  quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 1000),
  condition TEXT NOT NULL CHECK (
    condition IN ('Working', 'Damaged', 'Not Tested')
  ),
  serial_or_identifier TEXT CHECK (
    serial_or_identifier IS NULL
    OR char_length(serial_or_identifier) <= 200
  ),
  remarks TEXT CHECK (
    remarks IS NULL
    OR char_length(remarks) <= 500
  ),
  correction_reason TEXT CHECK (
    correction_reason IS NULL
    OR char_length(correction_reason) <= 500
  ),
  client_token UUID,
  recorded_by UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  recorded_by_name TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL,
  recorded_by_employee_code TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_enquiry_received_items_seq UNIQUE (enquiry_id, sequence_no)
);

CREATE INDEX IF NOT EXISTS idx_enquiry_received_items_enquiry_seq
  ON public.enquiry_received_items (enquiry_id, sequence_no ASC);

CREATE INDEX IF NOT EXISTS idx_enquiry_received_items_supersedes
  ON public.enquiry_received_items (supersedes_item_id)
  WHERE supersedes_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_enquiry_received_items_client_token
  ON public.enquiry_received_items (enquiry_id, client_token)
  WHERE client_token IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. IMMUTABILITY & ZERO DIRECT ACCESS LOCKDOWN
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_protect_enquiry_received_items_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Enquiry received-item records are append-only and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_enquiry_received_items_immutability ON public.enquiry_received_items;
CREATE TRIGGER trg_protect_enquiry_received_items_immutability
  BEFORE UPDATE OR DELETE ON public.enquiry_received_items
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_enquiry_received_items_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_enquiry_received_items_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Enquiry received-item records cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_enquiry_received_items_truncate ON public.enquiry_received_items;
CREATE TRIGGER trg_prevent_enquiry_received_items_truncate
  BEFORE TRUNCATE ON public.enquiry_received_items
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_enquiry_received_items_truncate();

ALTER TABLE public.enquiry_received_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.enquiry_received_items FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. EXTEND enquiry_activities ACTIVITY TYPE CONSTRAINT (Additive)
-- ----------------------------------------------------------------------------
ALTER TABLE public.enquiry_activities DROP CONSTRAINT IF EXISTS enquiry_activities_activity_type_check;
ALTER TABLE public.enquiry_activities ADD CONSTRAINT enquiry_activities_activity_type_check
  CHECK (activity_type IN (
    'system_event',
    'note',
    'status_change',
    'rejection_requested',
    'rejection_reviewed',
    'archived',
    'restored',
    'completion_requested',
    'completion_reviewed',
    'bin_entered',
    'bin_restored',
    'bin_purged',
    'ENQUIRY_ASSIGNED',
    'ENQUIRY_REASSIGNED',
    'ENQUIRY_UNASSIGNED',
    'ENQUIRY_SELF_ASSIGNED',
    'STAFF_AADHAAR_UPDATED',
    'VISIT_SCHEDULED',
    'VISIT_NOTE_ADDED',
    'SERVICE_PROOF_UPLOADED',
    'SERVICE_PROOF_VOIDED',
    'ATTACHMENT_MARKED_CUSTOMER_SHAREABLE',
    'ATTACHMENT_MARKED_INTERNAL',
    'removed',
    'RECEIVED_ITEMS_RECORDED',
    'RECEIVED_ITEM_CORRECTED',
    'RECEIVED_ITEM_REMOVED'
  ));

-- ----------------------------------------------------------------------------
-- 4. SECURE RPC: public.get_enquiry_received_items
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_enquiry_received_items(
  p_enquiry_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_enquiry RECORD;
  v_active_items JSONB;
  v_history JSONB;
  v_has_record BOOLEAN := false;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required: User session not found.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role INTO v_role
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_role IS NULL OR v_role NOT IN (
    'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'
  ) THEN
    RAISE EXCEPTION 'Access denied: Enquiry received items are restricted to authorized administrative staff.'
      USING ERRCODE = '42501';
  END IF;

  SELECT id, status, is_in_bin, is_removed, assigned_employee_id
  INTO v_enquiry
  FROM public.enquiries
  WHERE id = p_enquiry_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Enquiry not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_role <> 'superadmin' THEN
    IF COALESCE(v_enquiry.is_in_bin, false)
       OR v_enquiry.status = 'in_bin'
       OR COALESCE(v_enquiry.is_removed, false) THEN
      RAISE EXCEPTION 'Access denied: Enquiry is outside authorized operational scope.'
        USING ERRCODE = '42501';
    END IF;

    IF v_role = 'engineer' THEN
      IF NOT (
        v_enquiry.assigned_employee_id = v_actor_id
        OR (v_enquiry.assigned_employee_id IS NULL AND v_enquiry.status = 'new')
      ) THEN
        RAISE EXCEPTION 'Access denied: Engineers can only view received items for enquiries within their assigned scope.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.enquiry_received_items WHERE enquiry_id = p_enquiry_id
  ) INTO v_has_record;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', i.id,
        'enquiry_id', i.enquiry_id,
        'item_group_id', i.item_group_id,
        'supersedes_item_id', i.supersedes_item_id,
        'action_type', i.action_type,
        'sequence_no', i.sequence_no,
        'item_name', i.item_name,
        'quantity', i.quantity,
        'condition', i.condition,
        'serial_or_identifier', i.serial_or_identifier,
        'remarks', i.remarks,
        'correction_reason', i.correction_reason,
        'recorded_by', i.recorded_by,
        'recorded_by_name', i.recorded_by_name,
        'recorded_by_role', i.recorded_by_role,
        'recorded_by_employee_code', i.recorded_by_employee_code,
        'recorded_at', i.recorded_at
      )
      ORDER BY i.sequence_no ASC
    ),
    '[]'::jsonb
  )
  INTO v_active_items
  FROM public.enquiry_received_items i
  WHERE i.enquiry_id = p_enquiry_id
    AND i.action_type <> 'REMOVED'
    AND NOT EXISTS (
      SELECT 1
      FROM public.enquiry_received_items c
      WHERE c.supersedes_item_id = i.id
    );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', h.id,
        'enquiry_id', h.enquiry_id,
        'item_group_id', h.item_group_id,
        'supersedes_item_id', h.supersedes_item_id,
        'action_type', h.action_type,
        'sequence_no', h.sequence_no,
        'item_name', h.item_name,
        'quantity', h.quantity,
        'condition', h.condition,
        'serial_or_identifier', h.serial_or_identifier,
        'remarks', h.remarks,
        'correction_reason', h.correction_reason,
        'recorded_by', h.recorded_by,
        'recorded_by_name', h.recorded_by_name,
        'recorded_by_role', h.recorded_by_role,
        'recorded_by_employee_code', h.recorded_by_employee_code,
        'recorded_at', h.recorded_at
      )
      ORDER BY h.sequence_no ASC
    ),
    '[]'::jsonb
  )
  INTO v_history
  FROM public.enquiry_received_items h
  WHERE h.enquiry_id = p_enquiry_id;

  RETURN pg_catalog.jsonb_build_object(
    'enquiry_id', p_enquiry_id,
    'has_record', v_has_record,
    'active_items', v_active_items,
    'history', v_history
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_enquiry_received_items(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_enquiry_received_items(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. SECURE RPC: public.record_enquiry_received_items
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_enquiry_received_items(
  p_enquiry_id UUID,
  p_items JSONB,
  p_client_token UUID DEFAULT NULL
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
  v_enquiry RECORD;
  v_is_approved BOOLEAN := false;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_next_seq INTEGER := 0;
  v_item JSONB;
  v_item_name TEXT;
  v_qty_raw TEXT;
  v_qty INTEGER;
  v_condition TEXT;
  v_serial TEXT;
  v_remarks TEXT;
  v_inserted_ids UUID[] := ARRAY[]::UUID[];
  v_inserted_id UUID;
  v_summary_parts TEXT[] := ARRAY[]::TEXT[];
  v_activity_content TEXT;
BEGIN
  -- 1. Authenticate caller
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to record received items.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email, employee_code
  INTO v_actor_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN (
    'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'
  ) THEN
    RAISE EXCEPTION 'Access denied: Recording received items is restricted to authorized administrative staff.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Lock enquiry row for atomic sequence assignment & idempotency
  SELECT id, status, is_in_bin, is_removed, completion_approved_at, assigned_employee_id
  INTO v_enquiry
  FROM public.enquiries
  WHERE id = p_enquiry_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Enquiry not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  -- 3. Enforce bin, removal, scope, and approval protections
  IF COALESCE(v_enquiry.is_in_bin, false) OR v_enquiry.status = 'in_bin' THEN
    RAISE EXCEPTION 'Cannot record received items for an enquiry currently in the Bin.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_enquiry.is_removed, false) THEN
    RAISE EXCEPTION 'Cannot record received items for a removed enquiry record.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_is_approved := (v_enquiry.completion_approved_at IS NOT NULL OR v_enquiry.status = 'completed');
  IF v_is_approved AND v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Enquiry completion has already been approved. Modifying received items on completed records is restricted to Superadmin.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_enquiry.status IN ('rejected', 'closed') AND v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Modifying received items on closed or rejected enquiries is restricted to Superadmin.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_actor_role = 'engineer' THEN
    IF NOT (
      v_enquiry.assigned_employee_id = v_actor_id
      OR (v_enquiry.assigned_employee_id IS NULL AND v_enquiry.status = 'new')
    ) THEN
      RAISE EXCEPTION 'Access denied: Engineers can only record received items for enquiries within their assigned scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 4. Idempotency check under FOR UPDATE lock
  IF p_client_token IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.enquiry_received_items
    WHERE enquiry_id = p_enquiry_id
      AND client_token = p_client_token
  ) THEN
    RETURN public.get_enquiry_received_items(p_enquiry_id);
  END IF;

  -- 5. Validate p_items JSONB array
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one received item must be provided.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'Cannot record more than 50 received items in a single submission.'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(MAX(sequence_no), 0)
  INTO v_next_seq
  FROM public.enquiry_received_items
  WHERE enquiry_id = p_enquiry_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each received item entry must be a valid object.'
        USING ERRCODE = 'check_violation';
    END IF;

    v_item_name := btrim(COALESCE(v_item->>'item_name', ''));
    IF char_length(v_item_name) < 1 OR char_length(v_item_name) > 160 THEN
      RAISE EXCEPTION 'Item name is required and must be between 1 and 160 characters.'
        USING ERRCODE = 'check_violation';
    END IF;

    v_qty_raw := btrim(COALESCE(v_item->>'quantity', ''));
    IF v_qty_raw !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Quantity for "%" must be a positive whole number.', v_item_name
        USING ERRCODE = 'check_violation';
    END IF;
    v_qty := v_qty_raw::INTEGER;
    IF v_qty < 1 OR v_qty > 1000 THEN
      RAISE EXCEPTION 'Quantity for "%" must be between 1 and 1000.', v_item_name
        USING ERRCODE = 'check_violation';
    END IF;

    v_condition := btrim(COALESCE(v_item->>'condition', ''));
    IF v_condition NOT IN ('Working', 'Damaged', 'Not Tested') THEN
      RAISE EXCEPTION 'Condition for "%" must be Working, Damaged, or Not Tested.', v_item_name
        USING ERRCODE = 'check_violation';
    END IF;

    v_serial := NULLIF(btrim(COALESCE(v_item->>'serial_or_identifier', '')), '');
    IF v_serial IS NOT NULL AND char_length(v_serial) > 200 THEN
      RAISE EXCEPTION 'Serial/identification details for "%" must not exceed 200 characters.', v_item_name
        USING ERRCODE = 'check_violation';
    END IF;

    v_remarks := NULLIF(btrim(COALESCE(v_item->>'remarks', '')), '');
    IF v_remarks IS NOT NULL AND char_length(v_remarks) > 500 THEN
      RAISE EXCEPTION 'Remarks for "%" must not exceed 500 characters.', v_item_name
        USING ERRCODE = 'check_violation';
    END IF;

    v_next_seq := v_next_seq + 1;

    INSERT INTO public.enquiry_received_items (
      enquiry_id,
      action_type,
      sequence_no,
      item_name,
      quantity,
      condition,
      serial_or_identifier,
      remarks,
      client_token,
      recorded_by,
      recorded_by_name,
      recorded_by_role,
      recorded_by_employee_code,
      recorded_at
    ) VALUES (
      p_enquiry_id,
      'ADDED',
      v_next_seq,
      v_item_name,
      v_qty,
      v_condition,
      v_serial,
      v_remarks,
      p_client_token,
      v_actor_id,
      COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
      v_actor_role,
      v_actor_code,
      v_now
    )
    RETURNING id INTO v_inserted_id;

    v_inserted_ids := array_append(v_inserted_ids, v_inserted_id);
    v_summary_parts := array_append(v_summary_parts, v_qty || 'x ' || v_item_name || ' (' || v_condition || ')');
  END LOOP;

  -- 6. Audit logs & enquiry activity trail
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
    'enquiry_received_items',
    p_enquiry_id::text,
    '{}'::jsonb,
    pg_catalog.jsonb_build_object(
      'inserted_item_ids', to_jsonb(v_inserted_ids),
      'items_count', array_length(v_inserted_ids, 1),
      'summary', array_to_string(v_summary_parts, '; ')
    ),
    v_now
  );

  v_activity_content := pg_catalog.left(
    'Received items recorded from customer: ' || array_to_string(v_summary_parts, '; '),
    3000
  );

  INSERT INTO public.enquiry_activities (
    enquiry_id,
    actor_id,
    actor_email,
    actor_role,
    activity_type,
    content,
    metadata,
    created_at
  ) VALUES (
    p_enquiry_id,
    v_actor_id,
    v_actor_email,
    v_actor_role,
    'RECEIVED_ITEMS_RECORDED',
    v_activity_content,
    pg_catalog.jsonb_build_object(
      'inserted_item_ids', to_jsonb(v_inserted_ids),
      'items_count', array_length(v_inserted_ids, 1)
    ),
    v_now
  );

  RETURN public.get_enquiry_received_items(p_enquiry_id);
END;
$$;

REVOKE ALL ON FUNCTION public.record_enquiry_received_items(UUID, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_enquiry_received_items(UUID, JSONB, UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. SECURE RPC: public.correct_enquiry_received_item
-- ----------------------------------------------------------------------------
-- Append-only correction or removal of a received item entry.
-- Never modifies or deletes the historical row; creates a new version linked
-- via supersedes_item_id and item_group_id.
CREATE OR REPLACE FUNCTION public.correct_enquiry_received_item(
  p_enquiry_id UUID,
  p_target_item_id UUID,
  p_action TEXT DEFAULT 'CORRECTED',
  p_item_name TEXT DEFAULT NULL,
  p_quantity INTEGER DEFAULT NULL,
  p_condition TEXT DEFAULT NULL,
  p_serial_or_identifier TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL,
  p_client_token UUID DEFAULT NULL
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
  v_enquiry RECORD;
  v_target RECORD;
  v_is_approved BOOLEAN := false;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_next_seq INTEGER := 0;
  v_action TEXT;
  v_item_name TEXT;
  v_qty INTEGER;
  v_condition TEXT;
  v_serial TEXT;
  v_remarks TEXT;
  v_reason TEXT;
  v_new_id UUID;
  v_activity_type TEXT;
  v_activity_content TEXT;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to correct received items.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email, employee_code
  INTO v_actor_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN (
    'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'
  ) THEN
    RAISE EXCEPTION 'Access denied: Correcting received items is restricted to authorized administrative staff.'
      USING ERRCODE = '42501';
  END IF;

  SELECT id, status, is_in_bin, is_removed, completion_approved_at, assigned_employee_id
  INTO v_enquiry
  FROM public.enquiries
  WHERE id = p_enquiry_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Enquiry not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF COALESCE(v_enquiry.is_in_bin, false) OR v_enquiry.status = 'in_bin' THEN
    RAISE EXCEPTION 'Cannot modify received items for an enquiry currently in the Bin.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF COALESCE(v_enquiry.is_removed, false) THEN
    RAISE EXCEPTION 'Cannot modify received items for a removed enquiry record.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_is_approved := (v_enquiry.completion_approved_at IS NOT NULL OR v_enquiry.status = 'completed');
  IF v_is_approved AND v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Enquiry completion has already been approved. Modifying received items on completed records is restricted to Superadmin.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_enquiry.status IN ('rejected', 'closed') AND v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Modifying received items on closed or rejected enquiries is restricted to Superadmin.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF v_actor_role = 'engineer' THEN
    IF NOT (
      v_enquiry.assigned_employee_id = v_actor_id
      OR (v_enquiry.assigned_employee_id IS NULL AND v_enquiry.status = 'new')
    ) THEN
      RAISE EXCEPTION 'Access denied: Engineers can only modify received items for enquiries within their assigned scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_client_token IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.enquiry_received_items
    WHERE enquiry_id = p_enquiry_id
      AND client_token = p_client_token
  ) THEN
    RETURN public.get_enquiry_received_items(p_enquiry_id);
  END IF;

  SELECT *
  INTO v_target
  FROM public.enquiry_received_items
  WHERE id = p_target_item_id
    AND enquiry_id = p_enquiry_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target received item record not found for this enquiry.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.enquiry_received_items
    WHERE supersedes_item_id = p_target_item_id
  ) THEN
    RAISE EXCEPTION 'This received item entry has already been superseded by a newer record. Refresh and edit the latest entry.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_action := upper(btrim(COALESCE(p_action, 'CORRECTED')));
  IF v_action NOT IN ('CORRECTED', 'REMOVED') THEN
    RAISE EXCEPTION 'Correction action must be CORRECTED or REMOVED.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_action = 'REMOVED' THEN
    v_item_name := v_target.item_name;
    v_qty := v_target.quantity;
    v_condition := v_target.condition;
    v_serial := v_target.serial_or_identifier;
    v_remarks := v_target.remarks;
  ELSE
    v_item_name := btrim(COALESCE(p_item_name, v_target.item_name));
    IF char_length(v_item_name) < 1 OR char_length(v_item_name) > 160 THEN
      RAISE EXCEPTION 'Item name must be between 1 and 160 characters.'
        USING ERRCODE = 'check_violation';
    END IF;

    v_qty := COALESCE(p_quantity, v_target.quantity);
    IF v_qty < 1 OR v_qty > 1000 THEN
      RAISE EXCEPTION 'Quantity must be between 1 and 1000.'
        USING ERRCODE = 'check_violation';
    END IF;

    v_condition := btrim(COALESCE(p_condition, v_target.condition));
    IF v_condition NOT IN ('Working', 'Damaged', 'Not Tested') THEN
      RAISE EXCEPTION 'Condition must be Working, Damaged, or Not Tested.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF p_serial_or_identifier IS NOT NULL THEN
      v_serial := NULLIF(btrim(p_serial_or_identifier), '');
    ELSE
      v_serial := v_target.serial_or_identifier;
    END IF;
    IF v_serial IS NOT NULL AND char_length(v_serial) > 200 THEN
      RAISE EXCEPTION 'Serial/identification details must not exceed 200 characters.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF p_remarks IS NOT NULL THEN
      v_remarks := NULLIF(btrim(p_remarks), '');
    ELSE
      v_remarks := v_target.remarks;
    END IF;
    IF v_remarks IS NOT NULL AND char_length(v_remarks) > 500 THEN
      RAISE EXCEPTION 'Remarks must not exceed 500 characters.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  v_reason := NULLIF(btrim(COALESCE(p_reason, '')), '');
  IF v_reason IS NOT NULL AND char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'Correction reason must not exceed 500 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(MAX(sequence_no), 0) + 1
  INTO v_next_seq
  FROM public.enquiry_received_items
  WHERE enquiry_id = p_enquiry_id;

  INSERT INTO public.enquiry_received_items (
    enquiry_id,
    item_group_id,
    supersedes_item_id,
    action_type,
    sequence_no,
    item_name,
    quantity,
    condition,
    serial_or_identifier,
    remarks,
    correction_reason,
    client_token,
    recorded_by,
    recorded_by_name,
    recorded_by_role,
    recorded_by_employee_code,
    recorded_at
  ) VALUES (
    p_enquiry_id,
    v_target.item_group_id,
    p_target_item_id,
    v_action,
    v_next_seq,
    v_item_name,
    v_qty,
    v_condition,
    v_serial,
    v_remarks,
    v_reason,
    p_client_token,
    v_actor_id,
    COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    v_actor_role,
    v_actor_code,
    v_now
  )
  RETURNING id INTO v_new_id;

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
    'UPDATE',
    'enquiry_received_items',
    v_new_id::text,
    pg_catalog.jsonb_build_object(
      'target_item_id', p_target_item_id,
      'item_name', v_target.item_name,
      'quantity', v_target.quantity,
      'condition', v_target.condition,
      'serial_or_identifier', v_target.serial_or_identifier,
      'remarks', v_target.remarks
    ),
    pg_catalog.jsonb_build_object(
      'new_item_id', v_new_id,
      'action_type', v_action,
      'item_name', v_item_name,
      'quantity', v_qty,
      'condition', v_condition,
      'serial_or_identifier', v_serial,
      'remarks', v_remarks,
      'correction_reason', v_reason
    ),
    v_now
  );

  v_activity_type := CASE
    WHEN v_action = 'REMOVED' THEN 'RECEIVED_ITEM_REMOVED'
    ELSE 'RECEIVED_ITEM_CORRECTED'
  END;

  v_activity_content := pg_catalog.left(
    CASE
      WHEN v_action = 'REMOVED' THEN
        'Received item marked removed: ' || v_target.quantity || 'x ' || v_target.item_name ||
        CASE WHEN v_reason IS NOT NULL THEN ' (Reason: ' || v_reason || ')' ELSE '' END
      ELSE
        'Received item corrected: ' || v_target.quantity || 'x ' || v_target.item_name || ' (' || v_target.condition || ') -> ' ||
        v_qty || 'x ' || v_item_name || ' (' || v_condition || ')' ||
        CASE WHEN v_reason IS NOT NULL THEN ' (Reason: ' || v_reason || ')' ELSE '' END
    END,
    3000
  );

  INSERT INTO public.enquiry_activities (
    enquiry_id,
    actor_id,
    actor_email,
    actor_role,
    activity_type,
    content,
    metadata,
    created_at
  ) VALUES (
    p_enquiry_id,
    v_actor_id,
    v_actor_email,
    v_actor_role,
    v_activity_type,
    v_activity_content,
    pg_catalog.jsonb_build_object(
      'target_item_id', p_target_item_id,
      'new_item_id', v_new_id,
      'action_type', v_action
    ),
    v_now
  );

  RETURN public.get_enquiry_received_items(p_enquiry_id);
END;
$$;

REVOKE ALL ON FUNCTION public.correct_enquiry_received_item(UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.correct_enquiry_received_item(UUID, UUID, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. SCHEMA RELOAD NOTIFICATION
-- ----------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;
