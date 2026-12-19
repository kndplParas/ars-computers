import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  getISTYearMonth,
  getEnquiryCompletionDate,
  isEligibleCompletedEnquiry,
  getOrderCompletionDate,
  getBillingFinalizationDate,
  sortRecordsByCompletionDesc,
  buildMonthGroupedRows
} from '../src/utils/monthGrouping.js'
import { classifyEnquiry } from '../src/utils/enquiryClassification.js'

test('getISTYearMonth respects Asia/Kolkata month and year boundaries', () => {
  // 2026-11-30 18:00:00Z is 2026-11-30 23:30 IST -> NOVEMBER 2026
  const nov = getISTYearMonth('2026-11-30T18:00:00.000Z')
  assert.equal(nov.key, '2026-11')
  assert.equal(nov.label, 'NOVEMBER 2026')

  // 2026-11-30 19:00:00Z is 2026-12-01 00:30 IST -> DECEMBER 2026
  const dec = getISTYearMonth('2026-11-30T19:00:00.000Z')
  assert.equal(dec.key, '2026-12')
  assert.equal(dec.label, 'DECEMBER 2026')

  // 2026-12-31 19:00:00Z is 2027-01-01 00:30 IST -> JANUARY 2027
  const jan = getISTYearMonth('2026-12-31T19:00:00.000Z')
  assert.equal(jan.key, '2027-01')
  assert.equal(jan.label, 'JANUARY 2027')
})

test('getEnquiryCompletionDate excludes non-completed records and never substitutes created_at', () => {
  assert.equal(
    getEnquiryCompletionDate({
      id: 'e1',
      status: 'completed',
      created_at: '2026-10-01T10:00:00Z',
      completion_approved_at: '2026-12-05T10:00:00Z'
    }),
    '2026-12-05T10:00:00Z'
  )

  // Missing completion_approved_at must NOT fall back to created_at
  assert.equal(
    getEnquiryCompletionDate({
      id: 'e2',
      status: 'completed',
      created_at: '2026-10-01T10:00:00Z',
      completion_approved_at: null
    }),
    null
  )

  // Head-approved completed enquiries have is_archived: true and must retain their completion timestamp
  assert.equal(
    getEnquiryCompletionDate({
      status: 'completed',
      is_archived: true,
      completion_approved_at: '2026-12-01T10:00:00Z'
    }),
    '2026-12-01T10:00:00Z'
  )

  // Pending, non-completed archived, closed, rejected, binned, removed are excluded
  for (const excluded of [
    { status: 'in_progress', completion_approved_at: null },
    { status: 'new', is_archived: true, completion_approved_at: null },
    { status: 'closed', is_archived: true, completion_approved_at: null },
    { status: 'rejected', completion_approved_at: null },
    { status: 'completed', is_in_bin: true, completion_approved_at: '2026-12-01T10:00:00Z' },
    { status: 'completed', is_removed: true, completion_approved_at: '2026-12-01T10:00:00Z' }
  ]) {
    assert.equal(getEnquiryCompletionDate(excluded), null)
  }
})

test('getOrderCompletionDate and getBillingFinalizationDate enforce status and exclude bin/cancelled', () => {
  assert.equal(
    getOrderCompletionDate({
      status: 'completed',
      created_at: '2026-09-01T10:00:00Z',
      completion_approved_at: '2026-11-20T10:00:00Z'
    }),
    '2026-11-20T10:00:00Z'
  )
  assert.equal(getOrderCompletionDate({ status: 'processing', created_at: '2026-11-20T10:00:00Z' }), null)
  assert.equal(getOrderCompletionDate({ status: 'completed', is_in_bin: true, completion_approved_at: '2026-11-20T10:00:00Z' }), null)
  assert.equal(getOrderCompletionDate({ status: 'completed', created_at: '2026-11-20T10:00:00Z', completion_approved_at: null }), null)

  assert.equal(getBillingFinalizationDate({ status: 'issued', issued_at: '2026-10-15T10:00:00Z' }), '2026-10-15T10:00:00Z')
  assert.equal(getBillingFinalizationDate({ status: 'issued', finalized_at: '2026-11-05T10:00:00Z' }), '2026-11-05T10:00:00Z')
  assert.equal(getBillingFinalizationDate({ status: 'issued', created_at: '2026-10-15T10:00:00Z' }), '2026-10-15T10:00:00Z')
  assert.equal(getBillingFinalizationDate({ status: 'cancelled', issued_at: '2026-10-15T10:00:00Z', created_at: '2026-10-15T10:00:00Z' }), null)
})

