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
  canCancelBillingDocuments,
  computeChallanOnePageFit,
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
  assert.match(printModalSource, /assets\/ars_computers_stamp_cleaned\.png/)
  assert.match(printModalSource, /Authorized Stamp &amp; Signature/)
  assert.doesNotMatch(printModalSource, /Official Stamp Placeholder/i)
  assert.match(printModalSource, /E\.&amp; O\.E\./)
  assert.match(printModalSource, /Boolean\(documentRecord\.gst_enabled\)/)
  assert.doesNotMatch(printModalSource, /Received By/i)

  // Print isolation, A5 print CSS rules (148mm x 210mm Portrait, 8mm margin, 34mm stamp, exact colors)
  assert.match(printModalSource, /createPortal/)
  assert.match(printModalSource, /ars-billing-print-active/)
  assert.match(printModalSource, /ars-a5-print-sheet--challan/)
  assert.match(appCssSource, /body\.ars-billing-print-active #root/)
  assert.match(appCssSource, /size:\s*A5 portrait;/)
  assert.match(appCssSource, /margin:\s*8mm;/)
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

  // Create modal GST default OFF & no custom GST % input
  assert.match(createModalSource, /useState\(false\)/)
  assert.match(createModalSource, /Include 18% GST/)
  assert.match(registerPageSource, /canCancelBillingDocuments/)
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
  assert.match(printModalSource, /Additional Work/)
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
  // Simulate realistic measured heights at 132mm A5 width for 1, 5, 10, 20, 30 items
  const scenarios = [
    { itemCount: 1, contentHeightPx: 460, expectScaling: false, expectCompact: false },
    { itemCount: 5, contentHeightPx: 590, expectScaling: false, expectCompact: false },
    { itemCount: 10, contentHeightPx: 690, expectScaling: false, expectCompact: true },
    { itemCount: 20, contentHeightPx: 920, expectScaling: true, expectCompact: true },
    { itemCount: 30, contentHeightPx: 1180, expectScaling: true, expectCompact: true }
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
  assert.match(printModalSource, /ars-invoice-fit-frame/)
  assert.match(appCssSource, /ars-challan-print-fitted/)
  assert.match(appCssSource, /--ars-challan-frame-height/)
  assert.match(appCssSource, /--ars-challan-scale/)
})
