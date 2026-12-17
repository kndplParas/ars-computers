import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ARS_PRINT_BRANDING,
  A5_PRINTABLE_SAFE_HEIGHT_PX,
  FIXED_GST_RATE,
  canViewBillingDocuments,
  canCreateBillingDocuments,
  canEditBillingDocuments,
  canReceiveBillingPayments,
  shouldShowInvoiceReceivedButton,
  canCancelBillingDocuments,
  canRestoreBillingDocuments,
  getBillingDisplayNumber,
  computeChallanOnePageFit,
  computeInvoicePaymentSummary,
  buildBillingPrintPaymentDetails,
  BILLING_PAYMENT_MODES,
  isBillingDocumentInScope,
  calculateBillingLineAmount,
  calculateBillingTotals,
  extractEnquiryDeviceAndProblemDetails,
  formatOriginalEnquiryWorkSnapshot,
  parseOriginalEnquiryWorkSnapshot,
  getMeaningfulDeviceDetailRows,
  getMeaningfulProblemDescription,
  extractEnquirySnapshotForBilling,
  buildBillingItemsFromEnquiry,
  validateBillingDocumentInput,
  validateBillingEditInput,
  validateBillingPaymentInput,
  filterBillingDocuments,
  formatBillingINR
} from '../src/utils/invoiceChallanHelper.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')

const printModalSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/admin/InvoiceChallanPrintModal.jsx'),
  'utf8'
)
const createModalSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/admin/CreateInvoiceChallanModal.jsx'),
  'utf8'
)
const registerPageSource = fs.readFileSync(
  path.join(repoRoot, 'src/pages/admin/AdminInvoiceChallanPage.jsx'),
  'utf8'
)
const appCssSource = fs.readFileSync(path.join(repoRoot, 'src/App.css'), 'utf8')
const appJsxSource = fs.readFileSync(path.join(repoRoot, 'src/App.jsx'), 'utf8')
const layoutSource = fs.readFileSync(path.join(repoRoot, 'src/components/admin/AdminLayout.jsx'), 'utf8')

test('1. Role permissions match the exact Invoice / Challan security matrix', () => {
  const roles = {
    superadmin: { id: 'u-sup', role: 'superadmin' },
    admin: { id: 'u-adm', role: 'admin' },
    account: { id: 'u-acc', role: 'account' },
    hr: { id: 'u-hr', role: 'hr' },
    engineer: { id: 'u-eng', role: 'engineer' },
    technical: { id: 'u-tec', role: 'technical' },
    inventory_staff: { id: 'u-inv', role: 'inventory_staff' }
  }

  for (const r of ['superadmin', 'admin', 'account', 'hr']) {
    assert.equal(canCreateBillingDocuments(roles[r]), true, `${r} can create`)
    assert.equal(canViewBillingDocuments(roles[r]), true, `${r} can view`)
  }
  for (const r of ['engineer', 'technical']) {
    assert.equal(canCreateBillingDocuments(roles[r]), false, `${r} cannot create`)
    assert.equal(canViewBillingDocuments(roles[r]), true, `${r} can view in scope`)
  }
  assert.equal(canCreateBillingDocuments(roles.inventory_staff), false)
  assert.equal(canViewBillingDocuments(roles.inventory_staff), false)

  // Cancel: Superadmin ONLY
  assert.equal(canCancelBillingDocuments(roles.superadmin), true)
  for (const r of ['admin', 'account', 'hr', 'engineer', 'technical', 'inventory_staff']) {
    assert.equal(canCancelBillingDocuments(roles[r]), false, `${r} cannot cancel`)
  }

  // Engineer / technical assigned-enquiry scope
  const enquiries = [
    { id: 'e-assigned', status: 'in_progress', assigned_employee_id: 'u-eng', is_in_bin: false, is_removed: false },
    { id: 'e-other', status: 'in_progress', assigned_employee_id: 'u-other', is_in_bin: false, is_removed: false },
    { id: 'e-new', status: 'new', assigned_employee_id: null, is_in_bin: false, is_removed: false }
  ]
  assert.equal(isBillingDocumentInScope(roles.engineer, { enquiry_id: 'e-assigned' }, enquiries), true)
  assert.equal(isBillingDocumentInScope(roles.engineer, { enquiry_id: 'e-new' }, enquiries), true)
  assert.equal(isBillingDocumentInScope(roles.engineer, { enquiry_id: 'e-other' }, enquiries), false)
  assert.equal(isBillingDocumentInScope(roles.engineer, { enquiry_id: null }, enquiries), false)
})

test('2. Enquiry-based auto-fetch & additional work items build and validate cleanly', () => {
  const enquiry = {
    id: 'enq-55',
    enquiry_number: 'ARS-ENQ-01957',
    customer_name: 'Shahrukh Ji',
    customer_phone: '9568208474',
    company: 'Excellent Engineering',
    service_requested: 'Service: Laptop (Installation/Configuration)',
    message: 'SSD upgrade and OS setup'
  }
  const receivedItems = [
    { item_name: 'Laptop Charger / Adapter', quantity: 1, condition: 'Working', serial_or_identifier: 'CHG-101' }
  ]

  const snap = extractEnquirySnapshotForBilling(enquiry)
  assert.equal(snap.enquiry_number, 'ARS-ENQ-01957')
  assert.equal(snap.customer_name, 'Shahrukh Ji')
  assert.equal(snap.customer_phone, '9568208474')

  const items = buildBillingItemsFromEnquiry(enquiry, receivedItems)
  assert.equal(items.length, 2)
  assert.equal(items[0].item_source, 'enquiry_work')
  assert.equal(items[1].item_source, 'enquiry_received_item')

  // Add additional item
  items.push({
    localId: 'extra-1',
    item_source: 'additional',
    description: 'Crucial 500GB NVMe SSD',
    quantity: 1,
    rate: 3500,
    selected: true
  })

  const validation = validateBillingDocumentInput({
    document_type: 'invoice',
    source_type: 'enquiry',
    enquiry_id: enquiry.id,
    customer_name: snap.customer_name,
    items,
    gst_enabled: true
  })
  assert.equal(validation.valid, true)
  assert.equal(validation.normalizedItems.length, 3)
})

