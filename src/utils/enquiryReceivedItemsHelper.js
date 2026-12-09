/**
 * ============================================================================
 * ARS Computers — Enquiry Received Items & Accessories Helper
 * ============================================================================
 * Shared validation, permission checks, and payload normalization for
 * "Items Received from Customer" across enquiry creation and details views.
 * ============================================================================
 */

export const RECEIVED_ITEM_CONDITIONS = Object.freeze(['Working', 'Damaged', 'Not Tested'])

export const PREDEFINED_RECEIVED_ITEMS = Object.freeze([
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
])

export const PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER = Object.freeze(
  PREDEFINED_RECEIVED_ITEMS.filter((item) => item !== 'Other')
)

export function resolveReceivedItemSelection(itemName = '') {
  const trimmed = String(itemName || '').trim()
  if (!trimmed) {
    return { selectedOption: '', customName: '' }
  }
  if (PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.includes(trimmed)) {
    return { selectedOption: trimmed, customName: '' }
  }
  return { selectedOption: 'Other', customName: trimmed }
}

export function filterReceivedItemOptions(query = '') {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return PREDEFINED_RECEIVED_ITEMS
  const matches = PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.filter((item) =>
    item.toLowerCase().includes(q)
  )
  return [...matches, 'Other']
}

export const RECEIVED_ITEMS_ALLOWED_ROLES = Object.freeze([
  'superadmin',
  'admin',
  'technical',
  'engineer',
  'hr',
  'account'
])

export function createEmptyReceivedItemRow() {
  return {
    localId: `ri-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    item_name: '',
    quantity: 1,
    condition: 'Working',
    serial_or_identifier: '',
    remarks: ''
  }
}

export function generateReceivedItemsClientToken() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

export function validateSingleReceivedItem(item) {
  const errors = {}
  const itemName = String(item?.item_name || '').trim()
  if (!itemName || itemName.length > 160) {
    errors.item_name = 'Item name is required (1–160 characters).'
  }

  const rawQty = item?.quantity
  const parsedQty = typeof rawQty === 'number' ? rawQty : Number(String(rawQty ?? '').trim())
  if (!Number.isInteger(parsedQty) || parsedQty < 1 || parsedQty > 1000) {
    errors.quantity = 'Quantity must be a positive whole number (1–1000).'
  }

  const condition = String(item?.condition || '').trim()
  if (!RECEIVED_ITEM_CONDITIONS.includes(condition)) {
    errors.condition = 'Condition must be Working, Damaged, or Not Tested.'
  }

  const serial = String(item?.serial_or_identifier || '').trim()
  if (serial.length > 200) {
    errors.serial_or_identifier = 'Serial / identification details must not exceed 200 characters.'
  }

  const remarks = String(item?.remarks || '').trim()
  if (remarks.length > 500) {
    errors.remarks = 'Remarks must not exceed 500 characters.'
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    normalized: {
      item_name: itemName,
      quantity: parsedQty,
      condition,
      serial_or_identifier: serial || null,
      remarks: remarks || null
    }
  }
}

export function validateReceivedItemRows(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { valid: true, rowErrors: [], normalizedItems: [] }
  }
  if (items.length > 50) {
    return {
      valid: false,
      formError: 'Cannot record more than 50 received items in a single submission.',
      rowErrors: [],
      normalizedItems: []
    }
  }

  const rowErrors = []
  const normalizedItems = []
  let allValid = true

  for (const item of items) {
    const res = validateSingleReceivedItem(item)
    rowErrors.push(res.errors)
    if (!res.valid) {
      allValid = false
    } else {
      normalizedItems.push(res.normalized)
    }
  }

  return {
    valid: allValid,
    formError: allValid ? null : 'Please fix the highlighted fields in Items Received from Customer.',
    rowErrors,
    normalizedItems
  }
}

export function isEnquiryInEngineerScope(adminUser, enquiry) {
  if (!adminUser || !enquiry) return false
  if (enquiry.assigned_employee_id && enquiry.assigned_employee_id === adminUser.id) {
    return true
  }
  if (!enquiry.assigned_employee_id && enquiry.status === 'new') {
    return true
  }
  return false
}

export function canViewEnquiryReceivedItems(adminUser, enquiry) {
  const role = String(adminUser?.role || '').toLowerCase()
  if (!RECEIVED_ITEMS_ALLOWED_ROLES.includes(role)) return false
  if (!enquiry) return false
  if (role === 'superadmin') return true

  if (enquiry.is_in_bin || enquiry.status === 'in_bin' || enquiry.is_removed) {
    return false
  }
  if (role === 'engineer') {
    return isEnquiryInEngineerScope(adminUser, enquiry)
  }
  return true
}

export function canEditEnquiryReceivedItems(adminUser, enquiry) {
  if (!canViewEnquiryReceivedItems(adminUser, enquiry)) return false
  if (enquiry.is_in_bin || enquiry.status === 'in_bin' || enquiry.is_removed) {
    return false
  }
  const role = String(adminUser?.role || '').toLowerCase()
  const isCompleted = Boolean(enquiry.completion_approved_at || enquiry.status === 'completed')
  const isClosedOrRejected = ['rejected', 'closed'].includes(enquiry.status)
  if ((isCompleted || isClosedOrRejected) && role !== 'superadmin') {
    return false
  }
  return true
}

export function normalizeReceivedItemsResponse(payload, enquiryId = null) {
  if (!payload || typeof payload !== 'object') {
    return {
      enquiry_id: enquiryId,
      has_record: false,
      active_items: [],
      history: []
    }
  }
  const active = Array.isArray(payload.active_items) ? payload.active_items : []
  const history = Array.isArray(payload.history) ? payload.history : []
  return {
    enquiry_id: payload.enquiry_id || enquiryId,
    has_record: Boolean(payload.has_record || history.length > 0),
    active_items: active,
    history
  }
}

export function buildReceivedItemsPostgrestError(error, action = 'save') {
  const code = String(error?.code || '').trim()
  const message = String(error?.message || '').trim()
  const missingMigration =
    code === 'PGRST202' ||
    /could not find the function public\.(get_enquiry_received_items|record_enquiry_received_items|correct_enquiry_received_item)/i.test(
      message
    )

  if (missingMigration) {
    return new Error(
      `Received items database RPCs are not deployed yet (${code || 'PGRST202'}). Apply migration 20261209000001_enquiry_received_items.sql first.`
    )
  }
  return new Error(message || `Failed to ${action} received items.`)
}
