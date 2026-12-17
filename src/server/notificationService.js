/**
 * ARS Computers — Enquiry Email Notification Service
 *
 * Runs exclusively in the Cloudflare Worker / trusted server environment.
 * - Reads the pending notification outbox from Supabase using the service role.
 * - Resolves recipients server-side from the existing public.admin_users table.
 *   - new enquiry: every active staff member with a valid registered email.
 *   - assignment/reassignment: the newly assigned active employee plus every
 *     active Superadmin (the previous assignee is excluded on reassignment).
 * - Deduplicates recipients case-insensitively and skips inactive/invalid rows.
 * - Sends one email per recipient through Resend (or an optional Cloudflare
 *   send_email binding) with a per-recipient idempotency key.
 * - Never exposes API keys, SMTP credentials, recipient lists, or secrets to
 *   the frontend.
 * - Never lets an email failure break enquiry submission or assignment.
 */

const DEFAULT_APP_BASE_URL = 'https://arscomputer.com'
const DEFAULT_BATCH_LIMIT = 10
const DEFAULT_MAX_AGE_HOURS = 24
const MAX_ATTEMPTS = 5
const RESEND_ENDPOINT = 'https://api.resend.com/emails'
const EMAIL_PATTERN = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const MAX_EMAIL_LENGTH = 254
const CONTACT_NOTIFY_MAX_BODY_BYTES = 8192
const CONTACT_NOTIFY_RATE_WINDOW_MS = 60_000
const CONTACT_NOTIFY_RATE_MAX_REQUESTS = 15
const CONTACT_PHONE_PATTERN = /^[+]?[(]?[0-9]{1,4}[)]?[-\s./0-9]{6,15}$/
const CONTACT_RECENT_DEDUP_TTL_MS = 10 * 60 * 1000
const CONTACT_RECENT_DEDUP_MAX_KEYS = 1000
export const OFFICIAL_CONTACT_NOTIFICATION_EMAIL = 'arscomputer.ukdrdr@gmail.com'

const inFlightContactNotifications = new Map()
const recentContactSubmissions = new Map()

const ENQUIRY_CATEGORY_LABELS = {
  general: 'General IT Inquiry',
  'computer-laptop': 'Computer / Laptop',
  'pc-components': 'PC Components & Hardware (CPU, RAM, GPU, etc.)',
  cctv: 'CCTV & Security',
  printer: 'Printer & Scanners',
  'biometric-machine': 'Biometric Machine',
  accessories: 'Computer Accessories',
  service: 'On-site Service / AMC'
}

export const CONTACT_US_CATEGORY_SLUGS = new Set(Object.keys(ENQUIRY_CATEGORY_LABELS))

export function isServiceRequestEnquiry({
  enquiryType = '',
  categoryInterest = '',
  message = ''
} = {}) {
  const normalizedType = String(enquiryType ?? '').trim().toLowerCase()
  if (normalizedType && normalizedType !== 'general') {
    return true
  }

  const normalizedCategory = String(categoryInterest ?? '').trim().toLowerCase()
  if (normalizedCategory.startsWith('service:')) {
    return true
  }

  const normalizedMessage = String(message ?? '').trim()
  return (
    normalizedMessage.startsWith('[SERVICE & REPAIR REQUEST]') ||
    normalizedMessage.startsWith('[SERVICE REQUEST TICKET:')
  )
}

export function isContactUsEligibleEnquiry({
  enquiryType = '',
  categoryInterest = '',
  message = ''
} = {}) {
  if (isServiceRequestEnquiry({ enquiryType, categoryInterest, message })) {
    return false
  }

  const normalizedCategory = String(categoryInterest ?? '').trim().toLowerCase()
  return CONTACT_US_CATEGORY_SLUGS.has(normalizedCategory)
}

export class NotificationConfigurationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NotificationConfigurationError'
  }
}

export class NotificationRecipientRejectedError extends Error {
  constructor(message, { statusCode, provider, details } = {}) {
    super(message)
    this.name = 'NotificationRecipientRejectedError'
    this.statusCode = statusCode || 422
    this.provider = provider || 'email'
    this.details = details || ''
  }
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Normalizes a registered email for comparison and delivery. Recipient
 * deduplication is case-insensitive, so this is the canonical form.
 */
export function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase()
}

/**
 * Validates an address against the same practical shape enforced by the
 * public.admin_users.email constraint. Empty, malformed, and over-long
 * values are never used as recipients.
 */
export function isValidEmail(email) {
  const normalized = normalizeEmail(email)
  return (
    normalized.length > 0 &&
    normalized.length <= MAX_EMAIL_LENGTH &&
    EMAIL_PATTERN.test(normalized)
  )
}

/**
 * Filters out inactive, missing, invalid, and duplicate recipients. The first
 * occurrence wins, which preserves the caller's ordering.
 */
export function dedupeRecipients(recipients = []) {
  const seen = new Set()
  const result = []

  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    if (!recipient || recipient.is_active === false) continue

    const email = normalizeEmail(recipient.email)
    if (!isValidEmail(email) || seen.has(email)) continue

    seen.add(email)
    result.push({
      ...recipient,
      email,
      fullName: String(recipient.full_name || recipient.fullName || ''),
      role: String(recipient.role || '')
    })
  }

  return result
}

