-- =============================================================================
-- ARS Computers: Forward-only fix for restore_billing_document()
-- Migration: 20261212000003_invoice_challan_restore_constraint_fix.sql
--
-- Fixes chk_billing_docs_cancellation violation during restore by clearing
-- active cancellation columns on the restored row while preserving the
-- historical cancellation metadata in immutable audit_logs.old_values.
-- =============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.restore_billing_document(
  p_document_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'ars_internal'
AS $$
DECLARE
  v_actor_id UUID;
  v_actor_role TEXT;
  v_actor_name TEXT;
  v_actor_email TEXT;
  v_doc RECORD;
  v_next_active BIGINT;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to restore billing documents.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email
  INTO v_actor_role, v_actor_name, v_actor_email
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Access denied: Restoring cancelled Invoice / Challan documents is restricted to Superadmin only.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ars_billing_active_series'));

  SELECT * INTO v_doc
  FROM public.billing_documents
  WHERE id = p_document_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Billing document not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_doc.status <> 'cancelled' THEN
    RAISE EXCEPTION 'Billing document #% is already active.', COALESCE(v_doc.active_document_number, v_doc.document_number)
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(MAX(active_document_number) + 1, 7251)
  INTO v_next_active
  FROM public.billing_documents
  WHERE status = 'issued';

  INSERT INTO ars_internal.active_billing_restorations (document_id, actor_id, nonce, authorized_at)
  VALUES (p_document_id, v_actor_id, gen_random_uuid()::text, v_now)
  ON CONFLICT (document_id) DO UPDATE
  SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

  UPDATE public.billing_documents
  SET
    status = 'issued',
    active_document_number = v_next_active,
    cancelled_at = NULL,
    cancelled_by = NULL,
    cancelled_by_name = NULL,
    cancelled_by_role = NULL,
    cancellation_reason = NULL,
    restored_by = v_actor_id,
    restored_by_name = COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    restored_by_role = v_actor_role,
    restored_at = v_now,
    updated_at = v_now
  WHERE id = p_document_id;

  INSERT INTO public.audit_logs (
    actor_id, actor_email, actor_role, action, entity_type, entity_id, old_values, new_values, created_at
  ) VALUES (
    v_actor_id, v_actor_email, v_actor_role, 'STATUS_CHANGE', 'billing_documents', p_document_id::text,
    pg_catalog.jsonb_build_object(
      'status', 'cancelled',
      'document_number', v_doc.document_number,
      'cancelled_at', v_doc.cancelled_at,
      'cancelled_by', v_doc.cancelled_by,
      'cancellation_reason', v_doc.cancellation_reason
    ),
    pg_catalog.jsonb_build_object(
      'status', 'issued',
      'document_number', v_doc.document_number,
      'active_document_number', v_next_active
    ),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      v_doc.enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_DOCUMENT_RESTORED',
      pg_catalog.left(
        upper(v_doc.document_type) || ' #' || v_next_active::text || ' restored from Bin (Original No. #' || v_doc.document_number::text || ')',
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'active_document_number', v_next_active,
        'document_type', v_doc.document_type
      ),
      v_now
    );
  END IF;

  DELETE FROM ars_internal.active_billing_restorations
  WHERE document_id = p_document_id;

  RETURN pg_catalog.jsonb_build_object(
    'id', p_document_id,
    'document_number', v_doc.document_number,
    'active_document_number', v_next_active,
    'status', 'issued',
    'restored_at', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_billing_document(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_billing_document(UUID) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