test('buildMonthGroupedRows groups issued documents using created_at fallback and excludes cancelled documents', () => {
  const docs = Array.from({ length: 11 }, (_, idx) => ({
    id: `doc-${idx + 1}`,
    status: 'issued',
    created_at: `2026-12-${String(12 + (idx % 5)).padStart(2, '0')}T10:00:00Z`
  }))
  const docsWithCancelled = [
    ...docs,
    { id: 'doc-cancelled', status: 'cancelled', created_at: '2026-12-16T10:00:00Z' }
  ]

  const activeIssued = docsWithCancelled.filter((d) => d.status === 'issued')
  const sorted = sortRecordsByCompletionDesc(activeIssued, getBillingFinalizationDate)
  const rows = buildMonthGroupedRows(sorted, {
    allMatchingRecords: sorted,
    getDateFn: getBillingFinalizationDate,
    nounSingular: 'Document',
    nounPlural: 'Documents',
    unscheduledLabel: 'MISSING ISSUE DATE'
  })

  assert.equal(rows[0].label, 'DECEMBER 2026 (11 Documents)')
  assert.equal(rows.filter((r) => r.type === 'item').length, 11)
  assert.equal(getBillingFinalizationDate(docsWithCancelled[11]), null)
  assert.equal(docs[0].created_at, '2026-12-12T10:00:00Z')
})

test('closed and rejected enquiries remain excluded from completed classification and month grouping', () => {
  for (const status of ['closed', 'rejected']) {
    const enquiry = {
      status,
      completion_approved_at: null,
      updated_at: '2026-12-10T10:00:00Z',
      created_at: '2026-12-01T10:00:00Z'
    }
    assert.equal(classifyEnquiry(enquiry).isCompleted, false)
    assert.equal(getEnquiryCompletionDate(enquiry), null)
  }
})

test('sortRecordsByCompletionDesc sorts newest month & completion date first and places undated records last', () => {
  const orders = [
    { id: 'nov-early', status: 'completed', completion_approved_at: '2026-11-02T09:00:00Z' },
    { id: 'missing-date', status: 'completed', completion_approved_at: null },
    { id: 'jan-2027', status: 'completed', completion_approved_at: '2027-01-04T09:00:00Z' },
    { id: 'nov-late', status: 'completed', completion_approved_at: '2026-11-25T09:00:00Z' },
    { id: 'dec-mid', status: 'completed', completion_approved_at: '2026-12-12T09:00:00Z' }
  ]

  const sorted = sortRecordsByCompletionDesc(orders, getOrderCompletionDate)
  assert.deepEqual(
    sorted.map((o) => o.id),
    ['jan-2027', 'dec-mid', 'nov-late', 'nov-early', 'missing-date']
  )
})

test('buildMonthGroupedRows inserts subtle headings with exact counts across pagination and filters', () => {
  const allMatching = [
    { id: 'd1', status: 'completed', completion_approved_at: '2026-12-15T10:00:00Z' },
    { id: 'd2', status: 'completed', completion_approved_at: '2026-12-10T10:00:00Z' },
    { id: 'n1', status: 'completed', completion_approved_at: '2026-11-20T10:00:00Z' }
  ]

  // Simulate page 1 showing only d1 and n1? Or page 1 showing d1, d2 (full Dec count = 2)
  const pageSlice = [allMatching[0], allMatching[2]]
  const rows = buildMonthGroupedRows(pageSlice, {
    allMatchingRecords: allMatching,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries'
  })

  assert.deepEqual(
    rows.map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['DECEMBER 2026 (2 Enquiries)', 'd1', 'NOVEMBER 2026 (1 Enquiry)', 'n1']
  )
})

