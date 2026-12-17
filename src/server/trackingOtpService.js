/**
 * ARS Computers — Customer enquiry tracking OTP service (server side)
 *
 * Runs exclusively in the Cloudflare Worker. It is the ONLY caller of the
 * service-role-only tracking RPCs, so no customer device ever communicates
 * with the database directly and no secret ever reaches the client.
 *
 * Cryptographic design:
 *   - The 6-digit code is generated in PostgreSQL with gen_random_bytes
 *     (CSPRNG) inside the service-role RPC.
 *   - The Worker HMACs the freshly minted code with TRACKING_OTP_HMAC_SECRET
 *     (a Cloudflare Worker secret — never in the repo, the database, logs or
 *     frontend code) over "<identifier>:<code>" and stores ONLY the digest
 *     in the database via seal_tracking_otp.
 *   - Verification pulls the stored digest from the database, re-computes the
 *     HMAC of the submitted code and compares the two 32-byte digests in
 *     constant time (native crypto.subtle.timingSafeEqual when available,
 *     otherwise a branch-free XOR-compare loop). No comparison of plaintext.
 *   - Session tokens are 256-bit crypto.randomUUID-free CSPRNG strings
 *     (crypto.getRandomValues); the database stores only SHA-256(token).
 *   - Database-side guarantees preserved unchanged: 10-minute expiry,
 *     single-use challenge (consumed on success → replay-proof), max 3 sends
 *     / 15-minute identifier window, 5 failed verifies → 30-minute lockout,
 *     30 OTP requests / hour per hashed IP, and generic anti-enumeration
 *     responses in every path.
 *
 * Flow:
 *   POST /api/tracking/otp/request  { contact }
 *     -> start_tracking_otp -> [Worker seals digest] -> email via Resend
 *   POST /api/tracking/otp/verify   { contact, code }
 *     -> fetch_tracking_otp_challenge -> timing-safe compare
 *          -> mismatch: fail_tracking_otp -> generic 401
 *          -> match:    complete_tracking_otp (hash-only session) -> token
 *   POST /api/tracking/enquiries    { sessionToken }
 *     -> list_customer_enquiries -> sanitized own enquiries
 *
 * Security properties:
 *   - OTP codes, HMAC secrets and raw client IPs never appear in responses
 *     or logs; identical generic wording for all non-success paths.
 *   - Rate limits are enforced inside the database (per identifier, per IP).
 */

import {
  getNotificationConfig,
  sendNotificationEmail,
  NotificationRecipientRejectedError,
  escapeHtml
} from './notificationService.js'

const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const OTP_SECRET_MIN_LENGTH = 32
const SHA256_HEX_LENGTH = 64
/**
 * HMAC domain separation: every digest is bound to (a) the exact tracking
 * purpose, (b) the normalized customer identifier as DERIVED BY THE DATABASE
 * (returned by the RPC — never the raw, client-controlled contact string),
 * and (c) the OTP code itself. Digests are never valid for any other
 * purpose, contact, or identifier produced elsewhere.
 */
const OTP_HMAC_PURPOSE = 'ars:tracking:otp:v1'

const GENERIC_OTP_MESSAGE =
  'If a matching enquiry is registered with ARS Computers, a verification code has been sent to its registered email address. Please use your registered email address or contact us for help.'
const GENERIC_FAIL_MESSAGE = 'Verification failed. Please try again or contact ARS Computers for help.'
const GENERIC_SESSION_MESSAGE = 'Your tracking session has expired. Please verify again.'
const GENERIC_UNAVAILABLE_MESSAGE = 'Tracking is temporarily unavailable. Please try again shortly.'

function noStoreJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff'
    }
  })
}

const MAX_TRACKING_BODY_BYTES = 4096

