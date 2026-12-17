/**
 * ARS Computers — Cloudflare Worker Entrypoint
 *
 * Runs on Cloudflare Workers edge runtime with static assets.
 * - Handles customer attachment download proxy at /api/share/attachment/:token.
 * - Processes the enquiry email notification outbox on a cron schedule.
 * - Exposes token-protected notification processing/test routes.
 * - Supports GET and HEAD methods (HEAD preserves all status codes and headers with null body).
 * - Rejects unsupported HTTP verbs with HTTP 405 Method Not Allowed.
 * - Safely delegates all other requests (SPA routes, static assets, any other API paths) to Cloudflare Static Assets.
 */

import { handleCustomerAttachmentDownload } from './shareAttachmentHandler.js'
import {
  NotificationConfigurationError,
  handleContactNotifyRequest,
  processNotificationOutbox,
  sendTestNotification
} from './notificationService.js'
import {
  handleTrackingEnquiries,
  handleTrackingOtpRequest,
  handleTrackingOtpVerify
} from './trackingOtpService.js'

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  })
}

export async function safeTokenEqual(provided, expected) {
  if (
    typeof provided !== 'string' ||
    typeof expected !== 'string' ||
    provided.length === 0 ||
    expected.length === 0
  ) {
    return false
  }
  const encoder = new TextEncoder()
  const [providedHash, expectedHash] = await Promise.all([
    globalThis.crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    globalThis.crypto.subtle.digest('SHA-256', encoder.encode(expected))
  ])
  const a = new Uint8Array(providedHash)
  const b = new Uint8Array(expectedHash)
  let mismatch = 0
  for (let index = 0; index < a.length; index += 1) {
    mismatch |= a[index] ^ b[index]
  }
  return mismatch === 0
}

async function isAuthorizedNotificationRequest(request, env) {
  const expected = env.NOTIFICATION_PROCESS_TOKEN
  if (!expected) return { allowed: false, hidden: true }
  const provided = request.headers.get('x-notification-token') || ''
  return { allowed: await safeTokenEqual(provided, expected), hidden: false }
}

export default {
  async fetch(request, env, _ctx, deps = {}) {
    const url = new URL(request.url)

    // Route: notification outbox processing / safe test (token protected)
    if (url.pathname === '/api/notifications/process' || url.pathname === '/api/notifications/test') {
      if (request.method !== 'POST') {
        return jsonResponse({ success: false, error: 'Method not allowed.' }, 405)
      }

      const authorization = await isAuthorizedNotificationRequest(request, env)
      if (authorization.hidden) {
        return jsonResponse({ success: false, error: 'Not found.' }, 404)
      }
      if (!authorization.allowed) {
        return jsonResponse({ success: false, error: 'Unauthorized.' }, 401)
      }

      try {
        if (url.pathname === '/api/notifications/test') {
          const result = await sendTestNotification(env)
          return jsonResponse(result)
        }

        const summary = await processNotificationOutbox(env)
        return jsonResponse({ success: true, ...summary })
      } catch (error) {
        const message =
          error instanceof NotificationConfigurationError
            ? error.message
            : 'Notification processing failed. Check the Worker logs.'
        console.error('[email-notifications] Manual notification route failed:', error?.message || error)
        return jsonResponse({ success: false, error: message }, 503)
      }
    }

    // Route: /api/contact/notify — server-side Contact Us email notification.
    // Enforces method, origin, payload size, IP rate limit, UUID validation,
    // and outbox + Resend idempotency without exposing credentials.
    if (url.pathname === '/api/contact/notify') {
      const result = await handleContactNotifyRequest(request, env, deps)
      return jsonResponse(result.body, result.status, result.headers)
    }

    // Route: /api/tracking/* — customer OTP + sanitized enquiry tracking.
    // Public (no process token) because customers use this flow; the database
    // applies per-identifier and per-IP rate limits inside the RPCs.
    if (url.pathname.startsWith('/api/tracking/')) {
      if (request.method !== 'POST') {
        return jsonResponse({ success: false, error: 'Method not allowed.' }, 405)
      }

      const trackingRoute = url.pathname
      if (trackingRoute === '/api/tracking/otp/request') {
        return handleTrackingOtpRequest(request, env)
      }
      if (trackingRoute === '/api/tracking/otp/verify') {
        return handleTrackingOtpVerify(request, env)
      }
      if (trackingRoute === '/api/tracking/enquiries') {
        return handleTrackingEnquiries(request, env)
      }

      return jsonResponse({ success: false, error: 'Not found.' }, 404)
    }

    // Route: /api/share/attachment/:token
    if (url.pathname.startsWith('/api/share/attachment/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(
          JSON.stringify({ success: false, error: 'Method not allowed.' }),
          {
            status: 405,
            headers: {
              'Content-Type': 'application/json',
              'Allow': 'GET, HEAD',
              'Cache-Control': 'no-store, private'
            }
          }
        )
      }

      const token = url.pathname.replace(/^\/api\/share\/attachment\//, '').split('?')[0]
      const clientIp = request.headers.get('cf-connecting-ip') || '0.0.0.0'
      const userAgent = request.headers.get('user-agent') || 'Unknown'
      const supabaseUrl = env.SUPABASE_URL || env.VITE_SUPABASE_URL
      const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY

      if (!supabaseUrl || !serviceRoleKey) {
        const errorBody = request.method === 'HEAD' ? null : JSON.stringify({
          success: false,
          error: 'Server configuration missing. Please ensure Cloudflare environment secrets are configured.'
        })

        return new Response(errorBody, {
          status: 500,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store, private'
          }
        })
      }

      const result = await handleCustomerAttachmentDownload({
        token,
        clientIp,
        userAgent,
        supabaseUrl,
        serviceRoleKey
      })

      // RFC 7231: HEAD must return the exact same status and headers as GET, but never include a response body
      const responseBody = request.method === 'HEAD' ? null : result.body

      return new Response(responseBody, {
        status: result.status,
        headers: result.headers
      })
    }

    // Route: /assets/* — ensure static assets return directly from ASSETS,
    // but missing static files (JS, CSS, images, fonts) return a true 404 rather than SPA index.html fallback
    if (url.pathname.startsWith('/assets/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { 'Allow': 'GET, HEAD' } })
      }

      const assetResponse = await env.ASSETS.fetch(request)
      const contentType = assetResponse.headers.get('content-type') || ''
      const isStaticFilePattern = /\.(js|css|png|jpg|jpeg|webp|svg|gif|ico|woff|woff2|ttf|eot|map|json)$/i.test(url.pathname)

      if (isStaticFilePattern && (contentType.includes('text/html') || assetResponse.status === 404)) {
        const body = request.method === 'HEAD' ? null : 'Asset not found in current deployment'
        return new Response(body, {
          status: 404,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'X-Asset-Missing': 'true'
          }
        })
      }

      return assetResponse
    }

    // Delegate all other requests (static assets, client-side SPA routing, other paths) to ASSETS binding
    return env.ASSETS.fetch(request)
  },

  async scheduled(_event, env, ctx, deps = {}) {
    const task = processNotificationOutbox(env, deps).catch((error) => {
      console.error(
        '[email-notifications] Scheduled notification processing failed:',
        error?.message || error
      )
    })

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task)
    } else {
      await task
    }
  }
}
