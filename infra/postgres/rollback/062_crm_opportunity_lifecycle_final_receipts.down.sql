-- Rollback of CRM 1.2c T9 final receipt primitive.
-- Existing cursors, ledger rows, block evidence, and inbox receipts remain.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_finalize(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
);

COMMIT;
