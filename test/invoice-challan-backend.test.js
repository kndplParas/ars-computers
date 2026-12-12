import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')

const migrationPath = path.join(repoRoot, 'supabase/migrations/20261210000001_invoice_challan_module.sql')
const sql = fs.readFileSync(migrationPath, 'utf8')

/**
 * Pure reference mirror of the PostgreSQL server-side calculation rules in
 * public.create_billing_document() for deterministic verification.
 */
function calculateServerBillingTotals(items, gstEnabled) {
  if (typeof gstEnabled !== 'boolean') {
    throw new Error('gst_enabled must be explicitly true or false.')
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('At least one line item is required.')
  }

  let subtotalCents = 0
  const computedItems = items.map((item) => {
    const qty = Number(item.quantity)
    const rate = Number(item.rate)
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) {
      throw new Error('Invalid quantity')
    }
    if (!Number.isFinite(rate) || rate < 0 || rate > 10000000) {
      throw new Error('Invalid rate')
    }
    const lineAmountCents = Math.round(qty * rate * 100)
    subtotalCents += lineAmountCents
    return {
      ...item,
      quantity: qty,
      rate,
      amount: Number((lineAmountCents / 100).toFixed(2))
    }
  })

  const items_subtotal = Number((subtotalCents / 100).toFixed(2))
  const gst_rate = gstEnabled ? 18 : 0
  const gst_amount = gstEnabled ? Number((Math.round(items_subtotal * 18) / 100).toFixed(2)) : 0
  const grand_total = Number(((subtotalCents + Math.round(gst_amount * 100)) / 100).toFixed(2))

  return {
    items: computedItems,
    items_subtotal,
    gst_enabled: gstEnabled,
    gst_rate,
    gst_amount,
    grand_total
  }
}

test('1. Sequence starts at 7251 and is shared across Invoice and Challan', () => {
  assert.match(sql, /CREATE SEQUENCE IF NOT EXISTS public\.billing_document_number_seq[\s\S]*START WITH 7251/)
  assert.match(sql, /document_number BIGINT UNIQUE NOT NULL DEFAULT pg_catalog\.nextval\('public\.billing_document_number_seq'\)/)
  assert.match(sql, /document_type TEXT NOT NULL CHECK \(document_type IN \('invoice', 'challan'\)\)/)
  assert.match(sql, /REVOKE ALL ON SEQUENCE public\.billing_document_number_seq FROM PUBLIC, anon, authenticated;/)
})

test('2. Duplicate submission protection via client_token with advisory lock before sequence consumption', () => {
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_documents_client_token/)
  assert.match(sql, /pg_advisory_xact_lock\(pg_catalog\.hashtext\(p_client_token::text\)\)/)
  const tokenCheckIdx = sql.indexOf('IF p_client_token IS NOT NULL THEN')
  const insertIdx = sql.indexOf('INSERT INTO public.billing_documents (')
  assert.ok(tokenCheckIdx > 0 && insertIdx > tokenCheckIdx, 'client_token check must run before INSERT')
})

test('3. Multiple documents can link to one Enquiry and direct creation is supported without Enquiry', () => {
  assert.match(sql, /enquiry_id UUID REFERENCES public\.enquiries\(id\) ON DELETE RESTRICT/)
  assert.doesNotMatch(sql, /enquiry_id UUID UNIQUE/)
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_billing_documents_enquiry_id/)
  assert.match(sql, /\(source_type = 'enquiry' AND enquiry_id IS NOT NULL\) OR[\s\S]*\(source_type = 'direct' AND enquiry_id IS NULL\)/)
})

test('4. Server-side amount, GST OFF, and GST ON (exact 18%) calculations', () => {
  assert.match(sql, /v_amount := ROUND\(v_qty \* v_rate, 2\)/)
  assert.match(sql, /v_gst_rate := 18\.00;\s*v_gst_amount := ROUND\(v_subtotal \* 0\.18, 2\);/)
  assert.match(sql, /\(gst_enabled = false AND gst_rate = 0\.00\) OR[\s\S]*\(gst_enabled = true AND gst_rate = 18\.00\)/)

  // GST OFF
  const off = calculateServerBillingTotals(
    [
      { description: 'SSD 512GB NVMe', quantity: 1, rate: 3200 },
      { description: 'OS Installation & Service', quantity: 1, rate: 800 }
    ],
    false
  )
  assert.equal(off.items_subtotal, 4000)
  assert.equal(off.gst_rate, 0)
  assert.equal(off.gst_amount, 0)
  assert.equal(off.grand_total, 4000)

  // GST ON (18%)
  const on = calculateServerBillingTotals(
    [
      { description: 'SSD 512GB NVMe', quantity: 2, rate: 2500 },
      { description: 'Service Charge', quantity: 1, rate: 500 }
    ],
    true
  )
  assert.equal(on.items_subtotal, 5500)
  assert.equal(on.gst_rate, 18)
  assert.equal(on.gst_amount, 990)
  assert.equal(on.grand_total, 6490)
})

