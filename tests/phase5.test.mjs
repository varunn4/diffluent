import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { ExecutionMonitoringService } from '../dist/src/services/m19-execution.js';
import { OutcomeVerificationService } from '../dist/src/services/m22-outcomes.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { AdaptiveLearningService } from '../dist/src/learning/m24-learning.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';

const L = 10_000_000;
import { testRuleSnapshot } from './helpers/rules.mjs';
// Rules approved through the real registry in an isolated test store (not a production approval).
const { snapshot: APPROVED } = await testRuleSnapshot('t-demo', ['BL01', 'BL06']);
const maker = { tenantId: 't-demo', actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: 't-demo', actorAccountId: 'u-checker', roles: ['CHECKER'] };
const approver = { tenantId: 't-demo', actorAccountId: 'u-appr', roles: ['APPROVER'] };

test('Phase 5 M19: Jira DONE alone is not financial proof; stale blocks execution', async () => {
  const store = new InMemoryTenantStore('actuals');
  // Stage comes from M17 (F-16); a caller-supplied currentStage is ignored.
  const stages = new Map([['C', { stage: 'EXECUTING', decisionVersion: 3 }], ['S', { stage: 'STALE', decisionVersion: 3 }]]);
  const svc = new ExecutionMonitoringService(store, { getPosition: async (_t, id) => stages.get(id) ?? null, revalidationOutstanding: async () => false });

  const jiraDone = await svc.recordEvent(maker, {
    eventId: 'ev-1',
    decisionId: 'C',
    taskId: 'KAN-10',
    currentStage: 'EXECUTING',
    eventType: 'JIRA_DONE',
    effectiveDate: '2026-12-15',
    evidenceIds: [],
  });
  assert.equal(jiraDone.ok, true);
  assert.equal(jiraDone.data.verifiedFinancialExecution, false);

  const staleBlocked = await svc.recordEvent(maker, {
    eventId: 'ev-2',
    decisionId: 'S',
    taskId: 'KAN-11',
    currentStage: 'EXECUTING', // asserted by the caller; ignored
    eventType: 'RECEIPT',
    effectiveDate: '2026-12-16',
    qty: 100,
    evidenceIds: ['grn-1'],
  });
  assert.equal(staleBlocked.ok, false);
  assert.equal(staleBlocked.code, 'CONFLICT');

  const noLifecycle = await svc.recordEvent(maker, {
    eventId: 'ev-3', decisionId: 'NONE', taskId: 'KAN-12', currentStage: 'EXECUTING', eventType: 'PAYMENT',
    effectiveDate: '2026-12-16', amountMinor: 100, evidenceIds: ['pay-1'],
  });
  assert.equal(noLifecycle.code, 'CONFLICT');
});

// Phase 5 M20 & M21 (BL05 V03): the integrated revalidation and recovery journey over real
// snapshots, analyses, lifecycle and reservations is in tests/workstream-m20-m21.test.mjs.

