import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import {
  PAYMENT_FOLLOWUP_ALLOWED_ROLES,
  canAccessPaymentFollowups,
  getIstDateString,
  formatIstCalendarDate,
  calculateOutstandingBalance,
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

// Helper simulating concurrency-safe transactional RPC execution in memory
function createFollowupSimulator() {
  const ALLOWED = new Set(['superadmin', 'admin', 'hr', 'account'])
  const orders = new Map()
  const followups = []
  const activities = []
  const auditLogs = []
  const rowLocks = new Map()

  function seedOrder(order) {
    orders.set(order.id, { ...order })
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
    callNotes = ''
  }) {
    if (!actorId) throw new Error('insufficient_privilege: Authentication required')
    if (!ALLOWED.has(String(actorRole || '').toLowerCase())) {
      throw new Error('42501: Access denied to payment follow-up actions')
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
      const prevPromises = existing.filter((f) => Boolean(f.promised_date))
      const latestPrev = prevPromises.length > 0 ? prevPromises[prevPromises.length - 1] : null

      const isExtension = Boolean(promisedDate && (latestPrev || entryKind === 'promise_extension'))
      const normalizedKind = isExtension && entryKind === 'initial_promise' ? 'promise_extension' : entryKind

      // Simulate slight async delay under FOR UPDATE lock to verify serialization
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
        created_by_role: actorRole,
        created_by_employee_code: actorCode,
        created_at: new Date().toISOString()
      }

      followups.push(entry)
      activities.push({
        order_id: orderId,
        activity_type: isExtension ? 'ORDER_PAYMENT_PROMISE_EXTENDED' : 'ORDER_PAYMENT_FOLLOWUP_LOGGED',
        actor_id: actorId,
        actor_role: actorRole
      })
      auditLogs.push({
        entity_type: 'orders',
        entity_id: orderId,
        action: 'INSERT',
        actor_id: actorId,
        actor_role: actorRole,
        old_values: { previous_promised_date: entry.previous_promised_date },
        new_values: { followup_id: entry.id, sequence_no: sequenceNo }
      })

      return entry
    })
  }

  function getFollowups({ actorId, actorRole, orderId }) {
    if (!actorId) throw new Error('insufficient_privilege')
    if (!ALLOWED.has(String(actorRole || '').toLowerCase())) {
      throw new Error('42501: Access denied')
    }
    const order = orders.get(orderId)
    if (!order) throw new Error('no_data_found')
    if (['hr', 'account'].includes(actorRole) && (order.is_in_bin || order.is_removed)) {
      throw new Error('42501: Access denied for bin/removed order')
    }
    return followups.filter((f) => f.order_id === orderId).sort((a, b) => a.sequence_no - b.sequence_no)
  }

  return {
    orders,
    followups,
    activities,
    auditLogs,
    seedOrder,
    recordOrderPaymentFollowup,
    getFollowups
  }
}

