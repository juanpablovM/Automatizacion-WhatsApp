-- CRM 1.2c T8 (S2, S4, S7): private, read-only lifecycle classification.
--
-- This is the first lifecycle operation for future wrappers. For every valid
-- request it acquires the existing event advisory lock and then the opportunity
-- advisory lock before reading the inbox or T7 storage. Both are transaction-
-- scoped real PostgreSQL locks and remain held for later authoritative reads
-- and T9 revalidation/writes in the caller's transaction.
--
-- No route, receipt, cursor, ledger, block, eligibility, or business write is
-- performed here. T9 consumes candidates; T10 records and recovers holds.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_classify(
  p_event_id TEXT,
  p_body_sha256 TEXT,
  p_event_type TEXT,
  p_contact_id TEXT,
  p_opportunity_id UUID,
  p_opportunity_version BIGINT,
  p_quote_id UUID
)
RETURNS TABLE (
  classification TEXT,
  http_status INTEGER,
  response JSONB,
  expected_opportunity_version BIGINT,
  replayed BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_receipt crm_inbound_events%ROWTYPE;
  v_prior_block crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_active_block crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_cursor crm_opportunity_lifecycle_cursors%ROWTYPE;
  v_event_version crm_opportunity_lifecycle_versions%ROWTYPE;
  v_slot crm_opportunity_lifecycle_versions%ROWTYPE;
  v_blocked_slot crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_expected BIGINT;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = ''
     OR p_body_sha256 IS NULL OR p_body_sha256 !~ '^[0-9a-f]{64}$'
     OR p_event_type IS NULL
     OR p_event_type NOT IN ('opportunity.quote_sent', 'opportunity.closed', 'opportunity.reopened')
     OR p_contact_id IS NULL OR btrim(p_contact_id) = ''
     OR p_opportunity_id IS NULL
     OR p_opportunity_version IS NULL OR p_opportunity_version < 1
     OR ((p_event_type = 'opportunity.quote_sent') IS DISTINCT FROM (p_quote_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_classify: invalid arguments';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('crm-inbound-event:' || p_event_id, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'crm-opportunity-lifecycle:' || p_opportunity_id::text, 0
  ));

  SELECT e.* INTO v_receipt
  FROM crm_inbound_events e
  WHERE e.event_id = p_event_id;
  IF FOUND THEN
    IF v_receipt.body_sha256 = p_body_sha256 THEN
      RETURN QUERY SELECT 'terminal_replay'::TEXT, v_receipt.http_status,
        v_receipt.response, NULL::BIGINT, TRUE;
    ELSE
      RETURN QUERY SELECT 'event_conflict'::TEXT, 409,
        jsonb_build_object('error', 'event_conflict', 'event_id', p_event_id), NULL::BIGINT, FALSE;
    END IF;
    RETURN;
  END IF;

  SELECT b.* INTO v_prior_block
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.event_id = p_event_id
  ORDER BY b.id
  LIMIT 1;
  IF FOUND AND (
    v_prior_block.body_sha256 <> p_body_sha256
    OR v_prior_block.event_type <> p_event_type
    OR v_prior_block.contact_id <> p_contact_id
    OR v_prior_block.crm_opportunity_id <> p_opportunity_id
    OR v_prior_block.opportunity_version <> p_opportunity_version
    OR v_prior_block.crm_quote_id IS DISTINCT FROM p_quote_id
  ) THEN
    RETURN QUERY SELECT 'event_conflict'::TEXT, 409,
      jsonb_build_object('error', 'event_conflict', 'event_id', p_event_id), NULL::BIGINT, FALSE;
    RETURN;
  END IF;

  SELECT b.* INTO v_active_block
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.event_id = p_event_id AND b.resolved_at IS NULL
  ORDER BY b.id DESC
  LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT 'blocked_event'::TEXT, v_active_block.http_status,
      v_active_block.response, NULL::BIGINT, FALSE;
    RETURN;
  END IF;

  SELECT v.* INTO v_event_version
  FROM crm_opportunity_lifecycle_versions v
  WHERE v.event_id = p_event_id;
  IF FOUND THEN
    IF v_event_version.body_sha256 <> p_body_sha256
       OR v_event_version.event_type <> p_event_type
       OR v_event_version.crm_opportunity_id <> p_opportunity_id
       OR v_event_version.opportunity_version <> p_opportunity_version
       OR v_event_version.crm_quote_id IS DISTINCT FROM p_quote_id THEN
      RETURN QUERY SELECT 'event_conflict'::TEXT, 409,
        jsonb_build_object('error', 'event_conflict', 'event_id', p_event_id), NULL::BIGINT, FALSE;
    ELSE
      RETURN QUERY SELECT 'storage_inconsistent'::TEXT, 500,
        jsonb_build_object('error', 'lifecycle_storage_inconsistent', 'event_id', p_event_id), NULL::BIGINT, FALSE;
    END IF;
    RETURN;
  END IF;

  SELECT c.* INTO v_cursor
  FROM crm_opportunity_lifecycle_cursors c
  WHERE c.crm_opportunity_id = p_opportunity_id;
  v_expected := COALESCE(v_cursor.consumed_version, 0) + 1;

  IF p_opportunity_version > v_expected THEN
    RETURN QUERY SELECT 'opportunity_version_gap'::TEXT, 503,
      jsonb_build_object('error', 'opportunity_version_gap', 'event_id', p_event_id,
                         'expected_opportunity_version', v_expected), v_expected, FALSE;
    RETURN;
  END IF;

  IF p_opportunity_version < v_expected THEN
    SELECT v.* INTO v_slot
    FROM crm_opportunity_lifecycle_versions v
    WHERE v.crm_opportunity_id = p_opportunity_id
      AND v.opportunity_version = p_opportunity_version;
    IF FOUND AND v_slot.event_id <> p_event_id THEN
      RETURN QUERY SELECT 'opportunity_version_conflict'::TEXT, 409,
        jsonb_build_object('error', 'opportunity_version_conflict', 'event_id', p_event_id,
                           'opportunity_version', p_opportunity_version), v_expected, FALSE;
    ELSE
      RETURN QUERY SELECT 'storage_inconsistent'::TEXT, 500,
        jsonb_build_object('error', 'lifecycle_storage_inconsistent', 'event_id', p_event_id),
        v_expected, FALSE;
    END IF;
    RETURN;
  END IF;

  SELECT b.* INTO v_blocked_slot
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.crm_opportunity_id = p_opportunity_id
    AND b.opportunity_version = v_expected
    AND b.resolved_at IS NULL
    AND b.block_kind IN ('transient', 'permanent')
    AND b.event_id <> p_event_id
  LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT 'blocked_slot'::TEXT, NULL::INTEGER, NULL::JSONB, v_expected, FALSE;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'next_version_candidate'::TEXT, NULL::INTEGER, NULL::JSONB, v_expected, FALSE;
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_classify(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
) FROM PUBLIC;

COMMIT;
