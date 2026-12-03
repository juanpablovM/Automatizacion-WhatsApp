// CRM 1.2c revised T2 (S2-S5): private quote_sent state and atomic wrapper.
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
const eventId = (label) => `crm-quote-sent-${label}-${crypto.randomUUID()}`;
const signature = 'crm_opportunity_lifecycle_apply_quote_sent(text,text,text,text,uuid,uuid,uuid,bigint,timestamp with time zone)';
const callQuote = async (client, input) => (await client.query(
  `SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent(
     $1,$2,$3,$4,$5,$6,$7,$8,$9
   )`,
  [input.id, digest(input.body), input.prefix || 'devx', input.contactRef,
    input.opportunity, input.quote, input.seller ?? null, input.version, input.occurredAt],
)).rows[0];
const finalize = async (client, input) => (await client.query(
  `SELECT * FROM crm_opportunity_lifecycle_finalize(
     $1,$2,$3,$4,$5,$6,$7
   )`,
  [input.id, digest(input.body), input.type || 'opportunity.closed', input.contactRef,
    input.opportunity, input.version, input.quote || null],
)).rows[0];
const connected = async () => {
  const client = new pg.Client(connection);
  await client.connect();
  return client;
};

describeIntegration('CRM opportunity quote_sent state (migration 066)', () => {
  const admin = new pg.Client(connection);
  let leadStatusId;
  let conversationStatusId;
  beforeAll(async () => {
    await admin.connect();
    leadStatusId = (await admin.query(
      `INSERT INTO lead_statuses (code,label,sort_order) VALUES ('quote_test','Quote test',999)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
    conversationStatusId = (await admin.query(
      `INSERT INTO conversation_statuses (code,label,sort_order) VALUES ('quote_test','Quote test',999)
       ON CONFLICT (code) DO UPDATE SET label=EXCLUDED.label RETURNING id`,
    )).rows[0].id;
  });
  afterAll(async () => { await admin.end(); });

  const createSource = async () => (await admin.query(
    `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
     VALUES ('quote-test', $1, $2, $2) RETURNING id`,
    [`56${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `quote-${crypto.randomUUID()}`],
  )).rows[0].id;
  const createContact = async (source, phone) => (await admin.query(
    `INSERT INTO crm_contacts (source_number_id, phone_number)
     VALUES ($1,$2) ON CONFLICT (source_number_id, phone_number)
     DO UPDATE SET phone_number = EXCLUDED.phone_number RETURNING id`, [source, phone],
  )).rows[0].id;
  const createLeadIdentity = async (opportunity, { source = null, phone = null } = {}) => {
    const actualSource = source || await createSource();
    const actualPhone = phone || `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const lead = (await admin.query(
      `INSERT INTO leads (source_number_id, phone_number, lead_status_id, crm_opportunity_id)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [actualSource, actualPhone, leadStatusId, opportunity],
    )).rows[0].id;
    const contact = await createContact(actualSource, actualPhone);
    return { source: actualSource, phone: actualPhone, lead, contact, contactRef: `wa-devx-contact-${contact}` };
  };
  const quoteRows = (opportunity) => admin.query(
    'SELECT * FROM crm_opportunity_current_quotes WHERE crm_opportunity_id = $1', [opportunity],
  ).then((result) => result.rows);
  const lifecycleState = async (...values) => {
    const [client, opportunity, ids] = values.length === 3 ? values : [admin, ...values];
    return (await client.query(
    `SELECT
       COALESCE((SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id=$1),-1) AS consumed,
       (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_versions WHERE crm_opportunity_id=$1) AS versions,
       (SELECT COUNT(*)::int FROM crm_opportunity_lifecycle_blocks WHERE crm_opportunity_id=$1) AS blocks,
       (SELECT COUNT(*)::int FROM crm_inbound_events WHERE event_id=ANY($2::text[])) AS receipts,
       (SELECT COUNT(*)::int FROM crm_opportunity_current_quotes WHERE crm_opportunity_id=$1) AS quotes`,
    [opportunity, ids],
  )).rows[0];
  };

  test('private typed interface preserves the 061→authority→lease→conversation ownership→lead lock order (068)', async () => {
    const { rows: [fn] } = await admin.query(
      `SELECT pg_get_functiondef($1::regprocedure) AS source,
              has_function_privilege('public', $1, 'EXECUTE') AS public_execute`, [signature],
    );
    expect(fn.public_execute).toBe(false);
    expect(fn.source.indexOf('crm_opportunity_lifecycle_classify')).toBeLessThan(fn.source.indexOf('FOR NO KEY UPDATE'));
    expect(fn.source.indexOf("'chat-authority:'")).toBeLessThan(fn.source.indexOf('ORDER BY o.id'));
    expect(fn.source.indexOf('ORDER BY o.id')).toBeLessThan(fn.source.indexOf('ORDER BY cco.conversation_id'));
    expect(fn.source.indexOf('ORDER BY cco.conversation_id')).toBeLessThan(fn.source.indexOf('ORDER BY l.id'));
    expect(fn.source).not.toContain('ORDER BY ct.id');
    expect(fn.source).toContain('crm_opportunity_lifecycle_hold_gap');
    expect(fn.source).toContain('crm_opportunity_lifecycle_finish_gap');
    expect(fn.source).toContain('crm_opportunity_lifecycle_finalize');
    expect(fn.source).not.toMatch(/UPDATE\s+(leads|handoffs|lead_chat_ownerships)/i);
    expect((await admin.query(
      `SELECT has_table_privilege('public','crm_opportunity_current_quotes','SELECT') AS sel,
              has_table_privilege('public','crm_opportunity_current_quotes','INSERT') AS ins`,
    )).rows[0]).toEqual({ sel: false, ins: false });
  });

  test('exact bot lead attribution applies quote state without changing lead, handoff, or lease data', async () => {
    const opportunity = crypto.randomUUID();
    const quote = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const beforeLead = (await admin.query('SELECT * FROM leads WHERE id=$1', [identity.lead])).rows[0];
    const beforeCounts = (await admin.query(
      'SELECT (SELECT COUNT(*)::int FROM handoffs) AS handoffs, (SELECT COUNT(*)::int FROM lead_chat_ownerships) AS leases',
    )).rows[0];
    const input = {
      id: eventId('lead'), body: '{"quote":"lead"}', contactRef: identity.contactRef,
      opportunity, quote, seller: null, version: 1, occurredAt: '2026-12-01T14:00:00.123Z',
    };
    expect(await callQuote(admin, input)).toMatchObject({ classification: 'applied', apply_effects: true });
    const [stored] = await quoteRows(opportunity);
    expect(stored).toMatchObject({
      crm_opportunity_id: opportunity, contact_id: String(identity.contact), contact_ref: identity.contactRef,
      id_prefix: 'devx', crm_quote_id: quote, crm_seller_id: null,
      opportunity_version: '1', event_id: input.id, body_sha256: digest(input.body),
    });
    expect(stored.occurred_at.toISOString()).toBe('2026-12-01T14:00:00.123Z');
    expect((await admin.query('SELECT * FROM leads WHERE id=$1', [identity.lead])).rows[0]).toEqual(beforeLead);
    expect((await admin.query(
      'SELECT (SELECT COUNT(*)::int FROM handoffs) AS handoffs, (SELECT COUNT(*)::int FROM lead_chat_ownerships) AS leases',
    )).rows[0]).toEqual(beforeCounts);
    expect(await callQuote(admin, { ...input, prefix: 'prodx' })).toMatchObject({
      classification: 'terminal_replay', replayed: true, apply_effects: false,
    });
  });

  // Shapes of the existing writers (056 trigger): a chat take/release holds
  // chat-authority and then updates the contact row; a ClickUp take/release
  // (lead-chat-ownership 01/02) updates the lead row and then the contact row.
  const raceWithLegacyWriter = async (firstLock) => {
    const opportunity = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const input = {
      id: eventId('race'), body: '{"quote":"race"}', contactRef: identity.contactRef,
      opportunity, quote: crypto.randomUUID(), seller: null, version: 1, occurredAt: '2026-12-01T14:00:00Z',
    };
    const writer = await connected();
    const wrapper = await connected();
    try {
      await writer.query('BEGIN');
      await firstLock(writer, identity);
      const quoted = callQuote(wrapper, input).then((row) => row, (error) => error);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      const touched = writer.query(
        'UPDATE crm_contacts SET updated_at = NOW() WHERE id = $1', [identity.contact],
      ).then(() => 'updated', (error) => error);
      const writerResult = await touched;
      await writer.query(writerResult === 'updated' ? 'COMMIT' : 'ROLLBACK');
      const quoteResult = await quoted;
      expect(writerResult).toBe('updated');
      expect(quoteResult).toMatchObject({ classification: 'applied', apply_effects: true });
    } finally {
      await writer.end();
      await wrapper.end();
    }
  };

  test('a chat-authority holder that then updates the contact row never deadlocks with quote_sent', async () => {
    await raceWithLegacyWriter((client, identity) => client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`chat-authority:${identity.source}:${identity.phone}`],
    ));
  });

  test('a lead-row writer that then updates the contact row never deadlocks with quote_sent', async () => {
    await raceWithLegacyWriter((client, identity) => client.query(
      'UPDATE leads SET updated_at = NOW() WHERE id = $1', [identity.lead],
    ));
  });

  // 065 opportunity-lock serialization with the dispatcher and the 058 link,
  // in both orders (T2 re-audit probes P1-P4).
  const completeSql = fs.readFileSync('db/queries/n8n/crm-events-dispatcher/04_complete_crm_event.sql', 'utf8');
  const sellerUuid = crypto.randomUUID();
  const claimedEvent = async (lead) => {
    const token = crypto.randomUUID();
    const { id } = (await admin.query(
      `INSERT INTO crm_events (event_id, event_type, conversation_id, lead_id, revision, body, status,
                               claim_token, locked_at, id_prefix)
       VALUES ($1,'lead.qualified',$2,$3,1,'{"quote":"probe"}','processing',$4,NOW(),'test') RETURNING id`,
      [`wa-test-lead-${lead}-r1-${crypto.randomUUID()}`, `wa-test-conv-${lead}`, lead, token],
    )).rows[0];
    return { id: String(id), token };
  };
  const dispatch = (client, claimed, opportunity) => client.query(completeSql, [
    claimed.id, claimed.token, 'delivered', '200', '', '{}', crypto.randomUUID(), opportunity, '',
  ]).then((result) => result.rows[0]);
  const linkContact = async (client, identity, opportunity) => {
    await admin.query(
      `INSERT INTO sellers (name, is_active, sort_order, crm_user_id)
       VALUES ('Quote probe seller', TRUE, 100000 + (random() * 800000)::int, $1)
       ON CONFLICT DO NOTHING`, [sellerUuid],
    );
    return (await client.query(
      `SELECT * FROM crm_inbound_apply_contact_event(
         $1,$2,'contact.opportunity_linked',$3,NULL,NULL,$4,$5,'devx',$6,NULL)`,
      [eventId('link'), digest(crypto.randomUUID()), opportunity, identity.contactRef, identity.contact, sellerUuid],
    )).rows[0];
  };
  const quoteInput = (identity, opportunity) => ({
    id: eventId('probe'), body: `{"quote":"${crypto.randomUUID()}"}`, contactRef: identity.contactRef,
    opportunity, quote: crypto.randomUUID(), seller: null, version: 1, occurredAt: '2026-12-01T14:00:00Z',
  });
  const holdThen = async (first, second) => {
    const sessionA = await connected();
    const sessionB = await connected();
    try {
      await sessionA.query('BEGIN');
      const firstResult = await first(sessionA);
      const pending = second(sessionB);
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      await sessionA.query('COMMIT');
      return [firstResult, await pending];
    } finally {
      await sessionA.end();
      await sessionB.end();
    }
  };

  test('P1: a dispatcher claim of another contact waits for quote_sent, then parks', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createLeadIdentity(opportunity);
    const other = await createLeadIdentity(null);
    const claimed = await claimedEvent(other.lead);
    const [quoted, dispatched] = await holdThen(
      (client) => callQuote(client, quoteInput(owner, opportunity)),
      (client) => dispatch(client, claimed, opportunity),
    );
    expect(quoted).toMatchObject({ classification: 'applied' });
    expect(dispatched).toMatchObject({ status: 'parked', lead_updated: false });
    expect((await admin.query('SELECT crm_opportunity_id FROM leads WHERE id=$1', [other.lead])).rows[0].crm_opportunity_id)
      .toBeNull();
  });

  test('P2: quote_sent waits for an uncommitted dispatcher claim of another contact, then conflicts', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createLeadIdentity(null);
    const other = await createLeadIdentity(null);
    const claimed = await claimedEvent(other.lead);
    const [dispatched, quoted] = await holdThen(
      (client) => dispatch(client, claimed, opportunity),
      (client) => callQuote(client, quoteInput(owner, opportunity)),
    );
    expect(dispatched).toMatchObject({ status: 'delivered', lead_updated: true });
    expect(quoted).toMatchObject({ classification: 'identity_conflict', http_status: 409, apply_effects: false });
    expect(await quoteRows(opportunity)).toHaveLength(0);
  });

  test('P3: quote_sent waits for an uncommitted link of another contact, then conflicts', async () => {
    const opportunity = crypto.randomUUID();
    const linked = await createLeadIdentity(null);
    const other = await createLeadIdentity(null);
    const [link, quoted] = await holdThen(
      (client) => linkContact(client, linked, opportunity),
      (client) => callQuote(client, quoteInput(other, opportunity)),
    );
    expect(link).toMatchObject({ http_status: 200 });
    expect(quoted).toMatchObject({ classification: 'identity_conflict', apply_effects: false });
    expect(await quoteRows(opportunity)).toHaveLength(0);
  });

  test('P4: a link of another contact waits for quote_sent, then conflicts', async () => {
    const opportunity = crypto.randomUUID();
    const owner = await createLeadIdentity(opportunity);
    const other = await createLeadIdentity(null);
    const [quoted, link] = await holdThen(
      (client) => callQuote(client, quoteInput(owner, opportunity)),
      (client) => linkContact(client, other, opportunity),
    );
    expect(quoted).toMatchObject({ classification: 'applied' });
    expect(link).toMatchObject({ http_status: 409, response: { error: 'identity_conflict' } });
  });

  test('exact active CRM-only link applies and stores nullable seller evidence without seller lookup', async () => {
    const source = await createSource();
    const phone = `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const contact = await createContact(source, phone);
    const opportunity = crypto.randomUUID();
    const quote = crypto.randomUUID();
    const seller = crypto.randomUUID();
    await admin.query(
      `UPDATE crm_contacts SET crm_opportunity_id=$2, crm_opportunity_linked_at='2026-11-30T10:00:00Z'
       WHERE id=$1`, [contact, opportunity],
    );
    const input = {
      id: eventId('crm-only'), body: '{"quote":"crm-only"}', contactRef: `wa-devx-contact-${contact}`,
      opportunity, quote, seller, version: 1, occurredAt: '2026-12-02T15:01:02Z',
    };
    expect(await callQuote(admin, input)).toMatchObject({ classification: 'applied', apply_effects: true });
    expect((await quoteRows(opportunity))[0]).toMatchObject({
      contact_id: String(contact), crm_quote_id: quote, crm_seller_id: seller,
    });
  });

  test('unknown, wrong-prefix, cross-contact, and historical-only identities fail with no lifecycle writes', async () => {
    const cases = [];
    const unknownOpportunity = crypto.randomUUID();
    cases.push({
      input: { id: eventId('unknown'), body: '{}', contactRef: 'wa-devx-contact-999999999', opportunity: unknownOpportunity,
        quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-01T00:00:00Z' },
      opportunity: unknownOpportunity,
    });

    const wrongOpportunity = crypto.randomUUID();
    const wrongIdentity = await createLeadIdentity(wrongOpportunity);
    cases.push({
      input: { id: eventId('prefix'), body: '{}', prefix: 'prodx', contactRef: wrongIdentity.contactRef,
        opportunity: wrongOpportunity, quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-01T00:00:00Z' },
      opportunity: wrongOpportunity,
    });

    const crossOpportunity = crypto.randomUUID();
    const owner = await createLeadIdentity(crossOpportunity);
    const otherSource = await createSource();
    const otherPhone = owner.phone;
    const otherContact = await createContact(otherSource, otherPhone);
    cases.push({
      input: { id: eventId('cross'), body: '{}', contactRef: `wa-devx-contact-${otherContact}`,
        opportunity: crossOpportunity, quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-01T00:00:00Z' },
      opportunity: crossOpportunity,
    });

    const historicalOpportunity = crypto.randomUUID();
    const historicalSource = await createSource();
    const historicalPhone = `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const historicalContact = await createContact(historicalSource, historicalPhone);
    await admin.query(
      `UPDATE crm_contacts SET crm_opportunity_id=$2, crm_opportunity_linked_at='2026-11-01T00:00:00Z' WHERE id=$1`,
      [historicalContact, historicalOpportunity],
    );
    const conversation = (await admin.query(
      `INSERT INTO conversations (source_number_id, phone_number, conversation_status_id)
       VALUES ($1,$2,$3) RETURNING id`, [historicalSource, historicalPhone, conversationStatusId],
    )).rows[0].id;
    await admin.query(
      `INSERT INTO handoffs
         (idempotency_key, conversation_id, source_number_id, phone_number, motivo, area, area_label,
          prioridad, responsable, estado, crm_opportunity_id, resolved_at)
       VALUES ($1,$2,$3,$4,'quote-test','sales','Sales','media','test','resolved',$5,'2026-12-01T00:00:00Z')`,
      [`quote-historical-${crypto.randomUUID()}`, conversation, historicalSource, historicalPhone, historicalOpportunity],
    );
    cases.push({
      input: { id: eventId('historical'), body: '{}', contactRef: `wa-devx-contact-${historicalContact}`,
        opportunity: historicalOpportunity, quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-01T00:00:00Z' },
      opportunity: historicalOpportunity,
    });

    for (const item of cases) {
      expect(await callQuote(admin, item.input)).toMatchObject({ apply_effects: false });
      expect(await lifecycleState(item.opportunity, [item.input.id])).toEqual({
        consumed: '-1', versions: 0, blocks: 0, receipts: 0, quotes: 0,
      });
    }
    expect(owner.contact).toBeDefined();
  });

  test('valid initial gap stays nonfinal and same-byte ready retry applies through 063', async () => {
    const opportunity = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const quote = crypto.randomUUID();
    const input = {
      id: eventId('gap-v2'), body: '{"version":2}', contactRef: identity.contactRef,
      opportunity, quote, version: 2, occurredAt: '2026-12-03T12:00:00Z',
    };
    expect(await callQuote(admin, input)).toMatchObject({
      classification: 'opportunity_version_gap', http_status: 503, apply_effects: false,
    });
    expect(await lifecycleState(opportunity, [input.id])).toEqual({
      consumed: '-1', versions: 0, blocks: 1, receipts: 0, quotes: 0,
    });
    await finalize(admin, {
      id: eventId('gap-v1'), body: '{"version":1}', contactRef: identity.contactRef,
      opportunity, version: 1,
    });
    const applied = await callQuote(admin, input);
    expect(applied).toMatchObject({ classification: 'applied', apply_effects: true });
    expect(await callQuote(admin, input)).toEqual({
      classification: 'terminal_replay', http_status: 200,
      response: applied.response, replayed: true, apply_effects: false,
    });
    expect(await callQuote(admin, { ...input, body: '{"version":2,"changed":true}' })).toMatchObject({
      classification: 'event_conflict', http_status: 409, apply_effects: false,
    });
  });

  test('historical duplicate quote consumes its version while preserving the current anchor exactly', async () => {
    const opportunity = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const quoteA = crypto.randomUUID();
    const quoteB = crypto.randomUUID();
    const sellerA = crypto.randomUUID();
    const events = [
      { id: eventId('a1'), body: '{"quote":"A1"}', contactRef: identity.contactRef, opportunity, quote: quoteA,
        seller: sellerA, version: 1, occurredAt: '2026-12-01T01:02:03Z' },
      { id: eventId('b2'), body: '{"quote":"B2"}', contactRef: identity.contactRef, opportunity, quote: quoteB,
        seller: null, version: 2, occurredAt: '2026-12-02T01:02:03Z' },
      { id: eventId('a3'), body: '{"quote":"A3"}', contactRef: identity.contactRef, opportunity, quote: quoteA,
        seller: crypto.randomUUID(), version: 3, occurredAt: '2026-12-03T01:02:03Z' },
    ];
    await callQuote(admin, events[0]);
    await callQuote(admin, events[1]);
    const anchor = (await quoteRows(opportunity))[0];
    expect(await callQuote(admin, events[2])).toMatchObject({
      classification: 'ignored_stale', http_status: 200, apply_effects: false,
    });
    expect((await quoteRows(opportunity))[0]).toEqual(anchor);
    expect(await lifecycleState(opportunity, events.map((event) => event.id))).toEqual({
      consumed: '3', versions: 3, blocks: 0, receipts: 3, quotes: 1,
    });
  });

  test('caller rollback removes quote state, cursor, ledger, and terminal receipt together', async () => {
    const opportunity = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const input = {
      id: eventId('rollback'), body: '{"rollback":true}', contactRef: identity.contactRef,
      opportunity, quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-04T00:00:00Z',
    };
    const caller = await connected();
    try {
      await caller.query('BEGIN');
      expect(await callQuote(caller, input)).toMatchObject({ classification: 'applied', apply_effects: true });
      expect(await lifecycleState(caller, opportunity, [input.id])).toEqual({
        consumed: '1', versions: 1, blocks: 0, receipts: 1, quotes: 1,
      });
      await caller.query('ROLLBACK');
    } finally {
      await caller.query('ROLLBACK').catch(() => {});
      await caller.end();
    }
    expect(await lifecycleState(admin, opportunity, [input.id])).toEqual({
      consumed: '-1', versions: 0, blocks: 0, receipts: 0, quotes: 0,
    });
  });

  test('real non-owner is denied and down fails closed before quote evidence loss', async () => {
    const role = `crm_quote_probe_${crypto.randomUUID().replaceAll('-', '')}`;
    const opportunity = crypto.randomUUID();
    const identity = await createLeadIdentity(opportunity);
    const input = {
      id: eventId('acl'), body: '{}', contactRef: identity.contactRef,
      opportunity, quote: crypto.randomUUID(), version: 1, occurredAt: '2026-12-05T00:00:00Z',
    };
    await admin.query('BEGIN');
    try {
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await admin.query('SAVEPOINT denied_call');
      await admin.query(`SET LOCAL ROLE ${role}`);
      await expect(callQuote(admin, input)).rejects.toMatchObject({ code: '42501' });
      await admin.query('ROLLBACK TO SAVEPOINT denied_call');
      await admin.query('SAVEPOINT denied_table');
      await admin.query(`SET LOCAL ROLE ${role}`);
      await expect(admin.query('SELECT * FROM crm_opportunity_current_quotes')).rejects.toMatchObject({ code: '42501' });
      await admin.query('ROLLBACK TO SAVEPOINT denied_table');
    } finally {
      await admin.query('ROLLBACK');
    }

    await callQuote(admin, input);
    const downSql = fs.readFileSync('infra/postgres/rollback/066_crm_opportunity_quote_sent.down.sql', 'utf8');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT guarded_down');
      await expect(admin.query(downSql)).rejects.toMatchObject({ code: 'P0001' });
      await admin.query('ROLLBACK TO SAVEPOINT guarded_down');
      expect((await admin.query('SELECT to_regprocedure($1) IS NOT NULL AS present', [signature])).rows[0].present).toBe(true);
      expect(await quoteRows(opportunity)).toHaveLength(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
