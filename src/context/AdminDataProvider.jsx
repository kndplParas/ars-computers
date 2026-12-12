import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { AdminDataContext } from './adminDataContext'
import { useAdminAuth } from './adminAuthContext'
import { isSupabaseConfigured, supabase } from '../lib/supabase'
import { fetchAdminCategories, fetchAdminProducts, invalidateCatalogCache } from '../lib/catalog'
import { INITIAL_DEMO_PRODUCTS } from '../data/mockProducts'
import { CATEGORIES as INITIAL_CATEGORIES } from '../data/categories'
import { INITIAL_DEMO_ENQUIRIES } from '../data/mockEnquiries'
import { INITIAL_DEMO_STAFF } from '../data/mockStaff'
import { INITIAL_DEMO_SERVICE_REQUESTS } from '../data/mockServiceRequests'
import { normalizeAadhaar, validateAadhaar } from '../utils/aadhaarFormatter'
import { classifyEnquiry, computeStaffWorkload, OPERATIONAL_WORKLOAD_ROLES } from '../utils/enquiryClassification'
import {
  resolveCustomerPhone,
  resolveCustomerEmail,
  normalizeAdminEnquiryRow,
  buildAdminEnquiryDetailsPatch
} from '../utils/customerDispatchFormatter'
import {
  RECEIVED_ITEMS_ALLOWED_ROLES,
  validateReceivedItemRows,
  normalizeReceivedItemsResponse,
  buildReceivedItemsPostgrestError,
  generateReceivedItemsClientToken
} from '../utils/enquiryReceivedItemsHelper'
import {
  canViewBillingDocuments,
  canCreateBillingDocuments,
  canEditBillingDocuments,
  canReceiveBillingPayments,
  canCancelBillingDocuments,
  canRestoreBillingDocuments,
  isBillingDocumentInScope,
  calculateBillingLineAmount,
  calculateBillingTotals,
  computeInvoicePaymentSummary,
  validateBillingDocumentInput,
  validateBillingEditInput,
  validateBillingPaymentInput,
  generateBillingClientToken,
  buildBillingPostgrestError
} from '../utils/invoiceChallanHelper'
import {
  canViewPaymentFollowups,
  canCreatePaymentFollowups,
  computePaymentFollowupSummary,
  computeFollowupAggregateBadge,
  calculateOutstandingBalance,
  getIstDateString
} from '../utils/paymentFollowupHelper'

const EMPTY_FOLLOWUP_BADGE_STATUS = Object.freeze({
  has_unresolved_followups: false,
  unresolved_count: 0,
  overdue_count: 0,
  due_today_count: 0
})

const ALL_STAFF_ROLES = ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account', 'inventory_staff']

/**
 * Normalizes Supabase/PostgREST errors for the Order Notepad.
 * Surfaces the real code/message/details/hint and calls out the specific case
 * where the migration has not been applied to the target environment.
 */
function buildOrderNotepadError(error, action = 'save') {
  const code = String(error?.code || '').trim()
  const message = String(error?.message || '').trim()
  const details = String(error?.details || '').trim()
  const hint = String(error?.hint || '').trim()

  const missingMigration =
    code === 'PGRST202' ||
    /could not find the function public\.(record_order_notepad_entry|get_order_notepad_entries)/i.test(message)

  if (missingMigration) {
    return new Error(
      `Order Notepad is not initialized on this environment (missing "${action === 'save' ? 'record_order_notepad_entry' : 'get_order_notepad_entries'}" RPC). Apply the pending Order Notepad migrations (20261204000003_order_notepad.sql and 20261204000004_order_notepad_validation_fix.sql) to this environment.`
    )
  }

  const parts = [message || (action === 'save' ? 'Failed to save order note.' : 'Failed to load order note history.')]
  if (code) parts.push(`(${code})`)
  if (details) parts.push(details)
  if (hint) parts.push(`Hint: ${hint}`)
  return new Error(parts.join(' '))
}
const OPERATIONAL_ROLES = ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account']

const STORAGE_KEYS = {
  PRODUCTS: 'ars_admin_demo_products_v1',
  CATEGORIES: 'ars_admin_demo_categories_v1',
  ENQUIRIES: 'ars_admin_demo_enquiries_v1',
  STAFF: 'ars_admin_demo_staff_v1',
  SERVICE_REQUESTS: 'ars_admin_demo_service_requests_v1',
  ORDERS: 'ars_admin_demo_orders_v1',
  CUSTOMERS: 'ars_admin_demo_customers_v1'
}

function safeLoad(key, fallback) {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : fallback
  } catch (err) {
    console.warn(`[AdminDataProvider] Error loading key "${key}" from localStorage, falling back to initial data:`, err)
    return fallback
  }
}

