-- Rollback of 071: drops the entrypoint, the collision trigger and the
-- route role's grant, and restores the 064 helper and the 069 wrapper
-- verbatim. Refuses while a not_reopenable block exists (069 cannot read it
-- back as a final answer).

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm_opportunity_lifecycle_blocks WHERE reason = 'not_reopenable') THEN
    RAISE EXCEPTION '071 down: not_reopenable lifecycle blocks exist';
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_crm_inbound_events_refuse_lifecycle_collision ON crm_inbound_events;
DROP FUNCTION IF EXISTS crm_inbound_events_refuse_lifecycle_collision();
DROP FUNCTION IF EXISTS crm_inbound_apply_opportunity_lifecycle(
  TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, UUID, TEXT, BIGINT, TIMESTAMPTZ
);
-- The role is cluster-wide and may be granted to a login role; it is left in
-- place (it owns nothing and holds no other privilege).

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

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_apply_reopened(
  p_event_id TEXT,
  p_body_sha256 TEXT,
  p_id_prefix TEXT,
  p_contact_ref TEXT,
  p_opportunity_id UUID,
  p_crm_seller_id UUID,
  p_opportunity_version BIGINT,
  p_occurred_at TIMESTAMPTZ,
  p_recovery_authorized BOOLEAN DEFAULT FALSE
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
  v_active_block crm_opportunity_lifecycle_blocks%ROWTYPE;
  v_recovery BOOLEAN := FALSE;
  v_gate RECORD;
  v_verdict RECORD;
  v_contact crm_contacts%ROWTYPE;
  v_leases BIGINT[];
  v_result RECORD;
  v_closure crm_opportunity_closures%ROWTYPE;
  v_written INTEGER;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = ''
     OR p_body_sha256 IS NULL OR p_body_sha256 !~ '^[0-9a-f]{64}$'
     OR p_id_prefix IS NULL OR p_id_prefix !~ '^[a-z0-9]{1,16}$'
     OR p_contact_ref IS NULL OR btrim(p_contact_ref) = ''
     OR p_opportunity_id IS NULL
     OR p_opportunity_version IS NULL OR p_opportunity_version < 1
     OR p_occurred_at IS NULL OR p_recovery_authorized IS NULL THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_apply_reopened: invalid arguments';
  END IF;

  -- Terminal exact replay/conflict wins before any diagnosis (061 locks).
  SELECT c.* INTO v_class FROM crm_opportunity_lifecycle_classify(
    p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
    p_opportunity_id, p_opportunity_version, NULL
  ) c;
  IF v_class.classification NOT IN (
    'next_version_candidate', 'opportunity_version_gap', 'blocked_event'
  ) THEN
    RETURN QUERY SELECT v_class.classification, v_class.http_status,
      v_class.response, v_class.replayed, FALSE;
    RETURN;
  END IF;

  IF v_class.classification = 'blocked_event' THEN
    SELECT b.* INTO v_active_block
    FROM crm_opportunity_lifecycle_blocks b
    WHERE b.event_id = p_event_id AND b.resolved_at IS NULL
    ORDER BY b.id DESC LIMIT 1;
    -- Only a gap continues normally; only an authorized retry of a transient
    -- business block is re-evaluated (064 rejects anything else again).
    IF FOUND AND v_active_block.block_kind = 'transient' AND p_recovery_authorized THEN
      v_recovery := TRUE;
    ELSIF NOT FOUND OR v_active_block.block_kind <> 'gap' THEN
      RETURN QUERY SELECT v_class.classification, v_class.http_status,
        v_class.response, v_class.replayed, FALSE;
      RETURN;
    END IF;
  END IF;

  -- The version gate comes first: a missing earlier version (for example the
  -- close) must never be diagnosed as a business refusal.
  IF NOT v_recovery THEN
    SELECT g.* INTO v_gate FROM crm_opportunity_lifecycle_hold_gap(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL
    ) g;
    IF v_gate.classification NOT IN ('gap_ready', 'next_version_candidate') THEN
      RETURN QUERY SELECT v_gate.classification, v_gate.http_status,
        v_gate.response, v_gate.replayed, FALSE;
      RETURN;
    END IF;
  END IF;

  -- 068 lock order: chat-authority of the event contact, then the live
  -- leases, conversation ownership rows and leads of this opportunity.
  SELECT e.* INTO v_verdict FROM crm_opportunity_reopen_eligibility(
    p_id_prefix, p_contact_ref, p_opportunity_id, p_crm_seller_id
  ) e;
  IF v_verdict.contact_id IS NOT NULL THEN
    SELECT ct.* INTO v_contact FROM crm_contacts ct WHERE ct.id = v_verdict.contact_id;
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'chat-authority:' || v_contact.source_number_id::TEXT || ':' || v_contact.phone_number, 0
    ));

    SELECT COALESCE(array_agg(x.id ORDER BY x.id), ARRAY[]::BIGINT[]) INTO v_leases
    FROM (
      SELECT o.id
      FROM lead_chat_ownerships o
      JOIN leads l ON l.id = o.lead_id
      WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
        AND o.released_at IS NULL AND o.deleted_at IS NULL
      ORDER BY o.id
      FOR NO KEY UPDATE OF o
    ) x;

    PERFORM 1
    FROM crm_conversation_ownership cco
    WHERE cco.conversation_id IN (
      SELECT COALESCE(o.conversation_id, crm_lead_conversation_id(o.lead_id))
      FROM lead_chat_ownerships o
      WHERE o.id = ANY (v_leases)
      UNION
      SELECT crm_lead_conversation_id(l.id)
      FROM leads l
      WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
    )
    ORDER BY cco.conversation_id
    FOR NO KEY UPDATE;

    PERFORM 1
    FROM leads l
    WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
    ORDER BY l.id
    FOR NO KEY UPDATE;

    -- The authoritative evaluation, under the locks. The pointer read here is
    -- the compare-and-set witness for the link write below.
    SELECT ct.* INTO v_contact FROM crm_contacts ct WHERE ct.id = v_verdict.contact_id;
    SELECT e.* INTO v_verdict FROM crm_opportunity_reopen_eligibility(
      p_id_prefix, p_contact_ref, p_opportunity_id, p_crm_seller_id
    ) e;
  END IF;

  IF v_recovery THEN
    SELECT r.* INTO v_result FROM crm_opportunity_lifecycle_recover_reopened(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL, TRUE, v_verdict.error IS NULL
    ) r;
  ELSIF v_verdict.error IN ('contact_mismatch', 'identity_conflict', 'invalid_seller') THEN
    RETURN QUERY SELECT b.classification, b.http_status, b.response, b.replayed, FALSE
    FROM crm_opportunity_lifecycle_block_reopened(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL, v_verdict.error
    ) b;
    RETURN;
  ELSIF v_verdict.error IS NOT NULL THEN
    -- not_reopenable: no 064 reason exists for it; nonfinal, nothing written.
    RETURN QUERY SELECT v_verdict.error, 422,
      jsonb_build_object('error', v_verdict.error, 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  ELSIF v_gate.classification = 'gap_ready' THEN
    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finish_gap(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL, TRUE
    ) f;
  ELSE
    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finalize(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL
    ) f;
  END IF;

  IF v_result.apply_effects THEN
    DELETE FROM crm_opportunity_closures c
    WHERE c.crm_opportunity_id = p_opportunity_id AND c.outcome = 'lost'
    RETURNING c.* INTO v_closure;
    IF v_closure.crm_opportunity_id IS NULL THEN
      RAISE EXCEPTION 'crm_opportunity_lifecycle_apply_reopened: closure invariant failed';
    END IF;

    INSERT INTO crm_opportunity_reopenings (
      crm_opportunity_id, contact_id, event_id, opportunity_version, body_sha256,
      crm_seller_id, seller_id, reopened_at, closed_outcome, closed_at,
      closed_event_id, closed_version
    ) VALUES (
      p_opportunity_id, v_contact.id, p_event_id, p_opportunity_version, p_body_sha256,
      p_crm_seller_id, v_verdict.seller_id, p_occurred_at, v_closure.outcome, v_closure.closed_at,
      v_closure.event_id, v_closure.opportunity_version
    );

    -- S5: the same opportunity is the contact's open link again, with the
    -- reopen seller and a new linked_at. Compare-and-set against the pointer
    -- read under the locks: a concurrent link aborts with nothing written.
    UPDATE crm_contacts ct
    SET crm_opportunity_id = p_opportunity_id,
        crm_opportunity_seller_id = v_verdict.seller_id,
        crm_opportunity_linked_at = NOW(),
        updated_at = NOW()
    WHERE ct.id = v_contact.id
      AND ct.crm_opportunity_id IS NOT DISTINCT FROM v_contact.crm_opportunity_id
      AND ct.crm_opportunity_linked_at IS NOT DISTINCT FROM v_contact.crm_opportunity_linked_at;
    GET DIAGNOSTICS v_written = ROW_COUNT;
    IF v_written <> 1 THEN
      RAISE EXCEPTION '%: contact link changed while applying; retry', 'crm_opportunity_lifecycle_apply_reopened'
        USING ERRCODE = 'serialization_failure';
    END IF;

    INSERT INTO audit_logs (
      event_name, entity_type, entity_id, actor_type, actor_id, result, before_payload, after_payload, metadata
    ) VALUES (
      'crm_contact_opportunity_reopened', 'crm_contact', v_contact.id, 'system', 'crm-inbound-events', 'applied',
      jsonb_build_object('crm_opportunity_id', v_contact.crm_opportunity_id,
                         'seller_id', v_contact.crm_opportunity_seller_id),
      jsonb_build_object('crm_opportunity_id', p_opportunity_id, 'seller_id', v_verdict.seller_id),
      jsonb_build_object('crm_event_id', p_event_id, 'crm_seller_id', p_crm_seller_id,
                         'opportunity_version', p_opportunity_version)
    );
  END IF;

  RETURN QUERY SELECT v_result.classification, v_result.http_status,
    v_result.response, v_result.replayed, v_result.apply_effects;
END;
$$;

COMMIT;
