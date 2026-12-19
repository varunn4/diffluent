// Large values on Forge storage: records and idempotency results above the 240 KiB object limit are
// stored in chunks (src/repositories/record-size.ts, kvs-repository.ts). Run against the conditional
// fake KVS, which now rejects any object above 240 KiB with MAX_SIZE, as Forge documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { entities, plain, failNext, resetFakeKvs, storedSize, OBJECT_LIMIT_BYTES, kvs } from './helpers/fakekvs.mjs';
import { ForgeKvsTenantStore, RECORD_ENTITY } from '../dist/src/repositories/kvs-repository.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { splitForChunks, encodedSize, chunkDigest, CHUNK_BUDGET_BYTES, MAX_RECORD_BYTES } from '../dist/src/repositories/record-size.js';
import { DiffluentError } from '../dist/src/domain/errors.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { ParameterRegistryService, twinSettingsReader } from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';

const T = 'tenant-chunks';
const rec = (id, recordVersion, extra = {}) => ({ tenantId: T, id, schemaVersion: 1, recordVersion, createdAt: '2026-12-18T00:00:00.000Z', actorId: 'u', sourceRef: 't', ...extra });
const code = async (p) => { try { await p; return 'OK'; } catch (e) { return e instanceof DiffluentError ? e.code : `RAW:${e}`; } };
// Hard text: quotes, backslashes, control characters, Devanagari (3-byte UTF-8) and emoji (surrogate pairs).
const hard = (n, seed = 'a') => Array.from({ length: n }, (_, i) => `${seed}${i}"\\\n\tरुपया₹😀|`).join('');
const rows = (prefix) => [...entities.entries()].filter(([k]) => k.startsWith(`${RECORD_ENTITY}|${prefix}`));
const chunkRows = () => rows('c:');
const primaryRow = (ns, id) => [...entities.entries()].find(([k]) => k.startsWith(`${RECORD_ENTITY}|r:`) && k.endsWith(`:${ns}:${id}`))?.[1];

test('S1: codec — pieces rejoin exactly, each fits the budget, surrogate pairs are never split', () => {
  for (const text of [hard(4000), '😀'.repeat(70000), '"'.repeat(150000), 'x'.repeat(10), '']) {
    const pieces = splitForChunks(text);
    assert.equal(pieces.join(''), text);
    for (const p of pieces) {
      assert.ok(Buffer.byteLength(JSON.stringify(p)) <= CHUNK_BUDGET_BYTES, 'a piece fits its budget when actually encoded');
      assert.ok(encodedSize(p) >= Buffer.byteLength(JSON.stringify(p)), 'the size estimate never under-counts');
      const first = p.charCodeAt(0);
      assert.ok(!(first >= 0xdc00 && first <= 0xdfff), 'no piece starts with the second half of a pair');
    }
  }
  assert.notEqual(chunkDigest('ab'), chunkDigest('ba'));
  assert.notEqual(chunkDigest('a'.repeat(5)), chunkDigest('a'.repeat(6)));
});

test('S2: a small record stays inline; a large one round-trips exactly through get and listing, every stored object within 240 KiB', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('big');
  await s.put(T, rec('small', 1, { body: 'x' }), 0);
  assert.equal(JSON.parse(primaryRow('big', 'small').payload).body, 'x', 'inline payload is the record itself');
  assert.equal(chunkRows().length, 0);

  const body = hard(9000);
  await s.put(T, rec('large', 1, { body }), 0);
  const marker = JSON.parse(primaryRow('big', 'large').payload);
  assert.equal(marker.$dflChunks, 1);
  assert.ok(marker.count >= 2 && chunkRows().length === marker.count);
  for (const [, row] of entities) assert.ok(storedSize(row) <= OBJECT_LIMIT_BYTES, 'every object is within the Forge limit');
  assert.equal((await s.get(T, 'large')).body, body);
  const listed = await s.listByTenant(T);
  assert.deepEqual(listed.map((r) => r.id).sort(), ['large', 'small'], 'chunk rows are never listed as records');
  assert.equal(listed.find((r) => r.id === 'large').body, body);
});

