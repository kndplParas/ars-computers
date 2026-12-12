/**
 * ============================================================================
 * ARS Computers — Invoice / Challan Helper
 * ============================================================================
 * Shared permissions, calculations (fixed 18% optional GST), validation,
 * enquiry auto-fetch mapping, and register filtering.
 * ============================================================================
 */

import {
  resolveCustomerPhone,
  resolveCustomerEmail,
  resolveCustomerAddress,
  formatINR
} from './customerDispatchFormatter.js'
import { parseServiceEnquiry } from './serviceEnquiryHelper.js'

export const BILLING_VIEW_ROLES = Object.freeze([
  'superadmin',
  'admin',
  'account',
  'hr',
  'engineer',
  'technical'
])

export const BILLING_CREATE_ROLES = Object.freeze([
  'superadmin',
  'admin',
  'account',
  'hr'
])

export const BILLING_SCOPED_VIEW_ROLES = Object.freeze(['engineer', 'technical'])

export const FIXED_GST_RATE = 18
export const BILLING_PAYMENT_MODES = Object.freeze([
  'Cash',
  'UPI',
  'Bank Transfer',
  'Card',
  'Other'
])
export const A4_PRINTABLE_WIDTH_MM = 190
export const A4_PRINTABLE_HEIGHT_MM = 277
export const A4_PRINTABLE_SAFE_HEIGHT_PX = 1010
export const A5_PRINTABLE_WIDTH_MM = A4_PRINTABLE_WIDTH_MM
export const A5_PRINTABLE_HEIGHT_MM = A4_PRINTABLE_HEIGHT_MM
export const A5_PRINTABLE_SAFE_HEIGHT_PX = A4_PRINTABLE_SAFE_HEIGHT_PX

export function computeChallanOnePageFit({
  contentHeightPx,
  maxHeightPx = A4_PRINTABLE_SAFE_HEIGHT_PX,
  itemCount = 0
} = {}) {
  const measured = Number(contentHeightPx)
  const target = Number(maxHeightPx) > 0 ? Number(maxHeightPx) : A4_PRINTABLE_SAFE_HEIGHT_PX
  const useCompactDensity = Number(itemCount) >= 12 || (Number.isFinite(measured) && measured > target)

  if (!Number.isFinite(measured) || measured <= 0) {
    return {
      scale: 1,
      fittedHeightPx: target,
      needsScaling: false,
      useCompactDensity,
      isHeavilyScaled: false
    }
  }

  if (measured <= target) {
    return {
      scale: 1,
      fittedHeightPx: Math.ceil(measured),
      needsScaling: false,
      useCompactDensity,
      isHeavilyScaled: false
    }
  }

  const rawScale = target / measured
  const scale = Math.max(0.32, Math.floor(rawScale * 1000) / 1000)
  const fittedHeightPx = Math.min(target, Math.ceil(measured * scale))

  return {
    scale,
    fittedHeightPx,
    needsScaling: true,
    useCompactDensity: true,
    isHeavilyScaled: scale < 0.65
  }
}

export const ARS_PRINT_BRANDING = Object.freeze({
  name: 'ARS Computers',
  tagline: 'IT & SECURITY SYSTEMS',
  logoPath: '/logo.svg',
  address: 'Near Hanuman Mandir, Shri Ram Market, Sidcul, Rudrapur, U.S. Nagar, Uttarakhand - 263153',
  phones: '+91 7078382213, +91 9568799107',
  email: 'arscomputer.ukdrdr@gmail.com',
  gstin: '05FFNPB4737Q12V'
})

export function canViewBillingDocuments(adminUser) {
  const role = String(adminUser?.role || '').toLowerCase().trim()
  return BILLING_VIEW_ROLES.includes(role)
}

export function canCreateBillingDocuments(adminUser) {
  const role = String(adminUser?.role || '').toLowerCase().trim()
  return BILLING_CREATE_ROLES.includes(role)
}

