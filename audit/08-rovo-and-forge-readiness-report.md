# 08 — Rovo and Forge Readiness Report

## Manifest & Handler Verification (`manifest.yml` ⇄ `src/index.ts`)
- **Runtime:** `nodejs22.x` (`tsconfig.json` `CommonJS` / `Node`, extensionless relative imports; `forge lint` passed with 0 issues on `v3.0.0`).
- **Modules Declared & Exported:**
  - `jira:globalPage` (`phase1a-ui` → `frontend/dist`, resolver `index.handler`)
  - `rovo:agent` (`diffluent-phase1a-agent` / **Diffluent Agent**) with `8` actions: `ping-action` (`rovoPing`), `get-business-context` (`rovoGetBusinessContext`), `get-decision-status` (`rovoGetDecisionStatus`), `explain-approval-routing` (`rovoExplainApprovalRouting`), `get-data-requirements` (`rovoGetDataRequirements`), `prepare-decision-draft` (`rovoPrepareDecisionDraft`), `prepare-decision-submission` (`rovoPrepareDecisionSubmission`), `request-governance-action` (`rovoRequestGovernanceAction`).
  - `scheduledTrigger` (`diffluent-outbox-trigger` → `index.outboxScheduledRun`, `fiveMinute`).
- **Scopes:** `read:jira-user`, `read:jira-work`, `write:jira-work`, `read:page:confluence`, `storage:app`.

## Native Rovo & Entitlements
- Uses Atlassian's native Forge `rovo:agent` and `action` modules only — **no external LLM APIs, no API keys, and no paid third-party AI dependencies**.
- All Rovo reads/writes derive identity from `platformInvocationContext(context)` (never payload).
- Prepared writes (`prepare-decision-draft`, `prepare-decision-submission`) persist a `PENDING` confirmation (`15` min TTL) requiring explicit same-user confirmation in Diffluent UI; governance actions are refused by `rovoRequestGovernanceAction`.

## Platform Readiness Status
- **Deployed on Jira:** `v3.0.0` deployed and upgraded on `one-atlas-zivd.atlassian.net` (Rovo-enabled developer demo site).
- **Remaining Platform Actions:** Run `forge install -p Confluence -s one-atlas-zivd.atlassian.net -e development` and execute live verification (`docs/live-verification.md`).