export function getNotificationConfig(env = {}) {
  const supabaseUrl = String(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
  const serviceRoleKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '')
  const resendApiKey = String(env.RESEND_API_KEY || '').trim()
  const resendContactApiKey = String(env.RESEND_CONTACT_API_KEY || '').trim()
  const emailFrom = String(env.EMAIL_FROM || '').trim()
  const cloudflareBinding =
    env.NOTIFICATION_EMAIL && typeof env.NOTIFICATION_EMAIL.send === 'function'
      ? env.NOTIFICATION_EMAIL
      : null

  const requestedProvider = String(env.EMAIL_PROVIDER || '').trim().toLowerCase()
  const effectiveRequestedProvider = requestedProvider || 'resend'

  let provider = null
  if (requestedProvider === 'resend') {
    provider = resendApiKey && emailFrom ? 'resend' : null
  } else if (requestedProvider === 'cloudflare') {
    provider = cloudflareBinding && emailFrom ? 'cloudflare' : null
  } else if (!requestedProvider) {
    if (resendApiKey && emailFrom) {
      provider = 'resend'
    } else if (cloudflareBinding && emailFrom) {
      provider = 'cloudflare'
    }
  }

  // Dedicated Contact Us notifications strictly require RESEND_CONTACT_API_KEY with
  // EMAIL_PROVIDER=resend (never falling back to staff RESEND_API_KEY) and only ever
  // target the fixed official inbox address arscomputer.ukdrdr@gmail.com.
  const contactProvider =
    effectiveRequestedProvider === 'resend' && resendContactApiKey && emailFrom ? 'resend' : null
  const rawContactNotificationEmail = normalizeEmail(env.CONTACT_NOTIFICATION_EMAIL || '')
  const contactNotificationEmail =
    rawContactNotificationEmail === OFFICIAL_CONTACT_NOTIFICATION_EMAIL
      ? OFFICIAL_CONTACT_NOTIFICATION_EMAIL
      : ''

  return {
    configured: Boolean(supabaseUrl && serviceRoleKey && provider && emailFrom),
    contactConfigured: Boolean(contactProvider && emailFrom),
    requestedProvider: effectiveRequestedProvider,
    supabaseUrl,
    serviceRoleKey,
    resendApiKey,
    resendContactApiKey,
    emailFrom,
    contactNotificationEmail,
    contactProvider,
    cloudflareBinding,
    provider,
    appBaseUrl: String(env.APP_BASE_URL || DEFAULT_APP_BASE_URL).replace(/\/+$/, ''),
    batchLimit: parsePositiveInt(env.NOTIFICATION_BATCH_LIMIT, DEFAULT_BATCH_LIMIT),
    maxAgeHours: parsePositiveInt(env.NOTIFICATION_MAX_AGE_HOURS, DEFAULT_MAX_AGE_HOURS)
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function maskEmail(email) {
  const value = String(email || '')
  const atIndex = value.lastIndexOf('@')
  if (atIndex <= 0) return value ? '***' : ''
  const local = value.slice(0, atIndex)
  const domain = value.slice(atIndex + 1)
  const visible = local.length >= 2 ? `${local[0]}***${local[local.length - 1]}` : '*'
  return `${visible}@${domain}`
}

export function formatIstDateTime(value) {
  if (!value) return 'Not recorded'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)

  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).format(date)
    return `${formatted} IST`
  } catch {
    return date.toISOString()
  }
}

export function buildAdminEnquiryUrl(appBaseUrl, enquiryId) {
  const base = String(appBaseUrl || DEFAULT_APP_BASE_URL).replace(/\/+$/, '')
  return `${base}/admin/enquiries?enquiry=${encodeURIComponent(String(enquiryId || ''))}`
}

function enquiryReference(payload = {}) {
  return payload.enquiry_number || payload.enquiry_id || 'Unknown enquiry'
}

