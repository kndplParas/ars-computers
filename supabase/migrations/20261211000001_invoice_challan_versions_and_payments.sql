-- ============================================================================
-- ARS Computers — Invoice / Challan Version History & Invoice Payments
-- Migration: 20261211000001_invoice_challan_versions_and_payments.sql
-- ============================================================================
-- Adds:
-- 1. Append-only public.billing_document_versions (preserves document_number,
--    records old/new diffs, editor, timestamp, and reason for every edit).
-- 2. Controlled ars_internal.active_billing_edits authorization ledger so
--    only edit_billing_document() can update issued documents/items.
-- 3. Append-only public.billing_document_payments for Invoices (partial/full
--    payments, IST date, mode, reference/notes, overpayment guard).
-- 4. Updated get_billing_document_by_id & get_billing_documents returning
--    version history, payment history, total_received, remaining_balance,
--    and payment_status (Unpaid / Partially Paid / Paid).
-- 5. Secure RPCs: edit_billing_document & record_billing_invoice_payment.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ADD VERSION METADATA COLUMNS TO billing_documents
-- ----------------------------------------------------------------------------
ALTER TABLE public.billing_documents
  ADD COLUMN IF NOT EXISTS current_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_edited_by UUID,
  ADD COLUMN IF NOT EXISTS last_edited_by_name TEXT,
  ADD COLUMN IF NOT EXISTS last_edited_by_role TEXT,
  ADD COLUMN IF NOT EXISTS last_edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_edit_reason TEXT;

