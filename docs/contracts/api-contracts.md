# API Contracts

Contracts will be documented here as each module's input/output schemas and Forge resolver endpoints are defined.

## Shared Contracts
- `Money`: `{ amountMinor: number; currency: string }` (integer minor units only)
- `DiffluentError`: `{ code: ErrorCode; message: string; details?: Record<string, unknown> }`

## Phase 2–6 Forge Resolver Endpoints (`src/index.ts`)
- `saveOrgDraft` (M01) -> `Result<OrgProfile>`
- `stageCsvBatch` (M03) -> `Result<ReportBatch>`
- `publishSnapshot` (M02) -> `Result<BusinessSnapshot>`
- `saveDecisionDraft` (M05) -> `Result<DecisionVersionRecord>`
- `getCommandCentre` (M27) -> `Result<CommandCentreView>`
- `rovoGetContext` (M25) -> `Result<RovoActionResponse>`
- `getIdentity`, `writeStorage`, `readStorage`, `listProjects`, `createTestIssue`, `phase1bTestAtomicity` (Phase 1A/1B)

## V0.3.1 data contracts (17 Dec 2026)

Optional columns follow the required columns in any order. A blank optional cell means
**unknown** (never zero); `0` is a confirmed zero.

| Report | Required columns | Optional columns |
|---|---|---|
| D03_PAYABLES | `invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor` (**two columns added**, C1) | `lineId`, `disputedMinor` |
| D05_OPEN_PO | unchanged | `freightMinor`, `purchaseDiscountMinor`, `nonRecoverableTaxMinor`, `currency` |
| D06_SALES_DEMAND | unchanged; `priceMinor` is net of GST and discounts | `criticality`, `expectedReturnsQty`, `confirmationStatus` (`CONFIRMED` / `UNCONFIRMED`; blank = unknown, DEC-007) |
| D08_DEMAND_HISTORY (**new**, C2) | `sku,locationId,weekStart,qty,unit,source` (`weekStart` is a Monday; `source` is `UPLOAD` or `SYNTHETIC`) | — |

* A repeated record key in one file is quarantined:
  * D03: the invoice ID;
  * D08: SKU + location + week.
* The D03 canonical ID is now `AP:<invoiceId>`. `poId` is the link used by reconciliation.

## V0.3.1 resolvers

| Resolver | Role | Purpose |
|---|---|---|
| `activateBusinessRule` | BUSINESS_RULE_OWNER | Explicit activation of an approved, implemented and (where required) technically validated rule version |
| `listParameters`, `getParameterHistory` | any role | Parameter catalogue, settings and history |
| `proposeParameterChange` | BUSINESS_RULE_OWNER | Propose a value: `{ key, value, locationId?, sku?, reason, evidenceRef, expectedVersion }` |
| `approveParameterChange`, `rejectParameterChange` | a different BUSINESS_RULE_OWNER | Independent approval; approval writes Passport events and returns decisions needing revalidation |
| `scanDecisionLinks` | MAKER, CHECKER | Record declared links and raise detected potential links |
| `listDecisionLinks` | any role | Links touching a decision |
| `reviewDecisionLink` | CHECKER, independent of both makers | Confirm or reject a link (a detected link needs a basis and reference) |

| `getDecisionRevalidationStatus` | any role | `{ decisionId }` → `NEEDS_REVALIDATION` / `CURRENT` / `NOT_APPLICABLE`, validated and current policy epoch, last revalidation evidence (DEC-007) |
| `recordDecisionRevalidation` | CHECKER, not a maker of the decision | `{ decisionId, decisionVersion, analysisRef, policyEpoch, expectedVersion }`; version and epoch must be current; the stage is unchanged |

Parameter values are `{ kind: 'DURATION', duration: { amount, unit: 'DAYS'|'WEEKS'|'MONTHS' } }`,
`{ kind: 'ENUM', value }` or `{ kind: 'ORDERED_LIST', values }`.

`saveDecisionDraft` also accepts:

* `declaredLinks: [{ decisionId, basis, reference }]`, where `basis` is one of `LINKED_REQUEST`,
  `CONTRACT`, `PROJECT` or `COMMON_ECONOMIC_PURPOSE`;
* `requestRef`, `contractRef` and `projectRef`.

## Checkpoint 1.0 data changes (DEC-007)