test('5. Invalid quantities, rates, and GST inputs are rejected', () => {
  assert.throws(() => calculateServerBillingTotals([{ description: 'Item', quantity: 0, rate: 100 }], false))
  assert.throws(() => calculateServerBillingTotals([{ description: 'Item', quantity: -2, rate: 100 }], false))
  assert.throws(() => calculateServerBillingTotals([{ description: 'Item', quantity: 1, rate: -10 }], false))
  assert.throws(() => calculateServerBillingTotals([{ description: 'Item', quantity: 1, rate: 100 }], null))
  assert.match(sql, /IF p_gst_enabled IS NULL THEN[\s\S]*RAISE EXCEPTION 'gst_enabled must be explicitly true or false\.'/)
})

test('6. Cancellation requires reason, never reuses numbers, and blocks reactivation or deletion', () => {
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.cancel_billing_document\(/)
  assert.match(sql, /Cancellation reason must be between 5 and 500 characters\./)
  assert.match(sql, /IF OLD\.status = 'cancelled' THEN[\s\S]*cannot be modified or reactivated/)
  assert.match(sql, /IF TG_OP = 'DELETE' THEN[\s\S]*document numbers are permanent/)
})

test('7. Role restrictions, engineer scope, SECURITY DEFINER safety, and issued-document immutability', () => {
  assert.match(sql, /REVOKE ALL ON TABLE public\.billing_documents FROM PUBLIC, anon, authenticated;/)
  assert.match(sql, /REVOKE ALL ON TABLE public\.billing_document_items FROM PUBLIC, anon, authenticated;/)
  assert.match(sql, /REVOKE ALL ON TABLE ars_internal\.active_billing_cancellations FROM PUBLIC, anon, authenticated;/)
  assert.match(sql, /'superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'/)
  assert.match(sql, /'superadmin', 'admin', 'hr', 'account'/)
  assert.match(sql, /v_actor_role <> 'superadmin'/)
  assert.match(sql, /v_enq\.assigned_employee_id = v_actor_id/)
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public\.billing_documents/)
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public\.billing_document_items/)
  assert.match(sql, /'BILLING_DOCUMENT_CREATED'/)
  assert.match(sql, /'BILLING_DOCUMENT_CANCELLED'/)
  assert.match(sql, /'BILLING_DOCUMENT_PRINTED'/)
  assert.match(sql, /'billing_documents'/)
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/)
})

test('8. Security audit: cancellation trigger binds actor_id, engineer scope checks NOT FOUND, and client totals cannot be forged', () => {
  assert.match(sql, /AND actor_id = NEW\.cancelled_by/)
  assert.match(sql, /IF NOT FOUND\s+OR COALESCE\(v_enq\.is_in_bin, false\)/)
  assert.match(sql, /REVOKE ALL ON SCHEMA ars_internal FROM PUBLIC, anon, authenticated;/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.create_billing_document\([^\)]+\) FROM PUBLIC, anon;/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.cancel_billing_document\(UUID, TEXT\) FROM PUBLIC, anon;/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.record_billing_document_print\(UUID\) FROM PUBLIC, anon;/)
  // Verify create_billing_document never accepts p_grand_total, p_subtotal, or p_gst_rate
  const createSig = sql.slice(
    sql.indexOf('CREATE OR REPLACE FUNCTION public.create_billing_document('),
    sql.indexOf('RETURNS JSONB', sql.indexOf('CREATE OR REPLACE FUNCTION public.create_billing_document('))
  )
  assert.doesNotMatch(createSig, /p_grand_total|p_subtotal|p_gst_rate|p_document_number/i)
})

