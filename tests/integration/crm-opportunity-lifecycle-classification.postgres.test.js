// CRM 1.2c T8 (S2, S4, S7): private, read-only lifecycle classification
// under the real event-first then opportunity advisory-lock order.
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
const migrationSql = fs.readFileSync('infra/postgres/migrations/061_crm_opportunity_lifecycle_classification.sql', 'utf8');
const downSql = fs.readFileSync('infra/postgres/rollback/061_crm_opportunity_lifecycle_classification.down.sql', 'utf8');
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const eventId = (label) => `crm-lifecycle-classify-${label}-${crypto.randomUUID()}`;
const signature = 'crm_opportunity_lifecycle_classify(text,text,text,text,uuid,bigint,uuid)';

const classify = async (client, {
  id, body, type = 'opportunity.closed', contact = 'wa-classify', opportunity, version, quote = null,
}) => (await client.query(
  `SELECT * FROM crm_opportunity_lifecycle_classify(
     $1::text, $2::text, $3::text, $4::text, $5::uuid, $6::bigint, $7::uuid
   )`, [id, digest(body), type, contact, opportunity, version, quote],
)).rows[0];

const counts = async (client) => (await client.query(
  `SELECT
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_cursors) AS cursors,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions) AS versions,
     (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks) AS blocks,
     (SELECT COUNT(*)::int FROM crm_inbound_events) AS receipts`,
)).rows[0];