* **Snapshot `DEMAND` positions** gain:
  * `demandConfirmation`: `CONFIRMED` / `UNCONFIRMED` / `UNKNOWN`;
  * `demandConfirmationSource`: `SOURCE` / `APPROVED_MAPPING` / `NONE`.
* **The snapshot** gains `demandConfirmationMapping` when an approved mapping was applied.
* **`poReconciliation` lines** gain `valueConfirmed` and `sourceAmountMinor`.
  * `poAmountMinor` is null unless the value is confirmed.
  * `uninvoicedMinor`, `claimMinor` and `overInvoicedMinor` are null when the PO value is unconfirmed and invoices are matched.
  * Such lines raise the `PO_VALUE_UNCONFIRMED` exception.
* **M04 parameters:**
  * `stock.safetyStockPolicy` has no default;
  * new parameter `demand.d06ConfirmationMapping` (`ROWS_ARE_CONFIRMED_ORDERS` / `ROWS_ARE_UNCONFIRMED`), with no default.
* **M08 orders** use `confirmation` (three states) in place of the boolean `confirmed`.
  * `safetyStockPolicy` may be absent; it is then reported as `SAFETY_POLICY_NOT_CONFIGURED`.
* **The M07 gross-profit engine** accepts `RETURN` transactions: `originalSaleTxnId`, `qty`, `condition`.
  * Results list `returnedUnitsPendingTreatment`.
* **Lifecycle records** gain `validatedPolicyEpoch` and `revalidation`.
  * History events may have `eventKind: 'REVALIDATION'`.

## Resolver inventory (18 Dec 2026)

There are 116 resolvers. Every one is registered through `defineAuthed` in `src/index.ts`:
- Tenant, actor and roles are derived on the server from the Forge context and the role store.
- Caller-supplied identity, role or rule flags are never trusted.
- The only exception is `bootstrapTenantAdmin`. It uses `resolver.define` and checks site administration itself.

Every resolver returns `Result<T>`: `ok`, `data`, `version`, `traceId`, or on failure `code` and `issues`.

The table below is generated from the UI catalogue, `frontend/src/operations.ts`. `tests/workstream-k-ui.test.mjs` checks that catalogue against `src/index.ts`.

Column meanings:
- **Kind:** `read` or `write`.
- **Notes:**
  - *idempotent*: the UI sends an idempotency key for each attempt.
  - *two-click confirm*: a governance-significant write that needs a second, explicit click.
  - *row action*: the operation is reached only from a listed row.

### Inputs

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `confirmRoleGrant` | Access | write | targetActorId, role, expectedVersion | two-click confirm |
| `grantRole` | Access | write | targetActorId, role, scopeUnitIds?, orgId? | idempotent |
| `listGrants` | Access | read | — | — |
| `revokeRole` | Access | write | targetActorId, role, expectedVersion | two-click confirm |
| `whoAmI` | Access | read | — | — |
| `activateBusinessRule` | Business rules | write | ruleId, ruleVersion, evidenceRef, expectedVersion | two-click confirm |
| `getBusinessRuleHistory` | Business rules | read | ruleId | — |
| `getBusinessRuleStatus` | Business rules | read | — | — |
| `recordBusinessRuleDecision` | Business rules | write | ruleId, ruleVersion, decision, evidenceRef, notes?, expectedVersion | two-click confirm |
| `recordTechnicalAcceptance` | Business rules | write | ruleId, ruleVersion, verificationRef, expectedVersion | two-click confirm |
| `revokeBusinessRule` | Business rules | write | ruleId, reason, evidenceRef, expectedVersion | two-click confirm |
| `approveParameterChange` | Configuration | write | key, locationId?, sku?, sourceId?, counterpartyId?, expectedVersion | two-click confirm |
| `getParameterHistory` | Configuration | read | key, locationId?, sku?, sourceId?, counterpartyId? | — |
| `listParameters` | Configuration | read | — | — |
| `proposeParameterChange` | Configuration | write | key, locationId?, sku?, sourceId?, counterpartyId?, value, reason, evidenceRef, expectedVersion | — |
| `rejectParameterChange` | Configuration | write | key, locationId?, sku?, sourceId?, counterpartyId?, reason, expectedVersion | — |
| `getBatch` | Data batches | read | batchId | — |
| `getBatchHistory` | Data batches | read | batchId | — |
| `listBatches` | Data batches | read | — | — |
| `listPublishedBatches` | Data batches | read | — | — |
| `publishBatch` | Data batches | write | batchId, expectedVersion, acceptPartialReason? | idempotent; two-click confirm |
| `stageCsvBatch` | Data batches | write | batchId, reportType, asOf, sourceId?, csvContent | idempotent |
| `stageManualCapacity` | Data batches | write | batchId, asOf, resourceId, locationId, maxQty, usedQty, unit | — |
| `stageManualReturns` | Data batches | write | batchId, asOf, sourceId?, rows | idempotent |
| `activateOrgProfile` | Organisation | write | orgId, expectedVersion | idempotent; two-click confirm |
| `deactivateOrgUnit` | Organisation | write | orgId, unitId, expectedVersion | two-click confirm |
| `getOrgProfile` | Organisation | read | orgId | — |
| `saveOrgDraft` | Organisation | write | id, name, industry, baseCurrency?, timezone?, fiscalStart?, units?, expectedVersion? | idempotent |
| `archivePolicy` | Policies | write | policyId, expectedVersion | two-click confirm |
| `getPolicy` | Policies | read | policyId | — |
| `listPolicies` | Policies | read | — | — |
| `publishPolicy` | Policies | write | policyId, expectedVersion | idempotent; two-click confirm |
| `rollbackPolicy` | Policies | write | policyId, targetRecordVersion | idempotent; two-click confirm |
| `savePolicyDraft` | Policies | write | policy, expectedVersion? | idempotent |
| `getSnapshot` | Snapshots | read | snapshotId | — |
| `getSnapshotHead` | Snapshots | read | — | — |
| `listSnapshots` | Snapshots | read | — | — |
| `publishSnapshot` | Snapshots | write | snapshotId, asOf | two-click confirm |

