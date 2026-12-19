import { useState, useEffect, useMemo, useCallback } from 'react'
import AdminLayout from '../../components/admin/AdminLayout'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import CreateInvoiceChallanModal from '../../components/admin/CreateInvoiceChallanModal'
import ReceiveInvoicePaymentModal from '../../components/admin/ReceiveInvoicePaymentModal'
import InvoiceChallanPrintModal from '../../components/admin/InvoiceChallanPrintModal'
import {
  canViewBillingDocuments,
  canCreateBillingDocuments,
  canRestoreBillingDocuments,
  getBillingDisplayNumber,
  shouldShowInvoiceReceivedButton,
  computeInvoicePaymentSummary,
  filterBillingDocuments,
  formatBillingINR
} from '../../utils/invoiceChallanHelper'
import {
  buildMonthGroupedRows,
  getBillingFinalizationDate,
  sortRecordsByCompletionDesc
} from '../../utils/monthGrouping'

function formatShortDate(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  })
}

export default function AdminInvoiceChallanPage({ initialDocuments = [] } = {}) {
  const { adminUser } = useAdminAuth()
  const {
    fetchBillingDocuments,
    fetchBillingDocumentById,
    recordBillingDocumentPrint,
    restoreBillingDocument
  } = useAdminData()

  const canView = canViewBillingDocuments(adminUser)
  const canCreate = canCreateBillingDocuments(adminUser)
  const canRestore = canRestoreBillingDocuments(adminUser)

  const [documents, setDocuments] = useState(initialDocuments)
  const [registerTab, setRegisterTab] = useState('active')
  const [restoringId, setRestoringId] = useState(null)
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [dateFilter, setDateFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [sourceFilter, setSourceFilter] = useState('all')

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [activeDocument, setActiveDocument] = useState(null)
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false)
  const [paymentDocument, setPaymentDocument] = useState(null)

  const loadDocuments = useCallback(async () => {
    if (!canView || typeof fetchBillingDocuments !== 'function') return
    setIsLoading(true)
    setErrorMessage(null)
    try {
      const list = await fetchBillingDocuments({})
      setDocuments(Array.isArray(list) ? list : [])
    } catch (err) {
      setErrorMessage(err?.message || 'Failed to load Invoice / Challan register.')
    } finally {
      setIsLoading(false)
    }
  }, [canView, fetchBillingDocuments])

  useEffect(() => {
    loadDocuments()
  }, [loadDocuments])

  const activeDocuments = useMemo(
    () => documents.filter((d) => String(d?.status || '').toLowerCase().trim() !== 'cancelled'),
    [documents]
  )
  const binDocuments = useMemo(
    () => documents.filter((d) => String(d?.status || '').toLowerCase().trim() === 'cancelled'),
    [documents]
  )

  const filteredDocuments = useMemo(() => {
    const baseList = registerTab === 'bin' ? binDocuments : activeDocuments
    const list = filterBillingDocuments(baseList, {
      searchQuery,
      documentType: typeFilter,
      sourceType: sourceFilter,
      status: registerTab === 'bin' ? 'cancelled' : 'issued',
      dateFilter
    })
    return registerTab === 'active'
      ? sortRecordsByCompletionDesc(list, getBillingFinalizationDate)
      : list
  }, [registerTab, activeDocuments, binDocuments, searchQuery, typeFilter, sourceFilter, dateFilter])

  const groupedActiveDocuments = useMemo(() => {
    if (registerTab !== 'active') return []
    const nounSingular =
      typeFilter === 'challan' ? 'Challan' : typeFilter === 'invoice' ? 'Invoice' : 'Document'
    const nounPlural =
      typeFilter === 'challan' ? 'Challans' : typeFilter === 'invoice' ? 'Invoices' : 'Documents'
    return buildMonthGroupedRows(filteredDocuments, {
      getDateFn: getBillingFinalizationDate,
      nounSingular,
      nounPlural,
      unscheduledLabel: 'MISSING ISSUE DATE'
    })
  }, [registerTab, filteredDocuments, typeFilter])

  const metrics = useMemo(() => {
    const total = activeDocuments.length
    const invoices = activeDocuments.filter((d) => d.document_type === 'invoice').length
    const challans = activeDocuments.filter((d) => d.document_type === 'challan').length
    const issuedValue = activeDocuments
      .reduce((acc, d) => acc + (Number(d.grand_total) || 0), 0)
    return { total, invoices, challans, issuedValue, binCount: binDocuments.length }
  }, [activeDocuments, binDocuments])

  const handleOpenDocument = async (docSummary, autoPrint = false) => {
    try {
      const fullDoc =
        typeof fetchBillingDocumentById === 'function'
          ? await fetchBillingDocumentById(docSummary.id)
          : docSummary
      setActiveDocument(fullDoc)
      setIsPrintModalOpen(true)
      if (autoPrint) {
        if (typeof recordBillingDocumentPrint === 'function') {
          recordBillingDocumentPrint(fullDoc.id).catch(() => {})
        }
        if (typeof window !== 'undefined' && typeof window.print === 'function') {
          setTimeout(() => window.print(), 250)
        }
      }
    } catch (err) {
      setErrorMessage(err?.message || 'Unable to load document details.')
    }
  }

  const handleOpenPayment = async (docSummary) => {
    try {
      const fullDoc =
        typeof fetchBillingDocumentById === 'function'
          ? await fetchBillingDocumentById(docSummary.id)
          : docSummary
      setPaymentDocument(fullDoc || docSummary)
    } catch (err) {
      setErrorMessage(err?.message || 'Unable to load invoice for payment.')
    }
  }

  const handleRestoreDocument = async (doc) => {
    if (!canRestore || typeof restoreBillingDocument !== 'function' || restoringId) return
    setRestoringId(doc.id)
    setErrorMessage(null)
    try {
      const restored = await restoreBillingDocument(doc.id)
      if (restored && activeDocument?.id === restored.id) setActiveDocument(restored)
      await loadDocuments()
    } catch (err) {
      setErrorMessage(err?.message || 'Unable to restore cancelled document.')
    } finally {
      setRestoringId(null)
    }
  }

  return (
    <AdminLayout activeTab="invoice-challan">
      <div className="admin-view-wrapper">
        <div className="admin-view-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '20px' }}>
          <div>
            <h1 style={{ margin: '0 0 4px', fontSize: '1.5rem', fontWeight: 800, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>🧾</span>
              <span>Invoice / Challan</span>
            </h1>
            <p style={{ margin: 0, fontSize: '0.88rem', color: '#64748b' }}>
              Unified Invoice &amp; Challan register sharing sequential numbering starting at 7251.
            </p>
          </div>

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={loadDocuments}
              disabled={isLoading}
            >
              🔄 Refresh
            </button>
            {canCreate && (
              <button
                type="button"
                id="billing-create-new-btn"
                className="btn-primary"
                onClick={() => setIsCreateModalOpen(true)}
              >
                ➕ Create New Document
              </button>
            )}
          </div>
        </div>

        {/* Summary Cards */}
        <div className="crm-metrics-grid" style={{ marginBottom: '18px' }}>
          <div className="crm-metric-card">
            <span className="crm-metric-label">Total Documents</span>
            <span className="crm-metric-val">{metrics.total}</span>
            <span className="crm-metric-sub">Shared sequence 7251+</span>
          </div>
          <div className="crm-metric-card highlight-active">
            <span className="crm-metric-label">Invoices</span>
            <span className="crm-metric-val">{metrics.invoices}</span>
            <span className="crm-metric-sub">Tax / Service Invoices</span>
          </div>
          <div className="crm-metric-card highlight-repeat">
            <span className="crm-metric-label">Challans</span>
            <span className="crm-metric-val">{metrics.challans}</span>
            <span className="crm-metric-sub">Delivery / Work Challans</span>
          </div>
          <div className="crm-metric-card highlight-ltv">
            <span className="crm-metric-label">Issued Total</span>
            <span className="crm-metric-val">{formatBillingINR(metrics.issuedValue)}</span>
            <span className="crm-metric-sub">Active issued documents</span>
          </div>
        </div>

        {/* Active Register vs Bin (Cancelled) Tabs */}
        <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={registerTab === 'active' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'}
            onClick={() => setRegisterTab('active')}
            style={{ padding: '7px 14px', fontSize: '0.84rem', fontWeight: 700 }}
          >
            📄 Active Register ({metrics.total})
          </button>
          <button
            type="button"
            className={registerTab === 'bin' ? 'btn-primary btn-sm' : 'btn-outline btn-sm'}
            onClick={() => setRegisterTab('bin')}
            style={{
              padding: '7px 14px',
              fontSize: '0.84rem',
              fontWeight: 700,
              ...(registerTab === 'bin'
                ? { background: '#b91c1c', borderColor: '#b91c1c', color: '#ffffff' }
                : { color: '#991b1b', borderColor: '#fecaca', background: '#fef2f2' })
            }}
          >
            🗑️ Bin / Cancelled ({metrics.binCount})
          </button>
        </div>

        {/* Search & Filters Bar */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '10px',
            alignItems: 'center',
            padding: '12px 14px',
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '10px',
            marginBottom: '16px'
          }}
        >
          <input
            type="text"
            className="admin-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by document no (7251), customer, mobile, or enquiry no..."
            style={{ flex: '1 1 260px', height: '38px' }}
          />
          <select
            className="admin-select"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            style={{ height: '38px' }}
            aria-label="Filter by document type"
          >
            <option value="all">All Types</option>
            <option value="invoice">Invoice</option>
            <option value="challan">Challan</option>
          </select>
          <select
            className="admin-select"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            style={{ height: '38px' }}
            aria-label="Filter by creation source"
          >
            <option value="all">All Sources</option>
            <option value="enquiry">Existing Enquiry</option>
            <option value="direct">Direct</option>
          </select>
          <select
            className="admin-select"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            style={{ height: '38px' }}
            aria-label="Filter by date"
          >
            <option value="all">All Dates</option>
            <option value="today">Today</option>
            <option value="last_7_days">Last 7 Days</option>
            <option value="this_month">This Month</option>
          </select>
        </div>

        {errorMessage && (
          <div style={{ marginBottom: '14px', padding: '12px 14px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#991b1b', fontSize: '0.86rem' }}>
            {errorMessage}
          </div>
        )}

        {/* Register Table */}
        <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', overflowX: 'auto' }}>
          {isLoading ? (
            <div style={{ padding: '32px', textAlign: 'center', color: '#64748b' }}>
              Loading Invoice / Challan register...
            </div>
          ) : filteredDocuments.length === 0 ? (
            <div style={{ padding: '40px 20px', textAlign: 'center', color: '#64748b' }}>
              <strong>{registerTab === 'bin' ? 'No cancelled documents in Bin.' : 'No active documents found.'}</strong>{' '}
              {registerTab === 'active' && canCreate ? 'Click "Create New Document" to issue your first Invoice or Challan.' : ''}
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem', textAlign: 'left' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569', fontSize: '0.72rem', textTransform: 'uppercase' }}>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Doc No.</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Type</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Date</th>
                  <th style={{ padding: '10px 6px' }}>Customer</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Enquiry No.</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>GST</th>
                  <th style={{ padding: '10px 6px', textAlign: 'right', whiteSpace: 'nowrap' }}>Total</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Payment</th>
                  <th style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>Status</th>
                  <th style={{ padding: '10px 6px', textAlign: 'right', position: 'sticky', right: 0, background: '#f8fafc', boxShadow: '-4px 0 6px -4px rgba(15,23,42,0.08)', whiteSpace: 'nowrap' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {(registerTab === 'active'
                  ? groupedActiveDocuments
                  : filteredDocuments.map((doc) => ({ type: 'item', key: doc.id, item: doc }))
                ).map((row) => {
                  if (row.type === 'heading') {
                    return (
                      <tr key={row.key} className="ars-month-group-row">
                        <td colSpan={10}>{row.label}</td>
                      </tr>
                    )
                  }
                  const doc = row.item
                  const isCancelled = String(doc.status || '').toLowerCase().trim() === 'cancelled'
                  const isInvoice = String(doc.document_type || '').toLowerCase().trim() === 'invoice'
                  const showReceived = shouldShowInvoiceReceivedButton(adminUser, doc)
                  const displayNum = getBillingDisplayNumber(doc)
                  const hasShiftedNumber =
                    !isCancelled &&
                    doc.active_document_number &&
                    doc.document_number &&
                    Number(doc.active_document_number) !== Number(doc.document_number)
                  const paySummary =
                    isInvoice || String(doc.document_type || '').toLowerCase().trim() === 'challan'
                      ? computeInvoicePaymentSummary(doc.grand_total, doc.payments, doc.total_received)
                      : null
                  const versionNum = Number(doc.current_version) || 1
                  return (
                    <tr key={doc.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '10px 6px', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}>
                        <div>
                          #{displayNum}
                          {versionNum > 1 && (
                            <span style={{ marginLeft: '5px', fontSize: '0.68rem', fontWeight: 700, padding: '1px 5px', borderRadius: '4px', background: '#e0f2fe', color: '#0369a1' }}>
                              v{versionNum}
                            </span>
                          )}
                        </div>
                        {hasShiftedNumber && (
                          <div style={{ fontSize: '0.66rem', fontWeight: 600, color: '#64748b', marginTop: '1px' }}>
                            Orig. #{doc.document_number}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: '6px',
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            background: isInvoice ? '#dbeafe' : '#fef3c7',
                            color: isInvoice ? '#1e40af' : '#92400e',
                            textTransform: 'uppercase'
                          }}
                        >
                          {doc.document_type}
                        </span>
                      </td>
                      <td style={{ padding: '10px 6px', color: '#475569', whiteSpace: 'nowrap' }}>
                        {formatShortDate(doc.created_at)}
                      </td>
                      <td style={{ padding: '10px 6px', maxWidth: '150px' }}>
                        <div style={{ fontWeight: 600, color: '#0f172a' }}>{doc.customer_name}</div>
                        <div style={{ fontSize: '0.74rem', color: '#64748b' }}>
                          {doc.customer_phone || '—'}
                        </div>
                      </td>
                      <td style={{ padding: '10px 6px', color: '#334155', whiteSpace: 'nowrap' }}>
                        {doc.enquiry_number_snapshot || <span style={{ color: '#94a3b8' }}>Direct</span>}
                      </td>
                      <td style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>
                        {doc.gst_enabled ? (
                          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: '#0369a1' }}>18% GST</span>
                        ) : (
                          <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>No GST</span>
                        )}
                      </td>
                      <td style={{ padding: '10px 6px', textAlign: 'right', fontWeight: 700, color: '#0f172a', whiteSpace: 'nowrap' }}>
                        {formatBillingINR(doc.grand_total)}
                      </td>
                      <td style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>
                        {paySummary && (!isCancelled || paySummary.total_received > 0) ? (
                          <div>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '999px',
                                fontSize: '0.7rem',
                                fontWeight: 700,
                                background:
                                  paySummary.payment_status === 'Paid'
                                    ? '#dcfce7'
                                    : paySummary.payment_status === 'Partially Paid'
                                      ? '#fef3c7'
                                      : '#fee2e2',
                                color:
                                  paySummary.payment_status === 'Paid'
                                    ? '#166534'
                                    : paySummary.payment_status === 'Partially Paid'
                                      ? '#92400e'
                                      : '#991b1b'
                              }}
                            >
                              {paySummary.payment_status}
                            </span>
                            {paySummary.total_received > 0 && (
                              <div style={{ fontSize: '0.7rem', color: '#166534', marginTop: '2px' }}>
                                Rec: {formatBillingINR(paySummary.total_received)}
                              </div>
                            )}
                            {paySummary.remaining_balance > 0 && (
                              <div style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '1px' }}>
                                Bal: {formatBillingINR(paySummary.remaining_balance)}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>—</span>
                        )}
                      </td>
                      <td style={{ padding: '10px 6px', whiteSpace: 'nowrap' }}>
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: '999px',
                            fontSize: '0.7rem',
                            fontWeight: 700,
                            background: isCancelled ? '#fee2e2' : '#dcfce7',
                            color: isCancelled ? '#991b1b' : '#166534',
                            textTransform: 'uppercase'
                          }}
                        >
                          {doc.status}
                        </span>
                        {isCancelled && doc.cancellation_reason && (
                          <div style={{ fontSize: '0.66rem', color: '#991b1b', maxWidth: '130px', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: '2px' }} title={doc.cancellation_reason}>
                            {doc.cancelled_by_name ? `${doc.cancelled_by_name}: ` : ''}{doc.cancellation_reason}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 6px', textAlign: 'right', position: 'sticky', right: 0, background: '#ffffff', boxShadow: '-4px 0 6px -4px rgba(15,23,42,0.08)' }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end', gap: '4px', flexWrap: 'nowrap' }}>
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            onClick={() => handleOpenDocument(doc, false)}
                            style={{ padding: '4px 7px', fontSize: '0.74rem', whiteSpace: 'nowrap' }}
                          >
                            👁️ View
                          </button>
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            onClick={() => handleOpenDocument(doc, true)}
                            style={{ padding: '4px 7px', fontSize: '0.74rem', whiteSpace: 'nowrap' }}
                          >
                            🖨️ Print
                          </button>
                          {showReceived && (
                            <button
                              type="button"
                              className="btn-outline btn-sm billing-register-received-btn"
                              onClick={() => handleOpenPayment(doc)}
                              style={{ padding: '4px 7px', fontSize: '0.74rem', color: '#166534', borderColor: '#86efac', background: '#f0fdf4', fontWeight: 700, whiteSpace: 'nowrap' }}
                            >
                              💰 Received
                            </button>
                          )}
                          {isCancelled && canRestore && (
                            <button
                              type="button"
                              className="btn-outline btn-sm billing-register-restore-btn"
                              disabled={restoringId === doc.id}
                              onClick={() => handleRestoreDocument(doc)}
                              style={{ padding: '4px 7px', fontSize: '0.74rem', color: '#1d4ed8', borderColor: '#93c5fd', background: '#eff6ff', fontWeight: 700, whiteSpace: 'nowrap' }}
                            >
                              {restoringId === doc.id ? 'Restoring...' : '♻️ Restore'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        <CreateInvoiceChallanModal
          isOpen={isCreateModalOpen}
          onClose={() => setIsCreateModalOpen(false)}
          onCreated={(created) => {
            loadDocuments()
            if (created) {
              setActiveDocument(created)
              setIsPrintModalOpen(true)
            }
          }}
        />

        <InvoiceChallanPrintModal
          documentRecord={activeDocument}
          isOpen={isPrintModalOpen}
          onClose={() => setIsPrintModalOpen(false)}
          onCancelled={(updated) => {
            if (updated) setActiveDocument(updated)
            loadDocuments()
          }}
          onUpdated={(updated) => {
            if (updated) setActiveDocument(updated)
            loadDocuments()
          }}
          onRestored={(updated) => {
            if (updated) setActiveDocument(updated)
            loadDocuments()
          }}
        />

        <ReceiveInvoicePaymentModal
          documentRecord={paymentDocument}
          isOpen={Boolean(paymentDocument)}
          onClose={() => setPaymentDocument(null)}
          onRecorded={(updated) => {
            if (updated?.id) {
              setDocuments((prev) => prev.map((d) => (d.id === updated.id ? { ...d, ...updated } : d)))
              if (activeDocument?.id === updated.id) setActiveDocument(updated)
            }
            loadDocuments()
          }}
        />
      </div>
    </AdminLayout>
  )
}