test('All three admin pages wire compact monthGrouping headings cleanly without modifying App.css', () => {
  const rootDir = path.resolve(import.meta.dirname, '..')
  for (const rel of [
    'src/pages/admin/AdminEnquiriesPage.jsx',
    'src/pages/admin/AdminOrdersPage.jsx',
    'src/pages/admin/AdminInvoiceChallanPage.jsx'
  ]) {
    const content = fs.readFileSync(path.join(rootDir, rel), 'utf8')
    assert.match(content, /monthGrouping/, `${rel} should import monthGrouping`)
    assert.match(content, /ars-month-group-row/, `${rel} should render .ars-month-group-row`)
  }
})

test('Enquiries Completed tab chronological ordering: months newest-first (March > Feb > Jan), within-month DESC, multi-year & Dec-Jan IST boundaries', () => {
  // Unsorted historical enquiries on initial load (including Head-approved is_archived: true)
  const historical = [
    { id: 'jan-early', status: 'completed', is_archived: true, completion_approved_at: '2026-01-05T09:00:00Z', created_at: '2026-01-01T00:00:00Z' },
    { id: 'mar-early', status: 'completed', is_archived: true, completion_approved_at: '2026-03-04T08:00:00Z', created_at: '2026-01-02T00:00:00Z' },
    { id: 'dec-2025', status: 'completed', is_archived: true, completion_approved_at: '2025-12-20T10:00:00Z', created_at: '2025-12-01T00:00:00Z' },
    { id: 'feb-late', status: 'completed', is_archived: true, completion_approved_at: '2026-02-22T15:00:00Z', created_at: '2026-01-03T00:00:00Z' },
    { id: 'jan-ist-cross', status: 'completed', is_archived: true, completion_approved_at: '2026-12-31T18:30:00Z', created_at: '2026-12-15T00:00:00Z' }, // 2027-01-01 00:00 IST
    { id: 'mar-late', status: 'completed', is_archived: true, completion_approved_at: '2026-03-28T17:00:00Z', created_at: '2026-01-04T00:00:00Z' },
    { id: 'feb-early', status: 'completed', is_archived: true, completion_approved_at: '2026-02-03T11:00:00Z', created_at: '2026-01-05T00:00:00Z' },
    { id: 'dec-2026', status: 'completed', is_archived: true, completion_approved_at: '2026-12-31T18:29:59Z', created_at: '2026-12-10T00:00:00Z' }, // 2026-12-31 23:59:59 IST
    { id: 'jan-late', status: 'completed', is_archived: true, completion_approved_at: '2026-01-25T12:00:00Z', created_at: '2026-01-06T00:00:00Z' }
  ]

  const sorted = sortRecordsByCompletionDesc(historical, getEnquiryCompletionDate)
  const rows = buildMonthGroupedRows(sorted, {
    allMatchingRecords: sorted,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    unscheduledLabel: 'ARCHIVED / CLOSED / MISSING COMPLETION DATE'
  })

  assert.deepEqual(
    rows.map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    [
      'JANUARY 2027 (1 Enquiry)',
      'jan-ist-cross',
      'DECEMBER 2026 (1 Enquiry)',
      'dec-2026',
      'MARCH 2026 (2 Enquiries)',
      'mar-late',
      'mar-early',
      'FEBRUARY 2026 (2 Enquiries)',
      'feb-late',
      'feb-early',
      'JANUARY 2026 (2 Enquiries)',
      'jan-late',
      'jan-early',
      'DECEMBER 2025 (1 Enquiry)',
      'dec-2025'
    ]
  )
})

