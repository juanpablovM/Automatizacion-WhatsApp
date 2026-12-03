-- Rollback of CRM 1.2c T14 claim guards: restores the 058 and 059 function
-- bodies verbatim and drops the 065 helpers. Roll the dispatcher workflow back
-- to the previous 04_complete_crm_event.sql first; it calls the verdict helper.
-- Parked 'local_identity_conflict' events stay parked (reconcile manually).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_inbound_apply_contact_event(
  p_event_id TEXT,
  p_body_sha256 TEXT,
  p_event_type TEXT,
  p_opportunity_id UUID,
  p_conversation_ref TEXT,
  p_conversation_id BIGINT,
  p_contact_ref TEXT,
  p_contact_id BIGINT,
  p_id_prefix TEXT,
  p_seller_id UUID,
  p_ownership_version BIGINT
)
RETURNS TABLE (http_status INTEGER, response JSONB, replayed BOOLEAN)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_stored crm_inbound_events%ROWTYPE;
  v_resolved RECORD;
  v_contact crm_contacts%ROWTYPE;
  v_link RECORD;
  v_seller sellers%ROWTYPE;
  v_conversation BIGINT;
  v_lead BIGINT;
  v_before BIGINT;
  v_after BIGINT;
  v_status INTEGER;
  v_response JSONB;
  v_inner_status INTEGER;
  v_inner_response JSONB;
