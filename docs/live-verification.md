# Live verification — Forge readiness (Workstream L)

Status on 18 Dec 2026: **nothing below is VERIFIED.** The current build has not been deployed or
installed.

Two earlier scaffold builds were deployed to the `development` environment on 17 Dec 2026:
Phase 1A (v2.0.0) and Phase 1B (v2.1.0). Their live checks are recorded in `docs/test-evidence.md`:
- identity;
- storage read-back across a reload;
- creation of Jira issue `KAN-4`;
- rollback and compare-and-set on one test entity;
- a Rovo ping on a second site where Rovo is available.

Those checks show that the platform features they used work. They say nothing about the code in
this build.

Everything below is implemented and tested locally: unit tests, integration tests, contract tests
against a fake of the documented Forge behaviour, and mutation probes. This document lists what only
a live Forge environment can show. An item moves to VERIFIED only with recorded evidence: the date,
the environment, and logs or screenshots linked from `docs/test-evidence.md`.

**What was checked locally:**

| Check | Result |
|---|---|
| `@forge/manifest` schema validation (offline, `validate(false, 'manifest.yml')`) | Passes, no errors |
| Forge CLI | 16.2.0. Varunn logged in from his own terminal on 17 Dec 2026 (`forge whoami`, `docs/test-evidence.md`). It is **not logged in inside this working session**, so `forge lint` has **not** run against the current build |
| Backend type-check (`tsc --noEmit`) and UI type-check (`tsc -p frontend/tsconfig.json`, DOM types) | Clean |
| Test suite (`node --test tests/*.test.mjs`) | All pass. Counts are in `docs/test-evidence.md` |
| UI bundle (`npm run build:ui`) | Builds. No `eval`, `new Function`, `innerHTML` or `document.write` in the bundle |

**Authorisation.** Deploying, installing and running these tests in an Atlassian development site
needs Varunn's explicit go-ahead (deploy authority). None of these items needs a business decision
from Swetha. None may be used to approve a business rule, and none may use test identities as
business approvals.

---

## 0. Prerequisites (Varunn)

| ID | Step | Pass criterion |
|---|---|---|
| LV-00a | `forge login`, then `forge lint` | No lint errors. Record the output. |
| LV-00b | `forge deploy -e development` | Deploy succeeds. The scheduled trigger and all 8 Rovo actions are accepted. |
| LV-00c | `forge install` on the development site's **Jira** and **Confluence** | Both installations succeed. The consent screen lists exactly the scopes in §7. |
| LV-00d | Open the Diffluent global page in Jira | The page renders (see §6) |

## 1. Identity and tenant derivation

The code takes identity only from the platform invocation context, never from a payload. The exact
shape of that context is an assumption until it is observed.

All three entry points derive the tenant the same way (`src/auth/context.ts`): `cloudId`; else the
cloudId inside a site installation ARI; else the ARI itself. A test proves that a site reached by
either route is one tenant.

| ID | What to verify | How | Pass | If it fails |
|---|---|---|---|---|
| LV-ID-1 | A Custom UI resolver context carries `accountId` and `cloudId` (or `installContext`) | Call `whoAmI` from the UI. Log the context keys (keys only, no values). | The actor is the signed-in user. The tenant is the site's cloudId. | Adjust `extractTrustedIdentity`. Every resolver fails closed (UNAUTHORIZED) until then. |
| LV-ID-2 | A Rovo action's second handler argument carries `principal.accountId` (or `accountId`) and `cloudId` or `installContext` | Run *prepare-decision-draft* from Rovo chat, then open **Decision → Rovo requests** in the UI | The request appears for the same user, and only for that user | Adjust `platformInvocationContext`. Rovo actions fail closed until then. |
| LV-ID-3 | A scheduled-trigger context carries the installation (`installContext` or `cloudId`) | Look for an outbox run in the app logs after deploy | `outboxScheduledRun` resolves the same tenant key as the UI | Same as LV-ID-2 |
| LV-ID-4 | Bootstrap check `GET /rest/api/3/mypermissions?permissions=ADMINISTER` (as the user) works with the granted scopes | **Inputs → Access → Claim the first tenant administrator**, run as a Jira admin and as a non-admin | Admin: OK, exactly once per site. Non-admin: FORBIDDEN. | Change the scope or endpoint. The bootstrap stays closed until then. |

