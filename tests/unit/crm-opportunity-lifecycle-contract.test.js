import { createRequire } from 'node:module';
import { describe, expect, test } from 'vitest';

const require = createRequire(import.meta.url);
const {
  parseCrmOpportunityLifecycleRequest,
} = require('../fixtures/workflow-nodes/shared/crm-opportunity-lifecycle-contract.js');

const CONTACT = 'wa-demo-contact-1';
const OPPORTUNITY = '10000000-0000-4000-8000-000000000001';
const SELLER = '20000000-0000-4000-8000-000000000001';
const REOPENED_SELLER = '20000000-0000-4000-8000-000000000002';
const QUOTE = '30000000-0000-4000-8000-000000000001';
const INVALID = { ok: false, error: 'invalid_event' };

const event = (type, data, overrides = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  event_id: 'crm-demo-quote-1',
  type,
  occurred_at: '2026-12-01T14:00:00Z',
  data,
  ...overrides,
});

const quoteSent = (data = {}, overrides = {}) => event('opportunity.quote_sent', {
  contact_id: CONTACT,
  crm_opportunity_id: OPPORTUNITY,
  crm_seller_id: SELLER,
  crm_quote_id: QUOTE,
  opportunity_version: 1,
  ...data,
}, overrides);

const closed = (data = {}, overrides = {}) => event('opportunity.closed', {
  contact_id: CONTACT,
  crm_opportunity_id: OPPORTUNITY,
  crm_seller_id: SELLER,
  outcome: 'lost',
  opportunity_version: 2,
  ...data,
}, {
  event_id: 'crm-demo-closed-2',
  occurred_at: '2026-12-02T15:00:00Z',
  ...overrides,
});

const reopened = (data = {}, overrides = {}) => event('opportunity.reopened', {
  contact_id: CONTACT,
  crm_opportunity_id: OPPORTUNITY,
  crm_seller_id: REOPENED_SELLER,
  opportunity_version: 3,
  ...data,
}, {
  event_id: 'crm-demo-reopened-3',
  occurred_at: '2026-12-03T16:00:00Z',
  ...overrides,
});

const reopenCheck = (data = {}, overrides = {}) => ({
  schema_version: 1,
  protocol_revision: '1.3',
  type: 'opportunity.reopen_check',
  data: {
    contact_id: CONTACT,
    crm_opportunity_id: OPPORTUNITY,
    crm_seller_id: REOPENED_SELLER,
    ...data,
  },
  ...overrides,
});

const without = (value, key) => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

const withoutData = (value, key) => ({ ...value, data: without(value.data, key) });

const expectValid = (payload, kind) => {
  expect(parseCrmOpportunityLifecycleRequest(payload)).toEqual({ ok: true, kind, value: payload });
};

const expectInvalid = (payload) => {
  expect(parseCrmOpportunityLifecycleRequest(payload)).toEqual(INVALID);
};

describe('parseCrmOpportunityLifecycleRequest confirmed 1.3 examples (T6, S2, S6)', () => {
  test.each([
    ['quote sent', quoteSent()],
    ['closed', closed()],
    ['reopened', reopened()],
  ])('accepts the exact %s event example', (_name, payload) => {
    expectValid(payload, 'event');
  });

  test('accepts the exact read-only reopen check and distinguishes it from events', () => {
    expectValid(reopenCheck(), 'check');
  });

  test('is pure and returns the original validated parsed value', () => {
    const payload = quoteSent();
    Object.freeze(payload.data);
    Object.freeze(payload);
    const result = parseCrmOpportunityLifecycleRequest(payload);
    expect(result.value).toBe(payload);
    expect(result).toEqual({ ok: true, kind: 'event', value: payload });
  });

  test('quote_sent and closed include crm_seller_id but allow it to be null', () => {
    expectValid(quoteSent({ crm_seller_id: null }), 'event');
    expectValid(closed({ crm_seller_id: null }), 'event');
  });

  test('reopened and reopen_check require a syntactically valid mapped seller UUID', () => {
    for (const payload of [
      reopened({ crm_seller_id: null }),
      reopened({ crm_seller_id: 'seller-2' }),
      reopenCheck({ crm_seller_id: null }),
      reopenCheck({ crm_seller_id: 'seller-2' }),
    ]) expectInvalid(payload);
  });
});

