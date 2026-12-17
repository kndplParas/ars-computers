/**
 * ARS Computers — Admin Enquiries responsive layout tests.
 * Execution: node test/admin-enquiries-responsive.test.js
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')
const pagePath = path.join(projectRoot, 'src', 'pages', 'admin', 'AdminEnquiriesPage.jsx')
const cssPath = path.join(projectRoot, 'src', 'App.css')
const page = fs.readFileSync(pagePath, 'utf8')
const css = fs.readFileSync(cssPath, 'utf8')

let passed = 0
let failed = 0
const failures = []

function test(message, condition) {
  if (condition) {
    passed += 1
    console.log(`  PASS: ${message}`)
  } else {
    failed += 1
    failures.push(message)
    console.error(`  FAIL: ${message}`)
  }
}

console.log('====================================================================')
console.log('ARS Computers — Admin Enquiries Responsive Layout Tests')
console.log('====================================================================')

console.log('\n[Suite 1] Desktop table structure')
test('Enquiries table uses a named responsive wrapper and table class',
  page.includes('className="admin-table-container products-table-wrap enquiries-table-wrap"') &&
  page.includes('className="admin-data-table enquiries-data-table"'))
test('Enquiry ID, Customer/Company, Requirement, Message, Status and Submitted headings remain visible',
  page.includes('Enquiry ID') &&
  page.includes('Customer / Company') &&
  page.includes('Requirement') &&
  page.includes('Inbound Message Snippet') &&
  page.includes('Status') &&
  page.includes('Submitted'))
test('Enquiry IDs remain visible with a title fallback for truncation',
  page.includes('className="enquiry-id-badge" title={enq.id}') &&
  css.includes('.enquiries-table-wrap .enquiry-id-badge'))
test('Desktop Actions column is sticky to the right',
  css.includes('.enquiries-table-wrap .enquiry-actions-heading') &&
  css.includes('.enquiries-table-wrap .enquiry-actions-cell') &&
  /position:\s*sticky/.test(css) &&
  /right:\s*0/.test(css))
test('Sticky Actions cells are opaque and layered above horizontally scrolled content',
  css.includes('z-index: 3') &&
  css.includes('background: #ffffff') &&
  css.includes('box-shadow: -10px 0 16px rgba(15, 23, 42, 0.08)'))
test('Sticky Actions work for pending-rejection rows without hiding their amber context',
  css.includes('.row-pending-rejection .enquiry-actions-cell') &&
  css.includes('background: #fffbeb'))
test('Actions action groups wrap safely for approve/remove workflows',
  /\.enquiries-table-wrap\s+\.enquiry-actions-cell\s*>\s*div/.test(css) &&
  css.includes('flex-wrap: wrap'))
test('Desktop table uses natural column sizing and scrolls horizontally inside the container',
  css.includes('table-layout: auto') &&
  !css.includes('table-layout: fixed') &&
  css.includes('.enquiries-table-wrap') &&
  css.includes('overflow-x: auto'))
test('Message snippets remain inspectable instead of being removed',
  page.includes('className="enquiry-message-snippet"') &&
  page.includes('title={enq.message}') &&
  css.includes('.enquiry-message-snippet'))
test('No colgroup forces narrow columns; headings carry reasonable minimum widths',
  !page.includes('<colgroup>') &&
  ['enquiry-id-heading', 'enquiry-customer-heading', 'enquiry-requirement-heading',
    'enquiry-message-heading', 'enquiry-status-heading', 'enquiry-submitted-heading',
    'enquiry-actions-heading'].every((className) =>
    css.includes(`.enquiries-table-wrap .${className}`) && !page.includes(className + '-col')) &&
  css.includes('min-width'))
test('Headings keep the original readable size, height and never wrap vertically',
  css.includes('.enquiries-table-wrap .admin-data-table th') &&
  /font-size: 0\.74rem/.test(css) &&
  /white-space: nowrap/.test(css))
test('Header and body cells use the same original comfortable padding',
  /\.admin-data-table th \{[^}]*padding: 14px 18px/.test(css) &&
  /\.admin-data-table td \{[^}]*padding: 14px 18px/.test(css))
test('Rows keep a readable font size without compressed overrides',
  /\.admin-data-table \{[^}]*font-size: 0\.88rem/.test(css) &&
  !/(?:\.enquiries-table-wrap[^{}]*)\{[^}]*font-size: 0\.7rem/.test(css) &&
  !/(?:\.enquiries-table-wrap[^{}]*)\{[^}]*font-size: 0\.86rem/.test(css))
test('Actions column reserves a stable minimum width so View never collapses',
  css.includes('.enquiries-table-wrap .enquiry-actions-heading') &&
  css.includes('min-width: 190px'))

console.log('\n[Suite 2] Shared desktop and mobile View action')
const desktopViewClicks = page.match(/onClick={\(\) => handleOpenDetails\(enq\)}/g) || []
const mobileViewCalls = page.match(/handleOpenDetails\(enq\)/g) || []
test('View opens the existing enquiry details modal from table rows and cards',
  desktopViewClicks.length >= 5 && mobileViewCalls.length >= 6)
test('Desktop View button stays a direct visible action without horizontal dependency',
  css.includes('.enquiries-table-wrap .btn-action-icon.view-details-btn') &&
  css.includes('min-width: 78px') &&
  css.includes('min-height: 38px'))
test('Mobile cards show a full-width View action below enquiry details',
  page.includes('View Full Details &amp; History') &&
  page.includes('className="btn-outline btn-block view-details-btn"') &&
  css.includes('.mobile-enquiries-cards .view-details-btn'))
test('Mobile cards keep ID/customer/requirement/message/status instead of hiding them',
  page.includes('className="enquiry-id-badge"') &&
  page.includes('{enq.customer_name || enq.name}') &&
  page.includes('enq.service_requested') &&
  page.includes('enq.message') &&
  page.includes('getStatusMeta(enq.status)'))

console.log('\n[Suite 3] All statuses and workflow paths')
test('Responsive layout is shared by table and mobile card markup across tabs',
  page.includes('activeWorkflowTab') &&
  page.includes('activeWorkflowTab !== \'removed\'') &&
  page.includes('mobile-enquiries-cards'))
test('Service & Repair enquiries continue rendering their dedicated badge',
  page.includes('parseServiceEnquiry(enq)') &&
  page.includes('Service / Repair'))
test('Bulk selection and clear-selection controls remain in the enquiry view',
  page.includes('id="select-all-eligible-enquiries-checkbox"') &&
  page.includes('id="bulk-remove-selected-btn"') &&
  page.includes('clear-selection-btn'))
test('Enquiry details modal behavior and handlers remain wired',
  page.includes('selectedEnquiry') &&
  page.includes('handleOpenDetails') &&
  page.includes('handleCloseDetails') &&
  page.includes('enquiry-modal-title'))
test('Approval, rejection, rework, Bin/restore and removal workflow actions remain present',
  ['approve-rejection-action-btn', 'deny-rejection-action-btn', 'approve-completion-action-btn', 'return-rework-action-btn', 'restore-bin-action-btn', 'restore-removed-action-btn']
    .every((className) => page.includes(className)))
test('Mobile card actions enforce touch-sized controls on narrow screens',
  css.includes('@media (max-width: 600px)') &&
  css.includes('min-height: 44px'))
test('Database, permissions and workflow logic are not changed by this responsive change',
  !page.includes('ALTER TABLE public.enquiries') &&
  !page.includes('CREATE OR REPLACE FUNCTION') &&
  !page.includes('GRANT ') &&
  !page.includes('REVOKE '))

console.log('\n[Suite 4] Phase 2 Mobile Enquiry Cards (320px - 430px, Call, WhatsApp, 44px Touch Targets)')
test('Card header displays enquiry ID, submitted date/time, and status chip',
  page.includes('className="mobile-submitted-time"') &&
  page.includes('formatDate(enq.created_at)') &&
  page.includes('className="enquiry-id-badge"') &&
  page.includes('className="enquiry-status-chip"'))

test('Card header preserves authorized Superadmin removal checkbox',
  page.includes('className="enquiry-select-checkbox-mobile"'))

test('Card body displays customer name, company, service and problem snippet',
  page.includes('className="mobile-card-title"') &&
  page.includes('customer-company-text') &&
  page.includes('service-title-text') &&
  page.includes('mobile-specs-snippet'))

test('Customer phone number is displayed and formatted on mobile cards',
  page.includes('customer-phone-text') &&
  page.includes('cleanCustPhone'))

test('Direct Call action is present with tel: protocol',
  page.includes('telHref') &&
  page.includes('className="btn-outline mobile-quick-action-btn mobile-call-btn"') &&
  page.includes('📞 Call'))

test('Direct WhatsApp action uses existing buildCustomerWhatsAppUrl helper',
  page.includes('buildCustomerWhatsAppUrl(enq)') &&
  page.includes('className="btn-outline mobile-quick-action-btn mobile-whatsapp-btn"') &&
  page.includes('💬 WhatsApp') &&
  page.includes('target="_blank"') &&
  page.includes('rel="noopener noreferrer"'))

test('Contextual assignment action renders according to role permissions',
  page.includes('quick-self-assign-btn') &&
  page.includes('quick-assign-btn') &&
  page.includes('handleSelfAssign(enq)') &&
  page.includes('handleOpenAssignModal(enq)'))

test('View Full Details & History remains accessible as a full-width action',
  page.includes('view-details-btn') &&
  page.includes('View Full Details &amp; History'))

test('All interactive touch targets on mobile cards enforce at least 44px height',
  css.includes('.mobile-quick-action-btn') &&
  css.includes('min-height: 44px') &&
  css.includes('.mobile-card-actions .btn-block') &&
  css.includes('.enquiry-select-checkbox-mobile'))

test('Responsive card styles prevent horizontal overflow on small screens (320px - 430px)',
  css.includes('@media (max-width: 375px)') &&
  css.includes('grid-template-columns: repeat(2, 1fr)') &&
  css.includes('overflow-wrap: anywhere') &&
  css.includes('word-break: break-word'))

console.log('\n====================================================================')
console.log(`Admin enquiries responsive tests passed: ${passed}`)
console.log(`Admin enquiries responsive tests failed: ${failed}`)
if (failures.length > 0) {
  console.log('Failures:')
  for (const failure of failures) console.log(`- ${failure}`)
  process.exit(1)
}