## 2. Storage (Forge KVS and Custom Entities)

The storage plan is `FORGE_STORAGE_RESEARCH.md` §7, tests A–K. Execute it as written; it covers:
- version-conditioned contention;
- all-or-nothing transactions;
- create-if-absent;
- operation limits;
- size limits;
- read-after-write;
- index lag;
- rate limits.

`docs/decisions/reservation-storage.md` lists what M16 reservation needs proven before BL04 can be
technically accepted.

| ID | What to verify | Pass | Notes |
|---|---|---|---|
| LV-ST-1 | Research tests A, B, C, E, F, H on `diffluent-record` and the M16 entities | As specified in §7 | Reservation must not be enabled for any tenant until these pass |
| LV-ST-2 | **Large records.** Stage a 2,000-row D04 CSV, publish it, and publish a snapshot | All three succeed. Re-reading returns every row and position. | See below |
| LV-ST-3 | The size limit is enforced as documented: a 241 KiB single value is rejected with `MAX_SIZE` and nothing is written | Matches the fake's behaviour (`tests/helpers/fakekvs.mjs`) | Research test G |
| LV-ST-4 | No `diffluent.storage.orphanChunks` warnings in the app logs during LV-ST-2 and normal use | None | See residual R-2 |
| LV-ST-5 | Index listing lag: after a write, how long until `listBatches` / `listDecisions` / `listCommitments` include it | Measure and record | See residual R-3 |
| LV-ST-6 | The compensation path for a multi-record create (bootstrap marker plus first ADMIN) when the follow-up transaction fails | The claim is removed. If removal also fails, the error asks for manual reconciliation. | Hard to provoke live. Record whatever can be observed. |

**Why LV-ST-2 matters.** I measured stored sizes locally on 18 Dec 2026:

Each cell gives the size of the JSON, then the size as stored (escaped inside the payload
string, which is what counts against the limit). KB means 1,000 bytes. The figures were re-measured
on 18 Dec 2026 for this build.

| Rows | Batch record: JSON / stored | Snapshot record: JSON / stored |
|---|---|---|
| 500 | 119 KB / 141 KB (inline) | 159 KB / 186 KB (inline) |
| 1,000 | 238 KB / 282 KB (2 chunks) | 318 KB / 372 KB (2 chunks) |
| 2,000 | 478 KB / 566 KB (3 chunks) | 638 KB / 746 KB (4 chunks) |

Forge stores at most 240 KiB per object, so at 1,000 rows the snapshot no longer fits in one object.

**Fix now in place:** records and idempotency results above the inline limit are split into chunks
(`src/repositories/record-size.ts`, `kvs-repository.ts`):
- Chunks are keyed by a random per-write nonce and written before the primary row.
- The primary row holds only a marker and stays the single version-conditioned row.
- Readers check a digest and follow a concurrent replacement.
- Capacity is 3 MiB of encoded text per record (16 chunks): about 8,000 snapshot positions or
  11,000 batch rows. Above that, the write is refused with an error telling the user to use smaller
  batches. The in-memory store enforces the same limit.

Tests `tests/storage-chunks.test.mjs` S1–S8 cover this. The fake KVS now rejects objects above
240 KiB. Every guard in this code is killed by a mutation probe (14/14).

## 2b. Data revalidation and recovery (M20/M21, step 11b)

Locally, `tests/workstream-m20-m21.test.mjs` runs the BL05 V03 journey through the real composition
(see `docs/test-evidence.md`). Every guard is killed by a mutation probe (30/30). Live Forge must
also show the following.

