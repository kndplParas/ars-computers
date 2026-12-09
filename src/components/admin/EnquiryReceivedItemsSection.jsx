import { useState, useEffect, useCallback, useRef } from 'react'
import { useAdminData } from '../../context/adminDataContext'
import { useAdminAuth } from '../../context/adminAuthContext'
import {
  RECEIVED_ITEM_CONDITIONS,
  createEmptyReceivedItemRow,
  validateReceivedItemRows,
  validateSingleReceivedItem,
  canViewEnquiryReceivedItems,
  canEditEnquiryReceivedItems,
  generateReceivedItemsClientToken
} from '../../utils/enquiryReceivedItemsHelper'
import ReceivedItemNameSelector from '../common/ReceivedItemNameSelector'

function formatIstDateTime(isoString) {
  if (!isoString) return '—'
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  })
}

function getConditionStyle(condition) {
  if (condition === 'Working') {
    return { bg: '#dcfce7', color: '#166534', border: '#86efac' }
  }
  if (condition === 'Damaged') {
    return { bg: '#fee2e2', color: '#991b1b', border: '#fca5a5' }
  }
  return { bg: '#fef3c7', color: '#92400e', border: '#fcd34d' }
}

export default function EnquiryReceivedItemsSection({ enquiry, onItemsMutated, onNotify }) {
  const { adminUser } = useAdminAuth()
  const {
    fetchEnquiryReceivedItems,
    recordEnquiryReceivedItems,
    correctEnquiryReceivedItem
  } = useAdminData()

  const canView = canViewEnquiryReceivedItems(adminUser, enquiry)
  const canEdit = canEditEnquiryReceivedItems(adminUser, enquiry)

  const [state, setState] = useState({
    enquiry_id: enquiry?.id || null,
    has_record: false,
    active_items: [],
    history: []
  })
  const [isLoading, setIsLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)

  // Add-items inline form state
  const [isAdding, setIsAdding] = useState(false)
  const [draftRows, setDraftRows] = useState([createEmptyReceivedItemRow()])
  const [draftErrors, setDraftErrors] = useState([])
  const [isSavingAdd, setIsSavingAdd] = useState(false)
  const addClientTokenRef = useRef(generateReceivedItemsClientToken())

  // Correct-item inline form state
  const [correctingItem, setCorrectingItem] = useState(null)
  const [correctionAction, setCorrectionAction] = useState('CORRECTED')
  const [correctionForm, setCorrectionForm] = useState({
    item_name: '',
    quantity: 1,
    condition: 'Working',
    serial_or_identifier: '',
    remarks: '',
    reason: ''
  })
  const [correctionErrors, setCorrectionErrors] = useState({})
  const [isSavingCorrection, setIsSavingCorrection] = useState(false)
  const correctClientTokenRef = useRef(generateReceivedItemsClientToken())

  // Audit history toggle
  const [showHistory, setShowHistory] = useState(false)

  const loadItems = useCallback(async () => {
    if (!enquiry?.id || !canView || typeof fetchEnquiryReceivedItems !== 'function') return
    setIsLoading(true)
    setLoadError(null)
    try {
      const res = await fetchEnquiryReceivedItems(enquiry.id)
      setState(res)
    } catch (err) {
      setLoadError(err?.message || 'Failed to load received items.')
    } finally {
      setIsLoading(false)
    }
  }, [enquiry?.id, canView, fetchEnquiryReceivedItems])

  useEffect(() => {
    setIsAdding(false)
    setCorrectingItem(null)
    setShowHistory(false)
    setDraftRows([createEmptyReceivedItemRow()])
    setDraftErrors([])
    addClientTokenRef.current = generateReceivedItemsClientToken()
    correctClientTokenRef.current = generateReceivedItemsClientToken()
    loadItems()
  }, [enquiry?.id, loadItems])

  if (!enquiry || !canView) return null

  const handleOpenAdd = () => {
    setCorrectingItem(null)
    setDraftRows([createEmptyReceivedItemRow()])
    setDraftErrors([])
    addClientTokenRef.current = generateReceivedItemsClientToken()
    setIsAdding(true)
  }

  const handleSaveNewItems = async () => {
    if (isSavingAdd) return
    const validation = validateReceivedItemRows(draftRows)
    if (!validation.valid || validation.normalizedItems.length === 0) {
      setDraftErrors(validation.rowErrors || [])
      if (onNotify) onNotify(validation.formError || 'Please check the item fields.', 'error')
      return
    }

    setIsSavingAdd(true)
    try {
      const res = await recordEnquiryReceivedItems({
        enquiryId: enquiry.id,
        items: validation.normalizedItems,
        clientToken: addClientTokenRef.current
      })
      setState(res)
      setIsAdding(false)
      setDraftRows([createEmptyReceivedItemRow()])
      setDraftErrors([])
      addClientTokenRef.current = generateReceivedItemsClientToken()
      if (onNotify) onNotify('Received items recorded successfully.')
      if (typeof onItemsMutated === 'function') await onItemsMutated()
    } catch (err) {
      if (onNotify) onNotify(err?.message || 'Failed to record received items.', 'error')
    } finally {
      setIsSavingAdd(false)
    }
  }

  const handleStartCorrection = (item, action = 'CORRECTED') => {
    setIsAdding(false)
    setCorrectingItem(item)
    setCorrectionAction(action)
    setCorrectionForm({
      item_name: item.item_name || '',
      quantity: item.quantity || 1,
      condition: item.condition || 'Working',
      serial_or_identifier: item.serial_or_identifier || '',
      remarks: item.remarks || '',
      reason: ''
    })
    setCorrectionErrors({})
    correctClientTokenRef.current = generateReceivedItemsClientToken()
  }

  const handleSaveCorrection = async () => {
    if (!correctingItem || isSavingCorrection) return

    if (correctionAction === 'CORRECTED') {
      const check = validateSingleReceivedItem(correctionForm)
      if (!check.valid) {
        setCorrectionErrors(check.errors)
        return
      }
    }

    setIsSavingCorrection(true)
    try {
      const res = await correctEnquiryReceivedItem({
        enquiryId: enquiry.id,
        targetItemId: correctingItem.id,
        action: correctionAction,
        item_name: correctionAction === 'REMOVED' ? null : String(correctionForm.item_name).trim(),
        quantity: correctionAction === 'REMOVED' ? null : Number(correctionForm.quantity),
        condition: correctionAction === 'REMOVED' ? null : correctionForm.condition,
        serial_or_identifier:
          correctionAction === 'REMOVED' ? null : String(correctionForm.serial_or_identifier || '').trim(),
        remarks: correctionAction === 'REMOVED' ? null : String(correctionForm.remarks || '').trim(),
        reason: String(correctionForm.reason || '').trim() || null,
        clientToken: correctClientTokenRef.current
      })
      setState(res)
      setCorrectingItem(null)
      correctClientTokenRef.current = generateReceivedItemsClientToken()
      if (onNotify) {
        onNotify(
          correctionAction === 'REMOVED'
            ? 'Received item marked removed (audit trail preserved).'
            : 'Received item updated (audit history preserved).'
        )
      }
      if (typeof onItemsMutated === 'function') await onItemsMutated()
    } catch (err) {
      if (onNotify) onNotify(err?.message || 'Failed to update received item.', 'error')
    } finally {
      setIsSavingCorrection(false)
    }
  }

  return (
    <div
      className="enquiry-received-items-section"
      style={{
        marginTop: '16px',
        padding: '16px',
        background: '#ffffff',
        border: '1px solid #cbd5e1',
        borderRadius: '10px'
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '10px',
          marginBottom: '12px'
        }}
      >
        <div>
          <h4 style={{ margin: '0 0 3px 0', fontSize: '0.96rem', fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span>📥 Items Received from Customer</span>
            <span
              style={{
                fontSize: '0.7rem',
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: '999px',
                background: '#e0f2fe',
                color: '#0369a1',
                border: '1px solid #bae6fd'
              }}
            >
              Intake Custody Evidence (Not Returned/Delivered)
            </span>
          </h4>
          <p style={{ margin: 0, fontSize: '0.78rem', color: '#64748b' }}>
            Append-only register of physical devices and accessories handed over by the customer.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {state.history.length > 0 && (
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setShowHistory((prev) => !prev)}
              style={{ fontSize: '0.78rem', padding: '5px 10px' }}
            >
              📜 {showHistory ? 'Hide' : 'Audit History'} ({state.history.length})
            </button>
          )}
          {canEdit && !isAdding && (
            <button
              type="button"
              id="enquiry-details-add-received-items-btn"
              className="btn-primary btn-sm"
              onClick={handleOpenAdd}
              style={{ fontSize: '0.78rem', padding: '5px 11px' }}
            >
              ➕ Add Item
            </button>
          )}
        </div>
      </div>

      {isLoading ? (
        <div style={{ padding: '14px', fontSize: '0.84rem', color: '#64748b' }}>
          Loading received items register...
        </div>
      ) : loadError ? (
        <div style={{ padding: '12px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', color: '#991b1b', fontSize: '0.82rem' }}>
          {loadError}
        </div>
      ) : !state.has_record ? (
        <div
          data-testid="enquiry-details-received-items-not-recorded"
          style={{
            padding: '14px 16px',
            background: '#fffbeb',
            border: '1px dashed #fcd34d',
            borderRadius: '8px',
            color: '#92400e',
            fontSize: '0.84rem'
          }}
        >
          <strong>No items recorded for this enquiry yet.</strong> Do not assume that no accessories were received — eligible staff can use <strong>+ Add Item</strong> above to record items against this enquiry.
        </div>
      ) : state.active_items.length === 0 ? (
        <div
          style={{
            padding: '12px 14px',
            background: '#f8fafc',
            border: '1px dashed #cbd5e1',
            borderRadius: '8px',
            color: '#475569',
            fontSize: '0.83rem'
          }}
        >
          No active received items remain (all prior entries were marked removed — inspect Audit History for details).
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.83rem' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', color: '#475569' }}>
                <th style={{ padding: '8px 10px' }}>Item Name</th>
                <th style={{ padding: '8px 10px' }}>Qty</th>
                <th style={{ padding: '8px 10px' }}>Condition</th>
                <th style={{ padding: '8px 10px' }}>Serial / ID</th>
                <th style={{ padding: '8px 10px' }}>Remarks</th>
                <th style={{ padding: '8px 10px' }}>Recorded By &amp; Time</th>
                {canEdit && <th style={{ padding: '8px 10px', textAlign: 'right' }}>Actions</th>}
              </tr>
            </thead>
            <tbody>
              {state.active_items.map((item) => {
                const condStyle = getConditionStyle(item.condition)
                return (
                  <tr key={item.id} style={{ borderBottom: '1px solid #f1f5f9', verticalAlign: 'top' }}>
                    <td style={{ padding: '9px 10px', fontWeight: 600, color: '#0f172a' }}>
                      {item.item_name}
                      {item.recorded_source === 'public_form' && (
                        <span style={{ display: 'inline-block', marginLeft: '6px', fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: '#e0f2fe', color: '#0369a1' }}>
                          Public Form
                        </span>
                      )}
                      {item.action_type === 'CORRECTED' && (
                        <span style={{ display: 'inline-block', marginLeft: '6px', fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', background: '#ede9fe', color: '#5b21b6' }}>
                          Corrected
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '9px 10px', fontWeight: 600 }}>{item.quantity}</td>
                    <td style={{ padding: '9px 10px' }}>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '0.73rem',
                          fontWeight: 700,
                          background: condStyle.bg,
                          color: condStyle.color,
                          border: `1px solid ${condStyle.border}`,
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {item.condition}
                      </span>
                    </td>
                    <td style={{ padding: '9px 10px', color: '#334155' }}>
                      {item.serial_or_identifier || <span style={{ color: '#94a3b8' }}>—</span>}
                    </td>
                    <td style={{ padding: '9px 10px', color: '#334155' }}>
                      {item.remarks || <span style={{ color: '#94a3b8' }}>—</span>}
                    </td>
                    <td style={{ padding: '9px 10px', fontSize: '0.76rem', color: '#475569' }}>
                      <div style={{ fontWeight: 600, color: '#1e293b' }}>
                        {item.recorded_by_name} ({item.recorded_by_role})
                      </div>
                      <div>{formatIstDateTime(item.recorded_at)}</div>
                    </td>
                    {canEdit && (
                      <td style={{ padding: '9px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <button
                          type="button"
                          className="btn-outline btn-sm"
                          onClick={() => handleStartCorrection(item, 'CORRECTED')}
                          style={{ padding: '3px 8px', fontSize: '0.74rem', marginRight: '4px' }}
                        >
                          ✏️ Edit
                        </button>
                        <button
                          type="button"
                          className="btn-outline btn-sm"
                          onClick={() => handleStartCorrection(item, 'REMOVED')}
                          style={{ padding: '3px 8px', fontSize: '0.74rem', color: '#b91c1c', borderColor: '#fecaca' }}
                        >
                          ✕ Remove
                        </button>
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Inline Add Received Items Form */}
      {isAdding && canEdit && (
        <div
          style={{
            marginTop: '14px',
            padding: '14px',
            background: '#f8fafc',
            border: '1px solid #93c5fd',
            borderRadius: '8px'
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
            <strong style={{ fontSize: '0.86rem', color: '#0f172a' }}>Add Received Items</strong>
            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setDraftRows((prev) => [...prev, createEmptyReceivedItemRow()])}
              disabled={isSavingAdd || draftRows.length >= 50}
              style={{ fontSize: '0.76rem', padding: '4px 10px' }}
            >
              ➕ Add Row
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {draftRows.map((row, idx) => {
              const rowErr = draftErrors[idx] || {}
              return (
                <div
                  key={row.localId}
                  style={{
                    padding: '10px',
                    background: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                    gap: '8px',
                    alignItems: 'start'
                  }}
                >
                  <div>
                    <ReceivedItemNameSelector
                      id={`enquiry-details-add-item-name-${idx}`}
                      value={row.item_name}
                      onChange={(nextVal) =>
                        setDraftRows((prev) =>
                          prev.map((r) => (r.localId === row.localId ? { ...r, item_name: nextVal } : r))
                        )
                      }
                      disabled={isSavingAdd}
                      hasError={Boolean(rowErr.item_name)}
                    />
                    {rowErr.item_name && <span style={{ color: '#ef4444', fontSize: '0.7rem' }}>{rowErr.item_name}</span>}
                  </div>
                  <div>
                    <input
                      type="number"
                      min="1"
                      max="1000"
                      step="1"
                      className="admin-input"
                      placeholder="Qty *"
                      value={row.quantity}
                      onChange={(e) =>
                        setDraftRows((prev) =>
                          prev.map((r) =>
                            r.localId === row.localId
                              ? { ...r, quantity: e.target.value === '' ? '' : Number(e.target.value) }
                              : r
                          )
                        )
                      }
                      style={{ width: '100%', height: '34px', fontSize: '0.82rem', borderColor: rowErr.quantity ? '#ef4444' : undefined }}
                    />
                    {rowErr.quantity && <span style={{ color: '#ef4444', fontSize: '0.7rem' }}>{rowErr.quantity}</span>}
                  </div>
                  <div>
                    <select
                      className="admin-select"
                      value={row.condition}
                      onChange={(e) =>
                        setDraftRows((prev) =>
                          prev.map((r) => (r.localId === row.localId ? { ...r, condition: e.target.value } : r))
                        )
                      }
                      style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                    >
                      {RECEIVED_ITEM_CONDITIONS.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <input
                      type="text"
                      className="admin-input"
                      placeholder="Serial / ID (optional)"
                      value={row.serial_or_identifier}
                      onChange={(e) =>
                        setDraftRows((prev) =>
                          prev.map((r) =>
                            r.localId === row.localId ? { ...r, serial_or_identifier: e.target.value } : r
                          )
                        )
                      }
                      style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="text"
                      className="admin-input"
                      placeholder="Remarks (optional)"
                      value={row.remarks}
                      onChange={(e) =>
                        setDraftRows((prev) =>
                          prev.map((r) => (r.localId === row.localId ? { ...r, remarks: e.target.value } : r))
                        )
                      }
                      style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                    />
                    {draftRows.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setDraftRows((prev) => prev.filter((r) => r.localId !== row.localId))}
                        style={{
                          background: '#fee2e2',
                          border: '1px solid #fecaca',
                          borderRadius: '6px',
                          color: '#991b1b',
                          padding: '0 8px',
                          cursor: 'pointer',
                          fontWeight: 700
                        }}
                        title="Remove row"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
            <button
              type="button"
              className="btn-outline btn-sm"
              disabled={isSavingAdd}
              onClick={() => setIsAdding(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={isSavingAdd}
              onClick={handleSaveNewItems}
            >
              {isSavingAdd ? 'Saving...' : '✓ Save Received Items'}
            </button>
          </div>
        </div>
      )}

      {/* Inline Correction / Removal Form */}
      {correctingItem && canEdit && (
        <div
          style={{
            marginTop: '14px',
            padding: '14px',
            background: correctionAction === 'REMOVED' ? '#fef2f2' : '#f5f3ff',
            border: `1px solid ${correctionAction === 'REMOVED' ? '#fecaca' : '#ddd6fe'}`,
            borderRadius: '8px'
          }}
        >
          <strong style={{ display: 'block', fontSize: '0.86rem', color: '#0f172a', marginBottom: '8px' }}>
            {correctionAction === 'REMOVED'
              ? `Mark "${correctingItem.item_name}" as Removed (Audit History Preserved)`
              : `Correct Received Item: "${correctingItem.item_name}"`}
          </strong>

          {correctionAction === 'CORRECTED' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px', marginBottom: '8px' }}>
              <div>
                <ReceivedItemNameSelector
                  id="enquiry-details-correct-item-name"
                  value={correctionForm.item_name}
                  onChange={(nextVal) => setCorrectionForm((p) => ({ ...p, item_name: nextVal }))}
                  disabled={isSavingCorrection}
                  hasError={Boolean(correctionErrors.item_name)}
                />
                {correctionErrors.item_name && <span style={{ color: '#ef4444', fontSize: '0.7rem' }}>{correctionErrors.item_name}</span>}
              </div>
              <div>
                <input
                  type="number"
                  min="1"
                  max="1000"
                  step="1"
                  className="admin-input"
                  value={correctionForm.quantity}
                  onChange={(e) =>
                    setCorrectionForm((p) => ({ ...p, quantity: e.target.value === '' ? '' : Number(e.target.value) }))
                  }
                  placeholder="Qty *"
                  style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                />
                {correctionErrors.quantity && <span style={{ color: '#ef4444', fontSize: '0.7rem' }}>{correctionErrors.quantity}</span>}
              </div>
              <div>
                <select
                  className="admin-select"
                  value={correctionForm.condition}
                  onChange={(e) => setCorrectionForm((p) => ({ ...p, condition: e.target.value }))}
                  style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                >
                  {RECEIVED_ITEM_CONDITIONS.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <input
                  type="text"
                  className="admin-input"
                  value={correctionForm.serial_or_identifier}
                  onChange={(e) => setCorrectionForm((p) => ({ ...p, serial_or_identifier: e.target.value }))}
                  placeholder="Serial / ID"
                  style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                />
              </div>
              <div>
                <input
                  type="text"
                  className="admin-input"
                  value={correctionForm.remarks}
                  onChange={(e) => setCorrectionForm((p) => ({ ...p, remarks: e.target.value }))}
                  placeholder="Remarks"
                  style={{ width: '100%', height: '34px', fontSize: '0.82rem' }}
                />
              </div>
            </div>
          )}

          <input
            type="text"
            className="admin-input"
            value={correctionForm.reason}
            onChange={(e) => setCorrectionForm((p) => ({ ...p, reason: e.target.value }))}
            placeholder="Reason for correction / removal (recommended for audit trail)"
            style={{ width: '100%', height: '34px', fontSize: '0.82rem', marginBottom: '10px' }}
          />

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button
              type="button"
              className="btn-outline btn-sm"
              disabled={isSavingCorrection}
              onClick={() => setCorrectingItem(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={isSavingCorrection}
              onClick={handleSaveCorrection}
            >
              {isSavingCorrection
                ? 'Saving...'
                : correctionAction === 'REMOVED'
                  ? 'Confirm Removal'
                  : '✓ Save Correction'}
            </button>
          </div>
        </div>
      )}

      {/* Append-Only Audit History */}
      {showHistory && state.history.length > 0 && (
        <div
          style={{
            marginTop: '14px',
            padding: '12px',
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '8px'
          }}
        >
          <strong style={{ display: 'block', fontSize: '0.82rem', color: '#334155', marginBottom: '8px' }}>
            📜 Append-Only Receipt Audit History
          </strong>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.78rem' }}>
            {state.history.map((h) => (
              <div
                key={h.id}
                style={{
                  padding: '6px 10px',
                  background: '#ffffff',
                  border: '1px solid #e2e8f0',
                  borderRadius: '6px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '6px'
                }}
              >
                <div>
                  <span style={{ fontWeight: 700, color: '#0f172a' }}>#{h.sequence_no} [{h.action_type}]</span>{' '}
                  {h.quantity}x <strong>{h.item_name}</strong> ({h.condition})
                  {h.serial_or_identifier ? ` • S/N: ${h.serial_or_identifier}` : ''}
                  {h.remarks ? ` • ${h.remarks}` : ''}
                  {h.correction_reason ? ` • Reason: ${h.correction_reason}` : ''}
                </div>
                <div style={{ color: '#64748b' }}>
                  {h.recorded_by_name} ({h.recorded_by_role}) • {formatIstDateTime(h.recorded_at)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