function emailShell({ heading, intro, details, message, actionUrl, actionLabel, footer }) {
  const detailRows = details
    .filter((row) => row && row.value !== null && row.value !== undefined && row.value !== '')
    .map(
      (row) => `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#334155;white-space:nowrap;vertical-align:top;">${escapeHtml(row.label)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#0f172a;">${escapeHtml(row.value)}</td>
        </tr>`
    )
    .join('')

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
            <tr>
              <td style="background:#0f172a;padding:20px 24px;color:#ffffff;">
                <div style="font-size:13px;letter-spacing:1px;text-transform:uppercase;color:#93c5fd;">ARS Computers</div>
                <h1 style="margin:8px 0 0;font-size:22px;line-height:1.3;color:#ffffff;">${escapeHtml(heading)}</h1>
              </td>
            </tr>
            <tr>
              <td style="padding:24px;">
                <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(intro)}</p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:14px;border-top:1px solid #e2e8f0;">
                  ${detailRows}
                </table>
                ${
                  message
                    ? `<div style="margin-top:20px;">
                        <div style="font-size:13px;font-weight:700;color:#334155;margin-bottom:6px;">Customer message / details</div>
                        <div style="white-space:pre-wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;font-size:14px;line-height:1.55;color:#0f172a;">${escapeHtml(message)}</div>
                      </div>`
                    : ''
                }
                ${
                  actionUrl && actionLabel
                    ? `<div style="margin-top:24px;">
                        <a href="${escapeHtml(actionUrl)}" style="display:inline-block;background:#1d4ed8;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 18px;border-radius:8px;">${escapeHtml(actionLabel)}</a>
                      </div>`
                    : ''
                }
                <p style="margin:18px 0 0;font-size:12px;line-height:1.5;color:#64748b;">${escapeHtml(footer)}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`
}

export function parseEnquiryContactInfo(contactInfo) {
  const raw = String(contactInfo ?? '').trim()
  if (!raw) return { phone: '', email: '' }

  let phone = ''
  let email = ''
  const unknown = []

  for (const part of raw.split('|')) {
    const segment = part.trim()
    if (!segment) continue

    if (!email && isValidEmail(segment)) {
      email = normalizeEmail(segment)
      continue
    }

    const digits = segment.replaceAll(/[^0-9]/g, '')
    if (!phone && /^[0-9+()\-\s.]+$/.test(segment) && digits.length >= 10 && digits.length <= 15) {
      phone = segment
      continue
    }

    unknown.push(segment)
  }

  return {
    phone: phone || (!email && unknown.length > 0 ? unknown.join(' | ') : ''),
    email
  }
}

export function formatEnquiryCategoryLabel(categoryInterest) {
  const raw = String(categoryInterest ?? '').trim()
  if (!raw) return 'General enquiry'
  return ENQUIRY_CATEGORY_LABELS[raw.toLowerCase()] || raw
}

function sanitizeHeaderText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
}

export function buildNewEnquiryEmail({ payload = {}, appBaseUrl = DEFAULT_APP_BASE_URL }) {
  const reference = sanitizeHeaderText(enquiryReference(payload))
  const customerName = payload.customer_name || 'Customer'
  const { phone, email } = parseEnquiryContactInfo(payload.contact_info)
  const categoryLabel = formatEnquiryCategoryLabel(payload.category_interest)
  const submittedAt = formatIstDateTime(payload.created_at)
  const actionUrl = buildAdminEnquiryUrl(appBaseUrl, payload.enquiry_id)

  const subject = sanitizeHeaderText(`[ARS Computers] New enquiry ${reference} requires review`)

  const text = [
    'A new customer enquiry requires review.',
    '',
    'Notification type: New website enquiry',
    `Enquiry reference: ${reference}`,
    `Customer name: ${customerName}`,
    `Phone number: ${phone || 'Not provided'}`,
    `Email address: ${email || 'Not provided'}`,
    `Enquiry subject / category: ${categoryLabel}`,
    `Submitted: ${submittedAt}`,
    '',
    'Customer message / details:',
    payload.message || 'No message provided.',
    '',
    `Open in Admin Portal: ${actionUrl}`,
    '',
    'This is an automated notification from the ARS Computers website.'
  ].join('\n')

  const html = emailShell({
    heading: 'New enquiry requires review',
    intro: 'A new customer enquiry has been submitted through the website and is waiting for review in the Admin Portal.',
    details: [
      { label: 'Notification type', value: 'New website enquiry' },
      { label: 'Enquiry reference', value: reference },
      { label: 'Customer name', value: customerName },
      { label: 'Phone number', value: phone || 'Not provided' },
      { label: 'Email address', value: email || 'Not provided' },
      { label: 'Enquiry subject / category', value: categoryLabel },
      { label: 'Submitted', value: submittedAt }
    ],
    message: payload.message || 'No message provided.',
    actionUrl,
    actionLabel: 'Open enquiry in Admin Portal',
    footer: 'This is an automated notification. Please do not reply to this email.'
  })

  return { subject, text, html }
}

export function buildAssignmentEmail({
  eventType,
  payload = {},
  appBaseUrl = DEFAULT_APP_BASE_URL
}) {
  const isReassignment = eventType === 'enquiry_reassigned'
  const reference = sanitizeHeaderText(enquiryReference(payload))
  const customerName = payload.customer_name || 'Customer'
  const previousName = payload.previous_employee_name || payload.previous_employee_id || ''
  const previousCode = payload.previous_employee_code ? ` [${payload.previous_employee_code}]` : ''
  const newName = sanitizeHeaderText(payload.new_employee_name || payload.new_employee_id || 'Assigned employee')
  const newCode = payload.new_employee_code ? ` [${payload.new_employee_code}]` : ''
  const assignedAt = formatIstDateTime(payload.assigned_at)
  const actionUrl = buildAdminEnquiryUrl(appBaseUrl, payload.enquiry_id)
  const assignmentLabel = isReassignment ? 'Employee reassignment' : 'New assignment'

  const subject = sanitizeHeaderText(
    isReassignment
      ? `[ARS Computers] Enquiry ${reference} reassigned to ${newName}`
      : `[ARS Computers] Enquiry ${reference} assigned to ${newName}`
  )

  const textLines = [
    isReassignment
      ? 'An engineer/employee has been reassigned to a customer enquiry.'
      : 'An engineer/employee has been assigned to a customer enquiry.',
    '',
    `Assignment type: ${assignmentLabel}`,
    `Enquiry reference: ${reference}`,
    `Customer name: ${customerName}`,
    `Contact number / email: ${payload.contact_info || 'Not provided'}`
  ]

  if (isReassignment && previousName) {
    textLines.push(`Previous assignee: ${previousName}${previousCode}`)
  }

  textLines.push(
    `New assignee: ${newName}${newCode}`,
    `Assigned by: ${payload.assigned_by_name || 'Head / Superadmin'}`,
    `Assignment date and time: ${assignedAt}`,
    '',
    `Open in Admin Portal: ${actionUrl}`,
    '',
    'This is an automated notification from the ARS Computers Admin Portal.'
  )

  const details = [
    { label: 'Assignment type', value: assignmentLabel },
    { label: 'Enquiry reference', value: reference },
    { label: 'Customer name', value: customerName },
    { label: 'Contact number / email', value: payload.contact_info || 'Not provided' }
  ]

  if (isReassignment && previousName) {
    details.push({ label: 'Previous assignee', value: `${previousName}${previousCode}` })
  }

  details.push(
    { label: 'New assignee', value: `${newName}${newCode}` },
    { label: 'Assigned by', value: payload.assigned_by_name || 'Head / Superadmin' },
    { label: 'Assignment date and time', value: assignedAt }
  )

  const html = emailShell({
    heading: isReassignment ? 'Employee reassignment' : 'New employee assignment',
    intro: isReassignment
      ? 'The Head/Superadmin has changed the engineer/employee assigned to a customer enquiry.'
      : 'The Head/Superadmin has assigned an engineer/employee to a customer enquiry.',
    details,
    message: '',
    actionUrl,
    actionLabel: 'Open enquiry in Admin Portal',
    footer: 'This is an automated notification. Please do not reply to this email.'
  })

  return { subject, text: textLines.join('\n'), html }
}

export function buildNotificationEmailForRow(row, appBaseUrl) {
  if (!row || typeof row !== 'object') {
    throw new NotificationConfigurationError('Notification row is missing.')
  }

  if (row.event_type === 'new_enquiry') {
    return buildNewEnquiryEmail({ payload: row.payload || {}, appBaseUrl })
  }

  if (row.event_type === 'enquiry_assigned' || row.event_type === 'enquiry_reassigned') {
    return buildAssignmentEmail({
      eventType: row.event_type,
      payload: row.payload || {},
      appBaseUrl
    })
  }

  throw new NotificationConfigurationError(
    `Unsupported notification event type: ${String(row.event_type || 'unknown')}`
  )
}

function serviceRoleHeaders(config, extra = {}) {
  return {
    apikey: config.serviceRoleKey,
    Authorization: `Bearer ${config.serviceRoleKey}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...extra
  }
}

async function readErrorMessage(response) {
  try {
    const contentType = response.headers?.get?.('content-type') || ''
    if (contentType.includes('application/json')) {
      const body = await response.json()
      return String(body?.message || body?.error?.message || body?.error || '').slice(0, 500)
    }
    return String(await response.text()).slice(0, 500)
  } catch {
    return ''
  }
}

/**
 * Reads every active staff account from public.admin_users using the service
 * role. The query is server-side only and never reaches the browser.
 */
export async function fetchActiveStaff(config, fetchImpl = fetch) {
  const params = new URLSearchParams({
    select: 'id,email,full_name,role,is_active',
    is_active: 'eq.true',
    order: 'created_at.asc'
  })

  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/admin_users?${params.toString()}`,
    { method: 'GET', headers: serviceRoleHeaders(config) }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to resolve active staff email addresses (HTTP ${response.status}).`
    )
  }

  const rows = await response.json()
  return Array.isArray(rows) ? rows.filter((row) => row && row.is_active !== false) : []
}

/**
 * Pure recipient selection for an outbox event.
 *
 * - new_enquiry: all active staff with a valid, deduplicated email.
 * - enquiry_assigned: newly assigned active employee + all active Superadmins.
 * - enquiry_reassigned: same, but the previous assignee is excluded unless
 *   they are also the new assignee.
 */
export function selectNotificationRecipients({
  eventType,
  payload = {},
  staff = []
}) {
  const activeStaff = dedupeRecipients(staff)

  if (eventType === 'new_enquiry') {
    return activeStaff
  }

  if (eventType !== 'enquiry_assigned' && eventType !== 'enquiry_reassigned') {
    throw new NotificationConfigurationError(
      `Unsupported notification event type: ${String(eventType || 'unknown')}`
    )
  }

  const byId = new Map(activeStaff.map((person) => [String(person.id), person]))
  const selected = []

  const newEmployee = byId.get(String(payload.new_employee_id || ''))
  if (newEmployee) selected.push(newEmployee)

  for (const person of activeStaff) {
    if (person.role === 'superadmin') selected.push(person)
  }

  let recipients = dedupeRecipients(selected)

  if (eventType === 'enquiry_reassigned') {
    const previousId = String(payload.previous_employee_id || '')
    const newId = String(payload.new_employee_id || '')

    if (previousId && previousId !== newId) {
      recipients = recipients.filter((person) => String(person.id) !== previousId)
    }
  }

  return recipients
}

