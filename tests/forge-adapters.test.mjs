// Contract tests for the Forge storage adapters against a CONDITIONAL fake of the Forge KVS
// backend (tests/helpers/fakekvs.mjs). They prove the adapters use Forge's documented primitives
// correctly (version conditions, FAIL_IF_EXISTS, all-or-nothing transactions, separate keyspaces)
// and reproduce the review's K-series races against the real adapter code. They do NOT prove how
// live Forge serialises concurrent transactions — that still requires the live test plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { entities, failNext, loseNextResponses, resetFakeKvs } from './helpers/fakekvs.mjs';
import { ForgeKvsTenantStore, RECORD_ENTITY } from '../dist/src/repositories/kvs-repository.js';
import { ForgeEntityReservationStore, RESERVATION_ENTITIES } from '../dist/src/governance/m16-reservation.js';
import { RoleGrantService } from '../dist/src/services/m01-access.js';
import { DiffluentError } from '../dist/src/domain/errors.js';
import { T, maker, checker, approver, approver2, buildGovernance, submitDecision, approveDecision, checkDecision, setTestAuthority, moveTo } from './helpers/governance.mjs';

const rec = (id, recordVersion, extra = {}) => ({
  tenantId: T, id, schemaVersion: 1, recordVersion, createdAt: '2026-12-17T00:00:00.000Z', actorId: 'u', sourceRef: 't', ...extra,
});
const code = async (p) => {
  try { await p; return 'OK'; } catch (e) { return e instanceof DiffluentError ? e.code : `RAW:${e}`; }
};

test('Forge store: create-only, version CAS and concurrent writers — exactly one wins (F-03)', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('things');
  // concurrent creates with different payloads: one wins, the other is STALE_VERSION
  const created = await Promise.all([code(s.put(T, rec('a', 1, { v: 'x' }), 0)), code(s.put(T, rec('a', 1, { v: 'y' }), 0))]);
  assert.deepEqual(created.sort(), ['OK', 'STALE_VERSION']);
  // concurrent updates from the same base version: one wins
  const updated = await Promise.all([code(s.put(T, rec('a', 2, { v: 'p' }), 1)), code(s.put(T, rec('a', 2, { v: 'q' }), 1))]);
  assert.deepEqual(updated.sort(), ['OK', 'STALE_VERSION']);
  assert.equal((await s.get(T, 'a')).recordVersion, 2);
  // stale base version
  assert.equal(await code(s.put(T, rec('a', 2), 7)), 'STALE_VERSION');
  // cross-tenant write
  assert.equal(await code(s.put('other', rec('a', 1), 0)), 'FORBIDDEN');
});

test('Forge store: putAtomic writes record and history together or not at all (F-15)', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('main');
  const h = new ForgeKvsTenantStore('main-history');
  await s.put(T, rec('r', 1), 0);
  const results = await Promise.all([
    code(s.putAtomic(T, [{ store: s, record: rec('r', 2, { who: 'A' }), expectedVersion: 1 }, { store: h, record: rec('r:e2', 1, { who: 'A' }), expectedVersion: 0 }])),
    code(s.putAtomic(T, [{ store: s, record: rec('r', 2, { who: 'B' }), expectedVersion: 1 }, { store: h, record: rec('r:e2', 1, { who: 'B' }), expectedVersion: 0 }])),
  ]);
  assert.deepEqual(results.sort(), ['OK', 'STALE_VERSION']);
  assert.equal((await s.get(T, 'r')).who, (await h.get(T, 'r:e2')).who, 'record and its history event come from the same writer');

  // A failed transaction leaves neither part
  failNext(1, { status: 500, kind: 'transact' });
  assert.equal(await code(s.putAtomic(T, [{ store: s, record: rec('r', 3), expectedVersion: 2 }, { store: h, record: rec('r:e3', 1), expectedVersion: 0 }])), 'STORAGE_ERROR');
  assert.equal((await s.get(T, 'r')).recordVersion, 2);
  assert.equal(await h.get(T, 'r:e3'), null);

  // All-create: a failure after the primary create is compensated (primary removed)
  failNext(1, { status: 500, kind: 'transact' });
  assert.equal(await code(s.putAtomic(T, [{ store: s, record: rec('n', 1), expectedVersion: 0 }, { store: h, record: rec('n:e1', 1), expectedVersion: 0 }])), 'STORAGE_ERROR');
  assert.equal(await s.get(T, 'n'), null);
  assert.equal(await h.get(T, 'n:e1'), null);
});

test('Forge store: idempotency keys live in a separate keyspace; first writer wins (F-08, K4/K5)', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('decisions');
  await s.put(T, rec('idem:Q', 1, { secret: 'maker1' }), 0);
  assert.equal(await s.getIdempotency(T, 'Q'), null, 'a record id never reads as an idempotency entry');
  await s.setIdempotency(T, 'Q', { requestHash: 'h1', result: 1 });
  await s.setIdempotency(T, 'Q', { requestHash: 'h2', result: 2 });
  assert.deepEqual(await s.getIdempotency(T, 'Q'), { requestHash: 'h1', result: 1 });
  assert.equal((await s.get(T, 'idem:Q')).secret, 'maker1');
  // ids and keys are validated against the Forge key pattern
  assert.equal(await code(s.get(T, 'bad/id')), 'VALIDATION_ERROR');
  assert.equal(await code(s.setIdempotency(T, 'bad key!', {})), 'VALIDATION_ERROR');
});

