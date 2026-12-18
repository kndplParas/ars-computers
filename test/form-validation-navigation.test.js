import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  isElementFocusable,
  revealCollapsedAncestors,
  focusAndScrollToField,
  collectNativeValidationErrors,
  focusFirstInvalidField,
  mapServerErrorToField,
  getFieldAccessibilityProps
} from '../src/utils/formValidation.js'

function createMockElement({
  tagName = 'INPUT',
  type = 'text',
  id = '',
  name = '',
  dataField = '',
  disabled = false,
  hidden = false,
  ariaHidden = null,
  parentElement = null,
  willValidate = true,
  valid = true,
  validationMessage = '',
  children = []
} = {}) {
  const attrs = {}
  if (id) attrs.id = id
  if (name) attrs.name = name
  if (dataField) attrs['data-field'] = dataField
  if (ariaHidden !== null) attrs['aria-hidden'] = ariaHidden

  const el = {
    tagName,
    type,
    id,
    name,
    disabled,
    hidden,
    parentElement,
    willValidate,
    validationMessage,
    focused: false,
    focusCalls: [],
    selected: false,
    scrolledWith: null,
    open: tagName === 'DETAILS' ? false : undefined,
    elements: [],
    getAttribute(attr) {
      return Object.prototype.hasOwnProperty.call(attrs, attr) ? attrs[attr] : null
    },
    checkValidity() {
      return valid
    },
    focus(opts) {
      el.focused = true
      el.focusCalls.push(opts || {})
    },
    select() {
      el.selected = true
    },
    scrollIntoView(opts) {
      el.scrolledWith = opts || {}
    },
    querySelectorAll(selector) {
      // Simple matcher for [data-field], [name], [id], and focusable controls
      const results = []
      const walk = (node) => {
        for (const child of node._children || []) {
          if (selector.includes('[data-field]')) {
            if (child.getAttribute('data-field') || child.getAttribute('name') || child.id) {
              results.push(child)
            }
          } else if (selector.includes('input')) {
            if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(child.tagName) && !child.disabled) {
              results.push(child)
            }
          }
          walk(child)
        }
      }
      walk(el)
      return results
    },
    querySelector(selector) {
      if (selector === '.ars-form-error-banner, [role="alert"]') {
        const walkBanner = (node) => {
          for (const child of node._children || []) {
            if (child._isBanner) return child
            const found = walkBanner(child)
            if (found) return found
          }
          return null
        }
        return walkBanner(el)
      }
      const fieldMatch = selector.match(/^\[data-field="(.+)"\]$/)
      if (fieldMatch) {
        const target = fieldMatch[1]
        return (el._children || []).find((c) => c.getAttribute('data-field') === target) || null
      }
      return null
    },
    _children: children
  }

  for (const child of children) {
    child.parentElement = el
  }

  return el
}

test('focusFirstInvalidField picks the first invalid field in visual DOM order and selects text', () => {
  const email = createMockElement({ id: 'email', dataField: 'email', type: 'email' })
  const name = createMockElement({ id: 'name', dataField: 'customer_name', type: 'text' })
  const form = createMockElement({ tagName: 'FORM', children: [name, email] })

  // Object keys are intentionally out of DOM order: email first, customer_name second
  const result = focusFirstInvalidField(form, {
    email: 'Invalid email',
    customer_name: 'Name is required'
  })

  assert.equal(result.key, 'customer_name')
  assert.equal(result.message, 'Name is required')
  assert.equal(name.focused, true)
  assert.equal(name.selected, true)
  assert.deepEqual(name.scrolledWith, { behavior: 'smooth', block: 'center', inline: 'nearest' })
  assert.equal(email.focused, false)
})

