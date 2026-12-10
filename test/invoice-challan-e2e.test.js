import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canViewBillingDocuments,
  canCreateBillingDocuments,
  canCancelBillingDocuments,
  isBillingDocumentInScope,
  calculateBillingLineAmount,
  calculateBillingTotals,
  extractEnquirySnapshotForBilling,
  buildBillingItemsFromEnquiry,
  parseOriginalEnquiryWorkSnapshot,
  validateBillingDocumentInput,
  filterBillingDocuments
} from '../src/utils/invoiceChallanHelper.js'

function createInMemoryBillingBackend(enquiriesSeed) {
  let seq = 7250
  const docs = []
  const auditLogs = []
  const enquiries = structuredClone(enquiriesSeed)

  function createDoc(actor, input) {
    if (!canCreateBillingDocuments(actor)) {
      throw new Error('Access denied: create restricted to superadmin, admin, account, hr.')
    }
    if (input.client_token) {
      const replay = docs.find((d) => d.client_token === input.client_token)
      if (replay) return structuredClone(replay)
    }
    const validation = validateBillingDocumentInput(input)
    if (!validation.valid) {
      throw new Error(Object.values(validation.errors)[0])
    }

    let enqSnap = null
    if (input.source_type === 'enquiry') {
      const enq = enquiries.find((e) => e.id === input.enquiry_id)
      if (!enq) throw new Error('Enquiry not found')
      enqSnap = extractEnquirySnapshotForBilling(enq)
    }

    seq += 1
    const computedItems = validation.normalizedItems.map((it, idx) => ({
      id: `item-${seq}-${idx + 1}`,
      line_order: idx + 1,
      ...it,
      amount: calculateBillingLineAmount(it.quantity, it.rate)
    }))
    const totals = calculateBillingTotals(computedItems, Boolean(input.gst_enabled))

    const record = {
      id: `doc-${seq}`,
      document_number: seq,
      document_type: input.document_type,
      source_type: input.source_type,
      enquiry_id: input.source_type === 'enquiry' ? input.enquiry_id : null,
      enquiry_number_snapshot: enqSnap ? enqSnap.enquiry_number : null,
      customer_name: enqSnap ? enqSnap.customer_name : input.customer_name.trim(),
      customer_phone: enqSnap ? enqSnap.customer_phone : input.customer_phone || null,
      customer_email: enqSnap ? enqSnap.customer_email : input.customer_email || null,
      customer_company: enqSnap ? enqSnap.customer_company : input.customer_company || null,
      customer_address: enqSnap ? enqSnap.customer_address : input.customer_address || null,
      original_work_summary: enqSnap ? enqSnap.original_work_summary : input.original_work_summary || null,
      ...totals,
      status: 'issued',
      client_token: input.client_token || null,
      created_by: actor.id,
      created_by_name: actor.fullName,
      created_by_role: actor.role,
      created_at: new Date().toISOString(),
      items: computedItems
    }
    docs.unshift(record)
    auditLogs.push({ action: 'INSERT', document_number: seq, actor_role: actor.role })
    return structuredClone(record)
  }

  function listDocs(actor, filters = {}) {
    if (!canViewBillingDocuments(actor)) {
      throw new Error('Access denied')
    }
    const scoped = docs.filter((d) => isBillingDocumentInScope(actor, d, enquiries))
    return filterBillingDocuments(scoped, filters)
  }

  function cancelDoc(actor, documentId, reason) {
    if (!canCancelBillingDocuments(actor)) {
      throw new Error('Access denied: cancel restricted to superadmin.')
    }
    if (!reason || reason.trim().length < 5) {
      throw new Error('Cancellation reason required.')
    }
    const target = docs.find((d) => d.id === documentId)
    if (!target) throw new Error('Not found')
    if (target.status === 'cancelled') throw new Error('Already cancelled')
    target.status = 'cancelled'
    target.cancellation_reason = reason.trim()
    target.cancelled_by = actor.id
    target.cancelled_at = new Date().toISOString()
    auditLogs.push({ action: 'STATUS_CHANGE', document_number: target.document_number, reason })
    return structuredClone(target)
  }

  function deleteDocAttempt() {
    throw new Error('Immutability violation: Billing documents cannot be deleted; document numbers are permanent.')
  }

  return { createDoc, listDocs, cancelDoc, deleteDocAttempt, enquiries, auditLogs }
}

