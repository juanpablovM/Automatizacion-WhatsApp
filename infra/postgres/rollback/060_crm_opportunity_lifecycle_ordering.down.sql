-- Fail-closed rollback of CRM 1.2c T7 storage.
--
-- A final lifecycle receipt without its cursor/ledger, or a lost blocked row,
-- destroys version authority. Refuse before any DROP when either private state
-- or an opportunity lifecycle receipt exists. Unrelated legacy inbox receipts
-- never block or change. The transaction guarantees no partial object removal.

BEGIN;
SET LOCAL lock_timeout = '5s';

SELECT pg_advisory_xact_lock(hashtextextended('crm-opportunity-lifecycle-down', 0));
LOCK TABLE
  crm_opportunity_lifecycle_blocks,
  crm_opportunity_lifecycle_versions,
  crm_opportunity_lifecycle_cursors
IN ACCESS EXCLUSIVE MODE;
LOCK TABLE crm_inbound_events IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM crm_opportunity_lifecycle_cursors)
     OR EXISTS (SELECT 1 FROM crm_opportunity_lifecycle_versions)
     OR EXISTS (SELECT 1 FROM crm_opportunity_lifecycle_blocks)
     OR EXISTS (
       SELECT 1
       FROM crm_inbound_events e
       WHERE e.event_type IN (
         'opportunity.quote_sent', 'opportunity.closed', 'opportunity.reopened'
       )
     ) THEN
    RAISE EXCEPTION 'crm_opportunity_lifecycle_down: lifecycle evidence exists';
  END IF;
END;
$$;

DROP TABLE crm_opportunity_lifecycle_blocks;
DROP TABLE crm_opportunity_lifecycle_versions;
DROP TABLE crm_opportunity_lifecycle_cursors;

COMMIT;
