-- Rollback of CRM 1.2c T4 (opportunity.reopened): restores crm_route_handoff
-- exactly as 068 defines it, then drops the reopened wrapper, the read-only
-- check, the shared eligibility and the reopenings table. Refuses before
-- changing anything while reopen history exists.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_has_evidence BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.crm_opportunity_reopenings') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM crm_opportunity_reopenings)'
    INTO v_has_evidence;
  END IF;
  IF v_has_evidence THEN
    RAISE EXCEPTION '069 rollback refused: crm_opportunity_reopenings contains evidence';
  END IF;
END
$$;

-- 068 definition, verbatim.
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
      -- 068: a closed opportunity no longer receives the customer's handoffs.
      AND NOT crm_opportunity_is_closed(l.crm_opportunity_id)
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

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_apply_reopened(
  TEXT, TEXT, TEXT, TEXT, UUID, UUID, BIGINT, TIMESTAMPTZ, BOOLEAN
);
DROP FUNCTION IF EXISTS crm_opportunity_reopen_check(TEXT, TEXT, UUID, UUID);
DROP FUNCTION IF EXISTS crm_opportunity_reopen_eligibility(TEXT, TEXT, UUID, UUID);
DROP TABLE IF EXISTS crm_opportunity_reopenings;

COMMIT;
