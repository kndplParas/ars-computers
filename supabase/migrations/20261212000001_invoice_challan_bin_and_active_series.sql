-- ============================================================================
-- ARS Computers — Invoice / Challan Bin, Continuous Active Series & Restore
-- Migration: 20261212000001_invoice_challan_bin_and_active_series.sql
-- ============================================================================
-- Dual-Identifier Architecture:
-- 1. document_number: Permanent, immutable original issued number (7251+)
--    referenced by billing_document_versions, billing_document_payments,
--    audit_logs, enquiry_activities, and historical print records.
-- 2. active_document_number: Continuous gap-free series (7251+) for active
--    ('issued') documents only. Cancelled documents move to Bin with
--    active_document_number = NULL, compacting subsequent active numbers
--    transactionally under pg_advisory_xact_lock.
-- 3. Superadmin-only restore_billing_document() moves a cancelled document
--    back to active with the next continuous active_document_number while
--    preserving its immutable original document_number and full history.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADD active_document_number & RESTORATION AUDIT COLUMNS
-- ----------------------------------------------------------------------------
ALTER TABLE public.billing_documents
  ADD COLUMN IF NOT EXISTS active_document_number BIGINT,
  ADD COLUMN IF NOT EXISTS restored_by UUID,
  ADD COLUMN IF NOT EXISTS restored_by_name TEXT,
  ADD COLUMN IF NOT EXISTS restored_by_role TEXT,
  ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ;

