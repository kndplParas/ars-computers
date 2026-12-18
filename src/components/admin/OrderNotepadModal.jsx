import { useEffect, useMemo, useRef, useState } from 'react'
import { formatDateTimeParts } from '../../utils/excelReportGenerator.js'
import {
  focusFirstInvalidField,
  getFieldAccessibilityProps
} from '../../utils/formValidation'

function getIstDateKey(isoString) {
  return formatDateTimeParts(isoString).date
}

function getIstTodayKey() {
  return getIstDateKey(new Date().toISOString())
}

function formatDateHeading(yyyyMmDd) {
  if (!yyyyMmDd || yyyyMmDd === '—') return 'Unknown date'
  const [y, m, d] = yyyyMmDd.split('-').map(Number)
  if (!y || !m || !d) return yyyyMmDd
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  }).format(dt)
}

/**
 * ARS Computers — Order-wise Date-wise Notepad
 * - Chronological timeline grouped by IST date (oldest day first, newest day last).
 * - Each save creates a NEW immutable addition with server timestamp; prior additions are never overwritten/deleted.
 * - Same-day saves appear as additional timestamped entries under the same date section.
 * - Separate from payment follow-ups/promises/activities.
 */
export default function OrderNotepadModal({ order, entries, onClose, onSave, canWrite = true, historyError = null }) {
  const [noteText, setNoteText] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [message, setMessage] = useState(null)
  const tokenRef = useRef(null)
  const listEndRef = useRef(null)
  const isLoadingHistory = entries == null

  const sortedEntries = useMemo(() => {
    if (!Array.isArray(entries)) return []
    return [...entries].sort((a, b) => {
      const seqA = Number(a.sequence_no) || 0
      const seqB = Number(b.sequence_no) || 0
      if (seqA !== seqB) return seqA - seqB
      return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
    })
  }, [entries])

  const groupedDays = useMemo(() => {
    const groups = []
    const byDate = new Map()
    for (const entry of sortedEntries) {
      const dateKey = getIstDateKey(entry.created_at)
      if (!byDate.has(dateKey)) {
        const group = { dateKey, entries: [] }
        byDate.set(dateKey, group)
        groups.push(group)
      }
      byDate.get(dateKey).entries.push(entry)
    }
    return groups
  }, [sortedEntries])

  const entryCount = sortedEntries.length
  const todayKey = getIstTodayKey()

  useEffect(() => {
    if (listEndRef.current?.scrollIntoView) {
      listEndRef.current.scrollIntoView({ block: 'end' })
    }
  }, [entryCount])

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !isSaving) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isSaving, onClose])

  const handleTextChange = (event) => {
    setNoteText(event.target.value)
    tokenRef.current = null
    if (message?.type === 'error') setMessage(null)
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (isSaving || !canWrite) return
    const formEl = event.currentTarget
    if (noteText.trim().length === 0) {
      const errText = 'Please enter a note before saving.'
      setMessage({ type: 'error', text: errText })
      focusFirstInvalidField(formEl, { noteText: errText })
      return
    }

    if (!tokenRef.current && typeof crypto !== 'undefined' && crypto.randomUUID) {
      tokenRef.current = crypto.randomUUID()
    }

    setIsSaving(true)
    setMessage(null)
    try {
      await onSave(noteText, tokenRef.current)
      tokenRef.current = null
      setNoteText('')
      setMessage({ type: 'success', text: 'Note saved. It has been added to the timeline and cannot be overwritten or deleted.' })
    } catch (err) {
      setMessage({
        type: 'error',
        text: err?.message || 'Failed to save note. Please try again.'
      })
      focusFirstInvalidField(formEl, {})
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <div
      className="admin-modal-backdrop"
      onClick={() => !isSaving && onClose()}
      role="dialog"
      aria-modal="true"
      aria-labelledby="order-notepad-title"
      style={{ zIndex: 1230 }}
    >
      <div
        className="admin-modal-dialog"
        onClick={(event) => event.stopPropagation()}
        style={{
          maxWidth: '680px',
          width: 'min(680px, calc(100vw - 24px))',
          maxHeight: 'min(90vh, calc(100dvh - 24px))',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
      >
        <div className="admin-modal-header" style={{ flexShrink: 0 }}>
          <div>
            <h3 id="order-notepad-title" className="admin-modal-title" style={{ margin: 0 }}>
              📝 Order Notepad — {order?.order_number || order?.id || 'Order'}
            </h3>
            <span style={{ fontSize: '11.5px', color: '#64748b', display: 'block', marginTop: '3px' }}>
              Date-wise timeline • IST timestamps • Saved additions are permanent
            </span>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} disabled={isSaving} aria-label="Close order notepad">✕</button>
        </div>

        <div className="admin-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px 20px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '13px', color: '#0f172a' }}>Note Timeline ({entryCount} {entryCount === 1 ? 'entry' : 'entries'})</strong>
            <span style={{ fontSize: '11px', color: '#64748b' }}>Previous entries are never overwritten or deleted.</span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {isLoadingHistory ? (
              <div style={{ background: '#f8fafc', padding: '14px', borderRadius: '8px', fontSize: '13px', color: '#64748b', fontStyle: 'italic', border: '1px solid #e2e8f0' }}>Loading note history…</div>
            ) : historyError ? (
              <div role="alert" style={{ background: '#fef2f2', padding: '12px 14px', borderRadius: '8px', fontSize: '12.5px', color: '#991b1b', border: '1px solid #fecaca' }}>
                <strong>Could not load note history.</strong>
                <div style={{ marginTop: '4px', lineHeight: 1.45 }}>{historyError}</div>
              </div>
            ) : entryCount === 0 ? (
              <div style={{ background: '#f8fafc', padding: '18px 14px', borderRadius: '8px', border: '1px dashed #cbd5e1', textAlign: 'center' }}>
                <div style={{ fontSize: '22px', marginBottom: '6px' }}>🗒️</div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: '#334155' }}>No notes for this order yet</div>
                <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Add the first note below. It will be saved with server date/time (IST).</div>
              </div>
            ) : (
              groupedDays.map((group) => {
                const isToday = group.dateKey === todayKey
                return (
                  <section key={group.dateKey} aria-label={`Notes for ${group.dateKey}`} style={{ border: '1px solid #e2e8f0', borderRadius: '8px', overflow: 'hidden', background: '#fff' }}>
                    <div style={{ padding: '8px 12px', background: isToday ? '#eff6ff' : '#f8fafc', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <div style={{ fontSize: '12.5px', fontWeight: 700, color: isToday ? '#1d4ed8' : '#334155' }}>
                        📅 {formatDateHeading(group.dateKey)} {isToday ? <span style={{ fontSize: '11px', fontWeight: 700, color: '#2563eb' }}>(Today, IST)</span> : null}
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748b' }}>{group.entries.length} {group.entries.length === 1 ? 'addition' : 'additions'}</div>
                    </div>
                    <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {group.entries.map((entry, index) => {
                        const ts = formatDateTimeParts(entry.created_at)
                        return (
                          <div key={entry.id || `${entry.sequence_no}-${index}`} style={{ border: '1px solid #e2e8f0', borderRadius: '6px', padding: '10px 12px', background: '#ffffff' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                              <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 7px', borderRadius: '4px', background: '#eef2ff', color: '#3730a3' }}>
                                Addition #{entry.sequence_no || index + 1}
                              </span>
                              <span style={{ fontSize: '11px', color: '#64748b' }}>
                                {ts.time} IST • <strong>{entry.created_by_name || 'Staff'}</strong>
                                {entry.created_by_employee_code ? ` (${entry.created_by_employee_code})` : ''}
                                {entry.created_by_role ? ` [${entry.created_by_role}]` : ''}
                              </span>
                            </div>
                            <div style={{ color: '#1e293b', lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12.5px' }}>{entry.note_text}</div>
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )
              })
            )}
            <div ref={listEndRef} />
          </div>

          {message && (
            <div role="status" style={{ padding: '9px 12px', borderRadius: '6px', fontSize: '12.5px', fontWeight: 600, background: message.type === 'success' ? '#dcfce7' : '#fee2e2', color: message.type === 'success' ? '#166534' : '#991b1b', border: message.type === 'success' ? '1px solid #bbf7d0' : '1px solid #fecaca' }}>
              {message.type === 'success' ? '✓ ' : '⚠ '}{message.text}
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '8px', borderTop: '1px solid #e2e8f0', paddingTop: '14px' }}>
            <label htmlFor="order-notepad-text" style={{ fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>
              Add note for {formatDateHeading(todayKey)} (IST)
            </label>
            <div style={{ fontSize: '11.5px', color: '#64748b', marginTop: '-2px' }}>
              Saving adds a new timestamped entry. If today already has notes, this will appear below them in the same date section. Previous notes remain unchanged.
            </div>
            <textarea
              id="order-notepad-text"
              data-field="noteText"
              className={`form-textarea ${message?.type === 'error' ? 'ars-field-invalid' : ''}`}
              value={noteText}
              onChange={handleTextChange}
              placeholder="Type note details for this order…"
              rows={4}
              maxLength={10000}
              disabled={isSaving || !canWrite}
              style={{ width: '100%', resize: 'vertical', minHeight: '92px', padding: '10px 12px', borderRadius: '6px', border: '1px solid #cbd5e1', fontSize: '13px', fontFamily: 'inherit', lineHeight: 1.5, boxSizing: 'border-box' }}
              {...getFieldAccessibilityProps('noteText', message?.type === 'error' ? message.text : null, 'order-notepad')}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11px', color: '#94a3b8' }}>{noteText.length}/10000 characters</span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" className="btn-outline btn-sm" onClick={onClose} disabled={isSaving}>Close</button>
                <button type="submit" className="btn-primary btn-sm" disabled={isSaving || !canWrite || noteText.trim().length === 0} style={{ fontWeight: 600 }}>
                  {isSaving ? 'Saving…' : 'Save Note'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
