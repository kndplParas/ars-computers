-- ============================================================================
-- ARS Computers — Combined Invoice / Challan Module (Backend & Schema)
-- Migration: 20261210000001_invoice_challan_module.sql
-- ============================================================================
-- OBJECTIVES:
-- 1. Shared numeric sequence starting at 7251 (7251, 7252, 7253...) used by
--    both Invoice and Challan documents; numbers are generated server-side only
--    and cancelled document numbers are never reused.
-- 2. Two creation sources: 'enquiry' (linked to public.enquiries, allowing
--    multiple documents per Enquiry) and 'direct' (standalone manual entry).
-- 3. Immutable customer & work snapshots + itemized line items with
--    server-side recalculation of line amounts, subtotal, optional 18% GST
--    (default OFF, never custom %), and grand total.
-- 4. Strict immutability triggers on issued documents & line items, controlled
--    cancellation via ars_internal.active_billing_cancellations nonce, and
--    full audit trail in audit_logs and enquiry_activities.
-- 5. SECURITY DEFINER RPCs with explicit ARS role & engineer-scope checks;
--    direct table access revoked from PUBLIC, anon, and authenticated.
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS ars_internal;
REVOKE ALL ON SCHEMA ars_internal FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 1. SHARED DOCUMENT NUMBER SEQUENCE (Starts at 7251)
-- ----------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.billing_document_number_seq
  START WITH 7251
  INCREMENT BY 1
  NO MINVALUE
  NO MAXVALUE
  CACHE 1;