test('S3: updates replace chunks with no leftovers, and compare-and-set still holds', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('upd');
  await s.put(T, rec('r', 1, { body: hard(9000, 'v1') }), 0);
  const n1 = chunkRows().length;
  await s.put(T, rec('r', 2, { body: hard(12000, 'v2') }), 1);
  assert.equal(chunkRows().length, JSON.parse(primaryRow('upd', 'r').payload).count, 'version 1 chunks are gone');
  assert.ok(n1 > 0);
  assert.equal((await s.get(T, 'r')).body, hard(12000, 'v2'));
  await s.put(T, rec('r', 3, { body: 'now small' }), 2);
  assert.equal(chunkRows().length, 0, 'moving back inline removes the chunks');
  assert.equal((await s.get(T, 'r')).body, 'now small');

  await s.put(T, rec('r', 4, { body: hard(9000, 'v4') }), 3);
  const both = await Promise.all([
    code(s.put(T, rec('r', 5, { body: hard(9000, 'A') }), 4)),
    code(s.put(T, rec('r', 5, { body: hard(9000, 'B') }), 4)),
  ]);
  assert.deepEqual(both.sort(), ['OK', 'STALE_VERSION'], 'exactly one concurrent writer wins');
  const winner = (await s.get(T, 'r')).body;
  assert.ok(winner === hard(9000, 'A') || winner === hard(9000, 'B'));
  assert.equal(chunkRows().length, JSON.parse(primaryRow('upd', 'r').payload).count, 'the loser’s chunks were removed');

  const creates = await Promise.all([code(s.put(T, rec('n', 1, { body: hard(9000, 'X') }), 0)), code(s.put(T, rec('n', 1, { body: hard(9000, 'Y') }), 0))]);
  assert.deepEqual(creates.sort(), ['OK', 'STALE_VERSION']);
  const expectedChunks = ['r', 'n'].reduce((a, id) => a + JSON.parse(primaryRow('upd', id).payload).count, 0);
  assert.equal(chunkRows().length, expectedChunks, 'no unreferenced chunks after a lost create race');
});

test('S4: failures leave nothing behind — failed transaction, failed chunk write, atomic group with history', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('fail');
  const h = new ForgeKvsTenantStore('fail-history');
  await s.put(T, rec('r', 1, { body: hard(9000, 'v1') }), 0);
  const before = JSON.stringify([...entities.entries()].sort());

  failNext(1, { status: 500, kind: 'transact' });
  assert.equal(await code(s.putAtomic(T, [{ store: s, record: rec('r', 2, { body: hard(9000, 'v2') }), expectedVersion: 1 }, { store: h, record: rec('r:e2', 1, { body: hard(9000, 'e') }), expectedVersion: 0 }])), 'STORAGE_ERROR');
  assert.equal(JSON.stringify([...entities.entries()].sort()), before, 'a failed transaction leaves storage exactly as it was');

  failNext(1, { status: 500, kind: 'set' });
  assert.equal(await code(s.put(T, rec('r', 2, { body: hard(9000, 'v2') }), 1)), 'STORAGE_ERROR');
  assert.equal(JSON.stringify([...entities.entries()].sort()), before, 'a failed chunk write leaves nothing');

  // The second chunk write fails after the first landed: the first is removed again.
  const realSet = kvs.storageApi.setEntity;
  let calls = 0;
  kvs.storageApi.setEntity = async (req) => { calls += 1; if (calls === 2) throw new Error('injected second-chunk failure'); return realSet(req); };
  try {
    assert.equal(await code(s.put(T, rec('r', 2, { body: hard(9000, 'v2') }), 1)), 'STORAGE_ERROR');
  } finally {
    kvs.storageApi.setEntity = realSet;
  }
  assert.ok(calls >= 2);
  assert.equal(JSON.stringify([...entities.entries()].sort()), before, 'a partly written set of chunks is removed');

  await s.putAtomic(T, [{ store: s, record: rec('r', 2, { body: hard(9000, 'v2') }), expectedVersion: 1 }, { store: h, record: rec('r:e2', 1, { body: hard(9000, 'e') }), expectedVersion: 0 }]);
  assert.equal((await s.get(T, 'r')).body, hard(9000, 'v2'));
  assert.equal((await h.get(T, 'r:e2')).body, hard(9000, 'e'));

  // Creates whose transaction fails AND whose rollback fails: the claimed record stays stored, so
  // its chunks must stay too (the error asks for manual reconciliation; the record is still whole).
  failNext(2, { status: 500, kind: 'transact' });
  const err = await s.putAtomic(T, [{ store: s, record: rec('c1', 1, { body: hard(9000, 'c1') }), expectedVersion: 0 }, { store: h, record: rec('c1:e1', 1, { body: hard(9000, 'c1e') }), expectedVersion: 0 }]).catch((e) => e);
  assert.equal(err.code, 'STORAGE_ERROR');
  assert.match(err.message, /could not be rolled back/);
  assert.equal((await s.get(T, 'c1')).body, hard(9000, 'c1'), 'the record that remains is readable in full');
  assert.equal(await h.get(T, 'c1:e1'), null);
});

