# Decision record — M16 reservation storage and its guarantees

Status: **Implemented in code; NOT verified on live Forge storage.** Updated 17 Dec 2026 after
the Checkpoint 1 security review (F-03, F-08, F-09, F-13, F-14, F-15) and
`FORGE_STORAGE_RESEARCH.md`. BL04 is business-approved in V0.3 but is **not registered**, and in
code it is effective only after (a) the business owner records it and (b) a separate
TECHNICAL_OWNER records technical acceptance referencing the live test evidence below (F-11).
Until then reservation returns `PENDING_BUSINESS_RULE` in every tenant.

## Problem

Reservations must never over-allocate a shared resource (cash, budget, capacity), never leave
partial multi-resource writes, and never release the same hold twice (audit BUG-03/04/05).
The earlier ledger did get-then-set on plain KVS keys and released holds in a loop, so two
concurrent requests could both see the same free balance.

## Design (src/governance/m16-reservation.ts)

* Every state change is **one commit**: `ReservationAtomicStore.commit()` → one
  `kvs.transact()` in `ForgeEntityReservationStore`.
* A commit carries: the tenant **allocation epoch**, each affected **pool**, each **line**, the
  decision **header**, one **ledger event**, and (optionally) the **idempotency record**.
* Every existing record is written with a `version` equality **condition**. **Every** commit
  (reserve, cancel, bind, consume) also requires the tenant epoch to be unchanged, and the
  epoch is read before any other read for that request (F-09). Transaction `set` cannot be
  create-if-absent (`SetOptions` is TTL-only in `@forge/kvs` 2.1.5), so new rows — lines,
  header, events and idempotency records — are protected solely by the epoch condition.
  This matches the serialisation pattern proposed in BL04 amendment A02. It is a proposal, not
  an approved rule.
* All records are Custom Entities with attributes `tenantId`, `version` and `payload` (JSON
  string). Money never travels as an entity attribute.
* Operations per commit: `2n + 4` for `n` resource keys, so the service caps `n` at 10
  (≤ 25 operations). The store refuses a commit above 25 operations.
* Failures are classified from `ForgeKvsAPIError.responseDetails.status`: 429 → `UNAVAILABLE`;
  5xx or a transport error (no status) → `STORAGE_ERROR` (outcome may be unknown; a retry with
  the same idempotency key replays if the write landed); any other 4xx → `CONFLICT` (treated
  as a failed condition, nothing written). The service retries `CONFLICT` up to 3 times with a
  fresh read. The exact code Forge returns for a failed condition is still undocumented.
* Idempotency entries are scoped by (operation, actor) and bound to a request hash. Reusing a
  key with a different payload in the same scope returns `CONFLICT`.
* `provisionPool` is **create-only** (`keyPolicy: 'FAIL_IF_EXISTS'` on a single entity set,
  F-14); the epoch row is created the same way and never reset.

### Amendment and carried lines (M21 recovery, step 11b, 18 Dec 2026)

* There is one header per decision (id = `decisionId`). It names the version it holds and the
  ids of the lines it references.
* **Reserving a newer version** of the same decision (a recovery version after a fresh approval)
  is one commit that does four things:
  1. releases every unbound hold of the version the header currently holds: each released line
     is updated with a version condition, and its amount goes back to the pool;
  2. creates the new version's lines, netting the freed amount against the new demand per
     resource key (keys that are only released are updated too);
  3. rewrites the header;
  4. writes one `RESERVED` event whose `reason` starts with `AMENDMENT:` and whose `released`
     field lists the released lines.
* **Carried lines.** Lines with bound or consumed amounts are not released. The new header keeps
  referencing them, and they are then governed by the new version: bind and consume check the
  stage and actors of the version whose header references the line. Bound or consumed amounts
  still block cancellation of the decision.
* **Failure.** If the commit fails, nothing changes and the stale version's hold stays intact.
  Test: `tests/workstream-m20-m21.test.mjs`, using `failNextCommits`.
* **Size of an amendment commit.** It needs `3 + pools + new lines + replaced lines
  (+1 idempotency)` operations. The service refuses more than 25 before any write, with
  `VALIDATION_ERROR`.
* **Ordering.** A header that holds a newer version than the one being reserved → `CONFLICT`.
* **Data gate.** Reserve and bind refuse while newer published data is not revalidated, or the
  revalidation run is STALE (M20). Consume is not gated, because the obligation is already
  legally bound.

## What is proven, and how