/**
 * Used only by the protected test route. It intentionally returns a single
 * primary administrator so a test can never become a bulk email to all staff.
 */
export async function resolvePrimaryRecipient(config, fetchImpl = fetch) {
  const staff = dedupeRecipients(await fetchActiveStaff(config, fetchImpl))

  return (
    staff.find((person) => person.role === 'superadmin') ||
    staff.find((person) => person.role === 'admin') ||
    null
  )
}

/**
 * Builds a deterministic provider idempotency key per event + recipient.
 * Sending one request per recipient is deliberate: staff addresses are not
 * exposed to each other, and a failure for one recipient cannot block others.
 */
export async function buildRecipientIdempotencyKey(eventKey, email) {
  const input = new TextEncoder().encode(`${String(eventKey)}:${normalizeEmail(email)}`)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input)
  const hash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')

  return `notify:${hash}`
}

export async function sendNotificationEmail(
  config,
  { to, subject, text, html, idempotencyKey, keyScope = 'staff' },
  fetchImpl = fetch
) {
  const isContactScope = keyScope === 'contact'
  const isScopeConfigured = isContactScope
    ? Boolean(config?.contactConfigured)
    : Boolean(config?.configured)

  if (!isScopeConfigured) {
    throw new NotificationConfigurationError(
      isContactScope
        ? 'Contact Us email provider is not configured. Set RESEND_CONTACT_API_KEY and EMAIL_FROM on the Cloudflare Worker.'
        : 'Email provider is not configured. Set RESEND_API_KEY and EMAIL_FROM on the Cloudflare Worker.'
    )
  }

  if (!to) {
    throw new NotificationConfigurationError('Notification recipient is missing.')
  }

  const activeProvider = isContactScope ? config.contactProvider : config.provider
  const activeResendKey = isContactScope ? config.resendContactApiKey : config.resendApiKey

  if (activeProvider === 'resend') {
    if (!activeResendKey) {
      throw new NotificationConfigurationError(
        isContactScope
          ? 'Contact Us email provider is not configured. Set RESEND_CONTACT_API_KEY and EMAIL_FROM on the Cloudflare Worker.'
          : 'Email provider is not configured. Set RESEND_API_KEY and EMAIL_FROM on the Cloudflare Worker.'
      )
    }

    const response = await fetchImpl(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${activeResendKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [to],
        subject,
        text,
        html
      })
    })

    if (!response.ok) {
      const detail = await readErrorMessage(response)
      let safeDetail = detail.replaceAll(String(to), maskEmail(to))
      if (activeResendKey) {
        safeDetail = safeDetail.replaceAll(activeResendKey, '[REDACTED]')
      }
      const errorMessage = `Email provider rejected the message (HTTP ${response.status}${safeDetail ? `: ${safeDetail}` : ''}).`

      // Specifically identify invalid/unroutable/sandbox recipient rejection from Resend:
      // Only classify as NotificationRecipientRejectedError when the response status is 422 or 400
      // AND the error detail explicitly identifies a recipient/delivery target failure:
      // - The `to` field specifically (e.g. `Invalid \`to\` field`, `field "to"`, `parameter 'to'`)
      // - Explicit recipient references (e.g. `invalid recipient`, `recipient email address`, `testing email address`, `recipient domain`, `mailbox`)
      // Unrelated 422/400 validation errors (e.g. "Failed to parse request", "Unable to validate payload", invalid `from`)
      // must NOT be matched and must remain standard errors so they are treated as genuine failures.
      const isSenderFailure = /(?:^|\W)(?:from(?:`|'|"|\s)|`from`|sender)(?:\W|$)/i.test(detail)
      const isRecipientFailure =
        !isSenderFailure &&
        (response.status === 422 || response.status === 400) &&
        /(?:(?:`|'|")to(?:`|'|")|field\s+["'`]?to["'`]?|parameter\s+["'`]?to["'`]?|\bto\s+field|\bto\s+address|\brecipient\b|\btesting email address\b|\brecipient domain\b|\bmailbox\b|\bmx record\b)/i.test(detail)

      if (isRecipientFailure) {
        throw new NotificationRecipientRejectedError(errorMessage, {
          statusCode: response.status,
          provider: 'resend',
          details: safeDetail
        })
      }
      throw new Error(errorMessage)
    }

    let messageId = null
    try {
      const body = await response.json()
      messageId = body?.id || null
    } catch {
      // A successful send does not require a JSON body.
    }

    return { provider: 'resend', messageId }
  }

  if (activeProvider === 'cloudflare') {
    await config.cloudflareBinding.send({
      from: config.emailFrom,
      to,
      subject,
      text,
      html
    })
    return { provider: 'cloudflare', messageId: null }
  }

  throw new NotificationConfigurationError('No supported email provider is configured.')
}

async function listPendingRows(config, fetchImpl) {
  const params = new URLSearchParams({
    select: 'id,event_key,event_type,enquiry_id,payload,attempts,status,delivered_to',
    status: 'in.(pending,failed)',
    attempts: `lt.${MAX_ATTEMPTS}`,
    order: 'created_at.asc',
    limit: String(config.batchLimit)
  })

  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/notification_outbox?${params.toString()}`,
    { method: 'GET', headers: serviceRoleHeaders(config) }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to read the notification outbox (HTTP ${response.status}).`
    )
  }

  const rows = await response.json()
  return Array.isArray(rows) ? rows : []
}

async function claimRow(config, fetchImpl, row, nowIso) {
  const params = new URLSearchParams({
    id: `eq.${row.id}`,
    status: 'in.(pending,failed)',
    attempts: `eq.${row.attempts ?? 0}`,
    select: 'id,event_key,event_type,enquiry_id,payload,attempts,status,delivered_to'
  })

  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/notification_outbox?${params.toString()}`,
    {
      method: 'PATCH',
      headers: serviceRoleHeaders(config, { Prefer: 'return=representation' }),
      body: JSON.stringify({
        status: 'processing',
        attempts: Number(row.attempts || 0) + 1,
        processing_started_at: nowIso
      })
    }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to claim notification ${row.id} (HTTP ${response.status}).`
    )
  }

  const claimed = await response.json()
  return Array.isArray(claimed) && claimed.length > 0 ? claimed[0] : null
}

async function updateRow(config, fetchImpl, rowId, patch) {
  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/notification_outbox?id=eq.${encodeURIComponent(rowId)}`,
    {
      method: 'PATCH',
      headers: serviceRoleHeaders(config),
      body: JSON.stringify(patch)
    }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to update notification ${rowId} (HTTP ${response.status}).`
    )
  }
}

