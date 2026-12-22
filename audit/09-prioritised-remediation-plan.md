# 09 — Prioritised Remediation Plan

## 1. Mandatory Before Demonstration / Codegeist Submission
1. **Fix `DEF-AUDIT-03` (Live Platform Verification):**
   - Run `forge install -p Confluence -s one-atlas-zivd.atlassian.net -e development`.
   - Complete live end-to-end verification on `one-atlas-zivd.atlassian.net` (Swetha's parameter/rule approvals, decision intake → analysis → Rovo → approval → `reserveResources` → Jira outbox → Confluence evidence → revalidation/recovery) and record results in `docs/test-evidence.md`.
2. **Fix `DEF-AUDIT-01` (`M05` Decision Draft UX):**
   - Change `saveDecisionDraft.typeKey` in `frontend/src/operations.ts` from free text to `select` (`['procurement']`) so users cannot mistype `PROCUREMENT`/`PURCHASE`.
   - Convert `saveDecisionDraft` monetary inputs (`unitPriceMinor`, `payments[].amountMinor`, or provide rupee inputs) so business users do not calculate paise manually (update `tests/workstream-k-ui.test.mjs` K4 accordingly).

## 2. Recommended Usability Improvements (`DEF-AUDIT-02`)
- Replace raw `json` fields in `frontend/src/operations.ts` (`proposeParameterChange.value`, `savePolicyDraft.policy`, `saveOrgDraft.units`, `setApprovalAuthority.scope`) with structured form fields / parameter-type helpers.

## 3. Post-Hackathon Production Enhancements (`DEF-AUDIT-04`)
- Add dedicated SVG/HTML analytical charts for cash projection headroom, stock trajectories, and scenario comparisons in `frontend/src/render.ts`.
- Add `docs/master/` copies of the authoritative `.docx` specifications into the repository (or an internal spec index) for self-contained traceability.
