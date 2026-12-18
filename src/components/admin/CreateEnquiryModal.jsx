import { useState, useMemo, useCallback, useRef } from 'react'
import { useAdminData } from '../../context/adminDataContext'
import { useAdminAuth } from '../../context/adminAuthContext'
import DuplicateCustomerSuggestionPanel from './DuplicateCustomerSuggestionPanel'
import { aggregateCustomers, normalizeIndianPhone10Digit } from '../../utils/customerCrmAggregator'
import {
  RECEIVED_ITEM_CONDITIONS,
  createEmptyReceivedItemRow,
  validateReceivedItemRows,
  generateReceivedItemsClientToken
} from '../../utils/enquiryReceivedItemsHelper'
import {
  focusFirstInvalidField,
  getFieldAccessibilityProps,
  mapServerErrorToField,
  useFormValidation
} from '../../utils/formValidation'
import ReceivedItemNameSelector from '../common/ReceivedItemNameSelector'
import {
  SERVICE_CATEGORIES,
  SERVICE_CATEGORY_GROUPS,
  CUSTOMER_TYPES,
  REQUEST_TYPES
} from '../../data/mockServiceRequests'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'

/**
 * ============================================================================
 * ARS Computers — Create Customer Enquiry Modal (Admin Console)
 * ============================================================================
 * Allows authorized staff (Superadmin, Admin, Account, Technical, Engineer, HR)
 * to manually log new customer enquiries and service leads (e.g. walk-ins, phone calls).
 *
 * Full Feature Parity with Public Service Enquiry Form:
 * 1. Customer & Contact Details (Name, Phone, Email, Company, Customer Type).
 * 2. Product & Hardware Details (Category, Request Type, Brand, Model, Serial, Invoice, Purchase Date).
 * 3. Problem & Diagnostics (Conditional CCTV & PC/Laptop symptoms, Detailed Problem Description).
 * 4. Service Location (In-shop vs On-site, Preferred Visit Date, On-site Address).
 * 5. Attachment & File Upload (Screenshot/photo proof).
 * 6. Role-Enforced: Inventory staff cannot create enquiries.
 * 7. Duplicate Detection: Integrates DuplicateCustomerSuggestionPanel without secondary matching systems.
 * 8. Anti-Silent Merge: Never silently overwrites or blocks enquiry creation.
 * 9. PII Protection: Respects caller role; HR role redacts customer contact info in suggestions.
 * ============================================================================
 */
