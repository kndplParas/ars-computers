import { useState, useEffect, useMemo, useRef } from 'react'
import { useAdminData } from '../../context/adminDataContext'
import { useAdminAuth } from '../../context/adminAuthContext'
import { focusFirstInvalidField, getFieldAccessibilityProps } from '../../utils/formValidation'
import {
  canCreateBillingDocuments,
  createEmptyBillingItemRow,
  calculateBillingLineAmount,
  calculateBillingTotals,
  formatBillingINR,
  extractEnquiryDeviceAndProblemDetails,
  extractEnquirySnapshotForBilling,
  buildBillingItemsFromEnquiry,
  getMeaningfulDeviceDetailRows,
  getMeaningfulProblemDescription,
  validateBillingDocumentInput,
  generateBillingClientToken
} from '../../utils/invoiceChallanHelper'

export default function CreateInvoiceChallanModal({
  isOpen,
  onClose,
  initialEnquiry = null,
  onCreated
}) {
  const { adminUser } = useAdminAuth()
  const {
    enquiries = [],
    fetchEnquiryReceivedItems,
    createBillingDocument
  } = useAdminData()

  const canCreate = canCreateBillingDocuments(adminUser)

  const [documentType, setDocumentType] = useState('invoice')
  const [sourceType, setSourceType] = useState(initialEnquiry ? 'enquiry' : 'enquiry')
  const [enquirySearch, setEnquirySearch] = useState('')
  const [selectedEnquiryId, setSelectedEnquiryId] = useState(initialEnquiry?.id || '')

  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [customerEmail, setCustomerEmail] = useState('')
  const [customerCompany, setCustomerCompany] = useState('')
  const [customerAddress, setCustomerAddress] = useState('')
  const [originalWorkSummary, setOriginalWorkSummary] = useState('')
  const [remarks, setRemarks] = useState('')
  const [gstEnabled, setGstEnabled] = useState(false)

  const [items, setItems] = useState([createEmptyBillingItemRow('manual')])
  const [isLoadingEnquiryItems, setIsLoadingEnquiryItems] = useState(false)
  const [formError, setFormError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [isSubmitting, setIsSubmitting] = useState(false)
  const clientTokenRef = useRef(generateBillingClientToken())

  const eligibleEnquiries = useMemo(() => {
    return (enquiries || []).filter((e) => !e.is_in_bin && !e.is_removed)
  }, [enquiries])

  const filteredEnquiries = useMemo(() => {
    const q = enquirySearch.trim().toLowerCase()
    if (!q) return eligibleEnquiries.slice(0, 40)
    return eligibleEnquiries
      .filter((e) => {
        const num = String(e.enquiry_number || '').toLowerCase()
        const name = String(e.customer_name || e.name || '').toLowerCase()
        const phone = String(e.customer_phone || e.phone || e.contact_info || '').toLowerCase()
        return num.includes(q) || name.includes(q) || phone.includes(q)
      })
      .slice(0, 40)
  }, [eligibleEnquiries, enquirySearch])

  const selectedEnquiry = useMemo(() => {
    if (!selectedEnquiryId) return null
    return eligibleEnquiries.find((e) => e.id === selectedEnquiryId) || initialEnquiry || null
  }, [eligibleEnquiries, selectedEnquiryId, initialEnquiry])

  const enquiryDeviceAndProblem = useMemo(() => {
    if (sourceType !== 'enquiry' || !selectedEnquiry) return null
    return extractEnquiryDeviceAndProblemDetails(selectedEnquiry)
  }, [sourceType, selectedEnquiry])

  // Reset modal state on open
  useEffect(() => {
    if (!isOpen) return
    clientTokenRef.current = generateBillingClientToken()
    setFormError(null)
    setFieldErrors({})
    setIsSubmitting(false)
    setGstEnabled(false)
    setRemarks('')
    setDocumentType('invoice')

    if (initialEnquiry) {
      setSourceType('enquiry')
      setSelectedEnquiryId(initialEnquiry.id)
      setEnquirySearch(initialEnquiry.enquiry_number || '')
    } else {
      setSourceType('enquiry')
      setSelectedEnquiryId('')
      setEnquirySearch('')
      setCustomerName('')
      setCustomerPhone('')
      setCustomerEmail('')
      setCustomerCompany('')
      setCustomerAddress('')
      setOriginalWorkSummary('')
      setItems([createEmptyBillingItemRow('additional')])
    }
  }, [isOpen, initialEnquiry])

  // Auto-fetch enquiry snapshot + received items when an enquiry is selected
  useEffect(() => {
    let active = true
    async function hydrateFromEnquiry() {
      if (!isOpen || sourceType !== 'enquiry' || !selectedEnquiry) return
      const snap = extractEnquirySnapshotForBilling(selectedEnquiry)
      if (!snap) return

      setCustomerName(snap.customer_name)
      setCustomerPhone(snap.customer_phone)
      setCustomerEmail(snap.customer_email)
      setCustomerCompany(snap.customer_company)
      setCustomerAddress(snap.customer_address)
      setOriginalWorkSummary(snap.original_work_summary)

      setIsLoadingEnquiryItems(true)
      try {
        let received = []
        if (typeof fetchEnquiryReceivedItems === 'function') {
          const res = await fetchEnquiryReceivedItems(selectedEnquiry.id)
          received = Array.isArray(res?.active_items) ? res.active_items : []
        }
        if (active) {
          const built = buildBillingItemsFromEnquiry(selectedEnquiry, received)
          setItems(built.length > 0 ? built : [createEmptyBillingItemRow('additional')])
        }
      } catch {
        if (active) {
          const built = buildBillingItemsFromEnquiry(selectedEnquiry, [])
          setItems(built.length > 0 ? built : [createEmptyBillingItemRow('additional')])
        }
      } finally {
        if (active) setIsLoadingEnquiryItems(false)
      }
    }
    hydrateFromEnquiry()
    return () => {
      active = false
    }
  }, [isOpen, sourceType, selectedEnquiry, fetchEnquiryReceivedItems])

  const handleSwitchSource = (nextSource) => {
    setSourceType(nextSource)
    setFormError(null)
    setFieldErrors({})
    if (nextSource === 'direct') {
      setSelectedEnquiryId('')
      setCustomerName('')
      setCustomerPhone('')
      setCustomerEmail('')
      setCustomerCompany('')
      setCustomerAddress('')
      setOriginalWorkSummary('')
      setItems([createEmptyBillingItemRow('manual')])
    } else if (!selectedEnquiryId) {
      setItems([createEmptyBillingItemRow('additional')])
    }
  }

  const handleAddRow = () => {
    setItems((prev) => [
      ...prev,
      createEmptyBillingItemRow(sourceType === 'enquiry' ? 'additional' : 'manual')
    ])
  }

  const handleRemoveRow = (localId) => {
    setItems((prev) => prev.filter((it) => it.localId !== localId))
  }

  const handleItemChange = (localId, field, value) => {
    setItems((prev) =>
      prev.map((it) => (it.localId === localId ? { ...it, [field]: value } : it))
    )
    if (formError) setFormError(null)
  }

  const totals = useMemo(() => calculateBillingTotals(items, gstEnabled), [items, gstEnabled])

  if (!isOpen || !canCreate) return null

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (isSubmitting) return

    const payload = {
      document_type: documentType,
      source_type: sourceType,
      enquiry_id: sourceType === 'enquiry' ? selectedEnquiryId : null,
      enquiry_number_snapshot: sourceType === 'enquiry' ? selectedEnquiry?.enquiry_number || null : null,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      customer_company: customerCompany,
      customer_address: customerAddress,
      original_work_summary: originalWorkSummary,
      remarks,
      gst_enabled: gstEnabled,
      items,
      client_token: clientTokenRef.current
    }

    const formEl = e.currentTarget
    const check = validateBillingDocumentInput(payload)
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
      const created = await createBillingDocument(payload)
      clientTokenRef.current = generateBillingClientToken()
      if (typeof onCreated === 'function') {
        onCreated(created)
      }
      onClose()
    } catch (err) {
      setFormError(err?.message || 'Failed to issue Invoice / Challan.')
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div
      className="admin-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-invoice-challan-title"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.58)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 1200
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
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: '1px solid #e2e8f0', paddingBottom: '12px' }}>
          <div>
            <h2 id="create-invoice-challan-title" style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: '#0f172a' }}>
              🧾 Create Invoice / Challan
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.82rem', color: '#64748b' }}>
              Server assigns the next shared sequential number (7251+) automatically on issue.
            </p>
          </div>
          <button
            type="button"
            className="btn-outline btn-sm"
            onClick={onClose}
            disabled={isSubmitting}
          >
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
          {/* 1. Document Type & Creation Mode */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px', marginBottom: '16px' }}>
            <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
              <span style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '8px', textTransform: 'uppercase' }}>
                Document Type
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setDocumentType('invoice')}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '6px',
                    border: `1px solid ${documentType === 'invoice' ? '#1d4ed8' : '#cbd5e1'}`,
                    background: documentType === 'invoice' ? '#2563eb' : '#ffffff',
                    color: documentType === 'invoice' ? '#ffffff' : '#334155',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Invoice
                </button>
                <button
                  type="button"
                  onClick={() => setDocumentType('challan')}
                  style={{
                    flex: 1,
                    padding: '8px 12px',
                    borderRadius: '6px',
                    border: `1px solid ${documentType === 'challan' ? '#1d4ed8' : '#cbd5e1'}`,
                    background: documentType === 'challan' ? '#2563eb' : '#ffffff',
                    color: documentType === 'challan' ? '#ffffff' : '#334155',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Challan
                </button>
              </div>
            </div>

            <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
              <span style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#475569', marginBottom: '8px', textTransform: 'uppercase' }}>
                Creation Source
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => handleSwitchSource('enquiry')}
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${sourceType === 'enquiry' ? '#0369a1' : '#cbd5e1'}`,
                    background: sourceType === 'enquiry' ? '#0284c7' : '#ffffff',
                    color: sourceType === 'enquiry' ? '#ffffff' : '#334155',
                    fontWeight: 700,
                    fontSize: '0.84rem',
                    cursor: 'pointer'
                  }}
                >
                  From Existing Enquiry
                </button>
                <button
                  type="button"
                  onClick={() => handleSwitchSource('direct')}
                  style={{
                    flex: 1,
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: `1px solid ${sourceType === 'direct' ? '#0369a1' : '#cbd5e1'}`,
                    background: sourceType === 'direct' ? '#0284c7' : '#ffffff',
                    color: sourceType === 'direct' ? '#ffffff' : '#334155',
                    fontWeight: 700,
                    fontSize: '0.84rem',
                    cursor: 'pointer'
                  }}
                >
                  Direct (No Enquiry)
                </button>
              </div>
            </div>
          </div>

          {/* 2. Existing Enquiry Selector */}
          {sourceType === 'enquiry' && (
            <div style={{ padding: '14px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '10px', marginBottom: '16px' }}>
              <label htmlFor="billing-enquiry-search" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, color: '#1e3a8a', marginBottom: '6px' }}>
                Search &amp; Select Enquiry Number <span style={{ color: '#ef4444' }}>*</span>
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
                <input
                  id="billing-enquiry-search"
                  type="text"
                  className="admin-input"
                  value={enquirySearch}
                  onChange={(e) => setEnquirySearch(e.target.value)}
                  placeholder="Type ARS-ENQ-..., customer name, or mobile"
                  style={{ width: '100%', height: '38px', background: '#ffffff' }}
                />
                <select
                  id="billing-enquiry-select"
                  className="admin-select"
                  value={selectedEnquiryId}
                  onChange={(e) => {
                    setSelectedEnquiryId(e.target.value)
                    if (fieldErrors.enquiry_id) setFieldErrors((prev) => ({ ...prev, enquiry_id: undefined }))
                  }}
                  style={{ width: '100%', height: '38px', background: '#ffffff', borderColor: fieldErrors.enquiry_id ? '#ef4444' : undefined }}
                  {...getFieldAccessibilityProps('enquiry_id', fieldErrors.enquiry_id, 'billing-enquiry-select')}
                >
                  <option value="">-- Select Enquiry --</option>
                  {filteredEnquiries.map((enq) => (
                    <option key={enq.id} value={enq.id}>
                      {enq.enquiry_number || enq.id.slice(0, 8)} — {enq.customer_name || enq.name} ({enq.customer_phone || enq.phone || 'No phone'})
                    </option>
                  ))}
                </select>
              </div>
              {isLoadingEnquiryItems && (
                <p style={{ margin: '8px 0 0', fontSize: '0.8rem', color: '#1d4ed8' }}>
                  Fetching enquiry customer details, work summary, and received items...
                </p>
              )}
              {selectedEnquiry && !isLoadingEnquiryItems && (
                <div style={{ marginTop: '8px', fontSize: '0.8rem', color: '#1e40af' }}>
                  Linked to <strong>{selectedEnquiry.enquiry_number}</strong> • Original Enquiry record remains unchanged; you can issue multiple documents against it.
                </div>
              )}
            </div>
          )}

          {/* 2b. Clearly Separated Device Details & Problem Description from Enquiry */}
          {sourceType === 'enquiry' && enquiryDeviceAndProblem && (() => {
            const deviceRows = getMeaningfulDeviceDetailRows(enquiryDeviceAndProblem)
            const problemDesc = getMeaningfulProblemDescription(enquiryDeviceAndProblem)
            if (deviceRows.length === 0 && !problemDesc) return null
            return (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px', marginBottom: '16px' }}>
                {deviceRows.length > 0 && (
                  <div
                    data-testid="billing-enquiry-device-details"
                    style={{ padding: '12px 14px', background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '10px', fontSize: '0.82rem' }}
                  >
                    <div style={{ fontSize: '0.74rem', fontWeight: 800, color: '#0369a1', textTransform: 'uppercase', marginBottom: '8px' }}>
                      🖥️ Device Details (Original Enquiry)
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 12px', color: '#1e293b' }}>
                      {deviceRows.map((row) => (
                        <div key={row.key} style={row.fullWidth ? { gridColumn: '1 / -1' } : undefined}>
                          <span style={{ color: '#64748b', fontSize: '0.74rem', display: 'block' }}>{row.label}</span>
                          {row.key === 'diagnostics' ? (
                            <span>{row.value}</span>
                          ) : (
                            <strong>{row.value}</strong>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {problemDesc && (
                  <div
                    data-testid="billing-enquiry-problem-description"
                    style={{ padding: '12px 14px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '10px', fontSize: '0.82rem' }}
                  >
                    <div style={{ fontSize: '0.74rem', fontWeight: 800, color: '#92400e', textTransform: 'uppercase', marginBottom: '8px' }}>
                      📝 Original Customer Problem / Complaint
                    </div>
                    <div style={{ color: '#1e293b', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                      {problemDesc}
                    </div>
                  </div>
                )}
              </div>
            )
          })()}

          {/* 3. Customer & Work Details */}
          <div style={{ padding: '14px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', marginBottom: '16px' }}>
            <h4 style={{ margin: '0 0 10px', fontSize: '0.92rem', fontWeight: 700, color: '#0f172a' }}>
              Customer &amp; Work Snapshot
            </h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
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
                  placeholder="Customer full name"
                  style={{ width: '100%', height: '36px', borderColor: fieldErrors.customer_name ? '#ef4444' : undefined }}
                  {...getFieldAccessibilityProps('customer_name', fieldErrors.customer_name, 'billing-customer-name')}
                />
                {fieldErrors.customer_name && (
                  <span id="billing-customer-name-error" className="ars-field-error" role="alert">{fieldErrors.customer_name}</span>
                )}
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Mobile Number
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  placeholder="10-digit mobile"
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Email
                </label>
                <input
                  type="email"
                  className="admin-input"
                  value={customerEmail}
                  onChange={(e) => setCustomerEmail(e.target.value)}
                  placeholder="Optional email"
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Company / Organization
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerCompany}
                  onChange={(e) => setCustomerCompany(e.target.value)}
                  placeholder="Optional company"
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                  Address
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={customerAddress}
                  onChange={(e) => setCustomerAddress(e.target.value)}
                  placeholder="Customer address"
                  style={{ width: '100%', height: '36px' }}
                />
              </div>
              {sourceType === 'direct' && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                    Work / Service Summary
                  </label>
                  <textarea
                    className="admin-textarea"
                    rows={2}
                    value={originalWorkSummary}
                    onChange={(e) => setOriginalWorkSummary(e.target.value)}
                    placeholder="Work description or service notes"
                    style={{ width: '100%', fontSize: '0.84rem' }}
                  />
                </div>
              )}
            </div>
          </div>

          {/* 4. Line Items & Additional Work */}
          <div style={{ padding: '14px', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '10px', marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
              <div>
                <h4 style={{ margin: 0, fontSize: '0.92rem', fontWeight: 700, color: '#0f172a' }}>
                  Work &amp; Line Items
                </h4>
                <span style={{ fontSize: '0.76rem', color: '#64748b' }}>
                  {sourceType === 'enquiry'
                    ? 'Select fetched enquiry work / received items to include and add any additional work or parts.'
                    : 'Enter particulars, quantity, and rate for each item.'}
                </span>
              </div>
              <button
                type="button"
                id="billing-add-item-row-btn"
                className="btn-outline btn-sm"
                onClick={handleAddRow}
              >
                ➕ Add Additional Work / Item
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {items.map((row, idx) => {
                const lineAmount = calculateBillingLineAmount(row.quantity, row.rate)
                const isFetched = row.item_source === 'enquiry_work' || row.item_source === 'enquiry_received_item'
                return (
                  <div
                    key={row.localId}
                    style={{
                      padding: '10px',
                      background: row.selected === false ? '#f1f5f9' : '#f8fafc',
                      border: '1px solid #cbd5e1',
                      borderRadius: '8px',
                      opacity: row.selected === false ? 0.65 : 1
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', flexWrap: 'wrap', gap: '6px' }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.76rem', fontWeight: 700, color: '#334155', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={row.selected !== false}
                          onChange={(e) => handleItemChange(row.localId, 'selected', e.target.checked)}
                        />
                        <span>
                          Line #{idx + 1}{' '}
                          {row.item_source === 'enquiry_work'
                            ? '(Fetched Enquiry Work)'
                            : row.item_source === 'enquiry_received_item'
                              ? '(Fetched Received Item)'
                              : sourceType === 'enquiry'
                                ? '(Additional Work / Item)'
                                : ''}
                        </span>
                      </label>
                      {(!isFetched || items.length > 1) && (
                        <button
                          type="button"
                          onClick={() => handleRemoveRow(row.localId)}
                          style={{
                            background: '#fee2e2',
                            border: '1px solid #fecaca',
                            borderRadius: '6px',
                            color: '#991b1b',
                            padding: '2px 8px',
                            fontSize: '0.74rem',
                            fontWeight: 600,
                            cursor: 'pointer'
                          }}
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
                        placeholder="Particulars / Work description *"
                        disabled={row.selected === false}
                        style={{ height: '34px', fontSize: '0.82rem' }}
                      />
                      <input
                        type="text"
                        className="admin-input"
                        value={row.serial_or_identifier || ''}
                        onChange={(e) => handleItemChange(row.localId, 'serial_or_identifier', e.target.value)}
                        placeholder="S/N (optional)"
                        disabled={row.selected === false}
                        style={{ height: '34px', fontSize: '0.82rem' }}
                      />
                      <input
                        type="number"
                        min="0.01"
                        step="0.01"
                        className="admin-input"
                        value={row.quantity}
                        onChange={(e) => handleItemChange(row.localId, 'quantity', e.target.value)}
                        placeholder="Qty"
                        disabled={row.selected === false}
                        style={{ height: '34px', fontSize: '0.82rem' }}
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className="admin-input"
                        value={row.rate}
                        onChange={(e) => handleItemChange(row.localId, 'rate', e.target.value)}
                        placeholder="Rate (₹)"
                        disabled={row.selected === false}
                        style={{ height: '34px', fontSize: '0.82rem' }}
                      />
                      <div style={{ textAlign: 'right', fontWeight: 700, fontSize: '0.86rem', color: '#0f172a' }}>
                        {formatBillingINR(lineAmount)}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* 5. GST Toggle (Default OFF, Fixed 18%) & Totals */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px', marginBottom: '18px' }}>
            <div style={{ padding: '12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', fontWeight: 700, fontSize: '0.88rem', color: '#0f172a' }}>
                <input
                  id="billing-gst-toggle"
                  type="checkbox"
                  checked={gstEnabled}
                  onChange={(e) => setGstEnabled(e.target.checked)}
                />
                <span>Include 18% GST</span>
              </label>
              <p style={{ margin: '6px 0 0 24px', fontSize: '0.76rem', color: '#64748b' }}>
                {gstEnabled
                  ? 'Fixed 18% GST will be added to Items Total. (No custom % or CGST/SGST split.)'
                  : 'GST is OFF by default. No GST amount or GST row will appear on the print.'}
              </p>
              <div style={{ marginTop: '10px' }}>
                <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 600, color: '#475569', marginBottom: '3px' }}>
                  Document Remarks (Optional)
                </label>
                <input
                  type="text"
                  className="admin-input"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  placeholder="Optional payment or warranty notes"
                  style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                />
              </div>
            </div>

            <div style={{ padding: '14px', background: '#0f172a', color: '#ffffff', borderRadius: '10px', display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.88rem', color: '#cbd5e1' }}>
                <span>Items Total</span>
                <strong>{formatBillingINR(totals.items_subtotal)}</strong>
              </div>
              {gstEnabled && (
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.88rem', color: '#93c5fd' }}>
                  <span>GST (18%)</span>
                  <strong>{formatBillingINR(totals.gst_amount)}</strong>
                </div>
              )}
              <div style={{ borderTop: '1px solid #334155', paddingTop: '8px', display: 'flex', justifyContent: 'space-between', fontSize: '1.1rem', fontWeight: 800 }}>
                <span>Grand Total</span>
                <span>{formatBillingINR(totals.grand_total)}</span>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
            <button type="button" className="btn-outline" onClick={onClose} disabled={isSubmitting}>
              Cancel
            </button>
            <button
              type="submit"
              id="billing-submit-create-btn"
              className="btn-primary"
              disabled={isSubmitting}
            >
              {isSubmitting
                ? 'Issuing Document...'
                : `✓ Issue ${documentType === 'challan' ? 'Challan' : 'Invoice'}`}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