async function resetStaleProcessing(config, fetchImpl, now) {
  const cutoff = new Date(now.getTime() - 10 * 60 * 1000).toISOString()
  const params = new URLSearchParams({
    status: 'eq.processing',
    processing_started_at: `lt.${cutoff}`
  })

  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/notification_outbox?${params.toString()}`,
    {
      method: 'PATCH',
      headers: serviceRoleHeaders(config),
      body: JSON.stringify({ status: 'pending' })
    }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to recover stale notifications (HTTP ${response.status}).`
    )
  }
}

async function expireOldPending(config, fetchImpl, now) {
  const cutoff = new Date(now.getTime() - config.maxAgeHours * 60 * 60 * 1000).toISOString()
  const params = new URLSearchParams({
    status: 'in.(pending,failed)',
    created_at: `lt.${cutoff}`
  })

  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/notification_outbox?${params.toString()}`,
    {
      method: 'PATCH',
      headers: serviceRoleHeaders(config),
      body: JSON.stringify({
        status: 'skipped',
        last_error: 'Expired before delivery could be completed.',
        processed_at: now.toISOString()
      })
    }
  )

  if (!response.ok) {
    throw new NotificationConfigurationError(
      `Unable to expire stale notifications (HTTP ${response.status}).`
    )
  }
}

export async function processNotificationOutbox(env = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const logger = deps.logger || console
  const now =
    deps.now instanceof Date
      ? deps.now
      : typeof deps.now === 'function'
        ? deps.now()
        : new Date()
  const config = getNotificationConfig(env)
  const summary = {
    configured: config.configured,
    processed: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    emailsSent: 0,
    emailsFailed: 0
  }

  if (!config.configured) {
    logger.warn?.(
      '[email-notifications] Provider not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY and EMAIL_FROM on the Cloudflare Worker. Outbox rows remain pending.'
    )
    return summary
  }

  // One staff lookup per run keeps recipient resolution consistent and avoids
  // a database round-trip for every event. Rows stay pending if this fails.
  let staff = []
  try {
    staff = await fetchActiveStaff(config, fetchImpl)
  } catch (error) {
    logger.error?.('[email-notifications] Active staff lookup failed:', error?.message || error)
    return summary
  }

  try {
    await resetStaleProcessing(config, fetchImpl, now)
    await expireOldPending(config, fetchImpl, now)
  } catch (error) {
    logger.warn?.('[email-notifications] Maintenance step failed:', error?.message || error)
  }

  let rows = []
  try {
    rows = await listPendingRows(config, fetchImpl)
  } catch (error) {
    logger.error?.('[email-notifications] Outbox read failed:', error?.message || error)
    return summary
  }

  for (const row of rows) {
    let claimed = null
    try {
      claimed = await claimRow(config, fetchImpl, row, now.toISOString())
    } catch (error) {
      logger.warn?.('[email-notifications] Claim failed:', error?.message || error)
      continue
    }

    if (!claimed) continue

    summary.processed += 1

    let email
    try {
      email = buildNotificationEmailForRow(claimed, config.appBaseUrl)
    } catch (error) {
      summary.failed += 1
      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'failed',
          last_error: String(error?.message || 'Unable to build notification email.').slice(0, 1000),
          processed_at: now.toISOString()
        })
      } catch {
        // The row remains claimed for a later cleanup/retry.
      }
      continue
    }

    let recipients = []
    try {
      recipients = selectNotificationRecipients({
        eventType: claimed.event_type,
        payload: claimed.payload || {},
        staff
      })
    } catch (error) {
      summary.failed += 1
      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'failed',
          last_error: String(error?.message || 'Unable to resolve notification recipients.').slice(0, 1000),
          processed_at: now.toISOString()
        })
      } catch {
        // The row remains claimed for a later cleanup/retry.
      }
      continue
    }

    const delivered = new Set(
      (Array.isArray(claimed.delivered_to) ? claimed.delivered_to : [])
        .map(normalizeEmail)
        .filter(isValidEmail)
    )
    const pendingRecipients = recipients.filter((person) => !delivered.has(person.email))

    if (recipients.length === 0) {
      summary.skipped += 1
      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'skipped',
          last_error: 'No active staff recipient with a valid registered email address.',
          processed_at: now.toISOString()
        })
      } catch {
        // The row remains claimed for a later cleanup/retry.
      }
      logger.warn?.('[email-notifications] Notification skipped: no valid active recipients.', {
        eventType: claimed.event_type,
        eventKey: claimed.event_key
      })
      continue
    }

    if (pendingRecipients.length === 0) {
      summary.sent += 1
      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'sent',
          last_error: null,
          processed_at: now.toISOString(),
          delivered_to: [...delivered]
        })
      } catch (error) {
        logger.warn?.('[email-notifications] Final status update failed:', error?.message || error)
      }
      continue
    }

    const failureMessages = []

    for (const recipient of pendingRecipients) {
      try {
        const result = await sendNotificationEmail(
          config,
          {
            to: recipient.email,
            subject: email.subject,
            text: email.text,
            html: email.html,
            idempotencyKey: await buildRecipientIdempotencyKey(claimed.event_key, recipient.email),
            keyScope: 'staff'
          },
          fetchImpl
        )

        delivered.add(recipient.email)
        summary.emailsSent += 1

        // Checkpoint each successful recipient so a retry never re-sends them.
        try {
          await updateRow(config, fetchImpl, claimed.id, { delivered_to: [...delivered] })
        } catch (error) {
          logger.warn?.('[email-notifications] Delivered checkpoint failed:', error?.message || error)
        }

        logger.info?.('[email-notifications] Notification sent.', {
          eventType: claimed.event_type,
          eventKey: claimed.event_key,
          provider: result.provider,
          recipient: maskEmail(recipient.email)
        })
      } catch (error) {
        summary.emailsFailed += 1
        const safeMessage = String(error?.message || 'Email delivery failed.')
          .replaceAll(String(recipient.email), maskEmail(recipient.email))
          .slice(0, 500)

        failureMessages.push(`${maskEmail(recipient.email)}: ${safeMessage}`)
        logger.error?.('[email-notifications] Notification delivery failed.', {
          eventType: claimed.event_type,
          eventKey: claimed.event_key,
          recipient: maskEmail(recipient.email),
          error: safeMessage
        })
      }
    }

    if (failureMessages.length === 0) {
      summary.sent += 1
      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'sent',
          last_error: null,
          processed_at: now.toISOString(),
          delivered_to: [...delivered]
        })
      } catch (error) {
        logger.warn?.('[email-notifications] Final status update failed:', error?.message || error)
      }
    } else {
      summary.failed += 1
      const lastError =
        `Delivery failed for ${failureMessages.length} of ${recipients.length} recipients. ` +
        failureMessages.join(' | ')

      try {
        await updateRow(config, fetchImpl, claimed.id, {
          status: 'failed',
          last_error: lastError.slice(0, 1000),
          processed_at: now.toISOString(),
          delivered_to: [...delivered]
        })
      } catch {
        // The row remains claimed for a later cleanup/retry.
      }
    }
  }

  return summary
}

export async function sendTestNotification(env = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const config = getNotificationConfig(env)

  if (!config.configured) {
    throw new NotificationConfigurationError(
      'Email provider is not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY and EMAIL_FROM on the Cloudflare Worker.'
    )
  }

  const recipient = await resolvePrimaryRecipient(config, fetchImpl)
  if (!recipient) {
    throw new NotificationConfigurationError(
      'No active superadmin or admin email is registered in admin_users.'
    )
  }

  const now =
    deps.now instanceof Date
      ? deps.now
      : typeof deps.now === 'function'
        ? deps.now()
        : new Date()
  const subject = '[ARS Computers] Email notification test'
  const text = [
    'This is a safe test notification from the ARS Computers Admin Portal.',
    '',
    `Sent at: ${formatIstDateTime(now.toISOString())}`,
    `Recipient role: ${recipient.role}`,
    'Recipients: primary administrator only (this test never emails all staff)',
    '',
    'If you received this email, the Cloudflare Worker notification pipeline is configured correctly.'
  ].join('\n')

  const html = emailShell({
    heading: 'Email notification test',
    intro: 'This is a safe test notification from the ARS Computers Admin Portal.',
    details: [
      { label: 'Sent at', value: formatIstDateTime(now.toISOString()) },
      { label: 'Recipient role', value: recipient.role },
      { label: 'Recipients', value: 'Primary administrator only (never all staff)' }
    ],
    message: '',
    actionUrl: `${config.appBaseUrl}/admin/dashboard`,
    actionLabel: 'Open Admin Dashboard',
    footer: 'No customer or business record was created or modified by this test.'
  })

  const result = await sendNotificationEmail(
    config,
    {
      to: recipient.email,
      subject,
      text,
      html,
      idempotencyKey: `notification-test:${now.toISOString()}`
    },
    fetchImpl
  )

  return {
    success: true,
    provider: result.provider,
    recipient: maskEmail(recipient.email),
    sentAt: now.toISOString()
  }
}

/**
 * Immediately sends an email notification to the official Contact Us inbox
 * (arscomputer.ukdrdr@gmail.com) after a Contact Us enquiry has been persisted
 * in Supabase. Reads the authoritative enquiry record from Supabase via the
 * service role, checks outbox delivered_to for idempotency, and sends via
 * Resend with a deterministic Idempotency-Key so retries or concurrent cron
 * runs never trigger duplicate emails or lose the saved enquiry.
 */
function isLocalHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

export function validateContactNotifyOrigin(request, appBaseUrl = DEFAULT_APP_BASE_URL) {
  const fetchSite = String(request.headers.get('sec-fetch-site') || '').trim().toLowerCase()
  if (fetchSite === 'cross-site') {
    return false
  }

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

  try {
    allowedOrigins.add(new URL(appBaseUrl || DEFAULT_APP_BASE_URL).origin)
  } catch {
    // Ignore malformed optional appBaseUrl; defaults remain enforced.
  }

  const isAllowedOriginUrl = (candidateOrigin) => {
    try {
      const parsed = new URL(candidateOrigin)
      if (allowedOrigins.has(parsed.origin)) return true
      if (isLocalHostname(requestUrl.hostname) && isLocalHostname(parsed.hostname)) {
        return true
      }
      return false
    } catch {
      return false
    }
  }

  const originHeader = request.headers.get('origin')
  if (originHeader !== null) {
    const trimmedOrigin = originHeader.trim()
    if (!trimmedOrigin || trimmedOrigin === 'null') return false
    return isAllowedOriginUrl(trimmedOrigin)
  }

  const refererHeader = request.headers.get('referer')
  if (refererHeader !== null) {
    const trimmedReferer = refererHeader.trim()
    if (!trimmedReferer) return false
    return isAllowedOriginUrl(trimmedReferer)
  }

  return true
}

async function hashContactClientIp(clientIp) {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`ars-contact:${clientIp}`)
  )
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

async function checkContactNotifySharedRateLimit(config, clientIp, fetchImpl = fetch) {
  if (!config?.supabaseUrl || !config?.serviceRoleKey) {
    return { ok: false, allowed: false, retryAfterSeconds: 60 }
  }

  try {
    const ipHash = await hashContactClientIp(clientIp)
    const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/rpc/check_worker_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: config.serviceRoleKey,
        Authorization: `Bearer ${config.serviceRoleKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        p_scope: 'contact_notify',
        p_ip_hash: ipHash,
        p_window_seconds: Math.floor(CONTACT_NOTIFY_RATE_WINDOW_MS / 1000),
        p_max_requests: CONTACT_NOTIFY_RATE_MAX_REQUESTS,
        p_increment: true
      })
    })
    if (!response.ok) {
      return { ok: false, allowed: false, retryAfterSeconds: 60 }
    }
    const data = await response.json()
    if (!data || typeof data !== 'object') {
      return { ok: false, allowed: false, retryAfterSeconds: 60 }
    }
    return {
      ok: true,
      allowed: data.allowed === true,
      retryAfterSeconds: Number(data.retry_after_seconds || 60)
    }
  } catch {
    return { ok: false, allowed: false, retryAfterSeconds: 60 }
  }
}