### Evidence

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `getEvidenceHistory` | Confluence evidence | read | decisionId, pageId | — |
| `listEvidence` | Confluence evidence | read | decisionId | — |
| `pinConfluenceEvidence` | Confluence evidence | write | decisionId, pageId, note?, expectedVersion | — |
| `verifyEvidence` | Confluence evidence | write | decisionId | — |
| `withdrawEvidence` | Confluence evidence | write | decisionId, pageId, reason, expectedVersion | two-click confirm |
| `getPassportTimeline` | Passport | read | decisionId | — |
| `listDecisionLinks` | Related decisions | read | decisionId | — |
| `reviewDecisionLink` | Related decisions | write | decisionId, linkedDecisionId, outcome, reason, basis?, reference?, expectedVersion | two-click confirm |
| `scanDecisionLinks` | Related decisions | write | decisionId | — |

### Analysis

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `compareAnalyses` | Analyses | read | analysisIds | — |
| `getAnalysis` | Analyses | read | analysisId | — |
| `getLatestAnalysis` | Analyses | read | decisionId, decisionVersion | — |
| `listAnalyses` | Analyses | read | decisionId, decisionVersion | — |
| `runAnalysis` | Analyses | write | decisionId, decisionVersion, scenarioIds? | idempotent |
| `assignResidualShortage` | Feasibility | write | decisionId, decisionVersion, ownerId, trackingRef, residualUnits, expectedVersion | — |
| `confirmReceiptDependencies` | Feasibility | write | decisionId, decisionVersion, evidenceRef, expectedVersion | two-click confirm |
| `getFeasibilityEvidence` | Feasibility | read | decisionId, decisionVersion | — |
| `listForecastCandidates` | Forecasting | read | — | — |
| `promoteForecastCandidate` | Forecasting | write | modelId, expectedVersion | two-click confirm |
| `trainForecastCandidate` | Forecasting | write | modelId, sku, locationId, history | — |
| `getScenario` | Scenarios | read | scenarioId | — |
| `listScenarios` | Scenarios | read | decisionId? | — |
| `saveScenario` | Scenarios | write | scenarioId, decisionId, decisionVersion, baseSnapshotId, type, overrides, expectedVersion? | idempotent |

