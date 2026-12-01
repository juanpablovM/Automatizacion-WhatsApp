# CRM 1.2c: opportunity lifecycle
Objective: resume coordination for the opportunity lifecycle contract and implement only after both sides agree on the outstanding behavior.
Delivery: no Git publication, live rollout, or CRM production switch in this unit.

## Specs

- **S1:** “sigamos mejor entonces con 1.2c y despues subimos todo a git”

### S2 — Confirmed event envelope and examples

Hola, equipo. Gracias por las precisiones. Confirmamos los tres eventos de ciclo de vida con `protocol_revision: "1.3"` y `data.contact_id`, según los ejemplos compartidos. No habrá variante automática 1.2 ni `contact_id` en la raíz. Usaremos un solo `opportunity.closed`, también cuando la oportunidad se vinculó desde el CRM sin lead ni derivación del bot. No emitiremos `contact.opportunity_closed`.

`crm_seller_id` representa a la persona asignada a la oportunidad al momento de la transición, no a quien ejecutó la acción ni a quien tiene el chat. Proponemos un UUID válido obligatorio en `reopened`; en `quote_sent` y `closed` la clave se incluye y puede ser `null` si la oportunidad no tiene asignación. Un `null` no implica un cambio de atención.

```json
{
  "schema_version": 1,
  "protocol_revision": "1.3",
  "event_id": "crm-demo-quote-1",
  "type": "opportunity.quote_sent",
  "occurred_at": "2026-12-01T14:00:00Z",
  "data": {
    "contact_id": "wa-demo-contact-1",
    "crm_opportunity_id": "10000000-0000-4000-8000-000000000001",
    "crm_seller_id": "20000000-0000-4000-8000-000000000001",
    "crm_quote_id": "30000000-0000-4000-8000-000000000001",
    "opportunity_version": 1
  }
}
```

```json
{
  "schema_version": 1,
  "protocol_revision": "1.3",
  "event_id": "crm-demo-closed-2",
  "type": "opportunity.closed",
  "occurred_at": "2026-12-02T15:00:00Z",
  "data": {
    "contact_id": "wa-demo-contact-1",
    "crm_opportunity_id": "10000000-0000-4000-8000-000000000001",
    "crm_seller_id": "20000000-0000-4000-8000-000000000001",
    "outcome": "lost",
    "opportunity_version": 2
  }
}
```

```json
{
  "schema_version": 1,
  "protocol_revision": "1.3",
  "event_id": "crm-demo-reopened-3",
  "type": "opportunity.reopened",
  "occurred_at": "2026-12-03T16:00:00Z",
  "data": {
    "contact_id": "wa-demo-contact-1",
    "crm_opportunity_id": "10000000-0000-4000-8000-000000000001",
    "crm_seller_id": "20000000-0000-4000-8000-000000000002",
    "opportunity_version": 3
  }
}
```

### S3 — Triggers and outcomes

| Evento | Cuándo corresponde emitirlo |
| --- | --- |
| `opportunity.quote_sent` | Cuando una cotización cambia a `enviada` y queda como la **cotización vigente** de la oportunidad tras el cambio. `crm_quote_id` es el UUID persistente `cotizaciones.id`, no el folio ni el número de versión. Un UUID nuevo inicia o reinicia el seguimiento desde `occurred_at`. Repetir el mismo `crm_quote_id` con otro `event_id` no lo reinicia (`ignored_stale`). Consultar cotizaciones por WhatsApp no emite este evento. |
| `opportunity.closed` | `outcome: "won"` al pasar a **Venta Aprobada** (`entregada` en el CRM); no al despachar. `outcome: "lost"` solo al confirmar **Marcar como perdida**. Rechazar un presupuesto no cierra la oportunidad. |
| `opportunity.reopened` | Cuando se reabre una oportunidad marcada como perdida. Se conserva `crm_opportunity_id`; no se crea otra oportunidad. No aplica a una venta ganada. |

En los tres eventos, `crm_opportunity_id` es el UUID `oportunidades.id`, no el código visible ni el ID del lead del bot.

### S4 — Versions and idempotency

Confirmamos **`503 opportunity_version_gap` con `expected_opportunity_version`**. Si falta una versión, el bot no aplica el evento ni guarda un resultado definitivo para ese `event_id`. El CRM recupera primero la versión faltante y luego reintenta el evento pendiente con el mismo `event_id` y los mismos bytes, renovando solo la firma y el timestamp del transporte.

