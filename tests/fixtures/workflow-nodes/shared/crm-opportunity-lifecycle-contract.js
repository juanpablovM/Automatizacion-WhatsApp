// =============================================================================
// CRM opportunity lifecycle wire contract (revision 1.3).
// -----------------------------------------------------------------------------
// Pure parsed-JSON validation only. Authentication must happen over the exact
// raw request bytes before a future caller invokes this helper. This module is
// deliberately not wired into the current CRM inbound route.
// =============================================================================

const CRM_OPPORTUNITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CRM_OPPORTUNITY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CRM_OPPORTUNITY_OCCURRED_AT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z$/;
const CRM_OPPORTUNITY_CONTACT_ID_PATTERN = /^wa-([a-z0-9]{1,16})-contact-([1-9][0-9]{0,17})$/;

const EVENT_ENVELOPE_KEYS = ['schema_version', 'protocol_revision', 'event_id', 'type', 'occurred_at', 'data'];
const CHECK_ENVELOPE_KEYS = ['schema_version', 'protocol_revision', 'type', 'data'];
const QUOTE_SENT_DATA_KEYS = [
  'contact_id', 'crm_opportunity_id', 'crm_seller_id', 'crm_quote_id', 'opportunity_version',
];
const CLOSED_DATA_KEYS = [
  'contact_id', 'crm_opportunity_id', 'crm_seller_id', 'outcome', 'opportunity_version',
];
const REOPENED_DATA_KEYS = ['contact_id', 'crm_opportunity_id', 'crm_seller_id', 'opportunity_version'];
const REOPEN_CHECK_DATA_KEYS = ['contact_id', 'crm_opportunity_id', 'crm_seller_id'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, expected) => {
  if (!isObject(value)) return false;
  const actual = Object.keys(value);
  return actual.length === expected.length && actual.every((key) => expected.includes(key));
};
const isUuid = (value) => typeof value === 'string' && CRM_OPPORTUNITY_UUID_PATTERN.test(value);
const isContactId = (value) => typeof value === 'string' && CRM_OPPORTUNITY_CONTACT_ID_PATTERN.test(value);
const isPositiveSafeInteger = (value) => Number.isSafeInteger(value) && value > 0;

const isRealInstant = (value) => {
  if (typeof value !== 'string') return false;
  const match = CRM_OPPORTUNITY_OCCURRED_AT_PATTERN.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
};

const hasCommonIdentity = (data) => isContactId(data.contact_id) && isUuid(data.crm_opportunity_id);
const hasRequiredSeller = (data) => isUuid(data.crm_seller_id);
const hasNullableSeller = (data) => data.crm_seller_id === null || hasRequiredSeller(data);

const isValidEventData = (type, data) => {
  if (type === 'opportunity.quote_sent') {
    return hasExactKeys(data, QUOTE_SENT_DATA_KEYS)
      && hasCommonIdentity(data)
      && hasNullableSeller(data)
      && isUuid(data.crm_quote_id)
      && isPositiveSafeInteger(data.opportunity_version);
  }
  if (type === 'opportunity.closed') {
    return hasExactKeys(data, CLOSED_DATA_KEYS)
      && hasCommonIdentity(data)
      && hasNullableSeller(data)
      && ['won', 'lost'].includes(data.outcome)
      && isPositiveSafeInteger(data.opportunity_version);
  }
  if (type === 'opportunity.reopened') {
    return hasExactKeys(data, REOPENED_DATA_KEYS)
      && hasCommonIdentity(data)
      && hasRequiredSeller(data)
      && isPositiveSafeInteger(data.opportunity_version);
  }
  return false;
};

const isValidEvent = (payload) => hasExactKeys(payload, EVENT_ENVELOPE_KEYS)
  && payload.schema_version === 1
  && payload.protocol_revision === '1.3'
  && typeof payload.event_id === 'string'
  && CRM_OPPORTUNITY_ID_PATTERN.test(payload.event_id)
  && isRealInstant(payload.occurred_at)
  && isValidEventData(payload.type, payload.data);

const isValidCheck = (payload) => hasExactKeys(payload, CHECK_ENVELOPE_KEYS)
  && payload.schema_version === 1
  && payload.protocol_revision === '1.3'
  && payload.type === 'opportunity.reopen_check'
  && hasExactKeys(payload.data, REOPEN_CHECK_DATA_KEYS)
  && hasCommonIdentity(payload.data)
  && hasRequiredSeller(payload.data);

const parseCrmOpportunityLifecycleRequest = (payload) => {
  if (isValidEvent(payload)) return { ok: true, kind: 'event', value: payload };
  if (isValidCheck(payload)) return { ok: true, kind: 'check', value: payload };
  return { ok: false, error: 'invalid_event' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseCrmOpportunityLifecycleRequest };
}
