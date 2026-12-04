import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  PAYMENT_FOLLOWUP_ALLOWED_ROLES,
  PAYMENT_FOLLOWUP_VIEW_ROLES,
  PAYMENT_FOLLOWUP_CREATE_ROLES,
  FOLLOWUP_RESOLUTION_OUTCOMES,
  canViewPaymentFollowups,
  canCreatePaymentFollowups,
  canAccessPaymentFollowups,
  getIstDateString,
  getIstDaysDifference,
  formatIstCalendarDate,
  getFollowupListPillInfo,
  calculateOutstandingBalance,
  evaluateFollowupPromises,
  computePaymentFollowupSummary,
  computeFollowupAggregateBadge
} from '../src/utils/paymentFollowupHelper.js'

const projectRoot = path.resolve('.')
const migrationPath = path.join(
  projectRoot,
  'supabase',
  'migrations',
  '20261204000001_order_payment_followups.sql'
)
const resolutionMigrationPath = path.join(
  projectRoot,
  'supabase',
  'migrations',
  '20261204000002_order_payment_followup_resolution.sql'
)
const ordersPagePath = path.join(projectRoot, 'src', 'pages', 'admin', 'AdminOrdersPage.jsx')
const dataProviderPath = path.join(projectRoot, 'src', 'context', 'AdminDataProvider.jsx')
const adminLayoutPath = path.join(projectRoot, 'src', 'components', 'admin', 'AdminLayout.jsx')
const dashboardPagePath = path.join(projectRoot, 'src', 'pages', 'admin', 'AdminDashboardPage.jsx')

const migrationSql = fs.readFileSync(migrationPath, 'utf8')
const resolutionMigrationSql = fs.readFileSync(resolutionMigrationPath, 'utf8')
const ordersPageSrc = fs.readFileSync(ordersPagePath, 'utf8')
const dataProviderSrc = fs.readFileSync(dataProviderPath, 'utf8')
const adminLayoutSrc = fs.readFileSync(adminLayoutPath, 'utf8')
const dashboardPageSrc = fs.readFileSync(dashboardPagePath, 'utf8')

