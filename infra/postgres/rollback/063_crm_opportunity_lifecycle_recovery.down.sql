-- Rollback of CRM 1.2c T10 gap-only helpers.
-- Gap audit rows, cursor, ledger, and inbox evidence remain untouched.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_finish_gap(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, BOOLEAN
);
DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_hold_gap(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
);

COMMIT;