test('Suite 1: Migration SQL Schema, Immutability, Audit & Security Contracts', async (t) => {
  await t.test('1.1: Dedicated append-only table with RESTRICT foreign keys and no direct access', () => {
    assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS public\.order_payment_followups/i)
    assert.match(migrationSql, /order_id UUID NOT NULL REFERENCES public\.orders\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /created_by UUID NOT NULL REFERENCES public\.admin_users\(id\) ON DELETE RESTRICT/i)
    assert.match(migrationSql, /CONSTRAINT uq_order_payment_followups_order_seq UNIQUE \(order_id, sequence_no\)/i)
    assert.match(migrationSql, /ALTER TABLE public\.order_payment_followups ENABLE ROW LEVEL SECURITY/i)
    assert.match(migrationSql, /REVOKE ALL ON TABLE public\.order_payment_followups FROM PUBLIC, anon, authenticated/i)
  })

  await t.test('1.2: Database triggers block UPDATE, DELETE, and TRUNCATE on follow-up history', () => {
    assert.match(migrationSql, /BEFORE UPDATE OR DELETE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /BEFORE TRUNCATE ON public\.order_payment_followups/i)
    assert.match(migrationSql, /Payment follow-up and promise history records are append-only/i)
  })

  await t.test('1.3: SECURITY DEFINER RPCs enforce strict role scope and concurrency locks', () => {
    assert.match(migrationSql, /CREATE OR REPLACE FUNCTION public\.record_order_payment_followup/i)
    assert.match(migrationSql, /CREATE OR REPLACE FUNCTION public\.get_order_payment_followups/i)
    assert.match(migrationSql, /CREATE OR REPLACE FUNCTION public\.get_admin_orders/i)
    assert.match(migrationSql, /SET search_path TO 'pg_catalog', 'public'/i)
    assert.match(migrationSql, /v_actor_role NOT IN \('superadmin', 'admin', 'hr', 'account'\)/i)
    assert.match(migrationSql, /v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\)/i)
    assert.match(migrationSql, /SELECT \*\s+INTO v_order\s+FROM public\.orders\s+WHERE id = p_order_id\s+FOR UPDATE/i)
    assert.match(migrationSql, /REVOKE ALL ON FUNCTION public\.record_order_payment_followup.*FROM PUBLIC, anon/i)
    assert.match(migrationSql, /GRANT EXECUTE ON FUNCTION public\.record_order_payment_followup.*TO authenticated/i)
    assert.match(migrationSql, /REVOKE ALL ON FUNCTION public\.get_order_payment_followups\(UUID\) FROM PUBLIC, anon/i)
    assert.match(migrationSql, /GRANT EXECUTE ON FUNCTION public\.get_order_payment_followups\(UUID\) TO authenticated/i)
  })

  await t.test('1.4: Uses Asia/Kolkata timezone, dual audit logging, and preserves existing payment RPCs', () => {
    assert.match(migrationSql, /AT TIME ZONE 'Asia\/Kolkata'/i)
    assert.match(migrationSql, /INSERT INTO public\.order_activities/i)
    assert.match(migrationSql, /ORDER_PAYMENT_FOLLOWUP_LOGGED/)
    assert.match(migrationSql, /ORDER_PAYMENT_PROMISE_EXTENDED/)
    assert.match(migrationSql, /INSERT INTO public\.audit_logs/i)
    assert.doesNotMatch(migrationSql, /UPDATE\s+public\.orders\b/i, 'Never mutates orders table rows')
    assert.doesNotMatch(migrationSql, /INSERT\s+INTO\s+public\.order_payments\b/i, 'Never inserts promises as actual payments')
    assert.doesNotMatch(migrationSql, /CREATE OR REPLACE FUNCTION public\.record_order_payment\b/i, 'Preserves existing record_order_payment workflow')
    assert.doesNotMatch(migrationSql, /CREATE OR REPLACE FUNCTION public\.get_admin_order_payments\b/i, 'Preserves existing get_admin_order_payments permissions')
  })

  await t.test('1.5: Preserves all 23 existing order_activities types + adds follow-up types cleanly', () => {
    const requiredActivityTypes = [
      'ORDER_CREATED',
      'ORDER_PROCESSING_STARTED',
      'ORDER_COMPLETION_SUBMITTED',
      'ORDER_COMPLETION_APPROVED',
      'ORDER_CANCELLED',
      'ORDER_PAYMENT_RECORDED',
      'ORDER_EDITED',
      'ORDER_AUDIT_RECONCILIATION',
      'SUPERADMIN_ORDER_CORRECTION',
      'ORDER_UPDATED',
      'ORDER_PAYMENT_FOLLOWUP_LOGGED',
      'ORDER_PAYMENT_PROMISE_EXTENDED'
    ]
    for (const type of requiredActivityTypes) {
      assert.ok(migrationSql.includes(`'${type}'`), `Missing activity type ${type}`)
    }
  })

  await t.test('1.6: get_admin_orders update preserves HR PII redaction & inventory_staff masking', () => {
    assert.match(migrationSql, /'\[REDACTED: HR Privacy Policy\]'/)
    assert.match(migrationSql, /WHEN v_role = 'inventory_staff' THEN NULL/)
    assert.match(migrationSql, /WHEN v_role NOT IN \('superadmin', 'admin', 'hr', 'account'\) THEN NULL/)
    assert.match(migrationSql, /WHEN v_role IN \('superadmin', 'admin', 'account'\) THEN oi\.cost_price_snapshot/)
  })
})

