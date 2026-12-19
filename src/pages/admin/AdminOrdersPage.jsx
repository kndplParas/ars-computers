import { useState, useMemo, useEffect, useRef, lazy, Suspense } from 'react'
import { useSearchParams } from 'react-router-dom'
import AdminLayout from '../../components/admin/AdminLayout.jsx'
import { useAdminData } from '../../context/adminDataContext'
import { useAdminAuth } from '../../context/adminAuthContext'
import { focusFirstInvalidField } from '../../utils/formValidation'
import {
  buildMonthGroupedRows,
  getOrderCompletionDate,
  sortRecordsByCompletionDesc
} from '../../utils/monthGrouping'
import {
  downloadMonthlySalesExcel,
  filterOrdersByReportingMonth,
  calculateMonthlyCycleMetrics,
  sortOrdersAscending
} from '../../utils/salesReportGenerator.js'
import { MONTH_NAMES, formatDateTimeParts } from '../../utils/excelReportGenerator.js'
import {
  formatOrderCustomerDispatch,
  buildCustomerOrderWhatsAppUrl,
  resolveCustomerPhone,
  resolveCustomerEmail,
  normalizeIndianPhoneForWhatsApp
} from '../../utils/customerDispatchFormatter.js'
import CustomerEmailModal from '../../components/admin/CustomerEmailModal.jsx'
import BusinessAnalyticsOverlay from '../../components/admin/BusinessAnalyticsOverlay.jsx'
import OrderAttachmentPreviewModal from '../../components/admin/OrderAttachmentPreviewModal.jsx'
import OrderNotepadModal from '../../components/admin/OrderNotepadModal.jsx'
import {
  canViewPaymentFollowups,
  canCreatePaymentFollowups,
  calculateOutstandingBalance,
  computePaymentFollowupSummary,
  evaluateFollowupPromises,
  formatIstCalendarDate,
  getFollowupListPillInfo,
  getIstDateString,
  PAYMENT_FOLLOWUP_ENTRY_KIND_LABELS,
  FOLLOWUP_RESOLUTION_OUTCOMES,
  FOLLOWUP_RESOLUTION_LABELS,
  PROMISE_STATUS_LABELS,
  CUSTOMER_RESPONSE_PRESETS
} from '../../utils/paymentFollowupHelper.js'

const CreateOrderModal = lazy(() => import('../../components/admin/CreateOrderModal.jsx'))
const EditOrderModal = lazy(() => import('../../components/admin/EditOrderModal.jsx'))
const LiveOrdersRegisterModal = lazy(() => import('../../components/admin/LiveOrdersRegisterModal.jsx'))

/**
 * ============================================================================
 * ARS Computers — Orders & Sales Management Console
 * ============================================================================
 * Clean, practical, high-efficiency sales operations for computer and CCTV retail.
 *
 * Core Workflow:
 * 1. Store Employee / Admin creates order (Customer + Products + Selling Price).
 * 2. Employee processes hardware and submits completion summary.
 * 3. Head / Superadmin conducts final review and approves order.
 * 4. Approved orders become permanently archived historical records.
 * ============================================================================
 */
