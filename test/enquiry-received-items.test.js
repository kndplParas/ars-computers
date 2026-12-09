import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RECEIVED_ITEM_CONDITIONS,
  PREDEFINED_RECEIVED_ITEMS,
  resolveReceivedItemSelection,
  filterReceivedItemOptions,
  createEmptyReceivedItemRow,
  validateSingleReceivedItem,
  validateReceivedItemRows,
  canViewEnquiryReceivedItems,
  canEditEnquiryReceivedItems,
  normalizeReceivedItemsResponse,
  buildReceivedItemsPostgrestError,
  generateReceivedItemsClientToken
} from '../src/utils/enquiryReceivedItemsHelper.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')

const migrationSql = fs.readFileSync(
  path.join(repoRoot, 'supabase/migrations/20261209000001_enquiry_received_items.sql'),
  'utf8'
)
const createModalSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/admin/CreateEnquiryModal.jsx'),
  'utf8'
)
const detailsSectionSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/admin/EnquiryReceivedItemsSection.jsx'),
  'utf8'
)
const providerSource = fs.readFileSync(
  path.join(repoRoot, 'src/context/AdminDataProvider.jsx'),
  'utf8'
)

test('1. Multiple items and custom item names (including main device) validate cleanly', () => {
  const items = [
    { item_name: 'Dell Latitude Laptop', quantity: 1, condition: 'Working', serial_or_identifier: 'SN-DL-991', remarks: 'Scratches on lid' },
    { item_name: '65W USB-C Charger', quantity: 1, condition: 'Working', serial_or_identifier: '', remarks: '' },
    { item_name: 'Custom SanDisk 32GB USB Pendrive', quantity: 2, condition: 'Not Tested', serial_or_identifier: 'Red/Black', remarks: 'Customer data backup drive' }
  ]
  const res = validateReceivedItemRows(items)
  assert.equal(res.valid, true)
  assert.equal(res.normalizedItems.length, 3)
  assert.equal(res.normalizedItems[0].item_name, 'Dell Latitude Laptop')
  assert.equal(res.normalizedItems[2].quantity, 2)
  assert.equal(res.normalizedItems[2].condition, 'Not Tested')
})

test('2. Quantity and condition validation rejects invalid inputs', () => {
  assert.deepEqual(RECEIVED_ITEM_CONDITIONS, ['Working', 'Damaged', 'Not Tested'])

  const zeroQty = validateSingleReceivedItem({ item_name: 'Charger', quantity: 0, condition: 'Working' })
  assert.equal(zeroQty.valid, false)
  assert.ok(zeroQty.errors.quantity)

  const floatQty = validateSingleReceivedItem({ item_name: 'Charger', quantity: 1.5, condition: 'Working' })
  assert.equal(floatQty.valid, false)
  assert.ok(floatQty.errors.quantity)

  const badCond = validateSingleReceivedItem({ item_name: 'Charger', quantity: 1, condition: 'Broken' })
  assert.equal(badCond.valid, false)
  assert.ok(badCond.errors.condition)

  const emptyName = validateSingleReceivedItem({ item_name: '   ', quantity: 1, condition: 'Damaged' })
  assert.equal(emptyName.valid, false)
  assert.ok(emptyName.errors.item_name)
})

test('3. Empty state for old enquiries returns has_record=false without fabricating items', () => {
  const oldEnquiryState = normalizeReceivedItemsResponse(null, 'enq-old-1')
  assert.equal(oldEnquiryState.has_record, false)
  assert.deepEqual(oldEnquiryState.active_items, [])
  assert.deepEqual(oldEnquiryState.history, [])
  assert.match(detailsSectionSource, /No items recorded for this enquiry yet\./)
  assert.match(detailsSectionSource, /➕ Add Item/)
})

test('4. Audit history and response normalization preserve corrections and removals', () => {
  const simulatedRpcPayload = {
    enquiry_id: 'enq-100',
    has_record: true,
    active_items: [
      {
        id: 'item-v2',
        item_group_id: 'grp-1',
        supersedes_item_id: 'item-v1',
        action_type: 'CORRECTED',
        sequence_no: 2,
        item_name: 'HP 65W Original Charger',
        quantity: 1,
        condition: 'Damaged',
        recorded_by_name: 'Ankit',
        recorded_by_role: 'superadmin',
        recorded_at: '2026-12-09T10:05:00Z'
      }
    ],
    history: [
      { id: 'item-v1', action_type: 'ADDED', sequence_no: 1, item_name: 'HP Charger', quantity: 1, condition: 'Working' },
      { id: 'item-v2', action_type: 'CORRECTED', sequence_no: 2, item_name: 'HP 65W Original Charger', quantity: 1, condition: 'Damaged' }
    ]
  }

  const normalized = normalizeReceivedItemsResponse(simulatedRpcPayload, 'enq-100')
  assert.equal(normalized.has_record, true)
  assert.equal(normalized.active_items.length, 1)
  assert.equal(normalized.history.length, 2)
  assert.equal(normalized.active_items[0].action_type, 'CORRECTED')
})

