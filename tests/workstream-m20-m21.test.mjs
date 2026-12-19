// Step 11b — M20 continuous revalidation and M21 recovery over the real composition
// (tests/helpers/system.mjs mirrors src/index.ts). Settings, authority limits and rule
// activations are TEST FIXTURES, never business decisions. Figures follow BL05 V03 (₹ lakh).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSystem, setTestParameter } from './helpers/system.mjs';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES, SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_CSV_D06_SALES_DEMAND, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_D05_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';
import { assessMateriality, revalidationRunId, StoreDataRevalidationGate } from '../dist/src/lifecycle/m20-revalidation.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { remainingScopeOf } from '../dist/src/analysis/remaining-scope.js';

const L = 10_000_000;

function actors(T) {
  const a = (id, ...roles) => ({ tenantId: T, actorAccountId: id, roles });
  return {
    admin: a('u-admin', 'ADMIN'), maker: a('u-maker', 'MAKER'), checker: a('u-checker', 'CHECKER'), checker2: a('u-checker2', 'CHECKER'),
    approver: a('u-cfo', 'APPROVER'), owner: a('u-ro1', 'BUSINESS_RULE_OWNER'), owner2: a('u-ro2', 'BUSINESS_RULE_OWNER'),
  };
}

async function setup(T) {
  const sys = await buildSystem(T);
  const A = actors(T);
  const org = await sys.orgService.createOrUpdateDraft(A.admin, { id: 'ORG', name: 'Demo Manufacturing (synthetic)', industry: 'Manufacturing', baseCurrency: 'INR', units: [{ id: 'PROC', name: 'Procurement', type: 'DEPARTMENT', active: true }] });
  assert.equal((await sys.orgService.activateProfile(A.checker, 'ORG', org.data.recordVersion)).ok, true);
  await setTestParameter(sys, T, 'cash.minimumBuffer', { kind: 'MONEY', amountMinor: String(15 * L), currency: 'INR' });
  await setTestParameter(sys, T, 'stock.planningHorizon', { kind: 'DURATION', duration: { amount: 30, unit: 'DAYS' } });
  await setTestParameter(sys, T, 'stock.safetyStockPolicy', { kind: 'ENUM', value: 'SOFT' });
  await setTestParameter(sys, T, 'd05.outstandingMeaning', { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  await setTestParameter(sys, T, 'd05.receiptConfirmation', { kind: 'ENUM', value: 'CONFIRMED_REPLENISHMENT' }, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  assert.equal((await sys.authorityService.setAuthority(A.owner, { approverActorId: 'u-cfo', limitMinor: String(20 * L), currency: 'INR', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT', scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-01-01T00:00:00.000Z', reason: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT' }, 0)).ok, true);
  assert.equal((await sys.authorityService.confirmAuthority(A.owner2, 'u-cfo', 1)).ok, true);
  const ctx = { sys, T, A, batch: 0 };
  await publish(ctx, 'S1', SYNTHETIC_AS_OF, [
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_D05_SOURCE_ID],
    ['D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND], ['D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
  ], true);
  await sys.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 60 * L });
  return ctx;
}

async function publish(ctx, snapshotId, asOf, files, capacity = false) {
  const { sys, A } = ctx;
  for (const [type, csv, sourceId] of files) {
    const id = `b${++ctx.batch}`;
    const staged = await sys.ingestionService.stageCsvUpload(A.maker, { batchId: id, reportType: type, asOf, csvContent: csv, ...(sourceId ? { sourceId } : {}) });
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal((await sys.ingestionService.publishBatch(A.checker, id, 1)).ok, true);
  }
  if (capacity) {
    assert.equal((await sys.ingestionService.stageManualCapacity(A.maker, { batchId: 'cap', asOf, resourceId: 'RACKS', locationId: 'WH1', maxQty: '1000', usedQty: '100', unit: 'SLOT' })).ok, true);
    assert.equal((await sys.ingestionService.publishBatch(A.checker, 'cap', 1)).ok, true);
  }
  const snap = await sys.twinService.publishSnapshot(A.checker, { snapshotId, asOf });
  assert.equal(snap.ok, true, JSON.stringify(snap));
  return snap.data;
}

async function lc(ctx, actor, decisionId, decisionVersion, targetStage, expectOk = true) {
  const cur = await ctx.sys.stores.lifecycle.get(ctx.T, decisionId);
  const r = await ctx.sys.lifecycleService.transition(actor, { decisionId, decisionVersion, targetStage }, cur?.recordVersion ?? 0);
  if (expectOk) assert.equal(r.ok, true, `${targetStage}: ${JSON.stringify(r)}`);
  return r;
}

const body = (id, { qty, payments, snapshotId, deliveryDate = '2026-12-20', sku = 'RM-001' }) => ({
  decisionId: id, typeKey: 'procurement', title: `Replenish RM-001 (${id})`, objective: 'Cover confirmed demand', departmentId: 'PROC', snapshotId,
  sku, supplierId: 'SUP-A', quantity: String(qty), unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR', deliveryDate, locationId: 'WH1',
  legalEntityId: 'LE-DEMO', payments, evidenceIds: [`QUOTE-${id}`],
});

/** M05 draft + submit; returns the submitted version. */
async function saveAndSubmit(ctx, id, spec) {
  const d = await ctx.sys.decisionService.createOrUpdateDraft(ctx.A.maker, body(id, spec));
  assert.equal(d.ok, true, JSON.stringify(d));
  const sub = await ctx.sys.decisionService.submitDecision(ctx.A.maker, id, d.data.recordVersion);
  assert.equal(sub.ok, true, JSON.stringify(sub));
  return sub.data.recordVersion;
}

/** Residual shortage of the version's latest run assigned by an independent checker (C4). */
async function assignResidual(ctx, id, v) {
  const { sys, T, A } = ctx;
  const latest = await sys.analysisPipeline.latest(T, id, v);
  const so = latest.steps.find((s) => s.step === 'stock-out').output;
  if (!so.requiresResidualAssignment) return;
  const ev = await sys.feasibilityGate.getEvidence(A.checker, id, v);
  const r = await sys.feasibilityGate.assignResidualShortage(A.checker, { decisionId: id, decisionVersion: v, ownerId: 'u-planner', trackingRef: 'KAN-77', residualUnits: so.residualShortageUnits }, ev.data?.recordVersion ?? 0);
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** SUBMITTED → … → APPROVED_PENDING_RESERVE with a persisted analysis, controls, check and a fresh approval. */
async function approveVersion(ctx, id, v) {
  const { sys, A } = ctx;
  await lc(ctx, A.maker, id, v, 'SUBMITTED');
  await lc(ctx, A.maker, id, v, 'EVALUATING');
  const run = await sys.analysisPipeline.runAnalysis(A.maker, { decisionId: id, decisionVersion: v });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.data.status, 'COMPLETE', JSON.stringify(run.data.steps.map((s) => [s.step, s.status, s.reasons])));
  const ctl = await sys.controlsService.evaluateAndRecord(A.checker, id, v);
  assert.equal(ctl.data.report.overallCleared, true, JSON.stringify(ctl.data.report.outcomes));
  await lc(ctx, A.checker, id, v, 'REVIEW');
  const chk = await sys.approvalService.recordCheck(A.checker, { decisionId: id, decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(chk.ok, true, JSON.stringify(chk));
  await lc(ctx, A.checker, id, v, 'PENDING_APPROVAL');
  const app = await sys.approvalService.approve(A.approver, { decisionId: id, decisionVersion: v }, chk.data.recordVersion);
  assert.equal(app.ok, true, JSON.stringify(app));
  await lc(ctx, A.approver, id, v, 'APPROVED_PENDING_RESERVE');
  await assignResidual(ctx, id, v);
  return run.data;
}

const cashOf = (rec) => rec.steps.find((s) => s.step === 'cash').output;

test('M20/M21 (BL05 V03): newer data is revalidated, C goes STALE with an exact gap of 8L, recovery moves C to W3 and amends the hold atomically', async () => {
  const T = 't-m20-v03';
  const ctx = await setup(T);
  const { sys, A } = ctx;

  // C: 100 units, ₹10L paid in W2 (22 Dec), approved and reserved on S1.
  const v = await saveAndSubmit(ctx, 'C', { qty: 100, payments: [{ date: '2026-12-22', amountMinor: 10 * L }], snapshotId: 'S1' });
  await approveVersion(ctx, 'C', v);
  const reserved = await sys.reservationService.reserveResources(A.approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  await lc(ctx, A.approver, 'C', v, 'RESERVED');
  assert.equal((await sys.twinService.getSnapshotHead(A.checker)).data.snapshotId, 'S1');
  assert.equal((await sys.revalidationService.getDataRevalidationStatus(A.checker, 'C')).data.status, 'CURRENT');

  // S2: a change unrelated to C (another SKU's stock). The head moves; C may not start execution
  // until revalidated, even though nobody has run the revalidation yet (T-M20-05).
  await publish(ctx, 'S2', '2026-12-15', [['D04_STOCK', SYNTHETIC_CSV_D04_STOCK.replaceAll('2026-12-14', '2026-12-15') + '\nRM-002,WH1,2026-12-15,500,EA,50000000,INR,0,1']]);
  assert.equal((await sys.twinService.getSnapshotHead(A.checker)).data.snapshotId, 'S2');
  const early = await lc(ctx, A.approver, 'C', v, 'EXECUTING', false);
  assert.equal(early.code, 'CONFLICT');
  assert.match(early.issues[0].message, /^DATA_REVALIDATION_REQUIRED: snapshot S2/);

  // Only someone independent of the makers revalidates (the maker also lacks the role).
  assert.equal((await sys.revalidationService.revalidateDecision({ ...A.maker, roles: ['MAKER', 'CHECKER'] }, { decisionId: 'C' })).code, 'FORBIDDEN');
  const r2 = await sys.revalidationService.revalidateDecision(A.checker, { decisionId: 'C' });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.data.run.outcome, 'UNAFFECTED', JSON.stringify(r2.data.run)); // T-M20-02: unrelated change, nothing material moved
  assert.equal(r2.data.run.runId, revalidationRunId('C', v, 'S2'));
  assert.equal(r2.data.stage, 'RESERVED');
  const latest2 = await sys.analysisPipeline.latest(T, 'C', v);
  assert.equal(latest2.analysisId, r2.data.run.newRunId);
  assert.equal(latest2.snapshotId, 'S2');
  assert.equal(latest2.basis, 'REVALIDATION');
  // T-M20-03: the same trigger is not processed twice (no new analysis, same run).
  const analysesBefore = (await sys.stores.analyses.listByTenant(T)).length;
  const again = await sys.revalidationService.revalidateDecision(A.checker2, { decisionId: 'C' });
  assert.equal(again.data.run.runId, r2.data.run.runId);
  assert.equal(again.data.run.byActorId, 'u-checker');
  assert.equal((await sys.stores.analyses.listByTenant(T)).length, analysesBefore);
  assert.equal((await sys.analysisPipeline.latest(T, 'C', v)).analysisId, latest2.analysisId);
  // The new run is the one the execution gate uses: its residual is assigned again, then C executes.
  await assignResidual(ctx, 'C', v);
  await lc(ctx, A.approver, 'C', v, 'EXECUTING');

  // S3 (BL05 V03): an unexpected payment leaves ₹22L, INV-S1 (₹5L) is overdue, and the ₹20L
  // collection moves from W2 (22 Dec) to W3 (29 Dec).
  await publish(ctx, 'S3', '2026-12-16', [
    ['D01_CASH', 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable\nBANK1,2026-12-16,INR,220000000,0,LE-DEMO,0,TRUE'],
    ['D02_RECEIVABLES', 'invoiceId,customerId,asOf,outstandingMinor,dueDate,expectedDate,currency\nINV-C1,CUST1,2026-12-16,200000000,2026-12-22,2026-12-29,INR'],
    ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES.replaceAll('2026-12-14', '2026-12-16')],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK.replaceAll('2026-12-14', '2026-12-16')],
  ]);
  // A snapshot published later for an earlier data date is kept, but never moves the head back.
  await publish(ctx, 'S2-late', '2026-12-15', []);
  assert.equal((await sys.twinService.getSnapshotHead(A.checker)).data.snapshotId, 'S3');
  // Binding is a new commitment: it waits for revalidation on S3 too.
  const lineId = `C:v${v}:CASH:BANK1`;
  const line0 = (await sys.reservationService.getDecisionHolds(T, 'C')).find((l) => l.reservationId === lineId);
  const bindEarly = await sys.reservationService.bindToObligation(A.approver, lineId, 4 * L, 'PO-C1', line0.recordVersion);
  assert.equal(bindEarly.code, 'CONFLICT');
  assert.match(bindEarly.issues[0].message, /^DATA_REVALIDATION_REQUIRED/);

  const batch = await sys.revalidationService.revalidateActiveDecisions(A.checker);
  assert.equal(batch.ok, true, JSON.stringify(batch));
  assert.deepEqual(batch.data.processed.map((p) => [p.decisionId, p.outcome, p.stage]), [['C', 'STALE', 'STALE']]);
  const run3 = (await sys.revalidationService.getDataRevalidationStatus(A.checker, 'C')).data.run;
  assert.equal(run3.triggerEventId, 'SNAPSHOT_PUBLISHED:S3');
  assert.equal(run3.oldRunId, latest2.analysisId);
  assert.match(run3.staleReasons[0], /^CASH_HARD_BREACH: the expected path breaches the buffer on 2026-12-22/);
  // T-V01: W1 cash 17 (22 − 5), C paid in W2 → 7, buffer 15 → gap exactly 8.
  const cash3 = cashOf(await sys.analysisPipeline.latest(T, 'C', v));
  assert.equal(cash3.expected.minBalanceMinor, 7 * L);
  assert.equal(cash3.expected.minHeadroomMinor, -8 * L);
  assert.equal(cash3.feasibility, 'NOT_FEASIBLE');

  // Holds remain until explicit release (V02); the stale decision cannot execute (T-V04).
  const held = await sys.reservationService.getDecisionHolds(T, 'C');
  assert.deepEqual(held.map((l) => [l.reservationId, l.heldUnboundMinor, l.status]), [[lineId, 10 * L, 'RESERVED']]);
  assert.equal((await sys.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 50 * L);
  assert.equal((await lc(ctx, A.maker, 'C', v, 'PARTIALLY_EXECUTED', false)).code, 'CONFLICT');
  const actual = await sys.actualsService.recordEvent(A.maker, { eventId: 'grn-1', decisionId: 'C', taskId: 'KAN-1', eventType: 'RECEIPT', effectiveDate: '2026-12-16', qty: '10', unit: 'EA', evidenceIds: ['grn-1'] });
  assert.equal(actual.code, 'CONFLICT');
  // A repeated trigger creates no duplicate (T-V03).
  const dup = await sys.revalidationService.revalidateDecision(A.checker2, { decisionId: 'C' });
  assert.equal(dup.data.run.runId, run3.runId);
  assert.equal(dup.data.stage, 'STALE');
  assert.equal((await sys.revalidationService.listRevalidationRuns(A.checker, 'C')).data.length, 2);

  // ---- M21: recovery of the unexecuted remainder -------------------------------------------
  assert.equal((await sys.recoveryService.startRecovery(A.checker, { decisionId: 'C', reason: 'W3' })).code, 'FORBIDDEN');
  assert.equal((await sys.recoveryService.startRecovery({ tenantId: T, actorAccountId: 'u-maker2', roles: ['MAKER'] }, { decisionId: 'C', reason: 'not mine' })).code, 'FORBIDDEN');
  const started = await sys.recoveryService.startRecovery(A.maker, { decisionId: 'C', reason: 'Supplier confirmed payment after the W3 collection' });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.data.stage, 'RECOVERY');
  const plan = started.data.plan;
  assert.equal(plan.staleVersion, v);
  assert.equal(plan.triggerRunId, run3.runId);
  assert.equal(plan.remainingQty, '100');
  assert.deepEqual(plan.remainingClaims, [{ reservationId: lineId, resourceKey: 'CASH:BANK1', heldUnboundMinor: 10 * L }]);
  assert.deepEqual(plan.frozenEventIds, []);
  assert.equal((await sys.recoveryService.startRecovery(A.maker, { decisionId: 'C', reason: 'again' })).data.plan.planId, plan.planId); // no duplicate recovery

  // A version larger than the remainder cannot be linked; the remainder, pinned to S3 and paid in W3, can.
  const tooBig = await saveAndSubmit(ctx, 'C', { qty: 120, payments: [{ date: '2026-12-30', amountMinor: 12 * L }], snapshotId: 'S3' });
  const refused = await sys.recoveryService.linkRecoveryVersion(A.maker, { decisionId: 'C', newVersion: tooBig }, plan.recordVersion);
  assert.equal(refused.code, 'VALIDATION_ERROR');
  assert.match(refused.issues[0].message, /only the unexecuted, unbound remainder \(100 EA\)/);
  const otherSku = await saveAndSubmit(ctx, 'C', { qty: 50, payments: [{ date: '2026-12-30', amountMinor: 5 * L }], snapshotId: 'S3', sku: 'RM-002' });
  const refusedSku = await sys.recoveryService.linkRecoveryVersion(A.maker, { decisionId: 'C', newVersion: otherSku }, plan.recordVersion);
  assert.equal(refusedSku.code, 'VALIDATION_ERROR');
  assert.match(refusedSku.issues[0].message, /keeps the SKU, unit and currency/);
  assert.equal((await lc(ctx, A.maker, 'C', v, 'DRAFT', false)).code, 'INCOMPLETE'); // M17: link first
  const v2 = await saveAndSubmit(ctx, 'C', { qty: 100, payments: [{ date: '2026-12-30', amountMinor: 10 * L }], snapshotId: 'S3' });
  const linked = await sys.recoveryService.linkRecoveryVersion(A.maker, { decisionId: 'C', newVersion: v2 }, plan.recordVersion);
  assert.equal(linked.ok, true, JSON.stringify(linked));
  assert.equal(linked.data.stage, 'DRAFT');
  // Out of a recovery, only the linked version may be resubmitted (not the refused, larger one).
  const wrong = await lc(ctx, A.maker, 'C', tooBig, 'SUBMITTED', false);
  assert.equal(wrong.code, 'CONFLICT');
  assert.match(wrong.issues[0].message, new RegExp(`^Only the linked recovery version v${v2} can be resubmitted`));

  // Fresh analysis, controls, independent check and a FRESH approval of the recovery version.
  const recRun = await approveVersion(ctx, 'C', v2);
  const recCash = cashOf(recRun);
  // V03: W2 cash 17, W3 cash 27 (receipt 20 on 29 Dec, C paid 10 on 30 Dec). Swetha F: the
  // committed-only path (no collections) still breaches — 17 − 10 = 7 against 15 — so the recovery
  // is CONDITIONALLY_FEASIBLE on the W3 collection, revalidated before execution. The old unbound
  // hold is replaceable by its own decision, so it is not counted against the recovery version.
  assert.equal(recCash.feasibility, 'CONDITIONALLY_FEASIBLE');
  assert.equal(recCash.committedOnly.minHeadroomMinor, -8 * L);
  assert.equal(recCash.expected.minBalanceMinor, 17 * L);
  assert.equal(recCash.expected.minHeadroomMinor, 2 * L);
  assert.equal(recCash.expected.closingMinor, 27 * L);
  assert.deepEqual(recCash.receiptDependencies.map((r) => [r.date, r.amountMinor]), [['2026-12-29', 20 * L]]);
  assert.equal(recCash.events.filter((e) => e.kind === 'HOLD').length, 0);

  // A failed amendment leaves the original hold (M21-R04).
  sys.reservationStore.failNextCommits(1);
  const failed = await sys.reservationService.reserveResources(A.approver, { decisionId: 'C', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(failed.code, 'STORAGE_ERROR');
  assert.deepEqual((await sys.reservationService.getDecisionHolds(T, 'C')).map((l) => [l.reservationId, l.heldUnboundMinor]), [[lineId, 10 * L]]);
  assert.equal((await sys.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 50 * L);

  // The amendment replaces the stale version's unbound hold in the same commit (no double hold).
  const amended = await sys.reservationService.reserveResources(A.approver, { decisionId: 'C', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  assert.equal(amended.ok, true, JSON.stringify(amended));
  assert.equal((await sys.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 50 * L);
  const oldLine = await sys.reservationStore.getLine(T, lineId);
  assert.deepEqual([oldLine.heldUnboundMinor, oldLine.releasedMinor, oldLine.status], [0, 10 * L, 'CANCELLED']);
  assert.deepEqual((await sys.reservationService.getDecisionHolds(T, 'C')).map((l) => [l.reservationId, l.heldUnboundMinor]), [[`C:v${v2}:CASH:BANK1`, 10 * L]]);
  const ev = sys.reservationStore.ledgerEvents(T).find((e) => e.decisionVersion === v2 && e.eventType === 'RESERVED');
  assert.deepEqual(ev.released, [{ reservationId: lineId, resourceKey: 'CASH:BANK1', amountMinor: 10 * L }]);
  assert.match(ev.reason, /^AMENDMENT: replaces the unbound holds of v/);
  await lc(ctx, A.approver, 'C', v2, 'RESERVED'); // pinned to the head: no data revalidation needed
  assert.equal((await sys.recoveryService.getRecoveryPlan(A.checker, 'C')).data.status, 'RECOVERED');
});

test('M20/M21: a partly executed decision is revalidated on its remaining scope; bound obligations are carried and consumed under the recovery version', async () => {
  const T = 't-m20-exec';
  const ctx = await setup(T);
  const { sys, A } = ctx;
  const v = await saveAndSubmit(ctx, 'C', { qty: 100, payments: [{ date: '2026-12-22', amountMinor: 10 * L }], snapshotId: 'S1' });
  await approveVersion(ctx, 'C', v);
  // Newer data arrives between approval and reservation: M16 takes no hold until it is revalidated.
  await publish(ctx, 'S1b', '2026-12-15', [['D04_STOCK', SYNTHETIC_CSV_D04_STOCK.replaceAll('2026-12-14', '2026-12-15') + '\nRM-002,WH1,2026-12-15,500,EA,50000000,INR,0,1']]);
  const reserve = () => sys.reservationService.reserveResources(A.approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 * L }] });
  const notYet = await reserve();
  assert.equal(notYet.code, 'CONFLICT');
  assert.match(notYet.issues[0].message, /^DATA_REVALIDATION_REQUIRED: snapshot S1b/);
  assert.equal((await sys.revalidationService.revalidateDecision(A.checker, { decisionId: 'C' })).data.run.outcome, 'UNAFFECTED');
  await assignResidual(ctx, 'C', v);
  assert.equal((await reserve()).ok, true);
  await lc(ctx, A.approver, 'C', v, 'RESERVED');
  await lc(ctx, A.approver, 'C', v, 'EXECUTING');
  // ₹4L of the hold is bound to PO-C1 (40 units), which then appears in the published D05.
  const lineId = `C:v${v}:CASH:BANK1`;
  const bound = await sys.reservationService.bindToObligation(A.approver, lineId, 4 * L, 'PO-C1', 1);
  assert.equal(bound.ok, true, JSON.stringify(bound));

  await publish(ctx, 'S2', '2026-12-16', [
    ['D01_CASH', 'accountId,asOf,currency,balanceMinor,restrictedMinor,legalEntityId,earmarkedMinor,transferable\nBANK1,2026-12-16,INR,220000000,0,LE-DEMO,0,TRUE'],
    ['D02_RECEIVABLES', 'invoiceId,customerId,asOf,outstandingMinor,dueDate,expectedDate,currency\nINV-C1,CUST1,2026-12-16,200000000,2026-12-22,2026-12-29,INR'],
    ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES.replaceAll('2026-12-14', '2026-12-16')],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK.replaceAll('2026-12-14', '2026-12-16')],
    ['D05_OPEN_PO', `${SYNTHETIC_CSV_D05_OPEN_PO_EMPTY}\nPO-C1,1,SUP-A,RM-001,WH1,40,EA,1000000,2026-12-20,2027-01-05,40000000,INR,40000000,,0`, SYNTHETIC_D05_SOURCE_ID],
  ]);
  const r = await sys.revalidationService.revalidateDecision(A.checker, { decisionId: 'C' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rec = await sys.analysisPipeline.latest(T, 'C', v);
  // The ₹4L bound to PO-C1 is in the data (as the PO commitment on 5 Jan): only ₹6L remains planned
  // for 22 Dec, and only 60 units remain to deliver (40 are pending on the bound PO).
  assert.equal(rec.remainingScope.adjustments.representedCashMinor, 4 * L);
  assert.equal(rec.remainingScope.adjustments.representedBasis, 'BOUND_OBLIGATIONS_IN_SNAPSHOT');
  assert.equal(rec.remainingScope.adjustments.pendingPoQty, '40');
  assert.equal(rec.remainingScope.quantity, '60');
  assert.deepEqual(rec.remainingScope.payments, [{ date: '2026-12-22', amountMinor: 6 * L }]);
  const cash = cashOf(rec);
  assert.deepEqual(cash.events.filter((e) => e.eventId.startsWith('PO:') || e.eventId.startsWith('PROPOSED:')).map((e) => [e.eventId, e.date, e.amountMinor]), [
    ['PROPOSED:C:pay1', '2026-12-22', 6 * L],
    ['PO:PO-C1', '2027-01-05', 4 * L],
  ]);
  assert.equal(cash.expected.minHeadroomMinor, -4 * L); // 22 − 5 − 6 = 11 against a 15 buffer
  assert.equal(r.data.run.outcome, 'STALE');
  assert.equal(r.data.stage, 'STALE');

  const started = await sys.recoveryService.startRecovery(A.maker, { decisionId: 'C', reason: 'Pay the unbound remainder after the W3 collection' });
  assert.equal(started.ok, true, JSON.stringify(started));
  const plan = started.data.plan;
  assert.equal(plan.remainingQty, '60');
  assert.deepEqual(plan.frozenEventIds, [`M16:${lineId}`]);
  assert.deepEqual(plan.boundObligations, [{ reservationId: lineId, resourceKey: 'CASH:BANK1', obligationId: 'PO-C1', boundMinor: 4 * L, consumedMinor: 0 }]);
  assert.deepEqual(plan.remainingClaims, [{ reservationId: lineId, resourceKey: 'CASH:BANK1', heldUnboundMinor: 6 * L }]);

  const v2 = await saveAndSubmit(ctx, 'C', { qty: 60, payments: [{ date: '2026-12-30', amountMinor: 6 * L }], snapshotId: 'S2' });
  assert.equal((await sys.recoveryService.linkRecoveryVersion(A.maker, { decisionId: 'C', newVersion: v2 }, plan.recordVersion)).ok, true);
  const recRun = await approveVersion(ctx, 'C', v2);
  const recCash = cashOf(recRun);
  // The carried bound line counts once (PO-C1 is in the data); the replaced unbound hold not at all.
  assert.deepEqual(recCash.holdsCountedOnce, [{ reservationId: lineId, obligationId: 'PO-C1' }]);
  assert.equal(recCash.expected.minBalanceMinor, 17 * L);
  assert.equal(recCash.expected.closingMinor, 27 * L); // 17 + 20 − 6 (C, 30 Dec) − 4 (PO-C1, 5 Jan)
  assert.equal(recCash.feasibility, 'CONDITIONALLY_FEASIBLE'); // committed-only: 17 − 6 − 4 = 7 < 15

  const amended = await sys.reservationService.reserveResources(A.approver, { decisionId: 'C', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 6 * L }] });
  assert.equal(amended.ok, true, JSON.stringify(amended));
  assert.equal((await sys.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 50 * L); // 6 released, 6 held
  const lines = await sys.reservationService.getDecisionHolds(T, 'C');
  assert.deepEqual(lines.map((l) => [l.reservationId, l.heldUnboundMinor, l.convertedBoundMinor]), [[`C:v${v2}:CASH:BANK1`, 6 * L, 0], [lineId, 0, 4 * L]]);
  await lc(ctx, A.approver, 'C', v2, 'RESERVED');
  // Swetha F: execution waits for an independent revalidation of the W3 collection it depends on.
  const noReceipt = await lc(ctx, A.approver, 'C', v2, 'EXECUTING', false);
  assert.equal(noReceipt.code, 'CONFLICT');
  assert.match(noReceipt.issues[0].message, /RECEIPT_REVALIDATION_REQUIRED/);
  const gateEv = await sys.feasibilityGate.getEvidence(A.checker, 'C', v2);
  const confirmed = await sys.feasibilityGate.confirmReceiptDependencies(A.checker, { decisionId: 'C', decisionVersion: v2, evidenceRef: 'TEST-FIXTURE-REMITTANCE-ADVICE' }, gateEv.data?.recordVersion ?? 0);
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  await lc(ctx, A.approver, 'C', v2, 'EXECUTING');
  // The bound PO is paid under the recovery version (the line is governed by the version carrying it).
  const old = await sys.reservationStore.getLine(T, lineId);
  const consumed = await sys.reservationService.consume(A.approver, lineId, 4 * L, old.recordVersion);
  assert.equal(consumed.ok, true, JSON.stringify(consumed));
  assert.deepEqual([consumed.data.convertedBoundMinor, consumed.data.consumedActualMinor], [0, 4 * L]);
  // Cancellation keeps the frozen facts: the carried line's consumed amount blocks a cancel of v2.
  const cancel = await lc(ctx, A.maker, 'C', v2, 'CANCELLED', false);
  assert.equal(cancel.code, 'CONFLICT');
  assert.match(cancel.issues[0].message, /Bound or consumed amounts exist/);
});

test('M20/M21 wiring: the Forge composition root uses the same head store, data gate, recovery link and execution port', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(src, /new BusinessTwinService\([^;]*new ForgeKvsTenantStore<SnapshotHeadRecord>\('snapshot-head'\)\)/);
  assert.match(src, /new StoreDataRevalidationGate\(revalidationRunStore, twinService\)/);
  assert.match(src, /new StoreLifecycleReader\(lifecycleStore, policyEpochReader, decisionReader, dataRevalidationGate\)/);
  assert.match(src, /dataRevalidation: dataRevalidationGate,/);
  assert.match(src, /recovery: new StoreRecoveryLinkReader\(recoveryPlanStore\)/);
  assert.match(src, /execution: \{\s*ownLines: [^\n]*reservationService\.getDecisionHolds[^\n]*\n\s*actuals: [^\n]*actualsService\.eventsFor/);
  assert.match(src, /new ContinuousRevalidationService\(\{[\s\S]*?transitions: lifecycleService,[\s\S]*?resolveRevalidationTolerance/);
  assert.match(src, /new DecisionRecoveryService\(\{[\s\S]*?transitions: lifecycleService,/);
  for (const name of ['getSnapshotHead', 'revalidateDecision', 'revalidateActiveDecisions', 'getDataRevalidationStatus', 'listRevalidationRuns', 'startRecovery', 'linkRecoveryVersion', 'getRecoveryPlan']) {
    assert.match(src, new RegExp(`defineAuthed\\('${name}'`), `${name} is exposed through the role-resolving wrapper`);
  }
});

// ---- pure units -------------------------------------------------------------------------------
const run = (id, steps, status = 'COMPLETE') => ({ analysisId: id, status, steps });
const cashStep = (feasibility, expectedHeadroom, committedHeadroom = expectedHeadroom) => ({
  step: 'cash', module: 'M02', status: 'OK', reasons: [],
  output: { feasibility, baseCurrency: 'INR', committedOnly: { minHeadroomMinor: committedHeadroom }, expected: { minHeadroomMinor: expectedHeadroom, firstBreachDate: expectedHeadroom < 0 ? '2026-12-22' : null } },
});
const stockStep = (classification, residual = 0) => ({ step: 'stock-out', module: 'M08', status: 'OK', reasons: [], output: { classification, residualShortageUnits: residual } });
const colStep = (ok = true) => ({ step: 'collision', module: 'M11', status: 'OK', reasons: [], output: { combinedFeasible: ok, combinedCashGapMinor: ok ? 0 : 5, combinedBudgetGapMinor: 0, combinedCapacityBreached: false } });

test('M20 materiality: hard breaches, verdict changes and the approved tolerance (nothing arbitrary)', () => {
  const base = run('a', [cashStep('FEASIBLE', 40 * L), stockStep('FEASIBLE'), colStep()]);
  assert.equal(assessMateriality(base, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('FEASIBLE'), colStep()])).outcome, 'UNAFFECTED');
  const fell = assessMateriality(base, run('b', [cashStep('FEASIBLE', 10 * L), stockStep('FEASIBLE'), colStep()]));
  assert.equal(fell.outcome, 'RETAINED');
  assert.match(fell.notes[0], /^DETERIORATION_NOT_ASSESSED: .* fell by 300000000/);
  const tol = { amountMinor: String(20 * L), currency: 'INR' };
  assert.equal(assessMateriality(base, run('b', [cashStep('FEASIBLE', 10 * L), stockStep('FEASIBLE'), colStep()]), tol).outcome, 'STALE');
  assert.equal(assessMateriality(base, run('b', [cashStep('FEASIBLE', 25 * L), stockStep('FEASIBLE'), colStep()]), tol).outcome, 'RETAINED');
  // A tolerance in another currency cannot judge the fall (even a large one): STALE, never RETAINED.
  const usd = assessMateriality(base, run('b', [cashStep('FEASIBLE', 10 * L), stockStep('FEASIBLE'), colStep()]), { amountMinor: String(100 * L), currency: 'USD' });
  assert.equal(usd.outcome, 'STALE');
  assert.match(usd.staleReasons[0], /^TOLERANCE_UNUSABLE: the approved tolerance is in USD, the projection in INR/);
  assert.match(assessMateriality(base, run('b', [cashStep('CONDITIONALLY_FEASIBLE', 40 * L, -1), stockStep('FEASIBLE'), colStep()])).staleReasons[0], /^CASH_VERDICT_WORSENED/);
  assert.match(assessMateriality(base, run('b', [cashStep('NOT_FEASIBLE', -8 * L), stockStep('FEASIBLE'), colStep()])).staleReasons[0], /^CASH_HARD_BREACH/);
  assert.match(assessMateriality(base, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('BLOCKED'), colStep()])).staleReasons[0], /^STOCK_BLOCKED/);
  assert.match(assessMateriality(base, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('FEASIBLE'), colStep(false)])).staleReasons[0], /^COLLISION/);
  assert.match(assessMateriality(base, run('b', [cashStep('FEASIBLE', 40 * L)], 'INCOMPLETE')).staleReasons[0], /^NEW_RUN_INCOMPLETE/);
  const ci = run('a', [cashStep('FEASIBLE', 40 * L), stockStep('CONDITIONAL_IMPROVEMENT', 100), colStep()]);
  assert.match(assessMateriality(ci, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('CONDITIONAL_IMPROVEMENT', 120), colStep()])).staleReasons[0], /^RESIDUAL_SHORTAGE_INCREASED/);
  assert.equal(assessMateriality(ci, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('CONDITIONAL_IMPROVEMENT', 80), colStep()])).outcome, 'RETAINED');
  // No earlier run: only the new run's hard constraints are assessed.
  const none = assessMateriality(null, run('b', [cashStep('FEASIBLE', 40 * L), stockStep('FEASIBLE'), colStep()]));
  assert.equal(none.outcome, 'RETAINED');
  assert.match(none.notes[0], /^NO_COMPARABLE_RUN/);
});

test('M20 data gate: pinned to the head passes; a newer head needs a run of THIS version; a STALE run blocks even before the lifecycle moves', async () => {
  const runs = new InMemoryTenantStore('revalidation-runs');
  let head = null;
  const gate = new StoreDataRevalidationGate(runs, { getHead: async () => head });
  assert.equal(await gate.outstanding('t', 'C', 1, 'S1'), null); // nothing published yet
  head = { snapshotId: 'S1', asOf: '2026-12-14' };
  assert.equal(await gate.outstanding('t', 'C', 1, 'S1'), null);
  head = { snapshotId: 'S2', asOf: '2026-12-16' };
  assert.match(await gate.outstanding('t', 'C', 1, 'S1'), /^DATA_REVALIDATION_REQUIRED: snapshot S2 \(data date 2026-12-16\) is newer than S1/);
  const runRec = (version, outcome) => {
    const id = revalidationRunId('C', version, 'S2');
    return { tenantId: 't', id, schemaVersion: 1, recordVersion: 1, createdAt: '2026-12-17T00:00:00.000Z', actorId: 'u-checker', sourceRef: 'test', runId: id, decisionId: 'C', decisionVersion: version, snapshotId: 'S2', outcome, staleReasons: outcome === 'STALE' ? ['CASH_HARD_BREACH: on 2026-12-22.'] : [], notes: [] };
  };
  await runs.put('t', runRec(1, 'STALE'), 0);
  await runs.put('t', runRec(2, 'RETAINED'), 0);
  // A STALE run blocks by itself (e.g. its lifecycle transition is still to be retried).
  assert.match(await gate.outstanding('t', 'C', 1, 'S1'), /^DATA_REVALIDATION_STALE: RVR\.C\.v1\.S2 — CASH_HARD_BREACH/);
  assert.equal(await gate.outstanding('t', 'C', 2, 'S1'), null);
  assert.match(await gate.outstanding('t', 'C', 3, 'S1'), /^DATA_REVALIDATION_REQUIRED/); // runs are per version
});

test('Remaining scope: conservative representation, released amounts, units and overdue delivery', () => {
  const decision = { decisionId: 'C', recordVersion: 2, snapshotId: 'S1', sku: 'RM-001', unit: 'EA', quantity: '100', currency: 'INR', deliveryDate: '2026-12-20', locationId: 'WH1', payments: [{ date: '2026-12-22', amountMinor: 6 * L }, { date: '2026-12-30', amountMinor: 4 * L }] };
  const snapshot = (id = 'S1', asOf = '2026-12-16', positions = []) => ({ id, asOf, positions });
  const line = (over) => ({ reservationId: 'C:v2:CASH:BANK1', decisionId: 'C', decisionVersion: 2, resourceKey: 'CASH:BANK1', heldUnboundMinor: 0, convertedBoundMinor: 0, consumedActualMinor: 0, releasedMinor: 0, ...over });
  const pay = (id, amount, date, over = {}) => ({ eventId: id, decisionId: 'C', decisionVersion: 2, eventType: 'PAYMENT', effectiveDate: date, amountMinor: String(amount), currency: 'INR', verifiedFinancialExecution: true, ...over });

  // Nothing executed: analysed as entered.
  const plain = remainingScopeOf({ decision, snapshot: snapshot(), lines: [line({ heldUnboundMinor: 10 * L })], actuals: [] });
  assert.equal(plain.adjusted, false);
  assert.equal(plain.payments, decision.payments);
  // Payments by the data date (evidenced, same currency) come off the earliest instalment; later
  // or unevidenced payments and other currencies do not (conservative).
  const paid = remainingScopeOf({ decision, snapshot: snapshot(), lines: [], actuals: [pay('p1', 3 * L, '2026-12-15'), pay('p2', 9 * L, '2026-12-20'), pay('p3', 1 * L, '2026-12-15', { verifiedFinancialExecution: false }), pay('p4', 1 * L, '2026-12-15', { currency: 'USD' })] });
  assert.deepEqual(paid.payments, [{ date: '2026-12-22', amountMinor: 3 * L }, { date: '2026-12-30', amountMinor: 4 * L }]);
  assert.equal(paid.adjustments.representedBasis, 'PAYMENTS_BY_DATA_DATE');
  assert.match(paid.notes[0], /^PAYMENT_NOT_COUNTED: p4/);
  // Bound-in-data vs paid: the larger lower bound is taken, never their sum.
  const both = remainingScopeOf({
    decision,
    snapshot: snapshot('S1', '2026-12-16', [{ kind: 'PAYABLE', canonicalObligationId: 'AP:INV-9', resourceKey: 'AP:INV-9' }]),
    lines: [line({ convertedBoundMinor: 5 * L, obligationId: 'INV-9', heldUnboundMinor: 5 * L })],
    actuals: [pay('p1', 3 * L, '2026-12-15')],
  });
  assert.equal(both.adjustments.representedCashMinor, 5 * L);
  assert.equal(both.adjustments.representedBasis, 'BOUND_OBLIGATIONS_IN_SNAPSHOT');
  assert.deepEqual(both.payments, [{ date: '2026-12-22', amountMinor: 1 * L }, { date: '2026-12-30', amountMinor: 4 * L }]);
  // Released (cancelled) unbound amounts come off the latest instalment.
  const released = remainingScopeOf({ decision, snapshot: snapshot(), lines: [line({ releasedMinor: 5 * L, heldUnboundMinor: 5 * L })], actuals: [] });
  assert.deepEqual(released.payments, [{ date: '2026-12-22', amountMinor: 5 * L }]);
  // Receipts in another unit make the remaining quantity unknown, never zero.
  const rcpt = (qty, unit, date = '2026-12-15') => ({ eventId: `g-${qty}-${unit}`, decisionId: 'C', decisionVersion: 2, eventType: 'RECEIPT', effectiveDate: date, qty, unit, verifiedFinancialExecution: true });
  assert.equal(remainingScopeOf({ decision, snapshot: snapshot(), lines: [], actuals: [rcpt('30', 'EA'), rcpt('5', 'EA', '2026-12-17')] }).quantity, '70');
  const units = remainingScopeOf({ decision, snapshot: snapshot(), lines: [], actuals: [rcpt('3', 'BOX')] });
  assert.equal(units.quantity, undefined);
  assert.match(units.quantityIssues[0], /^RECEIPT_UNIT/);
  // On newer data, an undelivered remainder past its delivery date needs a new date (recovery).
  const overdue = remainingScopeOf({ decision, snapshot: snapshot('S9', '2026-12-21'), lines: [], actuals: [] });
  assert.equal(overdue.quantity, undefined);
  assert.match(overdue.quantityIssues[0], /^DELIVERY_OVERDUE: 100 EA were due on 2026-12-20/);
  assert.equal(remainingScopeOf({ decision, snapshot: snapshot('S9', '2026-12-21'), lines: [], actuals: [], forRecoveryPlan: true }).quantity, '100');
  // Bound lines of earlier versions are carried as bound only (their unbound part is replaceable).
  const carried = remainingScopeOf({ decision: { ...decision, recordVersion: 4 }, snapshot: snapshot(), lines: [line({ heldUnboundMinor: 6 * L, convertedBoundMinor: 4 * L, obligationId: 'PO-C1' })], actuals: [] });
  assert.deepEqual(carried.carriedHolds.map((h) => [h.reservationId, h.heldUnboundMinor, h.convertedBoundMinor, h.obligationId]), [['C:v2:CASH:BANK1', 0, 4 * L, 'PO-C1']]);
});
