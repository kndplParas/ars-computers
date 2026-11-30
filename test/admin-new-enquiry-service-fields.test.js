import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { parseServiceEnquiry } from '../src/utils/serviceEnquiryHelper.js'

test('Suite 1: Admin CreateEnquiryModal field and label parity with public Service Form', async (t) => {
  const modalPath = path.resolve('src/components/admin/CreateEnquiryModal.jsx')
  assert.ok(fs.existsSync(modalPath), 'CreateEnquiryModal.jsx must exist')

  const code = fs.readFileSync(modalPath, 'utf8')

  await t.test('Section 1: Customer & Contact Details matches exact fields and labels', () => {
    assert.match(code, /Full Name/i)
    assert.match(code, /Mobile Number/i)
    assert.match(code, /Email Address/i)
    assert.match(code, /Customer Type/i)
    assert.match(code, /Company \/ Organization/i)
    assert.match(code, /sr-customer-name/i)
    assert.match(code, /sr-mobile-number/i)
    assert.match(code, /sr-email/i)
    assert.match(code, /sr-customer-type/i)
  })

  await t.test('Section 2: Product & Hardware Details matches exact fields and labels', () => {
    assert.match(code, /Product Category/i)
    assert.match(code, /Request Type/i)
    assert.match(code, /Brand \/ Manufacturer/i)
    assert.match(code, /Model Number/i)
    assert.match(code, /Serial Number \(S\/N\)/i)
    assert.match(code, /Invoice Reference/i)
    assert.match(code, /Estimated Purchase Date/i)
    assert.match(code, /sr-product-category/i)
    assert.match(code, /sr-request-type/i)
    assert.match(code, /sr-brand/i)
    assert.match(code, /sr-model-number/i)
    assert.match(code, /sr-serial-number/i)
    assert.match(code, /sr-invoice-number/i)
    assert.match(code, /sr-purchase-date/i)
  })

  await t.test('Section 3: Problem & Diagnostics includes CCTV and Computer diagnostic indicators', () => {
    // CCTV specifics
    assert.match(code, /CCTV Surveillance Diagnostics/i)
    assert.match(code, /Number of Installed Cameras/i)
    assert.match(code, /DVR \/ NVR Model &amp; Channels|DVR \/ NVR Model & Channels/i)
    assert.match(code, /Camera Offline \/ "No Video"/i)
    assert.match(code, /Remote Mobile App Disconnected/i)
    assert.match(code, /Recording \/ Playback Error/i)
    assert.match(code, /Cabling \/ Connector Damage/i)
    assert.match(code, /SMPS Power Supply Failure/i)
    assert.match(code, /PoE Switch \/ IP Conflict/i)

    // Computer / Laptop specifics
    assert.match(code, /Computer &amp; Laptop Diagnostic Indicators|Computer & Laptop Diagnostic Indicators/i)
    assert.match(code, /Boot Failure \/ No Power/i)
    assert.match(code, /Display Lines \/ Screen Artifacts/i)
    assert.match(code, /Overheating \/ Loud Fan/i)
    assert.match(code, /Extreme Slowdown \/ Freezing/i)
    assert.match(code, /Blue Screen \(BSOD\) \/ Boot Loop/i)
    assert.match(code, /Critical Data Recovery Needed/i)
    assert.match(code, /Component Upgrade \/ Replacement/i)

    // Problem description
    assert.match(code, /Detailed Problem Description/i)
    assert.match(code, /sr-problem-desc/i)
  })

  await t.test('Section 4: Service Location matches public form options and inputs', () => {
    assert.match(code, /On-Site Field Visit/i)
    assert.match(code, /In-Shop Carry-In/i)
    assert.match(code, /Preferred Visit Date/i)
    assert.match(code, /On-Site Address \/ Office Location/i)
    assert.match(code, /sr-visit-date/i)
    assert.match(code, /sr-site-address/i)
  })

  await t.test('Section 5: Attachment & Submit includes file upload, preview, and dropzone', () => {
    assert.match(code, /Attachment &amp; Submit|Attachment & Submit/i)
    assert.match(code, /sr-file-attachment/i)
    assert.match(code, /Click to attach a hardware photo or screenshot/i)
    assert.match(code, /Supported: JPEG, PNG, WEBP or PDF/i)
    assert.match(code, /handleFileChange/i)
    assert.match(code, /handleRemoveFile/i)
  })
})

