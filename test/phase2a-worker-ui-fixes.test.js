import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { safeTokenEqual } from '../src/server/worker.js'
import {
  handleTrackingOtpRequest,
  handleTrackingOtpVerify,
  handleTrackingEnquiries,
  hashClientIp
} from '../src/server/trackingOtpService.js'
import {
  buildAssignmentEmail,
  handleContactNotifyRequest
} from '../src/server/notificationService.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

function readSrc(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

function makeTrackingRequest(pathname, {
  method = 'POST',
  body = '{}',
  contentType = 'application/json',
  origin = 'https://arscomputer.com',
  secFetchSite = 'same-origin',
  omitOrigin = false,
  omitSecFetchSite = false,
  omitContentLength = false,
  extraHeaders = {}
} = {}) {
  const headers = new Headers(extraHeaders)
  if (contentType) headers.set('Content-Type', contentType)
  if (!omitOrigin && origin) headers.set('Origin', origin)
  if (!omitSecFetchSite && secFetchSite) headers.set('Sec-Fetch-Site', secFetchSite)

  const init = { method, headers }
  if (omitContentLength) {
    const encoder = new TextEncoder()
    const bytes = encoder.encode(body)
    init.body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, Math.floor(bytes.length / 2)))
        controller.enqueue(bytes.slice(Math.floor(bytes.length / 2)))
        controller.close()
      }
    })
    init.duplex = 'half'
  } else {
    init.body = body
  }

  return new Request(`https://arscomputer.com${pathname}`, init)
}

const dummyEnv = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  TRACKING_OTP_HMAC_SECRET: 'test-tracking-otp-secret-value-at-least-32-chars',
  RESEND_API_KEY: 're_test_123456',
  EMAIL_FROM: 'ARS Computers <no-reply@arscomputer.com>'
}

// ---------------------------------------------------------------------------
// F-17: Token comparison (safeTokenEqual)
// ---------------------------------------------------------------------------
test('F-17: safeTokenEqual matches equal tokens and rejects mismatching, empty, different-length, and malformed tokens', async () => {
  assert.equal(await safeTokenEqual('abc-123-token', 'abc-123-token'), true)
  assert.equal(await safeTokenEqual('abc-123-token', 'abc-123-tokem'), false)
  assert.equal(await safeTokenEqual('short', 'much-longer-expected-token'), false)
  assert.equal(await safeTokenEqual('', ''), false)
  assert.equal(await safeTokenEqual('', 'expected'), false)
  assert.equal(await safeTokenEqual('provided', ''), false)
  assert.equal(await safeTokenEqual(null, 'expected'), false)
  assert.equal(await safeTokenEqual(undefined, 'expected'), false)
  assert.equal(await safeTokenEqual(12345, '12345'), false)
  assert.equal(await safeTokenEqual({}, 'expected'), false)
})

