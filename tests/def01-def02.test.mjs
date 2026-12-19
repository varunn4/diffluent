import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTenantContext } from '../dist/src/auth/context.js';
import { RoleGrantService } from '../dist/src/services/m01-access.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { ALL_ROLES } from '../dist/src/domain/entities.js';
import { CHUNK_READ_CONCURRENCY, ForgeKvsTenantStore, RECORD_ENTITY } from '../dist/src/repositories/kvs-repository.js';
import { entities, resetFakeKvs } from './helpers/fakekvs.mjs';
import { DiffluentError } from '../dist/src/domain/errors.js';

test('DEF-01: activeRolesFor runs lookups in parallel, preserves order, handles missing/revoked/pending/concurrent grants, tenant isolation, and fails closed on error', async () => {
  const grantStore = new InMemoryTenantStore('g');
  const eventStore = new InMemoryTenantStore('ge');

  let inFlight = 0;
  let maxInFlight = 0;
  let failOnRole = false;
  const origGet = grantStore.get.bind(grantStore);

  grantStore.get = async (tenantId, id) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await Promise.resolve();
    try {
      if (failOnRole && id.endsWith('::APPROVER')) {
        throw new Error('simulated KVS outage');
      }
      return await origGet(tenantId, id);
    } finally {
      inFlight -= 1;
    }
  };

  const svc = new RoleGrantService(grantStore, eventStore);

  // 1. Missing grants -> []
  assert.deepEqual(await svc.activeRolesFor('t1', 'u-none'), []);
  assert.ok(maxInFlight > 1, `expected parallel lookups, got maxInFlight=${maxInFlight}`);

  // 2. Grant multiple roles + pending dual-control role
  const boot = await svc.bootstrapTenantAdmin({ tenantId: 't1', actorAccountId: 'u-admin' }, { isSiteAdministrator: async () => true });
  assert.equal(boot.ok, true);
  const adminCtx = await resolveTenantContext({ cloudId: 't1', accountId: 'u-admin' }, svc);
  assert.equal((await svc.grantRole(adminCtx, { targetActorId: 'u1', role: 'MAKER' })).ok, true);
  assert.equal((await svc.grantRole(adminCtx, { targetActorId: 'u1', role: 'CHECKER' })).ok, true);
  assert.equal((await svc.grantRole(adminCtx, { targetActorId: 'u1', role: 'BUSINESS_RULE_OWNER' })).ok, true); // PENDING_CONFIRMATION

  const roles = await svc.activeRolesFor('t1', 'u1');
  assert.deepEqual(roles, ALL_ROLES.filter((r) => r === 'MAKER' || r === 'CHECKER'));

  // 3. Tenant isolation
  assert.deepEqual(await svc.activeRolesFor('t2', 'u1'), []);

  // 4. Revocation takes effect immediately (no stale cache)
  assert.equal((await svc.revokeRole(adminCtx, { targetActorId: 'u1', role: 'CHECKER' }, 1)).ok, true);
  assert.deepEqual(await svc.activeRolesFor('t1', 'u1'), ['MAKER']);

  // 5. Fail-closed on store error
  failOnRole = true;
  await assert.rejects(
    () => resolveTenantContext({ cloudId: 't1', accountId: 'u1' }, svc),
    (err) => err instanceof DiffluentError && err.code === 'UNAVAILABLE',
  );
});

test('DEF-02: ForgeKvsTenantStore.readChunks reads multi-chunk records in bounded parallel batches, preserves order, and detects missing/corrupt chunks', async () => {
  resetFakeKvs();
  const store = new ForgeKvsTenantStore('def02');
  const T = 't-def02';
  // > 5 chunks so multiple batches of CHUNK_READ_CONCURRENCY (4) are exercised
  const bigBody = Array.from({ length: 85000 }, (_, i) => `${i % 10}a"\\₹`).join('');
  const record = {
    tenantId: T,
    id: 'big-1',
    schemaVersion: 1,
    recordVersion: 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    actorId: 'u1',
    sourceRef: 'test',
    body: bigBody,
  };
  await store.put(T, record, 0);

  const primaryEntry = [...entities.entries()].find(([k]) => k.startsWith(`${RECORD_ENTITY}|r:`) && k.endsWith(':def02:big-1'));
  const marker = JSON.parse(primaryEntry[1].payload);
  assert.ok(marker.count > CHUNK_READ_CONCURRENCY, `expected > ${CHUNK_READ_CONCURRENCY} chunks, got ${marker.count}`);

  // Valid round-trip preserves exact ordering and content
  const loaded = await store.get(T, 'big-1');
  assert.equal(loaded.body, bigBody);

  // Corrupt chunk (swap chunk 0 and chunk 1 payloads) -> digest mismatch -> STORAGE_ERROR
  const chunkKeys = [...entities.keys()].filter((k) => k.startsWith(`${RECORD_ENTITY}|c:`)).sort();
  const c0 = entities.get(chunkKeys[0]);
  const c1 = entities.get(chunkKeys[1]);
  entities.set(chunkKeys[0], { ...c0, payload: c1.payload });
  entities.set(chunkKeys[1], { ...c1, payload: c0.payload });
  await assert.rejects(
    () => store.get(T, 'big-1'),
    (err) => err instanceof DiffluentError && err.code === 'STORAGE_ERROR',
  );

  // Restore c0/c1, then delete one chunk -> missing chunk -> STORAGE_ERROR
  entities.set(chunkKeys[0], c0);
  entities.set(chunkKeys[1], c1);
  entities.delete(chunkKeys[chunkKeys.length - 1]);
  await assert.rejects(
    () => store.get(T, 'big-1'),
    (err) => err instanceof DiffluentError && err.code === 'STORAGE_ERROR',
  );
});
