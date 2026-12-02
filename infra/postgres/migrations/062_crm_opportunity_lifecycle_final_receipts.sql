-- CRM 1.2c T9 (S3, S4, S7): atomic final receipt and version consumption.
--
-- Future closed wrappers call the T8 classifier first, perform authoritative
-- eligibility reads under its real transaction locks, then call this function.
-- finalize reuses the classifier to revalidate under the same re-entrant event-
-- first/opportunity-second locks. Caller business effects must follow in that
-- SAME transaction so their failure rolls back cursor, ledger, and receipt.
-- The database owner is not constrained by ACLs; runtime wiring remains later.
--
-- Only next_version_candidate writes. Replay, conflicts, gaps, blocked states,
-- and bound-contact mismatch return without storage or inbox changes. T10 owns
-- non-final journal creation, authorization, and recovery.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_finalize(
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
  replayed BOOLEAN,
  apply_effects BOOLEAN
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_class RECORD;
  v_cursor crm_opportunity_lifecycle_cursors%ROWTYPE;
  v_result TEXT;
  v_response JSONB;
BEGIN
  SELECT c.* INTO v_class
  FROM crm_opportunity_lifecycle_classify(
    p_event_id, p_body_sha256, p_event_type, p_contact_id,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) c;

  IF v_class.classification <> 'next_version_candidate' THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, v_class.replayed, FALSE;
    RETURN;
  END IF;

  -- The stored binding is immutable ordering identity, not authoritative CRM
  -- eligibility. A future wrapper verifies current identity before this call.
  SELECT c.* INTO v_cursor
  FROM crm_opportunity_lifecycle_cursors c
  WHERE c.crm_opportunity_id = p_opportunity_id;
  IF FOUND AND v_cursor.contact_id <> p_contact_id THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;

  v_result := 'applied';
  IF p_event_type = 'opportunity.quote_sent' AND EXISTS (
    SELECT 1
    FROM crm_opportunity_lifecycle_versions v
    WHERE v.crm_opportunity_id = p_opportunity_id
      AND v.crm_quote_id = p_quote_id
  ) THEN
    v_result := 'ignored_stale';
  END IF;

  IF v_cursor.crm_opportunity_id IS NULL THEN
    INSERT INTO crm_opportunity_lifecycle_cursors (
      crm_opportunity_id, contact_id, consumed_version
    ) VALUES (p_opportunity_id, p_contact_id, p_opportunity_version);
  ELSE
    UPDATE crm_opportunity_lifecycle_cursors c
    SET consumed_version = p_opportunity_version
    WHERE c.crm_opportunity_id = p_opportunity_id;
  END IF;

  INSERT INTO crm_opportunity_lifecycle_versions (
    crm_opportunity_id, opportunity_version, event_id, event_type,
    body_sha256, crm_quote_id, result
  ) VALUES (
    p_opportunity_id, p_opportunity_version, p_event_id, p_event_type,
    p_body_sha256, p_quote_id, v_result
  );

  v_response := jsonb_build_object(
    'event_id', p_event_id,
    'result', v_result,
    'opportunity_version', p_opportunity_version
  );
  INSERT INTO crm_inbound_events (
    event_id, event_type, body_sha256, http_status, response, lead_id, conversation_id
  ) VALUES (
    p_event_id, p_event_type, p_body_sha256, 200, v_response, NULL, NULL
  );

  RETURN QUERY SELECT v_result, 200, v_response, FALSE, (v_result = 'applied');
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_finalize(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
) FROM PUBLIC;

COMMIT;