// Helper simulating concurrency-safe transactional RPC execution + 7-role RBAC + promise windows
function createFollowupSimulator() {
  const ALLOWED_ROLES = new Set(['superadmin', 'admin', 'hr', 'account'])

  const orders = new Map()
  const followups = []
  const payments = []
  const activities = []
  const auditLogs = []
  const rowLocks = new Map()

  function seedOrder(order) {
    orders.set(order.id, { ...order })
  }

  function seedPayment(payment) {
    payments.push({ ...payment })
    const o = orders.get(payment.order_id)
    if (o) {
      o.paid_amount = Number(((Number(o.paid_amount) || 0) + Number(payment.amount_received)).toFixed(2))
      o.payment_status = o.paid_amount >= o.total_amount ? 'paid' : o.paid_amount > 0 ? 'partial' : 'pending'
    }
  }

  function isOrderVisibleToRole(order, actorId, actorRole) {
    if (actorRole === 'inventory_staff') {
      return !order.is_in_bin && !order.is_removed && order.status !== 'cancelled'
    }
    if (actorRole === 'engineer') {
      return (
        !order.is_in_bin &&
        !order.is_removed &&
        (order.assigned_engineer_id === actorId ||
          order.created_by === actorId ||
          (!order.assigned_engineer_id && ['new', 'processing'].includes(order.status)))
      )
    }
    if (['technical', 'hr', 'account'].includes(actorRole)) {
      return !order.is_in_bin && !order.is_removed
    }
    return true // superadmin, admin
  }

  async function acquireRowLock(orderId, fn) {
    const prev = rowLocks.get(orderId) || Promise.resolve()
    let release
    const next = new Promise((r) => {
      release = r
    })
    rowLocks.set(orderId, prev.then(() => next))
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async function recordOrderPaymentFollowup({
    actorId,
    actorRole,
    actorName = 'Staff User',
    actorCode = 'EMP-01',
    orderId,
    entryKind = 'followup_call',
    promisedAmount = null,
    promisedDate = null,
    nextFollowupDate = null,
    customerResponse = null,
    callNotes = '',
    resolutionOutcome = 'pending',
    createdAt = null
  }) {
    if (!actorId) throw new Error('insufficient_privilege: Authentication required')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!ALLOWED_ROLES.has(normalizedRole)) {
      throw new Error('42501: Access denied to payment follow-up actions')
    }

    const effectiveOutcome =
      entryKind === 'followup_completed' ? 'completed' : resolutionOutcome || 'pending'
    if (!['pending', 'next_followup_scheduled', 'reason_recorded', 'completed'].includes(effectiveOutcome)) {
      throw new Error('check_violation: invalid resolution_outcome')
    }

    return acquireRowLock(orderId, async () => {
      const order = orders.get(orderId)
      if (!order) throw new Error('no_data_found: Sales order not found')
      if (order.status === 'cancelled') throw new Error('check_violation: cancelled order')
      if (order.is_in_bin || order.is_removed) throw new Error('check_violation: binned/removed order')

      const refDate = createdAt ? new Date(createdAt) : new Date()
      const refIstToday = getIstDateString(refDate)
      const remaining = calculateOutstandingBalance(order)
      const existing = followups.filter((f) => f.order_id === orderId)
      const orderPays = payments.filter((p) => p.order_id === orderId)
      const prevSummary = computePaymentFollowupSummary(order, existing, refDate, orderPays)

      if (remaining <= 0) {
        const lastPaymentAt = orderPays.reduce((maxMs, p) => {
          const ms = new Date(p.received_at || p.created_at || 0).getTime()
          return ms > maxMs ? ms : maxMs
        }, 0)
        const latestRow = existing.length > 0 ? existing[existing.length - 1] : null
        const hasOpenPostPayment = Boolean(
          latestRow &&
            latestRow.resolution_outcome !== 'completed' &&
            latestRow.entry_kind !== 'followup_completed' &&
            ((lastPaymentAt > 0 && new Date(latestRow.created_at || 0).getTime() > lastPaymentAt) ||
              (lastPaymentAt === 0 && existing.some((f) => f.entry_kind === 'dispute_or_hold')))
        )
        if (
          (!hasOpenPostPayment && entryKind !== 'dispute_or_hold') ||
          promisedDate ||
          (promisedAmount !== null && promisedAmount !== undefined) ||
          ['initial_promise', 'promise_extension'].includes(entryKind)
        ) {
          throw new Error('check_violation: no unpaid balance')
        }
      }

      const cleanNotes = String(callNotes || '').trim()
      if (effectiveOutcome === 'completed') {
        if (cleanNotes.length < 5) throw new Error('check_violation: completion notes too short')
      } else if (cleanNotes.length < 3) {
        throw new Error('check_violation: notes too short')
      }

      if (effectiveOutcome === 'next_followup_scheduled' && (!nextFollowupDate || nextFollowupDate <= refIstToday)) {
        throw new Error('check_violation: future next_followup_date required')
      }

      const cleanResponse = customerResponse ? String(customerResponse).trim() : ''
      if (effectiveOutcome === 'reason_recorded' && cleanResponse.length < 3) {
        throw new Error('check_violation: customer_response required for reason_recorded')
      }

      if (promisedAmount !== null && promisedAmount !== undefined) {
        const amt = Number(promisedAmount.toFixed(2))
        if (amt <= 0 || amt > remaining) throw new Error('check_violation: invalid promised amount')
        if (!promisedDate) throw new Error('check_violation: promised_date required with amount')
      }

      if (['initial_promise', 'promise_extension'].includes(entryKind) && !promisedDate) {
        throw new Error('check_violation: promised_date required')
      }

      const prevPromises = existing.filter((f) => Boolean(f.promised_date))
      const latestPrev = prevPromises.length > 0 ? prevPromises[prevPromises.length - 1] : null

      const isExtension = Boolean(
        promisedDate && (entryKind === 'promise_extension' || (latestPrev && !prevSummary.is_latest_promise_fulfilled))
      )
      const normalizedKind =
        isExtension && entryKind === 'initial_promise'
          ? 'promise_extension'
          : effectiveOutcome === 'completed' && !promisedDate && ['initial_promise', 'followup_call'].includes(entryKind)
            ? 'followup_completed'
            : entryKind

      await new Promise((r) => setTimeout(r, 5))

      const sequenceNo =
        followups.filter((f) => f.order_id === orderId).reduce((m, f) => Math.max(m, f.sequence_no), 0) + 1

      const entry = {
        id: `fu-${orderId}-${sequenceNo}`,
        order_id: orderId,
        sequence_no: sequenceNo,
        entry_kind: normalizedKind,
        resolution_outcome: effectiveOutcome,
        promised_amount: promisedAmount != null ? Number(promisedAmount.toFixed(2)) : null,
        promised_date: promisedDate || null,
        next_followup_date: nextFollowupDate || null,
        previous_promised_amount: isExtension ? latestPrev?.promised_amount ?? null : null,
        previous_promised_date: isExtension ? latestPrev?.promised_date ?? null : null,
        is_extension: isExtension,
        balance_at_entry: remaining,
        customer_response: cleanResponse || null,
        call_notes: cleanNotes,
        created_by: actorId,
        created_by_name: actorName,
        created_by_role: normalizedRole,
        created_by_employee_code: actorCode,
        created_at: createdAt || new Date().toISOString()
      }

      followups.push(entry)
      activities.push({
        order_id: orderId,
        activity_type:
          effectiveOutcome === 'completed'
            ? 'ORDER_PAYMENT_FOLLOWUP_COMPLETED'
            : isExtension
              ? 'ORDER_PAYMENT_PROMISE_EXTENDED'
              : ['next_followup_scheduled', 'reason_recorded'].includes(effectiveOutcome)
                ? 'ORDER_PAYMENT_FOLLOWUP_RESOLVED'
                : 'ORDER_PAYMENT_FOLLOWUP_LOGGED',
        actor_id: actorId,
        actor_role: normalizedRole,
        metadata: {
          followup_id: entry.id,
          entry_kind: normalizedKind,
          resolution_outcome: effectiveOutcome
        }
      })
      auditLogs.push({
        entity_type: 'orders',
        entity_id: orderId,
        action: 'INSERT',
        actor_id: actorId,
        actor_role: normalizedRole,
        old_values: { previous_promised_date: entry.previous_promised_date },
        new_values: { followup_id: entry.id, sequence_no: sequenceNo, resolution_outcome: effectiveOutcome }
      })

      return entry
    })
  }

  function getOrdersFollowupBadgeStatus({ actorId, actorRole, referenceNow = new Date() }) {
    if (!actorId) throw new Error('insufficient_privilege')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!ALLOWED_ROLES.has(normalizedRole)) {
      throw new Error('42501: Access denied to payment follow-up badge status')
    }
    const orderViews = getAdminOrders({ actorId, actorRole, referenceNow })
    return computeFollowupAggregateBadge(orderViews, referenceNow)
  }

  function getFollowups({ actorId, actorRole, orderId, referenceNow = new Date() }) {
    if (!actorId) throw new Error('insufficient_privilege')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!ALLOWED_ROLES.has(normalizedRole)) {
      throw new Error('42501: Access denied to payment follow-up history')
    }
    const order = orders.get(orderId)
    if (!order) throw new Error('no_data_found')
    if (['hr', 'account'].includes(normalizedRole) && (order.is_in_bin || order.is_removed)) {
      throw new Error('42501: Order outside operational visibility scope')
    }

    const raw = followups.filter((f) => f.order_id === orderId)
    const orderPays = payments.filter((p) => p.order_id === orderId)
    return evaluateFollowupPromises(order, raw, orderPays, referenceNow)
  }

  function getAdminOrders({ actorId, actorRole, referenceNow = new Date() }) {
    if (!actorId) throw new Error('insufficient_privilege')
    const normalizedRole = String(actorRole || '').toLowerCase()

    const result = []
    for (const order of orders.values()) {
      if (!isOrderVisibleToRole(order, actorId, normalizedRole)) continue
      const orderFollowups = followups.filter((f) => f.order_id === order.id)
      const orderPays = payments.filter((p) => p.order_id === order.id)
      const summary = ALLOWED_ROLES.has(normalizedRole)
        ? computePaymentFollowupSummary(order, orderFollowups, referenceNow, orderPays)
        : null
      result.push({
        ...order,
        contact_info: normalizedRole === 'hr' ? '[REDACTED: HR Privacy Policy]' : order.contact_info,
        total_amount: normalizedRole === 'inventory_staff' ? null : order.total_amount,
        paid_amount: normalizedRole === 'inventory_staff' ? null : order.paid_amount,
        payment_status: normalizedRole === 'inventory_staff' ? null : order.payment_status,
        payment_followup_summary: summary
      })
    }
    return result
  }

  return {
    orders,
    followups,
    payments,
    activities,
    auditLogs,
    seedOrder,
    seedPayment,
    recordOrderPaymentFollowup,
    getFollowups,
    getAdminOrders,
    getOrdersFollowupBadgeStatus
  }
}