test('9. Trigger ordering audit: every trigger function is defined with RETURNS TRIGGER before CREATE TRIGGER', () => {
  assert.match(
    sql,
    /CREATE OR REPLACE FUNCTION public\.trg_prevent_billing_document_items_truncate\(\)\s+RETURNS TRIGGER\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = ''/
  )

  const triggerMatches = [...sql.matchAll(/CREATE TRIGGER\s+\w+[\s\S]*?EXECUTE FUNCTION\s+(public\.\w+)\(\)/g)]
  assert.equal(triggerMatches.length, 4)

  for (const match of triggerMatches) {
    const fnName = match[1]
    const triggerIdx = match.index
    const fnDefPattern = new RegExp(`CREATE OR REPLACE FUNCTION ${fnName.replace('.', '\\.')}\\(\\)\\s+RETURNS TRIGGER`)
    const fnMatch = fnDefPattern.exec(sql)
    assert.ok(fnMatch, `Missing trigger function definition for ${fnName}`)
    assert.ok(fnMatch.index < triggerIdx, `Trigger function ${fnName} must be defined before CREATE TRIGGER`)
  }
})

test('10. Migration 20261211000001 enforces version history, append-only payments, role security, and overpayment protection', () => {
  const v2Sql = fs.readFileSync(
    path.join(repoRoot, 'supabase/migrations/20261211000001_invoice_challan_versions_and_payments.sql'),
    'utf8'
  )

  // Append-only version & payment tables
  assert.match(v2Sql, /CREATE TABLE IF NOT EXISTS public\.billing_document_versions/)
  assert.match(v2Sql, /CREATE TABLE IF NOT EXISTS public\.billing_document_payments/)
  assert.match(v2Sql, /REVOKE ALL ON TABLE public\.billing_document_versions FROM PUBLIC, anon, authenticated;/)
  assert.match(v2Sql, /REVOKE ALL ON TABLE public\.billing_document_payments FROM PUBLIC, anon, authenticated;/)
  assert.match(v2Sql, /BEFORE UPDATE OR DELETE ON public\.billing_document_versions/)
  assert.match(v2Sql, /BEFORE UPDATE OR DELETE ON public\.billing_document_payments/)
  assert.match(v2Sql, /REVOKE ALL ON TABLE ars_internal\.active_billing_edits FROM PUBLIC, anon, authenticated;/)

  // Document number cannot be mutated & edit_billing_document preserves document_number
  assert.match(v2Sql, /OLD\.document_number IS DISTINCT FROM NEW\.document_number/)
  assert.match(v2Sql, /CREATE OR REPLACE FUNCTION public\.edit_billing_document\(/)
  const editFnBody = v2Sql.slice(
    v2Sql.indexOf('CREATE OR REPLACE FUNCTION public.edit_billing_document('),
    v2Sql.indexOf('CREATE OR REPLACE FUNCTION public.record_billing_invoice_payment(')
  )
  assert.doesNotMatch(editFnBody, /nextval/i)
  assert.match(editFnBody, /v_doc\.status = 'cancelled'/)
  assert.match(editFnBody, /v_grand_total < v_paid_so_far/)
  assert.match(editFnBody, /'superadmin', 'admin', 'hr', 'account'/)
  assert.match(editFnBody, /'BILLING_DOCUMENT_EDITED'/)

  // Payment modes, overpayment guard, and support for both Invoice & Challan
  assert.match(v2Sql, /'Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'/)
  assert.match(v2Sql, /v_doc\.document_type NOT IN \('invoice', 'challan'\)/)
  assert.doesNotMatch(v2Sql, /IF v_doc\.document_type = 'invoice' THEN/)
  assert.match(v2Sql, /Overpayment prevented/)
  assert.match(v2Sql, /'BILLING_PAYMENT_RECORDED'/)
  assert.match(v2Sql, /NOTIFY pgrst, 'reload schema';/)
})

test('11. Migration 20261212000001 enforces dual-identifier active series, transactional compaction, Bin, and Superadmin-only restore', () => {
  const v3Sql = fs.readFileSync(
    path.join(repoRoot, 'supabase/migrations/20261212000001_invoice_challan_bin_and_active_series.sql'),
    'utf8'
  )

  // Schema & partial unique index
  assert.match(v3Sql, /ADD COLUMN IF NOT EXISTS active_document_number BIGINT/)
  assert.match(v3Sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_active_document_number/)
  assert.match(v3Sql, /WHERE status = 'issued' AND active_document_number IS NOT NULL/)
  assert.match(v3Sql, /billing_documents_active_num_status_check/)

  // Narrowly scoped internal ledgers & trigger MUST exist BEFORE backfill UPDATE
  assert.match(v3Sql, /CREATE TABLE IF NOT EXISTS ars_internal\.active_billing_renumbering/)
  assert.match(v3Sql, /CREATE TABLE IF NOT EXISTS ars_internal\.active_billing_restorations/)
  assert.match(v3Sql, /REVOKE ALL ON TABLE ars_internal\.active_billing_renumbering FROM PUBLIC, anon, authenticated;/)
  assert.match(v3Sql, /REVOKE ALL ON TABLE ars_internal\.active_billing_restorations FROM PUBLIC, anon, authenticated;/)
  const triggerDefIdx = v3Sql.indexOf('CREATE OR REPLACE FUNCTION public.trg_protect_billing_documents_immutability()')
  const backfillIdx = v3Sql.indexOf('BACKFILL EXISTING ISSUED DOCUMENTS')
  assert.ok(triggerDefIdx > -1 && backfillIdx > triggerDefIdx, 'Updated immutability trigger must be defined BEFORE backfill UPDATE')

  // Original document_number remains strictly immutable
  assert.match(v3Sql, /IF OLD\.document_number IS DISTINCT FROM NEW\.document_number/)

  // Advisory lock for concurrency-safe create / cancel compaction / restore
  const lockMatches = v3Sql.match(/pg_catalog\.pg_advisory_xact_lock\(pg_catalog\.hashtext\('ars_billing_active_series'\)\)/g) || []
  assert.equal(lockMatches.length, 3, 'create, cancel, and restore must all serialize on ars_billing_active_series')

  // Ascending compaction order prevents partial unique index collisions
  assert.match(v3Sql, /ORDER BY active_document_number ASC\s+FOR UPDATE/)
  assert.match(v3Sql, /active_document_number = v_shift\.active_document_number - 1/)

  // Superadmin-only restore RPC
  assert.match(v3Sql, /CREATE OR REPLACE FUNCTION public\.restore_billing_document\(/)
  assert.match(v3Sql, /v_actor_role <> 'superadmin'/)
  assert.match(v3Sql, /'BILLING_DOCUMENT_RESTORED'/)
  assert.match(v3Sql, /REVOKE ALL ON FUNCTION public\.restore_billing_document\(UUID\) FROM PUBLIC, anon;/)
  assert.match(v3Sql, /GRANT EXECUTE ON FUNCTION public\.restore_billing_document\(UUID\) TO authenticated;/)
  assert.match(v3Sql, /NOTIFY pgrst, 'reload schema';/)

  // Regression: create_billing_document must not reference unassigned v_enq RECORD in direct-mode INSERT
  const createFnBody = v3Sql.slice(
    v3Sql.indexOf('CREATE OR REPLACE FUNCTION public.create_billing_document('),
    v3Sql.indexOf('CREATE OR REPLACE FUNCTION public.cancel_billing_document(')
  )
  const insertBlock = createFnBody.slice(
    createFnBody.indexOf('INSERT INTO public.billing_documents'),
    createFnBody.indexOf('RETURNING id, document_number')
  )
  assert.doesNotMatch(insertBlock, /v_enq\./, 'INSERT must use scalar v_enq_number instead of v_enq.enquiry_number')
  assert.match(createFnBody, /v_enq_number := v_enq\.enquiry_number;/)
})

test('12. Migration 20261212000002 extends audit_logs_action_check with CREATE while preserving existing actions', () => {
  const fixSql = fs.readFileSync(
    path.join(repoRoot, 'supabase/migrations/20261212000002_audit_logs_payment_action_fix.sql'),
    'utf8'
  )

  for (const action of ['INSERT', 'UPDATE', 'DELETE', 'SOFT_DELETE', 'ROLE_CHANGE', 'STATUS_CHANGE', 'CREATE']) {
    assert.match(fixSql, new RegExp(`'${action}'`), `audit_logs_action_check must include ${action}`)
  }
  assert.match(fixSql, /DROP CONSTRAINT audit_logs_action_check;/)
  assert.match(fixSql, /ADD CONSTRAINT audit_logs_action_check\s+CHECK \(action IN \(/)
  assert.match(fixSql, /Refusing to rebuild the constraint/)
  assert.match(fixSql, /pg_catalog\.pg_get_constraintdef\(c\.oid\)/)
  assert.match(fixSql, /pg_catalog\.regexp_matches\(v_constraint_def/)
  assert.match(fixSql, /^BEGIN;/m)
  assert.match(fixSql, /^COMMIT;/m)
  assert.ok(
    fixSql.indexOf('Refusing to rebuild the constraint') < fixSql.indexOf('DROP CONSTRAINT audit_logs_action_check;'),
    'Unhandled action guard must execute before DROP CONSTRAINT'
  )
})
