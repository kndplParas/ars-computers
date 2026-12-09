import { useState, useEffect, useRef, useMemo } from 'react'
import {
  PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER,
  filterReceivedItemOptions
} from '../../utils/enquiryReceivedItemsHelper'

/**
 * Searchable dropdown for "Items Received from Customer" with an "Other"
 * option that reveals a required "Enter Item Name" text field.
 * Always emits the actual selected/custom item name (never the label "Other").
 */
export default function ReceivedItemNameSelector({
  id,
  value = '',
  onChange,
  disabled = false,
  hasError = false
}) {
  const containerRef = useRef(null)
  const searchInputRef = useRef(null)
  const customInputRef = useRef(null)

  const isPredefinedValue = Boolean(value) && PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.includes(value)
  const [isOtherSelected, setIsOtherSelected] = useState(
    () => Boolean(value) && !PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.includes(value)
  )
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  useEffect(() => {
    if (value && PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.includes(value)) {
      setIsOtherSelected(false)
    } else if (value && !PREDEFINED_RECEIVED_ITEMS_WITHOUT_OTHER.includes(value)) {
      setIsOtherSelected(true)
    }
  }, [value])

  useEffect(() => {
    if (!isOpen) return
    const handleOutsideClick = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setIsOpen(false)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  useEffect(() => {
    if (isOpen && searchInputRef.current) {
      searchInputRef.current.focus()
    }
  }, [isOpen])

  const filteredOptions = useMemo(() => filterReceivedItemOptions(searchQuery), [searchQuery])

  const displayLabel = isOtherSelected
    ? 'Other'
    : isPredefinedValue
      ? value
      : 'Select accessory / item...'

  const handleSelectOption = (option) => {
    setIsOpen(false)
    setSearchQuery('')
    if (option === 'Other') {
      setIsOtherSelected(true)
      if (isPredefinedValue || !value) {
        onChange('')
      }
      setTimeout(() => {
        if (customInputRef.current) customInputRef.current.focus()
      }, 0)
    } else {
      setIsOtherSelected(false)
      onChange(option)
    }
  }

  return (
    <div ref={containerRef} style={{ position: 'relative', width: '100%' }}>
      <button
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={() => !disabled && setIsOpen((prev) => !prev)}
        style={{
          width: '100%',
          minHeight: '36px',
          padding: '6px 10px',
          borderRadius: '6px',
          border: `1px solid ${hasError ? '#ef4444' : '#cbd5e1'}`,
          background: disabled ? '#f1f5f9' : '#ffffff',
          color: isPredefinedValue || isOtherSelected ? '#0f172a' : '#64748b',
          fontSize: '0.84rem',
          textAlign: 'left',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          cursor: disabled ? 'not-allowed' : 'pointer'
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {displayLabel}
        </span>
        <span style={{ fontSize: '0.7rem', color: '#64748b', flexShrink: 0 }}>
          {isOpen ? '▲' : '▼'}
        </span>
      </button>

      {isOpen && !disabled && (
        <div
          role="listbox"
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            right: 0,
            zIndex: 60,
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: '8px',
            boxShadow: '0 10px 24px rgba(15, 23, 42, 0.14)',
            overflow: 'hidden'
          }}
        >
          <div style={{ padding: '6px', borderBottom: '1px solid #e2e8f0', background: '#f8fafc' }}>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search accessories & items..."
              aria-label="Search accessories and items"
              style={{
                width: '100%',
                height: '32px',
                padding: '4px 8px',
                fontSize: '0.82rem',
                border: '1px solid #cbd5e1',
                borderRadius: '6px',
                background: '#ffffff',
                color: '#0f172a'
              }}
            />
          </div>
          <div style={{ maxHeight: '210px', overflowY: 'auto' }}>
            {filteredOptions.map((option) => {
              const isSelected =
                (option === 'Other' && isOtherSelected) ||
                (option !== 'Other' && !isOtherSelected && value === option)
              return (
                <button
                  key={option}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => handleSelectOption(option)}
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    textAlign: 'left',
                    border: 'none',
                    borderBottom: '1px solid #f1f5f9',
                    background: isSelected ? '#e0f2fe' : '#ffffff',
                    color: option === 'Other' ? '#0369a1' : '#0f172a',
                    fontWeight: isSelected || option === 'Other' ? 600 : 400,
                    fontSize: '0.82rem',
                    cursor: 'pointer',
                    display: 'block'
                  }}
                >
                  {option}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {isOtherSelected && (
        <div style={{ marginTop: '6px' }}>
          <input
            ref={customInputRef}
            type="text"
            className="admin-input"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="Enter Item Name"
            aria-label="Enter Item Name"
            disabled={disabled}
            required
            style={{
              width: '100%',
              height: '34px',
              padding: '4px 10px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: `1px solid ${hasError ? '#ef4444' : '#93c5fd'}`,
              background: '#ffffff'
            }}
          />
        </div>
      )}
    </div>
  )
}