test('5. Role permissions, engineer scope, and completed/closed/rejected protections match ARS security', () => {
  const openAssigned = { id: 'e1', status: 'in_progress', assigned_employee_id: 'eng-1', is_in_bin: false, is_removed: false }
  const openOtherEng = { id: 'e2', status: 'in_progress', assigned_employee_id: 'eng-2', is_in_bin: false, is_removed: false }
  const newUnassigned = { id: 'e3', status: 'new', assigned_employee_id: null, is_in_bin: false, is_removed: false }
  const completedEnq = { id: 'e4', status: 'completed', completion_approved_at: '2026-12-01T00:00:00Z', is_in_bin: false, is_removed: false }
  const rejectedEnq = { id: 'e5', status: 'rejected', is_in_bin: false, is_removed: false }

  const inventoryUser = { id: 'inv-1', role: 'inventory_staff' }
  const engineerUser = { id: 'eng-1', role: 'engineer' }
  const adminUser = { id: 'adm-1', role: 'admin' }
  const superadminUser = { id: 'sup-1', role: 'superadmin' }

  // Inventory staff denied
  assert.equal(canViewEnquiryReceivedItems(inventoryUser, openAssigned), false)
  assert.equal(canEditEnquiryReceivedItems(inventoryUser, openAssigned), false)

  // Engineer scope enforced
  assert.equal(canViewEnquiryReceivedItems(engineerUser, openAssigned), true)
  assert.equal(canEditEnquiryReceivedItems(engineerUser, openAssigned), true)
  assert.equal(canViewEnquiryReceivedItems(engineerUser, newUnassigned), true)
  assert.equal(canViewEnquiryReceivedItems(engineerUser, openOtherEng), false)
  assert.equal(canEditEnquiryReceivedItems(engineerUser, openOtherEng), false)

  // Completed / rejected: viewable by admin, editable ONLY by superadmin
  assert.equal(canViewEnquiryReceivedItems(adminUser, completedEnq), true)
  assert.equal(canEditEnquiryReceivedItems(adminUser, completedEnq), false)
  assert.equal(canEditEnquiryReceivedItems(adminUser, rejectedEnq), false)
  assert.equal(canEditEnquiryReceivedItems(superadminUser, completedEnq), true)
  assert.equal(canEditEnquiryReceivedItems(superadminUser, rejectedEnq), true)
})

test('6. Duplicate submission prevention & PostgREST error helper work reliably', () => {
  const t1 = generateReceivedItemsClientToken()
  const t2 = generateReceivedItemsClientToken()
  assert.notEqual(t1, t2)
  assert.match(t1, /^[0-9a-f-]{36}$/i)

  const err = buildReceivedItemsPostgrestError({
    code: 'PGRST202',
    message: 'Could not find the function public.record_enquiry_received_items'
  })
  assert.match(err.message, /20261209000001_enquiry_received_items\.sql/)

  const emptyRow = createEmptyReceivedItemRow()
  assert.equal(emptyRow.quantity, 1)
  assert.equal(emptyRow.condition, 'Working')
})

test('7. Migration SQL enforces append-only immutability, RLS, SECURITY DEFINER RPCs, and preserves existing activity types', () => {
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.enquiry_received_items/)
  assert.match(migrationSql, /BEFORE UPDATE OR DELETE ON public\.enquiry_received_items/)
  assert.match(migrationSql, /BEFORE TRUNCATE ON public\.enquiry_received_items/)
  assert.match(migrationSql, /REVOKE ALL ON TABLE public\.enquiry_received_items FROM PUBLIC, anon, authenticated/)
  assert.match(migrationSql, /SECURITY DEFINER/)
  assert.match(migrationSql, /SET search_path TO 'pg_catalog', 'public'/)
  assert.match(migrationSql, /'RECEIVED_ITEMS_RECORDED'/)
  assert.match(migrationSql, /'RECEIVED_ITEM_CORRECTED'/)
  assert.match(migrationSql, /'RECEIVED_ITEM_REMOVED'/)
  assert.match(migrationSql, /'ATTACHMENT_MARKED_CUSTOMER_SHAREABLE'/)
  assert.match(migrationSql, /NOTIFY pgrst, 'reload schema';/)
})

test('8. CreateEnquiryModal and AdminDataProvider wire Items Received from Customer without touching public form', () => {
  assert.match(createModalSource, /Items Received from Customer/)
  assert.match(createModalSource, /received_items:\s*riValidation\.normalizedItems/)
  assert.match(createModalSource, /received_items_client_token/)
  assert.match(providerSource, /record_enquiry_received_items/)
  assert.match(providerSource, /get_enquiry_received_items/)
  assert.match(providerSource, /correct_enquiry_received_item/)
})