// ---------------------------------------------------------------------------
// F-11: Client-controlled X-Real-IP removal & IP rate-limit enforcement
// ---------------------------------------------------------------------------
test('F-11 & F-17: worker.js and notificationService.js ignore X-Real-IP and use CF-Connecting-IP', async () => {
  const workerSrc = readSrc('src/server/worker.js')
  assert.doesNotMatch(workerSrc, /x-real-ip/i)
  assert.match(workerSrc, /cf-connecting-ip/)
  assert.match(workerSrc, /crypto\.subtle\.digest\('SHA-256'/)
  assert.match(workerSrc, /await isAuthorizedNotificationRequest\(request, env\)/)

  const notifSrc = readSrc('src/server/notificationService.js')
  assert.doesNotMatch(notifSrc, /x-real-ip/i)

  const h1 = await hashClientIp(makeTrackingRequest('/api/tracking/otp/request', {
    extraHeaders: { 'CF-Connecting-IP': '203.0.113.10', 'X-Real-IP': '1.1.1.1' }
  }))
  const h2 = await hashClientIp(makeTrackingRequest('/api/tracking/otp/request', {
    extraHeaders: { 'CF-Connecting-IP': '203.0.113.10', 'X-Real-IP': '2.2.2.2' }
  }))
  const hMissing = await hashClientIp(makeTrackingRequest('/api/tracking/otp/request', {
    extraHeaders: { 'X-Real-IP': '3.3.3.3' }
  }))
  const hUnknown = await hashClientIp(makeTrackingRequest('/api/tracking/otp/request'))
  assert.equal(h1, h2, 'Rotating X-Real-IP must not change CF-Connecting-IP hash')
  assert.equal(hMissing, hUnknown, 'Missing CF-Connecting-IP must not fall back to X-Real-IP')
})

test('F-11 & body limits: /api/contact/notify cannot be bypassed by rotating X-Real-IP and enforces chunked size limit', async () => {
  const fixedNow = new Date('2026-12-16T10:00:00.000Z')
  const testIp = '198.51.100.77'
  const seenIpHashes = new Set()
  let count = 0

  const mockFetchImpl = async (url, opts) => {
    assert.match(String(url), /\/rest\/v1\/rpc\/check_worker_rate_limit$/)
    const payload = JSON.parse(opts.body)
    seenIpHashes.add(payload.p_ip_hash)
    count += 1
    return new Response(
      JSON.stringify({
        allowed: count <= 15,
        reason: count <= 15 ? null : 'RATE_LIMIT_EXCEEDED',
        retry_after_seconds: count <= 15 ? 0 : 60
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }

  for (let i = 0; i < 15; i += 1) {
    const req = makeTrackingRequest('/api/contact/notify', {
      body: JSON.stringify({}),
      extraHeaders: { 'CF-Connecting-IP': testIp, 'X-Real-IP': `10.0.0.${i + 1}` }
    })
    const res = await handleContactNotifyRequest(req, dummyEnv, { now: fixedNow, fetchImpl: mockFetchImpl })
    assert.notEqual(res.status, 429)
  }

  const throttled = await handleContactNotifyRequest(
    makeTrackingRequest('/api/contact/notify', {
      body: JSON.stringify({}),
      extraHeaders: { 'CF-Connecting-IP': testIp, 'X-Real-IP': '10.0.0.99' }
    }),
    dummyEnv,
    { now: fixedNow, fetchImpl: mockFetchImpl }
  )
  assert.equal(throttled.status, 429)
  assert.equal(seenIpHashes.size, 1, 'Rotating X-Real-IP must hash to the same CF-Connecting-IP bucket')

  const oversized = await handleContactNotifyRequest(
    makeTrackingRequest('/api/contact/notify', {
      body: JSON.stringify({ message: 'a'.repeat(9000) }),
      omitContentLength: true,
      extraHeaders: { 'CF-Connecting-IP': '198.51.100.88' }
    }),
    dummyEnv,
    { now: fixedNow, fetchImpl: async () => new Response(JSON.stringify({ allowed: true }), { status: 200 }) }
  )
  assert.equal(oversized.status, 413)
})

// ---------------------------------------------------------------------------
// F-12: Tracking OTP & Enquiries request validation (415, 403, 413, 400)
// ---------------------------------------------------------------------------
test('F-12: /api/tracking/* rejects non-JSON Content-Type with 415', async () => {
  for (const [pathname, handler] of [
    ['/api/tracking/otp/request', handleTrackingOtpRequest],
    ['/api/tracking/otp/verify', handleTrackingOtpVerify],
    ['/api/tracking/enquiries', handleTrackingEnquiries]
  ]) {
    const req = makeTrackingRequest(pathname, {
      contentType: 'text/plain',
      body: JSON.stringify({ enquiryNumber: 'ARS-ENQ-01001' })
    })
    const res = await handler(req, dummyEnv)
    assert.equal(res.status, 415, `${pathname} should return 415 for text/plain`)
  }
})

test('F-12: /api/tracking/* rejects cross-origin and cross-site requests with 403', async () => {
  const cases = [
    { origin: 'https://evil.example', secFetchSite: 'same-origin' },
    { origin: 'https://arscomputer.com', secFetchSite: 'cross-site' }
  ]

  for (const opts of cases) {
    for (const [pathname, handler] of [
      ['/api/tracking/otp/request', handleTrackingOtpRequest],
      ['/api/tracking/otp/verify', handleTrackingOtpVerify],
      ['/api/tracking/enquiries', handleTrackingEnquiries]
    ]) {
      const req = makeTrackingRequest(pathname, { ...opts, body: '{}' })
      const res = await handler(req, dummyEnv)
      assert.equal(res.status, 403, `${pathname} should return 403 for ${JSON.stringify(opts)}`)
    }
  }
})

test('F-12: /api/tracking/* rejects oversized (>4096 bytes) chunked bodies with 413 and malformed JSON with 400', async () => {
  const hugeBody = JSON.stringify({ contact: '9876543210', pad: 'x'.repeat(4200) })
  const req413 = makeTrackingRequest('/api/tracking/otp/request', {
    body: hugeBody,
    omitContentLength: true
  })
  const res413 = await handleTrackingOtpRequest(req413, dummyEnv)
  assert.equal(res413.status, 413)

  const req400 = makeTrackingRequest('/api/tracking/otp/verify', {
    body: '{not-valid-json'
  })
  const res400 = await handleTrackingOtpVerify(req400, dummyEnv)
  assert.equal(res400.status, 400)
})

// ---------------------------------------------------------------------------
// F-13: Registration enumeration checks on tracking OTP flow
// ---------------------------------------------------------------------------
test('F-13: registered vs unregistered contacts return identical 200 payload, and rate-limit/locked paths return generic responses', async () => {
  const originalFetch = globalThis.fetch
  try {
    // 1. Registered contact (delivered: true + seal ok + Resend 200)
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/rpc/start_tracking_otp')) {
        return new Response(JSON.stringify({
          delivered: true,
          otp_code: '654321',
          identifier: 'cust@example.com',
          delivery_email: 'cust@example.com',
          expires_in_minutes: 10
        }), { status: 200 })
      }
      if (u.includes('/rpc/seal_tracking_otp')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (u.includes('api.resend.com')) {
        return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 })
      }
      throw new Error(`Unexpected fetch URL: ${u}`)
    }
    const resReg = await handleTrackingOtpRequest(
      makeTrackingRequest('/api/tracking/otp/request', {
        body: JSON.stringify({ contact: 'cust@example.com' })
      }),
      dummyEnv
    )
    const bodyReg = await resReg.json()

    // 2. Unregistered contact (delivered: false)
    globalThis.fetch = async (url) => {
      if (String(url).includes('/rpc/start_tracking_otp')) {
        return new Response(JSON.stringify({ delivered: false }), { status: 200 })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }
    const resUnreg = await handleTrackingOtpRequest(
      makeTrackingRequest('/api/tracking/otp/request', {
        body: JSON.stringify({ contact: 'unknown@example.com' })
      }),
      dummyEnv
    )
    const bodyUnreg = await resUnreg.json()

    assert.equal(resReg.status, 200)
    assert.equal(resUnreg.status, 200)
    assert.deepEqual(bodyReg, bodyUnreg)

    // 3. Rate-limited contact -> 429 generic
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 })
    const resRate = await handleTrackingOtpRequest(
      makeTrackingRequest('/api/tracking/otp/request', {
        body: JSON.stringify({ contact: 'unknown@example.com' })
      }),
      dummyEnv
    )
    assert.equal(resRate.status, 429)

    // 4. Sealing failure -> generic 200 (identical to unregistered; no side channel)
    globalThis.fetch = async (url) => {
      if (String(url).includes('/rpc/start_tracking_otp')) {
        return new Response(JSON.stringify({
          delivered: true,
          otp_code: '654321',
          identifier: 'cust@example.com',
          delivery_email: 'cust@example.com'
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ error: 'db error' }), { status: 500 })
    }
    const resSealFail = await handleTrackingOtpRequest(
      makeTrackingRequest('/api/tracking/otp/request', {
        body: JSON.stringify({ contact: 'cust@example.com' })
      }),
      dummyEnv
    )
    assert.equal(resSealFail.status, 200)
    assert.deepEqual(await resSealFail.json(), bodyUnreg)

    // 5. Locked/missing challenge on verify -> generic 401
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'locked' }), { status: 400 })
    const resVerifyLocked = await handleTrackingOtpVerify(
      makeTrackingRequest('/api/tracking/otp/verify', {
        body: JSON.stringify({ contact: 'cust@example.com', code: '123456' })
      }),
      dummyEnv
    )
    assert.equal(resVerifyLocked.status, 401)
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ---------------------------------------------------------------------------
// F-17: Notification, OTP idempotency & attachment filename hardening
// ---------------------------------------------------------------------------
test('F-17: buildAssignmentEmail sanitizes header text and buildContactSubmissionKey keeps 5m bucket', () => {
  const email = buildAssignmentEmail({
    reference: 'ARS-ENQ-1\r\nBcc:evil@x.com',
    newName: 'Eng\nLine',
    subject: 'Test\rSubject'
  })
  assert.ok(!email.subject.includes('\r') && !email.subject.includes('\n'))

  const notifSrc = readSrc('src/server/notificationService.js')
  assert.match(notifSrc, /\$\{bucketToken\}:id:\$\{clientSubmissionId\}/)
  assert.match(notifSrc, /status:\s*'in\.\(pending,failed\)'/)

  const otpSrc = readSrc('src/server/trackingOtpService.js')
  assert.match(otpSrc, /verify_and_consume_tracking_otp/)
  assert.match(otpSrc, /crypto\.randomUUID\(\)\.slice\(0,\s*8\)/)

  const shareSrc = readSrc('src/server/shareAttachmentHandler.js')
  assert.match(shareSrc, /\\x00-\\x1f\\x7f"\\\\;/)
})

// ---------------------------------------------------------------------------
// F-15: UI & code quality fixes
// ---------------------------------------------------------------------------
test('F-15: UI quality fixes are in place across public & admin modules', () => {
  const eb = readSrc('src/components/common/ErrorBoundary.jsx')
  assert.match(eb, /window\.location\.pathname\.startsWith\('\/admin'\)/)

  const raise = readSrc('src/pages/RaiseEnquiryPage.jsx')
  const track = readSrc('src/pages/TrackEnquiryPage.jsx')
  assert.doesNotMatch(raise, /Bareilly/i)
  assert.doesNotMatch(track, /Bareilly/i)
  assert.doesNotMatch(raise, /WhatsAppButton/)
  assert.doesNotMatch(track, /WhatsAppButton/)

  for (const rel of [
    'src/context/AdminDataProvider.jsx',
    'src/pages/admin/AdminOrdersPage.jsx',
    'src/components/admin/EditOrderModal.jsx'
  ]) {
    assert.doesNotMatch(readSrc(rel), /'accountant'/, `${rel} should not keep dead accountant alias`)
  }

  assert.match(readSrc('src/pages/admin/AdminStaffPage.jsx'), /member\.role === 'account'/)

  const inv = readSrc('src/pages/admin/AdminInventoryPage.jsx')
  assert.match(inv, /!isLiveDatabase &&/)
  assert.match(inv, /p\.is_active !== false/)

  assert.match(readSrc('src/components/CustomerServiceRequestForm.jsx'), /navigator\.clipboard\?\.writeText/)
  assert.match(readSrc('src/components/admin/CreateInvoiceChallanModal.jsx'), /repeat\(auto-fit,\s*minmax\(115px,\s*1fr\)\)/)
  assert.match(readSrc('src/components/admin/EditInvoiceChallanModal.jsx'), /repeat\(auto-fit,\s*minmax\(115px,\s*1fr\)\)/)

  assert.doesNotMatch(
    readSrc('src/pages/CategoryPage.jsx'),
    /className="product-card-visual"\s*\n\s*onClick=/
  )
  assert.doesNotMatch(
    readSrc('src/pages/SearchResultsPage.jsx'),
    /className="product-card-visual"\s*\n\s*onClick=/
  )
  assert.doesNotMatch(readSrc('src/utils/businessAnalyticsHelper.js'), /\bconst prevRange\b/)
})
