import { useState, useEffect, useMemo, useCallback } from 'react'
import AdminLayout from '../../components/admin/AdminLayout'
import { useAdminAuth } from '../../context/adminAuthContext'
import { useAdminData } from '../../context/adminDataContext'
import CreateInvoiceChallanModal from '../../components/admin/CreateInvoiceChallanModal'
import InvoiceChallanPrintModal from '../../components/admin/InvoiceChallanPrintModal'
import {
  canViewBillingDocuments,
  canCreateBillingDocuments,
  canCancelBillingDocuments,
  filterBillingDocuments,
  formatBillingINR
} from '../../utils/invoiceChallanHelper'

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

export default function AdminInvoiceChallanPage() {
  const { adminUser } = useAdminAuth()
  const {
    fetchBillingDocuments,
    fetchBillingDocumentById,
    recordBillingDocumentPrint
  } = useAdminData()

  const canView = canViewBillingDocuments(adminUser)
  const canCreate = canCreateBillingDocuments(adminUser)
  const canCancel = canCancelBillingDocuments(adminUser)

  const [documents, setDocuments] = useState([])
  const [isLoading, setIsLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [dateFilter, setDateFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')

  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [activeDocument, setActiveDocument] = useState(null)
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false)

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

  const filteredDocuments = useMemo(() => {
    return filterBillingDocuments(documents, {
      searchQuery,
      documentType: typeFilter,
      sourceType: sourceFilter,
      status: statusFilter,
      dateFilter
    })
  }, [documents, searchQuery, typeFilter, sourceFilter, statusFilter, dateFilter])

  const metrics = useMemo(() => {
    const total = documents.length
    const invoices = documents.filter((d) => d.document_type === 'invoice').length
    const challans = documents.filter((d) => d.document_type === 'challan').length
    const issuedValue = documents
      .filter((d) => d.status === 'issued')
      .reduce((acc, d) => acc + (Number(d.grand_total) || 0), 0)
    return { total, invoices, challans, issuedValue }
  }, [documents])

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
          <select
            className="admin-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ height: '38px' }}
            aria-label="Filter by status"
          >
            <option value="all">All Statuses</option>
            <option value="issued">Issued</option>
            <option value="cancelled">Cancelled</option>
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
              <strong>No documents found.</strong>{' '}
              {canCreate ? 'Click "Create New Document" to issue your first Invoice or Challan.' : ''}
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.86rem', textAlign: 'left' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569', fontSize: '0.76rem', textTransform: 'uppercase' }}>
                  <th style={{ padding: '12px 14px' }}>Doc No.</th>
                  <th style={{ padding: '12px 14px' }}>Type</th>
                  <th style={{ padding: '12px 14px' }}>Date</th>
                  <th style={{ padding: '12px 14px' }}>Customer</th>
                  <th style={{ padding: '12px 14px' }}>Enquiry No.</th>
                  <th style={{ padding: '12px 14px' }}>GST</th>
                  <th style={{ padding: '12px 14px', textAlign: 'right' }}>Total</th>
                  <th style={{ padding: '12px 14px' }}>Status</th>
                  <th style={{ padding: '12px 14px', textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDocuments.map((doc) => {
                  const isCancelled = doc.status === 'cancelled'
                  return (
                    <tr key={doc.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '12px 14px', fontWeight: 800, color: '#0f172a' }}>
                        #{doc.document_number}
                      </td>
                      <td style={{ padding: '12px 14px' }}>
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: '6px',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            background: doc.document_type === 'invoice' ? '#dbeafe' : '#fef3c7',
                            color: doc.document_type === 'invoice' ? '#1e40af' : '#92400e',
                            textTransform: 'uppercase'
                          }}
                        >
                          {doc.document_type}
                        </span>
                      </td>
                      <td style={{ padding: '12px 14px', color: '#475569', whiteSpace: 'nowrap' }}>
                        {formatShortDate(doc.created_at)}
                      </td>
                      <td style={{ padding: '12px 14px' }}>
                        <div style={{ fontWeight: 600, color: '#0f172a' }}>{doc.customer_name}</div>
                        <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
                          {doc.customer_phone || '—'}
                        </div>
                      </td>
                      <td style={{ padding: '12px 14px', color: '#334155' }}>
                        {doc.enquiry_number_snapshot || <span style={{ color: '#94a3b8' }}>Direct</span>}
                      </td>
                      <td style={{ padding: '12px 14px' }}>
                        {doc.gst_enabled ? (
                          <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#0369a1' }}>18% GST</span>
                        ) : (
                          <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>No GST</span>
                        )}
                      </td>
                      <td style={{ padding: '12px 14px', textAlign: 'right', fontWeight: 700, color: '#0f172a' }}>
                        {formatBillingINR(doc.grand_total)}
                      </td>
                      <td style={{ padding: '12px 14px' }}>
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '0.72rem',
                            fontWeight: 700,
                            background: isCancelled ? '#fee2e2' : '#dcfce7',
                            color: isCancelled ? '#991b1b' : '#166534',
                            textTransform: 'uppercase'
                          }}
                        >
                          {doc.status}
                        </span>
                      </td>
                      <td style={{ padding: '12px 14px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="btn-outline btn-sm"
                          onClick={() => handleOpenDocument(doc, false)}
                          style={{ padding: '4px 8px', fontSize: '0.76rem', marginRight: '4px' }}
                        >
                          👁️ View
                        </button>
                        <button
                          type="button"
                          className="btn-outline btn-sm"
                          onClick={() => handleOpenDocument(doc, true)}
                          style={{ padding: '4px 8px', fontSize: '0.76rem', marginRight: canCancel && !isCancelled ? '4px' : 0 }}
                        >
                          🖨️ Print
                        </button>
                        {canCancel && !isCancelled && (
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            onClick={() => handleOpenDocument(doc, false)}
                            style={{ padding: '4px 8px', fontSize: '0.76rem', color: '#b91c1c', borderColor: '#fecaca' }}
                          >
                            🚫 Cancel
                          </button>
                        )}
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
        />
      </div>
    </AdminLayout>
  )
}