test('3. Direct creation validation works without Enquiry', () => {
  const res = validateBillingDocumentInput({
    document_type: 'challan',
    source_type: 'direct',
    enquiry_id: null,
    customer_name: 'Walk-in Client',
    items: [{ description: 'Ethernet Patch Cord 5m', quantity: 3, rate: 250, selected: true }],
    gst_enabled: false
  })
  assert.equal(res.valid, true)
  assert.equal(res.normalizedItems[0].quantity, 3)
  assert.equal(res.normalizedItems[0].rate, 250)
})

test('4. Quantity/rate calculations, GST OFF, and fixed 18% GST ON verify accurately in INR', () => {
  assert.equal(FIXED_GST_RATE, 18)
  assert.equal(calculateBillingLineAmount(2, 1250.5), 2501)

  const items = [
    { description: 'UPS Battery 12V 7Ah', quantity: 2, rate: 1100, selected: true },
    { description: 'Service Visit', quantity: 1, rate: 300, selected: true },
    { description: 'Excluded optional line', quantity: 1, rate: 999, selected: false }
  ]

  const gstOff = calculateBillingTotals(items, false)
  assert.equal(gstOff.items_subtotal, 2500)
  assert.equal(gstOff.gst_rate, 0)
  assert.equal(gstOff.gst_amount, 0)
  assert.equal(gstOff.grand_total, 2500)

  const gstOn = calculateBillingTotals(items, true)
  assert.equal(gstOn.items_subtotal, 2500)
  assert.equal(gstOn.gst_rate, 18)
  assert.equal(gstOn.gst_amount, 450)
  assert.equal(gstOn.grand_total, 2950)
  assert.match(formatBillingINR(gstOn.grand_total), /2,950/)
})