### Decision

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `getDecision` | Decisions | read | decisionId | — |
| `getDecisionVersion` | Decisions | read | decisionId, version | — |
| `listDecisions` | Decisions | read | — | — |
| `saveDecisionDraft` | Decisions | write | decisionId, typeKey, title, objective, departmentId, snapshotId, sku, supplierId, quantity, unit, unitPriceMinor, currency, deliveryDate?, locationId?, legalEntityId?, fxContractRef?, landedCost?, payments?, evidenceIds?, declaredLinks?, requestRef?, contractRef?, projectRef?, expectedVersion? | idempotent |
| `submitDecision` | Decisions | write | decisionId, expectedVersion | idempotent; two-click confirm |
| `getRecoveryPlan` | Recovery | read | decisionId | — |
| `linkRecoveryVersion` | Recovery | write | decisionId, newVersion, expectedVersion | two-click confirm |
| `startRecovery` | Recovery | write | decisionId, reason | two-click confirm |
| `getDataRevalidationStatus` | Revalidation | read | decisionId | — |
| `getDecisionRevalidationStatus` | Revalidation | read | decisionId | — |
| `listRevalidationRuns` | Revalidation | read | decisionId | — |
| `recordDecisionRevalidation` | Revalidation | write | decisionId, decisionVersion, analysisRef, policyEpoch, expectedVersion | two-click confirm |
| `revalidateActiveDecisions` | Revalidation | write | — | two-click confirm |
| `revalidateDecision` | Revalidation | write | decisionId | two-click confirm |
| `cancelRovoAction` | Rovo requests | write | confirmationId | row action |
| `confirmRovoAction` | Rovo requests | write | confirmationId, payloadHash | two-click confirm; row action |
| `listRovoConfirmations` | Rovo requests | read | — | — |

### Approval

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `approveDecision` | Approval | write | decisionId, decisionVersion, conditions?, expectedVersion | idempotent; two-click confirm |
| `escalateApproval` | Approval | write | decisionId, decisionVersion, reason, expectedVersion | two-click confirm |
| `getApprovalHistory` | Approval | read | decisionId, decisionVersion | — |
| `getApprovalRecord` | Approval | read | decisionId, decisionVersion | — |
| `getApprovalRouting` | Approval | read | decisionId, decisionVersion | — |
| `markApprovalStale` | Approval | write | decisionId, decisionVersion, reason, expectedVersion | two-click confirm |
| `recordApprovalCheck` | Approval | write | decisionId, decisionVersion, expiresAt | idempotent; two-click confirm |
| `rejectDecision` | Approval | write | decisionId, decisionVersion, reason, expectedVersion | two-click confirm |
| `revalidateApprovalAuthority` | Approval | write | decisionId, decisionVersion, expectedVersion | — |
| `confirmApprovalAuthority` | Authority & delegation | write | approverActorId, expectedVersion | two-click confirm |
| `confirmDelegation` | Authority & delegation | write | delegationId, expectedVersion | two-click confirm |
| `getAuthorityHistory` | Authority & delegation | read | subjectId | — |
| `listAuthorityMatrix` | Authority & delegation | read | — | — |
| `proposeDelegation` | Authority & delegation | write | delegatorActorId, delegateActorId, limitMinor, scope, validFrom, validTo, reason, evidenceRef | two-click confirm |
| `revokeDelegation` | Authority & delegation | write | delegationId, reason, expectedVersion | two-click confirm |
| `setApprovalAuthority` | Authority & delegation | write | approverActorId, limitMinor?, currency?, evidenceRef, status?, tier?, scope?, effectiveFrom?, effectiveTo?, monthlyCumulativeLimitMinor?, reason?, expectedVersion | two-click confirm |
| `evaluateControls` | Controls | write | decisionId, decisionVersion | — |
| `bindReservation` | Reservations | write | reservationId, bindAmountMinor, obligationId, expectedVersion | idempotent; two-click confirm |
| `cancelReservation` | Reservations | write | reservationId, expectedVersion, reason | idempotent; two-click confirm |
| `consumeReservation` | Reservations | write | reservationId, consumeAmountMinor, expectedVersion | idempotent; two-click confirm |
| `getDecisionReservation` | Reservations | read | decisionId, decisionVersion | — |
| `listCommitments` | Reservations | read | — | — |
| `reserveResources` | Reservations | write | decisionId, decisionVersion, allocations | idempotent; two-click confirm |

### Impact