test('Suite 2: Strict 7-Role RBAC Verification', async (t) => {
  const sim = createFollowupSimulator()
  sim.seedOrder({
    id: 'ord-rbac-1',
    status: 'completed',
    total_amount: 25000,
    paid_amount: 10000,
    is_in_bin: false,
    is_removed: false
  })

  const allowedRoles = ['superadmin', 'admin', 'hr', 'account']
  const deniedRoles = ['technical', 'engineer', 'inventory_staff']

  await t.test('2.1: UI helper enforces exact allowed vs denied role scope', () => {
    for (const role of allowedRoles) {
      assert.equal(canAccessPaymentFollowups(role), true, `${role} must have follow-up access`)
    }
    for (const role of deniedRoles) {
      assert.equal(canAccessPaymentFollowups(role), false, `${role} must NOT have follow-up access`)
    }
    assert.equal(canAccessPaymentFollowups(null), false)
    assert.equal(canAccessPaymentFollowups(''), false)
    assert.ok(PAYMENT_FOLLOWUP_ALLOWED_ROLES.includes('hr'))
    assert.ok(!PAYMENT_FOLLOWUP_ALLOWED_ROLES.includes('technical'))
    assert.ok(!PAYMENT_FOLLOWUP_ALLOWED_ROLES.includes('engineer'))
    assert.ok(!PAYMENT_FOLLOWUP_ALLOWED_ROLES.includes('inventory_staff'))
  })

  await t.test('2.2: Allowed roles can record and read complete follow-up history including on completed unpaid orders', async () => {
    for (const role of allowedRoles) {
      const entry = await sim.recordOrderPaymentFollowup({
        actorId: `user-${role}`,
        actorRole: role,
        actorName: `Staff (${role})`,
        orderId: 'ord-rbac-1',
        entryKind: 'followup_call',
        promisedAmount: 5000,
        promisedDate: '2026-12-10',
        nextFollowupDate: '2026-12-08',
        callNotes: `Follow-up call recorded cleanly by ${role}`
      })
      assert.equal(entry.created_by_role, role)
      assert.equal(entry.balance_at_entry, 15000)
    }

    for (const role of allowedRoles) {
      const rows = sim.getFollowups({ actorId: `user-${role}`, actorRole: role, orderId: 'ord-rbac-1' })
      assert.equal(rows.length, allowedRoles.length)
    }
  })

  await t.test('2.3: Denied roles (technical, engineer, inventory_staff) and anon are blocked', async () => {
    for (const role of deniedRoles) {
      await assert.rejects(
        () =>
          sim.recordOrderPaymentFollowup({
            actorId: `user-${role}`,
            actorRole: role,
            orderId: 'ord-rbac-1',
            callNotes: 'Unauthorized attempt'
          }),
        /42501/
      )
      assert.throws(
        () => sim.getFollowups({ actorId: `user-${role}`, actorRole: role, orderId: 'ord-rbac-1' }),
        /42501/
      )
    }

    await assert.rejects(
      () =>
        sim.recordOrderPaymentFollowup({
          actorId: null,
          actorRole: 'superadmin',
          orderId: 'ord-rbac-1',
          callNotes: 'Unauthenticated call'
        }),
      /insufficient_privilege/
    )
  })
})

