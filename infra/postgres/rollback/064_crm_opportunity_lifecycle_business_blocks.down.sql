-- Rollback of CRM 1.2c T11 private business-block helpers.
-- Gap/business journal, cursor, ledger, and inbox evidence remain untouched.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_recover_reopened(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, BOOLEAN, BOOLEAN
);
DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_block_reopened(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID, TEXT
);

COMMIT;