function sanitizeInlineText(value) {
  let out = ''
  for (const ch of String(value ?? '')) {
    const code = ch.charCodeAt(0)
    out += code < 0x20 || code === 0x7f ? ' ' : ch
  }
  return out.trim()
}

function sanitizeMultilineMessage(value) {
  const normalized = String(value ?? '').replace(/\r\n?/g, '\n')
  let out = ''
  for (const ch of normalized) {
    const code = ch.charCodeAt(0)
    if (ch === '\n' || (code >= 0x20 && code !== 0x7f)) {
      out += ch
    }
  }
  return out.trim()
}

export function validateContactUsPayload(body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { valid: false, status: 400, error: 'Invalid request body.' }
  }

  const honeypot = String(body.website_hp ?? body.websiteHp ?? '').trim()
  if (honeypot) {
    return { valid: true, honeypot: true }
  }

  const enquiryType = String(body.enquiry_type ?? body.enquiryType ?? '').trim().toLowerCase()
  if (enquiryType && enquiryType !== 'general') {
    return {
      valid: false,
      status: 400,
      error: 'Service requests and CRM enquiries are not handled via Contact Us.'
    }
  }

  const name = sanitizeInlineText(body.name).slice(0, 120)
  if (name.length < 2) {
    return {
      valid: false,
      status: 400,
      error: 'Please enter a valid name (at least 2 characters).'
    }
  }

  const phone = sanitizeInlineText(body.phone ?? body.contact_info ?? body.contactInfo).slice(0, 40)
  if (phone) {
    const digits = phone.replaceAll(/[^0-9]/g, '')
    if (!CONTACT_PHONE_PATTERN.test(phone) || digits.length < 10 || digits.length > 15) {
      return {
        valid: false,
        status: 400,
        error: 'Please provide a valid phone number (e.g. +91 9876543210).'
      }
    }
  }

  const rawEmail = sanitizeInlineText(body.email)
  const email = rawEmail ? normalizeEmail(rawEmail) : ''
  if (email && !isValidEmail(email)) {
    return {
      valid: false,
      status: 400,
      error: 'Please provide a valid email address (e.g. name@domain.com) or leave it blank.'
    }
  }

  if (!phone && !email) {
    return {
      valid: false,
      status: 400,
      error: 'Please provide at least a mobile number or an email address.'
    }
  }

  const rawCategory = sanitizeInlineText(
    body.category_interest ?? body.categoryInterest ?? 'general'
  ).toLowerCase()
  const categorySlug = rawCategory || 'general'
  if (categorySlug.startsWith('service:') || !CONTACT_US_CATEGORY_SLUGS.has(categorySlug)) {
    return {
      valid: false,
      status: 400,
      error: 'Please select a valid Contact Us inquiry category.'
    }
  }

  const message = sanitizeMultilineMessage(body.message).slice(0, 2000)
  if (isServiceRequestEnquiry({ enquiryType: 'general', categoryInterest: categorySlug, message })) {
    return {
      valid: false,
      status: 400,
      error: 'Please submit Service & Repair requests through the dedicated Raise Service Request page.'
    }
  }

  if (message.length < 5) {
    return {
      valid: false,
      status: 400,
      error: 'Please provide brief details of your requirement (at least 5 characters).'
    }
  }

  const clientSubmissionId = String(
    body.client_submission_id ?? body.clientSubmissionId ?? ''
  )
    .replace(/[^a-zA-Z0-9._:-]/g, '')
    .slice(0, 128)

  return {
    valid: true,
    honeypot: false,
    data: {
      name,
      phone,
      email,
      categorySlug,
      message,
      clientSubmissionId
    }
  }
}

