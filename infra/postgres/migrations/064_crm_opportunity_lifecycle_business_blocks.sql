-- CRM 1.2c T11 (S4, S7): private business-condition blocks and recovery.
--
-- Diagnosis enters through T10 hold_gap, which acquires the T8 event-first and
-- opportunity-second transaction locks and gives terminal receipts precedence.
-- A mature exact gap is resolved only when its separate business-condition row
-- is inserted with the original identity and bytes. The historical gap remains.
--
-- Recovery accepts trusted private decisions from a future T4 wrapper, not
-- proof of permission or CRM truth. T4 must verify current identity, seller and
-- link state under the already-held locks. Operator audit remains in the CRM;
-- no custom authentication/authorization metadata is stored here.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_block_reopened(
  p_event_id TEXT, p_body_sha256 TEXT, p_event_type TEXT, p_contact_id TEXT,
  p_opportunity_id UUID, p_opportunity_version BIGINT, p_quote_id UUID,
  p_reason TEXT
)
RETURNS TABLE (
  classification TEXT, http_status INTEGER, response JSONB,
  replayed BOOLEAN, apply_effects BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_entry RECORD;
  v_gap crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_kind TEXT;
  v_status INTEGER;
  v_response JSONB;
  v_updated INTEGER;
BEGIN
  IF p_event_type IS DISTINCT FROM 'opportunity.reopened'
     OR p_quote_id IS NOT NULL
     OR p_reason IS NULL
     OR p_reason NOT IN ('identity_conflict', 'invalid_seller', 'contact_mismatch') THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_block_reopened: invalid arguments';
  END IF;

  SELECT g.* INTO v_entry FROM crm_opportunity_lifecycle_hold_gap(
    p_event_id, p_body_sha256, p_event_type, p_contact_id,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) g;

  -- This preserves terminal replay and an existing business diagnosis exactly,
  -- even when a caller supplies another otherwise allowed reason.
  IF v_entry.classification NOT IN ('next_version_candidate', 'gap_ready') THEN
    RETURN QUERY SELECT v_entry.classification, v_entry.http_status,
      v_entry.response, v_entry.replayed, FALSE;
    RETURN;
  END IF;

  v_kind := CASE WHEN p_reason = 'contact_mismatch' THEN 'permanent' ELSE 'transient' END;
  v_status := CASE WHEN p_reason = 'identity_conflict' THEN 409 ELSE 422 END;
  v_response := jsonb_build_object('error', p_reason, 'event_id', p_event_id);

  IF v_entry.classification = 'gap_ready' THEN
    SELECT b.* INTO v_gap
    FROM crm_opportunity_lifecycle_blocks b
    WHERE b.event_id = p_event_id
      AND b.event_type = p_event_type
      AND b.body_sha256 = p_body_sha256
      AND b.contact_id = p_contact_id
      AND b.crm_opportunity_id = p_opportunity_id
      AND b.opportunity_version = p_opportunity_version
      AND b.crm_quote_id IS NOT DISTINCT FROM p_quote_id
      AND b.block_kind = 'gap'
      AND b.resolved_at IS NULL
    ORDER BY b.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'crm_opportunity_lifecycle_block_reopened: ready gap missing';
    END IF;

    UPDATE crm_opportunity_lifecycle_blocks b
    SET resolved_at = NOW(), resolution = 'transitioned_to_business_block'
    WHERE b.id = v_gap.id AND b.resolved_at IS NULL AND b.block_kind = 'gap';
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated <> 1 THEN
      RAISE EXCEPTION 'crm_opportunity_lifecycle_block_reopened: ready gap changed';
    END IF;
  END IF;

  INSERT INTO crm_opportunity_lifecycle_blocks (
    event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
    opportunity_version, crm_quote_id, block_kind, reason, http_status, response
  ) VALUES (
    p_event_id, p_event_type, p_body_sha256, p_contact_id, p_opportunity_id,
    p_opportunity_version, p_quote_id, v_kind, p_reason, v_status, v_response
  );

  RETURN QUERY SELECT 'blocked_event'::TEXT, v_status, v_response, FALSE, FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_recover_reopened(
  p_event_id TEXT, p_body_sha256 TEXT, p_event_type TEXT, p_contact_id TEXT,
  p_opportunity_id UUID, p_opportunity_version BIGINT, p_quote_id UUID,
  p_recovery_authorized BOOLEAN, p_rechecked_eligible BOOLEAN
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
  v_result RECORD;
BEGIN
  IF p_event_type IS DISTINCT FROM 'opportunity.reopened'
     OR p_quote_id IS NOT NULL
     OR p_recovery_authorized IS NULL
     OR p_rechecked_eligible IS NULL THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_recover_reopened: invalid arguments';
  END IF;

  SELECT c.* INTO v_class FROM crm_opportunity_lifecycle_classify(
    p_event_id, p_body_sha256, p_event_type, p_contact_id,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) c;
  IF v_class.classification <> 'blocked_event' THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, v_class.replayed, FALSE;
    RETURN;
  END IF;

  SELECT b.* INTO v_block
  FROM crm_opportunity_lifecycle_blocks b
  WHERE b.event_id = p_event_id AND b.resolved_at IS NULL
  ORDER BY b.id DESC LIMIT 1;
  IF NOT FOUND
     OR v_block.block_kind <> 'transient'
     OR v_block.reason NOT IN ('identity_conflict', 'invalid_seller')
     OR NOT p_recovery_authorized
     OR NOT p_rechecked_eligible THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, FALSE, FALSE;
    RETURN;
  END IF;

  BEGIN
    UPDATE crm_opportunity_lifecycle_blocks b
    SET resolved_at = NOW(), resolution = 'trusted_eligible_recovery'
    WHERE b.id = v_block.id AND b.resolved_at IS NULL;

    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finalize(
      v_block.event_id, v_block.body_sha256, v_block.event_type,
      v_block.contact_id, v_block.crm_opportunity_id,
      v_block.opportunity_version, v_block.crm_quote_id
    ) f;
    IF v_result.classification <> 'applied' THEN
      RAISE EXCEPTION USING ERRCODE = 'T11RJ', MESSAGE = 'structured finalization rejection';
    END IF;
  EXCEPTION WHEN SQLSTATE 'T11RJ' THEN
    RETURN QUERY SELECT v_result.classification, v_result.http_status,
      v_result.response, v_result.replayed, FALSE;
    RETURN;
  END;

  RETURN QUERY SELECT v_result.classification, v_result.http_status,
    v_result.response, v_result.replayed, v_result.apply_effects;
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_block_reopened(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, TEXT
) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_recover_reopened(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, BOOLEAN, BOOLEAN
) FROM PUBLIC;

COMMIT;
