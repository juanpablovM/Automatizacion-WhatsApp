// CRM 1.2c T9 (S3, S4, S7): atomically consume the next lifecycle version
// with its terminal inbox receipt. Business effects remain caller-owned.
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
const migrationSql = fs.readFileSync('infra/postgres/migrations/062_crm_opportunity_lifecycle_final_receipts.sql', 'utf8');
const downSql = fs.readFileSync('infra/postgres/rollback/062_crm_opportunity_lifecycle_final_receipts.down.sql', 'utf8');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const eventId = (label) => `crm-lifecycle-final-${label}-${crypto.randomUUID()}`;
const signature = 'crm_opportunity_lifecycle_finalize(text,text,text,text,uuid,bigint,uuid)';

const finalize = async (client, {
  id, body, type = 'opportunity.closed', contact = 'wa-final', opportunity, version, quote = null,
}) => (await client.query(
  `SELECT * FROM crm_opportunity_lifecycle_finalize(
     $1::text, $2::text, $3::text, $4::text, $5::uuid, $6::bigint, $7::uuid
   )`, [id, digest(body), type, contact, opportunity, version, quote],
)).rows[0];

const classify = async (client, input) => (await client.query(
  `SELECT * FROM crm_opportunity_lifecycle_classify(
     $1::text, $2::text, $3::text, $4::text, $5::uuid, $6::bigint, $7::uuid
   )`, [input.id, digest(input.body), input.type || 'opportunity.closed', input.contact || 'wa-final',
    input.opportunity, input.version, input.quote || null],
)).rows[0];

const scopedCounts = async (client, opportunity, ids = []) => (await client.query(
  `SELECT
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id = $1) AS cursors,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions WHERE crm_opportunity_id = $1) AS versions,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id = $1) AS blocks,
     (SELECT COUNT(*)::int FROM crm_inbound_events WHERE event_id = ANY($2::text[])) AS receipts`,
  [opportunity, ids],
)).rows[0];