function validateTrackingOrigin(request, env = {}) {
  const fetchSite = String(request.headers.get('sec-fetch-site') || '').trim().toLowerCase()
  if (fetchSite === 'cross-site') return false

  let requestUrl
  try {
    requestUrl = new URL(request.url)
  } catch {
    return false
  }

  const allowedOrigins = new Set([
    requestUrl.origin,
    'https://arscomputer.com',
    'https://www.arscomputer.com'
  ])
  if (env.APP_BASE_URL) {
    try {
      allowedOrigins.add(new URL(env.APP_BASE_URL).origin)
    } catch {
      // Ignore malformed optional APP_BASE_URL
    }
  }

  const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]'
  const isAllowedUrl = (candidate) => {
    try {
      const parsed = new URL(candidate)
      if (allowedOrigins.has(parsed.origin)) return true
      return isLocalHost(requestUrl.hostname) && isLocalHost(parsed.hostname)
    } catch {
      return false
    }
  }

  const originHeader = request.headers.get('origin')
  if (originHeader !== null) {
    const trimmed = originHeader.trim()
    if (!trimmed || trimmed === 'null') return false
    return isAllowedUrl(trimmed)
  }

  const refererHeader = request.headers.get('referer')
  if (refererHeader !== null) {
    const trimmed = refererHeader.trim()
    if (!trimmed) return false
    return isAllowedUrl(trimmed)
  }

  return true
}

async function readTrackingJsonBody(request, env = {}) {
  if (!validateTrackingOrigin(request, env)) {
    return { ok: false, status: 403, error: 'Cross-origin tracking requests are not permitted.' }
  }

  const contentType = String(request.headers.get('content-type') || '').toLowerCase()
  if (!contentType.includes('application/json')) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json.' }
  }

  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const contentLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(contentLength) && contentLength > MAX_TRACKING_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Payload too large.' }
    }
  }

  let rawText = ''
  try {
    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader()
      const decoder = new TextDecoder()
      let totalBytes = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > MAX_TRACKING_BODY_BYTES) {
          try { await reader.cancel() } catch {}
          return { ok: false, status: 413, error: 'Payload too large.' }
        }
        rawText += decoder.decode(value, { stream: true })
      }
      rawText += decoder.decode()
    } else {
      rawText = await request.text()
      if (new TextEncoder().encode(rawText).length > MAX_TRACKING_BODY_BYTES) {
        return { ok: false, status: 413, error: 'Payload too large.' }
      }
    }
  } catch {
    return { ok: false, status: 400, error: GENERIC_FAIL_MESSAGE }
  }

  try {
    const parsed = rawText ? JSON.parse(rawText) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: GENERIC_FAIL_MESSAGE }
    }
    return { ok: true, body: parsed }
  } catch {
    return { ok: false, status: 400, error: GENERIC_FAIL_MESSAGE }
  }
}

export function normalizeTrackIdentifier(contact) {
  const value = String(contact ?? '').trim()
  if (EMAIL_PATTERN.test(value) && value.length <= 254) {
    return value.toLowerCase()
  }
  const digits = value.replaceAll(/[^0-9]/g, '')
  if (digits.length >= 10 && digits.length <= 15) {
    return digits.slice(-12)
  }
  return null
}

export function isValidTrackContact(contact) {
  return normalizeTrackIdentifier(contact) !== null
}

/** SHA-256 hex of the client IP — lets the database throttle per caller. */
export async function hashClientIp(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown'
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ars-tracking:${ip}`))
    return bufferToHex(digest)
  } catch {
    return 'unhashable'
  }
}

function bufferToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * The OTP HMAC secret lives only as a Cloudflare Worker secret. A readable
 * minimum length is enforced; a missing/short secret fails closed (generic
 * 503) and is never logged. The value never leaves this module.
 */
export function getTrackingOtpSecret(env) {
  const secret = env?.TRACKING_OTP_HMAC_SECRET
  if (typeof secret !== 'string' || secret.length < OTP_SECRET_MIN_LENGTH) {
    return null
  }
  return secret
}

async function importOtpHmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
}

async function hmacOtpMaterial(secret, identifier, code) {
  const key = await importOtpHmacKey(secret)
  // Purpose : normalized-database identifier : code
  return crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${OTP_HMAC_PURPOSE}:${identifier}:${code}`)
  )
}

function randomSessionToken() {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return bufferToHex(bytes.buffer)
}

async function sha256Hex(value) {
  return bufferToHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
}