| Resolver | Section | Kind | Payload fields | Notes |
|---|---|---|---|---|
| `getOutcome` | Actuals & outcomes | read | decisionId, decisionVersion | — |
| `listActualEvents` | Actuals & outcomes | read | decisionId | — |
| `recordActualEvent` | Actuals & outcomes | write | eventId, decisionId, taskId, eventType, effectiveDate, qty?, unit?, amountMinor?, currency?, evidenceIds? | idempotent |
| `verifyOutcome` | Actuals & outcomes | write | decisionId, decisionVersion, evidenceIds, notes? | two-click confirm |
| `getCommandCentre` | Command Centre | read | decisionId?, snapshotId? | — |
| `dispatchOutboxNow` | Execution in Jira | write | — | — |
| `generateExecutionPlan` | Execution in Jira | write | decisionId, decisionVersion, projectKey, issueTypeName | two-click confirm |
| `getExecutionPlan` | Execution in Jira | read | decisionId, decisionVersion | — |
| `getOutboxItemHistory` | Execution in Jira | read | itemId | — |
| `listOutbox` | Execution in Jira | read | aggregateId?, status? | — |
| `reconcileOutboxNow` | Execution in Jira | write | — | — |
| `retryOutboxItem` | Execution in Jira | write | itemId, expectedVersion, reason | two-click confirm |
| `getLifecycleHistory` | Lifecycle | read | decisionId | — |
| `getLifecycleState` | Lifecycle | read | decisionId | — |
| `transitionLifecycle` | Lifecycle | write | decisionId, decisionVersion, targetStage, reason?, expectedVersion | idempotent; two-click confirm |

Resolvers without a UI entry: none.

## M20 continuous revalidation and M21 recovery (step 11b, 18 Dec 2026)

### Data contracts

- **`SnapshotHeadRecord`** (store `snapshot-head`, id `HEAD`)
  - Fields: `snapshotId`, `asOf`, `publishedAt`, `previousSnapshotId?`.
  - `publishSnapshot` moves the head in the same atomic write as the snapshot, using compare-and-set with up to 3 attempts.
  - The head is the snapshot with the greatest `asOf`. On an equal `asOf`, the later publication wins.
  - A snapshot published later for an earlier data date is stored, but the head does not move back to it.
- **`RevalidationRunRecord`** (store `revalidation-runs`, id `RVR.<decisionId>.v<version>.<snapshotId>`)
  - Fields:
    - `runId`;
    - `triggerEventId` (`SNAPSHOT_PUBLISHED:<snapshotId>`);
    - `decisionId`, `decisionVersion`, `affectedDecisionVersionId`;
    - `stageAtRun`;
    - `approvedSnapshotId`, `snapshotId`, `snapshotAsOf`;
    - `oldRunId` (the analysis the decision was cleared on; `null` if none) and `newRunId`;
    - `outcome`: `UNAFFECTED` | `RETAINED` | `STALE`;
    - `staleReasons[]` and `notes[]`;
    - `toleranceRef?` and `byActorId`.
  - Records are create-only. A concurrent duplicate returns the winning record.
- **`RecoveryPlanRecord`** (store `recovery-plans`, id `REC.<decisionId>.v<staleVersion>`)
  - Fields:
    - `staleVersion`, `staleVersionId`, `triggerRunId?`, `reason`;
    - `frozenEventIds[]` (`M19:<eventId>`, `M16:<reservationId>`);
    - `boundObligations[]`, `remainingClaims[]`;
    - `measuredOnSnapshotId`;
    - `decidedQty`, `unit`, `remainingQty` (an exact decimal string, or `null` when unknown);
    - `remainingPayments[]`, `currency`, `quantityIssues[]`, `notes[]`;
    - `status`: `OPEN` | `NEW_VERSION_LINKED`;
    - `newVersion?`, `linkedBy?`, `linkedAt?`, `startedBy`.
  - The status that `getRecoveryPlan` reports also derives two values:
    - `RECOVERED`: reservation totals exist for `newVersion`;
    - `CANCELLED`: the lifecycle is `CANCELLED`.
- **`AnalysisRecord`** gains:
  - `basis?`: `PINNED_SNAPSHOT` | `REVALIDATION`;
  - `remainingScope?`: present only when the remaining scope differs from the decision as entered.

  The input hash includes `basis` only for a revalidation run, and `remaining` only when the scope was adjusted. Earlier hashes are therefore unchanged.
- **`RemainingScope`** (`src/analysis/remaining-scope.ts`)
  - Fields: `adjusted`, `payments[]`, `quantity?`, `carriedHolds[]`, `quantityIssues[]`, `notes[]`.
  - `adjustments` holds: `representedCashMinor`, `representedBasis` (`NONE` | `BOUND_OBLIGATIONS_IN_SNAPSHOT` | `PAYMENTS_BY_DATA_DATE`), `releasedCashMinor`, `receivedQty`, `pendingPoQty`, `boundInSnapshot`, `boundNotInSnapshot`, `carriedReservationIds`.