const publicMigrationSql = fs.readFileSync(
  path.join(repoRoot, 'supabase/migrations/20261209000002_public_enquiry_received_items.sql'),
  'utf8'
)
const publicFormSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/CustomerServiceRequestForm.jsx'),
  'utf8'
)

test('9. Public migration secures anon submission path without exposing admin RPCs', () => {
  assert.match(publicMigrationSql, /CREATE OR REPLACE FUNCTION public\.create_customer_enquiry_with_items/)
  assert.match(publicMigrationSql, /GRANT EXECUTE ON FUNCTION public\.create_customer_enquiry_with_items\(TEXT, TEXT, TEXT, TEXT, JSONB, UUID\) TO anon, authenticated/)
  assert.match(publicMigrationSql, /REVOKE ALL ON FUNCTION public\.get_enquiry_received_items\(UUID\) FROM PUBLIC, anon/)
  assert.match(publicMigrationSql, /'enquiry_received_items'/)
  assert.match(publicMigrationSql, /recorded_source IN \('staff', 'public_form'\)/)
  assert.match(publicMigrationSql, /idempotent_replay/)
  assert.match(publicMigrationSql, /NOTIFY pgrst, 'reload schema';/)
})

test('10. Public CustomerServiceRequestForm supports optional received items and surfaces public_form badge in Admin', () => {
  assert.match(publicFormSource, /Items Received from Customer \(Optional\)/)
  assert.match(publicFormSource, /create_customer_enquiry_with_items/)
  assert.match(publicFormSource, /p_received_items:\s*riValidation\.normalizedItems/)
  assert.match(publicFormSource, /No physical items listed \(optional\)/)
  assert.match(detailsSectionSource, /recorded_source === 'public_form'/)
  assert.match(detailsSectionSource, /Public Form/)

  const normalizedPublic = normalizeReceivedItemsResponse(
    {
      enquiry_id: 'enq-pub-1',
      has_record: true,
      active_items: [
        {
          id: 'pub-item-1',
          action_type: 'ADDED',
          sequence_no: 1,
          item_name: 'CCTV DVR + Power Adapter',
          quantity: 1,
          condition: 'Not Tested',
          recorded_source: 'public_form',
          recorded_by_name: 'Ramesh',
          recorded_by_role: 'customer_public'
        }
      ],
      history: []
    },
    'enq-pub-1'
  )
  assert.equal(normalizedPublic.has_record, true)
  assert.equal(normalizedPublic.active_items[0].recorded_source, 'public_form')
})

const selectorSource = fs.readFileSync(
  path.join(repoRoot, 'src/components/common/ReceivedItemNameSelector.jsx'),
  'utf8'
)

test('11. Predefined accessories dropdown includes all 45 options, search filtering, and Other custom input', () => {
  const expectedItems = [
    'Laptop Charger / Adapter',
    'Laptop Battery',
    'Laptop Bag',
    'Laptop Sleeve',
    'Laptop Mouse',
    'Keyboard',
    'Wired Mouse',
    'Wireless Mouse',
    'USB Receiver / Dongle',
    'Pendrive / USB Flash Drive',
    'External Hard Disk',
    'SSD',
    'HDD',
    'RAM',
    'Graphics Card',
    'Power Cable',
    'HDMI Cable',
    'VGA Cable',
    'DisplayPort Cable',
    'USB Cable',
    'Ethernet / LAN Cable',
    'Printer Power Cable',
    'Printer USB Cable',
    'Printer Data Cable',
    'Printer Cartridge',
    'Toner Cartridge',
    'Ink Bottle',
    'Drum Unit',
    'Scanner Cable',
    'Monitor',
    'Monitor Stand',
    'CPU Power Cable',
    'SMPS',
    'Motherboard',
    'Processor',
    'Cabinet',
    'UPS',
    'UPS Battery',
    'Speakers',
    'Webcam',
    'Headphones / Headset',
    'Wi-Fi Adapter',
    'Bluetooth Adapter',
    'Cooling Fan',
    'Other'
  ]

  assert.deepEqual([...PREDEFINED_RECEIVED_ITEMS], expectedItems)

  const filteredCharger = filterReceivedItemOptions('charger')
  assert.ok(filteredCharger.includes('Laptop Charger / Adapter'))
  assert.equal(filteredCharger[filteredCharger.length - 1], 'Other')

  assert.deepEqual(resolveReceivedItemSelection('Laptop Bag'), {
    selectedOption: 'Laptop Bag',
    customName: ''
  })
  assert.deepEqual(resolveReceivedItemSelection('Custom Thunderbolt Dock'), {
    selectedOption: 'Other',
    customName: 'Custom Thunderbolt Dock'
  })

  // UI integration across all 3 forms
  assert.match(selectorSource, /placeholder="Enter Item Name"/)
  assert.match(selectorSource, /Search accessories & items\.\.\./)
  assert.match(publicFormSource, /ReceivedItemNameSelector/)
  assert.match(createModalSource, /ReceivedItemNameSelector/)
  assert.match(detailsSectionSource, /ReceivedItemNameSelector/)
})
