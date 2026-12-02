# Go-live gate

Doc: GAR-IT-001 Rev 01 (DRAFT) · from the master prompt, section 14. **All items must pass** before a module or site goes live. Status column is honest: nothing below has passed yet.

| # | Gate item | Evidence required | Where specified | Status |
|---|---|---|---|---|
| 1 | Sign-in through GAR identity | Keycloak realm login for every role; no local accounts | security doc 2, OpenAPI `keycloak` scheme | Not tested |
| 2 | Rights and segregation of duties | T-SEC-05 to 09, 15 to 18 pass; HR record required | tests B, E | Not tested |
| 3 | Brand tokens | UI review T-UI-01 against GAR design tokens (palette in the brand package); report and documents use brand templates | brand zip, report docx | Report done; UI not built |
| 4 | Master codes, events and reporting store | one master code per thing; events named domain.entity.action; MineVue reads only `rpt` (freshness alarm T-DAT-15) | nats/, db/, security doc 7 | Designed; not built |
| 5 | Offline resync without duplicates (link-cut test) | T-OFF-01 to 04, 12 | tests A, E | Not tested |
| 6 | Cloud switch within RTO 30 min / RPO 5 min | timed drill record T-SEC-14 | runbook 6 | Not tested |
| 7 | Security: no inbound ports, pen test | T-SEC-01 to 04, 19; pen test report | security doc | Not tested |
| 8 | Audit trail | who, what, before, after, when, device on every change; AI outputs with model, inputs, confidence, reviewer | `iot.ai_outputs`, standard columns (migration 4) | Designed; SQL passes local tests, not staging |
| 9 | Backup restore | monthly restore test T-BKP-01, immutable copy verified | runbook 11 | Not tested |
| 10 | Training and runbook | runbook reviewed by site supervisors; trained users sign-off; named owner for every module | runbook, OWNERS.md | Runbook drafted; owners not named |

Per-field cutover gate (sensor go-live, separate from the table above): 4 weeks within tolerance, with gap report, approved by a second person (`iot.fn_cutover_ready`).