test('Suite 2: Service Enquiry Parser extracts all submitted fields properly', async (t) => {
  const sampleFormattedMessage = [
    '[SERVICE & REPAIR REQUEST]',
    '• Ticket Ref: ARS-SR-20261128-4421',
    '• Customer Type: Commercial',
    '• Company: Apex Solutions Pvt Ltd',
    '• Product: Laptop (Repair/Fault Diagnosis)',
    '• Brand / Model: Dell / Latitude 3440',
    '• Serial No: DL987654 | Invoice: INV-2026-991',
    '• Purchase Date: 2026-03-15',
    '• Location: On-site (Tech Park, Sector 62, Noida)',
    '• Preferred Visit Date: 2026-11-30',
    '• Diagnostics: Boot Failure / No Power, Overheating / Loud Fan',
    '• Problem Description:',
    'Laptop suddenly shuts down under heavy processing and power LED blinks amber.',
    '• Attachment: https://example.com/storage/requests/sample-error.jpg'
  ].join('\n')

  const parsed = parseServiceEnquiry({
    category_interest: 'Service: Laptop',
    message: sampleFormattedMessage
  })

  await t.test('Correctly identifies service request', () => {
    assert.equal(parsed.isService, true)
    assert.equal(parsed.ticketNumber, 'ARS-SR-20261128-4421')
    assert.equal(parsed.customerType, 'Commercial')
    assert.equal(parsed.company, 'Apex Solutions Pvt Ltd')
    assert.equal(parsed.requestType, 'Repair/Fault Diagnosis')
    assert.equal(parsed.brandModel, 'Dell / Latitude 3440')
    assert.equal(parsed.serialInvoice, 'DL987654 | Invoice: INV-2026-991')
    assert.equal(parsed.purchaseDate, '2026-03-15')
    assert.equal(parsed.preferredVisitDate, '2026-11-30')
    assert.equal(parsed.diagnosticsSummary, 'Boot Failure / No Power, Overheating / Loud Fan')
    assert.equal(parsed.attachmentUrl, 'https://example.com/storage/requests/sample-error.jpg')
    assert.equal(parsed.problemDescription, 'Laptop suddenly shuts down under heavy processing and power LED blinks amber.')
  })

  await t.test('Correctly parses structured service_details JSONB if provided', () => {
    const parsedFromDetails = parseServiceEnquiry({
      service_details: {
        ticket_number: 'ARS-SR-20261128-9999',
        customer_type: 'Individual',
        company: 'Freelance Studio',
        product_category: 'CCTV Camera',
        request_type: 'AMC/Preventive Maintenance',
        brand: 'Hikvision',
        model_number: 'DS-2CD2143G2-I',
        serial_number: 'HK888123',
        invoice_number: 'INV-2025-110',
        purchase_date: '2025-05-10',
        service_location: 'On-site',
        site_address: 'Main Market, Haldwani',
        preferred_visit_date: '2026-12-05',
        device_details: {
          issue_camera_offline: true,
          issue_remote_viewing: true
        },
        attachment_url: 'https://example.com/storage/requests/cctv-fault.png',
        problem_description: 'Camera 3 and 4 show black screen on mobile app.'
      }
    })

    assert.equal(parsedFromDetails.isService, true)
    assert.equal(parsedFromDetails.ticketNumber, 'ARS-SR-20261128-9999')
    assert.equal(parsedFromDetails.customerType, 'Individual')
    assert.equal(parsedFromDetails.company, 'Freelance Studio')
    assert.equal(parsedFromDetails.productCategory, 'CCTV Camera')
    assert.equal(parsedFromDetails.brandModel, 'Hikvision / DS-2CD2143G2-I')
    assert.equal(parsedFromDetails.serialInvoice, 'HK888123 | Invoice: INV-2025-110')
    assert.equal(parsedFromDetails.attachmentUrl, 'https://example.com/storage/requests/cctv-fault.png')
    assert.match(parsedFromDetails.diagnosticsSummary, /camera offline/i)
    assert.match(parsedFromDetails.diagnosticsSummary, /remote viewing/i)
  })
})

test('Suite 3: AdminEnquiriesPage rendering of complete service enquiry specifications', async (t) => {
  const pagePath = path.resolve('src/pages/admin/AdminEnquiriesPage.jsx')
  const pageCode = fs.readFileSync(pagePath, 'utf8')

  await t.test('Renders Service / Repair Specifications panel with all fields', () => {
    assert.match(pageCode, /Service \/ Repair Specifications/i)
    assert.match(pageCode, /Customer Type/i)
    assert.match(pageCode, /Product Category/i)
    assert.match(pageCode, /Request Type/i)
    assert.match(pageCode, /Brand &amp; Model|Brand & Model/i)
    assert.match(pageCode, /Serial \/ Invoice/i)
    assert.match(pageCode, /Purchase Date/i)
    assert.match(pageCode, /Service Location/i)
    assert.match(pageCode, /Preferred Visit Date/i)
    assert.match(pageCode, /Diagnostic Symptoms/i)
    assert.match(pageCode, /Problem Description \/ Customer Note/i)
  })

  await t.test('Renders attached hardware photo / document link if present', () => {
    assert.match(pageCode, /Attached Photo \/ Document/i)
    assert.match(pageCode, /View Attached Hardware Photo \/ Document/i)
  })
})
