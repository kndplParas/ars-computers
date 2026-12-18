import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

function readRel(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

test('Phase 29 migration creates append-only order_payment_adjustments, adjust_order_payment RPC, and hardens update_sales_order', () => {
  const sql = readRel('supabase/migrations/20261217000004_ledger_safe_payment_adjustments.sql')

  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.order_payment_adjustments/)
  assert.match(sql, /adjustment_type TEXT NOT NULL CHECK \(adjustment_type IN \('reversal', 'correction', 'refund'\)\)/)
  assert.match(sql, /adjustment_amount NUMERIC\(12, 2\) NOT NULL CHECK \(adjustment_amount <> 0\)/)
  assert.match(sql, /CREATE TRIGGER trg_protect_order_payment_adjustments_immutability[\s\S]*?BEFORE UPDATE OR DELETE ON public\.order_payment_adjustments/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.adjust_order_payment\(/)
  assert.match(sql, /v_actor_role <> 'superadmin'/)
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.adjust_order_payment\(UUID, NUMERIC, TEXT, TEXT, UUID\) FROM PUBLIC, anon;/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.adjust_order_payment\(UUID, NUMERIC, TEXT, TEXT, UUID\) TO authenticated, service_role;/)
  assert.match(sql, /Payment amounts cannot be modified during routine order editing/)
  assert.doesNotMatch(sql, /ORDER-EDIT-ADJUSTMENT/)
})

test('Frontend EditOrderModal locks paid_amount and AdminOrdersPage exposes superadmin-only Adjust / Reverse workflow', () => {
  const editModal = readRel('src/components/admin/EditOrderModal.jsx')
  assert.match(editModal, /Amount Received \(₹\) — Read-Only/)
  assert.match(editModal, /paid_amount:\s*null/)
  assert.match(editModal, /payment_status:\s*null/)
  assert.doesNotMatch(editModal, /Received in Full/)

  const ordersPage = readRel('src/pages/admin/AdminOrdersPage.jsx')
  assert.match(ordersPage, /adjustOrderPayment/)
  assert.match(ordersPage, /isSuperadmin[\s\S]*?Adjust \/ Reverse Payment/)
  assert.match(ordersPage, /Payment Adjustments &amp; Reversals \(Append-Only Ledger\)/)

  const provider = readRel('src/context/AdminDataProvider.jsx')
  assert.match(provider, /supabase\.rpc\('adjust_order_payment'/)
  assert.match(provider, /supabase\.rpc\('get_admin_order_payment_adjustments'/)
})