test('Suite 1: Migration SQL Schema, 4/3 Role Scope, Window Math & Financial Safeguards', async (t) => {
  await t.test('1.1: Dedicated append-only table with RESTRICT foreign keys and zero direct table access', () => {
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.order_payment_followups/i)
    assert.match(migrationSql, /order_id UUID NOT NULL REFERENCES public\.orders\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /created_by UUID NOT NULL REFERENCES public\.admin_users\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /BEFORE UPDATE OR DELETE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /BEFORE TRUNCATE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /REVOKE ALL ON TABLE public\.order_payment_followups FROM PUBLIC, anon, authenticated/i)
  })

  await t.test('1.2: record_order_payment_followup & get_order_payment_followups restrict strictly to superadmin, admin, hr, account', () => {
    assert.match(migrationSql, /v_actor_role NOT IN \('superadmin', 'admin', 'hr', 'account'\)/i)
    assert.match(migrationSql, /v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\)/i)
    assert.match(migrationSql, /WHEN v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\) THEN NULL/i)
    assert.match(migrationSql, /SELECT \*\s+INTO v_order\s+FROM public\.orders\s+WHERE id = p_order_id\s+FOR UPDATE/i)
    assert.match(migrationSql, /clock_timestamp\(\)/i)
    assert.doesNotMatch(migrationSql, /'accountant'/i, 'Canonical role account used in DB')
  })

  await t.test('1.3: get_admin_orders preserves HR PII redaction & inventory_staff NULL masking', () => {
    assert.match(migrationSql, /'\[REDACTED: HR Privacy Policy\]'/)
    assert.match(migrationSql, /WHEN v_role = 'inventory_staff' THEN NULL/)
    assert.match(migrationSql, /WHEN v_role IN \('superadmin', 'admin', 'account'\) THEN oi\.cost_price_snapshot/)
  })

  await t.test('1.4: Uses Asia/Kolkata timezone and preserves existing actual-payment RPCs untouched', () => {
    assert.match(migrationSql, /AT TIME ZONE 'Asia\/Kolkata'/i)
    assert.doesNotMatch(migrationSql, /UPDATE\s+public\.orders\b/i)
    assert.doesNotMatch(migrationSql, /INSERT\s+INTO\s+public\.order_payments\b/i)
    assert.doesNotMatch(migrationSql, /CREATE OR REPLACE FUNCTION public\.record_order_payment\b/i)
    assert.doesNotMatch(migrationSql, /CREATE OR REPLACE FUNCTION public\.get_admin_order_payments\b/i)
  })
})

test('Suite 2: Exact 7-Role RBAC Verification (Allowed vs Denied)', async (t) => {
  const allowedRoles = ['superadmin', 'admin', 'hr', 'account']
  const deniedRoles = ['technical', 'engineer', 'inventory_staff']

  await t.test('2.1: UI helpers enforce canonical superadmin/admin/hr/account role list only', () => {
    assert.deepEqual(PAYMENT_FOLLOWUP_ALLOWED_ROLES, allowedRoles)
    assert.deepEqual(PAYMENT_FOLLOWUP_VIEW_ROLES, allowedRoles)
    assert.deepEqual(PAYMENT_FOLLOWUP_CREATE_ROLES, allowedRoles)

    for (const role of allowedRoles) {
      assert.equal(canViewPaymentFollowups(role), true, `${role} must view follow-ups`)
      assert.equal(canCreatePaymentFollowups(role), true, `${role} must create/extend follow-ups`)
      assert.equal(canAccessPaymentFollowups(role), true)
    }
    for (const role of deniedRoles) {
      assert.equal(canViewPaymentFollowups(role), false, `${role} must have NO follow-up view access`)
      assert.equal(canCreatePaymentFollowups(role), false, `${role} must have NO follow-up create access`)
      assert.equal(canAccessPaymentFollowups(role), false)
    }
    assert.equal(canViewPaymentFollowups('accountant'), false, 'Use canonical account role')
    assert.equal(canViewPaymentFollowups(null), false)
  })

  const sim = createFollowupSimulator()
  sim.seedOrder({
    id: 'ord-eng-assigned',
    order_number: 'ARS-ORD-02001',
    contact_info: '9876543210',
    status: 'completed',
    total_amount: 25000,
    paid_amount: 10000,
    assigned_engineer_id: 'u-engineer',
    created_by: 'u-admin',
    is_in_bin: false,
    is_removed: false
  })

  await t.test('2.2: Authorized roles (superadmin, admin, hr, account) can view & schedule/extend follow-ups including on completed unpaid orders', async () => {
    for (const role of allowedRoles) {
      const entry = await sim.recordOrderPaymentFollowup({
        actorId: `u-${role}`,
        actorRole: role,
        actorName: `Staff (${role})`,
        orderId: 'ord-eng-assigned',
        entryKind: role === 'superadmin' ? 'initial_promise' : 'followup_call',
        promisedAmount: role === 'superadmin' ? 5000 : null,
        promisedDate: role === 'superadmin' ? '2026-12-03' : null,
        nextFollowupDate: '2026-12-05',
        callNotes: `Follow-up scheduled by ${role}`,
        createdAt: '2026-12-01T10:00:00.000Z'
      })
      assert.equal(entry.created_by_role, role)
      assert.equal(entry.balance_at_entry, 15000)
    }

    const nowDec5 = new Date('2026-12-05T06:00:00.000Z')
    for (const role of allowedRoles) {
      const history = sim.getFollowups({ actorId: `u-${role}`, actorRole: role, orderId: 'ord-eng-assigned', referenceNow: nowDec5 })
      assert.equal(history.length, 4)
      const [ord] = sim.getAdminOrders({ actorId: `u-${role}`, actorRole: role, referenceNow: nowDec5 })
      assert.ok(ord.payment_followup_summary !== null)
      assert.equal(ord.payment_followup_summary.is_promise_overdue, true)
      assert.equal(ord.payment_followup_summary.is_followup_due_today, true)
      if (role === 'hr') {
        assert.equal(ord.contact_info, '[REDACTED: HR Privacy Policy]')
      }
    }
  })

  await t.test('2.3: Denied roles (technical, engineer, inventory_staff) receive NULL summary and are blocked from follow-up RPCs', async () => {
    for (const role of deniedRoles) {
      await assert.rejects(
        () =>
          sim.recordOrderPaymentFollowup({
            actorId: `u-${role}`,
            actorRole: role,
            orderId: 'ord-eng-assigned',
            callNotes: `Blocked write attempt by ${role}`
          }),
        /42501/
      )
      assert.throws(
        () => sim.getFollowups({ actorId: `u-${role}`, actorRole: role, orderId: 'ord-eng-assigned' }),
        /42501/
      )
      const orders = sim.getAdminOrders({ actorId: `u-${role}`, actorRole: role })
      for (const ord of orders) {
        assert.equal(ord.payment_followup_summary, null, `${role} must receive NULL payment_followup_summary`)
      }
    }
  })
})