export function buildContactUsEmail({
  name,
  phone = '',
  email = '',
  categoryInterest = 'general',
  message,
  submittedAtIso
}) {
  const safeName = sanitizeHeaderText(name) || 'Customer'
  const categoryLabel = formatEnquiryCategoryLabel(categoryInterest)
  const submittedAt = formatIstDateTime(submittedAtIso)
  const subject = sanitizeHeaderText(`[ARS Computers] Contact Us inquiry — ${categoryLabel}`)

  const text = [
    'A customer submitted an inquiry from the website Contact Us form.',
    '',
    'Source: Website Contact Us (Email-only — not recorded in Admin Enquiries)',
    `Customer name: ${safeName}`,
    `Phone number: ${phone || 'Not provided'}`,
    `Email address: ${email || 'Not provided'}`,
    `Enquiry subject / category: ${categoryLabel}`,
    `Submitted: ${submittedAt}`,
    '',
    'Customer message / details:',
    String(message || 'No message provided.')
  ].join('\n')

  const html = emailShell({
    heading: 'New Contact Us inquiry',
    intro: 'A customer submitted a direct inquiry via the ARS Computers website Contact Us form.',
    details: [
      { label: 'Channel', value: 'Website Contact Us (Email-only)' },
      { label: 'Customer name', value: safeName },
      { label: 'Phone number', value: phone || 'Not provided' },
      { label: 'Email address', value: email || 'Not provided' },
      { label: 'Subject / category', value: categoryLabel },
      { label: 'Submitted', value: submittedAt }
    ],
    message: String(message || 'No message provided.'),
    actionUrl: '',
    actionLabel: '',
    footer:
      'Sent exclusively to the official Contact Us inbox. No CRM or Admin Enquiries record was created.'
  })

  return { subject, text, html }
}

async function buildContactSubmissionKey({
  recipientEmail,
  name,
  phone,
  email,
  categorySlug,
  message,
  clientSubmissionId,
  nowMs
}) {
  const bucketToken = `bucket:${Math.floor(nowMs / 300_000)}`
  const scopeToken = clientSubmissionId
    ? `${bucketToken}:id:${clientSubmissionId}`
    : bucketToken
  const rawMaterial = [
    scopeToken,
    normalizeEmail(recipientEmail),
    name.toLowerCase(),
    phone,
    email,
    categorySlug,
    message
  ].join('\n')
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(rawMaterial)
  )
  const hash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
  return `contact:${hash}`
}

function getRecentContactSubmission(dedupKey, nowMs) {
  const entry = recentContactSubmissions.get(dedupKey)
  if (!entry) return null
  if (nowMs - entry.sentAtMs >= CONTACT_RECENT_DEDUP_TTL_MS) {
    recentContactSubmissions.delete(dedupKey)
    return null
  }
  return entry
}

function recordRecentContactSubmission(dedupKey, value, nowMs) {
  if (recentContactSubmissions.size >= CONTACT_RECENT_DEDUP_MAX_KEYS) {
    for (const [key, entry] of recentContactSubmissions.entries()) {
      if (nowMs - entry.sentAtMs >= CONTACT_RECENT_DEDUP_TTL_MS) {
        recentContactSubmissions.delete(key)
      }
    }
    if (recentContactSubmissions.size >= CONTACT_RECENT_DEDUP_MAX_KEYS) {
      const oldestKey = recentContactSubmissions.keys().next().value
      if (oldestKey !== undefined) recentContactSubmissions.delete(oldestKey)
    }
  }
  recentContactSubmissions.set(dedupKey, { ...value, sentAtMs: nowMs })
}

function isTransientResendFailure(error) {
  if (error instanceof NotificationConfigurationError || error instanceof NotificationRecipientRejectedError) {
    return false
  }
  const msg = String(error?.message || '')
  if (/HTTP (400|401|403|404|422)\b/i.test(msg)) {
    return false
  }
  return true
}