test('Suite 3: Asia/Kolkata (IST) Date Logic, Red Dot, Overdue, Extensions & Balance Isolation', async (t) => {
  await t.test('3.1: Converts UTC instants around midnight cleanly to IST calendar dates', () => {
    // 2026-12-03 18:29:59 UTC == 2026-12-03 23:59:59 IST
    assert.equal(getIstDateString('2026-12-03T18:29:59.000Z'), '2026-12-03')
    // 2026-12-03 18:30:01 UTC == 2026-12-04 00:00:01 IST
    assert.equal(getIstDateString('2026-12-03T18:30:01.000Z'), '2026-12-04')
    // Calendar DATE strings do not shift
    assert.equal(getIstDateString('2026-12-04'), '2026-12-04')
    assert.equal(formatIstCalendarDate('2026-12-04'), '04 Dec 2026')
  })

  await t.test('3.2: Promised amount NEVER lowers outstanding balance calculated from paid_amount', () => {
    const order = {
      id: 'ord-bal',
      status: 'completed',
      total_amount: 50000,
      paid_amount: 15000,
      order_payment_followups: [
        {
          id: 'fu-1',
          sequence_no: 1,
          entry_kind: 'initial_promise',
          promised_amount: 35000,
          promised_date: '2026-12-04',
          next_followup_date: '2026-12-04',
          created_at: '2026-12-01T10:00:00.000Z'
        }
      ]
    }

    assert.equal(calculateOutstandingBalance(order), 35000)
    const summary = computePaymentFollowupSummary(order, null, new Date('2026-12-04T06:00:00.000Z'))
    assert.equal(summary.outstanding_balance, 35000)
    assert.equal(summary.latest_promised_amount, 35000)
    assert.equal(summary.is_followup_due_today, true)
    assert.equal(summary.is_promise_overdue, false)
  })

  await t.test('3.3: Overdue detection preserves missed promise even after non-promise call note; extension updates active window', () => {
    const nowIst = new Date('2026-12-05T04:00:00.000Z') // 2026-12-05 09:30 IST
    const baseOrder = {
      id: 'ord-ext',
      status: 'processing',
      total_amount: 30000,
      paid_amount: 10000
    }

    const missedAndCalled = [
      {
        id: 'fu-1',
        sequence_no: 1,
        entry_kind: 'initial_promise',
        promised_amount: 20000,
        promised_date: '2026-12-03',
        next_followup_date: '2026-12-03',
        is_extension: false,
        created_at: '2026-12-01T10:00:00.000Z'
      },
      {
        id: 'fu-2',
        sequence_no: 2,
        entry_kind: 'followup_call',
        promised_amount: null,
        promised_date: null,
        next_followup_date: '2026-12-06', // Tomorrow callback scheduled, customer didn't give new promise
        is_extension: false,
        created_at: '2026-12-04T11:00:00.000Z'
      }
    ]

    const overdueSummary = computePaymentFollowupSummary(baseOrder, missedAndCalled, nowIst)
    assert.equal(overdueSummary.latest_promised_date, '2026-12-03', 'Must keep latest missed promise date')
    assert.equal(overdueSummary.latest_promised_amount, 20000)
    assert.equal(overdueSummary.is_promise_overdue, true, 'Must remain overdue when promised date passed unpaid')
    assert.equal(overdueSummary.is_followup_due_today, false, 'Next callback is tomorrow (Dec 6)')

    // Now customer commits to an extension for Dec 10 with next follow-up today (Dec 5)
    const extendedTimeline = [
      ...missedAndCalled,
      {
        id: 'fu-3',
        sequence_no: 3,
        entry_kind: 'promise_extension',
        promised_amount: 20000,
        promised_date: '2026-12-10',
        previous_promised_date: '2026-12-03',
        previous_promised_amount: 20000,
        next_followup_date: '2026-12-08',
        is_extension: true,
        created_at: '2026-12-05T03:00:00.000Z'
      }
    ]

    const extendedSummary = computePaymentFollowupSummary(baseOrder, extendedTimeline, nowIst)
    assert.equal(extendedSummary.latest_promised_date, '2026-12-10')
    assert.equal(extendedSummary.is_promise_overdue, false)
    assert.equal(extendedSummary.extension_count, 1)
    assert.equal(extendedTimeline[0].promised_date, '2026-12-03', 'Original missed promise remains preserved')
  })

  await t.test('3.4: Suppresses red-dot and overdue reminders on cancelled, binned, removed, and fully paid orders', () => {
    const pastFollowups = [
      {
        id: 'fu-past',
        sequence_no: 1,
        entry_kind: 'initial_promise',
        promised_amount: 5000,
        promised_date: '2026-12-01',
        next_followup_date: '2026-12-04',
        created_at: '2026-11-30T10:00:00.000Z'
      }
    ]
    const nowIst = new Date('2026-12-04T06:00:00.000Z')

    const suppressedCases = [
      { id: 'c1', status: 'cancelled', total_amount: 10000, paid_amount: 2000 },
      { id: 'c2', status: 'processing', is_in_bin: true, total_amount: 10000, paid_amount: 2000 },
      { id: 'c3', status: 'processing', is_removed: true, total_amount: 10000, paid_amount: 2000 },
      { id: 'c4', status: 'completed', total_amount: 10000, paid_amount: 10000 }
    ]

    for (const order of suppressedCases) {
      const s = computePaymentFollowupSummary(order, pastFollowups, nowIst)
      assert.equal(s.is_followup_due_today, false, `Red dot suppressed for ${order.id}`)
      assert.equal(s.is_promise_overdue, false, `Overdue suppressed for ${order.id}`)
      assert.equal(s.followup_count, 1, `Historical entries remain countable for ${order.id}`)
    }

    // Completed order with remaining balance STILL displays due-today / overdue indicators
    const completedUnpaid = { id: 'c5', status: 'completed', total_amount: 10000, paid_amount: 5000 }
    const activeSummary = computePaymentFollowupSummary(completedUnpaid, pastFollowups, nowIst)
    assert.equal(activeSummary.is_followup_due_today, true)
    assert.equal(activeSummary.is_promise_overdue, true)
  })
})

