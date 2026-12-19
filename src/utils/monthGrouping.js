/**
 * ============================================================================
 * ARS Computers — Compact Month-wise Grouping Helper
 * ============================================================================
 * Pure utilities for grouping genuinely completed enquiries, completed orders,
 * and issued/finalized billing documents by their authoritative completion or
 * issue month (Asia/Kolkata, newest month first, newest record first within
 * each month).
 *
 * Invariants:
 * - Never substitutes created_at for a missing enquiry/order completion date.
 * - Excludes archived, cancelled, binned, removed, or deleted records from
 *   completed month groups.
 * - Counts in headings reflect the full filtered matching set (not just one
 *   paginated slice) without duplicating rows.
 * ============================================================================
 */

const MONTH_UPPER_NAMES = [
  'JANUARY',
  'FEBRUARY',
  'MARCH',
  'APRIL',
  'MAY',
  'JUNE',
  'JULY',
  'AUGUST',
  'SEPTEMBER',
  'OCTOBER',
  'NOVEMBER',
  'DECEMBER'
]

/**
 * Resolve year, month, and UTC timestamp for a date input in Asia/Kolkata.
 * Returns null if missing or invalid.
 */
export function getISTYearMonth(dateInput) {
  if (dateInput === null || dateInput === undefined || dateInput === '') return null
  const d = typeof dateInput === 'string' || typeof dateInput === 'number' ? new Date(dateInput) : dateInput
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null

  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit'
    }).format(d)
    const match = formatted.match(/^(\d{4})-(\d{2})$/)
    if (!match) return null

    const year = Number(match[1])
    const monthNumber = Number(match[2])
    const monthIndex = monthNumber - 1
    if (monthIndex < 0 || monthIndex > 11) return null

    return {
      key: `${year}-${match[2]}`,
      year,
      monthIndex,
      label: `${MONTH_UPPER_NAMES[monthIndex]} ${year}`,
      timestampMs: d.getTime()
    }
  } catch {
    return null
  }
}

/**
 * Authoritative grouping date for Completed tab enquiries:
 * - Genuinely completed enquiries (`status === 'completed'`): uses `completion_approved_at`.
 * - Archived non-completed enquiries (`is_archived === true`): uses `archived_at`.
 * Never uses `created_at` as a fallback. Excludes removed and Bin records.
 */
export function getEnquiryCompletionDate(enquiry) {
  if (!enquiry || typeof enquiry !== 'object') return null
  const normalizedStatus = String(enquiry.status || '').toLowerCase().trim()
  if (enquiry.is_removed === true || enquiry.is_in_bin === true || normalizedStatus === 'in_bin') return null

  if (normalizedStatus === 'completed') {
    if (!enquiry.completion_approved_at) return null
    const parsed = getISTYearMonth(enquiry.completion_approved_at)
    return parsed ? enquiry.completion_approved_at : null
  }

  if (enquiry.is_archived === true) {
    if (!enquiry.archived_at) return null
    const parsed = getISTYearMonth(enquiry.archived_at)
    return parsed ? enquiry.archived_at : null
  }

  return null
}

/**
 * Single shared eligibility predicate for the Enquiries Completed tab & badge.
 * Includes each unique enquiry when:
 * - `is_archived === true`, OR
 * - `status === 'completed'` with a valid `completion_approved_at`.
 * Always excludes removed and Bin records, and excludes non-archived
 * non-completed records even if they carry a stale `completion_approved_at`.
 */
export function isEligibleCompletedEnquiry(enquiry) {
  if (!enquiry || typeof enquiry !== 'object') return false
  const normalizedStatus = String(enquiry.status || '').toLowerCase().trim()
  if (enquiry.is_removed === true || enquiry.is_in_bin === true || normalizedStatus === 'in_bin') return false
  if (enquiry.is_archived === true) return true
  if (normalizedStatus === 'completed') {
    return getISTYearMonth(enquiry.completion_approved_at) !== null
  }
  return false
}

/**
 * Authoritative completion date for a completed sales order.
 * Never uses created_at and excludes cancelled, binned, or removed orders.
 */
