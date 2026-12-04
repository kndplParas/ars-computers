/**
 * ============================================================================
 * ARS Computers — Payment Follow-up & Promise History Helpers
 * ============================================================================
 * Centralizes strict 7-role RBAC gates, Asia/Kolkata (IST) calendar comparisons,
 * outstanding balance calculation (strictly from actual recorded payments),
 * and per-promise installment fulfillment window evaluation.
 * ============================================================================
 */

export const PAYMENT_FOLLOWUP_ALLOWED_ROLES = ['superadmin', 'admin', 'hr', 'account']

export const PAYMENT_FOLLOWUP_VIEW_ROLES = PAYMENT_FOLLOWUP_ALLOWED_ROLES

export const PAYMENT_FOLLOWUP_CREATE_ROLES = PAYMENT_FOLLOWUP_ALLOWED_ROLES

export const PAYMENT_FOLLOWUP_ENTRY_KIND_LABELS = {
  initial_promise: 'Initial Promise',
  followup_call: 'Follow-up Call',
  promise_extension: 'Promise Extension',
  payment_reminder: 'Payment Reminder',
  dispute_or_hold: 'Billing Hold / Query'
}

export const PROMISE_STATUS_LABELS = {
  fulfilled: 'Fulfilled',
  fulfilled_late: 'Fulfilled Late',
  overdue: 'Overdue',
  due_today: 'Due Today',
  pending: 'Upcoming',
  missed: 'Missed',
  extended: 'Extended',
  closed_unfulfilled: 'Closed Unfulfilled'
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
 * View capability: strictly superadmin, admin, hr, and canonical account role.
 * Technical, engineer, and inventory_staff have NO access.
 */
export function canViewPaymentFollowups(role) {
  const normalized = String(role || '').trim().toLowerCase()
  return PAYMENT_FOLLOWUP_VIEW_ROLES.includes(normalized)
}

/**
 * Create/schedule capability: strictly superadmin, admin, hr, and canonical account role.
 */
export function canCreatePaymentFollowups(role) {
  const normalized = String(role || '').trim().toLowerCase()
  return PAYMENT_FOLLOWUP_CREATE_ROLES.includes(normalized)
}

export function canAccessPaymentFollowups(role) {
  return canViewPaymentFollowups(role)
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
 * Compute integer calendar day difference (targetDate - referenceIstToday)
 * strictly in Asia/Kolkata calendar days. Negative => past due, 0 => today, positive => days ahead.
 */
export function getIstDaysDifference(targetDateStr, referenceNow = new Date()) {
  const target = getIstDateString(targetDateStr)
  const today = getIstDateString(referenceNow)
  if (!target || !today) return null

  const [ty, tm, td] = target.split('-').map(Number)
  const [cy, cm, cd] = today.split('-').map(Number)
  if (!ty || !tm || !td || !cy || !cm || !cd) return null

  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(cy, cm - 1, cd)) / 86400000)
}

/**
 * Build a clean, concise Orders-list status pill descriptor (no ON/OFF toggle needed).
 */