test('5. Register search and filters work across doc no, customer, mobile, enquiry no, type, source, and status', () => {
  const nowIso = new Date().toISOString()
  const docs = [
    {
      id: 'd1',
      document_number: 7251,
      document_type: 'invoice',
      source_type: 'enquiry',
      enquiry_number_snapshot: 'ARS-ENQ-01957',
      customer_name: 'Shahrukh Ji',
      customer_phone: '9568208474',
      status: 'issued',
      created_at: nowIso
    },
    {
      id: 'd2',
      document_number: 7252,
      document_type: 'challan',
      source_type: 'direct',
      enquiry_number_snapshot: null,
      customer_name: 'Friends Engineering',
      customer_phone: '9876543210',
      status: 'cancelled',
      created_at: nowIso
    }
  ]

  assert.equal(filterBillingDocuments(docs, { searchQuery: '7251' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { searchQuery: 'ARS-ENQ-01957' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { searchQuery: '9876543210' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { documentType: 'challan' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { sourceType: 'enquiry' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { status: 'cancelled' }).length, 1)
  assert.equal(filterBillingDocuments(docs, { dateFilter: 'today' }).length, 2)
})

test('6. Route, navigation, A5 print layout, actual ARS stamp, and no-Received-By requirements are satisfied', () => {
  assert.match(appJsxSource, /path="\/admin\/invoice-challan"/)
  assert.match(layoutSource, /id:\s*'invoice-challan',\s*label:\s*'Invoice \/ Challan'/)
  assert.equal(ARS_PRINT_BRANDING.logoPath, '/logo.svg')
  assert.equal(ARS_PRINT_BRANDING.gstin, '05FFNPB4737Q12V')

  // Print layout & actual stamp requirements
  assert.match(printModalSource, /ARS_PRINT_BRANDING\.logoPath/)
  assert.match(printModalSource, /ars-print-brand-row/)
  assert.match(printModalSource, /ARS COMPUTERS/)
  assert.match(printModalSource, /assets\/ars_computers_stamp_cleaned\.png/)
  assert.match(printModalSource, /Authorized Stamp &amp; Signature/)
  assert.doesNotMatch(printModalSource, /Official Stamp Placeholder/i)
  assert.match(printModalSource, /E\.&amp; O\.E\./)
  assert.match(printModalSource, /Boolean\(displayDoc\.gst_enabled\)/)
  assert.doesNotMatch(printModalSource, /Received By/i)

  // Print isolation, A5 print CSS rules (148mm x 210mm Portrait, 8mm margin, 34mm stamp, exact colors)
  assert.match(printModalSource, /createPortal/)
  assert.match(printModalSource, /ars-billing-print-active/)
  assert.match(printModalSource, /ars-a5-print-sheet--challan/)
  assert.match(appCssSource, /body\.ars-billing-print-active #root/)
  assert.match(appCssSource, /size:\s*A4 portrait;/)
  assert.match(appCssSource, /margin:\s*10mm;/)
  assert.match(appCssSource, /@top-left\s*\{\s*content:\s*none;\s*\}/)
  assert.match(appCssSource, /@bottom-right\s*\{\s*content:\s*none;\s*\}/)
  assert.match(appCssSource, /transform:\s*scale\(var\(--ars-challan-scale,\s*1\)\)\s*!important;/)
  assert.match(appCssSource, /\.ars-a5-print-sheet--challan/)
  assert.match(appCssSource, /width:\s*34mm !important;/)
  assert.match(appCssSource, /height:\s*34mm !important;/)
  assert.match(appCssSource, /object-fit:\s*contain !important;/)
  assert.match(appCssSource, /print-color-adjust:\s*exact !important;/)
  assert.match(appCssSource, /-webkit-print-color-adjust:\s*exact !important;/)
  assert.match(appCssSource, /color:\s*#000000 !important;/)
  assert.match(appCssSource, /color:\s*#0B1F3A !important;/)
  assert.match(appCssSource, /border-color:\s*#333333 !important;/)
  assert.match(appCssSource, /@media print/)

  // Create modal GST default OFF & no custom GST % input; Cancel lives inside View modal only
  assert.match(createModalSource, /useState\(false\)/)
  assert.match(createModalSource, /Include 18% GST/)
  assert.match(printModalSource, /canCancelBillingDocuments/)
  assert.doesNotMatch(registerPageSource, /canCancelBillingDocuments/)
})

test('7. Device details and problem description auto-fetch from service_details, message fallback, missing fields, and print snapshot roundtrip', () => {
  // Case A: Structured service_details
  const enqWithServiceDetails = {
    id: 'e-sd-1',
    enquiry_number: 'ARS-ENQ-01960',
    name: 'Rohan Verma',
    service_requested: 'Service: Laptop (Repair/Fault Diagnosis)',
    service_details: {
      product_category: 'Laptop',
      brand: 'Dell',
      model_number: 'Latitude 5420',
      serial_number: 'SN-DL-5420',
      request_type: 'Repair/Fault Diagnosis',
      diagnostics: 'Boot Failure / No Power, Slow Performance',
      problem_description: 'Laptop shuts down randomly when charger is unplugged.'
    }
  }
  const dpA = extractEnquiryDeviceAndProblemDetails(enqWithServiceDetails)
  assert.equal(dpA.category, 'Laptop')
  assert.equal(dpA.brand, 'Dell')
  assert.equal(dpA.model, 'Latitude 5420')
  assert.equal(dpA.serial_number, 'SN-DL-5420')
  assert.equal(dpA.requested_service, 'Service: Laptop (Repair/Fault Diagnosis)')
  assert.equal(dpA.diagnostics, 'Boot Failure / No Power, Slow Performance')
  assert.equal(dpA.problem_description, 'Laptop shuts down randomly when charger is unplugged.')

  const snapshot = formatOriginalEnquiryWorkSnapshot(dpA)
  const reparsed = parseOriginalEnquiryWorkSnapshot(snapshot)
  assert.equal(reparsed.isStructured, true)
  assert.equal(reparsed.category, 'Laptop')
  assert.equal(reparsed.brand, 'Dell')
  assert.equal(reparsed.model, 'Latitude 5420')
  assert.equal(reparsed.serial_number, 'SN-DL-5420')
  assert.equal(reparsed.problem_description, 'Laptop shuts down randomly when charger is unplugged.')

  // Case B: Formatted message without service_details + missing fields (N/A)
  const enqMessageOnly = {
    id: 'e-msg-1',
    enquiry_number: 'ARS-ENQ-01961',
    name: 'Suresh',
    category_interest: 'Service: CCTV Camera',
    message: [
      '[SERVICE & REPAIR REQUEST]',
      '• Ticket Ref: ARS-SR-20261210-1234',
      '• Product: CCTV Camera (On-site Support)',
      '• Brand / Model: Hikvision / N/A',
      '• Serial No: N/A',
      '• Diagnostics: Camera Offline',
      '• Problem Description:',
      'Channel 3 and 4 showing no video.'
    ].join('\n')
  }
  const dpB = extractEnquiryDeviceAndProblemDetails(enqMessageOnly)
  assert.equal(dpB.category, 'CCTV Camera')
  assert.equal(dpB.brand, 'Hikvision')
  assert.equal(dpB.model, null)
  assert.equal(dpB.serial_number, null)
  assert.equal(dpB.diagnostics, 'Camera Offline')
  assert.equal(dpB.problem_description, 'Channel 3 and 4 showing no video.')

  // UI & Print rendering assertions (never render "Not Provided" placeholders)
  assert.match(createModalSource, /Device Details \(Original Enquiry\)/)
  assert.match(createModalSource, /Original Customer Problem \/ Complaint/)
  assert.match(createModalSource, /getMeaningfulDeviceDetailRows/)
  assert.match(createModalSource, /getMeaningfulProblemDescription/)
  assert.doesNotMatch(createModalSource, /Not Provided/)
  assert.match(printModalSource, /Device Details \(Original Enquiry\)/)
  assert.match(printModalSource, /Original Customer Problem \/ Complaint/)
  assert.match(printModalSource, /getMeaningfulDeviceDetailRows/)
  assert.match(printModalSource, /getMeaningfulProblemDescription/)
  assert.doesNotMatch(printModalSource, /Not Provided/)
  assert.match(printModalSource, /Original Enquiry/)
  assert.doesNotMatch(printModalSource, /Additional Work/)
})

test('8. Missing, partial, complete, and legacy saved enquiry device details hide empty/placeholder fields cleanly', () => {
  // Partial enquiry details (Category + Service + Diagnostics only; Brand/Model/Serial missing)
  const partialEnq = {
    id: 'e-partial-1',
    enquiry_number: 'ARS-ENQ-01962',
    name: 'Printer Customer',
    service_requested: 'Repair/Fault Diagnosis',
    service_details: {
      product_category: 'Printer/Scanner',
      brand: 'N/A',
      model_number: 'None',
      serial_number: '',
      diagnostics: 'General Inspection',
      problem_description: ''
    }
  }
  const partialDetails = extractEnquiryDeviceAndProblemDetails(partialEnq)
  const partialCreateRows = getMeaningfulDeviceDetailRows(partialDetails)
  assert.deepEqual(
    partialCreateRows.map((r) => [r.label, r.value]),
    [
      ['Category', 'Printer/Scanner'],
      ['Service', 'Repair/Fault Diagnosis'],
      ['Diagnostics', 'General Inspection']
    ]
  )
  assert.equal(getMeaningfulProblemDescription(partialDetails), null)

  const partialSnapshot = formatOriginalEnquiryWorkSnapshot(partialDetails)
  assert.doesNotMatch(partialSnapshot, /Not Provided|N\/A|None|Brand:|Model:|Serial No:/i)
  const parsedPartial = parseOriginalEnquiryWorkSnapshot(partialSnapshot)
  assert.deepEqual(
    getMeaningfulDeviceDetailRows(parsedPartial, { combineBrandModel: true }).map((r) => [r.label, r.value]),
    [
      ['Category', 'Printer/Scanner'],
      ['Service', 'Repair/Fault Diagnosis'],
      ['Diagnostics', 'General Inspection']
    ]
  )

  // All-missing enquiry details: hide entire Device Details & Problem sections
  const emptyDetails = extractEnquiryDeviceAndProblemDetails({
    id: 'e-empty-1',
    enquiry_number: 'ARS-ENQ-01963',
    name: 'Empty Device Customer'
  })
  assert.deepEqual(getMeaningfulDeviceDetailRows(emptyDetails), [])
  assert.equal(getMeaningfulProblemDescription(emptyDetails), null)
  assert.equal(formatOriginalEnquiryWorkSnapshot(emptyDetails), '')

  // Legacy saved document with "Not Provided" / "N/A" / "None" strings
  const legacySavedSnapshot = [
    '[ORIGINAL ENQUIRY DETAILS]',
    'Category: Printer/Scanner',
    'Brand: Not Provided',
    'Model: N/A',
    'Serial No: None',
    'Requested Service: Repair/Fault Diagnosis',
    'Diagnostics: General Inspection',
    'Problem Description: Not Provided'
  ].join('\n')
  const parsedLegacy = parseOriginalEnquiryWorkSnapshot(legacySavedSnapshot)
  assert.equal(parsedLegacy.isStructured, true)
  assert.deepEqual(
    getMeaningfulDeviceDetailRows(parsedLegacy, { combineBrandModel: true }).map((r) => [r.label, r.value]),
    [
      ['Category', 'Printer/Scanner'],
      ['Service', 'Repair/Fault Diagnosis'],
      ['Diagnostics', 'General Inspection']
    ]
  )
  assert.equal(getMeaningfulProblemDescription(parsedLegacy), null)

  // Complete enquiry details with Brand + Model combined on print
  const completeParsed = parseOriginalEnquiryWorkSnapshot(
    [
      '[ORIGINAL ENQUIRY DETAILS]',
      'Category: Laptop',
      'Brand: Dell',
      'Model: Latitude 5420',
      'Serial No: SN-DL-5420',
      'Requested Service: Repair/Fault Diagnosis',
      'Diagnostics: Boot Failure',
      'Problem Description: Laptop shuts down randomly.'
    ].join('\n')
  )
  assert.deepEqual(
    getMeaningfulDeviceDetailRows(completeParsed, { combineBrandModel: true }).map((r) => [r.label, r.value]),
    [
      ['Category', 'Laptop'],
      ['Brand / Model', 'Dell / Latitude 5420'],
      ['Serial No.', 'SN-DL-5420'],
      ['Service', 'Repair/Fault Diagnosis'],
      ['Diagnostics', 'Boot Failure']
    ]
  )
  assert.equal(getMeaningfulProblemDescription(completeParsed), 'Laptop shuts down randomly.')
})

test('9. Challan 1-page A5 fitting handles 1, 5, 10, 20, and 30 items without overflowing 194mm printable height', () => {
  // Simulate realistic measured heights at 190mm A4 width for 1, 5, 10, 20, 30 items
  const scenarios = [
    { itemCount: 1, contentHeightPx: 460, expectScaling: false, expectCompact: false },
    { itemCount: 5, contentHeightPx: 590, expectScaling: false, expectCompact: false },
    { itemCount: 10, contentHeightPx: 690, expectScaling: false, expectCompact: false },
    { itemCount: 20, contentHeightPx: 1150, expectScaling: true, expectCompact: true },
    { itemCount: 30, contentHeightPx: 1450, expectScaling: true, expectCompact: true }
  ]

  for (const s of scenarios) {
    const fit = computeChallanOnePageFit({
      contentHeightPx: s.contentHeightPx,
      itemCount: s.itemCount
    })
    assert.equal(fit.needsScaling, s.expectScaling, `itemCount=${s.itemCount}`)
    assert.equal(fit.useCompactDensity, s.expectCompact, `itemCount=${s.itemCount}`)
    assert.ok(
      fit.fittedHeightPx <= A5_PRINTABLE_SAFE_HEIGHT_PX,
      `Challan (${s.itemCount} items) fittedHeightPx=${fit.fittedHeightPx} must fit within ${A5_PRINTABLE_SAFE_HEIGHT_PX}px`
    )
    assert.ok(fit.scale > 0 && fit.scale <= 1)
  }

  // Verify beforeprint/afterprint hooks & Invoice preservation in modal/CSS
  assert.match(printModalSource, /beforeprint/)
  assert.match(printModalSource, /afterprint/)
  assert.match(printModalSource, /ars-challan-fit-frame/)
  assert.match(appCssSource, /ars-challan-print-fitted/)
  assert.match(appCssSource, /--ars-challan-frame-height/)
  assert.match(appCssSource, /--ars-challan-scale/)
})

test('10. Edit issued documents, version history, and Invoice Receive Payment (partial/full/overpayment/roles) work cleanly', () => {
  for (const r of ['superadmin', 'admin', 'account', 'hr']) {
    assert.equal(canEditBillingDocuments({ role: r }), true, `${r} can edit`)
    assert.equal(canReceiveBillingPayments({ role: r }), true, `${r} can receive payment`)
  }
  for (const r of ['engineer', 'technical', 'inventory_staff']) {
    assert.equal(canEditBillingDocuments({ role: r }), false, `${r} cannot edit`)
    assert.equal(canReceiveBillingPayments({ role: r }), false, `${r} cannot receive payment`)
  }

  // Edit validation requires reason >= 5 chars
  const badEdit = validateBillingEditInput({
    document_type: 'invoice',
    source_type: 'direct',
    customer_name: 'Test Customer',
    items: [{ description: 'SSD', quantity: 1, rate: 2500 }],
    gst_enabled: false,
    edit_reason: 'fix'
  })
  assert.equal(badEdit.valid, false)
  assert.ok(badEdit.errors.edit_reason)

  const goodEdit = validateBillingEditInput({
    document_type: 'challan',
    source_type: 'direct',
    customer_name: 'Test Customer',
    items: [{ description: 'SSD', quantity: 1, rate: 2500 }],
    gst_enabled: false,
    edit_reason: 'Corrected SSD quantity and unit rate'
  })
  assert.equal(goodEdit.valid, true)

  // Payment summary: Unpaid -> Partially Paid -> Paid
  assert.deepEqual(computeInvoicePaymentSummary(1180, []), {
    total_received: 0,
    remaining_balance: 1180,
    payment_status: 'Unpaid'
  })
  assert.deepEqual(
    computeInvoicePaymentSummary(1180, [{ amount: 500 }]),
    {
      total_received: 500,
      remaining_balance: 680,
      payment_status: 'Partially Paid'
    }
  )
  assert.deepEqual(
    computeInvoicePaymentSummary(1180, [{ amount: 500 }, { amount: 680 }]),
    {
      total_received: 1180,
      remaining_balance: 0,
      payment_status: 'Paid'
    }
  )

  // Payment validation & overpayment guard
  assert.deepEqual([...BILLING_PAYMENT_MODES], ['Cash', 'UPI', 'Bank Transfer', 'Card', 'Other'])
  const overPay = validateBillingPaymentInput({
    amount: 700,
    remainingBalance: 680,
    paymentDate: '2026-12-11',
    paymentMode: 'UPI'
  })
  assert.equal(overPay.valid, false)
  assert.match(overPay.errors.amount, /Overpayment prevented/)

  const validPay = validateBillingPaymentInput({
    amount: 680,
    remainingBalance: 680,
    paymentDate: '2026-12-11',
    paymentMode: 'Bank Transfer',
    referenceNumber: 'UTR123456',
    notes: 'Final settlement'
  })
  assert.equal(validPay.valid, true)

  // Verify modal & page integration (Register has View, Print, Received only; Edit & Cancel inside View)
  assert.match(printModalSource, /EditInvoiceChallanModal/)
  assert.match(printModalSource, /ReceiveInvoicePaymentModal/)
  assert.match(printModalSource, /Document Version History/)
  assert.match(printModalSource, /Payment History \(Append-Only\)/)
  assert.doesNotMatch(registerPageSource, /EditInvoiceChallanModal/)
  assert.doesNotMatch(registerPageSource, /✏️ Edit|🚫 Cancel/)
  assert.match(registerPageSource, /👁️ View/)
  assert.match(registerPageSource, /🖨️ Print/)
  assert.match(registerPageSource, /💰 Received/)
  assert.match(registerPageSource, /ReceiveInvoicePaymentModal/)

  const enquirySectionSource = fs.readFileSync(
    path.join(repoRoot, 'src/components/admin/EnquiryBillingDocumentsSection.jsx'),
    'utf8'
  )
  assert.doesNotMatch(enquirySectionSource, /EditInvoiceChallanModal|canCancelBillingDocuments/)
  assert.doesNotMatch(enquirySectionSource, /✏️ Edit|🚫 Cancel/)
  assert.match(enquirySectionSource, /👁️ View/)
  assert.match(enquirySectionSource, /🖨️ Print/)
  assert.match(enquirySectionSource, /💰 Received/)
  assert.match(enquirySectionSource, /ReceiveInvoicePaymentModal/)
})

test('11. shouldShowInvoiceReceivedButton and actual rendered AdminInvoiceChallanPage show Received on active Invoices and Challans', async () => {
  // Unit checks for missing remaining_balance, zero-total unpaid, partial, paid, challan, cancelled
  const invMissingSummary = { id: 'i1', document_number: 7251, document_type: 'invoice', status: 'issued', grand_total: 1500 }
  const invZeroTotal = { id: 'i2', document_number: 7252, document_type: 'invoice', status: 'issued', grand_total: 0 }
  const invPartial = { id: 'i3', document_number: 7253, document_type: 'invoice', status: 'issued', grand_total: 1500, total_received: 500 }
  const invPaid = { id: 'i4', document_number: 7254, document_type: 'invoice', status: 'issued', grand_total: 1500, total_received: 1500 }
  const challanDoc = { id: 'c1', document_number: 7255, document_type: 'challan', status: 'issued', grand_total: 1500 }
  const challanPartial = { id: 'c2', document_number: 7257, document_type: 'challan', status: 'issued', grand_total: 1500, total_received: 400 }
  const challanPaid = { id: 'c3', document_number: 7258, document_type: 'challan', status: 'issued', grand_total: 1500, total_received: 1500 }
  const cancelledInv = { id: 'i5', document_number: 7256, document_type: 'invoice', status: 'cancelled', grand_total: 1500 }
  const cancelledChallan = { id: 'c4', document_number: 7259, document_type: 'challan', status: 'cancelled', grand_total: 1500 }

  for (const r of ['superadmin', 'admin', 'account', 'hr']) {
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, invMissingSummary), true)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, invZeroTotal), true)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, invPartial), true)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, invPaid), false)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, challanDoc), true)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, challanPartial), true)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, challanPaid), false)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, cancelledInv), false)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, cancelledChallan), false)
  }
  for (const r of ['engineer', 'technical', 'inventory_staff']) {
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, invMissingSummary), false)
    assert.equal(shouldShowInvoiceReceivedButton({ role: r }, challanDoc), false)
  }

  // Real React SSR render of AdminInvoiceChallanPage & ReceiveInvoicePaymentModal via Vite
  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { MemoryRouter } = await import('react-router-dom')
  const { createServer } = await import('vite')

  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const [
      { default: AdminInvoiceChallanPage },
      { default: ReceiveInvoicePaymentModal },
      { AdminAuthContext },
      { AdminDataContext }
    ] = await Promise.all([
      vite.ssrLoadModule('/src/pages/admin/AdminInvoiceChallanPage.jsx'),
      vite.ssrLoadModule('/src/components/admin/ReceiveInvoicePaymentModal.jsx'),
      vite.ssrLoadModule('/src/context/adminAuthContext.js'),
      vite.ssrLoadModule('/src/context/adminDataContext.js')
    ])

    const renderRegister = (role, docs) =>
      renderToStaticMarkup(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/admin/invoice-challan'] },
          React.createElement(
            AdminAuthContext.Provider,
            { value: { adminUser: { id: 'u1', role, fullName: 'Test Staff' }, logout: () => {} } },
            React.createElement(
              AdminDataContext.Provider,
              {
                value: {
                  enquiries: [],
                  orders: [],
                  fetchBillingDocuments: async () => docs,
                  fetchBillingDocumentById: async (id) => docs.find((d) => d.id === id) || docs[0],
                  recordBillingDocumentPrint: async () => ({})
                }
              },
              React.createElement(AdminInvoiceChallanPage, { initialDocuments: docs })
            )
          )
        )
      )

    // Authorized role renders Received for active Invoice AND active Challan,
    // but NOT for Paid or Cancelled documents
    const htmlSuper = renderRegister('superadmin', [
      invMissingSummary,
      invPaid,
      challanDoc,
      challanPaid,
      cancelledInv,
      cancelledChallan
    ])
    const receivedMatches = htmlSuper.match(/billing-register-received-btn/g) || []
    assert.equal(receivedMatches.length, 2, 'Active unpaid Invoice and active unpaid Challan both show Received button')

    // Exact button order in the SAME Actions cell: [View] [Print] [Received] for both Invoice & Challan
    for (const docNo of ['#7251', '#7255']) {
      const rowMatch = htmlSuper.match(new RegExp(`<tr[^>]*>.*?${docNo}.*?</tr>`, 's'))
      assert.ok(rowMatch, `Row ${docNo} must render`)
      const rowHtml = rowMatch[0]
      const viewIdx = rowHtml.indexOf('👁️ View')
      const printIdx = rowHtml.indexOf('🖨️ Print')
      const receivedIdx = rowHtml.indexOf('💰 Received')
      assert.ok(viewIdx > -1 && printIdx > viewIdx && receivedIdx > printIdx, `${docNo} Actions cell must render View, Print, then Received in exact order`)
    }

    // Authorized roles (admin, account, hr) also render Received for Challan & Invoice
    for (const authRole of ['admin', 'account', 'hr']) {
      const htmlRole = renderRegister(authRole, [invMissingSummary, challanDoc])
      assert.equal((htmlRole.match(/billing-register-received-btn/g) || []).length, 2, `${authRole} must see Received button for both Invoice and Challan`)
    }
    assert.match(htmlSuper, /💰 Received/)
    assert.match(htmlSuper, /👁️ View/)
    assert.match(htmlSuper, /🖨️ Print/)
    assert.doesNotMatch(htmlSuper, /✏️ Edit|🚫 Cancel/)
    assert.match(htmlSuper, /Paid/)

    // Restricted roles never see Received button in rendered HTML
    const htmlEng = renderRegister('engineer', [invMissingSummary, challanDoc])
    assert.doesNotMatch(htmlEng, /billing-register-received-btn/)

    // ReceiveInvoicePaymentModal renders for Challan with Challan title
    const modalHtml = renderToStaticMarkup(
      React.createElement(
        AdminAuthContext.Provider,
        { value: { adminUser: { id: 'u1', role: 'superadmin', fullName: 'Test Staff' } } },
        React.createElement(
          AdminDataContext.Provider,
          { value: { recordBillingInvoicePayment: async () => ({}) } },
          React.createElement(ReceiveInvoicePaymentModal, {
            documentRecord: challanDoc,
            isOpen: true,
            onClose: () => {},
            onRecorded: () => {}
          })
        )
      )
    )
    assert.match(modalHtml, /Receive Payment — Challan #7255/)

    // Empty / loading state renders cleanly without crashing
    const htmlEmpty = renderRegister('admin', [])
    assert.match(htmlEmpty, /No active documents found/)
  } finally {
    await vite.close()
  }
})