export default function CreateEnquiryModal({ isOpen, onClose, onEnquiryCreated }) {
  const fileInputRef = useRef(null)
  const { adminUser } = useAdminAuth()
  const {
    enquiries = [],
    orders = [],
    regularCustomers = [],
    createAdminEnquiry,
    loadAdminEnquiries
  } = useAdminData()

  // 1. Customer & Contact Details
  const [customerName, setCustomerName] = useState('')
  const [mobileNumber, setMobileNumber] = useState('')
  const [email, setEmail] = useState('')
  const [company, setCompany] = useState('')
  const [customerType, setCustomerType] = useState('Individual')

  // 2. Product & Hardware Details
  const [categoryInterest, setCategoryInterest] = useState('Desktop Computer')
  const [requestType, setRequestType] = useState('Repair/Fault Diagnosis')
  const [brand, setBrand] = useState('')
  const [modelNumber, setModelNumber] = useState('')
  const [serialNumber, setSerialNumber] = useState('')
  const [invoiceNumber, setInvoiceNumber] = useState('')
  const [purchaseDate, setPurchaseDate] = useState('')

  // 3. Problem & Diagnostics
  // CCTV Specifics
  const [cctvCameraCount, setCctvCameraCount] = useState('')
  const [cctvDvrDetails, setCctvDvrDetails] = useState('')
  const [issueCameraOffline, setIssueCameraOffline] = useState(false)
  const [issueRemoteViewing, setIssueRemoteViewing] = useState(false)
  const [issueRecordingPlayback, setIssueRecordingPlayback] = useState(false)
  const [issueCabling, setIssueCabling] = useState(false)
  const [issuePower, setIssuePower] = useState(false)
  const [issueNetwork, setIssueNetwork] = useState(false)

  // Computer / Laptop Specifics
  const [issueBootFailure, setIssueBootFailure] = useState(false)
  const [issueDisplay, setIssueDisplay] = useState(false)
  const [issueOverheating, setIssueOverheating] = useState(false)
  const [issueSlowPerformance, setIssueSlowPerformance] = useState(false)
  const [issueOsSoftware, setIssueOsSoftware] = useState(false)
  const [issueDataRecovery, setIssueDataRecovery] = useState(false)
  const [issueHardwareReplacement, setIssueHardwareReplacement] = useState(false)

  // Detailed Problem Description
  const [message, setMessage] = useState('')

  // 4. Service Location
  const [serviceLocation, setServiceLocation] = useState('In-shop')
  const [siteAddress, setSiteAddress] = useState('')
  const [preferredVisitDate, setPreferredVisitDate] = useState('')

  // 5. Items Received from Customer
  const [receivedItems, setReceivedItems] = useState([])
  const [receivedItemErrors, setReceivedItemErrors] = useState([])
  const receivedItemsClientTokenRef = useRef(generateReceivedItemsClientToken())

  // 6. Attachment
  const [attachmentFile, setAttachmentFile] = useState(null)
  const [attachmentPreview, setAttachmentPreview] = useState(null)

  // UI state
  const {
    fieldErrors,
    formError,
    setFormError,
    clearFieldError,
    clearAllErrors,
    handleValidationFailure
  } = useFormValidation()
  const [isSubmitting, setIsSubmitting] = useState(false)

  const isCctvCategory = ['CCTV Camera', 'DVR/NVR', 'CCTV Complete System'].includes(categoryInterest)
  const isComputerCategory = [
    'Desktop Computer',
    'Laptop',
    'All-in-One PC (AIO)',
    'Server / Workstation',
    'CPU / Processor',
    'Motherboard',
    'RAM (Memory)',
    'Storage (SSD / HDD / NVMe)',
    'Graphics Card (GPU)',
    'Power Supply (SMPS)',
    'Cabinet / PC Case',
    'CPU Cooler / Cooling Fan',
    'Monitor / Display'
  ].includes(categoryInterest)

  // Aggregate existing customers for duplicate suggestions
  const existingCustomers = useMemo(() => {
    return aggregateCustomers({ enquiries, orders, regularCustomers })
  }, [enquiries, orders, regularCustomers])

  // Candidate customer details for duplicate matching
  const candidate = useMemo(() => ({
    name: customerName,
    phone: mobileNumber,
    email: email,
    company: company
  }), [customerName, mobileNumber, email, company])

  const resetForm = useCallback(() => {
    setCustomerName('')
    setMobileNumber('')
    setEmail('')
    setCompany('')
    setCustomerType('Individual')
    setCategoryInterest('Desktop Computer')
    setRequestType('Repair/Fault Diagnosis')
    setBrand('')
    setModelNumber('')
    setSerialNumber('')
    setInvoiceNumber('')
    setPurchaseDate('')
    setCctvCameraCount('')
    setCctvDvrDetails('')
    setIssueCameraOffline(false)
    setIssueRemoteViewing(false)
    setIssueRecordingPlayback(false)
    setIssueCabling(false)
    setIssuePower(false)
    setIssueNetwork(false)
    setIssueBootFailure(false)
    setIssueDisplay(false)
    setIssueOverheating(false)
    setIssueSlowPerformance(false)
    setIssueOsSoftware(false)
    setIssueDataRecovery(false)
    setIssueHardwareReplacement(false)
    setMessage('')
    setServiceLocation('In-shop')
    setSiteAddress('')
    setPreferredVisitDate('')
    setReceivedItems([])
    setReceivedItemErrors([])
    receivedItemsClientTokenRef.current = generateReceivedItemsClientToken()
    setAttachmentFile(null)
    setAttachmentPreview(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
    clearAllErrors()
    setIsSubmitting(false)
  }, [clearAllErrors])

  const handleClose = useCallback(() => {
    resetForm()
    onClose()
  }, [resetForm, onClose])

  const handleAddReceivedItem = () => {
    setReceivedItems((prev) => [...prev, createEmptyReceivedItemRow()])
  }

  const handleRemoveReceivedItem = (localId) => {
    setReceivedItems((prev) => {
      const idx = prev.findIndex((item) => item.localId === localId)
      if (idx !== -1) {
        setReceivedItemErrors((errs) => errs.filter((_, i) => i !== idx))
      }
      return prev.filter((item) => item.localId !== localId)
    })
  }

  const handleReceivedItemChange = (localId, field, value) => {
    setReceivedItems((prev) =>
      prev.map((item, idx) => {
        if (item.localId !== localId) return item
        setReceivedItemErrors((errs) => {
          if (!errs[idx] || !errs[idx][field]) return errs
          const copy = [...errs]
          copy[idx] = { ...copy[idx] }
          delete copy[idx][field]
          return copy
        })
        return { ...item, [field]: value }
      })
    )
  }

  const handleFileChange = (e) => {
    const file = e.target.files?.[0]
    if (!file) return

    // 5MB validation
    if (file.size > 5 * 1024 * 1024) {
      setFormError('Attachment size exceeds 5 MB. Please choose a smaller file or photo.')
      return
    }

    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
    if (!allowedTypes.includes(file.type)) {
      setFormError('Invalid file format. Allowed formats: JPG, PNG, WEBP, or PDF.')
      return
    }

    setAttachmentFile(file)
    setFormError(null)

    if (file.type.startsWith('image/')) {
      const reader = new FileReader()
      reader.onload = () => setAttachmentPreview(reader.result)
      reader.readAsDataURL(file)
    } else {
      setAttachmentPreview(null)
    }
  }

  const handleRemoveFile = () => {
    setAttachmentFile(null)
    setAttachmentPreview(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  if (!isOpen) return null

  const isInventoryStaff = adminUser?.role === 'inventory_staff'

  const handleSubmit = async (e) => {
    e.preventDefault()
    const formEl = e.currentTarget
    clearAllErrors()

    if (isInventoryStaff) {
      setFormError('Access Denied: Inventory Staff is restricted from creating customer enquiries.')
      return
    }

    const errors = {}
    const cleanName = customerName.trim()
    if (!cleanName || cleanName.length < 2) {
      errors.customer_name = 'Please enter a valid customer full name (minimum 2 characters).'
    }

    const normPhone = normalizeIndianPhone10Digit(mobileNumber)
    if (!normPhone) {
      errors.mobile_number = 'Please enter a valid 10-digit Indian mobile number (e.g. 9876543210).'
    }

    const cleanEmail = email.trim().toLowerCase()
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (cleanEmail && !emailPattern.test(cleanEmail)) {
      errors.email = 'Please enter a valid email address (e.g. rajesh@company.com) or leave it blank.'
    }

    const cleanMessage = message.trim()
    if (!cleanMessage || cleanMessage.length < 5) {
      errors.problem_description = 'Please provide details of the customer enquiry or hardware requirement (minimum 5 characters).'
    }

    if (serviceLocation === 'On-site' && (!siteAddress || siteAddress.trim().length < 5)) {
      errors.site_address = 'Please provide your complete site address for on-site engineer visit.'
    }

    if (Object.keys(errors).length > 0) {
      handleValidationFailure(formEl, errors, Object.values(errors)[0])
      return
    }

    const riValidation = validateReceivedItemRows(receivedItems)
    if (!riValidation.valid) {
      setReceivedItemErrors(riValidation.rowErrors || [])
      handleValidationFailure(
        formEl,
        { received_items: riValidation.formError || 'Please fix the highlighted fields in Items Received from Customer.' },
        riValidation.formError || 'Please fix the highlighted fields in Items Received from Customer.'
      )
      return
    }

    setIsSubmitting(true)
    try {
      let attachmentUrl = null

      // Optional upload if live database & file selected
      if (attachmentFile && isSupabaseConfigured && supabase) {
        try {
          const fileExt = attachmentFile.name.split('.').pop()
          const fileName = `requests/${Date.now()}_${Math.random().toString(36).substring(2, 9)}.${fileExt}`
          const { data: uploadData, error: uploadError } = await supabase.storage
            .from('service-attachments')
            .upload(fileName, attachmentFile, { cacheControl: '3600', upsert: false })

          if (!uploadError && uploadData) {
            const { data: publicUrlData } = supabase.storage
              .from('service-attachments')
              .getPublicUrl(uploadData.path)
            attachmentUrl = publicUrlData?.publicUrl || uploadData.path
          }
        } catch (uploadErr) {
          console.warn('Attachment upload skipped or failed:', uploadErr)
        }
      } else if (attachmentPreview) {
        attachmentUrl = attachmentPreview
      }

      // Prepare conditional device details
      const device_details = {}
      if (isCctvCategory) {
        device_details.camera_count = cctvCameraCount || null
        device_details.dvr_nvr_details = cctvDvrDetails || null
        device_details.issue_camera_offline = issueCameraOffline
        device_details.issue_remote_viewing = issueRemoteViewing
        device_details.issue_recording_playback = issueRecordingPlayback
        device_details.issue_cabling = issueCabling
        device_details.issue_power = issuePower
        device_details.issue_network = issueNetwork
      } else if (isComputerCategory) {
        device_details.issue_boot_failure = issueBootFailure
        device_details.issue_display = issueDisplay
        device_details.issue_overheating = issueOverheating
        device_details.issue_slow_performance = issueSlowPerformance
        device_details.issue_os_software = issueOsSoftware
        device_details.issue_data_recovery = issueDataRecovery
        device_details.issue_hardware_replacement = issueHardwareReplacement
      }

      const diagnosticItems = []
      if (isCctvCategory) {
        if (cctvCameraCount) diagnosticItems.push(`Cameras: ${cctvCameraCount}`)
        if (issueCameraOffline) diagnosticItems.push('Camera Offline')
        if (issueRemoteViewing) diagnosticItems.push('Remote Viewing Issue')
        if (issueRecordingPlayback) diagnosticItems.push('Recording/Playback Failure')
        if (issueCabling) diagnosticItems.push('Cabling / Connector Fault')
        if (issuePower) diagnosticItems.push('Power / Adapter Failure')
        if (issueNetwork) diagnosticItems.push('Network / Switch Fault')
      } else if (isComputerCategory) {
        if (issueBootFailure) diagnosticItems.push('Boot Failure / No Power')
        if (issueDisplay) diagnosticItems.push('Display / Screen Artifacts')
        if (issueOverheating) diagnosticItems.push('Overheating / Loud Fan')
        if (issueSlowPerformance) diagnosticItems.push('Slow Performance')
        if (issueOsSoftware) diagnosticItems.push('OS / Software Crash')
        if (issueDataRecovery) diagnosticItems.push('Data Recovery Needed')
        if (issueHardwareReplacement) diagnosticItems.push('Hardware Replacement')
      }
      const diagnosticSummary = diagnosticItems.length > 0 ? diagnosticItems.join(', ') : 'General Inspection'

      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const randId = Math.floor(1000 + Math.random() * 9000)
      const generatedTicketNumber = `ARS-SR-${todayStr}-${randId}`

      const contactInfo = cleanEmail ? `${normPhone} | ${cleanEmail}` : normPhone

      // Structured message format preserving 100% of service-specific data
      const formattedMessage = [
        '[SERVICE & REPAIR REQUEST]',
        `• Ticket Ref: ${generatedTicketNumber}`,
        `• Customer Type: ${customerType}`,
        company.trim() ? `• Company: ${company.trim()}` : null,
        `• Product: ${categoryInterest} (${requestType})`,
        `• Brand / Model: ${brand.trim() || 'N/A'}${modelNumber.trim() ? ` / ${modelNumber.trim()}` : ''}`,
        `• Serial No: ${serialNumber.trim() || 'N/A'}${invoiceNumber.trim() ? ` | Invoice: ${invoiceNumber.trim()}` : ''}`,
        `• Purchase Date: ${purchaseDate || 'N/A'}`,
        `• Location: ${serviceLocation}${siteAddress.trim() ? ` (${siteAddress.trim()})` : ''}`,
        `• Preferred Visit Date: ${preferredVisitDate || 'N/A'}`,
        `• Diagnostics: ${diagnosticSummary}`,
        '• Problem Description:',
        cleanMessage,
        attachmentUrl ? `• Attachment: ${attachmentUrl}` : null
      ].filter(Boolean).join('\n')

      const serviceDetailsPayload = {
        ticket_number: generatedTicketNumber,
        customer_type: customerType,
        mobile_number: normPhone,
        email: cleanEmail || null,
        company: company.trim() || null,
        product_category: categoryInterest,
        brand: brand.trim() || null,
        model_number: modelNumber.trim() || null,
        serial_number: serialNumber.trim() || null,
        purchase_date: purchaseDate || null,
        invoice_number: invoiceNumber.trim() || null,
        request_type: requestType,
        problem_description: cleanMessage,
        service_location: serviceLocation,
        site_address: siteAddress.trim() || null,
        preferred_visit_date: preferredVisitDate || null,
        attachment_url: attachmentUrl || null,
        device_details,
        diagnostics: diagnosticSummary,
        status: 'new',
        priority: 'medium',
        warranty_status: 'pending_verification'
      }

      if (typeof createAdminEnquiry === 'function') {
        const result = await createAdminEnquiry({
          customer_name: cleanName,
          contact_info: contactInfo,
          category_interest: `Service: ${categoryInterest}`.slice(0, 50),
          message: formattedMessage,
          phone: normPhone,
          email: cleanEmail || null,
          company: company.trim() || null,
          address: siteAddress.trim() || null,
          service_location: serviceLocation,
          enquiry_type: 'service_request',
          service_requested: `Service: ${categoryInterest} (${requestType})`,
          service_details: serviceDetailsPayload,
          received_items: riValidation.normalizedItems,
          received_items_client_token: receivedItemsClientTokenRef.current
        })

        if (typeof onEnquiryCreated === 'function') {
          onEnquiryCreated(result)
        }
      } else if (typeof loadAdminEnquiries === 'function') {
        await loadAdminEnquiries()
      }

      handleClose()
    } catch (err) {
      console.error('Failed to create enquiry:', err)
      const msg = err.message || 'An error occurred while logging the enquiry.'
      const matched = mapServerErrorToField(msg, [
        { pattern: /mobile|phone/i, field: 'mobile_number' },
        { pattern: /email/i, field: 'email' },
        { pattern: /name/i, field: 'customer_name' },
        { pattern: /address/i, field: 'site_address' },
        { pattern: /description|problem|message/i, field: 'problem_description' }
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
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-enquiry-modal-title"
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(15, 23, 42, 0.65)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1050,
        padding: '16px'
      }}
    >
      <div
        className="admin-modal-dialog"
        style={{
          background: '#ffffff',
          borderRadius: '12px',
          width: '100%',
          maxWidth: '840px',
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
          overflow: 'hidden'
        }}
      >
        {/* Header */}
        <div
          className="admin-modal-header"
          style={{
            padding: '16px 22px',
            borderBottom: '1px solid #e2e8f0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            background: '#f8fafc'
          }}
        >
          <div>
            <h2 id="create-enquiry-modal-title" style={{ margin: 0, fontSize: '1.2rem', color: '#0f172a', fontWeight: 700 }}>
              ➕ Log New Customer Enquiry
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.82rem', color: '#64748b' }}>
              Record in-shop walk-ins, phone inquiries, and technical service requests with full diagnostic specifications.
            </p>
          </div>
          <button
            type="button"
            className="modal-close-btn"
            onClick={handleClose}
            aria-label="Close modal"
            style={{
              background: 'transparent',
              border: 'none',
              fontSize: '1.25rem',
              cursor: 'pointer',
              color: '#64748b',
              padding: '4px 8px'
            }}
          >
            ✕
          </button>
        </div>

        {/* Scrollable Body */}
        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }} noValidate>
          <div
            className="admin-modal-body"
            style={{
              padding: '20px 24px',
              overflowY: 'auto',
              flex: 1
            }}
          >
            {formError && (
              <div
                style={{
                  background: '#fef2f2',
                  border: '1px solid #fecaca',
                  borderRadius: '6px',
                  padding: '10px 14px',
                  marginBottom: '16px',
                  fontSize: '0.85rem',
                  color: '#991b1b',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                <span>⚠️</span>
                <span>{formError}</span>
              </div>
            )}

            {isInventoryStaff && (
              <div
                style={{
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                  borderRadius: '6px',
                  padding: '10px 14px',
                  marginBottom: '16px',
                  fontSize: '0.85rem',
                  color: '#92400e'
                }}
              >
                🔒 Inventory Staff accounts have restricted read-only permissions and cannot create customer enquiries.
              </div>
            )}

            {/* 1. Customer & Contact Details */}
            <div className="service-form-section" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: '20px', marginBottom: '20px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px' }}>
                <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>1</span>
                  Customer &amp; Contact Details
                </h4>
                <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                  Provide your primary contact information for status updates and technician coordination.
                </p>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                <div className="service-field-group">
                  <label htmlFor="sr-customer-name" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Full Name <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <input
                    id="sr-customer-name"
                    type="text"
                    data-field="customer_name"
                    className={`admin-input ${fieldErrors.customer_name ? 'ars-field-invalid' : ''}`}
                    name="customer_name"
                    value={customerName}
                    onChange={(e) => {
                      setCustomerName(e.target.value)
                      clearFieldError('customer_name')
                    }}
                    placeholder="e.g. Rajesh Sharma"
                    required
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                    {...getFieldAccessibilityProps('customer_name', fieldErrors.customer_name, 'admin-sr')}
                  />
                  {fieldErrors.customer_name && (
                    <p id="admin-sr-customer_name-error" className="ars-field-error" role="alert">
                      {fieldErrors.customer_name}
                    </p>
                  )}
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-mobile-number" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Mobile Number <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <input
                    id="sr-mobile-number"
                    type="tel"
                    data-field="mobile_number"
                    className={`admin-input ${fieldErrors.mobile_number ? 'ars-field-invalid' : ''}`}
                    name="mobile_number"
                    value={mobileNumber}
                    onChange={(e) => {
                      setMobileNumber(e.target.value)
                      clearFieldError('mobile_number')
                    }}
                    placeholder="e.g. +91 98765 43210"
                    required
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                    {...getFieldAccessibilityProps('mobile_number', fieldErrors.mobile_number, 'admin-sr')}
                  />
                  {fieldErrors.mobile_number && (
                    <p id="admin-sr-mobile_number-error" className="ars-field-error" role="alert">
                      {fieldErrors.mobile_number}
                    </p>
                  )}
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-email" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Email Address <span className="optional-tag" style={{ fontSize: '0.8rem', color: '#64748b', fontWeight: 400 }}>(Optional)</span>
                  </label>
                  <input
                    id="sr-email"
                    type="email"
                    data-field="email"
                    className={`admin-input ${fieldErrors.email ? 'ars-field-invalid' : ''}`}
                    name="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value)
                      clearFieldError('email')
                    }}
                    placeholder="e.g. rajesh@company.com (optional)"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                    {...getFieldAccessibilityProps('email', fieldErrors.email, 'admin-sr')}
                  />
                  {fieldErrors.email && (
                    <p id="admin-sr-email-error" className="ars-field-error" role="alert">
                      {fieldErrors.email}
                    </p>
                  )}
                  <span className="field-hint" style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px', display: 'block' }}>
                    Optional — provide your email to receive enquiry tracking updates and service receipts.
                  </span>
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-customer-type" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Customer Type <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <select
                    id="sr-customer-type"
                    className="admin-select"
                    name="customer_type"
                    value={customerType}
                    onChange={(e) => setCustomerType(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  >
                    {CUSTOMER_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {type}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-company" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Company / Organization
                  </label>
                  <input
                    id="sr-company"
                    type="text"
                    className="admin-input"
                    name="company"
                    value={company}
                    onChange={(e) => setCompany(e.target.value)}
                    placeholder="e.g. Sharma Enterprises"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>
              </div>

              {/* Duplicate Customer Suggestion Panel (Anti-Silent Merge) */}
              <div style={{ marginTop: '12px' }}>
                <DuplicateCustomerSuggestionPanel
                  candidate={candidate}
                  existingCustomers={existingCustomers}
                  userRole={adminUser?.role}
                  onSelectCustomer={(cust) => {
                    if (cust.name) setCustomerName(cust.name)
                    if (cust.normalizedPhone) setMobileNumber(cust.normalizedPhone)
                    if (cust.email) setEmail(cust.email)
                    if (cust.company) setCompany(cust.company)
                    if (cust.address) setSiteAddress(cust.address)
                    if (cust.customerType) setCustomerType(cust.customerType)
                  }}
                />
              </div>
            </div>

            {/* 2. Product & Hardware Details */}
            <div className="service-form-section" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: '20px', marginBottom: '20px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px' }}>
                <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>2</span>
                  Product &amp; Hardware Details
                </h4>
                <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                  Identify the hardware model, brand, and warranty information for accurate component sourcing.
                </p>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                <div className="service-field-group">
                  <label htmlFor="sr-product-category" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Product Category <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <select
                    id="sr-product-category"
                    className="admin-select"
                    name="product_category"
                    value={categoryInterest}
                    onChange={(e) => setCategoryInterest(e.target.value)}
                    required
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  >
                    {SERVICE_CATEGORY_GROUPS.map((grp) => (
                      <optgroup key={grp.group} label={grp.group}>
                        {grp.categories.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-request-type" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Request Type <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <select
                    id="sr-request-type"
                    className="admin-select"
                    name="request_type"
                    value={requestType}
                    onChange={(e) => setRequestType(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  >
                    {REQUEST_TYPES.map((req) => (
                      <option key={req} value={req}>
                        {req}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-brand" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Brand / Manufacturer
                  </label>
                  <input
                    id="sr-brand"
                    type="text"
                    className="admin-input"
                    name="brand"
                    value={brand}
                    onChange={(e) => setBrand(e.target.value)}
                    placeholder="e.g. Intel, AMD, Dell, HP, ASUS, Gigabyte, Hikvision"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-model-number" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Model Number
                  </label>
                  <input
                    id="sr-model-number"
                    type="text"
                    className="admin-input"
                    name="model_number"
                    value={modelNumber}
                    onChange={(e) => setModelNumber(e.target.value)}
                    placeholder="e.g. Core i7-14700K / Ryzen 7 7800X3D / Latitude 3440"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-serial-number" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Serial Number (S/N)
                  </label>
                  <input
                    id="sr-serial-number"
                    type="text"
                    className="admin-input"
                    name="serial_number"
                    value={serialNumber}
                    onChange={(e) => setSerialNumber(e.target.value)}
                    placeholder="Found on device barcode label"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-invoice-number" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Invoice Reference <span className="field-hint" style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 400 }}>(If purchased from ARS)</span>
                  </label>
                  <input
                    id="sr-invoice-number"
                    type="text"
                    className="admin-input"
                    name="invoice_number"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="e.g. INV-2025-0842"
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>

                <div className="service-field-group">
                  <label htmlFor="sr-purchase-date" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Estimated Purchase Date <span className="field-hint" style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 400 }}>(For warranty verification)</span>
                  </label>
                  <input
                    id="sr-purchase-date"
                    type="date"
                    className="admin-input"
                    name="purchase_date"
                    value={purchaseDate}
                    onChange={(e) => setPurchaseDate(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>
              </div>
            </div>

            {/* 3. Problem & Diagnostics */}
            <div className="service-form-section" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: '20px', marginBottom: '20px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px' }}>
                <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>3</span>
                  Problem &amp; Diagnostics
                </h4>
                <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                  Detail the hardware fault symptoms observed to expedite component testing and repair.
                </p>
              </div>

              {/* Conditional CCTV Diagnostics */}
              {isCctvCategory && (
                <div className="conditional-diagnostic-panel" style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '16px', marginBottom: '16px' }}>
                  <div className="panel-badge-header" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '4px 10px', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.82rem', fontWeight: 700, color: '#0369a1', marginBottom: '14px' }}>
                    <span className="panel-icon">📹</span>
                    <span className="panel-title">CCTV Surveillance Diagnostics</span>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '14px' }}>
                    <div className="service-field-group">
                      <label htmlFor="sr-camera-count" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                        Number of Installed Cameras
                      </label>
                      <input
                        id="sr-camera-count"
                        type="number"
                        className="admin-input"
                        name="cctv_camera_count"
                        value={cctvCameraCount}
                        onChange={(e) => setCctvCameraCount(e.target.value)}
                        min="1"
                        max="128"
                        placeholder="e.g. 4, 8, 16"
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                      />
                    </div>

                    <div className="service-field-group">
                      <label htmlFor="sr-dvr-details" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                        DVR / NVR Model &amp; Channels
                      </label>
                      <input
                        id="sr-dvr-details"
                        type="text"
                        className="admin-input"
                        name="cctv_dvr_details"
                        value={cctvDvrDetails}
                        onChange={(e) => setCctvDvrDetails(e.target.value)}
                        placeholder="e.g. 8-Channel NVR with 2TB HDD"
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                      />
                    </div>
                  </div>

                  <span className="checklist-subheading" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '8px' }}>
                    Surveillance System Symptoms Observed:
                  </span>
                  <div className="checklist-cards-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '8px' }}>
                    <label className={`selectable-checkbox-card ${issueCameraOffline ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueCameraOffline ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueCameraOffline ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueCameraOffline}
                        onChange={(e) => setIssueCameraOffline(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Camera Offline / "No Video"</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>One or more channels showing a black screen</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueRemoteViewing ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueRemoteViewing ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueRemoteViewing ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueRemoteViewing}
                        onChange={(e) => setIssueRemoteViewing(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Remote Mobile App Disconnected</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Unable to stream live feed via smartphone app</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueRecordingPlayback ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueRecordingPlayback ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueRecordingPlayback ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueRecordingPlayback}
                        onChange={(e) => setIssueRecordingPlayback(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Recording / Playback Error</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Hard drive not recording or footage playback fails</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueCabling ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueCabling ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueCabling ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueCabling}
                        onChange={(e) => setIssueCabling(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Cabling / Connector Damage</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Cut wires, corroded BNC or weather-damaged conduits</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issuePower ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issuePower ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issuePower ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issuePower}
                        onChange={(e) => setIssuePower(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>SMPS Power Supply Failure</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Central power supply unit dead or LED indicators off</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueNetwork ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueNetwork ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueNetwork ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueNetwork}
                        onChange={(e) => setIssueNetwork(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>PoE Switch / IP Conflict</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>PoE port faults, IP address conflicts, or router changes</span>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {/* Conditional Computer / Laptop Diagnostics */}
              {isComputerCategory && (
                <div className="conditional-diagnostic-panel" style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '16px', marginBottom: '16px' }}>
                  <div className="panel-badge-header" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '4px 10px', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '0.82rem', fontWeight: 700, color: '#0369a1', marginBottom: '14px' }}>
                    <span className="panel-icon">💻</span>
                    <span className="panel-title">Computer &amp; Laptop Diagnostic Indicators</span>
                  </div>

                  <span className="checklist-subheading" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '8px' }}>
                    Hardware Symptoms &amp; Faults Observed:
                  </span>
                  <div className="checklist-cards-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '8px' }}>
                    <label className={`selectable-checkbox-card ${issueBootFailure ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueBootFailure ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueBootFailure ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueBootFailure}
                        onChange={(e) => setIssueBootFailure(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Boot Failure / No Power</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Device does not turn on, no display, or no POST beeps</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueDisplay ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueDisplay ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueDisplay ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueDisplay}
                        onChange={(e) => setIssueDisplay(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Display Lines / Screen Artifacts</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Screen flickering, dead backlight, or distorted graphics</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueOverheating ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueOverheating ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueOverheating ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueOverheating}
                        onChange={(e) => setIssueOverheating(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Overheating / Loud Fan</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Severe thermal throttling, fan constantly at maximum speed</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueSlowPerformance ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueSlowPerformance ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueSlowPerformance ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueSlowPerformance}
                        onChange={(e) => setIssueSlowPerformance(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Extreme Slowdown / Freezing</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>100% disk usage, random system freezes under normal load</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueOsSoftware ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueOsSoftware ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueOsSoftware ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueOsSoftware}
                        onChange={(e) => setIssueOsSoftware(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Blue Screen (BSOD) / Boot Loop</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Windows crashes repeatedly, automatic repair loops</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueDataRecovery ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueDataRecovery ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueDataRecovery ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueDataRecovery}
                        onChange={(e) => setIssueDataRecovery(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Critical Data Recovery Needed</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>Drive unreadable or files accidentally formatted</span>
                      </div>
                    </label>

                    <label className={`selectable-checkbox-card ${issueHardwareReplacement ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 12px', background: issueHardwareReplacement ? '#eff6ff' : '#ffffff', border: `1.5px solid ${issueHardwareReplacement ? '#2563eb' : '#e2e8f0'}`, borderRadius: '6px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={issueHardwareReplacement}
                        onChange={(e) => setIssueHardwareReplacement(e.target.checked)}
                        disabled={isSubmitting || isInventoryStaff}
                        style={{ marginTop: '3px' }}
                      />
                      <div className="checkbox-text-content">
                        <span className="checkbox-main-label" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#0f172a' }}>Component Upgrade / Replacement</span>
                        <span className="checkbox-sub-label" style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>NVMe SSD, RAM upgrade, replacement battery or keyboard</span>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {/* Problem Description Field */}
              <div className="service-field-group">
                <label htmlFor="sr-problem-desc" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                  Detailed Problem Description <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                </label>
                <textarea
                  id="sr-problem-desc"
                  data-field="problem_description"
                  className={`admin-input ${fieldErrors.problem_description ? 'ars-field-invalid' : ''}`}
                  name="problem_description"
                  rows={4}
                  value={message}
                  onChange={(e) => {
                    setMessage(e.target.value)
                    clearFieldError('problem_description')
                  }}
                  placeholder="Please explain what happened, when the issue started, and any error messages, unusual beeps, or symptoms observed..."
                  required
                  disabled={isSubmitting || isInventoryStaff}
                  style={{ width: '100%', fontSize: '0.86rem', resize: 'vertical' }}
                  {...getFieldAccessibilityProps('problem_description', fieldErrors.problem_description, 'admin-sr')}
                />
                {fieldErrors.problem_description && (
                  <p id="admin-sr-problem_description-error" className="ars-field-error" role="alert">
                    {fieldErrors.problem_description}
                  </p>
                )}
                <span className="field-hint" style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '2px', display: 'block' }}>
                  Minimum 10 characters required for technical triage.
                </span>
              </div>
            </div>

            {/* 4. Service Location */}
            <div className="service-form-section" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: '20px', marginBottom: '20px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px' }}>
                <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>4</span>
                  Service Location
                </h4>
                <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                  Choose whether the field technician visits customer premises or if device is delivered into service center.
                </p>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px', marginBottom: '14px' }}>
                <label className={`location-option-card ${serviceLocation === 'On-site' ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', padding: '12px 16px', background: serviceLocation === 'On-site' ? '#eff6ff' : '#ffffff', border: `1.5px solid ${serviceLocation === 'On-site' ? '#2563eb' : '#e2e8f0'}`, borderRadius: '8px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="service_location"
                    value="On-site"
                    checked={serviceLocation === 'On-site'}
                    onChange={(e) => setServiceLocation(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ marginTop: '3px' }}
                  />
                  <div className="location-card-content" style={{ marginLeft: '10px' }}>
                    <span className="location-title" style={{ display: 'block', fontSize: '0.88rem', fontWeight: 700, color: '#0f172a' }}>🏠 On-Site Field Visit</span>
                    <span className="location-desc" style={{ display: 'block', fontSize: '0.75rem', color: '#64748b' }}>Certified technician visits customer home, office, school, or retail site</span>
                  </div>
                </label>

                <label className={`location-option-card ${serviceLocation === 'In-shop' ? 'selected' : ''}`} style={{ display: 'flex', alignItems: 'flex-start', padding: '12px 16px', background: serviceLocation === 'In-shop' ? '#eff6ff' : '#ffffff', border: `1.5px solid ${serviceLocation === 'In-shop' ? '#2563eb' : '#e2e8f0'}`, borderRadius: '8px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="service_location"
                    value="In-shop"
                    checked={serviceLocation === 'In-shop'}
                    onChange={(e) => setServiceLocation(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ marginTop: '3px' }}
                  />
                  <div className="location-card-content" style={{ marginLeft: '10px' }}>
                    <span className="location-title" style={{ display: 'block', fontSize: '0.88rem', fontWeight: 700, color: '#0f172a' }}>🏢 In-Shop Carry-In</span>
                    <span className="location-desc" style={{ display: 'block', fontSize: '0.75rem', color: '#64748b' }}>Customer delivers equipment to ARS Computers service center bench</span>
                  </div>
                </label>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                <div className="service-field-group">
                  <label htmlFor="sr-visit-date" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                    Preferred Visit Date <span className="field-hint" style={{ fontSize: '0.74rem', color: '#64748b', fontWeight: 400 }}>(Optional)</span>
                  </label>
                  <input
                    id="sr-visit-date"
                    type="date"
                    className="admin-input"
                    name="preferred_visit_date"
                    value={preferredVisitDate}
                    onChange={(e) => setPreferredVisitDate(e.target.value)}
                    disabled={isSubmitting || isInventoryStaff}
                    style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                  />
                </div>

                {serviceLocation === 'On-site' && (
                  <div className="service-field-group" style={{ gridColumn: 'span 2' }}>
                    <label htmlFor="sr-site-address" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: '#334155', marginBottom: '4px' }}>
                      On-Site Address / Office Location <span className="required-star" style={{ color: '#ef4444' }}>*</span>
                    </label>
                    <input
                      id="sr-site-address"
                      type="text"
                      data-field="site_address"
                      className={`admin-input ${fieldErrors.site_address ? 'ars-field-invalid' : ''}`}
                      name="site_address"
                      value={siteAddress}
                      onChange={(e) => {
                        setSiteAddress(e.target.value)
                        clearFieldError('site_address')
                      }}
                      placeholder="House/Plot No., Building/Floor, Street, Landmark, Pin Code"
                      required={serviceLocation === 'On-site'}
                      disabled={isSubmitting || isInventoryStaff}
                      style={{ width: '100%', height: '38px', fontSize: '0.86rem' }}
                      {...getFieldAccessibilityProps('site_address', fieldErrors.site_address, 'admin-sr')}
                    />
                    {fieldErrors.site_address && (
                      <p id="admin-sr-site_address-error" className="ars-field-error" role="alert">
                        {fieldErrors.site_address}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 5. Items Received from Customer */}
            <div className="service-form-section" style={{ borderBottom: '1px solid #e2e8f0', paddingBottom: '20px', marginBottom: '20px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>5</span>
                    Items Received from Customer
                  </h4>
                  <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                    Record the physical device and every accessory handed over by the customer (e.g. Laptop, Charger, Bag, Power Cable, Pendrive).
                  </p>
                </div>
                <button
                  type="button"
                  id="create-enquiry-add-received-item-btn"
                  className="btn-outline btn-sm"
                  onClick={handleAddReceivedItem}
                  disabled={isSubmitting || isInventoryStaff || receivedItems.length >= 50}
                  style={{ fontWeight: 600, fontSize: '0.82rem', padding: '6px 12px', whiteSpace: 'nowrap' }}
                >
                  ➕ Add Item
                </button>
              </div>

              {receivedItems.length === 0 ? (
                <div
                  data-testid="create-enquiry-no-received-items"
                  style={{
                    padding: '14px 16px',
                    background: '#f8fafc',
                    border: '1px dashed #cbd5e1',
                    borderRadius: '8px',
                    fontSize: '0.84rem',
                    color: '#64748b'
                  }}
                >
                  <strong>No items recorded yet.</strong> Leave empty if no physical items were handed over, or click <strong>+ Add Item</strong> to log devices and accessories.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                  {receivedItems.map((row, idx) => {
                    const rowErr = receivedItemErrors[idx] || {}
                    return (
                      <div
                        key={row.localId}
                        style={{
                          padding: '12px',
                          background: '#f8fafc',
                          border: '1px solid #cbd5e1',
                          borderRadius: '8px'
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                          <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', textTransform: 'uppercase' }}>
                            Received Item #{idx + 1}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleRemoveReceivedItem(row.localId)}
                            disabled={isSubmitting}
                            style={{
                              background: '#fee2e2',
                              border: '1px solid #fecaca',
                              borderRadius: '6px',
                              color: '#991b1b',
                              padding: '3px 9px',
                              fontSize: '0.75rem',
                              fontWeight: 600,
                              cursor: 'pointer'
                            }}
                          >
                            ✕ Remove
                          </button>
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px' }}>
                          <div>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                              Item Name <span style={{ color: '#ef4444' }}>*</span>
                            </label>
                            <ReceivedItemNameSelector
                              id={`admin-create-received-item-name-${idx}`}
                              value={row.item_name}
                              onChange={(nextVal) => handleReceivedItemChange(row.localId, 'item_name', nextVal)}
                              disabled={isSubmitting}
                              hasError={Boolean(rowErr.item_name)}
                            />
                            {rowErr.item_name && (
                              <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{rowErr.item_name}</span>
                            )}
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                              Quantity <span style={{ color: '#ef4444' }}>*</span>
                            </label>
                            <input
                              type="number"
                              min="1"
                              max="1000"
                              step="1"
                              className="admin-input"
                              value={row.quantity}
                              onChange={(e) => handleReceivedItemChange(row.localId, 'quantity', e.target.value === '' ? '' : Number(e.target.value))}
                              disabled={isSubmitting}
                              style={{ width: '100%', height: '36px', fontSize: '0.84rem', borderColor: rowErr.quantity ? '#ef4444' : undefined }}
                            />
                            {rowErr.quantity && (
                              <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{rowErr.quantity}</span>
                            )}
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                              Condition <span style={{ color: '#ef4444' }}>*</span>
                            </label>
                            <select
                              className="admin-select"
                              value={row.condition}
                              onChange={(e) => handleReceivedItemChange(row.localId, 'condition', e.target.value)}
                              disabled={isSubmitting}
                              style={{ width: '100%', height: '36px', fontSize: '0.84rem', borderColor: rowErr.condition ? '#ef4444' : undefined }}
                            >
                              {RECEIVED_ITEM_CONDITIONS.map((cond) => (
                                <option key={cond} value={cond}>
                                  {cond}
                                </option>
                              ))}
                            </select>
                            {rowErr.condition && (
                              <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{rowErr.condition}</span>
                            )}
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                              Serial / ID Details
                            </label>
                            <input
                              type="text"
                              className="admin-input"
                              value={row.serial_or_identifier}
                              onChange={(e) => handleReceivedItemChange(row.localId, 'serial_or_identifier', e.target.value)}
                              placeholder="Optional S/N, color, sticker"
                              disabled={isSubmitting}
                              style={{ width: '100%', height: '36px', fontSize: '0.84rem', borderColor: rowErr.serial_or_identifier ? '#ef4444' : undefined }}
                            />
                            {rowErr.serial_or_identifier && (
                              <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{rowErr.serial_or_identifier}</span>
                            )}
                          </div>

                          <div>
                            <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 600, color: '#334155', marginBottom: '3px' }}>
                              Remarks
                            </label>
                            <input
                              type="text"
                              className="admin-input"
                              value={row.remarks}
                              onChange={(e) => handleReceivedItemChange(row.localId, 'remarks', e.target.value)}
                              placeholder="Optional scratches, notes"
                              disabled={isSubmitting}
                              style={{ width: '100%', height: '36px', fontSize: '0.84rem', borderColor: rowErr.remarks ? '#ef4444' : undefined }}
                            />
                            {rowErr.remarks && (
                              <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{rowErr.remarks}</span>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* 6. Attachment & Submit */}
            <div className="service-form-section" style={{ paddingBottom: '10px' }}>
              <div className="service-section-header" style={{ marginBottom: '14px' }}>
                <h4 className="service-form-section-title" style={{ fontSize: '1rem', fontWeight: 700, color: '#0f172a', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="section-num" style={{ width: '22px', height: '22px', borderRadius: '50%', background: '#0284c7', color: '#ffffff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.75rem', fontWeight: 700 }}>6</span>
                  Attachment &amp; Submit
                </h4>
                <p className="service-section-subtitle" style={{ fontSize: '0.8rem', color: '#64748b', margin: '0 0 0 30px' }}>
                  Attach an image of the equipment, damaged cable, or on-screen error to help engineers arrive with the correct spare components.
                </p>
              </div>

              <input
                id="sr-file-attachment"
                type="file"
                ref={fileInputRef}
                onChange={handleFileChange}
                accept="image/jpeg,image/png,image/webp,application/pdf"
                style={{ display: 'none' }}
              />

              <div className="attachment-upload-box" style={{ marginTop: '8px' }}>
                {attachmentFile ? (
                  <div className="attachment-preview-card" style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 14px', background: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '8px' }}>
                    {attachmentPreview ? (
                      <img src={attachmentPreview} alt="Selected file preview" style={{ width: '48px', height: '48px', objectFit: 'cover', borderRadius: '4px' }} />
                    ) : (
                      <div style={{ fontSize: '1.8rem' }}>📄</div>
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: '0.84rem', fontWeight: 600, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {attachmentFile.name}
                      </span>
                      <span style={{ display: 'block', fontSize: '0.74rem', color: '#64748b' }}>
                        {(attachmentFile.size / (1024 * 1024)).toFixed(2)} MB • {attachmentFile.type || 'Document'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleRemoveFile}
                      style={{ background: '#fee2e2', border: '1px solid #fecaca', borderRadius: '6px', color: '#991b1b', padding: '4px 10px', fontSize: '0.78rem', cursor: 'pointer', fontWeight: 600 }}
                    >
                      ✕ Remove
                    </button>
                  </div>
                ) : (
                  <div
                    onClick={() => fileInputRef.current?.click()}
                    role="button"
                    tabIndex="0"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        fileInputRef.current?.click()
                      }
                    }}
                    style={{ border: '2px dashed #cbd5e1', borderRadius: '8px', padding: '18px', textAlign: 'center', background: '#f8fafc', cursor: 'pointer', transition: 'all 0.15s ease' }}
                  >
                    <div style={{ fontSize: '1.5rem', marginBottom: '4px' }}>📎</div>
                    <span style={{ display: 'block', fontSize: '0.85rem', fontWeight: 600, color: '#334155' }}>
                      Click to attach a hardware photo or screenshot
                    </span>
                    <span style={{ display: 'block', fontSize: '0.74rem', color: '#64748b', marginTop: '2px' }}>
                      Supported: JPEG, PNG, WEBP or PDF (Maximum 5 MB)
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Footer */}
          <div
            className="admin-modal-footer"
            style={{
              padding: '14px 22px',
              borderTop: '1px solid #e2e8f0',
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '10px',
              background: '#f8fafc'
            }}
          >
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={handleClose}
              disabled={isSubmitting}
              style={{ padding: '6px 16px', fontSize: '0.85rem' }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={isSubmitting || isInventoryStaff}
              style={{
                padding: '6px 20px',
                fontSize: '0.85rem',
                fontWeight: 600,
                background: '#0284c7',
                borderColor: '#0284c7',
                color: '#ffffff',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                borderRadius: '6px'
              }}
            >
              {isSubmitting ? (
                <>
                  <span>⏳</span>
                  <span>Logging Enquiry…</span>
                </>
              ) : (
                <>
                  <span>✓</span>
                  <span>Log Customer Enquiry</span>
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