| ID | What to verify | Pass | If it fails |
|---|---|---|---|
| LV-DR-1 | **Snapshot head under concurrency.** Two `publishSnapshot` calls run at the same time for the same data date, then one for an earlier date | Exactly one head. It names the snapshot with the greatest `asOf`; on the same date, the later publication. An earlier-dated snapshot is stored but never becomes the head. No snapshot is lost. | The head moves through `putAtomic` (one `kvs.transact()`, version-conditioned, up to 3 attempts). If Forge rejects this, move head maintenance behind the per-tenant single-writer queue (R-1). |
| LV-DR-2 | **Data gate.** Publish a newer snapshot while a decision is APPROVED_PENDING_RESERVE, RESERVED or EXECUTING | `reserveResources`, `bindReservation` and `transitionLifecycle` to RESERVED or EXECUTING are refused with `DATA_REVALIDATION_REQUIRED` until `revalidateDecision` records a run that is not STALE. `consumeReservation` is not refused. | The gate reads the head and the run by key (strongly consistent), never by listing. A pass here also confirms that key reads see the head immediately after a write. |
| LV-DR-3 | **Amendment atomicity.** Reserve a recovery version whose header holds the stale version's unbound hold (close to 25 operations). Make the commit fail, e.g. by a concurrent change to the pool. | On failure, the stale hold, the pool and the header are all unchanged. On success, the old line is released and the new line held in the same commit, the pool's net change equals the difference, and one `RESERVED` event lists `released`. | Fall back as in `reservation-storage.md` (the queue, or fewer keys per amendment). |
| LV-DR-4 | **Batch runtime.** `revalidateActiveDecisions` with 10 approved decisions on a 2,000-position snapshot | It finishes within the resolver time limit. Record the duration. | Lower the batch size (`MAX_BATCH` in `m20-revalidation.ts`) and run the batch again; every version stays gated in the meantime. |
| LV-DR-5 | **Concurrent revalidation.** Two checkers revalidate the same decision version at the same time | One `RevalidationRun` exists. Both callers receive it. The decision enters STALE at most once. | Runs are create-only (`FAIL_IF_EXISTS`), and the losing call returns the winner's run. If Forge allows two, report the problem and keep the gate (it reads one id). |

## 3. Jira (execution tasks through the outbox, M18/M26)

| ID | What to verify | Pass | If it fails |
|---|---|---|---|
| LV-JI-1 | The app (asApp) can create issues in the target project: it needs project permission, the issue type must exist, and there must be no required custom fields the app does not fill | `generateExecutionPlan`, then **Send due items to Jira now**: the items become DISPATCHED and the issues exist with the `dfl-…` label | A 400 or 403 makes the item DEAD with the Jira message. Fix the project setup, then **Retry a failed item**. |
| LV-JI-2 | Shape of the `POST /rest/api/3/search/jql` response (`issues[].key`) and of the label JQL | Reconciliation finds the created issues | Adjust `ForgeJiraTransport.findIssuesByLabel` |
| LV-JI-3 | Search-index lag for a new label, compared with the settle window (`searchSettleMs` = 10 min) | Measured lag below 10 min | Raise the window. See residual R-4. |
| LV-JI-4 | 429 handling: the `Retry-After` header is present and honoured | The next attempt is no earlier than Retry-After | — |
| LV-JI-5 | Status refresh (`GET /rest/api/3/issue/{key}?fields=status`) and deleted-issue detection | Deleted issue → REMOTE_MISSING | — |

## 4. Confluence (evidence references, read as the user)

| ID | What to verify | Pass |
|---|---|---|
| LV-CF-1 | A Jira-hosted app can call Confluence `GET /wiki/api/v2/pages/{id}?body-format=storage` with `asUser()` once installed on the site's Confluence (cross-product). User consent may be needed the first time. | Pinning a visible page stores its version and hash |
| LV-CF-2 | A page the user cannot see is refused | 403 or 404 → FORBIDDEN or NOT_FOUND, and nothing is pinned |
| LV-CF-3 | The `status` values for draft, archived and trashed pages | Only `current` pages can be pinned |
| LV-CF-4 | Editing the page changes the result of **Verify evidence is unchanged** | CHANGED, and the pin is not silently updated |

## 5. Rovo

Run these checks on a site where Rovo is available. On 17 Dec 2026 Rovo Chat was not available on
the free development site, so the Phase 1A ping ran on a second site where Rovo is available.

| ID | What to verify | Pass |
|---|---|---|
| LV-RV-1 | The agent and its 8 actions appear, and action inputs arrive as payload fields | Each read action answers from persisted data |
| LV-RV-2 | Prepare actions (verbs CREATE and UPDATE) only *prepare* | The decision does not exist until the same user confirms it in the UI. Another user cannot see or confirm it. |
| LV-RV-3 | Governance requests are refused (approve, reserve, purchase, activate and so on) | The agent relays the refusal, and nothing changes |
| LV-RV-4 | Expiry: a request older than 15 minutes cannot be confirmed | EXPIRED |

## 6. Custom UI