-- ----------------------------------------------------------------------------
-- 2. NARROWLY SCOPED INTERNAL LEDGERS FOR COMPACTION & RESTORATION
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ars_internal.active_billing_renumbering (
  document_id UUID PRIMARY KEY,
  actor_id UUID NOT NULL,
  nonce TEXT NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON TABLE ars_internal.active_billing_renumbering FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS ars_internal.active_billing_restorations (
  document_id UUID PRIMARY KEY,
  actor_id UUID NOT NULL,
  nonce TEXT NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON TABLE ars_internal.active_billing_restorations FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. IMMUTABILITY TRIGGER WITH NARROW COMPACTION & RESTORE PATHS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_protect_billing_documents_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth RECORD;
  v_edit_auth RECORD;
  v_renum_auth RECORD;
  v_restore_auth RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Immutability violation: Billing documents cannot be deleted; document numbers are permanent.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Permanent original identifier & linkage fields can NEVER be altered
    IF OLD.document_number IS DISTINCT FROM NEW.document_number
       OR OLD.document_type IS DISTINCT FROM NEW.document_type
       OR OLD.source_type IS DISTINCT FROM NEW.source_type
       OR OLD.enquiry_id IS DISTINCT FROM NEW.enquiry_id
       OR OLD.enquiry_number_snapshot IS DISTINCT FROM NEW.enquiry_number_snapshot
       OR OLD.created_by IS DISTINCT FROM NEW.created_by
       OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
      RAISE EXCEPTION 'Immutability violation: Document number, type, source, enquiry link, and creator cannot be altered.'
        USING ERRCODE = 'check_violation';
    END IF;

    -- Cancelled -> Cancelled is always blocked
    IF OLD.status = 'cancelled' AND NEW.status = 'cancelled' THEN
      RAISE EXCEPTION 'Immutability violation: A cancelled billing document cannot be modified.'
        USING ERRCODE = 'check_violation';
    END IF;

    -- Cancelled -> Issued (Superadmin Restore path only)
    IF OLD.status = 'cancelled' AND NEW.status = 'issued' THEN
      IF OLD.customer_name IS DISTINCT FROM NEW.customer_name
         OR OLD.items_subtotal IS DISTINCT FROM NEW.items_subtotal
         OR OLD.gst_enabled IS DISTINCT FROM NEW.gst_enabled
         OR OLD.gst_amount IS DISTINCT FROM NEW.gst_amount
         OR OLD.grand_total IS DISTINCT FROM NEW.grand_total THEN
        RAISE EXCEPTION 'Immutability violation: Restoration cannot alter customer or total snapshots.'
          USING ERRCODE = 'check_violation';
      END IF;

      DELETE FROM ars_internal.active_billing_restorations
      WHERE document_id = OLD.id
        AND actor_id = NEW.restored_by
        AND authorized_at >= (clock_timestamp() - interval '30 seconds')
      RETURNING * INTO v_restore_auth;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Immutability violation: Cancelled billing documents can only be restored via restore_billing_document().'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END IF;

    -- Issued -> Cancelled (Move to Bin path only)
    IF OLD.status = 'issued' AND NEW.status = 'cancelled' THEN
      IF OLD.customer_name IS DISTINCT FROM NEW.customer_name
         OR OLD.items_subtotal IS DISTINCT FROM NEW.items_subtotal
         OR OLD.grand_total IS DISTINCT FROM NEW.grand_total THEN
        RAISE EXCEPTION 'Immutability violation: Cancellation cannot alter customer or total snapshots.'
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.active_document_number IS NOT NULL THEN
        RAISE EXCEPTION 'Immutability violation: Cancelled billing documents must release active_document_number.'
          USING ERRCODE = 'check_violation';
      END IF;

      DELETE FROM ars_internal.active_billing_cancellations
      WHERE document_id = OLD.id
        AND actor_id = NEW.cancelled_by
        AND authorized_at >= (clock_timestamp() - interval '30 seconds')
      RETURNING * INTO v_auth;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Immutability violation: Billing documents can only be cancelled via cancel_billing_document().'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END IF;

    -- Issued -> Issued: either active-series compaction OR edit_billing_document()
    IF OLD.status = 'issued' AND NEW.status = 'issued' THEN
      IF OLD.active_document_number IS DISTINCT FROM NEW.active_document_number THEN
        -- Active-number compaction must not alter any business/snapshot field
        IF OLD.customer_name IS DISTINCT FROM NEW.customer_name
           OR OLD.customer_phone IS DISTINCT FROM NEW.customer_phone
           OR OLD.customer_email IS DISTINCT FROM NEW.customer_email
           OR OLD.customer_company IS DISTINCT FROM NEW.customer_company
           OR OLD.customer_address IS DISTINCT FROM NEW.customer_address
           OR OLD.original_work_summary IS DISTINCT FROM NEW.original_work_summary
           OR OLD.remarks IS DISTINCT FROM NEW.remarks
           OR OLD.items_subtotal IS DISTINCT FROM NEW.items_subtotal
           OR OLD.gst_enabled IS DISTINCT FROM NEW.gst_enabled
           OR OLD.gst_amount IS DISTINCT FROM NEW.gst_amount
           OR OLD.grand_total IS DISTINCT FROM NEW.grand_total
           OR OLD.current_version IS DISTINCT FROM NEW.current_version
           OR OLD.last_edited_by IS DISTINCT FROM NEW.last_edited_by THEN
          RAISE EXCEPTION 'Immutability violation: Active series compaction cannot alter document snapshots.'
            USING ERRCODE = 'check_violation';
        END IF;

        DELETE FROM ars_internal.active_billing_renumbering
        WHERE document_id = OLD.id
          AND authorized_at >= (clock_timestamp() - interval '30 seconds')
        RETURNING * INTO v_renum_auth;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'Immutability violation: active_document_number can only be compacted via cancel_billing_document().'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END IF;

      DELETE FROM ars_internal.active_billing_edits
      WHERE document_id = OLD.id
        AND actor_id = NEW.last_edited_by
        AND authorized_at >= (clock_timestamp() - interval '30 seconds')
      RETURNING * INTO v_edit_auth;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Immutability violation: Issued billing documents can only be edited via edit_billing_document().'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Immutability violation: Issued billing documents cannot be edited.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3B. BACKFILL EXISTING ISSUED DOCUMENTS (AUTHORIZED PER ROW) & CONSTRAINTS
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_row RECORD;
  v_next BIGINT := 7250;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  FOR v_row IN
    SELECT id, created_by
    FROM public.billing_documents
    WHERE status = 'issued'
    ORDER BY document_number ASC
    FOR UPDATE
  LOOP
    v_next := v_next + 1;

    INSERT INTO ars_internal.active_billing_renumbering (document_id, actor_id, nonce, authorized_at)
    VALUES (v_row.id, COALESCE(v_row.created_by, '00000000-0000-0000-0000-000000000000'::uuid), gen_random_uuid()::text, v_now)
    ON CONFLICT (document_id) DO UPDATE
    SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

    UPDATE public.billing_documents
    SET active_document_number = v_next
    WHERE id = v_row.id
      AND active_document_number IS DISTINCT FROM v_next;

    DELETE FROM ars_internal.active_billing_renumbering WHERE document_id = v_row.id;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_active_document_number
  ON public.billing_documents (active_document_number)
  WHERE status = 'issued' AND active_document_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_documents_active_num
  ON public.billing_documents (active_document_number DESC)
  WHERE status = 'issued';

ALTER TABLE public.billing_documents
  DROP CONSTRAINT IF EXISTS billing_documents_active_num_status_check;

ALTER TABLE public.billing_documents
  ADD CONSTRAINT billing_documents_active_num_status_check CHECK (
    (status = 'issued' AND active_document_number IS NOT NULL AND active_document_number >= 7251)
    OR (status = 'cancelled' AND active_document_number IS NULL)
  );

-- ----------------------------------------------------------------------------
-- 4. EXTEND ENQUIRY ACTIVITY CONSTRAINT FOR RESTORE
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
    'RECEIVED_ITEM_REMOVED',
    'BILLING_DOCUMENT_CREATED',
    'BILLING_DOCUMENT_EDITED',
    'BILLING_PAYMENT_RECORDED',
    'BILLING_DOCUMENT_CANCELLED',
    'BILLING_DOCUMENT_RESTORED',
    'BILLING_DOCUMENT_PRINTED'
  ));

