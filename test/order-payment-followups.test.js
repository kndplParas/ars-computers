import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  PAYMENT_FOLLOWUP_VIEW_ROLES,
  PAYMENT_FOLLOWUP_CREATE_ROLES,
  canViewPaymentFollowups,
  canCreatePaymentFollowups,
  getIstDateString,
  formatIstCalendarDate,
  calculateOutstandingBalance,
  evaluateFollowupPromises,
  computePaymentFollowupSummary
} from '../src/utils/paymentFollowupHelper.js'

const projectRoot = path.resolve('.')
const migrationPath = path.join(
  projectRoot,
  'supabase',
  'migrations',
  '20261204000001_order_payment_followups.sql'
)
const ordersPagePath = path.join(projectRoot, 'src', 'pages', 'admin', 'AdminOrdersPage.jsx')
const dataProviderPath = path.join(projectRoot, 'src', 'context', 'AdminDataProvider.jsx')

const migrationSql = fs.readFileSync(migrationPath, 'utf8')
const ordersPageSrc = fs.readFileSync(ordersPagePath, 'utf8')
const dataProviderSrc = fs.readFileSync(dataProviderPath, 'utf8')

// Helper simulating concurrency-safe transactional RPC execution + 7-role RBAC + promise windows
function createFollowupSimulator() {
  const VIEW_ROLES = new Set([
    'superadmin',
    'admin',
    'hr',
    'account',
    'technical',
    'engineer',
    'inventory_staff'
  ])
  const CREATE_ROLES = new Set(['superadmin', 'hr', 'account'])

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
    createdAt = null
  }) {
    if (!actorId) throw new Error('insufficient_privilege: Authentication required')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!CREATE_ROLES.has(normalizedRole)) {
      throw new Error('42501: Access denied to create payment follow-ups or extensions')
    }

    return acquireRowLock(orderId, async () => {
      const order = orders.get(orderId)
      if (!order) throw new Error('no_data_found: Sales order not found')
      if (order.status === 'cancelled') throw new Error('check_violation: cancelled order')
      if (order.is_in_bin || order.is_removed) throw new Error('check_violation: binned/removed order')

      const remaining = calculateOutstandingBalance(order)
      if (remaining <= 0) throw new Error('check_violation: no unpaid balance')

      const cleanNotes = String(callNotes || '').trim()
      if (cleanNotes.length < 3) throw new Error('check_violation: notes too short')

      if (promisedAmount !== null && promisedAmount !== undefined) {
        const amt = Number(promisedAmount.toFixed(2))
        if (amt <= 0 || amt > remaining) throw new Error('check_violation: invalid promised amount')
        if (!promisedDate) throw new Error('check_violation: promised_date required with amount')
      }

      if (['initial_promise', 'promise_extension'].includes(entryKind) && !promisedDate) {
        throw new Error('check_violation: promised_date required')
      }

      const existing = followups.filter((f) => f.order_id === orderId)
      const orderPays = payments.filter((p) => p.order_id === orderId)
      const prevSummary = computePaymentFollowupSummary(order, existing, new Date(), orderPays)
      const prevPromises = existing.filter((f) => Boolean(f.promised_date))
      const latestPrev = prevPromises.length > 0 ? prevPromises[prevPromises.length - 1] : null

      const isExtension = Boolean(
        promisedDate && (entryKind === 'promise_extension' || (latestPrev && !prevSummary.is_latest_promise_fulfilled))
      )
      const normalizedKind = isExtension && entryKind === 'initial_promise' ? 'promise_extension' : entryKind

      await new Promise((r) => setTimeout(r, 5))

      const sequenceNo =
        followups.filter((f) => f.order_id === orderId).reduce((m, f) => Math.max(m, f.sequence_no), 0) + 1

      const entry = {
        id: `fu-${orderId}-${sequenceNo}`,
        order_id: orderId,
        sequence_no: sequenceNo,
        entry_kind: normalizedKind,
        promised_amount: promisedAmount != null ? Number(promisedAmount.toFixed(2)) : null,
        promised_date: promisedDate || null,
        next_followup_date: nextFollowupDate || null,
        previous_promised_amount: isExtension ? latestPrev?.promised_amount ?? null : null,
        previous_promised_date: isExtension ? latestPrev?.promised_date ?? null : null,
        is_extension: isExtension,
        balance_at_entry: remaining,
        customer_response: customerResponse ? String(customerResponse).trim() : null,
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
        activity_type: isExtension ? 'ORDER_PAYMENT_PROMISE_EXTENDED' : 'ORDER_PAYMENT_FOLLOWUP_LOGGED',
        actor_id: actorId,
        actor_role: normalizedRole
      })
      auditLogs.push({
        entity_type: 'orders',
        entity_id: orderId,
        action: 'INSERT',
        actor_id: actorId,
        actor_role: normalizedRole,
        old_values: { previous_promised_date: entry.previous_promised_date },
        new_values: { followup_id: entry.id, sequence_no: sequenceNo }
      })

      return entry
    })
  }

  function getFollowups({ actorId, actorRole, orderId, referenceNow = new Date() }) {
    if (!actorId) throw new Error('insufficient_privilege')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!VIEW_ROLES.has(normalizedRole)) {
      throw new Error('42501: Access denied')
    }
    const order = orders.get(orderId)
    if (!order) throw new Error('no_data_found')
    if (!isOrderVisibleToRole(order, actorId, normalizedRole)) {
      throw new Error('42501: Order outside role visibility scope')
    }

    const raw = followups.filter((f) => f.order_id === orderId)
    const orderPays = payments.filter((p) => p.order_id === orderId)
    const evaluated = evaluateFollowupPromises(order, raw, orderPays, referenceNow)

    return evaluated.map((entry) => ({
      ...entry,
      balance_at_entry: normalizedRole === 'inventory_staff' ? null : entry.balance_at_entry
    }))
  }

  function getAdminOrders({ actorId, actorRole, referenceNow = new Date() }) {
    if (!actorId) throw new Error('insufficient_privilege')
    const normalizedRole = String(actorRole || '').toLowerCase()
    if (!VIEW_ROLES.has(normalizedRole)) throw new Error('42501: Access denied')

    const result = []
    for (const order of orders.values()) {
      if (!isOrderVisibleToRole(order, actorId, normalizedRole)) continue
      const orderFollowups = followups.filter((f) => f.order_id === order.id)
      const orderPays = payments.filter((p) => p.order_id === order.id)
      const summary = computePaymentFollowupSummary(order, orderFollowups, referenceNow, orderPays)
      result.push({
        ...order,
        contact_info: normalizedRole === 'hr' ? '[REDACTED: HR Privacy Policy]' : order.contact_info,
        total_amount: normalizedRole === 'inventory_staff' ? null : order.total_amount,
        paid_amount: normalizedRole === 'inventory_staff' ? null : order.paid_amount,
        payment_status: normalizedRole === 'inventory_staff' ? null : order.payment_status,
        payment_followup_summary: {
          ...summary,
          outstanding_balance: normalizedRole === 'inventory_staff' ? null : summary.outstanding_balance
        }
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
    getAdminOrders
  }
}

test('Suite 1: Migration SQL Schema, Corrected 7-Role RBAC, Window Math & Safeguards', async (t) => {
  await t.test('1.1: Dedicated append-only table with RESTRICT foreign keys and zero direct table access', () => {
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.order_payment_followups/i)
    assert.match(migrationSql, /order_id UUID NOT NULL REFERENCES public\.orders\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /created_by UUID NOT NULL REFERENCES public\.admin_users\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /BEFORE UPDATE OR DELETE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /BEFORE TRUNCATE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /REVOKE ALL ON TABLE public\.order_payment_followups FROM PUBLIC, anon, authenticated/i)
  })

  await t.test('1.2: record_order_payment_followup restricts writes strictly to superadmin, hr, account', () => {
    assert.match(migrationSql, /v_actor_role NOT IN \('superadmin', 'hr', 'account'\)/i)
    assert.match(migrationSql, /SELECT \*\s+INTO v_order\s+FROM public\.orders\s+WHERE id = p_order_id\s+FOR UPDATE/i)
    assert.match(migrationSql, /clock_timestamp\(\)/i)
    assert.doesNotMatch(migrationSql, /'accountant'/i, 'Canonical role account used in DB')
  })

  await t.test('1.3: get_order_payment_followups & get_admin_orders permit all 7 active staff roles with row scoping and masking', () => {
    assert.match(
      migrationSql,
      /v_role NOT IN \('superadmin', 'admin', 'hr', 'account', 'technical', 'engineer', 'inventory_staff'\)/i
    )
    assert.match(migrationSql, /CASE\s+WHEN v_role = 'inventory_staff' THEN NULL\s+ELSE f\.balance_at_entry/i)
    assert.match(
      migrationSql,
      /'outstanding_balance', CASE\s+WHEN v_role = 'inventory_staff' THEN NULL\s+ELSE GREATEST\(0, COALESCE\(o\.total_amount, 0\) - COALESCE\(o\.paid_amount, 0\)\)/i
    )
    assert.doesNotMatch(
      migrationSql,
      /WHEN v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\) THEN NULL/i,
      'Must NOT null payment_followup_summary for technical, engineer, or inventory_staff'
    )
    assert.match(migrationSql, /'\[REDACTED: HR Privacy Policy\]'/)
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

test('Suite 2: Exact 7-Role RBAC Verification (View vs Create + Row Visibility + Masking)', async (t) => {
  const allSevenRoles = ['superadmin', 'admin', 'hr', 'account', 'technical', 'engineer', 'inventory_staff']
  const createRoles = ['superadmin', 'hr', 'account']
  const viewOnlyRoles = ['admin', 'technical', 'engineer', 'inventory_staff']

  await t.test('2.1: UI helpers enforce exact View vs Create capability matrix using canonical account role', () => {
    assert.deepEqual(PAYMENT_FOLLOWUP_VIEW_ROLES, allSevenRoles)
    assert.deepEqual(PAYMENT_FOLLOWUP_CREATE_ROLES, createRoles)

    for (const role of allSevenRoles) {
      assert.equal(canViewPaymentFollowups(role), true, `${role} must view follow-ups`)
    }
    for (const role of createRoles) {
      assert.equal(canCreatePaymentFollowups(role), true, `${role} must create follow-ups`)
    }
    for (const role of viewOnlyRoles) {
      assert.equal(canCreatePaymentFollowups(role), false, `${role} must be strictly view-only`)
    }
    assert.equal(canCreatePaymentFollowups('accountant'), false, 'Use canonical account role only')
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
  sim.seedOrder({
    id: 'ord-peer-only',
    order_number: 'ARS-ORD-02002',
    contact_info: '9999988888',
    status: 'processing',
    total_amount: 12000,
    paid_amount: 0,
    assigned_engineer_id: 'u-other-engineer',
    created_by: 'u-admin',
    is_in_bin: false,
    is_removed: false
  })
  sim.seedOrder({
    id: 'ord-cancelled',
    order_number: 'ARS-ORD-02003',
    contact_info: '8888877777',
    status: 'cancelled',
    total_amount: 15000,
    paid_amount: 0,
    assigned_engineer_id: 'u-engineer',
    created_by: 'u-admin',
    is_in_bin: false,
    is_removed: false
  })

  await t.test('2.2: Strictly superadmin, hr, and account can create; admin/technical/engineer/inventory_staff blocked', async () => {
    for (const role of createRoles) {
      const entry = await sim.recordOrderPaymentFollowup({
        actorId: `u-${role}`,
        actorRole: role,
        actorName: `Creator (${role})`,
        orderId: 'ord-eng-assigned',
        entryKind: role === 'superadmin' ? 'initial_promise' : 'followup_call',
        promisedAmount: role === 'superadmin' ? 5000 : null,
        promisedDate: role === 'superadmin' ? '2026-12-03' : null,
        nextFollowupDate: '2026-12-05',
        callNotes: `Authorized follow-up recorded by ${role}`,
        createdAt: '2026-12-01T10:00:00.000Z'
      })
      assert.equal(entry.created_by_role, role)
    }

    for (const role of viewOnlyRoles) {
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
    }
  })

  await t.test('2.3: All 7 roles receive overdue/reminder summary & chronological history strictly for authorized orders', () => {
    const nowDec5 = new Date('2026-12-05T06:00:00.000Z') // Dec 5 11:30 IST

    for (const role of allSevenRoles) {
      const actorId = `u-${role}`
      const history = sim.getFollowups({ actorId, actorRole: role, orderId: 'ord-eng-assigned', referenceNow: nowDec5 })
      assert.equal(history.length, 3, `${role} sees complete chronological history`)
      assert.equal(history[0].promised_amount, 5000)
      assert.equal(history[0].promised_date, '2026-12-03')

      if (role === 'inventory_staff') {
        assert.equal(history[0].balance_at_entry, null, 'inventory_staff balance_at_entry masked')
      } else {
        assert.equal(history[0].balance_at_entry, 15000)
      }

      const orders = sim.getAdminOrders({ actorId, actorRole: role, referenceNow: nowDec5 })
      const visibleOrd = orders.find((o) => o.id === 'ord-eng-assigned')
      assert.ok(visibleOrd, `${role} sees ord-eng-assigned`)
      assert.ok(visibleOrd.payment_followup_summary !== null, `${role} receives non-NULL payment_followup_summary`)
      assert.equal(visibleOrd.payment_followup_summary.is_promise_overdue, true, `${role} sees overdue indicator`)
      assert.equal(visibleOrd.payment_followup_summary.is_followup_due_today, true, `${role} sees due-today red dot`)
      assert.equal(visibleOrd.payment_followup_summary.latest_promised_amount, 5000)

      if (role === 'hr') {
        assert.equal(visibleOrd.contact_info, '[REDACTED: HR Privacy Policy]')
      }
      if (role === 'inventory_staff') {
        assert.equal(visibleOrd.total_amount, null, 'inventory_staff total_amount remains NULL')
        assert.equal(visibleOrd.paid_amount, null, 'inventory_staff paid_amount remains NULL')
        assert.equal(visibleOrd.payment_followup_summary.outstanding_balance, null, 'inventory_staff balance remains NULL')
      }
    }

    // Engineer blocked from peer-assigned order; inventory_staff blocked from cancelled order
    assert.throws(
      () => sim.getFollowups({ actorId: 'u-engineer', actorRole: 'engineer', orderId: 'ord-peer-only' }),
      /42501/
    )
    assert.throws(
      () => sim.getFollowups({ actorId: 'u-inventory_staff', actorRole: 'inventory_staff', orderId: 'ord-cancelled' }),
      /42501/
    )
  })
})

test('Suite 3: Promise-Status Correctness & Installment Fulfillment Windows', async (t) => {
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

    // Dec 1: Customer promises Rs 10,000 first installment on Dec 3 (while total balance is Rs 30,000)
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

    // Dec 2: Customer actually pays Rs 10,000 (overall balance still Rs 20,000 unpaid!)
    sim.seedPayment({
      id: 'pay-1',
      order_id: 'ord-partial-installment',
      amount_received: 10000,
      received_at: '2026-12-02T14:00:00.000Z'
    })

    // Check on Dec 4 IST: Installment is FULFILLED (must NOT stay overdue or red-dot!)
    const nowDec4 = new Date('2026-12-04T06:00:00.000Z')
    const [orderView] = sim.getAdminOrders({ actorId: 'u-admin', actorRole: 'admin', referenceNow: nowDec4 })
    assert.equal(orderView.payment_followup_summary.outstanding_balance, 20000)
    assert.equal(orderView.payment_followup_summary.is_latest_promise_fulfilled, true)
    assert.equal(orderView.payment_followup_summary.is_promise_overdue, false, 'Fulfilled installment must NOT stay overdue')
    assert.equal(orderView.payment_followup_summary.is_followup_due_today, false)

    const hist = sim.getFollowups({ actorId: 'u-admin', actorRole: 'admin', orderId: 'ord-partial-installment', referenceNow: nowDec4 })
    assert.equal(hist[0].promise_status, 'fulfilled')
    assert.equal(hist[0].promise_paid_amount, 10000)

    // Subsequent promise for the remaining Rs 20,000 is treated as a fresh installment promise, NOT an extension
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
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-short-pay',
      entryKind: 'initial_promise',
      promisedAmount: 10000,
      promisedDate: '2026-12-03',
      nextFollowupDate: '2026-12-03',
      callNotes: 'Promised Rs 10,000 by Dec 3',
      createdAt: '2026-12-01T10:00:00.000Z'
    })

    // Paid only Rs 4,000 out of Rs 10,000 promised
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

    // P1: Promised Rs 10,000 on Dec 3 (missed — 0 paid before Dec 5)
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

    // P2: Extension granted on Dec 5 to Dec 8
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

    // Payment received on Dec 7 (order is now completely paid: paid_amount == total_amount)
    sim.seedPayment({ id: 'pay-final', order_id: 'ord-eventually-paid', amount_received: 10000, received_at: '2026-12-07T15:00:00.000Z' })

    const nowDec7 = new Date('2026-12-07T16:00:00.000Z')
    const [orderView] = sim.getAdminOrders({ actorId: 'u-superadmin', actorRole: 'superadmin', referenceNow: nowDec7 })
    assert.equal(orderView.payment_followup_summary.outstanding_balance, 0)
    assert.equal(orderView.payment_followup_summary.is_promise_overdue, false)
    assert.equal(orderView.payment_followup_summary.is_followup_due_today, false)

    const hist = sim.getFollowups({ actorId: 'u-admin', actorRole: 'admin', orderId: 'ord-eventually-paid', referenceNow: nowDec7 })
    assert.equal(hist[0].promise_status, 'missed', 'Missed promise MUST stay missed even after eventual full payment')
    assert.equal(hist[0].promise_paid_amount, 0)
    assert.equal(hist[1].promise_status, 'fulfilled', 'Extension promise that received payment MUST be fulfilled')
    assert.equal(hist[1].promise_paid_amount, 10000)
  })

  await t.test('3.4: Inventory staff masked projection preserves red-dot and overdue badges cleanly without exposing balances', () => {
    const maskedOrder = {
      id: 'ord-inv-masked',
      status: 'processing',
      total_amount: null,
      paid_amount: null,
      is_in_bin: false,
      is_removed: false,
      payment_followup_summary: {
        outstanding_balance: null,
        latest_promised_amount: 7500,
        latest_promised_date: '2026-12-02',
        next_followup_date: '2026-12-04',
        is_followup_due_today: true,
        is_promise_overdue: true,
        has_open_unfulfilled_promise: true,
        followup_count: 1,
        extension_count: 0
      }
    }

    const summary = computePaymentFollowupSummary(maskedOrder, null, new Date('2026-12-04T06:00:00.000Z'))
    assert.equal(summary.outstanding_balance, null)
    assert.equal(summary.is_followup_due_today, true, 'inventory_staff sees red dot')
    assert.equal(summary.is_promise_overdue, true, 'inventory_staff sees overdue alert')
    assert.equal(summary.latest_promised_amount, 7500)
  })

  await t.test('3.5: IST boundary conversions around UTC midnight', () => {
    assert.equal(getIstDateString('2026-12-03T18:29:59.000Z'), '2026-12-03')
    assert.equal(getIstDateString('2026-12-03T18:30:01.000Z'), '2026-12-04')
    assert.equal(formatIstCalendarDate('2026-12-04'), '04 Dec 2026')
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
      actorId: 'u-account',
      actorRole: 'account',
      orderId: 'ord-conc-1',
      entryKind: 'promise_extension',
      promisedAmount: 10000,
      promisedDate: '2026-12-08',
      callNotes: 'Accountant logged extension'
    }),
    sim.recordOrderPaymentFollowup({
      actorId: 'u-hr',
      actorRole: 'hr',
      orderId: 'ord-conc-1',
      entryKind: 'followup_call',
      nextFollowupDate: '2026-12-07',
      callNotes: 'HR logged callback reminder'
    })
  ])

  const seqs = [e1.sequence_no, e2.sequence_no, e3.sequence_no].sort((a, b) => a - b)
  assert.deepEqual(seqs, [1, 2, 3])
  assert.equal(sim.orders.get('ord-conc-1').paid_amount, 5000, 'paid_amount untouched')
})

