// CRM 1.2c (L55/L57): quote_sent on a closed opportunity linked only from the
// CRM (no leads) is accepted, so its version is consumed and later versions
// never wedge at 503 (migration 070).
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

describeIntegration('CRM quote_sent on a closed CRM-only opportunity (migration 070)', () => {
  const admin = new pg.Client(connection);
  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });

  const crmOnlyCustomer = async () => {
    const source = (await admin.query(
      `INSERT INTO whatsapp_numbers (display_name, phone_number, phone_number_id, instance_name)
       VALUES ('quote-closed-test', $1, $2, $2) RETURNING id`,
      [`59${String(Date.now())}${Math.floor(Math.random() * 1000)}`, `qc-${crypto.randomUUID()}`],
    )).rows[0].id;
    const phone = `569${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const opportunity = crypto.randomUUID();
    const contact = (await admin.query(
      `INSERT INTO crm_contacts (source_number_id, phone_number, crm_opportunity_id, crm_opportunity_linked_at)
       VALUES ($1,$2,$3,NOW()) RETURNING id`, [source, phone, opportunity],
    )).rows[0].id;
    return { opportunity, contact, contactRef: `wa-devx-contact-${contact}` };
  };
  const close = (customer, version) => admin.query(
    `SELECT * FROM crm_opportunity_lifecycle_apply_closed($1,$2,'devx',$3,$4,'lost',NULL,$5,NOW())`,
    [`crm-qc-close-${crypto.randomUUID()}`, digest(crypto.randomUUID()), customer.contactRef,
      customer.opportunity, version],
  ).then((result) => result.rows[0]);
  const quote = (customer, version) => admin.query(
    `SELECT * FROM crm_opportunity_lifecycle_apply_quote_sent($1,$2,'devx',$3,$4,$5,NULL,$6,NOW())`,
    [`crm-qc-quote-${crypto.randomUUID()}`, digest(crypto.randomUUID()), customer.contactRef,
      customer.opportunity, crypto.randomUUID(), version],
  ).then((result) => result.rows[0]);
  const consumed = async (opportunity) => (await admin.query(
    'SELECT consumed_version FROM crm_opportunity_lifecycle_cursors WHERE crm_opportunity_id=$1', [opportunity],
  )).rows[0]?.consumed_version;

  test('a closed CRM-only opportunity accepts quote_sent and consumes its version', async () => {
    const customer = await crmOnlyCustomer();
    expect(await close(customer, 1)).toMatchObject({ classification: 'applied' });
    expect(await quote(customer, 2)).toMatchObject({ classification: 'applied', http_status: 200 });
    expect(String(await consumed(customer.opportunity))).toBe('2');
    expect(await close(customer, 3)).toMatchObject({ classification: 'applied' });
  });

  test('another contact still cannot quote a CRM-only opportunity', async () => {
    const owner = await crmOnlyCustomer();
    const other = await crmOnlyCustomer();
    await close(owner, 1);
    const refused = await quote({ ...other, opportunity: owner.opportunity }, 2);
    expect(refused.apply_effects).toBe(false);
    expect(['contact_mismatch', 'identity_conflict']).toContain(refused.classification);
  });

  test('the down migration restores the 068 quote_sent wrapper', async () => {
    const down = fs.readFileSync('infra/postgres/rollback/070_crm_quote_sent_closed_contact.down.sql', 'utf8')
      .replace(/^\s*(BEGIN|COMMIT);\s*$/gim, '');
    await admin.query('BEGIN');
    try {
      await admin.query(down);
      const { rows: [fn] } = await admin.query(
        `SELECT pg_get_functiondef(
           'crm_opportunity_lifecycle_apply_quote_sent(text,text,text,text,uuid,uuid,uuid,bigint,timestamp with time zone)'::regprocedure
         ) AS source`,
      );
      expect(fn.source).not.toContain('crm_opportunity_is_closed');
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
