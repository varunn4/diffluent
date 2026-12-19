// M20 snapshot head on Forge storage (conditional fake of the DOCUMENTED @forge/kvs semantics):
// the head is the snapshot with the greatest data date, also when the very first publications of a
// tenant race (no head exists yet, so the head row is claimed create-only and the loser retries
// through compare-and-set). Live confirmation: docs/live-verification.md LV-DR-1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resetFakeKvs, failNext } from './helpers/fakekvs.mjs';
import { ForgeKvsTenantStore } from '../dist/src/repositories/kvs-repository.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { SYNTHETIC_CSV_D01_CASH } from '../dist/fixtures/day1-inr-paise.js';

async function twinFor(T) {
  const mk = { tenantId: T, actorAccountId: 'u-m', roles: ['MAKER'] };
  const ck = { tenantId: T, actorAccountId: 'u-c', roles: ['CHECKER'] };
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  assert.equal((await ing.stageCsvUpload(mk, { batchId: 'b1', reportType: 'D01_CASH', asOf: '2026-12-14', csvContent: SYNTHETIC_CSV_D01_CASH })).ok, true);
  assert.equal((await ing.publishBatch(ck, 'b1', 1)).ok, true);
  const twin = new BusinessTwinService(new ForgeKvsTenantStore('snapshots'), ing, undefined, () => '2026-12-18T00:00:00.000Z', new ForgeKvsTenantStore('snapshot-head'));
  return { twin, ck };
}

for (const order of [['2026-12-16', '2026-12-15'], ['2026-12-15', '2026-12-16']]) {
  test(`Snapshot head (Forge): racing first publications (${order.join(' then ')}) leave the head on the greatest data date`, async () => {
    resetFakeKvs();
    const T = `t-head-${order[0]}`;
    const { twin, ck } = await twinFor(T);
    const results = await Promise.all(order.map((asOf) => twin.publishSnapshot(ck, { snapshotId: `S-${asOf}`, asOf })));
    for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
    const head = await twin.getHead(T);
    assert.equal(head.snapshotId, 'S-2026-12-16');
    assert.equal(head.asOf, '2026-12-16');
    // Both snapshots are kept; the earlier one is simply not the head.
    assert.equal((await twin.loadSnapshot(T, 'S-2026-12-15')).asOf, '2026-12-15');
    // A later publication for the same data date becomes the head; an earlier date never does.
    assert.equal((await twin.publishSnapshot(ck, { snapshotId: 'S-same', asOf: '2026-12-16' })).ok, true);
    assert.equal((await twin.getHead(T)).snapshotId, 'S-same');
    assert.equal((await twin.publishSnapshot(ck, { snapshotId: 'S-old', asOf: '2026-12-14' })).ok, true);
    assert.equal((await twin.getHead(T)).snapshotId, 'S-same');
    assert.equal((await twin.getHead(T)).previousSnapshotId, 'S-2026-12-16');
  });
}

test('Snapshot head (Forge): a publication that fails after the head row is claimed stores nothing and exposes no (empty) head', async () => {
  resetFakeKvs();
  const T = 't-head-fail';
  const { twin, ck } = await twinFor(T);
  failNext(1, { kind: 'transact' });
  const failed = await twin.publishSnapshot(ck, { snapshotId: 'S1', asOf: '2026-12-15' });
  assert.equal(failed.ok, false);
  assert.equal(await twin.getHead(T), null);
  assert.equal((await twin.getSnapshotHead(ck)).data, null);
  assert.equal(await twin.loadSnapshot(T, 'S1'), null);
  const retried = await twin.publishSnapshot(ck, { snapshotId: 'S1', asOf: '2026-12-15' });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  const head = await twin.getHead(T);
  assert.deepEqual([head.snapshotId, head.asOf, head.previousSnapshotId], ['S1', '2026-12-15', undefined]);
});

test('Snapshot head (Forge): two racing publications of the same snapshot id — one wins, the other is refused, the head names the stored one', async () => {
  resetFakeKvs();
  const T = 't-head-same-id';
  const { twin, ck } = await twinFor(T);
  const results = await Promise.all(['2026-12-15', '2026-12-16'].map((asOf) => twin.publishSnapshot(ck, { snapshotId: 'S-dup', asOf })));
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code ?? 'ok')));
  const stored = await twin.loadSnapshot(T, 'S-dup');
  const head = await twin.getHead(T);
  assert.equal(head.snapshotId, 'S-dup');
  assert.equal(head.asOf, stored.asOf, 'the head and the stored snapshot agree on the data date');

  // Earlier-dated publications (which do not move the head) are serialised on the head row too:
  // two racing publications of one id for older dates still store exactly one snapshot.
  const older = await Promise.all(['2026-12-13', '2026-12-14'].map((asOf) => twin.publishSnapshot(ck, { snapshotId: 'S-dup-old', asOf })));
  assert.equal(older.filter((r) => r.ok).length, 1, JSON.stringify(older.map((r) => r.code ?? 'ok')));
  const kept = await twin.loadSnapshot(T, 'S-dup-old');
  assert.equal(kept.asOf, older[0].ok ? '2026-12-13' : '2026-12-14', 'the stored snapshot is the one whose publication succeeded');
  assert.equal((await twin.getHead(T)).snapshotId, 'S-dup');
});