test('S5: a reader racing an update follows the new version; damaged chunks fail closed', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('race');
  await s.put(T, rec('r', 1, { body: hard(9000, 'old') }), 0);
  const staleKey = [...entities.keys()].find((k) => k.startsWith(`${RECORD_ENTITY}|r:`) && k.endsWith(':race:r'));
  const stale = JSON.parse(JSON.stringify(entities.get(staleKey)));
  await s.put(T, rec('r', 2, { body: hard(9000, 'new') }), 1);
  // The first primary read returns the pre-update row (its chunks are already deleted).
  const real = kvs.storageApi.getEntity;
  let served = false;
  kvs.storageApi.getEntity = async (req) => {
    if (!served && `${req.entityName}|${req.key}` === staleKey) { served = true; return JSON.parse(JSON.stringify(stale)); }
    return real(req);
  };
  try {
    assert.equal((await s.get(T, 'r')).body, hard(9000, 'new'));
    assert.ok(served);
  } finally {
    kvs.storageApi.getEntity = real;
  }
  const [k, row] = chunkRows()[0];
  entities.set(k, { ...row, payload: `${row.payload.slice(0, -1)}#` });
  assert.equal(await code(s.get(T, 'r')), 'STORAGE_ERROR', 'a damaged record is an error, never wrong data');
  assert.equal(await code(s.listByTenant(T)), 'STORAGE_ERROR');
});

test('S6: above capacity is refused with an actionable error before anything is written — on both backends', async () => {
  resetFakeKvs();
  const huge = rec('huge', 1, { body: 'x'.repeat(MAX_RECORD_BYTES) });
  const f = new ForgeKvsTenantStore('cap');
  const err = await f.put(T, huge, 0).catch((e) => e);
  assert.equal(err.code, 'VALIDATION_ERROR');
  assert.match(err.message, /smaller batches/);
  assert.ok(err.details.sizeBytes > err.details.limitBytes);
  assert.equal(entities.size, 0, 'nothing written');
  assert.equal(await code(new InMemoryTenantStore('cap').put(T, huge, 0)), 'VALIDATION_ERROR', 'the in-memory store enforces the same capacity');
  assert.equal(await code(f.put(T, rec('ok', 1, { body: 'x'.repeat(2 * 1024 * 1024) }), 0)), 'OK', '2 MiB is within capacity');
});