BEGIN
  IF p_event_id IS NULL OR p_body_sha256 IS NULL OR p_body_sha256 !~ '^[0-9a-f]{64}$'
     OR p_event_type IS NULL
     OR p_event_type NOT IN ('chat.take', 'chat.release', 'contact.opportunity_linked')
     OR p_id_prefix IS NULL OR p_id_prefix !~ '^[a-z0-9]{1,16}$'
     OR p_seller_id IS NULL
     OR (p_event_type <> 'contact.opportunity_linked'
         AND (num_nonnulls(p_opportunity_id, p_conversation_ref, p_contact_ref) <> 1
              OR p_ownership_version IS NULL OR p_ownership_version < 0))
     OR (p_event_type = 'contact.opportunity_linked'
         AND (p_contact_ref IS NULL OR p_opportunity_id IS NULL OR p_conversation_ref IS NOT NULL)) THEN
    RAISE EXCEPTION 'crm_inbound_apply_contact_event: invalid arguments';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('crm-inbound-event:' || p_event_id, 0));

  SELECT e.* INTO v_stored FROM crm_inbound_events e WHERE e.event_id = p_event_id;
  IF FOUND THEN
    IF v_stored.body_sha256 = p_body_sha256 THEN
      RETURN QUERY SELECT v_stored.http_status, v_stored.response, TRUE;
    ELSE
      RETURN QUERY SELECT 409, jsonb_build_object('error', 'event_conflict', 'event_id', p_event_id), FALSE;
    END IF;
    RETURN;
  END IF;

  IF p_event_type = 'contact.opportunity_linked' THEN
    -- S7. Only this contact row is locked (concurrent links of one customer
    -- serialize here; the unique index serializes one opportunity).
    IF p_contact_id IS NOT NULL THEN
      SELECT ct.* INTO v_contact FROM crm_contacts ct WHERE ct.id = p_contact_id FOR UPDATE;
    END IF;
    IF v_contact.id IS NOT NULL THEN
      SELECT s.* INTO v_seller
      FROM sellers s
      WHERE s.crm_user_id = p_seller_id
        AND s.deleted_at IS NULL
        AND (s.is_active OR s.crm_is_admin)
      LIMIT 1;
      SELECT lk.* INTO v_link FROM crm_contact_open_link(v_contact.id) lk;
    END IF;

    IF v_contact.id IS NULL THEN
      v_status := 422;
      v_response := jsonb_build_object('error', 'unknown_contact', 'event_id', p_event_id);
    ELSIF v_seller.id IS NULL THEN
      v_status := 422;
      v_response := jsonb_build_object('error', 'invalid_seller', 'event_id', p_event_id);
    ELSIF (v_link.crm_opportunity_id IS NOT NULL AND v_link.crm_opportunity_id <> p_opportunity_id)
       OR EXISTS (
         SELECT 1 FROM crm_contacts o
         WHERE o.crm_opportunity_id = p_opportunity_id AND o.id <> v_contact.id
       )
       OR EXISTS (
         SELECT 1 FROM leads l
         WHERE l.crm_opportunity_id = p_opportunity_id
           AND l.deleted_at IS NULL
           AND (l.source_number_id IS DISTINCT FROM v_contact.source_number_id
                OR l.phone_number IS DISTINCT FROM v_contact.phone_number)
       ) THEN
      -- The customer holds another open opportunity, or this opportunity
      -- belongs to another customer.
      v_status := 409;
      v_response := jsonb_build_object('error', 'identity_conflict', 'event_id', p_event_id);
    ELSIF v_link.crm_opportunity_id = p_opportunity_id
          AND v_contact.crm_opportunity_seller_id IS NOT DISTINCT FROM v_seller.id THEN
      v_status := 200;
      v_response := jsonb_build_object('event_id', p_event_id, 'result', 'duplicate');
    ELSE
      UPDATE crm_contacts ct
      SET crm_opportunity_id = p_opportunity_id,
          crm_opportunity_seller_id = v_seller.id,
          crm_opportunity_linked_at = CASE
            WHEN v_link.crm_opportunity_id = p_opportunity_id THEN ct.crm_opportunity_linked_at
            ELSE NOW()
          END,
          updated_at = NOW()
      WHERE ct.id = v_contact.id;

      INSERT INTO audit_logs (
        event_name, entity_type, entity_id, actor_type, actor_id, result, before_payload, after_payload, metadata
      ) VALUES (
        'crm_contact_opportunity_linked', 'crm_contact', v_contact.id, 'system', 'crm-inbound-events', 'applied',
        jsonb_build_object('crm_opportunity_id', v_contact.crm_opportunity_id,
                           'seller_id', v_contact.crm_opportunity_seller_id),
        jsonb_build_object('crm_opportunity_id', p_opportunity_id, 'seller_id', v_seller.id),
        jsonb_build_object('crm_event_id', p_event_id, 'crm_seller_id', p_seller_id)
      );
      v_status := 200;
      v_response := jsonb_build_object('event_id', p_event_id, 'result', 'applied');
    END IF;

    INSERT INTO crm_inbound_events (event_id, event_type, body_sha256, http_status, response, lead_id, conversation_id)
    VALUES (p_event_id, p_event_type, p_body_sha256, v_status, v_response,
            CASE WHEN v_contact.id IS NOT NULL
              THEN contact_latest_lead_id(v_contact.source_number_id, v_contact.phone_number) END,
            CASE WHEN v_contact.id IS NOT NULL
              THEN crm_contact_latest_conversation_id(v_contact.source_number_id, v_contact.phone_number) END);
    RETURN QUERY SELECT v_status, v_response, FALSE;
    RETURN;
  END IF;

  -- S6: chat.take / chat.release on the customer.
  SELECT r.* INTO v_resolved
  FROM crm_inbound_resolve_contact(p_opportunity_id, p_conversation_ref, p_conversation_id, p_contact_ref, p_contact_id) r;

  IF v_resolved.status IS DISTINCT FROM 'ok' THEN
    v_status := 422;
    v_response := jsonb_build_object('error', v_resolved.status, 'event_id', p_event_id);
  ELSE
    -- The lock every take/release of this customer holds (040-051), so the
    -- latest conversation and the counter below are read under it.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'chat-authority:' || v_resolved.source_number_id::text || ':' || v_resolved.phone_number, 0
    ));
    v_conversation := crm_contact_latest_conversation_id(v_resolved.source_number_id, v_resolved.phone_number);
    v_lead := contact_latest_lead_id(v_resolved.source_number_id, v_resolved.phone_number);
    SELECT ct.ownership_version INTO v_before FROM crm_contacts ct WHERE ct.id = v_resolved.contact_id;

    PERFORM set_config('crm.inbound_contact_scope', 'on', TRUE);
    IF p_ownership_version < v_before THEN
      -- Stale: nothing may change. Run the 051 decision and roll it back, so
      -- a chat held by someone else still answers its 409 (and an invalid
      -- seller its 422); anything else answers ignored_stale.
      BEGIN
        SELECT t.http_status, t.response INTO v_inner_status, v_inner_response
        FROM crm_inbound_apply_conversation_chat_event(
          '1.3/' || p_event_id, p_body_sha256, p_event_type,
          'wa-' || p_id_prefix || '-conversation-' || v_conversation::text, v_conversation,
          p_seller_id, 9223372036854775807
        ) t;
        RAISE EXCEPTION USING ERRCODE = 'CRM13', MESSAGE = 'crm_inbound_apply_contact_event: stale dry run';
      EXCEPTION WHEN SQLSTATE 'CRM13' THEN
        NULL;
      END;
      IF v_inner_status IN (409, 422) THEN
        v_status := v_inner_status;
        v_response := v_inner_response;
      ELSE
        v_status := 200;
        v_response := jsonb_build_object('event_id', p_event_id, 'result', 'ignored_stale', 'ownership_version', v_before);
      END IF;
    ELSE
      SELECT t.http_status, t.response INTO v_status, v_response
      FROM crm_inbound_apply_conversation_chat_event(
        '1.3/' || p_event_id, p_body_sha256, p_event_type,
        'wa-' || p_id_prefix || '-conversation-' || v_conversation::text, v_conversation,
        p_seller_id, 9223372036854775807
      ) t;
    END IF;
    PERFORM set_config('crm.inbound_contact_scope', '', TRUE);

    -- S8: the customer's counter (056), after any change made above.
    SELECT ct.ownership_version INTO v_after FROM crm_contacts ct WHERE ct.id = v_resolved.contact_id;
    IF v_response ? 'event_id' THEN
      v_response := v_response || jsonb_build_object('event_id', p_event_id);
    END IF;
    IF v_response ? 'ownership_version' THEN
      v_response := v_response || jsonb_build_object('ownership_version', v_after);
    END IF;
  END IF;

  INSERT INTO crm_inbound_events (event_id, event_type, body_sha256, http_status, response, lead_id, conversation_id)
  VALUES (p_event_id, p_event_type, p_body_sha256, v_status, v_response, v_lead, v_conversation);

  RETURN QUERY SELECT v_status, v_response, FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION crm_backfill_abandon(p_id_prefix TEXT)
