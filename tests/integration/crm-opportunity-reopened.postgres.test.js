// CRM 1.2c T4 (S2, S4-S7): opportunity.reopened and the read-only
// opportunity.reopen_check (migration 069).
//
// The check and the event share one eligibility evaluation. A ready event
// refused by contact_mismatch, identity_conflict or invalid_seller is journaled
// with the 064 helpers and only a transient block is recoverable on an
// authorized retry of the same bytes. Reopening restores the contact link on
// the same opportunity with the reopen seller; it never takes the chat, writes
// leases or notices. Routing step a skips closed opportunities (L55).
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
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

describeIntegration('CRM opportunity.reopened and reopen_check (migration 069)', () => {
  const admin = new pg.Client(connection);
  let leadStatusId;
  let activeStatusId;

  beforeAll(async () => {
    await admin.connect();
    leadStatusId = (await admin.query(
      `INSERT INTO lead_statuses (code,label,sort_order) VALUES ('reopened_test','Reopened test',995)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
    activeStatusId = (await admin.query(`SELECT id FROM conversation_statuses WHERE code='active'`)).rows[0].id;
  });
  afterAll(async () => { await admin.end(); });

  const createSeller = async ({ active = true, isAdmin = false } = {}) => {
    const crmUserId = crypto.randomUUID();
    const { id } = (await admin.query(
      `INSERT INTO sellers (name, is_active, crm_is_admin, sort_order, crm_user_id)
       VALUES ('Reopen seller', $1, $2, 100000 + (random() * 800000)::int, $3) RETURNING id`,
      [active, isAdmin, crmUserId],
    )).rows[0];
    return { id: String(id), crmUserId };
  };
  const createSource = async () => (await admin.query(
    `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
     VALUES ('reopen-test', $1, $2, $2) RETURNING id`,
    [`58${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `reopen-${crypto.randomUUID()}`],
  )).rows[0].id;
  const newPhone = () => `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const createLead = async (customer, opportunity) => (await admin.query(
    `INSERT INTO leads (source_number_id, phone_number, lead_status_id, crm_opportunity_id, clickup_task_id,
                        source_conversation_id)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [customer.source, customer.phone, leadStatusId, opportunity, `reopen-task-${crypto.randomUUID()}`,
      customer.firstLead ? null : customer.conversation],
  )).rows[0].id;
  const linkContact = (contact, opportunity, linkedAt = '2026-11-30T10:00:00Z') => admin.query(
    'UPDATE crm_contacts SET crm_opportunity_id=$2, crm_opportunity_linked_at=$3 WHERE id=$1',
    [contact, opportunity, linkedAt],
  );
  // A customer linked to its opportunity by the CRM (contact pointer) or by a lead.
  const createCustomer = async ({ withLead = false } = {}) => {
    const source = await createSource();
    const phone = newPhone();
    const contact = (await admin.query(
      'INSERT INTO crm_contacts (source_number_id, phone_number) VALUES ($1,$2) RETURNING id', [source, phone],
    )).rows[0].id;
    const conversation = (await admin.query(
      'INSERT INTO conversations (source_number_id, phone_number, conversation_status_id) VALUES ($1,$2,$3) RETURNING id',
      [source, phone, activeStatusId],
    )).rows[0].id;
    const opportunity = crypto.randomUUID();
    const customer = { source, phone, contact, conversation, opportunity, contactRef: `wa-devx-contact-${contact}` };
    if (withLead) {
      customer.lead = await createLead(customer, opportunity);
      customer.firstLead = customer.lead;
    } else {
      await linkContact(contact, opportunity);
    }
    return customer;
  };
  const createHandoff = async (customer, { estado = 'notified', opportunity = null, resolvedAt = null } = {}) => (await admin.query(
    `INSERT INTO handoffs (idempotency_key, conversation_id, source_number_id, phone_number, motivo, area, area_label,
                           prioridad, responsable, estado, notified_at, crm_opportunity_id, resolved_at)
     VALUES ($1,$2,$3,$4,'human_request','sales','Ventas','alta','Ventas',$5,NOW(),$6,$7) RETURNING id`,
    [`reopen-${crypto.randomUUID()}`, customer.conversation, customer.source, customer.phone, estado, opportunity, resolvedAt],
  )).rows[0].id;

  const close = async (customer, { outcome = 'lost', version = 1, opportunity = customer.opportunity } = {}) => (await admin.query(
    'SELECT * FROM crm_opportunity_lifecycle_apply_closed($1,$2,$3,$4,$5,$6,NULL,$7,$8)',
    [`crm-reopen-close-${crypto.randomUUID()}`, digest(`${opportunity}:close:${version}`), 'devx', customer.contactRef,
      opportunity, outcome, version, '2026-12-02T15:00:00Z'],
  )).rows[0];
  const quoteSent = async (customer, version, quote = crypto.randomUUID()) => (await admin.query(
    'SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,$3,$4,$5,$6,NULL,$7,$8)',
    [`crm-reopen-quote-${crypto.randomUUID()}`, digest(`${customer.opportunity}:quote:${version}:${quote}`), 'devx',
      customer.contactRef, customer.opportunity, quote, version, '2026-12-03T17:00:00Z'],
  )).rows[0];
  const reopenSql = 'SELECT * FROM crm_opportunity_lifecycle_apply_reopened($1,$2,$3,$4,$5,$6,$7,$8,$9)';
  const reopenArgs = (customer, {
    seller, version = 2, id, body, authorized = false, contactRef = customer.contactRef, prefix = 'devx',
  }) => [
    id || `crm-reopened-${crypto.randomUUID()}`, digest(body || `${customer.opportunity}:reopen:${version}`), prefix,
    contactRef, customer.opportunity, seller, version, '2026-12-03T16:00:00Z', authorized,
  ];
  const reopen = (customer, options, client = admin) => client.query(reopenSql, reopenArgs(customer, options))
    .then((result) => result.rows[0]);
  const check = async (customer, { seller, contactRef = customer.contactRef, prefix = 'devx' }) => (await admin.query(
    'SELECT crm_opportunity_reopen_check($1,$2,$3,$4) AS r', [prefix, contactRef, customer.opportunity, seller],
  )).rows[0].r;
  const contactOf = async (id) => (await admin.query('SELECT * FROM crm_contacts WHERE id=$1', [id])).rows[0];
  const openLink = async (contact) => (await admin.query('SELECT * FROM crm_contact_open_link($1)', [contact])).rows;
  const isClosed = async (opportunity) => (await admin.query('SELECT crm_opportunity_is_closed($1) AS c', [opportunity])).rows[0].c;
  const state = async (opportunity) => (await admin.query(
    `SELECT
       COALESCE((SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id=$1),-1)::int AS consumed,
       (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id=$1 AND resolved_at IS NULL) AS active_blocks,
       (SELECT string_agg(block_kind || ':' || reason, ',' ORDER BY id) FROM crm_opportunity_lifecycle_blocks
         WHERE crm_opportunity_id=$1 AND resolved_at IS NULL) AS active,
       (SELECT COUNT(*)::int FROM crm_opportunity_closures WHERE crm_opportunity_id=$1) AS closures,
       (SELECT COUNT(*)::int FROM crm_opportunity_reopenings WHERE crm_opportunity_id=$1) AS reopenings`,
    [opportunity],
  )).rows[0];
  const receipt = async (id) => (await admin.query('SELECT * FROM crm_inbound_events WHERE event_id=$1', [id])).rows[0];

  test('eligible reopen restores the open link with the reopen seller and never takes the chat or writes notices', async () => {
    const sellerA = await createSeller();
    const sellerB = await createSeller();
    const customer = await createCustomer();
    await admin.query('UPDATE crm_contacts SET crm_opportunity_seller_id=$2 WHERE id=$1', [customer.contact, sellerA.id]);
    await createHandoff(customer, { estado: 'resolved', opportunity: customer.opportunity, resolvedAt: '2026-12-01T00:00:00Z' });
    const lease = (await admin.query(
      `INSERT INTO lead_chat_ownerships (conversation_id, acquired_via, owner_seller_id, sla_mode, quote_followup_since,
                                         quote_alert_state, quote_alert_claim_token, quote_alert_claimed_at)
       VALUES ($1,'crm',$2,'quote_followup','2026-11-30T10:00:00Z','processing',$3,'2026-12-02T14:00:00Z') RETURNING *`,
      [customer.conversation, sellerA.id, crypto.randomUUID()],
    )).rows[0];
    expect(await close(customer)).toMatchObject({ classification: 'applied' });
    const leasesBefore = (await admin.query('SELECT * FROM lead_chat_ownerships ORDER BY id')).rows;
    const contactBefore = await contactOf(customer.contact);

    // The check is read-only: no receipt, version, block or link change.
    expect(await check(customer, { seller: sellerB.crmUserId })).toEqual({ eligible: true });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 1, active_blocks: 0, closures: 1, reopenings: 0 });
    expect(await contactOf(customer.contact)).toEqual(contactBefore);

    const id = `crm-reopened-${crypto.randomUUID()}`;
    expect(await reopen(customer, { id, seller: sellerB.crmUserId })).toMatchObject({
      classification: 'applied', http_status: 200, apply_effects: true,
    });
    const contact = await contactOf(customer.contact);
    expect(contact).toMatchObject({ crm_opportunity_id: customer.opportunity, crm_opportunity_seller_id: sellerB.id });
    expect(contact.crm_opportunity_linked_at.getTime()).toBeGreaterThan(contactBefore.crm_opportunity_linked_at.getTime());
    expect(await openLink(customer.contact)).toEqual([
      expect.objectContaining({ crm_opportunity_id: customer.opportunity, seller_id: sellerB.id }),
    ]);
    expect(await isClosed(customer.opportunity)).toBe(false);
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 2, closures: 0, reopenings: 1 });
    expect((await admin.query('SELECT * FROM crm_opportunity_reopenings WHERE event_id=$1', [id])).rows[0])
      .toMatchObject({ closed_outcome: 'lost', closed_version: '1', seller_id: sellerB.id, crm_seller_id: sellerB.crmUserId });
    expect((await admin.query('SELECT * FROM lead_chat_ownerships ORDER BY id')).rows).toEqual(leasesBefore);
    expect((await admin.query('SELECT * FROM lead_chat_ownerships WHERE id=$1', [lease.id])).rows[0]).toEqual(lease);
    expect(await receipt(id)).toMatchObject({ http_status: 200 });
    expect(await reopen(customer, { id, seller: sellerB.crmUserId }))
      .toMatchObject({ classification: 'terminal_replay', replayed: true, apply_effects: false });
  });

  test('contact_mismatch: check and event agree; the event block is permanent and never recovers', async () => {
    const seller = await createSeller();
    const owner = await createCustomer();
    await close(owner);
    const stranger = await createCustomer();
    const strangerRef = { ...owner, contactRef: stranger.contactRef };
    const unknownRef = { ...owner, contactRef: 'wa-devx-contact-999999999' };
    for (const probe of [strangerRef, unknownRef]) {
      expect(await check(probe, { seller: seller.crmUserId })).toEqual({ eligible: false, error: 'contact_mismatch' });
    }
    expect(await check(owner, { seller: seller.crmUserId, prefix: 'prodx' }))
      .toEqual({ eligible: false, error: 'contact_mismatch' });

    const id = `crm-reopened-bad-${crypto.randomUUID()}`;
    expect(await reopen(strangerRef, { id, seller: seller.crmUserId })).toMatchObject({
      classification: 'blocked_event', http_status: 422, response: { error: 'contact_mismatch' }, apply_effects: false,
    });
    expect(await reopen(strangerRef, { id, seller: seller.crmUserId, authorized: true }))
      .toMatchObject({ classification: 'blocked_event', http_status: 422, apply_effects: false });
    expect(await state(owner.opportunity)).toMatchObject({
      consumed: 1, active: 'permanent:contact_mismatch', closures: 1, reopenings: 0,
    });
    expect(await receipt(id)).toBeUndefined();
    expect((await contactOf(stranger.contact)).crm_opportunity_id).toBe(stranger.opportunity);
  });

  test('identity_conflict: another active opportunity blocks; once legitimately closed, an authorized retry applies', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    await close(customer);
    const other = { ...customer, opportunity: crypto.randomUUID() };
    await linkContact(customer.contact, other.opportunity);
    expect(await check(customer, { seller: seller.crmUserId })).toEqual({ eligible: false, error: 'identity_conflict' });

    const id = `crm-reopened-conflict-${crypto.randomUUID()}`;
    const options = { id, seller: seller.crmUserId };
    expect(await reopen(customer, options)).toMatchObject({
      classification: 'blocked_event', http_status: 409, response: { error: 'identity_conflict' }, apply_effects: false,
    });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 1, active: 'transient:identity_conflict' });
    expect(await reopen(customer, { ...options, body: 'changed' })).toMatchObject({ classification: 'event_conflict', http_status: 409 });
    expect(await reopen(customer, { ...options, authorized: true }))
      .toMatchObject({ classification: 'blocked_event', http_status: 409, apply_effects: false });
    expect((await contactOf(customer.contact)).crm_opportunity_id).toBe(other.opportunity);

    // The other link is released legitimately (closed): merely historical now.
    expect(await close(other)).toMatchObject({ classification: 'applied' });
    expect(await check(customer, { seller: seller.crmUserId })).toEqual({ eligible: true });
    expect(await reopen(customer, options)).toMatchObject({ classification: 'blocked_event', http_status: 409 });
    expect(await reopen(customer, { ...options, authorized: true }))
      .toMatchObject({ classification: 'applied', apply_effects: true });
    expect((await contactOf(customer.contact)).crm_opportunity_id).toBe(customer.opportunity);
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 2, active_blocks: 0, closures: 0, reopenings: 1 });
  });

  test('a live lead of the customer with another open opportunity conflicts; a closed one is only history', async () => {
    const seller = await createSeller();
    const customer = await createCustomer({ withLead: true });
    await close(customer);
    const otherOpportunity = crypto.randomUUID();
    await createLead(customer, otherOpportunity);
    expect(await check(customer, { seller: seller.crmUserId })).toEqual({ eligible: false, error: 'identity_conflict' });
    await close(customer, { opportunity: otherOpportunity });
    expect(await check(customer, { seller: seller.crmUserId })).toEqual({ eligible: true });
    expect(await reopen(customer, { seller: seller.crmUserId })).toMatchObject({ classification: 'applied' });
  });

  test('invalid_seller: unmapped, inactive, and inactive admin sellers; a gap turns into a recoverable block', async () => {
    const inactive = await createSeller({ active: false });
    const inactiveAdmin = await createSeller({ active: false, isAdmin: true });
    // A lead-linked customer: quote_sent on a closed opportunity applies (L55).
    const customer = await createCustomer({ withLead: true });
    await close(customer);
    for (const seller of [crypto.randomUUID(), inactive.crmUserId, inactiveAdmin.crmUserId, null]) {
      expect(await check(customer, { seller })).toEqual({ eligible: false, error: 'invalid_seller' });
    }

    // v3 before v2: a nonfinal gap with no business diagnosis yet.
    const id = `crm-reopened-gap-${crypto.randomUUID()}`;
    const options = { id, seller: inactive.crmUserId, version: 3 };
    expect(await reopen(customer, options)).toMatchObject({
      classification: 'opportunity_version_gap', http_status: 503,
      response: { expected_opportunity_version: 2 }, apply_effects: false,
    });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 1, active: 'gap:opportunity_version_gap' });
    expect(await quoteSent(customer, 2)).toMatchObject({ classification: 'applied' });
    expect(await reopen(customer, options)).toMatchObject({
      classification: 'blocked_event', http_status: 422, response: { error: 'invalid_seller' },
    });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 2, active: 'transient:invalid_seller', closures: 1 });
    await admin.query('UPDATE sellers SET is_active=TRUE WHERE id=$1', [inactive.id]);
    expect(await reopen(customer, { ...options, authorized: true }))
      .toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await contactOf(customer.contact)).toMatchObject({ crm_opportunity_seller_id: inactive.id });
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 3, active_blocks: 0, reopenings: 1 });
    expect(await reopen(customer, { ...options, id: `crm-reopened-fork-${crypto.randomUUID()}` }))
      .toMatchObject({ classification: 'opportunity_version_conflict', http_status: 409 });
  });

  // 071 (CRM agreement 2026-12-02): not_reopenable is a permanent block, like
  // contact_mismatch; the version is not consumed and no retry recovers it.
  test('not_reopenable: a won or still open opportunity is blocked permanently without consuming the version', async () => {
    const seller = await createSeller();
    const won = await createCustomer();
    await close(won, { outcome: 'won' });
    const open = await createCustomer();
    for (const customer of [won, open]) {
      expect(await check(customer, { seller: seller.crmUserId })).toEqual({ eligible: false, error: 'not_reopenable' });
      const id = `crm-reopened-not-${crypto.randomUUID()}`;
      const before = await state(customer.opportunity);
      const options = { id, seller: seller.crmUserId, version: customer === won ? 2 : 1 };
      expect(await reopen(customer, options)).toMatchObject({
        classification: 'blocked_event', http_status: 422, response: { error: 'not_reopenable', event_id: id },
        apply_effects: false,
      });
      expect(await reopen(customer, { ...options, authorized: true })).toMatchObject({
        classification: 'blocked_event', http_status: 422, response: { error: 'not_reopenable' }, apply_effects: false,
      });
      expect(await state(customer.opportunity)).toEqual({
        ...before, active_blocks: 1, active: 'permanent:not_reopenable',
      });
      expect(await receipt(id)).toBeUndefined();
    }
  });

  test('close -> reopen -> quote_sent -> close works on the same opportunity', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    expect(await close(customer)).toMatchObject({ classification: 'applied' });
    expect(await reopen(customer, { seller: seller.crmUserId })).toMatchObject({ classification: 'applied' });
    const quote = crypto.randomUUID();
    expect(await quoteSent(customer, 3, quote)).toMatchObject({ classification: 'applied', apply_effects: true });
    expect((await admin.query('SELECT crm_quote_id FROM crm_opportunity_current_quotes WHERE crm_opportunity_id=$1',
      [customer.opportunity])).rows[0].crm_quote_id).toBe(quote);
    expect(await close(customer, { version: 4 })).toMatchObject({ classification: 'applied' });
    expect(await isClosed(customer.opportunity)).toBe(true);
    expect(await openLink(customer.contact)).toEqual([]);
    expect(await state(customer.opportunity)).toMatchObject({ consumed: 4, closures: 1, reopenings: 1 });
  });

  test('routing step a skips a closed opportunity and is unchanged without closures', async () => {
    const testSeller = await createSeller();
    const route = async (handoff) => (await admin.query(
      'SELECT * FROM crm_route_handoff($1,$2)', [handoff, testSeller.id],
    )).rows[0];
    const customer = await createCustomer();
    await createHandoff(customer, { opportunity: customer.opportunity });
    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: customer.opportunity, crm_routing_seller_id: null,
    });
    await close(customer);
    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: null, crm_routing_seller_id: testSeller.id,
    });
  });

  test('a concurrent contact link to another opportunity never leaves two active links', async () => {
    const seller = await createSeller();
    const linkSql = `SELECT * FROM crm_inbound_apply_contact_event($1,$2,'contact.opportunity_linked',$3,NULL,NULL,$4,$5,'devx',$6,NULL)`;
    const link = (client, customer, opportunity) => client.query(linkSql, [
      `crm-link-${crypto.randomUUID()}`, digest(crypto.randomUUID()), opportunity, customer.contactRef, customer.contact,
      seller.crmUserId,
    ]).then((result) => result.rows[0]);

    for (const linkFirst of [false, true]) {
      const customer = await createCustomer();
      await close(customer);
      const first = new pg.Client(connection);
      const second = new pg.Client(connection);
      await first.connect();
      await second.connect();
      try {
        await first.query('BEGIN');
        const holder = linkFirst
          ? await link(first, customer, crypto.randomUUID())
          : await reopen(customer, { seller: seller.crmUserId }, first);
        const contender = linkFirst
          ? reopen(customer, { seller: seller.crmUserId }, second).then((row) => ({ row }), (error) => ({ error }))
          : link(second, customer, crypto.randomUUID()).then((row) => ({ row }), (error) => ({ error }));
        await pause(300);
        await first.query('COMMIT');
        const outcome = await contender;
        if (linkFirst) {
          expect(holder).toMatchObject({ http_status: 200 });
          expect(outcome.error).toMatchObject({ code: '40001' });
          expect(await state(customer.opportunity)).toMatchObject({ consumed: 1, active_blocks: 0, closures: 1 });
          expect(await reopen(customer, { seller: seller.crmUserId }))
            .toMatchObject({ classification: 'blocked_event', http_status: 409 });
        } else {
          expect(holder).toMatchObject({ classification: 'applied' });
          expect(outcome.row).toMatchObject({ http_status: 409, response: { error: 'identity_conflict' } });
          expect((await contactOf(customer.contact)).crm_opportunity_id).toBe(customer.opportunity);
        }
      } finally {
        await first.end();
        await second.end();
      }
    }
  });

  test('down refuses while reopen history exists and restores the 068 routing when empty', async () => {
    const down = fs.readFileSync('infra/postgres/rollback/069_crm_opportunity_reopened.down.sql', 'utf8')
      .replace(/^\s*(BEGIN|COMMIT);\s*$/gim, '');
    const up068 = fs.readFileSync('infra/postgres/migrations/068_crm_opportunity_closed.sql', 'utf8');
    const routeOf068 = up068.slice(up068.indexOf('CREATE OR REPLACE FUNCTION crm_route_handoff'),
      up068.indexOf('CREATE OR REPLACE FUNCTION crm_opportunity_lifecycle_apply_closed'));
    const seller = await createSeller();
    const customer = await createCustomer();
    await close(customer);
    await reopen(customer, { seller: seller.crmUserId });
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT guarded');
      await expect(admin.query(down)).rejects.toMatchObject({ code: 'P0001' });
      await admin.query('ROLLBACK TO SAVEPOINT guarded');
      await admin.query('DELETE FROM crm_opportunity_reopenings');
      await admin.query(down);
      const { rows: [after] } = await admin.query(
        `SELECT to_regclass('public.crm_opportunity_reopenings') IS NULL AS table_gone,
                to_regprocedure('crm_opportunity_reopen_check(text,text,uuid,uuid)') IS NULL AS check_gone,
                to_regprocedure('crm_opportunity_lifecycle_apply_reopened(text,text,text,text,uuid,uuid,bigint,timestamp with time zone,boolean)') IS NULL AS wrapper_gone,
                prosrc AS route
         FROM pg_proc WHERE oid = 'crm_route_handoff(bigint,bigint)'::regprocedure`,
      );
      expect(after).toMatchObject({ table_gone: true, check_gone: true, wrapper_gone: true });
      const body068 = routeOf068.slice(routeOf068.indexOf('$$') + 2, routeOf068.lastIndexOf('$$'));
      expect(after.route).toBe(body068);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
