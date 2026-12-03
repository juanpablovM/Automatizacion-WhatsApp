-- Rollback of CRM 1.2c revised T2 quote state and private wrapper.
-- Refuse before dropping anything once current-quote evidence exists.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_has_evidence BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.crm_opportunity_current_quotes') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM crm_opportunity_current_quotes)'
    INTO v_has_evidence;
  END IF;
  IF v_has_evidence THEN
    RAISE EXCEPTION '066 rollback refused: crm_opportunity_current_quotes contains evidence';
  END IF;
END
$$;

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_apply_quote_sent(
  TEXT, TEXT, TEXT, TEXT, UUID, UUID, UUID, BIGINT, TIMESTAMPTZ
);
DROP TABLE IF EXISTS crm_opportunity_current_quotes;

COMMIT;
