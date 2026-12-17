#!/usr/bin/env node
/**
 * ARS Computers — Reproducible Fresh-Database Bootstrap Workflow (F-03)
 *
 * Resolves the fresh-install ordering dependency between:
 *   - 20261031000013 (which self-inserts into supabase_migrations.schema_migrations)
 *   - 20261105000002 & 20261106000002 (which validate 79 catalogue slugs before
 *     Supabase CLI's post-migration `db.seed` step normally runs)
 * without modifying any committed historical migration.
 *
 * Prerequisites:
 *   - Isolated Supabase PostgreSQL container running (default: supabase_db_isolated_supa on 56422).
 *   - Clean database initialized with Supabase base schemas (auth, storage, extensions,
 *     supabase_migrations) and supabase_realtime publication.
 *
 * Usage:
 *   node scripts/bootstrap-fresh-db.mjs --container supabase_db_isolated_supa --database ars_fresh_verify --user supabase_admin
 *
 * Interrupted / Failed Bootstrap Recovery:
 *   - Migrations already recorded in `supabase_migrations.schema_migrations` are skipped safely.
 *   - If a migration fails mid-execution (before recording), execution stops immediately with
 *     `ON_ERROR_STOP=1`. Do NOT manually edit `supabase_migrations.schema_migrations` and do NOT
 *     blindly retry partially executed non-idempotent DDL — drop and recreate the clean isolated
 *     database (or resolve the underlying precondition on a fresh DB) and re-run from scratch.
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')
const DEFAULT_MIGRATIONS_DIR = path.join(rootDir, 'supabase', 'migrations')
const DEFAULT_SEED_PATH = path.join(rootDir, 'supabase', 'seed.sql')

export function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const eqIdx = token.indexOf('=')
    if (eqIdx !== -1) {
      args[token.slice(2, eqIdx)] = token.slice(eqIdx + 1)
    } else {
      const key = token.slice(2)
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true'
      args[key] = val
      if (val !== 'true') i += 1
    }
  }
  return args
}

export function validateSafety(args, env = process.env) {
  const portArg = String(args.port || '').trim()
  const pgPort = String(env.PGPORT || '').trim()
  const container = String(args.container || 'supabase_db_isolated_supa')
  const serialized = `${JSON.stringify(args)} ${String(env.SUPABASE_DB_URL || '')} ${String(env.DATABASE_URL || '')}`

  if (
    portArg === '54322' ||
    portArg === '54321' ||
    pgPort === '54322' ||
    pgPort === '54321' ||
    container.includes('ARS_Computers') ||
    serialized.includes('pthxyolerxlktkrbzkms') ||
    serialized.includes('supabase.co')
  ) {
    throw new Error('SAFETY ABORT: Refusing to run against port 54321/54322, default local DB, or production.')
  }
}

export function runBootstrap({
  args = {},
  env = process.env,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  seedPath = DEFAULT_SEED_PATH,
  execPsql,
  queryPsql,
  log = console.log
} = {}) {
  validateSafety(args, env)

  const container = args.container || 'supabase_db_isolated_supa'
  const database = args.database || 'ars_fresh_verify'
  const pgUser = args.user || 'postgres'

  const runPsql =
    execPsql ||
    ((sql) =>
      execFileSync(
        'docker',
        ['exec', '-i', container, 'psql', '-U', pgUser, '-d', database, '-v', 'ON_ERROR_STOP=1'],
        { input: sql, encoding: 'utf8' }
      ))

  const runPsqlQuery =
    queryPsql ||
    ((sql) =>
      execFileSync(
        'docker',
        ['exec', '-i', container, 'psql', '-U', pgUser, '-d', database, '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-c', sql],
        { encoding: 'utf8' }
      ).trim())

  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{14}_.*\.sql$/.test(f))
    .sort()

  if (migrationFiles.length === 0) {
    throw new Error(`No migration files found in ${migrationsDir}`)
  }

  const appliedRaw = runPsqlQuery('SELECT version FROM supabase_migrations.schema_migrations;')
  const appliedVersions = new Set(
    appliedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  )

  const SEED_CUTOFF = '20261105000001'
  const preSeedMigrations = migrationFiles.filter((f) => f.slice(0, 14) <= SEED_CUTOFF)
  const postSeedMigrations = migrationFiles.filter((f) => f.slice(0, 14) > SEED_CUTOFF)
  const seedSql = fs.readFileSync(seedPath, 'utf8')

  let skippedCount = 0
  let newlyAppliedCount = 0

  function applyMigration(file) {
    const version = file.slice(0, 14)
    const name = file.slice(15).replace(/\.sql$/, '')

    if (appliedVersions.has(version)) {
      skippedCount += 1
      log(`Skipping already-applied migration ${file}`)
      return
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8')
    try {
      runPsql(sql)
    } catch (err) {
      throw new Error(
        `Migration ${file} failed (not recorded in schema_migrations). Do NOT manually edit schema_migrations; reset the fresh database and resolve the failure before retrying. Cause: ${err.message}`
      )
    }

    runPsql(
      `INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('${version}', '${name.replace(/'/g, "''")}') ON CONFLICT (version) DO NOTHING;`
    )
    appliedVersions.add(version)
    newlyAppliedCount += 1
  }

  log(`Stage 1: Checking/applying ${preSeedMigrations.length} prerequisite schema migrations to ${container}/${database}...`)
  for (const file of preSeedMigrations) {
    applyMigration(file)
  }

  log('Stage 2: Seeding canonical 5 categories & 156 products before content-seed migrations...')
  runPsql(seedSql)

  log(`Stage 3: Checking/applying ${postSeedMigrations.length} remaining migrations (including 79-slug content checks)...`)
  for (const file of postSeedMigrations) {
    applyMigration(file)
  }

  log('Stage 4: Re-running supabase/seed.sql to verify idempotency...')
  runPsql(seedSql)

  const summary = runPsqlQuery(`
    SELECT
      (SELECT COUNT(*) FROM supabase_migrations.schema_migrations) || '|' ||
      (SELECT COUNT(DISTINCT version) FROM supabase_migrations.schema_migrations) || '|' ||
      (SELECT COUNT(*) FROM public.categories) || '|' ||
      (SELECT COUNT(*) FROM public.products) || '|' ||
      (SELECT COUNT(DISTINCT slug) FROM public.products) || '|' ||
      (SELECT COUNT(*) FROM public.products WHERE description IS NOT NULL AND btrim(description) <> '' AND short_description IS NOT NULL AND btrim(short_description) <> '');
  `)

  const [migCount, distinctMigCount, catCount, prodCount, distinctSlugCount, populatedContentCount] = summary.split('|').map(Number)

  return {
    container,
    database,
    expectedMigrations: migrationFiles.length,
    newlyAppliedMigrations: newlyAppliedCount,
    skippedMigrations: skippedCount,
    appliedMigrations: migCount,
    distinctMigrations: distinctMigCount,
    categories: catCount,
    products: prodCount,
    distinctProductSlugs: distinctSlugCount,
    populatedContentProducts: populatedContentCount
  }
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === __filename
if (isDirectEntry) {
  try {
    const args = parseArgs(process.argv.slice(2))
    const result = runBootstrap({ args })
    console.log(JSON.stringify(result, null, 2))
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