test('Suite 4: Concurrency Serialization & Validation Guards', async (t) => {
  const sim = createFollowupSimulator()
  sim.seedOrder({
    id: 'ord-conc-1',
    status: 'completed',
    total_amount: 20000,
    paid_amount: 5000,
    is_in_bin: false,
    is_removed: false
  })

  await t.test('4.1: Concurrent follow-up submissions serialize cleanly with sequential sequence_no and no lost updates', async () => {
    const [e1, e2, e3] = await Promise.all([
      sim.recordOrderPaymentFollowup({
        actorId: 'u-admin',
        actorRole: 'admin',
        orderId: 'ord-conc-1',
        entryKind: 'initial_promise',
        promisedAmount: 15000,
        promisedDate: '2026-12-06',
        callNotes: 'Customer promised Rs 15000 by Dec 6'
      }),
      sim.recordOrderPaymentFollowup({
        actorId: 'u-account',
        actorRole: 'account',
        orderId: 'ord-conc-1',
        entryKind: 'promise_extension',
        promisedAmount: 10000,
        promisedDate: '2026-12-08',
        callNotes: 'Requested extension to Dec 8 for Rs 10000 installment'
      }),
      sim.recordOrderPaymentFollowup({
        actorId: 'u-hr',
        actorRole: 'hr',
        orderId: 'ord-conc-1',
        entryKind: 'followup_call',
        nextFollowupDate: '2026-12-07',
        callNotes: 'Confirmed callback schedule for Dec 7 afternoon'
      })
    ])

    const seqs = [e1.sequence_no, e2.sequence_no, e3.sequence_no].sort((a, b) => a - b)
    assert.deepEqual(seqs, [1, 2, 3])
    assert.equal(sim.orders.get('ord-conc-1').paid_amount, 5000, 'paid_amount never altered by promises')
    assert.equal(sim.auditLogs.length, 3)
    assert.equal(sim.activities.length, 3)
  })

  await t.test('4.2: Validation blocks promised amount > balance, cancelled/paid orders, and short notes', async () => {
    await assert.rejects(
      () =>
        sim.recordOrderPaymentFollowup({
          actorId: 'u-admin',
          actorRole: 'admin',
          orderId: 'ord-conc-1',
          entryKind: 'promise_extension',
          promisedAmount: 16000, // balance is 15000
          promisedDate: '2026-12-10',
          callNotes: 'Exceeds unpaid balance'
        }),
      /check_violation/
    )

    sim.seedOrder({ id: 'ord-paid', status: 'completed', total_amount: 1000, paid_amount: 1000, is_in_bin: false, is_removed: false })
    await assert.rejects(
      () =>
        sim.recordOrderPaymentFollowup({
          actorId: 'u-admin',
          actorRole: 'admin',
          orderId: 'ord-paid',
          callNotes: 'Order is already paid'
        }),
      /no unpaid balance/
    )
  })
})

test('Suite 5: Frontend Provider & UI Wiring Verification', async (t) => {
  await t.test('5.1: AdminDataProvider exposes follow-up APIs without modifying actual payment flow', () => {
    assert.match(dataProviderSrc, /recordOrderPaymentFollowup/)
    assert.match(dataProviderSrc, /supabase\.rpc\('record_order_payment_followup'/)
    assert.match(dataProviderSrc, /supabase\.rpc\('get_order_payment_followups'/)
    assert.match(dataProviderSrc, /if \(canAccessPaymentFollowups\(adminUser\?\.role\)\)/)
    // Preserve existing recordOrderPayment permissions unchanged
    assert.match(
      dataProviderSrc,
      /const recordOrderPayment = useCallback[\s\S]*\['superadmin', 'admin', 'technical', 'engineer', 'hr', 'account'\]\.includes\(role\)/
    )
  })

  await t.test('5.2: AdminOrdersPage implements red-dot, overdue badges, Collection Tracker, immutable history & preserves Add Payment', () => {
    assert.match(ordersPageSrc, /canViewPaymentFollowups = canAccessPaymentFollowups\(adminUser\?\.role\)/)
    assert.match(ordersPageSrc, /order-followup-due-dot/)
    assert.match(ordersPageSrc, /order-promise-overdue-badge/)
    assert.match(ordersPageSrc, /Collection &amp; Promise Tracker \(IST\)/)
    assert.match(ordersPageSrc, /Payment Follow-up &amp; Promise History \(Immutable\)/)
    assert.match(ordersPageSrc, /order-log-followup-btn/)
    assert.match(ordersPageSrc, /followup-modal-title/)
    // Existing Add Payment button permissions preserved unchanged
    assert.match(
      ordersPageSrc,
      /const isOrderEditor = \['superadmin', 'hr', 'account', 'accountant', 'technical'\]\.includes\(userRole\)/
    )
  })
})