test('S7: large idempotency results are stored in chunks, replay exactly, keep first-writer-wins, and fail closed when damaged', async () => {
  resetFakeKvs();
  const s = new ForgeKvsTenantStore('idem');
  await s.setIdempotency(T, 'small', { requestHash: 'h', result: { ok: true } });
  assert.deepEqual(await s.getIdempotency(T, 'small'), { requestHash: 'h', result: { ok: true } });

  const big = { requestHash: 'h', result: { ok: true, data: { body: hard(9000) } } };
  await s.setIdempotency(T, 'big', big);
  assert.deepEqual(await s.getIdempotency(T, 'big'), big);
  for (const v of plain.values()) assert.ok(storedSize(v) <= OBJECT_LIMIT_BYTES);

  const racers = await Promise.all([
    s.setIdempotency(T, 'race', { requestHash: 'h', result: { who: 'A', body: hard(9000, 'A') } }),
    s.setIdempotency(T, 'race', { requestHash: 'h', result: { who: 'B', body: hard(9000, 'B') } }),
  ]);
  assert.equal(racers.length, 2);
  const won = await s.getIdempotency(T, 'race');
  assert.ok(['A', 'B'].includes(won.result.who), 'first writer wins');
  const markers = [...plain.entries()].filter(([k]) => k.startsWith('i:')).map(([, v]) => v).filter((v) => v.$dflChunks === 1);
  const chunkKeys = [...plain.keys()].filter((k) => k.startsWith('ic:'));
  assert.equal(chunkKeys.length, markers.reduce((a, m) => a + m.count, 0), 'the losing writer’s chunks were removed');

  const victim = chunkKeys[0];
  plain.set(victim, `${plain.get(victim)}!`);
  const damaged = await Promise.all(['big', 'race'].map((k) => code(s.getIdempotency(T, k))));
  assert.ok(damaged.includes('STORAGE_ERROR'), 'a damaged result is never replayed and never treated as absent');
});

test('S8: end to end on Forge storage — a 2,000-row batch and a 2,000-position snapshot, which exceed one object, are staged, published and read back', async () => {
  resetFakeKvs();
  const mk = { tenantId: T, actorAccountId: 'u-m', roles: ['MAKER'] };
  const ck = { tenantId: T, actorAccountId: 'u-c', roles: ['CHECKER'] };
  const ing = new IngestionService(new ForgeKvsTenantStore('batches'), new ForgeKvsTenantStore('batch-index'), new ForgeKvsTenantStore('batch-history'));
  const params = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  const twin = new BusinessTwinService(new ForgeKvsTenantStore('snapshots'), ing, twinSettingsReader(() => params));
  const head = 'sku,locationId,asOf,qty,unit,carryingValueMinor,currency,safetyStock,spacePerUnit';
  const n = 2000;
  const csv = `${head}\n${Array.from({ length: n }, (_, i) => `SKU-${String(i).padStart(6, '0')},WH-${i % 7},2026-12-14,${100 + i},EA,${(100 + i) * 125000},INR,10,1`).join('\n')}`;
  const staged = await ing.stageCsvUpload(mk, { batchId: 'stk', reportType: 'D04_STOCK', asOf: '2026-12-14', csvContent: csv }, 'idem-stage-1');
  assert.equal(staged.ok, true, JSON.stringify(staged.issues));
  const replay = await ing.stageCsvUpload(mk, { batchId: 'stk', reportType: 'D04_STOCK', asOf: '2026-12-14', csvContent: csv }, 'idem-stage-1');
  assert.equal(replay.ok, true, 'the large stored result replays');
  assert.deepEqual(replay, staged);
  const pub = await ing.publishBatch(ck, 'stk', staged.version);
  assert.equal(pub.ok, true, JSON.stringify(pub.issues));
  const snap = await twin.publishSnapshot(ck, { snapshotId: 's1', asOf: '2026-12-14' });
  assert.equal(snap.ok, true, JSON.stringify(snap.issues));
  const read = await twin.getSnapshot(ck, 's1');
  assert.equal(read.ok, true);
  const stock = JSON.stringify(read.data).match(/STOCK:SKU-/g) ?? [];
  assert.ok(stock.length >= n, `all ${n} stock positions survive the round trip (found ${stock.length})`);
  assert.ok(chunkRows().length > 0, 'the large records were chunked');
  for (const [, row] of entities) assert.ok(storedSize(row) <= OBJECT_LIMIT_BYTES);
});
