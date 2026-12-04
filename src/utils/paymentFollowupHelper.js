/**
 * ============================================================================
 * ARS Computers — Payment Follow-up & Promise History Helpers
 * ============================================================================
 * Centralizes role gates, Asia/Kolkata (IST) calendar comparisons, outstanding
 * balance calculation (strictly from actual recorded payments), and append-only
 * promise/follow-up timeline summaries.
 * ============================================================================
 */

export const PAYMENT_FOLLOWUP_ALLOWED_ROLES = ['superadmin', 'admin', 'hr', 'account', 'accountant']

export const PAYMENT_FOLLOWUP_ENTRY_KIND_LABELS = {
  initial_promise: 'Initial Promise',
  followup_call: 'Follow-up Call',
  promise_extension: 'Promise Extension',
  payment_reminder: 'Payment Reminder',
  dispute_or_hold: 'Billing Hold / Query'
}

export const CUSTOMER_RESPONSE_PRESETS = [
  'Promised full payment by date',
  'Promised partial installment',
  'Requested date extension',
  'Will pay via UPI / Bank Transfer',
  'Customer did not answer call',
  'Phone switched off / Not reachable',
  'Requested callback later'
]

/**
 * Check whether an administrative user role can view follow-up reminders,
 * full promise history, and create new follow-ups/extensions.
 *
 * Strictly permits: superadmin, admin, hr, account.
 * Strictly denies: technical, engineer, inventory_staff.
 */
export function canAccessPaymentFollowups(role) {
  const normalized = String(role || '').trim().toLowerCase()
  return PAYMENT_FOLLOWUP_ALLOWED_ROLES.includes(normalized)
}

/**
 * Resolve any Date, ISO timestamp, or YYYY-MM-DD string into a canonical
 * Asia/Kolkata calendar date string (YYYY-MM-DD).
 */
export function getIstDateString(value = new Date()) {
  if (!value) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed
    }
  }

  const parsed = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(parsed.getTime())) return null

  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(parsed)
}

/**
 * Format a YYYY-MM-DD calendar date into a compact human-readable label (e.g. "04 Dec 2026")
 * without local timezone drift.
 */
export function formatIstCalendarDate(dateStr) {
  const normalized = getIstDateString(dateStr)
  if (!normalized) return '—'

  const [y, m, d] = normalized.split('-').map(Number)
  if (!y || !m || !d) return normalized

  const utcDate = new Date(Date.UTC(y, m - 1, d))
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  }).format(utcDate)
}

/**
 * Compute outstanding balance strictly from actual received payments.
 * Promised amounts are NEVER deducted from outstanding balance.
 */
export function calculateOutstandingBalance(order) {
  if (!order) return 0
  if (order.total_amount == null || order.paid_amount == null) return 0
  const total = Number(order.total_amount)
  const paid = Number(order.paid_amount)
  if (Number.isNaN(total) || Number.isNaN(paid)) return 0
  return Math.max(0, Number((total - paid).toFixed(2)))
}

/**
 * Derive active reminder flags and promise summary for an order in Asia/Kolkata.
 * Supports completed orders with outstanding balances; automatically suppresses
 * active red-dot / overdue alerts for cancelled, binned, removed, or paid orders.
 */
export function computePaymentFollowupSummary(order, followupsOverride = null, referenceNow = new Date()) {
  const istToday = getIstDateString(referenceNow)
  const outstanding = calculateOutstandingBalance(order)
  const isSuppressedOrder =
    !order ||
    order.status === 'cancelled' ||
    Boolean(order.is_in_bin) ||
    Boolean(order.is_removed) ||
    outstanding <= 0

  const rawFollowups = Array.isArray(followupsOverride)
    ? followupsOverride
    : Array.isArray(order?.order_payment_followups)
      ? order.order_payment_followups
      : null

  // When full followups array is loaded locally (e.g. after logging or in demo mode),
  // compute exact deterministic summary from the array.
  if (rawFollowups && rawFollowups.length > 0) {
    const sorted = [...rawFollowups].sort((a, b) => {
      const seqDiff = (Number(a.sequence_no) || 0) - (Number(b.sequence_no) || 0)
      if (seqDiff !== 0) return seqDiff
      return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
    })

    const latestFollowup = sorted[sorted.length - 1]
    const promises = sorted.filter((f) => Boolean(getIstDateString(f.promised_date)))
    const latestPromise = promises.length > 0 ? promises[promises.length - 1] : null

    const latestPromisedDate = getIstDateString(latestPromise?.promised_date)
    const nextFollowupDate = getIstDateString(latestFollowup?.next_followup_date)

    const isFollowupDueToday =
      !isSuppressedOrder &&
      Boolean(
        (nextFollowupDate && nextFollowupDate <= istToday) ||
          (latestPromisedDate && latestPromisedDate === istToday)
      )

    const isPromiseOverdue =
      !isSuppressedOrder &&
      Boolean(latestPromisedDate && latestPromisedDate < istToday)

    return {
      ist_today: istToday,
      outstanding_balance: outstanding,
      is_eligible: !isSuppressedOrder,
      followup_count: sorted.length,
      promise_count: promises.length,
      extension_count: sorted.filter((f) => Boolean(f.is_extension)).length,
      latest_promised_amount:
        latestPromise?.promised_amount != null ? Number(latestPromise.promised_amount) : null,
      latest_promised_date: latestPromisedDate,
      next_followup_date: nextFollowupDate,
      last_followup_at: latestFollowup?.created_at || null,
      last_followup_by_name: latestFollowup?.created_by_name || null,
      last_followup_by_role: latestFollowup?.created_by_role || null,
      last_entry_kind: latestFollowup?.entry_kind || null,
      last_customer_response: latestFollowup?.customer_response || null,
      is_followup_due_today: isFollowupDueToday,
      is_promise_overdue: isPromiseOverdue
    }
  }

  // Fallback to server-computed summary from get_admin_orders while re-evaluating
  // live IST today & outstanding balance dynamically.
  const serverSummary = order?.payment_followup_summary
  if (serverSummary && typeof serverSummary === 'object') {
    const latestPromisedDate = getIstDateString(serverSummary.latest_promised_date)
    const nextFollowupDate = getIstDateString(serverSummary.next_followup_date)

    const isFollowupDueToday =
      !isSuppressedOrder &&
      Boolean(
        (nextFollowupDate && nextFollowupDate <= istToday) ||
          (latestPromisedDate && latestPromisedDate === istToday)
      )

    const isPromiseOverdue =
      !isSuppressedOrder &&
      Boolean(latestPromisedDate && latestPromisedDate < istToday)

    return {
      ...serverSummary,
      ist_today: istToday,
      outstanding_balance: outstanding,
      is_eligible: !isSuppressedOrder,
      latest_promised_date: latestPromisedDate,
      next_followup_date: nextFollowupDate,
      is_followup_due_today: isFollowupDueToday,
      is_promise_overdue: isPromiseOverdue
    }
  }

  return {
    ist_today: istToday,
    outstanding_balance: outstanding,
    is_eligible: !isSuppressedOrder,
    followup_count: 0,
    promise_count: 0,
    extension_count: 0,
    latest_promised_amount: null,
    latest_promised_date: null,
    next_followup_date: null,
    last_followup_at: null,
    last_followup_by_name: null,
    last_followup_by_role: null,
    last_entry_kind: null,
    last_customer_response: null,
    is_followup_due_today: false,
    is_promise_overdue: false
  }
}