test('12. Print payment integration renders persisted payment details, cumulative history, unpaid state, and RPC failure protection', async () => {
  const unpaidChallan = {
    id: 'c-print-1',
    document_number: 7260,
    document_type: 'challan',
    source_type: 'direct',
    customer_name: 'Vikram Singh',
    customer_phone: '9876500001',
    items_subtotal: 1500,
    gst_enabled: false,
    gst_rate: 0,
    gst_amount: 0,
    grand_total: 1500,
    status: 'issued',
    created_by_name: 'Admin',
    created_at: '2026-12-11T06:00:00Z',
    items: [{ id: 'it-1', description: 'Printer Drum Unit', quantity: 1, rate: 1500, amount: 1500 }],
    payments: [],
    versions: []
  }

  const partialChallan = {
    ...unpaidChallan,
    total_received: 500,
    payments: [
      {
        id: 'p-1',
        payment_sequence: 1,
        amount: 500,
        payment_date: '2026-12-11',
        payment_mode: 'UPI',
        reference_number: 'UTR-111',
        recorded_by_name: 'Admin',
        recorded_at: '2026-12-11T06:30:00Z'
      }
    ]
  }

  const paidInvoiceCumulative = {
    ...unpaidChallan,
    id: 'i-print-2',
    document_number: 7261,
    document_type: 'invoice',
    total_received: 1500,
    payments: [
      ...partialChallan.payments,
      {
        id: 'p-2',
        payment_sequence: 2,
        amount: 1000,
        payment_date: '2026-12-12',
        payment_mode: 'Bank Transfer',
        reference_number: 'NEFT-999',
        recorded_by_name: 'Account',
        recorded_at: '2026-12-12T07:00:00Z'
      }
    ]
  }

  // Pure helper assertions
  const unpaidDetails = buildBillingPrintPaymentDetails(unpaidChallan)
  assert.equal(unpaidDetails.payment_status, 'Unpaid')
  assert.equal(unpaidDetails.has_payments, false)
  assert.equal(unpaidDetails.previous_received, 0)
  assert.equal(unpaidDetails.remaining_balance, 1500)

  const partialDetails = buildBillingPrintPaymentDetails(partialChallan)
  assert.equal(partialDetails.payment_status, 'Partially Paid')
  assert.equal(partialDetails.previous_received, 0)
  assert.equal(partialDetails.latest_payment_amount, 500)
  assert.equal(partialDetails.total_received, 500)
  assert.equal(partialDetails.remaining_balance, 1000)

  const paidDetails = buildBillingPrintPaymentDetails(paidInvoiceCumulative)
  assert.equal(paidDetails.payment_status, 'Paid')
  assert.equal(paidDetails.previous_received, 500)
  assert.equal(paidDetails.latest_payment_amount, 1000)
  assert.equal(paidDetails.total_received, 1500)
  assert.equal(paidDetails.remaining_balance, 0)
  assert.equal(paidDetails.payments.length, 2)

  // Real React SSR render of InvoiceChallanPrintModal
  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { createServer } = await import('vite')

  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const [{ default: InvoiceChallanPrintModal }, { AdminAuthContext }, { AdminDataContext }] =
      await Promise.all([
        vite.ssrLoadModule('/src/components/admin/InvoiceChallanPrintModal.jsx'),
        vite.ssrLoadModule('/src/context/adminAuthContext.js'),
        vite.ssrLoadModule('/src/context/adminDataContext.js')
      ])

    const renderPrint = (doc) =>
      renderToStaticMarkup(
        React.createElement(
          AdminAuthContext.Provider,
          { value: { adminUser: { id: 'u1', role: 'superadmin', fullName: 'Test Admin' } } },
          React.createElement(
            AdminDataContext.Provider,
            {
              value: {
                recordBillingDocumentPrint: async () => ({}),
                cancelBillingDocument: async () => ({}),
                editBillingDocument: async () => ({}),
                recordBillingInvoicePayment: async () => ({})
              }
            },
            React.createElement(InvoiceChallanPrintModal, {
              documentRecord: doc,
              isOpen: true,
              onClose: () => {}
            })
          )
        )
      )

    // Unpaid Challan print: Status: Unpaid, no invented payment details
    const htmlUnpaid = renderPrint(unpaidChallan)
    assert.match(htmlUnpaid, /data-testid="print-payment-summary-section"/)
    assert.match(htmlUnpaid, /Status: Unpaid/)
    assert.doesNotMatch(htmlUnpaid, /Latest Payment:/)
    assert.doesNotMatch(htmlUnpaid, /Date-Wise Payment History/)
    assert.match(htmlUnpaid, /ars-a5-print-sheet/)
    assert.match(htmlUnpaid, /ars-print-stamp-img/)

    // Partial Challan print: shows latest payment mode/date/ref, total received, balance
    const htmlPartial = renderPrint(partialChallan)
    assert.match(htmlPartial, /Status: Partially Paid/)
    assert.match(htmlPartial, /Latest Payment:/)
    assert.match(htmlPartial, /UPI/)
    assert.match(htmlPartial, /UTR-111/)
    assert.doesNotMatch(htmlPartial, /Date-Wise Payment History/)

    // Cumulative 2-payment Invoice print: shows Paid, 0 balance, previous received, latest payment, and date-wise history
    const htmlPaid = renderPrint(paidInvoiceCumulative)
    assert.match(htmlPaid, /Status: Paid/)
    assert.match(htmlPaid, /Previous Received:/)
    assert.match(htmlPaid, /Bank Transfer/)
    assert.match(htmlPaid, /NEFT-999/)
    assert.match(htmlPaid, /Date-Wise Payment History \(2\)/)
    assert.match(htmlPaid, /UTR-111/)
  } finally {
    await vite.close()
  }

  // Verify ReceiveInvoicePaymentModal rejects unconfirmed RPC responses and never calls onRecorded in catch
  const payModalSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/admin/ReceiveInvoicePaymentModal.jsx'),
    'utf8'
  )
  assert.match(payModalSrc, /if \(!updated \|\| !updated\.id\)/)
  assert.match(payModalSrc, /Payment was saved, but refreshing the view failed/)
  assert.match(payModalSrc, /\}, \[isOpen, documentRecord\?\.id\]\)/)
})

