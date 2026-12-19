import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { ScenarioService } from '../dist/src/services/m06-scenarios.js';
import { SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH } from '../dist/fixtures/day1-inr-paise.js';

const maker = { tenantId: 't-demo', actorAccountId: 'user-maker', roles: ['MAKER'] };
const checker = { tenantId: 't-demo', actorAccountId: 'user-checker', roles: ['CHECKER'] };

test('2D M05: reject unknown decision type, unreconciled payments, incomplete submit; allow valid idempotent submit', async () => {
  const store = new InMemoryTenantStore('decisions');
  const svc = new DecisionIntakeService(store, new InMemoryTenantStore('decision-versions'));

  // Unknown type rejected (T-M05-01 / BR-M05-01)
  const badType = await svc.createOrUpdateDraft(maker, {
    decisionId: 'D-BAD',
    typeKey: 'crypto_bet',
    title: 'Bad',
    objective: 'None',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '180',
    unit: 'EA',
    unitPriceMinor: 1000000,
    currency: 'INR',
  });
  assert.equal(badType.ok, false);
  assert.equal(badType.code, 'VALIDATION_ERROR');

  // Unreconciled payment schedule rejected (Day 1 Pack p. 8)
  const badPay = await svc.createOrUpdateDraft(maker, {
    decisionId: 'D-A',
    typeKey: 'procurement',
    title: 'Replenish RM-001',
    objective: 'Meet demand',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '180',
    unit: 'EA',
    unitPriceMinor: 1000000,
    currency: 'INR',
    deliveryDate: '2026-12-15',
    payments: [{ date: '2026-12-15', amountMinor: 1000 }],
    evidenceIds: ['ev-q1'],
  });
  assert.equal(badPay.ok, false);
  assert.equal(badPay.code, 'VALIDATION_ERROR');

  // Incomplete draft allowed (T-M05-03) but blocked on submit
  const draft = await svc.createOrUpdateDraft(maker, {
    decisionId: 'D-A',
    typeKey: 'procurement',
    title: 'Replenish RM-001',
    objective: 'Meet demand',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '180',
    unit: 'EA',
    unitPriceMinor: 1000000,
    currency: 'INR',
  });
  assert.equal(draft.ok, true);
  assert.ok(draft.data.missingFields.includes('evidenceIds'));

  const incSub = await svc.submitDecision(maker, 'D-A', 1);
  assert.equal(incSub.ok, false);
  assert.equal(incSub.code, 'INCOMPLETE');

  // Complete draft -> idempotent submit
  const complete = await svc.createOrUpdateDraft(
    maker,
    {
      decisionId: 'D-A',
      typeKey: 'procurement',
      title: 'Replenish RM-001',
      objective: 'Meet demand',
      departmentId: 'PROC',
      snapshotId: 'snap-1',
      sku: 'RM-001',
      supplierId: 'SUP-A',
      quantity: '180',
      unit: 'EA',
      unitPriceMinor: 1000000,
      currency: 'INR',
      deliveryDate: '2026-12-15',
      payments: [{ date: '2026-12-15', amountMinor: 180000000 }],
      evidenceIds: ['ev-q1'],
    },
    1,
  );
  assert.equal(complete.ok, true);

  const sub1 = await svc.submitDecision(maker, 'D-A', 2, 'idem-sub-A');
  assert.equal(sub1.ok, true);
  assert.equal(sub1.data.status, 'SUBMITTED');
  // Same key + same request replays; same key + different request is a conflict (F-07)
  const sub2 = await svc.submitDecision(maker, 'D-A', 2, 'idem-sub-A');
  assert.equal(sub2.ok, true);
  assert.equal(sub2.version, 3);
  const sub3 = await svc.submitDecision(maker, 'D-A', 99, 'idem-sub-A');
  assert.equal(sub3.code, 'CONFLICT');
});

test('2D M06: save scenario pinned to published snapshot without mutating actuals', async () => {
  const batchStore = new InMemoryTenantStore('batches');
  const snapStore = new InMemoryTenantStore('snapshots');
  const scenStore = new InMemoryTenantStore('scenarios');
  const ing = new IngestionService(batchStore, new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twin = new BusinessTwinService(snapStore, ing);
  const scen = new ScenarioService(scenStore, twin);

  await ing.stageCsvUpload(maker, { batchId: 'b1', reportType: 'D01_CASH', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D01_CASH });
  await ing.publishBatch(checker, 'b1', 1);
  await twin.publishSnapshot(checker, { snapshotId: 'snap-1', asOf: SYNTHETIC_AS_OF });

  const s1 = await scen.saveScenario(maker, {
    scenarioId: 'scen-1',
    decisionId: 'D-A',
    decisionVersion: 3,
    baseSnapshotId: 'snap-1',
    type: 'PROPOSED',
    overrides: [{ variable: 'quantity', value: '100', unit: 'EA', reason: 'Budget cap test' }],
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.version, 1);

  const snapAfter = await twin.getSnapshot(checker, 'snap-1');
  assert.equal(snapAfter.ok, true);
  assert.equal(snapAfter.data.positions[0].actualMinor, 600000000);
});