REVOKE ALL ON SEQUENCE public.billing_document_number_seq FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. TABLE: public.billing_documents
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_number BIGINT UNIQUE NOT NULL DEFAULT pg_catalog.nextval('public.billing_document_number_seq'),
  document_type TEXT NOT NULL CHECK (document_type IN ('invoice', 'challan')),
  source_type TEXT NOT NULL CHECK (source_type IN ('enquiry', 'direct')),
  enquiry_id UUID REFERENCES public.enquiries(id) ON DELETE RESTRICT,
  enquiry_number_snapshot TEXT,

  -- Frozen Customer Snapshots
  customer_name TEXT NOT NULL CHECK (
    char_length(btrim(customer_name)) >= 2
    AND char_length(customer_name) <= 160
  ),
  customer_phone TEXT CHECK (
    customer_phone IS NULL OR char_length(customer_phone) <= 30
  ),
  customer_email TEXT CHECK (
    customer_email IS NULL OR char_length(customer_email) <= 160
  ),
  customer_company TEXT CHECK (
    customer_company IS NULL OR char_length(customer_company) <= 160
  ),
  customer_address TEXT CHECK (
    customer_address IS NULL OR char_length(customer_address) <= 500
  ),

  -- Work & Notes Snapshots
  original_work_summary TEXT CHECK (
    original_work_summary IS NULL OR char_length(original_work_summary) <= 3000
  ),
  remarks TEXT CHECK (
    remarks IS NULL OR char_length(remarks) <= 1000
  ),

  -- Server-Calculated Financials & Optional 18% GST
  items_subtotal NUMERIC(12, 2) NOT NULL CHECK (items_subtotal >= 0),
  gst_enabled BOOLEAN NOT NULL DEFAULT false,
  gst_rate NUMERIC(5, 2) NOT NULL DEFAULT 0.00 CHECK (
    (gst_enabled = false AND gst_rate = 0.00) OR
    (gst_enabled = true AND gst_rate = 18.00)
  ),
  gst_amount NUMERIC(12, 2) NOT NULL DEFAULT 0.00 CHECK (
    (gst_enabled = false AND gst_amount = 0.00) OR
    (gst_enabled = true AND gst_amount >= 0)
  ),
  grand_total NUMERIC(12, 2) NOT NULL CHECK (grand_total = items_subtotal + gst_amount),

  -- Lifecycle & Controlled Cancellation
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'cancelled')),
  cancelled_by UUID REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  cancelled_by_name TEXT,
  cancelled_by_role TEXT,
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT,

  -- Idempotency & Creator Audit
  client_token UUID,
  created_by UUID NOT NULL REFERENCES public.admin_users(id) ON DELETE RESTRICT,
  created_by_name TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  created_by_employee_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT chk_billing_docs_source_enquiry CHECK (
    (source_type = 'enquiry' AND enquiry_id IS NOT NULL) OR
    (source_type = 'direct' AND enquiry_id IS NULL)
  ),
  CONSTRAINT chk_billing_docs_cancellation CHECK (
    (status = 'issued' AND cancelled_at IS NULL AND cancelled_by IS NULL AND cancellation_reason IS NULL) OR
    (
      status = 'cancelled'
      AND cancelled_at IS NOT NULL
      AND cancelled_by IS NOT NULL
      AND cancellation_reason IS NOT NULL
      AND char_length(btrim(cancellation_reason)) >= 5
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_documents_client_token
  ON public.billing_documents (client_token)
  WHERE client_token IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_documents_enquiry_id
  ON public.billing_documents (enquiry_id)
  WHERE enquiry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_documents_type_status_created
  ON public.billing_documents (document_type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_documents_created_by
  ON public.billing_documents (created_by);

-- ----------------------------------------------------------------------------
-- 3. TABLE: public.billing_document_items
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_document_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL REFERENCES public.billing_documents(id) ON DELETE RESTRICT,
  line_order INTEGER NOT NULL CHECK (line_order >= 1),
  item_source TEXT NOT NULL DEFAULT 'manual' CHECK (
    item_source IN ('enquiry_work', 'enquiry_received_item', 'additional', 'manual')
  ),
  description TEXT NOT NULL CHECK (
    char_length(btrim(description)) >= 1
    AND char_length(description) <= 300
  ),
  serial_or_identifier TEXT CHECK (
    serial_or_identifier IS NULL OR char_length(serial_or_identifier) <= 200
  ),
  quantity NUMERIC(10, 2) NOT NULL CHECK (quantity > 0 AND quantity <= 10000),
  rate NUMERIC(12, 2) NOT NULL CHECK (rate >= 0 AND rate <= 10000000),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount = ROUND(quantity * rate, 2)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT uq_billing_document_items_order UNIQUE (document_id, line_order)
);

CREATE INDEX IF NOT EXISTS idx_billing_document_items_doc_order
  ON public.billing_document_items (document_id, line_order ASC);

-- ----------------------------------------------------------------------------
-- 4. CONTROLLED CANCELLATION LEDGER & IMMUTABILITY TRIGGERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ars_internal.active_billing_cancellations (
  document_id UUID PRIMARY KEY,
  actor_id UUID NOT NULL,
  nonce TEXT NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON TABLE ars_internal.active_billing_cancellations FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_protect_billing_documents_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_auth RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Immutability violation: Billing documents cannot be deleted; document numbers are permanent.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.document_number IS DISTINCT FROM NEW.document_number
       OR OLD.document_type IS DISTINCT FROM NEW.document_type
       OR OLD.source_type IS DISTINCT FROM NEW.source_type
       OR OLD.enquiry_id IS DISTINCT FROM NEW.enquiry_id
       OR OLD.enquiry_number_snapshot IS DISTINCT FROM NEW.enquiry_number_snapshot
       OR OLD.customer_name IS DISTINCT FROM NEW.customer_name
       OR OLD.customer_phone IS DISTINCT FROM NEW.customer_phone
       OR OLD.customer_email IS DISTINCT FROM NEW.customer_email
       OR OLD.customer_company IS DISTINCT FROM NEW.customer_company
       OR OLD.customer_address IS DISTINCT FROM NEW.customer_address
       OR OLD.original_work_summary IS DISTINCT FROM NEW.original_work_summary
       OR OLD.items_subtotal IS DISTINCT FROM NEW.items_subtotal
       OR OLD.gst_enabled IS DISTINCT FROM NEW.gst_enabled
       OR OLD.gst_rate IS DISTINCT FROM NEW.gst_rate
       OR OLD.gst_amount IS DISTINCT FROM NEW.gst_amount
       OR OLD.grand_total IS DISTINCT FROM NEW.grand_total
       OR OLD.created_by IS DISTINCT FROM NEW.created_by
       OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
      RAISE EXCEPTION 'Immutability violation: Issued billing document snapshots and totals cannot be altered.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF OLD.status = 'cancelled' THEN
      RAISE EXCEPTION 'Immutability violation: A cancelled billing document cannot be modified or reactivated.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF OLD.status = 'issued' AND NEW.status = 'cancelled' THEN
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

    RAISE EXCEPTION 'Immutability violation: Issued billing documents cannot be edited.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_billing_documents_immutability ON public.billing_documents;
CREATE TRIGGER trg_protect_billing_documents_immutability
  BEFORE UPDATE OR DELETE ON public.billing_documents
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_billing_documents_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_billing_documents_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Billing documents cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_documents_truncate ON public.billing_documents;
CREATE TRIGGER trg_prevent_billing_documents_truncate
  BEFORE TRUNCATE ON public.billing_documents
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_billing_documents_truncate();

CREATE OR REPLACE FUNCTION public.trg_protect_billing_document_items_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Billing document line items are immutable and cannot be modified or deleted.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_billing_document_items_immutability ON public.billing_document_items;
CREATE TRIGGER trg_protect_billing_document_items_immutability
  BEFORE UPDATE OR DELETE ON public.billing_document_items
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_billing_document_items_immutability();

CREATE OR REPLACE FUNCTION public.trg_prevent_billing_document_items_truncate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Immutability violation: Billing document line items cannot be truncated.'
    USING ERRCODE = 'check_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_billing_document_items_truncate ON public.billing_document_items;
CREATE TRIGGER trg_prevent_billing_document_items_truncate
  BEFORE TRUNCATE ON public.billing_document_items
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_prevent_billing_document_items_truncate();

ALTER TABLE public.billing_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_document_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_documents FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.billing_document_items FROM PUBLIC, anon, authenticated;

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
        'billing_documents'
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
    'BILLING_DOCUMENT_CANCELLED',
    'BILLING_DOCUMENT_PRINTED'
  ));

-- ----------------------------------------------------------------------------
-- 6. SECURE RPC: public.get_billing_document_by_id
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
    'items', v_items
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_billing_document_by_id(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_billing_document_by_id(UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. SECURE RPC: public.create_billing_document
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
BEGIN
  -- 1. Authenticate caller & role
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

  -- 2. Concurrency-safe idempotency check BEFORE consuming sequence number
  IF p_client_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_client_token::text));

    SELECT id INTO v_existing_id
    FROM public.billing_documents
    WHERE client_token = p_client_token;

    IF FOUND THEN
      RETURN public.get_billing_document_by_id(v_existing_id);
    END IF;
  END IF;

  -- 3. Validate document type, source type, and GST flag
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

  -- 4. Resolve & snapshot customer + work details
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

    IF v_actor_role <> 'superadmin' THEN
      IF COALESCE(v_enq.is_in_bin, false)
         OR v_enq.status = 'in_bin'
         OR COALESCE(v_enq.is_removed, false) THEN
        RAISE EXCEPTION 'Access denied: Cannot create document for a binned or removed enquiry.'
          USING ERRCODE = '42501';
      END IF;

      IF v_actor_role = 'engineer' AND NOT (
        v_enq.assigned_employee_id = v_actor_id
        OR (v_enq.assigned_employee_id IS NULL AND v_enq.status = 'new')
      ) THEN
        RAISE EXCEPTION 'Access denied: Engineers can only create documents for enquiries within their assigned scope.'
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

  -- 5. Validate items & calculate totals server-side BEFORE consuming sequence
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

  -- 6. Insert document header (server generates document_number from shared sequence)
  INSERT INTO public.billing_documents (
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
    v_doc_type,
    v_source_type,
    p_enquiry_id,
    CASE WHEN v_source_type = 'enquiry' THEN v_enq.enquiry_number ELSE NULL END,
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

  -- 7. Insert line items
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
      document_id,
      line_order,
      item_source,
      description,
      serial_or_identifier,
      quantity,
      rate,
      amount,
      created_at
    ) VALUES (
      v_doc_id,
      v_line_order,
      v_item_source,
      v_desc,
      pg_catalog.left(v_serial, 200),
      v_qty,
      v_rate,
      v_amount,
      v_now
    );
  END LOOP;

  -- 8. Audit trail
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
    'billing_documents',
    v_doc_id::text,
    '{}'::jsonb,
    pg_catalog.jsonb_build_object(
      'document_number', v_doc_number,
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
      'BILLING_DOCUMENT_CREATED',
      pg_catalog.left(
        upper(v_doc_type) || ' #' || v_doc_number::text || ' issued (Grand Total: INR ' || v_grand_total::text || ')',
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', v_doc_id,
        'document_number', v_doc_number,
        'document_type', v_doc_type,
        'grand_total', v_grand_total
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(v_doc_id);
END;
$$;

REVOKE ALL ON FUNCTION public.create_billing_document(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_billing_document(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, JSONB, UUID) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. SECURE RPC: public.get_billing_documents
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
    SELECT d.*
    FROM public.billing_documents d
    LEFT JOIN public.enquiries e ON e.id = d.enquiry_id
    WHERE (p_document_type IS NULL OR d.document_type = lower(btrim(p_document_type)))
      AND (p_status IS NULL OR d.status = lower(btrim(p_status)))
      AND (p_enquiry_id IS NULL OR d.enquiry_id = p_enquiry_id)
      AND (
        v_role NOT IN ('engineer', 'technical')
        OR (
          d.enquiry_id IS NOT NULL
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
        OR d.document_number::text ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(d.enquiry_number_snapshot, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR d.customer_name ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(d.customer_phone, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
        OR COALESCE(d.customer_company, '') ILIKE ('%' || v_search || '%') ESCAPE '\'
      )
    ORDER BY d.document_number DESC
    LIMIT v_limit
  ) d;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.get_billing_documents(TEXT, TEXT, TEXT, UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_billing_documents(TEXT, TEXT, TEXT, UUID, INTEGER) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. SECURE RPC: public.cancel_billing_document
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
  v_clean_reason TEXT;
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

  INSERT INTO ars_internal.active_billing_cancellations (document_id, actor_id, nonce, authorized_at)
  VALUES (p_document_id, v_actor_id, gen_random_uuid()::text, v_now)
  ON CONFLICT (document_id) DO UPDATE
  SET actor_id = EXCLUDED.actor_id, nonce = EXCLUDED.nonce, authorized_at = EXCLUDED.authorized_at;

  UPDATE public.billing_documents
  SET
    status = 'cancelled',
    cancelled_by = v_actor_id,
    cancelled_by_name = COALESCE(NULLIF(btrim(v_actor_name), ''), v_actor_email, 'Staff'),
    cancelled_by_role = v_actor_role,
    cancelled_at = v_now,
    cancellation_reason = v_clean_reason,
    updated_at = v_now
  WHERE id = p_document_id;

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
    'STATUS_CHANGE',
    'billing_documents',
    p_document_id::text,
    pg_catalog.jsonb_build_object('status', 'issued', 'document_number', v_doc.document_number),
    pg_catalog.jsonb_build_object('status', 'cancelled', 'cancellation_reason', v_clean_reason),
    v_now
  );

  IF v_doc.enquiry_id IS NOT NULL THEN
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
      v_doc.enquiry_id,
      v_actor_id,
      v_actor_email,
      v_actor_role,
      'BILLING_DOCUMENT_CANCELLED',
      pg_catalog.left(
        upper(v_doc.document_type) || ' #' || v_doc.document_number::text || ' cancelled. Reason: ' || v_clean_reason,
        3000
      ),
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', v_doc.document_number,
        'cancellation_reason', v_clean_reason
      ),
      v_now
    );
  END IF;

  RETURN public.get_billing_document_by_id(p_document_id);
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_billing_document(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_billing_document(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 10. SECURE RPC: public.record_billing_document_print
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_billing_document_print(
  p_document_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  v_actor_id UUID;
  v_actor_role TEXT;
  v_actor_email TEXT;
  v_doc_payload JSONB;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  v_doc_payload := public.get_billing_document_by_id(p_document_id);

  v_actor_id := auth.uid();
  SELECT role, email
  INTO v_actor_role, v_actor_email
  FROM public.admin_users
  WHERE id = v_actor_id AND is_active = true;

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
    'billing_documents',
    p_document_id::text,
    '{}'::jsonb,
    pg_catalog.jsonb_build_object(
      'event', 'DOCUMENT_PRINTED',
      'document_number', (v_doc_payload->>'document_number')::BIGINT,
      'document_type', v_doc_payload->>'document_type'
    ),
    v_now
  );

  IF (v_doc_payload->>'enquiry_id') IS NOT NULL THEN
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
      (v_doc_payload->>'enquiry_id')::UUID,
      v_actor_id,
      v_actor_email,
      v_actor_role,
      'BILLING_DOCUMENT_PRINTED',
      upper(v_doc_payload->>'document_type') || ' #' || (v_doc_payload->>'document_number') || ' printed / reprinted.',
      pg_catalog.jsonb_build_object(
        'document_id', p_document_id,
        'document_number', (v_doc_payload->>'document_number')::BIGINT
      ),
      v_now
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'document_id', p_document_id,
    'document_number', (v_doc_payload->>'document_number')::BIGINT,
    'printed_at', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_billing_document_print(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_billing_document_print(UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
