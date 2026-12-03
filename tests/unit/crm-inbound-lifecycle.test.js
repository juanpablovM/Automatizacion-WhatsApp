// =============================================================================
// CRM -> bot 1.2c (opportunity lifecycle): request validation of
// opportunity.quote_sent / closed / reopened and the read-only
// opportunity.reopen_check, the CRM_INBOUND_LIFECYCLE_ENABLED switch, and the
// workflow wiring of the new branch. The database side is covered by
// tests/integration/crm-inbound-opportunity-lifecycle.postgres.test.js.
// Feature document: odd/tasks/crm-1-2c-opportunity-lifecycle.md (T5, S2, S4, S6).
// =============================================================================
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';

const require = createRequire(import.meta.url);
const {
  readCrmLifecycleConfig,
  verifyCrmInboundRequest,
} = require('../fixtures/workflow-nodes/crm-inbound-events/crm-inbound-runtime.js');

const SECRET = 'crm-inbound-test-secret';
const ENV_13 = {
  CRM_INBOUND_ENABLED: 'true',
  CRM_INBOUND_HMAC_SECRET: SECRET,
  CRM_EVENTS_ID_PREFIX: 'dev',
  CRM_INBOUND_HANDOFFS_ENABLED: 'true',
  CRM_EVENTS_PROTOCOL_REVISION: '1.3',
};
const ENV = { ...ENV_13, CRM_INBOUND_LIFECYCLE_ENABLED: 'true' };
const NOW_MS = Date.UTC(2026, 11, 2, 15, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const CONTACT = 'wa-dev-contact-1';
const OPPORTUNITY = '10000000-0000-4000-8000-000000000001';
const SELLER = '20000000-0000-4000-8000-000000000001';
const QUOTE = '30000000-0000-4000-8000-000000000001';

// The S2 / S6 examples, with this deployment's prefix.
const quoteSent = (data = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  event_id: 'crm-demo-quote-1',
  type: 'opportunity.quote_sent',
  occurred_at: '2026-12-01T14:00:00Z',
  data: {
    contact_id: CONTACT, crm_opportunity_id: OPPORTUNITY, crm_seller_id: SELLER, crm_quote_id: QUOTE,
    opportunity_version: 1, ...data,
  },
});
const closed = (data = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  event_id: 'crm-demo-closed-2',
  type: 'opportunity.closed',
  occurred_at: '2026-12-02T15:00:00Z',
  data: {
    contact_id: CONTACT, crm_opportunity_id: OPPORTUNITY, crm_seller_id: SELLER, outcome: 'lost',
    opportunity_version: 2, ...data,
  },
});
const reopened = (data = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  event_id: 'crm-demo-reopened-3',
  type: 'opportunity.reopened',
  occurred_at: '2026-12-03T16:00:00Z',
  data: { contact_id: CONTACT, crm_opportunity_id: OPPORTUNITY, crm_seller_id: SELLER, opportunity_version: 3, ...data },
});
const reopenCheck = (data = {}, extra = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  type: 'opportunity.reopen_check',
  data: { contact_id: CONTACT, crm_opportunity_id: OPPORTUNITY, crm_seller_id: SELLER, ...data },
  ...extra,
});

const request = (body) => {
  const raw = Buffer.from(JSON.stringify(body), 'utf8');
  const signature = crypto.createHmac('sha256', SECRET)
    .update(Buffer.concat([Buffer.from(`${NOW_S}.`, 'ascii'), raw])).digest('hex');
  return { rawBody: raw, headers: { 'x-crm-timestamp': String(NOW_S), 'x-crm-signature': `v1=${signature}` } };
};
const sha = (body) => crypto.createHash('sha256').update(Buffer.from(JSON.stringify(body), 'utf8')).digest('hex');
const verify = (body, env = ENV) => verifyCrmInboundRequest({ ...request(body), env, now: NOW_MS, crypto });
const invalid = (detail) => ({
  action: 'respond', http_status: 400, response: { error: 'invalid_event', details: expect.arrayContaining([detail]) },
});
const action = (body, overrides) => ({
  action: 'apply_lifecycle',
  event_type: body.type,
  event_id: body.event_id ?? '',
  body_sha256: body.event_id ? sha(body) : '',
  id_prefix: 'dev',
  contact_ref: CONTACT,
  crm_opportunity_id: OPPORTUNITY,
  crm_seller_id: SELLER,
  crm_quote_id: '',
  outcome: '',
  opportunity_version: body.data.opportunity_version === undefined ? '' : String(body.data.opportunity_version),
  occurred_at: body.occurred_at ?? '',
  ...overrides,
});

describe('the lifecycle switch', () => {
  test('is on only with CRM_INBOUND_LIFECYCLE_ENABLED=true on top of the 1.3 switch', () => {
    expect(readCrmLifecycleConfig(ENV)).toEqual({ enabled: true, id_prefix: 'dev', errors: [] });
    expect(readCrmLifecycleConfig(ENV_13).enabled).toBe(false);
    expect(readCrmLifecycleConfig({ ...ENV, CRM_EVENTS_PROTOCOL_REVISION: '1.2' }).enabled).toBe(false);
  });

  test('off (the default), the four types answer exactly what they answered before', () => {
    for (const body of [quoteSent(), closed(), reopened()]) {
      expect(verify(body, ENV_13)).toEqual(invalid('envelope.type: unsupported'));
    }
    expect(verify(reopenCheck(), ENV_13)).toEqual(invalid('envelope.event_id: missing'));
  });

  test('on without a valid CRM_EVENTS_ID_PREFIX answers 503', () => {
    expect(verify(closed(), { ...ENV, CRM_EVENTS_ID_PREFIX: '' })).toEqual({
      action: 'respond', http_status: 503, response: { error: 'receiver_unavailable' },
    });
  });
});