describe('strict envelope and per-type key sets', () => {
  test.each([
    ['quote_sent', quoteSent(), ['schema_version', 'protocol_revision', 'event_id', 'type', 'occurred_at', 'data']],
    ['closed', closed(), ['schema_version', 'protocol_revision', 'event_id', 'type', 'occurred_at', 'data']],
    ['reopened', reopened(), ['schema_version', 'protocol_revision', 'event_id', 'type', 'occurred_at', 'data']],
    ['reopen_check', reopenCheck(), ['schema_version', 'protocol_revision', 'type', 'data']],
  ])('%s rejects missing or unknown root fields', (_name, payload, requiredKeys) => {
    for (const key of requiredKeys) expectInvalid(without(payload, key));
    expectInvalid({ ...payload, unexpected: true });
  });

  test.each([
    ['quote_sent', quoteSent(), ['contact_id', 'crm_opportunity_id', 'crm_seller_id', 'crm_quote_id', 'opportunity_version']],
    ['closed', closed(), ['contact_id', 'crm_opportunity_id', 'crm_seller_id', 'outcome', 'opportunity_version']],
    ['reopened', reopened(), ['contact_id', 'crm_opportunity_id', 'crm_seller_id', 'opportunity_version']],
    ['reopen_check', reopenCheck(), ['contact_id', 'crm_opportunity_id', 'crm_seller_id']],
  ])('%s rejects missing or unknown data fields', (_name, payload, requiredKeys) => {
    for (const key of requiredKeys) expectInvalid(withoutData(payload, key));
    expectInvalid({ ...payload, data: { ...payload.data, unexpected: true } });
  });

  test('contact_id is data-only and check forbids event/version/time metadata', () => {
    expectInvalid({ ...quoteSent(), contact_id: CONTACT });
    expectInvalid(reopenCheck({}, { contact_id: CONTACT }));
    expectInvalid(reopenCheck({}, { event_id: 'crm-demo-check-1' }));
    expectInvalid(reopenCheck({}, { occurred_at: '2026-12-03T16:00:00Z' }));
    expectInvalid(reopenCheck({ opportunity_version: 3 }));
  });

  test('rejects unsupported types even when their shape resembles an event or check', () => {
    expectInvalid(quoteSent({}, { type: 'contact.opportunity_closed' }));
    expectInvalid(reopenCheck({}, { type: 'opportunity.check' }));
  });
});

describe('current ID, UUID, contact, date, outcome, and version boundaries', () => {
  test('uses the current event ID convention', () => {
    expectValid(quoteSent({}, { event_id: `a${'b'.repeat(127)}` }), 'event');
    for (const event_id of ['', '-bad', 'bad id', `a${'b'.repeat(128)}`, null]) {
      expectInvalid(quoteSent({}, { event_id }));
    }
  });

  test('uses the current contact ID convention', () => {
    expectValid(quoteSent({ contact_id: 'wa-abcdefghijklmnop-contact-999999999999999999' }), 'event');
    for (const contact_id of [
      'wa-Demo-contact-1',
      'wa-demo-contact-0',
      'wa-abcdefghijklmnopq-contact-1',
      'wa-demo-contact-1000000000000000000',
      'wa-demo_contact-1',
      1,
    ]) expectInvalid(quoteSent({ contact_id }));
  });

  test('uses the current UUID convention for opportunity, quote, and seller IDs', () => {
    expectValid(quoteSent({
      crm_opportunity_id: OPPORTUNITY.toUpperCase(),
      crm_seller_id: SELLER.toUpperCase(),
      crm_quote_id: QUOTE.toUpperCase(),
    }), 'event');
    for (const mutation of [
      { crm_opportunity_id: '10000000-0000-4000-8000-00000000000' },
      { crm_seller_id: '20000000000040008000000000000001' },
      { crm_quote_id: `${QUOTE}0` },
    ]) expectInvalid(quoteSent(mutation));
  });

  test('accepts real UTC instants with up to six fractional digits', () => {
    expectValid(quoteSent({}, { occurred_at: '2024-02-29T23:59:59.123456Z' }), 'event');
    for (const occurred_at of [
      '2023-02-29T12:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-01T24:00:00Z',
      '2026-12-01T14:00:60Z',
      '2026-12-01T14:00:00.1234567Z',
      '2026-12-01T14:00:00+00:00',
    ]) expectInvalid(quoteSent({}, { occurred_at }));
  });

  test('requires schema 1 and protocol revision 1.3 only', () => {
    for (const payload of [quoteSent({}, { schema_version: 2 }), reopenCheck({}, { schema_version: '1' })]) {
      expectInvalid(payload);
    }
    for (const payload of [quoteSent({}, { protocol_revision: '1.2' }), reopenCheck({}, { protocol_revision: '1.3 ' })]) {
      expectInvalid(payload);
    }
  });

  test('accepts only won or lost as the closed outcome', () => {
    expectValid(closed({ outcome: 'won' }), 'event');
    expectValid(closed({ outcome: 'lost' }), 'event');
    for (const outcome of ['open', 'WON', '', null]) expectInvalid(closed({ outcome }));
  });

  test('opportunity versions are positive safe integers', () => {
    expectValid(quoteSent({ opportunity_version: Number.MAX_SAFE_INTEGER }), 'event');
    for (const opportunity_version of [0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expectInvalid(quoteSent({ opportunity_version }));
    }
  });

  test.each([null, [], 'json', 1, true])('rejects non-object parsed JSON: %j', (payload) => {
    expectInvalid(payload);
  });
});