test('Suite 3: Promise-Status Correctness, Relative Due Pills & IST Midnight Checks', async (t) => {
  await t.test('3.1: Partial installment paid on time clears overdue while overall order balance remains unpaid', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({
      id: 'ord-partial-installment',
      status: 'completed',
      total_amount: 30000,
      paid_amount: 0,
      is_in_bin: false,
      is_removed: false
    })

    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-partial-installment',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-03',
      nextFollowupDate: '2026-12-03',
      callNotes: 'Agreed Rs 10,000 first installment by Dec 3',
      createdAt: '2026-12-01T10:00:00.000Z'
    })

    sim.seedPayment({
      id: 'pay-1',
      order_id: 'ord-partial-installment',
      amount_received: 10000,
      received_at: '2026-12-02T14:00:00.000Z'
    })

    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
    const [orderView] = sim.getAdminOrders({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    assert.equal(orderView.payment_followup_summary.outstanding_balance, 20000)
    assert.equal(orderView.payment_followup_summary.is_latest_promise_fulfilled, true)
    assert.equal(orderView.payment_followup_summary.is_promise_overdue, false)
    assert.equal(orderView.payment_followup_summary.is_followup_due_today, false)

    const hist = sim.getFollowups({ actorId: 'u-admin', actorRole: 'admin', orderId: 'ord-partial-installment', referenceNow: nowDec4 })
    assert.equal(hist[0].promise_status, 'fulfilled')
    assert.equal(hist[0].promise_paid_amount, 10000)

    const nextInst = await sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-partial-installment',
      entryKind: 'initial_promise',
      promisedAmount: 20000,
      promisedDate: '2026-12-10',
      nextFollowupDate: '2026-12-10',
      callNotes: 'Scheduled second installment for Dec 10',
      createdAt: '2026-12-04T08:00:00.000Z'
    })
    assert.equal(nextInst.is_extension, false)
    assert.equal(nextInst.entry_kind, 'initial_promise')
  })

  await t.test('3.2: Partial payment smaller than promised installment keeps overdue/remaining amount active', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({ id: 'ord-short-pay', status: 'processing', total_amount: 30000, paid_amount: 0, is_in_bin: false, is_removed: false })

    await sim.recordOrderPaymentFollowup({
      actorId: 'u-admin',
      actorRole: 'admin',
      orderId: 'ord-short-pay',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-03',
      nextFollowupDate: '2026-12-03',
      callNotes: 'Promised Rs 10,000 by Dec 3',
      createdAt: '2026-12-01T10:00:00.000Z'
    })

    sim.seedPayment({ id: 'pay-short', order_id: 'ord-short-pay', amount_received: 4000, received_at: '2026-12-02T12:00:00.000Z' })

    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
    const [orderView] = sim.getAdminOrders({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec4 })
    assert.equal(orderView.payment_followup_summary.is_latest_promise_fulfilled, false)
    assert.equal(orderView.payment_followup_summary.latest_promise_paid_amount, 4000)
    assert.equal(orderView.payment_followup_summary.latest_promise_remaining_amount, 6000)
    assert.equal(orderView.payment_followup_summary.is_promise_overdue, true)
  })

  await t.test('3.3: Historical missed/extended promise NEVER turns fulfilled when order is eventually paid in full', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({ id: 'ord-eventually-paid', status: 'completed', total_amount: 10000, paid_amount: 0, is_in_bin: false, is_removed: false })

    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-eventually-paid',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-03',
      nextFollowupDate: '2026-12-03',
      callNotes: 'Initial promise for Dec 3',
      createdAt: '2026-12-01T10:00:00.000Z'
    })

    await sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-eventually-paid',
      entryKind: 'promise_extension',
      promisedAmount: 10000,
      promisedDate: '2026-12-08',
      nextFollowupDate: '2026-12-08',
      callNotes: 'Customer requested extension until Dec 8',
      createdAt: '2026-12-05T10:00:00.000Z'
    })

    sim.seedPayment({ id: 'pay-final', order_id: 'ord-eventually-paid', amount_received: 10000, received_at: '2026-12-07T15:00:00.000Z' })

    const nowDec7 = new Date('2026-12-07T16:00:00.000Z')
    const [orderView] = sim.getAdminOrders({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec7 })
    assert.equal(orderView.payment_followup_summary.outstanding_balance, 0)
    assert.equal(orderView.payment_followup_summary.is_promise_overdue, false)
    assert.equal(orderView.payment_followup_summary.is_followup_due_today, false)

    const hist = sim.getFollowups({ actorId: 'u-admin', actorRole: 'admin', orderId: 'ord-eventually-paid', referenceNow: nowDec7 })
    assert.equal(hist[0].promise_status, 'missed')
    assert.equal(hist[0].promise_paid_amount, 0)
    assert.equal(hist[1].promise_status, 'fulfilled')
    assert.equal(hist[1].promise_paid_amount, 10000)
  })

  await t.test('3.4: Clean Orders list status pills (Overdue Nd ago, Follow-up Today, Due in Nd, Installment Paid)', () => {
    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
    assert.equal(getIstDateString('2026-12-03T18:29:59.000Z'), '2026-12-03')
    assert.equal(getIstDateString('2026-12-03T18:30:01.000Z'), '2026-12-04')
    assert.equal(formatIstCalendarDate('2026-12-04'), '04 Dec 2026')
    assert.equal(getIstDaysDifference('2026-12-08', nowDec4), 4)
    assert.equal(getIstDaysDifference('2026-12-02', nowDec4), -2)

    const overduePill = getFollowupListPillInfo(
      { is_eligible: true, is_promise_overdue: true, latest_promised_date: '2026-12-02' },
      nowDec4
    )
    assert.equal(overduePill.variant, 'overdue')
    assert.match(overduePill.text, /^Overdue \(2d ago\) • 02 Dec 2026$/)

    const todayPill = getFollowupListPillInfo(
      { is_eligible: true, is_promise_overdue: false, is_followup_due_today: true, latest_promised_date: '2026-12-04' },
      nowDec4
    )
    assert.equal(todayPill.variant, 'due_today')
    assert.match(todayPill.text, /^Follow-up Today • Due 04 Dec 2026$/)

    const upcomingPill = getFollowupListPillInfo(
      {
        is_eligible: true,
        is_promise_overdue: false,
        is_followup_due_today: false,
        is_latest_promise_fulfilled: false,
        latest_promised_date: '2026-12-08'
      },
      nowDec4
    )
    assert.equal(upcomingPill.variant, 'upcoming')
    assert.match(upcomingPill.text, /^Due in 4 days • 08 Dec 2026$/)
  })
})

test('Suite 4: Concurrency Serialization & Validation Guards', async () => {
  const sim = createFollowupSimulator()
  sim.seedOrder({ id: 'ord-conc-1', status: 'completed', total_amount: 20000, paid_amount: 5000, is_in_bin: false, is_removed: false })

  const [e1, e2, e3] = await Promise.all([
    sim.recordOrderPaymentFollowup({
      actorId: 'u-superadmin',
      actorRole: 'superadmin',
      orderId: 'ord-conc-1',
      entryKind: 'initial_promise',
      promisedAmount: 15000,
      promisedDate: '2026-12-06',
      callNotes: 'Superadmin logged promise'
    }),
    sim.recordOrderPaymentFollowup({
      actorId: 'u-admin',
      actorRole: 'admin',
      orderId: 'ord-conc-1',
      entryKind: 'promise_extension',
      promisedAmount: 10000,
      promisedDate: '2026-12-08',
      callNotes: 'Admin scheduled extension'
    }),
    sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-conc-1',
      entryKind: 'followup_call',
      nextFollowupDate: '2026-12-07',
      callNotes: 'HR scheduled callback reminder'
    })
  ])

  const seqs = [e1.sequence_no, e2.sequence_no, e3.sequence_no].sort((a, b) => a - b)
  assert.deepEqual(seqs, [1, 2, 3])
  assert.equal(sim.orders.get('ord-conc-1').paid_amount, 5000, 'paid_amount untouched')
})

