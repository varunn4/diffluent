# 03 — Detailed Defect Register

## DEF-AUDIT-01 (P1 — High | Demonstration Blocker)
- **Affected Module:** `M05` Decision Intake & Custom UI (`frontend/src/operations.ts`, `src/services/m05-decision-intake.ts`)
- **Relevant Requirement:** Swetha 2026-12-19 UX clarification #4 (normal currency units) & `M05` decision intake usability.
- **File & Lines:** `src/services/m05-decision-intake.ts:10` (`SUPPORTED_DECISION_TYPES`), `frontend/src/operations.ts:195-198` (`saveDecisionDraft`).
- **Intended Behaviour:** Business users select valid decision types without guessing lowercase internal keys, and enter monetary amounts in normal currency units (rupees).
- **Actual Behaviour:** `typeKey` is a free-text input requiring exact lowercase `'procurement'` (`PROCUREMENT`/`PURCHASE` fail), and `saveDecisionDraft` still requires `unitPriceMinor` and `payments[].amountMinor` in minor units (paise), unlike `setApprovalAuthority` / `recordCashObligation` / `proposeParameterChange`.
- **Business Impact:** Caused immediate friction during Swetha's live testing (`Unsupported decision type: PROCUREMENT`).
- **Recommended Correction:** Make `typeKey` a `select` dropdown (`['procurement']`) in `frontend/src/operations.ts` and support normal currency units (or clear conversion) for `saveDecisionDraft` after updating `tests/workstream-k-ui.test.mjs` K4.

## DEF-AUDIT-02 (P2 — Medium | Demonstration Concern)
- **Affected Module:** `M01`, `M04`, `M15`, `M27` (`frontend/src/operations.ts`)
- **File & Lines:** `frontend/src/operations.ts:101, 136, 142, 246` (`saveOrgDraft.units`, `proposeParameterChange.value`, `savePolicyDraft.policy`, `setApprovalAuthority.scope`).
- **Intended Behaviour:** Business-facing configuration screens provide intuitive forms, dropdowns, and guided inputs rather than raw JSON.
- **Actual Behaviour:** These 4 operations still use `type: 'json'` textareas requiring manual JSON syntax.
- **Recommended Correction:** Add structured sub-fields / form builders in `frontend/src/` that serialize to the exact backend JSON payloads without altering backend contracts.

## DEF-AUDIT-03 (P2 — Medium | Codegeist / Production Verification Blocker)
- **Affected Modules:** `M16`, `M18`, `M25`, `M26` (Live Forge Platform)
- **File & Lines:** `manifest.yml:176-215`, `src/repositories/kvs-repository.ts`, `src/governance/m16-reservation.ts`, `src/integrations/forge-atlassian-transport.ts`.
- **Intended Behaviour:** Live execution of `ForgeEntityReservationStore`, KVS chunking, Jira outbox dispatch, Confluence `read:page:confluence` evidence pinning, and all 8 `v3.0.0` Rovo actions on `one-atlas-zivd.atlassian.net`.
- **Actual Behaviour:** Unit-tested with in-memory/mocked transports (`243/243` pass); live `v3.0.0` end-to-end verification and `forge install -p Confluence` execution are still pending.
- **Recommended Correction:** Run `forge install -p Confluence -s one-atlas-zivd.atlassian.net -e development` and execute `docs/live-verification.md`.

## DEF-AUDIT-04 (P3 — Low | Post-Hackathon Enhancement)
- **Affected Module:** `M27` Custom UI (`frontend/src/render.ts`)
- **Intended Behaviour:** Dedicated analytical visualizations/charts alongside Ribbon Logic cards.
- **Actual Behaviour:** Renders generic structured tables and key-value panels (real backend data, no hardcoded values).
- **Recommended Correction:** Add lightweight SVG/HTML charts for cash-projection curves and stock trajectories.