La secuencia empieza en `1` por oportunidad, aunque la oportunidad ya exista. Solo avanzan la secuencia estos tres eventos y no se reinicia al cerrar ni al reabrir. El CRM guarda la transición, la versión y el envío pendiente en la misma transacción.

- Si la siguiente versión válida repite un `crm_quote_id`, `200 ignored_stale` consume esa versión **sin reiniciar el seguimiento**.
- Una versión anterior que no fue aplicada se ignora. Reutilizar una versión ya consumida con otro `event_id` devuelve `409 opportunity_version_conflict`.
- El mismo `event_id` con los mismos bytes conserva la idempotencia existente.

### S5 — Ownership, follow-up, and conflicting links

Confirmamos que **`reopened` no reenvía avisos anteriores ni genera uno nuevo por sí solo**. Restaura el seguimiento comercial en la misma oportunidad, con la vendedora asignada al momento de reabrir, sin tomar el chat. Una nueva cotización vigente marcada como enviada fija un nuevo inicio de seguimiento.

`quote_sent` no toma, transfiere ni extiende el chat. Para que haya un aviso sigue haciendo falta una atención vigente atribuible a esa oportunidad y en modo de seguimiento, y un mensaje posterior del cliente sin respuesta durante 30 minutos. Si el chat pertenece a otra venta o vendedora, el evento no habilita el aviso. Una cotización nueva o un cierre invalida los avisos y ofertas anteriores que aún no se hayan enviado, sin intentar retirar mensajes ya aceptados por WhatsApp.

`closed` conserva el vínculo histórico y desactiva su uso para atención, correcciones y solicitudes futuras. Solo libera la atención atribuible a esa oportunidad. La vendedora nula o no mapeada no impide cerrar si coinciden el contacto y la oportunidad; en `quote_sent`, tampoco cambia quién atiende.

El CRM bloquea la reapertura **antes de guardarla** si hay otra oportunidad activa para ese contacto. Un vínculo meramente histórico no bloquea la reapertura. Si hubiera un conflicto pese al chequeo, el bot responde `409 identity_conflict`, sin reemplazar el vínculo ni la atención. Aceptamos también `422 invalid_seller` en `reopened` si la vendedora asignada no está activa y mapeada en el bot.

### S6 — Read-only reopen check

Proponemos este cuerpo exacto con IDs sintéticos. Es una consulta firmada de solo lectura, no un evento. Usa `X-CRM-Timestamp` y `X-CRM-Signature` sobre los bytes exactos del cuerpo, como el canal existente. No incluye `event_id`, `opportunity_version` ni `occurred_at`; no deja recibo, no consume una versión y no reserva la venta ni el chat.

```json
{
  "schema_version": 1,
  "protocol_revision": "1.3",
  "type": "opportunity.reopen_check",
  "data": {
    "contact_id": "wa-demo-contact-1",
    "crm_opportunity_id": "10000000-0000-4000-8000-000000000001",
    "crm_seller_id": "20000000-0000-4000-8000-000000000002"
  }
}
```

| Respuesta de la consulta | Significado |
| --- | --- |
| `200 {"eligible":true}` | Se cumplen las condiciones verificadas por el bot. No es una reserva. |
| `200 {"eligible":false,"error":"contact_mismatch"}` | No se puede confirmar que el contacto y la oportunidad correspondan, consultando también el historial del vínculo. |
| `200 {"eligible":false,"error":"identity_conflict"}` | Ya existe otra oportunidad activa para ese contacto. Un vínculo solamente histórico no bloquea. |
| `200 {"eligible":false,"error":"invalid_seller"}` | El UUID de la vendedora asignada no tiene un mapeo explícito y activo. Ser admin no reemplaza el mapeo. |
| `200 {"eligible":false,"error":"not_reopenable"}` | El vínculo existe para ese contacto, pero su estado no permite reabrirlo. |

La respuesta no devuelve fichas, datos de la vendedora ni IDs de otras oportunidades. Una consulta sin firma válida, una respuesta inválida o un error de transporte tampoco habilitan la reapertura. Proponemos conservar los códigos HTTP de autenticación, validación y disponibilidad del canal para esos errores, separados del `200` con resultado de elegibilidad.

### S7 — Locked application and blocked-event recovery