test('Suite 5: Frontend UI & Provider Clarity Rules (No Toggle, Open-Order Scheduling, Strict 4 Roles)', async (t) => {
  await t.test('5.1: AdminDataProvider guards follow-up APIs and leaves actual-payment flow untouched', () => {
    assert.match(dataProviderSrc, /if \(!canCreatePaymentFollowups\(adminUser\?\.role\)\)/)
    assert.match(dataProviderSrc, /if \(canViewPaymentFollowups\(adminUser\?\.role\)\)/)
    assert.match(
      dataProviderSrc,
      /const recordOrderPayment = useCallback[\s\S]*\['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'\]\.includes\(role\)/
    )
  })

  await t.test('5.2: AdminOrdersPage provides Follow-up / Due column, Schedule CTA without ON/OFF toggles', () => {
    assert.match(ordersPageSrc, /Follow-up \/ Due/)
    assert.match(ordersPageSrc, /Not Scheduled/)
    assert.match(ordersPageSrc, /Schedule Follow-up \/ Log Promise/)
    assert.match(ordersPageSrc, /Schedule Follow-up \/ Extend Promise/)
    assert.match(ordersPageSrc, /getFollowupListPillInfo/)
    assert.match(ordersPageSrc, /order-followup-due-dot/)
    assert.match(ordersPageSrc, /order-promise-overdue-badge/)
    assert.doesNotMatch(ordersPageSrc, /Enable Follow-up/i, 'Must NOT add an ON/OFF follow-up toggle')
    assert.match(
      ordersPageSrc,
      /const isOrderEditor = \['superadmin', 'hr', 'account', 'accountant', 'technical'\]\.includes\(userRole\)/
    )
  })
})

test('Suite 6: Additive Migration 20261204000002 & Dashboard Red-Dot Static Wiring', async (t) => {
  await t.test('6.1: Migration 20261204000002 preserves 20261204000001 and enforces lifecycle + RBAC SQL', () => {
    assert.match(resolutionMigrationSql, /ADD COLUMN IF NOT EXISTS resolution_outcome TEXT NOT NULL DEFAULT 'pending'/i)
    assert.match(resolutionMigrationSql, /'next_followup_scheduled',\s*'reason_recorded',\s*'completed'/i)
    assert.match(resolutionMigrationSql, /'followup_completed'/i)
    assert.match(resolutionMigrationSql, /CREATE OR REPLACE FUNCTION public\.compute_order_followup_state/i)
    assert.match(resolutionMigrationSql, /CREATE OR REPLACE FUNCTION public\.get_orders_followup_badge_status\(\)/i)
    assert.match(resolutionMigrationSql, /ALTER PUBLICATION supabase_realtime ADD TABLE public\.order_payment_followups/i)
    assert.match(resolutionMigrationSql, /v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\)/i)
    assert.match(resolutionMigrationSql, /AT TIME ZONE 'Asia\/Kolkata'/i)
    assert.doesNotMatch(resolutionMigrationSql, /'accountant'/i)
    assert.doesNotMatch(resolutionMigrationSql, /CREATE OR REPLACE FUNCTION public\.record_order_payment\b/i)
    assert.doesNotMatch(resolutionMigrationSql, /CREATE OR REPLACE FUNCTION public\.get_admin_order_payments\b/i)
  })

  await t.test('6.2: AdminLayout & AdminDashboardPage render single aggregate Orders & Sales red dot strictly for 4 roles', () => {
    assert.match(adminLayoutSrc, /nav-followup-red-dot/)
    assert.match(adminLayoutSrc, /item\.id === 'orders' &&[\s\S]*canViewPaymentFollowups\(userRole\) &&[\s\S]*followupBadgeStatus\?\.has_unresolved_followups/)
    assert.match(dashboardPageSrc, /dashboard-orders-followup-dot/)
    assert.match(dashboardPageSrc, /module\.key === 'orders' &&[\s\S]*canViewPaymentFollowups\(userRole\) &&[\s\S]*followupBadgeStatus\?\.has_unresolved_followups/)
    assert.doesNotMatch(dashboardPageSrc, /Enable Follow-up/i)
  })

  await t.test('6.3: AdminDataProvider & AdminOrdersPage integrate badge RPC, realtime subscription, and resolution outcomes', () => {
    assert.match(dataProviderSrc, /get_orders_followup_badge_status/)
    assert.match(dataProviderSrc, /tableHandlers\.order_payment_followups/)
    assert.match(dataProviderSrc, /p_resolution_outcome: effectiveResolutionOutcome/)
    assert.match(ordersPageSrc, /followup-resolution-outcome/)
    assert.match(ordersPageSrc, /FOLLOWUP_RESOLUTION_OUTCOMES/)
    assert.match(ordersPageSrc, /value="unresolved"/)
  })
})