test('Phase 5 M22, M23, M24: outcome verification from persisted actuals, append-only passport, evidence-backed learning', async () => {
  const outStore = new InMemoryTenantStore('outcomes');
  const passStore = new InMemoryTenantStore('passport');
  const learnStore = new InMemoryTenantStore('learning');
  const decSvc = new DecisionIntakeService(new InMemoryTenantStore('decisions'), new InMemoryTenantStore('decision-versions'));
  const stages = new Map();
  const lifecycle = { getPosition: async (_t, id) => stages.get(id) ?? null, revalidationOutstanding: async () => false };
  const execSvc = new ExecutionMonitoringService(new InMemoryTenantStore('actuals'), lifecycle);
  const outSvc = new OutcomeVerificationService(outStore, { getDecision: (t, id) => decSvc.getDecision({ tenantId: t, actorAccountId: 'sys', roles: ['VIEWER'] }, id).then((r) => (r.ok ? r.data : null)) }, execSvc, lifecycle);
  const passSvc = new DecisionPassportService(passStore);

  const draft = (id, quantity) => decSvc.createOrUpdateDraft(maker, {
    decisionId: id, typeKey: 'procurement', title: id, objective: 'Cover demand', departmentId: 'PROC', snapshotId: 'snap-p5',
    sku: 'RM-001', supplierId: 'SUP-A', quantity, unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR', locationId: 'WH1',
  });
  assert.equal((await draft('C', '100')).ok, true);
  stages.set('C', { stage: 'EXECUTING', decisionVersion: 1 });
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'grn-C', decisionId: 'C', taskId: 'KAN-1', eventType: 'RECEIPT', effectiveDate: '2026-12-15', qty: '90', evidenceIds: ['grn-90'] })).ok, true);
  // Quantities are exact decimals; money needs its currency; unknown is never 0.
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'bad-1', decisionId: 'C', taskId: 'KAN-1', eventType: 'RECEIPT', effectiveDate: '2026-12-15', qty: 1.5, evidenceIds: [] })).code, 'VALIDATION_ERROR');
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'bad-2', decisionId: 'C', taskId: 'KAN-1', eventType: 'INVOICE', effectiveDate: '2026-12-15', amountMinor: 5, evidenceIds: ['x'] })).code, 'VALIDATION_ERROR');
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'bad-3', decisionId: 'C', taskId: 'KAN-1', eventType: 'RECEIPT', effectiveDate: '2026-12-15', evidenceIds: ['x'] })).code, 'VALIDATION_ERROR');
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'bad-4', decisionId: 'C', taskId: 'KAN-1', eventType: 'PAYMENT', effectiveDate: '2026-02-30', amountMinor: 5, currency: 'INR', evidenceIds: ['x'] })).code, 'VALIDATION_ERROR');

  // Not COMPLETED yet → refused; then no invoice → INCOMPLETE (actual cost unknown, not 0).
  assert.equal((await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 1, evidenceIds: ['visit-1'] })).code, 'CONFLICT');
  stages.set('C', { stage: 'COMPLETED', decisionVersion: 1 });
  const noInvoice = await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 1, evidenceIds: ['visit-1'] });
  assert.equal(noInvoice.code, 'INCOMPLETE');
  assert.equal(noInvoice.issues[0].field, 'actuals.invoices');
  stages.set('C', { stage: 'EXECUTING', decisionVersion: 1 });
  assert.equal((await execSvc.recordEvent(maker, { eventId: 'inv-C', decisionId: 'C', taskId: 'KAN-2', eventType: 'INVOICE', effectiveDate: '2026-12-16', amountMinor: String(9 * L), currency: 'INR', evidenceIds: ['inv-9L'] })).ok, true);
  stages.set('C', { stage: 'COMPLETED', decisionVersion: 1 });

  // Self-verification is blocked from the persisted owner — a CHECKER role does not help the maker.
  const selfOut = await outSvc.verifyOutcome({ ...maker, roles: ['CHECKER'] }, { decisionId: 'C', decisionVersion: 1, evidenceIds: ['visit-1'] });
  assert.equal(selfOut.code, 'FORBIDDEN');
  assert.equal((await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 1, evidenceIds: [] })).code, 'INCOMPLETE');

  const verified = await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 1, evidenceIds: ['visit-1'], decisionOwnerId: 'someone-else', actualQty: 999 });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.data.actualQty, '90', 'caller-supplied figures are ignored');
  assert.equal(verified.data.qtyVariance, '-10');
  assert.equal(verified.data.costVarianceMinor, String(-1 * L));
  assert.deepEqual(verified.data.decisionMakerIds, ['u-maker']);
  assert.equal((await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 1, evidenceIds: ['visit-2'] })).code, 'CONFLICT', 'one outcome per version');
  assert.equal(await outSvc.hasVerifiedOutcome('t-demo', 'C', 1), true);
  assert.equal(await outSvc.hasVerifiedOutcome('t-demo', 'C', 2), false);

  await passSvc.appendEvent(maker, { eventId: 'p1', decisionId: 'C', decisionVersion: 1, eventType: 'DRAFTED', correlationId: 'c1', summary: 'Drafted C' });
  await passSvc.appendEvent(checker, { eventId: 'p2', decisionId: 'C', decisionVersion: 1, eventType: 'VERIFIED', correlationId: 'c2', summary: 'Verified C' });
  const tl = await passSvc.getTimeline(checker, 'C');
  assert.equal(tl.ok, true);
  assert.equal(tl.data.length, 2);

  // M24 (V0.3.1 C2/C3): 28 weeks of labelled SYNTHETIC D08 history plus 2 weeks backed by verified
  // outcomes (receipts in those weeks); a clear upward trend, so the linear model beats naive.
  const week = (i) => new Date(Date.UTC(2026, 4, 18) + i * 7 * 86_400_000).toISOString().slice(0, 10);
  for (const [id, qty, date] of [['D1', '156', '2026-12-01'], ['D2', '158', '2026-12-08']]) {
    assert.equal((await draft(id, '150')).ok, true);
    stages.set(id, { stage: 'EXECUTING', decisionVersion: 1 });
    await execSvc.recordEvent(maker, { eventId: `grn-${id}`, decisionId: id, taskId: 'T', eventType: 'RECEIPT', effectiveDate: date, qty, evidenceIds: ['grn'] });
    await execSvc.recordEvent(maker, { eventId: `inv-${id}`, decisionId: id, taskId: 'T', eventType: 'INVOICE', effectiveDate: date, amountMinor: 1, currency: 'INR', evidenceIds: ['inv'] });
    stages.set(id, { stage: 'COMPLETED', decisionVersion: 1 });
    assert.equal((await outSvc.verifyOutcome(checker, { decisionId: id, decisionVersion: 1, evidenceIds: ['v'] })).ok, true);
  }
  // A foreign-currency invoice is not summed into an INR outcome (no FX configured here).
  assert.equal((await draft('E', '10')).ok, true);
  stages.set('E', { stage: 'EXECUTING', decisionVersion: 1 });
  await execSvc.recordEvent(maker, { eventId: 'grn-E', decisionId: 'E', taskId: 'T', eventType: 'RECEIPT', effectiveDate: '2026-12-02', qty: '10', evidenceIds: ['grn'] });
  await execSvc.recordEvent(maker, { eventId: 'inv-E', decisionId: 'E', taskId: 'T', eventType: 'INVOICE', effectiveDate: '2026-12-02', amountMinor: 120000, currency: 'USD', evidenceIds: ['inv'] });
  stages.set('E', { stage: 'COMPLETED', decisionVersion: 1 });
  const fx = await outSvc.verifyOutcome(checker, { decisionId: 'E', decisionVersion: 1, evidenceIds: ['v'] });
  assert.equal(fx.code, 'INCOMPLETE');
  assert.deepEqual(fx.issues.map((i) => i.field), ['actuals.inv-E']);

  const d08 = new Map(Array.from({ length: 28 }, (_, i) => [week(i), { qty: String(100 + 2 * i), source: 'SYNTHETIC', ref: `b-d08:HIST:RM-001:WH1:${week(i)}` }]));
  let settings = { minimumHistoryWeeks: 26, testWeeks: 6 };
  const learnSvc = new AdaptiveLearningService(learnStore, {
    demandHistory: async (t, sku, loc) => (sku === 'RM-001' && loc === 'WH1' ? d08 : new Map()),
    outcome: (t, id) => outSvc.getOutcomeById(t, id),
    forecastSettings: async () => settings,
    rules: async () => APPROVED,
  });
  const history = Array.from({ length: 28 }, (_, i) => ({ weekStart: week(i), qty: 100 + 2 * i, source: 'SYNTHETIC' }));
  history.push({ weekStart: week(28), qty: 156, source: 'VERIFIED_OUTCOME', ref: 'OUT#D1#v1' });
  history.push({ weekStart: week(29), qty: 158, source: 'VERIFIED_OUTCOME', ref: 'OUT#D2#v1' });
  const train = (h, extra = {}) => learnSvc.trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm-0', sku: 'RM-001', locationId: 'WH1', history: h, ...extra });

  // A VERIFIED_OUTCOME observation must match a persisted verified outcome (quantity and week).
  assert.equal((await train([...history.slice(0, 29), { weekStart: week(29), qty: 999, source: 'VERIFIED_OUTCOME', ref: 'OUT#D2#v1' }])).code, 'VALIDATION_ERROR');
  assert.equal((await train([...history.slice(0, 28), { weekStart: week(29), qty: 158, source: 'VERIFIED_OUTCOME', ref: 'OUT#D2#v1' }, { weekStart: week(28), qty: 156, source: 'VERIFIED_OUTCOME', ref: 'OUT#D2#v1' }])).code, 'VALIDATION_ERROR');
  // Right quantity, wrong week: the outcome belongs to the week of its last receipt.
  assert.equal((await train([...history.slice(0, 29), { weekStart: week(30), qty: 158, source: 'VERIFIED_OUTCOME', ref: 'OUT#D2#v1' }])).code, 'VALIDATION_ERROR');
  // An UPLOAD/SYNTHETIC observation must match a published D08 row (no invented history).
  assert.equal((await train([{ weekStart: week(0), qty: 500, source: 'SYNTHETIC' }, ...history.slice(1)])).code, 'VALIDATION_ERROR');
  assert.equal((await train([{ weekStart: week(0), qty: 100, source: 'UPLOAD' }, ...history.slice(1)])).code, 'VALIDATION_ERROR', 'a synthetic row cannot be relabelled as uploaded');
  assert.equal((await train(history, { sku: 'RM-999' })).code, 'VALIDATION_ERROR');
  // The 26-week floor holds even if a lower setting reached the port.
  settings = { minimumHistoryWeeks: 5, testWeeks: 6 };
  assert.equal((await train(history)).code, 'VALIDATION_ERROR');
  settings = { minimumHistoryWeeks: 26, testWeeks: 6 };
  // No evidence port → fail closed.
  assert.equal((await new AdaptiveLearningService(learnStore).trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm-x', sku: 'RM-001', locationId: 'WH1', history })).code, 'UNAVAILABLE');

  const cand = await learnSvc.trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm-1', sku: 'RM-001', locationId: 'WH1', history, outcomes: [{ id: 'fake', status: 'VERIFIED', actualQty: '1' }], settings: { minimumHistoryWeeks: 1 } });
  assert.equal(cand.ok, true, JSON.stringify(cand));
  assert.equal(cand.data.evaluation.beatsNaive, true);
  assert.equal(cand.data.evaluation.containsSyntheticHistory, true);
  assert.deepEqual(cand.data.settings, { minimumHistoryWeeks: 26, testWeeks: 6 }, 'settings come from M04, not the request');
  assert.equal(cand.data.evidence.length, 30);
  assert.equal(cand.data.evidence.at(-1).ref, 'OUT#D2#v1');

  // Independent reviewer promotes
  assert.equal((await learnSvc.promoteCandidate({ ...maker, roles: ['CHECKER'] }, 'm-1', 1)).code, 'FORBIDDEN');
  const prom = await learnSvc.promoteCandidate(checker, 'm-1', 1);
  assert.equal(prom.ok, true);
  assert.equal(prom.data.status, 'PROMOTED');
  assert.equal((await learnSvc.promoteCandidate(approver, 'm-1', 2)).code, 'CONFLICT');
});