El CRM solo guarda si la consulta confirma `eligible: true`. Justo antes de guardar, vuelve a comprobar que la oportunidad sigue cerrada y es del mismo contacto, que la asignación no cambió y que no hay otra oportunidad activa para ese contacto. La reapertura, la siguiente versión y el evento pendiente con sus bytes exactos se guardan juntos. El bot repite sus comprobaciones con bloqueo al aplicar `opportunity.reopened`. Reabrir no toma el chat ni genera o reenvía avisos por sí solo.

## Recuperación de un evento ya guardado

| Rechazo de `opportunity.reopened` | Qué hacemos |
| --- | --- |
| `409 identity_conflict` | Bloqueamos ese envío. Solo se puede reintentar si el otro vínculo se liberó legítimamente y una nueva consulta vuelve a dar elegible. No reemplazamos el vínculo. |
| `422 invalid_seller` | Solo se puede reintentar si el mismo UUID sigue siendo el de la vendedora realmente asignada y su mapeo quedó activo. Una reasignación no permite reescribir el evento. |
| `422 contact_mismatch`, o un dato original que no se puede corregir legítimamente | Detenemos el envío y conciliamos entre equipos. No hay reintento automático ni se envían las versiones siguientes de esa oportunidad. |

El CRM registra la autorización de recuperación y conserva `event_id`, versión y bytes; solo renueva la firma y el timestamp. El bot conserva por separado el bloqueo original, comprueba el mismo hash y, si el reintento autorizado es elegible, aplica el evento y finaliza el recibo en una sola transacción. Un cuerpo distinto para ese ID sigue dando `409 event_conflict`. Si el rechazo es permanente, el desbloqueo requerirá un contrato de conciliación aparte.

## Tasks

- **T1 — S1–S7 — parent coordination — commit: `a98475b`.** Contract confirmed against the three CRM handoffs.
- **T6 — S2, S6 — context backstop writer, independent verifier — commit: `e48be07`.** Implement and test the strict standalone wire parser for the three proposed events and the read-only command; do not wire or enable the route yet.
- **T7 — S2, S4, S7 — context backstop writer, independent verifier — commit: `3b8b1ed`.** Establish the private PostgreSQL cursor, ledger, and blocked journal with constraints, role boundaries, and a fail-closed down migration. No event processing yet.
- **T8 — S2, S4, S7 — context backstop writer, independent verifier — commit: `b04dd34`.** Establish event-first and opportunity lock acquisition and consistent replay/version classification with no business writes.
- **T9 — S3, S4, S7 — context backstop writer, independent verifier — commit: `e65d408`.** Consume a version atomically with the final inbox receipt, preserving quote-ID deduplication across history (including A→B→A).
- **T10 — S4, S7 — context backstop writer, independent verifier — commit: `a432ac4`.** Pin and re-evaluate non-final version gaps; resolve only after locked eligibility, and return a safe conflict when another event holds the slot.
- **T11 — S4, S7 — context backstop writer, independent verifier — commit: `ff11ef0`.** Journal and recover business-condition blocks. Allow the exact gap to become a real business blocker when its version is ready; preserve terminal replay precedence and permanent blockers.
- **T14 — S5, S7 — inline, independent verifier — commit: `f9dcd79`.** Prerequisite for T2: legacy writers of `leads.crm_opportunity_id` (`04_complete_crm_event.sql` + workflow mirror, 058, 059) take the per-opportunity lifecycle lock and validate durable same-contact claim evidence; contradictory or unprovable assignments are parked for reconciliation (no local link, no automatic retry) after CRM HTTP 200. Multiple leads of the same contact stay allowed. Two-session tests and legacy differential checks.
- **T2 — S2–S5 — context backstop writer, then inline lock-order fix, independent verifier — commit: see L42 follow-up.** Record `opportunity.quote_sent` in private current-quote state through an atomic, opportunity-attributed wrapper. No lease/scheduler writes or runtime wiring in this slice.
- **T12 — S3, S5 — route after T2 — commit: pending.** Apply quote follow-up changes only to an exactly attributable lease, invalidating earlier pending offers without taking, transferring, or extending attention.
- **T13 — S5 — route after T12 — commit: pending.** Bind outbound quote notice authorization to the exact scheduler claim and demonstrate unchanged legacy behavior outside this scope.
- **T3 — S2–S5, S7 — route after T13 — commit: pending.** Implement and verify `opportunity.closed` and its contact-link effect.
- **T4 — S2, S4–S7 — route after T3 — commit: pending.** Implement and verify `opportunity.reopened` and the read-only `opportunity.reopen_check` using the same eligibility rules.
- **T5 — S2–S7 — route after T4 — commit: pending.** Wire and verify the three events and the read-only command behind the agreed CRM dev activation boundary. Require a dedicated non-owner database execution role for the new route and enforce blocked-ID collisions with the legacy receiver under the shared event lock; do not change live database credentials in this unit of work.