export function canCancelBillingDocuments(adminUser) {
  const role = String(adminUser?.role || '').toLowerCase().trim()
  return role === 'superadmin'
}

export function isBillingDocumentInScope(adminUser, doc, enquiries = []) {
  const role = String(adminUser?.role || '').toLowerCase()
  if (!BILLING_VIEW_ROLES.includes(role) || !doc) return false
  if (!BILLING_SCOPED_VIEW_ROLES.includes(role)) return true

  if (!doc.enquiry_id) return false
  const enq = enquiries.find((e) => e.id === doc.enquiry_id)
  if (!enq) return true // Server already filtered if fetched from RPC
  if (enq.is_in_bin || enq.status === 'in_bin' || enq.is_removed) return false
  return (
    enq.assigned_employee_id === adminUser.id ||
    (!enq.assigned_employee_id && enq.status === 'new')
  )
}

export function generateBillingClientToken() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export function createEmptyBillingItemRow(itemSource = 'manual') {
  return {
    localId: `bi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    item_source: itemSource,
    description: '',
    serial_or_identifier: '',
    quantity: 1,
    rate: 0,
    selected: true
  }
}

export function calculateBillingLineAmount(quantity, rate) {
  const q = Number(quantity)
  const r = Number(rate)
  if (!Number.isFinite(q) || !Number.isFinite(r) || q < 0 || r < 0) return 0
  return Number((Math.round(q * r * 100) / 100).toFixed(2))
}

export function calculateBillingTotals(items = [], gstEnabled = false) {
  const active = Array.isArray(items)
    ? items.filter((item) => item && item.selected !== false)
    : []

  let subtotalCents = 0
  for (const item of active) {
    const lineAmount = calculateBillingLineAmount(item.quantity, item.rate)
    subtotalCents += Math.round(lineAmount * 100)
  }

  const items_subtotal = Number((subtotalCents / 100).toFixed(2))
  const isGst = Boolean(gstEnabled)
  const gst_rate = isGst ? FIXED_GST_RATE : 0
  const gst_amount = isGst
    ? Number((Math.round(items_subtotal * FIXED_GST_RATE) / 100).toFixed(2))
    : 0
  const grand_total = Number(
    ((subtotalCents + Math.round(gst_amount * 100)) / 100).toFixed(2)
  )

  return {
    items_subtotal,
    gst_enabled: isGst,
    gst_rate,
    gst_amount,
    grand_total
  }
}

export function formatBillingINR(amount) {
  return formatINR(amount ?? 0)
}

function cleanOptionalEnquiryValue(val) {
  if (val === null || val === undefined) return null
  const s = String(val).trim()
  if (
    !s ||
    ['n/a', 'na', 'none', 'not specified', 'not provided', 'not available', '-', '—'].includes(
      s.toLowerCase()
    )
  ) {
    return null
  }
  return s
}

export function extractEnquiryDeviceAndProblemDetails(enquiry) {
  if (!enquiry) {
    return {
      category: null,
      brand: null,
      model: null,
      serial_number: null,
      requested_service: null,
      diagnostics: null,
      problem_description: null
    }
  }

  const sd = enquiry.service_details && typeof enquiry.service_details === 'object' ? enquiry.service_details : null
  const parsed = parseServiceEnquiry(enquiry)

  // Category
  let category = cleanOptionalEnquiryValue(sd?.product_category)
  if (!category && parsed?.productCategory) {
    category = cleanOptionalEnquiryValue(String(parsed.productCategory).replace(/\s*\(.*?\)\s*$/, ''))
  }
  if (!category && enquiry.category_interest) {
    category = cleanOptionalEnquiryValue(String(enquiry.category_interest).replace(/^service:\s*/i, ''))
  }

  // Brand & Model
  let brand = cleanOptionalEnquiryValue(sd?.brand)
  let model = cleanOptionalEnquiryValue(sd?.model_number)
  if ((!brand || !model) && parsed?.brandModel) {
    const parts = String(parsed.brandModel).split(/\s+\/\s+/).map((p) => cleanOptionalEnquiryValue(p))
    if (!brand && parts[0]) brand = parts[0]
    if (!model && parts[1]) model = parts[1]
  }

  // Serial Number
  let serialNumber = cleanOptionalEnquiryValue(sd?.serial_number)
  if (!serialNumber && parsed?.serialInvoice) {
    const rawSerialPart = String(parsed.serialInvoice).split('|')[0]
    serialNumber = cleanOptionalEnquiryValue(rawSerialPart)
  }

  // Requested Service / Work
  const requestedService =
    cleanOptionalEnquiryValue(enquiry.service_requested) ||
    cleanOptionalEnquiryValue(sd?.request_type) ||
    cleanOptionalEnquiryValue(parsed?.requestType) ||
    null

  // Diagnostics
  const diagnostics = cleanOptionalEnquiryValue(parsed?.diagnosticsSummary)

  // Problem Description
  let problemDescription = cleanOptionalEnquiryValue(sd?.problem_description)
  if (!problemDescription && parsed?.problemDescription) {
    problemDescription = cleanOptionalEnquiryValue(parsed.problemDescription)
  }
  if (!problemDescription && enquiry.message && !String(enquiry.message).includes('[SERVICE & REPAIR REQUEST]')) {
    problemDescription = cleanOptionalEnquiryValue(enquiry.message)
  }

  return {
    category,
    brand,
    model,
    serial_number: serialNumber,
    requested_service: requestedService,
    diagnostics,
    problem_description: problemDescription
  }
}

export function formatOriginalEnquiryWorkSnapshot(details) {
  if (!details) return ''
  const lines = []
  const addLine = (label, value) => {
    const cleaned = cleanOptionalEnquiryValue(value)
    if (cleaned) lines.push(`${label}: ${cleaned}`)
  }
  addLine('Category', details.category)
  addLine('Brand', details.brand)
  addLine('Model', details.model)
  addLine('Serial No', details.serial_number)
  addLine('Requested Service', details.requested_service)
  addLine('Diagnostics', details.diagnostics)
  addLine('Problem Description', details.problem_description)

  if (lines.length === 0) return ''
  return ['[ORIGINAL ENQUIRY DETAILS]', ...lines].join('\n')
}

export function getMeaningfulDeviceDetailRows(details, { combineBrandModel = false } = {}) {
  if (!details || typeof details !== 'object') return []
  const rows = []
  const pushRow = (key, label, value, fullWidth = false) => {
    const cleaned = cleanOptionalEnquiryValue(value)
    if (cleaned) rows.push({ key, label, value: cleaned, fullWidth })
  }

  pushRow('category', 'Category', details.category)

  if (combineBrandModel) {
    const brand = cleanOptionalEnquiryValue(details.brand)
    const model = cleanOptionalEnquiryValue(details.model)
    if (brand && model) {
      rows.push({ key: 'brand_model', label: 'Brand / Model', value: `${brand} / ${model}`, fullWidth: false })
    } else if (brand) {
      rows.push({ key: 'brand', label: 'Brand', value: brand, fullWidth: false })
    } else if (model) {
      rows.push({ key: 'model', label: 'Model', value: model, fullWidth: false })
    }
  } else {
    pushRow('brand', 'Brand', details.brand)
    pushRow('model', 'Model', details.model)
  }

  pushRow('serial_number', 'Serial No.', details.serial_number)
  pushRow('requested_service', 'Service', details.requested_service, true)
  pushRow('diagnostics', 'Diagnostics', details.diagnostics, true)
  return rows
}

export function getMeaningfulProblemDescription(details) {
  if (!details || typeof details !== 'object') return null
  return cleanOptionalEnquiryValue(details.problem_description)
}

export function parseOriginalEnquiryWorkSnapshot(snapshotText) {
  const raw = String(snapshotText || '').trim()
  if (!raw.startsWith('[ORIGINAL ENQUIRY DETAILS]')) {
    return { isStructured: false, rawSummary: raw || null }
  }

  const getField = (label) => {
    const match = raw.match(new RegExp(`^${label}:\\s*(.+)$`, 'im'))
    return match ? cleanOptionalEnquiryValue(match[1]) : null
  }

  const probIdx = raw.indexOf('Problem Description:')
  const problemDescription =
    probIdx !== -1
      ? cleanOptionalEnquiryValue(raw.slice(probIdx + 'Problem Description:'.length))
      : null

  return {
    isStructured: true,
    category: getField('Category'),
    brand: getField('Brand'),
    model: getField('Model'),
    serial_number: getField('Serial No'),
    requested_service: getField('Requested Service'),
    diagnostics: getField('Diagnostics'),
    problem_description: problemDescription
  }
}

export function extractEnquirySnapshotForBilling(enquiry) {
  if (!enquiry) return null
  const deviceAndProblem = extractEnquiryDeviceAndProblemDetails(enquiry)
  const workSummary = formatOriginalEnquiryWorkSnapshot(deviceAndProblem)

  return {
    enquiry_id: enquiry.id,
    enquiry_number: enquiry.enquiry_number || '',
    customer_name: enquiry.customer_name || enquiry.name || '',
    customer_phone: resolveCustomerPhone(enquiry) || '',
    customer_email: resolveCustomerEmail(enquiry) || '',
    customer_company: enquiry.company || '',
    customer_address: resolveCustomerAddress(enquiry) || '',
    device_and_problem: deviceAndProblem,
    original_work_summary: workSummary
  }
}

export function buildBillingItemsFromEnquiry(enquiry, receivedItems = []) {
  const rows = []
  if (enquiry) {
    const snap = extractEnquirySnapshotForBilling(enquiry)
    const dp = snap?.device_and_problem
    const serviceDesc =
      enquiry.service_requested ||
      dp?.requested_service ||
      dp?.category ||
      enquiry.category_interest ||
      'Service / Hardware Work'
    rows.push({
      ...createEmptyBillingItemRow('enquiry_work'),
      description: String(serviceDesc).slice(0, 300),
      serial_or_identifier: dp?.serial_number || '',
      quantity: 1,
      rate: 0,
      selected: true
    })
  }

  if (Array.isArray(receivedItems)) {
    for (const ri of receivedItems) {
      if (!ri || !ri.item_name) continue
      const desc = `${ri.item_name}${ri.condition ? ` (${ri.condition})` : ''}`.slice(0, 300)
      rows.push({
        ...createEmptyBillingItemRow('enquiry_received_item'),
        description: desc,
        serial_or_identifier: ri.serial_or_identifier || '',
        quantity: Number(ri.quantity) > 0 ? Number(ri.quantity) : 1,
        rate: 0,
        selected: true
      })
    }
  }

  return rows
}

export function validateBillingDocumentInput({
  document_type,
  source_type,
  enquiry_id,
  customer_name,
  items = [],
  gst_enabled = false
}) {
  const errors = {}
  const docType = String(document_type || '').toLowerCase().trim()
  if (!['invoice', 'challan'].includes(docType)) {
    errors.document_type = 'Document type must be Invoice or Challan.'
  }

  const srcType = String(source_type || '').toLowerCase().trim()
  if (!['enquiry', 'direct'].includes(srcType)) {
    errors.source_type = 'Creation source must be Enquiry or Direct.'
  }

  if (srcType === 'enquiry' && !enquiry_id) {
    errors.enquiry_id = 'Please select an existing Enquiry.'
  }

  const cleanName = String(customer_name || '').trim()
  if (cleanName.length < 2 || cleanName.length > 160) {
    errors.customer_name = 'Customer name is required (2–160 characters).'
  }

  if (typeof gst_enabled !== 'boolean') {
    errors.gst_enabled = 'Invalid GST toggle value.'
  }

  const activeItems = Array.isArray(items)
    ? items.filter((it) => it && it.selected !== false)
    : []

  if (activeItems.length === 0) {
    errors.items = 'At least one work/item row must be included.'
  } else if (activeItems.length > 100) {
    errors.items = 'Cannot exceed 100 line items.'
  }

  const itemErrors = []
  const normalizedItems = []
  let hasItemError = false

  for (const row of activeItems) {
    const rowErr = {}
    const desc = String(row.description || '').trim()
    if (!desc || desc.length > 300) {
      rowErr.description = 'Particulars / description is required (1–300 chars).'
    }
    const qty = Number(row.quantity)
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) {
      rowErr.quantity = 'Quantity must be > 0.'
    }
    const rate = Number(row.rate)
    if (!Number.isFinite(rate) || rate < 0 || rate > 10000000) {
      rowErr.rate = 'Rate must be >= 0.'
    }

    itemErrors.push(rowErr)
    if (Object.keys(rowErr).length > 0) {
      hasItemError = true
    } else {
      normalizedItems.push({
        item_source: row.item_source || (srcType === 'enquiry' ? 'additional' : 'manual'),
        description: desc,
        serial_or_identifier: String(row.serial_or_identifier || '').trim() || null,
        quantity: Number(qty.toFixed(2)),
        rate: Number(rate.toFixed(2))
      })
    }
  }

  if (hasItemError && !errors.items) {
    errors.items = 'Please fix the highlighted item rows.'
  }

  return {
    valid: Object.keys(errors).length === 0 && !hasItemError,
    errors,
    itemErrors,
    normalizedItems
  }
}

export function filterBillingDocuments(
  docs = [],
  { searchQuery = '', documentType = 'all', sourceType = 'all', status = 'all', dateFilter = 'all' } = {}
) {
  const q = String(searchQuery || '').trim().toLowerCase()
  const now = new Date()

  return (docs || []).filter((d) => {
    if (!d) return false
    if (documentType !== 'all' && d.document_type !== documentType) return false
    if (sourceType !== 'all' && d.source_type !== sourceType) return false
    if (status !== 'all' && d.status !== status) return false

    if (dateFilter !== 'all' && d.created_at) {
      const created = new Date(d.created_at)
      if (!Number.isNaN(created.getTime())) {
        if (dateFilter === 'today') {
          if (created.toDateString() !== now.toDateString()) return false
        } else if (dateFilter === 'last_7_days') {
          const diffDays = (now.getTime() - created.getTime()) / (1000 * 60 * 60 * 24)
          if (diffDays < 0 || diffDays > 7) return false
        } else if (dateFilter === 'this_month') {
          if (
            created.getMonth() !== now.getMonth() ||
            created.getFullYear() !== now.getFullYear()
          ) {
            return false
          }
        }
      }
    }

    if (!q) return true
    const numStr = String(d.document_number || '').toLowerCase()
    const activeNumStr = String(d.active_document_number || '').toLowerCase()
    const enqStr = String(d.enquiry_number_snapshot || '').toLowerCase()
    const nameStr = String(d.customer_name || '').toLowerCase()
    const phoneStr = String(d.customer_phone || '').toLowerCase()
    const compStr = String(d.customer_company || '').toLowerCase()

    return (
      numStr.includes(q) ||
      activeNumStr.includes(q) ||
      enqStr.includes(q) ||
      nameStr.includes(q) ||
      phoneStr.includes(q) ||
      compStr.includes(q)
    )
  })
}

export function buildBillingPostgrestError(error, action = 'process') {
  const code = String(error?.code || '').trim()
  const message = String(error?.message || '').trim()
  const missingMigration =
    code === 'PGRST202' ||
    /could not find the function public\.(create_billing_document|get_billing_documents|get_billing_document_by_id|cancel_billing_document|restore_billing_document|record_billing_document_print|edit_billing_document|record_billing_invoice_payment)/i.test(
      message
    )

  if (missingMigration) {
    const isV3Rpc = /restore_billing_document/i.test(message)
    const isV2Rpc = /edit_billing_document|record_billing_invoice_payment/i.test(message)
    return new Error(
      isV3Rpc
        ? `Invoice / Challan Bin & Restore RPC is not deployed yet (${code || 'PGRST202'}). Apply migration 20261212000001_invoice_challan_bin_and_active_series.sql first.`
        : isV2Rpc
          ? `Invoice / Challan Edit & Payment RPCs are not deployed yet (${code || 'PGRST202'}). Apply migration 20261211000001_invoice_challan_versions_and_payments.sql first.`
          : `Invoice / Challan database RPCs are not deployed yet (${code || 'PGRST202'}). Apply migration 20261210000001_invoice_challan_module.sql first.`
    )
  }
  return new Error(message || `Failed to ${action} billing document.`)
}

export function canRestoreBillingDocuments(adminUser) {
  return canCancelBillingDocuments(adminUser)
}

export function getBillingDisplayNumber(doc) {
  if (!doc) return ''
  const isCancelled = String(doc.status || '').toLowerCase().trim() === 'cancelled'
  if (isCancelled) {
    return doc.document_number ?? ''
  }
  return doc.active_document_number ?? doc.document_number ?? ''
}

export function canEditBillingDocuments(adminUser) {
  return canCreateBillingDocuments(adminUser)
}

export function canReceiveBillingPayments(adminUser) {
  return canCreateBillingDocuments(adminUser)
}

export function shouldShowBillingReceivedButton(adminUser, doc) {
  if (!canReceiveBillingPayments(adminUser) || !doc) return false
  const docType = String(doc.document_type || '').toLowerCase().trim()
  if (docType !== 'invoice' && docType !== 'challan') return false
  const status = String(doc.status || '').toLowerCase().trim()
  if (status === 'cancelled') return false
  const explicitStatus = String(doc.payment_status || '').toLowerCase().trim()
  if (explicitStatus === 'paid') return false
  const summary = computeInvoicePaymentSummary(doc.grand_total, doc.payments, doc.total_received)
  if (summary.payment_status === 'Paid') return false
  return true
}

export const shouldShowInvoiceReceivedButton = shouldShowBillingReceivedButton

export function getTodayISTDateString(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(dateObj)
  const getPart = (t) => parts.find((p) => p.type === t)?.value || ''
  return `${getPart('year')}-${getPart('month')}-${getPart('day')}`
}

export function computeInvoicePaymentSummary(
  grandTotal,
  payments = [],
  fallbackTotalReceived = null
) {
  const total = Number(grandTotal)
  const safeGrandTotal = Number.isFinite(total) && total >= 0 ? Number(total.toFixed(2)) : 0

  let totalReceived = 0
  if (Array.isArray(payments) && payments.length > 0) {
    totalReceived = payments.reduce((sum, p) => {
      const amt = Number(p?.amount)
      return Number.isFinite(amt) && amt > 0 ? sum + amt : sum
    }, 0)
  } else if (fallbackTotalReceived !== null && fallbackTotalReceived !== undefined) {
    const fb = Number(fallbackTotalReceived)
    if (Number.isFinite(fb) && fb >= 0) totalReceived = fb
  }

  totalReceived = Number(totalReceived.toFixed(2))
  const remaining_balance = Number(Math.max(safeGrandTotal - totalReceived, 0).toFixed(2))

  let payment_status = 'Unpaid'
  if (totalReceived > 0 && remaining_balance > 0) {
    payment_status = 'Partially Paid'
  } else if (totalReceived > 0 && remaining_balance <= 0) {
    payment_status = 'Paid'
  }

  return {
    total_received: totalReceived,
    remaining_balance,
    payment_status
  }
}

export function buildBillingPrintPaymentDetails(documentRecord) {
  if (!documentRecord) {
    return {
      grand_total: 0,
      total_received: 0,
      remaining_balance: 0,
      payment_status: 'Unpaid',
      previous_received: 0,
      latest_payment: null,
      latest_payment_amount: 0,
      payments: [],
      has_payments: false
    }
  }

  const grandTotalNum = Number(documentRecord.grand_total)
  const safeGrandTotal = Number.isFinite(grandTotalNum) && grandTotalNum >= 0 ? Number(grandTotalNum.toFixed(2)) : 0

  const rawPayments = Array.isArray(documentRecord.payments) ? documentRecord.payments : []
  const payments = [...rawPayments].sort(
    (a, b) => (Number(a?.payment_sequence) || 0) - (Number(b?.payment_sequence) || 0)
  )

  const summary = computeInvoicePaymentSummary(
    safeGrandTotal,
    payments,
    documentRecord.total_received
  )

  const latestPayment = payments.length > 0 ? payments[payments.length - 1] : null
  const latestAmount = latestPayment ? Number(latestPayment.amount) || 0 : 0
  const previousReceived = latestPayment
    ? Number(Math.max(summary.total_received - latestAmount, 0).toFixed(2))
    : 0

  return {
    grand_total: safeGrandTotal,
    total_received: summary.total_received,
    remaining_balance: summary.remaining_balance,
    payment_status: summary.payment_status,
    previous_received: previousReceived,
    latest_payment: latestPayment,
    latest_payment_amount: Number(latestAmount.toFixed(2)),
    payments,
    has_payments: payments.length > 0
  }
}

export function validateBillingEditInput({
  document_type,
  source_type,
  enquiry_id,
  customer_name,
  items = [],
  gst_enabled = false,
  edit_reason = ''
}) {
  const base = validateBillingDocumentInput({
    document_type,
    source_type,
    enquiry_id,
    customer_name,
    items,
    gst_enabled
  })
  const errors = { ...base.errors }
  const cleanReason = String(edit_reason || '').trim()
  if (cleanReason.length < 5 || cleanReason.length > 500) {
    errors.edit_reason = 'Reason for change is required (5–500 characters).'
  }

  return {
    ...base,
    valid: Object.keys(errors).length === 0 && base.itemErrors.every((r) => Object.keys(r).length === 0),
    errors,
    cleanReason
  }
}

export function validateBillingPaymentInput({
  amount,
  remainingBalance,
  paymentDate,
  paymentMode,
  referenceNumber = '',
  notes = ''
}) {
  const errors = {}
  const numAmt = Number(amount)
  const rem = Number(remainingBalance)

  if (!Number.isFinite(numAmt) || numAmt <= 0) {
    errors.amount = 'Payment amount must be greater than 0.'
  } else if (Number.isFinite(rem) && Number(numAmt.toFixed(2)) > Number(rem.toFixed(2))) {
    errors.amount = `Overpayment prevented: Maximum receivable balance is ${formatBillingINR(Math.max(rem, 0))}.`
  }

  const mode = String(paymentMode || '').trim()
  if (!BILLING_PAYMENT_MODES.includes(mode)) {
    errors.paymentMode = 'Select a valid payment mode (Cash, UPI, Bank Transfer, Card, Other).'
  }

  const dateStr = String(paymentDate || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    errors.paymentDate = 'Valid payment date (YYYY-MM-DD) is required.'
  }

  const ref = String(referenceNumber || '').trim()
  if (ref.length > 120) {
    errors.referenceNumber = 'Reference number cannot exceed 120 characters.'
  }

  const cleanNotes = String(notes || '').trim()
  if (cleanNotes.length > 500) {
    errors.notes = 'Notes cannot exceed 500 characters.'
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    normalized: {
      amount: Number.isFinite(numAmt) ? Number(numAmt.toFixed(2)) : 0,
      paymentDate: dateStr,
      paymentMode: mode,
      referenceNumber: ref || null,
      notes: cleanNotes || null
    }
  }
}