const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity lifecycle final receipts (migration 062)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  test('private finalize interface exists and reclassifies before any write', async () => {
    const { rows: [fn] } = await admin.query(
      `SELECT p.oid::regprocedure::text AS signature, p.prosecdef,
              pg_get_functiondef(p.oid) AS source,
              EXISTS (
                SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
              ) AS public_execute
       FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature],
    );
    expect(fn.signature).toContain('crm_opportunity_lifecycle_finalize');
    expect(fn.prosecdef).toBe(false);
    expect(fn.public_execute).toBe(false);
    const classifyCall = fn.source.indexOf('crm_opportunity_lifecycle_classify');
    expect(classifyCall).toBeGreaterThan(-1);
    expect(fn.source.indexOf('INSERT INTO crm_opportunity_lifecycle_cursors')).toBeGreaterThan(classifyCall);
    expect(fn.source.indexOf('INSERT INTO crm_inbound_events')).toBeGreaterThan(classifyCall);
    expect(fn.source).not.toContain('crm_opportunity_lifecycle_blocks (');
  });

  test('full quote history A to B to A consumes every version and replays the exact final response', async () => {
    const opportunity = crypto.randomUUID();
    const quoteA = crypto.randomUUID();
    const quoteB = crypto.randomUUID();
    const events = [
      { id: eventId('quote-a-v1'), body: '{"quote":"A","version":1}', quote: quoteA, version: 1 },
      { id: eventId('quote-b-v2'), body: '{"quote":"B","version":2}', quote: quoteB, version: 2 },
      { id: eventId('quote-a-v3'), body: '{"quote":"A","version":3}', quote: quoteA, version: 3 },
    ];
    const results = [];
    for (const input of events) {
      results.push(await finalize(admin, {
        ...input, type: 'opportunity.quote_sent', opportunity,
      }));
    }
    expect(results.map((row) => [row.classification, row.apply_effects])).toEqual([
      ['applied', true], ['applied', true], ['ignored_stale', false],
    ]);
    expect(results.every((row) => row.http_status === 200 && !row.replayed)).toBe(true);

    const finalResponse = results[2].response;
    expect(await finalize(admin, {
      ...events[2], type: 'opportunity.quote_sent', opportunity,
    })).toEqual({
      classification: 'terminal_replay', http_status: 200,
      response: finalResponse, replayed: true, apply_effects: false,
    });
    expect(await finalize(admin, {
      ...events[2], body: '{"quote":"A","version":3,"changed":true}',
      type: 'opportunity.quote_sent', opportunity,
    })).toMatchObject({
      classification: 'event_conflict', http_status: 409, replayed: false, apply_effects: false,
    });

    expect((await admin.query(
      `SELECT opportunity_version, crm_quote_id, result
       FROM crm_opportunity_lifecycle_versions
       WHERE crm_opportunity_id = $1 ORDER BY opportunity_version`, [opportunity],
    )).rows).toEqual([
      { opportunity_version: '1', crm_quote_id: quoteA, result: 'applied' },
      { opportunity_version: '2', crm_quote_id: quoteB, result: 'applied' },
      { opportunity_version: '3', crm_quote_id: quoteA, result: 'ignored_stale' },
    ]);
    expect((await admin.query(
      'SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id = $1', [opportunity],
    )).rows[0].consumed_version).toBe('3');
    expect((await admin.query(
      'SELECT COUNT(*)::int AS count FROM crm_inbound_events WHERE event_id = ANY($1)',
      [events.map((event) => event.id)],
    )).rows[0].count).toBe(3);
  });

  test('gap, blocked status, and bound-contact mismatch never advance storage or create receipts', async () => {
    const gapOpportunity = crypto.randomUUID();
    const gapId = eventId('gap-v2');
    expect(await finalize(admin, {
      id: gapId, body: '{"version":2}', opportunity: gapOpportunity, version: 2,
    })).toMatchObject({
      classification: 'opportunity_version_gap', http_status: 503, apply_effects: false,
    });
    expect(await scopedCounts(admin, gapOpportunity, [gapId])).toEqual({
      cursors: 0, versions: 0, blocks: 0, receipts: 0,
    });

    const blockedOpportunity = crypto.randomUUID();
    const blockedId = eventId('blocked-v1');
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_blocks
         (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
          opportunity_version, block_kind, reason, http_status, response)
       VALUES ($1, 'opportunity.reopened', $2, 'wa-final', $3,
               1, 'transient', 'identity_conflict', 409, $4::jsonb)`,
      [blockedId, digest('{"blocked":true}'), blockedOpportunity,
        JSON.stringify({ error: 'identity_conflict', event_id: blockedId })],
    );
    const beforeBlocked = await scopedCounts(admin, blockedOpportunity, [blockedId]);
    expect(await finalize(admin, {
      id: blockedId, body: '{"blocked":true}', type: 'opportunity.reopened',
      opportunity: blockedOpportunity, version: 1,
    })).toMatchObject({ classification: 'blocked_event', http_status: 409, apply_effects: false });
    expect(await scopedCounts(admin, blockedOpportunity, [blockedId])).toEqual(beforeBlocked);

    const boundOpportunity = crypto.randomUUID();
    const firstId = eventId('bound-v1');
    const mismatchId = eventId('bound-v2-mismatch');
    expect(await finalize(admin, {
      id: firstId, body: '{"version":1}', contact: 'wa-contact-a', opportunity: boundOpportunity, version: 1,
    })).toMatchObject({ classification: 'applied', apply_effects: true });
    const beforeMismatch = await scopedCounts(admin, boundOpportunity, [firstId, mismatchId]);
    expect(await finalize(admin, {
      id: mismatchId, body: '{"version":2}', contact: 'wa-contact-b', opportunity: boundOpportunity, version: 2,
    })).toMatchObject({
      classification: 'contact_mismatch', http_status: 422, replayed: false, apply_effects: false,
    });
    expect(await scopedCounts(admin, boundOpportunity, [firstId, mismatchId])).toEqual(beforeMismatch);
  });

  test('caller transaction rollback removes receipt, version, cursor, and simulated business effect together', async () => {
    const caller = await connected();
    const opportunity = crypto.randomUUID();
    const input = { id: eventId('rollback-v1'), body: '{"rollback":true}', opportunity, version: 1 };
    try {
      await caller.query('CREATE TEMP TABLE lifecycle_effect_probe (event_id text primary key) ON COMMIT PRESERVE ROWS');
      await caller.query('BEGIN');
      expect(await classify(caller, input)).toMatchObject({ classification: 'next_version_candidate' });
      expect(await finalize(caller, input)).toMatchObject({ classification: 'applied', apply_effects: true });
      await caller.query('INSERT INTO lifecycle_effect_probe (event_id) VALUES ($1)', [input.id]);
      expect(await scopedCounts(caller, opportunity, [input.id])).toEqual({
        cursors: 1, versions: 1, blocks: 0, receipts: 1,
      });
      await caller.query('ROLLBACK');
      expect((await caller.query(
        'SELECT COUNT(*)::int AS count FROM lifecycle_effect_probe WHERE event_id = $1', [input.id],
      )).rows[0].count).toBe(0);
      expect(await scopedCounts(admin, opportunity, [input.id])).toEqual({
        cursors: 0, versions: 0, blocks: 0, receipts: 0,
      });
      expect(await finalize(admin, input)).toMatchObject({
        classification: 'applied', replayed: false, apply_effects: true,
      });
    } finally {
      await caller.query('ROLLBACK').catch(() => {});
      await caller.end();
    }
  });

  test('competing sessions atomically give one version/receipt owner and one conflict', async () => {
    const left = await connected();
    const right = await connected();
    const opportunity = crypto.randomUUID();
    const leftInput = { id: eventId('race-left'), body: '{"race":"left"}', opportunity, version: 1 };
    const rightInput = { id: eventId('race-right'), body: '{"race":"right"}', opportunity, version: 1 };
    try {
      const results = await Promise.all([finalize(left, leftInput), finalize(right, rightInput)]);
      expect(results.map((row) => row.classification).sort()).toEqual(['applied', 'opportunity_version_conflict']);
      expect(results.filter((row) => row.apply_effects)).toHaveLength(1);
      expect(await scopedCounts(admin, opportunity, [leftInput.id, rightInput.id])).toEqual({
        cursors: 1, versions: 1, blocks: 0, receipts: 1,
      });
    } finally {
      await Promise.all([left.end(), right.end()]);
    }
  });

  test('non-owner execution is denied and 062 down/up preserves finalized data', async () => {
    const role = `crm_final_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await admin.query(`SET LOCAL ROLE ${role}`);
      await expect(finalize(admin, {
        id: eventId('denied'), body: '{}', opportunity: crypto.randomUUID(), version: 1,
      })).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }

    const opportunity = crypto.randomUUID();
    const id = eventId('down-proof');
    expect(await finalize(admin, { id, body: '{"down":true}', opportunity, version: 1 })).toMatchObject({
      classification: 'applied', apply_effects: true,
    });
    await admin.query(downSql);
    expect((await admin.query('SELECT to_regprocedure($1) AS fn', [signature])).rows[0].fn).toBeNull();
    expect(await scopedCounts(admin, opportunity, [id])).toEqual({
      cursors: 1, versions: 1, blocks: 0, receipts: 1,
    });
    await admin.query(migrationSql);
    expect((await admin.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [signature])).rows[0].present).toBe(true);
  });
});
