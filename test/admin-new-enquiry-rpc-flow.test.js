import test from 'node:test'
import assert from 'node:assert/strict'
import { parseServiceEnquiry } from '../src/utils/serviceEnquiryHelper.js'

test('Suite: Live-mode and Demo-mode Enquiry Creation & RPC Handshake Flow', async (t) => {
  await t.test('1. Mocked RPC Handshake: create_customer_enquiry followed by update_enquiry_details', async () => {
    const rpcCalls = []
    const fakeEnquiryId = '99999999-9999-4999-a999-999999999999'

    const mockSupabase = {
      rpc: async (fnName, params) => {
        rpcCalls.push({ fnName, params })
        if (fnName === 'create_customer_enquiry') {
          return {
            data: { id: fakeEnquiryId, enquiry_number: 'ARS-ENQ-88888' },
            error: null
          }
        }
        if (fnName === 'update_enquiry_details') {
          return {
            data: { success: true, enquiry_id: fakeEnquiryId },
            error: null
          }
        }
        return { data: null, error: new Error('Unknown RPC') }
      }
    }

    const isLiveDatabase = true

    const createAdminEnquirySimulated = async ({
      customer_name,
      contact_info,
      category_interest,
      message,
      phone,
      email,
      company,
      address,
      service_location: _service_location,
      enquiry_type = 'service_request',
      service_requested,
      service_details
    }) => {
      const cleanName = (customer_name || '').trim()
      const cleanContact = (contact_info || (phone && email ? `${phone} | ${email}` : phone || email || '')).replace(/\|\s*$/, '').trim()

      if (isLiveDatabase) {
        const { data, error } = await mockSupabase.rpc('create_customer_enquiry', {
          p_name: cleanName,
          p_contact_info: cleanContact,
          p_category_interest: category_interest || 'General IT Hardware Enquiry',
          p_message: message || 'Customer enquiry recorded by staff.'
        })
        if (error) throw error

        const rpcPayload = Array.isArray(data) ? data[0] : data
        const newId = rpcPayload?.id

        if (newId && (service_details || company || address || service_requested || enquiry_type)) {
          await mockSupabase.rpc('update_enquiry_details', {
            p_enquiry_id: newId,
            p_company: company || null,
            p_customer_address: address || null,
            p_service_requested: service_requested || null,
            p_enquiry_type: enquiry_type || 'service_request',
            p_service_details: service_details || null,
            p_edit_summary: 'Initial service specifications recorded during enquiry creation'
          })
        }
        return data
      }
    }

    const testServiceDetails = {
      ticket_number: 'ARS-SR-20261128-1234',
      customer_type: 'Commercial',
      company: 'ARS Enterprise Systems',
      product_category: 'CCTV Camera',
      brand: 'Hikvision',
      model_number: 'DS-2CD2043G2-I',
      serial_number: 'HK-9827361',
      invoice_number: 'INV-2026-0045',
      purchase_date: '2026-01-15',
      request_type: 'Repair/Fault Diagnosis',
      problem_description: 'Channels 1 and 2 offline, night vision IR LED flickering.',
      service_location: 'On-site',
      site_address: 'Plot 42, Electronics Zone, Bareilly',
      preferred_visit_date: '2026-11-30',
      attachment_url: 'https://storage.arscomputer.com/requests/test-cctv.jpg',
      device_details: {
        camera_count: '8',
        dvr_nvr_details: '8-Channel NVR',
        issue_camera_offline: true,
        issue_power: true
      },
      diagnostics: 'Cameras: 8, Camera Offline, Power / Adapter Failure'
    }

    const result = await createAdminEnquirySimulated({
      customer_name: 'Virendra Singh',
      contact_info: '9876543210 | virendra@arsenterprise.in',
      category_interest: 'Service: CCTV Camera',
      message: '[SERVICE & REPAIR REQUEST]\n• Ticket Ref: ARS-SR-20261128-1234\n• Company: ARS Enterprise Systems',
      phone: '9876543210',
      email: 'virendra@arsenterprise.in',
      company: 'ARS Enterprise Systems',
      address: 'Plot 42, Electronics Zone, Bareilly',
      service_location: 'On-site',
      enquiry_type: 'service_request',
      service_requested: 'Service: CCTV Camera (Repair/Fault Diagnosis)',
      service_details: testServiceDetails
    })

    assert.equal(result.id, fakeEnquiryId)
    assert.equal(rpcCalls.length, 2, 'Must invoke create_customer_enquiry then update_enquiry_details')

    // 1st RPC Call: create_customer_enquiry
    assert.equal(rpcCalls[0].fnName, 'create_customer_enquiry')
    assert.equal(rpcCalls[0].params.p_name, 'Virendra Singh')
    assert.equal(rpcCalls[0].params.p_contact_info, '9876543210 | virendra@arsenterprise.in')
    assert.equal(rpcCalls[0].params.p_category_interest, 'Service: CCTV Camera')

    // 2nd RPC Call: update_enquiry_details
    assert.equal(rpcCalls[1].fnName, 'update_enquiry_details')
    assert.equal(rpcCalls[1].params.p_enquiry_id, fakeEnquiryId)
    assert.equal(rpcCalls[1].params.p_company, 'ARS Enterprise Systems')
    assert.equal(rpcCalls[1].params.p_customer_address, 'Plot 42, Electronics Zone, Bareilly')
    assert.equal(rpcCalls[1].params.p_service_requested, 'Service: CCTV Camera (Repair/Fault Diagnosis)')
    assert.equal(rpcCalls[1].params.p_enquiry_type, 'service_request')
    assert.deepEqual(rpcCalls[1].params.p_service_details, testServiceDetails)
  })

  await t.test('2. Preservation and display verification via parseServiceEnquiry', () => {
    const testRecord = {
      id: 'test-enq-101',
      customer_name: 'Virendra Singh',
      company: 'ARS Enterprise Systems',
      customer_address: 'Plot 42, Electronics Zone, Bareilly',
      category_interest: 'Service: CCTV Camera',
      service_requested: 'Service: CCTV Camera (Repair/Fault Diagnosis)',
      enquiry_type: 'service_request',
      service_details: {
        ticket_number: 'ARS-SR-20261128-1234',
        customer_type: 'Commercial',
        company: 'ARS Enterprise Systems',
        product_category: 'CCTV Camera',
        brand: 'Hikvision',
        model_number: 'DS-2CD2043G2-I',
        serial_number: 'HK-9827361',
        invoice_number: 'INV-2026-0045',
        purchase_date: '2026-01-15',
        request_type: 'Repair/Fault Diagnosis',
        problem_description: 'Channels 1 and 2 offline, night vision IR LED flickering.',
        service_location: 'On-site',
        site_address: 'Plot 42, Electronics Zone, Bareilly',
        preferred_visit_date: '2026-11-30',
        attachment_url: 'https://storage.arscomputer.com/requests/test-cctv.jpg',
        device_details: {
          camera_count: '8',
          dvr_nvr_details: '8-Channel NVR',
          issue_camera_offline: true,
          issue_power: true
        },
        diagnostics: 'Cameras: 8, Camera Offline, Power / Adapter Failure'
      }
    }

    const sm = parseServiceEnquiry(testRecord)

    assert.equal(sm.isService, true)
    assert.equal(sm.ticketNumber, 'ARS-SR-20261128-1234')
    assert.equal(sm.customerType, 'Commercial')
    assert.equal(sm.company, 'ARS Enterprise Systems')
    assert.equal(sm.productCategory, 'CCTV Camera')
    assert.equal(sm.requestType, 'Repair/Fault Diagnosis')
    assert.equal(sm.brandModel, 'Hikvision / DS-2CD2043G2-I')
    assert.equal(sm.serialInvoice, 'HK-9827361 | Invoice: INV-2026-0045')
    assert.equal(sm.purchaseDate, '2026-01-15')
    assert.equal(sm.serviceLocation, 'On-site (Plot 42, Electronics Zone, Bareilly)')
    assert.equal(sm.preferredVisitDate, '2026-11-30')
    assert.equal(sm.attachmentUrl, 'https://storage.arscomputer.com/requests/test-cctv.jpg')
    assert.match(sm.diagnosticsSummary, /Camera Offline/i)
    assert.match(sm.diagnosticsSummary, /Power/i)
    assert.equal(sm.problemDescription, 'Channels 1 and 2 offline, night vision IR LED flickering.')
  })
})