- **`CashProjectionInput.carriedHolds?`**
  - These are bound lines carried from earlier versions of the same decision.
  - A bound line is counted once: when its obligation is in the snapshot, the obligation is counted and the hold is not. It is listed in `holdsCountedOnce`.
- **`LedgerEvent.released?`** on an amendment `RESERVED` event: `[{ reservationId, resourceKey, amountMinor }]`.
- **M04 parameter `revalidation.headroomTolerance`**
  - Kind MONEY, scope ORG, module M20. It has no default and does not itself trigger revalidation.
  - Until an approved value exists, a fall in headroom is disclosed as `DETERIORATION_NOT_ASSESSED` and is never judged.

### Resolvers

| Resolver | Payload | Roles | Result | Refusals |
|---|---|---|---|---|
| `getSnapshotHead` | — | any role | `SnapshotHeadRecord` or `null` | — |
| `revalidateDecision` | `decisionId` | CHECKER or APPROVER, independent of every maker of the decision | `{ run, stage, transitionError? }`. A repeat for the same version and head returns the existing run and starts no new analysis. A STALE outcome moves the lifecycle to STALE through M17, and a repeat retries a pending transition. | `FORBIDDEN` (the caller is a maker); `NOT_FOUND`; `INCOMPLETE` (no head); `STALE_VERSION` (M05 is ahead of the lifecycle); `CONFLICT` (the stage is not APPROVED_PENDING_RESERVE, RESERVED, EXECUTING or PARTIALLY_EXECUTED, or the decision is already pinned to the head) |
| `revalidateActiveDecisions` | — | CHECKER or APPROVER | `{ headSnapshotId, processed[], skipped[], remaining, note }`. At most 10 decisions per call; decisions the caller made are skipped. | `INCOMPLETE` (no head) |
| `getDataRevalidationStatus` | `decisionId` | any role | `{ decisionVersion, stage, pinnedSnapshotId, headSnapshotId, status, run? }`, where `status` is `NOT_APPLICABLE` \| `CURRENT` \| `REVALIDATION_REQUIRED` \| `RETAINED` \| `STALE` | `NOT_FOUND` |
| `listRevalidationRuns` | `decisionId` | any role | Runs, oldest first. Listing is eventually consistent on Forge. | — |
| `startRecovery` | `decisionId`, `reason` (at most 500 characters) | MAKER who is a maker of the decision | `{ plan, stage: 'RECOVERY' }`. The plan measures the unexecuted, unbound remainder on the data head and moves STALE → RECOVERY. Idempotent per stale version. | `FORBIDDEN`; `CONFLICT` (the stage is not STALE); `VALIDATION_ERROR` |
| `linkRecoveryVersion` | `decisionId`, `newVersion`, `expectedVersion` (plan) | MAKER who is a maker of the decision | `{ plan, stage }`. At RECOVERY, the decision moves to DRAFT. | `STALE_VERSION` (plan compare-and-set); `CONFLICT` (stage, version not current or not newer, not pinned to the head); `VALIDATION_ERROR` (SKU, unit or currency changed, or quantity above the remainder); `INCOMPLETE` (the remainder is unknown) |
| `getRecoveryPlan` | `decisionId` | any role | `{ plan, status }` | `NOT_FOUND` |

### Gates that use these records

- **M17 `transitionLifecycle`**
  - Data gate on RESERVED and EXECUTING: with no run for the head, the refusal is `CONFLICT DATA_REVALIDATION_REQUIRED`; with a STALE run, it is `CONFLICT DATA_REVALIDATION_STALE`.
  - RECOVERY → DRAFT requires a linked version; otherwise `INCOMPLETE`.
  - After a recovery, only the linked version can be resubmitted; otherwise `CONFLICT`.
- **M16 `reserveResources` and `bindReservation`**
  - These apply the same data gate. `consumeReservation` is not gated, because the obligation is already legally bound.
- **M16 amendment**
  - Reserving a newer version releases the unbound holds of the version the header holds, in the same commit.
  - The commit has at most 25 operations; above that, `VALIDATION_ERROR`.
  - Bound and consumed lines are carried by the new header.
  - An older version can no longer be reserved: `CONFLICT`.
