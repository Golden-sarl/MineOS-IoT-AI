# AI layer — specification

Doc: GAR-IT-001 Rev 01 (DRAFT)

## 0. Hard rules (enforced in the database, not just in code)

| Rule | Enforcement |
|---|---|
| AI writes only to `iot.alarms`, alert queues (`iot.alert_queue`), and draft work requests (`iot.ai_draft_workrequests`), plus its own audit rows in `iot.ai_outputs` | role `iot_ai`: INSERT-only on those four tables, SELECT-only on secure views, no UPDATE/DELETE anywhere (migration 3 grants). RLS policy forces `raised_by = 'ai'` on alarms |
| AI never edits posted records | no grant on `iot.field_entries` or any `fin.*`, `ims.*`, `maint.*` table. Draft work requests become `maint.workrequest` only via the maintenance module in status `draft` (A6) |
| Every output stores model, inputs, confidence, reviewer | `iot.ai_outputs` (content immutable; review fields settable once, by a human via API). `alarms.raised_by = 'ai'` requires `ai_output_id` (CHECK). Each stored output also emits `ai.*` events so the central audit trail receives it (A11) |
| No hard-coded limits | all bands and tolerances from `iot.fn_threshold()`; maker-checker applies |
| Rights respected | batch jobs run per site with `app.site_ids` set to that one site. The assistant runs as the caller (section 5) |
| Human in the loop | alarms and drafts are proposals. A supervisor accepts or rejects (`/ai/outputs/{id}/review`). Rejections feed threshold/model tuning, they do not auto-edit anything |

"Model" in the audit record means the algorithm or LLM id, e.g. `dac-trailing-mean/1.0`, `sc-baseline-mad/1.0`, `claude-…` for the assistant. Rules and statistics are used wherever they are enough; an LLM is used only where language is the job (reports narrative, assistant).

## 1. Days-of-cover forecasting (acid, diesel, spares)

- Inputs: stock on hand (tank level for acid/diesel, `ims` balance for spares), trailing consumption from `iot.v_readings_1d` and posted `ims` movements, optional open purchase orders with due dates.
- Method v1: `days_of_cover = on_hand / forecast_daily_use`, where forecast use is a trailing-window mean (window length is a setting `stock.cover_window_days`) with a day-of-week/plan adjustment only when approved. Confidence = f(window completeness, coefficient of variation); stored 0..1.
- Output: one `ai_outputs(kind='days_of_cover')` per item per run; `rag` computed against `fn_threshold('stock.days_of_cover','red'|'amber')`: **red below 7 days, amber below 15 days** (spec values, seeded pending approval). Red/amber insert an `iot.alarms(type='days_of_cover', raised_by='ai')` and an `alert_queue` row (route `ims.stock.cover`).
- Spares: per item master code with a setting for criticality; items without a consumption history return `confidence = 0` and no RAG (never a fake green).
- Runs: hourly for tanks, daily for spares; also on `ims.movement.requested`.

## 2. Anomaly detection

| Rule | Check | Output |
|---|---|---|
| `anomaly.diesel_specific_consumption` | litres issued vs generator run hours vs generator kWh in the same window. Baseline = rolling median of litres/kWh with MAD band; flags `abs_pct_gt` per setting, plus litres issued with no run-hours or kWh | alarm (red), evidence: window, litres, hours, kWh, baseline |
| `anomaly.flow_vs_level` | cumulative dosing flowmeter volume vs tank level drop (corrected for deliveries and temperature) | alarm (red) |
| `device.silent` | produced by the deterministic alarm engine (not AI) | alarm |
| `device.stuck` | value unchanged within tag resolution while the related asset is running; also flatline at plausible min/max | alarm (red) |

AI additions are advisory and carry confidence. The deterministic rules (silent, threshold, missing entry) stay in the alarm engine so they work with the AI service down.

## 3. Predictive maintenance

- Inputs: `maint.meters.run_hours` (via `maint.meter.read`), vibration RMS trend, power draw drift vs the asset's own baseline.
- Triggers: run hours since last service above the PM interval setting; vibration slope or level above approved setting; power draw drift above approved setting; or a model score above `pdm.score`.
- Output: `ai_outputs(kind='predictive_maintenance')` + `ai_draft_workrequests` (deduped per asset + rule while `queued`) + alarm (amber/red). The maintenance module turns the draft into a **draft** `maint.workrequest`; a planner approves. The AI never creates an approved or scheduled work order.

## 4. Auto-generated daily production and mining reports

- Read-only from the **reporting store** (cloud mirror of `iot.v_readings_1h/1d`, `v_field_effective`, posted ERP summaries). Generated after shift close and at day close.
- Numbers come from SQL, never from the model. A language model may only write the headline sentence per section from the figures passed to it, and the figures are stored beside the text so a reviewer can check them.
- RAG per section: each KPI compares to an approved target/limit setting. A missing setting shows grey "no limit set", not green.
- Output: `ai_outputs(kind='daily_report')`; MineVue renders it. Corrections to underlying data produce a new report version (reversal + new entry principle), the old one stays.

## 5. Natural-language assistant for MineVue (read-only)

- Architecture: LLM with a fixed set of **read-only tools** that call the same `/api/v1` GET endpoints / secure views, **using the caller's access token**. So the rights chain (profile/module/action/site/area/shift/device) applies exactly as for that user, and a question outside their rights returns the same 403, not a smarter workaround.
- No write tool exists in the tool list. No SQL generation against base tables. Tool arguments are validated against the OpenAPI schemas.
- Answers must cite the view and time range. If a tool returns 403 or no data, the assistant says so.
- Prompt-injection stance: data returned by tools (alarm text, device names, report text) is untrusted; it is passed as data fields, and tool results cannot add tools or change scope.
- Every answer is stored as `ai_outputs(kind='assistant_answer', requested_by=user)` with the question, tools called and sources. Retention follows the audit trail policy.

## 6. Quality gates before an AI feature goes live

1. Backtest on at least the parallel-run period data; record precision/recall for anomaly rules and MAPE for cover forecasts (targets to be set by the IoT owner, none invented here).
2. Shadow mode first (outputs stored, no alarms, no alert queue) for a site-agreed period.
3. Review loop: reviewer decisions are reported weekly; a rule with a high reject rate is switched off by setting, not by code change.
4. Kill switch: a Control Centre setting per kind and site (`ai.<kind>.enabled`, default false), maker-checker.

## 7. Rev 01 additions

- **AI summary on work orders**: read-only summary of a work order's history and linked readings, in MineVue and mobile, respecting the rights matrix; stored as `ai_outputs(kind='assistant_answer')` with sources.
- **Daily reports** draw on weighbridge, historian and lab (LIMS) data from the reporting store.
- **Reviewer**: for each AI output the reviewer (user, time, decision) is recorded in the audit trail; alarms and drafts stay proposals until a human acts.
- **AI-assisted code** is allowed; it is reviewed like any other code and the pull-request author owns it.
- **Phase**: AI items 1 to 3 start in Phase 4 once the underlying fields are device-fed; items 4 and 5 are Phase 5 (analytics and AI assistants).
