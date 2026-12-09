-- ============================================================================
-- ARS Computers — Public Website Received Items Submission Path
-- Migration: 20261209000002_public_enquiry_received_items.sql
-- ============================================================================
-- OBJECTIVES:
-- 1. Extend audit_logs_entity_type_check to include 'enquiry_received_items'.
-- 2. Allow public intake rows in enquiry_received_items (recorded_by NULLABLE,
--    recorded_source IN ('staff', 'public_form')).
-- 3. Add a separate, strictly scoped SECURITY DEFINER RPC for public website
--    submissions: public.create_customer_enquiry_with_items(...).
--    - Does NOT expose admin RPCs (record_enquiry_received_items,
--      get_enquiry_received_items, correct_enquiry_received_item) to anon.
--    - Never accepts an arbitrary p_enquiry_id from anon; only attaches items
--      to the brand-new enquiry created in the same atomic transaction.
--    - Enforces idempotency via p_client_token.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. EXTEND audit_logs ENTITY TYPE CHECK
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'audit_logs_entity_type_check'
      AND conrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_entity_type_check;
    ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_entity_type_check
      CHECK (entity_type IN (
        'enquiries',
        'products',
        'categories',
        'admin_users',
        'storage',
        'orders',
        'enquiry_received_items'
      ));
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. SUPPORT PUBLIC INTAKE SOURCE ON enquiry_received_items
-- ----------------------------------------------------------------------------
ALTER TABLE public.enquiry_received_items
  ALTER COLUMN recorded_by DROP NOT NULL;

ALTER TABLE public.enquiry_received_items
  ADD COLUMN IF NOT EXISTS recorded_source TEXT NOT NULL DEFAULT 'staff';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'enquiry_received_items_recorded_source_check'
      AND conrelid = 'public.enquiry_received_items'::regclass
  ) THEN
    ALTER TABLE public.enquiry_received_items
      ADD CONSTRAINT enquiry_received_items_recorded_source_check
      CHECK (recorded_source IN ('staff', 'public_form'));
  END IF;
END $$;

-- Update get_enquiry_received_items to include recorded_source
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
        'recorded_source', i.recorded_source,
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
        'recorded_source', h.recorded_source,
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
-- 3. SECURE PUBLIC RPC: public.create_customer_enquiry_with_items
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_customer_enquiry_with_items(
  p_name TEXT,
  p_contact_info TEXT,
  p_category_interest TEXT DEFAULT NULL,
  p_message TEXT DEFAULT NULL,
  p_received_items JSONB DEFAULT '[]'::jsonb,
  p_client_token UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_clean_name TEXT;
  v_items JSONB;
  v_item JSONB;
  v_item_name TEXT;
  v_qty_raw TEXT;
  v_qty INTEGER;
  v_condition TEXT;
  v_serial TEXT;
  v_remarks TEXT;
  v_existing RECORD;
  v_created JSONB;
  v_enquiry_id UUID;
  v_enquiry_number TEXT;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_seq INTEGER := 0;
  v_inserted_ids UUID[] := ARRAY[]::UUID[];
  v_inserted_id UUID;
  v_summary_parts TEXT[] := ARRAY[]::TEXT[];
  v_activity_content TEXT;
BEGIN
  v_clean_name := btrim(COALESCE(p_name, ''));
  v_items := COALESCE(p_received_items, '[]'::jsonb);

  -- 1. Idempotency check BEFORE creating a duplicate enquiry on retry
  IF p_client_token IS NOT NULL THEN
    SELECT e.id, e.enquiry_number, COUNT(ri.id)::INTEGER AS item_count
    INTO v_existing
    FROM public.enquiry_received_items ri
    JOIN public.enquiries e ON e.id = ri.enquiry_id
    WHERE ri.client_token = p_client_token
      AND ri.recorded_source = 'public_form'
    GROUP BY e.id, e.enquiry_number
    LIMIT 1;

    IF FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'id', v_existing.id,
        'enquiry_number', v_existing.enquiry_number,
        'received_items_count', v_existing.item_count,
        'idempotent_replay', true
      );
    END IF;
  END IF;

  -- 2. Validate p_received_items BEFORE creating enquiry so invalid input never leaves orphan rows
  IF jsonb_typeof(v_items) <> 'array' THEN
    RAISE EXCEPTION 'Received items must be provided as an array.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF jsonb_array_length(v_items) > 25 THEN
    RAISE EXCEPTION 'Cannot submit more than 25 received items in a single public enquiry.'
      USING ERRCODE = 'check_violation';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    IF jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each received item must be a valid object.'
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
  END LOOP;

  -- 3. Create enquiry using existing public RPC logic
  v_created := public.create_customer_enquiry(
    p_name,
    p_contact_info,
    p_category_interest,
    p_message
  );

  v_enquiry_id := (v_created->>'id')::UUID;
  v_enquiry_number := v_created->>'enquiry_number';

  -- 4. Persist received items ONLY for the newly created enquiry
  IF jsonb_array_length(v_items) > 0 THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
      v_seq := v_seq + 1;
      v_item_name := btrim(COALESCE(v_item->>'item_name', ''));
      v_qty := btrim(COALESCE(v_item->>'quantity', ''))::INTEGER;
      v_condition := btrim(COALESCE(v_item->>'condition', ''));
      v_serial := NULLIF(btrim(COALESCE(v_item->>'serial_or_identifier', '')), '');
      v_remarks := NULLIF(btrim(COALESCE(v_item->>'remarks', '')), '');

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
        recorded_source,
        recorded_by,
        recorded_by_name,
        recorded_by_role,
        recorded_by_employee_code,
        recorded_at
      ) VALUES (
        v_enquiry_id,
        'ADDED',
        v_seq,
        v_item_name,
        v_qty,
        v_condition,
        v_serial,
        v_remarks,
        p_client_token,
        'public_form',
        NULL,
        COALESCE(NULLIF(v_clean_name, ''), 'Public Customer'),
        'customer_public',
        NULL,
        v_now
      )
      RETURNING id INTO v_inserted_id;

      v_inserted_ids := array_append(v_inserted_ids, v_inserted_id);
      v_summary_parts := array_append(v_summary_parts, v_qty || 'x ' || v_item_name || ' (' || v_condition || ')');
    END LOOP;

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
      NULL,
      NULL,
      'customer_public',
      'INSERT',
      'enquiry_received_items',
      v_enquiry_id::text,
      '{}'::jsonb,
      pg_catalog.jsonb_build_object(
        'source', 'public_form',
        'inserted_item_ids', to_jsonb(v_inserted_ids),
        'items_count', array_length(v_inserted_ids, 1),
        'summary', array_to_string(v_summary_parts, '; ')
      ),
      v_now
    );

    v_activity_content := pg_catalog.left(
      'Received items submitted via public enquiry form: ' || array_to_string(v_summary_parts, '; '),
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
      v_enquiry_id,
      NULL,
      NULL,
      'customer_public',
      'RECEIVED_ITEMS_RECORDED',
      v_activity_content,
      pg_catalog.jsonb_build_object(
        'source', 'public_form',
        'inserted_item_ids', to_jsonb(v_inserted_ids),
        'items_count', array_length(v_inserted_ids, 1)
      ),
      v_now
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_enquiry_id,
    'enquiry_number', v_enquiry_number,
    'received_items_count', COALESCE(array_length(v_inserted_ids, 1), 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_customer_enquiry_with_items(TEXT, TEXT, TEXT, TEXT, JSONB, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_customer_enquiry_with_items(TEXT, TEXT, TEXT, TEXT, JSONB, UUID) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