-- ----------------------------------------------------------------------------
-- 2. APPEND-ONLY VERSION HISTORY TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_document_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES public.billing_documents(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number >= 1),
  document_number INTEGER NOT NULL CHECK (document_number >= 7251),
  document_type TEXT NOT NULL CHECK (document_type IN ('invoice', 'challan')),
  source_type TEXT NOT NULL CHECK (source_type IN ('enquiry', 'direct')),
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  customer_email TEXT,
  customer_company TEXT,
  customer_address TEXT,
  original_work_summary TEXT,
  remarks TEXT,
  items_subtotal NUMERIC(12, 2) NOT NULL CHECK (items_subtotal >= 0),
  gst_enabled BOOLEAN NOT NULL DEFAULT false,
  gst_rate NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (gst_rate IN (0, 18)),
  gst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (gst_amount >= 0),
  grand_total NUMERIC(12, 2) NOT NULL CHECK (grand_total >= 0),
  items_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  edit_reason TEXT,
  changed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  edited_by UUID NOT NULL,
  edited_by_name TEXT NOT NULL,
  edited_by_role TEXT NOT NULL,
  edited_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (document_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_billing_document_versions_doc_ver
  ON public.billing_document_versions (document_id, version_number DESC);

ALTER TABLE public.billing_document_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_document_versions FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_protect_billing_document_versions_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Billing document version history is append-only and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_billing_document_versions_immutability ON public.billing_document_versions;
CREATE TRIGGER trg_protect_billing_document_versions_immutability
  BEFORE UPDATE OR DELETE ON public.billing_document_versions
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_billing_document_versions_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_billing_document_versions_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Billing document version history cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_document_versions_truncate ON public.billing_document_versions;
CREATE TRIGGER trg_prevent_billing_document_versions_truncate
  BEFORE TRUNCATE ON public.billing_document_versions
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_billing_document_versions_truncate();

-- ----------------------------------------------------------------------------
-- 3. APPEND-ONLY INVOICE PAYMENTS TABLE
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_document_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES public.billing_documents(id) ON DELETE RESTRICT,
  document_number INTEGER NOT NULL CHECK (document_number >= 7251),
  payment_sequence INTEGER NOT NULL CHECK (payment_sequence >= 1),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  payment_date DATE NOT NULL DEFAULT ((clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Bank Transfer', 'Card', 'Other')),
  reference_number TEXT,
  notes TEXT,
  client_token UUID,
  recorded_by UUID NOT NULL,
  recorded_by_name TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (document_id, payment_sequence)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_document_payments_client_token
  ON public.billing_document_payments (document_id, client_token)
  WHERE client_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_document_payments_doc_seq
  ON public.billing_document_payments (document_id, payment_sequence ASC);

ALTER TABLE public.billing_document_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_document_payments FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_protect_billing_document_payments_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Invoice payment records are append-only and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_billing_document_payments_immutability ON public.billing_document_payments;
CREATE TRIGGER trg_protect_billing_document_payments_immutability
  BEFORE UPDATE OR DELETE ON public.billing_document_payments
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_billing_document_payments_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_billing_document_payments_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Invoice payment records cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_document_payments_truncate ON public.billing_document_payments;
CREATE TRIGGER trg_prevent_billing_document_payments_truncate
  BEFORE TRUNCATE ON public.billing_document_payments
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_billing_document_payments_truncate();

-- ----------------------------------------------------------------------------
-- 4. CONTROLLED EDIT AUTHORIZATION LEDGER & UPDATED IMMUTABILITY TRIGGERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ars_internal.active_billing_edits (
  document_id UUID PRIMARY KEY,
  actor_id UUID NOT NULL,
  nonce TEXT NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON TABLE ars_internal.active_billing_edits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_protect_billing_documents_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth RECORD;
  v_edit_auth RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Immutability violation: Billing documents cannot be deleted; document numbers are permanent.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Permanent identity & linkage fields can NEVER be altered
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

    IF OLD.status = 'cancelled' THEN
      RAISE EXCEPTION 'Immutability violation: A cancelled billing document cannot be modified or reactivated.'
        USING ERRCODE = 'check_violation';
    END IF;

    -- Controlled cancellation path
    IF OLD.status = 'issued' AND NEW.status = 'cancelled' THEN
      IF OLD.customer_name IS DISTINCT FROM NEW.customer_name
         OR OLD.items_subtotal IS DISTINCT FROM NEW.items_subtotal
         OR OLD.grand_total IS DISTINCT FROM NEW.grand_total THEN
        RAISE EXCEPTION 'Immutability violation: Cancellation cannot alter customer or total snapshots.'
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

    -- Controlled edit path via edit_billing_document()
    IF OLD.status = 'issued' AND NEW.status = 'issued' THEN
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

CREATE OR REPLACE FUNCTION public.trg_protect_billing_document_items_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_doc_id UUID;
BEGIN
  v_doc_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.document_id ELSE NEW.document_id END;

  IF EXISTS (
    SELECT 1
    FROM ars_internal.active_billing_edits e
    WHERE e.document_id = v_doc_id
      AND e.authorized_at >= (clock_timestamp() - interval '30 seconds')
  ) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  RAISE EXCEPTION 'Immutability violation: Billing document line items can only be updated via edit_billing_document().'
    USING ERRCODE = 'check_violation';
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. EXTEND AUDIT & ENQUIRY ACTIVITY CONSTRAINTS (Additive)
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
        'enquiry_received_items',
        'billing_documents',
        'billing_document_payments'
      ));
  END IF;
END $$;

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
    'BILLING_DOCUMENT_PRINTED'
  ));