test('Enquiries Completed tab handles newly completed, reopened, search/filter, and pre-pagination sorting', () => {
  let state = [
    { id: 'e-feb', customer_name: 'Alpha', status: 'completed', is_archived: true, completion_approved_at: '2026-02-10T10:00:00Z', created_at: '2026-02-01T00:00:00Z' },
    { id: 'e-mar-1', customer_name: 'Alpha', status: 'completed', is_archived: true, completion_approved_at: '2026-03-05T10:00:00Z', created_at: '2026-01-01T00:00:00Z' },
    { id: 'e-active', customer_name: 'Alpha', status: 'completion_requested', is_archived: false, completion_approved_at: null, created_at: '2026-03-01T00:00:00Z' }
  ]

  const computeCompletedView = (list, { query = '', page = 1, pageSize = 25 } = {}) => {
    const filtered = list.filter((item) => {
      const isFinished = item.status === 'completed' || Boolean(item.completion_approved_at) || item.is_archived || ['closed', 'rejected'].includes(item.status)
      if (!isFinished || item.is_in_bin || item.is_removed) return false
      if (query && !item.customer_name.toLowerCase().includes(query.toLowerCase())) return false
      return true
    })
    const sorted = sortRecordsByCompletionDesc(filtered, getEnquiryCompletionDate)
    const slice = sorted.slice((page - 1) * pageSize, page * pageSize)
    return buildMonthGroupedRows(slice, {
      allMatchingRecords: sorted,
      getDateFn: getEnquiryCompletionDate,
      nounSingular: 'Enquiry',
      nounPlural: 'Enquiries',
      unscheduledLabel: 'ARCHIVED / CLOSED / MISSING COMPLETION DATE'
    })
  }

  // Newly completed enquiry moves to top of March 2026 & updates count
  state = state.map((e) =>
    e.id === 'e-active'
      ? { ...e, status: 'completed', is_archived: true, completion_approved_at: '2026-03-29T12:00:00Z' }
      : e
  )
  assert.deepEqual(
    computeCompletedView(state).map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['MARCH 2026 (2 Enquiries)', 'e-active', 'e-mar-1', 'FEBRUARY 2026 (1 Enquiry)', 'e-feb']
  )

  // Pagination (pageSize=1, page=1) sorts complete filtered dataset before slicing & preserves full month count (2 Enquiries)
  assert.deepEqual(
    computeCompletedView(state, { query: 'alpha', page: 1, pageSize: 1 }).map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['MARCH 2026 (2 Enquiries)', 'e-active']
  )

  // Reopened enquiry leaves Completed group & updates March count back to 1
  state = state.map((e) =>
    e.id === 'e-active'
      ? { ...e, status: 'in_progress', is_archived: false, completion_approved_at: null }
      : e
  )
  assert.deepEqual(
    computeCompletedView(state).map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['MARCH 2026 (1 Enquiry)', 'e-mar-1', 'FEBRUARY 2026 (1 Enquiry)', 'e-feb']
  )
})

