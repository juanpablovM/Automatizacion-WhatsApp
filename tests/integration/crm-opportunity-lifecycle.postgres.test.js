// CRM 1.2c T7 storage only (S2, S4, S7): private cursor, consumed-version
// ledger, blocked journal, ACLs, and fail-closed rollback. Event locking,
// classification, receipts, and block processing belong to T8-T10.
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { withMigrationSnapshot } from '../helpers/crm-lifecycle-migration-snapshot.mjs';

const enabled = process.env.TEST_PG_INTEGRATION === '1';
const describeIntegration = enabled ? describe : describe.skip;
const connection = {
  host: process.env.TEST_PGHOST || '127.0.0.1',
  port: Number(process.env.TEST_PGPORT || 55433),
  database: process.env.TEST_PGDATABASE || 'testdb',
  user: process.env.TEST_PGUSER || 'test',
  password: process.env.TEST_PGPASSWORD || 'test',
};
const migrationSql = fs.readFileSync('infra/postgres/migrations/060_crm_opportunity_lifecycle_ordering.sql', 'utf8');
const downSql = fs.readFileSync('infra/postgres/rollback/060_crm_opportunity_lifecycle_ordering.down.sql', 'utf8');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const eventId = (label) => `crm-lifecycle-storage-${label}-${crypto.randomUUID()}`;

const objectState = async (client) => (await client.query(
  `SELECT to_regclass('crm_opportunity_lifecycle_cursors')::text AS cursors,
          to_regclass('crm_opportunity_lifecycle_versions')::text AS versions,
          to_regclass('crm_opportunity_lifecycle_blocks')::text AS blocks`,
)).rows[0];

const expectConstraint = async (client, sql, params, constraint) => {
  await client.query('SAVEPOINT constraint_probe');
  let error;
  try {
    await client.query(sql, params);
  } catch (caught) {
    error = caught;
  }
  await client.query('ROLLBACK TO SAVEPOINT constraint_probe');
  expect(error).toMatchObject({ code: '23505', constraint });
};