export function getFollowupListPillInfo(summary, referenceNow = new Date()) {
  if (!summary || !summary.is_eligible) return null

  if (summary.is_promise_overdue && summary.latest_promised_date) {
    const diff = getIstDaysDifference(summary.latest_promised_date, referenceNow)
    const daysAgo = diff != null && diff < 0 ? Math.abs(diff) : 1
    const dateLabel = formatIstCalendarDate(summary.latest_promised_date)
    return {
      variant: 'overdue',
      dotColor: '#dc2626',
      bg: '#fee2e2',
      color: '#991b1b',
      border: '1px solid #fca5a5',
      text: `Overdue (${daysAgo}d ago) • ${dateLabel}`
    }
  }

  if (summary.is_followup_due_today) {
    const promisedLabel = summary.latest_promised_date
      ? ` • Due ${formatIstCalendarDate(summary.latest_promised_date)}`
      : ''
    return {
      variant: 'due_today',
      dotColor: '#dc2626',
      bg: '#fff1f2',
      color: '#be123c',
      border: '1px solid #fecdd3',
      text: `Follow-up Today${promisedLabel}`
    }
  }

  // Upcoming promise or scheduled next follow-up in future IST days
  const upcomingCandidates = [summary.latest_promised_date, summary.next_followup_date]
    .map((d) => ({ date: d, diff: getIstDaysDifference(d, referenceNow) }))
    .filter((x) => x.date && x.diff != null && x.diff > 0)
    .sort((a, b) => a.diff - b.diff)

  if (upcomingCandidates.length > 0 && !summary.is_latest_promise_fulfilled) {
    const nextDue = upcomingCandidates[0]
    const dayText = nextDue.diff === 1 ? 'Due tomorrow' : `Due in ${nextDue.diff} days`
    return {
      variant: 'upcoming',
      dotColor: '#0284c7',
      bg: '#e0f2fe',
      color: '#0369a1',
      border: '1px solid #bae6fd',
      text: `${dayText} • ${formatIstCalendarDate(nextDue.date)}`
    }
  }

  if (summary.is_latest_promise_fulfilled && summary.latest_promised_date) {
    return {
      variant: 'fulfilled',
      dotColor: '#16a34a',
      bg: '#dcfce7',
      color: '#166534',
      border: '1px solid #bbf7d0',
      text: `Installment Paid • ${formatIstCalendarDate(summary.latest_promised_date)}`
    }
  }

  return null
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

function sortFollowupsChronological(followups = []) {
  return [...followups].sort((a, b) => {
    const seqDiff = (Number(a.sequence_no) || 0) - (Number(b.sequence_no) || 0)
    if (seqDiff !== 0) return seqDiff
    return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
  })
}

/**
 * Evaluate each chronological promise entry against actual order_payments
 * within its active window [promise.created_at, nextPromise.created_at).
 * Ensures partial installments fulfilled on time clear overdue immediately,
 * while prior missed/extended promises NEVER turn 'fulfilled' retroactively.
 */
export function evaluateFollowupPromises(order, followups = [], payments = null, referenceNow = new Date()) {
  const sorted = sortFollowupsChronological(followups)
  const istToday = getIstDateString(referenceNow)
  const actualPayments = Array.isArray(payments)
    ? payments
    : Array.isArray(order?.order_payments)
      ? order.order_payments
      : []

  const promiseEntries = sorted.filter((f) => Boolean(getIstDateString(f.promised_date)))
  const promiseWindowMeta = new Map()

  for (let i = 0; i < promiseEntries.length; i += 1) {
    const p = promiseEntries[i]
    const nextP = i + 1 < promiseEntries.length ? promiseEntries[i + 1] : null
    const windowStartMs = new Date(p.created_at || 0).getTime()
    const windowEndMs = nextP ? new Date(nextP.created_at || 0).getTime() : null
    const promisedDate = getIstDateString(p.promised_date)
    const nextPromiseIstDate = nextP ? getIstDateString(nextP.created_at) : null

    const hasExplicitTarget = p.promised_amount != null || p.balance_at_entry != null
    const targetAmount =
      p.promised_amount != null
        ? Number(p.promised_amount)
        : p.balance_at_entry != null
          ? Number(p.balance_at_entry)
          : 0

    // Prefer server-computed status if payments array is unavailable (e.g. non-payment-ledger roles)
    if (actualPayments.length === 0 && p.promise_status !== undefined) {
      promiseWindowMeta.set(p.id, {
        promise_paid_amount: p.promise_paid_amount != null ? Number(p.promise_paid_amount) : 0,
        promise_remaining_amount:
          p.promise_remaining_amount != null ? Number(p.promise_remaining_amount) : targetAmount,
        promise_fulfilled_at: p.promise_fulfilled_at || null,
        promise_status: p.promise_status,
        last_payment_in_window_at: p.promise_fulfilled_at || null
      })
      continue
    }

    let paidInWindow = 0
    let paidOnTime = 0
    let lastPaymentAt = null

    for (const pay of actualPayments) {
      const amt = Number(pay.amount_received) || 0
      if (amt <= 0) continue
      const receivedIso = pay.received_at || pay.created_at
      const receivedMs = new Date(receivedIso || 0).getTime()
      if (Number.isNaN(receivedMs)) continue
      if (receivedMs < windowStartMs) continue
      if (windowEndMs !== null && receivedMs >= windowEndMs) continue

      paidInWindow += amt
      const receivedIstDate = getIstDateString(receivedIso)
      if (receivedIstDate && promisedDate && receivedIstDate <= promisedDate) {
        paidOnTime += amt
      }
      if (!lastPaymentAt || receivedMs > new Date(lastPaymentAt).getTime()) {
        lastPaymentAt = receivedIso
      }
    }

    paidInWindow = Number(paidInWindow.toFixed(2))
    paidOnTime = Number(paidOnTime.toFixed(2))
    const remainingTarget = Math.max(0, Number((targetAmount - paidInWindow).toFixed(2)))
    const isFulfilled = hasExplicitTarget && targetAmount > 0 ? paidInWindow >= targetAmount : false

    let promiseStatus
    if (isFulfilled) {
      promiseStatus = paidOnTime >= targetAmount ? 'fulfilled' : 'fulfilled_late'
    } else if (nextP) {
      promiseStatus = promisedDate < (nextPromiseIstDate || istToday) ? 'missed' : 'extended'
    } else if (order?.status === 'cancelled' || Boolean(order?.is_in_bin) || Boolean(order?.is_removed)) {
      promiseStatus = 'closed_unfulfilled'
    } else if (promisedDate < istToday) {
      promiseStatus = 'overdue'
    } else if (promisedDate === istToday) {
      promiseStatus = 'due_today'
    } else {
      promiseStatus = 'pending'
    }

    promiseWindowMeta.set(p.id, {
      promise_paid_amount: paidInWindow,
      promise_remaining_amount: remainingTarget,
      promise_fulfilled_at: isFulfilled ? lastPaymentAt : null,
      promise_status: promiseStatus,
      last_payment_in_window_at: lastPaymentAt
    })
  }

  return sorted.map((entry) => {
    const evalMeta = promiseWindowMeta.get(entry.id)
    if (!evalMeta) return entry
    return {
      ...entry,
      promise_paid_amount: evalMeta.promise_paid_amount,
      promise_remaining_amount: evalMeta.promise_remaining_amount,
      promise_fulfilled_at: evalMeta.promise_fulfilled_at,
      promise_status: evalMeta.promise_status
    }
  })
}

/**
 * Derive active reminder flags and promise summary for an order in Asia/Kolkata.
 * Supports completed orders with outstanding balances and inventory_staff
 * rows where order total_amount / paid_amount are masked to NULL on the wire.
 */
export function computePaymentFollowupSummary(
  order,
  followupsOverride = null,
  referenceNow = new Date(),
  paymentsOverride = null
) {
  const istToday = getIstDateString(referenceNow)
  const hasFinancialVisibility = order?.total_amount != null && order?.paid_amount != null
  const outstanding = hasFinancialVisibility ? calculateOutstandingBalance(order) : null

  const serverSummary =
    order?.payment_followup_summary && typeof order.payment_followup_summary === 'object'
      ? order.payment_followup_summary
      : null

  const isSuppressedOrder =
    !order ||
    order.status === 'cancelled' ||
    Boolean(order.is_in_bin) ||
    Boolean(order.is_removed) ||
    (hasFinancialVisibility ? outstanding <= 0 : Boolean(serverSummary && serverSummary.outstanding_balance === 0))

  const rawFollowups = Array.isArray(followupsOverride)
    ? followupsOverride
    : Array.isArray(order?.order_payment_followups)
      ? order.order_payment_followups
      : null

  const actualPayments = Array.isArray(paymentsOverride)
    ? paymentsOverride
    : Array.isArray(order?.order_payments)
      ? order.order_payments
      : []

  if (rawFollowups && rawFollowups.length > 0) {
    const enriched = evaluateFollowupPromises(order, rawFollowups, actualPayments, referenceNow)
    const latestFollowup = enriched[enriched.length - 1]
    const promises = enriched.filter((f) => Boolean(getIstDateString(f.promised_date)))
    const latestPromise = promises.length > 0 ? promises[promises.length - 1] : null

    const latestPromisedDate = getIstDateString(latestPromise?.promised_date)
    const nextFollowupDate = getIstDateString(latestFollowup?.next_followup_date)

    // Note: if actualPayments aren't loaded (e.g. non-payment-ledger roles), preserve server fulfillment flags
    const canEvalPaymentsLocally = actualPayments.length > 0 || latestPromise?.promise_status === undefined
    const isLatestPromiseFulfilled = latestPromise
      ? canEvalPaymentsLocally
        ? ['fulfilled', 'fulfilled_late'].includes(latestPromise.promise_status)
        : Boolean(serverSummary?.is_latest_promise_fulfilled)
      : false

    const latestPromisePaidAmount = latestPromise
      ? canEvalPaymentsLocally
        ? Number(latestPromise.promise_paid_amount || 0)
        : serverSummary?.latest_promise_paid_amount != null
          ? Number(serverSummary.latest_promise_paid_amount)
          : 0
      : null

    const latestPromiseRemainingAmount = latestPromise
      ? canEvalPaymentsLocally
        ? Number(latestPromise.promise_remaining_amount || 0)
        : serverSummary?.latest_promise_remaining_amount != null
          ? Number(serverSummary.latest_promise_remaining_amount)
          : null
      : null

    let lastPaymentMs = 0
    for (const p of actualPayments) {
      const ms = new Date(p.received_at || p.created_at || 0).getTime()
      if (!Number.isNaN(ms) && ms > lastPaymentMs) lastPaymentMs = ms
    }
    const latestFollowupMs = new Date(latestFollowup?.created_at || 0).getTime()
    const paidAfterLatestFollowup = lastPaymentMs > 0 && lastPaymentMs >= latestFollowupMs

    // When financials are masked for inventory_staff and order was settled on server, keep suppressed
    const effectiveSuppressed =
      isSuppressedOrder ||
      (!hasFinancialVisibility &&
        serverSummary &&
        !serverSummary.is_followup_due_today &&
        !serverSummary.is_promise_overdue &&
        !serverSummary.has_open_unfulfilled_promise &&
        !nextFollowupDate &&
        !latestPromisedDate)

    const isFollowupDueToday =
      !effectiveSuppressed &&
      Boolean(
        (nextFollowupDate &&
          nextFollowupDate <= istToday &&
          !(isLatestPromiseFulfilled && (paidAfterLatestFollowup || (!hasFinancialVisibility && serverSummary && !serverSummary.is_followup_due_today)))) ||
          (latestPromisedDate && latestPromisedDate === istToday && !isLatestPromiseFulfilled)
      )

    const isPromiseOverdue =
      !effectiveSuppressed &&
      Boolean(latestPromisedDate && latestPromisedDate < istToday && !isLatestPromiseFulfilled)

    return {
      ist_today: istToday,
      outstanding_balance: outstanding,
      is_eligible: !effectiveSuppressed,
      followup_count: enriched.length,
      promise_count: promises.length,
      extension_count: enriched.filter((f) => Boolean(f.is_extension)).length,
      latest_promised_amount:
        latestPromise?.promised_amount != null ? Number(latestPromise.promised_amount) : null,
      latest_promised_date: latestPromisedDate,
      latest_promise_paid_amount: latestPromisePaidAmount,
      latest_promise_remaining_amount: latestPromiseRemainingAmount,
      is_latest_promise_fulfilled: isLatestPromiseFulfilled,
      has_open_unfulfilled_promise: Boolean(!effectiveSuppressed && latestPromisedDate && !isLatestPromiseFulfilled),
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

  // Fallback to server-computed summary from get_admin_orders
  if (serverSummary) {
    const latestPromisedDate = getIstDateString(serverSummary.latest_promised_date)
    const nextFollowupDate = getIstDateString(serverSummary.next_followup_date)
    const isLatestPromiseFulfilled = Boolean(serverSummary.is_latest_promise_fulfilled)

    // When financials are hidden (inventory_staff), respect server settlement suppression:
    // if server already reported both overdue/due_today/open_unfulfilled = false when dates are past,
    // it means either the order is fully paid or settled.
    if (!hasFinancialVisibility) {
      return {
        ...serverSummary,
        ist_today: istToday,
        outstanding_balance: null,
        is_eligible: Boolean(
          !isSuppressedOrder &&
            (serverSummary.has_open_unfulfilled_promise ||
              serverSummary.is_followup_due_today ||
              serverSummary.is_promise_overdue ||
              nextFollowupDate > istToday ||
              latestPromisedDate > istToday)
        ),
        latest_promised_date: latestPromisedDate,
        next_followup_date: nextFollowupDate,
        is_followup_due_today: !isSuppressedOrder && Boolean(serverSummary.is_followup_due_today),
        is_promise_overdue: !isSuppressedOrder && Boolean(serverSummary.is_promise_overdue)
      }
    }

    const isFollowupDueToday =
      !isSuppressedOrder &&
      Boolean(
        (nextFollowupDate &&
          nextFollowupDate <= istToday &&
          !(isLatestPromiseFulfilled && !serverSummary.is_followup_due_today)) ||
          (latestPromisedDate && latestPromisedDate === istToday && !isLatestPromiseFulfilled)
      )

    const isPromiseOverdue =
      !isSuppressedOrder &&
      Boolean(latestPromisedDate && latestPromisedDate < istToday && !isLatestPromiseFulfilled)

    return {
      ...serverSummary,
      ist_today: istToday,
      outstanding_balance: outstanding,
      is_eligible: !isSuppressedOrder,
      latest_promised_date: latestPromisedDate,
      next_followup_date: nextFollowupDate,
      is_latest_promise_fulfilled: isLatestPromiseFulfilled,
      has_open_unfulfilled_promise: Boolean(!isSuppressedOrder && latestPromisedDate && !isLatestPromiseFulfilled),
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
    latest_promise_paid_amount: null,
    latest_promise_remaining_amount: null,
    is_latest_promise_fulfilled: false,
    has_open_unfulfilled_promise: false,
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