test('Forge store: installContext ARIs are encoded injectively; listing pages through the index and stays tenant-scoped', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('org');
  const ari = 'ari:cloud:jira::site/abc-123';
  await s.put(ari, { ...rec('o1', 1), tenantId: ari }, 0);
  for (const id of ['o2', 'o3', 'o4']) await s.put(T, rec(id, 1), 0);
  assert.equal((await s.get(ari, 'o1')).id, 'o1');
  assert.equal(await s.get(T, 'o1'), null);
  assert.ok([...entities.keys()].every((k) => /^[A-Za-z0-9:._#|-]+$/.test(k)), 'every stored key is Forge-legal');
  assert.deepEqual((await s.listByTenant(T)).map((r) => r.id).sort(), ['o2', 'o3', 'o4']);
  assert.deepEqual((await s.listByTenant(ari)).map((r) => r.id), ['o1']);
});

test('K2 on the Forge store: concurrent approve and reject — exactly one succeeds (F-03)', async () => {
  resetFakeKvs();
  const g = await buildGovernance({ store: (ns) => new ForgeKvsTenantStore(ns) });
  const v = await submitDecision(g, 'K2');
  const chk = await checkDecision(g, 'K2', v);
  await setTestAuthority(g, approver);
  const [a, r] = await Promise.all([
    g.approvals.approve(approver, { decisionId: 'K2', decisionVersion: v }, chk.recordVersion),
    g.approvals.reject(approver2, { decisionId: 'K2', decisionVersion: v, reason: 'risk' }, chk.recordVersion),
  ]);
  assert.equal([a, r].filter((x) => x.ok).length, 1, JSON.stringify([a, r]));
  assert.equal([a, r].find((x) => !x.ok).code, 'STALE_VERSION');
  const hist = await g.approvals.getHistory(checker, 'K2', v);
  assert.equal(hist.data.length, 2, 'history has exactly the check and the single winning decision');
});

test('K6 on the Forge store: concurrent CANCELLED and EVALUATING — exactly one succeeds (F-03)', async () => {
  resetFakeKvs();
  const g = await buildGovernance({ store: (ns) => new ForgeKvsTenantStore(ns) });
  const v = await submitDecision(g, 'K6');
  const [c, e] = await Promise.all([
    g.lifecycle.transition(maker, { decisionId: 'K6', decisionVersion: v, targetStage: 'CANCELLED' }, 1),
    g.lifecycle.transition(maker, { decisionId: 'K6', decisionVersion: v, targetStage: 'EVALUATING' }, 1),
  ]);
  assert.equal([c, e].filter((x) => x.ok).length, 1);
  assert.equal([c, e].find((x) => !x.ok).code, 'STALE_VERSION');
});

test('K3 on the Forge store: concurrent bootstraps — exactly one ADMIN (F-13)', async () => {
  resetFakeKvs();
  const grants = new RoleGrantService(new ForgeKvsTenantStore('grants'), new ForgeKvsTenantStore('grant-events'));
  const yes = { isSiteAdministrator: async () => true };
  const [a, b] = await Promise.all([
    grants.bootstrapTenantAdmin({ tenantId: T, actorAccountId: 'site-admin-1' }, yes),
    grants.bootstrapTenantAdmin({ tenantId: T, actorAccountId: 'site-admin-2' }, yes),
  ]);
  assert.equal([a, b].filter((x) => x.ok).length, 1, JSON.stringify([a, b]));
  const admins = [];
  for (const id of ['site-admin-1', 'site-admin-2']) if ((await grants.activeRolesFor(T, id)).includes('ADMIN')) admins.push(id);
  assert.equal(admins.length, 1);
});

// ---- M16 Forge entity store ---------------------------------------------------------------
async function forgeReservationFixture() {
  resetFakeKvs();
  const store = new ForgeEntityReservationStore();
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'], reservationStore: store });
  await store.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 10 });
  return { g, store };
}

test('M16 Forge store: provisioning is create-only (F-14); every commit needs the epoch (F-09)', async () => {
  const { store } = await forgeReservationFixture();
  assert.equal(await code(store.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 100 })), 'CONFLICT');
  assert.equal((await store.getPool(T, 'CASH:BANK1')).freeMinor, 10);
  assert.equal(await store.readEpoch(T), 1);
  assert.equal(await code(store.commit(T, { pools: [], lines: [], event: rec('e', 1) })), 'INTERNAL_ERROR');
});

test('M16 Forge store: errors are classified, not all reported as CONFLICT', async () => {
  const { store } = await forgeReservationFixture();
  const commit = () => store.commit(T, { epochExpectedVersion: 1, pools: [], lines: [], event: rec('ev-x', 1) });
  failNext(1, { status: 429, kind: 'transact' });
  assert.equal(await code(commit()), 'UNAVAILABLE');
  failNext(1, { status: 503, kind: 'transact' });
  assert.equal(await code(commit()), 'STORAGE_ERROR');
  assert.equal(await code(store.commit(T, { epochExpectedVersion: 9, pools: [], lines: [], event: rec('ev-y', 1) })), 'CONFLICT');
  assert.equal(await code(commit()), 'OK');
});