describe('the S2 events and the S6 check', () => {
  test('opportunity.quote_sent goes to Apply CRM Lifecycle Event', () => {
    const body = quoteSent();
    expect(verify(body)).toEqual(action(body, { crm_quote_id: QUOTE }));
  });

  test('opportunity.closed carries its outcome; a null seller is allowed', () => {
    const body = closed({ crm_seller_id: null, outcome: 'won' });
    expect(verify(body)).toEqual(action(body, { crm_seller_id: '', outcome: 'won' }));
    expect(verify(quoteSent({ crm_seller_id: null }))).toMatchObject({ action: 'apply_lifecycle', crm_seller_id: '' });
  });

  test('opportunity.reopened needs a seller UUID', () => {
    const body = reopened();
    expect(verify(body)).toEqual(action(body));
    expect(verify(reopened({ crm_seller_id: null }))).toEqual(invalid('data.crm_seller_id'));
  });

  test('opportunity.reopen_check has no event_id, version or occurred_at, and no receipt hash', () => {
    const body = reopenCheck();
    expect(verify(body)).toEqual(action(body));
    expect(verify(reopenCheck({}, { event_id: 'crm-1' }))).toEqual(invalid('envelope.event_id: unknown'));
    expect(verify(reopenCheck({ opportunity_version: 1 }))).toEqual(invalid('data.opportunity_version: unknown'));
    expect(verify(reopenCheck({ crm_seller_id: null }))).toEqual(invalid('data.crm_seller_id'));
  });

  test('every data key is required and unknown keys are rejected', () => {
    const { crm_seller_id: _seller, ...withoutSeller } = closed().data;
    expect(verify({ ...closed(), data: withoutSeller })).toEqual(invalid('data.crm_seller_id: missing'));
    expect(verify(quoteSent({ extra: 1 }))).toEqual(invalid('data.extra: unknown'));
    expect(verify(closed({ outcome: 'cancelled' }))).toEqual(invalid('data.outcome'));
    expect(verify(quoteSent({ crm_quote_id: 'Q-1' }))).toEqual(invalid('data.crm_quote_id'));
    expect(verify(quoteSent({ opportunity_version: 0 }))).toEqual(invalid('data.opportunity_version'));
    expect(verify(reopened({ contact_id: 'contact-1' }))).toEqual(invalid('data.contact_id'));
    expect(verify(closed({ crm_opportunity_id: 'OP-1' }))).toEqual(invalid('data.crm_opportunity_id'));
  });

  test('a contact_id with another prefix is well formed: the database answers', () => {
    expect(verify(closed({ contact_id: 'wa-prod-contact-1' })))
      .toMatchObject({ action: 'apply_lifecycle', contact_ref: 'wa-prod-contact-1' });
  });

  test('is a 1.3 type only: under protocol_revision 1.2 it answers 400', () => {
    expect(verify({ ...closed(), protocol_revision: '1.2' })).toMatchObject({ http_status: 400 });
  });

  test('a bad signature answers 401 before any field is read', () => {
    const { rawBody } = request(closed());
    expect(verifyCrmInboundRequest({
      rawBody, headers: { 'x-crm-timestamp': String(NOW_S), 'x-crm-signature': `v1=${'0'.repeat(64)}` },
      env: ENV, now: NOW_MS, crypto,
    })).toEqual({ action: 'respond', http_status: 401, response: { error: 'unauthorized' } });
  });
});

describe('workflow wiring', () => {
  const workflow = JSON.parse(fs.readFileSync('n8n/workflows/crm-inbound-events.json', 'utf8'));
  const node = (name) => workflow.nodes.find((entry) => entry.name === name);
  const next = (name, output) => (workflow.connections[name]?.main?.[output] ?? []).map((entry) => entry.node);

  test('the lifecycle branch closes the router chain and answers through Build CRM Event Response', () => {
    expect(next('Is Handoff Event', 1)).toEqual(['Is Lifecycle Event']);
    expect(next('Is Lifecycle Event', 0)).toEqual(['Apply CRM Lifecycle Event']);
    expect(next('Is Lifecycle Event', 1)).toEqual(['Build CRM Event Response']);
    expect(next('Apply CRM Lifecycle Event', 0)).toEqual(['Build CRM Event Response']);
    expect(node('Is Lifecycle Event').parameters.conditions.conditions[0].leftValue)
      .toBe("={{ $json.action === 'apply_lifecycle' }}");
  });

  test('the database node runs the fixture query, continues on error and passes every column', () => {
    const apply = node('Apply CRM Lifecycle Event');
    expect(apply.parameters.query)
      .toBe(fs.readFileSync('db/queries/n8n/crm-inbound-events/09_apply_crm_lifecycle_event.sql', 'utf8'));
    expect(apply.onError).toBe('continueRegularOutput');
    expect(apply.parameters.options.queryReplacement).toBe(
      '={{ [$json.event_type, $json.event_id, $json.body_sha256, $json.id_prefix, $json.contact_ref, '
      + '$json.crm_opportunity_id, $json.crm_seller_id, $json.crm_quote_id, $json.outcome, '
      + '$json.opportunity_version, $json.occurred_at] }}',
    );
    expect(apply.credentials).toEqual(node('Apply CRM Contact Event').credentials);
  });
});
