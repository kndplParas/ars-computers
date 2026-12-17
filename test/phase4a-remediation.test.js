import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseArgs, validateSafety, runBootstrap } from '../scripts/bootstrap-fresh-db.mjs'

test('Phase 4A: bootstrap safety guards reject port 54321, 54322, PGPORT, default container, and production ref', () => {
  assert.throws(() => validateSafety(parseArgs(['--port=54322'])), /SAFETY ABORT/)
  assert.throws(() => validateSafety(parseArgs(['--port', '54322'])), /SAFETY ABORT/)
  assert.throws(() => validateSafety(parseArgs(['--port=54321'])), /SAFETY ABORT/)
  assert.throws(() => validateSafety(parseArgs([]), { PGPORT: '54322' }), /SAFETY ABORT/)
  assert.throws(() => validateSafety(parseArgs(['--container=supabase_db_ARS_Computers'])), /SAFETY ABORT/)
  assert.throws(() => validateSafety(parseArgs(['--ref=pthxyolerxlktkrbzkms'])), /SAFETY ABORT/)

  assert.doesNotThrow(() =>
    validateSafety(parseArgs(['--container', 'supabase_db_isolated_supa', '--database', 'ars_fresh_verify']), {
      PGPORT: '56422'
    })
  )
})

test('Phase 4A: bootstrap skips recorded migrations, stops immediately on SQL failure without recording, and runs seed idempotently', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-bootstrap-test-'))
  try {
    const migDir = path.join(tmpDir, 'migrations')
    fs.mkdirSync(migDir)
    fs.writeFileSync(path.join(migDir, '20261018000001_init.sql'), 'CREATE TABLE t1();')
    fs.writeFileSync(path.join(migDir, '20261105000001_schema.sql'), 'ALTER TABLE t1 ADD COLUMN a TEXT;')
    fs.writeFileSync(path.join(migDir, '20261105000002_seed_check.sql'), 'FAIL_HERE;')
    const seedPath = path.join(tmpDir, 'seed.sql')
    fs.writeFileSync(seedPath, 'INSERT INTO public.products VALUES (1);')

    const executed = []
    const recorded = new Set(['20261018000001'])

    assert.throws(
      () =>
        runBootstrap({
          args: { container: 'supabase_db_isolated_supa', database: 'ars_test_tmp' },
          env: { PGPORT: '56422' },
          migrationsDir: migDir,
          seedPath,
          log: () => {},
          queryPsql: (sql) => {
            if (sql.includes('SELECT version FROM supabase_migrations.schema_migrations')) {
              return Array.from(recorded).join('\n')
            }
            return '3|3|5|156|156|79'
          },
          execPsql: (sql) => {
            executed.push(sql)
            if (sql.includes('FAIL_HERE')) {
              throw new Error('syntax error at FAIL_HERE')
            }
            const m = sql.match(/VALUES \('(\d{14})'/)
            if (m) recorded.add(m[1])
          }
        }),
      /Migration 20261105000002_seed_check\.sql failed \(not recorded in schema_migrations\)/
    )

    assert.ok(!executed.some((s) => s.includes('CREATE TABLE t1();')), 'Already-recorded 20261018000001 must be skipped')
    assert.ok(executed.some((s) => s.includes('ALTER TABLE t1 ADD COLUMN a TEXT;')), 'Pending 20261105000001 must run')
    assert.ok(!recorded.has('20261105000002'), 'Failed migration must NOT be recorded')

    // Fix the failing migration and resume: 20261018000001 & 20261105000001 are skipped, 20261105000002 runs once.
    fs.writeFileSync(path.join(migDir, '20261105000002_seed_check.sql'), 'SELECT 1;')
    const executedResume = []
    const summary = runBootstrap({
      args: { container: 'supabase_db_isolated_supa', database: 'ars_test_tmp' },
      env: { PGPORT: '56422' },
      migrationsDir: migDir,
      seedPath,
      log: () => {},
      queryPsql: (sql) => {
        if (sql.includes('SELECT version FROM supabase_migrations.schema_migrations')) {
          return Array.from(recorded).join('\n')
        }
        return '3|3|5|156|156|79'
      },
      execPsql: (sql) => {
        executedResume.push(sql)
        const m = sql.match(/VALUES \('(\d{14})'/)
        if (m) recorded.add(m[1])
      }
    })

    assert.equal(summary.skippedMigrations, 2)
    assert.equal(summary.newlyAppliedMigrations, 1)
    assert.equal(summary.appliedMigrations, 3)
    assert.equal(summary.distinctMigrations, 3)
    assert.equal(executedResume.filter((s) => s.includes('INSERT INTO public.products')).length, 2, 'seed.sql runs in Stage 2 and Stage 4')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