describeIntegration('CRM opportunity lifecycle storage (migration 060)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  test('storage objects and indexes exist without any lifecycle processing function', () => withMigrationSnapshot(connection, 60, async (admin) => {
    expect(await objectState(admin)).toEqual({
      cursors: 'crm_opportunity_lifecycle_cursors',
      versions: 'crm_opportunity_lifecycle_versions',
      blocks: 'crm_opportunity_lifecycle_blocks',
    });
    const { rows: indexes } = await admin.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public' AND tablename LIKE 'crm_opportunity_lifecycle_%'
       ORDER BY indexname`,
    );
    expect(indexes.map((row) => row.indexname)).toEqual([
      'crm_opportunity_lifecycle_blocks_pkey',
      'crm_opportunity_lifecycle_cursors_pkey',
      'crm_opportunity_lifecycle_versions_event_id_key',
      'crm_opportunity_lifecycle_versions_pkey',
      'idx_crm_opportunity_lifecycle_blocked_opportunity',
      'idx_crm_opportunity_lifecycle_quote',
      'uq_crm_opportunity_lifecycle_active_event_block',
      'uq_crm_opportunity_lifecycle_active_slot_block',
    ]);
    expect((await admin.query(
      `SELECT proname FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname LIKE 'crm_opportunity_lifecycle_%'`,
    )).rows).toEqual([]);
  }));

  test('before first use, down/up preserves unrelated legacy inbox receipts', () => withMigrationSnapshot(connection, 60, async (admin) => {
    const legacyId = eventId('legacy');
    await admin.query(
      `INSERT INTO crm_inbound_events (event_id, event_type, body_sha256, http_status, response)
       VALUES ($1, 'chat.take', $2, 200, '{"result":"legacy"}'::jsonb)`,
      [legacyId, digest('legacy')],
    );
    await admin.query(downSql);
    expect(await objectState(admin)).toEqual({ cursors: null, versions: null, blocks: null });
    expect((await admin.query(
      'SELECT COUNT(*)::int AS count FROM crm_inbound_events WHERE event_id = $1', [legacyId],
    )).rows[0].count).toBe(1);

    await admin.query(migrationSql);
    expect(await objectState(admin)).toEqual({
      cursors: 'crm_opportunity_lifecycle_cursors',
      versions: 'crm_opportunity_lifecycle_versions',
      blocks: 'crm_opportunity_lifecycle_blocks',
    });
  }));

  test('cursor, ledger, and journal constraints preserve storage authority and history', async () => {
    const opportunity = crypto.randomUUID();
    const quoteA = crypto.randomUUID();
    const quoteB = crypto.randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_cursors
           (crm_opportunity_id, contact_id, consumed_version)
         VALUES ($1, 'wa-contact-storage', 3)`,
        [opportunity],
      );
      for (const [version, quote, result] of [[1, quoteA, 'applied'], [2, quoteB, 'applied'], [3, quoteA, 'ignored_stale']]) {
        await admin.query(
          `INSERT INTO crm_opportunity_lifecycle_versions
             (crm_opportunity_id, opportunity_version, event_id, event_type, body_sha256, crm_quote_id, result)
           VALUES ($1, $2, $3, 'opportunity.quote_sent', $4, $5, $6)`,
          [opportunity, version, eventId(`quote-${version}`), digest(`quote-${version}`), quote, result],
        );
      }
      expect((await admin.query(
        `SELECT opportunity_version, crm_quote_id, result
         FROM crm_opportunity_lifecycle_versions
         WHERE crm_opportunity_id = $1 ORDER BY opportunity_version`,
        [opportunity],
      )).rows).toEqual([
        { opportunity_version: '1', crm_quote_id: quoteA, result: 'applied' },
        { opportunity_version: '2', crm_quote_id: quoteB, result: 'applied' },
        { opportunity_version: '3', crm_quote_id: quoteA, result: 'ignored_stale' },
      ]);

      await expectConstraint(admin,
        `INSERT INTO crm_opportunity_lifecycle_versions
           (crm_opportunity_id, opportunity_version, event_id, event_type, body_sha256, result)
         VALUES ($1, 3, $2, 'opportunity.closed', $3, 'applied')`,
        [opportunity, eventId('duplicate-version'), digest('duplicate-version')],
        'crm_opportunity_lifecycle_versions_pkey');

      const gapOne = eventId('gap-one');
      const gapTwo = eventId('gap-two');
      for (const id of [gapOne, gapTwo]) {
        await admin.query(
          `INSERT INTO crm_opportunity_lifecycle_blocks
             (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
              opportunity_version, block_kind, reason, http_status, response)
           VALUES ($1, 'opportunity.closed', $2, 'wa-contact-storage', $3,
                   5, 'gap', 'opportunity_version_gap', 503, '{"error":"opportunity_version_gap"}')`,
          [id, digest(id), opportunity],
        );
      }
      const blocked = eventId('transient');
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_blocks
           (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
            opportunity_version, block_kind, reason, http_status, response)
         VALUES ($1, 'opportunity.reopened', $2, 'wa-contact-storage', $3,
                 4, 'transient', 'identity_conflict', 409, '{"error":"identity_conflict"}')`,
        [blocked, digest(blocked), opportunity],
      );
      await expectConstraint(admin,
        `INSERT INTO crm_opportunity_lifecycle_blocks
           (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
            opportunity_version, block_kind, reason, http_status, response)
         VALUES ($1, 'opportunity.reopened', $2, 'wa-contact-storage', $3,
                 4, 'permanent', 'contact_mismatch', 422, '{"error":"contact_mismatch"}')`,
        [eventId('same-slot'), digest('same-slot'), opportunity],
        'uq_crm_opportunity_lifecycle_active_slot_block');
      await admin.query(
        `UPDATE crm_opportunity_lifecycle_blocks
         SET resolved_at = NOW(), resolution = 'recovered'
         WHERE event_id = $1`, [blocked],
      );
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_blocks
           (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
            opportunity_version, block_kind, reason, http_status, response)
         VALUES ($1, 'opportunity.reopened', $2, 'wa-contact-storage', $3,
                 4, 'permanent', 'contact_mismatch', 422, '{"error":"contact_mismatch"}')`,
        [eventId('replacement-slot'), digest('replacement-slot'), opportunity],
      );
      expect((await admin.query(
        `SELECT COUNT(*)::int AS count FROM crm_opportunity_lifecycle_blocks
         WHERE crm_opportunity_id = $1`, [opportunity],
      )).rows[0].count).toBe(4);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('PUBLIC and a separate non-owner role cannot read or write private storage', async () => {
    const tables = [
      'crm_opportunity_lifecycle_cursors',
      'crm_opportunity_lifecycle_versions',
      'crm_opportunity_lifecycle_blocks',
    ];
    const { rows: publicPrivileges } = await admin.query(
      `SELECT c.relname, a.privilege_type
       FROM pg_class c
       CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
       WHERE c.relname = ANY($1::text[]) AND a.grantee = 0`, [tables],
    );
    expect(publicPrivileges).toEqual([]);

    const role = `crm_storage_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      const denied = async (sql, params = []) => {
        await admin.query('SAVEPOINT denied_probe');
        await admin.query(`SET LOCAL ROLE ${role}`);
        let error;
        try { await admin.query(sql, params); } catch (caught) { error = caught; }
        await admin.query('ROLLBACK TO SAVEPOINT denied_probe');
        expect(error).toMatchObject({ code: '42501' });
      };
      await denied('SELECT * FROM crm_opportunity_lifecycle_cursors');
      await denied(
        `INSERT INTO crm_opportunity_lifecycle_cursors
           (crm_opportunity_id, contact_id, consumed_version) VALUES ($1, 'denied', 0)`,
        [crypto.randomUUID()],
      );
      await denied("SELECT nextval('crm_opportunity_lifecycle_blocks_id_seq')");
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('down refuses real receipt and blocked evidence without partial drops or data loss', async () => {
    const opportunity = crypto.randomUUID();
    const receiptId = eventId('real-receipt');
    const blockId = eventId('real-block');
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_cursors
         (crm_opportunity_id, contact_id, consumed_version)
       VALUES ($1, 'wa-contact-evidence', 1)`, [opportunity],
    );
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_versions
         (crm_opportunity_id, opportunity_version, event_id, event_type, body_sha256, result)
       VALUES ($1, 1, $2, 'opportunity.closed', $3, 'applied')`,
      [opportunity, receiptId, digest('real-receipt')],
    );
    await admin.query(
      `INSERT INTO crm_inbound_events (event_id, event_type, body_sha256, http_status, response)
       VALUES ($1, 'opportunity.closed', $2, 200, '{"result":"applied"}'::jsonb)`,
      [receiptId, digest('real-receipt')],
    );
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_blocks
         (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
          opportunity_version, block_kind, reason, http_status, response)
       VALUES ($1, 'opportunity.reopened', $2, 'wa-contact-evidence', $3,
               2, 'transient', 'identity_conflict', 409, '{"error":"identity_conflict"}')`,
      [blockId, digest('real-block'), opportunity],
    );

    let error;
    try { await admin.query(downSql); } catch (caught) {
      error = caught;
      await admin.query('ROLLBACK');
    }
    expect(error).toMatchObject({
      code: 'P0001', message: 'crm_opportunity_lifecycle_down: lifecycle evidence exists',
    });
    expect(await objectState(admin)).toEqual({
      cursors: 'crm_opportunity_lifecycle_cursors',
      versions: 'crm_opportunity_lifecycle_versions',
      blocks: 'crm_opportunity_lifecycle_blocks',
    });
    expect((await admin.query(
      `SELECT
         (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id = $1) AS cursors,
         (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions WHERE event_id = $2) AS versions,
         (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE event_id = $3) AS blocks,
         (SELECT COUNT(*)::int FROM crm_inbound_events WHERE event_id = $2) AS receipts`,
      [opportunity, receiptId, blockId],
    )).rows[0]).toEqual({ cursors: 1, versions: 1, blocks: 1, receipts: 1 });
  });
});