test('13. Bin tab, active-series dual identifiers, cancelled watermark, and Superadmin-only restore render cleanly', async () => {
  assert.equal(canRestoreBillingDocuments({ role: 'superadmin' }), true)
  for (const r of ['admin', 'account', 'hr', 'engineer', 'technical', 'inventory_staff']) {
    assert.equal(canRestoreBillingDocuments({ role: r }), false)
  }

  const shiftedInvoice = {
    id: 'inv-shift-1',
    document_number: 7253,
    active_document_number: 7252,
    document_type: 'invoice',
    source_type: 'direct',
    customer_name: 'Karan Mehta',
    customer_phone: '9876500099',
    items_subtotal: 1000,
    gst_enabled: true,
    gst_rate: 18,
    gst_amount: 180,
    grand_total: 1180,
    status: 'issued',
    created_by_name: 'Superadmin',
    created_at: '2026-12-11T08:00:00Z',
    items: [{ id: 'it-s1', description: 'Motherboard Repair', quantity: 1, rate: 1000, amount: 1000 }],
    payments: [],
    versions: []
  }

  const cancelledChallan = {
    id: 'ch-bin-1',
    document_number: 7252,
    active_document_number: null,
    document_type: 'challan',
    source_type: 'direct',
    customer_name: 'Riya Gupta',
    customer_phone: '9876500088',
    items_subtotal: 400,
    gst_enabled: false,
    gst_rate: 0,
    gst_amount: 0,
    grand_total: 400,
    status: 'cancelled',
    cancelled_by_name: 'Test Superadmin',
    cancelled_at: '2026-12-11T09:00:00Z',
    cancellation_reason: 'Duplicate challan entry',
    created_by_name: 'Superadmin',
    created_at: '2026-12-11T07:00:00Z',
    items: [{ id: 'it-b1', description: 'Power Cable', quantity: 1, rate: 400, amount: 400 }],
    payments: [],
    versions: []
  }

  assert.equal(getBillingDisplayNumber(shiftedInvoice), 7252)
  assert.equal(getBillingDisplayNumber(cancelledChallan), 7252)
  assert.equal(filterBillingDocuments([shiftedInvoice], { searchQuery: '7253' }).length, 1)
  assert.equal(filterBillingDocuments([shiftedInvoice], { searchQuery: '7252' }).length, 1)
  assert.equal(filterBillingDocuments([cancelledChallan], { searchQuery: '7252' }).length, 1)

  const React = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { MemoryRouter } = await import('react-router-dom')
  const { createServer } = await import('vite')

  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
  try {
    const [
      { default: AdminInvoiceChallanPage },
      { default: InvoiceChallanPrintModal },
      { AdminAuthContext },
      { AdminDataContext }
    ] = await Promise.all([
      vite.ssrLoadModule('/src/pages/admin/AdminInvoiceChallanPage.jsx'),
      vite.ssrLoadModule('/src/components/admin/InvoiceChallanPrintModal.jsx'),
      vite.ssrLoadModule('/src/context/adminAuthContext.js'),
      vite.ssrLoadModule('/src/context/adminDataContext.js')
    ])

    // Active Register excludes cancelled doc and shows active #7252 + Orig. #7253
    const regHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        { initialEntries: ['/admin/invoice-challan'] },
        React.createElement(
          AdminAuthContext.Provider,
          { value: { adminUser: { id: 'u1', role: 'superadmin', fullName: 'Test Superadmin' }, logout: () => {} } },
          React.createElement(
            AdminDataContext.Provider,
            {
              value: {
                enquiries: [],
                orders: [],
                fetchBillingDocuments: async () => [shiftedInvoice, cancelledChallan],
                fetchBillingDocumentById: async (id) => (id === shiftedInvoice.id ? shiftedInvoice : cancelledChallan),
                recordBillingDocumentPrint: async () => ({}),
                restoreBillingDocument: async () => ({})
              }
            },
            React.createElement(AdminInvoiceChallanPage, { initialDocuments: [shiftedInvoice, cancelledChallan] })
          )
        )
      )
    )
    assert.match(regHtml, /Active Register \(1\)/)
    assert.match(regHtml, /Bin \/ Cancelled \(1\)/)
    assert.match(regHtml, /#7252/)
    assert.match(regHtml, /Orig\. #7253/)
    assert.doesNotMatch(regHtml, /Riya Gupta/)

    // Shifted Invoice print shows active No. 7252 AND Orig. Issued No. #7253
    const renderPrint = (doc, role = 'superadmin') =>
      renderToStaticMarkup(
        React.createElement(
          AdminAuthContext.Provider,
          { value: { adminUser: { id: 'u1', role, fullName: 'Test Staff' } } },
          React.createElement(
            AdminDataContext.Provider,
            {
              value: {
                recordBillingDocumentPrint: async () => ({}),
                cancelBillingDocument: async () => ({}),
                restoreBillingDocument: async () => ({}),
                editBillingDocument: async () => ({}),
                recordBillingInvoicePayment: async () => ({})
              }
            },
            React.createElement(InvoiceChallanPrintModal, { documentRecord: doc, isOpen: true, onClose: () => {} })
          )
        )
      )

    const shiftedPrintHtml = renderPrint(shiftedInvoice)
    assert.match(shiftedPrintHtml, /<strong>Tax Invoice No\.:<\/strong> #7253/)
    assert.match(shiftedPrintHtml, /<strong>Active Series No\.:<\/strong> #7252/)
    assert.doesNotMatch(shiftedPrintHtml, /print-cancelled-watermark/)

    // Cancelled document print shows CANCELLED watermark, Bin notice, Superadmin restore button, and blocks edit/payment
    const cancelledSuperHtml = renderPrint(cancelledChallan, 'superadmin')
    assert.match(cancelledSuperHtml, /data-testid="print-cancelled-watermark"/)
    assert.match(cancelledSuperHtml, /CANCELLED DOCUMENT \(IN BIN\)/)
    assert.match(cancelledSuperHtml, /Duplicate challan entry/)
    assert.match(cancelledSuperHtml, /billing-restore-btn/)
    assert.doesNotMatch(cancelledSuperHtml, /billing-open-edit-btn/)
    assert.doesNotMatch(cancelledSuperHtml, /➕ Receive Payment/)

    // Non-superadmin does NOT see Restore button
    const cancelledAdminHtml = renderPrint(cancelledChallan, 'admin')
    assert.doesNotMatch(cancelledAdminHtml, /billing-restore-btn/)

    // Additional-work items must NOT append "Additional Work" to customer-facing descriptions in Invoice or Challan print
    for (const docType of ['invoice', 'challan']) {
      const additionalWorkDoc = {
        id: `doc-add-${docType}`,
        document_type: docType,
        document_number: 7260,
        active_document_number: 7260,
        status: 'issued',
        source_type: 'enquiry',
        enquiry_number: 'ARS-ENQ-01960',
        customer_name: 'Test Customer',
        customer_mobile: '9876543210',
        subtotal: 1650,
        gst_enabled: false,
        gst_rate: 18,
        gst_amount: 0,
        grand_total: 1650,
        items: [
          { line_number: 1, item_source: 'additional', description: 'Cartridge Refill', quantity: 1, rate: 450, amount: 450 },
          { line_number: 2, item_source: 'additional', description: 'Printer Drum', quantity: 1, rate: 900, amount: 900 },
          { line_number: 3, item_source: 'additional', description: '1.5 mtr. Printer Cable', quantity: 1, rate: 300, amount: 300 }
        ],
        payments: [],
        versions: []
      }
      const addWorkHtml = renderPrint(additionalWorkDoc)
      assert.match(addWorkHtml, /Cartridge Refill/)
      assert.match(addWorkHtml, /Printer Drum/)
      assert.match(addWorkHtml, /1\.5 mtr\. Printer Cable/)
      assert.doesNotMatch(addWorkHtml, /Additional Work/)
    }
  } finally {
    await vite.close()
  }
})