| Property | Evidence | Scope of proof |
|---|---|---|
| Service logic: aggregation before balance check, approval/role/maker checks, conservation, single release, payload-bound idempotency | `tests/phase4.test.mjs` against `InMemoryReservationStore` | **Logic only.** The in-memory store validates every condition and then applies all writes in one synchronous block. That is its own guarantee, not Forge's. |
| Forge `kvs.transact()` rolls back a failing transaction; two concurrent compare-and-set transactions on two entity records → exactly one wins | Phase 1B live spike, 2026-12-17 (`docs/test-evidence.md`) | Two-record, two-request case on the `phase1b-resource` entity only (see DEC-005). |
| The Forge adapters use the primitives correctly: version conditions on every update, epoch on every commit, create-only provisioning and bootstrap, error classification; K2/K3/K5/K6 races resolve to exactly one winner | `tests/forge-adapters.test.mjs` against `tests/helpers/fakekvs.mjs` (a fake implementing only the DOCUMENTED semantics) | **Adapter correctness under assumed semantics.** It does not show how live Forge serialises concurrent transactions. |

## What is NOT proven (must be shown live before BL04 approval)

1. That conditions on the `diffluent-*` entities (including the new `diffluent-record`) behave
   like the Phase 1B spike under more than two concurrent requests (target: ≥ 10 concurrent
   reserves on one pool; ≥ 10 concurrent CAS updates of one record). Live tests A/E.
2. That a transaction with 2n + 4 operations near the 25-operation limit is accepted, and that
   26 operations is rejected **before** any write.
3. Unconditioned `set` IS last-write-wins (documented), so the safety of new rows rests entirely
   on the epoch condition being checked atomically with the writes. Live test C must confirm
   that a transaction whose epoch condition fails writes none of its unconditioned rows.
4. Size limits of the `payload` string attribute for large idempotency results.
5. Error codes. `ForgeKvsAPIError` carries `code` and HTTP status at runtime; the code for a
   failed condition must be captured live and `classifyForgeError` tightened to match it.
6. ~~Epoch provisioning race~~ — fixed in code: the epoch is created with `FAIL_IF_EXISTS`.
   Live test: `FAIL_IF_EXISTS` on a single entity set rejects an existing key under concurrency.
7. Index query on `diffluent-record` (`by-namespace`) is eventually consistent; `listByTenant`
   is never used to decide a balance or existence.
8. That an **amendment commit** — released lines, new lines, pools, header, event and
   idempotency in one transaction — is all-or-nothing on Forge near the 25-operation limit.
   This is live item LV-DR-3 in `docs/live-verification.md`.

## If the platform cannot guarantee these

* If (1) or (5) fails, the design falls back to a **single-writer queue per tenant**: reserve
  requests are enqueued (Forge async events) and one consumer applies them sequentially. The
  epoch scheme stays as a defensive check.
* If (2) fails at a lower limit, `MAX_RESOURCE_KEYS_PER_RESERVATION` is reduced.
* Reservation must not be enabled in any tenant until these are resolved.

## Other stores (not M16) — `ForgeKvsTenantStore`

Rewritten for F-03/F-08/F-15 (`src/repositories/kvs-repository.ts`):

* Records are rows of the `diffluent-record` Custom Entity (`tenantId`, `nsKey`, `version`,
  `payload`; index `by-namespace` on `nsKey`). `version` is the record's `recordVersion`.
* Updates: one `kvs.transact()` with `version == expectedVersion` on every updated record.
* Creates: a single create uses `keyPolicy: 'FAIL_IF_EXISTS'`. A multi-record create (e.g. the
  bootstrap marker plus the first ADMIN grant) creates the first record with `FAIL_IF_EXISTS`,
  then writes the rest in a transaction that `check`s it; on failure the first record is
  removed with a conditional delete (compensation). This is NOT a single atomic step: if the
  compensation itself fails, the error says manual reconciliation is required.
* `putAtomic` writes a record and its history/audit event together (M15, M17, M01 grants,
  rule registry).
* Idempotency entries live in plain KVS under a separate `i:` prefix, first writer wins.
* Tenant ids are encoded injectively into the Forge key alphabet (an `installContext` ARI
  contains `/`, which is not a legal key character).
* **Size limits (step 11)** — constants in `src/repositories/record-size.ts`:
  * A record whose encoded size exceeds `INLINE_ROW_LIMIT_BYTES` (240 KiB − 8 KiB) is stored as
    chunks.
  * Each chunk is at most `CHUNK_BUDGET_BYTES` (192 KiB), with at most 16 chunks, so the
    maximum is 3 MiB per record.
  * Chunk rows live under a separate `#chunks` namespace, so they are never listed as records.
  * Reads check the length and a digest. A replaced record's chunks are released only when no
    stored record references them.
  * Idempotency results are chunked the same way, and a damaged result is never replayed.
  * The in-memory store enforces the same limit, so tests see the same refusals.
  * Larger records are refused with `VALIDATION_ERROR` before any write.
  * Measured sizes and the 14/14 mutation probes are recorded in `docs/test-evidence.md`.

Live verification is required for the same properties as M16 (tests A, C, E) on
`diffluent-record`, plus the compensation path.