test('Suite 7: Persistent Dashboard Badge & Explicit Follow-up Resolution Lifecycle', async (t) => {
  await t.test('7.1: Viewing Orders list or Order Details never clears badge; only explicit resolution clears it', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({
      id: 'ord-badge-1',
      status: 'completed',
      total_amount: 15000,
      paid_amount: 5000,
      is_in_bin: false,
      is_removed: false
    })

    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-badge-1',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-04',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
      callNotes: 'Bare promise logged, awaiting follow-up scheduling',
      createdAt: '2026-12-04T04:00:00.000Z'
    })

    // Opening orders list & order details repeatedly leaves badge unresolved
    sim.getAdminOrders({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    sim.getFollowups({ actorId: 'u-admin', actorRole: 'admin', orderId: 'ord-badge-1', referenceNow: nowDec4 })
    const badgeBefore = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec4 })
    assert.equal(badgeBefore.has_unresolved_followups, true)
    assert.equal(badgeBefore.unresolved_count, 1)

    // Schedule next follow-up on future IST date (Dec 8) -> resolves until Dec 8
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-badge-1',
      entryKind: 'promise_extension',
      promisedAmount: 10000,
      promisedDate: '2026-12-08',
      nextFollowupDate: '2026-12-08',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.NEXT_FOLLOWUP_SCHEDULED,
      customerResponse: 'Requested date extension',
      callNotes: 'Spoke with customer, payment confirmed for Dec 8 IST',
      createdAt: '2026-12-04T06:00:00.000Z'
    })

    const badgeScheduled = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    assert.equal(badgeScheduled.has_unresolved_followups, false)
    assert.equal(badgeScheduled.unresolved_count, 0)

    // Prior missed/extended promise preserved permanently in history
    const history = sim.getFollowups({ actorId: 'u-hr', actorRole: 'hr', orderId: 'ord-badge-1', referenceNow: nowDec4 })
    assert.equal(history.length, 2)
    assert.equal(history[0].resolution_outcome, 'pending')
    assert.equal(history[1].resolution_outcome, 'next_followup_scheduled')
    assert.equal(history[1].is_extension, true)

    // When IST calendar reaches Dec 8, red dot returns automatically!
    const nowDec8 = new Date('2026-12-08T05:00:00.000Z')
    const badgeDec8 = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec8 })
    assert.equal(badgeDec8.has_unresolved_followups, true)
    assert.equal(badgeDec8.due_today_count, 1)
  })

  await t.test('7.2: Multi-order persistence: badge stays ON while at least one order remains unresolved', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({ id: 'ord-m1', status: 'processing', total_amount: 10000, paid_amount: 0, is_in_bin: false, is_removed: false })
    sim.seedOrder({ id: 'ord-m2', status: 'completed', total_amount: 20000, paid_amount: 5000, is_in_bin: false, is_removed: false })

    const nowDec4 = new Date('2026-12-04T08:00:00.000Z')
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-admin',
      actorRole: 'admin',
      orderId: 'ord-m1',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-03',
      callNotes: 'Overdue initial promise on order 1',
      createdAt: '2026-12-01T08:00:00.000Z'
    })
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-m2',
      entryKind: 'followup_call',
      callNotes: 'Pending callback on order 2',
      createdAt: '2026-12-04T06:00:00.000Z'
    })

    // Resolve ord-m1 with reason_recorded
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-m1',
      entryKind: 'followup_call',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED,
      customerResponse: 'Customer awaiting GST bill verification from accounts',
      callNotes: 'Customer response recorded and escalated to billing desk',
      createdAt: '2026-12-04T07:00:00.000Z'
    })

    const badgeStillPending = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec4 })
    assert.equal(badgeStillPending.has_unresolved_followups, true)
    assert.equal(badgeStillPending.unresolved_count, 1)

    // Complete ord-m2 explicitly with >=5 char reason -> finally clears Dashboard red dot
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-superadmin',
      actorRole: 'superadmin',
      orderId: 'ord-m2',
      entryKind: 'followup_completed',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED,
      callNotes: 'Customer confirmed NEFT clearing Monday and collection verified complete',
      createdAt: '2026-12-04T07:30:00.000Z'
    })

    const badgeCleared = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec4 })
    assert.equal(badgeCleared.has_unresolved_followups, false)
    assert.equal(badgeCleared.unresolved_count, 0)
  })

  await t.test('7.3: Partial payment keeps follow-up unresolved; post-payment pending follow-up keeps badge until completed', async () => {
    const sim = createFollowupSimulator()
    sim.seedOrder({ id: 'ord-pp', status: 'completed', total_amount: 12000, paid_amount: 0, is_in_bin: false, is_removed: false })

    const nowDec4 = new Date('2026-12-04T09:00:00.000Z')
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-pp',
      entryKind: 'initial_promise',
      promisedAmount: 12000,
      promisedDate: '2026-12-03',
      callNotes: 'Full payment promised Dec 3',
      createdAt: '2026-12-01T08:00:00.000Z'
    })

    // Partial payment received (Rs 4000) -> does NOT clear unresolved follow-up
    sim.seedPayment({ id: 'pay-p1', order_id: 'ord-pp', amount_received: 4000, received_at: '2026-12-04T07:00:00.000Z' })
    const badgePartial = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    assert.equal(badgePartial.has_unresolved_followups, true)

    // Remaining Rs 8000 paid -> normal order paid suppression
    sim.seedPayment({ id: 'pay-p2', order_id: 'ord-pp', amount_received: 8000, received_at: '2026-12-04T08:00:00.000Z' })
    const badgePaid = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    assert.equal(badgePaid.has_unresolved_followups, false)

    // Explicit post-payment dispute logged after full payment keeps badge active until completed
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-pp',
      entryKind: 'dispute_or_hold',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
      callNotes: 'Post-payment GST credit note confirmation pending',
      createdAt: '2026-12-04T08:30:00.000Z'
    })
    const badgePostPay = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-account', actorRole: 'account', referenceNow: nowDec4 })
    assert.equal(badgePostPay.has_unresolved_followups, true)

    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-pp',
      entryKind: 'followup_completed',
      callNotes: 'GST credit note confirmed with customer',
      createdAt: '2026-12-04T08:45:00.000Z'
    })
    const badgePostPayResolved = sim.getOrdersFollowupBadgeStatus({ actorId: 'u-account', actorRole: 'account', referenceNow: nowDec4 })
    assert.equal(badgePostPayResolved.has_unresolved_followups, false)
  })

  await t.test('7.4: Restricted roles denied badge RPC', () => {
    const sim = createFollowupSimulator()
    for (const role of ['technical', 'engineer', 'inventory_staff']) {
      assert.throws(() => sim.getOrdersFollowupBadgeStatus({ actorId: `u-${role}`, actorRole: role }), /42501/)
    }
  })
})

test('Suite 8: HR Role Fulfillment Preservation Without Raw Payment Ledger Access', () => {
  const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
  const hrOrderFromRpc = {
    id: 'ord-hr-fulfilled',
    status: 'completed',
    total_amount: 20000,
    paid_amount: 10000,
    is_in_bin: false,
    is_removed: false,
    // HR cannot query get_admin_order_payments, so client attaches empty array []
    order_payments: [],
    payment_followup_summary: {
      ist_today: '2026-12-04',
      outstanding_balance: 10000,
      followup_count: 1,
      promise_count: 1,
      latest_promised_amount: 10000,
      latest_promised_date: '2026-12-03',
      latest_promise_paid_amount: 10000,
      latest_promise_remaining_amount: 0,
      is_latest_promise_fulfilled: true,
      has_open_unfulfilled_promise: false,
      next_followup_date: '2026-12-03',
      last_followup_at: '2026-12-01T10:00:00.000Z',
      last_resolution_outcome: 'pending',
      is_followup_due_today: false,
      is_promise_overdue: false,
      is_followup_unresolved: true
    }
  }

  const hrFollowupsFromRpc = [
    {
      id: 'fu-hr-1',
      order_id: 'ord-hr-fulfilled',
      sequence_no: 1,
      entry_kind: 'initial_promise',
      resolution_outcome: 'pending',
      promised_amount: 10000,
      promised_date: '2026-12-03',
      next_followup_date: '2026-12-03',
      promise_paid_amount: 10000,
      promise_remaining_amount: 0,
      promise_fulfilled_at: '2026-12-02T14:00:00.000Z',
      promise_status: 'fulfilled',
      created_at: '2026-12-01T10:00:00.000Z'
    }
  ]

  const summary = computePaymentFollowupSummary(hrOrderFromRpc, hrFollowupsFromRpc, nowDec4, [])
  assert.equal(summary.is_latest_promise_fulfilled, true, 'HR must keep fulfilled installment status without order_payments')
  assert.equal(summary.latest_promise_paid_amount, 10000)
  assert.equal(summary.is_followup_due_today, false, 'HR must NOT see stale Follow-up Today alert after installment paid')
  assert.equal(summary.is_promise_overdue, false)
})