RETURNS TABLE (restored_contacts INTEGER)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_count INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('crm-backfill-start', 0));
  UPDATE leads l
  SET crm_customer_id = (item ->> 'crm_customer_id')::UUID, crm_opportunity_id = (item ->> 'crm_opportunity_id')::UUID
  FROM crm_contact_backfills b, jsonb_array_elements(b.previous_crm_ids -> 'leads') item
  WHERE b.id_prefix = p_id_prefix AND l.id = (item ->> 'id')::BIGINT;

  UPDATE handoffs h
  SET crm_opportunity_id = (item ->> 'crm_opportunity_id')::UUID, crm_routing_seller_id = NULL
  FROM crm_contact_backfills b, jsonb_array_elements(b.previous_crm_ids -> 'handoffs') item
  WHERE b.id_prefix = p_id_prefix AND h.id = (item ->> 'id')::BIGINT;

  UPDATE crm_contacts ct
  SET crm_opportunity_id = (b.previous_crm_ids #>> '{contact,crm_opportunity_id}')::UUID,
      crm_opportunity_seller_id = (b.previous_crm_ids #>> '{contact,crm_opportunity_seller_id}')::BIGINT,
      crm_opportunity_linked_at = (b.previous_crm_ids #>> '{contact,crm_opportunity_linked_at}')::TIMESTAMPTZ
  FROM crm_contact_backfills b
  WHERE b.id_prefix = p_id_prefix AND b.contact_id = ct.id AND b.previous_crm_ids ? 'contact';

  SELECT COUNT(*)::INTEGER INTO v_count FROM crm_contact_backfills b WHERE b.id_prefix = p_id_prefix;
  DELETE FROM crm_backfill_runs r WHERE r.id_prefix = p_id_prefix;
  RETURN QUERY SELECT v_count;
END;
$$;

DROP FUNCTION IF EXISTS crm_lead_opportunity_claim_verdict(BIGINT, UUID, INTEGER);
DROP FUNCTION IF EXISTS crm_opportunity_claim_conflict(UUID, BIGINT, TEXT);

COMMIT;
