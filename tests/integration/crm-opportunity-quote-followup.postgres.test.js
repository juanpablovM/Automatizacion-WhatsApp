// CRM 1.2c T12 (S3, S5): a new current quote restarts quote follow-up only on
// an exactly attributed live lease in follow-up mode held by the event seller,
// and cancels an unsent notice claim, without taking, transferring, or
// extending attention (migration 067).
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
const OCCURRED_AT = '2026-12-01T14:00:00.000Z';
const OLD_SINCE = '2026-11-30T10:00:00.000Z';
const LEASE_FIELDS = [
  'owner_seller_id', 'released_at', 'release_reason', 'response_due_at', 'sla_mode', 'acquired_at',
  'last_human_reply_at', 'restoration_state', 'quote_alerted_at', 'quote_alert_result', 'quote_alert_message_id',
  'clickup_task_id', 'deleted_at',
];

describeIntegration('CRM opportunity quote follow-up (migration 067)', () => {
  const admin = new pg.Client(connection);
  let leadStatusId;

  beforeAll(async () => {
    await admin.connect();
    leadStatusId = (await admin.query(
      `INSERT INTO lead_statuses (code,label,sort_order) VALUES ('quote_followup_test','Quote follow-up test',997)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
  });
  afterAll(async () => { await admin.end(); });

  const createSeller = async () => {
    const crmUserId = crypto.randomUUID();
    const { id } = (await admin.query(
      `INSERT INTO sellers (name, is_active, sort_order, crm_user_id)
       VALUES ('Follow-up seller', TRUE, 100000 + (random() * 800000)::int, $1) RETURNING id`, [crmUserId],
    )).rows[0];
    return { id, crmUserId };
  };
  // A customer whose lead carries the opportunity, with a live lease on it.
  const createCustomer = async ({ assignedSeller = null } = {}) => {
    const source = (await admin.query(
      `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
       VALUES ('quote-followup-test', $1, $2, $2) RETURNING id`,
      [`58${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `qf-${crypto.randomUUID()}`],
    )).rows[0].id;
    const phone = `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const opportunity = crypto.randomUUID();
    const lead = (await admin.query(
      `INSERT INTO leads (source_number_id, phone_number, lead_status_id, crm_opportunity_id, assigned_seller_id)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`, [source, phone, leadStatusId, opportunity, assignedSeller],
    )).rows[0].id;
    const contact = (await admin.query(
      `INSERT INTO crm_contacts (source_number_id, phone_number) VALUES ($1,$2)
       ON CONFLICT (source_number_id, phone_number) DO UPDATE SET phone_number = EXCLUDED.phone_number
       RETURNING id`, [source, phone],
    )).rows[0].id;
    return { source, phone, lead, contact, opportunity, contactRef: `wa-devx-contact-${contact}` };
  };
  const createLease = async (lead, {
    owner = null, mode = 'quote_followup', claim = false, claimAt = '2026-12-01T13:00:00Z', message = null,
  } = {}) => (await admin.query(
    `INSERT INTO lead_chat_ownerships (
       lead_id, clickup_task_id, owner_seller_id, sla_mode, quote_followup_since, response_due_at,
       quote_alert_state, quote_alert_claim_token, quote_alert_claimed_at, quote_alert_message_id
     ) VALUES ($1,$2,$3,$4,
       CASE WHEN $4 = 'quote_followup' THEN $5::timestamptz END,
       CASE WHEN $4 = 'standard' THEN NOW() + INTERVAL '2 hours' END,
       CASE WHEN $6 THEN 'processing' END,
       CASE WHEN $6 THEN $7 END,
       CASE WHEN $6 THEN $8::timestamptz END,
       $9)
     RETURNING *`,
    [lead, `qf-task-${crypto.randomUUID()}`, owner, mode, OLD_SINCE, claim, crypto.randomUUID(), claimAt, message],
  )).rows[0];
  const leaseOf = async (id) => (await admin.query('SELECT * FROM lead_chat_ownerships WHERE id=$1', [id])).rows[0];
  const pick = (row) => Object.fromEntries(LEASE_FIELDS.map((key) => [key, row[key]]));
  const quote = (customer, { seller = null, quoteId = crypto.randomUUID(), version = 1, id } = {}) => admin.query(
    `SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,'devx',$3,$4,$5,$6,$7,$8)`,
    [id || `crm-quote-followup-${crypto.randomUUID()}`, digest(`${quoteId}:${version}`), customer.contactRef,
      customer.opportunity, quoteId, seller, version, OCCURRED_AT],
  ).then((result) => result.rows[0]);
  const counts = async () => (await admin.query(
    `SELECT (SELECT COUNT(*)::int FROM lead_chat_ownerships) AS leases,
            (SELECT COUNT(*)::int FROM handoffs) AS handoffs`,
  )).rows[0];

  test('matching lease owner: follow-up restarts at the quote and the unsent notice claim is cancelled', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const lease = await createLease(customer.lead, { owner: seller.id, claim: true });
    const contactBefore = (await admin.query('SELECT * FROM crm_contacts WHERE id=$1', [customer.contact])).rows[0];
    const before = await counts();
    expect(await quote(customer, { seller: seller.crmUserId })).toMatchObject({ classification: 'applied' });
    const after = await leaseOf(lease.id);
    expect(after.quote_followup_since.toISOString()).toBe(OCCURRED_AT);
    expect(after).toMatchObject({ quote_alert_state: null, quote_alert_claim_token: null });
    expect(pick(after)).toEqual(pick(lease));
    expect(await counts()).toEqual(before);
    expect((await admin.query('SELECT * FROM crm_contacts WHERE id=$1', [customer.contact])).rows[0]).toEqual(contactBefore);
    const { rows: audits } = await admin.query(
      `SELECT * FROM audit_logs WHERE event_name='crm_quote_followup_updated' AND entity_id=$1`, [lease.id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].after_payload).toMatchObject({ follow_up_restarted: true, unsent_notice_cancelled: true });
  });

  test('ClickUp lease without owner restarts when the lead assigned seller is the event seller', async () => {
    const seller = await createSeller();
    const customer = await createCustomer({ assignedSeller: seller.id });
    const lease = await createLease(customer.lead);
    await quote(customer, { seller: seller.crmUserId });
    expect((await leaseOf(lease.id)).quote_followup_since.toISOString()).toBe(OCCURRED_AT);
  });

  test('another seller or a null seller does not restart follow-up but still cancels the unsent claim', async () => {
    const holder = await createSeller();
    const other = await createSeller();
    for (const seller of [other.crmUserId, null]) {
      const customer = await createCustomer();
      const lease = await createLease(customer.lead, { owner: holder.id, claim: true });
      expect(await quote(customer, { seller })).toMatchObject({ classification: 'applied' });
      const after = await leaseOf(lease.id);
      expect(after.quote_followup_since.toISOString()).toBe(OLD_SINCE);
      expect(after).toMatchObject({ quote_alert_state: null, quote_alert_claim_token: null });
      expect(pick(after)).toEqual(pick(lease));
    }
  });

  test('a later existing follow-up start is kept (only GREATEST moves it)', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const lease = await createLease(customer.lead, { owner: seller.id });
    await admin.query(`UPDATE lead_chat_ownerships SET quote_followup_since='2026-12-02T09:00:00Z' WHERE id=$1`, [lease.id]);
    await quote(customer, { seller: seller.crmUserId });
    expect((await leaseOf(lease.id)).quote_followup_since.toISOString()).toBe('2026-12-02T09:00:00.000Z');
  });

  test('a standard-mode lease and a sent notice are untouched', async () => {
    const seller = await createSeller();
    const standard = await createCustomer();
    const standardLease = await createLease(standard.lead, { owner: seller.id, mode: 'standard', claim: true });
    await quote(standard, { seller: seller.crmUserId });
    expect(await leaseOf(standardLease.id)).toEqual(standardLease);

    const sent = await createCustomer();
    const sentLease = await createLease(sent.lead, { owner: seller.id });
    await admin.query(
      `UPDATE lead_chat_ownerships SET quote_alert_state='completed', quote_alert_result='sent',
         quote_alerted_at=NOW() - INTERVAL '5 minutes' WHERE id=$1`, [sentLease.id],
    );
    const sentBefore = await leaseOf(sentLease.id);
    await quote(sent, { seller: seller.crmUserId });
    const sentAfter = await leaseOf(sentLease.id);
    expect(sentAfter).toMatchObject({
      quote_alert_state: 'completed', quote_alert_result: 'sent', quote_alerted_at: sentBefore.quote_alerted_at,
    });
  });

  test('leases of another lead of the same customer and released leases are not attributed', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const otherLead = (await admin.query(
      `INSERT INTO leads (source_number_id, phone_number, lead_status_id) VALUES ($1,$2,$3) RETURNING id`,
      [customer.source, customer.phone, leadStatusId],
    )).rows[0].id;
    const otherLease = await createLease(otherLead, { owner: seller.id, claim: true });
    const released = await createLease(customer.lead, { owner: seller.id, claim: true });
    await admin.query(
      `UPDATE lead_chat_ownerships SET released_at=NOW(), release_reason='manual' WHERE id=$1`, [released.id],
    );
    const releasedBefore = await leaseOf(released.id);
    await quote(customer, { seller: seller.crmUserId });
    expect(await leaseOf(otherLease.id)).toEqual(otherLease);
    expect(await leaseOf(released.id)).toEqual(releasedBefore);
  });

  test('a repeated quote id is ignored_stale and changes no lease', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const quoteId = crypto.randomUUID();
    await quote(customer, { seller: seller.crmUserId, quoteId, version: 1 });
    const lease = await createLease(customer.lead, { owner: seller.id, claim: true });
    expect(await quote(customer, { seller: seller.crmUserId, quoteId, version: 2 }))
      .toMatchObject({ classification: 'ignored_stale', apply_effects: false });
    expect(await leaseOf(lease.id)).toEqual(lease);
  });

  test('a lease-row writer that then updates the contact row never deadlocks with quote_sent', async () => {
    // Shape of 07_persist releasing with customer_new_quote: lease row, then
    // the 056 trigger updates the contact row.
    const seller = await createSeller();
    const customer = await createCustomer();
    const lease = await createLease(customer.lead, { owner: seller.id });
    const writer = new pg.Client(connection);
    const wrapper = new pg.Client(connection);
    await writer.connect();
    await wrapper.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE lead_chat_ownerships SET updated_at = NOW() WHERE id=$1', [lease.id]);
      const quoted = wrapper.query(
        `SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,'devx',$3,$4,$5,$6,1,$7)`,
        [`crm-quote-race-${crypto.randomUUID()}`, digest(crypto.randomUUID()), customer.contactRef,
          customer.opportunity, crypto.randomUUID(), seller.crmUserId, OCCURRED_AT],
      ).then((result) => result.rows[0], (error) => error);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      const touched = await writer.query(
        'UPDATE crm_contacts SET updated_at = NOW() WHERE id=$1', [customer.contact],
      ).then(() => 'updated', (error) => error);
      await writer.query(touched === 'updated' ? 'COMMIT' : 'ROLLBACK');
      expect(touched).toBe('updated');
      expect(await quoted).toMatchObject({ classification: 'applied' });
    } finally {
      await writer.end();
      await wrapper.end();
    }
  });

  test('a notice claimed after the quote time is not an earlier notice and is kept', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const lease = await createLease(customer.lead, { owner: seller.id, claim: true, claimAt: '2026-12-01T15:00:00Z' });
    await quote(customer, { seller: seller.crmUserId });
    const after = await leaseOf(lease.id);
    expect(after).toMatchObject({ quote_alert_state: 'processing', quote_alert_claim_token: lease.quote_alert_claim_token });
  });

  test('an earlier notice already authorized for sending is not cancelled', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    const statusId = (await admin.query(
      `INSERT INTO conversation_statuses (code,label,sort_order) VALUES ('quote_followup_test','QF test',997)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
    const conversation = (await admin.query(
      'INSERT INTO conversations (lead_id, phone_number, conversation_status_id) VALUES ($1,$2,$3) RETURNING id',
      [customer.lead, customer.phone, statusId],
    )).rows[0].id;
    const message = (await admin.query(
      `INSERT INTO messages (conversation_id, lead_id, direction, sender_type, message_type, delivery_status, text_body)
       VALUES ($1,$2,'outgoing','bot','text','sending','notice') RETURNING id`, [conversation, customer.lead],
    )).rows[0].id;
    const lease = await createLease(customer.lead, { owner: seller.id, claim: true, message });
    await quote(customer, { seller: seller.crmUserId });
    expect(await leaseOf(lease.id)).toMatchObject({ quote_alert_state: 'processing' });
  });

  test('a chat-authority holder that then inserts a lease for the lead never deadlocks with quote_sent', async () => {
    // Shape of 04_register_human_reply's late reacquire (and CRM takes):
    // chat-authority, then a lease INSERT whose foreign key share-locks the lead.
    const seller = await createSeller();
    const customer = await createCustomer();
    const writer = new pg.Client(connection);
    const wrapper = new pg.Client(connection);
    await writer.connect();
    await wrapper.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`chat-authority:${customer.source}:${customer.phone}`]);
      const quoted = wrapper.query(
        `SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,'devx',$3,$4,$5,$6,1,$7)`,
        [`crm-quote-fk-${crypto.randomUUID()}`, digest(crypto.randomUUID()), customer.contactRef,
          customer.opportunity, crypto.randomUUID(), seller.crmUserId, OCCURRED_AT],
      ).then((result) => result.rows[0], (error) => error);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      const inserted = await writer.query(
        `INSERT INTO lead_chat_ownerships (lead_id, clickup_task_id, owner_seller_id) VALUES ($1,$2,$3)`,
        [customer.lead, `qf-fk-${crypto.randomUUID()}`, seller.id],
      ).then(() => 'inserted', (error) => error);
      await writer.query(inserted === 'inserted' ? 'COMMIT' : 'ROLLBACK');
      expect(inserted).toBe('inserted');
      expect(await quoted).toMatchObject({ classification: 'applied' });
    } finally {
      await writer.end();
      await wrapper.end();
    }
  });

  test('the down migration restores the 066 wrapper and drops the helper', async () => {
    const down = fs.readFileSync('infra/postgres/rollback/067_crm_opportunity_quote_followup.down.sql', 'utf8')
      .replace(/^\s*(BEGIN|COMMIT);\s*$/gim, '');
    await admin.query('BEGIN');
    try {
      await admin.query(down);
      const { rows: [state] } = await admin.query(
        `SELECT to_regprocedure('crm_opportunity_quote_followup_apply(text,uuid,bigint,text,uuid,timestamp with time zone)') IS NULL AS gone,
                pg_get_functiondef(
                  'crm_opportunity_lifecycle_apply_quote_sent(text,text,text,text,uuid,uuid,uuid,bigint,timestamp with time zone)'::regprocedure
                ) AS source`,
      );
      expect(state.gone).toBe(true);
      expect(state.source).not.toContain('lead_chat_ownerships');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
