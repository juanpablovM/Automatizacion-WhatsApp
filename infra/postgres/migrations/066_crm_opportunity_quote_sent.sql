-- CRM 1.2c revised T2 (S2-S5): private current-quote evidence and quote_sent.
--
-- Lock order is deliberate:
--   1. T8 classification acquires crm-inbound-event, then lifecycle opportunity;
--   2. live leads carrying that exact opportunity, by id;
--   3. the existing chat-authority lock for the exact source/phone;
--   4. crm_contacts rows relevant to the exact event contact/opportunity, by id;
--   5. T10/T9 revalidation and final receipt (re-entrant lifecycle locks).
--
-- crm_contacts rows come last because the existing writers reach them last:
-- the 056 ownership trigger updates the contact row after a chat take/release
-- holds chat-authority (040/047/058, lead-chat-ownership 04) and after a
-- ClickUp take/release updates the lead row (lead-chat-ownership 01/02).
-- Locking the contact earlier deadlocks with both (T2 race tests).
-- 058's contact.opportunity_linked path takes event, opportunity (065), then
-- only its contact row. This wrapper never locks handoffs, conversations,
-- leases or seller rows.
-- Seller UUID is event evidence only and is never identity authority.
--
-- The future HMAC-verified caller supplies the configured prefix. This private
-- wrapper still authenticates the exact contact reference and opportunity
-- attribution; HMAC validity alone never proves contact identity.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE crm_opportunity_current_quotes (
  crm_opportunity_id UUID PRIMARY KEY,
  contact_id BIGINT NOT NULL REFERENCES crm_contacts(id) ON DELETE RESTRICT,
  contact_ref TEXT NOT NULL,
  id_prefix TEXT NOT NULL,
  crm_quote_id UUID NOT NULL,
  crm_seller_id UUID,
  opportunity_version BIGINT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  body_sha256 TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_crm_opportunity_current_quote_contact_ref CHECK (btrim(contact_ref) <> ''),
  CONSTRAINT chk_crm_opportunity_current_quote_prefix CHECK (id_prefix ~ '^[a-z0-9]{1,16}$'),
  CONSTRAINT chk_crm_opportunity_current_quote_version CHECK (opportunity_version >= 1),
  CONSTRAINT chk_crm_opportunity_current_quote_event CHECK (btrim(event_id) <> ''),
  CONSTRAINT chk_crm_opportunity_current_quote_hash CHECK (body_sha256 ~ '^[0-9a-f]{64}$')
);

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
  FOR UPDATE;

  v_authority_source := v_contact.source_number_id;
  v_authority_phone := v_contact.phone_number;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'chat-authority:' || v_authority_source::TEXT || ':' || v_authority_phone, 0
  ));

  -- Lock every contact row that can claim the opportunity in deterministic id
  -- order, including the exact event contact even when it has no CRM pointer.
  PERFORM 1
  FROM crm_contacts ct
  WHERE ct.id = v_contact_id OR ct.crm_opportunity_id = p_opportunity_id
  ORDER BY ct.id
  FOR UPDATE;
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
  END IF;

  RETURN QUERY SELECT v_result.classification, v_result.http_status,
    v_result.response, v_result.replayed, v_result.apply_effects;
END;
$$;

REVOKE ALL ON TABLE crm_opportunity_current_quotes FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION crm_opportunity_lifecycle_apply_quote_sent(
  TEXT, TEXT, TEXT, TEXT, UUID, UUID, UUID, BIGINT, TIMESTAMPTZ
) FROM PUBLIC;

COMMIT;
