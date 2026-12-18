import { useState, useCallback } from 'react'

const SELECTABLE_INPUT_TYPES = new Set([
  'text',
  'email',
  'tel',
  'number',
  'search',
  'url',
  'password'
])

/**
 * Determine whether an element is disabled or visually hidden.
 */
export function isElementFocusable(el) {
  if (!el || typeof el.focus !== 'function') return false
  if (el.disabled) return false
  if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false
  if (el.hidden) return false

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    // offsetParent is null for hidden elements (except position: fixed or <body>)
    if (el.offsetParent === null && style.position !== 'fixed' && el.tagName !== 'BODY') {
      return false
    }
  }
  return true
}

/**
 * Expand any collapsed <details> ancestors so hidden fields become visible before focus.
 */
export function revealCollapsedAncestors(el) {
  if (!el) return
  let cur = el.parentElement
  while (cur) {
    if (cur.tagName === 'DETAILS' && !cur.open) {
      cur.open = true
    }
    cur = cur.parentElement
  }
}

/**
 * Resolve a concrete focusable control from a wrapper or element.
 */
function resolveFocusableControl(target) {
  if (!target) return null
  if (isElementFocusable(target)) return target

  if (typeof target.querySelector === 'function') {
    const candidates = target.querySelectorAll(
      'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [role="combobox"], [role="listbox"], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
    for (const cand of candidates) {
      if (isElementFocusable(cand)) return cand
    }
  }
  return null
}

/**
 * Scroll a field into view with comfortable spacing, focus it, and select its
 * text/number contents when appropriate for quick correction.
 */
export function focusAndScrollToField(target, options = {}) {
  const {
    container = null,
    selectText = true,
    scrollBehavior = 'smooth',
    scrollBlock = 'center'
  } = options

  let el = null
  if (typeof target === 'string') {
    const root = container || (typeof document !== 'undefined' ? document : null)
    if (root) {
      const escaped = target.replace(/["\\]/g, '\\$&')
      el =
        root.querySelector(`[data-field="${escaped}"]`) ||
        root.querySelector(`[name="${escaped}"]`) ||
        root.querySelector(`#${escaped}`) ||
        root.querySelector(target)
    }
  } else if (target && typeof target === 'object' && 'current' in target) {
    el = target.current
  } else {
    el = target
  }

  if (!el) return null

  revealCollapsedAncestors(el)
  const focusable = resolveFocusableControl(el)
  if (!focusable) return null

  try {
    if (typeof focusable.scrollIntoView === 'function') {
      focusable.scrollIntoView({
        behavior: scrollBehavior,
        block: scrollBlock,
        inline: 'nearest'
      })
    }
  } catch {
    try {
      focusable.scrollIntoView()
    } catch {
      // Ignore in non-DOM test environments
    }
  }

  try {
    focusable.focus({ preventScroll: true })
  } catch {
    try {
      focusable.focus()
    } catch {
      // Ignore
    }
  }

  if (
    selectText &&
    focusable.tagName === 'INPUT' &&
    SELECTABLE_INPUT_TYPES.has((focusable.type || 'text').toLowerCase()) &&
    typeof focusable.select === 'function'
  ) {
    try {
      focusable.select()
    } catch {
      // Ignore selection errors on unsupported input types
    }
  }

  return focusable
}

/**
 * Collect native HTML5 constraint-validation errors in DOM order from a <form>.
 */
export function collectNativeValidationErrors(formEl) {
  const fieldErrors = {}
  let firstInvalidKey = null
  let firstInvalidElement = null
  let firstMessage = null

  if (!formEl || !formEl.elements) {
    return { fieldErrors, firstInvalidKey, firstInvalidElement, firstMessage }
  }

  for (const control of Array.from(formEl.elements)) {
    if (!control || !control.willValidate || control.disabled) continue
    if (typeof control.checkValidity === 'function' && !control.checkValidity()) {
      const key =
        control.getAttribute('data-field') ||
        control.getAttribute('name') ||
        control.id ||
        `field_${Object.keys(fieldErrors).length}`
      const msg = control.validationMessage || 'Please check this field.'
      if (!fieldErrors[key]) {
        fieldErrors[key] = msg
      }
      if (!firstInvalidElement) {
        firstInvalidKey = key
        firstInvalidElement = control
        firstMessage = msg
      }
    }
  }

  return { fieldErrors, firstInvalidKey, firstInvalidElement, firstMessage }
}

/**
 * Find and focus the first invalid field in visual DOM order inside a form/container.
 */
export function focusFirstInvalidField(container, fieldErrors = {}, options = {}) {
  const errorKeys = Object.keys(fieldErrors || {}).filter((k) => Boolean(fieldErrors[k]))
  const root =
    container && typeof container === 'object' && 'current' in container
      ? container.current
      : container

  if (errorKeys.length === 0) {
    if (root && typeof root.querySelector === 'function') {
      const banner = root.querySelector('.ars-form-error-banner, [role="alert"]')
      if (banner && typeof banner.scrollIntoView === 'function') {
        try {
          banner.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' })
        } catch {
          // Ignore in non-DOM test environments
        }
      }
    }
    return null
  }

  if (!root || typeof root.querySelectorAll !== 'function') {
    const firstKey = errorKeys[0]
    return { key: firstKey, message: fieldErrors[firstKey], element: null }
  }

  // Walk DOM elements in visual document order to pick the earliest invalid field
  const errorSet = new Set(errorKeys)
  const candidates = root.querySelectorAll('[data-field], [name], [id]')
  for (const node of candidates) {
    const key =
      node.getAttribute('data-field') ||
      node.getAttribute('name') ||
      node.id
    if (key && errorSet.has(key)) {
      if (typeof options.onRevealField === 'function') {
        options.onRevealField(key, node)
      }
      const focused = focusAndScrollToField(node, { ...options, container: root })
      if (focused) {
        return { key, message: fieldErrors[key], element: focused }
      }
    }
  }

  // Fallback by explicit key order
  for (const key of errorKeys) {
    if (typeof options.onRevealField === 'function') {
      options.onRevealField(key, null)
    }
    const focused = focusAndScrollToField(key, { ...options, container: root })
    if (focused) {
      return { key, message: fieldErrors[key], element: focused }
    }
  }

  return { key: errorKeys[0], message: fieldErrors[errorKeys[0]], element: null }
}

/**
 * Map a server/RPC error message to a field key using ordered { field, pattern } rules.
 */
export function mapServerErrorToField(errorMessage, matchers = []) {
  const msg = String(errorMessage || '')
  if (!msg) return null
  for (const rule of matchers) {
    if (rule && rule.pattern && rule.pattern.test(msg)) {
      return rule.field
    }
  }
  return null
}

/**
 * Return accessible ARIA & data-field attributes for a form control.
 */
export function getFieldAccessibilityProps(fieldKey, errorMessage, baseId) {
  const hasError = Boolean(errorMessage)
  const errorId = `${baseId || fieldKey}-error`
  return {
    'data-field': fieldKey,
    'aria-invalid': hasError ? 'true' : undefined,
    'aria-describedby': hasError ? errorId : undefined
  }
}

/**
 * Shared React hook for form field errors, form-level errors, and auto-focus navigation.
 */
export function useFormValidation(initialErrors = {}) {
  const [fieldErrors, setFieldErrors] = useState(initialErrors)
  const [formError, setFormError] = useState(null)

  const clearFieldError = useCallback((fieldKey) => {
    setFieldErrors((prev) => {
      if (!prev || !prev[fieldKey]) return prev
      const next = { ...prev }
      delete next[fieldKey]
      return next
    })
  }, [])

  const setFieldError = useCallback((fieldKey, message) => {
    setFieldErrors((prev) => ({ ...(prev || {}), [fieldKey]: message }))
  }, [])

  const clearAllErrors = useCallback(() => {
    setFieldErrors({})
    setFormError(null)
  }, [])

  const handleValidationFailure = useCallback((formOrRef, errors = {}, options = {}) => {
    const opts = typeof options === 'string' ? { formErrorMessage: options } : (options || {})
    setFieldErrors(errors)
    if (opts.formErrorMessage) {
      setFormError(opts.formErrorMessage)
    }
    return focusFirstInvalidField(formOrRef, errors, opts)
  }, [])

  return {
    fieldErrors,
    setFieldErrors,
    formError,
    setFormError,
    setFieldError,
    clearFieldError,
    clearAllErrors,
    handleValidationFailure
  }
}
