// CRM 1.2c T14 (S5, S7): legacy writers of an opportunity claim serialize on
// the lifecycle opportunity lock and refuse a cross-contact claim (migration 065).
//
// Rows are committed (two real sessions are needed) under random identities,
// so concurrent suites and earlier runs never match them.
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
const completeSql = fs.readFileSync('db/queries/n8n/crm-events-dispatcher/04_complete_crm_event.sql', 'utf8');
const downPath = 'infra/postgres/rollback/065_crm_opportunity_claim_guards.down.sql';
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity claim guards (migration 065)', () => {
  const admin = new pg.Client(connection);
  let leadStatusId;
  let sellerUuid;

  beforeAll(async () => {
    await admin.connect();
    leadStatusId = (await admin.query(
      `INSERT INTO lead_statuses (code,label,sort_order) VALUES ('claim_guard_test','Claim guard test',998)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
    sellerUuid = crypto.randomUUID();
    await admin.query(
      `INSERT INTO sellers (name, is_active, sort_order, crm_user_id)
       VALUES ('Claim guard seller', TRUE, 100000 + (random() * 800000)::int, $1)`,
      [sellerUuid],
    );
  });
  afterAll(async () => { await admin.end(); });

  const createSource = async () => (await admin.query(
    `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
     VALUES ('claim-guard-test', $1, $2, $2) RETURNING id`,
    [`57${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `claim-${crypto.randomUUID()}`],
  )).rows[0].id;
  const randomPhone = () => `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  // One customer: a source/phone pair with its crm_contacts row and one lead.
  const createCustomer = async ({ opportunity = null } = {}) => {
    const source = await createSource();
    const phone = randomPhone();
    const contact = (await admin.query(
      'INSERT INTO crm_contacts (source_number_id, phone_number) VALUES ($1,$2) RETURNING id', [source, phone],
    )).rows[0].id;
    const lead = await createLead(source, phone, opportunity);
    return { source, phone, contact, lead, contactRef: `wa-test-contact-${contact}` };
  };
  const createLead = async (source, phone, opportunity = null) => (await admin.query(
    `INSERT INTO leads (source_number_id, phone_number, lead_status_id, crm_opportunity_id)
     VALUES ($1,$2,$3,$4) RETURNING id`, [source, phone, leadStatusId, opportunity],
  )).rows[0].id;
  // A lead.qualified row already claimed by the dispatcher (stage B input).
  const claimedEvent = async (lead) => {
    const token = crypto.randomUUID();
    const row = (await admin.query(
      `INSERT INTO crm_events (event_id, event_type, conversation_id, lead_id, revision, body, status,
                               claim_token, locked_at, id_prefix)
       VALUES ($1,'lead.qualified',$2,$3,1,'{"claim":"guard"}','processing',$4,NOW(),'test')
       RETURNING id`,
      [`wa-test-lead-${lead}-r1-${crypto.randomUUID()}`, `wa-test-conv-${lead}`, lead, token],
    )).rows[0];
    return { crm_event_id: String(row.id), claim_token: token };
  };
  const complete = (client, claimed, opportunity, customer = crypto.randomUUID()) => client.query(completeSql, [
    claimed.crm_event_id, claimed.claim_token, 'delivered', '200', '',
    JSON.stringify({ crm_customer_id: customer, crm_opportunity_id: opportunity }),
    customer, opportunity, '',
  ]).then((result) => result.rows);
  const link = (client, customer, opportunity) => client.query(
    `SELECT * FROM crm_inbound_apply_contact_event(
       $1,$2,'contact.opportunity_linked',$3,NULL,NULL,$4,$5,'test',$6,NULL)`,
    [`crm-claim-link-${crypto.randomUUID()}`, digest(crypto.randomUUID()), opportunity,
      customer.contactRef, customer.contact, sellerUuid],
  ).then((result) => result.rows[0]);
  const leadOpportunity = async (lead) => (await admin.query(
    'SELECT crm_opportunity_id, crm_customer_id FROM leads WHERE id=$1', [lead],
  )).rows[0];
  const eventRow = async (id) => (await admin.query('SELECT * FROM crm_events WHERE id=$1', [id])).rows[0];
  const contactOpportunity = async (contact) => (await admin.query(
    'SELECT crm_opportunity_id FROM crm_contacts WHERE id=$1', [contact],
  )).rows[0].crm_opportunity_id;

  test('dispatcher waits for an uncommitted link of another contact, then parks without linking the lead', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createCustomer();
    const other = await createCustomer();
    const claimed = await claimedEvent(other.lead);
    const sessionA = await connected();
    const sessionB = await connected();
    try {
      await sessionA.query('BEGIN');
      expect(await link(sessionA, owner, opportunity)).toMatchObject({ http_status: 200 });
      const pending = complete(sessionB, claimed, opportunity);
      await pause(300);
      await sessionA.query('COMMIT');
      const [result] = await pending;
      expect(result).toMatchObject({ status: 'parked', lead_updated: false });
    } finally {
      await sessionA.end();
      await sessionB.end();
    }
    expect(await contactOpportunity(owner.contact)).toBe(opportunity);
    expect(await leadOpportunity(other.lead)).toEqual({ crm_opportunity_id: null, crm_customer_id: null });
    const event = await eventRow(claimed.crm_event_id);
    expect(event).toMatchObject({
      status: 'parked', last_http_status: 200, last_error: 'local_identity_conflict', claim_token: null, delivered_at: null,
    });
    expect(event.response).toMatchObject({ crm_opportunity_id: opportunity });
  });

  test('a link waits for an uncommitted dispatcher claim of another contact, then answers identity_conflict', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createCustomer();
    const other = await createCustomer();
    const claimed = await claimedEvent(owner.lead);
    const sessionA = await connected();
    const sessionB = await connected();
    let linked;
    try {
      await sessionA.query('BEGIN');
      expect((await complete(sessionA, claimed, opportunity))[0]).toMatchObject({ status: 'delivered', lead_updated: true });
      const pending = link(sessionB, other, opportunity);
      await pause(300);
      await sessionA.query('COMMIT');
      linked = await pending;
    } finally {
      await sessionA.end();
      await sessionB.end();
    }
    expect(linked).toMatchObject({ http_status: 409, response: { error: 'identity_conflict' } });
    expect(await leadOpportunity(owner.lead)).toMatchObject({ crm_opportunity_id: opportunity });
    expect(await contactOpportunity(other.contact)).toBeNull();
  });

  test('two dispatcher completions of different contacts for one opportunity link only the first', async () => {
    const opportunity = crypto.randomUUID();
    const first = await createCustomer();
    const second = await createCustomer();
    const firstClaim = await claimedEvent(first.lead);
    const secondClaim = await claimedEvent(second.lead);
    const sessionA = await connected();
    const sessionB = await connected();
    let secondResult;
    try {
      await sessionA.query('BEGIN');
      expect((await complete(sessionA, firstClaim, opportunity))[0]).toMatchObject({ status: 'delivered' });
      const pending = complete(sessionB, secondClaim, opportunity);
      await pause(300);
      await sessionA.query('COMMIT');
      [secondResult] = await pending;
    } finally {
      await sessionA.end();
      await sessionB.end();
    }
    expect(secondResult).toMatchObject({ status: 'parked', lead_updated: false });
    expect((await leadOpportunity(first.lead)).crm_opportunity_id).toBe(opportunity);
    expect((await leadOpportunity(second.lead)).crm_opportunity_id).toBeNull();
  });

  test('another lead of the same contact may still carry the same opportunity', async () => {
    const opportunity = crypto.randomUUID();
    const customer = await createCustomer({ opportunity });
    const secondLead = await createLead(customer.source, customer.phone);
    const claimed = await claimedEvent(secondLead);
    const [result] = await complete(admin, claimed, opportunity);
    expect(result).toMatchObject({ status: 'delivered', lead_updated: true });
    expect((await leadOpportunity(secondLead)).crm_opportunity_id).toBe(opportunity);
    expect(await eventRow(claimed.crm_event_id)).toMatchObject({ status: 'delivered', last_error: null });
  });

  test('a lifecycle cursor naming another contact is durable claim evidence', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createCustomer();
    const other = await createCustomer();
    await admin.query(
      'INSERT INTO crm_opportunity_lifecycle_cursors (crm_opportunity_id, contact_id) VALUES ($1,$2)',
      [opportunity, owner.contactRef],
    );
    const claimed = await claimedEvent(other.lead);
    expect((await complete(admin, claimed, opportunity))[0]).toMatchObject({ status: 'parked', lead_updated: false });
    expect(await link(admin, other, opportunity)).toMatchObject({ http_status: 409 });
    expect((await leadOpportunity(other.lead)).crm_opportunity_id).toBeNull();
    // The cursor's own contact keeps working.
    expect(await link(admin, owner, opportunity)).toMatchObject({ http_status: 200, response: { result: 'applied' } });
  });

  test('backfill abandon refuses to restore a claim another contact now holds', async () => {
    const opportunity = crypto.randomUUID();
    const prefix = `cg${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const archived = await createCustomer();
    const holder = await createCustomer({ opportunity });
    await admin.query(
      'INSERT INTO crm_backfill_runs (id_prefix, cutoff_at, phone_allowlist, test_phones) VALUES ($1,NOW(),$2,\'\')',
      [prefix, archived.phone],
    );
    await admin.query(
      `INSERT INTO crm_contact_backfills (contact_id, id_prefix, status, previous_crm_ids)
       VALUES ($1,$2,'pending',$3)`,
      [archived.contact, prefix, JSON.stringify({ leads: [{ id: archived.lead, crm_opportunity_id: opportunity }] })],
    );
    await expect(admin.query('SELECT * FROM crm_backfill_abandon($1)', [prefix]))
      .rejects.toThrow(/crm_backfill_abandon_identity_conflict/);
    expect((await leadOpportunity(archived.lead)).crm_opportunity_id).toBeNull();
    expect((await leadOpportunity(holder.lead)).crm_opportunity_id).toBe(opportunity);
    expect((await admin.query('SELECT COUNT(*)::int AS n FROM crm_backfill_runs WHERE id_prefix=$1', [prefix])).rows[0].n)
      .toBe(1);
    await admin.query('DELETE FROM crm_backfill_runs WHERE id_prefix=$1', [prefix]);
  });

  const startAbandonRun = async (archived, leadClaims) => {
    const prefix = `cg${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
    await admin.query(
      'INSERT INTO crm_backfill_runs (id_prefix, cutoff_at, phone_allowlist, test_phones) VALUES ($1,NOW(),$2,\'\')',
      [prefix, archived.phone],
    );
    await admin.query(
      `INSERT INTO crm_contact_backfills (contact_id, id_prefix, status, previous_crm_ids)
       VALUES ($1,$2,'pending',$3)`,
      [archived.contact, prefix, JSON.stringify({ leads: leadClaims })],
    );
    return prefix;
  };

  test('backfill abandon waits for an uncommitted dispatcher claim of another contact, then refuses', async () => {
    const opportunity = crypto.randomUUID();
    const archived = await createCustomer();
    const holder = await createCustomer();
    const prefix = await startAbandonRun(archived, [{ id: archived.lead, crm_opportunity_id: opportunity }]);
    const claimed = await claimedEvent(holder.lead);
    const sessionA = await connected();
    const sessionB = await connected();
    let abandon;
    try {
      await sessionA.query('BEGIN');
      expect((await complete(sessionA, claimed, opportunity))[0]).toMatchObject({ status: 'delivered' });
      abandon = sessionB.query('SELECT * FROM crm_backfill_abandon($1)', [prefix]).then(
        () => 'restored', (error) => error.message,
      );
      await pause(300);
      await sessionA.query('COMMIT');
      expect(await abandon).toMatch(/crm_backfill_abandon_identity_conflict/);
    } finally {
      await sessionA.end();
      await sessionB.end();
      await admin.query('DELETE FROM crm_backfill_runs WHERE id_prefix=$1', [prefix]);
    }
    expect((await leadOpportunity(holder.lead)).crm_opportunity_id).toBe(opportunity);
    expect((await leadOpportunity(archived.lead)).crm_opportunity_id).toBeNull();
  });

  test('a link, an abandon over two opportunities, and a dispatcher completion finish without deadlock', async () => {
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const archived = await createCustomer();
    const secondLead = await createLead(archived.source, archived.phone);
    const linker = await createCustomer();
    const dispatched = await createCustomer();
    const prefix = await startAbandonRun(archived, [
      { id: archived.lead, crm_opportunity_id: first },
      { id: secondLead, crm_opportunity_id: second },
    ]);
    const claimed = await claimedEvent(dispatched.lead);
    const sessionL = await connected();
    const sessionA = await connected();
    const sessionD = await connected();
    try {
      await sessionL.query('BEGIN');
      expect(await link(sessionL, linker, second)).toMatchObject({ http_status: 200 });
      const abandon = sessionA.query('SELECT * FROM crm_backfill_abandon($1)', [prefix]).then(
        () => 'restored', (error) => error.message,
      );
      await pause(300);
      const completion = complete(sessionD, claimed, first);
      await pause(300);
      await sessionL.query('COMMIT');
      expect(await abandon).toMatch(/crm_backfill_abandon_identity_conflict/);
      expect((await completion)[0]).toMatchObject({ status: 'delivered', lead_updated: true });
    } finally {
      await sessionL.end();
      await sessionA.end();
      await sessionD.end();
      await admin.query('DELETE FROM crm_backfill_runs WHERE id_prefix=$1', [prefix]);
    }
    expect(await contactOpportunity(linker.contact)).toBe(second);
    expect((await leadOpportunity(dispatched.lead)).crm_opportunity_id).toBe(first);
    expect((await leadOpportunity(archived.lead)).crm_opportunity_id).toBeNull();
    expect((await leadOpportunity(secondLead)).crm_opportunity_id).toBeNull();
  });

  test('the down migration removes the helpers and restores the 058 link check', async () => {
    const signature = 'crm_opportunity_claim_conflict(uuid,bigint,text)';
    await admin.query('BEGIN');
    try {
      // Run the down body inside this rolled-back transaction, never committed.
      await admin.query(fs.readFileSync(downPath, 'utf8').replace(/^\s*(BEGIN|COMMIT);\s*$/gim, ''));
      expect((await admin.query('SELECT to_regprocedure($1) IS NULL AS gone', [signature])).rows[0].gone).toBe(true);
      expect((await admin.query(
        'SELECT to_regprocedure($1) IS NULL AS gone', ['crm_lead_opportunity_claim_verdict(bigint,uuid,integer)'],
      )).rows[0].gone).toBe(true);
      const { rows: [link] } = await admin.query(
        `SELECT pg_get_functiondef(
           'crm_inbound_apply_contact_event(text,text,text,uuid,text,bigint,text,bigint,text,uuid,bigint)'::regprocedure
         ) AS source`,
      );
      expect(link.source).not.toContain('crm_opportunity_claim_conflict');
      expect(link.source).not.toContain('crm-opportunity-lifecycle:');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
