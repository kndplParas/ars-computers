import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { handleTrackingOtpRequest, handleTrackingOtpVerify } from '../src/server/trackingOtpService.js'
import { handleContactNotifyRequest } from '../src/server/notificationService.js'
import { handleCustomerAttachmentDownload } from '../src/server/shareAttachmentHandler.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

function readRel(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

test('F-09 & F-14: Phase 3A migration drops 6-arg create_sales_order, locks bin RPC grants, guards record_order_payment, and enforces immutable audit triggers', () => {
  const sql = readRel('supabase/migrations/20261217000001_phase3a_order_audit_and_rpc_hardening.sql')
  assert.match(sql, /DROP FUNCTION IF EXISTS public\.create_sales_order\(\s*text,\s*text,\s*jsonb,\s*numeric,\s*text,\s*text\s*\);/)

  for (const fn of [
    'request_order_deletion(uuid, text, text)',
    'review_order_deletion(uuid, text, text)',
    'remove_current_month_order(uuid, text, text)',
    'restore_order_from_bin(uuid, text)'
  ]) {
    assert.ok(sql.includes(`REVOKE ALL ON FUNCTION public.${fn} FROM PUBLIC, anon;`))
    assert.ok(sql.includes(`GRANT EXECUTE ON FUNCTION public.${fn} TO authenticated;`))
  }

  assert.match(sql, /COALESCE\(v_order\.is_in_bin, false\) OR COALESCE\(v_order\.is_removed, false\)/)
  assert.match(sql, /SET paid_amount = v_new_paid/)
  assert.match(sql, /CREATE TRIGGER trg_order_activities_immutable[\s\S]*?BEFORE UPDATE OR DELETE ON public\.order_activities/)
  assert.match(sql, /CREATE TRIGGER trg_enquiry_tracking_history_immutable[\s\S]*?BEFORE UPDATE OR DELETE ON public\.enquiry_tracking_history/)
})

test('F-04 & F-05: Phase 3A migration defines atomic verify_and_consume_tracking_otp and DB-backed worker_ip_rate_limits', () => {
  const sql = readRel('supabase/migrations/20261217000002_phase3a_atomic_otp_and_distributed_rate_limit.sql')
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.verify_and_consume_tracking_otp/)
  assert.match(sql, /FOR UPDATE;/)
  assert.match(sql, /v_attempts >= 5/)
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.verify_and_consume_tracking_otp\(text, text, text\) TO service_role;/)

  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.worker_ip_rate_limits/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.check_worker_rate_limit/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.record_worker_failed_attempt/)
})

test('F-04 & F-13: Worker uses verify_and_consume_tracking_otp and hides provider/sealing errors behind generic 200', async () => {
  const otpSrc = readRel('src/server/trackingOtpService.js')
  assert.match(otpSrc, /verify_and_consume_tracking_otp/)

  const env = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    TRACKING_OTP_HMAC_SECRET: 'test-tracking-otp-secret-value-at-least-32-chars',
    RESEND_API_KEY: 're_test_123',
    EMAIL_FROM: 'ARS Computers <no-reply@arscomputer.com>'
  }

  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/rpc/start_tracking_otp')) {
        return new Response(JSON.stringify({
          delivered: true,
          otp_code: '123456',
          identifier: 'reg@example.com',
          delivery_email: 'reg@example.com'
        }), { status: 200 })
      }
      if (String(url).includes('/rpc/seal_tracking_otp')) {
        return new Response(JSON.stringify({ sealed: true }), { status: 200 })
      }
      if (String(url).includes('api.resend.com')) {
        return new Response(JSON.stringify({ message: 'Outage' }), { status: 500 })
      }
      throw new Error(`Unexpected fetch ${url}`)
    }

    const resOutage = await handleTrackingOtpRequest(
      new Request('https://arscomputer.com/api/tracking/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://arscomputer.com' },
        body: JSON.stringify({ contact: 'reg@example.com' })
      }),
      env
    )
    assert.equal(resOutage.status, 200)
    const bodyOutage = await resOutage.json()
    assert.equal(bodyOutage.success, true)

    globalThis.fetch = async (url, opts) => {
      assert.match(String(url), /\/rpc\/verify_and_consume_tracking_otp$/)
      const body = JSON.parse(opts.body)
      assert.match(body.p_candidate_hash, /^[0-9a-f]{64}$/)
      assert.match(body.p_session_token_hash, /^[0-9a-f]{64}$/)
      return new Response(JSON.stringify({ verified: true, expires_in_minutes: 45 }), { status: 200 })
    }

    const resVerify = await handleTrackingOtpVerify(
      new Request('https://arscomputer.com/api/tracking/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://arscomputer.com' },
        body: JSON.stringify({ contact: 'reg@example.com', code: '123456' })
      }),
      env
    )
    assert.equal(resVerify.status, 200)
    const bodyVerify = await resVerify.json()
    assert.equal(bodyVerify.success, true)
    assert.match(bodyVerify.sessionToken, /^[0-9a-f]{64}$/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('F-05: Attachment proxy and contact notify fail closed (503) without in-memory Map fallback', async () => {
  const attachRes = await handleCustomerAttachmentDownload({
    token: 'a'.repeat(64),
    clientIp: '203.0.113.5',
    supabaseUrl: '',
    serviceRoleKey: ''
  })
  assert.equal(attachRes.status, 503)

  const contactRes = await handleContactNotifyRequest(
    new Request('https://arscomputer.com/api/contact/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://arscomputer.com', 'CF-Connecting-IP': '203.0.113.5' },
      body: '{}'
    }),
    { SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' }
  )
  assert.equal(contactRes.status, 503)
})

test('F-03: supabase/seed.sql seeds all 5 categories and all 79 audited slugs idempotently', () => {
  const seedSql = readRel('supabase/seed.sql')
  assert.match(seedSql, /ON CONFLICT \(slug\) DO NOTHING;/)
  const descSeed = readRel('supabase/migrations/20261105000002_product_description_seed.sql')
  const matches = [...descSeed.matchAll(/WHERE slug = '([^']+)'/g)].map((m) => m[1])
  assert.equal(matches.length, 79)
  for (const slug of matches) {
    assert.ok(seedSql.includes(`'${slug}'`), `seed.sql missing canonical slug ${slug}`)
  }
})