export default function AdminOrdersPage() {
  const { adminUser } = useAdminAuth()
  const isSuperadmin = adminUser?.role === 'superadmin'
  const isInventoryStaff = adminUser?.role === 'inventory_staff'
  const isAdminEmployee = adminUser?.role === 'admin'
  const userRole = (adminUser?.role || '').toLowerCase()
  const isOrderEditor = ['superadmin', 'hr', 'account', 'technical'].includes(userRole)
  const canViewFollowups = canViewPaymentFollowups(adminUser?.role)
  const canCreateFollowups = canCreatePaymentFollowups(adminUser?.role)

  const {
    orders = [],
    loadAdminOrders,
    requestOrderDeletion,
    reviewOrderDeletion,
    removeCurrentMonthOrder,
    restoreOrderFromBin,
    startSalesOrder,
    submitOrderCompletion,
    reviewOrderCompletion,
    cancelSalesOrder,
    recordOrderPayment,
    adjustOrderPayment,
    recordOrderPaymentFollowup,
    loadFollowupBadgeStatus,
    getOrderAttachmentDownloadUrl,
    getOrderAttachmentPreviewUrl,
    approveOrderAttachmentShareability,
    requestOrderAttachmentShareability,
    reviewOrderAttachmentShareRequest,
    createOrderAttachmentShare,
    revokeOrderAttachmentShare,
    loadOrderDetails,
    addOrderNotepadEntry,
    isLoadingOrders,
    ordersError
  } = useAdminData()

  // Monthly Operating Cycle State
  const [currentCalendarDate] = useState(() => new Date())
  const currentCalendarMonth = currentCalendarDate.getMonth() // 0-indexed (0 = Jan, 11 = Dec)
  const currentCalendarYear = currentCalendarDate.getFullYear()



  const [searchParams] = useSearchParams()

  // Tabs & Filters
  const [activeTab, setActiveTab] = useState(() => {
    const t = searchParams.get('tab')
    if (['active', 'pending', 'completed', 'cancelled', 'all', 'bin'].includes(t)) return t
    const s = searchParams.get('status')
    if (['new', 'processing'].includes(s)) return 'active'
    if (s === 'completion_requested') return 'pending'
    if (s === 'completed') return 'completed'
    if (s === 'cancelled') return 'cancelled'
    return 'active'
  })
  const [searchQuery, setSearchQuery] = useState('')
  const [paymentFilter, setPaymentFilter] = useState(() => {
    const p = searchParams.get('payment')
    if (['paid', 'partial', 'pending'].includes(p)) return p
    return 'all'
  })
  const [followupFilter, setFollowupFilter] = useState('all')

  // Synchronize when searchParams change
  useEffect(() => {
    const t = searchParams.get('tab')
    if (['active', 'pending', 'completed', 'cancelled', 'all', 'bin'].includes(t)) {
      setActiveTab(t)
    } else {
      const s = searchParams.get('status')
      if (['new', 'processing'].includes(s)) setActiveTab('active')
      else if (s === 'completion_requested') setActiveTab('pending')
      else if (s === 'completed') setActiveTab('completed')
      else if (s === 'cancelled') setActiveTab('cancelled')
    }

    const p = searchParams.get('payment')
    if (['paid', 'partial', 'pending'].includes(p)) {
      setPaymentFilter(p)
    }
  }, [searchParams])

  // Modals & Drawers
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [editingOrder, setEditingOrder] = useState(null)
  const [attachmentLightbox, setAttachmentLightbox] = useState({
    isOpen: false,
    attachments: [],
    initialIndex: 0
  })
  const [deletionModal, setDeletionModal] = useState({
    isOpen: false,
    order: null,
    category: 'Customer Cancelled',
    reason: 'Customer requested order cancellation and removal.',
    error: null,
    isSubmitting: false
  })
  const [isLiveRegisterOpen, setIsLiveRegisterOpen] = useState(false)
  const [isExportModalOpen, setIsExportModalOpen] = useState(false)
  const [isBusinessAnalyticsOpen, setIsBusinessAnalyticsOpen] = useState(false)
  const [selectedOrder, setSelectedOrder] = useState(null)
  const [notepadOrderId, setNotepadOrderId] = useState(null)
  const [isCustomerEmailModalOpen, setIsCustomerEmailModalOpen] = useState(false)
  const [copyFeedback, setCopyFeedback] = useState(false)
  const [createdShareInfo, setCreatedShareInfo] = useState(null)

  // Monthly Report Modal State
  const [exportMonthIndex, setExportMonthIndex] = useState(() => new Date().getMonth())
  const [exportYear, setExportYear] = useState(() => new Date().getFullYear())
  const [isExporting, setIsExporting] = useState(false)

  // Action Dialogs State
  const [actionModal, setActionModal] = useState({
    type: null, // 'submit_completion' | 'approve' | 'cancel'
    order: null,
    notes: '',
    error: null,
    isSubmitting: false
  })

  // Payment Modal State
  const [paymentModal, setPaymentModal] = useState({
    isOpen: false,
    order: null,
    amountReceived: '',
    paymentMethod: 'cash',
    transactionReference: '',
    remarks: '',
    error: null,
    isSubmitting: false
  })

  // Payment Adjustment / Reversal Modal State (Superadmin-Only)
  const [adjustmentModal, setAdjustmentModal] = useState({
    isOpen: false,
    order: null,
    adjustmentType: 'reversal',
    amount: '',
    originalPaymentId: '',
    reason: '',
    error: null,
    isSubmitting: false
  })

  // Payment Follow-up & Promise Extension Modal State
  const [followupModal, setFollowupModal] = useState({
    isOpen: false,
    order: null,
    entryKind: 'initial_promise',
    resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
    promisedAmount: '',
    promisedDate: '',
    nextFollowupDate: '',
    customerResponse: '',
    callNotes: '',
    error: null,
    isSubmitting: false
  })

  const [downloadingAttachmentId, setDownloadingAttachmentId] = useState(null)

  // Format File Size Helper
  const formatFileSize = (bytes) => {
    if (!bytes || bytes <= 0) return '0 B'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  // Payment Modal Handlers
  const handleOpenPaymentModal = (order) => {
    const currentBalance = Math.max(0, Number(order.total_amount) - Number(order.paid_amount))
    setPaymentModal({
      isOpen: true,
      order,
      amountReceived: currentBalance > 0 ? currentBalance.toString() : '',
      paymentMethod: 'cash',
      transactionReference: '',
      remarks: '',
      error: null,
      isSubmitting: false
    })
  }

  const handleClosePaymentModal = () => {
    setPaymentModal({
      isOpen: false,
      order: null,
      amountReceived: '',
      paymentMethod: 'cash',
      transactionReference: '',
      remarks: '',
      error: null,
      isSubmitting: false
    })
  }

  const handleConfirmPayment = async (e) => {
    e.preventDefault()
    if (!paymentModal.order) return
    const formEl = e.currentTarget

    const numAmount = Number(paymentModal.amountReceived)
    const currentBalance = Math.max(0, Number(paymentModal.order.total_amount) - Number(paymentModal.order.paid_amount))

    if (isNaN(numAmount) || numAmount <= 0) {
      const msg = 'Payment amount must be greater than zero.'
      setPaymentModal((prev) => ({ ...prev, error: msg }))
      focusFirstInvalidField(formEl, { amountReceived: msg })
      return
    }

    if (numAmount > currentBalance) {
      const msg = `Payment amount (₹${numAmount.toFixed(2)}) cannot exceed remaining balance (₹${currentBalance.toFixed(2)}).`
      setPaymentModal((prev) => ({
        ...prev,
        error: msg
      }))
      focusFirstInvalidField(formEl, { amountReceived: msg })
      return
    }

    setPaymentModal((prev) => ({ ...prev, isSubmitting: true, error: null }))

    try {
      await recordOrderPayment({
        orderId: paymentModal.order.id,
        amountReceived: numAmount,
        paymentMethod: paymentModal.paymentMethod,
        transactionReference: paymentModal.transactionReference.trim() || null,
        remarks: paymentModal.remarks.trim() || null
      })

      showToast(`Payment of ₹${numAmount.toFixed(2)} recorded successfully!`)
      if (loadOrderDetails) {
        await loadOrderDetails(paymentModal.order.id)
      }
      handleClosePaymentModal()
    } catch (err) {
      console.error('Failed to record payment:', err)
      setPaymentModal((prev) => ({
        ...prev,
        isSubmitting: false,
        error: err.message || 'Failed to record payment. Please try again.'
      }))
    }
  }

  const handleOpenAdjustmentModal = async (order) => {
    if (!isSuperadmin || !order) return
    if (loadOrderDetails) {
      await loadOrderDetails(order.id)
    }
    setAdjustmentModal({
      isOpen: true,
      order,
      adjustmentType: Number(order.paid_amount || 0) > 0 ? 'reversal' : 'correction',
      amount: '',
      originalPaymentId: '',
      reason: '',
      error: null,
      invalidField: null,
      isSubmitting: false
    })
  }

  const handleCloseAdjustmentModal = () => {
    setAdjustmentModal({
      isOpen: false,
      order: null,
      adjustmentType: 'reversal',
      amount: '',
      originalPaymentId: '',
      reason: '',
      error: null,
      invalidField: null,
      isSubmitting: false
    })
  }

  const handleConfirmAdjustment = async (e) => {
    e.preventDefault()
    if (!adjustmentModal.order || !isSuperadmin) return
    const formEl = e.currentTarget

    const absAmount = Number(adjustmentModal.amount)
    if (Number.isNaN(absAmount) || absAmount <= 0) {
      const msg = 'Adjustment amount must be greater than zero.'
      setAdjustmentModal((prev) => ({ ...prev, error: msg, invalidField: 'amount' }))
      focusFirstInvalidField(formEl, { amount: msg })
      return
    }

    const signedAmount = adjustmentModal.adjustmentType === 'correction' ? absAmount : -absAmount
    const prevPaid = Number(adjustmentModal.order.paid_amount || 0)
    const totalAmt = Number(adjustmentModal.order.total_amount || 0)
    const nextPaid = prevPaid + signedAmount

    if (nextPaid < 0) {
      const msg = `Adjustment would make paid amount negative (₹${nextPaid.toFixed(2)}).`
      setAdjustmentModal((prev) => ({
        ...prev,
        error: msg,
        invalidField: 'amount'
      }))
      focusFirstInvalidField(formEl, { amount: msg })
      return
    }

    if (nextPaid > totalAmt) {
      const msg = `Adjusted paid amount (₹${nextPaid.toFixed(2)}) cannot exceed order total (₹${totalAmt.toFixed(2)}).`
      setAdjustmentModal((prev) => ({
        ...prev,
        error: msg,
        invalidField: 'amount'
      }))
      focusFirstInvalidField(formEl, { amount: msg })
      return
    }

    const cleanReason = adjustmentModal.reason.trim()
    if (cleanReason.length < 5) {
      const msg = 'Adjustment reason must be at least 5 characters.'
      setAdjustmentModal((prev) => ({ ...prev, error: msg, invalidField: 'reason' }))
      focusFirstInvalidField(formEl, { reason: msg })
      return
    }

    setAdjustmentModal((prev) => ({ ...prev, isSubmitting: true, error: null, invalidField: null }))

    try {
      await adjustOrderPayment({
        orderId: adjustmentModal.order.id,
        adjustmentAmount: signedAmount,
        adjustmentType: adjustmentModal.adjustmentType,
        reason: cleanReason,
        originalPaymentId:
          adjustmentModal.adjustmentType !== 'correction' && adjustmentModal.originalPaymentId
            ? adjustmentModal.originalPaymentId
            : null
      })

      showToast(`Payment ${adjustmentModal.adjustmentType} recorded cleanly.`)
      if (loadOrderDetails) {
        await loadOrderDetails(adjustmentModal.order.id)
      }
      handleCloseAdjustmentModal()
    } catch (err) {
      console.error('Failed to adjust payment:', err)
      const msg = err.message || 'Failed to record payment adjustment.'
      const targetField = /reason/i.test(msg) ? 'reason' : 'amount'
      setAdjustmentModal((prev) => ({
        ...prev,
        isSubmitting: false,
        error: msg,
        invalidField: targetField
      }))
      focusFirstInvalidField(formEl, { [targetField]: msg })
    }
  }

  // Payment Follow-up & Promise Modal Handlers
  const handleOpenFollowupModal = (order) => {
    if (!canCreateFollowups || !order) return
    const summary = computePaymentFollowupSummary(order)
    const remaining = calculateOutstandingBalance(order)
    const hasOpenPromise = Boolean(summary.has_open_unfulfilled_promise)
    const istToday = getIstDateString()
    const isPaidPostFollowup = remaining <= 0

    setFollowupModal({
      isOpen: true,
      order,
      entryKind: isPaidPostFollowup
        ? 'followup_completed'
        : hasOpenPromise
          ? 'promise_extension'
          : 'initial_promise',
      resolutionOutcome: isPaidPostFollowup
        ? FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
        : FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
      promisedAmount:
        !isPaidPostFollowup &&
          hasOpenPromise &&
          summary.latest_promise_remaining_amount != null &&
          summary.latest_promise_remaining_amount > 0
          ? String(summary.latest_promise_remaining_amount)
          : !isPaidPostFollowup && remaining > 0
            ? String(remaining)
            : '',
      promisedDate: isPaidPostFollowup ? '' : istToday || '',
      nextFollowupDate: '',
      customerResponse: '',
      callNotes: '',
      error: null,
      isSubmitting: false
    })
  }

  const handleCloseFollowupModal = () => {
    setFollowupModal({
      isOpen: false,
      order: null,
      entryKind: 'initial_promise',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
      promisedAmount: '',
      promisedDate: '',
      nextFollowupDate: '',
      customerResponse: '',
      callNotes: '',
      error: null,
      isSubmitting: false
    })
  }

  const handleConfirmFollowup = async (e) => {
    e.preventDefault()
    if (!followupModal.order || !canCreateFollowups) return
    const formEl = e.currentTarget

    const remaining = calculateOutstandingBalance(followupModal.order)
    const modalSummary = computePaymentFollowupSummary(followupModal.order)
    const effectiveOutcome =
      followupModal.entryKind === 'followup_completed'
        ? FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
        : followupModal.resolutionOutcome || FOLLOWUP_RESOLUTION_OUTCOMES.PENDING

    const rawAmt = String(followupModal.promisedAmount || '').trim()
    const hasAmt = rawAmt !== ''
    const numAmt = hasAmt ? Number(rawAmt) : null

    if (remaining <= 0) {
      const canResolvePostPayment =
        modalSummary.is_followup_unresolved &&
        [
          FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED,
          FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED,
          FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED
        ].includes(effectiveOutcome)
      if (!canResolvePostPayment || hasAmt || followupModal.promisedDate) {
        setFollowupModal((prev) => ({
          ...prev,
          error: 'Order balance is already settled. Use Follow-up Completed / Reason Recorded to resolve post-payment follow-ups without logging a promise.'
        }))
        return
      }
    }

    const cleanNotes = (followupModal.callNotes || '').trim()
    if (effectiveOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED) {
      if (cleanNotes.length < 5) {
        const msg = 'Please enter completion reason/notes (at least 5 characters) to mark follow-up completed.'
        setFollowupModal((prev) => ({
          ...prev,
          error: msg
        }))
        focusFirstInvalidField(formEl, { callNotes: msg })
        return
      }
    } else if (cleanNotes.length < 3) {
      const msg = 'Please enter call notes (at least 3 characters).'
      setFollowupModal((prev) => ({ ...prev, error: msg }))
      focusFirstInvalidField(formEl, { callNotes: msg })
      return
    }

    if (hasAmt && (Number.isNaN(numAmt) || numAmt <= 0)) {
      const msg = 'Promised amount must be greater than zero.'
      setFollowupModal((prev) => ({ ...prev, error: msg }))
      focusFirstInvalidField(formEl, { promisedAmount: msg })
      return
    }
    if (hasAmt && numAmt > remaining) {
      const msg = `Promised amount (₹${numAmt.toFixed(2)}) cannot exceed remaining balance (₹${remaining.toFixed(2)}).`
      setFollowupModal((prev) => ({
        ...prev,
        error: msg
      }))
      focusFirstInvalidField(formEl, { promisedAmount: msg })
      return
    }
    if (hasAmt && !followupModal.promisedDate) {
      const msg = 'Promised payment date is required when recording a promised amount.'
      setFollowupModal((prev) => ({
        ...prev,
        error: msg
      }))
      focusFirstInvalidField(formEl, { promisedDate: msg })
      return
    }
    if (
      remaining > 0 &&
      effectiveOutcome !== FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED &&
      ['initial_promise', 'promise_extension'].includes(followupModal.entryKind) &&
      !followupModal.promisedDate
    ) {
      setFollowupModal((prev) => ({
        ...prev,
        error: 'Please choose a promised payment date for this promise/extension entry.'
      }))
      return
    }

    const istToday = getIstDateString()
    if (effectiveOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED) {
      const cleanNextDate = getIstDateString(followupModal.nextFollowupDate)
      if (!cleanNextDate || cleanNextDate <= istToday) {
        setFollowupModal((prev) => ({
          ...prev,
          error: 'Please choose a future Next Follow-up Date (tomorrow or later IST) to schedule.'
        }))
        return
      }
    }

    if (
      effectiveOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED &&
      (followupModal.customerResponse || '').trim().length < 3
    ) {
      setFollowupModal((prev) => ({
        ...prev,
        error: 'Please enter or select the customer response/reason (at least 3 characters).'
      }))
      return
    }

    setFollowupModal((prev) => ({ ...prev, isSubmitting: true, error: null }))
    try {
      await recordOrderPaymentFollowup({
        orderId: followupModal.order.id,
        entryKind: followupModal.entryKind,
        promisedAmount: remaining > 0 ? numAmt : null,
        promisedDate: remaining > 0 ? followupModal.promisedDate || null : null,
        nextFollowupDate: followupModal.nextFollowupDate || null,
        customerResponse: followupModal.customerResponse.trim() || null,
        callNotes: cleanNotes,
        resolutionOutcome: effectiveOutcome
      })

      showToast(
        effectiveOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
          ? 'Collection follow-up marked completed in immutable history.'
          : followupModal.entryKind === 'promise_extension'
            ? 'Payment promise extension recorded in immutable history.'
            : 'Payment follow-up logged successfully.'
      )
      if (loadOrderDetails) {
        await loadOrderDetails(followupModal.order.id)
      }
      if (loadFollowupBadgeStatus) {
        await loadFollowupBadgeStatus()
      }
      handleCloseFollowupModal()
    } catch (err) {
      console.error('Failed to record payment follow-up:', err)
      const rawMessage = err?.message || 'Failed to record follow-up. Please try again.'
      const isMissingRpc =
        err?.code === 'PGRST202' ||
        /Could not find the function public\.record_order_payment_followup/i.test(rawMessage)
      setFollowupModal((prev) => ({
        ...prev,
        isSubmitting: false,
        error: isMissingRpc
          ? 'Database migration pending: Apply migrations 20261204000001 and 20261204000002 to Supabase to enable live follow-up saving.'
          : rawMessage
      }))
    }
  }

  // Attachment Download Handler
  const handleDownloadAttachment = async (attachment) => {
    if (!attachment?.storage_path) return
    setDownloadingAttachmentId(attachment.id)
    try {
      const url = await getOrderAttachmentDownloadUrl(attachment.storage_path, attachment.original_filename)
      if (url) {
        window.open(url, '_blank', 'noopener,noreferrer')
      } else {
        showToast('Unable to generate download URL for this file.', 'error')
      }
    } catch (err) {
      console.error('Failed to get download URL:', err)
      showToast(err.message || 'Failed to open attachment.', 'error')
    } finally {
      setDownloadingAttachmentId(null)
    }
  }

  // Toast Notification
  const [toast, setToast] = useState(null)
  const showToast = (text, type = 'success') => {
    setToast({ text, type })
    setTimeout(() => setToast(null), 4000)
  }

  // Customer Communication Handlers
  const handleCustomerWhatsApp = (order) => {
    if (!order || isInventoryStaff) return
    const rawPhone = resolveCustomerPhone(order)
    const normalized = normalizeIndianPhoneForWhatsApp(rawPhone)
    if (!normalized) {
      showToast('No valid customer WhatsApp number registered.', 'error')
      return
    }
    const url = buildCustomerOrderWhatsAppUrl(order)
    if (url) {
      window.open(url, '_blank')
    }
  }

  const handleCustomerCopy = async (order) => {
    if (!order || isInventoryStaff) return
    try {
      const text = formatOrderCustomerDispatch(order)
      await navigator.clipboard.writeText(text)
      setCopyFeedback(true)
      showToast('Order details copied', 'success')
      setTimeout(() => setCopyFeedback(false), 2500)
    } catch (err) {
      setCopyFeedback(false)
      showToast('Could not copy to clipboard: ' + (err?.message || 'Clipboard access denied'), 'error')
    }
  }

  const handleCustomerEmail = (order) => {
    if (!order || isInventoryStaff) return
    const email = resolveCustomerEmail(order)
    if (!email) {
      showToast('No customer email registered on this order.', 'error')
      return
    }
    setIsCustomerEmailModalOpen(true)
  }

  // Attachment Preview Handler — Open in New Tab
  const handleOpenAttachmentInNewTab = async (att) => {
    if (!att?.storage_path) {
      showToast('Attachment path not found.', 'error')
      return
    }
    const newWindow = window.open('about:blank', '_blank')
    try {
      const url = await getOrderAttachmentPreviewUrl(att.storage_path, att.original_filename)
      if (url && newWindow) {
        newWindow.location.href = url
      } else if (newWindow) {
        newWindow.close()
        showToast('Unable to load preview URL for this attachment.', 'error')
      }
    } catch (err) {
      if (newWindow) newWindow.close()
      showToast('Failed to open preview: ' + (err?.message || 'Error'), 'error')
    }
  }

  const DEFAULT_DELETION_REASONS = {
    'Customer Cancelled': 'Customer requested order cancellation and removal.',
    'Spam / Fake Order': 'Spam or fraudulent test order.',
    'Duplicate Order': 'Duplicate sales order record.',
    'Invalid Request': 'Invalid test order entry.',
    'Other': 'Removal requested by store administrator.'
  }

  // Deletion & Bin Workflow Handlers
  const handleOpenDeletionModal = (order, e) => {
    if (e) e.stopPropagation()
    const defaultCat = 'Customer Cancelled'
    setDeletionModal({
      isOpen: true,
      order,
      category: defaultCat,
      reason: DEFAULT_DELETION_REASONS[defaultCat],
      error: null,
      isSubmitting: false
    })
  }

  const handleDeletionCategoryChange = (newCat) => {
    setDeletionModal((prev) => {
      const isDefault = Object.values(DEFAULT_DELETION_REASONS).includes(prev.reason) || !prev.reason.trim()
      return {
        ...prev,
        category: newCat,
        reason: isDefault ? (DEFAULT_DELETION_REASONS[newCat] || prev.reason) : prev.reason
      }
    })
  }

  const handleConfirmDeletion = async (e) => {
    e.preventDefault()
    if (!deletionModal.order) return
    const formEl = e.currentTarget
    if (!deletionModal.reason || deletionModal.reason.trim().length < 5) {
      const msg = 'Reason must be at least 5 characters.'
      setDeletionModal((prev) => ({ ...prev, error: msg }))
      focusFirstInvalidField(formEl, { reason: msg })
      return
    }

    setDeletionModal((prev) => ({ ...prev, isSubmitting: true, error: null }))
    try {
      if (isSuperadmin) {
        await removeCurrentMonthOrder(deletionModal.order.id, deletionModal.category, deletionModal.reason.trim())
        showToast(`Order ${deletionModal.order.order_number} moved to Bin. Check the "🗑️ Removed (Bin)" tab to restore.`, 'success')
      } else {
        await requestOrderDeletion(deletionModal.order.id, deletionModal.reason.trim(), deletionModal.category)
        showToast(`Deletion request submitted for ${deletionModal.order.order_number}. Waiting for Head review.`, 'success')
      }
      setDeletionModal({
        isOpen: false,
        order: null,
        category: 'Customer Cancelled',
        reason: DEFAULT_DELETION_REASONS['Customer Cancelled'],
        error: null,
        isSubmitting: false
      })
      if (selectedOrder && selectedOrder.id === deletionModal.order.id) {
        setSelectedOrder(null)
      }
      if (loadAdminOrders) {
        await loadAdminOrders()
      }
    } catch (err) {
      setDeletionModal((prev) => ({ ...prev, isSubmitting: false, error: err.message || 'Operation failed.' }))
    }
  }

  const handleDeleteMultipleOrders = async (orderIds, reason = 'Selected removal from Live Register') => {
    try {
      for (const id of orderIds) {
        if (isSuperadmin) {
          await removeCurrentMonthOrder(id, 'Customer Cancelled', reason)
        } else {
          await requestOrderDeletion(id, reason, 'Customer Cancelled')
        }
      }
      showToast(
        isSuperadmin
          ? `${orderIds.length} order(s) moved to Bin.`
          : `Deletion request(s) submitted for ${orderIds.length} order(s).`,
        'success'
      )
      if (loadAdminOrders) await loadAdminOrders()
    } catch (err) {
      showToast('Deletion failed: ' + (err.message || 'Error'), 'error')
    }
  }

  const handleReviewDeletion = async (orderId, decision) => {
    if (!isSuperadmin) return
    try {
      const notes = decision === 'approved' ? 'Approved by Head Superadmin' : 'Rejected by Head Superadmin'
      await reviewOrderDeletion(orderId, decision, notes)
      showToast(decision === 'approved' ? 'Order deletion approved and moved to Bin.' : 'Deletion request rejected.', 'success')
      if (selectedOrder?.id === orderId) {
        if (decision === 'approved') {
          setSelectedOrder(null)
        } else {
          await loadOrderDetails(orderId)
        }
      }
      if (loadAdminOrders) {
        await loadAdminOrders()
      }
    } catch (err) {
      showToast('Review failed: ' + (err.message || 'Error'), 'error')
    }
  }

  const handleRestoreFromBin = async (order, e) => {
    if (e) e.stopPropagation()
    if (!isSuperadmin) return
    try {
      await restoreOrderFromBin(order.id, 'Restored from Bin via UI')
      showToast(`Order ${order.order_number} restored from Bin.`, 'success')
      if (selectedOrder && selectedOrder.id === order.id) {
        setSelectedOrder(null)
      }
    } catch (err) {
      showToast(err.message || 'Failed to restore order.', 'error')
    }
  }

  const handleCloseOrderDetails = () => {
    setSelectedOrder(null)
    setNotepadOrderId(null)
    setIsCustomerEmailModalOpen(false)
    setCopyFeedback(false)
    setCreatedShareInfo(null)
  }

  // Order-Level Append-Only Notepad Handlers
  const handleOpenOrderNotepad = async (order) => {
    if (!order?.id) return
    setNotepadOrderId(order.id)
    // Ensure the freshest complete history is shown (server is source of truth).
    if (loadOrderDetails) {
      try {
        await loadOrderDetails(order.id)
      } catch {
        // History will fall back to whatever is already cached; saving still works.
      }
    }
  }

  const handleCloseOrderNotepad = () => {
    setNotepadOrderId(null)
  }

  const handleSaveOrderNotepadNote = async (noteText, clientToken) => {
    if (!notepadOrderId) throw new Error('No order selected.')
    return addOrderNotepadEntry({ orderId: notepadOrderId, noteText, clientToken })
  }

  // Step 5 Attachment Customer Sharing Handlers
  const handleRequestOrderAttachmentShareability = async (att) => {
    if (!isAdminEmployee && !isSuperadmin) {
      showToast('Access denied: Store Administrator or Head privileges required to request customer shareability.', 'error')
      return
    }

    const docTypeChoice = window.prompt(
      'Request Customer Shareability for "' + att.original_filename + '"?\n\n' +
      'This will submit a share request to the Head Superadmin approval queue.\n' +
      'Select document type number:\n' +
      '1: Customer Invoice\n' +
      '2: Customer Receipt\n' +
      '3: Quotation\n' +
      '4: Delivery Challan\n' +
      '5: Warranty Card\n\n' +
      'NOTE: Only customer-facing documents can be approved.',
      '1'
    )
    if (!docTypeChoice) return

    const typeMap = {
      '1': 'CUSTOMER_INVOICE',
      '2': 'CUSTOMER_RECEIPT',
      '3': 'QUOTATION',
      '4': 'DELIVERY_CHALLAN',
      '5': 'WARRANTY_CARD'
    }
    const selectedType = typeMap[docTypeChoice.trim()] || 'CUSTOMER_INVOICE'
    const notes = window.prompt('Optional remarks / reason for share request:', '') || ''

    try {
      await requestOrderAttachmentShareability(att.id, selectedType, notes)
      showToast('Share request submitted to Head approval queue (' + selectedType + ').', 'success')
    } catch (err) {
      showToast('Request failed: ' + (err?.message || 'Error'), 'error')
    }
  }

  const handleReviewOrderAttachmentShareRequest = async (att, decision) => {
    if (!isSuperadmin) {
      showToast('Access denied: Only Head / Superadmin can review customer share requests.', 'error')
      return
    }

    if (decision === 'APPROVED') {
      const confirmed = window.confirm(
        'Approve customer share request for "' + att.original_filename + '"?\n\n' +
        'Document Type: ' + (att.share_requested_document_type || 'Customer Document') + '\n' +
        'Requested By: ' + (att.share_requested_by_name || 'Admin') + '\n\n' +
        'Once approved, store staff will be able to generate secure customer download links.'
      )
      if (!confirmed) return

      try {
        await reviewOrderAttachmentShareRequest(att.id, 'APPROVED', att.share_requested_document_type)
        showToast('Customer share request APPROVED.', 'success')
      } catch (err) {
        showToast('Approval failed: ' + (err?.message || 'Error'), 'error')
      }
    } else {
      const reason = window.prompt(
        'Reject customer share request for "' + att.original_filename + '"?\n\n' +
        'Provide mandatory rejection reason (min 3 characters):',
        'Sensitive internal details / not suitable for customer'
      )
      if (!reason || reason.trim().length < 3) {
        showToast('Rejection reason (min 3 characters) is required.', 'error')
        return
      }

      try {
        await reviewOrderAttachmentShareRequest(att.id, 'REJECTED', null, reason.trim())
        showToast('Customer share request REJECTED.', 'success')
      } catch (err) {
        showToast('Rejection failed: ' + (err?.message || 'Error'), 'error')
      }
    }
  }

  const handleToggleOrderAttachmentShareability = async (att) => {
    if (!isSuperadmin) {
      showToast('Access denied: Only Head / Superadmin can approve customer shareability.', 'error')
      return
    }

    const willBeShareable = !(att.is_customer_shareable && att.is_head_approved)

    if (willBeShareable) {
      const docTypeChoice = window.prompt(
        'Approve "' + att.original_filename + '" for Customer Sharing?\n\n' +
        'Select document type number:\n' +
        '1: Customer Invoice\n' +
        '2: Customer Receipt\n' +
        '3: Quotation\n' +
        '4: Delivery Challan\n' +
        '5: Warranty Card\n\n' +
        'IMPORTANT: Sensitive internal documents (cost sheets, supplier bills) must NEVER be approved.',
        '1'
      )
      if (!docTypeChoice) return

      const typeMap = {
        '1': 'CUSTOMER_INVOICE',
        '2': 'CUSTOMER_RECEIPT',
        '3': 'QUOTATION',
        '4': 'DELIVERY_CHALLAN',
        '5': 'WARRANTY_CARD'
      }
      const selectedType = typeMap[docTypeChoice.trim()] || 'CUSTOMER_INVOICE'

      try {
        await approveOrderAttachmentShareability(att.id, true, selectedType)
        showToast('Document approved for customer sharing (' + selectedType + ').', 'success')
      } catch (err) {
        showToast('Approval failed: ' + (err?.message || 'Error'), 'error')
      }
    } else {
      const confirmed = window.confirm(
        'Revoke Customer Approval for "' + att.original_filename + '"?\n\n' +
        'This document will be marked as Internal Only. Any active customer share links for this document will be invalidated immediately.'
      )
      if (!confirmed) return

      try {
        await approveOrderAttachmentShareability(att.id, false, 'OTHER_INTERNAL')
        showToast('Document marked as Internal Only. Active shares revoked.', 'success')
      } catch (err) {
        showToast('Revocation failed: ' + (err?.message || 'Error'), 'error')
      }
    }
  }

  const handleGenerateShareLink = async (att) => {
    if (!isSuperadmin && !isAdminEmployee) {
      showToast('Access denied: Administrator privileges required to generate share links.', 'error')
      return
    }
    if (!att.is_customer_shareable || !att.is_head_approved) {
      showToast('Document must be approved by Head Admin before generating a customer link.', 'error')
      return
    }

    try {
      const res = await createOrderAttachmentShare(att.id, 48)
      if (res?.raw_token) {
        const shareUrl = window.location.origin + '/api/share/attachment/' + res.raw_token
        setCreatedShareInfo({
          filename: att.original_filename,
          shareUrl,
          expiresAt: res.expires_at,
          copied: false
        })
        showToast('Customer share link generated (valid 48h).', 'success')
      }
    } catch (err) {
      showToast('Failed to generate link: ' + (err?.message || 'Error'), 'error')
    }
  }

  const handleRevokeShareLink = async (share) => {
    if (!isSuperadmin && !isAdminEmployee) {
      showToast('Access denied: Administrator privileges required.', 'error')
      return
    }

    const confirmed = window.confirm(
      'Revoke Customer Share Link?\n\n' +
      'Future download requests will be rejected immediately.\n' +
      '(Previously downloaded local files cannot be remotely deleted).'
    )
    if (!confirmed) return

    try {
      await revokeOrderAttachmentShare(share.id, 'Revoked by staff')
      if (selectedOrder?.id) {
        await loadOrderDetails(selectedOrder.id)
      }
      showToast('Customer share link revoked.', 'success')
    } catch (err) {
      showToast('Failed to revoke link: ' + (err?.message || 'Error'), 'error')
    }
  }

  // Load orders on mount
  useEffect(() => {
    if (loadAdminOrders) {
      loadAdminOrders()
    }
  }, [loadAdminOrders])

  // In-flight deduplication ref for lazy-loading order details
  const loadingDetailsRef = useRef(new Set())

  // Lazy-load order details (Payments & Attachments) when modal opens
  useEffect(() => {
    if (selectedOrder?.id && loadOrderDetails) {
      if (!loadingDetailsRef.current.has(selectedOrder.id)) {
        loadingDetailsRef.current.add(selectedOrder.id)
        loadOrderDetails(selectedOrder.id).finally(() => {
          loadingDetailsRef.current.delete(selectedOrder.id)
        })
      }
    }
  }, [selectedOrder?.id, loadOrderDetails])



  // Orders list
  const cycleOrders = useMemo(() => {
    return orders
  }, [orders])

  // Top Metrics based on current operating cycle
  const metrics = useMemo(() => {
    return calculateMonthlyCycleMetrics(orders, currentCalendarMonth, currentCalendarYear, true)
  }, [orders, currentCalendarMonth, currentCalendarYear])

  // Follow-up Reminder Counts across non-bin operational orders (Superadmin, Admin, HR, Accounts)
  const followupAlertCounts = useMemo(() => {
    if (!canViewFollowups) {
      return { unresolved: 0, dueToday: 0, overdue: 0 }
    }
    let unresolved = 0
    let dueToday = 0
    let overdue = 0
    for (const o of cycleOrders) {
      if (o.is_in_bin || o.is_removed || o.status === 'cancelled') continue
      const summary = computePaymentFollowupSummary(o)
      if (summary.is_followup_unresolved) unresolved += 1
      if (summary.is_followup_due_today) dueToday += 1
      if (summary.is_promise_overdue) overdue += 1
    }
    return { unresolved, dueToday, overdue }
  }, [cycleOrders, canViewFollowups])

  // Filtered Orders within active cycle (Strictly Increasing Numerical Order Sequence)
  const filteredOrders = useMemo(() => {
    const list = cycleOrders.filter((o) => {
      // Tab filter
      if (activeTab === 'bin') {
        if (!o.is_in_bin && !o.is_removed) return false
      } else {
        // Exclude bin items from normal operational tabs
        if (o.is_in_bin || o.is_removed) return false

        if (activeTab === 'active' && !['new', 'processing'].includes(o.status)) return false
        if (activeTab === 'pending' && o.status !== 'completion_requested') return false
        if (activeTab === 'completed' && o.status !== 'completed') return false
        if (activeTab === 'cancelled' && o.status !== 'cancelled') return false
      }

      // Payment filter
      if (paymentFilter !== 'all' && (o.payment_status || 'pending').toLowerCase() !== paymentFilter.toLowerCase()) {
        return false
      }

      // Follow-up & Promise filter (Superadmin, Admin, HR, Accounts)
      if (canViewFollowups && followupFilter !== 'all') {
        const summary = computePaymentFollowupSummary(o)
        if (followupFilter === 'unresolved' && !summary.is_followup_unresolved) return false
        if (followupFilter === 'due_today' && !summary.is_followup_due_today) return false
        if (followupFilter === 'overdue' && !summary.is_promise_overdue) return false
        if (followupFilter === 'has_promise' && !summary.latest_promised_date) return false
      }

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase()
        const match =
          (o.order_number && o.order_number.toLowerCase().includes(q)) ||
          (o.customer_name && o.customer_name.toLowerCase().includes(q)) ||
          (o.contact_info && o.contact_info.toLowerCase().includes(q)) ||
          (o.completed_by_name && o.completed_by_name.toLowerCase().includes(q)) ||
          (o.assigned_engineer_name && o.assigned_engineer_name.toLowerCase().includes(q))
        if (!match) return false
      }

      return true
    })

    return activeTab === 'completed'
      ? sortRecordsByCompletionDesc(list, getOrderCompletionDate)
      : sortOrdersAscending(list)
  }, [cycleOrders, activeTab, paymentFilter, followupFilter, canViewFollowups, searchQuery])

  const completedOrderRows = useMemo(() => {
    if (activeTab !== 'completed') return []
    return buildMonthGroupedRows(filteredOrders, {
      getDateFn: getOrderCompletionDate,
      nounSingular: 'Order',
      nounPlural: 'Orders',
      unscheduledLabel: 'MISSING COMPLETION DATE'
    })
  }, [activeTab, filteredOrders])

  // Monthly Report Count
  const eligibleExportCount = useMemo(
    () => filterOrdersByReportingMonth(orders, exportMonthIndex, exportYear).length,
    [orders, exportMonthIndex, exportYear]
  )

  const handleDownloadMonthlyReport = async () => {
    setIsExporting(true)
    try {
      const res = await downloadMonthlySalesExcel(orders, exportMonthIndex, exportYear)
      showToast(`Sales report generated: ${res.filename} (${res.count} records)`, 'success')
      setIsExportModalOpen(false)
    } catch (err) {
      showToast(`Failed to generate Excel report: ${err.message}`, 'error')
    } finally {
      setIsExporting(false)
    }
  }

  // Workflow Handlers
  const handleStartOrder = async (orderId) => {
    try {
      await startSalesOrder(orderId)
      showToast('Order moved to processing status.')
      if (selectedOrder?.id === orderId) {
        setSelectedOrder((prev) => ({ ...prev, status: 'processing' }))
      }
    } catch (err) {
      showToast(err.message || 'Failed to start processing order.', 'error')
    }
  }

  const handleOpenActionModal = (type, order) => {
    setActionModal({
      type,
      order,
      notes: '',
      error: null,
      isSubmitting: false
    })
  }

  const handleExecuteAction = async (e) => {
    e.preventDefault()
    const formEl = e.currentTarget
    const { type, order, notes } = actionModal
    setActionModal((prev) => ({ ...prev, isSubmitting: true, error: null }))

    try {
      if (type === 'submit_completion') {
        if (!notes.trim() || notes.trim().length < 5) {
          throw new Error('Please provide completion remarks (at least 5 characters).')
        }
        await submitOrderCompletion(order.id, notes.trim())
        showToast('Completion submitted for Head approval.')
      } else if (type === 'approve') {
        await reviewOrderCompletion(order.id, notes.trim())
        showToast('Order approved and permanently archived.')
      } else if (type === 'cancel') {
        if (!notes.trim() || notes.trim().length < 5) {
          throw new Error('A mandatory cancellation reason (at least 5 characters) is required.')
        }
        await cancelSalesOrder(order.id, notes.trim())
        showToast('Order cancelled and preserved in permanent archive.')
      }

      setActionModal({ type: null, order: null, notes: '', error: null, isSubmitting: false })
      setSelectedOrder(null)
    } catch (err) {
      setActionModal((prev) => ({ ...prev, isSubmitting: false, error: err.message }))
      focusFirstInvalidField(formEl, { notes: err.message })
    }
  }

  return (
    <AdminLayout activeTab="orders">
      <div className="admin-dashboard-view">
        {/* Top Page Header */}
        <div className="admin-view-header">
          <div>
            <h1 className="admin-view-title">Orders &amp; Sales Management</h1>
            <p className="admin-view-subtitle">
              Record hardware sales, custom PC builds, CCTV installations, and workflow completions.
            </p>
          </div>

          <div className="admin-view-actions" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {!isInventoryStaff && (
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => setIsCreateModalOpen(true)}
              >
                + Create Sales Order
              </button>
            )}

            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setIsLiveRegisterOpen(true)}
            >
              📋 Live Orders Register
            </button>

            <button
              type="button"
              className="btn-outline btn-sm"
              onClick={() => setIsExportModalOpen(true)}
            >
              📊 Monthly Sales Report
            </button>

            {['superadmin', 'admin', 'account'].includes(adminUser?.role) && (
              <button
                type="button"
                className="btn-outline btn-sm admin-business-btn"
                onClick={() => setIsBusinessAnalyticsOpen(true)}
                title="Open Monthly Business Analytics and Performance Review"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
              >
                <span>📈</span>
                <span>Business</span>
              </button>
            )}
          </div>
        </div>

        {/* Toast Alert */}
        {toast && (
          <div
            className={`admin-banner-disclaimer`}
            style={{
              borderColor: toast.type === 'error' ? '#ef4444' : '#10b981',
              background: toast.type === 'error' ? '#fee2e2' : '#dcfce7',
              color: toast.type === 'error' ? '#b91c1c' : '#15803d',
              marginBottom: '16px'
            }}
          >
            {toast.text}
          </div>
        )}

        {/* Error Banner */}
        {ordersError && (
          <div className="admin-banner-disclaimer" style={{ borderColor: '#ef4444', color: '#b91c1c', marginBottom: '16px' }}>
            <strong>Database Error:</strong> {ordersError}
          </div>
        )}



        {/* Metrics Cards */}
        <div className="admin-summary-grid four-cards" style={{ marginBottom: '24px' }}>
          {/* Card 1: Active Orders */}
          <div className="admin-stat-card">
            <div className="stat-card-icon blue">🛒</div>
            <div className="stat-card-content">
              <span className="stat-label">Active Orders</span>
              <div className="stat-number-wrap">
                <span className="stat-number">{metrics.active}</span>
                <span className="stat-badge blue" style={{ background: '#eff6ff', color: '#1d4ed8' }}>
                  Live
                </span>
              </div>
              <span className="stat-subtext">
                New & Processing (All Live Work)
              </span>
            </div>
          </div>

          {/* Card 2: Pending Review */}
          <div className="admin-stat-card">
            <div className="stat-card-icon amber">⏳</div>
            <div className="stat-card-content">
              <span className="stat-label">Pending Review</span>
              <div className="stat-number-wrap">
                <span className="stat-number" style={{ color: metrics.pending > 0 ? '#b45309' : '#0f172a' }}>
                  {metrics.pending}
                </span>
                {metrics.pending > 0 && (
                  <span className="stat-badge amber" style={{ background: '#fffbeb', color: '#b45309' }}>
                    Action Required
                  </span>
                )}
              </div>
              <span className="stat-subtext">
                Awaiting Head Approval
              </span>
            </div>
          </div>

          {/* Card 3: Completed Sales */}
          <div className="admin-stat-card">
            <div className="stat-card-icon green">✓</div>
            <div className="stat-card-content">
              <span className="stat-label">Completed Sales</span>
              <div className="stat-number-wrap">
                <span className="stat-number" style={{ color: '#15803d' }}>
                  {metrics.completed}
                </span>
                <span className="stat-badge green" style={{ background: '#ecfdf5', color: '#059669' }}>
                  Archived
                </span>
              </div>
              <span className="stat-subtext">
                Approved in {MONTH_NAMES[currentCalendarMonth]} {currentCalendarYear}
              </span>
            </div>
          </div>

          {/* Card 4: Total Completed Revenue */}
          <div className="admin-stat-card">
            <div className="stat-card-icon purple">₹</div>
            <div className="stat-card-content">
              <span className="stat-label">Total Completed Revenue</span>
              <div className="stat-number-wrap">
                <span className="stat-number" style={{ fontSize: '1.45rem', color: '#0f172a' }}>
                  ₹{metrics.revenue.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
              <span className="stat-subtext">
                Finalized Sales in {MONTH_NAMES[currentCalendarMonth]} {currentCalendarYear}
              </span>
            </div>
          </div>
        </div>

        {/* Workflow Tabs */}
        <div style={{ display: 'flex', borderBottom: '1px solid #e2e8f0', marginBottom: '16px', gap: '8px' }}>
          <button
            type="button"
            className={`tab-btn ${activeTab === 'active' ? 'active' : ''}`}
            onClick={() => setActiveTab('active')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'active' ? '#0284c7' : '#64748b',
              borderBottom: activeTab === 'active' ? '2px solid #0284c7' : 'none'
            }}
          >
            Active Orders ({cycleOrders.filter((o) => ['new', 'processing'].includes(o.status)).length})
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'pending' ? 'active' : ''}`}
            onClick={() => setActiveTab('pending')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'pending' ? '#0284c7' : '#64748b',
              borderBottom: activeTab === 'pending' ? '2px solid #0284c7' : 'none'
            }}
          >
            Completion Pending ({cycleOrders.filter((o) => o.status === 'completion_requested').length})
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'completed' ? 'active' : ''}`}
            onClick={() => setActiveTab('completed')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'completed' ? '#0284c7' : '#64748b',
              borderBottom: activeTab === 'completed' ? '2px solid #0284c7' : 'none'
            }}
          >
            Completed History ({cycleOrders.filter((o) => o.status === 'completed').length})
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'cancelled' ? 'active' : ''}`}
            onClick={() => setActiveTab('cancelled')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'cancelled' ? '#0284c7' : '#64748b',
              borderBottom: activeTab === 'cancelled' ? '2px solid #0284c7' : 'none'
            }}
          >
            Cancelled ({cycleOrders.filter((o) => o.status === 'cancelled' && !o.is_in_bin && !o.is_removed).length})
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'bin' ? 'active' : ''}`}
            onClick={() => setActiveTab('bin')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'bin' ? '#e11d48' : '#64748b',
              borderBottom: activeTab === 'bin' ? '2px solid #e11d48' : 'none'
            }}
          >
            🗑️ Removed (Bin) ({cycleOrders.filter((o) => o.is_in_bin || o.is_removed).length})
          </button>

          <button
            type="button"
            className={`tab-btn ${activeTab === 'all' ? 'active' : ''}`}
            onClick={() => setActiveTab('all')}
            style={{
              padding: '8px 16px',
              border: 'none',
              background: 'none',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              color: activeTab === 'all' ? '#0284c7' : '#64748b',
              borderBottom: activeTab === 'all' ? '2px solid #0284c7' : 'none'
            }}
          >
            All Cycle Orders ({cycleOrders.length})
          </button>
        </div>

        {/* Filters Bar */}
        <div style={{ display: 'flex', gap: '12px', marginBottom: '16px', flexWrap: 'wrap' }}>
          <input
            type="text"
            className="form-input"
            style={{ maxWidth: '320px' }}
            placeholder="Search order ref, customer, phone..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />

          <select
            className="form-select"
            style={{ maxWidth: '180px' }}
            value={paymentFilter}
            onChange={(e) => setPaymentFilter(e.target.value)}
          >
            <option value="all">All Payments</option>
            <option value="pending">Pending</option>
            <option value="partial">Partial</option>
            <option value="paid">Received</option>
          </select>

          {canViewFollowups && (
            <>
              <select
                className="form-select"
                aria-label="Filter by payment follow-up status"
                style={{ maxWidth: '220px' }}
                value={followupFilter}
                onChange={(e) => setFollowupFilter(e.target.value)}
              >
                <option value="all">All Follow-ups</option>
                <option value="unresolved">Pending Action ({followupAlertCounts.unresolved})</option>
                <option value="due_today">Follow-up Today ({followupAlertCounts.dueToday})</option>
                <option value="overdue">Overdue Promises ({followupAlertCounts.overdue})</option>
                <option value="has_promise">Has Active Promise</option>
              </select>

              {followupAlertCounts.unresolved > 0 && (
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={() => setFollowupFilter((prev) => (prev === 'unresolved' ? 'all' : 'unresolved'))}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    borderRadius: '999px',
                    padding: '6px 12px',
                    fontSize: '12px',
                    fontWeight: 600,
                    background: followupFilter === 'unresolved' ? '#fee2e2' : '#fff5f5',
                    borderColor: '#f87171',
                    color: '#991b1b'
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      background: '#dc2626',
                      display: 'inline-block'
                    }}
                  />
                  <span>Pending Follow-up ({followupAlertCounts.unresolved})</span>
                </button>
              )}

              {followupAlertCounts.dueToday > 0 && (
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={() => setFollowupFilter((prev) => (prev === 'due_today' ? 'all' : 'due_today'))}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    borderRadius: '999px',
                    padding: '6px 12px',
                    fontSize: '12px',
                    fontWeight: 600,
                    background: followupFilter === 'due_today' ? '#fee2e2' : '#fff5f5',
                    borderColor: '#fca5a5',
                    color: '#991b1b'
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      background: '#dc2626',
                      display: 'inline-block'
                    }}
                  />
                  <span>Follow-up Today ({followupAlertCounts.dueToday})</span>
                </button>
              )}

              {followupAlertCounts.overdue > 0 && (
                <button
                  type="button"
                  className="btn-outline btn-sm"
                  onClick={() => setFollowupFilter((prev) => (prev === 'overdue' ? 'all' : 'overdue'))}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    borderRadius: '999px',
                    padding: '6px 12px',
                    fontSize: '12px',
                    fontWeight: 600,
                    background: followupFilter === 'overdue' ? '#fef2f2' : '#ffffff',
                    borderColor: '#ef4444',
                    color: '#b91c1c'
                  }}
                >
                  <span>⚠️ Overdue ({followupAlertCounts.overdue})</span>
                </button>
              )}
            </>
          )}
        </div>

        {/* Orders Table Container */}
        <div
          className="admin-table-container orders-table-wrap"
          style={{
            background: '#fff',
            border: '1px solid #e2e8f0',
            borderRadius: '10px',
            boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
            overflowX: 'auto',
            WebkitOverflowScrolling: 'touch',
            width: '100%',
            maxWidth: '100%'
          }}
        >
          {/* Desktop Table View */}
          <div className="admin-orders-table-desktop" style={{ width: '100%' }}>
            <table className="admin-data-table" style={{ width: '100%', minWidth: canViewFollowups ? '1220px' : '1100px', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.04em', color: '#64748b' }}>
                <tr>
                  <th style={{ padding: '12px 14px', minWidth: '150px', fontWeight: 700 }}>Order</th>
                  <th style={{ padding: '12px 14px', minWidth: '110px', fontWeight: 700 }}>Order Date</th>
                  <th style={{ padding: '12px 14px', minWidth: '150px', fontWeight: 700 }}>Customer</th>
                  <th style={{ padding: '12px 14px', minWidth: '140px', fontWeight: 700 }}>Contact</th>
                  <th style={{ padding: '12px 14px', textAlign: 'right', minWidth: '105px', fontWeight: 700 }}>Total (₹)</th>
                  <th style={{ padding: '12px 14px', textAlign: 'right', minWidth: '105px', fontWeight: 700 }}>Received (₹)</th>
                  <th style={{ padding: '12px 14px', textAlign: 'center', minWidth: '95px', fontWeight: 700 }}>Payment</th>
                  {canViewFollowups && (
                    <th style={{ padding: '12px 14px', textAlign: 'center', minWidth: '185px', fontWeight: 700 }}>
                      Follow-up / Due
                    </th>
                  )}
                  <th style={{ padding: '12px 14px', textAlign: 'center', minWidth: '110px', fontWeight: 700 }}>Status</th>
                  <th style={{ padding: '12px 14px', textAlign: 'center', minWidth: '130px', fontWeight: 700, position: 'sticky', right: 0, background: '#f8fafc', boxShadow: '-2px 0 5px rgba(0,0,0,0.05)', zIndex: 2 }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {isLoadingOrders ? (
                  <tr>
                    <td colSpan={canViewFollowups ? 10 : 9} style={{ textAlign: 'center', padding: '40px', color: '#64748b' }}>
                      Loading sales orders from database...
                    </td>
                  </tr>
                ) : filteredOrders.length === 0 ? (
                  <tr>
                    <td colSpan={canViewFollowups ? 10 : 9} style={{ textAlign: 'center', padding: '40px', color: '#64748b' }}>
                      No sales orders found in this view.
                    </td>
                  </tr>
                ) : (
                  (activeTab === 'completed'
                    ? completedOrderRows
                    : filteredOrders.map((o) => ({ type: 'item', key: o.id, item: o }))
                  ).map((row) => {
                    if (row.type === 'heading') {
                      return (
                        <tr key={row.key} className="ars-month-group-row">
                          <td colSpan={canViewFollowups ? 10 : 9}>{row.label}</td>
                        </tr>
                      )
                    }
                    const o = row.item
                    const dateParts = formatDateTimeParts(o.created_at)
                    const followupSummary = canViewFollowups ? computePaymentFollowupSummary(o) : null
                    const followupPill = canViewFollowups ? getFollowupListPillInfo(followupSummary) : null
                    const showReminderDot = Boolean(
                      canViewFollowups && (followupSummary?.is_followup_due_today || followupSummary?.is_promise_overdue)
                    )
                    return (
                      <tr
                        key={o.id}
                        style={{ borderBottom: '1px solid #f1f5f9', cursor: 'pointer' }}
                        onClick={() => setSelectedOrder(o)}
                      >
                        <td style={{ padding: '12px 14px', fontWeight: 600, color: '#0284c7' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                            {showReminderDot && (
                              <span
                                className="order-followup-due-dot"
                                title={
                                  followupSummary?.is_promise_overdue
                                    ? 'Payment promise overdue (IST)'
                                    : 'Payment follow-up required today (IST)'
                                }
                                aria-label={
                                  followupSummary?.is_promise_overdue
                                    ? 'Payment promise overdue'
                                    : 'Payment follow-up required today'
                                }
                                style={{
                                  width: '9px',
                                  height: '9px',
                                  borderRadius: '50%',
                                  background: '#dc2626',
                                  boxShadow: '0 0 0 2px #fee2e2',
                                  flexShrink: 0,
                                  display: 'inline-block'
                                }}
                              />
                            )}
                            <span>{o.order_number || o.id}</span>
                          </div>
                        </td>
                        <td style={{ padding: '12px 14px', color: '#64748b' }}>
                          <div>{dateParts.date}</div>
                          {o.completion_approved_at && (
                            <div style={{ fontSize: '11px', color: '#166534', marginTop: '2px', fontWeight: 500 }}>
                              Approved: {formatDateTimeParts(o.completion_approved_at).date}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '12px 14px', fontWeight: 500, color: '#0f172a' }}>
                          {o.customer_name}
                        </td>
                        <td style={{ padding: '12px 14px', color: '#64748b' }}>
                          {o.contact_info}
                        </td>
                        <td style={{ padding: '12px 14px', textAlign: 'right', fontWeight: 600 }}>
                          ₹{Number(o.total_amount).toFixed(2)}
                        </td>
                        <td style={{ padding: '12px 14px', textAlign: 'right', color: '#15803d' }}>
                          ₹{Number(o.paid_amount).toFixed(2)}
                        </td>
                        <td style={{ padding: '13px 14px', textAlign: 'center' }}>
                          <span
                            style={{
                              display: 'inline-block',
                              padding: '3px 9px',
                              borderRadius: '999px',
                              fontSize: '11px',
                              fontWeight: 600,
                              background: o.payment_status === 'paid' ? '#dcfce7' : o.payment_status === 'partial' ? '#fef3c7' : '#fee2e2',
                              color: o.payment_status === 'paid' ? '#166534' : o.payment_status === 'partial' ? '#92400e' : '#991b1b'
                            }}
                          >
                            {o.payment_status === 'paid' ? 'RECEIVED' : (o.payment_status || 'pending').toUpperCase()}
                          </span>
                        </td>
                        {canViewFollowups && (
                          <td style={{ padding: '13px 14px', textAlign: 'center' }}>
                            {followupPill ? (
                              <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: '3px' }}>
                                <span
                                  className={
                                    followupPill.variant === 'overdue'
                                      ? 'order-promise-overdue-badge'
                                      : `order-followup-pill-${followupPill.variant}`
                                  }
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    fontSize: '11.5px',
                                    background: followupPill.bg,
                                    color: followupPill.color,
                                    border: followupPill.border,
                                    padding: '4px 10px',
                                    borderRadius: '8px',
                                    fontWeight: 600,
                                    whiteSpace: 'nowrap'
                                  }}
                                  title={followupPill.text}
                                >
                                  <span
                                    aria-hidden="true"
                                    style={{
                                      width: '6px',
                                      height: '6px',
                                      borderRadius: '50%',
                                      background: followupPill.dotColor,
                                      flexShrink: 0,
                                      display: 'inline-block'
                                    }}
                                  />
                                  <span>{followupPill.text}</span>
                                </span>
                                {followupSummary?.latest_promised_amount != null && (
                                  <span style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 500 }}>
                                    Promised: ₹{Number(followupSummary.latest_promised_amount).toFixed(2)}
                                  </span>
                                )}
                              </div>
                            ) : followupSummary?.is_eligible ? (
                              <span
                                style={{
                                  display: 'inline-block',
                                  fontSize: '11px',
                                  color: '#64748b',
                                  background: '#f8fafc',
                                  border: '1px solid #e2e8f0',
                                  padding: '3px 9px',
                                  borderRadius: '8px',
                                  fontWeight: 500,
                                  whiteSpace: 'nowrap'
                                }}
                                title="Open Order Details to schedule a payment follow-up"
                              >
                                Not Scheduled
                              </span>
                            ) : (
                              <span style={{ color: '#94a3b8', fontSize: '12px' }}>—</span>
                            )}
                          </td>
                        )}
                        <td style={{ padding: '12px 14px', textAlign: 'center' }}>
                          <span
                            style={{
                              display: 'inline-block',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              fontSize: '11px',
                              fontWeight: 600,
                              background: o.status === 'completed' ? '#dcfce7' : o.status === 'cancelled' ? '#f1f5f9' : '#e0f2fe',
                              color: o.status === 'completed' ? '#166534' : o.status === 'cancelled' ? '#64748b' : '#0369a1'
                            }}
                          >
                            {o.status}
                          </span>
                          {o.deletion_requested_at && !o.is_in_bin && (
                            <span style={{ display: 'block', marginTop: '3px', fontSize: '10px', background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>
                              ⚠️ Delete Req
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '10px 14px', textAlign: 'center', minWidth: '130px', position: 'sticky', right: 0, background: '#ffffff', boxShadow: '-2px 0 5px rgba(0,0,0,0.05)', zIndex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                            {o.is_in_bin || o.is_removed ? (
                              isSuperadmin && (
                                <button
                                  type="button"
                                  className="btn-outline btn-sm"
                                  style={{ padding: '4px 8px', color: '#16a34a', borderColor: '#86efac', fontSize: '12px', fontWeight: 600 }}
                                  onClick={(e) => handleRestoreFromBin(o, e)}
                                  title="Restore Order from Bin"
                                >
                                  ♻️ Restore
                                </button>
                              )
                            ) : null}
                            <button
                              type="button"
                              className="btn-outline btn-sm view-details-btn"
                              style={{
                                padding: '5px 12px',
                                color: '#0284c7',
                                borderColor: '#bae6fd',
                                background: '#f0f9ff',
                                fontSize: '12px',
                                fontWeight: 600,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                              onClick={(e) => {
                                e.stopPropagation()
                                setSelectedOrder(o)
                              }}
                              title={`Inspect full details and actions for ${o.order_number || o.id}`}
                            >
                              <span>👁️</span>
                              <span>View Details</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile Orders Cards View */}
          <div className="admin-orders-cards-mobile" style={{ padding: '12px' }}>
            {isLoadingOrders ? (
              <div style={{ textAlign: 'center', padding: '30px', color: '#64748b' }}>
                Loading sales orders from database...
              </div>
            ) : filteredOrders.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '30px', color: '#64748b' }}>
                No sales orders found in this view.
              </div>
            ) : (
              (activeTab === 'completed'
                ? completedOrderRows
                : filteredOrders.map((o) => ({ type: 'item', key: o.id, item: o }))
              ).map((row) => {
                if (row.type === 'heading') {
                  return (
                    <div key={row.key} className="ars-month-group-heading">
                      {row.label}
                    </div>
                  )
                }
                const o = row.item
                const dateParts = formatDateTimeParts(o.created_at)
                const followupSummary = canViewFollowups ? computePaymentFollowupSummary(o) : null
                const followupPill = canViewFollowups ? getFollowupListPillInfo(followupSummary) : null
                const showReminderDot = Boolean(
                  canViewFollowups && (followupSummary?.is_followup_due_today || followupSummary?.is_promise_overdue)
                )
                return (
                  <div key={o.id} className="admin-order-card-mobile" onClick={() => setSelectedOrder(o)}>
                    <div className="admin-order-card-mobile-top">
                      <div>
                        <span style={{ fontWeight: 700, fontSize: '0.95rem', color: '#0284c7', display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                          {showReminderDot && (
                            <span
                              className="order-followup-due-dot"
                              title={
                                followupSummary?.is_promise_overdue
                                  ? 'Payment promise overdue (IST)'
                                  : 'Payment follow-up required today (IST)'
                              }
                              aria-label={
                                followupSummary?.is_promise_overdue
                                  ? 'Payment promise overdue'
                                  : 'Payment follow-up required today'
                              }
                              style={{
                                width: '9px',
                                height: '9px',
                                borderRadius: '50%',
                                background: '#dc2626',
                                boxShadow: '0 0 0 2px #fee2e2',
                                flexShrink: 0,
                                display: 'inline-block'
                              }}
                            />
                          )}
                          <span>{o.order_number || o.id}</span>
                        </span>
                        <span style={{ display: 'block', fontSize: '0.75rem', color: '#64748b', marginTop: '2px' }}>
                          Created: {dateParts.date}
                        </span>
                        {o.completion_approved_at && (
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#166534', marginTop: '1px', fontWeight: 500 }}>
                            Approved: {formatDateTimeParts(o.completion_approved_at).date}
                          </span>
                        )}
                        {o.assigned_engineer_name && (
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#0369a1', marginTop: '1px', fontWeight: 500 }}>
                            Engineer: {o.assigned_engineer_name}
                          </span>
                        )}
                      </div>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 600,
                          background: o.status === 'completed' ? '#dcfce7' : o.status === 'cancelled' ? '#f1f5f9' : '#e0f2fe',
                          color: o.status === 'completed' ? '#166534' : o.status === 'cancelled' ? '#64748b' : '#0369a1'
                        }}
                      >
                        {o.status}
                      </span>
                    </div>

                    <div className="admin-order-card-mobile-meta">
                      <div><strong>Customer:</strong> {o.customer_name}</div>
                      <div><strong>Contact:</strong> {o.contact_info}</div>
                    </div>

                    <div className="admin-order-card-mobile-finance">
                      <div>
                        <span style={{ fontSize: '0.75rem', color: '#64748b', display: 'block' }}>Total</span>
                        <strong style={{ fontSize: '0.92rem', color: '#0f172a' }}>₹{Number(o.total_amount).toFixed(2)}</strong>
                      </div>
                      <div>
                        <span style={{ fontSize: '0.75rem', color: '#64748b', display: 'block' }}>Received</span>
                        <strong style={{ fontSize: '0.92rem', color: '#15803d' }}>₹{Number(o.paid_amount).toFixed(2)}</strong>
                      </div>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 600,
                          background: o.payment_status === 'paid' ? '#dcfce7' : o.payment_status === 'partial' ? '#fef3c7' : '#fee2e2',
                          color: o.payment_status === 'paid' ? '#166534' : o.payment_status === 'partial' ? '#92400e' : '#991b1b'
                        }}
                      >
                        {o.payment_status === 'paid' ? 'RECEIVED' : (o.payment_status || 'pending').toUpperCase()}
                      </span>
                    </div>

                    {canViewFollowups && (followupPill || followupSummary?.is_eligible) && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
                        {followupPill ? (
                          <span
                            className={
                              followupPill.variant === 'overdue'
                                ? 'order-promise-overdue-badge'
                                : `order-followup-pill-${followupPill.variant}`
                            }
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '11.5px',
                              background: followupPill.bg,
                              color: followupPill.color,
                              border: followupPill.border,
                              padding: '4px 10px',
                              borderRadius: '8px',
                              fontWeight: 600
                            }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '50%',
                                background: followupPill.dotColor,
                                flexShrink: 0,
                                display: 'inline-block'
                              }}
                            />
                            <span>{followupPill.text}</span>
                          </span>
                        ) : (
                          <span
                            style={{
                              fontSize: '11px',
                              color: '#64748b',
                              background: '#f8fafc',
                              border: '1px solid #e2e8f0',
                              padding: '3px 9px',
                              borderRadius: '8px',
                              fontWeight: 500
                            }}
                          >
                            Follow-up: Not Scheduled
                          </span>
                        )}
                      </div>
                    )}

                    {/* Mobile Clean View Details Action */}
                    <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                      {o.is_in_bin || o.is_removed ? (
                        isSuperadmin && (
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            style={{ padding: '5px 10px', color: '#16a34a', borderColor: '#86efac', fontSize: '12px', fontWeight: 600 }}
                            onClick={(e) => handleRestoreFromBin(o, e)}
                            title="Restore Order from Bin"
                          >
                            ♻️ Restore
                          </button>
                        )
                      ) : null}
                      <button
                        type="button"
                        className="btn-outline btn-sm view-details-btn"
                        style={{
                          width: '100%',
                          minHeight: '38px',
                          color: '#0284c7',
                          borderColor: '#bae6fd',
                          background: '#f0f9ff',
                          fontSize: '13px',
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px'
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedOrder(o)
                        }}
                      >
                        <span>👁️</span>
                        <span>View Details</span>
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Order Details Modal */}
        {selectedOrder && (() => {
          const displayOrder = orders.find((o) => o.id === selectedOrder.id) || selectedOrder
          const currentBal = Math.max(0, Number(displayOrder.total_amount) - Number(displayOrder.paid_amount))
          const custPhone = resolveCustomerPhone(displayOrder)
          const isCustWhatsAppValid = Boolean(normalizeIndianPhoneForWhatsApp(custPhone))
          const custEmail = resolveCustomerEmail(displayOrder)
          const isCustEmailValid = Boolean(custEmail)
          return (
            <div
              className="admin-modal-backdrop"
              onClick={handleCloseOrderDetails}
              role="dialog"
              aria-modal="true"
              aria-labelledby="order-details-title"
            >
              <div
                className="admin-modal-dialog order-details-dialog enquiry-details-dialog"
                onClick={(e) => e.stopPropagation()}
                style={{
                  maxWidth: '820px',
                  width: 'min(820px, calc(100vw - 20px))',
                  maxHeight: 'min(92vh, calc(100dvh - 24px))',
                  display: 'flex',
                  flexDirection: 'column'
                }}
              >
                {/* Header */}
                <div className="admin-modal-header" style={{ position: 'sticky', top: 0, background: '#ffffff', zIndex: 10, borderBottom: '1px solid #e2e8f0', padding: '16px 20px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <h2 id="order-details-title" className="admin-modal-title" style={{ margin: 0, fontSize: '1.2rem', fontWeight: 700 }}>
                        Order {displayOrder.order_number || displayOrder.id}
                      </h2>
                      <span
                        className="enquiry-status-chip modal-status-badge"
                        style={{
                          padding: '2px 10px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 700,
                          background: displayOrder.status === 'completed' ? '#dcfce7' : displayOrder.status === 'cancelled' ? '#f1f5f9' : '#e0f2fe',
                          color: displayOrder.status === 'completed' ? '#166534' : displayOrder.status === 'cancelled' ? '#64748b' : '#0369a1',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px'
                        }}
                      >
                        <span
                          style={{
                            width: '7px',
                            height: '7px',
                            borderRadius: '50%',
                            background: displayOrder.status === 'completed' ? '#16a34a' : displayOrder.status === 'cancelled' ? '#64748b' : '#0284c7'
                          }}
                        ></span>
                        STATUS: {displayOrder.status.toUpperCase()}
                      </span>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 700,
                          background: displayOrder.payment_status === 'paid' ? '#dcfce7' : displayOrder.payment_status === 'partial' ? '#fef3c7' : '#fee2e2',
                          color: displayOrder.payment_status === 'paid' ? '#166534' : displayOrder.payment_status === 'partial' ? '#92400e' : '#991b1b'
                        }}
                      >
                        PAYMENT: {displayOrder.payment_status === 'paid' ? 'RECEIVED' : (displayOrder.payment_status || 'pending').toUpperCase()}
                      </span>
                      {/* Super Admin Approval State Indicator */}
                      {(displayOrder.completion_approved_at || displayOrder.status === 'completed') ? (
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 700,
                            background: isSuperadmin ? '#fef3c7' : '#f1f5f9',
                            color: isSuperadmin ? '#92400e' : '#475569',
                            border: isSuperadmin ? '1px solid #fde68a' : '1px solid #cbd5e1'
                          }}
                        >
                          {isSuperadmin ? '✓ Approved (Super Admin Correction)' : '🔒 Approved — Editing Restricted'}
                        </span>
                      ) : (
                        displayOrder.status !== 'cancelled' && (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '999px',
                              fontSize: '11px',
                              fontWeight: 700,
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              border: '1px solid #bfdbfe'
                            }}
                          >
                            ⏳ Awaiting Super Admin Approval
                          </span>
                        )
                      )}
                      {(displayOrder.is_in_bin || displayOrder.is_removed) && (
                        <span style={{ background: '#fee2e2', color: '#991b1b', padding: '2px 8px', borderRadius: '10px', fontSize: '0.78rem', fontWeight: 600 }}>
                          🗑️ In Bin
                        </span>
                      )}
                      {displayOrder.deletion_requested_at && !displayOrder.is_in_bin && (
                        <span style={{ background: '#fef3c7', color: '#92400e', border: '1px solid #fcd34d', padding: '2px 8px', borderRadius: '10px', fontSize: '0.78rem', fontWeight: 600 }}>
                          ⚠️ Deletion Requested
                        </span>
                      )}
                    </div>
                    <span className="modal-subtitle-note" style={{ fontSize: '0.8rem', color: '#64748b', marginTop: '4px', display: 'block' }}>
                      Created on {formatDateTimeParts(displayOrder.created_at).date} {formatDateTimeParts(displayOrder.created_at).time}
                      {displayOrder.created_by_name && ` by ${displayOrder.created_by_name}`}
                      {` | UUID: ${displayOrder.id}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="modal-close-btn"
                    onClick={handleCloseOrderDetails}
                    aria-label="Close order details"
                  >
                    ✕
                  </button>
                </div>

                {/* Scrollable Body */}
                <div className="admin-modal-body enquiry-modal-body" style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '16px 20px' }}>
                  {/* Deletion Request Review Banner */}
                  {displayOrder.deletion_requested_at && !displayOrder.is_in_bin && (
                    <div
                      style={{
                        marginBottom: '16px',
                        padding: '12px 16px',
                        background: '#fffbeb',
                        border: '1px solid #fcd34d',
                        borderRadius: '8px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '12px',
                        flexWrap: 'wrap'
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.88rem', color: '#92400e', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span>⚠️</span>
                          <span>Order Deletion Requested</span>
                        </div>
                        <div style={{ fontSize: '0.8rem', color: '#78350f', marginTop: '2px' }}>
                          Category: <strong>{displayOrder.removal_category || 'Customer Cancelled'}</strong> | Reason: <em>"{displayOrder.deletion_reason || 'No specific reason provided'}"</em>
                        </div>
                      </div>
                      {isSuperadmin && (
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            style={{ background: '#dc2626', borderColor: '#b91c1c' }}
                            onClick={() => handleReviewDeletion(displayOrder.id, 'approved')}
                          >
                            Approve (Move to Bin)
                          </button>
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            onClick={() => handleReviewDeletion(displayOrder.id, 'rejected')}
                          >
                            Reject Request
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Section: Primary Order Actions Toolbar (Matching Enquiries Detail View) */}
                  <div
                    className="order-actions-toolbar"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      flexWrap: 'wrap',
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: '8px',
                      padding: '12px 16px',
                      marginBottom: '16px'
                    }}
                  >
                    {/* Left: Management Actions (Edit, Delete/Restore) */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      {/* Edit Order Action or Permission Explanation */}
                      {(() => {
                        const isOrderApproved = Boolean(displayOrder.completion_approved_at || displayOrder.status === 'completed')
                        const canEditThisOrder = !displayOrder.is_in_bin && !displayOrder.is_removed && displayOrder.status !== 'cancelled' && (isSuperadmin || (!isOrderApproved && isOrderEditor))

                        if (canEditThisOrder) {
                          return (
                            <button
                              type="button"
                              id="order-details-edit-btn"
                              className="btn-outline btn-sm edit-order-action-btn"
                              style={{
                                padding: '6px 14px',
                                fontWeight: 600,
                                color: '#0284c7',
                                borderColor: '#7dd3fc',
                                background: '#ffffff',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                fontSize: '0.84rem'
                              }}
                              onClick={() => setEditingOrder(displayOrder)}
                              title={isSuperadmin && isOrderApproved ? 'Privileged Super Admin correction with audit log' : 'Edit order items, customer information, pricing, or payment details'}
                            >
                              <span>✏️</span>
                              <span>{isSuperadmin && isOrderApproved ? 'Super Admin Correction' : 'Edit Order'}</span>
                            </button>
                          )
                        }

                        if (!displayOrder.is_in_bin && !displayOrder.is_removed && displayOrder.status !== 'cancelled') {
                          if (isOrderApproved && !isSuperadmin) {
                            return (
                              <span
                                id="order-details-edit-restricted-notice"
                                style={{
                                  fontSize: '0.82rem',
                                  fontWeight: 600,
                                  color: '#475569',
                                  background: '#f1f5f9',
                                  border: '1px solid #cbd5e1',
                                  padding: '5px 12px',
                                  borderRadius: '6px',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px'
                                }}
                                title="Order has been approved by the Super Admin and cannot be edited by ordinary staff."
                              >
                                <span>🔒</span>
                                <span>Approved — Editing Restricted</span>
                              </span>
                            )
                          }
                          if (!isOrderEditor && !isSuperadmin) {
                            return (
                              <span
                                id="order-details-readonly-notice"
                                style={{
                                  fontSize: '0.82rem',
                                  fontWeight: 600,
                                  color: '#64748b',
                                  background: '#f8fafc',
                                  border: '1px solid #e2e8f0',
                                  padding: '5px 12px',
                                  borderRadius: '6px',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px'
                                }}
                                title="Order editing prior to Super Admin approval is permitted exclusively for HR, Accountant, and Technical roles."
                              >
                                <span>👁️</span>
                                <span>Read-Only (HR, Accountant & Technical Only)</span>
                              </span>
                            )
                          }
                        }
                        return null
                      })()}

                      {/* Delete Order (Opens Confirmation Modal) */}
                      {displayOrder.is_in_bin || displayOrder.is_removed ? (
                        isSuperadmin && (
                          <button
                            type="button"
                            id="order-details-restore-btn"
                            className="btn-outline btn-sm restore-order-action-btn"
                            style={{
                              padding: '6px 14px',
                              fontWeight: 600,
                              color: '#16a34a',
                              borderColor: '#86efac',
                              background: '#ffffff',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '0.84rem'
                            }}
                            onClick={(e) => handleRestoreFromBin(displayOrder, e)}
                            title="Restore Order from Bin to active status"
                          >
                            <span>♻️</span>
                            <span>Restore Order</span>
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          id="order-details-delete-btn"
                          className="btn-outline btn-sm delete-order-action-btn"
                          style={{
                            padding: '6px 14px',
                            fontWeight: 600,
                            color: '#dc2626',
                            borderColor: '#fca5a5',
                            background: '#fef2f2',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            fontSize: '0.84rem'
                          }}
                          onClick={(e) => handleOpenDeletionModal(displayOrder, e)}
                          title={isSuperadmin ? 'Remove Order to Bin with mandatory confirmation' : 'Request Order Deletion with mandatory confirmation'}
                        >
                          <span>🗑️</span>
                          <span>Delete Order</span>
                        </button>
                      )}
                    </div>

                    {/* Right: WhatsApp actions and Payment Recording */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      {/* WhatsApp Copy (Prominent One-Click Copy) */}
                      <button
                        type="button"
                        id="order-details-whatsapp-copy-btn"
                        className="btn-outline btn-sm whatsapp-copy-action-btn"
                        onClick={() => handleCustomerCopy(displayOrder)}
                        title="Copy complete, WhatsApp-ready order summary with customer, item, and payment breakdown"
                        style={{
                          padding: '6px 14px',
                          fontWeight: 600,
                          color: copyFeedback ? '#ffffff' : '#15803d',
                          borderColor: copyFeedback ? '#16a34a' : '#86efac',
                          background: copyFeedback ? '#16a34a' : '#f0fdf4',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '0.84rem',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <span>{copyFeedback ? '✓' : '📋'}</span>
                        <span>{copyFeedback ? 'WhatsApp Order Copied!' : 'WhatsApp Copy'}</span>
                      </button>

                      {/* Direct Customer WhatsApp Dispatch */}
                      <button
                        type="button"
                        className="btn-outline btn-sm"
                        onClick={() => handleCustomerWhatsApp(displayOrder)}
                        disabled={!isCustWhatsAppValid}
                        title={
                          isCustWhatsAppValid
                            ? `Open WhatsApp to dispatch order to ${custPhone}`
                            : 'No valid customer WhatsApp number registered'
                        }
                        style={{
                          padding: '6px 12px',
                          fontWeight: 600,
                          color: isCustWhatsAppValid ? '#16a34a' : '#94a3b8',
                          borderColor: isCustWhatsAppValid ? '#86efac' : '#cbd5e1',
                          background: '#ffffff',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '0.84rem',
                          cursor: isCustWhatsAppValid ? 'pointer' : 'not-allowed'
                        }}
                      >
                        <span>💬</span>
                        <span>WhatsApp Customer</span>
                      </button>

                      {/* Update / Record Payment Action */}
                      {currentBal > 0 && displayOrder.status !== 'cancelled' && !isInventoryStaff && (
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          onClick={() => handleOpenPaymentModal(displayOrder)}
                          style={{
                            padding: '6px 14px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            fontSize: '0.84rem'
                          }}
                        >
                          <span>💳</span>
                          <span>Record Payment</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Contextual Status Alerts (Matching Enquiries Detail Layout) */}
                  {/* Soft-Removed / Bin Notice */}
                  {(displayOrder.is_in_bin || displayOrder.is_removed) && (
                    <div style={{ background: '#fef2f2', border: '1px solid #fecaca', padding: '12px 16px', borderRadius: '8px', marginBottom: '14px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                        <span style={{ fontSize: '0.85rem', color: '#991b1b', fontWeight: 700 }}>
                          🚫 Soft-Removed Record in Bin ({displayOrder.removal_category ? displayOrder.removal_category.replace('_', ' ').toUpperCase() : 'CANCELLED / REMOVED'})
                        </span>
                        {isSuperadmin && (
                          <button
                            type="button"
                            className="btn-outline btn-sm"
                            onClick={(e) => handleRestoreFromBin(displayOrder, e)}
                            style={{ borderColor: '#0d9488', color: '#0d9488', fontSize: '0.8rem', padding: '3px 8px', background: '#ffffff' }}
                          >
                            🔄 Restore to Active
                          </button>
                        )}
                      </div>
                      <div style={{ color: '#b91c1c', fontSize: '0.82rem', marginTop: '4px' }}>
                        Removed by <strong>{displayOrder.removed_by_name || 'Admin'}</strong> on {formatDateTimeParts(displayOrder.removed_at).date}
                      </div>
                      <div style={{ color: '#7f1d1d', fontSize: '0.85rem', marginTop: '6px' }}>
                        <strong>Mandatory Reason:</strong> {displayOrder.removal_reason || '—'}
                      </div>
                    </div>
                  )}

                  {/* Permanent Archive Accountability Audit Card (Completed Orders) */}
                  {(displayOrder.completion_approved_at || displayOrder.status === 'completed') && (
                    <div
                      style={{
                        background: '#f0fdf4',
                        border: '1px solid #bbf7d0',
                        borderRadius: '8px',
                        padding: '14px 16px',
                        marginBottom: '16px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px', flexWrap: 'wrap', gap: '6px' }}>
                        <span style={{ fontWeight: 700, color: '#166534', fontSize: '0.94rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span>🔒</span> Permanent Accountability &amp; Audit Trail
                        </span>
                        <span style={{ fontSize: '0.78rem', background: '#dcfce7', color: '#15803d', padding: '2px 8px', borderRadius: '10px', fontWeight: 600 }}>
                          Completed &amp; Head-Approved
                        </span>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', fontSize: '0.84rem' }}>
                        <div style={{ background: '#ffffff', padding: '10px 12px', borderRadius: '6px', border: '1px solid #dcfce7' }}>
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#64748b', fontWeight: 600, textTransform: 'uppercase' }}>
                            Completed By (Staff):
                          </span>
                          <strong style={{ color: '#0f172a', fontSize: '0.88rem' }}>
                            {displayOrder.completed_by_name || 'Staff Member'}
                          </strong>
                          {displayOrder.completed_by_employee_code && (
                            <span style={{ display: 'block', fontSize: '0.75rem', color: '#15803d', fontWeight: 600, marginTop: '2px' }}>
                              Code: {displayOrder.completed_by_employee_code}
                            </span>
                          )}
                          <span style={{ display: 'block', fontSize: '0.75rem', color: '#64748b', marginTop: '2px' }}>
                            Submitted: {formatDateTimeParts(displayOrder.completion_requested_at).date} {formatDateTimeParts(displayOrder.completion_requested_at).time}
                          </span>
                        </div>

                        <div style={{ background: '#ffffff', padding: '10px 12px', borderRadius: '6px', border: '1px solid #dcfce7' }}>
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#64748b', fontWeight: 600, textTransform: 'uppercase' }}>
                            Approved By (Head Person):
                          </span>
                          <strong style={{ color: '#0f172a', fontSize: '0.88rem' }}>
                            {displayOrder.approved_by_name || 'Store Head Person'}
                          </strong>
                          {displayOrder.approved_by_employee_code && (
                            <span style={{ display: 'block', fontSize: '0.75rem', color: '#15803d', fontWeight: 600, marginTop: '2px' }}>
                              Code: {displayOrder.approved_by_employee_code}
                            </span>
                          )}
                          <span style={{ display: 'block', fontSize: '0.75rem', color: '#64748b', marginTop: '2px' }}>
                            Approved: {formatDateTimeParts(displayOrder.completion_approved_at).date} {formatDateTimeParts(displayOrder.completion_approved_at).time}
                          </span>
                        </div>
                      </div>

                      {displayOrder.employee_remarks && (
                        <div style={{ marginTop: '10px', background: '#ffffff', padding: '10px 12px', borderRadius: '6px', border: '1px solid #dcfce7' }}>
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#64748b', fontWeight: 600, textTransform: 'uppercase', marginBottom: '4px' }}>
                            Employee Completion Remarks:
                          </span>
                          <p style={{ margin: 0, fontSize: '0.84rem', color: '#334155', whiteSpace: 'pre-wrap' }}>
                            {displayOrder.employee_remarks}
                          </p>
                        </div>
                      )}

                      {displayOrder.head_remarks && (
                        <div style={{ marginTop: '10px', background: '#ffffff', padding: '10px 12px', borderRadius: '6px', border: '1px solid #dcfce7' }}>
                          <span style={{ display: 'block', fontSize: '0.72rem', color: '#64748b', fontWeight: 600, textTransform: 'uppercase', marginBottom: '4px' }}>
                            Head-Person Approval Remarks:
                          </span>
                          <p style={{ margin: 0, fontSize: '0.84rem', color: '#334155', whiteSpace: 'pre-wrap' }}>
                            {displayOrder.head_remarks}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                  {/* Customer Info */}
                  <div style={{ background: '#f8fafc', padding: '12px 16px', borderRadius: '6px' }}>
                    <div style={{ fontWeight: 600, marginBottom: '6px' }}>Customer Information</div>
                    <div><strong>Name:</strong> {selectedOrder.customer_name}</div>
                    <div><strong>Contact:</strong> {selectedOrder.contact_info}</div>
                  </div>

                  {/* Items Breakdown */}
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: '8px' }}>Line Items</div>
                    {/* Desktop Table View */}
                    <div className="order-details-table-desktop" style={{ border: '1px solid #e2e8f0', borderRadius: '6px', overflow: 'hidden' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                          <tr>
                            <th style={{ padding: '8px', textAlign: 'left' }}>Product</th>
                            <th style={{ padding: '8px', textAlign: 'center' }}>Qty</th>
                            {!isInventoryStaff && <th style={{ padding: '8px', textAlign: 'right' }}>Unit Price</th>}
                            {!isInventoryStaff && <th style={{ padding: '8px', textAlign: 'right' }}>Total</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {Array.isArray(selectedOrder.order_items) && selectedOrder.order_items.length > 0 ? (
                            selectedOrder.order_items.map((it) => (
                              <tr key={it.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                <td style={{ padding: '8px' }}>
                                  {it.product_name_snapshot} {it.sku_snapshot ? `[${it.sku_snapshot}]` : ''}
                                </td>
                                <td style={{ padding: '8px', textAlign: 'center' }}>{it.quantity}</td>
                                {!isInventoryStaff && <td style={{ padding: '8px', textAlign: 'right' }}>{it.unit_price != null ? `₹${Number(it.unit_price).toFixed(2)}` : '—'}</td>}
                                {!isInventoryStaff && <td style={{ padding: '8px', textAlign: 'right', fontWeight: 600 }}>{it.line_total != null ? `₹${Number(it.line_total).toFixed(2)}` : '—'}</td>}
                              </tr>
                            ))
                          ) : (
                            <tr>
                              <td colSpan={isInventoryStaff ? 2 : 4} style={{ padding: '12px', textAlign: 'center', color: '#64748b' }}>
                                No line item details available.
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Cards View */}
                    <div className="order-details-cards-mobile">
                      {Array.isArray(selectedOrder.order_items) && selectedOrder.order_items.length > 0 ? (
                        selectedOrder.order_items.map((it) => (
                          <div key={it.id} className="order-detail-card-mobile">
                            <div style={{ fontWeight: 600, color: '#0f172a' }}>
                              {it.product_name_snapshot} {it.sku_snapshot ? `[${it.sku_snapshot}]` : ''}
                            </div>
                            <div className="order-detail-card-mobile-row">
                              <span style={{ color: '#64748b' }}>Qty: <strong>{it.quantity}</strong> {!isInventoryStaff && it.unit_price != null ? `× ₹${Number(it.unit_price).toFixed(2)}` : ''}</span>
                              {!isInventoryStaff && it.line_total != null && <strong style={{ color: '#0f172a' }}>₹{Number(it.line_total).toFixed(2)}</strong>}
                            </div>
                          </div>
                        ))
                      ) : (
                        <div style={{ padding: '12px', textAlign: 'center', color: '#64748b' }}>
                          No line item details available.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Financial Summary */}
                  {isInventoryStaff ? (
                    <div style={{ background: '#f8fafc', padding: '12px 16px', borderRadius: '6px', color: '#64748b', fontSize: '13px' }}>
                      📦 <strong>Warehouse Dispatch View:</strong> Line item quantities and item details verified for packing. Financial pricing is restricted to Management & Accounts.
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', background: '#f8fafc', padding: '12px 16px', borderRadius: '6px', alignItems: 'center' }}>
                      <div>
                        <div><strong>Payment Method:</strong> {(displayOrder.payment_method || 'cash').toUpperCase()}</div>
                        <div><strong>Payment Status:</strong> {displayOrder.payment_status === 'paid' ? 'RECEIVED' : (displayOrder.payment_status || 'pending').toUpperCase()}</div>
                      </div>
                      <div>
                        <div><strong>Total Amount:</strong> {displayOrder.total_amount != null ? `₹${Number(displayOrder.total_amount).toFixed(2)}` : '—'}</div>
                        <div><strong>Amount Received:</strong> {displayOrder.paid_amount != null ? `₹${Number(displayOrder.paid_amount).toFixed(2)}` : '—'}</div>
                        <div style={{ color: currentBal > 0 ? '#b91c1c' : '#15803d', fontWeight: 600 }}>
                          Balance Due: {displayOrder.total_amount != null ? `₹${currentBal.toFixed(2)}` : '—'}
                        </div>
                      </div>
                      {/* Update Payment & Adjust/Reverse Buttons */}
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: '8px', flexWrap: 'wrap' }}>
                        {currentBal > 0 && displayOrder.status !== 'cancelled' && isOrderEditor && (
                          <button
                            type="button"
                            className="btn-primary"
                            style={{
                              padding: '8px 16px',
                              fontSize: '13px',
                              fontWeight: 600,
                              borderRadius: '6px',
                              cursor: 'pointer'
                            }}
                            onClick={() => handleOpenPaymentModal(displayOrder)}
                          >
                            ➕ Add Payment
                          </button>
                        )}
                        {isSuperadmin && displayOrder.status !== 'cancelled' && !displayOrder.is_in_bin && !displayOrder.is_removed && (
                          <button
                            type="button"
                            className="btn-outline"
                            style={{
                              padding: '8px 14px',
                              fontSize: '12px',
                              fontWeight: 600,
                              borderRadius: '6px',
                              cursor: 'pointer',
                              borderColor: '#d97706',
                              color: '#b45309',
                              background: '#fffbeb'
                            }}
                            onClick={() => handleOpenAdjustmentModal(displayOrder)}
                          >
                            ⚖️ Adjust / Reverse Payment
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Collection & Promise Tracker (Superadmin, Admin, HR & Accounts ONLY) */}
                  {canViewFollowups && (() => {
                    const hasFinancialVisibility =
                      displayOrder.total_amount != null && displayOrder.paid_amount != null
                    const orderFollowupSummary = computePaymentFollowupSummary(displayOrder)
                    const isOrderEligibleForFollowup =
                      displayOrder.status !== 'cancelled' &&
                      !displayOrder.is_in_bin &&
                      !displayOrder.is_removed &&
                      ((hasFinancialVisibility ? currentBal > 0 : orderFollowupSummary.is_eligible) ||
                        orderFollowupSummary.is_followup_unresolved)
                    const canLogFollowup = canCreateFollowups && isOrderEligibleForFollowup
                    const hasOpenUnfulfilledPromise = Boolean(orderFollowupSummary.has_open_unfulfilled_promise)
                    const istToday = getIstDateString()
                    const isFutureScheduled =
                      orderFollowupSummary.last_resolution_outcome === 'next_followup_scheduled' &&
                      orderFollowupSummary.next_followup_date &&
                      orderFollowupSummary.next_followup_date > istToday
                    return (
                      <div
                        className="order-promise-tracker-card"
                        style={{
                          marginTop: '12px',
                          background: orderFollowupSummary.is_promise_overdue
                            ? '#fef2f2'
                            : orderFollowupSummary.is_followup_due_today || orderFollowupSummary.is_followup_unresolved
                              ? '#fff1f2'
                              : '#f8fafc',
                          border: orderFollowupSummary.is_promise_overdue
                            ? '1px solid #fca5a5'
                            : orderFollowupSummary.is_followup_due_today || orderFollowupSummary.is_followup_unresolved
                              ? '1px solid #fecdd3'
                              : '1px solid #e2e8f0',
                          borderRadius: '8px',
                          padding: '12px 16px'
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: '13px', color: '#0f172a' }}>
                              Collection &amp; Promise Tracker (IST)
                            </strong>
                            {orderFollowupSummary.is_followup_due_today && (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background: '#fee2e2',
                                  color: '#991b1b'
                                }}
                              >
                                <span
                                  aria-hidden="true"
                                  style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#dc2626', display: 'inline-block' }}
                                />
                                Follow-up Due Today
                              </span>
                            )}
                            {orderFollowupSummary.is_promise_overdue && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background: '#dc2626',
                                  color: '#ffffff'
                                }}
                              >
                                OVERDUE PROMISE
                              </span>
                            )}
                            {orderFollowupSummary.is_followup_unresolved &&
                              !orderFollowupSummary.is_followup_due_today &&
                              !orderFollowupSummary.is_promise_overdue && (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    background: '#fee2e2',
                                    color: '#991b1b'
                                  }}
                                >
                                  <span
                                    aria-hidden="true"
                                    style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#dc2626', display: 'inline-block' }}
                                  />
                                  Action Pending Resolution
                                </span>
                              )}
                            {isFutureScheduled && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  background: '#e0f2fe',
                                  color: '#0369a1'
                                }}
                              >
                                Scheduled: {formatIstCalendarDate(orderFollowupSummary.next_followup_date)}
                              </span>
                            )}
                            {orderFollowupSummary.last_resolution_outcome === 'completed' && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  background: '#dcfce7',
                                  color: '#166534'
                                }}
                              >
                                ✓ Follow-up Completed
                              </span>
                            )}
                            {orderFollowupSummary.is_latest_promise_fulfilled && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  background: '#dcfce7',
                                  color: '#166534'
                                }}
                              >
                                ✓ Latest Promise Fulfilled
                              </span>
                            )}
                            {hasFinancialVisibility && currentBal <= 0 && (
                              <span
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  background: '#dcfce7',
                                  color: '#166534'
                                }}
                              >
                                ✓ Balance Settled
                              </span>
                            )}
                          </div>

                          {canLogFollowup && (
                            <button
                              type="button"
                              id="order-log-followup-btn"
                              className="btn-primary btn-sm"
                              style={{
                                padding: '6px 14px',
                                fontSize: '12px',
                                fontWeight: 600
                              }}
                              onClick={() => handleOpenFollowupModal(displayOrder)}
                            >
                              {hasOpenUnfulfilledPromise ? '📅 Schedule Follow-up / Extend Promise' : '📅 Schedule Follow-up / Log Promise'}
                            </button>
                          )}
                        </div>

                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: '10px', fontSize: '12.5px' }}>
                          <div>
                            <div style={{ color: '#64748b', fontSize: '11px' }}>Promised Amount (Not Received)</div>
                            <div style={{ fontWeight: 700, color: '#0f172a' }}>
                              {orderFollowupSummary.latest_promised_amount != null
                                ? `₹${Number(orderFollowupSummary.latest_promised_amount).toFixed(2)}`
                                : '—'}
                              {orderFollowupSummary.latest_promise_paid_amount > 0 &&
                                orderFollowupSummary.latest_promised_amount != null && (
                                  <span style={{ display: 'block', fontSize: '11px', fontWeight: 500, color: orderFollowupSummary.is_latest_promise_fulfilled ? '#15803d' : '#475569' }}>
                                    Paid toward promise: ₹{Number(orderFollowupSummary.latest_promise_paid_amount).toFixed(2)}
                                    {orderFollowupSummary.latest_promise_remaining_amount > 0
                                      ? ` (₹${Number(orderFollowupSummary.latest_promise_remaining_amount).toFixed(2)} left)`
                                      : ''}
                                  </span>
                                )}
                            </div>
                          </div>
                          <div>
                            <div style={{ color: '#64748b', fontSize: '11px' }}>Promised Payment Date</div>
                            <div style={{ fontWeight: 600, color: orderFollowupSummary.is_promise_overdue ? '#b91c1c' : '#0f172a' }}>
                              {formatIstCalendarDate(orderFollowupSummary.latest_promised_date)}
                            </div>
                          </div>
                          <div>
                            <div style={{ color: '#64748b', fontSize: '11px' }}>Next Scheduled Follow-up</div>
                            <div style={{ fontWeight: 600, color: orderFollowupSummary.is_followup_due_today ? '#be123c' : '#0f172a' }}>
                              {formatIstCalendarDate(orderFollowupSummary.next_followup_date)}
                            </div>
                          </div>
                          <div>
                            <div style={{ color: '#64748b', fontSize: '11px' }}>Follow-ups / Extensions</div>
                            <div style={{ fontWeight: 600, color: '#334155' }}>
                              {orderFollowupSummary.followup_count || 0} logged • {orderFollowupSummary.extension_count || 0} ext.
                            </div>
                          </div>
                        </div>

                        <div style={{ marginTop: '8px', fontSize: '11px', color: '#64748b' }}>
                          Note: Promised amounts are collection commitments only and never reduce Actual Balance Due until a receipt is recorded.
                        </div>
                      </div>
                    )
                  })()}

                  {/* Payment History */}
                  <div style={{ marginTop: '16px' }}>
                    <div style={{ fontWeight: 600, marginBottom: '8px', color: '#0f172a' }}>
                      Payment History
                    </div>
                    {Array.isArray(displayOrder.order_payments) && displayOrder.order_payments.length > 0 ? (
                      <div style={{ border: '1px solid #e2e8f0', borderRadius: '6px', overflow: 'hidden' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                          <thead style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                            <tr>
                              <th style={{ padding: '8px 10px', textAlign: 'left' }}>Date & Time</th>
                              <th style={{ padding: '8px 10px', textAlign: 'right' }}>Amount</th>
                              <th style={{ padding: '8px 10px', textAlign: 'center' }}>Method</th>
                              <th style={{ padding: '8px 10px', textAlign: 'left' }}>Reference</th>
                              <th style={{ padding: '8px 10px', textAlign: 'left' }}>Received By</th>
                              <th style={{ padding: '8px 10px', textAlign: 'left' }}>Remarks</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[...displayOrder.order_payments]
                              .sort((a, b) => new Date(a.received_at || a.created_at) - new Date(b.received_at || b.created_at))
                              .map((pay) => {
                                const isAdjustment = pay.entry_type === 'adjustment' || pay.entry_type === 'reversal' || pay.entry_type === 'refund' || Number(pay.amount_received) < 0
                                const numAmt = Number(pay.amount_received) || 0
                                return (
                                  <tr key={pay.id} style={{ borderBottom: '1px solid #f1f5f9', background: isAdjustment ? '#fef2f2' : 'transparent' }}>
                                    <td style={{ padding: '8px 10px', color: '#475569' }}>
                                      {formatDateTimeParts(pay.received_at || pay.created_at).date}{' '}
                                      <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                                        {formatDateTimeParts(pay.received_at || pay.created_at).time}
                                      </span>
                                    </td>
                                    <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 600, color: isAdjustment ? '#b91c1c' : '#166534' }}>
                                      {isAdjustment ? `-₹${Math.abs(numAmt).toFixed(2)}` : `₹${numAmt.toFixed(2)}`}
                                    </td>
                                    <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                                      <span
                                        style={{
                                          padding: '2px 6px',
                                          borderRadius: '4px',
                                          fontSize: '11px',
                                          fontWeight: 600,
                                          background: isAdjustment ? '#fee2e2' : '#f1f5f9',
                                          color: isAdjustment ? '#991b1b' : '#334155'
                                        }}
                                      >
                                        {isAdjustment ? 'ADJUSTMENT' : (pay.payment_method || 'cash').toUpperCase()}
                                      </span>
                                    </td>
                                    <td style={{ padding: '8px 10px', color: '#64748b', fontSize: '12px' }}>
                                      {pay.transaction_reference || '—'}
                                    </td>
                                    <td style={{ padding: '8px 10px', color: '#334155' }}>
                                      {pay.received_by_name || 'Staff'}{' '}
                                      {pay.received_by_employee_code ? (
                                        <span style={{ fontSize: '11px', color: '#64748b' }}>
                                          ({pay.received_by_employee_code})
                                        </span>
                                      ) : null}
                                    </td>
                                    <td style={{ padding: '8px 10px', color: '#64748b', fontSize: '12px' }}>
                                      {pay.remarks || '—'}
                                    </td>
                                  </tr>
                                )
                              })}
                          </tbody>
                          <tfoot style={{ background: '#f8fafc', borderTop: '2px solid #e2e8f0', fontWeight: 600 }}>
                            <tr>
                              <td style={{ padding: '8px 10px', color: '#0f172a' }}>Net Total Received</td>
                              <td style={{ padding: '8px 10px', textAlign: 'right', color: '#0f172a' }}>
                                ₹{displayOrder.order_payments.reduce((sum, p) => sum + (Number(p.amount_received) || 0), 0).toFixed(2)}
                              </td>
                              <td colSpan={4}></td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    ) : (
                      <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '6px', fontSize: '13px', color: '#64748b', fontStyle: 'italic', border: '1px solid #e2e8f0' }}>
                        No payment transaction history recorded.
                      </div>
                    )}

                    {/* Append-Only Payment Adjustments / Reversals */}
                    {Array.isArray(displayOrder.order_payment_adjustments) && displayOrder.order_payment_adjustments.length > 0 && (
                      <div style={{ marginTop: '12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '10px 12px' }}>
                        <div style={{ fontWeight: 600, fontSize: '12px', color: '#92400e', marginBottom: '6px' }}>
                          Payment Adjustments &amp; Reversals (Append-Only Ledger)
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {displayOrder.order_payment_adjustments.map((adj) => {
                            const adjDt = formatDateTimeParts(adj.created_at)
                            const amt = Number(adj.adjustment_amount || 0)
                            return (
                              <div
                                key={adj.id}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'flex-start',
                                  gap: '10px',
                                  fontSize: '12px',
                                  padding: '6px 8px',
                                  background: '#ffffff',
                                  borderRadius: '6px',
                                  border: '1px solid #fef3c7'
                                }}
                              >
                                <div>
                                  <span style={{ fontWeight: 700, textTransform: 'uppercase', color: amt < 0 ? '#b91c1c' : '#15803d' }}>
                                    {adj.adjustment_type} ({amt > 0 ? '+' : ''}₹{amt.toFixed(2)})
                                  </span>
                                  <div style={{ color: '#334155', marginTop: '2px' }}>{adj.reason}</div>
                                </div>
                                <div style={{ textAlign: 'right', color: '#64748b', fontSize: '11px', whiteSpace: 'nowrap' }}>
                                  <div>{adj.adjusted_by_name || 'Super Admin'}</div>
                                  <div>{adjDt.date} {adjDt.time}</div>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Append-Only Payment Follow-up & Promise History Timeline (Superadmin, Admin, HR & Accounts ONLY) */}
                  {canViewFollowups && (
                    <div style={{ marginTop: '16px' }} className="order-followup-timeline-section">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ fontWeight: 600, color: '#0f172a' }}>
                          Payment Follow-up &amp; Promise History (Immutable)
                        </div>
                        <span style={{ fontSize: '11px', color: '#64748b' }}>
                          Append-only audit timeline • Every missed promise &amp; extension is preserved
                        </span>
                      </div>
                      {Array.isArray(displayOrder.order_payment_followups) && displayOrder.order_payment_followups.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                          {evaluateFollowupPromises(
                            displayOrder,
                            displayOrder.order_payment_followups,
                            displayOrder.order_payments
                          ).map((entry) => {
                            const ts = formatDateTimeParts(entry.created_at)
                            const kindLabel =
                              PAYMENT_FOLLOWUP_ENTRY_KIND_LABELS[entry.entry_kind] ||
                              (entry.entry_kind || 'FOLLOWUP').replace(/_/g, ' ')
                            const promiseStatusLabel = entry.promise_status
                              ? PROMISE_STATUS_LABELS[entry.promise_status] || entry.promise_status
                              : null
                            const resolutionLabel =
                              entry.resolution_outcome && FOLLOWUP_RESOLUTION_LABELS[entry.resolution_outcome]
                                ? FOLLOWUP_RESOLUTION_LABELS[entry.resolution_outcome]
                                : null
                            const isFulfilledStatus = ['fulfilled', 'fulfilled_late'].includes(entry.promise_status)
                            const isMissedOrOverdue = ['missed', 'overdue'].includes(entry.promise_status)
                            return (
                              <div
                                key={entry.id}
                                style={{
                                  border: entry.is_extension ? '1px solid #fde68a' : '1px solid #e2e8f0',
                                  background: entry.is_extension ? '#fffbeb' : '#ffffff',
                                  borderRadius: '6px',
                                  padding: '10px 12px',
                                  fontSize: '12.5px'
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    <span
                                      style={{
                                        fontSize: '11px',
                                        fontWeight: 700,
                                        padding: '2px 7px',
                                        borderRadius: '4px',
                                        background: entry.is_extension ? '#fef3c7' : '#e0f2fe',
                                        color: entry.is_extension ? '#92400e' : '#0369a1'
                                      }}
                                    >
                                      #{entry.sequence_no || '—'} • {kindLabel}
                                    </span>
                                    {resolutionLabel && (
                                      <span
                                        style={{
                                          fontSize: '11px',
                                          fontWeight: 600,
                                          padding: '2px 7px',
                                          borderRadius: '4px',
                                          background:
                                            entry.resolution_outcome === 'completed'
                                              ? '#dcfce7'
                                              : entry.resolution_outcome === 'pending'
                                                ? '#fef2f2'
                                                : '#eff6ff',
                                          color:
                                            entry.resolution_outcome === 'completed'
                                              ? '#166534'
                                              : entry.resolution_outcome === 'pending'
                                                ? '#b91c1c'
                                                : '#1d4ed8'
                                        }}
                                      >
                                        {resolutionLabel}
                                      </span>
                                    )}
                                    {promiseStatusLabel && (
                                      <span
                                        style={{
                                          fontSize: '11px',
                                          fontWeight: 700,
                                          padding: '2px 7px',
                                          borderRadius: '4px',
                                          background: isFulfilledStatus
                                            ? '#dcfce7'
                                            : isMissedOrOverdue
                                              ? '#fee2e2'
                                              : '#f1f5f9',
                                          color: isFulfilledStatus
                                            ? '#166534'
                                            : isMissedOrOverdue
                                              ? '#991b1b'
                                              : '#334155'
                                        }}
                                      >
                                        {promiseStatusLabel}
                                      </span>
                                    )}
                                    {entry.customer_response && (
                                      <span
                                        style={{
                                          fontSize: '11px',
                                          fontWeight: 600,
                                          padding: '2px 7px',
                                          borderRadius: '4px',
                                          background: '#f1f5f9',
                                          color: '#334155'
                                        }}
                                      >
                                        {entry.customer_response}
                                      </span>
                                    )}
                                  </div>
                                  <div style={{ fontSize: '11px', color: '#64748b' }}>
                                    {ts.date} {ts.time} IST • By <strong>{entry.created_by_name || 'Staff'}</strong>
                                    {entry.created_by_employee_code ? ` (${entry.created_by_employee_code})` : ''}
                                    {entry.created_by_role ? ` [${entry.created_by_role}]` : ''}
                                  </div>
                                </div>

                                {entry.is_extension && entry.previous_promised_date && (
                                  <div style={{ fontSize: '11.5px', color: '#92400e', fontWeight: 600, marginBottom: '4px' }}>
                                    Extended from {formatIstCalendarDate(entry.previous_promised_date)}
                                    {entry.previous_promised_amount != null
                                      ? ` (₹${Number(entry.previous_promised_amount).toFixed(2)})`
                                      : ''}{' '}
                                    → {formatIstCalendarDate(entry.promised_date)}
                                    {entry.promised_amount != null
                                      ? ` (₹${Number(entry.promised_amount).toFixed(2)})`
                                      : ''}
                                  </div>
                                )}

                                <div style={{ color: '#1e293b', lineHeight: 1.45, marginBottom: '6px' }}>
                                  {entry.call_notes}
                                </div>

                                <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', fontSize: '11.5px', color: '#475569' }}>
                                  {entry.promised_date && (
                                    <span>
                                      <strong>Promised Date:</strong> {formatIstCalendarDate(entry.promised_date)}
                                    </span>
                                  )}
                                  {entry.promised_amount != null && (
                                    <span>
                                      <strong>Promised Amt (Unpaid Commitment):</strong> ₹{Number(entry.promised_amount).toFixed(2)}
                                      {entry.promise_paid_amount > 0 && (
                                        <> (Paid in window: ₹{Number(entry.promise_paid_amount).toFixed(2)})</>
                                      )}
                                    </span>
                                  )}
                                  {entry.next_followup_date && (
                                    <span>
                                      <strong>Next Follow-up:</strong> {formatIstCalendarDate(entry.next_followup_date)}
                                    </span>
                                  )}
                                  {entry.balance_at_entry != null && (
                                    <span>
                                      <strong>Actual Balance Then:</strong> ₹{Number(entry.balance_at_entry).toFixed(2)}
                                    </span>
                                  )}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      ) : (
                        <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '6px', fontSize: '13px', color: '#64748b', fontStyle: 'italic', border: '1px solid #e2e8f0' }}>
                          No payment follow-up notes or promises recorded yet.
                        </div>
                      )}
                    </div>
                  )}

                  {/* Supporting Documents (Order Attachments) */}
                  <div style={{ marginTop: '16px' }}>
                    <div style={{ fontWeight: 600, marginBottom: '8px', color: '#0f172a' }}>
                      Supporting Documents
                    </div>
                    {Array.isArray(displayOrder.order_attachments) && displayOrder.order_attachments.length > 0 ? (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '10px' }}>
                        {displayOrder.order_attachments.map((att) => {
                          const ext = (att.original_filename || '').split('.').pop().toUpperCase()
                          const isPdf = ext === 'PDF' || att.mime_type === 'application/pdf'
                          const isDownloading = downloadingAttachmentId === att.id
                          return (
                            <div
                              key={att.id}
                              style={{
                                background: '#ffffff',
                                border: '1px solid #e2e8f0',
                                borderRadius: '6px',
                                padding: '10px 12px',
                                display: 'flex',
                                flexDirection: 'column',
                                justifyContent: 'space-between',
                                gap: '8px'
                              }}
                            >
                              <div
                                style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', cursor: 'pointer' }}
                                onClick={() => handleOpenAttachmentInNewTab(att)}
                                role="button"
                                tabIndex={0}
                                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleOpenAttachmentInNewTab(att) }}
                                title="Click to open preview in new browser tab"
                              >
                                <span
                                  style={{
                                    padding: '2px 6px',
                                    borderRadius: '4px',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    background: isPdf ? '#fee2e2' : '#e0f2fe',
                                    color: isPdf ? '#991b1b' : '#0369a1',
                                    flexShrink: 0
                                  }}
                                >
                                  {ext || 'FILE'}
                                </span>
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div
                                    style={{
                                      fontSize: '13px',
                                      fontWeight: 600,
                                      color: '#0284c7',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap'
                                    }}
                                    title={att.original_filename}
                                  >
                                    {att.original_filename}
                                  </div>
                                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                    {formatFileSize(att.file_size)} • {formatDateTimeParts(att.uploaded_at || att.created_at).date} • <span style={{ color: '#0284c7', fontWeight: 600 }}>Open in Tab ↗</span>
                                  </div>
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginTop: '6px' }}>
                                <span
                                  style={{
                                    padding: '2px 6px',
                                    borderRadius: '4px',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    background: att.is_customer_shareable && att.is_head_approved
                                      ? '#dcfce7'
                                      : att.share_request_status === 'PENDING'
                                        ? '#fef3c7'
                                        : att.share_request_status === 'REJECTED'
                                          ? '#fee2e2'
                                          : '#f1f5f9',
                                    color: att.is_customer_shareable && att.is_head_approved
                                      ? '#15803d'
                                      : att.share_request_status === 'PENDING'
                                        ? '#92400e'
                                        : att.share_request_status === 'REJECTED'
                                          ? '#991b1b'
                                          : '#64748b',
                                    border: att.is_customer_shareable && att.is_head_approved
                                      ? '1px solid #bbf7d0'
                                      : att.share_request_status === 'PENDING'
                                        ? '1px solid #fde68a'
                                        : att.share_request_status === 'REJECTED'
                                          ? '1px solid #fca5a5'
                                          : '1px solid #e2e8f0'
                                  }}
                                  title={
                                    att.share_request_status === 'REJECTED'
                                      ? 'Rejected: ' + (att.share_review_rejection_reason || 'By Head Admin')
                                      : att.share_request_status === 'PENDING'
                                        ? 'Requested by ' + (att.share_requested_by_name || 'Admin')
                                        : undefined
                                  }
                                >
                                  {att.is_customer_shareable && att.is_head_approved
                                    ? `✓ Shareable (${(att.document_type || 'Approved').replace(/_/g, ' ')})`
                                    : att.share_request_status === 'PENDING'
                                      ? `⏳ Pending Head Review (${(att.share_requested_document_type || 'Requested').replace(/_/g, ' ')})`
                                      : att.share_request_status === 'REJECTED'
                                        ? '❌ Share Request Rejected'
                                        : '🔒 Internal Only'}
                                </span>

                                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    className="btn-outline"
                                    style={{
                                      padding: '3px 8px',
                                      fontSize: '11px',
                                      borderRadius: '4px',
                                      fontWeight: 600,
                                      color: '#0284c7',
                                      background: '#f0f9ff',
                                      borderColor: '#bae6fd',
                                      cursor: 'pointer'
                                    }}
                                    onClick={() => handleOpenAttachmentInNewTab(att)}
                                    title="Open preview in new browser tab"
                                  >
                                    ↗ Open in Tab
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-outline"
                                    style={{
                                      padding: '3px 8px',
                                      fontSize: '11px',
                                      borderRadius: '4px'
                                    }}
                                    disabled={isDownloading}
                                    onClick={() => handleDownloadAttachment(att)}
                                    title="Download to device"
                                  >
                                    {isDownloading ? 'Downloading...' : '📥 Download'}
                                  </button>

                                  {/* Head Approval Queue Controls */}
                                  {isSuperadmin && att.share_request_status === 'PENDING' && (
                                    <>
                                      <button
                                        type="button"
                                        className="btn-outline"
                                        style={{
                                          padding: '3px 8px',
                                          fontSize: '11px',
                                          borderRadius: '4px',
                                          borderColor: '#86efac',
                                          color: '#16a34a',
                                          fontWeight: 600
                                        }}
                                        onClick={() => handleReviewOrderAttachmentShareRequest(att, 'APPROVED')}
                                        title="Head Approve Customer Shareability"
                                      >
                                        ✅ Approve Request
                                      </button>
                                      <button
                                        type="button"
                                        className="btn-outline"
                                        style={{
                                          padding: '3px 8px',
                                          fontSize: '11px',
                                          borderRadius: '4px',
                                          borderColor: '#fca5a5',
                                          color: '#dc2626',
                                          fontWeight: 600
                                        }}
                                        onClick={() => handleReviewOrderAttachmentShareRequest(att, 'REJECTED')}
                                        title="Head Reject Customer Shareability"
                                      >
                                        ❌ Reject Request
                                      </button>
                                    </>
                                  )}

                                  {/* Head Direct Approval / Revocation (when not in pending review queue) */}
                                  {isSuperadmin && att.share_request_status !== 'PENDING' && (
                                    <button
                                      type="button"
                                      className="btn-outline"
                                      style={{
                                        padding: '3px 8px',
                                        fontSize: '11px',
                                        borderRadius: '4px',
                                        borderColor: att.is_customer_shareable && att.is_head_approved ? '#fca5a5' : '#86efac',
                                        color: att.is_customer_shareable && att.is_head_approved ? '#b91c1c' : '#166534'
                                      }}
                                      onClick={() => handleToggleOrderAttachmentShareability(att)}
                                    >
                                      {att.is_customer_shareable && att.is_head_approved ? 'Revoke Approval' : 'Approve Share'}
                                    </button>
                                  )}

                                  {/* Store Admin Shareability Request (Admin cannot self-approve) */}
                                  {!isSuperadmin && isAdminEmployee && !att.is_customer_shareable && att.share_request_status !== 'PENDING' && (
                                    <button
                                      type="button"
                                      className="btn-outline"
                                      style={{
                                        padding: '3px 8px',
                                        fontSize: '11px',
                                        borderRadius: '4px',
                                        borderColor: '#fde68a',
                                        color: '#92400e',
                                        fontWeight: 600
                                      }}
                                      onClick={() => handleRequestOrderAttachmentShareability(att)}
                                      title="Submit Customer Shareability Request to Head Admin"
                                    >
                                      📝 Request Share
                                    </button>
                                  )}

                                  {/* Only Head-Approved Shareable Documents can Generate Customer Links */}
                                  {(isSuperadmin || isAdminEmployee) && att.is_customer_shareable && att.is_head_approved && (
                                    <button
                                      type="button"
                                      className="btn-outline"
                                      style={{
                                        padding: '3px 8px',
                                        fontSize: '11px',
                                        borderRadius: '4px',
                                        borderColor: '#93c5fd',
                                        color: '#1d4ed8'
                                      }}
                                      onClick={() => handleGenerateShareLink(att)}
                                    >
                                      🔗 Share Link
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ) : (
                      <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '6px', fontSize: '13px', color: '#64748b', fontStyle: 'italic', border: '1px solid #e2e8f0' }}>
                        No supporting documents attached to this order.
                      </div>
                    )}
                  </div>

                  {/* Active Customer Share Links */}
                  {Array.isArray(displayOrder.order_attachment_shares) && displayOrder.order_attachment_shares.length > 0 && (
                    <div style={{ marginTop: '16px', borderTop: '1px solid #e2e8f0', paddingTop: '12px' }}>
                      <div style={{ fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '8px' }}>
                        Active Customer Share Links
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {displayOrder.order_attachment_shares.map((share) => {
                          const isExpired = new Date() >= new Date(share.expires_at)
                          return (
                            <div
                              key={share.id}
                              style={{
                                padding: '8px 10px',
                                borderRadius: '6px',
                                border: '1px solid #e2e8f0',
                                background: share.is_revoked || isExpired ? '#f8fafc' : '#f0fdf4',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                fontSize: '12px'
                              }}
                            >
                              <div>
                                <div style={{ fontWeight: 500, color: share.is_revoked || isExpired ? '#64748b' : '#15803d' }}>
                                  {share.is_revoked ? '❌ Revoked' : isExpired ? '⏳ Expired' : '✓ Active Share Link'}
                                  <span style={{ color: '#64748b', fontWeight: 400, marginLeft: '8px' }}>
                                    ({share.access_count || 0} downloads)
                                  </span>
                                </div>
                                <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                                  Created {formatDateTimeParts(share.created_at).date} • Expires {formatDateTimeParts(share.expires_at).date}
                                </div>
                              </div>
                              {(isSuperadmin || isAdminEmployee) && !share.is_revoked && !isExpired && (
                                <button
                                  type="button"
                                  className="btn-outline"
                                  style={{ padding: '2px 8px', fontSize: '11px', color: '#b91c1c', borderColor: '#fca5a5' }}
                                  onClick={() => handleRevokeShareLink(share)}
                                >
                                  Revoke Link
                                </button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  {/* Audit & Workflow Trail */}
                  <div style={{ fontSize: '12px', color: '#64748b', borderTop: '1px solid #e2e8f0', paddingTop: '12px' }}>
                    <div><strong>Created By:</strong> {selectedOrder.created_by_name || 'Staff'} on {formatDateTimeParts(selectedOrder.created_at).date}</div>
                    {selectedOrder.completion_requested_at && (
                      <div style={{ marginTop: '4px' }}>
                        <strong>Completed By:</strong> {selectedOrder.completed_by_name} ({selectedOrder.completed_by_employee_code || '—'}) on {formatDateTimeParts(selectedOrder.completion_requested_at).date}
                        <br /><em>Remarks:</em> {selectedOrder.employee_remarks}
                      </div>
                    )}
                    {selectedOrder.completion_approved_at && (
                      <div style={{ marginTop: '4px', color: '#166534' }}>
                        <strong>Approved By:</strong> {selectedOrder.approved_by_name} on {formatDateTimeParts(selectedOrder.completion_approved_at).date}
                        {selectedOrder.head_remarks && <><br /><em>Head Remarks:</em> {selectedOrder.head_remarks}</>}
                      </div>
                    )}
                    {selectedOrder.cancelled_at && (
                      <div style={{ marginTop: '4px', color: '#b91c1c' }}>
                        <strong>Cancelled By:</strong> {selectedOrder.cancelled_by_name} on {formatDateTimeParts(selectedOrder.cancelled_at).date}
                        <br /><em>Reason:</em> {selectedOrder.cancellation_reason}
                      </div>
                    )}
                  </div>
                </div>

                {/* Sticky Footer Actions */}
                <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                  <div>
                    {isSuperadmin && !['completed', 'cancelled'].includes(selectedOrder.status) && (
                      <button
                        type="button"
                        className="btn-outline"
                        style={{ color: '#ef4444', borderColor: '#ef4444', minHeight: '44px', padding: '8px 16px', fontWeight: 600 }}
                        onClick={() => handleOpenActionModal('cancel', selectedOrder)}
                      >
                        Cancel Order
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    {/* Customer Communication Action Group */}
                    {!isInventoryStaff && (
                      <div
                        className="customer-communication-actions"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
                      >
                        {/* 1. Circular Customer WhatsApp Button */}
                        <button
                          type="button"
                          id="order-customer-whatsapp-btn"
                          onClick={() => handleCustomerWhatsApp(displayOrder)}
                          disabled={!isCustWhatsAppValid}
                          title={
                            isCustWhatsAppValid
                              ? `WhatsApp Customer Order Details (${custPhone})`
                              : 'No valid customer WhatsApp number registered'
                          }
                          style={{
                            width: '44px',
                            height: '44px',
                            minWidth: '44px',
                            minHeight: '44px',
                            borderRadius: '50%',
                            border: 'none',
                            background: isCustWhatsAppValid ? '#25D366' : '#94a3b8',
                            color: '#ffffff',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: isCustWhatsAppValid ? 'pointer' : 'not-allowed',
                            boxShadow: isCustWhatsAppValid ? '0 2px 4px rgba(37, 211, 102, 0.3)' : 'none',
                            padding: 0,
                            transition: 'all 0.15s ease'
                          }}
                          aria-label="WhatsApp Customer Order Details"
                        >
                          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M12.031 6.172c-3.181 0-5.767 2.586-5.768 5.766-.001 1.298.38 2.27 1.019 3.287l-.711 2.598 2.664-.699c.974.554 1.777.818 2.796.818 3.182 0 5.767-2.587 5.768-5.767.001-3.182-2.585-5.768-5.768-5.768zm3.364 8.163c-.144.405-.837.774-1.17.822-.312.043-.687.065-2.039-.516-1.579-.679-2.617-2.313-2.696-2.417-.078-.104-.645-.859-.645-1.636 0-.777.408-1.161.553-1.32.145-.158.316-.198.421-.198.106 0 .211.002.303.007.098.005.228-.037.357.273.132.316.449 1.093.489 1.172.04.079.066.171.013.276-.052.106-.079.172-.158.264-.079.092-.167.206-.238.277-.079.079-.161.165-.07.321.092.158.409.675.877 1.092.602.537 1.109.704 1.267.783.158.079.25.066.342-.04.092-.105.395-.461.501-.619.105-.158.211-.132.356-.079.145.053.921.434 1.08.513.158.079.263.118.303.184.039.066.039.382-.105.787zm-3.364-10.335c-5.523 0-10 4.477-10 10 0 1.768.459 3.485 1.332 5.006l-1.417 5.176 5.309-1.392c1.47.803 3.129 1.226 4.776 1.226 5.522 0 10-4.477 10-10s-4.478-10-10-10zm0 18.232c-1.521 0-3.013-.41-4.316-1.184l-.309-.184-3.21.842.857-3.129-.202-.321c-.854-1.359-1.306-2.937-1.306-4.555 0-4.542 3.694-8.236 8.236-8.236 4.541 0 8.236 3.694 8.236 8.236 0 4.543-3.695 8.236-8.236 8.236z" />
                          </svg>
                        </button>

                        {/* 2. Circular Customer Copy / Notepad Button */}
                        <button
                          type="button"
                          id="order-customer-copy-btn"
                          onClick={() => handleCustomerCopy(displayOrder)}
                          title={copyFeedback ? 'Order details copied!' : 'Copy Customer Order Details'}
                          style={{
                            width: '44px',
                            height: '44px',
                            minWidth: '44px',
                            minHeight: '44px',
                            borderRadius: '50%',
                            border: 'none',
                            background: copyFeedback ? '#16a34a' : '#0284c7',
                            color: '#ffffff',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            boxShadow: '0 2px 4px rgba(2, 132, 199, 0.3)',
                            padding: 0,
                            transition: 'all 0.15s ease'
                          }}
                          aria-label="Copy Customer Order Details"
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                          </svg>
                        </button>

                        {/* 3. Circular Customer Email Button */}
                        <button
                          type="button"
                          id="order-customer-email-btn"
                          onClick={() => handleCustomerEmail(displayOrder)}
                          disabled={!isCustEmailValid}
                          title={
                            isCustEmailValid
                              ? `Email Customer Order Details (${custEmail})`
                              : 'No customer email registered'
                          }
                          style={{
                            width: '44px',
                            height: '44px',
                            minWidth: '44px',
                            minHeight: '44px',
                            borderRadius: '50%',
                            border: 'none',
                            background: isCustEmailValid ? '#ea4335' : '#94a3b8',
                            color: '#ffffff',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: isCustEmailValid ? 'pointer' : 'not-allowed',
                            boxShadow: isCustEmailValid ? '0 2px 4px rgba(234, 67, 53, 0.3)' : 'none',
                            padding: 0,
                            transition: 'all 0.15s ease'
                          }}
                          aria-label="Email Customer Order Details"
                        >
                          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                            <polyline points="22,6 12,13 2,6"></polyline>
                          </svg>
                        </button>

                        {/* 4. Circular Order Notepad Button — immediately before Submit Completion */}
                        <button
                          type="button"
                          id="order-details-notepad-btn"
                          onClick={() => handleOpenOrderNotepad(displayOrder)}
                          title="Open permanent, date-wise, append-only notes for this order (separate from payment follow-ups)"
                          aria-label="Open Order Notepad"
                          style={{
                            width: '44px',
                            height: '44px',
                            minWidth: '44px',
                            minHeight: '44px',
                            borderRadius: '50%',
                            border: 'none',
                            background: '#7c3aed',
                            color: '#ffffff',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            boxShadow: '0 2px 4px rgba(124, 58, 237, 0.3)',
                            padding: 0,
                            position: 'relative',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span aria-hidden="true" style={{ fontSize: '18px', lineHeight: 1 }}>📝</span>
                          {Array.isArray(displayOrder.order_notepad_entries) && displayOrder.order_notepad_entries.length > 0 && (
                            <span
                              style={{
                                position: 'absolute',
                                top: '-4px',
                                right: '-4px',
                                minWidth: '16px',
                                height: '16px',
                                padding: '0 3px',
                                borderRadius: '999px',
                                background: '#ede9fe',
                                color: '#6d28d9',
                                fontSize: '10px',
                                fontWeight: 700,
                                lineHeight: '16px',
                                textAlign: 'center'
                              }}
                            >
                              {displayOrder.order_notepad_entries.length}
                            </span>
                          )}
                        </button>
                      </div>
                    )}
                    {selectedOrder.status === 'new' && !isInventoryStaff && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                        onClick={() => handleStartOrder(selectedOrder.id)}
                      >
                        Start Processing
                      </button>
                    )}

                    {['new', 'processing'].includes(selectedOrder.status) && !isInventoryStaff && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                        onClick={() => handleOpenActionModal('submit_completion', selectedOrder)}
                      >
                        Submit Completion
                      </button>
                    )}

                    {selectedOrder.status === 'completion_requested' && isSuperadmin && (
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ background: '#16a34a', minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                        disabled={selectedOrder.completion_requested_by === adminUser?.id}
                        title={
                          selectedOrder.completion_requested_by === adminUser?.id
                            ? 'Self-approval is blocked: Another superadministrator must approve.'
                            : 'Approve completion'
                        }
                        onClick={() => handleOpenActionModal('approve', selectedOrder)}
                      >
                        ✓ Approve Completion
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn-outline"
                      style={{ minHeight: '44px', padding: '8px 16px', fontWeight: 600 }}
                      onClick={handleCloseOrderDetails}
                    >
                      Close
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Action Confirmation Modal */}
        {actionModal.type && (
          <div
            className="admin-modal-backdrop"
            onClick={() => setActionModal({ type: null, order: null, notes: '', error: null, isSubmitting: false })}
            role="dialog"
            aria-modal="true"
            aria-labelledby="action-modal-title"
          >
            <div
              className="admin-modal-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: '520px',
                width: 'min(520px, calc(100vw - 20px))',
                maxHeight: 'min(92vh, calc(100dvh - 24px))',
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              <div className="admin-modal-header">
                <h2 id="action-modal-title" className="admin-modal-title">
                  {actionModal.type === 'submit_completion'
                    ? 'Submit Order Completion'
                    : actionModal.type === 'approve'
                      ? 'Approve Order Completion'
                      : 'Cancel Sales Order'}
                </h2>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => setActionModal({ type: null, order: null, notes: '', error: null, isSubmitting: false })}
                  aria-label="Close action modal"
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleExecuteAction} noValidate style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                <div className="admin-modal-body" style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '16px 20px' }}>
                  {actionModal.error && (
                    <div className="admin-banner-disclaimer" style={{ borderColor: '#ef4444', color: '#b91c1c', marginBottom: '12px' }}>
                      {actionModal.error}
                    </div>
                  )}

                  <div className="form-group" style={{ marginBottom: '8px' }}>
                    <label className="form-label">
                      {actionModal.type === 'submit_completion'
                        ? 'Employee Handover Remarks *'
                        : actionModal.type === 'approve'
                          ? 'Head Approval Remarks (Optional)'
                          : 'Cancellation Reason *'}
                    </label>
                    <textarea
                      data-field="notes"
                      className={`form-input ${actionModal.error ? 'ars-field-invalid' : ''}`}
                      rows="4"
                      placeholder={
                        actionModal.type === 'submit_completion'
                          ? 'e.g. Hardware assembled, bench tested, and handed over to customer with GST invoice.'
                          : actionModal.type === 'approve'
                            ? 'e.g. Verified payments and hardware serials. Approved for permanent archive.'
                            : 'e.g. Customer cancelled requirement prior to assembly.'
                      }
                      value={actionModal.notes}
                      onChange={(e) => setActionModal((prev) => ({ ...prev, notes: e.target.value }))}
                      required={actionModal.type !== 'approve'}
                    ></textarea>
                  </div>
                </div>

                <div className="admin-modal-footer">
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => setActionModal({ type: null, order: null, notes: '', error: null, isSubmitting: false })}
                    disabled={actionModal.isSubmitting}
                    style={{ minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    className={actionModal.type === 'cancel' ? 'btn-outline' : 'btn-primary'}
                    style={actionModal.type === 'cancel' ? { color: '#ef4444', borderColor: '#ef4444', minHeight: '44px', padding: '8px 18px', fontWeight: 600 } : { minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                    disabled={actionModal.isSubmitting}
                  >
                    {actionModal.isSubmitting ? 'Processing...' : 'Confirm Action'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Monthly Sales Excel Modal */}
        {isExportModalOpen && (
          <div
            className="admin-modal-backdrop"
            onClick={() => setIsExportModalOpen(false)}
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-modal-title"
          >
            <div
              className="admin-modal-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: '500px',
                width: 'min(500px, calc(100vw - 20px))',
                maxHeight: 'min(92vh, calc(100dvh - 24px))',
                display: 'flex',
                flexDirection: 'column'
              }}
            >
              <div className="admin-modal-header">
                <div>
                  <h2 id="export-modal-title" className="admin-modal-title">Monthly Sales Report</h2>
                  <span className="modal-subtitle-note">
                    Generates standardized XLSX report strictly based on approval date.
                  </span>
                </div>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => setIsExportModalOpen(false)}
                  aria-label="Close report modal"
                >
                  ✕
                </button>
              </div>

              <div className="admin-modal-body" style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '16px 20px' }}>
                <div className="form-group" style={{ marginBottom: '12px' }}>
                  <label className="form-label">Select Month</label>
                  <select
                    className="form-select"
                    value={exportMonthIndex}
                    onChange={(e) => setExportMonthIndex(Number(e.target.value))}
                  >
                    {MONTH_NAMES.map((name, idx) => (
                      <option key={name} value={idx}>
                        {name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group" style={{ marginBottom: '16px' }}>
                  <label className="form-label">Select Year</label>
                  <input
                    type="number"
                    className="form-input"
                    value={exportYear}
                    onChange={(e) => setExportYear(Number(e.target.value))}
                  />
                </div>

                <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '6px', fontSize: '13px' }}>
                  <div><strong>Eligible Sales Orders:</strong> {eligibleExportCount}</div>
                  <div style={{ color: '#64748b', fontSize: '11px', marginTop: '4px' }}>
                    Target filename: <code>ARS_Sales_{MONTH_NAMES[exportMonthIndex]}_{exportYear}.xlsx</code>
                  </div>
                </div>

                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', padding: '12px 14px', borderRadius: '6px', fontSize: '12px', color: '#166534', marginTop: '12px', lineHeight: 1.5 }}>
                  <strong style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                    <span>🛡️</span> Database Integrity &amp; Safe Record Management
                  </strong>
                  Exported Excel workbooks are certified point-in-time analytical snapshots. Deleting or modifying rows inside the downloaded spreadsheet will never alter or delete live database records. To remove or cancel an order, use the authenticated Admin Portal with mandatory audit reasons and Head approval.
                </div>
              </div>

              <div className="admin-modal-footer">
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() => setIsExportModalOpen(false)}
                  disabled={isExporting}
                  style={{ minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleDownloadMonthlyReport}
                  disabled={isExporting}
                  style={{ minHeight: '44px', padding: '8px 18px', fontWeight: 600 }}
                >
                  {isExporting ? 'Generating XLSX...' : 'Download Excel Report'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Create Order Modal */}
        {isCreateModalOpen && (
          <Suspense fallback={null}>
            <CreateOrderModal
              isOpen={isCreateModalOpen}
              onClose={() => setIsCreateModalOpen(false)}
              onOrderCreated={(createdOrder, attachmentFailures) => {
                if (attachmentFailures > 0) {
                  showToast(
                    `Sales order ${createdOrder?.order_number || ''} created successfully, but some supporting documents could not be uploaded. You can retry from Order Details.`,
                    'warning'
                  )
                } else {
                  showToast('Sales order created successfully.')
                }
                if (loadAdminOrders) loadAdminOrders()
              }}
            />
          </Suspense>
        )}

        {/* Live Orders Register Modal */}
        {isLiveRegisterOpen && (
          <Suspense fallback={null}>
            <LiveOrdersRegisterModal
              isOpen={isLiveRegisterOpen}
              onClose={() => setIsLiveRegisterOpen(false)}
              orders={orders}
              onSelectOrder={(ord) => {
                setIsLiveRegisterOpen(false)
                setSelectedOrder(ord)
              }}
              onDeleteOrders={handleDeleteMultipleOrders}
              onRefresh={loadAdminOrders}
              isLoading={isLoadingOrders}
            />
          </Suspense>
        )}
        {/* Update Payment Modal */}
        {paymentModal.isOpen && paymentModal.order && (
          <div
            className="admin-modal-backdrop"
            onClick={handleClosePaymentModal}
            role="dialog"
            aria-modal="true"
            aria-labelledby="payment-modal-title"
            style={{ zIndex: 1200 }}
          >
            <div
              className="admin-modal-dialog"
              onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: '480px', width: 'min(480px, calc(100vw - 24px))' }}
            >
              <div className="admin-modal-header">
                <h3 id="payment-modal-title" className="admin-modal-title">
                  Record Payment — {paymentModal.order.order_number || paymentModal.order.id}
                </h3>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={handleClosePaymentModal}
                  disabled={paymentModal.isSubmitting}
                  aria-label="Close payment modal"
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleConfirmPayment} noValidate>
                <div className="admin-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px 20px' }}>
                  {paymentModal.error && (
                    <div
                      style={{
                        background: '#fee2e2',
                        border: '1px solid #f87171',
                        borderRadius: '6px',
                        padding: '10px 12px',
                        fontSize: '13px',
                        color: '#991b1b'
                      }}
                    >
                      {paymentModal.error}
                    </div>
                  )}

                  {/* Balance context info */}
                  <div style={{ background: '#f8fafc', padding: '12px', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', marginBottom: '4px' }}>
                      <span style={{ color: '#64748b' }}>Order Total:</span>
                      <strong>₹{Number(paymentModal.order.total_amount).toFixed(2)}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', marginBottom: '4px' }}>
                      <span style={{ color: '#64748b' }}>Already Received:</span>
                      <strong>₹{Number(paymentModal.order.paid_amount).toFixed(2)}</strong>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '14px', borderTop: '1px solid #e2e8f0', paddingTop: '4px' }}>
                      <span style={{ fontWeight: 600, color: '#0f172a' }}>Remaining Balance Due:</span>
                      <strong style={{ color: '#b91c1c' }}>
                        ₹{Math.max(0, Number(paymentModal.order.total_amount) - Number(paymentModal.order.paid_amount)).toFixed(2)}
                      </strong>
                    </div>
                  </div>

                  {/* Amount Received Input */}
                  <div className="form-group" style={{ margin: 0 }}>
                    <label htmlFor="pay-amount-input" className="form-label" style={{ fontWeight: 600 }}>
                      Amount Received (₹) *
                    </label>
                    <input
                      id="pay-amount-input"
                      type="number"
                      min="0.01"
                      max={Math.max(0, Number(paymentModal.order.total_amount) - Number(paymentModal.order.paid_amount))}
                      step="0.01"
                      data-field="amountReceived"
                      className={`form-input ${paymentModal.error ? 'ars-field-invalid' : ''}`}
                      value={paymentModal.amountReceived}
                      onChange={(e) => setPaymentModal((prev) => ({ ...prev, amountReceived: e.target.value }))}
                      disabled={paymentModal.isSubmitting}
                      required
                      placeholder="Enter amount received"
                    />
                  </div>

                  {/* Payment Method */}
                  <div className="form-group" style={{ margin: 0 }}>
                    <label htmlFor="pay-method-select" className="form-label" style={{ fontWeight: 600 }}>
                      Payment Method *
                    </label>
                    <select
                      id="pay-method-select"
                      className="form-select"
                      value={paymentModal.paymentMethod}
                      onChange={(e) => setPaymentModal((prev) => ({ ...prev, paymentMethod: e.target.value }))}
                      disabled={paymentModal.isSubmitting}
                    >
                      <option value="cash">Cash</option>
                      <option value="upi">UPI (GPay, PhonePe, Paytm)</option>
                      <option value="bank_transfer">Bank Transfer (NEFT / IMPS)</option>
                      <option value="card">Card Payment</option>
                      <option value="cheque">Cheque</option>
                      <option value="other">Other / Store Credit</option>
                    </select>
                  </div>

                  {/* Transaction Reference */}
                  <div className="form-group" style={{ margin: 0 }}>
                    <label htmlFor="pay-ref-input" className="form-label">
                      Transaction / Reference Number (Optional)
                    </label>
                    <input
                      id="pay-ref-input"
                      type="text"
                      className="form-input"
                      value={paymentModal.transactionReference}
                      onChange={(e) => setPaymentModal((prev) => ({ ...prev, transactionReference: e.target.value }))}
                      disabled={paymentModal.isSubmitting}
                      placeholder="e.g. UPI Ref: 3291823901, Cheque #0045"
                    />
                  </div>

                  {/* Remarks */}
                  <div className="form-group" style={{ margin: 0 }}>
                    <label htmlFor="pay-remarks-input" className="form-label">
                      Remarks / Notes (Optional)
                    </label>
                    <textarea
                      id="pay-remarks-input"
                      className="form-input"
                      rows="2"
                      value={paymentModal.remarks}
                      onChange={(e) => setPaymentModal((prev) => ({ ...prev, remarks: e.target.value }))}
                      disabled={paymentModal.isSubmitting}
                      placeholder="e.g. Second milestone payment received at counter"
                    />
                  </div>
                </div>

                <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={handleClosePaymentModal}
                    disabled={paymentModal.isSubmitting}
                    style={{ minHeight: '40px', padding: '8px 16px', fontSize: '13px' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary"
                    disabled={paymentModal.isSubmitting}
                    style={{ minHeight: '40px', padding: '8px 18px', fontSize: '13px', fontWeight: 600 }}
                  >
                    {paymentModal.isSubmitting ? 'Recording...' : 'Confirm Payment'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* Superadmin-Only Adjust / Reverse Payment Modal */}
        {adjustmentModal.isOpen && adjustmentModal.order && isSuperadmin && (() => {
          const ord = adjustmentModal.order
          const curPaid = Number(ord.paid_amount || 0)
          const totalAmt = Number(ord.total_amount || 0)
          const absAmt = Number(adjustmentModal.amount) || 0
          const signedAmt = adjustmentModal.adjustmentType === 'correction' ? absAmt : -absAmt
          const nextPaid = curPaid + signedAmt
          const nextBal = totalAmt - nextPaid
          const liveOrd = orders.find((o) => o.id === ord.id) || ord
          const origPayments = Array.isArray(liveOrd.order_payments) ? liveOrd.order_payments : []
          const existingAdjs = Array.isArray(liveOrd.order_payment_adjustments) ? liveOrd.order_payment_adjustments : []
          return (
            <div className="admin-modal-overlay" role="dialog" aria-modal="true" aria-label="Adjust or Reverse Payment">
              <div className="admin-modal-card" style={{ maxWidth: '500px', width: '92%' }}>
                <div className="admin-modal-header">
                  <div>
                    <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#0f172a' }}>
                      Adjust / Reverse Payment — {ord.order_number}
                    </h3>
                    <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                      Superadmin append-only ledger adjustment (preserves original payment rows)
                    </div>
                  </div>
                  <button
                    type="button"
                    className="admin-modal-close"
                    onClick={handleCloseAdjustmentModal}
                    disabled={adjustmentModal.isSubmitting}
                    aria-label="Close adjustment modal"
                  >
                    ×
                  </button>
                </div>

                <form onSubmit={handleConfirmAdjustment} noValidate>
                  <div className="admin-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {adjustmentModal.error && (
                      <div
                        style={{
                          padding: '10px 12px',
                          background: '#fef2f2',
                          border: '1px solid #fecaca',
                          borderRadius: '6px',
                          fontSize: '13px',
                          color: '#991b1b'
                        }}
                      >
                        {adjustmentModal.error}
                      </div>
                    )}

                    <div style={{ background: '#f8fafc', padding: '10px 12px', borderRadius: '6px', border: '1px solid #e2e8f0', fontSize: '13px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <span style={{ color: '#64748b' }}>Current Paid Amount:</span>
                        <strong>₹{curPaid.toFixed(2)}</strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <span style={{ color: '#64748b' }}>Adjustment:</span>
                        <strong style={{ color: signedAmt < 0 ? '#b91c1c' : '#15803d' }}>
                          {signedAmt >= 0 ? '+' : ''}₹{signedAmt.toFixed(2)}
                        </strong>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px solid #e2e8f0', paddingTop: '4px' }}>
                        <span style={{ fontWeight: 600 }}>Resulting Paid / Balance Due:</span>
                        <strong>₹{nextPaid.toFixed(2)} / ₹{nextBal.toFixed(2)}</strong>
                      </div>
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="adj-type-select" className="form-label" style={{ fontWeight: 600 }}>
                        Adjustment Type *
                      </label>
                      <select
                        id="adj-type-select"
                        className="form-select"
                        value={adjustmentModal.adjustmentType}
                        onChange={(e) =>
                          setAdjustmentModal((prev) => ({
                            ...prev,
                            adjustmentType: e.target.value,
                            originalPaymentId: e.target.value === 'correction' ? '' : prev.originalPaymentId
                          }))
                        }
                        disabled={adjustmentModal.isSubmitting}
                      >
                        <option value="reversal">Reversal (Reduce paid amount)</option>
                        <option value="refund">Refund (Reduce paid amount)</option>
                        <option value="correction">Positive Correction (Increase paid amount)</option>
                      </select>
                    </div>

                    {adjustmentModal.adjustmentType !== 'correction' && origPayments.length > 0 && (
                      <div className="form-group" style={{ margin: 0 }}>
                        <label htmlFor="adj-orig-payment" className="form-label">
                          Link Original Payment (Optional)
                        </label>
                        <select
                          id="adj-orig-payment"
                          className="form-select"
                          value={adjustmentModal.originalPaymentId}
                          onChange={(e) => setAdjustmentModal((prev) => ({ ...prev, originalPaymentId: e.target.value }))}
                          disabled={adjustmentModal.isSubmitting}
                        >
                          <option value="">General order-level reversal</option>
                          {origPayments.map((p) => {
                            const reversed = existingAdjs
                              .filter((a) => a.original_payment_id === p.id && Number(a.adjustment_amount) < 0)
                              .reduce((s, a) => s + Math.abs(Number(a.adjustment_amount)), 0)
                            const unreversed = Math.max(0, Number(p.amount_received) - reversed)
                            return (
                              <option key={p.id} value={p.id} disabled={unreversed <= 0}>
                                ₹{Number(p.amount_received).toFixed(2)} ({(p.payment_method || 'cash').toUpperCase()}) — Unreversed: ₹{unreversed.toFixed(2)}
                              </option>
                            )
                          })}
                        </select>
                      </div>
                    )}

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="adj-amount-input" className="form-label" style={{ fontWeight: 600 }}>
                        Adjustment Amount (₹) *
                      </label>
                      <input
                        id="adj-amount-input"
                        type="number"
                        min="0.01"
                        step="0.01"
                        data-field="amount"
                        className={`form-input ${adjustmentModal.invalidField === 'amount' ? 'ars-field-invalid' : ''}`}
                        value={adjustmentModal.amount}
                        onChange={(e) =>
                          setAdjustmentModal((prev) => ({
                            ...prev,
                            amount: e.target.value,
                            invalidField: prev.invalidField === 'amount' ? null : prev.invalidField,
                            error: prev.invalidField === 'amount' ? null : prev.error
                          }))
                        }
                        disabled={adjustmentModal.isSubmitting}
                        required
                        aria-invalid={adjustmentModal.invalidField === 'amount' ? 'true' : undefined}
                        placeholder="Enter amount (e.g. 500)"
                      />
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="adj-reason-input" className="form-label" style={{ fontWeight: 600 }}>
                        Mandatory Audit Reason *
                      </label>
                      <textarea
                        id="adj-reason-input"
                        data-field="reason"
                        className={`form-input ${adjustmentModal.invalidField === 'reason' ? 'ars-field-invalid' : ''}`}
                        rows="2"
                        value={adjustmentModal.reason}
                        onChange={(e) =>
                          setAdjustmentModal((prev) => ({
                            ...prev,
                            reason: e.target.value,
                            invalidField: prev.invalidField === 'reason' ? null : prev.invalidField,
                            error: prev.invalidField === 'reason' ? null : prev.error
                          }))
                        }
                        disabled={adjustmentModal.isSubmitting}
                        required
                        aria-invalid={adjustmentModal.invalidField === 'reason' ? 'true' : undefined}
                        placeholder="Explain why this payment is being adjusted or reversed (min 5 chars)"
                      />
                    </div>
                  </div>

                  <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                    <button
                      type="button"
                      className="btn-outline"
                      onClick={handleCloseAdjustmentModal}
                      disabled={adjustmentModal.isSubmitting}
                      style={{ minHeight: '40px', padding: '8px 16px', fontSize: '13px' }}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn-primary"
                      disabled={adjustmentModal.isSubmitting}
                      style={{ minHeight: '40px', padding: '8px 18px', fontSize: '13px', fontWeight: 600 }}
                    >
                      {adjustmentModal.isSubmitting ? 'Saving...' : 'Confirm Adjustment'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )
        })()}

        {/* Order-Level Append-Only Notepad Modal (Every role with Order Details access) */}
        {notepadOrderId && (() => {
          const notepadOrder =
            orders.find((o) => o.id === notepadOrderId) ||
            (selectedOrder && selectedOrder.id === notepadOrderId ? selectedOrder : null)
          if (!notepadOrder) return null
          return (
            <OrderNotepadModal
              order={notepadOrder}
              entries={notepadOrder.order_notepad_entries}
              historyError={notepadOrder.order_notepad_load_error}
              onClose={handleCloseOrderNotepad}
              onSave={handleSaveOrderNotepadNote}
              canWrite
            />
          )
        })()}

        {/* Record Payment Follow-up & Promise Extension Modal (Superadmin, Admin, HR & Accounts ONLY) */}
        {canCreateFollowups && followupModal.isOpen && followupModal.order && (() => {
          const modalOrder = followupModal.order
          const modalBalance = calculateOutstandingBalance(modalOrder)
          const modalSummary = computePaymentFollowupSummary(modalOrder)
          return (
            <div
              className="admin-modal-backdrop"
              onClick={() => !followupModal.isSubmitting && handleCloseFollowupModal()}
              role="dialog"
              aria-modal="true"
              aria-labelledby="followup-modal-title"
              style={{ zIndex: 1210 }}
            >
              <div
                className="admin-modal-dialog"
                onClick={(e) => e.stopPropagation()}
                style={{
                  maxWidth: '520px',
                  width: 'min(520px, calc(100vw - 24px))',
                  maxHeight: 'min(90vh, calc(100dvh - 24px))',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden'
                }}
              >
                <div className="admin-modal-header" style={{ flexShrink: 0 }}>
                  <h3 id="followup-modal-title" className="admin-modal-title">
                    Schedule Payment Follow-up — {modalOrder.order_number || modalOrder.id}
                  </h3>
                  <button
                    type="button"
                    className="modal-close-btn"
                    onClick={handleCloseFollowupModal}
                    disabled={followupModal.isSubmitting}
                    aria-label="Close follow-up modal"
                  >
                    ✕
                  </button>
                </div>

                <form onSubmit={handleConfirmFollowup} noValidate style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                  <div className="admin-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px 20px', overflowY: 'auto', flex: 1, minHeight: 0 }}>

                    <div style={{ background: '#f8fafc', padding: '10px 12px', borderRadius: '6px', border: '1px solid #e2e8f0', fontSize: '12.5px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <span style={{ color: '#64748b' }}>Actual Balance Due (Unpaid):</span>
                        <strong style={{ color: '#b91c1c' }}>₹{modalBalance.toFixed(2)}</strong>
                      </div>
                      {modalSummary.latest_promised_date && (
                        <div style={{ fontSize: '12px', color: '#475569' }}>
                          Prior Promise: <strong>{formatIstCalendarDate(modalSummary.latest_promised_date)}</strong>
                          {modalSummary.latest_promised_amount != null
                            ? ` (₹${Number(modalSummary.latest_promised_amount).toFixed(2)})`
                            : ''}{' '}
                          — preserved permanently in history.
                        </div>
                      )}
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="followup-entry-kind" className="form-label" style={{ fontWeight: 600 }}>
                        Follow-up Entry Type *
                      </label>
                      <select
                        id="followup-entry-kind"
                        className="form-select"
                        value={followupModal.entryKind}
                        onChange={(e) => {
                          const nextKind = e.target.value
                          setFollowupModal((prev) => ({
                            ...prev,
                            entryKind: nextKind,
                            resolutionOutcome:
                              nextKind === 'followup_completed'
                                ? FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
                                : prev.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
                                  ? FOLLOWUP_RESOLUTION_OUTCOMES.PENDING
                                  : prev.resolutionOutcome
                          }))
                        }}
                        disabled={followupModal.isSubmitting}
                      >
                        {Object.entries(PAYMENT_FOLLOWUP_ENTRY_KIND_LABELS)
                          .filter(([k]) => modalBalance > 0 || ['followup_completed', 'dispute_or_hold', 'followup_call'].includes(k))
                          .map(([k, label]) => (
                            <option key={k} value={k}>
                              {label}
                            </option>
                          ))}
                      </select>
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="followup-resolution-outcome" className="form-label" style={{ fontWeight: 600 }}>
                        Follow-up Resolution Status *
                      </label>
                      <select
                        id="followup-resolution-outcome"
                        className="form-select"
                        value={
                          followupModal.entryKind === 'followup_completed'
                            ? FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
                            : followupModal.resolutionOutcome
                        }
                        onChange={(e) => {
                          const nextOutcome = e.target.value
                          setFollowupModal((prev) => ({
                            ...prev,
                            resolutionOutcome: nextOutcome,
                            entryKind:
                              nextOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED && prev.entryKind === 'initial_promise'
                                ? 'followup_completed'
                                : prev.entryKind
                          }))
                        }}
                        disabled={followupModal.isSubmitting || followupModal.entryKind === 'followup_completed'}
                      >
                        <option value={FOLLOWUP_RESOLUTION_OUTCOMES.PENDING}>
                          Keep Pending / Promise Only (Keeps Red Dot Until Resolved)
                        </option>
                        <option value={FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED}>
                          Next Follow-up Scheduled (Resolves Today Until Scheduled IST Date)
                        </option>
                        <option value={FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED}>
                          Customer Reason &amp; Outcome Recorded (Resolves Current Action)
                        </option>
                        <option value={FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED}>
                          Follow-up Completed (Closes Alert With Completion Reason)
                        </option>
                      </select>
                    </div>

                    {modalBalance > 0 && followupModal.entryKind !== 'followup_completed' && (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                        <div className="form-group" style={{ margin: 0 }}>
                          <label htmlFor="followup-promised-amount" className="form-label" style={{ fontWeight: 600 }}>
                            Promised Amount (₹)
                          </label>
                          <input
                            id="followup-promised-amount"
                            type="number"
                            min="0.01"
                            max={modalBalance}
                            step="0.01"
                            data-field="promisedAmount"
                            className="form-input"
                            value={followupModal.promisedAmount}
                            onChange={(e) => setFollowupModal((prev) => ({ ...prev, promisedAmount: e.target.value }))}
                            disabled={followupModal.isSubmitting}
                            placeholder={`Up to ₹${modalBalance.toFixed(2)}`}
                          />
                        </div>

                        <div className="form-group" style={{ margin: 0 }}>
                          <label htmlFor="followup-promised-date" className="form-label" style={{ fontWeight: 600 }}>
                            Promised Date (IST){' '}
                            {['initial_promise', 'promise_extension'].includes(followupModal.entryKind) &&
                              followupModal.resolutionOutcome !== FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
                              ? '*'
                              : ''}
                          </label>
                          <input
                            id="followup-promised-date"
                            type="date"
                            data-field="promisedDate"
                            className="form-input"
                            value={followupModal.promisedDate}
                            onChange={(e) => setFollowupModal((prev) => ({ ...prev, promisedDate: e.target.value }))}
                            disabled={followupModal.isSubmitting}
                            required={
                              ['initial_promise', 'promise_extension'].includes(followupModal.entryKind) &&
                              followupModal.resolutionOutcome !== FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED
                            }
                          />
                        </div>
                      </div>
                    )}

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="followup-next-date" className="form-label" style={{ fontWeight: 600 }}>
                        Next Follow-up Date (IST Reminder){' '}
                        {followupModal.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED ? '*' : ''}
                      </label>
                      <input
                        id="followup-next-date"
                        type="date"
                        className="form-input"
                        value={followupModal.nextFollowupDate}
                        onChange={(e) => setFollowupModal((prev) => ({ ...prev, nextFollowupDate: e.target.value }))}
                        disabled={followupModal.isSubmitting}
                        required={followupModal.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED}
                      />
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="followup-customer-response" className="form-label" style={{ fontWeight: 600 }}>
                        Customer Response / Reason{' '}
                        {followupModal.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED ? '*' : '(Optional)'}
                      </label>
                      <input
                        id="followup-customer-response"
                        type="text"
                        list="followup-response-presets"
                        className="form-input"
                        value={followupModal.customerResponse}
                        onChange={(e) => setFollowupModal((prev) => ({ ...prev, customerResponse: e.target.value }))}
                        disabled={followupModal.isSubmitting}
                        required={followupModal.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED}
                        placeholder="Select or type customer response..."
                      />
                      <datalist id="followup-response-presets">
                        {CUSTOMER_RESPONSE_PRESETS.map((preset) => (
                          <option key={preset} value={preset} />
                        ))}
                      </datalist>
                    </div>

                    <div className="form-group" style={{ margin: 0 }}>
                      <label htmlFor="followup-call-notes" className="form-label" style={{ fontWeight: 600 }}>
                        {followupModal.resolutionOutcome === FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED ||
                          followupModal.entryKind === 'followup_completed'
                          ? 'Completion Reason & Outcome Notes *'
                          : 'Call Notes & Outcome *'}
                      </label>
                      <textarea
                        id="followup-call-notes"
                        data-field="callNotes"
                        className="form-input"
                        rows="3"
                        value={followupModal.callNotes}
                        onChange={(e) => setFollowupModal((prev) => ({ ...prev, callNotes: e.target.value }))}
                        disabled={followupModal.isSubmitting}
                        required
                        placeholder="Record call summary, agreed payment mode, extension reason..."
                      />
                    </div>
                  </div>

                  {followupModal.error && (
                    <div
                      role="alert"
                      style={{
                        margin: '0 20px 10px',
                        background: '#fee2e2',
                        border: '1px solid #f87171',
                        borderRadius: '6px',
                        padding: '10px 12px',
                        fontSize: '12.5px',
                        fontWeight: 600,
                        color: '#991b1b',
                        flexShrink: 0
                      }}
                    >
                      {followupModal.error}
                    </div>
                  )}

                  <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn-outline"
                      onClick={handleCloseFollowupModal}
                      disabled={followupModal.isSubmitting}
                      style={{ minHeight: '40px', padding: '8px 16px', fontSize: '13px' }}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn-primary"
                      disabled={followupModal.isSubmitting}
                      style={{ minHeight: '40px', padding: '8px 18px', fontSize: '13px', fontWeight: 600 }}
                    >
                      {followupModal.isSubmitting ? 'Saving...' : 'Save Follow-up History'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )
        })()}

      </div>
      {isCustomerEmailModalOpen && selectedOrder && (() => {
        const displayOrder = orders.find((o) => o.id === selectedOrder.id) || selectedOrder
        return (
          <CustomerEmailModal
            isOpen={isCustomerEmailModalOpen}
            onClose={() => setIsCustomerEmailModalOpen(false)}
            title="Customer Email Preview — Sales Order"
            recipientEmail={displayOrder.customer_email || resolveCustomerEmail(displayOrder)}
            subject={'ARS Computers | Order Details | ' + displayOrder.order_number}
            bodyText={formatOrderCustomerDispatch(displayOrder)}
            shareableAttachments={(displayOrder.order_attachments || []).filter(
              (a) => a.is_customer_shareable
            )}
            totalAttachmentCount={(displayOrder.order_attachments || []).length}
          />
        )
      })()}
      {/* Customer Share Link Generated Modal */}
      {createdShareInfo && (
        <div className="admin-modal-backdrop" onClick={() => setCreatedShareInfo(null)}>
          <div className="admin-modal-card" style={{ maxWidth: '520px' }} onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 600 }}>Customer Share Link Generated</h3>
              <button type="button" className="admin-modal-close" onClick={() => setCreatedShareInfo(null)}>×</button>
            </div>
            <div className="admin-modal-body" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <p style={{ fontSize: '13px', color: '#334155', margin: 0 }}>
                Customer share link for <strong>{createdShareInfo.filename}</strong> has been generated.
              </p>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  readOnly
                  value={createdShareInfo.shareUrl}
                  style={{ flex: 1, padding: '8px 10px', fontSize: '12px', border: '1px solid #cbd5e1', borderRadius: '6px', background: '#f8fafc' }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '8px 14px', fontSize: '12px' }}
                  onClick={async () => {
                    await navigator.clipboard.writeText(createdShareInfo.shareUrl)
                    setCreatedShareInfo((prev) => (prev ? { ...prev, copied: true } : null))
                    setTimeout(() => setCreatedShareInfo((prev) => (prev ? { ...prev, copied: false } : null)), 2500)
                  }}
                >
                  {createdShareInfo.copied ? 'Copied!' : 'Copy'}
                </button>
              </div>
              <div style={{ background: '#f1f5f9', padding: '10px 12px', borderRadius: '6px', fontSize: '11px', color: '#475569', lineHeight: 1.5 }}>
                <div><strong>Validity:</strong> Link is valid for 48 hours.</div>
                <div style={{ marginTop: '4px', color: '#64748b' }}>
                  <strong>Revocation Guarantee:</strong> Future requests are rejected immediately if revoked, but previously downloaded local files cannot be remotely revoked.
                </div>
              </div>
            </div>
            <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', padding: '12px 16px' }}>
              <button type="button" className="btn-outline" onClick={() => setCreatedShareInfo(null)}>Close</button>
            </div>
          </div>
        </div>
      )}
      {/* Lightbox / Attachment Inline Preview Modal */}
      {attachmentLightbox.isOpen && (
        <OrderAttachmentPreviewModal
          isOpen={attachmentLightbox.isOpen}
          onClose={() => setAttachmentLightbox({ isOpen: false, attachments: [], initialIndex: 0 })}
          attachments={attachmentLightbox.attachments}
          initialIndex={attachmentLightbox.initialIndex}
          getOrderAttachmentPreviewUrl={getOrderAttachmentPreviewUrl}
          getOrderAttachmentDownloadUrl={getOrderAttachmentDownloadUrl}
        />
      )}

      {/* Edit Order Modal */}
      {editingOrder && (
        <Suspense fallback={null}>
          <EditOrderModal
            isOpen={Boolean(editingOrder)}
            order={editingOrder}
            onClose={() => setEditingOrder(null)}
            onOrderUpdated={(result) => {
              showToast('Order updated successfully.', 'success')
              setEditingOrder(null)
              if (selectedOrder && editingOrder && selectedOrder.id === editingOrder.id) {
                if (loadOrderDetails) {
                  loadOrderDetails(editingOrder.id).catch(() => { })
                }
                setSelectedOrder((prev) => (prev ? { ...prev, ...(result && typeof result === 'object' ? result : {}) } : null))
              }
            }}
          />
        </Suspense>
      )}

      {/* Order Deletion / Removal to Bin Modal */}
      {deletionModal.isOpen && deletionModal.order && (
        <div
          className="admin-modal-backdrop"
          onClick={() =>
            !deletionModal.isSubmitting &&
            setDeletionModal({
              isOpen: false,
              order: null,
              category: 'Customer Cancelled',
              reason: DEFAULT_DELETION_REASONS['Customer Cancelled'],
              error: null,
              isSubmitting: false
            })
          }
        >
          <div className="admin-modal-card" style={{ maxWidth: '480px' }} onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 600, color: '#b91c1c' }}>
                {isSuperadmin ? '🗑️ Remove Order to Bin' : '⚠️ Request Order Deletion'}
              </h3>
              <button
                type="button"
                className="admin-modal-close"
                onClick={() =>
                  setDeletionModal({
                    isOpen: false,
                    order: null,
                    category: 'Customer Cancelled',
                    reason: DEFAULT_DELETION_REASONS['Customer Cancelled'],
                    error: null,
                    isSubmitting: false
                  })
                }
                disabled={deletionModal.isSubmitting}
              >
                ×
              </button>
            </div>
            <form onSubmit={handleConfirmDeletion} noValidate>
              <div className="admin-modal-body" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {deletionModal.error && (
                  <div style={{ padding: '8px 12px', background: '#fee2e2', color: '#b91c1c', borderRadius: '6px', fontSize: '12px' }}>
                    {deletionModal.error}
                  </div>
                )}
                <p style={{ fontSize: '13px', color: '#334155', margin: 0 }}>
                  Order: <strong>{deletionModal.order.order_number}</strong> ({deletionModal.order.customer_name})
                </p>
                <div>
                  <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '4px' }}>
                    Removal Category
                  </label>
                  <select
                    className="form-select"
                    value={deletionModal.category}
                    onChange={(e) => handleDeletionCategoryChange(e.target.value)}
                    disabled={deletionModal.isSubmitting}
                  >
                    <option value="Customer Cancelled">Customer Cancelled</option>
                    <option value="Spam / Fake Order">Spam / Fake Order</option>
                    <option value="Duplicate Order">Duplicate Order</option>
                    <option value="Invalid Request">Invalid Request</option>
                    <option value="Other">Other Reason</option>
                  </select>
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '4px' }}>
                    Reason / Notes (Mandatory, min 5 chars)
                  </label>
                  <textarea
                    rows="3"
                    required
                    data-field="reason"
                    className={`form-input ${deletionModal.error ? 'ars-field-invalid' : ''}`}
                    value={deletionModal.reason}
                    onChange={(e) => setDeletionModal((prev) => ({ ...prev, reason: e.target.value }))}
                    placeholder="Provide explicit operational context for audit records..."
                    disabled={deletionModal.isSubmitting}
                  />
                </div>
                <div style={{ background: '#f8fafc', padding: '10px 12px', borderRadius: '6px', fontSize: '11px', color: '#64748b' }}>
                  {isSuperadmin
                    ? 'Orders moved to Bin are safely soft-deleted with financial ledger history intact. They can be restored at any time by Head Superadmin.'
                    : 'Your request will be submitted to Head Superadmin for review and approval.'}
                </div>
              </div>
              <div className="admin-modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '12px 16px' }}>
                <button
                  type="button"
                  className="btn-outline"
                  onClick={() =>
                    setDeletionModal({
                      isOpen: false,
                      order: null,
                      category: 'Customer Cancelled',
                      reason: DEFAULT_DELETION_REASONS['Customer Cancelled'],
                      error: null,
                      isSubmitting: false
                    })
                  }
                  disabled={deletionModal.isSubmitting}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  style={{ background: '#e11d48', borderColor: '#e11d48' }}
                  disabled={deletionModal.isSubmitting}
                >
                  {deletionModal.isSubmitting ? 'Processing...' : isSuperadmin ? 'Confirm Remove to Bin' : 'Submit Deletion Request'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Monthly Business Analytics Full-Screen Overlay */}
      <BusinessAnalyticsOverlay
        isOpen={isBusinessAnalyticsOpen}
        onClose={() => setIsBusinessAnalyticsOpen(false)}
      />
    </AdminLayout>
  )
}