test('M16 Forge store: concurrent reservations of 7 against 10 — exactly one succeeds (T-A01 on the adapter)', async () => {
  const { g, store } = await forgeReservationFixture();
  const v1 = await submitDecision(g, 'F1');
  await approveDecision(g, 'F1', v1);
  const v2 = await submitDecision(g, 'F2');
  await approveDecision(g, 'F2', v2);
  const [r1, r2] = await Promise.all([
    g.reservations.reserveResources(approver, { decisionId: 'F1', decisionVersion: v1, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }] }),
    g.reservations.reserveResources(approver, { decisionId: 'F2', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }] }),
  ]);
  assert.equal([r1, r2].filter((r) => r.ok).length, 1, JSON.stringify([r1, r2]));
  assert.equal([r1, r2].find((r) => !r.ok).code, 'CONFLICT');
  assert.equal((await store.getPool(T, 'CASH:BANK1')).freeMinor, 3);
});

test('K5 on the Forge store: one idempotency key used concurrently for two different binds — exactly one succeeds (F-09)', async () => {
  const { g, store } = await forgeReservationFixture();
  await store.provisionPool({ tenantId: T, resourceKey: 'BUDGET:B1', version: 1, freeMinor: 10 });
  const v = await submitDecision(g, 'K5');
  await approveDecision(g, 'K5', v);
  const res = await g.reservations.reserveResources(approver, {
    decisionId: 'K5', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 5 }, { resourceKey: 'BUDGET:B1', amountMinor: 5 }],
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  await moveTo(g, 'K5', v, 'RESERVED', approver);
  await moveTo(g, 'K5', v, 'EXECUTING', maker);
  const [lineA, lineB] = res.data.map((l) => l.reservationId);
  const [a, b] = await Promise.all([
    g.reservations.bindToObligation(approver, lineA, 2, 'PO-A', 1, 'shared-key'),
    g.reservations.bindToObligation(maker, lineB, 3, 'PO-B', 1, 'shared-key'),
  ]);
  assert.equal([a, b].filter((x) => x.ok).length, 1, JSON.stringify([a, b]));
  // The winner's replay still returns the winner's result (no hash clobbering)
  const winner = a.ok ? { who: approver, id: lineA, amt: 2, po: 'PO-A', r: a } : { who: maker, id: lineB, amt: 3, po: 'PO-B', r: b };
  const replay = await g.reservations.bindToObligation(winner.who, winner.id, winner.amt, winner.po, 1, 'shared-key');
  assert.deepEqual(replay, winner.r);
  const idemRows = [...entities.keys()].filter((k) => k.startsWith(`${RESERVATION_ENTITIES.idem}|`));
  assert.equal(idemRows.length, 1);
  assert.ok(![...entities.keys()].some((k) => k.startsWith(`${RECORD_ENTITY}|`) && k.includes('shared-key')));
});

test('Forge store: a failed transaction counts as landed only if EVERY row — dependent creates included — is stored as written', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('recon');
  const dep = new ForgeKvsTenantStore('recon-dep');
  await s.put(T, rec('head', 1, { v: 'same' }), 0);
  // Two writers bump the same row to an IDENTICAL next value, each with its own dependent create.
  const write = (who) => code(s.putAtomic(T, [
    { store: s, record: rec('head', 2, { v: 'same' }), expectedVersion: 1 },
    { store: dep, record: rec('child', 1, { who }), expectedVersion: 0 },
  ]));
  const results = await Promise.all([write('A'), write('B')]);
  assert.deepEqual([...results].sort(), ['OK', 'STALE_VERSION'], 'the loser is not told its write landed');
  const winner = results[0] === 'OK' ? 'A' : 'B';
  assert.equal((await dep.get(T, 'child')).who, winner, 'the stored dependent row is the winner’s');

  // Outcome unknown: the transaction committed but its response was lost. Reading every row back
  // shows it landed, so the caller is told OK (and a retry would not write twice).
  loseNextResponses(1);
  assert.equal(await code(s.putAtomic(T, [
    { store: s, record: rec('head', 3, { v: 'next' }), expectedVersion: 2 },
    { store: dep, record: rec('child-2', 1, { who: 'C' }), expectedVersion: 0 },
  ])), 'OK');
  assert.equal((await s.get(T, 'head')).v, 'next');
  assert.equal((await dep.get(T, 'child-2')).who, 'C');
  // A plain failure (nothing committed) is never reported as landed.
  failNext(1, { kind: 'transact' });
  assert.equal(await code(s.putAtomic(T, [
    { store: s, record: rec('head', 4, { v: 'later' }), expectedVersion: 3 },
    { store: dep, record: rec('child-3', 1, { who: 'D' }), expectedVersion: 0 },
  ])), 'STORAGE_ERROR');
  assert.equal(await dep.get(T, 'child-3'), null);
});
