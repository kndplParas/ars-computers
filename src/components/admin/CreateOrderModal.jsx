import { useState, useEffect, useMemo } from 'react'
import { useAdminData } from '../../context/adminDataContext'
import { useAdminAuth } from '../../context/adminAuthContext'
import DuplicateCustomerSuggestionPanel from './DuplicateCustomerSuggestionPanel'
import { aggregateCustomers } from '../../utils/customerCrmAggregator'
import {
  focusFirstInvalidField,
  getFieldAccessibilityProps,
  mapServerErrorToField,
  useFormValidation
} from '../../utils/formValidation'

/**
 * ============================================================================
 * ARS Computers — Create Sales Order Modal
 * ============================================================================
 * Allows Store Employees and Superadmins to record retail and custom sales orders.
 *
 * Rules:
 * - Server validates line items, quantities, and prices atomically.
 * - Selling price pre-fills from catalog when available; staff specifies if null.
 * - Private cost_price is never shown or touched.
 * - Balance and Payment Status derive automatically.
 * - Mandatory customer details and non-empty line items.
 * ============================================================================
 */
export default function CreateOrderModal({ isOpen, onClose, onOrderCreated }) {
  const { adminUser } = useAdminAuth()
  const {
    products = [],
    staff = [],
    enquiries = [],
    orders = [],
    regularCustomers = [],
    createSalesOrder,
    loadAdminCatalog,
    uploadOrderAttachments
  } = useAdminData()

  // Aggregate existing customers for duplicate detection & auto-link
  const existingCustomers = useMemo(() => {
    return aggregateCustomers({ enquiries, orders, regularCustomers })
  }, [enquiries, orders, regularCustomers])

  // Eligible technical / engineering staff
  const technicalStaff = useMemo(() => {
    return (staff || []).filter(
      (s) => s.is_active !== false && ['engineer', 'technical', 'admin', 'superadmin'].includes(s.role)
    )
  }, [staff])

  // Form State
  const [customerName, setCustomerName] = useState('')
  const [contactInfo, setContactInfo] = useState('')
  const [customerEmail, setCustomerEmail] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [customerAddress, setCustomerAddress] = useState('')
  const [assignedEngineerId, setAssignedEngineerId] = useState('')
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState('')
  const [discountAmount, setDiscountAmount] = useState(0)
  const [taxAmount, setTaxAmount] = useState(0)
  const [items, setItems] = useState([
    {
      id: 1,
      product_id: '',
      product_name: '',
      brand: '',
      model: '',
      sku: '',
      quantity: 1,
      unit_price: 0
    }
  ])
  const [paidAmount, setPaidAmount] = useState(0)
  const [paymentMethod, setPaymentMethod] = useState('cash')
  const [employeeRemarks, setEmployeeRemarks] = useState('')
  const [attachments, setAttachments] = useState([])

  const {
    fieldErrors,
    formError,
    setFormError,
    clearFieldError,
    clearAllErrors,
    handleValidationFailure
  } = useFormValidation()
  const [isSubmitting, setIsSubmitting] = useState(false)

  // Auto-fetch products if catalog is not yet loaded in admin data
  useEffect(() => {
    if (isOpen && products.length === 0 && loadAdminCatalog) {
      loadAdminCatalog()
    }
  }, [isOpen, products.length, loadAdminCatalog])

  // Reset form helper
  const resetForm = () => {
    setCustomerName('')
    setContactInfo('')
    setCustomerEmail('')
    setCustomerPhone('')
    setCustomerAddress('')
    setAssignedEngineerId('')
    setExpectedDeliveryDate('')
    setDiscountAmount(0)
    setTaxAmount(0)
    setItems([
      {
        id: Date.now(),
        product_id: '',
        product_name: '',
        brand: '',
        model: '',
        sku: '',
        quantity: 1,
        unit_price: 0
      }
    ])
    setPaidAmount(0)
    setPaymentMethod('cash')
    setEmployeeRemarks('')
    setAttachments([])
    clearAllErrors()
  }

  const handleClose = () => {
    resetForm()
    onClose()
  }

  if (!isOpen) return null

  // Calculate Order Total
  const calculatedSubtotal = items.reduce(
    (sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.unit_price) || 0),
    0
  )
  const numDiscount = Math.max(0, Number(discountAmount) || 0)
  const numTax = Math.max(0, Number(taxAmount) || 0)
  const calculatedTotal = Math.max(0, calculatedSubtotal - numDiscount + numTax)

  const numPaid = Math.max(0, Number(paidAmount) || 0)
  const balance = Math.max(0, calculatedTotal - numPaid)
  const derivedPaymentStatus = numPaid === 0 ? 'PENDING' : numPaid >= calculatedTotal ? 'PAID' : 'PARTIAL'

  // File Helpers & Handlers
  const formatFileSize = (bytes) => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  const handleFilesSelected = (e) => {
    const selectedFiles = Array.from(e.target.files || [])
    if (selectedFiles.length === 0) return

    const allowedMimeTypes = ['image/jpeg', 'image/png', 'application/pdf']
    const allowedExtensions = ['jpg', 'jpeg', 'png', 'pdf']
    const maxSizeBytes = 10 * 1024 * 1024 // 10 MB

    const validNewFiles = []
    let errorMsg = null

    for (const file of selectedFiles) {
      const ext = file.name.split('.').pop().toLowerCase()
      if (!allowedMimeTypes.includes(file.type) && !allowedExtensions.includes(ext)) {
        errorMsg = `File "${file.name}" is not supported. Only JPG, PNG, and PDF files are allowed.`
        break
      }
      if (file.size > maxSizeBytes) {
        errorMsg = `File "${file.name}" exceeds the 10 MB size limit.`
        break
      }
      const isDuplicate = attachments.some(
        (existing) => existing.name === file.name && existing.size === file.size
      )
      if (!isDuplicate) {
        validNewFiles.push(file)
      }
    }

    if (errorMsg) {
      setFormError(errorMsg)
    } else {
      setFormError(null)
      setAttachments((prev) => [...prev, ...validNewFiles])
    }

    e.target.value = ''
  }

  const handleRemoveAttachment = (indexToRemove) => {
    setAttachments((prev) => prev.filter((_, idx) => idx !== indexToRemove))
  }

  // Item Handlers
  const handleProductSelect = (index, productId) => {
    const selected = products.find((p) => p.id === productId)
    setItems((prev) =>
      prev.map((it, i) => {
        if (i !== index) return it
        if (!selected) {
          return {
            ...it,
            product_id: '',
            product_name: '',
            brand: '',
            model: '',
            sku: '',
            unit_price: 0
          }
        }
        return {
          ...it,
          product_id: selected.id,
          product_name: selected.name,
          brand: selected.brand || '',
          model: selected.model || '',
          sku: selected.sku || '',
          unit_price: selected.price ? Number(selected.price) : 0
        }
      })
    )
  }

  const handleItemChange = (index, field, value) => {
    setItems((prev) =>
      prev.map((it, i) => (i === index ? { ...it, [field]: value } : it))
    )
  }

  const handleAddItem = () => {
    setItems((prev) => [
      ...prev,
      {
        id: Date.now(),
        product_id: '',
        product_name: '',
        brand: '',
        model: '',
        sku: '',
        quantity: 1,
        unit_price: 0
      }
    ])
  }

  const handleRemoveItem = (index) => {
    if (items.length <= 1) return
    setItems((prev) => prev.filter((_, i) => i !== index))
  }

  const handlePayInFull = () => {
    setPaidAmount(calculatedTotal)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    const formEl = e.currentTarget
    clearAllErrors()

    const errors = {}
    if (customerName.trim().length < 2) {
      errors.customerName = 'Customer Name must be at least 2 characters.'
    }

    if (contactInfo.trim().length < 5) {
      errors.contactInfo = 'Contact Information must be at least 5 characters (Phone or Email).'
    }

    if (items.length === 0) {
      errors._form = 'Order must contain at least one product.'
    } else {
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (!it.product_name.trim() && !it.product_id) {
          errors[`item_${i}_name`] = `Item #${i + 1} requires a product selection or custom name.`
          break
        }
        if (Number(it.quantity) <= 0) {
          errors[`item_${i}_qty`] = `Item #${i + 1} quantity must be at least 1.`
          break
        }
        if (Number(it.unit_price) < 0) {
          errors[`item_${i}_price`] = `Item #${i + 1} selling price cannot be negative.`
          break
        }
      }
    }

    if (numPaid > calculatedTotal) {
      errors.paidAmount = 'Received amount cannot exceed the order total.'
    }

    if (Object.keys(errors).length > 0) {
      const firstErr = Object.values(errors)[0]
      handleValidationFailure(formEl, errors, firstErr)
      return
    }

    setIsSubmitting(true)
    try {
      const formattedItems = items.map((it) => ({
        product_id: it.product_id || null,
        product_name: it.product_name,
        brand: it.brand,
        model: it.model,
        sku: it.sku,
        quantity: Number(it.quantity),
        unit_price: Number(it.unit_price)
      }))

      const result = await createSalesOrder({
        customer_name: customerName.trim(),
        contact_info: contactInfo.trim(),
        customer_email: customerEmail.trim() || null,
        customer_phone: customerPhone.trim() || null,
        customer_address: customerAddress.trim() || null,
        assigned_engineer_id: assignedEngineerId || null,
        expected_delivery_date: expectedDeliveryDate ? new Date(expectedDeliveryDate).toISOString() : null,
        discount_amount: numDiscount,
        tax_amount: numTax,
        items: formattedItems,
        paid_amount: numPaid,
        payment_method: paymentMethod,
        employee_remarks: employeeRemarks.trim() || null
      })

      // Upload supporting attachments if provided
      let attachmentFailures = 0
      if (attachments.length > 0 && result?.id && uploadOrderAttachments) {
        try {
          await uploadOrderAttachments(result.id, attachments)
        } catch (attErr) {
          console.error('Order created but failed to upload some attachments:', attErr)
          attachmentFailures++
        }
      }

      if (onOrderCreated) {
        onOrderCreated(result, attachmentFailures)
      }
      handleClose()
    } catch (err) {
      console.error('Failed to create sales order:', err)
      const msg = err.message || 'Failed to create sales order. Please try again.'
      const matched = mapServerErrorToField(msg, [
        { pattern: /customer.?name/i, field: 'customerName' },
        { pattern: /contact/i, field: 'contactInfo' },
        { pattern: /paid|received|exceed/i, field: 'paidAmount' }
      ])
      if (matched) {
        handleValidationFailure(formEl, { [matched]: msg }, msg)
      } else {
        setFormError(msg)
        focusFirstInvalidField(formEl, {})
      }
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div
      className="admin-modal-backdrop"
      onClick={handleClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-order-modal-title"
    >
      <div
        className="admin-modal-dialog"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '900px',
          width: 'min(900px, calc(100vw - 20px))',
          maxHeight: 'min(92vh, calc(100dvh - 24px))',
          display: 'flex',
          flexDirection: 'column'
        }}
      >
        {/* Modal Header */}
        <div className="admin-modal-header">
          <div>
            <h2 id="create-order-modal-title" className="admin-modal-title">
              Create Sales Order
            </h2>
            <span className="modal-subtitle-note">
              Record hardware sales, custom PC builds, and customer transactions.
            </span>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={handleClose}
            disabled={isSubmitting}
            aria-label="Close create order modal"
          >
            ✕
          </button>
        </div>

        {/* Modal Form */}
        <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div className="admin-modal-body" style={{ overflowY: 'auto', flex: 1, padding: '20px 24px' }}>
            {formError && (
              <div
                className="admin-banner-disclaimer ars-form-error-banner"
                role="alert"
                style={{ borderColor: '#ef4444', color: '#b91c1c', background: '#fee2e2', marginBottom: '16px' }}
              >
                <strong>Error:</strong> {formError}
              </div>
            )}

            {/* Customer Details */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '16px', marginBottom: '16px' }}>
              <div className="form-group">
                <label htmlFor="order-cust-name" className="form-label">
                  Customer Name <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <input
                  id="order-cust-name"
                  type="text"
                  data-field="customerName"
                  className={`form-input ${fieldErrors.customerName ? 'ars-field-invalid' : ''}`}
                  placeholder="e.g. Ramesh Verma or ABC Enterprises"
                  value={customerName}
                  onChange={(e) => {
                    setCustomerName(e.target.value)
                    clearFieldError('customerName')
                  }}
                  required
                  disabled={isSubmitting}
                  {...getFieldAccessibilityProps('customerName', fieldErrors.customerName, 'create-order')}
                />
                {fieldErrors.customerName && (
                  <p id="create-order-customerName-error" className="ars-field-error" role="alert">
                    {fieldErrors.customerName}
                  </p>
                )}
              </div>

              <div className="form-group">
                <label htmlFor="order-cust-contact" className="form-label">
                  Contact Information <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <input
                  id="order-cust-contact"
                  type="text"
                  data-field="contactInfo"
                  className={`form-input ${fieldErrors.contactInfo ? 'ars-field-invalid' : ''}`}
                  placeholder="e.g. +91 9876543210 or customer@domain.com"
                  value={contactInfo}
                  onChange={(e) => {
                    setContactInfo(e.target.value)
                    clearFieldError('contactInfo')
                  }}
                  required
                  disabled={isSubmitting}
                  {...getFieldAccessibilityProps('contactInfo', fieldErrors.contactInfo, 'create-order')}
                />
                {fieldErrors.contactInfo && (
                  <p id="create-order-contactInfo-error" className="ars-field-error" role="alert">
                    {fieldErrors.contactInfo}
                  </p>
                )}
              </div>

              <div className="form-group">
                <label htmlFor="order-cust-phone" className="form-label">
                  Customer Phone
                </label>
                <input
                  id="order-cust-phone"
                  type="tel"
                  className="form-input"
                  placeholder="e.g. 9876543210"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  disabled={isSubmitting}
                />
              </div>

              <div className="form-group">
                <label htmlFor="order-cust-email" className="form-label">
                  Customer Email
                </label>
                <input
                  id="order-cust-email"
                  type="email"
                  className="form-input"
                  placeholder="e.g. customer@example.com"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  disabled={isSubmitting}
                />
              </div>

              <div className="form-group" style={{ gridColumn: '1 / -1' }}>
                <label htmlFor="order-cust-address" className="form-label">
                  Delivery / Site Address
                </label>
                <input
                  id="order-cust-address"
                  type="text"
                  className="form-input"
                  placeholder="Street, locality, city, pincode"
                  value={customerAddress}
                  onChange={(e) => setCustomerAddress(e.target.value)}
                  disabled={isSubmitting}
                />
              </div>
            </div>

            {/* Realtime Duplicate Customer Suggestions */}
            <DuplicateCustomerSuggestionPanel
              candidate={{
                name: customerName,
                phone: customerPhone || contactInfo,
                email: customerEmail || contactInfo
              }}
              existingCustomers={existingCustomers}
              userRole={adminUser?.role}
              onSelectCustomer={(c) => {
                if (c.name) setCustomerName(c.name)
                if (c.phone) {
                  setCustomerPhone(c.phone)
                  if (!contactInfo) setContactInfo(c.phone)
                }
                if (c.email) {
                  setCustomerEmail(c.email)
                  if (!contactInfo && !c.phone) setContactInfo(c.email)
                }
                if (c.address) setCustomerAddress(c.address)
              }}
            />

            {/* Engineer Assignment & Delivery Schedule */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px', marginBottom: '20px', padding: '12px 16px', background: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
              <div className="form-group">
                <label htmlFor="order-assigned-eng" className="form-label">
                  Assign Technical Staff / Engineer
                </label>
                <select
                  id="order-assigned-eng"
                  className="form-select"
                  value={assignedEngineerId}
                  onChange={(e) => setAssignedEngineerId(e.target.value)}
                  disabled={isSubmitting}
                >
                  <option value="">— Unassigned (Assign Later) —</option>
                  {technicalStaff.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.full_name || st.email} ({st.employee_code || st.role})
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label htmlFor="order-delivery-date" className="form-label">
                  Expected Delivery / Completion Date
                </label>
                <input
                  id="order-delivery-date"
                  type="datetime-local"
                  className="form-input"
                  value={expectedDeliveryDate}
                  onChange={(e) => setExpectedDeliveryDate(e.target.value)}
                  disabled={isSubmitting}
                />
              </div>
            </div>

            {/* Order Items Section */}
            <div style={{ marginBottom: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 600, margin: 0, color: '#1e293b' }}>
                  Order Items ({items.length})
                </h3>
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={handleAddItem}
                  disabled={isSubmitting}
                  style={{ minHeight: '38px', padding: '6px 14px' }}
                >
                  + Add Another Product
                </button>
              </div>

              {/* Desktop Table View */}
              <div className="order-items-table-desktop" style={{ border: '1px solid #e2e8f0', borderRadius: '8px', overflow: 'hidden' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                  <thead style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                    <tr>
                      <th style={{ padding: '10px 12px', textAlign: 'left', width: '42%' }}>Product Selection</th>
                      <th style={{ padding: '10px 12px', textAlign: 'center', width: '15%' }}>Qty</th>
                      <th style={{ padding: '10px 12px', textAlign: 'right', width: '20%' }}>Selling Price (₹)</th>
                      <th style={{ padding: '10px 12px', textAlign: 'right', width: '18%' }}>Line Total (₹)</th>
                      <th style={{ padding: '10px 12px', textAlign: 'center', width: '5%' }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((it, idx) => {
                      const lineTotal = (Number(it.quantity) || 0) * (Number(it.unit_price) || 0)
                      return (
                        <tr key={it.id || idx} style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '8px 12px' }}>
                            <select
                              className="form-select"
                              style={{ width: '100%', marginBottom: '4px' }}
                              value={it.product_id}
                              onChange={(e) => handleProductSelect(idx, e.target.value)}
                              disabled={isSubmitting}
                            >
                              <option value="">-- Select Catalog Product or Custom Item --</option>
                              {products.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name} {p.sku ? `[${p.sku}]` : ''} — {p.price ? `₹${p.price}` : 'Manual Quote'}
                                </option>
                              ))}
                            </select>
                            {!it.product_id && (
                              <input
                                type="text"
                                className="form-input"
                                placeholder="Enter custom item name / specifications..."
                                data-field={`item_${idx}_name`}
                                value={it.product_name}
                                onChange={(e) => {
                                  handleItemChange(idx, 'product_name', e.target.value)
                                  clearFieldError(`item_${idx}_name`)
                                }}
                                disabled={isSubmitting}
                                style={{ fontSize: '12px', padding: '6px 8px' }}
                                aria-invalid={fieldErrors[`item_${idx}_name`] ? 'true' : undefined}
                              />
                            )}
                          </td>
                          <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                            <input
                              type="number"
                              min="1"
                              data-field={`item_${idx}_qty`}
                              className={`form-input ${fieldErrors[`item_${idx}_qty`] ? 'ars-field-invalid' : ''}`}
                              style={{ width: '70px', textAlign: 'center' }}
                              value={it.quantity}
                              onChange={(e) => {
                                handleItemChange(idx, 'quantity', e.target.value)
                                clearFieldError(`item_${idx}_qty`)
                              }}
                              disabled={isSubmitting}
                              required
                              aria-invalid={fieldErrors[`item_${idx}_qty`] ? 'true' : undefined}
                            />
                          </td>
                          <td style={{ padding: '8px 12px', textAlign: 'right' }}>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              data-field={`item_${idx}_price`}
                              className={`form-input ${fieldErrors[`item_${idx}_price`] ? 'ars-field-invalid' : ''}`}
                              style={{ width: '100px', textAlign: 'right' }}
                              value={it.unit_price}
                              onChange={(e) => {
                                handleItemChange(idx, 'unit_price', e.target.value)
                                clearFieldError(`item_${idx}_price`)
                              }}
                              disabled={isSubmitting}
                              required
                              aria-invalid={fieldErrors[`item_${idx}_price`] ? 'true' : undefined}
                            />
                          </td>
                          <td style={{ padding: '8px 12px', textAlign: 'right', fontWeight: 600, color: '#0f172a' }}>
                            ₹{lineTotal.toFixed(2)}
                          </td>
                          <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                            {items.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(idx)}
                                style={{ background: 'transparent', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: '16px' }}
                                title="Remove line"
                                aria-label={`Remove Item ${idx + 1}`}
                              >
                                ✕
                              </button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Responsive Cards View */}
              <div className="order-items-cards-mobile">
                {items.map((it, idx) => {
                  const lineTotal = (Number(it.quantity) || 0) * (Number(it.unit_price) || 0)
                  return (
                    <div key={it.id || idx} className="order-item-card-mobile">
                      <div className="order-item-card-mobile-header">
                        <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#1e293b' }}>
                          Item #{idx + 1}
                        </span>
                        {items.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(idx)}
                            style={{
                              background: '#fee2e2',
                              border: '1px solid #fecaca',
                              color: '#b91c1c',
                              borderRadius: '6px',
                              width: '44px',
                              height: '44px',
                              minWidth: '44px',
                              minHeight: '44px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              cursor: 'pointer',
                              fontSize: '1.1rem',
                              fontWeight: 700
                            }}
                            title="Remove line"
                            aria-label={`Remove Item ${idx + 1}`}
                          >
                            ✕
                          </button>
                        )}
                      </div>

                      <div>
                        <label className="form-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                          Product Selection
                        </label>
                        <select
                          className="form-select"
                          style={{ width: '100%', marginBottom: '6px' }}
                          value={it.product_id}
                          onChange={(e) => handleProductSelect(idx, e.target.value)}
                          disabled={isSubmitting}
                        >
                          <option value="">-- Select Catalog Product or Custom Item --</option>
                          {products.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} {p.sku ? `[${p.sku}]` : ''} — {p.price ? `₹${p.price}` : 'Manual Quote'}
                            </option>
                          ))}
                        </select>
                        {!it.product_id && (
                          <input
                            type="text"
                            className="form-input"
                            placeholder="Enter custom item name / specifications..."
                            value={it.product_name}
                            onChange={(e) => handleItemChange(idx, 'product_name', e.target.value)}
                            disabled={isSubmitting}
                            style={{ fontSize: '13px' }}
                          />
                        )}
                      </div>

                      <div className="order-item-card-mobile-grid">
                        <div>
                          <label className="form-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                            Quantity
                          </label>
                          <input
                            type="number"
                            min="1"
                            className="form-input"
                            value={it.quantity}
                            onChange={(e) => handleItemChange(idx, 'quantity', e.target.value)}
                            disabled={isSubmitting}
                            required
                          />
                        </div>
                        <div>
                          <label className="form-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                            Selling Price (₹)
                          </label>
                          <input
                            type="number"
                            min="0"
                            step="0.01"
                            className="form-input"
                            value={it.unit_price}
                            onChange={(e) => handleItemChange(idx, 'unit_price', e.target.value)}
                            disabled={isSubmitting}
                            required
                          />
                        </div>
                      </div>

                      <div className="order-item-card-mobile-total">
                        <span>Line Total:</span>
                        <span>₹{lineTotal.toFixed(2)}</span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            {/* Payment & Totals Section */}
            <div style={{ background: '#f8fafc', padding: '16px', borderRadius: '8px', border: '1px solid #e2e8f0', marginBottom: '16px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '16px', alignItems: 'center', marginBottom: '12px' }}>
                <div>
                  <label className="form-label" style={{ marginBottom: '4px' }}>Discount (₹)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="form-input"
                    value={discountAmount}
                    onChange={(e) => setDiscountAmount(Math.max(0, parseFloat(e.target.value) || 0))}
                    disabled={isSubmitting}
                  />
                </div>

                <div>
                  <label className="form-label" style={{ marginBottom: '4px' }}>Tax (₹)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="form-input"
                    value={taxAmount}
                    onChange={(e) => setTaxAmount(Math.max(0, parseFloat(e.target.value) || 0))}
                    disabled={isSubmitting}
                  />
                </div>

                <div>
                  <label className="form-label" style={{ marginBottom: '4px' }}>Payment Method</label>
                  <select
                    className="form-select"
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    disabled={isSubmitting}
                  >
                    <option value="cash">Cash</option>
                    <option value="upi">UPI (GPay, PhonePe, Paytm)</option>
                    <option value="bank_transfer">Bank Transfer (NEFT / IMPS)</option>
                    <option value="card">Card Payment</option>
                    <option value="cheque">Cheque</option>
                    <option value="other">Other / Store Credit</option>
                  </select>
                </div>

                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                    <label className="form-label" style={{ margin: 0 }}>Amount Received (₹)</label>
                    <button
                      type="button"
                      onClick={handlePayInFull}
                      style={{ fontSize: '12px', background: 'none', border: 'none', color: '#0284c7', cursor: 'pointer', textDecoration: 'underline', padding: '4px' }}
                    >
                      Received in Full
                    </button>
                  </div>
                  <input
                    type="number"
                    min="0"
                    max={calculatedTotal}
                    step="0.01"
                    data-field="paidAmount"
                    className={`form-input ${fieldErrors.paidAmount ? 'ars-field-invalid' : ''}`}
                    value={paidAmount}
                    onChange={(e) => {
                      setPaidAmount(e.target.value)
                      clearFieldError('paidAmount')
                    }}
                    disabled={isSubmitting}
                    {...getFieldAccessibilityProps('paidAmount', fieldErrors.paidAmount, 'create-order')}
                  />
                  {fieldErrors.paidAmount && (
                    <p id="create-order-paidAmount-error" className="ars-field-error" role="alert">
                      {fieldErrors.paidAmount}
                    </p>
                  )}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '16px', alignItems: 'center', paddingTop: '10px', borderTop: '1px solid #e2e8f0' }}>
                <div>
                  <div style={{ fontSize: '12px', color: '#64748b' }}>Subtotal:</div>
                  <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155' }}>
                    ₹{calculatedSubtotal.toFixed(2)}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '12px', color: '#64748b' }}>Order Total:</div>
                  <div style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a' }}>
                    ₹{calculatedTotal.toFixed(2)}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '12px', color: '#64748b' }}>Balance Due:</div>
                  <div style={{ fontSize: '17px', fontWeight: 600, color: balance > 0 ? '#b91c1c' : '#15803d' }}>
                    ₹{balance.toFixed(2)}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: '12px', color: '#64748b' }}>Payment Status:</div>
                  <span
                    style={{
                      display: 'inline-block',
                      marginTop: '4px',
                      padding: '4px 10px',
                      borderRadius: '999px',
                      fontSize: '12px',
                      fontWeight: 600,
                      background: derivedPaymentStatus === 'PAID' || derivedPaymentStatus === 'RECEIVED' ? '#dcfce7' : derivedPaymentStatus === 'PARTIAL' ? '#fef3c7' : '#fee2e2',
                      color: derivedPaymentStatus === 'PAID' || derivedPaymentStatus === 'RECEIVED' ? '#166534' : derivedPaymentStatus === 'PARTIAL' ? '#92400e' : '#991b1b'
                    }}
                  >
                    {derivedPaymentStatus === 'PAID' ? 'RECEIVED' : derivedPaymentStatus}
                  </span>
                </div>
              </div>
            </div>

            {/* Supporting Documents Section (Optional) */}
            <div style={{ background: '#f8fafc', padding: '16px', borderRadius: '8px', border: '1px solid #e2e8f0', marginBottom: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <label className="form-label" style={{ margin: 0, fontWeight: 600, color: '#0f172a' }}>
                    Supporting Documents (Optional)
                  </label>
                  <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                    Attach customer documents, quotations, purchase records, payment proof, or requirement sheets (JPG, PNG, PDF up to 10 MB each).
                  </div>
                </div>
                <label
                  className="btn-outline"
                  style={{
                    cursor: isSubmitting ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    padding: '6px 14px',
                    borderRadius: '6px',
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    color: '#334155',
                    fontWeight: 500
                  }}
                >
                  <span>📎 Choose Files</span>
                  <input
                    type="file"
                    multiple
                    accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
                    onChange={handleFilesSelected}
                    disabled={isSubmitting}
                    style={{ display: 'none' }}
                  />
                </label>
              </div>

              {attachments.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '12px' }}>
                  {attachments.map((file, idx) => {
                    const ext = file.name.split('.').pop().toUpperCase()
                    const isPdf = ext === 'PDF' || file.type === 'application/pdf'
                    return (
                      <div
                        key={`${file.name}-${idx}`}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          background: '#ffffff',
                          padding: '8px 12px',
                          borderRadius: '6px',
                          border: '1px solid #e2e8f0',
                          fontSize: '13px'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1, marginRight: '12px' }}>
                          <span
                            style={{
                              padding: '2px 6px',
                              borderRadius: '4px',
                              fontSize: '11px',
                              fontWeight: 700,
                              background: isPdf ? '#fee2e2' : '#e0f2fe',
                              color: isPdf ? '#991b1b' : '#0369a1',
                              flexShrink: 0
                            }}
                          >
                            {ext || 'FILE'}
                          </span>
                          <span
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              color: '#1e293b',
                              fontWeight: 500
                            }}
                            title={file.name}
                          >
                            {file.name}
                          </span>
                          <span style={{ fontSize: '11px', color: '#64748b', flexShrink: 0 }}>
                            ({formatFileSize(file.size)})
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemoveAttachment(idx)}
                          disabled={isSubmitting}
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#ef4444',
                            cursor: isSubmitting ? 'not-allowed' : 'pointer',
                            fontSize: '16px',
                            padding: '4px 8px',
                            lineHeight: 1
                          }}
                          title="Remove file"
                          aria-label={`Remove ${file.name}`}
                        >
                          ✕
                        </button>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div style={{ fontSize: '12px', color: '#94a3b8', fontStyle: 'italic', marginTop: '6px' }}>
                  No supporting documents selected.
                </div>
              )}
            </div>

            {/* Employee Remarks */}
            <div className="form-group" style={{ marginBottom: '8px' }}>
              <label htmlFor="order-remarks" className="form-label">
                Employee Remarks / Deal Notes (Optional)
              </label>
              <textarea
                id="order-remarks"
                className="form-input"
                rows="2"
                placeholder="e.g. Quoted via WhatsApp; customer pickup scheduled for tomorrow afternoon."
                value={employeeRemarks}
                onChange={(e) => setEmployeeRemarks(e.target.value)}
                disabled={isSubmitting}
              />
            </div>
          </div>

          {/* Modal Footer */}
          <div className="admin-modal-footer">
            <button
              type="button"
              className="btn-outline"
              onClick={handleClose}
              disabled={isSubmitting}
              style={{ minHeight: '44px', padding: '10px 20px', fontSize: '14px', fontWeight: 600 }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={isSubmitting}
              style={{ minHeight: '44px', padding: '10px 20px', fontSize: '14px', fontWeight: 600 }}
            >
              {isSubmitting ? 'Creating Order...' : 'Create Sales Order'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