test('Phase 44: current IST month heading shows (0 Enquiries) when empty or only historical records exist, and excludes inconsistent in_progress records', () => {
  // 1. Production-observed inconsistent record (in_progress + stale completion_approved_at) is excluded
  const inconsistent = {
    id: 'inconsistent-1',
    status: 'in_progress',
    previous_status: 'in_progress',
    completion_approved_at: '2026-12-10T10:00:00Z'
  }
  assert.equal(getEnquiryCompletionDate(inconsistent), null)

  // 2. Missing completion_approved_at must NEVER fall back to created_at, archived_at, or service_completed_at
  assert.equal(
    getEnquiryCompletionDate({
      id: 'no-approval',
      status: 'completed',
      is_archived: true,
      created_at: '2026-12-01T00:00:00Z',
      archived_at: '2026-12-05T00:00:00Z',
      service_completed_at: '2026-12-04T00:00:00Z',
      completion_approved_at: null
    }),
    null
  )

  // 3. Zero completed records at all still displays current IST month (0 Enquiries)
  const emptyRows = buildMonthGroupedRows([], {
    allMatchingRecords: [],
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    alwaysIncludeCurrentMonth: true,
    currentDate: new Date('2026-12-19T10:00:00Z')
  })
  assert.deepEqual(
    emptyRows.map((r) => r.label),
    ['DECEMBER 2026 (0 Enquiries)']
  )

  // 4. Historical completed records (Oct 2026) appear underneath DECEMBER 2026 (0 Enquiries)
  const historicalOnly = sortRecordsByCompletionDesc(
    [
      { id: 'oct-1', status: 'completed', is_archived: true, completion_approved_at: '2026-10-10T10:00:00Z' },
      { id: 'oct-2', status: 'completed', is_archived: true, completion_approved_at: '2026-10-20T10:00:00Z' }
    ],
    getEnquiryCompletionDate
  )
  const withZeroCurrent = buildMonthGroupedRows(historicalOnly, {
    allMatchingRecords: historicalOnly,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    alwaysIncludeCurrentMonth: true,
    currentDate: new Date('2026-12-19T10:00:00Z')
  })
  assert.deepEqual(
    withZeroCurrent.map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['DECEMBER 2026 (0 Enquiries)', 'OCTOBER 2026 (2 Enquiries)', 'oct-2', 'oct-1']
  )

  // 5. First completion in current month transitions DECEMBER 2026 from (0 Enquiries) to (1 Enquiry) without duplicate heading
  const withFirstDec = sortRecordsByCompletionDesc(
    [
      ...historicalOnly,
      { id: 'dec-1', status: 'completed', is_archived: true, completion_approved_at: '2026-12-19T09:00:00Z' }
    ],
    getEnquiryCompletionDate
  )
  const decRows = buildMonthGroupedRows(withFirstDec, {
    allMatchingRecords: withFirstDec,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    alwaysIncludeCurrentMonth: true,
    currentDate: new Date('2026-12-19T10:00:00Z')
  })
  assert.deepEqual(
    decRows.map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['DECEMBER 2026 (1 Enquiry)', 'dec-1', 'OCTOBER 2026 (2 Enquiries)', 'oct-2', 'oct-1']
  )

  // 6. Year boundary: at 2027-01-01 00:10 IST (2026-12-31T18:40:00Z), JANUARY 2027 (0 Enquiries) appears above DECEMBER 2026
  const janBoundary = buildMonthGroupedRows(withFirstDec, {
    allMatchingRecords: withFirstDec,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    alwaysIncludeCurrentMonth: true,
    currentDate: new Date('2026-12-31T18:40:00Z')
  })
  assert.deepEqual(
    janBoundary.map((r) => (r.type === 'heading' ? r.label : r.item.id)),
    ['JANUARY 2027 (0 Enquiries)', 'DECEMBER 2026 (1 Enquiry)', 'dec-1', 'OCTOBER 2026 (2 Enquiries)', 'oct-2', 'oct-1']
  )
})

