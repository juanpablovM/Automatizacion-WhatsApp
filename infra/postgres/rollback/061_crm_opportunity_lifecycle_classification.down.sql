-- Rollback of CRM 1.2c T8 read-only classification.
-- T7 storage and all inbox data remain untouched.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS crm_opportunity_lifecycle_classify(
  TEXT, TEXT, TEXT, TEXT, UUID, BIGINT, UUID
);

COMMIT;
