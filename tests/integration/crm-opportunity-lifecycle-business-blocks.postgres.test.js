// CRM 1.2c T11 (S4, S7): private business-condition block and recovery.
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const enabled = process.env.TEST_PG_INTEGRATION === '1';
const describeIntegration = enabled ? describe : describe.skip;
const connection = {
  host: process.env.TEST_PGHOST || '127.0.0.1',
  port: Number(process.env.TEST_PGPORT || 55433),
  database: process.env.TEST_PGDATABASE || 'testdb',
  user: process.env.TEST_PGUSER || 'test',
  password: process.env.TEST_PGPASSWORD || 'test',
};
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const eventId = (label) => `crm-lifecycle-business-${label}-${crypto.randomUUID()}`;
const signatures = {
  block: 'crm_opportunity_lifecycle_block_reopened(text,text,text,text,uuid,bigint,uuid,text)',
  recover: 'crm_opportunity_lifecycle_recover_reopened(text,text,text,text,uuid,bigint,uuid,boolean,boolean)',
};
const args = (input) => [
  input.id, digest(input.body), input.type || 'opportunity.reopened', input.contact || 'wa-business',
  input.opportunity, input.version, input.quote || null,
];
const holdGap = async (client, input) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_hold_gap($1,$2,$3,$4,$5,$6,$7)', args(input),
)).rows[0];
const blockReopened = async (client, input, reason) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_block_reopened($1,$2,$3,$4,$5,$6,$7,$8)',
  [...args({ ...input, type: 'opportunity.reopened' }), reason],
)).rows[0];
const recoverReopened = async (client, input, authorized, eligible) => (await client.query(
  'SELECT * FROM crm_opportunity_lifecycle_recover_reopened($1,$2,$3,$4,$5,$6,$7,$8,$9)',
  [...args({ ...input, type: 'opportunity.reopened' }), authorized, eligible],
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
const rowsFor = async (client, event) => (await client.query(
  `SELECT block_kind, reason, body_sha256, contact_id, crm_opportunity_id::text,
          opportunity_version, http_status, response, recovery_authorized_at,
          resolved_at IS NOT NULL AS resolved, resolution
   FROM crm_opportunity_lifecycle_blocks WHERE event_id = $1 ORDER BY id`,
  [event],
)).rows;
const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity lifecycle business blocks (migration 064)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  test('two private helpers preserve the locked 063/062 call chain without authority metadata', async () => {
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
    expect(rows.find((row) => row.signature.startsWith('crm_opportunity_lifecycle_block_reopened')).source)
      .toContain('crm_opportunity_lifecycle_hold_gap');
    expect(rows.find((row) => row.signature.startsWith('crm_opportunity_lifecycle_recover_reopened')).source)
      .toContain('crm_opportunity_lifecycle_finalize');
    expect(rows.map((row) => row.source).join('\n')).not.toContain('recovery_authorized_at =');
  });

  test('mature exact gap becomes the truthful transient or permanent business block without finalization', async () => {
    const opportunity = crypto.randomUUID();
    const v1 = { id: eventId('gap-v1'), body: '{"version":1}', type: 'opportunity.closed', opportunity, version: 1 };
    const v2 = { id: eventId('gap-v2'), body: '{"version":2}', type: 'opportunity.closed', opportunity, version: 2 };
    const gap = { id: eventId('gap-v3'), body: '{"version":3}', opportunity, version: 3 };
    await holdGap(admin, gap);
    const initial = await state(admin, opportunity, [v1.id, v2.id, gap.id]);
    expect(await blockReopened(admin, gap, 'invalid_seller')).toMatchObject({
      classification: 'opportunity_version_gap', http_status: 503,
      response: { expected_opportunity_version: 1 }, apply_effects: false,
    });
    expect(await state(admin, opportunity, [v1.id, v2.id, gap.id])).toEqual(initial);
    await finalize(admin, v1);
    expect(await blockReopened(admin, gap, 'invalid_seller')).toMatchObject({
      classification: 'opportunity_version_gap', response: { expected_opportunity_version: 2 },
    });
    await finalize(admin, v2);
    expect(await blockReopened(admin, gap, 'invalid_seller')).toMatchObject({
      classification: 'blocked_event', http_status: 422,
      response: { error: 'invalid_seller', event_id: gap.id }, apply_effects: false,
    });
    expect(await state(admin, opportunity, [v1.id, v2.id, gap.id])).toEqual({
      consumed: '2', versions: 2, blocks: 2, active_blocks: 1, receipts: 2,
    });
    expect(await rowsFor(admin, gap.id)).toEqual([
      expect.objectContaining({
        block_kind: 'gap', reason: 'opportunity_version_gap', body_sha256: digest(gap.body),
        contact_id: 'wa-business', crm_opportunity_id: opportunity, opportunity_version: '3', resolved: true,
      }),
      expect.objectContaining({
        block_kind: 'transient', reason: 'invalid_seller', body_sha256: digest(gap.body),
        contact_id: 'wa-business', crm_opportunity_id: opportunity, opportunity_version: '3', resolved: false,
      }),
    ]);
    const blocked = await state(admin, opportunity, [v1.id, v2.id, gap.id]);
    expect(await blockReopened(admin, { ...gap, body: '{"changed":true}' }, 'invalid_seller')).toMatchObject({
      classification: 'event_conflict', http_status: 409,
    });
    expect(await state(admin, opportunity, [v1.id, v2.id, gap.id])).toEqual(blocked);

    const permanentOpportunity = crypto.randomUUID();
    const p1 = { id: eventId('permanent-v1'), body: '{"version":1}', type: 'opportunity.closed', opportunity: permanentOpportunity, version: 1 };
    const permanent = { id: eventId('permanent-v2'), body: '{"version":2}', opportunity: permanentOpportunity, version: 2 };
    await holdGap(admin, permanent);
    await finalize(admin, p1);
    expect(await blockReopened(admin, permanent, 'contact_mismatch')).toMatchObject({
      classification: 'blocked_event', http_status: 422,
      response: { error: 'contact_mismatch' },
    });
    expect(await rowsFor(admin, permanent.id)).toEqual([
      expect.objectContaining({ block_kind: 'gap', resolved: true }),
      expect.objectContaining({ block_kind: 'permanent', reason: 'contact_mismatch', resolved: false }),
    ]);

    const competingOpportunity = crypto.randomUUID();
    const c1 = { id: eventId('competing-v1'), body: '{"version":1}', type: 'opportunity.closed', opportunity: competingOpportunity, version: 1 };
    const competingGap = { id: eventId('competing-gap-v2'), body: '{"gap":2}', opportunity: competingOpportunity, version: 2 };
    const reserved = { id: eventId('competing-held-v2'), body: '{"held":2}', opportunity: competingOpportunity, version: 2 };
    await holdGap(admin, competingGap);
    await finalize(admin, c1);
    await blockReopened(admin, reserved, 'identity_conflict');
    const competingBefore = await state(admin, competingOpportunity, [c1.id, competingGap.id, reserved.id]);
    expect(await blockReopened(admin, competingGap, 'invalid_seller')).toMatchObject({
      classification: 'opportunity_version_conflict', http_status: 409, apply_effects: false,
    });
    expect(await state(admin, competingOpportunity, [c1.id, competingGap.id, reserved.id])).toEqual(competingBefore);
    expect((await rowsFor(admin, competingGap.id))[0]).toMatchObject({ block_kind: 'gap', resolved: false });
  });

  test('terminal exact replay wins over a different diagnosis and an historical gap', async () => {
    const opportunity = crypto.randomUUID();
    const input = { id: eventId('terminal'), body: '{"terminal":true}', opportunity, version: 1 };
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_blocks
         (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
          opportunity_version, block_kind, reason, http_status, response, resolved_at, resolution)
       VALUES ($1::text, 'opportunity.reopened', $2::text, 'wa-business', $3::uuid,
               1, 'gap', 'opportunity_version_gap', 503,
               jsonb_build_object('error', 'opportunity_version_gap', 'event_id', $1::text), NOW(), 'test_history')`,
      [input.id, digest(input.body), opportunity],
    );
    const applied = await finalize(admin, input);
    expect(applied).toMatchObject({ classification: 'applied', http_status: 200 });
    expect(await blockReopened(admin, input, 'contact_mismatch')).toEqual({
      classification: 'terminal_replay', http_status: 200,
      response: applied.response, replayed: true, apply_effects: false,
    });
    expect(await state(admin, opportunity, [input.id])).toEqual({
      consumed: '1', versions: 1, blocks: 1, active_blocks: 0, receipts: 1,
    });

    const heldOpportunity = crypto.randomUUID();
    const held = { id: eventId('held-reason'), body: '{"held":true}', opportunity: heldOpportunity, version: 1 };
    const original = await blockReopened(admin, held, 'identity_conflict');
    expect(await blockReopened(admin, held, 'invalid_seller')).toEqual(original);
    expect(await rowsFor(admin, held.id)).toHaveLength(1);
  });

  test('transient recovery requires both trusted decisions and is atomic with final receipt', async () => {
    const opportunity = crypto.randomUUID();
    const input = { id: eventId('recover'), body: '{"recover":true}', opportunity, version: 1 };
    await blockReopened(admin, input, 'identity_conflict');
    const before = await state(admin, opportunity, [input.id]);
    expect(await recoverReopened(admin, input, false, true)).toMatchObject({ classification: 'blocked_event' });
    expect(await recoverReopened(admin, input, true, false)).toMatchObject({ classification: 'blocked_event' });
    expect(await recoverReopened(admin, { ...input, body: '{"changed":true}' }, true, true)).toMatchObject({
      classification: 'event_conflict', http_status: 409,
    });
    expect(await state(admin, opportunity, [input.id])).toEqual(before);

    const caller = await connected();
    try {
      await caller.query('BEGIN');
      expect(await recoverReopened(caller, input, true, true)).toMatchObject({
        classification: 'applied', apply_effects: true,
      });
      expect(await state(caller, opportunity, [input.id])).toEqual({
        consumed: '1', versions: 1, blocks: 1, active_blocks: 0, receipts: 1,
      });
      await caller.query('ROLLBACK');
    } finally {
      await caller.query('ROLLBACK').catch(() => {});
      await caller.end();
    }
    expect(await state(admin, opportunity, [input.id])).toEqual(before);
    const applied = await recoverReopened(admin, input, true, true);
    expect(applied).toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await recoverReopened(admin, input, true, true)).toEqual({
      classification: 'terminal_replay', http_status: 200,
      response: applied.response, replayed: true, apply_effects: false,
    });
    expect((await rowsFor(admin, input.id))[0]).toMatchObject({
      reason: 'identity_conflict', resolved: true, recovery_authorized_at: null,
    });
  });

  test('permanent blocks never recover and known 062 rejection restores a transient hold', async () => {
    const permanentOpportunity = crypto.randomUUID();
    const permanent = { id: eventId('never-recover'), body: '{}', opportunity: permanentOpportunity, version: 1 };
    const original = await blockReopened(admin, permanent, 'contact_mismatch');
    expect(await recoverReopened(admin, permanent, true, true)).toEqual(original);
    expect((await rowsFor(admin, permanent.id))[0]).toMatchObject({ resolved: false });

    const opportunity = crypto.randomUUID();
    const predecessor = {
      id: eventId('reject-v1'), body: '{"version":1}', type: 'opportunity.closed',
      contact: 'wa-contact-a', opportunity, version: 1,
    };
    const blocked = {
      id: eventId('reject-v2'), body: '{"version":2}', contact: 'wa-contact-b', opportunity, version: 2,
    };
    await finalize(admin, predecessor);
    await blockReopened(admin, blocked, 'invalid_seller');
    const before = await state(admin, opportunity, [predecessor.id, blocked.id]);
    expect(await recoverReopened(admin, blocked, true, true)).toMatchObject({
      classification: 'contact_mismatch', http_status: 422, apply_effects: false,
    });
    expect(await state(admin, opportunity, [predecessor.id, blocked.id])).toEqual(before);
    expect((await rowsFor(admin, blocked.id))[0]).toMatchObject({
      block_kind: 'transient', reason: 'invalid_seller', resolved: false,
    });
  });

  test('concurrent diagnosis reserves one slot and concurrent recovery has one final owner', async () => {
    const opportunity = crypto.randomUUID();
    const leftInput = { id: eventId('diagnose-left'), body: '{"fork":"left"}', opportunity, version: 1 };
    const rightInput = { id: eventId('diagnose-right'), body: '{"fork":"right"}', opportunity, version: 1 };
    const left = await connected();
    const right = await connected();
    try {
      const diagnosed = await Promise.all([
        blockReopened(left, leftInput, 'identity_conflict'),
        blockReopened(right, rightInput, 'invalid_seller'),
      ]);
      expect(diagnosed.map((row) => row.classification).sort()).toEqual(['blocked_event', 'blocked_slot']);
    } finally {
      await Promise.all([left.end(), right.end()]);
    }

    const recoveryOpportunity = crypto.randomUUID();
    const recovery = { id: eventId('recovery-race'), body: '{"race":true}', opportunity: recoveryOpportunity, version: 1 };
    await blockReopened(admin, recovery, 'invalid_seller');
    const first = await connected();
    const second = await connected();
    try {
      const recovered = await Promise.all([
        recoverReopened(first, recovery, true, true),
        recoverReopened(second, recovery, true, true),
      ]);
      expect(recovered.map((row) => row.classification).sort()).toEqual(['applied', 'terminal_replay']);
      expect(await state(admin, recoveryOpportunity, [recovery.id])).toEqual({
        consumed: '1', versions: 1, blocks: 1, active_blocks: 0, receipts: 1,
      });
    } finally {
      await Promise.all([first.end(), second.end()]);
    }
  });

  test('invalid input and real non-owner calls fail without writes', async () => {
    const opportunity = crypto.randomUUID();
    const input = { id: eventId('invalid'), body: '{}', opportunity, version: 1 };
    await expect(blockReopened(admin, input, 'invented_reason')).rejects.toMatchObject({ code: 'P0001' });
    expect(await state(admin, opportunity, [input.id])).toEqual({
      consumed: '-1', versions: 0, blocks: 0, active_blocks: 0, receipts: 0,
    });

    const role = `crm_business_probe_${crypto.randomUUID().replaceAll('-', '')}`;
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
      await denied(() => blockReopened(admin, input, 'identity_conflict'));
      await denied(() => recoverReopened(admin, input, true, true));
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('064 down/up removes only helpers and preserves journal, versions, and inbox evidence', async () => {
    const migrationSql = fs.readFileSync('infra/postgres/migrations/064_crm_opportunity_lifecycle_business_blocks.sql', 'utf8');
    const downSql = fs.readFileSync('infra/postgres/rollback/064_crm_opportunity_lifecycle_business_blocks.down.sql', 'utf8');
    const opportunity = crypto.randomUUID();
    const input = { id: eventId('down'), body: '{"down":true}', opportunity, version: 1 };
    await blockReopened(admin, input, 'identity_conflict');
    await recoverReopened(admin, input, true, true);
    const before = await state(admin, opportunity, [input.id]);
    await admin.query(downSql);
    for (const signature of Object.values(signatures)) {
      expect((await admin.query('SELECT to_regprocedure($1) AS fn', [signature])).rows[0].fn).toBeNull();
    }
    expect(await state(admin, opportunity, [input.id])).toEqual(before);
    expect((await admin.query(
      `SELECT to_regprocedure('crm_opportunity_lifecycle_hold_gap(text,text,text,text,uuid,bigint,uuid)') IS NOT NULL AS present`,
    )).rows[0].present).toBe(true);
    await admin.query(migrationSql);
  });
});