## Log

- **L1 — User:** “sigamos mejor entonces con 1.2c y despues subimos todo a git”
- **L2 — Read-only review:** Prior agreements define quote-ID deduplication and follow-up start, closing versus starting a new request, and reopening the same opportunity. The latest CRM handoff leaves action triggers (including lost), exact envelope under 1.3, cross-event ordering, seller ownership, and closing a CRM-created contact link without a bot lead or handoff unresolved. Contract evidence: `.orca/drops/whatsapp-events-1.2-bot-reply.md`, `.orca/drops/whatsapp-events-1.2b-crm-response.md`, `.orca/drops/whatsapp-events-1.2d-1.3-crm-reply.md`, and `.orca/drops/whatsapp-events-1.3-bot-opportunity-close.md`. No bot implementation is authorized against guessed semantics. T1 waits for the CRM reply; T2–T5 are ordered behind it.
- **L3 — CRM handoff ready:** `.orca/drops/whatsapp-events-1.2c-bot-contract-questions.md` contains the five open questions and requests synthetic event examples. Drafted locally, not sent. No code, runtime, or Git publication changes.
- **L4 — User supplied:** `.orca/drops/whatsapp-events-1.2c-crm-response.md`. CRM confirmed transition triggers and stable IDs; it proposed the 1.3 envelope with `data.contact_id`, per-opportunity versions, seller rules, and a single closure event. The three synthetic envelopes were structurally validated. The CRM explicitly says issuance is not yet implemented. T1 reopened for technical reconciliation; T2–T5 remain pending.
- **L5 — Bot response ready:** `.orca/drops/whatsapp-events-1.2c-bot-response.md` adopts the proposed 1.3 envelope and single closure, subject to confirmation of the version and retry semantics, follow-up and seller authority, and conflicting-link behavior. Prepared locally and not sent; T1 again waits for the CRM reply. No code, runtime, or Git publication changes.
- **L6 — User supplied:** `.orca/drops/whatsapp-events-1.2c-crm-confirmation.md`. The CRM confirmed the envelope, single closure, version-gap/replay behavior, quote follow-up, and conflict rules. The remaining decision is how the CRM checks reopen eligibility without changing state and how it can recover the same event from a seller or link race. T2–T5 remain pending.
- **L7 — Reopen check and recovery reply ready:** `.orca/drops/whatsapp-events-1.2c-bot-reopen-precheck.md` proposes a signed read-only command with no receipt or version, a locked recheck on apply, and recoverable versus permanent dispositions recorded apart from terminal receipts. The existing inbox replays stored failures and the current contact pointer cannot prove a historical link, so both concerns need explicit implementation. T1 waits for CRM agreement on that protocol and on holding any permanently invalid event for reconciliation. Drafted locally, not sent; no bot or runtime changes.
- **L8 — User supplied:** `.orca/drops/whatsapp-events-1.2c-crm-reopen-precheck-reply.md`. Bot accepts the exact read-only body and all four eligibility codes. `not_reopenable` is for a known, correctly attributed opportunity whose state does not permit reopening; inability to prove the contact/opportunity relationship is `contact_mismatch`. T1 complete. T6 starts the sequential implementation on a new local branch based on `main`; T2–T5 keep their IDs.
- **L9 — Bot acceptance ready:** `.orca/drops/whatsapp-events-1.2c-bot-reopen-acceptance.md` confirms the exact check body and eligibility codes for the CRM. Prepared locally, not sent. T6 is being implemented in isolation; no receiver wiring, deployment, or publication.
- **L10 — T6 verified:** Worker RED (missing module, exit 1) → GREEN (29/29, exit 0). Independent verification passed S2 and S6 and repeated the focused suite (29/29, exit 0). Full `npm run test:unit` passed 119 files and 2,151 tests (job-82, exit 0). No runtime harness: the parser is not wired into n8n. Rollback boundary: the standalone parser and its unit test. Risk: item 2 (validating payloads for the future signed inbound route).
- **L11 — Local review boundary:** the contract-only `a98475b` and isolated parser `e48be07` are distinct units (156 and about 330 authored lines respectively). Keep them separately reviewable when choosing the later publication shape. No push or PR. T7 starts with a bounded map of the existing receipt locks and an isolated SQL-test path.
- **L12 — T7 scoped:** new migration 060, matching rollback and one integration suite. Reuse the existing inbound event advisory lock before the opportunity lock; keep recoverable/permanent blockers distinct from final inbox rows. Version gaps must not create final receipts, and quote deduplication must not rely only on the latest UUID. No workflow or transport wiring.
- **L13 — T7 independent audit blocked:** Worker and independent disposable PostgreSQL runs each passed 7/7, but S4 and S7 remain blocked. The down migration can orphan final inbox receipts, NULL decisions can apply, and the future effect decision lacks a proven pre-lock protocol. `PUBLIC` revocation does not constrain the current n8n owner role; validate a non-owner ACL boundary in isolation and keep live wiring gated in T5. Correct with focused RED/GREEN proof before another independent judgment. No commit or rollout.
- **L14 — T7 corrections under independent recheck:** Four targeted RED failures reproduced NULL application, missing pre-lock, loss of unresolved evidence, and orphaned terminal receipts after down/up. The revised private lock entrypoint and caller-order marker were checked with two sessions; a marker is not an authentication boundary. The down path refuses real lifecycle evidence and the isolated non-owner role cannot use the primitives. The worker's full disposable PG suite passed 12/12 (exit 0). Existing n8n owner remains privileged; T5 must supply the closed non-owner route. The patch is 1,432 lines in three files and needs a behavior-level slice plan before a local commit. No runtime or publication changes.
- **L15 — T7 independent rerun incomplete; scope sliced:** Reviewer found the four prior fixes in the code, but the isolated PostgreSQL connection terminated during setup (exit 1, zero assertions, 12 skipped); the one authorized attempt was not repeated. Preserve the original three-file draft in `/tmp/crm-1-2c-t7-unsliced.OmNkfbUD` and split into independent storage, lock/classification, final receipt, and blocked recovery units (T7–T10). Each new slice requires its own behavior proof; this is not another attempt on the old patch. Require TCP SQL readiness before test setup. The future closed wrappers must unconditionally acquire real locks before actual eligibility reads; a caller marker alone never proves lock history or authorization. No commit, rollout or publication of this patch.
- **L16 — Storage-only T7 candidate:** the revised 060 has private DDL, evidence-preserving down, and focused tests only (429 physical lines, no processing functions). The worker waited for completed initialization and a host TCP `SELECT 1`, observed baseline 059 RED (missing objects, exit 1), then passed 5/5 with 060 (exit 0) in a unique disposable PostgreSQL target. Structural check passed. An independent verification of this new slice is in progress; no commit or rollout.
- **L17 — Storage-only T7 independent execution blocked:** Static verification passed S2/S4/S7 without a code blocker. The disposable readiness harness used `docker events` with the obsolete `.Status` template field; Docker returned `can't evaluate field Status in type *events.Message`, exit 1, before TCP readiness, bootstrap or any of the five tests. The single verifier attempt was not repeated, and its test container was cleaned up. Worker GREEN remains 5/5, not independent runtime proof. At that point T7 remained open; no commit, wiring or rollout.
- **L18 — T7 storage independently verified:** Codex replayed the storage-only integration suite on a fresh disposable PostgreSQL 16 Compose target using the project's Node `pg` client for TCP readiness and passed 5/5; its container and volume were removed. Evidence: Engram #2250, corroborated against the unchanged 429-line migration/down/test scope. The original failed harness stays recorded in L17. No live runtime harness is applicable to this DDL-only slice. Risk: item 1 (fail-closed down), item 2 (private ACLs). Rollback boundary: unused migration 060 only; once evidence exists its down refuses. No deployment or publication.
- **L19 — T7 committed; T8 starts:** `3b8b1ed` holds the reviewed storage-only unit plus its test and task evidence (429 source/test lines; 444 added lines including the plan). Keep as its own later review boundary. T8 is a new 061/down/focused test unit: acquire exact advisory locks in event→opportunity order before reading the inbox/ledger, then classify without writes. Final receipts and blocker persistence remain T9/T10. No push, PR, or deployment.
- **L20 — T8 candidate awaiting independent verification:** Baseline 060 RED because the classifier was absent (exit 1). After 061, the first check found an aborted-transaction test-harness problem (exit 1, 5/6); the savepoint fix produced GREEN 6/6 (exit 0) on the same isolated PG target. A real second connection checked event-before-opportunity locks and transaction-duration retention. Structural checks found no change to 060 or runtime. The 455-line candidate includes migration/down/one integration suite; rollback boundary: drop the unused private 061 classifier only, leaving 060 storage and legacy inbox untouched. Risk: item 4 (lock order), item 2 (private access).
- **L21 — T8 independently verified:** a new disposable PostgreSQL target passed the Node `pg` TCP probe, `npm run db:reset:test` applied 55 migrations (exit 0), and the focused classifier suite passed 6/6 (exit 0) without retries; the verifier removed the disposable target. S2/S4/S7 passed within the 061 boundary. Exact event-first lock matches the legacy inbox, both locks survive until transaction end, and no writes or active route references were found. No runtime harness is applicable to this private classifier. T9/T10 and dev integration are still pending.
- **L22 — T8 committed; T9 starts:** `b04dd34` is its own later review boundary (455 code/test lines, 460 additions including evidence). T9 is a new 062/down/focused test unit: reclassify under the existing lock order, persist the next valid version and its final receipt atomically, and prove A→B→A quote deduplication without rearming effects. Actual commercial effects and blocked-event recovery stay outside this slice. No push, PR, or deployment.
- **L23 — T9 candidate:** baseline 061 RED (missing finalizer, exit 1); after 062 GREEN 6/6 (exit 0) in one disposable PostgreSQL target after exact host TCP readiness. Tested history A→B→A, exact replay, rejected writes, one owner per version, caller-transaction rollback, and non-owner privileges. Structural check passed; 372-line unit. Down drops only the 062 primitive while preserving storage and receipts. Risk: item 4 (atomic writes), item 2 (private access). Independent check pending, no runtime harness or rollout.
- **L24 — T9 independently verified:** exact 372-line 062 up/down/test passed S3/S4/S7 within scope. Disposable PostgreSQL 16.13 host TCP probe returned 1; `npm run db:reset:test` applied 56 migrations (exit 0), and the focused integration suite passed 6/6 once (exit 0). Verified exact replay and conflict/no-write, A→B→A consuming 3 without effects, one concurrent version owner, actual non-owner denial, and caller/down retention proofs. No blocker or runtime wiring; T10 owns the nonfinal journal.
- **L25 — T9 committed; T10 starts:** `e65d408` holds its own reviewable 372-line code/test unit (377 additions with evidence). T10 is a new 063/down/focused test unit for the blocked journal, exact original event recovery and safe resolution with a final receipt under the same locks. No business effects, deployment, push or PR.
- **L26 — T10 candidate under independent audit:** baseline 062 RED (missing helper, SQLSTATE 42883, exit 1); after 063 GREEN 6/6 (exit 0) in isolated PG. Structural check passed; the candidate is 499 lines and does not touch 060–062 or workflow wiring. Parent flagged for review a same-byte reopened event transitioning from a version gap to a real seller/link blocker, terminal replay precedence over a new blocker diagnosis, and a competing active hold after a gap becomes ready. No commit; reviewer is checking those paths. Risk: item 4 (atomic sequencing and holds), item 2 (private recovery). Down boundary is helpers only, not journal or inbox data.
- **L27 — T10 independent audit blocked; scope sliced:** Independent 063 suite passed 6/6 (exit 0), but S4/S7 were blocked: an exact ready gap cannot become a real reopen blocker, changed diagnosis can override terminal replay, and a competing hold causes an internal exception. Preserve the three original draft artifacts byte-for-byte in `/tmp/crm-1-2c-t10-unsliced.YA4MBCGy`. T10 now implements the gap-only portion, including explicit locked eligibility before finalization and safe version conflict. T11 handles the legitimate gap→business-block transition, terminal replay precedence and audited transient recovery. Reuse prior tests without dropping the verified cases; each new slice needs its own RED/GREEN and independent proof. No commit or runtime wiring of the blocked combined patch.
- **L28 — Gap-only T10 candidate:** both targeted REDs reproduced (exit 1: unsafe ready-gap apply and internal P0001 on a competing slot). After separating readiness from eligible finalization, the focused disposable PG check passed 8/8 (exit 0; initial interface assertion corrected to observe the locked helper). The 459-line slice preserves structured rejects, exact hash, atomicity and ACL/down behavior; no business-block helpers or changes to 060–062 or workflows. Independent recheck pending. Risk: items 4 and 2. Down removes only 063 gap helpers; audit data remains.
- **L29 — T10 independently verified:** gap-only 063 bootstrapped 57 migrations after a successful same-host Node `pg` TCP probe and passed 8/8 once (exit 0). S4/S7, atomicity and the private ACL passed within scope. Confirmed ready-only no-write with false/NULL eligibility, safe competing-slot 409, exact hash and retained/recomputed gap, terminal replay, structured 062 rejection restoring the hold, real non-owner denial, and data-preserving down. T11's separately deferred business-block cases were not claimed. No runtime harness or deployment.
- **L30 — T10 committed; T11 starts:** `a432ac4` holds the independently verified gap-only review boundary (459 source/test lines, 468 additions with evidence). T11 is a separate 064/down/focused suite. Reproduce both remaining audit failures in the old draft, preserve terminal receipt replay before considering diagnosis, and allow a mature exact gap to become a new nonterminal business hold with original evidence intact. Recover only trusted, eligible transient blocks atomically; no business effects or wiring. No push, PR, or rollout.
- **L31 — T11 candidate:** old combined draft reproduced both targeted failures after correcting parameter typing (exit 1: incorrect `event_conflict` for mature gap diagnosis and terminal replay). Isolated 064 GREEN 8/8 (exit 0); structural check passed and 060–063/workflows are unchanged. The 521-line atomic business blocker/recovery plus its focused test exceed the target review size; keep a separate later review slice rather than divide tests from code. Down drops only 064 helpers. Risk: item 4 (locked atomic recovery), item 2 (private execution). Independent check pending; no commit, runtime changes or publication.
- **L32 — T11 independently verified:** exact 064 up/down/test passed S4/S7. Fresh PostgreSQL 16.13 TCP probe succeeded, `db:reset:test` applied 58 migrations (exit 0), and focused suite passed 8/8 once (exit 0). Confirmed mature-gap business block with old evidence, exact terminal replay precedence, no-write rejection, atomic authorized transient retry, permanent blocker, caller rollback, actual non-owner denial, and data-preserving down. Alternate-ID permanent hold uses the independently tested 061 slot classification; 064 review checked that combination statically. No runtime grants, routing or T4 eligibility claimed.
- **L33 — T11 committed; T2 starts:** `ff11ef0` is its own later review boundary (521 source/test lines, 525 additions including evidence). The 060–064 receipt and recovery foundation is complete locally. T2 starts with a bounded map of quote follow-up and opportunity/lease attribution before writing business effects, preserving existing ClickUp behavior and the no-take/no-transfer/no-extend rule. No push, PR, or deployment.
- **L34 — Quote scope mapped:** use exact live lead/opportunity/contact linkage or exact active CRM-only link; never infer a lease from the contact's latest lead, phone, or assigned seller. Only a directly attributed lead-keyed lease can safely use the existing notice contract without an additional durable attribution design. Existing final-send authorization does not check the specific quote claim; defer the exact ownership/token/message fence to T13 and keep all new behavior unwired until T5. New T2 is quote state and atomic receipt only; T12 tackles same-opportunity invalidation, same-holder eligibility and unchanged ClickUp behavior. No rollout.
- **L35 — T2 candidate under independent audit:** after fixing empty fixture catalogs, baseline 064 RED (missing wrapper, SQLSTATE 42883, exit 1); first 065 run reached fixture-level issues (handoff priority, client argument, savepoint role), then isolated GREEN 8/8 (exit 0). Scope and syntax checks passed; current 612-line candidate leaves all earlier migrations and workflows unchanged. Reviewer is checking the exact authority/predicate race and legacy writer lock ordering before any commit. No lease/notice/runtime behavior claimed. Risk: item 4 (locks/atomicity), item 2 (opportunity attribution), item 1 (guarded down).
- **L36 — T2 independent audit blocked:** green isolated 065 suite 8/8 (exit 0; 59 migrations and positive TCP probe), but the verifier showed a phantom cross-contact assignment: dispatcher completion writes `leads.crm_opportunity_id` without the lifecycle lock, and 065 can lock only rows already matching. Contact-pointer uniqueness does not cover that lead predicate. No final approval, commit or wiring. Map all existing writers and lock ordering before deciding the smallest correction; reproduce with two sessions. Evaluate the down guard against retained lifecycle receipts separately. No shared legacy actions or live changes authorized by this note.
- **L37 — Writer map and scope decision:** `04_complete_crm_event.sql` and its workflow mirror assign lead opportunity IDs, 058 links contact pointers, and 059 clears/restores identity through the backfill. A per-opportunity lock alone only delays a cross-contact overwrite; the writers must validate durable existing claim evidence under that lock while still allowing multiple leads of the same contact. Recommend a separate local prerequisite work unit with exact two-session tests and legacy differential checks; park contradictory or unprovable assignments for reconciliation after a CRM HTTP 200, without linking locally or retrying automatically. Await owner approval of this expanded shared-writer scope and disposition. No shared code/runtime changes.
- **L38 — 2026-12-01 — owner approves L37 scope:** “Si dale”. T14 opens as the prerequisite local work unit for the shared legacy writers before T2 can be committed. No push, PR, or live change.
- **L39 — T14 candidate under independent audit:** T2 renumbered to 066 so the guards land first as 065. RED on base: 6/7 new tests failed (two-session dispatcher↔link phantoms, dispatcher↔dispatcher, cursor evidence, abandon restore, helper missing); same-contact multi-lead legacy case passed. GREEN 7/7 (exit 0). 065 adds `crm_opportunity_claim_conflict` (live leads, contacts, lifecycle cursor contact) and `crm_lead_opportunity_claim_verdict` (opportunity lock → lead row → fresh-snapshot check), replaces 058 `crm_inbound_apply_contact_event` (opportunity lock before the contact row; equivalent check plus cursor) and 059 `crm_backfill_abandon` (UUID-ordered locks, whole abandon refused on conflict); `crm_backfill_start` only clears and is unchanged. 04 parks a conflicting CRM 200 as `local_identity_conflict` (response kept, lead untouched, no retry); mirror synced, parity and SQL references clean. New functions keep default EXECUTE like the legacy writers so the dispatcher role is unaffected. Full integration: 663 passed, 6 failed — the same 6 fail without 065 (stale 060/063 inventory assertions invalidated by 064/066); pre-existing follow-up, not T14. Risk: item 4 (locks), item 3 (shared legacy writer behavior). No commit until the verifier returns; no push, deploy, or workflow import.
- **L40 — T14 independently verified:** S5 PASS, S7 PASS, no blockers. Verifier diffed 058/059 bodies (only intended hunks; down restores both verbatim), ran a 14-case base-vs-new 04 differential (`cases=14 diffs=0`), up/down/up in a rolled-back transaction (shared DB unchanged), claim-guard suite 7/7, parity OK, full integration 663 passed / the same 6 base failures. Two/three-session probes found no phantom or deadlock; P2 (abandon waits for an uncommitted dispatcher claim, then refuses) and P3 (link + two-opportunity abandon + dispatcher, no deadlock) added as regression tests: suite 9/9 (exit 0). Finding outside T14 for T2/066: it locks `crm_contacts` FOR UPDATE then `chat-authority`, while 058 chat take/release take `chat-authority` then UPDATE `crm_contacts.ownership_version` (056) — possible lock-order inversion; reproduce with two sessions before committing T2.
- **L41 — T2 lock order corrected, re-audit pending:** reproduced both inversions with two sessions (RED: `deadlock detected` for a chat-authority holder that then updates the contact row — 056 trigger shape of 040/047/058/lead-chat-ownership 04 — and for a lead-row writer that then updates the contact row — ClickUp lead-chat-ownership 01/02 shape). 066 now locks live leads → chat-authority → crm_contacts (contact identity read unlocked to key the authority lock, then re-checked under the row lock: changed identity → `contact_mismatch`). Structural order test updated. T2 suite 10/10 and T14 suite 9/9 (exit 0); full integration 667 passed / the same 6 base failures. The L36 phantom is closed by T14 (`f9dcd79`). Independent re-audit of the whole T2 candidate pending; no commit yet.
- **L42 — T2 independently re-audited:** S2, S3, S4, S5 PASS for this slice, no blockers. Two-session probes P1–P4 (dispatcher/link vs 066 in both orders) serialized on the 065 opportunity lock and are now regression tests; D1–D4 (lead moved between opportunities, same-contact link/quote, two opportunities of one contact) showed no deadlock. Guarded down refused with evidence and dropped/recreated cleanly when empty (rolled-back transaction). Down message corrected to "066". T2 suite 14/14 (exit 0); full integration 667 passed / the same 6 base failures. Notes: identity checks precede `hold_gap`, so a gap event with bad identity answers 422/409 without a journal entry (confirm at T5 wiring); `crm_backfill_start` updates leads without id ordering (theoretical deadlock with 066, one-off admin step; follow-up candidate). Pre-existing follow-up: refresh stale 060/063 inventory assertions.