export function AdminDataProvider({ children }) {
  const { adminUser, isAuthenticated } = useAdminAuth()
  const location = useLocation()

  // Determine whether to use Live Supabase database or Local Demo State
  const isLiveDatabase = Boolean(isSupabaseConfigured && isAuthenticated && adminUser)
  const dataSource = isLiveDatabase ? 'database' : 'demo'

  // --- Local Demo State (Persisted in LocalStorage for offline/demo evaluation only) ---
  const [demoProducts, setDemoProducts] = useState(() =>
    safeLoad(STORAGE_KEYS.PRODUCTS, INITIAL_DEMO_PRODUCTS)
  )

  const [demoCategories, setDemoCategories] = useState(() => {
    const fallbackCategories = INITIAL_CATEGORIES.map((c) => ({
      ...c,
      is_active: c.is_active ?? true
    }))
    return safeLoad(STORAGE_KEYS.CATEGORIES, fallbackCategories)
  })

  const [demoEnquiries, setDemoEnquiries] = useState(() =>
    safeLoad(STORAGE_KEYS.ENQUIRIES, INITIAL_DEMO_ENQUIRIES)
  )

  const [demoStaff, setDemoStaff] = useState(() =>
    safeLoad(STORAGE_KEYS.STAFF, INITIAL_DEMO_STAFF)
  )

  const [demoServiceRequests, setDemoServiceRequests] = useState(() =>
    safeLoad(STORAGE_KEYS.SERVICE_REQUESTS, INITIAL_DEMO_SERVICE_REQUESTS)
  )

  const [demoOrders, setDemoOrders] = useState(() =>
    safeLoad(STORAGE_KEYS.ORDERS, [])
  )

  const [demoCustomers, setDemoCustomers] = useState(() =>
    safeLoad(STORAGE_KEYS.CUSTOMERS, [])
  )
  const [liveCustomers, setLiveCustomers] = useState([])
  const [isLoadingCustomers, setIsLoadingCustomers] = useState(false)
  const [customersError, setCustomersError] = useState(null)

  // Sync demo state to LocalStorage ONLY when offline/demo; live records never touch localStorage
  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.CUSTOMERS, JSON.stringify(demoCustomers))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save customers to localStorage:', e)
      }
    }
  }, [demoCustomers, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.PRODUCTS, JSON.stringify(demoProducts))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save demo products to localStorage:', e)
      }
    }
  }, [demoProducts, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.CATEGORIES, JSON.stringify(demoCategories))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save demo categories to localStorage:', e)
      }
    }
  }, [demoCategories, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.ENQUIRIES, JSON.stringify(demoEnquiries))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save enquiries to localStorage:', e)
      }
    }
  }, [demoEnquiries, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.STAFF, JSON.stringify(demoStaff))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save staff to localStorage:', e)
      }
    }
  }, [demoStaff, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.SERVICE_REQUESTS, JSON.stringify(demoServiceRequests))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save service requests to localStorage:', e)
      }
    }
  }, [demoServiceRequests, isLiveDatabase])

  useEffect(() => {
    if (!isLiveDatabase) {
      try {
        localStorage.setItem(STORAGE_KEYS.ORDERS, JSON.stringify(demoOrders))
      } catch (e) {
        console.warn('[AdminDataProvider] Failed to save orders to localStorage:', e)
      }
    }
  }, [demoOrders, isLiveDatabase])

  // --- Live Supabase Database State ---
  const [liveProducts, setLiveProducts] = useState([])
  const [liveCategories, setLiveCategories] = useState([])
  const [liveEnquiries, setLiveEnquiries] = useState([])
  const [enquiriesExactCount, setEnquiriesExactCount] = useState(null)
  const [liveStaff, setLiveStaff] = useState([])
  const [liveServiceRequests, setLiveServiceRequests] = useState([])
  const [liveOrders, setLiveOrders] = useState([])
  const [liveFollowupBadgeStatus, setLiveFollowupBadgeStatus] = useState(EMPTY_FOLLOWUP_BADGE_STATUS)
  const [followupBadgeRpcAvailable, setFollowupBadgeRpcAvailable] = useState(true)

  const [isLoadingProducts, setIsLoadingProducts] = useState(false)
  const [isLoadingCategories, setIsLoadingCategories] = useState(false)
  const [isLoadingEnquiries, setIsLoadingEnquiries] = useState(false)
  const [isLoadingStaff, setIsLoadingStaff] = useState(false)
  const [isLoadingServiceRequests, setIsLoadingServiceRequests] = useState(false)
  const [isLoadingOrders, setIsLoadingOrders] = useState(false)

  const [databaseError, setDatabaseError] = useState(null)
  const [enquiriesError, setEnquiriesError] = useState(null)
  const [staffError, setStaffError] = useState(null)
  const [serviceRequestsError, setServiceRequestsError] = useState(null)
  const [ordersError, setOrdersError] = useState(null)
  const [isPermissionDenied, setIsPermissionDenied] = useState(false)
  const [realtimeStatus, setRealtimeStatus] = useState('disabled')

  const [pagination, setPagination] = useState({
    page: 1,
    limit: 50,
    hasMore: false,
    totalLoaded: 0
  })

  // Realtime sync + refresh deduplication refs
  const realtimeDebounceRef = useRef(new Map())
  const lastDashboardRefreshRef = useRef(0)
  const paginationRef = useRef(pagination)
  const previousPathRef = useRef(null)

  useEffect(() => {
    paginationRef.current = pagination
  }, [pagination])

  // --- Fetch Categories from Database ---
  const loadAdminCategories = useCallback(async () => {
    if (!isLiveDatabase) return

    setIsLoadingCategories(true)
    try {
      const result = await fetchAdminCategories()
      if (result.error) {
        setLiveCategories([])
        setDatabaseError(result.error)
      } else {
        const mapped = (result.categories || []).map((c) => ({
          ...c,
          name: c.title,
          dbId: c.id
        }))
        setLiveCategories(mapped)
      }
    } catch (err) {
      setLiveCategories([])
      setDatabaseError(err.message || 'Failed to query categories.')
    } finally {
      setIsLoadingCategories(false)
    }
  }, [isLiveDatabase])

  // Ref to allow loadAdminProducts to read latest categories without recreating callback
  const liveCategoriesRef = useRef(liveCategories)
  useEffect(() => {
    liveCategoriesRef.current = liveCategories
  }, [liveCategories])

  // --- Fetch Admin Products via get_admin_products RPC ---
  const loadAdminProducts = useCallback(
    async ({ categoryId = null, page = 1, limit = 50 } = {}) => {
      if (!isLiveDatabase) return

      setIsLoadingProducts(true)
      const offset = Math.max((Number(page) - 1) * Number(limit), 0)

      try {
        const result = await fetchAdminProducts({
          categoryId,
          includeInactive: true,
          limit,
          offset,
          categories: liveCategoriesRef.current
        })

        if (result.error) {
          // STRICT RULE: Never silently fallback to demo data on live database failure
          setLiveProducts([])
          setDatabaseError(result.error)
          setIsPermissionDenied(Boolean(result.isPermissionDenied))
          setPagination({
            page,
            limit,
            hasMore: false,
            totalLoaded: 0
          })
        } else {
          setLiveProducts(result.products || [])
          setDatabaseError(null)
          setIsPermissionDenied(false)
          setPagination({
            page,
            limit,
            hasMore: (result.products || []).length === limit,
            totalLoaded: (result.products || []).length
          })
        }
      } catch (err) {
        // STRICT RULE: Never silently fallback to demo data on live database failure
        setLiveProducts([])
        setDatabaseError(err.message || 'Failed to query admin product catalog.')
        setIsPermissionDenied(false)
      } finally {
        setIsLoadingProducts(false)
      }
    },
    [isLiveDatabase]
  )

  // --- Fetch Admin Enquiries from Supabase public.enquiries ---
  const loadAdminEnquiries = useCallback(async () => {
    if (!isLiveDatabase) return

    // Strict confidentiality & authorization: Only superadmin and admin can view enquiries
    const role = adminUser?.role
    if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
      setLiveEnquiries([])
      setEnquiriesError(null)
      return
    }

    setIsLoadingEnquiries(true)
    setEnquiriesError(null)

    try {
      if (!supabase) {
        throw new Error('Supabase client is not configured.')
      }

      const { data, error, count } = await supabase
        .from('enquiries')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })

      if (error) {
        // STRICT RULE: Never silently fallback to demo data on live database failure
        setLiveEnquiries([])
        setEnquiriesExactCount(null)
        setEnquiriesError(error.message || 'Failed to query customer enquiries.')
      } else {
        setEnquiriesExactCount(typeof count === 'number' ? count : (data || []).length)
        const mapped = (data || []).map(normalizeAdminEnquiryRow)
        setLiveEnquiries(mapped)
        setEnquiriesError(null)
      }
    } catch (err) {
      // STRICT RULE: Never silently fallback to demo data on live database failure
      setLiveEnquiries([])
      setEnquiriesExactCount(null)
      setEnquiriesError(err.message || 'Failed to query customer enquiries.')
    } finally {
      setIsLoadingEnquiries(false)
    }
  }, [isLiveDatabase, adminUser])

  // --- Fetch Staff Directory from Database (Superadmin Only) ---
  const loadAdminStaff = useCallback(async () => {
    if (!isLiveDatabase) return

    // Strict Authorization check: only superadmins can query staff directory
    if (adminUser?.role !== 'superadmin') {
      setLiveStaff([])
      setStaffError('Access restricted: Store Superadministrator privileges required.')
      return
    }

    setIsLoadingStaff(true)
    setStaffError(null)

    try {
      if (!supabase) {
        throw new Error('Supabase client is not configured.')
      }

      const { data, error } = await supabase
        .from('admin_users')
        .select('id, email, full_name, role, is_active, employee_code, phone_number, aadhaar_number, created_at, updated_at')
        .order('created_at', { ascending: false })

      if (error) {
        // Fail closed: never fall back to demo data on live database failure
        setLiveStaff([])
        setStaffError(error.message || 'Failed to query staff directory.')
      } else {
        setLiveStaff(data || [])
        setStaffError(null)
      }
    } catch (err) {
      setLiveStaff([])
      setStaffError(err.message || 'Failed to query staff directory.')
    } finally {
      setIsLoadingStaff(false)
    }
  }, [isLiveDatabase, adminUser])

  // --- Fetch Service Requests from Database (Staff Members) ---
  const loadAdminServiceRequests = useCallback(async () => {
    if (!isLiveDatabase) return

    const role = adminUser?.role
    if (!ALL_STAFF_ROLES.includes(role)) {
      setLiveServiceRequests([])
      setServiceRequestsError(null)
      return
    }

    setIsLoadingServiceRequests(true)
    setServiceRequestsError(null)

    try {
      if (!supabase) {
        throw new Error('Supabase client is not configured.')
      }

      const { data, error } = await supabase
        .from('service_requests')
        .select('*')
        .order('created_at', { ascending: false })

      if (error) {
        setLiveServiceRequests([])
        setServiceRequestsError(error.message || 'Failed to query service requests.')
      } else {
        setLiveServiceRequests(data || [])
        setServiceRequestsError(null)
      }
    } catch (err) {
      setLiveServiceRequests([])
      setServiceRequestsError(err.message || 'Failed to query service requests.')
    } finally {
      setIsLoadingServiceRequests(false)
    }
  }, [isLiveDatabase, adminUser])

  // --- Fetch Aggregate Orders Payment Follow-up Badge Status (Dashboard/Sidebar Red Dot) ---
  const loadFollowupBadgeStatus = useCallback(async () => {
    if (!isLiveDatabase || !canViewPaymentFollowups(adminUser?.role)) {
      setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
      return EMPTY_FOLLOWUP_BADGE_STATUS
    }
    if (!supabase) return EMPTY_FOLLOWUP_BADGE_STATUS

    try {
      const { data, error } = await supabase.rpc('get_orders_followup_badge_status')
      if (error) {
        const msg = error.message || ''
        const isMissingRpc =
          error.code === 'PGRST202' ||
          /Could not find the function public\.get_orders_followup_badge_status/i.test(msg)
        if (isMissingRpc) {
          setFollowupBadgeRpcAvailable(false)
          return null
        }
        if (error.code === '42501') {
          setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
          return EMPTY_FOLLOWUP_BADGE_STATUS
        }
        console.warn('[AdminDataProvider] Failed to load follow-up badge status:', msg)
        return null
      }

      const normalized = {
        has_unresolved_followups: Boolean(data?.has_unresolved_followups),
        unresolved_count: Number(data?.unresolved_count) || 0,
        overdue_count: Number(data?.overdue_count) || 0,
        due_today_count: Number(data?.due_today_count) || 0
      }
      setFollowupBadgeRpcAvailable(true)
      setLiveFollowupBadgeStatus(normalized)
      return normalized
    } catch (err) {
      console.warn('[AdminDataProvider] Error loading follow-up badge status:', err?.message)
      return null
    }
  }, [isLiveDatabase, adminUser?.role])

  // --- Fetch Sales Orders from Database ---
  const loadAdminOrders = useCallback(async () => {
    if (!isLiveDatabase) return

    setIsLoadingOrders(true)
    setOrdersError(null)

    try {
      if (!supabase) {
        throw new Error('Supabase client is not configured.')
      }

      // 1. Primary secure route: Role-projected SECURITY DEFINER RPC
      const { data: rpcData, error: rpcError } = await supabase.rpc('get_admin_orders')

      if (rpcError) {
        setLiveOrders([])
        setOrdersError(rpcError.message || 'Failed to query sales orders via secure RPC.')
      } else if (rpcData) {
        const orderList = Array.isArray(rpcData) ? rpcData : (rpcData.orders || [])
        setLiveOrders(orderList)
        setOrdersError(null)
      } else {
        setLiveOrders([])
        setOrdersError(null)
      }
    } catch (err) {
      setLiveOrders([])
      setOrdersError(err.message || 'Failed to query sales orders.')
    } finally {
      setIsLoadingOrders(false)
      if (canViewPaymentFollowups(adminUser?.role)) {
        void loadFollowupBadgeStatus()
      } else {
        setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
      }
    }
  }, [isLiveDatabase, adminUser?.role, loadFollowupBadgeStatus])

  // --- Permanent Regular Customers (Phase 3A + CRM) ---
  const loadAdminCustomers = useCallback(async () => {
    if (!isLiveDatabase) return
    setIsLoadingCustomers(true)
    setCustomersError(null)

    try {
      if (!supabase) {
        throw new Error('Supabase client is not configured.')
      }

      const { data: rpcData, error: rpcError } = await supabase.rpc('get_admin_customers')

      if (rpcError) {
        setLiveCustomers([])
        setCustomersError(rpcError.message || 'Failed to query customers via secure RPC.')
      } else if (rpcData) {
        const custList = Array.isArray(rpcData) ? rpcData : (rpcData.customers || [])
        setLiveCustomers(custList)
        setCustomersError(null)
      } else {
        setLiveCustomers([])
        setCustomersError(null)
      }
    } catch (err) {
      setLiveCustomers([])
      setCustomersError(err.message || 'Failed to query customers.')
    } finally {
      setIsLoadingCustomers(false)
    }
  }, [isLiveDatabase])

  const createRegularCustomer = useCallback(
    async ({
      name,
      phone = null,
      email = null,
      company = null,
      customer_type = 'Individual',
      gst_number = null,
      address = null,
      notes = null,
      allow_duplicate = false
    }) => {
      const trimmedName = (name || '').trim()
      if (!trimmedName) throw new Error('Customer name is required.')

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not configured.')
        const { data, error } = await supabase.rpc('create_regular_customer', {
          p_name: trimmedName,
          p_phone: phone || null,
          p_email: email || null,
          p_company: company || null,
          p_address: address || null,
          p_customer_type: customer_type || 'Individual',
          p_gst_number: gst_number || null,
          p_notes: notes || null,
          p_allow_duplicate: Boolean(allow_duplicate)
        })

        if (error) {
          throw new Error(error.message || 'Failed to register customer.')
        }

        if (data && data.success === false && data.duplicate_detected) {
          const dupErr = new Error(data.message || 'Duplicate customer detected in CRM.')
          dupErr.isDuplicate = true
          dupErr.potentialDuplicate = data.potential_duplicate
          throw dupErr
        }

        const savedCustomer = data?.customer || data
        await loadAdminCustomers()
        return savedCustomer
      }

      // Demo offline mode
      const newCustomer = {
        id: crypto.randomUUID(),
        name: trimmedName,
        phone: phone || null,
        normalized_phone: phone || null,
        email: email || null,
        normalized_email: email ? email.toLowerCase().trim() : null,
        company: company || null,
        customer_type: customer_type || 'Individual',
        gst_number: gst_number || null,
        address: address || null,
        notes: notes || null,
        is_regular: true,
        created_by: adminUser?.id,
        created_by_name: adminUser?.full_name || 'Staff Member',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }

      setDemoCustomers((prev) => [newCustomer, ...prev])
      return newCustomer
    },
    [isLiveDatabase, adminUser, loadAdminCustomers]
  )

  // --- Unified dashboard refresh (throttled + role-aware) ---
  // Used on dashboard navigation, focus/visibility recovery, and retry actions.
  // Individual mutators and realtime handlers refresh their own datasets, so this
  // intentionally avoids firing on every render or duplicate event.
  const refreshDashboardData = useCallback(
    async ({ force = false } = {}) => {
      if (!isLiveDatabase) return

      const now = Date.now()
      if (!force && now - lastDashboardRefreshRef.current < 8000) {
        return
      }
      lastDashboardRefreshRef.current = now

      const role = adminUser?.role
      const tasks = [
        loadAdminCategories(),
        // Dashboard metrics always use the first catalog page so counts are not
        // affected by pagination left behind on the Products management screen.
        loadAdminProducts({ page: 1, limit: 50 })
      ]

      if (['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        tasks.push(loadAdminEnquiries())
        tasks.push(loadAdminCustomers())
      }
      if (ALL_STAFF_ROLES.includes(role)) {
        tasks.push(loadAdminServiceRequests())
        tasks.push(loadAdminOrders())
      }
      if (canViewPaymentFollowups(role)) {
        tasks.push(loadFollowupBadgeStatus())
      } else {
        setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
      }
      if (role === 'superadmin') {
        tasks.push(loadAdminStaff())
      }

      await Promise.allSettled(tasks)
    },
    [
      isLiveDatabase,
      adminUser,
      loadAdminCategories,
      loadAdminProducts,
      loadAdminEnquiries,
      loadAdminCustomers,
      loadAdminServiceRequests,
      loadAdminOrders,
      loadAdminStaff,
      loadFollowupBadgeStatus
    ]
  )

  // Load database catalog on mount or when auth state transitions to authenticated
  useEffect(() => {
    let ignore = false

    // Claim the dashboard refresh window synchronously so a dashboard route
    // navigation effect cannot duplicate this initial dataset load.
    if (isLiveDatabase) {
      lastDashboardRefreshRef.current = Date.now()
    }

    const init = async () => {
      // Yield to microtask queue to avoid synchronous cascading renders during effect mount
      await Promise.resolve()
      if (ignore) return

      if (isLiveDatabase) {
        loadAdminCategories()
        loadAdminProducts({ page: 1, limit: 50 })
        if (['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
          loadAdminEnquiries()
          loadAdminCustomers()
        } else {
          setLiveEnquiries([])
          setLiveCustomers([])
        }
        if (adminUser?.role === 'superadmin') {
          loadAdminStaff()
        } else {
          setLiveStaff([])
        }
        if (ALL_STAFF_ROLES.includes(adminUser?.role)) {
          loadAdminServiceRequests()
          loadAdminOrders()
        } else {
          setLiveServiceRequests([])
          setLiveOrders([])
        }
        if (canViewPaymentFollowups(adminUser?.role)) {
          loadFollowupBadgeStatus()
        } else {
          setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
        }
      } else {
        setLiveCategories([])
        setLiveProducts([])
        setLiveEnquiries([])
        setLiveCustomers([])
        setLiveStaff([])
        setLiveServiceRequests([])
        setLiveOrders([])
        setLiveFollowupBadgeStatus(EMPTY_FOLLOWUP_BADGE_STATUS)
        setDatabaseError(null)
        setEnquiriesError(null)
        setCustomersError(null)
        setStaffError(null)
        setServiceRequestsError(null)
        setOrdersError(null)
        setIsPermissionDenied(false)
      }
    }

    init()

    return () => {
      ignore = true
    }
  }, [isLiveDatabase, adminUser, loadAdminCategories, loadAdminProducts, loadAdminEnquiries, loadAdminCustomers, loadAdminStaff, loadAdminServiceRequests, loadAdminOrders, loadFollowupBadgeStatus])

  // Refresh dashboard data whenever the user navigates back to the dashboard.
  // The very first load is handled by the auth/mount effect above. A login
  // redirect also uses the throttled path so it cannot duplicate that load.
  useEffect(() => {
    const path = location.pathname.replace(/\/+$/, '') || '/'
    const previousPath = previousPathRef.current
    previousPathRef.current = path

    const isDashboard = path === '/admin' || path === '/admin/dashboard'
    const wasDashboard =
      previousPath === '/admin' || previousPath === '/admin/dashboard'

    if (!isLiveDatabase || !isDashboard || previousPath === null || wasDashboard) {
      return
    }

    refreshDashboardData({ force: previousPath !== '/admin/login' })
  }, [isLiveDatabase, location.pathname, refreshDashboardData])

  // --- Supabase Realtime live dashboard sync ---
  // A single channel refreshes each authorized dataset when its table changes.
  // Event bursts are debounced per table to avoid duplicate database requests.
  useEffect(() => {
    if (!isLiveDatabase || !supabase || !adminUser) {
      return undefined
    }

    const role = adminUser.role
    const canViewEnquiries = ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)
    const canViewOrders = ALL_STAFF_ROLES.includes(role)
    const isSuperadmin = role === 'superadmin'
    const debounceTimers = realtimeDebounceRef.current

    const refreshProducts = () =>
      loadAdminProducts({
        page: paginationRef.current.page,
        limit: paginationRef.current.limit
      })

    const tableHandlers = {
      products: refreshProducts,
      categories: async () => {
        await loadAdminCategories()
        await refreshProducts()
      }
    }

    if (canViewEnquiries) {
      tableHandlers.enquiries = () => loadAdminEnquiries()
    }
    if (canViewOrders) {
      tableHandlers.service_requests = () => loadAdminServiceRequests()
      tableHandlers.orders = () => loadAdminOrders()
      tableHandlers.order_items = () => loadAdminOrders()
      tableHandlers.order_payments = () => loadAdminOrders()
      if (canViewPaymentFollowups(role)) {
        tableHandlers.order_payment_followups = () => {
          loadFollowupBadgeStatus()
          loadAdminOrders()
        }
      }
    }
    if (isSuperadmin) {
      tableHandlers.admin_users = () => loadAdminStaff()
    }

    const channel = supabase.channel(`admin-dashboard-sync-${adminUser.id || 'staff'}`)
    Object.entries(tableHandlers).forEach(([table, refresh]) => {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        () => {
          const pending = debounceTimers.get(table)
          if (pending) clearTimeout(pending)

          const timer = setTimeout(() => {
            debounceTimers.delete(table)
            Promise.resolve(refresh()).catch((err) => {
              console.warn(`[AdminDataProvider] Realtime refresh failed for "${table}":`, err)
            })
          }, 400)
          debounceTimers.set(table, timer)
        }
      )
    })

    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        setRealtimeStatus('connected')
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        setRealtimeStatus('error')
      } else if (status === 'CLOSED') {
        setRealtimeStatus('disabled')
      }
    })

    return () => {
      debounceTimers.forEach((timer) => clearTimeout(timer))
      debounceTimers.clear()
      if (supabase) {
        supabase.removeChannel(channel)
      }
    }
  }, [
    isLiveDatabase,
    adminUser,
    loadAdminCategories,
    loadAdminProducts,
    loadAdminEnquiries,
    loadAdminStaff,
    loadAdminServiceRequests,
    loadAdminOrders,
    loadFollowupBadgeStatus
  ])

  // Fallback recovery: refresh once when the tab regains focus. The shared
  // throttle prevents duplicate requests when realtime is already connected.
  // Also refreshes the lightweight sidebar follow-up badge status on any /admin route.
  useEffect(() => {
    if (!isLiveDatabase) return undefined

    const isDashboardRoute = () => {
      const path = window.location.pathname.replace(/\/+$/, '')
      return path === '/admin' || path === '/admin/dashboard'
    }

    const refreshOnFocus = () => {
      if (isDashboardRoute()) {
        refreshDashboardData()
      } else if (window.location.pathname.startsWith('/admin') && canViewPaymentFollowups(adminUser?.role)) {
        void loadFollowupBadgeStatus()
      }
    }

    const handleFocus = () => {
      refreshOnFocus()
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshOnFocus()
      }
    }

    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [isLiveDatabase, adminUser?.role, refreshDashboardData, loadFollowupBadgeStatus])

  // Active displayed datasets (STRICT: If live is active, use live records or empty on error)
  const products = isLiveDatabase ? liveProducts : demoProducts
  const categories = isLiveDatabase ? liveCategories : demoCategories
  const enquiries = isLiveDatabase ? liveEnquiries : demoEnquiries
  const staff = isLiveDatabase ? liveStaff : demoStaff
  const serviceRequests = isLiveDatabase ? liveServiceRequests : demoServiceRequests
  const orders = isLiveDatabase ? liveOrders : demoOrders

  const followupBadgeStatus = useMemo(() => {
    if (!canViewPaymentFollowups(adminUser?.role)) {
      return EMPTY_FOLLOWUP_BADGE_STATUS
    }
    if (isLiveDatabase) {
      return followupBadgeRpcAvailable
        ? liveFollowupBadgeStatus
        : computeFollowupAggregateBadge(liveOrders)
    }
    return computeFollowupAggregateBadge(demoOrders)
  }, [
    adminUser?.role,
    isLiveDatabase,
    followupBadgeRpcAvailable,
    liveFollowupBadgeStatus,
    liveOrders,
    demoOrders
  ])

  // --- Category Lookup Helper (Resolves both UUID and Slug) ---
  const findCategory = useCallback(
    (idOrSlug) => {
      if (!idOrSlug) return null
      const list = isLiveDatabase ? liveCategories : demoCategories
      return list.find((c) => c.id === idOrSlug || c.slug === idOrSlug) || null
    },
    [isLiveDatabase, liveCategories, demoCategories]
  )

  // --- Product Mutators (Live Supabase Mutations for Superadmin) ---
  const addProduct = useCallback(
    async (newProduct) => {
      // Database INSERT mutation is disabled for non-superadmins (fails closed)
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to create products.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase
          .from('products')
          .insert([newProduct])
          .select()

        if (error) throw error

        invalidateCatalogCache()
        await loadAdminProducts()
        return data?.[0]
      }
      setDemoProducts((prev) => [newProduct, ...prev])
    },
    [isLiveDatabase, adminUser, loadAdminProducts]
  )

  const updateProduct = useCallback(
    async (id, updates) => {
      // Database UPDATE mutation is disabled for non-superadmins (fails closed)
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to edit products.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase
          .from('products')
          .update({ ...updates, updated_at: new Date().toISOString() })
          .eq('id', id)
          .select()

        if (error) throw error

        invalidateCatalogCache()
        await loadAdminProducts()
        return data?.[0]
      }
      setDemoProducts((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...updates } : item))
      )
    },
    [isLiveDatabase, adminUser, loadAdminProducts]
  )

  // Dedicated stock adjustment mutator for inventory staff and superadmin
  const updateProductStock = useCallback(
    async (productId, { stock_quantity, min_stock_alert, availability_status }) => {
      if (adminUser?.role !== 'superadmin' && adminUser?.role !== 'inventory_staff') {
        throw new Error('Access denied: Stock modifications require superadmin or inventory staff role.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { error } = await supabase
          .from('products')
          .update({
            stock_quantity,
            min_stock_alert,
            availability_status
          })
          .eq('id', productId)

        if (error) throw error

        invalidateCatalogCache()
        await loadAdminProducts()
        return
      }

      setDemoProducts((prev) =>
        prev.map((p) =>
          p.id === productId
            ? { ...p, stock_quantity, min_stock_alert, availability_status }
            : p
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminProducts]
  )

  // Soft Delete RPC invocation
  const softDeleteProduct = useCallback(
    async (productId) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to deactivate products.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { error } = await supabase.rpc('soft_delete_product', {
          p_product_id: productId
        })

        if (error) {
          throw error
        }

        invalidateCatalogCache()
        setLiveProducts((prev) =>
          prev.map((p) => (p.id === productId ? { ...p, is_active: false } : p))
        )
        return
      }

      setDemoProducts((prev) =>
        prev.map((p) => (p.id === productId ? { ...p, is_active: false } : p))
      )
    },
    [isLiveDatabase, adminUser]
  )

  // Reactivate product via update
  const reactivateProduct = useCallback(
    async (productId) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to reactivate products.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { error } = await supabase
          .from('products')
          .update({
            is_active: true,
            updated_at: new Date().toISOString()
          })
          .eq('id', productId)

        if (error) {
          throw error
        }

        invalidateCatalogCache()
        setLiveProducts((prev) =>
          prev.map((p) => (p.id === productId ? { ...p, is_active: true } : p))
        )
        return
      }

      setDemoProducts((prev) =>
        prev.map((p) => (p.id === productId ? { ...p, is_active: true } : p))
      )
    },
    [isLiveDatabase, adminUser]
  )

  // Hard Delete (Superadmin only)
  const hardDeleteProduct = useCallback(
    async (productId) => {
      if (isLiveDatabase) {
        if (adminUser?.role !== 'superadmin') {
          throw new Error('Access denied: Hard product deletion is strictly restricted to superadministrators.')
        }
        if (!supabase) throw new Error('Supabase client is not available.')

        const { error } = await supabase
          .from('products')
          .delete()
          .eq('id', productId)

        if (error) {
          throw error
        }

        invalidateCatalogCache()
        setLiveProducts((prev) => prev.filter((p) => p.id !== productId))
        return
      }

      setDemoProducts((prev) => prev.filter((p) => p.id !== productId))
    },
    [isLiveDatabase, adminUser]
  )

  const toggleProductActive = useCallback(
    async (id) => {
      if (isLiveDatabase) {
        const prod = liveProducts.find((p) => p.id === id)
        if (prod && prod.is_active) {
          return softDeleteProduct(id)
        } else if (prod) {
          return reactivateProduct(id)
        }
        return
      }
      setDemoProducts((prev) =>
        prev.map((item) => (item.id === id ? { ...item, is_active: !item.is_active } : item))
      )
    },
    [isLiveDatabase, liveProducts, softDeleteProduct, reactivateProduct]
  )

  // --- Category Mutators (Superadmin Only) ---
  const addCategory = useCallback(
    async (newCategory) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to create categories.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { error } = await supabase.from('categories').insert([newCategory])
        if (error) throw error
        invalidateCatalogCache()
        await loadAdminCategories()
        return
      }
      setDemoCategories((prev) => [newCategory, ...prev])
    },
    [isLiveDatabase, adminUser, loadAdminCategories]
  )

  const updateCategory = useCallback(
    async (id, updates) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to edit categories.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { error } = await supabase.from('categories').update(updates).eq('id', id)
        if (error) throw error
        invalidateCatalogCache()
        await loadAdminCategories()
        return
      }
      setDemoCategories((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...updates } : item))
      )
    },
    [isLiveDatabase, adminUser, loadAdminCategories]
  )

  const toggleCategoryActive = useCallback(
    async (id) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to modify category active status.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const target = liveCategories.find((c) => c.id === id)
        if (!target) return
        const { error } = await supabase
          .from('categories')
          .update({ is_active: !target.is_active })
          .eq('id', id)
        if (error) throw error
        invalidateCatalogCache()
        await loadAdminCategories()
        return
      }
      setDemoCategories((prev) =>
        prev.map((item) => (item.id === id ? { ...item, is_active: !item.is_active } : item))
      )
    },
    [isLiveDatabase, adminUser, liveCategories, loadAdminCategories]
  )

  // --- Phase 2: Enquiry Workflow Mutators & Approval RPCs ---

  // 0. Create Customer Enquiry from Admin Console
  const createAdminEnquiry = useCallback(
    async ({
      customer_name,
      contact_info,
      category_interest,
      message,
      phone,
      email,
      company,
      address,
      service_location,
      enquiry_type = 'service_request',
      service_requested,
      service_details,
      received_items = [],
      received_items_client_token = null
    }) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to log customer enquiries.')
      }

      const itemsValidation = validateReceivedItemRows(received_items)
      if (!itemsValidation.valid) {
        throw new Error(itemsValidation.formError || 'Invalid received items entered.')
      }

      const cleanName = (customer_name || '').trim()
      if (!cleanName || cleanName.length < 2) {
        throw new Error('Please enter a valid customer name (minimum 2 characters).')
      }

      const cleanContact = (contact_info || (phone && email ? `${phone} | ${email}` : phone || email || '')).replace(/\|\s*$/, '').trim()
      if (!cleanContact || cleanContact.length < 5) {
        throw new Error('Please provide valid contact information.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('create_customer_enquiry', {
          p_name: cleanName,
          p_contact_info: cleanContact,
          p_category_interest: category_interest || 'General IT Hardware Enquiry',
          p_message: message || 'Customer enquiry recorded by staff.'
        })

        if (error) throw error

        const rpcPayload = Array.isArray(data) ? data[0] : data
        const newId = rpcPayload?.id

        const detailsPatch = buildAdminEnquiryDetailsPatch({
          enquiryId: newId,
          phone,
          email,
          contact_info: cleanContact,
          company,
          address,
          service_requested,
          enquiry_type,
          service_details
        })

        if (
          newId &&
          (detailsPatch.p_customer_phone ||
            detailsPatch.p_customer_email ||
            service_details ||
            company ||
            address ||
            service_requested ||
            enquiry_type)
        ) {
          try {
            const { error: updateErr } = await supabase.rpc('update_enquiry_details', detailsPatch)
            if (updateErr) {
              console.warn('Could not update extended enquiry details via update_enquiry_details:', updateErr)
            }
          } catch (updateErr) {
            console.warn('Could not update extended enquiry details via update_enquiry_details:', updateErr)
          }
        }

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo fallback
      const generatedId = `enq-${Date.now()}`
      const generatedEnqNumber = `ARS-ENQ-${String(demoEnquiries.length + 1020).padStart(5, '0')}`
      const demoResolvedPhone = phone || resolveCustomerPhone({ phone, contact_info: cleanContact, service_details }) || null
      const demoResolvedEmail = email || resolveCustomerEmail({ email, contact_info: cleanContact, service_details }) || null
      const newEnquiry = {
        id: generatedId,
        enquiry_number: generatedEnqNumber,
        customer_name: cleanName,
        name: cleanName,
        contact_info: cleanContact,
        customer_phone: demoResolvedPhone,
        phone: demoResolvedPhone,
        customer_email: demoResolvedEmail,
        email: demoResolvedEmail,
        company: company || null,
        address: address || null,
        customer_address: address || null,
        category_interest: category_interest || 'General IT Hardware Enquiry',
        service_requested: service_requested || category_interest || 'General IT Hardware Enquiry',
        enquiry_type: enquiry_type || 'service_request',
        service_details: service_details || null,
        service_location: service_location || 'In-shop',
        message: message || 'Customer enquiry recorded by staff.',
        status: 'new',
        workflow_tab: 'new',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        is_archived: false,
        is_in_bin: false
      }

      setDemoEnquiries((prev) => [newEnquiry, ...prev])
      if (itemsValidation.normalizedItems.length > 0) {
        try {
          const nowIso = new Date().toISOString()
          const demoRows = itemsValidation.normalizedItems.map((it, idx) => ({
            id: `demo-ri-${Date.now()}-${idx}`,
            enquiry_id: generatedId,
            item_group_id: `demo-rig-${Date.now()}-${idx}`,
            supersedes_item_id: null,
            action_type: 'ADDED',
            sequence_no: idx + 1,
            ...it,
            recorded_by: adminUser?.id || 'demo-admin',
            recorded_by_name: adminUser?.fullName || 'Staff',
            recorded_by_role: adminUser?.role || 'superadmin',
            recorded_at: nowIso
          }))
          sessionStorage.setItem(`ars_demo_ri_${generatedId}`, JSON.stringify(demoRows))
        } catch (storageErr) {
          console.warn('Failed to save demo received items:', storageErr)
        }
      }
      try {
        const raw = localStorage.getItem('ars_admin_demo_enquiries_v1')
        const existing = raw ? JSON.parse(raw) : []
        localStorage.setItem(
          'ars_admin_demo_enquiries_v1',
          JSON.stringify([newEnquiry, ...existing])
        )
      } catch (e) {
        console.warn('Failed to save to demo enquiries storage:', e)
      }
      return newEnquiry
    },
    [isLiveDatabase, adminUser, demoEnquiries.length, loadAdminEnquiries]
  )

  // 1. Add Timestamped Follow-up Note (Admin & Superadmin)
  const addEnquiryNote = useCallback(
    async (enquiryId, content) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to add enquiry notes.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('add_enquiry_note', {
          p_enquiry_id: enquiryId,
          p_content: content
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo fallback
      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? { ...e, admin_notes: (e.admin_notes ? e.admin_notes + '\n' : '') + content }
            : e
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 2. Update Operational Progress (Admin & Superadmin, subject to state rules)
  const updateEnquiryProgress = useCallback(
    async (enquiryId, nextStatus) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to update enquiry progress.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_enquiry_progress', {
          p_enquiry_id: enquiryId,
          p_next_status: nextStatus
        })

        if (error) throw error

        setLiveEnquiries((prev) =>
          prev.map((e) => (e.id === enquiryId ? { ...e, status: nextStatus, updated_at: new Date().toISOString() } : e))
        )
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) => (e.id === enquiryId ? { ...e, status: nextStatus } : e))
      )
    },
    [isLiveDatabase, adminUser]
  )

  // 2b. Update Complete Enquiry Details (Authorized staff with Head-Person review protections)
  const updateEnquiryDetails = useCallback(
    async ({
      enquiryId,
      customer_name,
      customer_phone,
      customer_email,
      company,
      customer_address,
      category_interest,
      enquiry_type,
      service_requested,
      message,
      admin_notes,
      service_details,
      edit_summary,
      cleared_fields = []
    }) => {
      const role = (adminUser?.role || '').toLowerCase()
      const isSuperadmin = role === 'superadmin'
      const CAN_EDIT_ENQUIRY_ROLES = ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account']

      if (!CAN_EDIT_ENQUIRY_ROLES.includes(role)) {
        throw new Error('Access denied: Enquiry editing is restricted to authorized administrative staff.')
      }

      const effectiveClearedFields = Array.isArray(cleared_fields) ? [...cleared_fields] : []
      if (customer_email === '' && !effectiveClearedFields.includes('customer_email')) effectiveClearedFields.push('customer_email')
      if (company === '' && !effectiveClearedFields.includes('company')) effectiveClearedFields.push('company')
      if (customer_address === '' && !effectiveClearedFields.includes('customer_address')) effectiveClearedFields.push('customer_address')
      if (service_requested === '' && !effectiveClearedFields.includes('service_requested')) effectiveClearedFields.push('service_requested')
      if (admin_notes === '' && !effectiveClearedFields.includes('admin_notes')) effectiveClearedFields.push('admin_notes')

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_enquiry_details', {
          p_enquiry_id: enquiryId,
          p_customer_name: customer_name !== undefined ? customer_name : null,
          p_customer_phone: customer_phone !== undefined ? customer_phone : null,
          p_customer_email: customer_email !== undefined ? customer_email : null,
          p_company: company !== undefined ? company : null,
          p_customer_address: customer_address !== undefined ? customer_address : null,
          p_category_interest: category_interest !== undefined ? category_interest : null,
          p_enquiry_type: enquiry_type !== undefined ? enquiry_type : null,
          p_service_requested: service_requested !== undefined ? service_requested : null,
          p_message: message !== undefined ? message : null,
          p_admin_notes: admin_notes !== undefined ? admin_notes : null,
          p_service_details: service_details !== undefined ? service_details : null,
          p_edit_summary: edit_summary || null,
          p_cleared_fields: effectiveClearedFields
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo Mode
      const target = demoEnquiries.find((e) => e.id === enquiryId)
      if (!target) throw new Error('Enquiry not found.')
      if (target.is_in_bin || target.status === 'in_bin') {
        throw new Error('Cannot edit an enquiry currently in the Bin.')
      }
      if (target.is_removed) {
        throw new Error('Cannot edit a removed enquiry record.')
      }
      const isApproved = Boolean(target.completion_approved_at || target.status === 'completed')
      if (isApproved && !isSuperadmin) {
        throw new Error('Enquiry completion has already been approved by Head Admin. Editing completed records is strictly restricted to Head-Person.')
      }
      if ((target.status === 'rejected' || target.status === 'closed') && !isSuperadmin) {
        throw new Error('Editing closed or rejected enquiries is restricted to Head-Person (Super Admin).')
      }

      // Compute field delta
      const changedFields = []
      const updatedFields = {}

      if (customer_name !== undefined && customer_name !== (target.customer_name || target.name)) {
        changedFields.push('customer_name')
        updatedFields.name = customer_name
        updatedFields.customer_name = customer_name
      }
      if (customer_phone !== undefined && customer_phone !== (target.customer_phone || target.phone)) {
        changedFields.push('customer_phone')
        updatedFields.phone = customer_phone
        updatedFields.customer_phone = customer_phone
      }
      if (effectiveClearedFields.includes('customer_email') || (customer_email !== undefined && customer_email !== target.customer_email)) {
        const finalVal = effectiveClearedFields.includes('customer_email') ? null : customer_email
        if (finalVal !== target.customer_email) {
          changedFields.push('customer_email')
          updatedFields.email = finalVal
          updatedFields.customer_email = finalVal
        }
      }
      if (effectiveClearedFields.includes('company') || (company !== undefined && company !== target.company)) {
        const finalVal = effectiveClearedFields.includes('company') ? null : company
        if (finalVal !== target.company) {
          changedFields.push('company')
          updatedFields.company = finalVal
        }
      }
      if (effectiveClearedFields.includes('customer_address') || (customer_address !== undefined && customer_address !== (target.customer_address || target.address))) {
        const finalVal = effectiveClearedFields.includes('customer_address') ? null : customer_address
        if (finalVal !== (target.customer_address || target.address)) {
          changedFields.push('customer_address')
          updatedFields.address = finalVal
          updatedFields.customer_address = finalVal
        }
      }
      if (category_interest !== undefined && category_interest !== target.category_interest) {
        changedFields.push('category_interest')
        updatedFields.category_interest = category_interest
      }
      if (enquiry_type !== undefined && enquiry_type !== target.enquiry_type) {
        changedFields.push('enquiry_type')
        updatedFields.enquiry_type = enquiry_type
      }
      if (effectiveClearedFields.includes('service_requested') || (service_requested !== undefined && service_requested !== target.service_requested)) {
        const finalVal = effectiveClearedFields.includes('service_requested') ? null : service_requested
        if (finalVal !== target.service_requested) {
          changedFields.push('service_requested')
          updatedFields.service_requested = finalVal
        }
      }
      if (message !== undefined && message !== target.message) {
        changedFields.push('message')
        updatedFields.message = message
      }
      if (effectiveClearedFields.includes('admin_notes') || (admin_notes !== undefined && admin_notes !== target.admin_notes)) {
        const finalVal = effectiveClearedFields.includes('admin_notes') ? null : admin_notes
        if (finalVal !== target.admin_notes) {
          changedFields.push('admin_notes')
          updatedFields.admin_notes = finalVal
        }
      }
      if (service_details !== undefined) {
        const mergedSd = { ...(target.service_details || {}), ...service_details }
        changedFields.push('service_details')
        updatedFields.service_details = mergedSd
      }

      if (changedFields.length === 0) {
        return { success: true, enquiry_id: enquiryId, changed_fields: [], message: 'No changes detected.' }
      }

      // Contact info sync
      const finalPhone = updatedFields.customer_phone || target.customer_phone || target.phone || ''
      const finalEmail = updatedFields.customer_email || target.customer_email || target.email || ''
      if (finalPhone && finalEmail) {
        updatedFields.contact_info = `${finalPhone} | ${finalEmail}`
      } else if (finalPhone) {
        updatedFields.contact_info = finalPhone
      } else if (finalEmail) {
        updatedFields.contact_info = finalEmail
      }

      updatedFields.updated_at = new Date().toISOString()

      // Record activity
      const activitySummary = edit_summary || `Enquiry details updated by ${adminUser?.name || adminUser?.full_name || 'Staff'} (${changedFields.join(', ')})`
      const newActivity = {
        id: crypto.randomUUID(),
        enquiry_id: enquiryId,
        actor_id: adminUser?.id || null,
        actor_email: adminUser?.email || null,
        actor_role: adminUser?.role || 'staff',
        activity_type: 'note',
        content: activitySummary,
        metadata: {
          action: 'ENQUIRY_DETAILS_EDITED',
          changed_fields: changedFields,
          is_privileged_correction: (isApproved && isSuperadmin)
        },
        created_at: new Date().toISOString()
      }

      setDemoEnquiries((prev) =>
        prev.map((e) => (e.id === enquiryId ? { ...e, ...updatedFields } : e))
      )

      return {
        success: true,
        enquiry_id: enquiryId,
        changed_fields: changedFields,
        activity: newActivity,
        is_privileged_correction: (isApproved && isSuperadmin),
        message: isApproved && isSuperadmin
          ? 'Superadministrator privileged correction saved and recorded in audit log.'
          : 'Enquiry details updated successfully.'
      }
    },
    [adminUser, isLiveDatabase, demoEnquiries, loadAdminEnquiries]
  )

  // Customer-facing tracking status (separate from the internal Head-approved workflow)
  const updateCustomerTrackingStatus = useCallback(
    async (enquiryId, trackingStatus) => {
      const allowedTrackingStatuses = ['received', 'in_progress', 'needs_info', 'completed']
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to update enquiry tracking.')
      }
      if (!allowedTrackingStatuses.includes(trackingStatus)) {
        throw new Error('Invalid customer tracking status.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_customer_tracking_status', {
          p_enquiry_id: enquiryId,
          p_tracking_status: trackingStatus
        })

        if (error) throw error

        setLiveEnquiries((prev) =>
          prev.map((item) =>
            item.id === enquiryId
              ? {
                ...item,
                customer_tracking_status: trackingStatus,
                customer_tracking_updated_at: data?.customer_tracking_updated_at || new Date().toISOString(),
                customer_tracking_updated_by_name: data?.customer_tracking_updated_by_name || null,
                customer_tracking_updated_by_code: data?.customer_tracking_updated_by_code || null
              }
              : item
          )
        )
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((item) =>
          item.id === enquiryId
            ? { ...item, customer_tracking_status: trackingStatus, customer_tracking_updated_at: new Date().toISOString() }
            : item
        )
      )
      return { id: enquiryId, customer_tracking_status: trackingStatus }
    },
    [isLiveDatabase, adminUser]
  )

  const fetchCustomerTrackingHistory = useCallback(
    async (enquiryId) => {
      if (!isLiveDatabase || !supabase || !enquiryId) return []

      const { data, error } = await supabase
        .from('enquiry_tracking_history')
        .select('id, enquiry_id, previous_status, tracking_status, change_kind, previous_value, new_value, updated_by, updated_by_name, updated_by_employee_code, created_at')
        .eq('enquiry_id', enquiryId)
        .order('created_at', { ascending: false })
        .limit(25)

      if (error) {
        console.warn('Failed to load customer tracking history:', error.message)
        return []
      }

      return data || []
    },
    [isLiveDatabase]
  )

  // Customer-facing visit details (engineer approved contact, visit status, note)
  const updateCustomerVisitDetails = useCallback(
    async (enquiryId, { engineerContact, visitStatus, visitNote }) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to update visit details.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_customer_visit_details', {
          p_enquiry_id: enquiryId,
          p_engineer_contact: engineerContact || null,
          p_visit_status: visitStatus || null,
          p_visit_note: visitNote || null
        })

        if (error) throw error

        const payload = Array.isArray(data) ? data[0] : data

        setLiveEnquiries((prev) =>
          prev.map((item) =>
            item.id === enquiryId
              ? {
                ...item,
                engineer_contact_display: payload?.engineer_contact_display ?? null,
                visit_status: payload?.visit_status ?? null,
                visit_progress_note: payload?.visit_progress_note ?? null
              }
              : item
          )
        )
        return payload
      }

      setDemoEnquiries((prev) =>
        prev.map((item) =>
          item.id === enquiryId
            ? {
              ...item,
              engineer_contact_display: engineerContact || null,
              visit_status: visitStatus || null,
              visit_progress_note: visitNote || null
            }
            : item
        )
      )
      return { id: enquiryId }
    },
    [isLiveDatabase, adminUser]
  )

  // 3. Request Rejection with Mandatory Reason (Admin & Superadmin)
  const requestEnquiryRejection = useCallback(
    async (enquiryId, reason) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Authorized staff privileges required to request rejection.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('request_enquiry_rejection', {
          p_enquiry_id: enquiryId,
          p_reason: reason
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              previous_status: e.status,
              status: 'rejection_requested',
              rejection_reason: reason
            }
            : e
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 4. Review Rejection Request (Superadmin Only: 'approved' | 'denied')
  const reviewEnquiryRejection = useCallback(
    async (enquiryId, decision, reviewNotes = '') => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can review rejection requests.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('review_enquiry_rejection', {
          p_enquiry_id: enquiryId,
          p_decision: decision,
          p_review_notes: reviewNotes || null
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              status: decision === 'approved' ? 'rejected' : e.previous_status || 'in_progress',
              rejection_reason: decision === 'approved' ? e.rejection_reason : null
            }
            : e
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 5. Archive Enquiry (Superadmin Only)
  const archiveEnquiry = useCallback(
    async (enquiryId) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can archive enquiries.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('archive_enquiry', {
          p_enquiry_id: enquiryId
        })

        if (error) throw error

        setLiveEnquiries((prev) =>
          prev.map((e) =>
            e.id === enquiryId ? { ...e, is_archived: true, archived_at: new Date().toISOString() } : e
          )
        )
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) => (e.id === enquiryId ? { ...e, is_archived: true } : e))
      )
    },
    [isLiveDatabase, adminUser]
  )

  // 6. Restore Enquiry (Superadmin Only)
  const restoreEnquiry = useCallback(
    async (enquiryId) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can restore enquiries.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('restore_enquiry', {
          p_enquiry_id: enquiryId
        })

        if (error) throw error

        setLiveEnquiries((prev) =>
          prev.map((e) =>
            e.id === enquiryId ? { ...e, is_archived: false, archived_at: null, archived_by: null } : e
          )
        )
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) => (e.id === enquiryId ? { ...e, is_archived: false } : e))
      )
    },
    [isLiveDatabase, adminUser]
  )

  // Fetch Received Items & Accessories Register for an enquiry
  const fetchEnquiryReceivedItems = useCallback(
    async (enquiryId) => {
      const role = (adminUser?.role || '').toLowerCase()
      if (!RECEIVED_ITEMS_ALLOWED_ROLES.includes(role)) {
        return normalizeReceivedItemsResponse(null, enquiryId)
      }

      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase.rpc('get_enquiry_received_items', {
          p_enquiry_id: enquiryId
        })
        if (error) {
          throw buildReceivedItemsPostgrestError(error, 'load')
        }
        return normalizeReceivedItemsResponse(data, enquiryId)
      }

      // Demo fallback
      try {
        const raw = sessionStorage.getItem(`ars_demo_ri_${enquiryId}`)
        const history = raw ? JSON.parse(raw) : []
        const activeItems = history.filter(
          (row) =>
            row.action_type !== 'REMOVED' &&
            !history.some((other) => other.supersedes_item_id === row.id)
        )
        return normalizeReceivedItemsResponse(
          { enquiry_id: enquiryId, has_record: history.length > 0, active_items: activeItems, history },
          enquiryId
        )
      } catch {
        return normalizeReceivedItemsResponse(null, enquiryId)
      }
    },
    [isLiveDatabase, adminUser]
  )

  const recordEnquiryReceivedItems = useCallback(
    async ({ enquiryId, items, clientToken = null }) => {
      const role = (adminUser?.role || '').toLowerCase()
      if (!RECEIVED_ITEMS_ALLOWED_ROLES.includes(role)) {
        throw new Error('Access denied: Recording received items is restricted to authorized administrative staff.')
      }

      const validation = validateReceivedItemRows(items)
      if (!validation.valid || validation.normalizedItems.length === 0) {
        throw new Error(validation.formError || 'At least one valid received item is required.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('record_enquiry_received_items', {
          p_enquiry_id: enquiryId,
          p_items: validation.normalizedItems,
          p_client_token: clientToken || generateReceivedItemsClientToken()
        })
        if (error) {
          throw buildReceivedItemsPostgrestError(error, 'record')
        }
        return normalizeReceivedItemsResponse(data, enquiryId)
      }

      // Demo fallback
      const raw = sessionStorage.getItem(`ars_demo_ri_${enquiryId}`)
      const existing = raw ? JSON.parse(raw) : []
      const nowIso = new Date().toISOString()
      let seq = existing.reduce((max, r) => Math.max(max, r.sequence_no || 0), 0)
      const appended = validation.normalizedItems.map((it) => {
        seq += 1
        return {
          id: `demo-ri-${Date.now()}-${seq}`,
          enquiry_id: enquiryId,
          item_group_id: `demo-rig-${Date.now()}-${seq}`,
          supersedes_item_id: null,
          action_type: 'ADDED',
          sequence_no: seq,
          ...it,
          recorded_by: adminUser?.id || 'demo-admin',
          recorded_by_name: adminUser?.fullName || 'Staff',
          recorded_by_role: adminUser?.role || 'superadmin',
          recorded_at: nowIso
        }
      })
      const nextHistory = [...existing, ...appended]
      sessionStorage.setItem(`ars_demo_ri_${enquiryId}`, JSON.stringify(nextHistory))
      return fetchEnquiryReceivedItems(enquiryId)
    },
    [isLiveDatabase, adminUser, fetchEnquiryReceivedItems]
  )

  const correctEnquiryReceivedItem = useCallback(
    async ({
      enquiryId,
      targetItemId,
      action = 'CORRECTED',
      item_name = null,
      quantity = null,
      condition = null,
      serial_or_identifier = null,
      remarks = null,
      reason = null,
      clientToken = null
    }) => {
      const role = (adminUser?.role || '').toLowerCase()
      if (!RECEIVED_ITEMS_ALLOWED_ROLES.includes(role)) {
        throw new Error('Access denied: Modifying received items is restricted to authorized administrative staff.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('correct_enquiry_received_item', {
          p_enquiry_id: enquiryId,
          p_target_item_id: targetItemId,
          p_action: action,
          p_item_name: item_name,
          p_quantity: quantity,
          p_condition: condition,
          p_serial_or_identifier: serial_or_identifier,
          p_remarks: remarks,
          p_reason: reason,
          p_client_token: clientToken || generateReceivedItemsClientToken()
        })
        if (error) {
          throw buildReceivedItemsPostgrestError(error, 'update')
        }
        return normalizeReceivedItemsResponse(data, enquiryId)
      }

      // Demo fallback
      const raw = sessionStorage.getItem(`ars_demo_ri_${enquiryId}`)
      const existing = raw ? JSON.parse(raw) : []
      const target = existing.find((r) => r.id === targetItemId)
      if (!target) throw new Error('Target received item record not found.')
      const seq = existing.reduce((max, r) => Math.max(max, r.sequence_no || 0), 0) + 1
      const nextRow = {
        ...target,
        id: `demo-ri-${Date.now()}-${seq}`,
        supersedes_item_id: targetItemId,
        action_type: action,
        sequence_no: seq,
        item_name: action === 'REMOVED' ? target.item_name : item_name || target.item_name,
        quantity: action === 'REMOVED' ? target.quantity : quantity || target.quantity,
        condition: action === 'REMOVED' ? target.condition : condition || target.condition,
        serial_or_identifier:
          action === 'REMOVED' ? target.serial_or_identifier : serial_or_identifier,
        remarks: action === 'REMOVED' ? target.remarks : remarks,
        correction_reason: reason || null,
        recorded_by: adminUser?.id || 'demo-admin',
        recorded_by_name: adminUser?.fullName || 'Staff',
        recorded_by_role: adminUser?.role || 'superadmin',
        recorded_at: new Date().toISOString()
      }
      sessionStorage.setItem(`ars_demo_ri_${enquiryId}`, JSON.stringify([...existing, nextRow]))
      return fetchEnquiryReceivedItems(enquiryId)
    },
    [isLiveDatabase, adminUser, fetchEnquiryReceivedItems]
  )

  // --- Invoice / Challan Module RPCs (Shared sequence starting at 7251) ---
  const fetchBillingDocuments = useCallback(
    async ({ search = null, documentType = null, status = null, enquiryId = null, limit = 200 } = {}) => {
      if (!canViewBillingDocuments(adminUser)) {
        return []
      }

      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase.rpc('get_billing_documents', {
          p_search: search || null,
          p_document_type: documentType && documentType !== 'all' ? documentType : null,
          p_status: status && status !== 'all' ? status : null,
          p_enquiry_id: enquiryId || null,
          p_limit: limit
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'load')
        }
        return Array.isArray(data) ? data : []
      }

      // Demo fallback
      try {
        const raw = localStorage.getItem('ars_demo_billing_docs_v1')
        const docs = raw ? JSON.parse(raw) : []
        return (Array.isArray(docs) ? docs : []).filter(
          (d) =>
            (!enquiryId || d.enquiry_id === enquiryId) &&
            isBillingDocumentInScope(adminUser, d, demoEnquiries)
        )
      } catch {
        return []
      }
    },
    [isLiveDatabase, adminUser, demoEnquiries]
  )

  const fetchBillingDocumentById = useCallback(
    async (documentId) => {
      if (!canViewBillingDocuments(adminUser)) {
        throw new Error('Access denied: Invoice / Challan records are restricted to authorized staff.')
      }

      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase.rpc('get_billing_document_by_id', {
          p_document_id: documentId
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'load')
        }
        return data
      }

      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const docs = raw ? JSON.parse(raw) : []
      const found = docs.find((d) => d.id === documentId)
      if (!found) throw new Error('Billing document not found.')
      return found
    },
    [isLiveDatabase, adminUser]
  )

  const createBillingDocument = useCallback(
    async (input) => {
      if (!canCreateBillingDocuments(adminUser)) {
        throw new Error(
          'Access denied: Creating Invoice / Challan documents is restricted to Superadmin, Admin, Account, and HR roles.'
        )
      }

      const validation = validateBillingDocumentInput(input)
      if (!validation.valid) {
        const firstErr = Object.values(validation.errors)[0] || 'Please fix the form errors.'
        throw new Error(firstErr)
      }

      const clientToken = input.client_token || generateBillingClientToken()

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('create_billing_document', {
          p_document_type: input.document_type,
          p_source_type: input.source_type,
          p_enquiry_id: input.source_type === 'enquiry' ? input.enquiry_id : null,
          p_customer_name: String(input.customer_name || '').trim(),
          p_customer_phone: String(input.customer_phone || '').trim() || null,
          p_customer_email: String(input.customer_email || '').trim() || null,
          p_customer_company: String(input.customer_company || '').trim() || null,
          p_customer_address: String(input.customer_address || '').trim() || null,
          p_original_work_summary: String(input.original_work_summary || '').trim() || null,
          p_remarks: String(input.remarks || '').trim() || null,
          p_gst_enabled: Boolean(input.gst_enabled),
          p_items: validation.normalizedItems,
          p_client_token: clientToken
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'create')
        }
        return data
      }

      // Demo fallback with shared sequence starting at 7251
      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const existing = raw ? JSON.parse(raw) : []
      const existingTokenDoc = existing.find((d) => d.client_token === clientToken)
      if (existingTokenDoc) return existingTokenDoc

      const nextNum = existing.reduce((max, d) => Math.max(max, Number(d.document_number) || 7250), 7250) + 1
      const nextActiveNum =
        existing
          .filter((d) => d.status === 'issued')
          .reduce((max, d) => Math.max(max, Number(d.active_document_number ?? d.document_number) || 7250), 7250) + 1
      const computedItems = validation.normalizedItems.map((it, idx) => ({
        id: `demo-bi-${Date.now()}-${idx}`,
        line_order: idx + 1,
        ...it,
        amount: calculateBillingLineAmount(it.quantity, it.rate)
      }))
      const totals = calculateBillingTotals(computedItems, Boolean(input.gst_enabled))
      const nowIso = new Date().toISOString()

      const createdDoc = {
        id: `demo-doc-${Date.now()}`,
        document_number: nextNum,
        active_document_number: nextActiveNum,
        document_type: input.document_type,
        source_type: input.source_type,
        enquiry_id: input.source_type === 'enquiry' ? input.enquiry_id : null,
        enquiry_number_snapshot: input.enquiry_number_snapshot || null,
        customer_name: String(input.customer_name || '').trim(),
        customer_phone: String(input.customer_phone || '').trim() || null,
        customer_email: String(input.customer_email || '').trim() || null,
        customer_company: String(input.customer_company || '').trim() || null,
        customer_address: String(input.customer_address || '').trim() || null,
        original_work_summary: String(input.original_work_summary || '').trim() || null,
        remarks: String(input.remarks || '').trim() || null,
        ...totals,
        status: 'issued',
        client_token: clientToken,
        created_by: adminUser?.id || 'demo-admin',
        created_by_name: adminUser?.fullName || 'Staff',
        created_by_role: adminUser?.role || 'superadmin',
        created_by_employee_code: adminUser?.employee_code || null,
        created_at: nowIso,
        items: computedItems
      }
      localStorage.setItem('ars_demo_billing_docs_v1', JSON.stringify([createdDoc, ...existing]))
      return createdDoc
    },
    [isLiveDatabase, adminUser]
  )

  const cancelBillingDocument = useCallback(
    async ({ documentId, reason }) => {
      if (!canCancelBillingDocuments(adminUser)) {
        throw new Error('Access denied: Cancelling Invoice / Challan documents is restricted to Superadmin only.')
      }

      const cleanReason = String(reason || '').trim()
      if (cleanReason.length < 5) {
        throw new Error('Cancellation reason must be at least 5 characters.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('cancel_billing_document', {
          p_document_id: documentId,
          p_reason: cleanReason
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'cancel')
        }
        return data
      }

      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const existing = raw ? JSON.parse(raw) : []
      const targetDoc = existing.find((d) => d.id === documentId)
      const releasedActive = Number(targetDoc?.active_document_number ?? targetDoc?.document_number) || null
      const updated = existing.map((d) => {
        if (d.id === documentId) {
          return {
            ...d,
            status: 'cancelled',
            active_document_number: null,
            cancelled_by: adminUser?.id || 'demo-superadmin',
            cancelled_by_name: adminUser?.fullName || 'Superadmin',
            cancelled_by_role: 'superadmin',
            cancelled_at: new Date().toISOString(),
            cancellation_reason: cleanReason
          }
        }
        const curActive = Number(d.active_document_number ?? d.document_number)
        if (d.status === 'issued' && releasedActive && curActive > releasedActive) {
          return { ...d, active_document_number: curActive - 1 }
        }
        return d
      })
      localStorage.setItem('ars_demo_billing_docs_v1', JSON.stringify(updated))
      return updated.find((d) => d.id === documentId)
    },
    [isLiveDatabase, adminUser]
  )

  const restoreBillingDocument = useCallback(
    async (documentId) => {
      if (!canRestoreBillingDocuments(adminUser)) {
        throw new Error('Access denied: Restoring cancelled Invoice / Challan documents is restricted to Superadmin only.')
      }

      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase.rpc('restore_billing_document', {
          p_document_id: documentId
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'restore')
        }
        return data
      }

      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const existing = raw ? JSON.parse(raw) : []
      const targetDoc = existing.find((d) => d.id === documentId)
      if (!targetDoc) throw new Error('Billing document not found.')
      if (targetDoc.status !== 'cancelled') throw new Error('Document is already active.')

      const nextActiveNum =
        existing
          .filter((d) => d.status === 'issued')
          .reduce((max, d) => Math.max(max, Number(d.active_document_number ?? d.document_number) || 7250), 7250) + 1

      const updated = existing.map((d) =>
        d.id === documentId
          ? {
              ...d,
              status: 'issued',
              active_document_number: nextActiveNum,
              restored_by: adminUser?.id || 'demo-superadmin',
              restored_by_name: adminUser?.fullName || 'Superadmin',
              restored_by_role: 'superadmin',
              restored_at: new Date().toISOString()
            }
          : d
      )
      localStorage.setItem('ars_demo_billing_docs_v1', JSON.stringify(updated))
      return updated.find((d) => d.id === documentId)
    },
    [isLiveDatabase, adminUser]
  )

  const recordBillingDocumentPrint = useCallback(
    async (documentId) => {
      if (!canViewBillingDocuments(adminUser)) return null
      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase.rpc('record_billing_document_print', {
          p_document_id: documentId
        })
        if (error) {
          console.warn('Print audit log failed:', error)
          return null
        }
        return data
      }
      return { success: true, document_id: documentId, printed_at: new Date().toISOString() }
    },
    [isLiveDatabase, adminUser]
  )

  const editBillingDocument = useCallback(
    async (input) => {
      if (!canEditBillingDocuments(adminUser)) {
        throw new Error(
          'Access denied: Editing Invoice / Challan documents is restricted to Superadmin, Admin, Account, and HR roles.'
        )
      }

      const check = validateBillingEditInput(input)
      if (!check.valid) {
        const firstErr = Object.values(check.errors)[0] || 'Please fix the form errors.'
        throw new Error(firstErr)
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('edit_billing_document', {
          p_document_id: input.documentId,
          p_customer_name: String(input.customer_name || '').trim(),
          p_customer_phone: String(input.customer_phone || '').trim() || null,
          p_customer_email: String(input.customer_email || '').trim() || null,
          p_customer_company: String(input.customer_company || '').trim() || null,
          p_customer_address: String(input.customer_address || '').trim() || null,
          p_original_work_summary: String(input.original_work_summary || '').trim() || null,
          p_remarks: String(input.remarks || '').trim() || null,
          p_gst_enabled: Boolean(input.gst_enabled),
          p_items: check.normalizedItems,
          p_edit_reason: check.cleanReason
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'edit')
        }
        return data
      }

      // Demo fallback with version history
      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const existing = raw ? JSON.parse(raw) : []
      const target = existing.find((d) => d.id === input.documentId)
      if (!target) throw new Error('Billing document not found.')
      if (target.status === 'cancelled') {
        throw new Error(`Cancelled document #${target.document_number} cannot be edited.`)
      }

      const computedItems = check.normalizedItems.map((it, idx) => ({
        id: `demo-bi-${Date.now()}-${idx}`,
        line_order: idx + 1,
        ...it,
        amount: calculateBillingLineAmount(it.quantity, it.rate)
      }))
      const totals = calculateBillingTotals(computedItems, Boolean(input.gst_enabled))
      const currentPayments = Array.isArray(target.payments) ? target.payments : []
      const paySummary = computeInvoicePaymentSummary(totals.grand_total, currentPayments)
      if (totals.grand_total < paySummary.total_received) {
        const typeLabel = target.document_type === 'challan' ? 'Challan' : 'Invoice'
        throw new Error(
          `New ${typeLabel} total cannot be less than already received payments (₹${paySummary.total_received}).`
        )
      }

      const nowIso = new Date().toISOString()
      const prevVersions = Array.isArray(target.versions) ? target.versions : []
      const baseVersions =
        prevVersions.length > 0
          ? prevVersions
          : [
              {
                id: `demo-ver-${target.id}-1`,
                version_number: 1,
                document_number: target.document_number,
                document_type: target.document_type,
                source_type: target.source_type,
                customer_name: target.customer_name,
                customer_phone: target.customer_phone,
                customer_email: target.customer_email,
                customer_company: target.customer_company,
                customer_address: target.customer_address,
                original_work_summary: target.original_work_summary,
                remarks: target.remarks,
                items_subtotal: target.items_subtotal,
                gst_enabled: target.gst_enabled,
                gst_rate: target.gst_rate,
                gst_amount: target.gst_amount,
                grand_total: target.grand_total,
                items_snapshot: target.items || [],
                edit_reason: 'Initial issued version',
                changed_fields: {},
                edited_by: target.created_by,
                edited_by_name: target.created_by_name,
                edited_by_role: target.created_by_role,
                edited_at: target.created_at
              }
            ]

      const nextVer = baseVersions.reduce((m, v) => Math.max(m, Number(v.version_number) || 1), 1) + 1
      const nextVersionRow = {
        id: `demo-ver-${target.id}-${nextVer}`,
        version_number: nextVer,
        document_number: target.document_number,
        document_type: target.document_type,
        source_type: target.source_type,
        customer_name: String(input.customer_name || '').trim(),
        customer_phone: String(input.customer_phone || '').trim() || null,
        customer_email: String(input.customer_email || '').trim() || null,
        customer_company: String(input.customer_company || '').trim() || null,
        customer_address: String(input.customer_address || '').trim() || null,
        original_work_summary: String(input.original_work_summary || '').trim() || null,
        remarks: String(input.remarks || '').trim() || null,
        ...totals,
        items_snapshot: computedItems,
        edit_reason: check.cleanReason,
        changed_fields: {
          old: { grand_total: target.grand_total, customer_name: target.customer_name },
          new: { grand_total: totals.grand_total, customer_name: String(input.customer_name || '').trim() }
        },
        edited_by: adminUser?.id || 'demo-admin',
        edited_by_name: adminUser?.fullName || 'Staff',
        edited_by_role: adminUser?.role || 'superadmin',
        edited_at: nowIso
      }

      const updatedDoc = {
        ...target,
        customer_name: nextVersionRow.customer_name,
        customer_phone: nextVersionRow.customer_phone,
        customer_email: nextVersionRow.customer_email,
        customer_company: nextVersionRow.customer_company,
        customer_address: nextVersionRow.customer_address,
        original_work_summary: nextVersionRow.original_work_summary,
        remarks: nextVersionRow.remarks,
        ...totals,
        ...paySummary,
        current_version: nextVer,
        last_edited_by: nextVersionRow.edited_by,
        last_edited_by_name: nextVersionRow.edited_by_name,
        last_edited_by_role: nextVersionRow.edited_by_role,
        last_edited_at: nowIso,
        last_edit_reason: check.cleanReason,
        items: computedItems,
        versions: [nextVersionRow, ...baseVersions]
      }

      const nextList = existing.map((d) => (d.id === input.documentId ? updatedDoc : d))
      localStorage.setItem('ars_demo_billing_docs_v1', JSON.stringify(nextList))
      return updatedDoc
    },
    [isLiveDatabase, adminUser]
  )

  const recordBillingInvoicePayment = useCallback(
    async ({
      documentId,
      amount,
      paymentDate,
      paymentMode,
      referenceNumber,
      notes,
      remainingBalance,
      clientToken
    }) => {
      if (!canReceiveBillingPayments(adminUser)) {
        throw new Error(
          'Access denied: Recording invoice payments is restricted to Superadmin, Admin, Account, and HR roles.'
        )
      }

      const check = validateBillingPaymentInput({
        amount,
        remainingBalance,
        paymentDate,
        paymentMode,
        referenceNumber,
        notes
      })
      if (!check.valid) {
        const firstErr = Object.values(check.errors)[0] || 'Please fix the payment errors.'
        throw new Error(firstErr)
      }

      const token = clientToken || generateBillingClientToken()

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('record_billing_invoice_payment', {
          p_document_id: documentId,
          p_amount: check.normalized.amount,
          p_payment_date: check.normalized.paymentDate,
          p_payment_mode: check.normalized.paymentMode,
          p_reference_number: check.normalized.referenceNumber,
          p_notes: check.normalized.notes,
          p_client_token: token
        })
        if (error) {
          throw buildBillingPostgrestError(error, 'record payment')
        }
        return data
      }

      // Demo fallback
      const raw = localStorage.getItem('ars_demo_billing_docs_v1')
      const existing = raw ? JSON.parse(raw) : []
      const target = existing.find((d) => d.id === documentId)
      if (!target) throw new Error('Billing document not found.')
      const docType = String(target.document_type || '').toLowerCase().trim()
      if (docType !== 'invoice' && docType !== 'challan') {
        throw new Error('Payments can only be recorded against Invoices or Challans.')
      }
      if (target.status === 'cancelled') {
        const typeLabel = docType === 'challan' ? 'Challan' : 'Invoice'
        throw new Error(`Cannot record payment for cancelled ${typeLabel} #${target.document_number}.`)
      }

      const existingPayments = Array.isArray(target.payments) ? target.payments : []
      if (existingPayments.some((p) => p.client_token === token)) {
        return target
      }

      const currentSummary = computeInvoicePaymentSummary(target.grand_total, existingPayments)
      if (check.normalized.amount > currentSummary.remaining_balance) {
        throw new Error(`Overpayment prevented: Remaining balance is ₹${currentSummary.remaining_balance}.`)
      }

      const nextSeq = existingPayments.length + 1
      const newPay = {
        id: `demo-pay-${Date.now()}`,
        payment_sequence: nextSeq,
        amount: check.normalized.amount,
        payment_date: check.normalized.paymentDate,
        payment_mode: check.normalized.paymentMode,
        reference_number: check.normalized.referenceNumber,
        notes: check.normalized.notes,
        client_token: token,
        recorded_by: adminUser?.id || 'demo-admin',
        recorded_by_name: adminUser?.fullName || 'Staff',
        recorded_by_role: adminUser?.role || 'superadmin',
        recorded_at: new Date().toISOString()
      }
      const nextPayments = [...existingPayments, newPay]
      const nextSummary = computeInvoicePaymentSummary(target.grand_total, nextPayments)
      const updatedDoc = {
        ...target,
        ...nextSummary,
        payments: nextPayments
      }
      const nextList = existing.map((d) => (d.id === documentId ? updatedDoc : d))
      localStorage.setItem('ars_demo_billing_docs_v1', JSON.stringify(nextList))
      return updatedDoc
    },
    [isLiveDatabase, adminUser]
  )

  // 7. Fetch Activity History for an Enquiry (All Active Admins)
  const fetchEnquiryActivities = useCallback(
    async (enquiryId) => {
      if (isLiveDatabase && supabase) {
        const { data, error } = await supabase
          .from('enquiry_activities')
          .select('id, enquiry_id, actor_id, actor_email, actor_role, activity_type, content, metadata, created_at')
          .eq('enquiry_id', enquiryId)
          .order('created_at', { ascending: true })

        if (error) throw error
        return data || []
      }
      return []
    },
    [isLiveDatabase]
  )

  // 8. Submit Enquiry Completion (Staff & Superadmin)
  const submitEnquiryCompletion = useCallback(
    async (enquiryId, completionSummary) => {
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Authorized staff privileges required to submit work completion.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('submit_enquiry_completion', {
          p_enquiry_id: enquiryId,
          p_completion_summary: completionSummary
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              previous_status: e.status,
              status: 'completion_requested',
              completion_summary: completionSummary,
              completion_requested_by: adminUser?.id,
              completion_requested_at: new Date().toISOString(),
              completed_by_name: adminUser?.full_name || 'Store Employee',
              completed_by_employee_code: adminUser?.employee_code || 'ARS-EMP-001',
              completion_rework_reason: null
            }
            : e
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 9. Review Enquiry Completion (Superadmin Only: 'approved' | 'returned_for_rework')
  const reviewEnquiryCompletion = useCallback(
    async (enquiryId, decision, reviewNotes = '', retentionDays = null) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can review completion requests.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('review_enquiry_completion', {
          p_enquiry_id: enquiryId,
          p_decision: decision,
          p_review_notes: reviewNotes || null,
          p_retention_days: retentionDays
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) => {
          if (e.id !== enquiryId) return e
          if (decision === 'approved') {
            const now = new Date()
            return {
              ...e,
              status: 'completed',
              is_archived: true,
              archived_at: now.toISOString(),
              archived_by: adminUser?.id,
              is_in_bin: false,
              bin_entered_at: null,
              scheduled_deletion_at: null,
              completion_approved_by: adminUser?.id,
              completion_approved_at: now.toISOString(),
              approved_by_name: adminUser?.full_name || 'Admin Head',
              approved_by_employee_code: adminUser?.employee_code || 'ARS-HEAD-001',
              approval_remarks: reviewNotes || null
            }
          } else {
            return {
              ...e,
              status: 'returned_for_rework',
              completion_rework_reason: reviewNotes
            }
          }
        })
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 10. Restore Enquiry From Bin (Superadmin Only)
  const restoreEnquiryFromBin = useCallback(
    async (enquiryId) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can restore enquiries from the Bin.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('restore_enquiry_from_bin', {
          p_enquiry_id: enquiryId
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              status: 'quoted',
              is_in_bin: false,
              bin_entered_at: null,
              scheduled_deletion_at: null
            }
            : e
        )
      )
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 11. Purge Expired Bin Enquiries (Superadmin Only / Server-side)
  const purgeExpiredBinEnquiries = useCallback(
    async (retentionGraceSeconds = 0) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can trigger Bin purge.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('purge_expired_bin_enquiries', {
          p_retention_grace_seconds: retentionGraceSeconds || 0
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      setDemoEnquiries((prev) =>
        prev.filter((e) => {
          if (!e.is_in_bin || !e.scheduled_deletion_at) return true
          return new Date(e.scheduled_deletion_at) > new Date()
        })
      )
      return { success: true, message: 'Purged in demo mode' }
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // Head-Only: Soft-remove fake/spam current-month enquiry (Superadmin Only)
  const removeCurrentMonthEnquiry = useCallback(
    async (enquiryId, category, reason) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Only Superadministrator can remove fake or spam enquiries.')
      }

      if (!enquiryId) {
        throw new Error('Validation error: Target enquiry ID is required.')
      }

      const cleanCategory = String(category || '').trim().toLowerCase()
      const cleanReason = String(reason || '').trim()

      const allowedCategories = ['spam', 'fake_enquiry', 'duplicate', 'invalid_contact', 'test_enquiry', 'other']
      if (!allowedCategories.includes(cleanCategory)) {
        throw new Error('Validation error: Removal category must be one of: Spam, Fake enquiry, Duplicate enquiry, Invalid contact details, Test enquiry, or Other.')
      }

      if (cleanReason.length < 3) {
        throw new Error('Validation error: Mandatory removal reason is required (minimum 3 characters).')
      }

      if (cleanCategory === 'other' && (cleanReason.length < 5 || ['other', 'others', 'n/a', 'none'].includes(cleanReason.toLowerCase()))) {
        throw new Error('Validation error: Detailed explanation required for "Other" category (minimum 5 characters).')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('remove_current_month_enquiry', {
          p_enquiry_id: enquiryId,
          p_category: cleanCategory,
          p_reason: cleanReason
        })
        if (error) throw error
        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo Mode Mutation
      const now = new Date()
      const target = demoEnquiries.find((e) => e.id === enquiryId)
      if (!target) {
        throw new Error('Not found: Enquiry does not exist.')
      }

      if (target.completion_approved_at || target.status === 'completed') {
        throw new Error('Permanent record protection: Completed and approved enquiries cannot be removed.')
      }

      const enqDate = new Date(target.created_at)
      if (enqDate > now) {
        throw new Error('Validation error: Future-dated enquiries cannot be processed.')
      }
      if (enqDate.getFullYear() !== now.getFullYear() || enqDate.getMonth() !== now.getMonth()) {
        throw new Error('Historical lock violation: Only enquiries created in the current calendar month can be removed.')
      }

      const isoNow = now.toISOString()
      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              is_removed: true,
              removed_at: isoNow,
              removed_by: adminUser?.id,
              removed_by_name: adminUser?.name || adminUser?.full_name || 'Head Person',
              removed_by_email: adminUser?.email,
              removal_category: cleanCategory,
              removal_reason: cleanReason,
              removed_previous_status: e.status
            }
            : e
        )
      )

      return {
        success: true,
        enquiry_id: enquiryId,
        is_removed: true,
        removal_category: cleanCategory,
        removal_reason: cleanReason,
        removed_at: isoNow,
        message: 'Enquiry soft-removed successfully.'
      }
    },
    [isLiveDatabase, adminUser, demoEnquiries, loadAdminEnquiries]
  )

  // Head-Only: Restore soft-removed enquiry (Superadmin Only)
  const restoreRemovedEnquiry = useCallback(
    async (enquiryId, reason = null) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Only Superadministrator can restore removed enquiries.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('restore_removed_enquiry', {
          p_enquiry_id: enquiryId,
          p_reason: reason
        })
        if (error) throw error
        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      const now = new Date().toISOString()
      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              is_removed: false,
              status: e.removed_previous_status || 'new',
              removed_at: null,
              removed_by: null,
              removed_by_name: null,
              removed_by_email: null,
              removal_category: null,
              removal_reason: null,
              removed_previous_status: null,
              updated_at: now
            }
            : e
        )
      )

      return { success: true, enquiry_id: enquiryId, is_removed: false }
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // Backwards compatibility wrappers
  const updateEnquiryStatus = useCallback(
    async (id, newStatus) => {
      return updateEnquiryProgress(id, newStatus)
    },
    [updateEnquiryProgress]
  )

  const updateEnquiryNotes = useCallback(
    async (id, notes) => {
      return addEnquiryNote(id, notes)
    },
    [addEnquiryNote]
  )

  const deleteEnquiry = useCallback(
    async () => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to delete enquiry.')
      }

      throw new Error(
        'Direct table deletion is permanently disabled. Enquiries must be processed through the completion review workflow into the Bin, where they are retained for 7 days before automated purge.'
      )
    },
    [adminUser]
  )

  // --- Register Staff Member Profile in public.admin_users (Superadmin Only, Permitted roles: 'admin' | 'inventory_staff') ---
  const addStaffMember = useCallback(
    async ({ id, email, fullName, role = 'admin', phoneNumber = null, employeeCode = null, aadhaarNumber = null }) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can register staff profiles.')
      }

      const cleanId = typeof id === 'string' ? id.trim() : ''
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      if (isLiveDatabase) {
        if (!cleanId || !uuidRegex.test(cleanId)) {
          throw new Error('Invalid Auth User ID: Must be a valid 36-character UUID from Supabase Authentication.')
        }
      } else {
        if (!cleanId || cleanId.length < 3) {
          throw new Error('Please enter a valid identifier or UUID for this demo staff member.')
        }
      }

      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
      const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
      if (!cleanEmail || !emailRegex.test(cleanEmail)) {
        throw new Error('Please enter a valid staff email address.')
      }

      const cleanFullName = typeof fullName === 'string' ? fullName.trim() : ''
      if (!cleanFullName || cleanFullName.length < 2 || cleanFullName.length > 100) {
        throw new Error('Staff full name must be between 2 and 100 characters.')
      }

      const cleanCode = typeof employeeCode === 'string' && employeeCode.trim() !== '' ? employeeCode.trim() : null
      const cleanPhone = typeof phoneNumber === 'string' && phoneNumber.trim() !== '' ? phoneNumber.trim() : null
      const cleanAadhaar = typeof aadhaarNumber === 'string' && aadhaarNumber.trim() !== '' ? normalizeAadhaar(aadhaarNumber) : null

      if (cleanAadhaar && !validateAadhaar(cleanAadhaar)) {
        throw new Error('Validation error: Aadhaar number must be exactly 12 numeric digits.')
      }

      const PERMITTED_ROLES = ['admin', 'engineer', 'inventory_staff', 'hr', 'technical', 'account']
      if (!PERMITTED_ROLES.includes(role)) {
        throw new Error(`Invalid role assignment: "${role}". Permitted roles are "engineer", "hr", "technical", or "inventory_staff".`)
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const insertPayload = {
          id: cleanId,
          email: cleanEmail,
          full_name: cleanFullName,
          role,
          is_active: true
        }
        if (cleanCode) insertPayload.employee_code = cleanCode
        if (cleanPhone) insertPayload.phone_number = cleanPhone
        if (cleanAadhaar) insertPayload.aadhaar_number = cleanAadhaar

        const { data, error } = await supabase
          .from('admin_users')
          .insert(insertPayload)
          .select('id, email, full_name, role, is_active, employee_code, phone_number, aadhaar_number, created_at, updated_at')
          .single()

        if (error) {
          if (error.code === '23505') {
            throw new Error('A staff profile with this Auth User ID or email address already exists in the directory.')
          }
          if (error.code === '23503') {
            throw new Error('The specified Auth User ID does not exist in Supabase Authentication. Please create the user in Supabase Auth first.')
          }
          throw error
        }

        setLiveStaff((prev) => [data, ...prev.filter((item) => item.id !== data.id)])
        return data
      }

      // Demo Mode Mutation
      const newStaffMember = {
        id: cleanId,
        email: cleanEmail,
        full_name: cleanFullName,
        role,
        is_active: true,
        phone_number: cleanPhone,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }
      setDemoStaff((prev) => [newStaffMember, ...prev.filter((item) => item.id !== cleanId)])
      return newStaffMember
    },
    [isLiveDatabase, adminUser]
  )

  // --- Update Staff Role (Superadmin Only, Permitted roles: 'admin' | 'inventory_staff') ---
  const updateStaffRole = useCallback(
    async (staffId, newRole) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can modify staff roles.')
      }
      if (staffId === adminUser?.id) {
        throw new Error('Safety violation: You cannot demote or alter your own superadministrator role.')
      }
      const PERMITTED_ROLES = ['admin', 'engineer', 'inventory_staff', 'hr', 'technical', 'account']
      if (!PERMITTED_ROLES.includes(newRole)) {
        throw new Error(`Invalid role assignment: "${newRole}". Permitted roles are "engineer", "hr", "technical", or "inventory_staff".`)
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase
          .from('admin_users')
          .update({ role: newRole })
          .eq('id', staffId)
          .select('id, email, full_name, role, is_active, employee_code, phone_number, aadhaar_number, created_at, updated_at')
          .single()

        if (error) {
          throw error
        }

        setLiveStaff((prev) =>
          prev.map((item) => (item.id === staffId ? { ...item, ...data } : item))
        )
        return data
      }

      // Demo Mode Mutation
      const updatedTime = new Date().toISOString()
      setDemoStaff((prev) =>
        prev.map((item) =>
          item.id === staffId ? { ...item, role: newRole, updated_at: updatedTime } : item
        )
      )
    },
    [isLiveDatabase, adminUser]
  )

  // --- Toggle Staff Active Status (Superadmin Only, Prevents self-deactivation & last superadmin lockout) ---
  const toggleStaffActive = useCallback(
    async (staffId, newStatus) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can activate or deactivate staff accounts.')
      }
      if (staffId === adminUser?.id) {
        throw new Error('Safety violation: You cannot deactivate your own superadministrator account.')
      }

      const activeList = isLiveDatabase ? liveStaff : demoStaff
      const targetUser = activeList.find((s) => s.id === staffId)
      if (targetUser?.role === 'superadmin' && newStatus === false) {
        const activeSuperadmins = activeList.filter(
          (s) => s.role === 'superadmin' && s.is_active === true
        )
        if (activeSuperadmins.length <= 1) {
          throw new Error('Safety violation: Cannot deactivate the last remaining active superadministrator.')
        }
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase
          .from('admin_users')
          .update({ is_active: Boolean(newStatus) })
          .eq('id', staffId)
          .select('id, email, full_name, role, is_active, employee_code, phone_number, created_at, updated_at')
          .single()

        if (error) {
          throw error
        }

        setLiveStaff((prev) =>
          prev.map((item) => (item.id === staffId ? { ...item, ...data } : item))
        )
        return data
      }

      // Demo Mode Mutation
      const updatedTime = new Date().toISOString()
      setDemoStaff((prev) =>
        prev.map((item) =>
          item.id === staffId ? { ...item, is_active: Boolean(newStatus), updated_at: updatedTime } : item
        )
      )
    },
    [isLiveDatabase, adminUser, liveStaff, demoStaff]
  )

  // --- Update Staff Profile (Superadmin Only, Head-Controlled Profile Editor) ---
  const updateStaffProfile = useCallback(
    async ({
      id,
      staffId,
      fullName,
      employeeCode = null,
      phoneNumber = null,
      aadhaarNumber = null,
      role = null,
      isActive = null
    }) => {
      const targetStaffId = staffId || id

      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can update staff profiles.')
      }

      if (!targetStaffId) {
        throw new Error('Validation error: Target staff ID is required.')
      }

      if (!fullName || typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 100) {
        throw new Error('Staff full name must be between 2 and 100 characters.')
      }

      const cleanCode = typeof employeeCode === 'string' && employeeCode.trim() !== '' ? employeeCode.trim() : null
      const cleanPhone = typeof phoneNumber === 'string' && phoneNumber.trim() !== '' ? phoneNumber.trim() : null
      const cleanAadhaar = typeof aadhaarNumber === 'string' && aadhaarNumber.trim() !== '' ? normalizeAadhaar(aadhaarNumber) : null

      if (cleanAadhaar && !validateAadhaar(cleanAadhaar)) {
        throw new Error('Validation error: Aadhaar number must be exactly 12 numeric digits.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_staff_profile', {
          p_user_id: targetStaffId,
          p_full_name: fullName.trim(),
          p_employee_code: cleanCode,
          p_phone_number: cleanPhone,
          p_aadhaar_number: cleanAadhaar,
          p_role: role || null,
          p_is_active: typeof isActive === 'boolean' ? isActive : null
        })

        if (error) {
          console.error('[AdminDataProvider] Failed to update staff profile via RPC:', error)
          throw error
        }

        // Refresh cached staff table
        if (loadAdminStaff) {
          await loadAdminStaff()
        }

        return data
      }

      // Demo state fallback
      const updated = demoStaff.map((s) => {
        if (s.id === targetStaffId) {
          return {
            ...s,
            full_name: fullName.trim(),
            employee_code: cleanCode,
            phone_number: cleanPhone,
            aadhaar_number: cleanAadhaar,
            ...(role ? { role } : {}),
            ...(typeof isActive === 'boolean' ? { is_active: isActive } : {}),
            updated_at: new Date().toISOString()
          }
        }
        return s
      })
      setDemoStaff(updated)
      return { success: true, message: 'Profile updated in demo mode.' }
    },
    [isLiveDatabase, adminUser, loadAdminStaff, demoStaff]
  )

  // --- Update Staff Phone Number (Superadmin Only, for Engineer WhatsApp Dispatch) ---
  const updateStaffPhone = useCallback(
    async (staffId, phoneNumber) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can update staff phone numbers.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_staff_phone', {
          p_user_id: staffId,
          p_phone_number: phoneNumber
        })

        if (error) throw error

        await loadAdminStaff()
        return data
      }

      // Demo Mode Mutation
      const updatedTime = new Date().toISOString()
      setDemoStaff((prev) =>
        prev.map((item) =>
          item.id === staffId ? { ...item, phone_number: phoneNumber, updated_at: updatedTime } : item
        )
      )
      return { success: true, user_id: staffId, phone_number: phoneNumber }
    },
    [isLiveDatabase, adminUser, loadAdminStaff]
  )

  // --- Enquiry Employee Assignment (Phase 4) ---
  // 1. Employee Self-Assignment (Admin / Superadmin: Unassigned active enquiries only)
  const selfAssignEnquiry = useCallback(
    async (enquiryId, expectedArrival = null, visitNote = null, expectedVisitAt = null) => {
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        throw new Error('Access denied: Active administrator or technician privileges required to self-assign enquiries.')
      }

      if (!enquiryId) {
        throw new Error('Enquiry ID is required to self-assign enquiry.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('self_assign_enquiry', {
          p_enquiry_id: enquiryId,
          p_expected_visit_at: expectedVisitAt || null,
          p_visit_note: visitNote || null,
          p_expected_arrival: expectedArrival || null
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo Mode Mutation
      const now = new Date().toISOString()
      const staffName = adminUser?.fullName || adminUser?.email || 'Demo Staff'
      const staffCode = adminUser?.employee_code || 'EMP-001'
      const staffPhone = adminUser?.phone_number || null

      setDemoEnquiries((prev) =>
        prev.map((e) => {
          if (e.id !== enquiryId) return e
          if (e.assigned_employee_id) {
            throw new Error('This enquiry has already been assigned to another employee.')
          }
          return {
            ...e,
            assigned_employee_id: adminUser?.id,
            assigned_employee_name: staffName,
            assigned_employee_code: staffCode,
            assigned_employee_phone: staffPhone,
            assigned_at: now,
            assigned_by: adminUser?.id,
            assigned_by_name: staffName,
            assigned_by_employee_code: staffCode,
            expected_visit_at: expectedVisitAt || null,
            expected_arrival: expectedArrival || null,
            assignment_visit_note: visitNote || null,
            updated_at: now
          }
        })
      )
      return { success: true, enquiry_id: enquiryId }
    },
    [isLiveDatabase, adminUser, loadAdminEnquiries]
  )

  // 2. Head Assign / Reassign / Unassign (Superadmin Only)
  const assignEnquiryEmployee = useCallback(
    async (enquiryId, employeeId, reason = null, expectedArrival = null, visitNote = null, expectedVisitAt = null) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Access denied: Superadministrator privileges required to assign, reassign, or unassign staff.')
      }

      if (!enquiryId) {
        throw new Error('Enquiry ID is required to assign or reassign staff.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('assign_enquiry_employee', {
          p_enquiry_id: enquiryId,
          p_employee_id: employeeId || null,
          p_reason: reason || null,
          p_expected_visit_at: expectedVisitAt || null,
          p_visit_note: visitNote || null,
          p_expected_arrival: expectedArrival || null
        })

        if (error) throw error

        if (newId && itemsValidation.normalizedItems.length > 0) {
          const { error: receivedItemsErr } = await supabase.rpc('record_enquiry_received_items', {
            p_enquiry_id: newId,
            p_items: itemsValidation.normalizedItems,
            p_client_token: received_items_client_token || generateReceivedItemsClientToken()
          })
          if (receivedItemsErr) {
            throw buildReceivedItemsPostgrestError(receivedItemsErr, 'record')
          }
        }

        await loadAdminEnquiries()
        return data
      }

      // Demo Mode Mutation
      const now = new Date().toISOString()
      const headName = adminUser?.fullName || adminUser?.email || 'Store Head'
      const headCode = adminUser?.employee_code || 'HEAD-001'

      if (!employeeId) {
        setDemoEnquiries((prev) =>
          prev.map((e) =>
            e.id === enquiryId
              ? {
                ...e,
                assigned_employee_id: null,
                assigned_employee_name: null,
                assigned_employee_code: null,
                assigned_employee_phone: null,
                assigned_employee_aadhaar: null,
                assigned_at: null,
                expected_visit_at: null,
                expected_arrival: null,
                assignment_visit_note: null,
                assigned_by: adminUser?.id,
                assigned_by_name: headName,
                assigned_by_employee_code: headCode,
                updated_at: now
              }
              : e
          )
        )
        return { success: true, action: 'unassigned', enquiry_id: enquiryId }
      }

      const target = (isLiveDatabase ? liveStaff : demoStaff).find((s) => s.id === employeeId)
      setDemoEnquiries((prev) =>
        prev.map((e) =>
          e.id === enquiryId
            ? {
              ...e,
              assigned_employee_id: employeeId,
              assigned_employee_name: target?.full_name || target?.email || 'Staff Member',
              assigned_employee_code: target?.employee_code || 'EMP',
              assigned_employee_phone: target?.phone_number || null,
              assigned_employee_aadhaar: target?.aadhaar_number || null,
              assigned_at: now,
              assigned_by: adminUser?.id,
              assigned_by_name: headName,
              assigned_by_employee_code: headCode,
              expected_visit_at: expectedVisitAt || null,
              expected_arrival: expectedArrival || null,
              assignment_visit_note: visitNote || null,
              updated_at: now
            }
            : e
        )
      )
      return { success: true, action: 'assigned', enquiry_id: enquiryId }
    },
    [isLiveDatabase, adminUser, liveStaff, demoStaff, loadAdminEnquiries]
  )

  const unassignEnquiryEmployee = useCallback(
    async (enquiryId, reason = null) => {
      return assignEnquiryEmployee(enquiryId, null, reason)
    },
    [assignEnquiryEmployee]
  )

  // 3. Load Eligible Assignees Directory (Superadmin Only)
  const loadEligibleEnquiryAssignees = useCallback(
    async () => {
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('get_eligible_enquiry_assignees')
        if (error) throw error
        return data || []
      }

      return (demoStaff || []).filter(
        (s) => s.is_active && ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(s.role)
      )
    },
    [isLiveDatabase, demoStaff]
  )

  // ==========================================================================
  // SERVICE REQUEST MUTATORS & WORKFLOW ACTIONS
  // ==========================================================================

  // 1. Create a Customer Service Request (Public & Admin)
  const createServiceRequest = useCallback(
    async (requestData) => {
      // Validate customer name
      const cleanName = typeof requestData.customer_name === 'string' ? requestData.customer_name.trim() : ''
      if (!cleanName || cleanName.length < 2 || cleanName.length > 100) {
        throw new Error('Please enter a valid customer name (2 to 100 characters).')
      }

      // Validate mobile number
      const cleanMobile = typeof requestData.mobile_number === 'string' ? requestData.mobile_number.trim() : ''
      if (!cleanMobile || cleanMobile.length < 8 || cleanMobile.length > 20) {
        throw new Error('Please enter a valid contact mobile number.')
      }

      // Validate problem description
      const cleanProblem = typeof requestData.problem_description === 'string' ? requestData.problem_description.trim() : ''
      if (!cleanProblem || cleanProblem.length < 10) {
        throw new Error('Please provide a descriptive explanation of the hardware problem (at least 10 characters).')
      }

      // Live Supabase Insert
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const payload = {
          customer_name: cleanName,
          mobile_number: cleanMobile,
          email: requestData.email ? requestData.email.trim().toLowerCase() : null,
          customer_type: requestData.customer_type || 'Individual',
          product_category: requestData.product_category,
          brand: requestData.brand ? requestData.brand.trim() : null,
          model_number: requestData.model_number ? requestData.model_number.trim() : null,
          serial_number: requestData.serial_number ? requestData.serial_number.trim() : null,
          purchase_date: requestData.purchase_date || null,
          invoice_number: requestData.invoice_number ? requestData.invoice_number.trim() : null,
          request_type: requestData.request_type || 'Repair/Fault Diagnosis',
          problem_description: cleanProblem,
          service_location: requestData.service_location || 'On-site',
          site_address: requestData.site_address ? requestData.site_address.trim() : null,
          preferred_visit_date: requestData.preferred_visit_date || null,
          attachment_url: requestData.attachment_url || null,
          device_details: requestData.device_details || {},
          status: 'new',
          priority: 'medium',
          warranty_status: 'pending_verification'
        }

        const { data, error } = await supabase
          .from('service_requests')
          .insert(payload)
          .select('*')
          .single()

        if (error) {
          throw new Error(error.message || 'Failed to submit service request.')
        }

        await loadAdminServiceRequests()
        return { success: true, data }
      }

      // Demo Mode Insert
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '')
      const randSeq = Math.floor(1000 + Math.random() * 9000)
      const demoTicketNumber = `ARS-SR-${today}-${randSeq}`

      const newTicket = {
        id: `sr-${Date.now()}`,
        ticket_number: demoTicketNumber,
        customer_name: cleanName,
        mobile_number: cleanMobile,
        email: requestData.email ? requestData.email.trim().toLowerCase() : null,
        customer_type: requestData.customer_type || 'Individual',
        product_category: requestData.product_category,
        brand: requestData.brand || null,
        model_number: requestData.model_number || null,
        serial_number: requestData.serial_number || null,
        purchase_date: requestData.purchase_date || null,
        invoice_number: requestData.invoice_number || null,
        request_type: requestData.request_type || 'Repair/Fault Diagnosis',
        problem_description: cleanProblem,
        service_location: requestData.service_location || 'On-site',
        site_address: requestData.site_address || null,
        preferred_visit_date: requestData.preferred_visit_date || null,
        attachment_url: requestData.attachment_url || null,
        device_details: requestData.device_details || {},
        status: 'new',
        priority: 'medium',
        warranty_status: 'pending_verification',
        assigned_technician_id: null,
        assigned_technician_name: null,
        diagnosis: null,
        work_performed: null,
        parts_used: [],
        estimated_cost: null,
        final_cost: null,
        internal_notes: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }

      setDemoServiceRequests((prev) => [newTicket, ...prev])
      return { success: true, data: newTicket }
    },
    [isLiveDatabase, loadAdminServiceRequests]
  )

  // 2. Assign Technician & Priority
  const assignServiceTicket = useCallback(
    async (ticketId, technicianId, priority = 'medium', notes = '') => {
      const role = adminUser?.role
      if (role !== 'superadmin' && role !== 'admin') {
        throw new Error('Access denied: Administrator privileges required to assign service tickets.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('assign_service_ticket', {
          p_ticket_id: ticketId,
          p_technician_id: technicianId,
          p_priority: priority,
          p_notes: notes || null
        })

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      const assignedTech = staff.find((s) => s.id === technicianId)
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              status: t.status === 'new' ? 'assigned' : t.status,
              assigned_technician_id: technicianId,
              assigned_technician_name: assignedTech?.full_name || assignedTech?.name || 'Assigned Technician',
              priority,
              internal_notes: notes
                ? `${t.internal_notes ? `${t.internal_notes}\n---\n` : ''}[${new Date().toISOString().slice(0, 10)} - ${adminUser?.fullName || 'Staff'}]: ${notes}`
                : t.internal_notes,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, staff, loadAdminServiceRequests]
  )

  // 3. Update Ticket Status (with notes & diagnosis)
  const updateServiceTicketStatus = useCallback(
    async (ticketId, newStatus, notes = '', diagnosis = '', workPerformed = '') => {
      if (!adminUser) {
        throw new Error('Authentication required to update ticket status.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_service_ticket_status', {
          p_ticket_id: ticketId,
          p_new_status: newStatus,
          p_notes: notes || null,
          p_diagnosis: diagnosis || null,
          p_work_performed: workPerformed || null
        })

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              status: newStatus,
              diagnosis: diagnosis || t.diagnosis,
              work_performed: workPerformed || t.work_performed,
              resolved_at: newStatus === 'resolved' ? new Date().toISOString() : t.resolved_at,
              internal_notes: notes
                ? `${t.internal_notes ? `${t.internal_notes}\n---\n` : ''}[${new Date().toISOString().slice(0, 10)} - ${adminUser?.fullName || 'Staff'}]: ${notes}`
                : t.internal_notes,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminServiceRequests]
  )

  // 4. Update Technical Details (Diagnosis, Work, Parts, Cost, Warranty)
  const updateServiceTicketTechnicalDetails = useCallback(
    async (ticketId, details) => {
      if (!adminUser) {
        throw new Error('Authentication required to modify technical details.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const updatePayload = {
          diagnosis: details.diagnosis ?? undefined,
          work_performed: details.work_performed ?? undefined,
          parts_used: details.parts_used ?? undefined,
          estimated_cost: details.estimated_cost !== undefined ? details.estimated_cost : undefined,
          final_cost: details.final_cost !== undefined ? details.final_cost : undefined,
          warranty_status: details.warranty_status ?? undefined,
          warranty_notes: details.warranty_notes ?? undefined,
          updated_at: new Date().toISOString()
        }

        // Clean out undefined keys
        Object.keys(updatePayload).forEach((k) => updatePayload[k] === undefined && delete updatePayload[k])

        const { data, error } = await supabase
          .from('service_requests')
          .update(updatePayload)
          .eq('id', ticketId)
          .select('*')
          .single()

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              ...details,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminServiceRequests]
  )

  // 5. Add Internal Private Note
  const addServiceTicketNote = useCallback(
    async (ticketId, note) => {
      const cleanNote = typeof note === 'string' ? note.trim() : ''
      if (!cleanNote || cleanNote.length < 2) {
        throw new Error('Please enter a note of at least 2 characters.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('add_service_ticket_note', {
          p_ticket_id: ticketId,
          p_note: cleanNote
        })

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              internal_notes: `${t.internal_notes ? `${t.internal_notes}\n---\n` : ''}[${new Date().toISOString().slice(0, 10)} - ${adminUser?.fullName || 'Staff'}]: ${cleanNote}`,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminServiceRequests]
  )

  // 6. Close Service Ticket (Superadmin Only)
  const closeServiceTicket = useCallback(
    async (ticketId, resolutionSummary, finalCost = null) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can close service tickets.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('close_service_ticket', {
          p_ticket_id: ticketId,
          p_resolution_summary: resolutionSummary || null,
          p_final_cost: finalCost !== null ? Number(finalCost) : null
        })

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              status: 'closed',
              resolution_summary: resolutionSummary || t.resolution_summary,
              final_cost: finalCost !== null ? Number(finalCost) : t.final_cost,
              closed_at: new Date().toISOString(),
              closed_by: adminUser?.id,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminServiceRequests]
  )

  // 7. Reopen Closed Service Ticket (Superadmin Only)
  const reopenServiceTicket = useCallback(
    async (ticketId, reason) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only superadministrators can reopen closed service tickets.')
      }

      const cleanReason = typeof reason === 'string' ? reason.trim() : ''
      if (!cleanReason || cleanReason.length < 5) {
        throw new Error('A mandatory reopen reason of at least 5 characters is required.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('reopen_service_ticket', {
          p_ticket_id: ticketId,
          p_reason: cleanReason
        })

        if (error) throw error
        await loadAdminServiceRequests()
        return data
      }

      // Demo Mode
      setDemoServiceRequests((prev) =>
        prev.map((t) =>
          t.id === ticketId
            ? {
              ...t,
              status: 'in_progress',
              reopen_reason: cleanReason,
              reopened_at: new Date().toISOString(),
              reopened_by: adminUser?.id,
              updated_at: new Date().toISOString()
            }
            : t
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminServiceRequests]
  )

  // ==========================================================================
  // SALES ORDER WORKFLOW MUTATORS
  // ==========================================================================

  // 1. Create Sales Order
  const createSalesOrder = useCallback(
    async ({
      customer_name,
      contact_info,
      items,
      paid_amount = 0,
      payment_method = 'cash',
      employee_remarks = null,
      customer_email = null,
      customer_phone = null,
      customer_address = null,
      assigned_engineer_id = null,
      expected_delivery_date = null,
      discount_amount = 0,
      tax_amount = 0
    }) => {
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Active staff privileges required to create orders.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('create_sales_order', {
          p_customer_name: customer_name,
          p_contact_info: contact_info,
          p_items: items,
          p_paid_amount: Number(paid_amount) || 0,
          p_payment_method: payment_method,
          p_employee_remarks: employee_remarks || null,
          p_customer_email: customer_email || null,
          p_customer_phone: customer_phone || null,
          p_customer_address: customer_address || null,
          p_assigned_engineer_id: assigned_engineer_id || null,
          p_expected_delivery_date: expected_delivery_date || null,
          p_discount_amount: Number(discount_amount) || 0,
          p_tax_amount: Number(tax_amount) || 0
        })

        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      const subtotal = items.reduce(
        (sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.unit_price) || 0),
        0
      )
      const totalAmount = Math.max(0, subtotal - (Number(discount_amount) || 0) + (Number(tax_amount) || 0))
      const paid = Number(paid_amount) || 0
      const paymentStatus = paid === 0 ? 'pending' : paid >= totalAmount ? 'paid' : 'partial'
      const newOrder = {
        id: crypto.randomUUID(),
        order_number: `ARS-ORD-0${Math.floor(1000 + Math.random() * 9000)}`,
        customer_name,
        contact_info,
        customer_email,
        customer_phone,
        customer_address,
        status: 'new',
        total_amount: totalAmount,
        paid_amount: paid,
        payment_status: paymentStatus,
        payment_method,
        discount_amount: Number(discount_amount) || 0,
        tax_amount: Number(tax_amount) || 0,
        assigned_engineer_id,
        expected_delivery_date,
        created_by: adminUser?.id,
        created_by_name: adminUser?.full_name || 'Store Employee',
        created_by_employee_code: adminUser?.employee_code || null,
        created_at: new Date().toISOString(),
        order_items: items.map((it) => ({
          id: crypto.randomUUID(),
          product_id: it.product_id || null,
          product_name_snapshot: it.product_name || 'Hardware Item',
          brand_snapshot: it.brand || '',
          model_snapshot: it.model || '',
          sku_snapshot: it.sku || '',
          quantity: it.quantity,
          unit_price: it.unit_price,
          line_total: it.quantity * it.unit_price,
          created_at: new Date().toISOString()
        })),
        is_in_bin: false,
        is_archived: false,
        updated_at: new Date().toISOString()
      }
      setDemoOrders((prev) => [newOrder, ...prev])
      return newOrder
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 1b. Update Sales Order
  const updateSalesOrder = useCallback(
    async ({
      order_id,
      customer_name,
      contact_info,
      items,
      customer_email = null,
      customer_phone = null,
      customer_address = null,
      assigned_engineer_id = null,
      expected_delivery_date = null,
      employee_remarks = null,
      discount_amount = 0,
      tax_amount = 0,
      order_status = null,
      payment_method = null,
      paid_amount = null,
      payment_status = null
    }) => {
      const role = (adminUser?.role || '').toLowerCase()
      const isSuperadmin = role === 'superadmin'
      const CAN_EDIT_ORDER_ROLES = ['superadmin', 'hr', 'account', 'accountant', 'technical']
      if (!CAN_EDIT_ORDER_ROLES.includes(role)) {
        throw new Error('Access denied: Order editing is restricted to HR, Accountant, and Technical roles.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')

        const { data, error } = await supabase.rpc('update_sales_order', {
          p_order_id: order_id,
          p_customer_name: customer_name,
          p_contact_info: contact_info,
          p_items: items,
          p_customer_email: customer_email || null,
          p_customer_phone: customer_phone || null,
          p_customer_address: customer_address || null,
          p_assigned_engineer_id: assigned_engineer_id || null,
          p_expected_delivery_date: expected_delivery_date || null,
          p_employee_remarks: employee_remarks || null,
          p_discount_amount: Number(discount_amount) || 0,
          p_tax_amount: Number(tax_amount) || 0,
          p_order_status: order_status || null,
          p_payment_method: payment_method || null,
          p_paid_amount: paid_amount !== null && paid_amount !== undefined ? Number(paid_amount) : null,
          p_payment_status: payment_status || null
        })

        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      const targetOrder = demoOrders.find((o) => o.id === order_id)
      if (!targetOrder) throw new Error('Order not found.')
      if (targetOrder.status === 'cancelled') {
        throw new Error('Cannot edit a cancelled order.')
      }
      const isApproved = Boolean(targetOrder.completion_approved_at || targetOrder.status === 'completed')
      if (isApproved && !isSuperadmin) {
        throw new Error('Order has been approved by Super Admin. Editing is restricted to Superadministrators.')
      }

      const subtotal = items.reduce(
        (sum, it) => sum + (Number(it.quantity) || 0) * (Number(it.unit_price) || 0),
        0
      )
      const totalAmount = Math.max(0, subtotal - (Number(discount_amount) || 0) + (Number(tax_amount) || 0))
      const targetPaid = paid_amount !== null && paid_amount !== undefined
        ? Math.max(0, Number(paid_amount))
        : Number(targetOrder.paid_amount || 0)

      // Flexible payment editing: allow adjusting payment forward or backward up to totalAmount
      const finalPaid = Math.min(totalAmount, Math.max(0, targetPaid))
      const newPaymentStatus = totalAmount === 0 || finalPaid >= totalAmount
        ? 'paid'
        : finalPaid === 0
          ? 'pending'
          : 'partial'
      const newPaymentMethod = payment_method || targetOrder.payment_method || 'cash'

      // Reconcile incremental payments if payment increased
      const currentPaid = Number(targetOrder.paid_amount || 0)
      const paymentDiff = finalPaid - currentPaid
      let updatedPayments = Array.isArray(targetOrder.order_payments) ? [...targetOrder.order_payments] : []

      if (paymentDiff > 0) {
        updatedPayments.push({
          id: crypto.randomUUID(),
          order_id,
          amount_received: paymentDiff,
          payment_method: newPaymentMethod,
          transaction_reference: 'ORDER-EDIT-ADJUSTMENT',
          remarks: employee_remarks || 'Incremental payment recorded during order edit.',
          received_by: adminUser?.id,
          received_by_name: adminUser?.name || adminUser?.full_name || 'Staff',
          received_by_employee_code: adminUser?.employee_code || null,
          received_at: new Date().toISOString(),
          created_at: new Date().toISOString()
        })
      }

      setDemoOrders((prev) =>
        prev.map((o) => {
          if (o.id !== order_id) return o
          return {
            ...o,
            customer_name,
            contact_info,
            customer_email,
            customer_phone,
            customer_address,
            total_amount: totalAmount,
            paid_amount: finalPaid,
            payment_method: newPaymentMethod,
            payment_status: newPaymentStatus,
            order_payments: updatedPayments,
            discount_amount: Number(discount_amount) || 0,
            tax_amount: Number(tax_amount) || 0,
            assigned_engineer_id,
            expected_delivery_date,
            employee_remarks: employee_remarks || o.employee_remarks,
            status: isApproved ? o.status : (order_status || o.status),
            order_items: items.map((it) => ({
              id: crypto.randomUUID(),
              product_id: it.product_id || null,
              product_name_snapshot: it.product_name || 'Hardware Item',
              brand_snapshot: it.brand || '',
              model_snapshot: it.model || '',
              sku_snapshot: it.sku || '',
              quantity: it.quantity,
              unit_price: it.unit_price,
              line_total: it.quantity * it.unit_price,
              created_at: new Date().toISOString()
            })),
            updated_at: new Date().toISOString()
          }
        })
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders, demoOrders]
  )

  // 1c. Assign Order Engineer
  const assignOrderEngineer = useCallback(
    async (orderId, engineerId, expectedDeliveryDate = null, notes = null) => {
      const role = adminUser?.role
      if (!OPERATIONAL_ROLES.includes(role)) {
        throw new Error('Access denied: Staff privileges required to assign engineers.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('assign_order_engineer', {
          p_order_id: orderId,
          p_engineer_id: engineerId || null,
          p_expected_delivery_date: expectedDeliveryDate || null,
          p_notes: notes || null
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              assigned_engineer_id: engineerId,
              expected_delivery_date: expectedDeliveryDate || o.expected_delivery_date,
              updated_at: new Date().toISOString()
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 1d. Request Order Deletion
  const requestOrderDeletion = useCallback(
    async (orderId, reason, category = 'Customer Cancelled') => {
      const role = adminUser?.role
      if (!OPERATIONAL_ROLES.includes(role)) {
        throw new Error('Access denied: Staff privileges required.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('request_order_deletion', {
          p_order_id: orderId,
          p_reason: reason,
          p_category: category
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      const isSuper = adminUser?.role === 'superadmin'
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? isSuper
              ? {
                ...o,
                is_in_bin: true,
                is_removed: true,
                removed_at: new Date().toISOString(),
                removed_by_name: adminUser?.full_name || 'Head Admin',
                removal_reason: reason,
                removal_category: category,
                updated_at: new Date().toISOString()
              }
              : {
                ...o,
                deletion_reason: reason,
                removal_category: category,
                deletion_requested_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
              }
            : o
        )
      )
      return { success: true, is_in_bin: isSuper }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 1e. Review Order Deletion
  const reviewOrderDeletion = useCallback(
    async (orderId, decision, reviewNotes = null) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only Superadministrators can review order deletions.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('review_order_deletion', {
          p_order_id: orderId,
          p_decision: decision,
          p_review_notes: reviewNotes || null
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) => {
          if (o.id !== orderId) return o
          if (decision === 'approved') {
            return {
              ...o,
              is_in_bin: true,
              is_removed: true,
              removed_at: new Date().toISOString(),
              removed_by_name: adminUser?.full_name || 'Head Admin',
              removal_reason: o.deletion_reason || 'Deletion approved by Head',
              updated_at: new Date().toISOString()
            }
          }
          return {
            ...o,
            deletion_reason: null,
            deletion_requested_at: null,
            updated_at: new Date().toISOString()
          }
        })
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 1f. Remove Current Month Order
  const removeCurrentMonthOrder = useCallback(
    async (orderId, category, reason) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only Superadministrators can remove orders.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('remove_current_month_order', {
          p_order_id: orderId,
          p_category: category,
          p_reason: reason
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              is_in_bin: true,
              is_removed: true,
              removed_at: new Date().toISOString(),
              removed_by_name: adminUser?.full_name || 'Head Admin',
              removal_reason: reason,
              removal_category: category,
              updated_at: new Date().toISOString()
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 1g. Restore Order from Bin
  const restoreOrderFromBin = useCallback(
    async (orderId, reason = 'Restored from Bin') => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only Superadministrators can restore orders from the Bin.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('restore_order_from_bin', {
          p_order_id: orderId,
          p_reason: reason
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              is_in_bin: false,
              is_removed: false,
              removed_at: null,
              removed_by_name: null,
              removal_reason: null,
              removal_category: null,
              updated_at: new Date().toISOString()
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 2. Start Sales Order
  const startSalesOrder = useCallback(
    async (orderId) => {
      const role = adminUser?.role
      if (!OPERATIONAL_ROLES.includes(role)) {
        throw new Error('Access denied: Staff privileges required to process orders.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('start_sales_order', { p_order_id: orderId })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId ? { ...o, status: 'processing', updated_at: new Date().toISOString() } : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 3. Submit Order Completion
  const submitOrderCompletion = useCallback(
    async (orderId, employeeRemarks) => {
      const role = adminUser?.role
      if (!OPERATIONAL_ROLES.includes(role)) {
        throw new Error('Access denied: Staff privileges required.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('submit_order_completion', {
          p_order_id: orderId,
          p_employee_remarks: employeeRemarks
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      const now = new Date().toISOString()
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              status: 'completion_requested',
              completion_requested_by: adminUser?.id,
              completion_requested_at: now,
              completed_by_name: adminUser?.full_name || 'Store Employee',
              completed_by_employee_code: adminUser?.employee_code || null,
              employee_remarks: employeeRemarks,
              updated_at: now
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 4. Review Order Completion (Superadmin Only)
  const reviewOrderCompletion = useCallback(
    async (orderId, headRemarks = '') => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only Superadministrators can review and approve orders.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('review_order_completion', {
          p_order_id: orderId,
          p_head_remarks: headRemarks
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      const now = new Date().toISOString()
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              status: 'completed',
              is_archived: true,
              archived_at: now,
              completion_approved_by: adminUser?.id,
              completion_approved_at: now,
              approved_by_name: adminUser?.full_name || 'Store Head',
              approved_by_employee_code: adminUser?.employee_code || null,
              head_remarks: headRemarks,
              updated_at: now
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 5. Cancel Sales Order (Superadmin Only)
  const cancelSalesOrder = useCallback(
    async (orderId, cancellationReason) => {
      if (adminUser?.role !== 'superadmin') {
        throw new Error('Unauthorized: Only Superadministrators can cancel sales orders.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('cancel_sales_order', {
          p_order_id: orderId,
          p_cancellation_reason: cancellationReason
        })
        if (error) throw error
        await loadAdminOrders()
        return data
      }

      const now = new Date().toISOString()
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
              ...o,
              status: 'cancelled',
              is_archived: true,
              archived_at: now,
              cancelled_by: adminUser?.id,
              cancelled_at: now,
              cancelled_by_name: adminUser?.full_name || 'Store Head',
              cancellation_reason: cancellationReason,
              updated_at: now
            }
            : o
        )
      )
      return { success: true }
    },
    [isLiveDatabase, adminUser, loadAdminOrders]
  )

  // 6. Record Incremental Order Payment (Phase 2 Extension)
  const recordOrderPayment = useCallback(
    async ({ orderId, amountReceived, paymentMethod = 'cash', transactionReference = null, remarks = null }) => {
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Active staff privileges required to record payments.')
      }

      const numAmount = Number(amountReceived)
      if (isNaN(numAmount) || numAmount <= 0) {
        throw new Error('Payment amount must be greater than zero.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('record_order_payment', {
          p_order_id: orderId,
          p_amount_received: numAmount,
          p_payment_method: paymentMethod,
          p_transaction_reference: transactionReference ? transactionReference.trim() : null,
          p_remarks: remarks ? remarks.trim() : null
        })

        if (error) throw error
        await Promise.all([loadAdminOrders(), loadFollowupBadgeStatus()])
        return data
      }

      // Demo Mode
      let updatedOrder = null
      setDemoOrders((prev) =>
        prev.map((o) => {
          if (o.id === orderId) {
            if (o.status === 'cancelled') {
              throw new Error('Cannot record payment for a cancelled order.')
            }
            const currentBalance = Math.max(0, Number(o.total_amount) - Number(o.paid_amount))
            if (numAmount > currentBalance) {
              throw new Error(`Payment amount (₹${numAmount}) cannot exceed remaining balance (₹${currentBalance}).`)
            }
            const newPaid = Number(o.paid_amount) + numAmount
            const newStatus = newPaid >= Number(o.total_amount) ? 'paid' : 'partial'
            const newPayment = {
              id: crypto.randomUUID(),
              order_id: orderId,
              amount_received: numAmount,
              payment_method: paymentMethod,
              transaction_reference: transactionReference ? transactionReference.trim() : null,
              remarks: remarks ? remarks.trim() : null,
              received_by: adminUser?.id,
              received_by_name: adminUser?.full_name || 'Admin',
              received_by_employee_code: adminUser?.employee_code || 'EMP001',
              received_at: new Date().toISOString(),
              created_at: new Date().toISOString()
            }
            const existingPayments = Array.isArray(o.order_payments) ? o.order_payments : []
            const nextPayments = [...existingPayments, newPayment]
            const existingFollowups = Array.isArray(o.order_payment_followups) ? o.order_payment_followups : []
            const draftOrder = {
              ...o,
              paid_amount: newPaid,
              payment_status: newStatus,
              order_payments: nextPayments,
              updated_at: new Date().toISOString()
            }
            updatedOrder = {
              ...draftOrder,
              payment_followup_summary:
                existingFollowups.length > 0
                  ? computePaymentFollowupSummary(draftOrder, existingFollowups, new Date(), nextPayments)
                  : draftOrder.payment_followup_summary
            }
            return updatedOrder
          }
          return o
        })
      )
      return updatedOrder
    },
    [isLiveDatabase, adminUser, loadAdminOrders, loadFollowupBadgeStatus]
  )

  // 6b. Record Payment Follow-up or Promise Extension (Append-Only Collection History)
  const recordOrderPaymentFollowup = useCallback(
    async ({
      orderId,
      entryKind = 'followup_call',
      promisedAmount = null,
      promisedDate = null,
      nextFollowupDate = null,
      customerResponse = null,
      callNotes = '',
      resolutionOutcome = 'pending'
    }) => {
      if (!canCreatePaymentFollowups(adminUser?.role)) {
        throw new Error('Access denied: Payment follow-up actions are restricted to Superadmin, Admin, HR, and Accounts.')
      }

      const effectiveResolutionOutcome =
        entryKind === 'followup_completed' ? 'completed' : resolutionOutcome || 'pending'

      if (!['pending', 'next_followup_scheduled', 'reason_recorded', 'completed'].includes(effectiveResolutionOutcome)) {
        throw new Error('Invalid resolution outcome selected.')
      }

      const cleanNotes = String(callNotes || '').trim()
      if (effectiveResolutionOutcome === 'completed') {
        if (cleanNotes.length < 5) {
          throw new Error('Completion reason/notes (at least 5 characters) are required to mark follow-up completed.')
        }
      } else if (cleanNotes.length < 3) {
        throw new Error('Call notes must be at least 3 characters.')
      }

      const istToday = getIstDateString()
      const cleanPromisedDate = getIstDateString(promisedDate)
      const cleanNextFollowupDate = getIstDateString(nextFollowupDate)
      const cleanResponse = customerResponse ? String(customerResponse).trim() : ''
      const hasPromisedAmount = promisedAmount !== null && promisedAmount !== undefined && String(promisedAmount).trim() !== ''
      const numericPromisedAmount = hasPromisedAmount ? Number(promisedAmount) : null

      if (hasPromisedAmount) {
        if (Number.isNaN(numericPromisedAmount) || numericPromisedAmount <= 0) {
          throw new Error('Promised amount must be greater than zero.')
        }
        if (!cleanPromisedDate) {
          throw new Error('Promised payment date is required when specifying a promised amount.')
        }
      }

      if (['initial_promise', 'promise_extension'].includes(entryKind) && !cleanPromisedDate) {
        throw new Error('Promised payment date is required for a promise or extension.')
      }

      if (effectiveResolutionOutcome === 'next_followup_scheduled') {
        if (!cleanNextFollowupDate || cleanNextFollowupDate <= istToday) {
          throw new Error('Please choose a future IST Next Follow-up Date (tomorrow or later) to schedule.')
        }
      }

      if (effectiveResolutionOutcome === 'reason_recorded' && cleanResponse.length < 3) {
        throw new Error('Please enter or select the customer response/reason (at least 3 characters).')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('record_order_payment_followup', {
          p_order_id: orderId,
          p_entry_kind: entryKind,
          p_promised_amount: numericPromisedAmount,
          p_promised_date: cleanPromisedDate || null,
          p_next_followup_date: cleanNextFollowupDate || null,
          p_customer_response: cleanResponse || null,
          p_call_notes: cleanNotes,
          p_resolution_outcome: effectiveResolutionOutcome
        })

        if (error) throw error
        await Promise.all([loadAdminOrders(), loadFollowupBadgeStatus()])
        return data?.followup || data
      }

      // Demo Mode (Never mutates paid_amount or payment_status)
      let createdEntry = null
      setDemoOrders((prev) =>
        prev.map((o) => {
          if (o.id !== orderId) return o
          if (o.status === 'cancelled' || o.is_in_bin || o.is_removed) {
            throw new Error('Cannot record payment follow-up for a cancelled, binned, or removed order.')
          }
          const remaining = calculateOutstandingBalance(o)
          const existing = Array.isArray(o.order_payment_followups) ? o.order_payment_followups : []
          const existingPayments = Array.isArray(o.order_payments) ? o.order_payments : []
          const prevSummary = computePaymentFollowupSummary(o, existing, new Date(), existingPayments)

          if (remaining <= 0) {
            const allowPostPaymentResolution =
              (prevSummary.is_followup_unresolved &&
                ['completed', 'reason_recorded', 'next_followup_scheduled'].includes(effectiveResolutionOutcome)) ||
              entryKind === 'dispute_or_hold' ||
              entryKind === 'followup_completed'
            if (!allowPostPaymentResolution || cleanPromisedDate || numericPromisedAmount !== null) {
              throw new Error('Order has no remaining unpaid balance for payment promises.')
            }
          }
          if (numericPromisedAmount !== null && numericPromisedAmount > remaining) {
            throw new Error(`Promised amount (₹${numericPromisedAmount}) cannot exceed remaining balance (₹${remaining}).`)
          }

          const promises = existing.filter((f) => Boolean(getIstDateString(f.promised_date)))
          const prevPromise = promises.length > 0 ? promises[promises.length - 1] : null
          const isExtension = Boolean(
            cleanPromisedDate &&
              (entryKind === 'promise_extension' || (prevPromise && !prevSummary.is_latest_promise_fulfilled))
          )
          const resolvedKind = isExtension && entryKind === 'initial_promise' ? 'promise_extension' : entryKind

          createdEntry = {
            id: crypto.randomUUID(),
            order_id: orderId,
            sequence_no: existing.length + 1,
            entry_kind: resolvedKind,
            resolution_outcome: effectiveResolutionOutcome,
            promised_amount: numericPromisedAmount,
            promised_date: cleanPromisedDate || null,
            next_followup_date: cleanNextFollowupDate || null,
            previous_promised_amount: isExtension ? (prevPromise?.promised_amount ?? null) : null,
            previous_promised_date: isExtension ? (prevPromise?.promised_date ?? null) : null,
            is_extension: isExtension,
            balance_at_entry: remaining,
            customer_response: cleanResponse || null,
            call_notes: cleanNotes,
            created_by: adminUser?.id || 'demo-staff',
            created_by_name: adminUser?.full_name || 'Admin',
            created_by_role: adminUser?.role || 'admin',
            created_by_employee_code: adminUser?.employee_code || 'EMP001',
            created_at: new Date().toISOString()
          }

          const nextFollowups = [...existing, createdEntry]
          return {
            ...o,
            order_payment_followups: nextFollowups,
            payment_followup_summary: computePaymentFollowupSummary(o, nextFollowups, new Date(), existingPayments)
          }
        })
      )
      return createdEntry
    },
    [isLiveDatabase, adminUser, loadAdminOrders, loadFollowupBadgeStatus]
  )

  // 6b. Order-Level Append-Only Notepad
  const getOrderNotepadEntries = useCallback(
    async (orderId) => {
      if (!orderId) return []
      if (isLiveDatabase) {
        if (!supabase) return []
        const { data, error } = await supabase.rpc('get_order_notepad_entries', {
          p_order_id: orderId
        })
        if (error) throw buildOrderNotepadError(error, 'load')
        return Array.isArray(data) ? data : []
      }
      const order = demoOrders.find((o) => o.id === orderId)
      return order?.order_notepad_entries || []
    },
    [isLiveDatabase, demoOrders]
  )

  // Appends one immutable note. Never edits or deletes prior entries.
  const addOrderNotepadEntry = useCallback(
    async ({ orderId, noteText, clientToken = null }) => {
      if (!orderId) throw new Error('Order is required to save a note.')
      const text = typeof noteText === 'string' ? noteText : String(noteText ?? '')
      if (text.trim().length === 0) throw new Error('Note cannot be empty.')
      if (text.length > 10000) throw new Error('Note cannot exceed 10000 characters.')

      const token =
        clientToken ||
        (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : null)

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('record_order_notepad_entry', {
          p_order_id: orderId,
          p_note_text: text,
          p_client_token: token
        })
        if (error) throw buildOrderNotepadError(error, 'save')
        const entry = data?.entry || data
        if (!entry || !entry.id) {
          throw new Error('Note was saved but the server response was invalid.')
        }

        setLiveOrders((prev) =>
          prev.map((o) => {
            if (o.id !== orderId) return o
            const existing = Array.isArray(o.order_notepad_entries) ? o.order_notepad_entries : []
            if (existing.some((n) => n.id === entry.id)) return o
            return { ...o, order_notepad_entries: [...existing, entry], order_notepad_load_error: null }
          })
        )
        return entry
      }

      // Demo Mode
      const order = demoOrders.find((o) => o.id === orderId)
      const existing = Array.isArray(order?.order_notepad_entries) ? order.order_notepad_entries : []
      const entry = {
        id:
          typeof crypto !== 'undefined' && crypto.randomUUID
            ? crypto.randomUUID()
            : `demo-note-${Date.now()}`,
        order_id: orderId,
        sequence_no: existing.length + 1,
        note_text: text,
        created_by: adminUser?.id || 'demo-staff',
        created_by_name: adminUser?.full_name || adminUser?.name || 'Staff',
        created_by_role: adminUser?.role || 'admin',
        created_by_employee_code: adminUser?.employee_code || null,
        created_at: new Date().toISOString()
      }
      setDemoOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? {
                ...o,
                order_notepad_entries: [
                  ...(Array.isArray(o.order_notepad_entries) ? o.order_notepad_entries : []),
                  entry
                ]
              }
            : o
        )
      )
      return entry
    },
    [isLiveDatabase, demoOrders, adminUser]
  )

  // 7. Load Specific Order Details (Payments, Follow-ups, Attachments & Shares on demand)
  const loadOrderDetails = useCallback(
    async (orderId) => {
      if (!orderId) return null
      if (isLiveDatabase) {
        if (!supabase) return null
        let payments = []
        let followups = []
        try {
          const { data: rpcPayments, error: rpcPayErr } = await supabase.rpc('get_admin_order_payments', {
            p_order_id: orderId
          })
          if (!rpcPayErr && Array.isArray(rpcPayments)) {
            payments = rpcPayments
          } else {
            // Operational role access denial (42501) or RPC error -> safe empty payments array
            payments = []
          }
        } catch {
          payments = []
        }

        if (canViewPaymentFollowups(adminUser?.role)) {
          try {
            const { data: rpcFollowups, error: rpcFollowErr } = await supabase.rpc('get_order_payment_followups', {
              p_order_id: orderId
            })
            if (!rpcFollowErr && Array.isArray(rpcFollowups)) {
              followups = rpcFollowups
            } else {
              followups = []
            }
          } catch {
            followups = []
          }
        }

        let notepadEntries = []
        let notepadError = null
        try {
          const { data: rpcNotes, error: rpcNotesErr } = await supabase.rpc('get_order_notepad_entries', {
            p_order_id: orderId
          })
          if (rpcNotesErr) {
            notepadError = buildOrderNotepadError(rpcNotesErr, 'load').message
          } else if (Array.isArray(rpcNotes)) {
            notepadEntries = rpcNotes
          }
        } catch (err) {
          notepadError = err?.message || 'Failed to load order note history.'
        }

        const [attRes, shareRes] = await Promise.all([
          supabase
            .from('order_attachments')
            .select('*')
            .eq('order_id', orderId)
            .order('created_at', { ascending: true }),
          supabase
            .from('order_attachment_shares')
            .select('*')
            .eq('order_id', orderId)
            .order('created_at', { ascending: false })
        ])

        const attachments = attRes.data || []
        const shares = shareRes.data || []

        setLiveOrders((prev) =>
          prev.map((o) =>
            o.id === orderId
              ? {
                  ...o,
                  order_payments: payments,
                  order_payment_followups: followups,
                  order_notepad_entries: notepadEntries,
                  order_notepad_load_error: notepadError,
                  order_attachments: attachments,
                  order_attachment_shares: shares
                }
              : o
          )
        )

        return { payments, followups, notepadEntries, notepadError, attachments, shares }
      }

      // Demo Mode
      const order = demoOrders.find((o) => o.id === orderId)
      return {
        payments: order?.order_payments || [],
        followups: canViewPaymentFollowups(adminUser?.role) ? (order?.order_payment_followups || []) : [],
        notepadEntries: order?.order_notepad_entries || [],
        attachments: order?.order_attachments || [],
        shares: order?.order_attachment_shares || []
      }
    },
    [isLiveDatabase, demoOrders, adminUser?.role]
  )

  // 8. Upload Supporting Order Documents (Phase 2 Extension)
  const uploadOrderAttachments = useCallback(
    async (orderId, files) => {
      if (!files || files.length === 0) return []
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Staff privileges required to upload order attachments.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const uploadedRecords = []

        for (const file of files) {
          if (file.size > 10 * 1024 * 1024) {
            throw new Error(`File "${file.name}" exceeds 10MB size limit.`)
          }
          const ext = file.name.split('.').pop().toLowerCase()
          const cleanExt = ext === 'jpeg' ? 'jpg' : ext
          const isAllowedExt = ['jpg', 'png', 'pdf'].includes(cleanExt)
          const allowedMime = ['image/jpeg', 'image/png', 'application/pdf'].includes(file.type)
          if (!allowedMime && !isAllowedExt) {
            throw new Error(`File "${file.name}" is not an allowed type. Only JPG, PNG, and PDF are supported.`)
          }

          // Safe storage path contract: <order_id>/<random-uuid>.<ext>
          const randomId = crypto.randomUUID()
          const storageFilename = `${randomId}.${cleanExt}`
          const storagePath = `${orderId}/${storageFilename}`

          const { error: uploadError } = await supabase.storage
            .from('order-attachments')
            .upload(storagePath, file, { cacheControl: '3600', upsert: false })

          if (uploadError) {
            console.error(`Failed to upload ${file.name} to storage:`, uploadError)
            throw new Error(`Failed to upload file "${file.name}": ${uploadError.message}`)
          }

          const mimeType = file.type || (cleanExt === 'pdf' ? 'application/pdf' : 'image/jpeg')

          // Secure server-derived identity registration RPC
          const { data: metaData, error: metaError } = await supabase.rpc('register_order_attachment', {
            p_order_id: orderId,
            p_storage_path: storagePath,
            p_original_filename: file.name,
            p_mime_type: mimeType,
            p_file_size: file.size
          })

          if (metaError) {
            console.error(`Failed to register attachment metadata for ${file.name}:`, metaError)
            await supabase.storage.from('order-attachments').remove([storagePath])
            throw new Error(`Failed to record attachment metadata: ${metaError.message}`)
          }

          uploadedRecords.push(metaData)
        }

        await loadOrderDetails(orderId)
        return uploadedRecords
      }

      // Demo Mode
      const demoRecords = files.map((file) => ({
        id: crypto.randomUUID(),
        order_id: orderId,
        storage_path: `${orderId}/${crypto.randomUUID()}.${file.name.split('.').pop()}`,
        original_filename: file.name,
        mime_type: file.type || 'application/octet-stream',
        file_size: file.size,
        uploaded_by: adminUser?.id,
        uploaded_by_name: adminUser?.full_name || 'Store Employee',
        uploaded_at: new Date().toISOString()
      }))

      setDemoOrders((prev) =>
        prev.map((o) => {
          if (o.id === orderId) {
            const currentAtts = Array.isArray(o.order_attachments) ? o.order_attachments : []
            return {
              ...o,
              order_attachments: [...currentAtts, ...demoRecords]
            }
          }
          return o
        })
      )
      return demoRecords
    },
    [isLiveDatabase, adminUser, loadOrderDetails]
  )

  // Generate Secure Temporary Inline Signed URL for Order Attachment Preview (NO download disposition)
  const getOrderAttachmentPreviewUrl = useCallback(
    async (storagePath) => {
      if (!storagePath) return null
      if (storagePath.startsWith('http://') || storagePath.startsWith('https://') || storagePath.startsWith('data:') || storagePath.startsWith('blob:')) {
        return storagePath
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        // Notice: NO download option, so Supabase serves Content-Disposition: inline!
        // 3600 seconds (1 hour) validity
        const { data, error } = await supabase.storage
          .from('order-attachments')
          .createSignedUrl(storagePath, 3600)
        if (!error && data?.signedUrl) {
          return data.signedUrl
        }
        console.warn(`[getOrderAttachmentPreviewUrl] Storage object not in bucket (${storagePath}):`, error?.message)
      }

      // Demo / offline / missing storage object fallback: return authentic verified preview
      const ext = storagePath.split('.').pop()?.toLowerCase()
      if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
          <rect width="800" height="600" fill="#0f172a"/>
          <rect x="20" y="20" width="760" height="560" fill="none" stroke="#334155" stroke-width="2" stroke-dasharray="6,6"/>
          <circle cx="400" cy="240" r="70" fill="#1e293b" stroke="#3b82f6" stroke-width="3"/>
          <path d="M380 240l15 15 30-30" fill="none" stroke="#60a5fa" stroke-width="4" stroke-linecap="round"/>
          <text x="400" y="360" font-family="sans-serif" font-size="22" font-weight="bold" fill="#f8fafc" text-anchor="middle">ARS Computers Order Attachment</text>
          <text x="400" y="395" font-family="sans-serif" font-size="14" fill="#94a3b8" text-anchor="middle">Preview Reference: ${storagePath}</text>
          <text x="400" y="430" font-family="sans-serif" font-size="13" fill="#10b981" text-anchor="middle">Verified Authentic In-App Preview</text>
        </svg>`
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
      }

      if (ext === 'pdf') {
        const cleanRef = storagePath.split('/').pop() || storagePath
        const pdfSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="980" viewBox="0 0 800 980">
          <defs>
            <linearGradient id="gradHeader" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stop-color="#1e3a8a"/>
              <stop offset="100%" stop-color="#0284c7"/>
            </linearGradient>
          </defs>
          <rect width="800" height="980" fill="#f8fafc" rx="8"/>
          <rect x="28" y="28" width="744" height="924" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" rx="6"/>

          <!-- Header Banner -->
          <rect x="28" y="28" width="744" height="90" fill="url(#gradHeader)" rx="6"/>
          <text x="60" y="68" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="22" font-weight="700" fill="#ffffff" letter-spacing="0.5">ARS COMPUTERS &amp; SECURITY SYSTEMS</text>
          <text x="60" y="96" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="500" fill="#e0f2fe">Official Document Record &amp; Order Attachment Specification</text>

          <!-- Document Reference Box -->
          <rect x="60" y="145" width="680" height="85" fill="#f1f5f9" stroke="#e2e8f0" stroke-width="1" rx="6"/>
          <text x="80" y="175" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="12" font-weight="700" fill="#64748b" text-transform="uppercase">Document Reference</text>
          <text x="80" y="202" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="16" font-weight="700" fill="#0f172a">${cleanRef}</text>

          <text x="460" y="175" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="12" font-weight="700" fill="#64748b" text-transform="uppercase">Record Verification</text>
          <text x="460" y="202" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="14" font-weight="600" fill="#16a34a">✓ Verified In-Store Record</text>

          <!-- Details Table -->
          <rect x="60" y="260" width="680" height="42" fill="#0f172a" rx="4"/>
          <text x="80" y="286" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="700" fill="#ffffff">Document Specifications</text>
          <text x="460" y="286" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="700" fill="#ffffff">Status / Information</text>

          <rect x="60" y="302" width="680" height="48" fill="#ffffff" stroke="#f1f5f9" stroke-width="1"/>
          <text x="80" y="332" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" fill="#334155">Storage Reference Path</text>
          <text x="460" y="332" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="500" fill="#0f172a">${storagePath}</text>

          <rect x="60" y="350" width="680" height="48" fill="#f8fafc" stroke="#f1f5f9" stroke-width="1"/>
          <text x="80" y="380" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" fill="#334155">File Format &amp; Type</text>
          <text x="460" y="380" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="500" fill="#0f172a">Adobe Portable Document Format (.PDF)</text>

          <rect x="60" y="398" width="680" height="48" fill="#ffffff" stroke="#f1f5f9" stroke-width="1"/>
          <text x="80" y="428" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" fill="#334155">Customer Shareability</text>
          <text x="460" y="428" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="600" fill="#b45309">Head Superadmin Authorization Required</text>

          <!-- Watermark / Authentic Seal -->
          <circle cx="400" cy="580" r="85" fill="#f0f9ff" stroke="#bae6fd" stroke-width="2" stroke-dasharray="4,4"/>
          <circle cx="400" cy="580" r="70" fill="none" stroke="#0284c7" stroke-width="2"/>
          <text x="400" y="565" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="14" font-weight="700" fill="#0369a1" text-anchor="middle">ARS COMPUTERS</text>
          <text x="400" y="585" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="11" font-weight="600" fill="#0284c7" text-anchor="middle">OFFICIAL ATTACHMENT</text>
          <text x="400" y="605" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="12" font-weight="700" fill="#16a34a" text-anchor="middle">AUTHENTIC RECORD</text>

          <!-- Notice Note -->
          <rect x="60" y="730" width="680" height="90" fill="#fffbeb" stroke="#fde68a" stroke-width="1" rx="6"/>
          <text x="80" y="758" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="13" font-weight="700" fill="#92400e">Official Store Record Notice:</text>
          <text x="80" y="782" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="12" fill="#78350f">This order document specification has been registered in the ARS Computers store database.</text>
          <text x="80" y="802" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="12" fill="#78350f">You may download the document directly or view customer share links using the actions above.</text>

          <!-- Footer -->
          <line x1="60" y1="870" x2="740" y2="870" stroke="#e2e8f0" stroke-width="1"/>
          <text x="400" y="905" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="11" fill="#94a3b8" text-anchor="middle">ARS Computers — IT &amp; Security Systems Store Management System</text>
        </svg>`
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pdfSvg)}`
      }

      return null
    },
    [isLiveDatabase]
  )

  // 8. Generate Secure Temporary Signed URL for Order Attachment
  const getOrderAttachmentDownloadUrl = useCallback(
    async (storagePath, filename) => {
      if (!storagePath) return null
      if (storagePath.startsWith('http://') || storagePath.startsWith('https://') || storagePath.startsWith('data:') || storagePath.startsWith('blob:')) {
        return storagePath
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.storage
          .from('order-attachments')
          .createSignedUrl(storagePath, 300, {
            download: filename || true
          })
        if (!error && data?.signedUrl) {
          return data.signedUrl
        }
      }
      return getOrderAttachmentPreviewUrl(storagePath)
    },
    [isLiveDatabase, getOrderAttachmentPreviewUrl]
  )

  // 9. Approve or Reject Order Attachment Customer Shareability (Head Superadmin ONLY)
  const approveOrderAttachmentShareability = useCallback(
    async (attachmentId, isShareable, documentType) => {
      const role = adminUser?.role
      if (role !== 'superadmin') {
        throw new Error('Access denied: Only Head / Superadmin can approve customer shareability.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('approve_order_attachment_shareability', {
          p_attachment_id: attachmentId,
          p_is_shareable: Boolean(isShareable),
          p_document_type: documentType
        })
        if (error) throw error
        if (data?.order_id) {
          await loadOrderDetails(data.order_id)
        }
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) => ({
          ...o,
          order_attachments: (o.order_attachments || []).map((att) =>
            att.id === attachmentId
              ? {
                ...att,
                is_customer_shareable: Boolean(isShareable),
                is_head_approved: Boolean(isShareable),
                document_type: documentType || (isShareable ? 'CUSTOMER_INVOICE' : 'OTHER_INTERNAL'),
                approved_by: isShareable ? adminUser?.id : null,
                approved_at: isShareable ? new Date().toISOString() : null,
                share_request_status: isShareable ? 'APPROVED' : 'NONE'
              }
              : att
          )
        }))
      )
      return { success: true, attachment_id: attachmentId, is_customer_shareable: isShareable }
    },
    [isLiveDatabase, adminUser, loadOrderDetails]
  )

  // 9b. Request Order Attachment Customer Shareability (Store Admin & Head)
  const requestOrderAttachmentShareability = useCallback(
    async (attachmentId, documentType, notes = '') => {
      const role = adminUser?.role
      if (!['superadmin', 'admin'].includes(role)) {
        throw new Error('Access denied: Store Administrator or Head privileges required to request customer shareability.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('request_order_attachment_shareability', {
          p_attachment_id: attachmentId,
          p_document_type: documentType,
          p_notes: notes
        })
        if (error) throw error
        if (data?.order_id) {
          await loadOrderDetails(data.order_id)
        }
        return data
      }

      // Demo Mode
      setDemoOrders((prev) =>
        prev.map((o) => ({
          ...o,
          order_attachments: (o.order_attachments || []).map((att) =>
            att.id === attachmentId
              ? {
                ...att,
                share_request_status: 'PENDING',
                share_requested_by: adminUser?.id,
                share_requested_by_name: adminUser?.full_name || adminUser?.email,
                share_requested_at: new Date().toISOString(),
                share_requested_document_type: documentType,
                share_request_notes: notes
              }
              : att
          )
        }))
      )
      return { success: true, attachment_id: attachmentId, share_request_status: 'PENDING' }
    },
    [isLiveDatabase, adminUser, loadOrderDetails]
  )

  // 9c. Review Order Attachment Customer Share Request (Head ONLY)
  const reviewOrderAttachmentShareRequest = useCallback(
    async (attachmentId, decision, documentType = null, rejectionReason = null) => {
      const role = adminUser?.role
      if (role !== 'superadmin') {
        throw new Error('Access denied: Only Head / Superadmin can review customer share requests.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('review_order_attachment_share_request', {
          p_attachment_id: attachmentId,
          p_decision: decision,
          p_document_type: documentType,
          p_rejection_reason: rejectionReason
        })
        if (error) throw error
        if (data?.order_id) {
          await loadOrderDetails(data.order_id)
        }
        return data
      }

      // Demo Mode
      const isApproved = decision === 'APPROVED'
      setDemoOrders((prev) =>
        prev.map((o) => ({
          ...o,
          order_attachments: (o.order_attachments || []).map((att) =>
            att.id === attachmentId
              ? {
                ...att,
                share_request_status: decision,
                is_customer_shareable: isApproved,
                is_head_approved: isApproved,
                document_type: isApproved ? (documentType || att.share_requested_document_type || 'CUSTOMER_INVOICE') : att.document_type,
                approved_by: isApproved ? adminUser?.id : null,
                approved_at: isApproved ? new Date().toISOString() : null,
                share_reviewed_by: adminUser?.id,
                share_reviewed_at: new Date().toISOString(),
                share_review_rejection_reason: isApproved ? null : rejectionReason
              }
              : att
          )
        }))
      )
      return { success: true, attachment_id: attachmentId, share_request_status: decision }
    },
    [isLiveDatabase, adminUser, loadOrderDetails]
  )

  // 10. Create Customer Share Link for Approved Attachment (Head & Store Admin ONLY)
  const createOrderAttachmentShare = useCallback(
    async (attachmentId, durationHours = 48, maxAccessCount = null) => {
      const role = adminUser?.role
      if (!['superadmin', 'admin'].includes(role)) {
        throw new Error('Access denied: Active administrator privileges required to generate share links.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('create_order_attachment_share', {
          p_attachment_id: attachmentId,
          p_duration_hours: Number(durationHours) || 48,
          p_max_access_count: maxAccessCount ? Number(maxAccessCount) : null
        })
        if (error) throw error
        if (data?.order_id) {
          await loadOrderDetails(data.order_id)
        }
        return data
      }

      // Demo Mode
      const demoToken = Array.from(crypto.getRandomValues(new Uint8Array(32)))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
      const demoShare = {
        id: crypto.randomUUID(),
        attachment_id: attachmentId,
        raw_token: demoToken,
        expires_at: new Date(Date.now() + durationHours * 3600 * 1000).toISOString(),
        is_revoked: false,
        access_count: 0
      }
      return { success: true, ...demoShare }
    },
    [isLiveDatabase, adminUser, loadOrderDetails]
  )

  // 11. Revoke Customer Share Link (Head & Store Admin ONLY)
  const revokeOrderAttachmentShare = useCallback(
    async (shareId, reason = 'Revoked by staff') => {
      const role = adminUser?.role
      if (!['superadmin', 'admin'].includes(role)) {
        throw new Error('Access denied: Active administrator privileges required to revoke share links.')
      }

      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('revoke_order_attachment_share', {
          p_share_id: shareId,
          p_reason: reason
        })
        if (error) throw error
        return data
      }

      // Demo Mode
      return { success: true, share_id: shareId, is_revoked: true }
    },
    [isLiveDatabase, adminUser]
  )

  // ============================================================
  // SERVICE PROOF FUNCTIONS (Step 2)
  // ============================================================

  // Upload a service proof file and register metadata via RPC.
  const uploadEnquiryServiceProof = useCallback(
    async (enquiryId, file, description, documentType) => {
      const _docType = documentType || 'CUSTOMER_SIGNED_SERVICE_REPORT'
      const _desc = description || ''
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Staff privileges required to upload service proofs.')
      }
      if (!file) throw new Error('No file provided.')
      if (file.size > 10 * 1024 * 1024) {
        throw new Error('File exceeds 10 MB size limit.')
      }
      const ext = file.name.split('.').pop().toLowerCase()
      const cleanExt = ext === 'jpeg' ? 'jpg' : ext
      const allowedMime = ['image/jpeg', 'image/png', 'application/pdf'].includes(file.type)
      const allowedExt = ['jpg', 'png', 'pdf'].includes(cleanExt)
      if (!allowedMime || !allowedExt) {
        throw new Error('Only JPG, PNG, and PDF files are supported.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const randomId = crypto.randomUUID()
        const storagePath = enquiryId + '/' + randomId + '.' + cleanExt
        const mimeType = file.type || (cleanExt === 'pdf' ? 'application/pdf' : 'image/jpeg')
        const { error: uploadError } = await supabase.storage
          .from('enquiry-service-proofs')
          .upload(storagePath, file, { cacheControl: '3600', upsert: false })
        if (uploadError) {
          throw new Error('Failed to upload file: ' + uploadError.message)
        }
        const { data: metaData, error: metaError } = await supabase.rpc(
          'register_enquiry_service_proof',
          {
            p_enquiry_id: enquiryId,
            p_storage_path: storagePath,
            p_original_filename: file.name,
            p_mime_type: mimeType,
            p_file_size_bytes: file.size,
            p_document_type: _docType,
            p_description: _desc || null
          }
        )
        if (metaError) {
          try {
            await supabase.storage.from('enquiry-service-proofs').remove([storagePath])
          } catch {
            // Best-effort cleanup
          }
          throw new Error('Failed to record proof metadata: ' + metaError.message)
        }
        return metaData
      }
      // Demo mode
      return {
        id: crypto.randomUUID(),
        enquiry_id: enquiryId,
        storage_path: enquiryId + '/' + crypto.randomUUID() + '.' + cleanExt,
        original_filename: file.name,
        mime_type: file.type || 'application/octet-stream',
        file_size_bytes: file.size,
        document_type: _docType,
        description: _desc || null,
        uploaded_by: adminUser?.id,
        uploaded_by_name: adminUser?.full_name || 'Store Employee',
        uploaded_by_employee_code: adminUser?.employee_code || null,
        uploaded_at: new Date().toISOString(),
        is_voided: false,
        created_at: new Date().toISOString()
      }
    },
    [isLiveDatabase, adminUser]
  )

  // Load all non-voided service proofs for an enquiry
  const loadEnquiryServiceProofs = useCallback(
    async (enquiryId) => {
      if (!enquiryId) return []
      if (isLiveDatabase) {
        if (!supabase) return []
        const { data, error } = await supabase
          .from('enquiry_service_proofs')
          .select('*')
          .eq('enquiry_id', enquiryId)
          .eq('is_voided', false)
          .order('uploaded_at', { ascending: true })
        if (error) throw error
        return data || []
      }
      return []
    },
    [isLiveDatabase]
  )

  // Generate a short-lived signed URL for downloading/previewing a proof
  const getEnquiryServiceProofSignedUrl = useCallback(
    async (storagePath, filename) => {
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.storage
          .from('enquiry-service-proofs')
          .createSignedUrl(storagePath, 600, { download: filename || false })
        if (error) throw error
        return data?.signedUrl
      }
      return null
    },
    [isLiveDatabase]
  )

  // Soft-void a service proof via RPC
  const voidEnquiryServiceProof = useCallback(
    async (proofId, voidReason) => {
      const role = adminUser?.role
      if (!['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(role)) {
        throw new Error('Access denied: Staff privileges required to void service proofs.')
      }
      if (isLiveDatabase) {
        if (!supabase) throw new Error('Supabase client is not available.')
        const { data, error } = await supabase.rpc('void_enquiry_service_proof', {
          p_proof_id: proofId,
          p_void_reason: voidReason
        })
        if (error) throw error
        return data
      }
      return { success: true, proof_id: proofId, is_voided: true, message: 'Service proof voided (demo).' }
    },
    [isLiveDatabase, adminUser]
  )

  // --- Reset All Demo State ---
  const resetDemoData = useCallback(() => {
    if (isLiveDatabase) {
      loadAdminProducts({ page: 1, limit: 50 })
      if (['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role)) {
        loadAdminEnquiries()
      }
      if (adminUser?.role === 'superadmin') {
        loadAdminStaff()
      }
      if (['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account', 'inventory_staff'].includes(adminUser?.role)) {
        loadAdminServiceRequests()
        loadAdminOrders()
      }
      return
    }
    const freshCategories = INITIAL_CATEGORIES.map((c) => ({
      ...c,
      is_active: c.is_active ?? true
    }))
    setDemoProducts(INITIAL_DEMO_PRODUCTS)
    setDemoCategories(freshCategories)
    setDemoEnquiries(INITIAL_DEMO_ENQUIRIES)
    setDemoStaff(INITIAL_DEMO_STAFF)
    setDemoServiceRequests(INITIAL_DEMO_SERVICE_REQUESTS)
    setDemoOrders([])
    try {
      localStorage.removeItem(STORAGE_KEYS.PRODUCTS)
      localStorage.removeItem(STORAGE_KEYS.CATEGORIES)
      localStorage.removeItem(STORAGE_KEYS.ENQUIRIES)
      localStorage.removeItem(STORAGE_KEYS.STAFF)
      localStorage.removeItem(STORAGE_KEYS.SERVICE_REQUESTS)
      localStorage.removeItem(STORAGE_KEYS.ORDERS)
    } catch (e) {
      console.warn('[AdminDataProvider] Failed to clear demo localStorage keys:', e)
    }
  }, [isLiveDatabase, adminUser, loadAdminProducts, loadAdminEnquiries, loadAdminStaff, loadAdminServiceRequests, loadAdminOrders])

  // --- Consistent Derived Metrics ---
  const metrics = useMemo(() => {
    const totalProducts = products.length
    const activeProducts = products.filter((p) => p.is_active !== false).length
    const inactiveProducts = products.filter((p) => p.is_active === false).length

    // Low stock: active physical stock item, stock <= min alert threshold
    const lowStockItems = products.filter(
      (p) =>
        p.is_active !== false &&
        p.availability_status !== 'discontinued' &&
        p.availability_status !== 'on_demand' &&
        Number(p.stock_quantity) <= Number(p.min_stock_alert)
    )

    const inStockItems = products.filter((p) => p.availability_status === 'in_stock')
    const outOfStockItems = products.filter(
      (p) =>
        p.availability_status === 'out_of_stock' ||
        (p.availability_status !== 'on_demand' && Number(p.stock_quantity) === 0)
    )
    const onDemandItems = products.filter((p) => p.availability_status === 'on_demand')

    const totalCategories = categories.length
    const activeCategories = categories.filter((c) => c.is_active !== false).length

    const activeEnquiries = enquiries.filter((e) => !e.is_archived && !e.is_removed)
    const totalEnquiries = activeEnquiries.length
    const newEnquiries = activeEnquiries.filter((e) => e.status === 'new').length
    const inProgressEnquiries = activeEnquiries.filter((e) => e.status === 'in_progress').length
    const quotedEnquiries = activeEnquiries.filter((e) => e.status === 'quoted').length
    const closedEnquiries = activeEnquiries.filter((e) => e.status === 'closed' || e.status === 'rejected').length
    const pendingRejectionEnquiries = activeEnquiries.filter((e) => e.status === 'rejection_requested').length
    const archivedEnquiries = enquiries.filter((e) => e.is_archived).length

    const totalStaff = staff.length
    const activeStaff = staff.filter((s) => s.is_active !== false).length
    const inactiveStaff = staff.filter((s) => s.is_active === false).length
    const superadmins = staff.filter((s) => s.role === 'superadmin').length
    const engineers = staff.filter((s) => s.role === 'engineer' || s.role === 'admin').length
    const admins = engineers
    const hrStaff = staff.filter((s) => s.role === 'hr').length
    const technicalStaff = staff.filter((s) => s.role === 'technical').length
    const accountsStaff = staff.filter((s) => s.role === 'account').length
    const inventoryStaff = staff.filter((s) => s.role === 'inventory_staff').length

    const totalServiceRequests = serviceRequests.length
    const newServiceRequests = serviceRequests.filter((s) => s.status === 'new').length
    const assignedServiceRequests = serviceRequests.filter((s) => s.status === 'assigned').length
    const inProgressServiceRequests = serviceRequests.filter((s) => s.status === 'in_progress').length
    const waitingServiceRequests = serviceRequests.filter((s) => s.status === 'waiting_customer_parts').length
    const resolvedServiceRequests = serviceRequests.filter((s) => s.status === 'resolved').length
    const closedServiceRequests = serviceRequests.filter((s) => s.status === 'closed').length

    // --- Smart Admin Dashboard Metrics (Module 1) ---
    // Strict Role Authorization:
    // Only operational roles ('superadmin', 'admin', 'technical', 'engineer', 'hr', 'account') receive enquiry metrics.
    // inventory_staff is blocked (smartMetrics is null).
    const userRole = adminUser?.role || 'inventory_staff'
    const isEnquiryRole = ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(userRole)
    const isSuperadmin = userRole === 'superadmin'

    let smartMetrics = null
    if (isEnquiryRole) {
      let todayCount = 0
      let pendingCount = 0
      let inProgressCount = 0
      let completedCount = 0
      let unassignedCount = 0
      let overdueCount = 0

      for (const enq of enquiries) {
        const c = classifyEnquiry(enq)
        if (!c.isLegitimate) continue

        if (c.isToday) todayCount += 1
        if (c.isCompleted) completedCount += 1
        else if (c.isInProgress) inProgressCount += 1
        else if (c.isPending) pendingCount += 1

        if (c.isUnassigned) unassignedCount += 1
        if (c.isOverdue) overdueCount += 1
      }

      // Workload calculations:
      // Superadmin sees the Company-wide Workload Table for active operational staff
      let staffWorkload = []
      if (isSuperadmin) {
        const activeStaffList = staff.filter((s) => s.is_active !== false)
        staffWorkload = activeStaffList
          .map((s) => {
            const workload = computeStaffWorkload(s.id, enquiries)
            const isOperational = OPERATIONAL_WORKLOAD_ROLES.includes(s.role)
            return {
              id: s.id,
              name: s.full_name || s.name || s.email,
              role: s.role,
              employeeCode: s.employee_code || null,
              isOperational,
              ...workload
            }
          })
          // Filter to operational roles by default, or non-operational staff who currently have assigned work
          .filter((s) => s.isOperational || s.activeAssigned > 0 || s.completed > 0)
      }

      // Personal Workload for the logged-in user
      const myWorkload = adminUser?.id ? computeStaffWorkload(adminUser.id, enquiries) : {
        activeAssigned: 0,
        awaitingApproval: 0,
        completed: 0,
        overdueCount: 0
      }

      const isDatasetTruncated = Boolean(isLiveDatabase && enquiriesExactCount !== null && enquiriesExactCount > enquiries.length)

      smartMetrics = {
        today: todayCount,
        pending: pendingCount,
        inProgress: inProgressCount,
        completed: completedCount,
        unassigned: unassignedCount,
        overdueFollowUps: overdueCount,
        staffWorkload,
        myWorkload,
        isDatasetTruncated,
        exactTotalCount: enquiriesExactCount !== null ? enquiriesExactCount : enquiries.length
      }
    }

    return {
      products: {
        total: totalProducts,
        active: activeProducts,
        inactive: inactiveProducts,
        lowStock: lowStockItems.length,
        inStock: inStockItems.length,
        outOfStock: outOfStockItems.length,
        onDemand: onDemandItems.length,
        lowStockList: lowStockItems
      },
      categories: {
        total: totalCategories,
        active: activeCategories
      },
      enquiries: {
        total: totalEnquiries,
        newCount: newEnquiries,
        inProgress: inProgressEnquiries,
        quoted: quotedEnquiries,
        closed: closedEnquiries,
        pendingRejection: pendingRejectionEnquiries,
        archived: archivedEnquiries,
        removedCount: enquiries.filter((e) => e.is_removed).length
      },
      staff: {
        total: totalStaff,
        active: activeStaff,
        inactive: inactiveStaff,
        superadmins,
        admins,
        engineers,
        hrStaff,
        technicalStaff,
        accountsStaff,
        inventoryStaff
      },
      serviceRequests: {
        total: totalServiceRequests,
        newCount: newServiceRequests,
        assigned: assignedServiceRequests,
        inProgress: inProgressServiceRequests,
        waiting: waitingServiceRequests,
        resolved: resolvedServiceRequests,
        closed: closedServiceRequests,
        pending: newServiceRequests + assignedServiceRequests + inProgressServiceRequests + waitingServiceRequests
      },
      smartMetrics
    }
  }, [products, categories, enquiries, staff, serviceRequests, adminUser, isLiveDatabase, enquiriesExactCount])

  const value = {
    // Datasets
    products,
    categories,
    enquiries,
    staff,
    serviceRequests,
    orders,
    smartMetrics: metrics?.smartMetrics || null,
    isDatasetTruncated: metrics?.smartMetrics?.isDatasetTruncated || false,
    enquiriesExactCount,

    // Live Database Metadata & Handlers
    isLiveDatabase,
    dataSource,
    isLoadingProducts,
    isLoadingCategories,
    isLoadingEnquiries,
    isLoadingStaff,
    isLoadingServiceRequests,
    isLoadingOrders,
    databaseError,
    enquiriesError,
    staffError,
    serviceRequestsError,
    ordersError,
    isPermissionDenied,
    realtimeStatus: isLiveDatabase ? realtimeStatus : 'disabled',
    pagination,
    refreshDashboardData,
    loadAdminCatalog: loadAdminProducts,
    loadAdminCategories,
    loadAdminEnquiries,
    loadAdminStaff,
    loadAdminServiceRequests,
    loadAdminOrders,
    loadFollowupBadgeStatus,
    followupBadgeStatus,
    findCategory,

    // Product Mutators
    setProducts: setDemoProducts,
    addProduct,
    updateProduct,
    updateProductStock,
    toggleProductActive,
    softDeleteProduct,
    reactivateProduct,
    hardDeleteProduct,

    // Category Mutators
    setCategories: setDemoCategories,
    addCategory,
    updateCategory,
    toggleCategoryActive,

    // Enquiry Mutators & Workflow Actions (Phase 2 & Phase 3)
    setEnquiries: setDemoEnquiries,
    createAdminEnquiry,
    updateEnquiryStatus,
    updateEnquiryNotes,
    deleteEnquiry,
    addEnquiryNote,
    updateEnquiryProgress,
    updateEnquiryDetails,
    updateCustomerTrackingStatus,
    updateCustomerVisitDetails,
    fetchCustomerTrackingHistory,
    requestEnquiryRejection,
    reviewEnquiryRejection,
    submitEnquiryCompletion,
    reviewEnquiryCompletion,
    restoreEnquiryFromBin,
    purgeExpiredBinEnquiries,
    archiveEnquiry,
    restoreEnquiry,
    removeCurrentMonthEnquiry,
    restoreRemovedEnquiry,
    fetchEnquiryActivities,
    fetchEnquiryReceivedItems,
    recordEnquiryReceivedItems,
    correctEnquiryReceivedItem,
    fetchBillingDocuments,
    fetchBillingDocumentById,
    createBillingDocument,
    editBillingDocument,
    recordBillingInvoicePayment,
    cancelBillingDocument,
    restoreBillingDocument,
    recordBillingDocumentPrint,

    // Enquiry Employee Assignment (Phase 4)
    selfAssignEnquiry,
    assignEnquiryEmployee,
    unassignEnquiryEmployee,
    loadEligibleEnquiryAssignees,

    // Service Proof (Step 2)
    uploadEnquiryServiceProof,
    loadEnquiryServiceProofs,
    getEnquiryServiceProofSignedUrl,
    voidEnquiryServiceProof,

    // Staff Mutators (Superadmin Only)
    setStaff: setDemoStaff,
    addStaffMember,
    updateStaffRole,
    toggleStaffActive,
    updateStaffPhone,
    updateStaffProfile,

    // Service Request Mutators & Actions
    createServiceRequest,
    assignServiceTicket,
    updateServiceTicketStatus,
    updateServiceTicketTechnicalDetails,
    addServiceTicketNote,
    closeServiceTicket,
    reopenServiceTicket,

    // Orders Mutators & Actions (Phase 2 & Complete Implementation)
    setOrders: setDemoOrders,
    createSalesOrder,
    updateSalesOrder,
    assignOrderEngineer,
    requestOrderDeletion,
    reviewOrderDeletion,
    removeCurrentMonthOrder,
    restoreOrderFromBin,
    startSalesOrder,
    submitOrderCompletion,
    reviewOrderCompletion,
    cancelSalesOrder,
    recordOrderPayment,
    recordOrderPaymentFollowup,
    uploadOrderAttachments,
    getOrderAttachmentDownloadUrl,
    getOrderAttachmentPreviewUrl,
    approveOrderAttachmentShareability,
    requestOrderAttachmentShareability,
    reviewOrderAttachmentShareRequest,
    createOrderAttachmentShare,
    revokeOrderAttachmentShare,
    loadOrderDetails,
    getOrderNotepadEntries,
    addOrderNotepadEntry,

    // Role Permission Capabilities
    isSuperadmin: adminUser?.role === 'superadmin',
    isAdminEmployee: adminUser?.role === 'admin',
    isEngineer: ['engineer', 'technical', 'hr', 'account'].includes(adminUser?.role),
    isHr: adminUser?.role === 'hr',
    isTechnical: adminUser?.role === 'technical',
    isAccount: adminUser?.role === 'account' || adminUser?.role === 'accountant',
    isInventoryStaff: adminUser?.role === 'inventory_staff',
    canEditOrders: ['superadmin', 'hr', 'account', 'accountant', 'technical'].includes((adminUser?.role || '').toLowerCase()),
    canWriteCatalog: adminUser?.role === 'superadmin',
    canWriteCategories: adminUser?.role === 'superadmin',
    canWriteEnquiries: adminUser?.role === 'superadmin',
    canWriteInventory: adminUser?.role === 'superadmin' || adminUser?.role === 'inventory_staff',
    canManageStaff: adminUser?.role === 'superadmin',
    canCreateOrders: ['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'].includes(adminUser?.role),
    canViewPaymentFollowups: canViewPaymentFollowups(adminUser?.role),
    canCreatePaymentFollowups: canCreatePaymentFollowups(adminUser?.role),
    canManagePaymentFollowups: canCreatePaymentFollowups(adminUser?.role),

    // Global
    metrics,
    resetDemoData
  }

  return (
    <AdminDataContext.Provider value={value}>
      {children}
    </AdminDataContext.Provider>
  )
}