test('End-to-End Validation: 4 creation flows, shared 7251+ numbering, GST, snapshot immutability, cancellation, and all 7 roles', () => {
  const users = {
    superadmin: { id: 'u-sup', role: 'superadmin', fullName: 'Ankit' },
    admin: { id: 'u-adm', role: 'admin', fullName: 'Admin One' },
    account: { id: 'u-acc', role: 'account', fullName: 'Accountant' },
    hr: { id: 'u-hr', role: 'hr', fullName: 'HR' },
    engineer: { id: 'u-eng1', role: 'engineer', fullName: 'Eng 1' },
    technical: { id: 'u-tec1', role: 'technical', fullName: 'Tech 1' },
    inventory_staff: { id: 'u-inv', role: 'inventory_staff', fullName: 'Inventory' }
  }

  const backend = createInMemoryBillingBackend([
    {
      id: 'enq-1',
      enquiry_number: 'ARS-ENQ-01970',
      customer_name: 'Deepesh Ji',
      customer_phone: '7015803125',
      company: 'Quality Office',
      status: 'in_progress',
      assigned_employee_id: 'u-eng1',
      service_requested: 'Service: Laptop (Repair/Fault Diagnosis)',
      service_details: {
        product_category: 'Laptop',
        brand: 'HP',
        model_number: 'ProBook 450 G8',
        serial_number: '5CD12345',
        problem_description: 'No display and battery swelling'
      }
    },
    {
      id: 'enq-2',
      enquiry_number: 'ARS-ENQ-01971',
      customer_name: 'Other Client',
      customer_phone: '9999988888',
      status: 'in_progress',
      assigned_employee_id: 'u-eng-other',
      service_requested: 'Printer Repair',
      message: 'Paper jam'
    }
  ])

  // 1. Invoice from existing Enquiry (7251) with GST ON (18%) + additional item
  const enq1 = backend.enquiries[0]
  const baseItems = buildBillingItemsFromEnquiry(enq1, [
    { item_name: 'Laptop Charger / Adapter', quantity: 1, condition: 'Working', serial_or_identifier: 'HP-65W' }
  ])
  baseItems[0].rate = 800
  baseItems.push({
    localId: 'add-1',
    item_source: 'additional',
    description: 'HP Original Battery Replacement',
    quantity: 1,
    rate: 3200,
    selected: true
  })

  const doc7251 = backend.createDoc(users.admin, {
    document_type: 'invoice',
    source_type: 'enquiry',
    enquiry_id: enq1.id,
    customer_name: enq1.customer_name,
    gst_enabled: true,
    items: baseItems,
    client_token: 'tok-7251'
  })
  assert.equal(doc7251.document_number, 7251)
  assert.equal(doc7251.items_subtotal, 4000)
  assert.equal(doc7251.gst_amount, 720)
  assert.equal(doc7251.grand_total, 4720)

  // Duplicate submission with same client_token returns 7251 without advancing sequence
  const replay7251 = backend.createDoc(users.admin, {
    document_type: 'invoice',
    source_type: 'enquiry',
    enquiry_id: enq1.id,
    customer_name: enq1.customer_name,
    gst_enabled: true,
    items: baseItems,
    client_token: 'tok-7251'
  })
  assert.equal(replay7251.document_number, 7251)

  // 2. Second document (Challan) against SAME Enquiry (7252) with GST OFF
  const doc7252 = backend.createDoc(users.account, {
    document_type: 'challan',
    source_type: 'enquiry',
    enquiry_id: enq1.id,
    customer_name: enq1.customer_name,
    gst_enabled: false,
    items: [{ description: 'Loaner Adapter Issued', quantity: 1, rate: 0, item_source: 'additional', selected: true }]
  })
  assert.equal(doc7252.document_number, 7252)
  assert.equal(doc7252.gst_enabled, false)
  assert.equal(doc7252.gst_amount, 0)

  // 3. Direct Invoice without Enquiry (7253)
  const doc7253 = backend.createDoc(users.hr, {
    document_type: 'invoice',
    source_type: 'direct',
    customer_name: 'Walk-in Customer',
    customer_phone: '9876543210',
    gst_enabled: true,
    items: [{ description: 'SSD 512GB', quantity: 2, rate: 2500, selected: true }]
  })
  assert.equal(doc7253.document_number, 7253)
  assert.equal(doc7253.grand_total, 5900)

  // 4. Direct Challan without Enquiry (7254)
  const doc7254 = backend.createDoc(users.superadmin, {
    document_type: 'challan',
    source_type: 'direct',
    customer_name: 'Sidcul Plant',
    gst_enabled: false,
    items: [{ description: 'Cat6 Cable Box', quantity: 1, rate: 4500, selected: true }]
  })
  assert.equal(doc7254.document_number, 7254)

  // 5. Mutating original Enquiry later does NOT alter frozen snapshot on #7251
  enq1.customer_name = 'Changed Name'
  enq1.service_details.problem_description = 'Changed Problem'
  const parsedSnap = parseOriginalEnquiryWorkSnapshot(doc7251.original_work_summary)
  assert.equal(doc7251.customer_name, 'Deepesh Ji')
  assert.equal(parsedSnap.brand, 'HP')
  assert.equal(parsedSnap.model, 'ProBook 450 G8')
  assert.equal(parsedSnap.serial_number, '5CD12345')
  assert.equal(parsedSnap.problem_description, 'No display and battery swelling')

  // 6. Permissions enforcement
  assert.throws(() =>
    backend.createDoc(users.engineer, {
      document_type: 'invoice',
      source_type: 'direct',
      customer_name: 'Blocked',
      items: [{ description: 'Test', quantity: 1, rate: 100, selected: true }]
    })
  )
  assert.throws(() => backend.listDocs(users.inventory_staff))
  assert.throws(() => backend.cancelDoc(users.admin, doc7252.id, 'Not superadmin'))
  assert.throws(() => backend.cancelDoc(users.account, doc7252.id, 'Not superadmin'))

  // Engineer only sees enq-1 docs (7251, 7252), NOT direct docs (7253, 7254)
  const engVisible = backend.listDocs(users.engineer)
  assert.deepEqual(
    engVisible.map((d) => d.document_number).sort(),
    [7251, 7252]
  )

  // 7. Cancel #7252 (Superadmin only) and verify number is NEVER reused
  const cancelled7252 = backend.cancelDoc(users.superadmin, doc7252.id, 'Issued duplicate challan by mistake')
  assert.equal(cancelled7252.status, 'cancelled')
  assert.throws(() => backend.deleteDocAttempt())

  const doc7255 = backend.createDoc(users.superadmin, {
    document_type: 'challan',
    source_type: 'direct',
    customer_name: 'Next Customer',
    gst_enabled: false,
    items: [{ description: 'Mouse', quantity: 1, rate: 350, selected: true }]
  })
  assert.equal(doc7255.document_number, 7255)
})
