# Implementation Tracker

| Module | Status | Dependencies | Tests | Blockers |
|---|---|---|---|---|
| Phase 0 (Foundation) | DONE | None | `npm run typecheck` PASS | None |
| Phase 1A (Forge Feasibility) | LIVE INTEGRATED | Phase 0 | Custom UI, KVS + F5, Identity, Jira `KAN-4`, Rovo `rovo-ping-fn` PASS | None |
| Phase 1B (Atomic Storage) | LIVE PROVEN (`kvs.transact()` + Custom Entities) | Phase 1A | Rollback & Concurrent CAS PASS | None |
| Phase 1C (Architecture Foundation) | IMPLEMENTED & UNIT-TESTED | Phase 0 | `npm test` PASS | None |
| Phase 2 (M01–M06) | IMPLEMENTED, UNIT-TESTED & WIRED | Phase 1C, 2A | `phase2ab`, `phase2c`, `phase2d` PASS | Live Forge KVS UI smoke test after redeploy |
| Phase 3 (M07–M14) | IMPLEMENTED & UNIT-TESTED | Phase 2 | `phase3` Master Golden Fixture PASS | BL01/BL02/BL03/BL06 pending Swetha's formal approval |
| Phase 4 (M15–M18) | IMPLEMENTED & UNIT-TESTED | Phase 3, Phase 1B | `phase4` concurrency & lifecycle PASS | Live M16 ForgeEntityPoolAdapter E2E deploy |
| Phase 5 (M19–M24) | IMPLEMENTED & UNIT-TESTED | Phase 4 | `phase5` recovery & passport PASS | BL05 pending Swetha's formal approval |
| Phase 6 (M25–M27) | IMPLEMENTED, WIRED & UNIT-TESTED | Phase 2–5 | `phase6` + `e2e-journey` (23/23 PASS) | Deploy updated v2.2.0 bundle to `development` |

## V0.3.1 business clarifications (17 Dec 2026)

Status vocabulary: NOT STARTED / IN PROGRESS / BLOCKED BY BUSINESS DECISION / BLOCKED BY PLATFORM /
IMPLEMENTED / TESTED / VERIFIED. Nothing below is VERIFIED: there is no live Forge evidence, and
no rule is registered or activated.

| Item | Status | Where | Tests | Not yet done |
|---|---|---|---|---|
| C9 rule statuses (business approval / implementation / technical validation / activation) | TESTED | `business-rule-registry.ts`, `engines/registry.ts` | `v031` C9 ×2, `checkpoint1` A2 | `IMPLEMENTED_RULE_VERSIONS` is empty: no rule version is fully implemented yet, so none can be activated |
| Item 10 configurable parameters | TESTED | `services/m04-parameters.ts`, resolvers `listParameters` … `rejectParameterChange` | `v031` item 10 ×3 | No UI. Revalidation writes Passport events, advances the policy epoch and blocks reservation/execution until independent revalidation (DEC-007); it does not move decisions to STALE |
| C1 D03 amounts + PO reconciliation | TESTED | `m03-ingestion.ts`, `engines/finance/po-reconciliation.ts`, `m02-business-twin.ts` | `v031` C1 ×3 | The cash engine does not consume `poReconciliation` yet (cash pipeline, Phase B3) |
| C2 D08 demand history | TESTED | `m03-ingestion.ts`, fixture `SYNTHETIC_CSV_D08_DEMAND_HISTORY` | `v031` C1/C2, C2 | No resolver yet assembles D08 + verified outcomes into an M10 run |
| C3 forecasting split, floor, tree | TESTED | `engines/forecast/m10-forecasting.ts`, `learning/m24-learning.ts` | `v031` C3 ×3, `phase5` | Rolling-origin backtesting (Q6) |
| C4/C5 stock-out classification and safety-stock policy | TESTED | `engines/operations/m08-stockout.ts` | `v031` C4/C5 ×3 | Not wired into M17/M19 execution gating (needs the persisted analysis pipeline, Phase B3) |
| C6 repair ranking | TESTED | `engines/repair/m12-repair.ts`, `m11-collision.ts` | `v031` C6 ×2, `phase3`, `e2e` | GP per candidate must be supplied by the caller (from M07); no pipeline does this yet |
| C7 gross profit | TESTED | `engines/finance/m07-gross-profit.ts` | `v031` C7 ×3 | Returned units are tracked as pending treatment and make GP unavailable until Swetha answers H (DEC-007) |
| C8 linked decisions | TESTED | `services/m05-decision-links.ts`, M05, M13 `CTRL-LINKAGE`, M15 aggregation | `v031` C8 ×2 | Authority tiers, delegation and escalation routing (Q7) are still not modelled |
| Q1 cash foundation (90-day horizon, AR fallback, restricted cash) | NOT STARTED | — | — | Needed before BL01 V0.3 can be declared implemented |

## Checkpoint 1.0 — DEC-007 safeguards (17 Dec 2026)

Nothing below is VERIFIED (no live Forge run). No rule is registered or activated; nothing is committed or deployed.

| Item | Status | Where | Tests | Not yet done |
|---|---|---|---|---|
| 1 Forecast safeguards accepted; bias = mean(actual − prediction) | TESTED | `m10-forecasting.ts`, `m04-parameters.ts` catalogue notes | `checkpoint1-0` bias | Rolling-origin backtesting (Phase 3) |
| 2/I Three distinct people per rule version | TESTED | `business-rule-registry.ts` `activate`, `isActiveRecord` | `checkpoint1-0` I ×2, `v031` C9 | — |
| 3/K NEEDS_REVALIDATION + independent revalidation | TESTED | `m04-parameters.ts` policy epoch; `m17-lifecycle.ts` gate, `recordRevalidation`, `getRevalidationStatus`; resolvers | `checkpoint1-0` 3/K ×3 | `analysisRef` is checker-attested; it is not yet checked against a stored analysis (Phase B3 pipeline). M16 can still place a hold while revalidation is outstanding; the RESERVED and EXECUTING transitions are blocked. Every approved parameter change (any key or scope) requires revalidation of every unexecuted decision |
| 4 D05 amount not assumed to be the PO value | TESTED | `po-reconciliation.ts` `valueConfirmed`, `PO_VALUE_UNCONFIRMED`; M02 | `checkpoint1-0` 4, `v031` C1 | BLOCKED BY BUSINESS DECISION for the meaning of D05 `outstandingMinor` (Swetha, J) |
| 5 D06 confirmation explicit or mapped | TESTED | M03 `confirmationStatus`; M04 `demand.d06ConfirmationMapping`; M02 position fields; M08 three-state confirmation | `checkpoint1-0` 5 ×3 | No pipeline yet builds M08 orders from snapshot positions (Phase B3) |
| 6 No universal safety-stock default | TESTED | M04 catalogue; `resolveSafetyStockPolicy`; M08 `SAFETY_POLICY_NOT_CONFIGURED` | `checkpoint1-0` 6 ×2, `v031` item 10 | Each organisation must configure its policy through M04 |
| Returned inventory tracking | TESTED | `m07-gross-profit.ts` RETURN transaction | `checkpoint1-0` returns | BLOCKED BY BUSINESS DECISION for treatment of returned units, including non-resaleable goods (Swetha, H) |
| E reservation `requiredDate`; G horizon source; D09 FX rates | NOT STARTED | — | — | Phase 1.1, after review of Checkpoint 1.0 |