-- ----------------------------------------------------------------------------
-- 5. UPDATE get_billing_document_by_id & get_billing_documents
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_billing_document_by_id(
  p_document_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_doc RECORD;
  v_enq RECORD;
  v_items JSONB;
  v_versions JSONB;
  v_payments JSONB;
  v_total_received NUMERIC(12, 2);
  v_remaining_balance NUMERIC(12, 2);
  v_payment_status TEXT;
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
    RAISE EXCEPTION 'Access denied: Invoice / Challan records are restricted to authorized administrative staff.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_doc
  FROM public.billing_documents
  WHERE id = p_document_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Billing document not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_role IN ('engineer', 'technical') THEN
    IF v_doc.enquiry_id IS NOT NULL THEN
      SELECT id, status, assigned_employee_id, is_in_bin, is_removed
      INTO v_enq
      FROM public.enquiries
      WHERE id = v_doc.enquiry_id;

      IF NOT FOUND
         OR COALESCE(v_enq.is_in_bin, false)
         OR COALESCE(v_enq.is_removed, false)
         OR NOT (
           v_enq.assigned_employee_id = v_actor_id
           OR (v_enq.assigned_employee_id IS NULL AND v_enq.status = 'new')
         ) THEN
        RAISE EXCEPTION 'Access denied: Document is outside assigned enquiry operational scope.'
          USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'Access denied: Engineers and technical staff can only view documents linked to enquiries in their assigned scope.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', i.id,
        'document_id', i.document_id,
        'line_order', i.line_order,
        'item_source', i.item_source,
        'description', i.description,
        'serial_or_identifier', i.serial_or_identifier,
        'quantity', i.quantity,
        'rate', i.rate,
        'amount', i.amount
      )
      ORDER BY i.line_order ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM public.billing_document_items i
  WHERE i.document_id = p_document_id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', v.id,
        'version_number', v.version_number,
        'document_number', v.document_number,
        'document_type', v.document_type,
        'source_type', v.source_type,
        'customer_name', v.customer_name,
        'customer_phone', v.customer_phone,
        'customer_email', v.customer_email,
        'customer_company', v.customer_company,
        'customer_address', v.customer_address,
        'original_work_summary', v.original_work_summary,
        'remarks', v.remarks,
        'items_subtotal', v.items_subtotal,
        'gst_enabled', v.gst_enabled,
        'gst_rate', v.gst_rate,
        'gst_amount', v.gst_amount,
        'grand_total', v.grand_total,
        'items_snapshot', v.items_snapshot,
        'edit_reason', v.edit_reason,
        'changed_fields', v.changed_fields,
        'edited_by', v.edited_by,
        'edited_by_name', v.edited_by_name,
        'edited_by_role', v.edited_by_role,
        'edited_at', v.edited_at
      )
      ORDER BY v.version_number DESC
    ),
    '[]'::jsonb
  )
  INTO v_versions
  FROM public.billing_document_versions v
  WHERE v.document_id = p_document_id;

  SELECT
    COALESCE(SUM(p.amount), 0)::NUMERIC(12, 2),
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', p.id,
          'payment_sequence', p.payment_sequence,
          'amount', p.amount,
          'payment_date', p.payment_date,
          'payment_mode', p.payment_mode,
          'reference_number', p.reference_number,
          'notes', p.notes,
          'recorded_by', p.recorded_by,
          'recorded_by_name', p.recorded_by_name,
          'recorded_by_role', p.recorded_by_role,
          'recorded_at', p.recorded_at
        )
        ORDER BY p.payment_sequence ASC
      ),
      '[]'::jsonb
    )
  INTO v_total_received, v_payments
  FROM public.billing_document_payments p
  WHERE p.document_id = p_document_id;

  v_remaining_balance := GREATEST(ROUND(v_doc.grand_total - v_total_received, 2), 0);
  IF v_total_received <= 0 THEN
    v_payment_status := 'Unpaid';
  ELSIF v_remaining_balance > 0 THEN
    v_payment_status := 'Partially Paid';
  ELSE
    v_payment_status := 'Paid';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_doc.id,
    'document_number', v_doc.document_number,
    'active_document_number', v_doc.active_document_number,
    'document_type', v_doc.document_type,
    'source_type', v_doc.source_type,
    'enquiry_id', v_doc.enquiry_id,
    'enquiry_number_snapshot', v_doc.enquiry_number_snapshot,
    'customer_name', v_doc.customer_name,
    'customer_phone', v_doc.customer_phone,
    'customer_email', v_doc.customer_email,
    'customer_company', v_doc.customer_company,
    'customer_address', v_doc.customer_address,
    'original_work_summary', v_doc.original_work_summary,
    'remarks', v_doc.remarks,
    'items_subtotal', v_doc.items_subtotal,
    'gst_enabled', v_doc.gst_enabled,
    'gst_rate', v_doc.gst_rate,
    'gst_amount', v_doc.gst_amount,
    'grand_total', v_doc.grand_total,
    'status', v_doc.status,
    'current_version', COALESCE(v_doc.current_version, 1),
    'last_edited_by_name', v_doc.last_edited_by_name,
    'last_edited_by_role', v_doc.last_edited_by_role,
    'last_edited_at', v_doc.last_edited_at,
    'last_edit_reason', v_doc.last_edit_reason,
    'total_received', v_total_received,
    'remaining_balance', v_remaining_balance,
    'payment_status', v_payment_status,
    'cancelled_by_name', v_doc.cancelled_by_name,
    'cancelled_at', v_doc.cancelled_at,
    'cancellation_reason', v_doc.cancellation_reason,
    'restored_by_name', v_doc.restored_by_name,
    'restored_at', v_doc.restored_at,
    'created_by_name', v_doc.created_by_name,
    'created_by_role', v_doc.created_by_role,
    'created_at', v_doc.created_at,
    'items', v_items,
    'versions', v_versions,
    'payments', v_payments
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_billing_documents(
  p_search TEXT DEFAULT NULL,
  p_document_type TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_enquiry_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_role TEXT;
  v_search TEXT;
  v_limit INTEGER;
  v_rows JSONB;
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
    RAISE EXCEPTION 'Access denied: Invoice / Challan register is restricted to authorized administrative staff.'
      USING ERRCODE = '42501';
  END IF;

  v_search := NULLIF(btrim(COALESCE(p_search, '')), '');
  IF v_search IS NOT NULL THEN
    v_search := replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_');
  END IF;
  v_limit := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'document_number', d.document_number,
        'active_document_number', d.active_document_number,
        'document_type', d.document_type,
        'source_type', d.source_type,
        'enquiry_id', d.enquiry_id,
        'enquiry_number_snapshot', d.enquiry_number_snapshot,
        'customer_name', d.customer_name,
        'customer_phone', d.customer_phone,
        'customer_company', d.customer_company,
        'items_subtotal', d.items_subtotal,
        'gst_enabled', d.gst_enabled,
        'gst_rate', d.gst_rate,
        'gst_amount', d.gst_amount,
        'grand_total', d.grand_total,
        'status', d.status,
        'current_version', COALESCE(d.current_version, 1),
        'last_edited_by_name', d.last_edited_by_name,
        'last_edited_at', d.last_edited_at,
        'cancelled_by_name', d.cancelled_by_name,
        'cancelled_at', d.cancelled_at,
        'cancellation_reason', d.cancellation_reason,
        'restored_by_name', d.restored_by_name,
        'restored_at', d.restored_at,
        'total_received', d.total_received,
        'remaining_balance', GREATEST(ROUND(d.grand_total - d.total_received, 2), 0),
        'payment_status', CASE
          WHEN d.total_received <= 0 THEN 'Unpaid'
          WHEN ROUND(d.grand_total - d.total_received, 2) > 0 THEN 'Partially Paid'
          ELSE 'Paid'
        END,
        'created_by_name', d.created_by_name,
        'created_by_role', d.created_by_role,
        'created_at', d.created_at
      )
      ORDER BY COALESCE(d.active_document_number, d.document_number) DESC, d.document_number DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM (
    SELECT
      bd.*,
      COALESCE(pay.total_received, 0)::NUMERIC(12, 2) AS total_received
    FROM public.billing_documents bd
    LEFT JOIN (
      SELECT document_id, SUM(amount)::NUMERIC(12, 2) AS total_received
      FROM public.billing_document_payments
      GROUP BY document_id
    ) pay ON pay.document_id = bd.id
    WHERE (p_document_type IS NULL OR p_document_type = 'all' OR bd.document_type = lower(btrim(p_document_type)))
      AND (p_status IS NULL OR p_status = 'all' OR bd.status = lower(btrim(p_status)))
      AND (p_enquiry_id IS NULL OR bd.enquiry_id = p_enquiry_id)
      AND (
        v_role IN ('superadmin', 'admin', 'hr', 'account')
        OR (
          bd.enquiry_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public.enquiries e
            WHERE e.id = bd.enquiry_id
              AND COALESCE(e.is_in_bin, false) = false
              AND COALESCE(e.is_removed, false) = false
              AND (
                e.assigned_employee_id = v_actor_id
                OR (e.assigned_employee_id IS NULL AND e.status = 'new')
              )
          )
        )
      )
      AND (
        v_search IS NULL
        OR bd.document_number::text ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.active_document_number::text, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR bd.customer_name ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.customer_phone, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.enquiry_number_snapshot, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
      )
    ORDER BY COALESCE(bd.active_document_number, bd.document_number) DESC, bd.document_number DESC
    LIMIT v_limit
  ) d;

  RETURN v_rows;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. UPDATE create_billing_document FOR CONTINUOUS active_document_number
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_billing_document(
  p_document_type TEXT,
  p_source_type TEXT,
  p_enquiry_id UUID DEFAULT NULL,
  p_customer_name TEXT DEFAULT NULL,
  p_customer_phone TEXT DEFAULT NULL,
  p_customer_email TEXT DEFAULT NULL,
  p_customer_company TEXT DEFAULT NULL,
  p_customer_address TEXT DEFAULT NULL,
  p_original_work_summary TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL,
  p_gst_enabled BOOLEAN DEFAULT false,
  p_items JSONB DEFAULT '[]'::jsonb,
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
  v_doc_type TEXT;
  v_source_type TEXT;
  v_existing_id UUID;
  v_enq RECORD;
  v_enq_number TEXT := NULL;
  v_cust_name TEXT;
  v_cust_phone TEXT;
  v_cust_email TEXT;
  v_cust_company TEXT;
  v_cust_address TEXT;
  v_work_summary TEXT;
  v_remarks TEXT;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_item JSONB;
  v_line_order INTEGER := 0;
  v_item_source TEXT;
  v_desc TEXT;
  v_serial TEXT;
  v_qty NUMERIC(10, 2);
  v_rate NUMERIC(12, 2);
  v_amount NUMERIC(12, 2);
  v_subtotal NUMERIC(12, 2) := 0.00;
  v_gst_rate NUMERIC(5, 2) := 0.00;
  v_gst_amount NUMERIC(12, 2) := 0.00;
  v_grand_total NUMERIC(12, 2) := 0.00;
  v_doc_id UUID;
  v_doc_number BIGINT;
  v_active_number BIGINT;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to create Invoice / Challan documents.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email, employee_code
  INTO v_actor_role, v_actor_name, v_actor_email, v_actor_code
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN (
    'superadmin', 'admin', 'hr', 'account'
  ) THEN
    RAISE EXCEPTION 'Access denied: Creating Invoice / Challan documents is restricted to Superadmin, Admin, Account, and HR roles.'
      USING ERRCODE = '42501';
  END IF;

  IF p_client_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_client_token::text));

    SELECT id INTO v_existing_id
    FROM public.billing_documents
    WHERE client_token = p_client_token;

    IF FOUND THEN
      RETURN public.get_billing_document_by_id(v_existing_id);
    END IF;
  END IF;

  v_doc_type := lower(btrim(COALESCE(p_document_type, '')));
  IF v_doc_type NOT IN ('invoice', 'challan') THEN
    RAISE EXCEPTION 'Document type must be invoice or challan.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_source_type := lower(btrim(COALESCE(p_source_type, '')));
  IF v_source_type NOT IN ('enquiry', 'direct') THEN
    RAISE EXCEPTION 'Source type must be enquiry or direct.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_gst_enabled IS NULL THEN
    RAISE EXCEPTION 'gst_enabled must be explicitly true or false.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_source_type = 'enquiry' THEN
    IF p_enquiry_id IS NULL THEN
      RAISE EXCEPTION 'p_enquiry_id is required when source_type is enquiry.'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT * INTO v_enq
    FROM public.enquiries
    WHERE id = p_enquiry_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced enquiry not found.'
        USING ERRCODE = 'no_data_found';
    END IF;

    v_enq_number := v_enq.enquiry_number;

    IF v_actor_role <> 'superadmin' THEN
      IF COALESCE(v_enq.is_in_bin, false)
         OR v_enq.status = 'in_bin'
         OR COALESCE(v_enq.is_removed, false) THEN
        RAISE EXCEPTION 'Access denied: Cannot create document for a binned or removed enquiry.'
          USING ERRCODE = '42501';
      END IF;
    END IF;

    v_cust_name := btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_customer_name, '')), ''),
      NULLIF(btrim(COALESCE(v_enq.customer_name, v_enq.name, '')), '')
    ));
    v_cust_phone := NULLIF(btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_customer_phone, '')), ''),
      v_enq.customer_phone,
      ''
    )), '');
    v_cust_email := NULLIF(btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_customer_email, '')), ''),
      v_enq.customer_email,
      ''
    )), '');
    v_cust_company := NULLIF(btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_customer_company, '')), ''),
      v_enq.company,
      ''
    )), '');
    v_cust_address := NULLIF(btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_customer_address, '')), ''),
      v_enq.customer_address,
      ''
    )), '');
    v_work_summary := NULLIF(btrim(COALESCE(
      NULLIF(btrim(COALESCE(p_original_work_summary, '')), ''),
      NULLIF(btrim(COALESCE(v_enq.service_requested, '')), ''),
      v_enq.message,
      ''
    )), '');
  ELSE
    IF p_enquiry_id IS NOT NULL THEN
      RAISE EXCEPTION 'p_enquiry_id must be NULL when source_type is direct.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_cust_name := btrim(COALESCE(p_customer_name, ''));
    v_cust_phone := NULLIF(btrim(COALESCE(p_customer_phone, '')), '');
    v_cust_email := NULLIF(btrim(COALESCE(p_customer_email, '')), '');
    v_cust_company := NULLIF(btrim(COALESCE(p_customer_company, '')), '');
    v_cust_address := NULLIF(btrim(COALESCE(p_customer_address, '')), '');
    v_work_summary := NULLIF(btrim(COALESCE(p_original_work_summary, '')), '');
  END IF;

  IF v_cust_name IS NULL OR char_length(v_cust_name) < 2 OR char_length(v_cust_name) > 160 THEN
    RAISE EXCEPTION 'Customer name must be between 2 and 160 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_remarks := NULLIF(btrim(COALESCE(p_remarks, '')), '');
  IF v_remarks IS NOT NULL AND char_length(v_remarks) > 1000 THEN
    RAISE EXCEPTION 'Remarks must not exceed 1000 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one line item is required.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'Cannot exceed 100 line items in a single document.'
      USING ERRCODE = 'check_violation';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each line item must be a valid object.'
        USING ERRCODE = 'check_violation';
    END IF;

    v_desc := btrim(COALESCE(v_item->>'description', ''));
    IF char_length(v_desc) < 1 OR char_length(v_desc) > 300 THEN
      RAISE EXCEPTION 'Item description is required (1–300 characters).'
        USING ERRCODE = 'check_violation';
    END IF;

    IF COALESCE(v_item->>'quantity', '') !~ '^[0-9]+(\.[0-9]{1,2})?$' THEN
      RAISE EXCEPTION 'Invalid quantity for "%".', v_desc
        USING ERRCODE = 'check_violation';
    END IF;
    v_qty := (v_item->>'quantity')::NUMERIC(10, 2);
    IF v_qty <= 0 OR v_qty > 10000 THEN
      RAISE EXCEPTION 'Quantity for "%" must be greater than 0 and at most 10000.', v_desc
        USING ERRCODE = 'check_violation';
    END IF;

    IF COALESCE(v_item->>'rate', '') !~ '^[0-9]+(\.[0-9]{1,2})?$' THEN
      RAISE EXCEPTION 'Invalid rate for "%".', v_desc
        USING ERRCODE = 'check_violation';
    END IF;
    v_rate := (v_item->>'rate')::NUMERIC(12, 2);
    IF v_rate < 0 OR v_rate > 10000000 THEN
      RAISE EXCEPTION 'Rate for "%" must be between 0 and 10000000.', v_desc
        USING ERRCODE = 'check_violation';
    END IF;

    v_amount := ROUND(v_qty * v_rate, 2);
    v_subtotal := v_subtotal + v_amount;
  END LOOP;

  IF p_gst_enabled THEN
    v_gst_rate := 18.00;
    v_gst_amount := ROUND(v_subtotal * 0.18, 2);
  ELSE
    v_gst_rate := 0.00;
    v_gst_amount := 0.00;
  END IF;
  v_grand_total := v_subtotal + v_gst_amount;

  -- Serialize active-series assignment with create/cancel/restore
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ars_billing_active_series'));

  SELECT COALESCE(MAX(active_document_number) + 1, 7251)
  INTO v_active_number
  FROM public.billing_documents
  WHERE status = 'issued';

  INSERT INTO public.billing_documents (
    active_document_number,
    document_type,
    source_type,
    enquiry_id,
    enquiry_number_snapshot,
    customer_name,
    customer_phone,
    customer_email,
    customer_company,
    customer_address,
    original_work_summary,
    remarks,
    items_subtotal,
    gst_enabled,
    gst_rate,
    gst_amount,
    grand_total,
    status,
    client_token,
    created_by,
    created_by_name,
    created_by_role,
    created_by_employee_code,
    created_at,
    updated_at
  ) VALUES (
    v_active_number,
    v_doc_type,
    v_source_type,
    p_enquiry_id,
    v_enq_number,
    v_cust_name,
    v_cust_phone,
    v_cust_email,
    v_cust_company,
    v_cust_address,
    pg_catalog.left(v_work_summary, 3000),
    v_remarks,
    v_subtotal,
    p_gst_enabled,
    v_gst_rate,
    v_gst_amount,
    v_grand_total,
    'issued',
    p_client_token,
    v_actor_id,
    COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    v_actor_role,
    v_actor_code,
    v_now,
    v_now
  )
  RETURNING id, document_number INTO v_doc_id, v_doc_number;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_line_order := v_line_order + 1;
    v_item_source := lower(btrim(COALESCE(v_item->>'item_source', CASE WHEN v_source_type = 'enquiry' THEN 'additional' ELSE 'manual' END)));
    IF v_item_source NOT IN ('enquiry_work', 'enquiry_received_item', 'additional', 'manual') THEN
      v_item_source := CASE WHEN v_source_type = 'enquiry' THEN 'additional' ELSE 'manual' END;
    END IF;
    v_desc := btrim(COALESCE(v_item->>'description', ''));
    v_serial := NULLIF(btrim(COALESCE(v_item->>'serial_or_identifier', '')), '');
    v_qty := (v_item->>'quantity')::NUMERIC(10, 2);
    v_rate := (v_item->>'rate')::NUMERIC(12, 2);
    v_amount := ROUND(v_qty * v_rate, 2);

    INSERT INTO public.billing_document_items (
      document_id, line_order, item_source, description, serial_or_identifier, quantity, rate, amount, created_at
    ) VALUES (
      v_doc_id, v_line_order, v_item_source, v_desc, pg_catalog.left(v_serial, 200), v_qty, v_rate, v_amount, v_now
    );
  END LOOP;

  INSERT INTO public.audit_logs (
    actor_id, actor_email, actor_role, action, entity_type, entity_id, old_values, new_values, created_at
  ) VALUES (
    v_actor_id, v_actor_email, v_actor_role, 'INSERT', 'billing_documents', v_doc_id::text,
    '{}'::jsonb,
    pg_catalog.jsonb_build_object(
      'document_number', v_doc_number,
      'active_document_number', v_active_number,
      'document_type', v_doc_type,
      'source_type', v_source_type,
      'enquiry_id', p_enquiry_id,
      'items_subtotal', v_subtotal,
      'gst_enabled', p_gst_enabled,
      'gst_amount', v_gst_amount,
      'grand_total', v_grand_total
    ),
    v_now
  );

  IF p_enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      p_enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_DOCUMENT_CREATED',
      pg_catalog.left(
        upper(v_doc_type) || ' #' || v_active_number::text || ' (Orig #' || v_doc_number::text || ') issued (Grand Total: INR ' || v_grand_total::text || ')',
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', v_doc_id,
        'document_number', v_doc_number,
        'active_document_number', v_active_number,
        'document_type', v_doc_type,
        'grand_total', v_grand_total
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(v_doc_id);
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. UPDATE cancel_billing_document FOR BIN + TRANSACTIONAL COMPACTION
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_billing_document(
  p_document_id UUID,
  p_reason TEXT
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
  v_shift RECORD;
  v_clean_reason TEXT;
  v_old_active BIGINT;
  v_shifted_count INTEGER := 0;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to cancel billing documents.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email
  INTO v_actor_role, v_actor_name, v_actor_email
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
    RAISE EXCEPTION 'Access denied: Cancelling Invoice / Challan documents is restricted to Superadmin only.'
      USING ERRCODE = '42501';
  END IF;

  v_clean_reason := btrim(COALESCE(p_reason, ''));
  IF char_length(v_clean_reason) < 5 OR char_length(v_clean_reason) > 500 THEN
    RAISE EXCEPTION 'Cancellation reason must be between 5 and 500 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Serialize active-series compaction with create/cancel/restore
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ars_billing_active_series'));

  SELECT * INTO v_doc
  FROM public.billing_documents
  WHERE id = p_document_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Billing document not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_doc.status = 'cancelled' THEN
    RAISE EXCEPTION 'Billing document #% is already cancelled.', v_doc.document_number
      USING ERRCODE = 'check_violation';
  END IF;

  v_old_active := v_doc.active_document_number;

  INSERT INTO ars_internal.active_billing_cancellations (document_id, actor_id, nonce, authorized_at)
  VALUES (p_document_id, v_actor_id, gen_random_uuid()::text, v_now)
  ON CONFLICT (document_id) DO UPDATE
  SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

  UPDATE public.billing_documents
  SET
    status = 'cancelled',
    active_document_number = NULL,
    cancelled_by = v_actor_id,
    cancelled_by_name = COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    cancelled_by_role = v_actor_role,
    cancelled_at = v_now,
    cancellation_reason = v_clean_reason,
    updated_at = v_now
  WHERE id = p_document_id;

  -- Compact subsequent active numbers in ascending order so partial unique index never collides
  IF v_old_active IS NOT NULL THEN
    FOR v_shift IN
      SELECT id, active_document_number
      FROM public.billing_documents
      WHERE status = 'issued'
        AND active_document_number > v_old_active
      ORDER BY active_document_number ASC
      FOR UPDATE
    LOOP
      INSERT INTO ars_internal.active_billing_renumbering (document_id, actor_id, nonce, authorized_at)
      VALUES (v_shift.id, v_actor_id, gen_random_uuid()::text, v_now)
      ON CONFLICT (document_id) DO UPDATE
      SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

      UPDATE public.billing_documents
      SET active_document_number = v_shift.active_document_number - 1
      WHERE id = v_shift.id;

      v_shifted_count := v_shifted_count + 1;
    END LOOP;
  END IF;

  INSERT INTO public.audit_logs (
    actor_id, actor_email, actor_role, action, entity_type, entity_id, old_values, new_values, created_at
  ) VALUES (
    v_actor_id, v_actor_email, v_actor_role, 'STATUS_CHANGE', 'billing_documents', p_document_id::text,
    pg_catalog.jsonb_build_object(
      'status', 'issued',
      'document_number', v_doc.document_number,
      'active_document_number', v_old_active
    ),
    pg_catalog.jsonb_build_object(
      'status', 'cancelled',
      'active_document_number', NULL,
      'cancellation_reason', v_clean_reason,
      'compacted_active_rows', v_shifted_count
    ),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      v_doc.enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_DOCUMENT_CANCELLED',
      pg_catalog.left(
        upper(v_doc.document_type) || ' #' || COALESCE(v_old_active, v_doc.document_number)::text || ' (Orig #' || v_doc.document_number::text || ') moved to Bin. Reason: ' || v_clean_reason,
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'released_active_number', v_old_active,
        'cancellation_reason', v_clean_reason
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(p_document_id);
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. NEW SECURE RPC: public.restore_billing_document (Superadmin Only)
-- ----------------------------------------------------------------------------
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
    pg_catalog.jsonb_build_object('status', 'cancelled', 'document_number', v_doc.document_number),
    pg_catalog.jsonb_build_object('status', 'issued', 'document_number', v_doc.document_number, 'active_document_number', v_next_active),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      v_doc.enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_DOCUMENT_RESTORED',
      pg_catalog.left(
        upper(v_doc.document_type) || ' (Orig #' || v_doc.document_number::text || ') restored from Bin as active #' || v_next_active::text,
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'active_document_number', v_next_active
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(p_document_id);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_billing_document(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_billing_document(UUID) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