| ID | What to verify | Pass | Notes |
|---|---|---|---|
| LV-UI-1 | The page renders under the Custom UI content security policy | No CSP violations in the browser console | The CSS now lives in `styles.css`; there are no inline styles, inline handlers or external resources |
| LV-UI-2 | All six groups (Inputs, Evidence, Analysis, Decision, Approval, Impact) and the Ribbon work against the live backend | A full journey from the UI succeeds: organisation, CSV upload, publish, snapshot, draft, submit, analysis, approval, reserve, execute, Jira, actuals, verify | Field-by-field parity with the resolvers is tested (`tests/workstream-k-ui.test.mjs`). The UI has **not** been rendered in a browser yet. |
| LV-UI-3 | Largest CSV that `invoke` accepts | Measure and record | The limit is not known. If it is below the batch sizes users need, add chunked upload. |
| LV-UI-4 | Typography | Playfair Display and Inter render | **Technical choice for Varunn:** bundle the font files (no egress), or declare `permissions.external.fonts`/`styles` (adds egress). Until then the faces fall back to Georgia and the system UI face. Colours are unaffected. |
| LV-UI-5 | Keyboard and screen-reader pass over the forms, the two-click confirmations and the failure messages | Usable without a mouse. Failures are announced. | — |

## 7. Scopes and runtime

| ID | What to verify | Pass |
|---|---|---|
| LV-SP-1 | Every scope is used, and no unused scope is requested: `read:jira-user`, `read:jira-work`, `write:jira-work`, `read:page:confluence`, `storage:app` | Remove any scope that a live test shows is not needed. `read:jira-user` is the candidate. |
| LV-SP-2 | Upgrade consent: adding `write:jira-work` and `read:page:confluence` requires site administrators to re-consent | The upgrade path is understood and recorded |
| LV-RT-1 | The scheduled trigger interval `fiveMinute` is accepted, and one run (batch of 20 items, up to 3 Jira calls each) finishes within the function time limit | Measure the duration. Reduce `batchLimit` if it is close to the limit. |
| LV-RT-2 | `runAnalysis` and `publishSnapshot` on a 2,000-position snapshot finish within the resolver time limit | Measure. If too slow, move them to an async event with a progress record. |
| LV-RT-3 | Rate limits under realistic concurrent use (several users plus the trigger) | No `RATE_LIMIT_EXCEEDED` in normal use. If it occurs, it surfaces as STORAGE_ERROR or a retry, never as wrong data. |

---

## Residual risks (known, disclosed, not fixed by code alone)

| ID | Risk | Current handling |
|---|---|---|
| R-1 | Live Forge may serialise concurrent transactions differently from the documented semantics | Contract tests cover only the documented semantics. The fallback (a single-writer queue per tenant) is described in `reservation-storage.md`. M16 stays disabled until LV-ST-1 passes. |
| R-2 | A crash between writing chunks and committing the primary row leaves unreferenced chunks | Storage cost only: such chunks are never read. Post-commit deletion failures are logged (`diffluent.storage.orphanChunks`). If LV-ST-4 shows any, add a sweeper. |
| R-3 | Listings are eventually consistent | Never used to decide a balance or existence. Analysis may briefly miss another decision's brand-new hold. Reservation itself checks pool versions, so it cannot over-commit. |
| R-4 | If Jira's search index lags beyond the settle window, the outbox may create a duplicate issue | Disclosed by test J4. Reconciliation reports duplicates (`duplicateIssueKeys`). LV-JI-3 sizes the window. |
| R-5 | Per-record capacity is 3 MiB of encoded text: about 8,000 snapshot positions (~380 bytes each, escaped) or 11,000 batch rows (~282 bytes each) | Refused with a clear error, never truncated. If real tenants exceed it, snapshots need sharding by report type. |
| R-6 | Fonts fall back until LV-UI-4 is decided | Visual only |
| R-7 | Revalidation is started by a person (an independent checker), not by a scheduled trigger. No system identity may act as a checker. | A newer snapshot cannot be ignored: until a run that is not STALE exists, reservation, binding and execution of every affected version are refused (LV-DR-2). Delay is possible; unsafe execution is not. A scheduled reminder would need a business decision on a system reviewer identity. |
| R-8 | No `revalidation.headroomTolerance` is approved yet | Only hard breaches and worse verdicts make a decision STALE. Smaller falls in headroom are disclosed (`DETERIORATION_NOT_ASSESSED`) and never judged. Swetha owns the tolerance value (M04, a two-person change). |
