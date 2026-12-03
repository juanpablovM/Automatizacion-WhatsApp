-- Rollback of CRM 1.2c T3 (opportunity.closed): restores crm_contact_open_link
-- (058), crm_route_handoff (051) and the quote_sent wrapper (067) verbatim,
-- then drops the closed wrapper, the helper and the closures table. Refuses
-- before changing anything while closure evidence exists. Leases already released stay released.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_has_evidence BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.crm_opportunity_closures') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM crm_opportunity_closures)'
    INTO v_has_evidence;
  END IF;
  IF v_has_evidence THEN
    RAISE EXCEPTION '068 rollback refused: crm_opportunity_closures contains evidence';
  END IF;
END
$$;

-- 058 definition, verbatim.
CREATE OR REPLACE FUNCTION crm_contact_open_link(p_contact_id BIGINT)
RETURNS TABLE (crm_opportunity_id UUID, seller_id BIGINT, linked_at TIMESTAMPTZ)
LANGUAGE sql
STABLE
AS $$
  SELECT ct.crm_opportunity_id, ct.crm_opportunity_seller_id, ct.crm_opportunity_linked_at
  FROM crm_contacts ct
  WHERE ct.id = p_contact_id
    AND ct.crm_opportunity_id IS NOT NULL
    AND NOT (
      EXISTS (
        SELECT 1
        FROM handoffs h
        JOIN conversations c ON c.id = h.conversation_id
        WHERE h.deleted_at IS NULL
          AND h.crm_opportunity_id = ct.crm_opportunity_id
          AND h.estado = 'resolved'
          AND h.resolved_at >= ct.crm_opportunity_linked_at
          AND COALESCE(h.source_number_id, c.source_number_id) = ct.source_number_id
          AND h.phone_number = ct.phone_number
      )
      AND NOT EXISTS (
        SELECT 1
        FROM handoffs h
        JOIN conversations c ON c.id = h.conversation_id
        WHERE h.deleted_at IS NULL
          AND h.crm_opportunity_id = ct.crm_opportunity_id
          AND h.estado IN ('pending', 'notified', 'acknowledged')
          AND COALESCE(h.source_number_id, c.source_number_id) = ct.source_number_id
          AND h.phone_number = ct.phone_number
      )
    )
$$;

-- 051 definition, verbatim.
CREATE OR REPLACE FUNCTION crm_route_handoff(p_handoff_id BIGINT, p_test_seller_id BIGINT DEFAULT NULL)
RETURNS TABLE (crm_opportunity_id UUID, crm_routing_seller_id BIGINT)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_conversation_id BIGINT;
  v_handoff handoffs%ROWTYPE;
  v_rejected UUID[];
  v_opportunity UUID;
  v_seller BIGINT;
  v_rotation_key TEXT;
  v_rotation assignment_rotations%ROWTYPE;
  v_next BIGINT;
  v_picked_sort INTEGER;