-- ----------------------------------------------------------------------------
-- 6. UPDATED RPC: public.get_billing_document_by_id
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
    'last_edited_by', v_doc.last_edited_by,
    'last_edited_by_name', v_doc.last_edited_by_name,
    'last_edited_by_role', v_doc.last_edited_by_role,
    'last_edited_at', v_doc.last_edited_at,
    'last_edit_reason', v_doc.last_edit_reason,
    'total_received', v_total_received,
    'remaining_balance', v_remaining_balance,
    'payment_status', v_payment_status,
    'cancelled_by', v_doc.cancelled_by,
    'cancelled_by_name', v_doc.cancelled_by_name,
    'cancelled_by_role', v_doc.cancelled_by_role,
    'cancelled_at', v_doc.cancelled_at,
    'cancellation_reason', v_doc.cancellation_reason,
    'created_by', v_doc.created_by,
    'created_by_name', v_doc.created_by_name,
    'created_by_role', v_doc.created_by_role,
    'created_by_employee_code', v_doc.created_by_employee_code,
    'created_at', v_doc.created_at,
    'updated_at', v_doc.updated_at,
    'items', v_items,
    'versions', v_versions,
    'payments', v_payments
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. UPDATED RPC: public.get_billing_documents
-- ----------------------------------------------------------------------------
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
      ORDER BY d.document_number DESC
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM (
    SELECT
      bd.*,
      COALESCE(pay.total_received, 0)::NUMERIC(12, 2) AS total_received
    FROM public.billing_documents bd
    LEFT JOIN public.enquiries e ON e.id = bd.enquiry_id
    LEFT JOIN (
      SELECT document_id, SUM(amount)::NUMERIC(12, 2) AS total_received
      FROM public.billing_document_payments
      GROUP BY document_id
    ) pay ON pay.document_id = bd.id
    WHERE (p_document_type IS NULL OR bd.document_type = lower(btrim(p_document_type)))
      AND (p_status IS NULL OR bd.status = lower(btrim(p_status)))
      AND (p_enquiry_id IS NULL OR bd.enquiry_id = p_enquiry_id)
      AND (
        v_role NOT IN ('engineer', 'technical')
        OR (
          bd.enquiry_id IS NOT NULL
          AND NOT COALESCE(e.is_in_bin, false)
          AND NOT COALESCE(e.is_removed, false)
          AND (
            e.assigned_employee_id = v_actor_id
            OR (e.assigned_employee_id IS NULL AND e.status = 'new')
          )
        )
      )
      AND (
        v_search IS NULL
        OR bd.document_number::text ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.enquiry_number_snapshot, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR bd.customer_name ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.customer_phone, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(bd.customer_company, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
      )
    ORDER BY bd.document_number DESC
    LIMIT v_limit
  ) d;

  RETURN v_rows;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. SECURE RPC: public.edit_billing_document
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.edit_billing_document(
  p_document_id UUID,
  p_customer_name TEXT,
  p_customer_phone TEXT DEFAULT NULL,
  p_customer_email TEXT DEFAULT NULL,
  p_customer_company TEXT DEFAULT NULL,
  p_customer_address TEXT DEFAULT NULL,
  p_original_work_summary TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL,
  p_gst_enabled BOOLEAN DEFAULT false,
  p_items JSONB DEFAULT '[]'::jsonb,
  p_edit_reason TEXT DEFAULT NULL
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
  v_clean_reason TEXT;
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
  v_subtotal NUMERIC(12, 2) := 0;
  v_gst_enabled BOOLEAN := COALESCE(p_gst_enabled, false);
  v_gst_rate NUMERIC(5, 2) := 0;
  v_gst_amount NUMERIC(12, 2) := 0;
  v_grand_total NUMERIC(12, 2) := 0;
  v_paid_so_far NUMERIC(12, 2) := 0;
  v_old_items JSONB;
  v_new_items JSONB := '[]'::jsonb;
  v_next_version INTEGER;
  v_changed_fields JSONB;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to edit billing documents.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email
  INTO v_actor_role, v_actor_name, v_actor_email
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Editing Invoice / Challan documents is restricted to Superadmin, Admin, Account, and HR roles.'
      USING ERRCODE = '42501';
  END IF;

  v_clean_reason := btrim(COALESCE(p_edit_reason, ''));
  IF char_length(v_clean_reason) < 5 OR char_length(v_clean_reason) > 500 THEN
    RAISE EXCEPTION 'Edit reason must be between 5 and 500 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_cust_name := btrim(COALESCE(p_customer_name, ''));
  IF char_length(v_cust_name) < 2 OR char_length(v_cust_name) > 160 THEN
    RAISE EXCEPTION 'Customer name must be between 2 and 160 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' OR pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one line item is required.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF pg_catalog.jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'Cannot exceed 100 line items per document.'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO v_doc
  FROM public.billing_documents
  WHERE id = p_document_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Billing document not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_doc.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cancelled document #% cannot be edited.', v_doc.document_number
      USING ERRCODE = 'check_violation';
  END IF;

  v_cust_phone := NULLIF(btrim(COALESCE(p_customer_phone, '')), '');
  v_cust_email := NULLIF(btrim(COALESCE(p_customer_email, '')), '');
  v_cust_company := NULLIF(btrim(COALESCE(p_customer_company, '')), '');
  v_cust_address := NULLIF(btrim(COALESCE(p_customer_address, '')), '');
  v_work_summary := NULLIF(btrim(COALESCE(p_original_work_summary, '')), '');
  v_remarks := NULLIF(btrim(COALESCE(p_remarks, '')), '');

  -- Validate & compute new totals server-side
  FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    v_line_order := v_line_order + 1;
    v_item_source := lower(btrim(COALESCE(v_item->>'item_source', 'manual')));
    IF v_item_source NOT IN ('enquiry_work', 'enquiry_received_item', 'additional', 'manual') THEN
      v_item_source := 'manual';
    END IF;

    v_desc := btrim(COALESCE(v_item->>'description', ''));
    IF char_length(v_desc) < 1 OR char_length(v_desc) > 300 THEN
      RAISE EXCEPTION 'Line item #% description must be between 1 and 300 characters.', v_line_order
        USING ERRCODE = 'check_violation';
    END IF;

    v_serial := NULLIF(btrim(COALESCE(v_item->>'serial_or_identifier', '')), '');
    v_qty := ROUND(COALESCE((v_item->>'quantity')::NUMERIC, 0), 2);
    v_rate := ROUND(COALESCE((v_item->>'rate')::NUMERIC, -1), 2);

    IF v_qty <= 0 OR v_qty > 10000 THEN
      RAISE EXCEPTION 'Line item #% quantity must be greater than 0 and <= 10000.', v_line_order
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_rate < 0 OR v_rate > 10000000 THEN
      RAISE EXCEPTION 'Line item #% rate must be >= 0 and <= 10000000.', v_line_order
        USING ERRCODE = 'check_violation';
    END IF;

    v_amount := ROUND(v_qty * v_rate, 2);
    v_subtotal := v_subtotal + v_amount;

    v_new_items := v_new_items || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'line_order', v_line_order,
        'item_source', v_item_source,
        'description', v_desc,
        'serial_or_identifier', v_serial,
        'quantity', v_qty,
        'rate', v_rate,
        'amount', v_amount
      )
    );
  END LOOP;

  IF v_gst_enabled THEN
    v_gst_rate := 18;
    v_gst_amount := ROUND(v_subtotal * 0.18, 2);
  ELSE
    v_gst_rate := 0;
    v_gst_amount := 0;
  END IF;
  v_grand_total := ROUND(v_subtotal + v_gst_amount, 2);

  SELECT COALESCE(SUM(amount), 0)::NUMERIC(12, 2)
  INTO v_paid_so_far
  FROM public.billing_document_payments
  WHERE document_id = p_document_id;

  IF v_grand_total < v_paid_so_far THEN
    RAISE EXCEPTION 'New % total (INR %) cannot be less than already received payments (INR %).',
      INITCAP(v_doc.document_type), v_grand_total, v_paid_so_far
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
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
  INTO v_old_items
  FROM public.billing_document_items i
  WHERE i.document_id = p_document_id;

  -- Backfill Version 1 if document was created before version history existed
  IF NOT EXISTS (
    SELECT 1 FROM public.billing_document_versions
    WHERE document_id = p_document_id AND version_number = 1
  ) THEN
    INSERT INTO public.billing_document_versions (
      document_id, version_number, document_number, document_type, source_type,
      customer_name, customer_phone, customer_email, customer_company, customer_address,
      original_work_summary, remarks, items_subtotal, gst_enabled, gst_rate, gst_amount, grand_total,
      items_snapshot, edit_reason, changed_fields, edited_by, edited_by_name, edited_by_role, edited_at
    ) VALUES (
      v_doc.id, 1, v_doc.document_number, v_doc.document_type, v_doc.source_type,
      v_doc.customer_name, v_doc.customer_phone, v_doc.customer_email, v_doc.customer_company, v_doc.customer_address,
      v_doc.original_work_summary, v_doc.remarks, v_doc.items_subtotal, v_doc.gst_enabled, v_doc.gst_rate, v_doc.gst_amount, v_doc.grand_total,
      v_old_items, 'Initial issued version', '{}'::jsonb,
      v_doc.created_by, v_doc.created_by_name, v_doc.created_by_role, v_doc.created_at
    );
  END IF;

  SELECT COALESCE(MAX(version_number), 1) + 1
  INTO v_next_version
  FROM public.billing_document_versions
  WHERE document_id = p_document_id;

  v_changed_fields := pg_catalog.jsonb_build_object(
    'old', pg_catalog.jsonb_build_object(
      'customer_name', v_doc.customer_name,
      'customer_phone', v_doc.customer_phone,
      'customer_address', v_doc.customer_address,
      'remarks', v_doc.remarks,
      'gst_enabled', v_doc.gst_enabled,
      'items_subtotal', v_doc.items_subtotal,
      'gst_amount', v_doc.gst_amount,
      'grand_total', v_doc.grand_total,
      'items_count', pg_catalog.jsonb_array_length(v_old_items)
    ),
    'new', pg_catalog.jsonb_build_object(
      'customer_name', v_cust_name,
      'customer_phone', v_cust_phone,
      'customer_address', v_cust_address,
      'remarks', v_remarks,
      'gst_enabled', v_gst_enabled,
      'items_subtotal', v_subtotal,
      'gst_amount', v_gst_amount,
      'grand_total', v_grand_total,
      'items_count', v_line_order
    )
  );

  INSERT INTO public.billing_document_versions (
    document_id, version_number, document_number, document_type, source_type,
    customer_name, customer_phone, customer_email, customer_company, customer_address,
    original_work_summary, remarks, items_subtotal, gst_enabled, gst_rate, gst_amount, grand_total,
    items_snapshot, edit_reason, changed_fields, edited_by, edited_by_name, edited_by_role, edited_at
  ) VALUES (
    v_doc.id, v_next_version, v_doc.document_number, v_doc.document_type, v_doc.source_type,
    v_cust_name, v_cust_phone, v_cust_email, v_cust_company, v_cust_address,
    v_work_summary, v_remarks, v_subtotal, v_gst_enabled, v_gst_rate, v_gst_amount, v_grand_total,
    v_new_items, v_clean_reason, v_changed_fields,
    v_actor_id, COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'), v_actor_role, v_now
  );

  INSERT INTO ars_internal.active_billing_edits (document_id, actor_id, nonce, authorized_at)
  VALUES (p_document_id, v_actor_id, gen_random_uuid()::text, v_now)
  ON CONFLICT (document_id) DO UPDATE
  SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

  DELETE FROM public.billing_document_items WHERE document_id = p_document_id;

  FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_new_items)
  LOOP
    INSERT INTO public.billing_document_items (
      document_id, line_order, item_source, description, serial_or_identifier, quantity, rate, amount
    ) VALUES (
      p_document_id,
      (v_item->>'line_order')::INTEGER,
      v_item->>'item_source',
      v_item->>'description',
      NULLIF(v_item->>'serial_or_identifier', ''),
      (v_item->>'quantity')::NUMERIC(10, 2),
      (v_item->>'rate')::NUMERIC(12, 2),
      (v_item->>'amount')::NUMERIC(12, 2)
    );
  END LOOP;

  UPDATE public.billing_documents
  SET
    customer_name = v_cust_name,
    customer_phone = v_cust_phone,
    customer_email = v_cust_email,
    customer_company = v_cust_company,
    customer_address = v_cust_address,
    original_work_summary = v_work_summary,
    remarks = v_remarks,
    items_subtotal = v_subtotal,
    gst_enabled = v_gst_enabled,
    gst_rate = v_gst_rate,
    gst_amount = v_gst_amount,
    grand_total = v_grand_total,
    current_version = v_next_version,
    last_edited_by = v_actor_id,
    last_edited_by_name = COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    last_edited_by_role = v_actor_role,
    last_edited_at = v_now,
    last_edit_reason = v_clean_reason,
    updated_at = v_now
  WHERE id = p_document_id;

  DELETE FROM ars_internal.active_billing_edits WHERE document_id = p_document_id;

  INSERT INTO public.audit_logs (
    actor_id, actor_email, actor_role, action, entity_type, entity_id, old_values, new_values, created_at
  ) VALUES (
    v_actor_id, v_actor_email, v_actor_role, 'UPDATE', 'billing_documents', p_document_id::text,
    v_changed_fields->'old',
    (v_changed_fields->'new') || pg_catalog.jsonb_build_object('version_number', v_next_version, 'edit_reason', v_clean_reason),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      v_doc.enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_DOCUMENT_EDITED',
      pg_catalog.left(
        upper(v_doc.document_type) || ' #' || v_doc.document_number::text || ' edited (v' || v_next_version::text || '). Reason: ' || v_clean_reason,
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'version_number', v_next_version,
        'edit_reason', v_clean_reason,
        'grand_total', v_grand_total
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(p_document_id);
END;
$$;

REVOKE ALL ON FUNCTION public.edit_billing_document(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.edit_billing_document(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. SECURE RPC: public.record_billing_invoice_payment
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_billing_invoice_payment(
  p_document_id UUID,
  p_amount NUMERIC,
  p_payment_date DATE DEFAULT NULL,
  p_payment_mode TEXT DEFAULT 'Cash',
  p_reference_number TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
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
  v_doc RECORD;
  v_amount NUMERIC(12, 2);
  v_payment_date DATE;
  v_mode TEXT;
  v_ref TEXT;
  v_notes TEXT;
  v_paid_so_far NUMERIC(12, 2);
  v_remaining NUMERIC(12, 2);
  v_next_seq INTEGER;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to record invoice payments.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT role, full_name, email
  INTO v_actor_role, v_actor_name, v_actor_email
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('superadmin', 'admin', 'hr', 'account') THEN
    RAISE EXCEPTION 'Access denied: Recording invoice payments is restricted to Superadmin, Admin, Account, and HR roles.'
      USING ERRCODE = '42501';
  END IF;

  v_amount := ROUND(COALESCE(p_amount, 0), 2);
  IF v_amount <= 0 OR v_amount > 100000000 THEN
    RAISE EXCEPTION 'Payment amount must be greater than 0.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_mode := btrim(COALESCE(p_payment_mode, ''));
  IF v_mode NOT IN ('Cash', 'UPI', 'Bank Transfer', 'Card', 'Other') THEN
    RAISE EXCEPTION 'Invalid payment mode. Allowed modes: Cash, UPI, Bank Transfer, Card, Other.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_payment_date := COALESCE(p_payment_date, (v_now AT TIME ZONE 'Asia/Kolkata')::date);
  v_ref := NULLIF(btrim(COALESCE(p_reference_number, '')), '');
  IF v_ref IS NOT NULL AND char_length(v_ref) > 120 THEN
    RAISE EXCEPTION 'Transaction/reference number cannot exceed 120 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  v_notes := NULLIF(btrim(COALESCE(p_notes, '')), '');
  IF v_notes IS NOT NULL AND char_length(v_notes) > 500 THEN
    RAISE EXCEPTION 'Payment notes cannot exceed 500 characters.'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO v_doc
  FROM public.billing_documents
  WHERE id = p_document_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Billing document not found.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_doc.document_type NOT IN ('invoice', 'challan') THEN
    RAISE EXCEPTION 'Unsupported billing document type (%) for payment.', v_doc.document_type
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_doc.status = 'cancelled' THEN
    RAISE EXCEPTION 'Cannot record payment for cancelled % #%.',
      INITCAP(v_doc.document_type), v_doc.document_number
      USING ERRCODE = 'check_violation';
  END IF;

  -- Idempotent retry check
  IF p_client_token IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.billing_document_payments
    WHERE document_id = p_document_id AND client_token = p_client_token
  ) THEN
    RETURN public.get_billing_document_by_id(p_document_id);
  END IF;

  SELECT COALESCE(SUM(amount), 0)::NUMERIC(12, 2)
  INTO v_paid_so_far
  FROM public.billing_document_payments
  WHERE document_id = p_document_id;

  v_remaining := ROUND(v_doc.grand_total - v_paid_so_far, 2);
  IF v_amount > v_remaining THEN
    RAISE EXCEPTION 'Overpayment prevented: Payment (INR %) exceeds remaining balance (INR %) on % #%.',
      v_amount, GREATEST(v_remaining, 0), INITCAP(v_doc.document_type), v_doc.document_number
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT COALESCE(MAX(payment_sequence), 0) + 1
  INTO v_next_seq
  FROM public.billing_document_payments
  WHERE document_id = p_document_id;

  INSERT INTO public.billing_document_payments (
    document_id, document_number, payment_sequence, amount, payment_date, payment_mode,
    reference_number, notes, client_token, recorded_by, recorded_by_name, recorded_by_role, recorded_at
  ) VALUES (
    p_document_id, v_doc.document_number, v_next_seq, v_amount, v_payment_date, v_mode,
    v_ref, v_notes, p_client_token,
    v_actor_id, COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'), v_actor_role, v_now
  );

  INSERT INTO public.audit_logs (
    actor_id, actor_email, actor_role, action, entity_type, entity_id, old_values, new_values, created_at
  ) VALUES (
    v_actor_id, v_actor_email, v_actor_role, 'CREATE', 'billing_document_payments', p_document_id::text,
    pg_catalog.jsonb_build_object('total_received_before', v_paid_so_far),
    pg_catalog.jsonb_build_object(
      'document_number', v_doc.document_number,
      'document_type', v_doc.document_type,
      'payment_sequence', v_next_seq,
      'amount', v_amount,
      'payment_date', v_payment_date,
      'payment_mode', v_mode,
      'reference_number', v_ref,
      'total_received_after', ROUND(v_paid_so_far + v_amount, 2)
    ),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
    INSERT INTO public.enquiry_activities (
      enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at
    ) VALUES (
      v_doc.enquiry_id, v_actor_id, v_actor_email, v_actor_role,
      'BILLING_PAYMENT_RECORDED',
      pg_catalog.left(
        'Payment of INR ' || v_amount::text || ' (' || v_mode || ') recorded on ' || UPPER(v_doc.document_type) || ' #' || v_doc.document_number::text,
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'document_type', v_doc.document_type,
        'amount', v_amount,
        'payment_mode', v_mode,
        'payment_date', v_payment_date
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(p_document_id);
END;
$$;

REVOKE ALL ON FUNCTION public.record_billing_invoice_payment(UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_billing_invoice_payment(UUID, NUMERIC, DATE, TEXT, TEXT, TEXT, UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