test('Phase 51: Completed tab & badge include all 51 archived/completed records, use archived_at for archived non-completed, and exclude stale/bin/removed', () => {
  const dataset = [
    // 3 archived genuinely completed enquiries (uses completion_approved_at even if archived_at differs)
    { id: 'c1', status: 'completed', is_archived: true, is_removed: false, is_in_bin: false, completion_approved_at: '2026-10-28T16:30:00Z', archived_at: '2026-11-01T10:00:00Z' },
    { id: 'c2', status: ' COMPLETED ', is_archived: true, is_removed: false, is_in_bin: false, completion_approved_at: '2026-10-15T12:00:00Z', archived_at: '2026-10-15T12:05:00Z' },
    { id: 'c3', status: 'completed', is_archived: true, is_removed: false, is_in_bin: false, completion_approved_at: '2026-10-05T10:00:00Z', archived_at: '2026-10-05T10:05:00Z' },
    // 44 archived 'new' records (20 in Nov, 24 in Oct) -> grouped by archived_at
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `arch-new-nov-${i}`,
      status: 'new',
      is_archived: true,
      is_removed: false,
      is_in_bin: false,
      created_at: '2026-09-01T00:00:00Z',
      archived_at: `2026-11-${String(1 + i).padStart(2, '0')}T10:00:00Z`,
      completion_approved_at: null
    })),
    ...Array.from({ length: 24 }, (_, i) => ({
      id: `arch-new-oct-${i}`,
      status: 'new',
      is_archived: true,
      is_removed: false,
      is_in_bin: false,
      created_at: '2026-08-01T00:00:00Z',
      archived_at: `2026-10-${String(1 + i).padStart(2, '0')}T09:00:00Z`,
      completion_approved_at: null
    })),
    // 2 archived 'in_progress' records (Nov) -> grouped by archived_at
    { id: 'arch-ip-1', status: 'in_progress', is_archived: true, is_removed: false, is_in_bin: false, archived_at: '2026-11-25T10:00:00Z', completion_approved_at: null },
    { id: 'arch-ip-2', status: 'in_progress', is_archived: true, is_removed: false, is_in_bin: false, archived_at: '2026-11-24T10:00:00Z', completion_approved_at: null },
    // 2 archived 'quoted' records (1 Oct, 1 missing archived_at -> unscheduled without falling back to created_at)
    { id: 'arch-q-1', status: 'quoted', is_archived: true, is_removed: false, is_in_bin: false, created_at: '2026-09-01T00:00:00Z', archived_at: '2026-10-29T10:00:00Z', completion_approved_at: null },
    { id: 'arch-q-nodate', status: 'quoted', is_archived: true, is_removed: false, is_in_bin: false, created_at: '2026-09-01T00:00:00Z', archived_at: null, completion_approved_at: null },
    // 1 non-archived 'in_progress' record with stale completion_approved_at -> MUST BE EXCLUDED
    { id: 'stale-ip', status: 'in_progress', previous_status: 'in_progress', is_archived: false, is_removed: false, is_in_bin: false, completion_approved_at: '2026-10-30T10:00:00Z' },
    // Excluded Bin and Removed records (even if is_archived: true)
    { id: 'bin-1', status: 'completed', is_archived: true, is_removed: false, is_in_bin: true, completion_approved_at: '2026-10-29T10:00:00Z' },
    { id: 'bin-2', status: 'in_bin', is_archived: true, is_removed: false, is_in_bin: false, archived_at: '2026-10-29T10:00:00Z' },
    { id: 'rem-1', status: 'completed', is_archived: true, is_removed: true, is_in_bin: false, completion_approved_at: '2026-10-29T10:00:00Z' }
  ]

  const badgeCount = dataset.filter((e) => isEligibleCompletedEnquiry(e)).length
  const filteredCompleted = sortRecordsByCompletionDesc(
    dataset.filter((e) => isEligibleCompletedEnquiry(e)),
    getEnquiryCompletionDate
  )
  const grouped = buildMonthGroupedRows(filteredCompleted, {
    allMatchingRecords: filteredCompleted,
    getDateFn: getEnquiryCompletionDate,
    nounSingular: 'Enquiry',
    nounPlural: 'Enquiries',
    unscheduledLabel: 'ARCHIVED / CLOSED / MISSING COMPLETION DATE',
    alwaysIncludeCurrentMonth: true,
    currentDate: new Date('2026-12-19T10:00:00Z')
  })

  const headings = grouped.filter((r) => r.type === 'heading')
  const sumOfMonthCounts = headings.reduce((acc, h) => acc + h.count, 0)

  assert.equal(badgeCount, 51)
  assert.equal(filteredCompleted.length, 51)
  assert.equal(sumOfMonthCounts, 51)
  assert.deepEqual(
    headings.map((h) => h.label),
    [
      'DECEMBER 2026 (0 Enquiries)',
      'NOVEMBER 2026 (22 Enquiries)',
      'OCTOBER 2026 (28 Enquiries)',
      'ARCHIVED / CLOSED / MISSING COMPLETION DATE (1)'
    ]
  )
  // c1 uses completion_approved_at (Oct 28), NOT archived_at (Nov 1)
  assert.equal(getEnquiryCompletionDate(dataset[0]), '2026-10-28T16:30:00Z')
  // arch-q-nodate never falls back to created_at
  assert.equal(getEnquiryCompletionDate(dataset.find((d) => d.id === 'arch-q-nodate')), null)
  // stale non-archived in_progress is excluded
  assert.equal(isEligibleCompletedEnquiry(dataset.find((d) => d.id === 'stale-ip')), false)

  // Verify AdminEnquiriesPage uses isEligibleCompletedEnquiry for both badge and filter
  const pageSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src/pages/admin/AdminEnquiriesPage.jsx'),
    'utf8'
  )
  assert.match(pageSrc, /const completedCount = enquiries\.filter\(\(e\) => isEligibleCompletedEnquiry\(e\)\)\.length/)
  assert.match(pageSrc, /effectiveWorkflowTab === 'completed'\)\s*\{\s*if \(!isEligibleCompletedEnquiry\(item\)\) return false/)
})
