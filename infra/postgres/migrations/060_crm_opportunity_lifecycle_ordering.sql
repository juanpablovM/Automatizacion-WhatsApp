-- CRM 1.2c T7 (S2, S4, S7): storage only.
--
-- This migration establishes private version authority for later T8-T10:
--   * one opportunity/contact cursor with the greatest consumed version;
--   * one immutable-shaped ledger row per consumed version;
--   * a separate journal for gaps, transient blocks, and permanent blocks.
--
-- It intentionally defines no processing, lock, classification, replay,
-- receipt, recovery, or business-effect function. The cursor is storage, not
-- proof of current CRM identity attributes. Future closed wrappers must verify
-- those attributes and write these tables in the same transaction as any final
-- crm_inbound_events receipt.
--
-- ACL boundary: PUBLIC receives no access. T5 must use a separately wired
-- non-owner role granted only a future closed wrapper; the current database
-- owner remains unrestricted by object ACLs and is not isolated by T7.
-- Down: infra/postgres/rollback/060_crm_opportunity_lifecycle_ordering.down.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE crm_opportunity_lifecycle_cursors (
  crm_opportunity_id UUID PRIMARY KEY,
  contact_id TEXT NOT NULL,
  consumed_version BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT chk_crm_opportunity_lifecycle_contact CHECK (btrim(contact_id) <> ''),
  CONSTRAINT chk_crm_opportunity_lifecycle_consumed CHECK (consumed_version >= 0)
);

CREATE TABLE crm_opportunity_lifecycle_versions (
  crm_opportunity_id UUID NOT NULL
    REFERENCES crm_opportunity_lifecycle_cursors(crm_opportunity_id) ON DELETE RESTRICT,
  opportunity_version BIGINT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  crm_quote_id UUID,
  result TEXT NOT NULL,
  PRIMARY KEY (crm_opportunity_id, opportunity_version),
  CONSTRAINT chk_crm_opportunity_lifecycle_version CHECK (opportunity_version >= 1),
  CONSTRAINT chk_crm_opportunity_lifecycle_event_id CHECK (btrim(event_id) <> ''),
  CONSTRAINT chk_crm_opportunity_lifecycle_event_type CHECK (
    event_type IN ('opportunity.quote_sent', 'opportunity.closed', 'opportunity.reopened')
  ),
  CONSTRAINT chk_crm_opportunity_lifecycle_hash CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_crm_opportunity_lifecycle_quote CHECK (
    (event_type = 'opportunity.quote_sent') = (crm_quote_id IS NOT NULL)
  ),
  CONSTRAINT chk_crm_opportunity_lifecycle_result CHECK (
    result IN ('applied', 'ignored_stale')
  )
);

CREATE INDEX idx_crm_opportunity_lifecycle_quote
ON crm_opportunity_lifecycle_versions (crm_opportunity_id, crm_quote_id)
WHERE crm_quote_id IS NOT NULL;

CREATE TABLE crm_opportunity_lifecycle_blocks (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  body_sha256 TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  crm_opportunity_id UUID NOT NULL,
  opportunity_version BIGINT NOT NULL,
  crm_quote_id UUID,
  block_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  response JSONB NOT NULL,
  recovery_authorized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  resolution TEXT,
  CONSTRAINT chk_crm_opportunity_lifecycle_block_event_id CHECK (btrim(event_id) <> ''),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_contact CHECK (btrim(contact_id) <> ''),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_version CHECK (opportunity_version >= 1),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_type CHECK (
    event_type IN ('opportunity.quote_sent', 'opportunity.closed', 'opportunity.reopened')
  ),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_hash CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_quote CHECK (
    (event_type = 'opportunity.quote_sent') = (crm_quote_id IS NOT NULL)
  ),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_kind CHECK (
    block_kind IN ('gap', 'transient', 'permanent')
  ),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_reason CHECK (btrim(reason) <> ''),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_status CHECK (http_status BETWEEN 400 AND 599),
  CONSTRAINT chk_crm_opportunity_lifecycle_block_resolution CHECK (
    (resolved_at IS NULL AND resolution IS NULL)
    OR (resolved_at IS NOT NULL AND btrim(resolution) <> '')
  )
);

-- One event_id may have historical rows, but only one unresolved observation.
CREATE UNIQUE INDEX uq_crm_opportunity_lifecycle_active_event_block
ON crm_opportunity_lifecycle_blocks (event_id)
WHERE resolved_at IS NULL;

-- Gaps do not reserve a slot. An unresolved business block does.
CREATE UNIQUE INDEX uq_crm_opportunity_lifecycle_active_slot_block
ON crm_opportunity_lifecycle_blocks (crm_opportunity_id, opportunity_version)
WHERE resolved_at IS NULL AND block_kind IN ('transient', 'permanent');

CREATE INDEX idx_crm_opportunity_lifecycle_blocked_opportunity
ON crm_opportunity_lifecycle_blocks (crm_opportunity_id, opportunity_version)
WHERE resolved_at IS NULL;

REVOKE ALL ON TABLE crm_opportunity_lifecycle_cursors FROM PUBLIC;
REVOKE ALL ON TABLE crm_opportunity_lifecycle_versions FROM PUBLIC;
REVOKE ALL ON TABLE crm_opportunity_lifecycle_blocks FROM PUBLIC;
REVOKE ALL ON SEQUENCE crm_opportunity_lifecycle_blocks_id_seq FROM PUBLIC;

COMMIT;
