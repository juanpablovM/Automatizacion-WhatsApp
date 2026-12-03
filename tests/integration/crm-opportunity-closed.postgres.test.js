// CRM 1.2c T3 (S2-S5, S7): opportunity.closed (migration 068).
//
// A closed opportunity keeps its historical link but no longer counts as the
// contact's open link nor as the customer's opportunity in handoff routing.
// Closing releases only the attention attributable to that opportunity
// (lead-keyed leases of a lead carrying it, exact customer), after cancelling
// earlier unsent quote notices. Lock order is verified with two sessions
// against the real writers (ClickUp 02, 04 late reacquire, 052 resolve).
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
const signature = 'crm_opportunity_lifecycle_apply_closed(text,text,text,text,uuid,text,uuid,bigint,timestamp with time zone)';
const OCCURRED_AT = '2026-12-02T15:00:00.000Z';
const acquireClickupSql = fs.readFileSync('db/queries/n8n/lead-chat-ownership/01_acquire_ownership_from_clickup.sql', 'utf8');
const releaseClickupSql = fs.readFileSync('db/queries/n8n/lead-chat-ownership/02_release_ownership_from_clickup.sql', 'utf8');
const humanReplySql = fs.readFileSync('db/queries/n8n/lead-chat-ownership/04_register_human_reply.sql', 'utf8');
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity.closed (migration 068)', () => {
  const admin = new pg.Client(connection);
  let leadStatusId;
  let statusIds;

  beforeAll(async () => {
    await admin.connect();
    leadStatusId = (await admin.query(
      `INSERT INTO lead_statuses (code,label,sort_order) VALUES ('closed_test','Closed test',996)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
    statusIds = Object.fromEntries((await admin.query(
      `SELECT code, id FROM conversation_statuses WHERE code IN ('active','closed','escalation_required')`,
    )).rows.map((row) => [row.code, row.id]));
  });
  afterAll(async () => { await admin.end(); });

  const createSeller = async () => {
    const crmUserId = crypto.randomUUID();
    const { id } = (await admin.query(
      `INSERT INTO sellers (name, is_active, sort_order, crm_user_id)
       VALUES ('Closed seller', TRUE, 100000 + (random() * 800000)::int, $1) RETURNING id`, [crmUserId],
    )).rows[0];
    return { id, crmUserId };
  };
  const createSource = async () => (await admin.query(
    `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
     VALUES ('closed-test', $1, $2, $2) RETURNING id`,
    [`57${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `closed-${crypto.randomUUID()}`],
  )).rows[0].id;
  const newPhone = () => `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
  const createContact = async (source, phone) => (await admin.query(
    `INSERT INTO crm_contacts (source_number_id, phone_number) VALUES ($1,$2)
     ON CONFLICT (source_number_id, phone_number) DO UPDATE SET phone_number = EXCLUDED.phone_number
     RETURNING id`, [source, phone],
  )).rows[0].id;
  const createConversation = async (source, phone, status = 'active') => (await admin.query(
    `INSERT INTO conversations (source_number_id, phone_number, conversation_status_id)
     VALUES ($1,$2,$3) RETURNING id`, [source, phone, statusIds[status]],
  )).rows[0].id;
  // Only the customer's first lead is announced under its conversation
  // (uq_leads_source_conversation); later leads have no source conversation.
  const createLead = async (customer, opportunity, { assignedSeller = null, createdAgo = '0 minutes' } = {}) => (await admin.query(
    `INSERT INTO leads (source_number_id, phone_number, lead_status_id, crm_opportunity_id, assigned_seller_id,
                        clickup_task_id, source_conversation_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() - $8::interval) RETURNING id`,
    [customer.source, customer.phone, leadStatusId, opportunity, assignedSeller,
      `closed-task-${crypto.randomUUID()}`, customer.lead ? null : customer.conversation, createdAgo],
  )).rows[0].id;
  // A customer (contact + conversation) whose lead carries the opportunity.
  const createCustomer = async ({ withLead = true } = {}) => {
    const source = await createSource();
    const phone = newPhone();
    const contact = await createContact(source, phone);
    const conversation = await createConversation(source, phone);
    const opportunity = crypto.randomUUID();
    const customer = { source, phone, contact, conversation, opportunity, contactRef: `wa-devx-contact-${contact}` };
    if (withLead) customer.lead = await createLead(customer, opportunity);
    return customer;
  };
  const createLease = async ({
    lead = null, conversation = null, via = 'crm', owner = null, due = null, mode = 'standard', claim = false,
  }) => (await admin.query(
    `INSERT INTO lead_chat_ownerships (
       lead_id, conversation_id, clickup_task_id, acquired_via, owner_seller_id, response_due_at, sla_mode,
       quote_followup_since, quote_alert_state, quote_alert_claim_token, quote_alert_claimed_at
     ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,
       CASE WHEN $7 = 'quote_followup' THEN '2026-11-30T10:00:00Z'::timestamptz END,
       CASE WHEN $8 THEN 'processing' END, CASE WHEN $8 THEN $9 END,
       CASE WHEN $8 THEN '2026-12-02T14:00:00Z'::timestamptz END)
     RETURNING *`,
    [lead, conversation, via === 'crm' ? null : `closed-lease-${crypto.randomUUID()}`, via === 'crm' ? 'crm' : null,
      owner, due, mode, claim, crypto.randomUUID()],
  )).rows[0];
  const leaseOf = async (id) => (await admin.query('SELECT * FROM lead_chat_ownerships WHERE id=$1', [id])).rows[0];
  const contactOf = async (id) => (await admin.query('SELECT * FROM crm_contacts WHERE id=$1', [id])).rows[0];
  const closeArgs = (customer, { outcome = 'lost', seller = null, version = 1, id, body, occurredAt = OCCURRED_AT, prefix = 'devx', contactRef } = {}) => [
    id || `crm-closed-${crypto.randomUUID()}`, digest(body || `${customer.opportunity}:${version}:${outcome}`), prefix,
    contactRef || customer.contactRef, customer.opportunity, outcome, seller, version, occurredAt,
  ];
  const closeSql = 'SELECT * FROM crm_opportunity_lifecycle_apply_closed($1,$2,$3,$4,$5,$6,$7,$8,$9)';
  const close = (customer, options = {}, client = admin) => client.query(closeSql, closeArgs(customer, options))
    .then((result) => result.rows[0]);
  const closures = (opportunity) => admin.query(
    'SELECT * FROM crm_opportunity_closures WHERE crm_opportunity_id=$1', [opportunity],
  ).then((result) => result.rows);
  const lifecycleState = async (opportunity, ids) => (await admin.query(
    `SELECT
       COALESCE((SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id=$1),-1) AS consumed,
       (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions WHERE crm_opportunity_id=$1) AS versions,
       (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id=$1) AS blocks,
       (SELECT COUNT(*)::int FROM crm_inbound_events WHERE event_id=ANY($2::text[])) AS receipts,
       (SELECT COUNT(*)::int FROM crm_opportunity_closures WHERE crm_opportunity_id=$1) AS closures`,
    [opportunity, ids],
  )).rows[0];
  const openLink = async (contact) => (await admin.query(
    'SELECT * FROM crm_contact_open_link($1)', [contact],
  )).rows;
  const linkContact = (contact, opportunity, linkedAt = '2026-11-30T10:00:00Z') => admin.query(
    `UPDATE crm_contacts SET crm_opportunity_id=$2, crm_opportunity_linked_at=$3 WHERE id=$1`,
    [contact, opportunity, linkedAt],
  );
  const createHandoff = async (customer, { estado = 'notified', opportunity = null, resolvedAt = null } = {}) => {
    const id = (await admin.query(
      `INSERT INTO handoffs (idempotency_key, conversation_id, source_number_id, phone_number, motivo, area, area_label,
                             prioridad, responsable, estado, notified_at, crm_opportunity_id, resolved_at)
       VALUES ($1,$2,$3,$4,'human_request','sales','Ventas','alta','Ventas',$5,NOW(),$6,$7) RETURNING id`,
      [`closed-${crypto.randomUUID()}`, customer.conversation, customer.source, customer.phone, estado, opportunity, resolvedAt],
    )).rows[0].id;
    await admin.query(
      `INSERT INTO crm_events (event_id, event_type, conversation_id, handoff_id, revision, body, status, delivered_at)
       VALUES ($1,'handoff.created',$2,$3,1,'{}','delivered',NOW())`,
      [`wa-closed-handoff-${id}-r1`, `wa-closed-conversation-${customer.conversation}`, id],
    );
    return id;
  };

  test('private typed interface: 061 → authority → leases → conversation ownership → leads, no contact lock', async () => {
    const { rows: [fn] } = await admin.query(
      `SELECT pg_get_functiondef($1::regprocedure) AS source,
              has_function_privilege('public', $1, 'EXECUTE') AS public_execute`, [signature],
    );
    expect(fn.public_execute).toBe(false);
    const at = (needle) => fn.source.indexOf(needle);
    expect(at('crm_opportunity_lifecycle_classify')).toBeGreaterThan(-1);
    expect(at('crm_opportunity_lifecycle_classify')).toBeLessThan(at("'chat-authority:'"));
    expect(at("'chat-authority:'")).toBeLessThan(at('ORDER BY o.id'));
    expect(at('ORDER BY o.id')).toBeLessThan(at('ORDER BY cco.conversation_id'));
    expect(at('ORDER BY cco.conversation_id')).toBeLessThan(at('ORDER BY l.id'));
    expect(fn.source).not.toContain('ORDER BY ct.id');
    expect(fn.source).not.toMatch(/FROM crm_contacts ct[^;]*FOR NO KEY UPDATE/);
    expect(fn.source).not.toMatch(/FOR UPDATE/);
    expect(fn.source).not.toMatch(/UPDATE\s+(leads|handoffs|conversations|crm_contacts|crm_opportunity_current_quotes)\b/i);
    expect((await admin.query(
      `SELECT has_table_privilege('public','crm_opportunity_closures','SELECT') AS sel,
              has_table_privilege('public','crm_opportunity_closures','INSERT') AS ins,
              has_function_privilege('public','crm_opportunity_is_closed(uuid)','EXECUTE') AS helper`,
    )).rows[0]).toEqual({ sel: false, ins: false, helper: true });
  });

  test('exact lead close records the closure and releases attributable CRM and ClickUp leases only', async () => {
    const seller = await createSeller();
    const customer = await createCustomer();
    await linkContact(customer.contact, customer.opportunity);
    const secondLead = await createLead(customer, customer.opportunity);
    const crmLease = await createLease({ lead: customer.lead, via: 'crm', owner: seller.id });
    const clickupLease = await createLease({ lead: secondLead, via: 'clickup', due: '2999-01-01T00:00:00Z' });
    const handoff = await createHandoff(customer, { opportunity: customer.opportunity });
    const contactBefore = await contactOf(customer.contact);
    const handoffBefore = (await admin.query('SELECT * FROM handoffs WHERE id=$1', [handoff])).rows[0];
    const id = `crm-closed-main-${crypto.randomUUID()}`;

    const result = await close(customer, { id, outcome: 'won', seller: seller.crmUserId });
    expect(result).toMatchObject({ classification: 'applied', http_status: 200, apply_effects: true });
    expect(await closures(customer.opportunity)).toEqual([expect.objectContaining({
      contact_id: String(customer.contact), outcome: 'won', event_id: id, opportunity_version: '1',
      crm_seller_id: seller.crmUserId,
    })]);
    expect((await closures(customer.opportunity))[0].closed_at.toISOString()).toBe(OCCURRED_AT);

    for (const lease of [crmLease, clickupLease]) {
      const after = await leaseOf(lease.id);
      expect(after.released_at).not.toBeNull();
      expect(after).toMatchObject({ release_reason: 'manual', released_via: 'crm', restoration_state: 'not_required' });
      const { rows: audits } = await admin.query(
        `SELECT * FROM audit_logs WHERE event_name='lead_chat_ownership_release' AND entity_id=$1`, [lease.id],
      );
      expect(audits).toHaveLength(1);
      expect(audits[0].metadata).toMatchObject({
        crm_event_id: id, crm_opportunity_id: customer.opportunity, outcome: 'won',
      });
    }
    const leads = (await admin.query('SELECT crm_opportunity_id FROM leads WHERE id = ANY($1)', [[customer.lead, secondLead]])).rows;
    expect(leads.every((row) => row.crm_opportunity_id === customer.opportunity)).toBe(true);
    const contactAfter = await contactOf(customer.contact);
    expect(contactAfter).toMatchObject({
      crm_opportunity_id: contactBefore.crm_opportunity_id,
      crm_opportunity_seller_id: contactBefore.crm_opportunity_seller_id,
    });
    expect(contactAfter.crm_opportunity_linked_at).toEqual(contactBefore.crm_opportunity_linked_at);
    expect(Number(contactAfter.ownership_version)).toBeGreaterThan(Number(contactBefore.ownership_version));
    expect((await admin.query('SELECT * FROM handoffs WHERE id=$1', [handoff])).rows[0]).toEqual(handoffBefore);
    expect((await admin.query(
      `SELECT COUNT(*)::int AS n FROM crm_ownership_changes
       WHERE ownership_id = $1 AND change_kind='released' AND source='crm' AND contact_id IS NOT NULL`, [crmLease.id],
    )).rows[0].n).toBe(1);
  });

  test('past-due, later-lead, conversation-keyed, and other-opportunity leases stay live', async () => {
    const customer = await createCustomer();
    const pastDue = await createLease({ lead: customer.lead, via: 'clickup', due: '2000-01-01T00:00:00Z' });
    const laterLead = await createLead(customer, null);
    const laterLease = await createLease({ lead: laterLead, via: 'crm' });
    const conversationLease = await createLease({ conversation: customer.conversation, via: 'crm' });
    const otherLead = await createLead(customer, crypto.randomUUID());
    const otherLease = await createLease({ lead: otherLead, via: 'crm' });

    expect(await close(customer)).toMatchObject({ classification: 'applied', apply_effects: true });
    for (const lease of [pastDue, laterLease, conversationLease, otherLease]) {
      expect(await leaseOf(lease.id)).toEqual(lease);
    }
  });

  test('an earlier unsent quote notice claim is cancelled before the lease is released', async () => {
    const customer = await createCustomer();
    const lease = await createLease({ lead: customer.lead, via: 'clickup', mode: 'quote_followup', claim: true });
    expect(await close(customer)).toMatchObject({ classification: 'applied' });
    const after = await leaseOf(lease.id);
    expect(after).toMatchObject({ quote_alert_state: null, quote_alert_claim_token: null, release_reason: 'manual' });
    expect(after.released_at).not.toBeNull();
    const { rows } = await admin.query(
      `SELECT after_payload FROM audit_logs WHERE event_name='crm_quote_followup_updated' AND entity_id=$1`, [lease.id],
    );
    expect(rows).toEqual([{ after_payload: expect.objectContaining({ unsent_notice_cancelled: true }) }]);
  });

  test('CRM-only pointer closes while open or already ended by a resolved handoff, with null or unmapped seller', async () => {
    const open = await createCustomer({ withLead: false });
    await linkContact(open.contact, open.opportunity);
    expect(await openLink(open.contact)).toHaveLength(1);
    expect(await close(open, { seller: null })).toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await closures(open.opportunity)).toEqual([expect.objectContaining({ crm_seller_id: null })]);
    expect(await openLink(open.contact)).toEqual([]);

    const ended = await createCustomer({ withLead: false });
    await linkContact(ended.contact, ended.opportunity, '2026-11-01T00:00:00Z');
    await createHandoff(ended, { estado: 'resolved', opportunity: ended.opportunity, resolvedAt: '2026-11-15T00:00:00Z' });
    expect(await openLink(ended.contact)).toEqual([]);
    const unmapped = crypto.randomUUID();
    expect(await close(ended, { seller: unmapped })).toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await closures(ended.opportunity)).toEqual([expect.objectContaining({ crm_seller_id: unmapped })]);
    expect((await contactOf(ended.contact)).crm_opportunity_id).toBe(ended.opportunity);
  });

  test('unknown, wrong-prefix, cross-contact, other-pointer and conflicting identities fail with no writes', async () => {
    const cases = [];
    const unknown = { opportunity: crypto.randomUUID(), contactRef: 'wa-devx-contact-999999999' };
    cases.push([unknown, {}, 'contact_mismatch']);
    const prefixed = await createCustomer();
    cases.push([prefixed, { prefix: 'prodx' }, 'contact_mismatch']);
    const owner = await createCustomer();
    const strangerContact = await createContact(await createSource(), owner.phone);
    cases.push([{ ...owner, contactRef: `wa-devx-contact-${strangerContact}` }, {}, 'identity_conflict']);
    const otherPointer = await createCustomer({ withLead: false });
    await linkContact(otherPointer.contact, crypto.randomUUID());
    cases.push([otherPointer, {}, 'contact_mismatch']);
    const shared = await createCustomer({ withLead: false });
    const rival = await createCustomer({ withLead: false });
    await linkContact(rival.contact, shared.opportunity);
    cases.push([shared, {}, 'identity_conflict']);

    for (const [customer, options, error] of cases) {
      const id = `crm-closed-bad-${crypto.randomUUID()}`;
      const lease = customer.lead ? await createLease({ lead: customer.lead, via: 'crm' }) : null;
      expect(await close(customer, { ...options, id })).toMatchObject({
        classification: error, response: { error }, apply_effects: false,
      });
      expect(await lifecycleState(customer.opportunity, [id])).toEqual({
        consumed: '-1', versions: 0, blocks: 0, receipts: 0, closures: 0,
      });
      if (lease) expect(await leaseOf(lease.id)).toEqual(lease);
    }
  });

  test('a gap stays nonfinal, the same bytes apply once ready, and replays change nothing', async () => {
    const customer = await createCustomer();
    const id = `crm-closed-gap-${crypto.randomUUID()}`;
    const options = { id, version: 2, body: 'closed-v2' };
    expect(await close(customer, options)).toMatchObject({
      classification: 'opportunity_version_gap', http_status: 503, apply_effects: false,
    });
    expect(await lifecycleState(customer.opportunity, [id])).toMatchObject({ consumed: '-1', blocks: 1, closures: 0 });
    await admin.query(
      'SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,$3,$4,$5,$6,NULL,1,$7)',
      [`crm-closed-gap-quote-${crypto.randomUUID()}`, digest('q1'), 'devx', customer.contactRef,
        customer.opportunity, crypto.randomUUID(), '2026-12-01T10:00:00Z'],
    );
    const lease = await createLease({ lead: customer.lead, via: 'crm' });
    const applied = await close(customer, options);
    expect(applied).toMatchObject({ classification: 'applied', apply_effects: true });
    expect((await leaseOf(lease.id)).released_at).not.toBeNull();
    const replayLease = await createLease({ lead: customer.lead, via: 'crm' });
    expect(await close(customer, options)).toMatchObject({ classification: 'terminal_replay', replayed: true, apply_effects: false });
    expect(await close(customer, { ...options, body: 'closed-v2-changed' }))
      .toMatchObject({ classification: 'event_conflict', http_status: 409, apply_effects: false });
    expect(await leaseOf(replayLease.id)).toEqual(replayLease);
    expect(await closures(customer.opportunity)).toHaveLength(1);
  });

  test('open link without a closure is unchanged; crm_opportunity_is_closed answers non-owner roles', async () => {
    const customer = await createCustomer({ withLead: false });
    await linkContact(customer.contact, customer.opportunity);
    expect(await openLink(customer.contact)).toEqual([expect.objectContaining({ crm_opportunity_id: customer.opportunity })]);
    expect((await admin.query('SELECT crm_opportunity_is_closed($1) AS c', [customer.opportunity])).rows[0].c).toBe(false);
    await close(customer);
    expect((await admin.query('SELECT crm_opportunity_is_closed($1) AS c', [customer.opportunity])).rows[0].c).toBe(true);

    const role = `crm_closed_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await admin.query(`SET LOCAL ROLE ${role}`);
      expect((await admin.query('SELECT crm_opportunity_is_closed($1) AS c', [customer.opportunity])).rows[0].c).toBe(true);
      await admin.query('SAVEPOINT denied');
      await expect(admin.query('SELECT * FROM crm_opportunity_closures')).rejects.toMatchObject({ code: '42501' });
      await admin.query('ROLLBACK TO SAVEPOINT denied');
      await expect(admin.query(closeSql, closeArgs(customer, { version: 2 }))).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  test('handoff routing step b skips a closed opportunity and is unchanged without closures', async () => {
    const testSeller = await createSeller();
    const customer = await createCustomer();
    const older = await createLead(customer, crypto.randomUUID(), { createdAgo: '2 days' });
    const route = async (handoff) => (await admin.query(
      'SELECT * FROM crm_route_handoff($1,$2)', [handoff, testSeller.id],
    )).rows[0];

    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: customer.opportunity, crm_routing_seller_id: null,
    });
    await admin.query(`UPDATE handoffs SET estado='resolved', resolved_at=NOW() WHERE conversation_id=$1`, [customer.conversation]);
    await close(customer);
    const olderOpportunity = (await admin.query('SELECT crm_opportunity_id FROM leads WHERE id=$1', [older])).rows[0].crm_opportunity_id;
    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: olderOpportunity, crm_routing_seller_id: null,
    });

    const lone = await createCustomer();
    await close(lone);
    expect(await route(await createHandoff(lone))).toEqual({
      crm_opportunity_id: null, crm_routing_seller_id: String(testSeller.id),
    });
  });

  test('contact routing uses an open link but not a closed one', async () => {
    const testSeller = await createSeller();
    const customer = await createCustomer({ withLead: false });
    await linkContact(customer.contact, customer.opportunity);
    const route = async (handoff) => (await admin.query(
      'SELECT * FROM crm_route_contact_handoff($1,$2)', [handoff, testSeller.id],
    )).rows[0];
    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: customer.opportunity, crm_routing_seller_id: null,
    });
    await admin.query(`UPDATE handoffs SET estado='resolved', resolved_at=NOW() WHERE conversation_id=$1`, [customer.conversation]);
    await linkContact(customer.contact, customer.opportunity, '2999-01-01T00:00:00Z');
    expect(await openLink(customer.contact)).toHaveLength(1);
    await close(customer);
    expect(await route(await createHandoff(customer))).toEqual({
      crm_opportunity_id: null, crm_routing_seller_id: String(testSeller.id),
    });
  });

  test('ClickUp 02 release of another lead of the customer never deadlocks with close', async () => {
    // 02 locks its lead and lease, then the 056 trigger updates the shared
    // conversation ownership row and the contact row. The writer pins the
    // interleaving by holding that conversation row first, as 02 would.
    const customer = await createCustomer();
    const crmLease = await createLease({ lead: customer.lead, via: 'crm' });
    const otherLead = await createLead(customer, null);
    await createLease({ lead: otherLead, via: 'clickup', due: '2999-01-01T00:00:00Z' });
    // Both leads resolve to the same conversation ownership row.
    await admin.query('UPDATE conversations SET lead_id=$2 WHERE id=$1', [customer.conversation, otherLead]);
    expect((await admin.query('SELECT crm_lead_conversation_id($1) AS a, crm_lead_conversation_id($2) AS b',
      [customer.lead, otherLead])).rows[0]).toEqual({ a: customer.conversation, b: customer.conversation });
    const task = (await admin.query('SELECT clickup_task_id FROM leads WHERE id=$1', [otherLead])).rows[0].clickup_task_id;
    const writer = await connected();
    const closer = await connected();
    try {
      await writer.query('BEGIN');
      await writer.query(
        'SELECT 1 FROM crm_conversation_ownership WHERE conversation_id=$1 FOR NO KEY UPDATE', [customer.conversation],
      );
      const closing = close(customer, {}, closer).then((row) => row, (error) => error);
      await pause(300);
      const released = await writer.query(releaseClickupSql, [task, 'complete', `hist-${crypto.randomUUID()}`, new Date().toISOString()])
        .then((result) => result.rows[0].outcome, (error) => error);
      await writer.query(typeof released === 'string' ? 'COMMIT' : 'ROLLBACK');
      expect(released).toBe('released');
      expect(await closing).toMatchObject({ classification: 'applied' });
      expect((await leaseOf(crmLease.id)).released_at).not.toBeNull();
      // The 056 trigger swallows its own errors: a deadlock victim there keeps
      // the release but silently loses the contact counter. Both must have it.
      const { rows: changes } = await admin.query(
        `SELECT contact_id, contact_version FROM crm_ownership_changes
         WHERE conversation_id=$1 AND change_kind='released' ORDER BY id`, [customer.conversation],
      );
      expect(changes).toHaveLength(2);
      expect(changes.every((row) => row.contact_id === String(customer.contact) && row.contact_version !== null)).toBe(true);
    } finally {
      await writer.end();
      await closer.end();
    }
  });

  test('04 late human reply reacquire never deadlocks with close and is then released', async () => {
    const customer = await createCustomer();
    const old = await createLease({ lead: customer.lead, via: 'clickup' });
    await admin.query(
      `UPDATE lead_chat_ownerships SET released_at=NOW(), release_reason='manual' WHERE id=$1`, [old.id],
    );
    const message = (await admin.query(
      `INSERT INTO messages (conversation_id, lead_id, direction, sender_type, message_type, text_body)
       VALUES ($1,$2,'outgoing','human','text','hola') RETURNING id`, [customer.conversation, customer.lead],
    )).rows[0].id;
    const writer = await connected();
    const closer = await connected();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`chat-authority:${customer.source}:${customer.phone}`]);
      const closing = close(customer, {}, closer).then((row) => row, (error) => error);
      await pause(300);
      const replied = await writer.query(humanReplySql, [customer.lead, message, new Date().toISOString(), '', '', 'in progress', ''])
        .then((result) => result.rows[0], (error) => error);
      await writer.query(replied instanceof Error ? 'ROLLBACK' : 'COMMIT');
      expect(replied).toMatchObject({ outcome: 'late_reply_reacquired' });
      expect(await closing).toMatchObject({ classification: 'applied' });
      const { rows: live } = await admin.query(
        'SELECT * FROM lead_chat_ownerships WHERE lead_id=$1 AND id<>$2', [customer.lead, old.id],
      );
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({ release_reason: 'manual', released_via: 'crm' });
    } finally {
      await writer.end();
      await closer.end();
    }
  });

  test('052 handoff.resolved release and close serialize in both orders without deadlock', async () => {
    const seller = await createSeller();
    for (const first of ['resolve', 'close']) {
      const customer = await createCustomer();
      await admin.query('UPDATE conversations SET conversation_status_id=$2 WHERE id=$1',
        [customer.conversation, statusIds.escalation_required]);
      const lease = await createLease({ lead: customer.lead, via: 'crm', owner: seller.id });
      const handoff = await createHandoff(customer, { opportunity: customer.opportunity });
      const resolveArgs = [`crm-closed-resolve-${crypto.randomUUID()}`, digest(crypto.randomUUID()), 'handoff.resolved',
        handoff, seller.crmUserId];
      const holder = await connected();
      const other = await connected();
      try {
        await holder.query('BEGIN');
        let pending;
        if (first === 'resolve') {
          await holder.query('SELECT * FROM crm_inbound_apply_handoff_event($1,$2,$3,$4,$5)', resolveArgs);
          pending = close(customer, {}, other).then((row) => row, (error) => error);
        } else {
          await close(customer, {}, holder);
          pending = other.query('SELECT * FROM crm_inbound_apply_handoff_event($1,$2,$3,$4,$5)', resolveArgs)
            .then((result) => result.rows[0], (error) => error);
        }
        await pause(300);
        await holder.query('COMMIT');
        const result = await pending;
        expect(result).not.toBeInstanceOf(Error);
        if (first === 'resolve') expect(result).toMatchObject({ classification: 'applied' });
        else expect(result).toMatchObject({ http_status: 200 });
        const after = await leaseOf(lease.id);
        expect(after).toMatchObject({ release_reason: 'manual', released_via: 'crm' });
        expect((await admin.query(
          `SELECT COUNT(*)::int AS n FROM crm_ownership_changes
           WHERE ownership_id=$1 AND change_kind='released' AND contact_version IS NOT NULL`, [lease.id],
        )).rows[0].n).toBe(1);
      } finally {
        await holder.end();
        await other.end();
      }
    }
  });

  // B1 (L51): real ClickUp 01/02 on the opportunity's own lead lock the lease
  // and then update the lead. Pinned by holding chat-authority so the wrapper
  // is queued behind it when 01/02 start.
  for (const [writerName, wrapperName] of [['01', 'close'], ['02', 'close'], ['01', 'quote_sent'], ['02', 'quote_sent']]) {
    test(`real ClickUp ${writerName} on the same lead never deadlocks with ${wrapperName}`, async () => {
      const customer = await createCustomer();
      const lease = await createLease({ lead: customer.lead, via: 'clickup', due: '2999-01-01T00:00:00Z' });
      const task = (await admin.query('SELECT clickup_task_id FROM leads WHERE id=$1', [customer.lead])).rows[0].clickup_task_id;
      const holder = await connected();
      const wrapper = await connected();
      const writer = await connected();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`chat-authority:${customer.source}:${customer.phone}`]);
        const applied = (wrapperName === 'close'
          ? close(customer, {}, wrapper)
          : wrapper.query(
            'SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,$3,$4,$5,$6,NULL,1,$7)',
            [`crm-closed-b1-${crypto.randomUUID()}`, digest(crypto.randomUUID()), 'devx', customer.contactRef,
              customer.opportunity, crypto.randomUUID(), OCCURRED_AT],
          ).then((result) => result.rows[0])).then((row) => row, (error) => error);
        await pause(200);
        const history = [task, 'in progress', `hist-${crypto.randomUUID()}`, new Date().toISOString()];
        const written = (writerName === '01'
          ? writer.query(acquireClickupSql, [...history.slice(0, 2), history[2], history[3], 'in progress', ''])
          : writer.query(releaseClickupSql, [task, 'complete', history[2], history[3]]))
          .then((result) => result.rows[0].outcome, (error) => error);
        await pause(300);
        await holder.query('COMMIT');
        expect(await written).toBe(writerName === '01' ? 'acquired' : 'released');
        expect(await applied).toMatchObject({ classification: 'applied' });
        expect(lease.id).toBeDefined();
      } finally {
        await holder.end();
        await wrapper.end();
        await writer.end();
      }
    });
  }

  test('B2: a missing conversation ownership row never costs a ClickUp 02 change its contact counter', async () => {
    const customer = await createCustomer();
    await createLease({ lead: customer.lead, via: 'crm' });
    const otherLead = await createLead(customer, null);
    await admin.query('UPDATE conversations SET lead_id=$2 WHERE id=$1', [customer.conversation, otherLead]);
    await createLease({ lead: otherLead, via: 'clickup', due: '2999-01-01T00:00:00Z' });
    const task = (await admin.query('SELECT clickup_task_id FROM leads WHERE id=$1', [otherLead])).rows[0].clickup_task_id;
    // Precondition: the conversation has no ownership row yet (and so no
    // change history the restarted per-conversation version would collide with).
    await admin.query('DELETE FROM crm_ownership_changes WHERE conversation_id=$1', [customer.conversation]);
    await admin.query('DELETE FROM crm_conversation_ownership WHERE conversation_id=$1', [customer.conversation]);
    const holder = await connected();
    const closer = await connected();
    const writer = await connected();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM crm_contacts WHERE id=$1 FOR NO KEY UPDATE', [customer.contact]);
      const closing = close(customer, {}, closer).then((row) => row, (error) => error);
      await pause(300);
      const released = writer.query(releaseClickupSql, [task, 'complete', `hist-${crypto.randomUUID()}`, new Date().toISOString()])
        .then((result) => result.rows[0].outcome, (error) => error);
      await pause(300);
      await holder.query('COMMIT');
      expect(await closing).toMatchObject({ classification: 'applied' });
      expect(await released).toBe('released');
      const { rows: changes } = await admin.query(
        `SELECT contact_id, contact_version FROM crm_ownership_changes WHERE conversation_id=$1 AND change_kind='released'`,
        [customer.conversation],
      );
      expect(changes).toHaveLength(2);
      expect(changes).toEqual(changes.map(() => ({ contact_id: String(customer.contact), contact_version: expect.any(String) })));
    } finally {
      await holder.end();
      await closer.end();
      await writer.end();
    }
  });

  test('down refuses while closures exist and restores the prior functions when empty', async () => {
    const down = fs.readFileSync('infra/postgres/rollback/068_crm_opportunity_closed.down.sql', 'utf8')
      .replace(/^\s*(BEGIN|COMMIT);\s*$/gim, '');
    const customer = await createCustomer();
    await close(customer);
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT guarded');
      await expect(admin.query(down)).rejects.toMatchObject({ code: 'P0001' });
      await admin.query('ROLLBACK TO SAVEPOINT guarded');
      await admin.query('DELETE FROM crm_opportunity_closures');
      await admin.query(down);
      const { rows: [state] } = await admin.query(
        `SELECT to_regclass('public.crm_opportunity_closures') IS NULL AS table_gone,
                to_regprocedure('crm_opportunity_is_closed(uuid)') IS NULL AS helper_gone,
                to_regprocedure($1) IS NULL AS wrapper_gone,
                pg_get_functiondef('crm_contact_open_link(bigint)'::regprocedure) AS link,
                pg_get_functiondef('crm_route_handoff(bigint,bigint)'::regprocedure) AS route`, [signature],
      );
      expect(state).toMatchObject({ table_gone: true, helper_gone: true, wrapper_gone: true });
      expect(state.link).not.toContain('crm_opportunity_is_closed');
      expect(state.route).not.toContain('crm_opportunity_is_closed');
      expect(state.route).toContain('b. The customer');
      const quoteSent = (await admin.query(
        `SELECT pg_get_functiondef('crm_opportunity_lifecycle_apply_quote_sent(text,text,text,text,uuid,uuid,uuid,bigint,timestamp with time zone)'::regprocedure) AS source`,
      )).rows[0].source;
      expect(quoteSent).toContain('ORDER BY ct.id');
      expect(quoteSent).not.toContain('v_leases');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
