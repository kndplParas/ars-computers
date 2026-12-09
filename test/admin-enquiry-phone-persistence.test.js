import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveCustomerPhone,
  resolveCustomerEmail,
  normalizeAdminEnquiryRow,
  buildAdminEnquiryDetailsPatch
} from '../src/utils/customerDispatchFormatter.js'
import { aggregateCustomers } from '../src/utils/customerCrmAggregator.js'

test('buildAdminEnquiryDetailsPatch preserves entered mobile number and optional email for update_enquiry_details RPC', () => {
  const patchPhoneOnly = buildAdminEnquiryDetailsPatch({
    enquiryId: 'enq-101',
    phone: '9876543210',
    email: null,
    contact_info: '9876543210',
    company: 'Acme Corp',
    address: 'Dehradun',
    service_requested: 'Service: Laptop (Repair)',
    enquiry_type: 'service_request',
    service_details: { mobile_number: '9876543210', product_category: 'Laptop' }
  })

  assert.equal(patchPhoneOnly.p_enquiry_id, 'enq-101')
  assert.equal(patchPhoneOnly.p_customer_phone, '9876543210')
  assert.equal(patchPhoneOnly.p_customer_email, null)
  assert.equal(patchPhoneOnly.p_company, 'Acme Corp')

  const patchWithEmail = buildAdminEnquiryDetailsPatch({
    enquiryId: 'enq-102',
    phone: undefined,
    email: undefined,
    contact_info: '9568208474 | client@example.com',
    service_details: { product_category: 'CCTV Camera' }
  })

  assert.equal(patchWithEmail.p_customer_phone, '9568208474')
  assert.equal(patchWithEmail.p_customer_email, 'client@example.com')
})

test('End-to-end admin enquiry creation -> update_enquiry_details -> loadAdminEnquiries preserves mobile number after refresh', () => {
  // 1. Simulate create_customer_enquiry DB insert
  const dbRow = {
    id: 'enq-201',
    enquiry_number: 'ARS-ENQ-01958',
    name: 'Rahul Sharma',
    contact_info: '9876543210 | rahul@example.com',
    customer_phone: null,
    customer_email: null,
    category_interest: 'Service: Laptop',
    message: '[SERVICE & REPAIR REQUEST]',
    status: 'new'
  }

  // 2. Simulate createAdminEnquiry follow-up update_enquiry_details RPC call
  const patch = buildAdminEnquiryDetailsPatch({
    enquiryId: dbRow.id,
    phone: '9876543210',
    email: 'rahul@example.com',
    contact_info: dbRow.contact_info,
    service_details: { mobile_number: '9876543210', email: 'rahul@example.com' }
  })

  // Apply update_enquiry_details SQL behavior
  const updatedDbRow = {
    ...dbRow,
    customer_phone: patch.p_customer_phone ?? dbRow.customer_phone,
    customer_email: patch.p_customer_email ?? dbRow.customer_email,
    contact_info:
      patch.p_customer_phone && patch.p_customer_email
        ? `${patch.p_customer_phone} | ${patch.p_customer_email}`
        : patch.p_customer_phone || patch.p_customer_email || 'Not Provided',
    service_details: patch.p_service_details
  }

  // 3. Simulate loadAdminEnquiries after page refresh
  const uiRow = normalizeAdminEnquiryRow(updatedDbRow)

  assert.equal(uiRow.customer_phone, '9876543210')
  assert.equal(uiRow.phone, '9876543210')
  assert.equal(uiRow.customer_email, 'rahul@example.com')
  assert.equal(uiRow.email, 'rahul@example.com')
  assert.equal(resolveCustomerPhone(uiRow), '9876543210')
  assert.equal(resolveCustomerEmail(uiRow), 'rahul@example.com')

  // 4. Verify duplicate customer detection still aggregates on normalized phone
  const customers = aggregateCustomers({ enquiries: [uiRow], orders: [], regularCustomers: [] })
  assert.equal(customers.length, 1)
  assert.equal(customers[0].normalizedPhone, '9876543210')
})

test('normalizeAdminEnquiryRow prioritizes updated customer_phone over stale legacy phone and respects cleared email', () => {
  const rowAfterPhoneEdit = normalizeAdminEnquiryRow({
    id: 'enq-301',
    name: 'Test Customer',
    phone: '9000000001', // stale legacy field
    customer_phone: '9811122233', // updated by update_enquiry_details
    email: 'old@example.com', // stale legacy field
    customer_email: null, // cleared
    contact_info: '9811122233'
  })

  assert.equal(rowAfterPhoneEdit.phone, '9811122233')
  assert.equal(rowAfterPhoneEdit.customer_phone, '9811122233')
  assert.equal(rowAfterPhoneEdit.email, null)
  assert.equal(rowAfterPhoneEdit.customer_email, null)
  assert.equal(resolveCustomerPhone(rowAfterPhoneEdit), '9811122233')
  assert.equal(resolveCustomerEmail(rowAfterPhoneEdit), null)
})