test('Suite 5: Frontend Provider & UI Separation (View vs Create) Verification', async (t) => {
  await t.test('5.1: AdminDataProvider uses canCreatePaymentFollowups for writes and canViewPaymentFollowups for reads', () => {
    assert.match(dataProviderSrc, /if \(!canCreatePaymentFollowups\(adminUser\?\.role\)\)/)
    assert.match(dataProviderSrc, /if \(canViewPaymentFollowups\(adminUser\?\.role\)\)/)
    assert.match(dataProviderSrc, /canViewPaymentFollowups:\s*canViewPaymentFollowups\(adminUser\?\.role\)/)
    assert.match(dataProviderSrc, /canCreatePaymentFollowups:\s*canCreatePaymentFollowups\(adminUser\?\.role\)/)
    // Actual payment recording workflow unchanged
    assert.match(
      dataProviderSrc,
      /const recordOrderPayment = useCallback[\s\S]*\['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'\]\.includes\(role\)/
    )
  })

  await t.test('5.2: AdminOrdersPage allows all 7 roles to view tracker/timeline and restricts create button/modal to Superadmin, HR & Accounts', () => {
    assert.match(ordersPageSrc, /canViewFollowups = canViewPaymentFollowups\(adminUser\?\.role\)/)
    assert.match(ordersPageSrc, /canCreateFollowups = canCreatePaymentFollowups\(adminUser\?\.role\)/)
    assert.match(ordersPageSrc, /\{canViewFollowups && \(\(\) => \{/)
    assert.match(ordersPageSrc, /\{canViewFollowups && \(/)
    assert.doesNotMatch(ordersPageSrc, /!isInventoryStaff && canView/)
    assert.match(ordersPageSrc, /order-followup-readonly-notice/)
    assert.match(ordersPageSrc, /\{canCreateFollowups && followupModal\.isOpen/)
    // Actual Add Payment button workflow unchanged
    assert.match(
      ordersPageSrc,
      /const isOrderEditor = \['superadmin', 'hr', 'account', 'accountant', 'technical'\]\.includes\(userRole\)/
    )
  })
})
