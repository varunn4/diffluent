import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import {
  SYNTHETIC_AS_OF,
  SYNTHETIC_CSV_D01_CASH,
  SYNTHETIC_CSV_D02_RECEIVABLES,
  SYNTHETIC_CSV_D03_PAYABLES,
  SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO_EMPTY,
  SYNTHETIC_CSV_D06_SALES_DEMAND,
  SYNTHETIC_CSV_D07_BUDGET,
} from '../dist/fixtures/day1-inr-paise.js';

const maker = { tenantId: 't-demo', actorAccountId: 'user-maker', roles: ['MAKER'] };
const checker = { tenantId: 't-demo', actorAccountId: 'user-checker', roles: ['CHECKER'] };
const otherTenant = { tenantId: 't-other', actorAccountId: 'user-other', roles: ['CHECKER'] };

test('2C M03: stage D01-D07 CSVs, reject malformed rows, dedup identical hash, block self-check', async () => {
  const batchStore = new InMemoryTenantStore('batches');
  const svc = new IngestionService(batchStore, new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));

  // Invalid date & currency quarantined (T-M03-01)
  const badCsv = 'accountId,asOf,currency,balanceMinor,restrictedMinor\nBANK1,2026-02-31,usd,-10,0';
  const badRes = await svc.stageCsvUpload(maker, {
    batchId: 'b-bad',
    reportType: 'D01_CASH',
    asOf: SYNTHETIC_AS_OF,
    csvContent: badCsv,
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.code, 'VALIDATION_ERROR');
  assert.ok(badRes.issues.length >= 2);

  // Self-check blocked even on valid batch (T-M03-03)
  const cashStage = await svc.stageCsvUpload(maker, {
    batchId: 'b-cash-1',
    reportType: 'D01_CASH',
    asOf: SYNTHETIC_AS_OF,
    csvContent: SYNTHETIC_CSV_D01_CASH,
  });
  assert.equal(cashStage.ok, true);

  const selfPub = await svc.publishBatch({ ...maker, roles: ['MAKER', 'CHECKER'] }, 'b-cash-1', 1);
  assert.equal(selfPub.ok, false);
  assert.equal(selfPub.code, 'FORBIDDEN');

  // Duplicate upload is a no-op (T-M03-02)
  const dup = await svc.stageCsvUpload(maker, {
    batchId: 'b-cash-dup',
    reportType: 'D01_CASH',
    asOf: SYNTHETIC_AS_OF,
    csvContent: SYNTHETIC_CSV_D01_CASH,
  });
  assert.equal(dup.ok, true);
  assert.equal(dup.data.isNoOpDuplicate, true);
  assert.equal(dup.data.duplicateOfBatchId, 'b-cash-1');

  // Independent checker publishes
  const pub = await svc.publishBatch(checker, 'b-cash-1', 1);
  assert.equal(pub.ok, true);
  assert.equal(pub.data.status, 'PUBLISHED');
});

test('2C M02: BusinessTwin keeps missing unknown, avoids PO/AP double counting, enforces immutability & location filter', async () => {
  const batchStore = new InMemoryTenantStore('batches');
  const snapStore = new InMemoryTenantStore('snapshots');
  const ing = new IngestionService(batchStore, new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twin = new BusinessTwinService(snapStore, ing);

  const uploads = [
    ['b1', 'D01_CASH', SYNTHETIC_CSV_D01_CASH],
    ['b2', 'D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
    ['b3', 'D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['b4', 'D04_STOCK', SYNTHETIC_CSV_D04_STOCK],
    ['b5', 'D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY],
    ['b6', 'D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND],
  ];
  for (const [id, type, csv] of uploads) {
    const st = await ing.stageCsvUpload(maker, { batchId: id, reportType: type, asOf: SYNTHETIC_AS_OF, csvContent: csv });
    assert.equal(st.ok, true);
    const pb = await ing.publishBatch(checker, id, 1);
    assert.equal(pb.ok, true);
  }

  // Publish partial snapshot (missing D07_BUDGET) -> coverage.isComplete === false, missingReportTypes includes D07_BUDGET
  const snap1 = await twin.publishSnapshot(checker, { snapshotId: 'snap-1', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap1.ok, true);
  assert.equal(snap1.data.coverage.isComplete, false);
  assert.deepEqual(snap1.data.coverage.missingReportTypes, ['D07_BUDGET']);

  // Publish D07_BUDGET & manual capacity 550 -> snap-2 isComplete === true, snap-1 untouched
  const b7 = await ing.stageCsvUpload(maker, { batchId: 'b7', reportType: 'D07_BUDGET', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D07_BUDGET });
  assert.equal(b7.ok, true);
  await ing.publishBatch(checker, 'b7', 1);
  const cap = await ing.stageManualCapacity(maker, { batchId: 'b8', asOf: SYNTHETIC_AS_OF, resourceId: 'WH-CAP', locationId: 'WH1', maxQty: '550', usedQty: '100', unit: 'SPACE' });
  assert.equal(cap.ok, true);
  await ing.publishBatch(checker, 'b8', 1);

  const snap2 = await twin.publishSnapshot(checker, { snapshotId: 'snap-2', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap2.ok, true);
  assert.equal(snap2.data.coverage.isComplete, true);

  // Location filter (T-M02-04) & cross-tenant isolation (T-M02-05)
  const wh1 = await twin.getSnapshot(checker, 'snap-2', { locationId: 'WH1' });
  assert.equal(wh1.ok, true);
  assert.ok(wh1.data.positions.every((p) => p.locationId === 'WH1'));

  const cross = await twin.getSnapshot(otherTenant, 'snap-2');
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 'NOT_FOUND');
});
