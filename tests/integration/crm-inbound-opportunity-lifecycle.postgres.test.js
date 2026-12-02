// CRM 1.2c T5 (S2, S4, S6, S7): the closed route of the crm-inbound-events
// workflow (migration 071), with the answers agreed with the CRM on 2026-12-02
// (.orca/drops/whatsapp-events-1.2c-crm-preactivation-reply.md):
//   1. a concurrency abort answers 503 lifecycle_busy and writes nothing;
//   2. not_reopenable is a permanent block (covered in the 069 suite);
//   3. a same-bytes retry is the recovery request (reopened runs authorized);
//   4. the entrypoint is the only thing the route role may execute;
//   5. a blocked lifecycle event_id cannot be taken by a legacy receiver.
import crypto from 'node:crypto';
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

describeIntegration('CRM inbound opportunity lifecycle entrypoint (migration 071)', () => {
  const admin = new pg.Client(connection);

  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  const createSeller = async () => {
    const crmUserId = crypto.randomUUID();
    const { id } = (await admin.query(
      `INSERT INTO sellers (name, is_active, sort_order, crm_user_id)
       VALUES ('Route seller', TRUE, 100000 + (random() * 800000)::int, $1) RETURNING id`,
      [crmUserId],
    )).rows[0];
    return { id: String(id), crmUserId };
  };
  const createCustomer = async () => {
    const source = (await admin.query(
      `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
       VALUES ('route-test', $1, $2, $2) RETURNING id`,
      [`57${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `route-${crypto.randomUUID()}`],
    )).rows[0].id;
    const phone = `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const contact = (await admin.query(
      'INSERT INTO crm_contacts (source_number_id, phone_number) VALUES ($1,$2) RETURNING id', [source, phone],
    )).rows[0].id;
    const opportunity = crypto.randomUUID();
    await admin.query(
      `UPDATE crm_contacts SET crm_opportunity_id=$2, crm_opportunity_linked_at='2026-11-30T10:00:00Z' WHERE id=$1`,
      [contact, opportunity],
    );
    return { contact, opportunity, contactRef: `wa-devx-contact-${contact}` };
  };

  const entrySql = 'SELECT * FROM crm_inbound_apply_opportunity_lifecycle($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)';
  const entryArgs = (type, customer, {
    id = `crm-route-${crypto.randomUUID()}`, body, seller = null, quote = null, outcome = null, version = 1,
    opportunity = customer.opportunity,
  } = {}) => [
    type, type === 'opportunity.reopen_check' ? null : id,
    type === 'opportunity.reopen_check' ? null : digest(body || `${id}:${type}:${version}`),
    'devx', customer.contactRef, opportunity, seller, quote, outcome,
    type === 'opportunity.reopen_check' ? null : version,
    type === 'opportunity.reopen_check' ? null : '2026-12-02T15:00:00Z',
  ];
  const entry = async (type, customer, options, client = admin) => (await client.query(
    entrySql, entryArgs(type, customer, options),
  )).rows[0];
  const state = async (opportunity) => (await admin.query(
    `SELECT
       COALESCE((SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id=$1),-1)::int AS consumed,
       (SELECT string_agg(block_kind || ':' || reason, ',' ORDER BY id) FROM crm_opportunity_lifecycle_blocks
         WHERE crm_opportunity_id=$1 AND resolved_at IS NULL) AS active,
       (SELECT COUNT(*)::int FROM crm_opportunity_closures WHERE crm_opportunity_id=$1) AS closures`,
    [opportunity],
  )).rows[0];
  const receipt = async (id) => (await admin.query('SELECT * FROM crm_inbound_events WHERE event_id=$1', [id])).rows[0];

  test('dispatches the three events and the read-only check with their wrapper answers', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const quoteId = `crm-route-quote-${crypto.randomUUID()}`;
    expect(await entry('opportunity.quote_sent', customer, { id: quoteId, quote: crypto.randomUUID(), seller: seller.crmUserId }))
      .toEqual({ http_status: 200, response: expect.objectContaining({ result: 'applied', event_id: quoteId, opportunity_version: 1 }), replayed: false });
    expect(await entry('opportunity.reopen_check', customer, { seller: seller.crmUserId }))
      .toEqual({ http_status: 200, response: { eligible: false, error: 'not_reopenable' }, replayed: false });

    const closeId = `crm-route-close-${crypto.randomUUID()}`;
    expect(await entry('opportunity.closed', customer, { id: closeId, outcome: 'lost', version: 2 }))
      .toMatchObject({ http_status: 200, replayed: false });
    expect(await entry('opportunity.closed', customer, { id: closeId, outcome: 'lost', version: 2 }))
      .toMatchObject({ http_status: 200, replayed: true });
    expect(await entry('opportunity.reopen_check', customer, { seller: seller.crmUserId }))
      .toEqual({ http_status: 200, response: { eligible: true }, replayed: false });
    expect(await state(customer.opportunity)).toEqual({ consumed: 2, active: null, closures: 1 });

    expect(await entry('opportunity.reopened', customer, { seller: seller.crmUserId, version: 3 }))
      .toMatchObject({ http_status: 200, replayed: false });
    expect(await state(customer.opportunity)).toEqual({ consumed: 3, active: null, closures: 0 });
  });

  test('a same-bytes retry recovers a transient block once the cause is legitimately fixed', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    await entry('opportunity.closed', customer, { outcome: 'lost' });
    const other = { ...customer, opportunity: crypto.randomUUID() };
    await admin.query('UPDATE crm_contacts SET crm_opportunity_id=$2 WHERE id=$1', [customer.contact, other.opportunity]);

    const options = { id: `crm-route-reopen-${crypto.randomUUID()}`, seller: seller.crmUserId, version: 2 };
    expect(await entry('opportunity.reopened', customer, options))
      .toMatchObject({ http_status: 409, response: { error: 'identity_conflict', event_id: options.id } });
    expect(await entry('opportunity.reopened', customer, options))
      .toMatchObject({ http_status: 409, response: { error: 'identity_conflict' } });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 1, active: 'transient:identity_conflict' });

    await entry('opportunity.closed', other, { outcome: 'lost' });
    expect(await entry('opportunity.reopened', customer, options)).toMatchObject({ http_status: 200, replayed: false });
    expect(await state(customer.opportunity)).toEqual({ consumed: 2, active: null, closures: 0 });
    expect(await receipt(options.id)).toMatchObject({ http_status: 200 });
  });

  test('a concurrency abort answers 503 lifecycle_busy and writes nothing', async () => {
    const customer = await createCustomer();
    const holder = new pg.Client(connection);
    const caller = new pg.Client(connection);
    await holder.connect();
    await caller.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('crm-opportunity-lifecycle:' || $1::text, 0))",
        [customer.opportunity],
      );
      await caller.query("SET lock_timeout = '200ms'");
      const id = `crm-route-busy-${crypto.randomUUID()}`;
      expect(await entry('opportunity.closed', customer, { id, outcome: 'lost' }, caller)).toEqual({
        http_status: 503, response: { error: 'lifecycle_busy', event_id: id }, replayed: false,
      });
      await holder.query('ROLLBACK');
      expect(await state(customer.opportunity)).toEqual({ consumed: -1, active: null, closures: 0 });
      expect(await receipt(id)).toBeUndefined();

      // The CRM resends the same bytes once the lock is free.
      expect(await entry('opportunity.closed', customer, { id, outcome: 'lost' }, caller))
        .toMatchObject({ http_status: 200, replayed: false });
    } finally {
      await holder.end();
      await caller.end();
    }
  });

  test('the route role executes only the entrypoint', async () => {
    const customer = await createCustomer();
    const probe = `crm_route_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    const stranger = `crm_route_stranger_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${probe} NOLOGIN IN ROLE crm_lifecycle_route`);
      await admin.query(`CREATE ROLE ${stranger} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${probe}, ${stranger}`);
      await admin.query(`SET LOCAL ROLE ${probe}`);
      expect(await entry('opportunity.closed', customer, { outcome: 'lost' })).toMatchObject({ http_status: 200 });
      await admin.query('SAVEPOINT denied');
      await expect(admin.query(
        'SELECT * FROM crm_opportunity_lifecycle_apply_closed($1,$2,$3,$4,$5,$6,NULL,$7,$8)',
        [`crm-route-direct-${crypto.randomUUID()}`, digest('direct'), 'devx', customer.contactRef,
          customer.opportunity, 'lost', 2, '2026-12-02T15:00:00Z'],
      )).rejects.toMatchObject({ code: '42501' });
      await admin.query('ROLLBACK TO SAVEPOINT denied');
      await admin.query(`SET LOCAL ROLE ${stranger}`);
      await expect(entry('opportunity.closed', customer, { outcome: 'lost', version: 2 }))
        .rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('a legacy receiver cannot take the event_id of a journaled lifecycle event', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const id = `crm-route-gap-${crypto.randomUUID()}`;
    expect(await entry('opportunity.closed', customer, { id, outcome: 'lost', version: 2 }))
      .toMatchObject({ http_status: 503, response: { error: 'opportunity_version_gap' } });
    expect(await state(customer.opportunity)).toMatchObject({ active: 'gap:opportunity_version_gap' });

    await expect(admin.query(
      `SELECT * FROM crm_inbound_apply_contact_event($1,$2,'contact.opportunity_linked',$3,NULL,NULL,$4,$5,'devx',$6,NULL)`,
      [id, digest('legacy'), crypto.randomUUID(), customer.contactRef, customer.contact, seller.crmUserId],
    )).rejects.toMatchObject({ code: '23505' });
    expect(await receipt(id)).toBeUndefined();

    // The lifecycle event itself still completes once version 1 arrives.
    await entry('opportunity.quote_sent', customer, { quote: crypto.randomUUID() });
    expect(await entry('opportunity.closed', customer, { id, outcome: 'lost', version: 2 }))
      .toMatchObject({ http_status: 200 });
    expect(await receipt(id)).toMatchObject({ event_type: 'opportunity.closed', http_status: 200 });
  });
});
