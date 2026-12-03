-- Apply one verified 1.2c opportunity.quote_sent / opportunity.closed /
-- opportunity.reopened, or answer the read-only opportunity.reopen_check
-- (crm-inbound-events). p1 type, p2 event_id, p3 sha256 hex of the raw request
-- body, p4 CRM_EVENTS_ID_PREFIX, p5 data.contact_id as sent, p6
-- crm_opportunity_id, p7 crm_seller_id, p8 crm_quote_id (quote_sent), p9
-- outcome (closed), p10 opportunity_version, p11 occurred_at. Absent values
-- are '' (the check has no event_id, hash, version or occurred_at).
--
-- crm_inbound_apply_opportunity_lifecycle() (migration 071): the version
-- gate and idempotency of migrations 060-064 and the 066-070 wrappers
-- (200 applied | ignored_stale, 503 opportunity_version_gap, 409
-- opportunity_version_conflict | event_conflict | identity_conflict, 422
-- contact_mismatch | invalid_seller | not_reopenable), 503 lifecycle_busy on
-- a concurrency abort (nothing written; the CRM resends the same bytes), or
-- 200 {"eligible":...} for the check.
SELECT http_status, response, replayed
FROM crm_inbound_apply_opportunity_lifecycle(
  NULLIF($1::text, ''),
  NULLIF($2::text, ''),
  NULLIF($3::text, ''),
  NULLIF($4::text, ''),
  NULLIF($5::text, ''),
  NULLIF($6::text, '')::uuid,
  NULLIF($7::text, '')::uuid,
  NULLIF($8::text, '')::uuid,
  NULLIF($9::text, ''),
  NULLIF($10::text, '')::bigint,
  NULLIF($11::text, '')::timestamptz
);