async function executeContactUsNotification({
  submission,
  submissionKey,
  config,
  recipientEmail,
  fetchImpl,
  logger,
  now
}) {
  const email = buildContactUsEmail({
    name: submission.name,
    phone: submission.phone,
    email: submission.email,
    categoryInterest: submission.categorySlug,
    message: submission.message,
    submittedAtIso: now.toISOString()
  })

  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await sendNotificationEmail(
        config,
        {
          to: recipientEmail,
          subject: email.subject,
          text: email.text,
          html: email.html,
          idempotencyKey: submissionKey,
          keyScope: 'contact'
        },
        fetchImpl
      )

      recordRecentContactSubmission(
        submissionKey,
        {
          provider: result.provider,
          messageId: result.messageId || null
        },
        now.getTime()
      )

      logger.info?.('[email-notifications] Contact Us email sent.', {
        submissionKey,
        provider: result.provider,
        recipient: maskEmail(recipientEmail)
      })

      return {
        status: 200,
        body: {
          success: true,
          provider: result.provider,
          messageId: result.messageId || null,
          recipient: maskEmail(recipientEmail)
        }
      }
    } catch (error) {
      lastError = error
      if (attempt === 0 && isTransientResendFailure(error)) {
        continue
      }
      break
    }
  }

  const safeError = String(lastError?.message || 'Email delivery failed.')
    .replaceAll(recipientEmail, maskEmail(recipientEmail))
    .slice(0, 500)

  logger.error?.('[email-notifications] Contact Us email failed:', {
    submissionKey,
    recipient: maskEmail(recipientEmail),
    error: safeError
  })

  return {
    status: 502,
    body: {
      success: false,
      error: 'Unable to send your message right now. Please try calling us directly or try again shortly.'
    }
  }
}

export async function notifyContactUsEnquiry(env = {}, payload = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const logger = deps.logger || console
  const now =
    deps.now instanceof Date
      ? deps.now
      : typeof deps.now === 'function'
        ? deps.now()
        : new Date()

  const validated = validateContactUsPayload(payload)
  if (!validated.valid) {
    return { status: validated.status, body: { success: false, error: validated.error } }
  }
  if (validated.honeypot) {
    return { status: 200, body: { success: true } }
  }

  const config = getNotificationConfig(env)
  const recipientEmail = OFFICIAL_CONTACT_NOTIFICATION_EMAIL

  if (!config.contactConfigured || !isValidEmail(recipientEmail)) {
    logger.warn?.(
      '[email-notifications] Contact Us notification skipped: RESEND_CONTACT_API_KEY or EMAIL_FROM is not configured.'
    )
    return {
      status: 503,
      body: { success: false, error: 'Contact Us email service is temporarily unavailable. Please call us directly.' }
    }
  }

  const submissionKey = await buildContactSubmissionKey({
    recipientEmail,
    name: validated.data.name,
    phone: validated.data.phone,
    email: validated.data.email,
    categorySlug: validated.data.categorySlug,
    message: validated.data.message,
    clientSubmissionId: validated.data.clientSubmissionId,
    nowMs: now.getTime()
  })

  const cached = getRecentContactSubmission(submissionKey, now.getTime())
  if (cached) {
    return {
      status: 200,
      body: {
        success: true,
        alreadySent: true,
        provider: cached.provider,
        messageId: cached.messageId || null,
        recipient: maskEmail(recipientEmail)
      }
    }
  }

  // Coalesce concurrent identical requests within the same isolate so duplicate
  // button clicks or overlapping retries never emit parallel Resend calls.
  const existingFlight = inFlightContactNotifications.get(submissionKey)
  if (existingFlight) {
    return existingFlight
  }

  const flight = executeContactUsNotification({
    submission: validated.data,
    submissionKey,
    config,
    recipientEmail,
    fetchImpl,
    logger,
    now
  }).finally(() => {
    inFlightContactNotifications.delete(submissionKey)
  })

  inFlightContactNotifications.set(submissionKey, flight)
  return flight
}

export async function handleContactNotifyRequest(request, env = {}, deps = {}) {
  if (request.method !== 'POST') {
    return {
      status: 405,
      headers: { Allow: 'POST' },
      body: { success: false, error: 'Method not allowed.' }
    }
  }

  const config = getNotificationConfig(env)
  if (!validateContactNotifyOrigin(request, config.appBaseUrl)) {
    return {
      status: 403,
      body: { success: false, error: 'Forbidden origin.' }
    }
  }

  const now =
    deps.now instanceof Date
      ? deps.now
      : typeof deps.now === 'function'
        ? deps.now()
        : new Date()
  const clientIp = request.headers.get('cf-connecting-ip') || 'unknown'
  const rateCheck =
    typeof deps.checkRateLimit === 'function'
      ? await deps.checkRateLimit(clientIp, now.getTime())
      : await checkContactNotifySharedRateLimit(config, clientIp, deps.fetchImpl || fetch)
  if (rateCheck.ok === false) {
    return {
      status: 503,
      headers: { 'Retry-After': '60' },
      body: { success: false, error: 'Notification service temporarily unavailable. Please try again shortly.' }
    }
  }
  if (!rateCheck.allowed) {
    return {
      status: 429,
      headers: { 'Retry-After': String(rateCheck.retryAfterSeconds || 60) },
      body: { success: false, error: 'Too many notification requests. Please try again shortly.' }
    }
  }

  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const contentLength = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(contentLength) && contentLength > CONTACT_NOTIFY_MAX_BODY_BYTES) {
      return { status: 413, body: { success: false, error: 'Payload too large.' } }
    }
  }

  let rawBody = ''
  try {
    if (request.body && typeof request.body.getReader === 'function') {
      const reader = request.body.getReader()
      const decoder = new TextDecoder()
      let totalBytes = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > CONTACT_NOTIFY_MAX_BODY_BYTES) {
          try { await reader.cancel() } catch {}
          return { status: 413, body: { success: false, error: 'Payload too large.' } }
        }
        rawBody += decoder.decode(value, { stream: true })
      }
      rawBody += decoder.decode()
    } else {
      rawBody = await request.text()
    }
  } catch {
    return { status: 400, body: { success: false, error: 'Invalid request body.' } }
  }

  if (new TextEncoder().encode(rawBody).length > CONTACT_NOTIFY_MAX_BODY_BYTES) {
    return { status: 413, body: { success: false, error: 'Payload too large.' } }
  }

  let body
  try {
    body = rawBody ? JSON.parse(rawBody) : {}
  } catch {
    return { status: 400, body: { success: false, error: 'Invalid JSON payload.' } }
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, body: { success: false, error: 'Invalid request body.' } }
  }

  return notifyContactUsEnquiry(env, body, deps)
}

export function resetContactNotifyRateLimit() {
  contactNotifyRateLimits.clear()
  recentContactSubmissions.clear()
}

export const notificationInternals = {
  MAX_ATTEMPTS,
  DEFAULT_BATCH_LIMIT,
  DEFAULT_MAX_AGE_HOURS,
  CONTACT_NOTIFY_MAX_BODY_BYTES,
  CONTACT_NOTIFY_RATE_WINDOW_MS,
  CONTACT_NOTIFY_RATE_MAX_REQUESTS,
  OFFICIAL_CONTACT_NOTIFICATION_EMAIL
}
