-- CRM 1.2c (L55, L57): quote_sent on a closed opportunity linked only from
-- the CRM (contact pointer, no leads) is accepted, as the owner decided.
-- Before, 068 required an open link, refused with 422 contact_mismatch
-- without consuming the version, and every later version stayed at 503.
-- The 068 wrapper is replaced verbatim except that identity check.
-- Down: infra/postgres/rollback/070_crm_quote_sent_closed_contact.down.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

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
  v_leases BIGINT[];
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

  -- 068 lock order (L51): 061 (event -> opportunity) -> chat-authority ->
  -- live leases of this opportunity's leads, by id -> conversation ownership
  -- rows of those leases and leads, by conversation id -> the leads, by id.
  -- ClickUp 01/02 lock a lease, then (056 trigger) conversation ownership and
  -- the contact, then UPDATE the lead; CRM takes, 04 and 052 take
  -- chat-authority first; pointer writers (058 link, 059 abandon, dispatcher
  -- 04) take the opportunity lock first (065). crm_contacts rows are never
  -- locked here: a release's 056 trigger reaches them last, as ClickUp does,
  -- and their pointer and identity are fenced by the opportunity lock and the
  -- contact's immutable (source, phone) identity.
  v_authority_source := v_contact.source_number_id;
  v_authority_phone := v_contact.phone_number;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'chat-authority:' || v_authority_source::TEXT || ':' || v_authority_phone, 0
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

  -- Only ClickUp 01 creates a live lease without chat-authority. If one
  -- appeared after the lease lock, locking it now would invert the order:
  -- abort with nothing written so the same bytes are retried.
  IF v_leases IS DISTINCT FROM (
    SELECT COALESCE(array_agg(o.id ORDER BY o.id), ARRAY[]::BIGINT[])
    FROM lead_chat_ownerships o
    JOIN leads l ON l.id = o.lead_id
    WHERE l.crm_opportunity_id = p_opportunity_id AND l.deleted_at IS NULL
      AND o.released_at IS NULL AND o.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION '%: attributable attention changed while locking; retry', 'crm_opportunity_lifecycle_apply_quote_sent'
      USING ERRCODE = 'serialization_failure';
  END IF;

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
    -- 070: a closed opportunity is no longer an open link, but its contact
    -- pointer still proves the customer (L55 accepts quote_sent there); a
    -- refusal here would leave the version unconsumed and wedge the cursor.
    IF (NOT FOUND OR v_link.crm_opportunity_id IS DISTINCT FROM p_opportunity_id)
       AND NOT (v_contact.crm_opportunity_id = p_opportunity_id
                AND crm_opportunity_is_closed(p_opportunity_id)) THEN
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

COMMIT;