test('Suite 9: Production Audit Fixes Verification (Migrations 1 & 2 SQL Invariants)', async (t) => {
  await t.test('9.1: Both migrations preserve all active & legacy order_activities types including ORDER_ENGINEER_UNASSIGNED and ATTACHMENT_UPLOADED', () => {
    const requiredBaseTypes = [
      'ORDER_CREATED',
      'ORDER_PROCESSING_STARTED',
      'ORDER_COMPLETION_SUBMITTED',
      'ORDER_COMPLETION_APPROVED',
      'ORDER_CANCELLED',
      'ORDER_PAYMENT_RECORDED',
      'PAYMENT_RECORDED',
      'ORDER_ATTACHMENT_ADDED',
      'ATTACHMENT_UPLOADED',
      'ATTACHMENT_SHARE_REQUESTED',
      'ATTACHMENT_SHARE_REJECTED',
      'ATTACHMENT_MARKED_CUSTOMER_SHAREABLE',
      'ATTACHMENT_MARKED_INTERNAL',
      'ATTACHMENT_SHARE_CREATED',
      'ATTACHMENT_SHARE_REVOKED',
      'ORDER_EDITED',
      'ORDER_ENGINEER_ASSIGNED',
      'ORDER_ENGINEER_REASSIGNED',
      'ORDER_ENGINEER_UNASSIGNED',
      'ORDER_REMOVED',
      'ORDER_RESTORED',
      'ORDER_DELETION_REQUESTED',
      'ORDER_DELETION_REVIEWED',
      'ORDER_AUDIT_RECONCILIATION',
      'SUPERADMIN_ORDER_CORRECTION',
      'ORDER_UPDATED',
      'ORDER_PAYMENT_FOLLOWUP_LOGGED',
      'ORDER_PAYMENT_PROMISE_EXTENDED'
    ]
    for (const type of requiredBaseTypes) {
      assert.match(migrationSql, new RegExp(`'${type}'::text`), `Migration 1 must keep ${type}`)
      assert.match(resolutionMigrationSql, new RegExp(`'${type}'::text`), `Migration 2 must keep ${type}`)
    }
    assert.match(resolutionMigrationSql, /'ORDER_PAYMENT_FOLLOWUP_RESOLVED'::text/)
    assert.match(resolutionMigrationSql, /'ORDER_PAYMENT_FOLLOWUP_COMPLETED'::text/)
  })

  await t.test('9.2: Migration 1 includes strict v2 downgrade guard preventing 7-arg overload ambiguity and RPC downgrades', () => {
    assert.match(migrationSql, /DO \$mig1_guard\$/)
    assert.match(migrationSql, /column_name = 'resolution_outcome'/)
    assert.match(migrationSql, /p\.proname IN \('get_orders_followup_badge_status', 'compute_order_followup_state'\)/)
    assert.match(
      migrationSql,
      /to_regprocedure\('public\.record_order_payment_followup\(uuid,text,numeric,date,date,text,text,text\)'\)/
    )
    assert.match(
      migrationSql,
      /IF v_has_v2 THEN[\s\S]*DROP FUNCTION IF EXISTS public\.record_order_payment_followup\(UUID, TEXT, NUMERIC, DATE, DATE, TEXT, TEXT\);[\s\S]*RETURN;[\s\S]*END IF;/
    )
    assert.match(migrationSql, /EXECUTE \$mig1_ddl\$[\s\S]*\$mig1_ddl\$;[\s\S]*END \$mig1_guard\$;/)
    // Verify balanced custom dollar delimiters
    assert.equal((migrationSql.match(/\$mig1_guard\$/g) || []).length, 2)
    assert.equal((migrationSql.match(/\$mig1_ddl\$/g) || []).length, 6)
  })

  await t.test('9.3: Migration 2 emits last_resolution_outcome + latest_resolution_outcome + has_post_payment_unresolved, guards NULL dates, preserves entry_kind, and reloads PostgREST', () => {
    assert.match(resolutionMigrationSql, /'last_resolution_outcome',\s*v_lf\.resolution_outcome/)
    assert.match(resolutionMigrationSql, /'latest_resolution_outcome',\s*v_lf\.resolution_outcome/)
    assert.match(resolutionMigrationSql, /'has_post_payment_unresolved',\s*v_has_post_payment_unresolved/)
    assert.match(resolutionMigrationSql, /chk_order_payment_followups_schedule_requires_date/)
    assert.match(resolutionMigrationSql, /v_lf\.next_followup_date IS NULL OR v_lf\.next_followup_date <= p_ist_today/)
    assert.match(
      resolutionMigrationSql,
      /ELSIF v_clean_outcome = 'completed'[\s\S]*v_clean_kind IN \('initial_promise', 'followup_call'\)/
    )
    assert.match(resolutionMigrationSql, /NOTIFY pgrst,\s*'reload schema';/)
  })
})

