-- CRM 1.2c T12 (S3, S5): quote follow-up effect of opportunity.quote_sent.
--
-- Feature document: odd/tasks/crm-1-2c-opportunity-lifecycle.md (T12, L43).
--
-- A newly applied current quote (066 apply_effects; a repeated crm_quote_id is
-- ignored_stale and does nothing) acts only on live lead_chat_ownerships in
-- 'quote_followup' mode whose lead carries this opportunity and the exact
-- event customer (source number + phone). For each one:
--   * an earlier unsent notice claim is cancelled: 'processing', claimed at or
--     before occurred_at, and its message not yet 'sending'/'sent'/'unknown'
--     (state and token cleared; 05 then refuses the send and 12 no longer
--     matches). A notice claimed after the quote is not an earlier notice and
--     a message already authorized is not withdrawn (S5); quote_alerted_at and
--     sent results are left untouched;
--   * follow-up restarts at GREATEST(current start, occurred_at) only when the
--     holder (owner_seller_id, else the lead's assigned seller for ClickUp
--     leases) maps to the event crm_seller_id; another or a null seller never
--     enables a notice (owner decision L43).
-- Owner, release, response_due_at, sla_mode, ClickUp columns, handoffs and
-- crm_contacts are never written; the 040 ownership triggers fire only on
-- INSERT and UPDATE OF released_at, so no ownership change is emitted.
--
-- Lock order of the replaced wrapper: 061 (event -> opportunity) -> live
-- leads -> chat-authority -> live leases of those leads, by id -> crm_contacts,
-- all row locks FOR NO KEY UPDATE. 067 also fixes the 066 wrapper, whose
-- FOR UPDATE on leads deadlocked with a lease INSERT under chat-authority.
-- Down: infra/postgres/rollback/067_crm_opportunity_quote_followup.down.sql
-- (restores the 066 wrapper verbatim).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION crm_opportunity_quote_followup_apply(
  p_event_id TEXT,
  p_opportunity_id UUID,
  p_source_number_id BIGINT,
  p_phone_number TEXT,
  p_crm_seller_id UUID,
  p_occurred_at TIMESTAMPTZ
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_changed INTEGER;
BEGIN
  WITH eligible AS (
    SELECT o.id,
           o.quote_followup_since AS before_since,
           -- Only an earlier notice (claimed by the quote time) that is not
           -- yet authorized for sending; WhatsApp-accepted messages stay.
           (o.quote_alert_state = 'processing'
            AND o.quote_alert_claimed_at <= p_occurred_at
            AND NOT EXISTS (
              SELECT 1 FROM messages m
              WHERE m.id = o.quote_alert_message_id
                AND (m.delivery_status IN ('sending', 'sent', 'unknown') OR m.dispatch_phase = 'sent')
            )) AS cancel_claim,
           (p_crm_seller_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM sellers s
             WHERE s.id = COALESCE(o.owner_seller_id, l.assigned_seller_id)
               AND s.crm_user_id = p_crm_seller_id
               AND s.deleted_at IS NULL
           )) AS same_holder
    FROM lead_chat_ownerships o
    JOIN leads l ON l.id = o.lead_id
    WHERE l.crm_opportunity_id = p_opportunity_id
      AND l.deleted_at IS NULL
      AND l.source_number_id = p_source_number_id
      AND l.phone_number = p_phone_number
      AND o.released_at IS NULL
      AND o.deleted_at IS NULL
      AND o.sla_mode = 'quote_followup'
  ),
  changed AS (
    UPDATE lead_chat_ownerships o
    SET quote_followup_since = CASE
          WHEN e.same_holder THEN GREATEST(COALESCE(o.quote_followup_since, p_occurred_at), p_occurred_at)
          ELSE o.quote_followup_since
        END,
        quote_alert_state = CASE WHEN e.cancel_claim THEN NULL ELSE o.quote_alert_state END,
        quote_alert_claim_token = CASE WHEN e.cancel_claim THEN NULL ELSE o.quote_alert_claim_token END,
        updated_at = NOW()
    FROM eligible e
    WHERE o.id = e.id
      AND (e.cancel_claim OR e.same_holder)
    RETURNING o.id, o.lead_id, e.before_since, o.quote_followup_since AS after_since,
              e.cancel_claim, e.same_holder
  ),
  audited AS (
    INSERT INTO audit_logs (
      event_name, entity_type, entity_id, actor_type, actor_id, result,
      before_payload, after_payload, metadata
    )
    SELECT 'crm_quote_followup_updated', 'lead_chat_ownership', c.id, 'system', 'crm-inbound-events', 'applied',
           jsonb_build_object('quote_followup_since', c.before_since),
           jsonb_build_object('quote_followup_since', c.after_since,
                              'follow_up_restarted', c.same_holder,
                              'unsent_notice_cancelled', c.cancel_claim),
           jsonb_build_object('crm_event_id', p_event_id, 'crm_opportunity_id', p_opportunity_id,
                              'crm_seller_id', p_crm_seller_id, 'lead_id', c.lead_id)
    FROM changed c
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_changed FROM audited;
  RETURN v_changed;
END;
$$;

CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_apply_quote_sent(
  p_event_id TEXT,
  p_body_sha256 TEXT,
  p_id_prefix TEXT,
  p_contact_ref TEXT,
  p_opportunity_id UUID,
  p_quote_id UUID,
  p_crm_seller_id UUID,
  p_opportunity_version BIGINT,
  p_occurred_at TIMESTAMPTZ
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
  v_contact crm_contacts%ROWTYPE;
  v_contact_id BIGINT;
  v_contact_id_text TEXT;
  v_authority_source BIGINT;
  v_authority_phone TEXT;
  v_ref_prefix TEXT;
  v_live_leads INTEGER;
  v_exact_leads INTEGER;
  v_other_contact BOOLEAN;
  v_link RECORD;
  v_gate RECORD;
  v_result RECORD;
  v_written INTEGER;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = ''
     OR p_body_sha256 IS NULL OR p_body_sha256 !~ '^[0-9a-f]{64}$'
     OR p_id_prefix IS NULL OR p_id_prefix !~ '^[a-z0-9]{1,16}$'
     OR p_contact_ref IS NULL OR btrim(p_contact_ref) = ''
     OR p_opportunity_id IS NULL OR p_quote_id IS NULL
     OR p_opportunity_version IS NULL OR p_opportunity_version < 1
     OR p_occurred_at IS NULL THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_apply_quote_sent: invalid arguments';
  END IF;

  -- Terminal exact replay/conflict wins before contact or opportunity diagnosis.
  SELECT c.* INTO v_class FROM crm_opportunity_lifecycle_classify(
    p_event_id, p_body_sha256, 'opportunity.quote_sent', p_contact_ref,
    p_opportunity_id, p_opportunity_version, p_quote_id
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
    IF NOT FOUND OR v_active_block.block_kind <> 'gap' THEN
      RETURN QUERY SELECT v_class.classification, v_class.http_status,
        v_class.response, v_class.replayed, FALSE;
      RETURN;
    END IF;
  END IF;

  v_ref_prefix := 'wa-' || p_id_prefix || '-contact-';
  IF left(p_contact_ref, char_length(v_ref_prefix)) <> v_ref_prefix THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;
  v_contact_id_text := substr(p_contact_ref, char_length(v_ref_prefix) + 1);
  IF v_contact_id_text !~ '^[1-9][0-9]*$' THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;
  BEGIN
    v_contact_id := v_contact_id_text::BIGINT;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END;

  -- The event contact's identity keys the authority lock. crm_contacts
  -- (source_number_id, phone_number) is the row's unique identity; it is
  -- read here unlocked and re-checked after the row lock below.
  SELECT ct.* INTO v_contact FROM crm_contacts ct WHERE ct.id = v_contact_id;
  IF NOT FOUND OR p_contact_ref <> v_ref_prefix || v_contact.id::TEXT THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;

  -- Lock all existing live lead claims for this opportunity before the
  -- authority lock (the established lead-before-chat-authority order).
  PERFORM 1
  FROM leads l
  WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
  ORDER BY l.id
  FOR NO KEY UPDATE;

  v_authority_source := v_contact.source_number_id;
  v_authority_phone := v_contact.phone_number;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'chat-authority:' || v_authority_source::TEXT || ':' || v_authority_phone, 0
  ));

  -- 067: row locks are FOR NO KEY UPDATE (as 066 needed): they still exclude
  -- every UPDATE of these rows, but not the FOR KEY SHARE that a foreign key
  -- takes when 04_register_human_reply or a CRM take inserts a lease for the
  -- lead while holding chat-authority (FOR UPDATE deadlocked there, T12 audit).
  -- 067: live leases keyed by this opportunity's leads, by id, after
  -- chat-authority and before contact rows (the 04 human-reply / CRM take
  -- order, and 07_persist's lease-then-contact release). Locked even when the
  -- event is later refused, which only delays those writers.
  PERFORM 1
  FROM lead_chat_ownerships o
  JOIN leads l ON l.id = o.lead_id
  WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
    AND o.released_at IS NULL AND o.deleted_at IS NULL
  ORDER BY o.id
  FOR NO KEY UPDATE OF o;

  -- Lock every contact row that can claim the opportunity in deterministic id
  -- order, including the exact event contact even when it has no CRM pointer.
  PERFORM 1
  FROM crm_contacts ct
  WHERE ct.id = v_contact_id OR ct.crm_opportunity_id = p_opportunity_id
  ORDER BY ct.id
  FOR NO KEY UPDATE;
  SELECT ct.* INTO v_contact FROM crm_contacts ct WHERE ct.id = v_contact_id;
  IF NOT FOUND
     OR v_contact.source_number_id IS DISTINCT FROM v_authority_source
     OR v_contact.phone_number IS DISTINCT FROM v_authority_phone THEN
    RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
      jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;

  -- Re-read under the authority lock. Never choose a newest lead, match phone
  -- alone, or use assigned seller: every live claim must name this exact pair.
  SELECT COUNT(*)::INTEGER,
         COUNT(*) FILTER (
           WHERE l.source_number_id = v_contact.source_number_id
             AND l.phone_number = v_contact.phone_number
         )::INTEGER
  INTO v_live_leads, v_exact_leads
  FROM leads l
  WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL;

  SELECT EXISTS (
    SELECT 1 FROM crm_contacts ct
    WHERE ct.crm_opportunity_id = p_opportunity_id AND ct.id <> v_contact.id
  ) INTO v_other_contact;

  IF v_other_contact OR (v_live_leads > 0 AND v_exact_leads <> v_live_leads) THEN
    RETURN QUERY SELECT 'identity_conflict'::TEXT, 409,
      jsonb_build_object('error', 'identity_conflict', 'event_id', p_event_id), FALSE, FALSE;
    RETURN;
  END IF;

  IF v_live_leads = 0 THEN
    SELECT lk.* INTO v_link FROM crm_contact_open_link(v_contact.id) lk;
    IF NOT FOUND OR v_link.crm_opportunity_id IS DISTINCT FROM p_opportunity_id THEN
      RETURN QUERY SELECT 'contact_mismatch'::TEXT, 422,
        jsonb_build_object('error', 'contact_mismatch', 'event_id', p_event_id), FALSE, FALSE;
      RETURN;
    END IF;
  END IF;

  -- Identity is now eligible under the retained 061/contact/authority locks.
  -- T10 pins or recomputes gaps without final receipt writes.
  SELECT g.* INTO v_gate FROM crm_opportunity_lifecycle_hold_gap(
    p_event_id, p_body_sha256, 'opportunity.quote_sent', p_contact_ref,
    p_opportunity_id, p_opportunity_version, p_quote_id
  ) g;
  IF v_gate.classification = 'gap_ready' THEN
    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finish_gap(
      p_event_id, p_body_sha256, 'opportunity.quote_sent', p_contact_ref,
      p_opportunity_id, p_opportunity_version, p_quote_id, TRUE
    ) f;
  ELSIF v_gate.classification = 'next_version_candidate' THEN
    SELECT f.* INTO v_result FROM crm_opportunity_lifecycle_finalize(
      p_event_id, p_body_sha256, 'opportunity.quote_sent', p_contact_ref,
      p_opportunity_id, p_opportunity_version, p_quote_id
    ) f;
  ELSE
    RETURN QUERY SELECT v_gate.classification, v_gate.http_status,
      v_gate.response, v_gate.replayed, FALSE;
    RETURN;
  END IF;

  IF v_result.apply_effects THEN
    INSERT INTO crm_opportunity_current_quotes AS q (
      crm_opportunity_id, contact_id, contact_ref, id_prefix, crm_quote_id,
      crm_seller_id, opportunity_version, occurred_at, event_id, body_sha256
    ) VALUES (
      p_opportunity_id, v_contact.id, p_contact_ref, p_id_prefix, p_quote_id,
      p_crm_seller_id, p_opportunity_version, p_occurred_at, p_event_id, p_body_sha256
    )
    ON CONFLICT (crm_opportunity_id) DO UPDATE SET
      contact_id = EXCLUDED.contact_id,
      contact_ref = EXCLUDED.contact_ref,
      id_prefix = EXCLUDED.id_prefix,
      crm_quote_id = EXCLUDED.crm_quote_id,
      crm_seller_id = EXCLUDED.crm_seller_id,
      opportunity_version = EXCLUDED.opportunity_version,
      occurred_at = EXCLUDED.occurred_at,
      event_id = EXCLUDED.event_id,
      body_sha256 = EXCLUDED.body_sha256,
      recorded_at = NOW()
    WHERE q.opportunity_version < EXCLUDED.opportunity_version;
    GET DIAGNOSTICS v_written = ROW_COUNT;
    IF v_written <> 1 THEN
      RAISE EXCEPTION 'crm_opportunity_lifecycle_apply_quote_sent: quote state invariant failed';
    END IF;

    -- 067 (T12, S3/S5): a new current quote acts only on live leases in
    -- quote follow-up mode keyed by a lead of this exact customer and
    -- opportunity (identity checked above under the retained locks). It
    -- cancels an unsent notice claim in every case and restarts follow-up only
    -- when the holder is the event seller. Never takes, transfers, releases,
    -- or extends attention; sent notices and offers are left as they are.
    PERFORM crm_opportunity_quote_followup_apply(
      p_event_id, p_opportunity_id, v_contact.source_number_id, v_contact.phone_number,
      p_crm_seller_id, p_occurred_at
    );
  END IF;

  RETURN QUERY SELECT v_result.classification, v_result.http_status,
    v_result.response, v_result.replayed, v_result.apply_effects;
END;
$$;

REVOKE EXECUTE ON FUNCTION crm_opportunity_quote_followup_apply(
  TEXT, UUID, BIGINT, TEXT, UUID, TIMESTAMPTZ
) FROM PUBLIC;

COMMIT;
