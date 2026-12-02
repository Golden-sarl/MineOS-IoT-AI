# API service-level tests

Doc: GAR-IT-001 Rev 01 (DRAFT)

59 tests (Node built-in test runner, no framework) for the behaviour that the OpenAPI spec and the design pack promise: idempotency and offline retries, fail-closed rights, maker-checker, reversal-only corrections, the parallel-run cutover gate, AI audit and review, a read-only assistant, overrides. Response bodies are validated against `components.schemas` of `api/openapi.yaml`, so a drift between spec and service fails a test.

## Two modes

| Mode | How | What it proves |
|---|---|---|
| **Mock (default)** | `npm install` then `npm test` | The tests themselves, and that the spec is self-consistent. `mock/server.js` is an in-memory stand-in written from the spec. **It is not the product.** |
| **Real service** | `BASE_URL=https://edge.site-a.local/api/v1 TOKENS_JSON='{...}' SITE_A=<uuid> SITE_B=<uuid> npm run test:real` | The real NestJS service against the same tests. Not run yet: the service does not exist. |

For a real service provide four identities in `TOKENS_JSON`: `alice` (operator and maker, site A), `bob` (supervisor and checker, site A), `carol` (site B only), `nobody` (no rights); each as `{"token":"<jwt>","user":"<uuid>"}`. Tests that need the mock's `/__test/*` helpers (seeding alarms and stock, state hash) skip themselves against a real service; give the real service seed data or replace those helpers.

## Coverage (IDs from `tests/test-plan.md`)

| Spec file | Tests | Plan IDs |
|---|---|---|
| `01_contract` | basics, correlation id, languages, schemas, alarms | T-SEC-05, spine items |
| `02_idempotency` | replay, same key different body, phone retries, batch replay | T-OFF-04, 05, 06, 09 |
| `03_rights` | no rights, other site, cross-site writes | T-SEC-05, 06 |
| `04_fields` | source switch, maker-checker, import fields, reversal-only | T-DAT-05, 14, T-SEC-09, 18 |
| `05_parallel_run` | 28 to 56 days, shadow values, gap report, cutover gate | T-DAT-05, 06, 11, T-SEC-18 |
| `06_thresholds_overrides` | maker-checker thresholds, overrides | T-SEC-09, 15 |
| `07_ai` | days of cover RAG, audit record, review once, read-only assistant | T-AI-01, 04, T-SEC-12 |

## How these tests were checked

They pass against the mock (59 of 59). They were also run against a deliberately broken mock (cutover gate off, reading de-duplication off, maker-checker off): 4 of them failed as they should, then the mock was restored. That shows the tests can fail; it does not show the real service is correct.

## Not covered here

Offline link-cut under load, MQTT and NATS paths, the PostgreSQL rules (covered by `tests/sql`), pen testing, UI and languages beyond the `Accept-Language` header.
