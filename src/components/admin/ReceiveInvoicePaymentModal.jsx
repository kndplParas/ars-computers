import { useState, useEffect, useRef } from 'react'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import {
  BILLING_PAYMENT_MODES,
  canReceiveBillingPayments,
  computeInvoicePaymentSummary,
  formatBillingINR,
  generateBillingClientToken,
  getTodayISTDateString,
  validateBillingPaymentInput
} from '../../utils/invoiceChallanHelper'
import {
  focusFirstInvalidField,
  getFieldAccessibilityProps,
  useFormValidation
} from '../../utils/formValidation'

export default function ReceiveInvoicePaymentModal({
  documentRecord,
  isOpen,
  onClose,
  onRecorded
}) {
  const { adminUser } = useAdminAuth()
  const { recordBillingInvoicePayment } = useAdminData()
  const canReceive = canReceiveBillingPayments(adminUser)

  const [amount, setAmount] = useState('')
  const [paymentDate, setPaymentDate] = useState(() => getTodayISTDateString())
  const [paymentMode, setPaymentMode] = useState('Cash')
  const [referenceNumber, setReferenceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const {
    fieldErrors,
    formError,
    setFormError,
    clearFieldError,
    clearAllErrors,
    handleValidationFailure
  } = useFormValidation()
  const [isConfirming, setIsConfirming] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const clientTokenRef = useRef(generateBillingClientToken())

  const summary = computeInvoicePaymentSummary(
    documentRecord?.grand_total,
    documentRecord?.payments,
    documentRecord?.total_received
  )

  useEffect(() => {
    if (!isOpen || !documentRecord?.id) return
    clientTokenRef.current = generateBillingClientToken()
    setAmount(summary.remaining_balance > 0 ? String(summary.remaining_balance) : '')
    setPaymentDate(getTodayISTDateString())
    setPaymentMode('Cash')
    setReferenceNumber('')
    setNotes('')
    clearAllErrors()
    setIsConfirming(false)
    setIsSubmitting(false)
  }, [isOpen, documentRecord?.id])

  const normalizedDocType = String(documentRecord?.document_type || '').toLowerCase().trim()
  const normalizedStatus = String(documentRecord?.status || '').toLowerCase().trim()
  const docTypeLabel = normalizedDocType === 'challan' ? 'Challan' : 'Invoice'

  if (
    !isOpen ||
    !documentRecord ||
    !canReceive ||
    (normalizedDocType !== 'invoice' && normalizedDocType !== 'challan') ||
    normalizedStatus === 'cancelled'
  ) {
    return null
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (isSubmitting) return
    const formEl = e.currentTarget

    const check = validateBillingPaymentInput({
      amount,
      remainingBalance: summary.remaining_balance,
      paymentDate,
      paymentMode,
      referenceNumber,
      notes
    })
    if (!check.valid) {
      const firstMsg = Object.values(check.errors)[0] || 'Please fix the payment details.'
      handleValidationFailure(formEl, check.errors, firstMsg)
      return
    }

    if (!isConfirming) {
      setFormError(null)
      setIsConfirming(true)
      return
    }

    setIsSubmitting(true)
    setFormError(null)
    let updated = null
    try {
      updated = await recordBillingInvoicePayment({
        documentId: documentRecord.id,
        amount: check.normalized.amount,
        paymentDate: check.normalized.paymentDate,
        paymentMode: check.normalized.paymentMode,
        referenceNumber: check.normalized.referenceNumber,
        notes: check.normalized.notes,
        remainingBalance: summary.remaining_balance,
        clientToken: clientTokenRef.current
      })
      if (!updated || !updated.id) {
        throw new Error('Payment could not be confirmed by the database.')
      }
      clientTokenRef.current = generateBillingClientToken()
    } catch (err) {
      setIsConfirming(false)
      setFormError(err?.message || 'Failed to record payment.')
      focusFirstInvalidField(formEl, {})
      setIsSubmitting(false)
      return
    }

    try {
      if (typeof onRecorded === 'function') {
        await onRecorded(updated)
      }
      onClose()
    } catch (refreshErr) {
      setIsConfirming(false)
      setFormError(
        `Payment was saved, but refreshing the view failed: ${refreshErr?.message || 'Unknown error'}. Click Refresh instead of submitting again.`
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div
      className="admin-modal-backdrop no-print"
      role="dialog"
      aria-modal="true"
      aria-labelledby="receive-invoice-payment-title"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.58)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        overflowY: 'auto',
        zIndex: 1310
      }}
    >
      <div
        className="admin-modal-card"
        style={{
          width: '100%',
          maxWidth: '540px',
          maxHeight: '92vh',
          overflowY: 'auto',
          margin: 'auto',
          background: '#ffffff',
          borderRadius: '14px',
          boxShadow: '0 24px 64px rgba(15, 23, 42, 0.25)',
          padding: '18px 20px'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', borderBottom: '1px solid #e2e8f0', paddingBottom: '10px' }}>
          <div>
            <h2 id="receive-invoice-payment-title" style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800, color: '#0f172a' }}>
              💰 Receive Payment — {docTypeLabel} #{documentRecord.document_number}
            </h2>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
              Append-only ledger • Customer: {documentRecord.customer_name}
            </p>
          </div>
          <button type="button" className="btn-outline btn-sm" onClick={onClose} disabled={isSubmitting}>
            ✕ Close
          </button>
        </div>

        {/* Balance Summary */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px', padding: '10px 12px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', marginBottom: '14px', fontSize: '0.8rem' }}>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '0.72rem' }}>Grand Total</span>
            <strong>{formatBillingINR(documentRecord.grand_total)}</strong>
          </div>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '0.72rem' }}>Received</span>
            <strong style={{ color: '#166534' }}>{formatBillingINR(summary.total_received)}</strong>
          </div>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '0.72rem' }}>Remaining</span>
            <strong style={{ color: summary.remaining_balance > 0 ? '#b91c1c' : '#166534' }}>
              {formatBillingINR(summary.remaining_balance)}
            </strong>
          </div>
        </div>

        {formError && (
          <div role="alert" style={{ marginBottom: '12px', padding: '10px 12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#991b1b', fontSize: '0.82rem', fontWeight: 600 }}>
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
              <label htmlFor="billing-pay-amount" style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155' }}>
                Payment Amount (₹) <span style={{ color: '#ef4444' }}>*</span>
              </label>
              {summary.remaining_balance > 0 && (
                <button
                  type="button"
                  onClick={() => setAmount(String(summary.remaining_balance))}
                  style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1d4ed8', borderRadius: '4px', padding: '2px 7px', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer' }}
                >
                  Pay Full Balance ({formatBillingINR(summary.remaining_balance)})
                </button>
              )}
            </div>
            <input
              id="billing-pay-amount"
              type="number"
              min="0.01"
              max={summary.remaining_balance}
              step="0.01"
              data-field="amount"
              className={`admin-input ${fieldErrors.amount ? 'ars-field-invalid' : ''}`}
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value)
                clearFieldError('amount')
              }}
              placeholder="Enter partial or full amount"
              style={{ width: '100%', height: '38px' }}
              {...getFieldAccessibilityProps('amount', fieldErrors.amount, 'billing-pay')}
            />
            {fieldErrors.amount && (
              <p id="billing-pay-amount-error" className="ars-field-error" role="alert">
                {fieldErrors.amount}
              </p>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label htmlFor="billing-pay-date" style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                Payment Date (IST) <span style={{ color: '#ef4444' }}>*</span>
              </label>
              <input
                id="billing-pay-date"
                type="date"
                data-field="paymentDate"
                className={`admin-input ${fieldErrors.paymentDate || fieldErrors.payment_date ? 'ars-field-invalid' : ''}`}
                value={paymentDate}
                onChange={(e) => {
                  setPaymentDate(e.target.value)
                  clearFieldError('paymentDate')
                  clearFieldError('payment_date')
                }}
                style={{ width: '100%', height: '38px' }}
                {...getFieldAccessibilityProps('paymentDate', fieldErrors.paymentDate || fieldErrors.payment_date, 'billing-pay')}
              />
            </div>

            <div>
              <label htmlFor="billing-pay-mode" style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                Payment Mode <span style={{ color: '#ef4444' }}>*</span>
              </label>
              <select
                id="billing-pay-mode"
                data-field="paymentMode"
                className={`admin-select ${fieldErrors.paymentMode || fieldErrors.payment_mode ? 'ars-field-invalid' : ''}`}
                value={paymentMode}
                onChange={(e) => {
                  setPaymentMode(e.target.value)
                  clearFieldError('paymentMode')
                  clearFieldError('payment_mode')
                }}
                style={{ width: '100%', height: '38px' }}
                {...getFieldAccessibilityProps('paymentMode', fieldErrors.paymentMode || fieldErrors.payment_mode, 'billing-pay')}
              >
                {BILLING_PAYMENT_MODES.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label htmlFor="billing-pay-ref" style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                Transaction / Reference No. (Optional)
              </label>
              <input
                id="billing-pay-ref"
                type="text"
                className="admin-input"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
                placeholder="UPI UTR, Cheque / NEFT / Card ref..."
                style={{ width: '100%', height: '38px' }}
              />
            </div>

            <div>
              <label htmlFor="billing-pay-notes" style={{ display: 'block', fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                Notes (Optional)
              </label>
              <input
                id="billing-pay-notes"
                type="text"
                className="admin-input"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional payment remarks"
                style={{ width: '100%', height: '38px' }}
              />
            </div>
          </div>

          {isConfirming && (
            <div
              role="status"
              style={{
                padding: '10px 12px',
                background: '#eff6ff',
                border: '1px solid #93c5fd',
                borderRadius: '8px',
                fontSize: '0.82rem',
                color: '#1e3a8a'
              }}
            >
              <strong>Confirm Payment Details:</strong>
              <div style={{ marginTop: '4px' }}>
                Amount: <strong>{formatBillingINR(Number(amount) || 0)}</strong> • Mode:{' '}
                <strong>{paymentMode}</strong> • Date: <strong>{paymentDate}</strong>
              </div>
              <div style={{ marginTop: '2px' }}>
                New Remaining Balance:{' '}
                <strong>
                  {formatBillingINR(Math.max(summary.remaining_balance - (Number(amount) || 0), 0))}
                </strong>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
            {isConfirming ? (
              <button
                type="button"
                className="btn-outline"
                onClick={() => setIsConfirming(false)}
                disabled={isSubmitting}
              >
                ← Back
              </button>
            ) : (
              <button type="button" className="btn-outline" onClick={onClose} disabled={isSubmitting}>
                Cancel
              </button>
            )}
            <button
              type="submit"
              id="billing-submit-payment-btn"
              className="btn-primary"
              disabled={isSubmitting || summary.remaining_balance <= 0}
            >
              {isSubmitting
                ? 'Recording...'
                : isConfirming
                  ? '✓ Confirm & Save Payment'
                  : '✓ Record Payment'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