export function getOrderCompletionDate(order) {
  if (!order || typeof order !== 'object') return null
  if (order.is_in_bin || order.is_removed || order.status !== 'completed') return null
  return order.completion_approved_at || order.completed_at || null
}

/**
 * Authoritative issue/finalization date for an active issued Invoice/Challan.
 * Uses `issued_at`, then `finalized_at`, then immutable `created_at` (documents
 * are created directly as `issued` with no draft state).
 * Excludes cancelled/bin documents.
 */
export function getBillingFinalizationDate(doc) {
  if (!doc || typeof doc !== 'object') return null
  if (String(doc.status || '').toLowerCase().trim() !== 'issued') return null
  return doc.issued_at || doc.finalized_at || doc.created_at || null
}

/**
 * Sort records newest completion/issue date first.
 * Records without a valid date are placed after dated records, preserving relative order.
 */
export function sortRecordsByCompletionDesc(records = [], getDateFn) {
  if (!Array.isArray(records) || records.length <= 1) return Array.isArray(records) ? [...records] : []

  return records
    .map((item, idx) => {
      const parsed = getISTYearMonth(getDateFn(item))
      return {
        item,
        idx,
        hasDate: Boolean(parsed),
        ms: parsed ? parsed.timestampMs : -Infinity
      }
    })
    .sort((a, b) => {
      if (a.hasDate && b.hasDate) {
        if (b.ms !== a.ms) return b.ms - a.ms
        return a.idx - b.idx
      }
      if (a.hasDate) return -1
      if (b.hasDate) return 1
      return a.idx - b.idx
    })
    .map((entry) => entry.item)
}

/**
 * Build a flat render sequence containing subtle month heading entries
 * interleaved with item entries.
 */
export function buildMonthGroupedRows(
  visibleRecords = [],
  {
    allMatchingRecords = null,
    getDateFn,
    nounSingular = 'Record',
    nounPlural = 'Records',
    unscheduledLabel = 'OTHER / UNSCHEDULED COMPLETION DATE',
    alwaysIncludeCurrentMonth = false,
    currentDate = new Date()
  } = {}
) {
  if (typeof getDateFn !== 'function') return []
  const safeVisible = Array.isArray(visibleRecords) ? visibleRecords : []
  if (safeVisible.length === 0 && !alwaysIncludeCurrentMonth) {
    return []
  }

  const countSource = Array.isArray(allMatchingRecords) ? allMatchingRecords : safeVisible
  const monthCounts = new Map()
  let unscheduledCount = 0

  for (const item of countSource) {
    const ym = getISTYearMonth(getDateFn(item))
    if (ym) {
      monthCounts.set(ym.key, (monthCounts.get(ym.key) || 0) + 1)
    } else {
      unscheduledCount += 1
    }
  }

  const rows = []
  let lastGroupKey = null

  if (alwaysIncludeCurrentMonth) {
    const currentYm = getISTYearMonth(currentDate)
    if (currentYm && !monthCounts.has(currentYm.key)) {
      rows.push({
        type: 'heading',
        key: `month-${currentYm.key}`,
        monthKey: currentYm.key,
        count: 0,
        label: `${currentYm.label} (0 ${nounPlural})`
      })
    }
  }

  for (const item of safeVisible) {
    const ym = getISTYearMonth(getDateFn(item))
    const groupKey = ym ? ym.key : '__unscheduled__'

    if (groupKey !== lastGroupKey) {
      lastGroupKey = groupKey
      if (ym) {
        const count = monthCounts.get(ym.key) || 0
        const noun = count === 1 ? nounSingular : nounPlural
        rows.push({
          type: 'heading',
          key: `month-${ym.key}`,
          monthKey: ym.key,
          count,
          label: `${ym.label} (${count} ${noun})`
        })
      } else {
        rows.push({
          type: 'heading',
          key: 'month-unscheduled',
          monthKey: '__unscheduled__',
          count: unscheduledCount,
          label: `${unscheduledLabel} (${unscheduledCount})`
        })
      }
    }

    rows.push({
      type: 'item',
      key: item.id || item.enquiry_number || item.order_number || String(rows.length),
      item
    })
  }

  return rows
}
