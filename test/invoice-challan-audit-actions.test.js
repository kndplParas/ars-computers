import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..')
const migrationsDir = path.join(repoRoot, 'supabase/migrations')

const PAYMENT_MIGRATION = '20261211000001_invoice_challan_versions_and_payments.sql'
const FIX_MIGRATION = '20261212000002_audit_logs_payment_action_fix.sql'

const HISTORICAL_ACTIONS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'SOFT_DELETE',
  'ROLE_CHANGE',
  'STATUS_CHANGE'
]

function readMigration(name) {
  return fs.readFileSync(path.join(migrationsDir, name), 'utf8')
}

/**
 * Split a SQL VALUES list on top-level commas only, so nested function calls
 * such as jsonb_build_object(...) and quoted strings are kept intact.
 */
function splitSqlValues(input) {
  const parts = []
  let current = ''
  let depth = 0
  let inSingleQuote = false

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]

    if (inSingleQuote) {
      current += char
      if (char === "'") {
        if (input[i + 1] === "'") {
          current += input[i + 1]
          i += 1
        } else {
          inSingleQuote = false
        }
      }
      continue
    }

    if (char === "'") {
      inSingleQuote = true
      current += char
      continue
    }

    if (char === '(') depth += 1
    if (char === ')') depth -= 1

    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }

    current += char
  }

  if (current.trim()) parts.push(current)
  return parts
}

function quotedLiteral(value) {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^'((?:[^']|'')*)'$/)
  return match ? match[1].replace(/''/g, "'") : null
}

function extractAuditRows(sql) {
  const rows = []
  const insertPattern =
    /INSERT INTO public\.audit_logs\s*\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\);/g

  let match
  while ((match = insertPattern.exec(sql)) !== null) {
    const columns = match[1]
      .split(',')
      .map((column) => column.replace(/\s+/g, ' ').trim())
    const values = splitSqlValues(match[2])
    const actionIndex = columns.indexOf('action')
    const entityTypeIndex = columns.indexOf('entity_type')

    assert.ok(actionIndex >= 0, 'Every audit_logs INSERT must include an action column')

    const action = quotedLiteral(values[actionIndex])
    const entityType = entityTypeIndex >= 0 ? quotedLiteral(values[entityTypeIndex]) : null
    if (action) rows.push({ action, entityType })
  }

  return rows
}

