import { useState, useEffect, useMemo } from 'react'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import { focusFirstInvalidField, getFieldAccessibilityProps } from '../../utils/formValidation'
import {
  canEditBillingDocuments,
  createEmptyBillingItemRow,
  calculateBillingLineAmount,
  calculateBillingTotals,
  formatBillingINR,
  validateBillingEditInput
} from '../../utils/invoiceChallanHelper'

export default function EditInvoiceChallanModal({
  documentRecord,
  isOpen,
  onClose,
  onUpdated
}) {
  const { adminUser } = useAdminAuth()
  const { editBillingDocument } = useAdminData()
  const canEdit = canEditBillingDocuments(adminUser)

  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [customerEmail, setCustomerEmail] = useState('')
  const [customerCompany, setCustomerCompany] = useState('')
  const [customerAddress, setCustomerAddress] = useState('')
  const [originalWorkSummary, setOriginalWorkSummary] = useState('')
  const [remarks, setRemarks] = useState('')
  const [gstEnabled, setGstEnabled] = useState(false)
  const [items, setItems] = useState([])
  const [editReason, setEditReason] = useState('')

  const [formError, setFormError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (!isOpen || !documentRecord) return
    setCustomerName(documentRecord.customer_name || '')
    setCustomerPhone(documentRecord.customer_phone || '')
    setCustomerEmail(documentRecord.customer_email || '')
    setCustomerCompany(documentRecord.customer_company || '')
    setCustomerAddress(documentRecord.customer_address || '')
    setOriginalWorkSummary(documentRecord.original_work_summary || '')
    setRemarks(documentRecord.remarks || '')
    setGstEnabled(Boolean(documentRecord.gst_enabled))
    const mappedItems = Array.isArray(documentRecord.items)
      ? documentRecord.items.map((it, idx) => ({
          localId: it.id || `edit-row-${idx}-${Date.now()}`,
          item_source: it.item_source || 'manual',
          description: it.description || '',
          serial_or_identifier: it.serial_or_identifier || '',
          quantity: it.quantity ?? 1,
          rate: it.rate ?? 0,
          selected: true
        }))
      : []
    setItems(mappedItems.length > 0 ? mappedItems : [createEmptyBillingItemRow('manual')])
    setEditReason('')
    setFormError(null)
    setFieldErrors({})
    setIsSubmitting(false)
  }, [isOpen, documentRecord])

  const totals = useMemo(() => calculateBillingTotals(items, gstEnabled), [items, gstEnabled])

  if (!isOpen || !documentRecord || !canEdit || documentRecord.status === 'cancelled') {
    return null
  }

  const docLabel = documentRecord.document_type === 'challan' ? 'Challan' : 'Invoice'

  const handleAddRow = () => {
    setItems((prev) => [
      ...prev,
      createEmptyBillingItemRow(documentRecord.source_type === 'enquiry' ? 'additional' : 'manual')
    ])
  }

  const handleRemoveRow = (localId) => {
    setItems((prev) => (prev.length > 1 ? prev.filter((it) => it.localId !== localId) : prev))
  }

  const handleItemChange = (localId, field, value) => {
    setItems((prev) =>
      prev.map((it) => (it.localId === localId ? { ...it, [field]: value } : it))
    )
    if (formError) setFormError(null)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (isSubmitting) return

    const payload = {
      documentId: documentRecord.id,
      document_type: documentRecord.document_type,
      source_type: documentRecord.source_type,
      enquiry_id: documentRecord.enquiry_id || null,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      customer_company: customerCompany,
      customer_address: customerAddress,
      original_work_summary: originalWorkSummary,
      remarks,
      gst_enabled: gstEnabled,
      items,
      edit_reason: editReason
    }

    const formEl = e.currentTarget
    const check = validateBillingEditInput(payload)
    if (!check.valid) {
      setFieldErrors(check.errors)
      setFormError(Object.values(check.errors)[0] || 'Please check the highlighted fields.')
      focusFirstInvalidField(formEl, check.errors)
      return
    }

    setIsSubmitting(true)
    setFormError(null)
    setFieldErrors({})
    try {
      const updated = await editBillingDocument(payload)
      if (typeof onUpdated === 'function') {
        onUpdated(updated)
      }
      onClose()
    } catch (err) {
      setFormError(err?.message || `Failed to update ${docLabel} #${documentRecord.document_number}.`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div
      className="admin-modal-backdrop no-print"
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-invoice-challan-title"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.58)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 1300
      }}
    >
      <div
        className="admin-modal-card"
        style={{
          width: '100%',
          maxWidth: '940px',
          maxHeight: '92vh',
          overflowY: 'auto',
          background: '#ffffff',
          borderRadius: '14px',
          boxShadow: '0 24px 64px rgba(15, 23, 42, 0.25)',
          padding: '22px'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <div>
            <h2 id="edit-invoice-challan-title" style={{ margin: 0, fontSize: '1.18rem', fontWeight: 800, color: '#0f172a' }}>
              ✏️ Edit {docLabel} #{documentRecord.document_number} (v{documentRecord.current_version || 1} → v{(documentRecord.current_version || 1) + 1})
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.8rem', color: '#64748b' }}>
              Document number #{documentRecord.document_number} stays unchanged. Previous versions remain preserved in audit history.
            </p>
          </div>
          <button type="button" className="btn-outline btn-sm" onClick={onClose} disabled={isSubmitting}>
            ✕ Close
          </button>
        </div>

        {formError && (
          <div
            role="alert"
            style={{
              marginBottom: '14px',
              padding: '10px 14px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              color: '#991b1b',
              fontSize: '0.84rem',
              fontWeight: 600
            }}
          >
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate>
          {/* Mandatory Reason for Change */}
          <div style={{ padding: '12px 14px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', marginBottom: '14px' }}>
            <label htmlFor="billing-edit-reason" style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#92400e', marginBottom: '4px' }}>
              Reason for Change <span style={{ color: '#ef4444' }}>*</span>
            </label>
            <input
              id="billing-edit-reason"
              type="text"
              className="admin-input"
              value={editReason}
              onChange={(e) => {
                setEditReason(e.target.value)
                if (fieldErrors.edit_reason) setFieldErrors((prev) => ({ ...prev, edit_reason: undefined }))
              }}
              placeholder="Explain why this document is being edited (min 5 characters)..."
              style={{ width: '100%', height: '38px', background: '#ffffff', borderColor: fieldErrors.edit_reason ? '#ef4444' : undefined }}
              {...getFieldAccessibilityProps('edit_reason', fieldErrors.edit_reason, 'billing-edit-reason')}
            />
            {fieldErrors.edit_reason && (
              <span id="billing-edit-reason-error" className="ars-field-error" role="alert">{fieldErrors.edit_reason}</span>
            )}
          </div>

          {/* Customer Details */}
          <div style={{ padding: '14px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', marginBottom: '14px' }}>
            <h4 style={{ margin: '0 0 10px', fontSize: '0.9rem', fontWeight: 700, color: '#0f172a' }}>
              Customer &amp; Remarks
            </h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Customer Name <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerName}
                  onChange={(e) => {
                    setCustomerName(e.target.value)
                    if (fieldErrors.customer_name) setFieldErrors((prev) => ({ ...prev, customer_name: undefined }))
                  }}
                  style={{ width: '100%', height: '36px', borderColor: fieldErrors.customer_name ? '#ef4444' : undefined }}
                  {...getFieldAccessibilityProps('customer_name', fieldErrors.customer_name, 'billing-edit-customer-name')}
                />
                {fieldErrors.customer_name && (
                  <span id="billing-edit-customer-name-error" className="ars-field-error" role="alert">{fieldErrors.customer_name}</span>
                )}
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Mobile Number
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Email
                </label>
                <input
                  type="email"
                  className="admin-input"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Company
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerCompany}
                  onChange={(e) => setCustomerCompany(e.target.value)}
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Address
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerAddress}
                  onChange={(e) => setCustomerAddress(e.target.value)}
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              {documentRecord.source_type === 'direct' && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                    Work / Service Summary
                  </label>
                  <textarea
                    className="admin-textarea"
                    rows={2}
                    value={originalWorkSummary}
                    onChange={(e) => setOriginalWorkSummary(e.target.value)}
                    style={{ width: '100%', fontSize: '0.84rem' }}
                  />
                </div>
              )}
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Document Remarks
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
            </div>
          </div>

          {/* Line Items */}
          <div style={{ padding: '14px', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '10px', marginBottom: '14px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <h4 style={{ margin: 0, fontSize: '0.9rem', fontWeight: 700, color: '#0f172a' }}>
                Work &amp; Line Items
              </h4>
              <button type="button" className="btn-outline btn-sm" onClick={handleAddRow}>
                ➕ Add Item Row
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {items.map((row, idx) => (
                <div key={row.localId} style={{ padding: '8px 10px', background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '0.74rem', fontWeight: 700, color: '#475569' }}>
                    <span>Line #{idx + 1}</span>
                    {items.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleRemoveRow(row.localId)}
                        style={{ background: '#fee2e2', border: '1px solid #fecaca', borderRadius: '4px', color: '#991b1b', padding: '1px 7px', cursor: 'pointer', fontSize: '0.72rem' }}
                      >
                        ✕ Remove
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))', gap: '8px', alignItems: 'center' }}>
                    <input
                      type="text"
                      className="admin-input"
                      value={row.description}
                      onChange={(e) => handleItemChange(row.localId, 'description', e.target.value)}
                      placeholder="Particulars *"
                      style={{ height: '34px', fontSize: '0.82rem' }}
                    />
                    <input
                      type="text"
                      className="admin-input"
                      value={row.serial_or_identifier || ''}
                      onChange={(e) => handleItemChange(row.localId, 'serial_or_identifier', e.target.value)}
                      placeholder="S/N (optional)"
                      style={{ height: '34px', fontSize: '0.82rem' }}
                    />
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      className="admin-input"
                      value={row.quantity}
                      onChange={(e) => handleItemChange(row.localId, 'quantity', e.target.value)}
                      style={{ height: '34px', fontSize: '0.82rem' }}
                    />
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className="admin-input"
                      value={row.rate}
                      onChange={(e) => handleItemChange(row.localId, 'rate', e.target.value)}
                      style={{ height: '34px', fontSize: '0.82rem' }}
                    />
                    <div style={{ textAlign: 'right', fontWeight: 700, fontSize: '0.85rem' }}>
                      {formatBillingINR(calculateBillingLineAmount(row.quantity, row.rate))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* GST & Summary */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px', marginBottom: '16px' }}>
            <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', display: 'flex', alignItems: 'center' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', fontWeight: 700, fontSize: '0.88rem' }}>
                <input
                  type="checkbox"
                  checked={gstEnabled}
                  onChange={(e) => setGstEnabled(e.target.checked)}
                />
                <span>Include 18% GST</span>
              </label>
            </div>
            <div style={{ padding: '12px 14px', background: '#0f172a', color: '#ffffff', borderRadius: '10px', fontSize: '0.88rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#cbd5e1', marginBottom: '4px' }}>
                <span>Items Total</span>
                <strong>{formatBillingINR(totals.items_subtotal)}</strong>
              </div>
              {gstEnabled && (
                <div style={{ display: 'flex', justifyContent: 'space-between', color: '#93c5fd', marginBottom: '4px' }}>
                  <span>GST (18%)</span>
                  <strong>{formatBillingINR(totals.gst_amount)}</strong>
                </div>
              )}
              <div style={{ borderTop: '1px solid #334155', paddingTop: '6px', display: 'flex', justifyContent: 'space-between', fontSize: '1.05rem', fontWeight: 800 }}>
                <span>Updated Grand Total</span>
                <span>{formatBillingINR(totals.grand_total)}</span>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="btn-outline" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </button>
            <button type="submit" id="billing-save-edit-btn" className="btn-primary" disabled={isSubmitting}>
              {isSubmitting ? 'Saving Revision...' : `✓ Save Revision (v${(documentRecord.current_version || 1) + 1})`}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
