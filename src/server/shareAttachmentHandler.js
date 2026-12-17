/**
 * ARS Computers — Step 5: Server-Side Customer Attachment Download Proxy
 *
 * Runs exclusively in trusted server environments (Cloudflare Pages Functions / Node dev server).
 * - Never bundles with Vite client code.
 * - Extracts verified IP and user-agent from server request headers.
 * - Enforces IP rate limiting and brute-force throttling.
 * - Resolves token hash via PostgreSQL RPC (zero raw tokens stored at rest).
 * - Streams object binary directly from private Supabase Storage (zero URLs exposed).
 * - Applies strict cache-prevention headers: Cache-Control: no-store.
 */

import { createClient } from '@supabase/supabase-js'
import crypto from 'node:crypto'

// Distributed Rate Limiting via PostgreSQL (worker_ip_rate_limits)
const RATE_LIMIT_SCOPE = 'attachment_download'
const RATE_LIMIT_WINDOW_SECONDS = 60 // 1 minute
const MAX_REQUESTS_PER_WINDOW = 30 // 30 requests per minute
const MAX_FAILED_ATTEMPTS = 5 // 5 failed tokens
const BLOCK_DURATION_SECONDS = 15 * 60 // 15 minutes block

function hashAttachmentClientIp(clientIp) {
  return crypto.createHash('sha256').update(`ars-attachment:${clientIp}`).digest('hex')
}

export async function checkRateLimit(serverClient, clientIp) {
  if (!serverClient) {
    return { allowed: false, reason: 'THROTTLE_UNAVAILABLE', retryAfterSeconds: 60 }
  }
  const ipHash = hashAttachmentClientIp(clientIp)
  const { data, error } = await serverClient.rpc('check_worker_rate_limit', {
    p_scope: RATE_LIMIT_SCOPE,
    p_ip_hash: ipHash,
    p_window_seconds: RATE_LIMIT_WINDOW_SECONDS,
    p_max_requests: MAX_REQUESTS_PER_WINDOW,
    p_increment: true
  })
  if (error || !data) {
    return { allowed: false, reason: 'THROTTLE_UNAVAILABLE', retryAfterSeconds: 60 }
  }
  return {
    allowed: data.allowed === true,
    reason: data.reason || null,
    retryAfterSeconds: Number(data.retry_after_seconds || BLOCK_DURATION_SECONDS)
  }
}

export async function recordFailedAttempt(serverClient, clientIp) {
  if (!serverClient) return
  const ipHash = hashAttachmentClientIp(clientIp)
  await serverClient.rpc('record_worker_failed_attempt', {
    p_scope: RATE_LIMIT_SCOPE,
    p_ip_hash: ipHash,
    p_max_failures: MAX_FAILED_ATTEMPTS,
    p_block_seconds: BLOCK_DURATION_SECONDS
  })
}

/**
 * Legacy no-op export preserved for test compatibility (throttling is now DB-backed).
 */
export function resetRateLimitsForTesting() {}

/**
 * Main Download Proxy Handler
 *
 * @param {Object} options
 * @param {string} options.token - 64-character hex raw token from URL
 * @param {string} options.clientIp - Verified server-derived IP
 * @param {string} options.userAgent - Verified user-agent
 * @param {string} options.supabaseUrl - Supabase URL
 * @param {string} options.serviceRoleKey - Private Supabase service role key
 * @returns {Promise<Object>} Response descriptor { status, headers, body, isStream }
 */
export async function handleCustomerAttachmentDownload({
  token,
  clientIp = '0.0.0.0',
  userAgent = 'Unknown',
  supabaseUrl,
  serviceRoleKey
}) {
  const cleanIp = String(clientIp || '0.0.0.0').trim()
  const cleanUa = String(userAgent || 'Unknown').trim()

  if (!supabaseUrl || !serviceRoleKey) {
    console.error('Missing server Supabase configuration for attachment proxy.')
    return {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' },
      body: JSON.stringify({ success: false, error: 'Service temporarily unavailable.' })
    }
  }

  // 1. Initialize Trusted Server Client (for shared DB throttling & token resolution)
  const serverClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false }
  })

  // 2. Shared Distributed Rate Limiting Check (fail closed if unavailable)
  const rateLimit = await checkRateLimit(serverClient, cleanIp)
  if (!rateLimit.allowed) {
    if (rateLimit.reason === 'THROTTLE_UNAVAILABLE') {
      return {
        status: 503,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store, private',
          'Retry-After': '60'
        },
        body: JSON.stringify({
          success: false,
          error: 'Service temporarily unavailable. Please try again shortly.'
        })
      }
    }
    return {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, private',
        'Retry-After': String(rateLimit.retryAfterSeconds || BLOCK_DURATION_SECONDS)
      },
      body: JSON.stringify({
        success: false,
        error: 'Too many requests. Please wait before trying again.'
      })
    }
  }

  // 3. Token Format Validation (Must be exactly 64 hex characters)
  if (!token || typeof token !== 'string' || !/^[0-9a-f]{64}$/i.test(token.trim())) {
    await recordFailedAttempt(serverClient, cleanIp)
    return {
      status: 410,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, private'
      },
      body: JSON.stringify({
        success: false,
        error: 'This document access link is invalid, has expired, or was revoked. Please contact ARS Computers for assistance.'
      })
    }
  }

  const cleanToken = token.trim().toLowerCase()

  // 4. Compute SHA-256 Token Hash at Rest
  const tokenBytes = Buffer.from(cleanToken, 'hex')
  const tokenHash = crypto.createHash('sha256').update(tokenBytes).digest('hex')

  // 5. Resolve Token via Database RPC
  const { data: resolveResult, error: rpcError } = await serverClient.rpc(
    'resolve_shared_attachment_token',
    {
      p_token_hash: tokenHash,
      p_client_ip: cleanIp,
      p_user_agent: cleanUa
    }
  )

  if (rpcError || !resolveResult || !resolveResult.valid) {
    await recordFailedAttempt(serverClient, cleanIp)
    return {
      status: 410,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, private'
      },
      body: JSON.stringify({
        success: false,
        error: 'This document access link is invalid, has expired, or was revoked. Please contact ARS Computers for assistance.'
      })
    }
  }

  // 6. Download Binary from Private Storage Bucket
  const storagePath = resolveResult.storage_path
  const originalFilename = resolveResult.original_filename || 'document.pdf'
  const mimeType = resolveResult.mime_type || 'application/octet-stream'

  const { data: blob, error: downloadError } = await serverClient.storage
    .from('order-attachments')
    .download(storagePath)

  if (downloadError || !blob) {
    console.error('Storage download failure for shared attachment:', downloadError)
    return {
      status: 404,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private' },
      body: JSON.stringify({ success: false, error: 'The requested document file could not be found.' })
    }
  }

  const arrayBuffer = await blob.arrayBuffer()
  const buffer = Buffer.from(arrayBuffer)

  // 7. Stream Response Directly with Strict Security & No-Store Headers
  // Sanitize filename for Content-Disposition header
  const safeFilename = originalFilename.replace(/[\x00-\x1f\x7f"\\;]/g, '_')

  return {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${safeFilename}"`,
      'Content-Length': String(buffer.byteLength),
      'Cache-Control': 'no-store, no-cache, must-revalidate, private, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'"
    },
    body: buffer,
    isStream: true
  }
}