function extractAllowedActions(fixSql) {
  const match = fixSql.match(
    /ADD CONSTRAINT audit_logs_action_check\s+CHECK\s*\(\s*action IN \(([\s\S]*?)\)\s*\)/i
  )
  assert.ok(match, 'Migration must recreate audit_logs_action_check with a closed action list')
  return [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
}

function extractFunctionBody(sql, functionName) {
  const startToken = `CREATE OR REPLACE FUNCTION public.${functionName}(`
  const start = sql.indexOf(startToken)
  assert.notEqual(start, -1, `Missing function ${functionName}`)

  const endToken = `REVOKE ALL ON FUNCTION public.${functionName}(`
  const end = sql.indexOf(endToken, start)
  assert.notEqual(end, -1, `Missing REVOKE for function ${functionName}`)

  return sql.slice(start, end)
}

test('1. Payment RPC audits with the exact rejected action CREATE and the migration allows it', () => {
  const paymentSql = readMigration(PAYMENT_MIGRATION)
  const fixSql = readMigration(FIX_MIGRATION)
  const allowedActions = extractAllowedActions(fixSql)
  const paymentBody = extractFunctionBody(paymentSql, 'record_billing_invoice_payment')
  const paymentAuditRows = extractAuditRows(paymentBody)

  const paymentAudit = paymentAuditRows.find(
    (row) => row.action === 'CREATE' && row.entityType === 'billing_document_payments'
  )

  assert.ok(
    paymentAudit,
    "record_billing_invoice_payment must audit with action 'CREATE' for entity 'billing_document_payments'"
  )
  assert.ok(
    allowedActions.includes('CREATE'),
    "audit_logs_action_check must allow the exact payment action value 'CREATE'"
  )
})

test('2. Forward migration preserves every historical action and remains a closed constraint', () => {
  const fixSql = readMigration(FIX_MIGRATION)
  const allowedActions = extractAllowedActions(fixSql)

  assert.deepEqual(
    [...allowedActions].sort(),
    [...HISTORICAL_ACTIONS, 'CREATE'].sort(),
    'Migration must keep all historical actions and add exactly CREATE'
  )

  // The constraint must stay a closed list, not an unrestricted predicate.
  assert.doesNotMatch(fixSql, /CHECK\s*\(\s*true\s*\)/i)
  assert.doesNotMatch(fixSql, /CHECK\s*\(\s*action\s+IS\s+NOT\s+NULL\s*\)/i)

  // No historical audit records may be changed or removed.
  assert.doesNotMatch(fixSql, /\bUPDATE\s+public\.audit_logs\b/i)
  assert.doesNotMatch(fixSql, /\bDELETE\s+FROM\s+public\.audit_logs\b/i)

  // The old closed constraint is replaced atomically in the same transaction.
  const dropIndex = fixSql.indexOf('DROP CONSTRAINT audit_logs_action_check')
  const addIndex = fixSql.indexOf('ADD CONSTRAINT audit_logs_action_check')
  assert.ok(dropIndex > -1, 'Migration must target audit_logs_action_check')
  assert.ok(addIndex > dropIndex, 'Migration must recreate audit_logs_action_check after replacing it')
  assert.match(fixSql, /^\s*--[\s\S]*\nBEGIN;[\s\S]*\nCOMMIT;\s*$/i)
})

test('3. Every audit action used by Invoice/Challan create, edit, cancel, print, payment, and restore is allowed', () => {
  const allowedActions = new Set(extractAllowedActions(readMigration(FIX_MIGRATION)))

  const expectedActionsByMigration = {
    '20261210000001_invoice_challan_module.sql': ['INSERT', 'STATUS_CHANGE', 'UPDATE'],
    [PAYMENT_MIGRATION]: ['CREATE', 'UPDATE'],
    '20261212000001_invoice_challan_bin_and_active_series.sql': ['INSERT', 'STATUS_CHANGE']
  }

  for (const [migrationName, expectedActions] of Object.entries(expectedActionsByMigration)) {
    const rows = extractAuditRows(readMigration(migrationName))
    const actualActions = [...new Set(rows.map((row) => row.action))].sort()

    assert.deepEqual(
      actualActions,
      [...expectedActions].sort(),
      `Unexpected audit actions in ${migrationName}`
    )

    for (const action of actualActions) {
      assert.ok(
        allowedActions.has(action),
        `${migrationName} uses audit action '${action}' which is not allowed by the fixed constraint`
      )
    }
  }

  for (const action of ['INSERT', 'UPDATE', 'STATUS_CHANGE', 'CREATE']) {
    assert.ok(allowedActions.has(action), `Invoice/Challan action '${action}' must remain allowed`)
  }
})

test('4. Payment audit entity_type is also allowed by the entity constraint', () => {
  const paymentSql = readMigration(PAYMENT_MIGRATION)
  const paymentBody = extractFunctionBody(paymentSql, 'record_billing_invoice_payment')
  const entityConstraint = paymentSql.match(
    /ADD CONSTRAINT audit_logs_entity_type_check\s+CHECK\s*\(entity_type IN \(([\s\S]*?)\)\)/i
  )

  assert.ok(entityConstraint, 'billing payment migration must extend audit_logs_entity_type_check')
  const allowedEntityTypes = [...entityConstraint[1].matchAll(/'([^']+)'/g)].map((item) => item[1])

  for (const row of extractAuditRows(paymentBody)) {
    if (row.entityType) {
      assert.ok(
        allowedEntityTypes.includes(row.entityType),
        `Payment audit entity_type '${row.entityType}' is not allowed by audit_logs_entity_type_check`
      )
    }
  }
})

test('5. Payment ledger insert and audit insert stay in the same transaction with no partial success path', () => {
  const paymentSql = readMigration(PAYMENT_MIGRATION)
  const paymentBody = extractFunctionBody(paymentSql, 'record_billing_invoice_payment')

  const ledgerInsertIndex = paymentBody.indexOf('INSERT INTO public.billing_document_payments')
  const auditInsertIndex = paymentBody.indexOf('INSERT INTO public.audit_logs')

  assert.ok(ledgerInsertIndex > -1, 'Payment ledger INSERT must remain in the payment RPC')
  assert.ok(auditInsertIndex > ledgerInsertIndex, 'Audit INSERT must run after the payment ledger INSERT')
  assert.doesNotMatch(paymentBody, /\bCOMMIT\b|\bROLLBACK\b/i, 'Payment RPC must not commit or roll back internally')
  assert.doesNotMatch(paymentBody, /\bEXCEPTION\s+WHEN\b/i, 'Payment RPC must not swallow audit failures')
})

test('6. Invalid audit action values remain rejected by the closed constraint list', () => {
  const allowedActions = extractAllowedActions(readMigration(FIX_MIGRATION))

  for (const invalidAction of ['PAYMENT_RECORDED', 'CANCEL', 'RESTORE', 'PRINT', 'INVALID_ACTION']) {
    assert.equal(
      allowedActions.includes(invalidAction),
      false,
      `Invalid/unapproved action '${invalidAction}' must not be in the constraint`
    )
  }
})
