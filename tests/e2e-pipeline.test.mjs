// E2E over the real composition (tests/helpers/system.mjs mirrors src/index.ts):
// org → settings → ingestion → snapshot → decision → persisted analysis → M13 controls (from the
// analysis) → check → approve → policy change → reservation refused → fresh analysis → independent
// revalidation → reservation → the hold is counted once in the next decision's analysis.
// Settings, authority limits and rule activations are TEST FIXTURES (see helpers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystem, setTestParameter } from './helpers/system.mjs';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES, SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_CSV_D06_SALES_DEMAND, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_D05_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';

const L = 10_000_000;
const T = 't-e2e-g';
const a = (id, ...roles) => ({ tenantId: T, actorAccountId: id, roles });
const admin = a('u-admin', 'ADMIN');
const maker = a('u-maker', 'MAKER');
const maker2 = a('u-maker2', 'MAKER');
const checker = a('u-checker', 'CHECKER');
const approver = a('u-cfo', 'APPROVER');
const owner = a('u-ro1', 'BUSINESS_RULE_OWNER');
const owner2 = a('u-ro2', 'BUSINESS_RULE_OWNER');

test('E2E (Workstream G): controls, revalidation and holds all run on persisted pipeline analyses', async () => {
  const sys = await buildSystem(T);

  // Organisation (base currency INR) and TEST-FIXTURE settings
  const org = await sys.orgService.createOrUpdateDraft(admin, { id: 'ORG', name: 'Demo Manufacturing (synthetic)', industry: 'Manufacturing', baseCurrency: 'INR', units: [{ id: 'PROC', name: 'Procurement', type: 'DEPARTMENT', active: true }] });
  assert.equal((await sys.orgService.activateProfile(checker, 'ORG', org.data.recordVersion)).ok, true);
  await setTestParameter(sys, T, 'cash.minimumBuffer', { kind: 'MONEY', amountMinor: String(15 * L), currency: 'INR' });
  await setTestParameter(sys, T, 'stock.planningHorizon', { kind: 'DURATION', duration: { amount: 30, unit: 'DAYS' } });
  await setTestParameter(sys, T, 'stock.safetyStockPolicy', { kind: 'ENUM', value: 'SOFT' });

  // Day-1 data, published by a checker, plus manual capacity
  const files = [
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_D05_SOURCE_ID],
    ['D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND], ['D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
  ];
  let n = 0;
  for (const [type, csv, sourceId] of files) {
    const id = `b${++n}`;
    assert.equal((await sys.ingestionService.stageCsvUpload(maker, { batchId: id, reportType: type, asOf: SYNTHETIC_AS_OF, csvContent: csv, ...(sourceId ? { sourceId } : {}) })).ok, true);
    assert.equal((await sys.ingestionService.publishBatch(checker, id, 1)).ok, true);
  }
  assert.equal((await sys.ingestionService.stageManualCapacity(maker, { batchId: 'cap', asOf: SYNTHETIC_AS_OF, resourceId: 'RACKS', locationId: 'WH1', maxQty: '1000', usedQty: '100', unit: 'SLOT' })).ok, true);
  assert.equal((await sys.ingestionService.publishBatch(checker, 'cap', 1)).ok, true);
  const snap = await sys.twinService.publishSnapshot(checker, { snapshotId: 'snap', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap.ok, true, JSON.stringify(snap));

  // Decision C: 100 units, ₹10L paid on 22 Dec
  const input = (id, qty, payDate, by) => ({
    decisionId: id, typeKey: 'procurement', title: `Replenish RM-001 (${id})`, objective: 'Cover confirmed demand', departmentId: 'PROC', snapshotId: 'snap',
    sku: 'RM-001', supplierId: 'SUP-A', quantity: String(qty), unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR', deliveryDate: '2026-12-20', locationId: 'WH1',
    legalEntityId: 'LE-DEMO', payments: [{ date: payDate, amountMinor: qty * 1_000_000 }], evidenceIds: [`QUOTE-${id}`], _by: by,
  });
  const submit = async (id, qty, payDate, by) => {
    const { _by, ...body } = input(id, qty, payDate, by);
    const d = await sys.decisionService.createOrUpdateDraft(by, body);
    assert.equal(d.ok, true, JSON.stringify(d));
    const sub = await sys.decisionService.submitDecision(by, id, d.data.recordVersion);
    assert.equal(sub.ok, true, JSON.stringify(sub));
    return sub.data.recordVersion;
  };
  const v = await submit('C', 100, '2026-12-22', maker);
  const lc = async (actor, decisionId, decisionVersion, targetStage) => {
    const cur = await sys.stores.lifecycle.get(T, decisionId);
    const r = await sys.lifecycleService.transition(actor, { decisionId, decisionVersion, targetStage }, cur?.recordVersion ?? 0);
    assert.equal(r.ok, true, `${targetStage}: ${JSON.stringify(r)}`);
    return r.data;
  };
  await lc(maker, 'C', v, 'SUBMITTED');
  await lc(maker, 'C', v, 'EVALUATING');

  // Without an analysis the collision control fails closed
  const noAnalysis = await sys.controlsService.evaluateAndRecord(checker, 'C', v);
  assert.equal(noAnalysis.data.report.overallCleared, false);

  const run1 = await sys.analysisPipeline.runAnalysis(maker, { decisionId: 'C', decisionVersion: v });
  assert.equal(run1.ok, true, JSON.stringify(run1));
  assert.equal(run1.data.status, 'COMPLETE', JSON.stringify(run1.data.steps.map((s) => [s.step, s.status, s.reasons])));
  const ctl = await sys.controlsService.evaluateAndRecord(checker, 'C', v);
  assert.equal(ctl.data.report.overallCleared, true, JSON.stringify(ctl.data.report.outcomes));

  await lc(checker, 'C', v, 'REVIEW');
  const chk = await sys.approvalService.recordCheck(checker, { decisionId: 'C', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(chk.ok, true, JSON.stringify(chk));
  await lc(checker, 'C', v, 'PENDING_APPROVAL');
  assert.equal((await sys.authorityService.setAuthority(owner, { approverActorId: 'u-cfo', limitMinor: String(20 * L), currency: 'INR', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT', scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-01-01T00:00:00.000Z', reason: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT' }, 0)).ok, true);
  assert.equal((await sys.authorityService.confirmAuthority(owner2, 'u-cfo', 1)).ok, true);
  const app = await sys.approvalService.approve(approver, { decisionId: 'C', decisionVersion: v }, chk.data.recordVersion);
  assert.equal(app.ok, true, JSON.stringify(app));
  await lc(approver, 'C', v, 'APPROVED_PENDING_RESERVE');

  // An approved policy change (ORG scope) affects C: reservation is refused until revalidated
  await setTestParameter(sys, T, 'stock.planningHorizon', { kind: 'DURATION', duration: { amount: 45, unit: 'DAYS' } });
  const status = await sys.lifecycleService.getRevalidationStatus(checker, 'C');
  assert.equal(status.data.status, 'NEEDS_REVALIDATION');
  await sys.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 60 * L });
  const blocked = await sys.reservationService.reserveResources(approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(blocked.code, 'CONFLICT');
  assert.match(blocked.issues[0].message, /NEEDS_REVALIDATION/);

  // The pre-change run cannot be used; a fresh run under the new epoch can
  const rec = await sys.stores.lifecycle.get(T, 'C');
  const stale = await sys.lifecycleService.recordRevalidation(checker, { decisionId: 'C', decisionVersion: v, analysisRef: run1.data.analysisId, policyEpoch: status.data.currentPolicyEpoch }, rec.recordVersion);
  assert.equal(stale.code, 'STALE_VERSION', JSON.stringify(stale));
  const run2 = await sys.analysisPipeline.runAnalysis(checker, { decisionId: 'C', decisionVersion: v });
  assert.equal(run2.data.status, 'COMPLETE');
  assert.equal(run2.data.policyEpoch, status.data.currentPolicyEpoch);
  const reval = await sys.lifecycleService.recordRevalidation(checker, { decisionId: 'C', decisionVersion: v, analysisRef: run2.data.analysisId, policyEpoch: run2.data.policyEpoch }, rec.recordVersion);
  assert.equal(reval.ok, true, JSON.stringify(reval));

  // C4: C (100 units) improves the shortage but leaves 100 units of SO-2 unmet; nothing is reserved
  // until the full residual is assigned to an owner and tracked — by someone other than the maker.
  const so = run2.data.steps.find((s) => s.step === 'stock-out').output;
  assert.equal(so.classification, 'CONDITIONAL_IMPROVEMENT');
  assert.equal(so.residualShortageUnits, 100);
  const refused = await sys.reservationService.reserveResources(approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(refused.code, 'CONFLICT');
  assert.match(refused.issues[0].message, /^STOCK_OUT: The residual shortage of 100 units/);
  const assign = (actor, residualUnits = 100) => sys.feasibilityGate.assignResidualShortage(actor, { decisionId: 'C', decisionVersion: v, ownerId: 'u-planner', trackingRef: 'KAN-77', residualUnits }, 0);
  assert.equal((await assign({ ...maker, roles: ['MAKER', 'CHECKER'] })).code, 'FORBIDDEN');
  assert.equal((await assign(checker, 60)).code, 'VALIDATION_ERROR'); // must cover the full residual
  assert.equal((await assign(checker)).ok, true);

  const reserved = await sys.reservationService.reserveResources(approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  await lc(approver, 'C', v, 'RESERVED');

  // Decision D (another maker) sees C's hold once — as a hold, not as a proposal
  const vd = await submit('D', 50, '2026-12-23', maker2);
  await lc(maker2, 'D', vd, 'SUBMITTED');
  const runD = await sys.analysisPipeline.runAnalysis(maker2, { decisionId: 'D', decisionVersion: vd });
  const cash = runD.data.steps.find((s) => s.step === 'cash').output;
  assert.deepEqual(cash.events.filter((e) => e.kind === 'HOLD').map((e) => [e.eventId, e.amountMinor]), [[`HOLD:C:v${v}:CASH:BANK1:unbound`, 10 * L]]);
  assert.equal(cash.events.filter((e) => e.eventId.startsWith('PROPOSED:C:')).length, 0);
  // 60 − 10 (C held, data date) − 5 (15 Dec) → 45 → +20 (22 Dec) → 65 − 5 (D, 23 Dec) = 60; lowest 45L
  assert.equal(cash.expected.minBalanceMinor, 45 * L);
  assert.equal(cash.feasibility, 'FEASIBLE');
  const colD = runD.data.steps.find((s) => s.step === 'collision').output;
  assert.deepEqual(colD.individualResults.map((r) => r.decisionId), ['D']);
});
