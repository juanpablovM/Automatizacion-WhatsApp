-- CRM 1.2c T10 revised (S4, S7): private gap-only hold and retry.
--
-- hold_gap enters through T8 classification, acquiring the real event-first and
-- opportunity-second locks before reading or pinning a gap. A ready exact gap
-- is exposed without mutation. finish_gap accepts only a private trusted
-- eligibility decision from a future authoritative wrapper under those same
-- caller-transaction locks; it records no network/auth metadata.
--
-- Business-condition blockers and recovery move to T11. No legacy/runtime or
-- business effects are introduced here.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_hold_gap(
  p_event_id TEXT, p_body_sha256 TEXT, p_event_type TEXT, p_contact_id TEXT,
  p_opportunity_id UUID, p_opportunity_version BIGINT, p_quote_id UUID
)
RETURNS TABLE (
  classification TEXT, http_status INTEGER, response JSONB,
  replayed BOOLEAN, apply_effects BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_class RECORD;
  v_block crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_competing crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_expected BIGINT;
  v_response JSONB;
BEGIN
  SELECT c.* INTO v_class FROM crm_opportunity_lifecycle_classify(
    p_event_id, p_body_sha256, p_event_type, p_contact_id,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) c;

  IF v_class.classification = 'opportunity_version_gap' THEN
    INSERT INTO crm_opportunity_lifecycle_blocks (
      event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
      opportunity_version, crm_quote_id, block_kind, reason, http_status, response
    ) VALUES (
      p_event_id, p_event_type, p_body_sha256, p_contact_id, p_opportunity_id,
      p_opportunity_version, p_quote_id, 'gap', 'opportunity_version_gap',
      v_class.http_status, v_class.response
    );
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, FALSE, FALSE;
    RETURN;
  END IF;

  IF v_class.classification <> 'blocked_event' THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, v_class.replayed, FALSE;
    RETURN;
  END IF;

  SELECT b.* INTO v_block
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.event_id = p_event_id AND b.resolved_at IS NULL
  ORDER BY b.id DESC LIMIT 1;
  IF NOT FOUND OR v_block.block_kind <> 'gap' THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, FALSE, FALSE;
    RETURN;
  END IF;

  SELECT COALESCE(c.consumed_version, 0) + 1 INTO v_expected
  FROM (SELECT 1) seed
  LEFT JOIN crm_opportunity_lifecycle_cursors c
    ON c.crm_opportunity_id = p_opportunity_id;

  IF p_opportunity_version > v_expected THEN
    v_response := jsonb_build_object(
      'error', 'opportunity_version_gap', 'event_id', p_event_id,
      'expected_opportunity_version', v_expected
    );
    RETURN QUERY SELECT 'opportunity_version_gap'::TEXT, 503, v_response, FALSE, FALSE;
    RETURN;
  ELSIF p_opportunity_version < v_expected THEN
    RETURN QUERY SELECT 'opportunity_version_conflict'::TEXT, 409,
      jsonb_build_object('error', 'opportunity_version_conflict',
                         'event_id', p_event_id,
                         'opportunity_version', p_opportunity_version), FALSE, FALSE;
    RETURN;
  END IF;

  SELECT b.* INTO v_competing
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.crm_opportunity_id = p_opportunity_id
    AND b.opportunity_version = p_opportunity_version
    AND b.event_id <> p_event_id
    AND b.resolved_at IS NULL
    AND b.block_kind IN ('transient', 'permanent')
  LIMIT 1;
  IF FOUND THEN
    RETURN QUERY SELECT 'opportunity_version_conflict'::TEXT, 409,
      jsonb_build_object('error', 'opportunity_version_conflict',
                         'event_id', p_event_id,
                         'opportunity_version', p_opportunity_version), FALSE, FALSE;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'gap_ready'::TEXT, NULL::INTEGER,
    jsonb_build_object('event_id', p_event_id, 'result', 'gap_ready',
                       'expected_opportunity_version', v_expected), FALSE, FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_finish_gap(
  p_event_id TEXT, p_body_sha256 TEXT, p_event_type TEXT, p_contact_id TEXT,
  p_opportunity_id UUID, p_opportunity_version BIGINT, p_quote_id UUID,
  p_rechecked_eligible BOOLEAN
)
RETURNS TABLE (
  classification TEXT, http_status INTEGER, response JSONB,
  replayed BOOLEAN, apply_effects BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_ready RECORD;
  v_block crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_result RECORD;
BEGIN
  IF p_rechecked_eligible IS NULL THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_finish_gap: invalid arguments';
  END IF;

  SELECT g.* INTO v_ready FROM crm_opportunity_lifecycle_hold_gap(
    p_event_id, p_body_sha256, p_event_type, p_contact_id,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) g;
  IF v_ready.classification <> 'gap_ready' OR NOT p_rechecked_eligible THEN
    RETURN QUERY SELECT v_ready.classification, v_ready.http_status,
      v_ready.response, v_ready.replayed, FALSE;
    RETURN;
  END IF;

  SELECT b.* INTO v_block
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.event_id = p_event_id
    AND b.resolved_at IS NULL
    AND b.block_kind = 'gap'
  ORDER BY b.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_finish_gap: ready gap missing';
  END IF;

  BEGIN
    UPDATE crm_opportunity_lifecycle_blocks b
    SET resolved_at = NOW(), resolution = 'gap_eligible_finalization'
    WHERE b.id = v_block.id;
    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finalize(
      p_event_id, p_body_sha256, p_event_type, p_contact_id,
      p_opportunity_id, p_opportunity_version, p_quote_id
    ) f;
    IF v_result.classification NOT IN ('applied', 'ignored_stale') THEN
      RAISE EXCEPTION USING ERRCODE = 'T10RJ', MESSAGE = 'structured finalization rejection';
    END IF;
  EXCEPTION WHEN SQLSTATE 'T10RJ' THEN
    RETURN QUERY SELECT v_result.classification, v_result.http_status,
      v_result.response, v_result.replayed, FALSE;
    RETURN;
  END;

  RETURN QUERY SELECT v_result.classification, v_result.http_status,
    v_result.response, v_result.replayed, v_result.apply_effects;
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_hold_gap(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_finish_gap(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, BOOLEAN
) FROM PUBLIC;

COMMIT;
