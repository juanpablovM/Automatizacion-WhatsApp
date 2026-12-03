-- CRM 1.2c T5 (S2, S4, S6, S7): the closed route the crm-inbound-events
-- workflow uses for the three lifecycle events and the read-only reopen check,
-- with the answers agreed with the CRM on 2026-12-02
-- (.orca/drops/whatsapp-events-1.2c-crm-preactivation-reply.md).
--
-- Feature document: odd/tasks/crm-1-2c-opportunity-lifecycle.md (T5, L60).
--
-- 1. crm_opportunity_lifecycle_block_reopened (064) verbatim except that
--    not_reopenable is an allowed reason and, like contact_mismatch, a
--    permanent block (422, never recovered; the CRM reconciles).
-- 2. crm_opportunity_lifecycle_apply_reopened (069) verbatim except that a
--    ready not_reopenable is journaled through (1) instead of answering a
--    nonfinal 422 with nothing written.
-- 3. crm_inbound_apply_opportunity_lifecycle: the single entrypoint. It
--    dispatches opportunity.quote_sent / closed / reopened to the 066-070
--    wrappers and opportunity.reopen_check to the read-only check (200 with
--    the eligibility body). A signed retry of the same event_id and bytes is
--    the recovery request (agreed point 3): reopened always runs with
--    p_recovery_authorized, so only a transient block re-evaluated eligible
--    under the locks is applied. A concurrency abort (serialization_failure,
--    deadlock_detected, lock_not_available) writes nothing and answers
--    503 {"error":"lifecycle_busy"[,"event_id"]} (agreed point 1); the CRM
--    resends the same bytes. SECURITY DEFINER with a pinned search_path.
-- 4. crm_lifecycle_route: a NOLOGIN role that may execute only (3). The
--    private primitives stay revoked from PUBLIC, so a login role granted
--    crm_lifecycle_route reaches them only through the entrypoint. No live
--    credential changes here: the workflow keeps its credential.
-- 5. A blocked lifecycle event_id cannot be taken by the legacy receivers:
--    crm_inbound_events refuses (under the shared crm-inbound-event lock every
--    receiver holds) a receipt whose event_id has a lifecycle journal entry of
--    another type or body. The legacy call fails and answers 503.
--
-- Down: infra/postgres/rollback/071_crm_inbound_opportunity_lifecycle.down.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 064 helper, verbatim except the not_reopenable reason.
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
     OR p_reason NOT IN ('identity_conflict', 'invalid_seller', 'contact_mismatch', 'not_reopenable') THEN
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

  v_kind := CASE WHEN p_reason IN ('contact_mismatch', 'not_reopenable') THEN 'permanent' ELSE 'transient' END;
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

-- 069 wrapper, verbatim except the not_reopenable branch.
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
  ELSIF v_verdict.error IS NOT NULL THEN
    -- 071: not_reopenable is journaled like contact_mismatch (a permanent
    -- block for reconciliation; the CRM agreed it on 2026-12-02).
    RETURN QUERY SELECT b.classification, b.http_status, b.response, b.replayed, FALSE
    FROM crm_opportunity_lifecycle_block_reopened(
      p_event_id, p_body_sha256, 'opportunity.reopened', p_contact_ref,
      p_opportunity_id, p_opportunity_version, NULL, v_verdict.error
    ) b;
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

CREATE OR REPLACE FUNCTION crm_inbound_apply_opportunity_lifecycle(
  p_event_type TEXT,
  p_event_id TEXT,
  p_body_sha256 TEXT,
  p_id_prefix TEXT,
  p_contact_ref TEXT,
  p_opportunity_id UUID,
  p_crm_seller_id UUID,
  p_quote_id UUID,
  p_outcome TEXT,
  p_opportunity_version BIGINT,
  p_occurred_at TIMESTAMPTZ
)
RETURNS TABLE (http_status INTEGER, response JSONB, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_result RECORD;
BEGIN
  IF p_event_type = 'opportunity.reopen_check' THEN
    BEGIN
      RETURN QUERY SELECT 200, crm_opportunity_reopen_check(
        p_id_prefix, p_contact_ref, p_opportunity_id, p_crm_seller_id
      ), FALSE;
      RETURN;
    EXCEPTION WHEN serialization_failure OR deadlock_detected OR lock_not_available THEN
      RETURN QUERY SELECT 503, jsonb_build_object('error', 'lifecycle_busy'), FALSE;
      RETURN;
    END;
  END IF;

  BEGIN
    IF p_event_type = 'opportunity.quote_sent' THEN
      SELECT r.* INTO v_result FROM crm_opportunity_lifecycle_apply_quote_sent(
        p_event_id, p_body_sha256, p_id_prefix, p_contact_ref, p_opportunity_id,
        p_quote_id, p_crm_seller_id, p_opportunity_version, p_occurred_at
      ) r;
    ELSIF p_event_type = 'opportunity.closed' THEN
      SELECT r.* INTO v_result FROM crm_opportunity_lifecycle_apply_closed(
        p_event_id, p_body_sha256, p_id_prefix, p_contact_ref, p_opportunity_id,
        p_outcome, p_crm_seller_id, p_opportunity_version, p_occurred_at
      ) r;
    ELSIF p_event_type = 'opportunity.reopened' THEN
      SELECT r.* INTO v_result FROM crm_opportunity_lifecycle_apply_reopened(
        p_event_id, p_body_sha256, p_id_prefix, p_contact_ref, p_opportunity_id,
        p_crm_seller_id, p_opportunity_version, p_occurred_at, TRUE
      ) r;
    ELSE
      RAISE EXCEPTION 'crm_inbound_apply_opportunity_lifecycle: unsupported type';
    END IF;
  EXCEPTION WHEN serialization_failure OR deadlock_detected OR lock_not_available THEN
    RETURN QUERY SELECT 503, jsonb_build_object('error', 'lifecycle_busy', 'event_id', p_event_id), FALSE;
    RETURN;
  END;

  RETURN QUERY SELECT v_result.http_status, v_result.response, COALESCE(v_result.replayed, FALSE);
END;
$$;

CREATE OR REPLACE FUNCTION crm_inbound_events_refuse_lifecycle_collision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM crm_opportunity_lifecycle_blocks b
    WHERE b.event_id = NEW.event_id
      AND (b.event_type IS DISTINCT FROM NEW.event_type OR b.body_sha256 IS DISTINCT FROM NEW.body_sha256)
  ) THEN
    RAISE EXCEPTION 'crm_inbound_events: event_id % belongs to a lifecycle event', NEW.event_id
      USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_crm_inbound_events_refuse_lifecycle_collision
BEFORE INSERT ON crm_inbound_events
FOR EACH ROW EXECUTE FUNCTION crm_inbound_events_refuse_lifecycle_collision();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'crm_lifecycle_route') THEN
    CREATE ROLE crm_lifecycle_route NOLOGIN;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_inbound_apply_opportunity_lifecycle(
  TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, UUID, TEXT, BIGINT, TIMESTAMPTZ
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION crm_inbound_apply_opportunity_lifecycle(
  TEXT, TEXT, TEXT, TEXT, TEXT, UUID, UUID, UUID, TEXT, BIGINT, TIMESTAMPTZ
) TO crm_lifecycle_route;
REVOKE EXECUTE ON FUNCTION crm_inbound_events_refuse_lifecycle_collision() FROM PUBLIC;

COMMIT;
