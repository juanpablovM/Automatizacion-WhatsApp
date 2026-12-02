// CRM 1.2c T10 revised (S4, S7): gap-only hold/readiness/finalization.
// Business-condition blocks and recovery move to T11.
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
const migrationSql = fs.readFileSync('infra/postgres/migrations/063_crm_opportunity_lifecycle_recovery.sql', 'utf8');
const downSql = fs.readFileSync('infra/postgres/rollback/063_crm_opportunity_lifecycle_recovery.down.sql', 'utf8');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const eventId = (label) => `crm-lifecycle-gap-${label}-${crypto.randomUUID()}`;
const signatures = {
  hold: 'crm_opportunity_lifecycle_hold_gap(text,text,text,text,uuid,bigint,uuid)',
  finish: 'crm_opportunity_lifecycle_finish_gap(text,text,text,text,uuid,bigint,uuid,boolean)',
};

const args = (input) => [
  input.id, digest(input.body), input.type || 'opportunity.closed', input.contact || 'wa-gap',
  input.opportunity, input.version, input.quote || null,
];
const holdGap = async (client, input) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_hold_gap($1,$2,$3,$4,$5,$6,$7)', args(input),
)).rows[0];
const finishGap = async (client, input, eligible) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_finish_gap($1,$2,$3,$4,$5,$6,$7,$8)',
  [...args(input), eligible],
)).rows[0];
const finalize = async (client, input) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_finalize($1,$2,$3,$4,$5,$6,$7)', args(input),
)).rows[0];
const state = async (client, opportunity, ids) => (await client.query(
  `SELECT
     COALESCE((SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id = $1), -1) AS consumed,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions WHERE crm_opportunity_id = $1) AS versions,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id = $1) AS blocks,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id = $1 AND resolved_at IS NULL) AS active_blocks,
     (SELECT COUNT(*)::int FROM crm_inbound_events WHERE event_id = ANY($2::text[])) AS receipts`,
  [opportunity, ids],
)).rows[0];
const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity lifecycle gap recovery (migration 063)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  test('only two private gap helpers exist and use T8 classification', () => withMigrationSnapshot(connection, 63, async (admin) => {
    const { rows } = await admin.query(
      `SELECT p.oid::regprocedure::text AS signature, pg_get_functiondef(p.oid) AS source,
              EXISTS (
                SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
              ) AS public_execute
       FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY signature`,
      [Object.values(signatures)],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => !row.public_execute)).toBe(true);
    expect(rows.find((row) => row.signature.startsWith('crm_opportunity_lifecycle_hold_gap')).source)
      .toContain('crm_opportunity_lifecycle_classify');
    expect(rows.find((row) => row.signature.startsWith('crm_opportunity_lifecycle_finish_gap')).source)
      .toContain('crm_opportunity_lifecycle_hold_gap');
    expect((await admin.query(
      `SELECT proname FROM pg_proc WHERE proname IN (
         'crm_opportunity_lifecycle_block_reopened', 'crm_opportunity_lifecycle_recover_reopened'
       )`,
    )).rows).toEqual([]);
  }));

  test('ready gap read and eligible=false never finalize or mutate', async () => {
    const opportunity = crypto.randomUUID();
    const v1 = { id: eventId('ready-v1'), body: '{"version":1}', opportunity, version: 1 };
    const v2 = { id: eventId('ready-v2'), body: '{"version":2}', opportunity, version: 2 };
    await holdGap(admin, v2);
    await finalize(admin, v1);
    const before = await state(admin, opportunity, [v1.id, v2.id]);
    expect(await holdGap(admin, v2)).toMatchObject({
      classification: 'gap_ready', http_status: null, apply_effects: false,
    });
    expect(await finishGap(admin, v2, false)).toMatchObject({
      classification: 'gap_ready', http_status: null, apply_effects: false,
    });
    await expect(finishGap(admin, v2, null)).rejects.toMatchObject({ code: 'P0001' });
    expect(await state(admin, opportunity, [v1.id, v2.id])).toEqual(before);
  });

  test('ready exact gap with a competing reserved slot returns safe conflict without evidence loss', async () => {
    const opportunity = crypto.randomUUID();
    const v1 = { id: eventId('reserved-v1'), body: '{"version":1}', opportunity, version: 1 };
    const gap = { id: eventId('reserved-gap-v2'), body: '{"version":2}', opportunity, version: 2 };
    await holdGap(admin, gap);
    await finalize(admin, v1);
    const blockerId = eventId('reserved-other-v2');
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_blocks
         (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
          opportunity_version, block_kind, reason, http_status, response)
       VALUES ($1, 'opportunity.reopened', $2, 'wa-gap', $3,
               2, 'transient', 'identity_conflict', 409, '{"error":"identity_conflict"}')`,
      [blockerId, digest('reserved-other'), opportunity],
    );
    const before = await state(admin, opportunity, [v1.id, gap.id, blockerId]);
    expect(await holdGap(admin, gap)).toMatchObject({
      classification: 'opportunity_version_conflict', http_status: 409, apply_effects: false,
    });
    expect(await finishGap(admin, gap, true)).toMatchObject({
      classification: 'opportunity_version_conflict', http_status: 409, apply_effects: false,
    });
    expect(await state(admin, opportunity, [v1.id, gap.id, blockerId])).toEqual(before);
  });

  test('pins exact gap bytes, recomputes expected, and finalizes atomically only when eligible', async () => {
    const opportunity = crypto.randomUUID();
    const v1 = { id: eventId('flow-v1'), body: '{"version":1}', opportunity, version: 1 };
    const v2 = { id: eventId('flow-v2'), body: '{"version":2}', opportunity, version: 2 };
    const v3 = { id: eventId('flow-v3'), body: '{"version":3}', opportunity, version: 3 };
    expect(await holdGap(admin, v3)).toMatchObject({
      classification: 'opportunity_version_gap', response: { expected_opportunity_version: 1 },
    });
    const held = await state(admin, opportunity, [v1.id, v2.id, v3.id]);
    expect(await holdGap(admin, { ...v3, body: '{"version":3,"changed":true}' })).toMatchObject({
      classification: 'event_conflict', http_status: 409,
    });
    expect(await holdGap(admin, { ...v3, contact: 'wa-changed-identity' })).toMatchObject({
      classification: 'event_conflict', http_status: 409,
    });
    expect(await state(admin, opportunity, [v1.id, v2.id, v3.id])).toEqual(held);
    await finalize(admin, v1);
    expect(await holdGap(admin, v3)).toMatchObject({
      classification: 'opportunity_version_gap', response: { expected_opportunity_version: 2 },
    });
    await finalize(admin, v2);
    expect(await holdGap(admin, v3)).toMatchObject({ classification: 'gap_ready' });

    const caller = await connected();
    try {
      await caller.query('BEGIN');
      expect(await finishGap(caller, v3, true)).toMatchObject({ classification: 'applied', apply_effects: true });
      expect(await state(caller, opportunity, [v1.id, v2.id, v3.id])).toEqual({
        consumed: '3', versions: 3, blocks: 1, active_blocks: 0, receipts: 3,
      });
      await caller.query('ROLLBACK');
    } finally {
      await caller.query('ROLLBACK').catch(() => {});
      await caller.end();
    }
    expect(await state(admin, opportunity, [v1.id, v2.id, v3.id])).toEqual({
      consumed: '2', versions: 2, blocks: 1, active_blocks: 1, receipts: 2,
    });
    const finalized = await finishGap(admin, v3, true);
    expect(finalized).toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await holdGap(admin, v3)).toEqual({
      classification: 'terminal_replay', http_status: 200,
      response: finalized.response, replayed: true, apply_effects: false,
    });
  });

  test('eligible duplicate quote consumes the ready gap as ignored_stale', async () => {
    const opportunity = crypto.randomUUID();
    const quote = crypto.randomUUID();
    const v1 = {
      id: eventId('quote-v1'), body: '{"quote":1}', type: 'opportunity.quote_sent',
      opportunity, version: 1, quote,
    };
    const v2 = {
      id: eventId('quote-v2'), body: '{"quote":2}', type: 'opportunity.quote_sent',
      opportunity, version: 2, quote,
    };
    await holdGap(admin, v2);
    await finalize(admin, v1);
    expect(await finishGap(admin, v2, true)).toMatchObject({
      classification: 'ignored_stale', http_status: 200, apply_effects: false,
    });
    expect(await state(admin, opportunity, [v1.id, v2.id])).toEqual({
      consumed: '2', versions: 2, blocks: 1, active_blocks: 0, receipts: 2,
    });
  });

  test('known finalize rejection stays structured and leaves the gap active', async () => {
    const opportunity = crypto.randomUUID();
    const gap = {
      id: eventId('mismatch-v2'), body: '{"version":2}', contact: 'wa-contact-b', opportunity, version: 2,
    };
    const predecessor = {
      id: eventId('mismatch-v1'), body: '{"version":1}', contact: 'wa-contact-a', opportunity, version: 1,
    };
    await holdGap(admin, gap);
    await finalize(admin, predecessor);
    const before = await state(admin, opportunity, [gap.id, predecessor.id]);
    expect(await holdGap(admin, gap)).toMatchObject({ classification: 'gap_ready' });
    expect(await finishGap(admin, gap, true)).toMatchObject({
      classification: 'contact_mismatch', http_status: 422, apply_effects: false,
    });
    expect(await state(admin, opportunity, [gap.id, predecessor.id])).toEqual(before);
  });

  test('concurrent eligible fork retries produce one final owner and one safe conflict', async () => {
    const opportunity = crypto.randomUUID();
    const v1 = { id: eventId('race-v1'), body: '{"version":1}', opportunity, version: 1 };
    const leftInput = { id: eventId('race-left-v2'), body: '{"fork":"left"}', opportunity, version: 2 };
    const rightInput = { id: eventId('race-right-v2'), body: '{"fork":"right"}', opportunity, version: 2 };
    await holdGap(admin, leftInput);
    await holdGap(admin, rightInput);
    await finalize(admin, v1);
    const left = await connected();
    const right = await connected();
    try {
      const results = await Promise.all([
        finishGap(left, leftInput, true), finishGap(right, rightInput, true),
      ]);
      expect(results.map((row) => row.classification).sort()).toEqual(['applied', 'opportunity_version_conflict']);
      expect(await state(admin, opportunity, [v1.id, leftInput.id, rightInput.id])).toEqual({
        consumed: '2', versions: 2, blocks: 2, active_blocks: 1, receipts: 2,
      });
    } finally {
      await Promise.all([left.end(), right.end()]);
    }
  });

  test('non-owner denial and 063 down/up preserve gap audit data', async () => {
    const role = `crm_gap_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      const denied = async (operation) => {
        await admin.query('SAVEPOINT denied_call');
        await admin.query(`SET LOCAL ROLE ${role}`);
        let error;
        try { await operation(); } catch (caught) { error = caught; }
        await admin.query('ROLLBACK TO SAVEPOINT denied_call');
        expect(error).toMatchObject({ code: '42501' });
      };
      const deniedInput = { id: eventId('denied'), body: '{}', opportunity: crypto.randomUUID(), version: 2 };
      await denied(() => holdGap(admin, deniedInput));
      await denied(() => finishGap(admin, deniedInput, true));
    } finally {
      await admin.query('ROLLBACK');
    }

    const opportunity = crypto.randomUUID();
    const gap = { id: eventId('down-gap'), body: '{"version":2}', opportunity, version: 2 };
    await holdGap(admin, gap);
    const before = await state(admin, opportunity, [gap.id]);
    await admin.query(downSql);
    for (const value of Object.values(signatures)) {
      expect((await admin.query('SELECT to_regprocedure($1) AS fn', [value])).rows[0].fn).toBeNull();
    }
    expect(await state(admin, opportunity, [gap.id])).toEqual(before);
    await admin.query(migrationSql);
  });
});
