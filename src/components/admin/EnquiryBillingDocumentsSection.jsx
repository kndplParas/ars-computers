import { useState, useEffect, useCallback } from 'react'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import CreateInvoiceChallanModal from './CreateInvoiceChallanModal'
import ReceiveInvoicePaymentModal from './ReceiveInvoicePaymentModal'
import InvoiceChallanPrintModal from './InvoiceChallanPrintModal'
import {
  canViewBillingDocuments,
  canCreateBillingDocuments,
  shouldShowInvoiceReceivedButton,
  computeInvoicePaymentSummary,
  formatBillingINR,
  getBillingDisplayNumber
} from '../../utils/invoiceChallanHelper'

export default function EnquiryBillingDocumentsSection({ enquiry, onNotify }) {
  const { adminUser } = useAdminAuth()
  const { fetchBillingDocuments, fetchBillingDocumentById, recordBillingDocumentPrint } = useAdminData()

  const canView = canViewBillingDocuments(adminUser)
  const canCreate = canCreateBillingDocuments(adminUser)

  const [linkedDocs, setLinkedDocs] = useState([])
  const [isLoading, setIsLoading] = useState(false)
  const [isCreateOpen, setIsCreateOpen] = useState(false)
  const [activeDoc, setActiveDoc] = useState(null)
  const [isPrintOpen, setIsPrintOpen] = useState(false)
  const [paymentDoc, setPaymentDoc] = useState(null)

  const loadLinkedDocs = useCallback(async () => {
    if (!enquiry?.id || !canView || typeof fetchBillingDocuments !== 'function') return
    setIsLoading(true)
    try {
      const list = await fetchBillingDocuments({ enquiryId: enquiry.id })
      const filtered = (Array.isArray(list) ? list : []).filter(
        (d) => d.enquiry_id === enquiry.id
      )
      setLinkedDocs(filtered)
    } catch {
      setLinkedDocs([])
    } finally {
      setIsLoading(false)
    }
  }, [enquiry?.id, canView, fetchBillingDocuments])

  useEffect(() => {
    loadLinkedDocs()
  }, [loadLinkedDocs])

  if (!enquiry || !canView) return null

  const handleOpenDoc = async (docSummary, autoPrint = false) => {
    try {
      const full =
        typeof fetchBillingDocumentById === 'function'
          ? await fetchBillingDocumentById(docSummary.id)
          : docSummary
      setActiveDoc(full)
      setIsPrintOpen(true)
      if (autoPrint) {
        if (typeof recordBillingDocumentPrint === 'function') {
          recordBillingDocumentPrint(full.id).catch(() => {})
        }
        if (typeof window !== 'undefined' && typeof window.print === 'function') {
          setTimeout(() => window.print(), 250)
        }
      }
    } catch (err) {
      if (onNotify) onNotify(err?.message || 'Unable to load document.', 'error')
    }
  }

  const handleOpenPay = async (docSummary) => {
    try {
      const full =
        typeof fetchBillingDocumentById === 'function'
          ? await fetchBillingDocumentById(docSummary.id)
          : docSummary
      setPaymentDoc(full)
    } catch (err) {
      if (onNotify) onNotify(err?.message || 'Unable to load invoice.', 'error')
    }
  }

  return (
    <div
      className="enquiry-billing-documents-section"
      style={{
        marginTop: '14px',
        padding: '14px 16px',
        background: '#ffffff',
        border: '1px solid #cbd5e1',
        borderRadius: '10px'
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
        <div>
          <h4 style={{ margin: '0 0 2px', fontSize: '0.94rem', fontWeight: 700, color: '#0f172a' }}>
            🧾 Linked Invoices &amp; Challans ({linkedDocs.length})
          </h4>
          <p style={{ margin: 0, fontSize: '0.76rem', color: '#64748b' }}>
            Multiple Invoices or Challans can be issued against this Enquiry without altering its original details.
          </p>
        </div>

        {canCreate && (
          <button
            type="button"
            id="enquiry-details-create-billing-btn"
            className="btn-primary btn-sm"
            onClick={() => setIsCreateOpen(true)}
            style={{ fontSize: '0.78rem', padding: '5px 11px' }}
          >
            ➕ Create Invoice / Challan
          </button>
        )}
      </div>

      {isLoading ? (
        <div style={{ fontSize: '0.82rem', color: '#64748b' }}>Loading linked documents...</div>
      ) : linkedDocs.length === 0 ? (
        <div style={{ fontSize: '0.82rem', color: '#64748b' }}>
          No Invoice or Challan has been issued for this enquiry yet.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {linkedDocs.map((doc) => (
            <div
              key={doc.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '8px 10px',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '6px',
                fontSize: '0.82rem'
              }}
            >
              <div>
                <strong>#{getBillingDisplayNumber(doc)}</strong>
                {doc.status !== 'cancelled' && doc.active_document_number && doc.document_number && Number(doc.active_document_number) !== Number(doc.document_number)
                  ? ` (Orig. #${doc.document_number})`
                  : ''}
                {Number(doc.current_version) > 1 ? ` (v${doc.current_version})` : ''} ({doc.document_type.toUpperCase()}) •{' '}
                <strong>{formatBillingINR(doc.grand_total)}</strong>{' '}
                {doc.gst_enabled ? '(incl. 18% GST)' : '(No GST)'}
                {(doc.document_type === 'invoice' || doc.document_type === 'challan') && (() => {
                  const ps = computeInvoicePaymentSummary(doc.grand_total, doc.payments, doc.total_received)
                  return (
                    <>
                      {' '}• <strong>{ps.payment_status}</strong>
                      {ps.total_received > 0 ? ` (Rec: ${formatBillingINR(ps.total_received)})` : ''}
                      {ps.remaining_balance > 0 ? ` (Bal: ${formatBillingINR(ps.remaining_balance)})` : ''}
                    </>
                  )
                })()}{' '}
                •{' '}
                <span style={{ color: doc.status === 'cancelled' ? '#b91c1c' : '#166534', fontWeight: 700 }}>
                  {doc.status === 'cancelled' ? 'CANCELLED (BIN)' : doc.status.toUpperCase()}
                </span>
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={() => handleOpenDoc(doc, false)}
                  style={{ padding: '3px 9px', fontSize: '0.75rem', whiteSpace: 'nowrap' }}
                >
                  👁️ View
                </button>
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={() => handleOpenDoc(doc, true)}
                  style={{ padding: '3px 9px', fontSize: '0.75rem', whiteSpace: 'nowrap' }}
                >
                  🖨️ Print
                </button>
                {shouldShowInvoiceReceivedButton(adminUser, doc) && (
                  <button
                    type="button"
                    className="btn-outline btn-sm billing-register-received-btn"
                    onClick={() => handleOpenPay(doc)}
                    style={{ padding: '3px 9px', fontSize: '0.75rem', color: '#166534', borderColor: '#86efac', background: '#f0fdf4', fontWeight: 700, whiteSpace: 'nowrap' }}
                  >
                    💰 Received
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <CreateInvoiceChallanModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        initialEnquiry={enquiry}
        onCreated={(created) => {
          loadLinkedDocs()
          if (onNotify) {
            onNotify(`${created.document_type === 'challan' ? 'Challan' : 'Invoice'} #${created.document_number} issued.`)
          }
          if (created) {
            setActiveDoc(created)
            setIsPrintOpen(true)
          }
        }}
      />

      <InvoiceChallanPrintModal
        documentRecord={activeDoc}
        isOpen={isPrintOpen}
        onClose={() => setIsPrintOpen(false)}
        onCancelled={(updated) => {
          if (updated) setActiveDoc(updated)
          loadLinkedDocs()
        }}
        onUpdated={(updated) => {
          if (updated) setActiveDoc(updated)
          loadLinkedDocs()
        }}
      />

      <ReceiveInvoicePaymentModal
        documentRecord={paymentDoc}
        isOpen={Boolean(paymentDoc)}
        onClose={() => setPaymentDoc(null)}
        onRecorded={(updated) => {
          if (updated && activeDoc?.id === updated.id) setActiveDoc(updated)
          loadLinkedDocs()
        }}
      />
    </div>
  )
}