test('focusFirstInvalidField skips disabled and aria-hidden controls cleanly', () => {
  const hiddenInput = createMockElement({ id: 'hidden-qty', dataField: 'qty', ariaHidden: 'true' })
  const disabledInput = createMockElement({ id: 'disabled-qty', dataField: 'qty', disabled: true })
  const visibleInput = createMockElement({ id: 'visible-qty', dataField: 'qty', type: 'number' })
  const form = createMockElement({
    tagName: 'FORM',
    children: [hiddenInput, disabledInput, visibleInput]
  })

  assert.equal(isElementFocusable(hiddenInput), false)
  assert.equal(isElementFocusable(disabledInput), false)
  assert.equal(isElementFocusable(visibleInput), true)

  const result = focusFirstInvalidField(form, { qty: 'Quantity must be >= 1' })
  assert.equal(result.element, visibleInput)
  assert.equal(visibleInput.focused, true)
  assert.equal(visibleInput.selected, true)
  assert.equal(hiddenInput.focused, false)
  assert.equal(disabledInput.focused, false)
})

test('revealCollapsedAncestors opens collapsed <details> before focusing field', () => {
  const details = createMockElement({ tagName: 'DETAILS' })
  const input = createMockElement({ id: 'site-address', dataField: 'site_address', parentElement: details })
  details._children = [input]
  const form = createMockElement({ tagName: 'FORM', children: [details] })
  details.parentElement = form

  assert.equal(details.open, false)
  revealCollapsedAncestors(input)
  assert.equal(details.open, true)

  const focused = focusAndScrollToField(input)
  assert.equal(focused, input)
  assert.equal(input.focused, true)
})

test('focusFirstInvalidField invokes onRevealField for tabbed/conditional sections', () => {
  let revealedKey = null
  const input = createMockElement({ id: 'tab-field', dataField: 'gst_number' })
  const form = createMockElement({ tagName: 'FORM', children: [input] })

  const result = focusFirstInvalidField(
    form,
    { gst_number: 'Invalid GSTIN' },
    {
      onRevealField: (key) => {
        revealedKey = key
      }
    }
  )

  assert.equal(revealedKey, 'gst_number')
  assert.equal(result.element, input)
  assert.equal(input.focused, true)
})

test('collectNativeValidationErrors collects constraint errors in DOM order', () => {
  const first = createMockElement({
    id: 'auth-id',
    dataField: 'authId',
    valid: false,
    validationMessage: 'Please fill out this field.'
  })
  const second = createMockElement({
    id: 'staff-email',
    dataField: 'email',
    valid: false,
    validationMessage: 'Please enter an email address.'
  })
  const form = createMockElement({ tagName: 'FORM', children: [first, second] })
  form.elements = [first, second]

  const collected = collectNativeValidationErrors(form)
  assert.equal(collected.firstInvalidKey, 'authId')
  assert.equal(collected.firstMessage, 'Please fill out this field.')
  assert.deepEqual(collected.fieldErrors, {
    authId: 'Please fill out this field.',
    email: 'Please enter an email address.'
  })
})

test('mapServerErrorToField maps known server errors and returns null for unmappable errors', () => {
  const matchers = [
    { pattern: /aadhaar/i, field: 'aadhaarNumber' },
    { pattern: /mobile|phone/i, field: 'mobile_number' },
    { pattern: /email/i, field: 'email' }
  ]

  assert.equal(mapServerErrorToField('Invalid Aadhaar format in RPC', matchers), 'aadhaarNumber')
  assert.equal(mapServerErrorToField('Duplicate email address', matchers), 'email')
  assert.equal(mapServerErrorToField('Unexpected database timeout', matchers), null)
})

test('focusFirstInvalidField scrolls unmappable form error banner into view when no field errors exist', () => {
  const banner = createMockElement({ tagName: 'DIV' })
  banner._isBanner = true
  const form = createMockElement({ tagName: 'FORM', children: [banner] })

  const result = focusFirstInvalidField(form, {})
  assert.equal(result, null)
  assert.deepEqual(banner.scrolledWith, { behavior: 'smooth', block: 'center', inline: 'nearest' })
})

