-- ============================================================================
-- ARS Computers — Phase 3A Forward-Only Migration: Atomic OTP & Shared Throttling
-- Migration: 20261217000002_phase3a_atomic_otp_and_distributed_rate_limit.sql
-- ============================================================================
-- Covers:
--   F-04: Atomic OTP verification & consumption RPC (verify_and_consume_tracking_otp)
--         holding row lock across expiry, lockout, fixed-length hash comparison,
--         attempt counter increment (max 5), and session creation.
--   F-05: Shared PostgreSQL rate-limiting & brute-force lockout for Worker routes
--         (/api/share/attachment/* and /api/contact/notify) across edge isolates.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. F-04: Atomic OTP Verification & Consumption RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.verify_and_consume_tracking_otp(
  p_contact TEXT,
  p_candidate_hash TEXT,
  p_session_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_contact TEXT;
  v_identifier TEXT;
  v_row public.customer_tracking_otp%ROWTYPE;
  v_candidate TEXT;
  v_stored TEXT;
  v_mismatch INTEGER := 0;
  v_idx INTEGER;
  v_attempts INTEGER;
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
BEGIN
  IF p_candidate_hash IS NULL OR p_candidate_hash !~ '^[0-9a-fA-F]{64}$'
     OR p_session_token_hash IS NULL OR p_session_token_hash !~ '^[0-9a-fA-F]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'invalid_input', 'locked', false);
  END IF;

  v_contact := pg_catalog.btrim(COALESCE(p_contact, ''));

  IF v_contact ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     AND pg_catalog.char_length(v_contact) <= 254 THEN
    v_identifier := pg_catalog.lower(v_contact);
  ELSE
    v_identifier := pg_catalog.regexp_replace(v_contact, '[^0-9]', '', 'g');
    IF pg_catalog.char_length(v_identifier) >= 10 AND pg_catalog.char_length(v_identifier) <= 15 THEN
      v_identifier := pg_catalog.right(v_identifier, 12);
    ELSE
      RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'invalid_input', 'locked', false);
    END IF;
  END IF;

  -- Acquire exclusive row lock for the entire verify/increment/consume decision.
  SELECT * INTO v_row
  FROM public.customer_tracking_otp
  WHERE identifier = v_identifier
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'missing', 'locked', false);
  END IF;

  IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
    RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'locked', 'locked', true);
  END IF;

  IF v_row.expires_at < v_now THEN
    DELETE FROM public.customer_tracking_otp WHERE identifier = v_identifier;
    RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'expired', 'locked', false);
  END IF;

  IF v_row.code_hash IS NULL OR v_row.code_hash !~ '^[0-9a-fA-F]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('verified', false, 'reason', 'unsealed', 'locked', false);
  END IF;

  v_candidate := pg_catalog.lower(p_candidate_hash);
  v_stored := pg_catalog.lower(v_row.code_hash);

  -- Fixed-length byte-wise OR-of-XOR comparison across all 64 hex chars (no early exit).
  FOR v_idx IN 0..63 LOOP
    v_mismatch := v_mismatch | (
      pg_catalog.get_byte(pg_catalog.convert_to(v_candidate, 'UTF8'), v_idx)
      # pg_catalog.get_byte(pg_catalog.convert_to(v_stored, 'UTF8'), v_idx)
    );
  END LOOP;

  IF v_mismatch <> 0 THEN
    v_attempts := v_row.verify_attempts + 1;
    UPDATE public.customer_tracking_otp
    SET
      verify_attempts = v_attempts,
      locked_until = CASE
        WHEN v_attempts >= 5 THEN v_now + interval '30 minutes'
        ELSE locked_until
      END
    WHERE identifier = v_identifier;

    RETURN pg_catalog.jsonb_build_object(
      'verified', false,
      'reason', 'mismatch',
      'attempts', v_attempts,
      'locked', v_attempts >= 5
    );
  END IF;

  -- Verified: consume OTP atomically and issue tracking session in the same txn.
  DELETE FROM public.customer_tracking_otp WHERE identifier = v_identifier;

  INSERT INTO public.customer_tracking_sessions (token_hash, identifier, expires_at)
  VALUES (pg_catalog.lower(p_session_token_hash), v_identifier, v_now + interval '45 minutes');

  RETURN pg_catalog.jsonb_build_object(
    'verified', true,
    'expires_in_minutes', 45
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_and_consume_tracking_otp(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_and_consume_tracking_otp(text, text, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. F-05: Shared PostgreSQL Rate-Limit Store & RPCs for Worker Endpoints
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.worker_ip_rate_limits (
  scope TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  blocked_until TIMESTAMPTZ,
  PRIMARY KEY (scope, ip_hash)
);

REVOKE ALL ON TABLE public.worker_ip_rate_limits FROM PUBLIC, anon, authenticated;
ALTER TABLE public.worker_ip_rate_limits ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.check_worker_rate_limit(
  p_scope TEXT,
  p_ip_hash TEXT,
  p_window_seconds INTEGER,
  p_max_requests INTEGER,
  p_increment BOOLEAN DEFAULT true
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_row public.worker_ip_rate_limits%ROWTYPE;
  v_window INTERVAL;
  v_retry INTEGER;
BEGIN
  IF p_scope IS NULL OR pg_catalog.btrim(p_scope) = ''
     OR p_ip_hash IS NULL OR pg_catalog.btrim(p_ip_hash) = ''
     OR p_window_seconds <= 0 OR p_max_requests <= 0 THEN
    RAISE EXCEPTION 'Invalid rate-limit arguments.' USING ERRCODE = '22023';
  END IF;

  v_window := pg_catalog.make_interval(secs => p_window_seconds);

  INSERT INTO public.worker_ip_rate_limits (scope, ip_hash, request_count, window_started_at, failed_count, blocked_until)
  VALUES (p_scope, p_ip_hash, 0, v_now, 0, NULL)
  ON CONFLICT (scope, ip_hash) DO NOTHING;

  SELECT * INTO v_row
  FROM public.worker_ip_rate_limits
  WHERE scope = p_scope AND ip_hash = p_ip_hash
  FOR UPDATE;

  IF v_row.blocked_until IS NOT NULL AND v_row.blocked_until > v_now THEN
    v_retry := GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM (v_row.blocked_until - v_now)))::integer);
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'BLOCKED',
      'retry_after_seconds', v_retry,
      'count', v_row.request_count
    );
  END IF;

  IF v_row.window_started_at <= v_now - v_window THEN
    v_row.request_count := CASE WHEN p_increment THEN 1 ELSE 0 END;
    v_row.window_started_at := v_now;
  ELSIF p_increment THEN
    v_row.request_count := v_row.request_count + 1;
  END IF;

  UPDATE public.worker_ip_rate_limits
  SET
    request_count = v_row.request_count,
    window_started_at = v_row.window_started_at
  WHERE scope = p_scope AND ip_hash = p_ip_hash;

  IF v_row.request_count > p_max_requests THEN
    v_retry := GREATEST(1, pg_catalog.ceil(EXTRACT(EPOCH FROM ((v_row.window_started_at + v_window) - v_now)))::integer);
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'reason', 'RATE_LIMIT_EXCEEDED',
      'retry_after_seconds', v_retry,
      'count', v_row.request_count
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'allowed', true,
    'reason', NULL,
    'retry_after_seconds', 0,
    'count', v_row.request_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_worker_rate_limit(text, text, integer, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_worker_rate_limit(text, text, integer, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.record_worker_failed_attempt(
  p_scope TEXT,
  p_ip_hash TEXT,
  p_max_failures INTEGER,
  p_block_seconds INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_row public.worker_ip_rate_limits%ROWTYPE;
  v_next_failed INTEGER;
  v_blocked_until TIMESTAMPTZ;
BEGIN
  IF p_scope IS NULL OR pg_catalog.btrim(p_scope) = ''
     OR p_ip_hash IS NULL OR pg_catalog.btrim(p_ip_hash) = ''
     OR p_max_failures <= 0 OR p_block_seconds <= 0 THEN
    RAISE EXCEPTION 'Invalid failure-tracking arguments.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.worker_ip_rate_limits (scope, ip_hash, request_count, window_started_at, failed_count, blocked_until)
  VALUES (p_scope, p_ip_hash, 0, v_now, 0, NULL)
  ON CONFLICT (scope, ip_hash) DO NOTHING;

  SELECT * INTO v_row
  FROM public.worker_ip_rate_limits
  WHERE scope = p_scope AND ip_hash = p_ip_hash
  FOR UPDATE;

  IF v_row.blocked_until IS NOT NULL AND v_row.blocked_until <= v_now THEN
    v_next_failed := 1;
    v_blocked_until := NULL;
  ELSE
    v_next_failed := v_row.failed_count + 1;
    v_blocked_until := v_row.blocked_until;
  END IF;

  IF v_next_failed >= p_max_failures THEN
    v_blocked_until := v_now + pg_catalog.make_interval(secs => p_block_seconds);
  END IF;

  UPDATE public.worker_ip_rate_limits
  SET failed_count = v_next_failed, blocked_until = v_blocked_until
  WHERE scope = p_scope AND ip_hash = p_ip_hash;

  RETURN pg_catalog.jsonb_build_object(
    'failed_count', v_next_failed,
    'blocked', v_blocked_until IS NOT NULL AND v_blocked_until > v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_worker_failed_attempt(text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_worker_failed_attempt(text, text, integer, integer) TO service_role;