test('Suite 10: Server/Client JSON Contract, Zero-Payment-Ledger Post-Payment, and Entry Kind Preservation', async (t) => {
  await t.test('10.1: Orders list serverSummary honors server-determined states (future schedule, reason_recorded, completed, post-payment dispute, and HR)', () => {
    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')

    // Case A: Unpaid overdue promise resolved with future follow-up (next_followup_scheduled)
    const futureResolvedOrder = {
      id: 'ord-c-future',
      status: 'completed',
      total_amount: 15000,
      paid_amount: 5000,
      is_in_bin: false,
      is_removed: false,
      payment_followup_summary: {
        ist_today: '2026-12-04',
        outstanding_balance: 10000,
        followup_count: 2,
        latest_promised_amount: 10000,
        latest_promised_date: '2026-12-02',
        is_latest_promise_fulfilled: false,
        next_followup_date: '2026-12-09',
        last_resolution_outcome: 'next_followup_scheduled',
        latest_resolution_outcome: 'next_followup_scheduled',
        has_post_payment_unresolved: false,
        is_followup_unresolved: false,
        is_followup_due_today: false,
        is_promise_overdue: false
      }
    }
    const sFuture = computePaymentFollowupSummary(futureResolvedOrder, null, nowDec4)
    assert.equal(sFuture.is_promise_overdue, false)
    assert.equal(sFuture.is_followup_unresolved, false)
    assert.equal(sFuture.last_resolution_outcome, 'next_followup_scheduled')
    assert.equal(getFollowupListPillInfo(sFuture, nowDec4).variant, 'upcoming')

    // Case B: Unpaid promise resolved with reason_recorded
    const reasonOrder = {
      ...futureResolvedOrder,
      id: 'ord-c-reason',
      payment_followup_summary: {
        ...futureResolvedOrder.payment_followup_summary,
        next_followup_date: null,
        last_resolution_outcome: 'reason_recorded',
        latest_resolution_outcome: 'reason_recorded'
      }
    }
    const sReason = computePaymentFollowupSummary(reasonOrder, null, nowDec4)
    assert.equal(sReason.is_promise_overdue, false)
    assert.equal(sReason.is_followup_unresolved, false)
    assert.equal(sReason.last_resolution_outcome, 'reason_recorded')

    // Case C: Completed follow-up on unpaid order
    const completedOrder = {
      ...futureResolvedOrder,
      id: 'ord-c-comp',
      payment_followup_summary: {
        ...futureResolvedOrder.payment_followup_summary,
        next_followup_date: null,
        last_entry_kind: 'followup_completed',
        last_resolution_outcome: 'completed',
        latest_resolution_outcome: 'completed'
      }
    }
    const sCompleted = computePaymentFollowupSummary(completedOrder, null, nowDec4)
    assert.equal(sCompleted.is_followup_unresolved, false)
    assert.equal(sCompleted.is_promise_overdue, false)
    assert.match(getFollowupListPillInfo(sCompleted, nowDec4).text, /Follow-up Completed/)

    // Case D: Paid order with pending post-payment dispute_or_hold (serverSummary & HR Order Details with payments=[])
    const postPayOrder = {
      id: 'ord-c-paid-dispute',
      status: 'completed',
      total_amount: 15000,
      paid_amount: 15000,
      is_in_bin: false,
      is_removed: false,
      order_payments: [],
      payment_followup_summary: {
        ist_today: '2026-12-04',
        outstanding_balance: 0,
        followup_count: 1,
        next_followup_date: null,
        last_followup_at: '2026-12-04T05:00:00.000Z',
        last_entry_kind: 'dispute_or_hold',
        last_resolution_outcome: 'pending',
        latest_resolution_outcome: 'pending',
        has_post_payment_unresolved: true,
        is_followup_unresolved: true,
        is_followup_due_today: true,
        is_promise_overdue: false
      }
    }
    const sPostList = computePaymentFollowupSummary(postPayOrder, null, nowDec4)
    assert.equal(sPostList.has_post_payment_unresolved, true)
    assert.equal(sPostList.is_followup_unresolved, true)
    assert.equal(computeFollowupAggregateBadge([postPayOrder], nowDec4).has_unresolved_followups, true)

    // Case E: HR viewing Case D Order Details with payments=[]
    const sPostHrDetails = computePaymentFollowupSummary(
      postPayOrder,
      [
        {
          id: 'fu-post-1',
          sequence_no: 1,
          entry_kind: 'dispute_or_hold',
          resolution_outcome: 'pending',
          created_at: '2026-12-04T05:00:00.000Z'
        }
      ],
      nowDec4,
      []
    )
    assert.equal(sPostHrDetails.has_post_payment_unresolved, true)
    assert.equal(sPostHrDetails.is_followup_unresolved, true)
    assert.equal(sPostHrDetails.is_followup_due_today, true)
  })

  await t.test('10.2: Settled zero-payment-ledger order supports multi-step post-payment dispute & preserves dispute_or_hold entry_kind on completion', async () => {
    const sim = createFollowupSimulator()
    const nowDec4 = new Date('2026-12-04T09:00:00.000Z')

    // Ordinary settled order with 0 payment-ledger rows and old call stays resolved
    sim.seedOrder({ id: 'ord-zero-normal', status: 'completed', total_amount: 5000, paid_amount: 0, is_in_bin: false, is_removed: false })
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-admin',
      actorRole: 'admin',
      orderId: 'ord-zero-normal',
      entryKind: 'initial_promise',
      promisedAmount: 5000,
      promisedDate: '2026-12-03',
      callNotes: 'Promise before ledger adjustment',
      createdAt: '2026-12-01T08:00:00.000Z'
    })
    // Set paid_amount = total_amount without order_payments row
    sim.orders.get('ord-zero-normal').paid_amount = 5000
    const [zeroNormalOrder] = sim
      .getAdminOrders({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
      .filter((o) => o.id === 'ord-zero-normal')
    assert.equal(zeroNormalOrder.payment_followup_summary.is_followup_unresolved, false, 'Ordinary settled order with 0 payment rows must NOT be marked unresolved')

    // Zero-payment-ledger settled order with explicit dispute_or_hold
    sim.seedOrder({ id: 'ord-zero-dispute', status: 'completed', total_amount: 0, paid_amount: 0, is_in_bin: false, is_removed: false })
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-zero-dispute',
      entryKind: 'dispute_or_hold',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.PENDING,
      callNotes: 'Invoice tax correction hold on zero-balance warranty replacement order',
      createdAt: '2026-12-04T05:00:00.000Z'
    })

    // Step 2: Schedule future date on post-payment thread with reason_recorded -> clears until scheduled date
    await sim.recordOrderPaymentFollowup({
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-zero-dispute',
      entryKind: 'followup_call',
      nextFollowupDate: '2026-12-10',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.REASON_RECORDED,
      customerResponse: 'Awaiting GST portal credit confirmation on Dec 10',
      callNotes: 'Scheduled Dec 10 check for GST portal sync',
      createdAt: '2026-12-04T06:00:00.000Z'
    })
    assert.equal(sim.getOrdersFollowupBadgeStatus({ actorId: 'u-account', actorRole: 'account', referenceNow: nowDec4 }).has_unresolved_followups, false)

    // On Dec 10 IST, post-payment reason_recorded due date activates red dot
    const nowDec10 = new Date('2026-12-10T06:00:00.000Z')
    assert.equal(sim.getOrdersFollowupBadgeStatus({ actorId: 'u-account', actorRole: 'account', referenceNow: nowDec10 }).has_unresolved_followups, true)

    // Complete directly on dispute_or_hold -> retains entry_kind = 'dispute_or_hold' AND resolution_outcome = 'completed'
    const completedDispute = await sim.recordOrderPaymentFollowup({
      actorId: 'u-superadmin',
      actorRole: 'superadmin',
      orderId: 'ord-zero-dispute',
      entryKind: 'dispute_or_hold',
      resolutionOutcome: FOLLOWUP_RESOLUTION_OUTCOMES.COMPLETED,
      callNotes: 'GST invoice hold cleared and verified complete',
      createdAt: '2026-12-10T07:00:00.000Z'
    })
    assert.equal(completedDispute.entry_kind, 'dispute_or_hold')
    assert.equal(completedDispute.resolution_outcome, 'completed')
    const act = sim.activities[sim.activities.length - 1]
    assert.equal(act.activity_type, 'ORDER_PAYMENT_FOLLOWUP_COMPLETED')
    assert.equal(act.metadata.entry_kind, 'dispute_or_hold')
    assert.equal(act.metadata.resolution_outcome, 'completed')
  })
})