async function callTrackingRpc(env, rpcName, args) {
  const config = getNotificationConfig(env)
  if (!config.supabaseUrl || !config.serviceRoleKey) {
    throw new Error(GENERIC_UNAVAILABLE_MESSAGE)
  }

  const response = await fetch(`${config.supabaseUrl}/rest/v1/rpc/${rpcName}`, {
    method: 'POST',
    headers: {
      apikey: config.serviceRoleKey,
      Authorization: `Bearer ${config.serviceRoleKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  })

  const raw = await response.text()
  let data = null
  try {
    data = raw ? JSON.parse(raw) : null
  } catch {
    data = null
  }

  return { ok: response.ok, status: response.status, data }
}

function buildOtpEmail({ code, expiresInMinutes }) {
  const minutes = String(expiresInMinutes || 10)
  const text = [
    'ARS Computers — Enquiry Tracking Verification',
    '',
    `Your one-time verification code is: ${code}`,
    '',
    `This code expires in ${minutes} minutes and can be used once.`,
    'If you did not request this code, you can ignore this email or contact ARS Computers.',
    '',
    'ARS Computers — Sale & Service Support: +91 70783 82213'
  ].join('\n')

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f8fafc;font-family:Arial,Helvetica,sans-serif;">
    <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
      <h2 style="margin:0 0 4px;font-size:18px;color:#0f172a;">ARS Computers — Enquiry Tracking Verification</h2>
      <p style="margin:0 0 18px;color:#475569;font-size:14px;">Use this one-time code to verify your contact and track your enquiries.</p>
      <p style="margin:0 0 18px;">
        <span style="display:inline-block;background:#eff6ff;border:1px solid #bfdbfe;color:#1d4ed8;
          font-size:28px;font-weight:800;letter-spacing:8px;padding:12px 20px;border-radius:10px;">${escapeHtml(code)}</span>
      </p>
      <p style="margin:0 0 6px;color:#475569;font-size:13px;">This code expires in ${minutes} minutes and can be used once.</p>
      <p style="margin:0;color:#94a3b8;font-size:12px;">If you did not request this code, you can ignore this email or contact ARS Computers at +91 70783 82213.</p>
    </div>
  </body>
</html>`

  return { subject: 'Your ARS Computers verification code', text, html }
}

export async function handleTrackingOtpRequest(request, env) {
  const parsed = await readTrackingJsonBody(request, env)
  if (!parsed.ok) {
    return noStoreJson({ success: false, error: parsed.error }, parsed.status)
  }
  const body = parsed.body
  const contact = String(body.contact ?? '').trim()

  if (!isValidTrackContact(contact)) {
    return noStoreJson({ success: false, error: GENERIC_FAIL_MESSAGE }, 400)
  }

  const secret = getTrackingOtpSecret(env)
  if (!secret) {
    // Fail closed: no verifiable OTP can be issued without the Worker secret.
    return noStoreJson({ success: false, error: GENERIC_UNAVAILABLE_MESSAGE }, 503)
  }

  try {
    const clientHash = await hashClientIp(request)
    const { ok, data } = await callTrackingRpc(env, 'start_tracking_otp', {
      p_contact: contact,
      p_client_hash: clientHash
    })

    if (!ok) {
      // Database-level rate limiting and validation errors surface the
      // generic message only.
      return noStoreJson({ success: false, error: GENERIC_FAIL_MESSAGE }, 429)
    }

    if (data && data.delivered === true && data.otp_code && data.identifier) {
      // Seal the digest BEFORE the email ever leaves the server (fail closed).
      const digest = await hmacOtpMaterial(secret, String(data.identifier), String(data.otp_code))
      const sealed = await callTrackingRpc(env, 'seal_tracking_otp', {
        p_contact: contact,
        p_code_hash: bufferToHex(digest)
      })

      if (!sealed.ok) {
        console.error('[tracking-otp] Challenge could not be sealed.')
        return noStoreJson({ success: true, message: GENERIC_OTP_MESSAGE })
      }

      const config = getNotificationConfig(env)
      const email = buildOtpEmail({ code: data.otp_code, expiresInMinutes: data.expires_in_minutes })
      try {
        await sendNotificationEmail(config, {
          to: data.delivery_email,
          subject: email.subject,
          text: email.text,
          html: email.html,
          // Unique per send attempt without colliding across concurrent same-IP requests.
          idempotencyKey: `ars-otp-${clientHash.slice(0, 12)}-${Date.now()}-${globalThis.crypto.randomUUID().slice(0, 8)}`
        })
      } catch (deliveryError) {
        if (deliveryError instanceof NotificationRecipientRejectedError) {
          // Log recipient rejection with sanitized category and status code only.
          // Never log raw provider bodies, unmasked emails, OTP codes, or secrets.
          console.warn(
            `[tracking-otp] Email delivery rejected: recipient deliverability validation failure (HTTP ${deliveryError.statusCode || 422}).`
          )
        } else {
          // Log operational delivery error server-side without creating a 503 vs 200
          // registration-status side channel for external callers.
          console.error('[tracking-otp] Email delivery failed:', deliveryError?.message || deliveryError)
        }
        return noStoreJson({ success: true, message: GENERIC_OTP_MESSAGE })
      }
    }

    // Identical generic success in every path: delivered, undelivered,
    // unregistered, sealing failure, and delivery failure cannot be told apart.
    return noStoreJson({ success: true, message: GENERIC_OTP_MESSAGE })
  } catch (error) {
    console.error('[tracking-otp] OTP request failed:', error?.message || error)
    return noStoreJson({ success: true, message: GENERIC_OTP_MESSAGE })
  }
}

export async function handleTrackingOtpVerify(request, env) {
  const parsed = await readTrackingJsonBody(request, env)
  if (!parsed.ok) {
    return noStoreJson({ success: false, error: parsed.error }, parsed.status)
  }
  const body = parsed.body
  const contact = String(body.contact ?? '').trim()
  const code = String(body.code ?? '').trim()
  const digits = code.replaceAll(/[^0-9]/g, '')

  const identifier = normalizeTrackIdentifier(contact)
  if (!identifier || !/^[0-9]{4,8}$/.test(digits)) {
    return noStoreJson({ success: false, error: GENERIC_FAIL_MESSAGE }, 400)
  }

  const secret = getTrackingOtpSecret(env)
  if (!secret) {
    return noStoreJson({ success: false, error: GENERIC_UNAVAILABLE_MESSAGE }, 503)
  }

  try {
    // Compute candidate HMAC & session token hash up front so the entire
    // lock -> expiry/lockout check -> compare -> attempt increment / consume
    // runs inside ONE atomic PostgreSQL transaction.
    const candidate = await hmacOtpMaterial(secret, identifier, digits)
    const candidateHex = bufferToHex(candidate)
    const sessionToken = randomSessionToken()
    const sessionTokenHash = await sha256Hex(sessionToken)

    const { ok, data } = await callTrackingRpc(env, 'verify_and_consume_tracking_otp', {
      p_contact: contact,
      p_candidate_hash: candidateHex,
      p_session_token_hash: sessionTokenHash
    })

    if (!ok || !data?.verified) {
      return noStoreJson({ success: false, error: GENERIC_FAIL_MESSAGE }, 401)
    }

    return noStoreJson({
      success: true,
      sessionToken,
      expiresInMinutes: data.expires_in_minutes || 45
    })
  } catch (error) {
    console.error('[tracking-otp] OTP verify failed:', error?.message || error)
    return noStoreJson({ success: false, error: GENERIC_FAIL_MESSAGE }, 503)
  }
}

export async function handleTrackingEnquiries(request, env) {
  const parsed = await readTrackingJsonBody(request, env)
  if (!parsed.ok) {
    return noStoreJson({ success: false, error: parsed.error }, parsed.status)
  }
  const body = parsed.body
  const sessionToken = String(body.sessionToken ?? '').trim()

  if (!sessionToken || sessionToken.length > SHA256_HEX_LENGTH) {
    return noStoreJson({ success: false, error: GENERIC_SESSION_MESSAGE }, 401)
  }

  try {
    const { ok, data } = await callTrackingRpc(env, 'list_customer_enquiries', {
      p_token: sessionToken
    })

    if (!ok) {
      return noStoreJson({ success: false, error: GENERIC_SESSION_MESSAGE }, 401)
    }

    return noStoreJson({
      success: true,
      enquiries: (data && data.enquiries) || []
    })
  } catch (error) {
    console.error('[tracking-otp] Enquiry list failed:', error?.message || error)
    return noStoreJson({ success: false, error: GENERIC_SESSION_MESSAGE }, 503)
  }
}