BEGIN
  SELECT h.conversation_id INTO v_conversation_id FROM handoffs h WHERE h.id = p_handoff_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Handoffs are routed one pass at a time, so a re-escalation always sees the
  -- routing of the handoff it re-escalates. One lock for every conversation,
  -- always taken before the rotation lock: a pass routes several handoffs in
  -- one transaction, and per-conversation locks taken in pass order deadlock
  -- two overlapping passes (one holds the rotation, the other a conversation).
  PERFORM pg_advisory_xact_lock(hashtextextended('crm-handoff-routing', 0));

  SELECT h.* INTO v_handoff
  FROM handoffs h
  WHERE h.id = p_handoff_id
    AND h.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_handoff.crm_opportunity_id IS NOT NULL OR v_handoff.crm_routing_seller_id IS NOT NULL THEN
    RETURN QUERY SELECT v_handoff.crm_opportunity_id, v_handoff.crm_routing_seller_id;
    RETURN;
  END IF;
  IF v_handoff.estado NOT IN ('pending', 'notified', 'acknowledged') THEN
    RETURN;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT (e.body::jsonb #>> '{data,crm_seller_id}')::uuid), '{}'::uuid[])
  INTO v_rejected
  FROM crm_events e
  WHERE e.handoff_id = v_handoff.id
    AND e.event_type = 'handoff.created'
    AND e.status = 'parked'
    AND e.last_error = 'http_422:invalid_seller'
    AND (e.body::jsonb #>> '{data,crm_seller_id}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

  -- a. Re-escalation: the oldest open routed handoff of the conversation.
  SELECT o.crm_opportunity_id, o.crm_routing_seller_id
  INTO v_opportunity, v_seller
  FROM handoffs o
  LEFT JOIN sellers s ON s.id = o.crm_routing_seller_id
  WHERE o.conversation_id = v_handoff.conversation_id
    AND o.id <> v_handoff.id
    AND o.deleted_at IS NULL
    AND o.estado IN ('pending', 'notified', 'acknowledged')
    AND (
      o.crm_opportunity_id IS NOT NULL
      OR (s.deleted_at IS NULL AND s.crm_user_id IS NOT NULL AND NOT (s.crm_user_id = ANY (v_rejected)))
    )
  ORDER BY o.created_at, o.id
  LIMIT 1;

  -- b. The customer's opportunity.
  IF v_opportunity IS NULL AND v_seller IS NULL THEN
    SELECT l.crm_opportunity_id INTO v_opportunity
    FROM leads l
    WHERE l.deleted_at IS NULL
      AND l.phone_number = v_handoff.phone_number
      AND l.crm_opportunity_id IS NOT NULL
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT 1;
  END IF;

  IF v_opportunity IS NULL AND v_seller IS NULL AND p_test_seller_id IS NOT NULL THEN
    -- c. A test phone: the test seller or nobody.
    SELECT s.id INTO v_seller
    FROM sellers s
    WHERE s.id = p_test_seller_id
      AND s.deleted_at IS NULL
      AND s.crm_user_id IS NOT NULL
      AND NOT (s.crm_user_id = ANY (v_rejected));
  ELSIF v_opportunity IS NULL AND v_seller IS NULL THEN
    -- d. The lead rotation.
    v_rotation_key := COALESCE(
      'whatsapp:' || COALESCE(v_handoff.source_number_id, (SELECT c.source_number_id FROM conversations c WHERE c.id = v_handoff.conversation_id))::text,
      'whatsapp:default'
    );
    PERFORM pg_advisory_xact_lock(hashtextextended('seller-rotation:' || v_rotation_key, 0));

    SELECT ar.* INTO v_rotation FROM assignment_rotations ar WHERE ar.rotation_key = v_rotation_key FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO assignment_rotations (rotation_key, next_seller_id, created_at, updated_at)
      SELECT v_rotation_key, s.id, NOW(), NOW()
      FROM sellers s
      WHERE s.deleted_at IS NULL AND s.is_active = TRUE AND s.crm_user_id IS NOT NULL
        AND NULLIF(s.clickup_user_id, '') IS NOT NULL AND NOT s.crm_is_admin
      ORDER BY s.sort_order ASC, s.id ASC
      LIMIT 1
      ON CONFLICT (rotation_key) DO NOTHING;
      SELECT ar.* INTO v_rotation FROM assignment_rotations ar WHERE ar.rotation_key = v_rotation_key FOR UPDATE;
    END IF;

    IF FOUND THEN
      SELECT sx.id, sx.sort_order INTO v_seller, v_picked_sort
      FROM sellers sx
      WHERE sx.deleted_at IS NULL
        AND sx.is_active = TRUE
        AND sx.crm_user_id IS NOT NULL
        AND NULLIF(sx.clickup_user_id, '') IS NOT NULL
        AND NOT sx.crm_is_admin
        AND NOT (sx.crm_user_id = ANY (v_rejected))
      ORDER BY
        CASE WHEN sx.id = v_rotation.next_seller_id THEN 0 ELSE 1 END,
        CASE WHEN sx.sort_order >= COALESCE((SELECT sn.sort_order FROM sellers sn WHERE sn.id = v_rotation.next_seller_id), sx.sort_order)
             THEN 0 ELSE 1 END,
        sx.sort_order ASC,
        sx.id ASC
      LIMIT 1;

      IF v_seller IS NOT NULL THEN
        SELECT COALESCE(
          (SELECT s2.id FROM sellers s2
           WHERE s2.deleted_at IS NULL AND s2.is_active = TRUE AND s2.crm_user_id IS NOT NULL
             AND NULLIF(s2.clickup_user_id, '') IS NOT NULL AND NOT s2.crm_is_admin
             AND (s2.sort_order, s2.id) > (v_picked_sort, v_seller)
           ORDER BY s2.sort_order, s2.id LIMIT 1),
          (SELECT s3.id FROM sellers s3
           WHERE s3.deleted_at IS NULL AND s3.is_active = TRUE AND s3.crm_user_id IS NOT NULL
             AND NULLIF(s3.clickup_user_id, '') IS NOT NULL AND NOT s3.crm_is_admin
           ORDER BY s3.sort_order, s3.id LIMIT 1)
        ) INTO v_next;

        UPDATE assignment_rotations ar
        SET last_seller_id = v_seller,
            next_seller_id = v_next,
            last_assigned_at = NOW(),
            updated_at = NOW()
        WHERE ar.id = v_rotation.id;
      END IF;
    END IF;
  END IF;

  IF v_opportunity IS NULL AND v_seller IS NULL THEN
    UPDATE handoffs h
    SET crm_blocked_reason = 'no_eligible_seller'
    WHERE h.id = v_handoff.id
      AND h.crm_blocked_reason IS DISTINCT FROM 'no_eligible_seller';
    RETURN;
  END IF;

  UPDATE handoffs h
  SET crm_opportunity_id = v_opportunity,
      crm_routing_seller_id = CASE WHEN v_opportunity IS NULL THEN v_seller END
  WHERE h.id = v_handoff.id;
  RETURN QUERY SELECT v_opportunity, CASE WHEN v_opportunity IS NULL THEN v_seller END;
END;
$$;

-- 067 quote_sent wrapper, verbatim.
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

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_apply_closed(
  TEXT, TEXT, TEXT, TEXT, UUID, TEXT, UUID, BIGINT, TIMESTAMPTZ
);
DROP FUNCTION IF EXISTS crm_opportunity_is_closed(UUID);
DROP TABLE IF EXISTS crm_opportunity_closures;

COMMIT;
