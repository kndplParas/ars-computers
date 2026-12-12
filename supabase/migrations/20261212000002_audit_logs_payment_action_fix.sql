-- ============================================================================
-- ARS Computers — Fix audit_logs action constraint for Invoice/Challan payments
-- Migration: 20261212000002_audit_logs_payment_action_fix.sql
-- ============================================================================
-- Root cause:
--   public.record_billing_invoice_payment() records its audit trail with
--   action = 'CREATE' and entity_type = 'billing_document_payments'.
--   The original public.audit_logs_action_check only allows:
--     INSERT, UPDATE, DELETE, SOFT_DELETE, ROLE_CHANGE, STATUS_CHANGE
--   So the payment ledger INSERT succeeded, the audit INSERT failed, and the
--   whole transaction rolled back with:
--     new row for relation "audit_logs" violates check constraint
--     "audit_logs_action_check"
--
-- Fix:
--   Add the exact payment action value 'CREATE' to the existing closed list,
--   preserving every previously allowed action. The constraint is replaced
--   atomically in this migration transaction; it is never left dropped and is
--   never widened to an unrestricted condition. Historical audit records are
--   not modified or deleted.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_constraint_def TEXT;
  v_existing_actions TEXT[];
  v_unhandled_actions TEXT[];
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid)
  INTO v_constraint_def
  FROM pg_catalog.pg_constraint c
  WHERE c.conname = 'audit_logs_action_check'
    AND c.conrelid = 'public.audit_logs'::regclass;

  IF v_constraint_def IS NULL THEN
    RAISE EXCEPTION 'Expected constraint audit_logs_action_check on public.audit_logs was not found.';
  END IF;

  -- Extract the currently allowed action literals so this migration can never
  -- silently drop an action that exists only in a particular environment.
  SELECT pg_catalog.array_agg(DISTINCT matches[1])
  INTO v_existing_actions
  FROM pg_catalog.regexp_matches(v_constraint_def, '''([^'']+)''', 'g') AS matches;

  SELECT pg_catalog.array_agg(a)
  INTO v_unhandled_actions
  FROM pg_catalog.unnest(v_existing_actions) AS a
  WHERE a NOT IN (
    'INSERT',
    'UPDATE',
    'DELETE',
    'SOFT_DELETE',
    'ROLE_CHANGE',
    'STATUS_CHANGE',
    'CREATE'
  );

  IF v_unhandled_actions IS NOT NULL THEN
    RAISE EXCEPTION
      'audit_logs_action_check contains action value(s) not covered by this migration: %. Refusing to rebuild the constraint.',
      pg_catalog.array_to_string(v_unhandled_actions, ', ');
  END IF;

  -- PostgreSQL has no ALTER CHECK; replace the closed constraint with the same
  -- name and the complete historical action set plus the Invoice/Challan
  -- payment action. Both statements run inside the migration transaction.
  ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_action_check;
  ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_action_check
    CHECK (action IN (
      'INSERT',
      'UPDATE',
      'DELETE',
      'SOFT_DELETE',
      'ROLE_CHANGE',
      'STATUS_CHANGE',
      'CREATE'
    ));
END $$;

COMMIT;
