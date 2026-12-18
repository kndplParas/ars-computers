import { useState, useRef, useEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import arsStampImage from '../../assets/ars_computers_stamp_cleaned.png'
import EditInvoiceChallanModal from './EditInvoiceChallanModal'
import ReceiveInvoicePaymentModal from './ReceiveInvoicePaymentModal'
import {
  focusFirstInvalidField,
  getFieldAccessibilityProps
} from '../../utils/formValidation'
import {
  ARS_PRINT_BRANDING,
  buildBillingPrintPaymentDetails,
  canCancelBillingDocuments,
  canRestoreBillingDocuments,
  canEditBillingDocuments,
  canReceiveBillingPayments,
  computeChallanOnePageFit,
  computeInvoicePaymentSummary,
  formatBillingINR,
  getBillingDisplayNumber,
  getMeaningfulDeviceDetailRows,
  getMeaningfulProblemDescription,
  parseOriginalEnquiryWorkSnapshot
} from '../../utils/invoiceChallanHelper'

function formatDocDate(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  })
}

function formatDocDateTime(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  })
}

export default function InvoiceChallanPrintModal({
  documentRecord,
  isOpen,
  onClose,
  onCancelled,
  onUpdated,
  onRestored
}) {
  const { adminUser } = useAdminAuth()
  const { cancelBillingDocument, restoreBillingDocument, recordBillingDocumentPrint } = useAdminData()

  const canCancel = canCancelBillingDocuments(adminUser)
  const canRestore = canRestoreBillingDocuments(adminUser)
  const canEdit = canEditBillingDocuments(adminUser)
  const canReceivePayment = canReceiveBillingPayments(adminUser)
  const stampImgRef = useRef(null)
  const printFrameRef = useRef(null)
  const [printError, setPrintError] = useState(null)
  const printSheetRef = useRef(null)
  const [showCancelForm, setShowCancelForm] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelError, setCancelError] = useState(null)
  const [isCancelling, setIsCancelling] = useState(false)
  const [isRestoring, setIsRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState(null)
  const [isEditOpen, setIsEditOpen] = useState(false)
  const [isPaymentOpen, setIsPaymentOpen] = useState(false)
  const [selectedVersionNumber, setSelectedVersionNumber] = useState(null)
  const [activeAuditTab, setActiveAuditTab] = useState('none')

  const restoreChallanPrintFit = useCallback(() => {
    const frame = printFrameRef.current
    const sheet = printSheetRef.current
    if (sheet) {
      sheet.classList.remove('ars-challan-measuring', 'ars-challan-compact')
    }
    if (frame) {
      frame.classList.remove('ars-challan-print-fitted', 'ars-challan-scaled')
      frame.style.removeProperty('--ars-challan-frame-height')
      frame.style.removeProperty('--ars-challan-scale')
    }
  }, [])

  const prepareChallanPrintFit = useCallback(() => {
    if (!isOpen || !documentRecord) {
      restoreChallanPrintFit()
      return
    }
    const frame = printFrameRef.current
    const sheet = printSheetRef.current
    if (!frame || !sheet) return

    const itemCount = Array.isArray(documentRecord.items) ? documentRecord.items.length : 0
    sheet.classList.add('ars-challan-measuring')
    if (itemCount >= 12) {
      sheet.classList.add('ars-challan-compact')
    } else {
      sheet.classList.remove('ars-challan-compact')
    }

    let measuredHeightPx = sheet.scrollHeight
    let fit = computeChallanOnePageFit({ contentHeightPx: measuredHeightPx, itemCount })

    if (fit.useCompactDensity && !sheet.classList.contains('ars-challan-compact')) {
      sheet.classList.add('ars-challan-compact')
      measuredHeightPx = sheet.scrollHeight
      fit = computeChallanOnePageFit({ contentHeightPx: measuredHeightPx, itemCount })
    }

    sheet.classList.remove('ars-challan-measuring')
    if (fit.useCompactDensity) {
      sheet.classList.add('ars-challan-compact')
    }

    frame.classList.add('ars-challan-print-fitted')
    frame.style.setProperty('--ars-challan-frame-height', `${fit.fittedHeightPx}px`)
    frame.style.setProperty('--ars-challan-scale', String(fit.scale))
    if (fit.needsScaling) {
      frame.classList.add('ars-challan-scaled')
    } else {
      frame.classList.remove('ars-challan-scaled')
    }
  }, [isOpen, documentRecord, restoreChallanPrintFit])

  useEffect(() => {
    if (!isOpen || !documentRecord || typeof document === 'undefined') return undefined
    document.body.classList.add('ars-billing-print-active')

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeprint', prepareChallanPrintFit)
      window.addEventListener('afterprint', restoreChallanPrintFit)
    }

    return () => {
      document.body.classList.remove('ars-billing-print-active')
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeprint', prepareChallanPrintFit)
        window.removeEventListener('afterprint', restoreChallanPrintFit)
      }
      restoreChallanPrintFit()
    }
  }, [isOpen, documentRecord, prepareChallanPrintFit, restoreChallanPrintFit])

  useEffect(() => {
    setSelectedVersionNumber(null)
    setShowCancelForm(false)
    setCancelError(null)
    setActiveAuditTab(documentRecord ? 'payments' : 'none')
  }, [documentRecord?.id, documentRecord?.document_type, isOpen])

  const pendingLatestPrintRef = useRef(false)
  const docId = documentRecord?.id || null

  const executePrintNow = useCallback(() => {
    if (!docId) return
    if (typeof recordBillingDocumentPrint === 'function') {
      Promise.resolve(recordBillingDocumentPrint(docId)).catch(() => {
        // Non-blocking audit log
      })
    }
    prepareChallanPrintFit()
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      try {
        window.print()
      } catch (err) {
        setPrintError(err?.message || 'Unable to open browser print dialog. Please use Ctrl+P / Cmd+P.')
      }
    } else {
      setPrintError('Browser print is unavailable in this environment. Please use Ctrl+P / Cmd+P.')
    }
  }, [docId, prepareChallanPrintFit, recordBillingDocumentPrint])

  useEffect(() => {
    if (isOpen && docId && pendingLatestPrintRef.current && selectedVersionNumber === null) {
      pendingLatestPrintRef.current = false
      executePrintNow()
    }
  }, [isOpen, docId, selectedVersionNumber, executePrintNow])

  if (!isOpen || !documentRecord) return null

  const versions = Array.isArray(documentRecord.versions) ? documentRecord.versions : []
  const payments = Array.isArray(documentRecord.payments) ? documentRecord.payments : []
  const currentVersion = Number(documentRecord.current_version) || 1
  const isInvoice = documentRecord.document_type === 'invoice'
  const paymentSummary = computeInvoicePaymentSummary(
    documentRecord.grand_total,
    payments,
    documentRecord.total_received
  )
  const printPayment = buildBillingPrintPaymentDetails(documentRecord)

  const selectedVersionObj =
    selectedVersionNumber !== null
      ? versions.find((v) => Number(v.version_number) === Number(selectedVersionNumber)) || null
      : null

  const displayDoc = selectedVersionObj
    ? {
        ...documentRecord,
        ...selectedVersionObj,
        items: Array.isArray(selectedVersionObj.items_snapshot) ? selectedVersionObj.items_snapshot : []
      }
    : documentRecord

  const items = Array.isArray(displayDoc.items) ? displayDoc.items : []
  const isCancelled = documentRecord.status === 'cancelled'
  const docLabel = documentRecord.document_type === 'challan' ? 'CHALLAN' : 'INVOICE'
  const displayNum = getBillingDisplayNumber(documentRecord)
  const hasShiftedNumber =
    !isCancelled &&
    documentRecord.active_document_number &&
    documentRecord.document_number &&
    Number(documentRecord.active_document_number) !== Number(documentRecord.document_number)
  const parsedWorkSnapshot = parseOriginalEnquiryWorkSnapshot(displayDoc.original_work_summary)

  const handlePrint = () => {
    setPrintError(null)
    if (selectedVersionNumber !== null) {
      pendingLatestPrintRef.current = true
      setSelectedVersionNumber(null)
      return
    }
    executePrintNow()
  }

  const handleConfirmCancel = async (e) => {
    e.preventDefault()
    if (!canCancel || isCancelling) return
    const formEl = e.currentTarget
    const cleanReason = cancelReason.trim()
    if (cleanReason.length < 5) {
      const msg = 'Cancellation reason must be at least 5 characters.'
      setCancelError(msg)
      focusFirstInvalidField(formEl, { cancelReason: msg })
      return
    }

    setIsCancelling(true)
    setCancelError(null)
    try {
      const updated = await cancelBillingDocument({
        documentId: documentRecord.id,
        reason: cleanReason
      })
      setShowCancelForm(false)
      setCancelReason('')
      if (typeof onCancelled === 'function') {
        onCancelled(updated)
      }
    } catch (err) {
      setCancelError(err?.message || 'Failed to cancel document.')
    } finally {
      setIsCancelling(false)
    }
  }

  const handleRestore = async () => {
    if (!canRestore || typeof restoreBillingDocument !== 'function' || isRestoring) return
    setIsRestoring(true)
    setRestoreError(null)
    try {
      const updated = await restoreBillingDocument(documentRecord.id)
      if (typeof onRestored === 'function') {
        onRestored(updated)
      }
    } catch (err) {
      setRestoreError(err?.message || 'Failed to restore document.')
    } finally {
      setIsRestoring(false)
    }
  }

  const modalMarkup = (
    <div
      className="admin-modal-backdrop billing-print-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${docLabel} #${documentRecord.document_number}`}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.65)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        padding: '20px 12px',
        overflowY: 'auto',
        zIndex: 1250
      }}
    >
      <div
        className="billing-print-modal-shell"
        style={{
          width: '100%',
          maxWidth: '860px',
          background: '#ffffff',
          borderRadius: '12px',
          boxShadow: '0 24px 64px rgba(15, 23, 42, 0.3)',
          overflow: 'hidden'
        }}
      >
        {/* Top Action Bar (Hidden in Print) */}
        <div
          className="no-print"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '10px',
            padding: '12px 18px',
            background: '#0f172a',
            color: '#ffffff'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '0.96rem' }}>
              {docLabel} #{displayNum} (v{currentVersion})
            </strong>
            {hasShiftedNumber && (
              <span style={{ fontSize: '0.72rem', color: '#93c5fd', fontWeight: 700 }}>
                Orig. #{documentRecord.document_number}
              </span>
            )}
            <span
              style={{
                fontSize: '0.72rem',
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: '999px',
                background: isCancelled ? '#fee2e2' : '#dcfce7',
                color: isCancelled ? '#991b1b' : '#166534'
              }}
            >
              {isCancelled ? 'CANCELLED' : 'ISSUED'}
            </span>
            {!isCancelled && (
              <span
                style={{
                  fontSize: '0.72rem',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background:
                    paymentSummary.payment_status === 'Paid'
                      ? '#dcfce7'
                      : paymentSummary.payment_status === 'Partially Paid'
                        ? '#fef3c7'
                        : '#fee2e2',
                  color:
                    paymentSummary.payment_status === 'Paid'
                      ? '#166534'
                      : paymentSummary.payment_status === 'Partially Paid'
                        ? '#92400e'
                        : '#991b1b'
                }}
              >
                {paymentSummary.payment_status}
              </span>
            )}
            <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
              Created by {documentRecord.created_by_name} on {formatDocDateTime(documentRecord.created_at)}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              id="billing-print-btn"
              className="btn-primary btn-sm"
              onClick={handlePrint}
            >
              🖨️ {selectedVersionNumber ? `Reprint Latest (v${currentVersion})` : 'Print / Reprint (A4)'}
            </button>
            {canEdit && !isCancelled && (
              <button
                type="button"
                id="billing-open-edit-btn"
                className="btn-outline btn-sm"
                onClick={() => setIsEditOpen(true)}
                style={{ color: '#bfdbfe', borderColor: '#3b82f6', background: 'transparent' }}
              >
                ✏️ Edit
              </button>
            )}
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setActiveAuditTab((prev) => (prev === 'versions' ? 'none' : 'versions'))}
              style={{ color: '#e2e8f0', borderColor: '#475569', background: activeAuditTab === 'versions' ? '#1e293b' : 'transparent' }}
            >
              🕘 Versions ({versions.length || currentVersion})
            </button>
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setActiveAuditTab((prev) => (prev === 'payments' ? 'none' : 'payments'))}
              style={{ color: '#e2e8f0', borderColor: '#475569', background: activeAuditTab === 'payments' ? '#1e293b' : 'transparent' }}
            >
              💳 Payments ({payments.length})
            </button>
            {canCancel && !isCancelled && (
              <button
                type="button"
                id="billing-open-cancel-btn"
                className="btn-outline btn-sm"
                onClick={() => setShowCancelForm((prev) => !prev)}
                style={{ color: '#fecaca', borderColor: '#ef4444', background: 'transparent' }}
              >
                🚫 Cancel Document
              </button>
            )}
            {canRestore && isCancelled && (
              <button
                type="button"
                id="billing-restore-btn"
                className="btn-outline btn-sm"
                disabled={isRestoring}
                onClick={handleRestore}
                style={{ color: '#93c5fd', borderColor: '#3b82f6', background: 'transparent' }}
              >
                {isRestoring ? 'Restoring...' : '♻️ Restore Document'}
              </button>
            )}
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={onClose}
              style={{ color: '#e2e8f0', borderColor: '#475569', background: 'transparent' }}
            >
              ✕ Close
            </button>
          </div>
        </div>

        {/* Superadmin-only Cancel Form (Hidden in Print) */}
        {canCancel && showCancelForm && !isCancelled && (
          <form
            className="no-print"
            onSubmit={handleConfirmCancel}
            noValidate
            style={{
              padding: '14px 18px',
              background: '#fef2f2',
              borderBottom: '1px solid #fecaca'
            }}
          >
            <strong style={{ display: 'block', fontSize: '0.86rem', color: '#991b1b', marginBottom: '6px' }}>
              Cancel {docLabel} #{documentRecord.document_number} (Number will remain permanently retired)
            </strong>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                type="text"
                data-field="cancelReason"
                className={`admin-input ${cancelError ? 'ars-field-invalid' : ''}`}
                value={cancelReason}
                onChange={(e) => {
                  setCancelReason(e.target.value)
                  if (cancelError) setCancelError(null)
                }}
                placeholder="Enter mandatory cancellation reason (min 5 characters)..."
                style={{ flex: '1 1 280px', height: '36px', background: '#ffffff' }}
                {...getFieldAccessibilityProps('cancelReason', cancelError, 'invoice-cancel')}
              />
              <button type="submit" className="btn-primary btn-sm" disabled={isCancelling} style={{ background: '#dc2626' }}>
                {isCancelling ? 'Cancelling...' : 'Confirm Cancellation'}
              </button>
              <button type="button" className="btn-outline btn-sm" onClick={() => setShowCancelForm(false)}>
                Dismiss
              </button>
            </div>
            {cancelError && (
              <p id="invoice-cancel-cancelReason-error" className="ars-field-error" role="alert" style={{ margin: '6px 0 0', fontSize: '0.78rem', color: '#b91c1c' }}>
                {cancelError}
              </p>
            )}
          </form>
        )}

        {/* Cancellation Notice Banner */}
        {isCancelled && (
          <div
            style={{
              padding: '10px 18px',
              background: '#fef2f2',
              borderBottom: '2px solid #dc2626',
              color: '#991b1b',
              fontSize: '0.84rem'
            }}
          >
            <strong>CANCELLED DOCUMENT (IN BIN)</strong> — Cancelled by {documentRecord.cancelled_by_name || 'Superadmin'} on{' '}
            {formatDocDateTime(documentRecord.cancelled_at)}. Reason: {documentRecord.cancellation_reason}
            {restoreError && <div style={{ marginTop: '4px', fontWeight: 700 }}>{restoreError}</div>}
          </div>
        )}

        {/* Historical Version Preview Banner (Screen Only) */}
        {selectedVersionObj && (
          <div
            className="no-print"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px',
              padding: '10px 18px',
              background: '#fffbeb',
              borderBottom: '1px solid #fde68a',
              color: '#92400e',
              fontSize: '0.82rem'
            }}
          >
            <span>
              <strong>Viewing Historical Version v{selectedVersionObj.version_number}</strong> (Read-Only) — Edited by{' '}
              {selectedVersionObj.edited_by_name} on {formatDocDateTime(selectedVersionObj.edited_at)}
              {selectedVersionObj.edit_reason ? ` • Reason: ${selectedVersionObj.edit_reason}` : ''}
            </span>
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setSelectedVersionNumber(null)}
            >
              Return to Latest (v{currentVersion})
            </button>
          </div>
        )}

        {/* Version History Panel (Screen Only) */}
        {activeAuditTab === 'versions' && (
          <div className="no-print" style={{ padding: '12px 18px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontSize: '0.8rem' }}>
            <div style={{ fontWeight: 700, color: '#0f172a', marginBottom: '8px' }}>
              Document Version History (Immutable Audit Trail)
            </div>
            {versions.length === 0 ? (
              <div style={{ color: '#64748b' }}>
                Current version: v{currentVersion} (no edits recorded yet).
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {versions.map((ver) => {
                  const isSelected = selectedVersionNumber === ver.version_number || (selectedVersionNumber === null && ver.version_number === currentVersion)
                  return (
                    <div
                      key={ver.id || ver.version_number}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '8px',
                        padding: '8px 10px',
                        background: '#ffffff',
                        border: `1px solid ${isSelected ? '#2563eb' : '#cbd5e1'}`,
                        borderRadius: '6px'
                      }}
                    >
                      <div>
                        <strong>v{ver.version_number}</strong> • Total: <strong>{formatBillingINR(ver.grand_total)}</strong> •{' '}
                        {ver.edited_by_name} ({ver.edited_by_role}) on {formatDocDateTime(ver.edited_at)}
                        {ver.edit_reason && (
                          <div style={{ color: '#475569', fontSize: '0.75rem' }}>Reason: {ver.edit_reason}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn-outline btn-sm"
                        onClick={() =>
                          setSelectedVersionNumber(ver.version_number === currentVersion ? null : ver.version_number)
                        }
                        style={{ padding: '2px 8px', fontSize: '0.74rem' }}
                      >
                        {ver.version_number === currentVersion ? 'Latest Version' : `View v${ver.version_number}`}
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Invoice / Challan Payment History Panel (Screen Only) */}
        {activeAuditTab === 'payments' && (
          <div className="no-print" style={{ padding: '12px 18px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontSize: '0.8rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
              <div>
                <strong style={{ color: '#0f172a' }}>
                  {docLabel === 'CHALLAN' ? 'Challan' : 'Invoice'} Payment History (Append-Only)
                </strong>
                <span style={{ marginLeft: '10px', color: '#475569' }}>
                  Total: <strong>{formatBillingINR(documentRecord.grand_total)}</strong> • Received:{' '}
                  <strong style={{ color: '#166534' }}>{formatBillingINR(paymentSummary.total_received)}</strong> • Balance:{' '}
                  <strong style={{ color: paymentSummary.remaining_balance > 0 ? '#b91c1c' : '#166534' }}>
                    {formatBillingINR(paymentSummary.remaining_balance)}
                  </strong>
                </span>
              </div>
              {canReceivePayment && !isCancelled && paymentSummary.remaining_balance > 0 && (
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => setIsPaymentOpen(true)}
                  style={{ padding: '4px 10px', fontSize: '0.75rem' }}
                >
                  ➕ Receive Payment
                </button>
              )}
            </div>
            {payments.length === 0 ? (
              <div style={{ color: '#64748b' }}>No payments recorded yet (Status: Unpaid).</div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem', background: '#ffffff', border: '1px solid #cbd5e1' }}>
                  <thead>
                    <tr style={{ background: '#f1f5f9', borderBottom: '1px solid #cbd5e1', textAlign: 'left' }}>
                      <th style={{ padding: '5px 8px' }}>#</th>
                      <th style={{ padding: '5px 8px' }}>Date (IST)</th>
                      <th style={{ padding: '5px 8px' }}>Mode</th>
                      <th style={{ padding: '5px 8px' }}>Ref / UTR</th>
                      <th style={{ padding: '5px 8px' }}>Notes</th>
                      <th style={{ padding: '5px 8px' }}>Recorded By</th>
                      <th style={{ padding: '5px 8px', textAlign: 'right' }}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payments.map((pay) => (
                      <tr key={pay.id || pay.payment_sequence} style={{ borderBottom: '1px solid #e2e8f0' }}>
                        <td style={{ padding: '5px 8px' }}>{pay.payment_sequence}</td>
                        <td style={{ padding: '5px 8px' }}>{pay.payment_date}</td>
                        <td style={{ padding: '5px 8px' }}>{pay.payment_mode}</td>
                        <td style={{ padding: '5px 8px' }}>{pay.reference_number || '—'}</td>
                        <td style={{ padding: '5px 8px' }}>{pay.notes || '—'}</td>
                        <td style={{ padding: '5px 8px' }}>{pay.recorded_by_name}</td>
                        <td style={{ padding: '5px 8px', textAlign: 'right', fontWeight: 700, color: '#166534' }}>
                          {formatBillingINR(pay.amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* A4 Printable Sheet (210mm x 297mm Portrait) */}
        <div
          ref={printFrameRef}
          className="ars-challan-fit-frame"
        >
        <div
          ref={printSheetRef}
          id="ars-billing-print-sheet"
          className={`ars-a5-print-sheet ${documentRecord.document_type === 'challan' ? 'ars-a5-print-sheet--challan' : 'ars-a5-print-sheet--invoice'}`}
          style={{
            padding: '20px 24px',
            background: '#ffffff',
            color: '#000000',
            fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
            position: 'relative',
            overflow: 'visible'
          }}
        >
          {isCancelled && (
            <div
              data-testid="print-cancelled-watermark"
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                pointerEvents: 'none',
                zIndex: 5
              }}
            >
              <span
                style={{
                  fontSize: '3.4rem',
                  fontWeight: 900,
                  letterSpacing: '0.18em',
                  color: 'rgba(185, 28, 28, 0.16)',
                  border: '5px solid rgba(185, 28, 28, 0.22)',
                  padding: '8px 24px',
                  borderRadius: '10px',
                  transform: 'rotate(-24deg)',
                  textTransform: 'uppercase',
                  userSelect: 'none'
                }}
              >
                CANCELLED
              </span>
            </div>
          )}
          {/* Header with Official ARS Logo & Branding */}
          <div
            className="ars-print-block ars-print-header"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '12px',
              borderBottom: '2px solid #0B1F3A',
              paddingBottom: '10px',
              marginBottom: '12px'
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                className="ars-print-brand-row"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  marginBottom: '5px'
                }}
              >
                <img
                  className="ars-print-logo"
                  src={ARS_PRINT_BRANDING.logoPath}
                  alt="ARS Computers Official Logo"
                  style={{ width: '44px', height: '44px', objectFit: 'contain', flexShrink: 0, display: 'block' }}
                />
                <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                  <h1
                    className="ars-print-heading ars-print-company-name"
                    style={{
                      margin: 0,
                      fontSize: '1.5rem',
                      fontWeight: 900,
                      color: '#0B1F3A',
                      letterSpacing: '0.04em',
                      lineHeight: 1.05,
                      textTransform: 'uppercase'
                    }}
                  >
                    ARS COMPUTERS
                  </h1>
                  <div
                    className="ars-print-heading"
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 800,
                      color: '#0B1F3A',
                      letterSpacing: '0.1em',
                      marginTop: '2px'
                    }}
                  >
                    {ARS_PRINT_BRANDING.tagline}
                  </div>
                </div>
              </div>
              <div className="ars-print-secondary" style={{ fontSize: '0.78rem', color: '#222222', lineHeight: 1.4 }}>
                <div>{ARS_PRINT_BRANDING.address}</div>
                <div>
                  Ph: {ARS_PRINT_BRANDING.phones} • Email: {ARS_PRINT_BRANDING.email}
                </div>
                <div style={{ color: '#000000' }}>
                  <strong>GSTIN:</strong> {ARS_PRINT_BRANDING.gstin}
                </div>
              </div>
            </div>

            <div style={{ textAlign: 'right', minWidth: '140px' }}>
              <div
                className="ars-print-doc-badge"
                style={{
                  display: 'inline-block',
                  padding: '4px 12px',
                  background: '#eff6ff',
                  border: '1.5px solid #0B1F3A',
                  color: '#0B1F3A',
                  fontSize: '0.92rem',
                  fontWeight: 800,
                  letterSpacing: '0.08em',
                  borderRadius: '4px',
                  marginBottom: '6px'
                }}
              >
                {docLabel}
              </div>
              <div style={{ fontSize: '0.84rem', lineHeight: 1.6, color: '#000000' }}>
                {isInvoice && hasShiftedNumber ? (
                  <>
                    <div>
                      <strong>Tax Invoice No.:</strong> #{documentRecord.document_number}
                    </div>
                    <div style={{ fontSize: '0.72rem', color: '#222222' }}>
                      <strong>Active Series No.:</strong> #{displayNum}
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <strong>No.:</strong> {displayNum}
                    </div>
                    {hasShiftedNumber && (
                      <div style={{ fontSize: '0.72rem', color: '#222222' }}>
                        <strong>Orig. Issued No.:</strong> #{documentRecord.document_number}
                      </div>
                    )}
                  </>
                )}
                <div>
                  <strong>Date:</strong> {formatDocDate(documentRecord.created_at)}
                </div>
                {documentRecord.enquiry_number_snapshot && (
                  <div>
                    <strong>Enquiry No.:</strong> {documentRecord.enquiry_number_snapshot}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Customer Details Block */}
          <div
            className="ars-print-block"
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '12px',
              padding: '10px 12px',
              border: '1px solid #333333',
              borderRadius: '6px',
              background: '#ffffff',
              marginBottom: '12px',
              fontSize: '0.8rem',
              color: '#000000'
            }}
          >
            <div>
              <div className="ars-print-heading" style={{ fontSize: '0.72rem', fontWeight: 800, color: '#0B1F3A', textTransform: 'uppercase', marginBottom: '4px' }}>
                Customer Details
              </div>
              <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#000000' }}>
                {displayDoc.customer_name}
              </div>
              {displayDoc.customer_company && <div className="ars-print-secondary" style={{ color: '#222222' }}>{displayDoc.customer_company}</div>}
              {displayDoc.customer_phone && <div className="ars-print-secondary" style={{ color: '#222222' }}>Mobile: {displayDoc.customer_phone}</div>}
              {displayDoc.customer_email && <div className="ars-print-secondary" style={{ color: '#222222' }}>Email: {displayDoc.customer_email}</div>}
              {displayDoc.customer_address && <div className="ars-print-secondary" style={{ color: '#222222' }}>Address: {displayDoc.customer_address}</div>}
            </div>
            <div>
              <div className="ars-print-heading" style={{ fontSize: '0.72rem', fontWeight: 800, color: '#0B1F3A', textTransform: 'uppercase', marginBottom: '4px' }}>
                Work / Reference
              </div>
              <div style={{ color: '#000000' }}>
                <strong>Source:</strong>{' '}
                {documentRecord.source_type === 'enquiry'
                  ? `Enquiry (${documentRecord.enquiry_number_snapshot || 'Linked'})`
                  : 'Direct'}
              </div>
              {!parsedWorkSnapshot.isStructured && parsedWorkSnapshot.rawSummary && (
                <div className="ars-print-secondary" style={{ marginTop: '4px', color: '#222222', whiteSpace: 'pre-wrap' }}>
                  {parsedWorkSnapshot.rawSummary}
                </div>
              )}
              {displayDoc.remarks && (
                <div className="ars-print-secondary" style={{ marginTop: '4px', color: '#222222' }}>
                  <strong style={{ color: '#000000' }}>Remarks:</strong> {displayDoc.remarks}
                </div>
              )}
            </div>
          </div>

          {/* Separated Device Details & Problem Description for Enquiry-Linked Documents */}
          {parsedWorkSnapshot.isStructured && (() => {
            const deviceRows = getMeaningfulDeviceDetailRows(parsedWorkSnapshot, { combineBrandModel: true })
            const problemDesc = getMeaningfulProblemDescription(parsedWorkSnapshot)
            if (deviceRows.length === 0 && !problemDesc) return null
            return (
              <div
                className="ars-print-block"
                style={{
                  display: 'grid',
                  gridTemplateColumns: deviceRows.length > 0 && problemDesc ? '1fr 1fr' : '1fr',
                  gap: '12px',
                  padding: '9px 12px',
                  border: '1px solid #333333',
                  borderRadius: '6px',
                  background: '#ffffff',
                  marginBottom: '12px',
                  fontSize: '0.78rem',
                  color: '#000000',
                  pageBreakInside: 'avoid'
                }}
              >
                {deviceRows.length > 0 && (
                  <div data-testid="print-device-details-section">
                    <div className="ars-print-heading" style={{ fontSize: '0.7rem', fontWeight: 800, color: '#0B1F3A', textTransform: 'uppercase', marginBottom: '4px' }}>
                      Device Details (Original Enquiry)
                    </div>
                    {deviceRows.map((row) => (
                      <div key={row.key} style={{ color: '#000000' }}>
                        <strong>{row.label}:</strong> {row.value}
                      </div>
                    ))}
                  </div>
                )}
                {problemDesc && (
                  <div data-testid="print-problem-description-section">
                    <div className="ars-print-heading" style={{ fontSize: '0.7rem', fontWeight: 800, color: '#0B1F3A', textTransform: 'uppercase', marginBottom: '4px' }}>
                      Original Customer Problem / Complaint
                    </div>
                    <div className="ars-print-secondary" style={{ color: '#222222', whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                      {problemDesc}
                    </div>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Itemized Table */}
          <table
            className="ars-print-table"
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              marginBottom: '16px',
              fontSize: '0.84rem',
              color: '#000000'
            }}
          >
            <thead>
              <tr className="ars-print-table-head-row" style={{ background: '#0B1F3A', color: '#ffffff', borderTop: '1.5px solid #0B1F3A', borderBottom: '1.5px solid #0B1F3A' }}>
                <th style={{ padding: '8px 10px', textAlign: 'left', width: '54px', color: '#ffffff' }}>S.No</th>
                <th style={{ padding: '8px 10px', textAlign: 'left', color: '#ffffff' }}>Particulars</th>
                <th style={{ padding: '8px 10px', textAlign: 'right', width: '75px', color: '#ffffff' }}>Qty</th>
                <th style={{ padding: '8px 10px', textAlign: 'right', width: '110px', color: '#ffffff' }}>Rate</th>
                <th style={{ padding: '8px 10px', textAlign: 'right', width: '120px', color: '#ffffff' }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, idx) => (
                <tr key={item.id || idx} style={{ borderBottom: '1px solid #333333', pageBreakInside: 'avoid' }}>
                  <td style={{ padding: '8px 10px', verticalAlign: 'top', color: '#000000' }}>{idx + 1}</td>
                  <td style={{ padding: '8px 10px', verticalAlign: 'top', color: '#000000' }}>
                    <div style={{ fontWeight: 600, color: '#000000' }}>
                      {item.description}
                      {documentRecord.source_type === 'enquiry' && item.item_source && item.item_source !== 'additional' && (
                        <span
                          className="ars-print-source-tag"
                          style={{
                            display: 'inline-block',
                            marginLeft: '6px',
                            fontSize: '0.66rem',
                            fontWeight: 700,
                            padding: '1px 5px',
                            borderRadius: '4px',
                            border: '1px solid #333333',
                            background: '#e0f2fe',
                            color: '#0B1F3A'
                          }}
                        >
                          {item.item_source === 'enquiry_work'
                            ? 'Original Enquiry'
                            : 'Received Item'}
                        </span>
                      )}
                    </div>
                    {item.serial_or_identifier && (
                      <div className="ars-print-secondary" style={{ fontSize: '0.74rem', color: '#222222' }}>
                        S/N / ID: {item.serial_or_identifier}
                      </div>
                    )}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', verticalAlign: 'top', color: '#000000' }}>{item.quantity}</td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', verticalAlign: 'top', color: '#000000' }}>
                    {formatBillingINR(item.rate)}
                  </td>
                  <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 700, verticalAlign: 'top', color: '#000000' }}>
                    {formatBillingINR(item.amount)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals Block (GST Row Hidden When GST is OFF) */}
          <div className="ars-print-block ars-print-totals" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: '12px', marginBottom: '14px', pageBreakInside: 'avoid' }}>
            <div className="ars-print-secondary" style={{ fontSize: '0.76rem', color: '#222222' }}>
              <strong style={{ color: '#000000' }}>E.&amp; O.E.</strong>
              <div>Subject to Udham Singh Nagar jurisdiction.</div>
            </div>

            <div className="ars-print-totals-box" style={{ minWidth: '185px', border: '1.5px solid #333333', borderRadius: '6px', overflow: 'hidden', fontSize: '0.82rem', color: '#000000' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', borderBottom: '1px solid #333333' }}>
                <span>Items Total</span>
                <strong>{formatBillingINR(displayDoc.items_subtotal)}</strong>
              </div>
              {Boolean(displayDoc.gst_enabled) && (
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 10px', borderBottom: '1px solid #333333' }}>
                  <span>GST (18%)</span>
                  <strong>{formatBillingINR(displayDoc.gst_amount)}</strong>
                </div>
              )}
              <div className="ars-print-grand-total" style={{ display: 'flex', justifyContent: 'space-between', padding: '7px 10px', background: '#f1f5f9', fontWeight: 800, fontSize: '0.9rem', color: '#000000' }}>
                <span>Grand Total</span>
                <span>{formatBillingINR(displayDoc.grand_total)}</span>
              </div>
            </div>
          </div>

          {/* Persisted Payment Summary & Date-Wise History (A5 Print) */}
          {!isCancelled && (
            <div
              data-testid="print-payment-summary-section"
              className="ars-print-block"
              style={{
                border: '1px solid #333333',
                borderRadius: '6px',
                padding: '7px 10px',
                marginBottom: '10px',
                fontSize: '0.74rem',
                color: '#000000',
                background: '#ffffff',
                pageBreakInside: 'avoid'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px', borderBottom: '1px solid #cbd5e1', paddingBottom: '4px' }}>
                <strong className="ars-print-heading" style={{ fontSize: '0.72rem', color: '#0B1F3A', textTransform: 'uppercase' }}>
                  Payment Summary
                </strong>
                <span
                  style={{
                    fontSize: '0.68rem',
                    fontWeight: 800,
                    padding: '1px 6px',
                    borderRadius: '999px',
                    border: '1px solid #333333',
                    background:
                      printPayment.payment_status === 'Paid'
                        ? '#dcfce7'
                        : printPayment.payment_status === 'Partially Paid'
                          ? '#fef3c7'
                          : '#fee2e2',
                    color: '#000000'
                  }}
                >
                  Status: {printPayment.payment_status}
                </span>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: printPayment.has_payments ? 'repeat(3, 1fr)' : 'repeat(3, 1fr)', gap: '6px', lineHeight: 1.35 }}>
                <div>
                  <span style={{ color: '#222222' }}>Document Total:</span>{' '}
                  <strong>{formatBillingINR(printPayment.grand_total)}</strong>
                </div>
                {printPayment.has_payments && (
                  <div>
                    <span style={{ color: '#222222' }}>Previous Received:</span>{' '}
                    <strong>{formatBillingINR(printPayment.previous_received)}</strong>
                  </div>
                )}
                <div>
                  <span style={{ color: '#222222' }}>Total Received:</span>{' '}
                  <strong>{formatBillingINR(printPayment.total_received)}</strong>
                </div>
                <div>
                  <span style={{ color: '#222222' }}>Outstanding Balance:</span>{' '}
                  <strong>{formatBillingINR(printPayment.remaining_balance)}</strong>
                </div>
                {printPayment.latest_payment && (
                  <>
                    <div>
                      <span style={{ color: '#222222' }}>Latest Payment:</span>{' '}
                      <strong>{formatBillingINR(printPayment.latest_payment_amount)}</strong>
                    </div>
                    <div>
                      <span style={{ color: '#222222' }}>Mode / Date:</span>{' '}
                      <strong>
                        {printPayment.latest_payment.payment_mode} • {formatDocDate(printPayment.latest_payment.payment_date)}
                      </strong>
                    </div>
                    {printPayment.latest_payment.reference_number && (
                      <div style={{ gridColumn: '1 / -1' }}>
                        <span style={{ color: '#222222' }}>Ref / UTR:</span>{' '}
                        <strong>{printPayment.latest_payment.reference_number}</strong>
                      </div>
                    )}
                  </>
                )}
              </div>

              {printPayment.payments.length > 1 && (
                <div style={{ marginTop: '6px', paddingTop: '5px', borderTop: '1px dashed #64748b' }}>
                  <div style={{ fontSize: '0.68rem', fontWeight: 800, color: '#0B1F3A', textTransform: 'uppercase', marginBottom: '3px' }}>
                    Date-Wise Payment History ({printPayment.payments.length})
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.7rem', color: '#000000' }}>
                    <thead>
                      <tr style={{ borderBottom: '1px solid #333333', textAlign: 'left' }}>
                        <th style={{ padding: '2px 4px' }}>#</th>
                        <th style={{ padding: '2px 4px' }}>Date</th>
                        <th style={{ padding: '2px 4px' }}>Mode</th>
                        <th style={{ padding: '2px 4px' }}>Ref / UTR</th>
                        <th style={{ padding: '2px 4px', textAlign: 'right' }}>Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {printPayment.payments.map((pay, idx) => (
                        <tr key={pay.id || pay.payment_sequence || idx} style={{ borderBottom: '1px solid #cbd5e1' }}>
                          <td style={{ padding: '2px 4px' }}>{pay.payment_sequence || idx + 1}</td>
                          <td style={{ padding: '2px 4px', whiteSpace: 'nowrap' }}>{formatDocDate(pay.payment_date)}</td>
                          <td style={{ padding: '2px 4px' }}>{pay.payment_mode}</td>
                          <td style={{ padding: '2px 4px' }}>{pay.reference_number || '—'}</td>
                          <td style={{ padding: '2px 4px', textAlign: 'right', fontWeight: 700 }}>{formatBillingINR(pay.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* Authorized ARS Stamp & Signature Footer */}
          <div
            className="ars-print-block ars-print-footer"
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              alignItems: 'flex-end',
              paddingTop: '10px',
              borderTop: '1.5px solid #333333',
              overflow: 'visible',
              pageBreakInside: 'avoid',
              breakInside: 'avoid'
            }}
          >
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                textAlign: 'center',
                gap: '4px'
              }}
            >
              <span className="ars-print-heading" style={{ fontSize: '0.7rem', color: '#0B1F3A', fontWeight: 800, textTransform: 'uppercase' }}>
                For ARS Computers
              </span>
              <img
                ref={stampImgRef}
                src={arsStampImage}
                alt="ARS Computers Authorized Stamp & Signature"
                className="ars-print-stamp-img"
              />
              <span style={{ fontSize: '0.74rem', color: '#000000', fontWeight: 800 }}>
                Authorized Stamp &amp; Signature
              </span>
            </div>
          </div>
        </div>
        </div>
      </div>

      <EditInvoiceChallanModal
        documentRecord={documentRecord}
        isOpen={isEditOpen}
        onClose={() => setIsEditOpen(false)}
        onUpdated={(updated) => {
          setSelectedVersionNumber(null)
          if (typeof onUpdated === 'function') onUpdated(updated)
        }}
      />

      <ReceiveInvoicePaymentModal
        documentRecord={documentRecord}
        isOpen={isPaymentOpen}
        onClose={() => setIsPaymentOpen(false)}
        onRecorded={(updated) => {
          if (typeof onUpdated === 'function') onUpdated(updated)
        }}
      />
    </div>
  )

  if (typeof document !== 'undefined') {
    return createPortal(modalMarkup, document.body)
  }
  return modalMarkup
}