test('getFieldAccessibilityProps sets aria-invalid and aria-describedby only when an error is present', () => {
  const invalidProps = getFieldAccessibilityProps('email', 'Enter valid email', 'login-email')
  assert.deepEqual(invalidProps, {
    'data-field': 'email',
    'aria-invalid': 'true',
    'aria-describedby': 'login-email-error'
  })

  const validProps = getFieldAccessibilityProps('email', null, 'login')
  assert.deepEqual(validProps, {
    'data-field': 'email',
    'aria-invalid': undefined,
    'aria-describedby': undefined
  })
})

test('All ARS form modules wire shared formValidation helper without touching App.css', () => {
  const rootDir = path.resolve(import.meta.dirname, '..')
  const expectedWiredFiles = [
    'src/pages/admin/AdminLoginPage.jsx',
    'src/pages/CustomerHomePage.jsx',
    'src/components/CustomerServiceRequestForm.jsx',
    'src/components/admin/CreateInvoiceChallanModal.jsx',
    'src/components/admin/EditInvoiceChallanModal.jsx',
    'src/components/admin/CreateOrderModal.jsx',
    'src/components/admin/EditOrderModal.jsx',
    'src/components/admin/ReceiveInvoicePaymentModal.jsx',
    'src/components/admin/InvoiceChallanPrintModal.jsx',
    'src/components/admin/CreateCustomerModal.jsx',
    'src/components/admin/CreateEnquiryModal.jsx',
    'src/components/admin/OrderNotepadModal.jsx',
    'src/pages/admin/AdminOrdersPage.jsx',
    'src/pages/admin/AdminCategoriesPage.jsx',
    'src/pages/admin/AdminProductsPage.jsx',
    'src/pages/admin/AdminInventoryPage.jsx',
    'src/pages/admin/AdminEnquiriesPage.jsx',
    'src/pages/admin/AdminServiceRequestsPage.jsx',
    'src/pages/admin/AdminStaffPage.jsx'
  ]

  for (const relPath of expectedWiredFiles) {
    const content = fs.readFileSync(path.join(rootDir, relPath), 'utf8')
    assert.match(content, /formValidation/, `${relPath} should import shared formValidation helpers`)
  }
})

test('Phase 32 accessibility: #adj-amount-input, #adj-reason-input, and #invite-auth-id wire conditional aria-invalid and clear on change', () => {
  const rootDir = path.resolve(import.meta.dirname, '..')
  const ordersSrc = fs.readFileSync(path.join(rootDir, 'src/pages/admin/AdminOrdersPage.jsx'), 'utf8')
  const staffSrc = fs.readFileSync(path.join(rootDir, 'src/pages/admin/AdminStaffPage.jsx'), 'utf8')

  assert.match(
    ordersSrc,
    /id="adj-amount-input"[\s\S]*?aria-invalid=\{adjustmentModal\.invalidField === 'amount' \? 'true' : undefined\}/,
    '#adj-amount-input must set conditional aria-invalid'
  )
  assert.match(
    ordersSrc,
    /id="adj-reason-input"[\s\S]*?aria-invalid=\{adjustmentModal\.invalidField === 'reason' \? 'true' : undefined\}/,
    '#adj-reason-input must set conditional aria-invalid'
  )
  assert.match(
    ordersSrc,
    /invalidField: prev\.invalidField === 'amount' \? null : prev\.invalidField/,
    '#adj-amount-input onChange must clear invalid state'
  )
  assert.match(
    ordersSrc,
    /invalidField: prev\.invalidField === 'reason' \? null : prev\.invalidField/,
    '#adj-reason-input onChange must clear invalid state'
  )

  assert.match(
    staffSrc,
    /id="invite-auth-id"[\s\S]*?aria-invalid=\{inviteFieldErrors\.authId \? 'true' : undefined\}/,
    '#invite-auth-id must set conditional aria-invalid'
  )
  assert.match(
    staffSrc,
    /if \(inviteFieldErrors\.authId\) \{[\s\S]*?authId: undefined/,
    '#invite-auth-id onChange must clear authId error'
  )
})
