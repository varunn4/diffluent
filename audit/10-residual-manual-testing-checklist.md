# 10 — Residual Manual Testing Checklist

Only checks requiring live Atlassian infrastructure, separate authenticated user logins, visual inspection, or real Rovo execution remain manual:

1. **Confluence App Installation (Varunn PowerShell):**
   - Run `forge install -p Confluence -s one-atlas-zivd.atlassian.net -e development` and confirm `read:page:confluence` is active.
2. **Multi-Account Governance & Roles (`one-atlas-zivd.atlassian.net`):**
   - Verify `Maker ≠ Checker ≠ Approver` across distinct Atlassian logins (`ADMIN`, `MAKER`, `CHECKER`, `APPROVER`, `BUSINESS_RULE_OWNER`, `TECHNICAL_OWNER`).
   - Approve `governance.ruleActivationMode = STANDARD_TWO_PERSON` and `BL01`–`BL07` under Swetha's login + `TECHNICAL_OWNER` under Varunn's login.
3. **Live `M16` Concurrent Reservation & `KVS` Persistence:**
   - Execute `reserveResources`, `bindReservation`, `consumeReservation`, and `cancelReservation` against `DEMO-SNAP-002` and verify persistence across browser reload (`F5`).
4. **Live `M18`/`M26` Jira & Confluence Integration:**
   - Run `generateExecutionPlan` + `dispatchOutboxNow` and confirm real Jira issue creation + `reconcileOutboxNow`.
   - Run `pinEvidence` on a Confluence page and verify drift detection.
5. **Live `M25` Native Rovo Execution (`v3.0.0`):**
   - In Rovo Chat on `one-atlas-zivd.atlassian.net`, invoke `Get business context`, `Get decision status`, `Explain approval routing`, `Prepare decision draft` (confirming it stays `PENDING` until confirmed in Diffluent UI), and `Request governance action` (confirming refusal).
6. **Visual Check (`M27` Ribbon Logic V1.0):**
   - Confirm Forest Green sidebar, Warm Ivory workspace, Decision Ribbon stages, and lavender Rovo card render cleanly without layout overlap.