const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity lifecycle read-only classification (migration 061)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  test('private interface exists, is read-only, and locks event before opportunity before reads', async () => {
    const { rows: [fn] } = await admin.query(
      `SELECT p.oid::regprocedure::text AS signature, p.prosecdef,
              pg_get_functiondef(p.oid) AS source,
              EXISTS (
                SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
              ) AS public_execute
       FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature],
    );
    expect(fn.signature).toContain('crm_opportunity_lifecycle_classify');
    expect(fn.prosecdef).toBe(false);
    expect(fn.public_execute).toBe(false);
    const eventLock = fn.source.indexOf("'crm-inbound-event:'");
    const opportunityLock = fn.source.indexOf("'crm-opportunity-lifecycle:'");
    const firstRead = fn.source.indexOf('FROM crm_inbound_events');
    expect(eventLock).toBeGreaterThan(-1);
    expect(opportunityLock).toBeGreaterThan(eventLock);
    expect(firstRead).toBeGreaterThan(opportunityLock);
    expect(fn.source).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/);
  });

  test('classifies replay, changed bytes, initial/later gaps, consumed conflict, and next candidate without writes', async () => {
    const opportunity = crypto.randomUUID();
    const replayId = eventId('replay-v2');
    const v1Id = eventId('owner-v1');
    const replayBody = '{"version":2,"terminal":true}';
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_cursors
           (crm_opportunity_id, contact_id, consumed_version) VALUES ($1, 'wa-classify', 2)`, [opportunity],
      );
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_versions
           (crm_opportunity_id, opportunity_version, event_id, event_type, body_sha256, result)
         VALUES ($1, 1, $2, 'opportunity.closed', $3, 'applied'),
                ($1, 2, $4, 'opportunity.closed', $5, 'applied')`,
        [opportunity, v1Id, digest('v1'), replayId, digest(replayBody)],
      );
      await admin.query(
        `INSERT INTO crm_inbound_events (event_id, event_type, body_sha256, http_status, response)
         VALUES ($1, 'opportunity.closed', $2, 200, $3::jsonb)`,
        [replayId, digest(replayBody), JSON.stringify({ event_id: replayId, result: 'applied' })],
      );
      const before = await counts(admin);

      expect(await classify(admin, {
        id: replayId, body: replayBody, opportunity, version: 2,
      })).toMatchObject({ classification: 'terminal_replay', http_status: 200, replayed: true });
      expect(await classify(admin, {
        id: replayId, body: '{"version":2,"changed":true}', opportunity, version: 2,
      })).toMatchObject({ classification: 'event_conflict', http_status: 409, replayed: false });
      expect(await classify(admin, {
        id: eventId('candidate-v3'), body: '{"version":3}', opportunity, version: 3,
      })).toEqual({
        classification: 'next_version_candidate', http_status: null, response: null,
        expected_opportunity_version: '3', replayed: false,
      });
      expect(await classify(admin, {
        id: eventId('later-gap-v5'), body: '{"version":5}', opportunity, version: 5,
      })).toMatchObject({
        classification: 'opportunity_version_gap', http_status: 503,
        expected_opportunity_version: '3', replayed: false,
      });
      expect(await classify(admin, {
        id: eventId('consumed-v1'), body: '{"version":1}', opportunity, version: 1,
      })).toMatchObject({
        classification: 'opportunity_version_conflict', http_status: 409,
        expected_opportunity_version: '3', replayed: false,
      });

      const initialOpportunity = crypto.randomUUID();
      expect(await classify(admin, {
        id: eventId('initial-v1'), body: '{"version":1}', opportunity: initialOpportunity, version: 1,
      })).toMatchObject({
        classification: 'next_version_candidate', expected_opportunity_version: '1',
      });
      expect(await classify(admin, {
        id: eventId('initial-gap-v2'), body: '{"version":2}', opportunity: initialOpportunity, version: 2,
      })).toMatchObject({
        classification: 'opportunity_version_gap', http_status: 503,
        expected_opportunity_version: '1',
      });
      expect(await counts(admin)).toEqual(before);

      await admin.query('SAVEPOINT invalid_arguments');
      let invalidError;
      try {
        await classify(admin, {
          id: eventId('invalid'), body: '{}', type: null, opportunity, version: 3,
        });
      } catch (caught) {
        invalidError = caught;
      }
      await admin.query('ROLLBACK TO SAVEPOINT invalid_arguments');
      expect(invalidError).toMatchObject({
        code: 'P0001', message: 'crm_opportunity_lifecycle_classify: invalid arguments',
      });
      expect(await counts(admin)).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('preserves seeded block identity/hash and does not recover or create holds', async () => {
    const opportunity = crypto.randomUUID();
    const blockedId = eventId('seeded-block');
    const blockedBody = '{"version":3,"blocked":true}';
    await admin.query('BEGIN');
    try {
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_cursors
           (crm_opportunity_id, contact_id, consumed_version) VALUES ($1, 'wa-classify', 2)`, [opportunity],
      );
      await admin.query(
        `INSERT INTO crm_opportunity_lifecycle_blocks
           (event_id, event_type, body_sha256, contact_id, crm_opportunity_id,
            opportunity_version, block_kind, reason, http_status, response)
         VALUES ($1, 'opportunity.reopened', $2, 'wa-classify', $3,
                 3, 'transient', 'identity_conflict', 409, $4::jsonb)`,
        [blockedId, digest(blockedBody), opportunity, JSON.stringify({ error: 'identity_conflict', event_id: blockedId })],
      );
      const before = await counts(admin);
      expect(await classify(admin, {
        id: blockedId, body: blockedBody, type: 'opportunity.reopened', opportunity, version: 3,
      })).toMatchObject({ classification: 'blocked_event', http_status: 409, replayed: false });
      expect(await classify(admin, {
        id: blockedId, body: '{"version":3,"changed":true}', type: 'opportunity.reopened', opportunity, version: 3,
      })).toMatchObject({ classification: 'event_conflict', http_status: 409 });
      expect(await classify(admin, {
        id: eventId('blocked-slot'), body: '{"version":3}', opportunity, version: 3,
      })).toMatchObject({
        classification: 'blocked_slot', expected_opportunity_version: '3', replayed: false,
      });
      expect(await counts(admin)).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('real sessions prove event lock is acquired before a blocked opportunity lock and held to transaction end', async () => {
    const opportunityHolder = await connected();
    const classifier = await connected();
    const contender = await connected();
    const opportunity = crypto.randomUUID();
    const id = eventId('lock-order');
    try {
      await opportunityHolder.query('BEGIN');
      await opportunityHolder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('crm-opportunity-lifecycle:' || $1::uuid::text, 0))",
        [opportunity],
      );
      await classifier.query('BEGIN');
      const classifierPid = (await classifier.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = classify(classifier, { id, body: '{"lock":true}', opportunity, version: 1 });

      let waiting = false;
      for (let attempt = 0; attempt < 30 && !waiting; attempt += 1) {
        const row = (await admin.query(
          'SELECT wait_event FROM pg_stat_activity WHERE pid = $1', [classifierPid],
        )).rows[0];
        waiting = row?.wait_event === 'advisory';
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);

      await contender.query('BEGIN');
      await contender.query("SET LOCAL statement_timeout = '200ms'");
      await expect(contender.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('crm-inbound-event:' || $1, 0))", [id],
      )).rejects.toMatchObject({ code: '57014' });
      await contender.query('ROLLBACK');

      await opportunityHolder.query('COMMIT');
      expect(await pending).toMatchObject({ classification: 'next_version_candidate' });

      let secondSettled = false;
      await contender.query('BEGIN');
      const second = classify(contender, { id, body: '{"lock":true}', opportunity, version: 1 })
        .finally(() => { secondSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(secondSettled).toBe(false);
      await classifier.query('COMMIT');
      expect(await second).toMatchObject({ classification: 'next_version_candidate' });
      await contender.query('COMMIT');
    } finally {
      await opportunityHolder.query('ROLLBACK').catch(() => {});
      await classifier.query('ROLLBACK').catch(() => {});
      await contender.query('ROLLBACK').catch(() => {});
      await Promise.all([opportunityHolder.end(), classifier.end(), contender.end()]);
    }
  });

  test('a real non-owner cannot execute the classifier', async () => {
    const role = `crm_classifier_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await admin.query(`SET LOCAL ROLE ${role}`);
      await expect(classify(admin, {
        id: eventId('denied'), body: '{}', opportunity: crypto.randomUUID(), version: 1,
      })).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('061 down/up removes only the classifier and preserves seeded 060 storage', async () => {
    const opportunity = crypto.randomUUID();
    await admin.query(
      `INSERT INTO crm_opportunity_lifecycle_cursors
         (crm_opportunity_id, contact_id, consumed_version) VALUES ($1, 'wa-down-proof', 0)`, [opportunity],
    );
    await admin.query(downSql);
    expect((await admin.query('SELECT to_regprocedure($1) AS fn', [signature])).rows[0].fn).toBeNull();
    expect((await admin.query(
      'SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id = $1', [opportunity],
    )).rows[0].consumed_version).toBe('0');
    await admin.query(migrationSql);
    expect((await admin.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [signature])).rows[0].present).toBe(true);
  });
});
