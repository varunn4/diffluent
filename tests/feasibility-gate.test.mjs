// Feasibility gate (Workstream G; V0.3.1 C4; Swetha 2026-12-18 F): reservation and execution
// proceed only on a feasible LATEST persisted analysis; conditional results need independent,
// analysis-specific evidence. Analyses here are harness fixtures; the pipeline-produced path is
// covered end to end in e2e-pipeline.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { ReservationLedgerService } from '../dist/src/governance/m16-reservation.js';
import { FeasibilityGateService } from '../dist/src/governance/feasibility-gate.js';
import { T, buildGovernance, approveDecision, submitDecision, moveTo, maker, checker, approver, feasibleAnalysisFixture } from './helpers/governance.mjs';

const conditionalCash = { feasibility: 'CONDITIONALLY_FEASIBLE', receiptDependencies: [{ eventId: 'AR:AR:INV-C1', date: '2026-12-22', amountMinor: 200000000, sourceRef: 'b2:2' }], revalidateBefore: '2026-12-23', expected: { firstBreachDate: null } };
const residualStock = { classification: 'CONDITIONAL_IMPROVEMENT', reasons: ['RESIDUAL_SHORTAGE'], residualShortageUnits: 40, requiresResidualAssignment: true };

async function approved(g, id = 'D1') {
  const v = await submitDecision(g, id, { quantity: '10', unitPriceMinor: 1000 });
  await approveDecision(g, id, v);
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'BUDGET:B1', version: 1, freeMinor: 1_000_000 }).catch(() => {});
  return v;
}
const reserve = (g, id, v) => g.reservations.reserveResources(approver, { decisionId: id, decisionVersion: v, allocations: [{ resourceKey: 'BUDGET:B1', amountMinor: 10_000 }] });

test('Gate: no analysis, an INCOMPLETE analysis or a missing gate never lets a reservation through', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v = await approved(g);
  g.latestAnalyses.delete(`D1:v${v}`);
  let r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'INCOMPLETE');
  assert.match(r.issues[0].message, /^FEASIBILITY_NOT_ANALYSED/);
  g.latestAnalyses.set(`D1:v${v}`, { ...feasibleAnalysisFixture('D1', v), status: 'INCOMPLETE' });
  r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'INCOMPLETE');
  assert.match(r.issues[0].message, /^FEASIBILITY_NOT_ESTABLISHED/);
  // a step that did not produce a result is not read as feasible
  const f = feasibleAnalysisFixture('D1', v);
  g.latestAnalyses.set(`D1:v${v}`, { ...f, steps: [{ ...f.steps[0], status: 'INCOMPLETE' }, f.steps[1]] });
  assert.equal((await reserve(g, 'D1', v)).code, 'INCOMPLETE');
  // M16 without a gate fails closed
  const noGate = new ReservationLedgerService(g.reservationStore, g.approvals, g.registry, g.lifecycleReader, undefined);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v));
  const ng = await noGate.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'BUDGET:B1', amountMinor: 10_000 }] });
  assert.equal(ng.code, 'INCOMPLETE');
  assert.match(ng.issues[0].message, /FEASIBILITY_GATE_NOT_CONFIGURED/);
  assert.equal((await reserve(g, 'D1', v)).ok, true);
});

test('Gate: NOT_FEASIBLE cash and BLOCKED / UNAVAILABLE stock never pass', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v = await approved(g);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { cash: { feasibility: 'NOT_FEASIBLE', receiptDependencies: [], expected: { firstBreachDate: '2026-12-22' } } }));
  let r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'CONFLICT');
  assert.match(r.issues[0].message, /^CASH_NOT_FEASIBLE: .* on 2026-12-22/);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { stock: { classification: 'BLOCKED', reasons: ['CREATES_OR_WORSENS_SHORTAGE'], residualShortageUnits: 5, requiresResidualAssignment: false } }));
  r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'CONFLICT');
  assert.match(r.issues[0].message, /^STOCK_OUT: Blocked/);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { stock: { classification: 'FEASIBILITY_UNAVAILABLE', reasons: ['SAFETY_POLICY_NOT_CONFIGURED'], residualShortageUnits: 0, requiresResidualAssignment: false } }));
  r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'INCOMPLETE');
  assert.match(r.issues[0].message, /safety-stock policy is not configured/);
});

test('Gate: CONDITIONALLY_FEASIBLE cash may be reserved, but execution waits for an independent receipt revalidation of that analysis', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v = await approved(g);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { cash: conditionalCash }));
  const gate = await g.feasibility.check(T, 'D1', v, 'RESERVE');
  assert.equal(gate.allowed, true);
  assert.equal(gate.conditional, true);
  assert.match(gate.notes[0], /AR:AR:INV-C1 200000000 on 2026-12-22; revalidate before 2026-12-23/);
  assert.equal((await reserve(g, 'D1', v)).ok, true);
  await moveTo(g, 'D1', v, 'RESERVED', approver);

  const exec = await g.lifecycle.transition(maker, { decisionId: 'D1', decisionVersion: v, targetStage: 'EXECUTING' }, (await g.lifecycleStore.get(T, 'D1')).recordVersion);
  assert.equal(exec.code, 'CONFLICT');
  assert.match(exec.issues[0].message, /^RECEIPT_REVALIDATION_REQUIRED/);

  // the maker cannot confirm; a checker can, with evidence
  assert.equal((await g.feasibility.confirmReceiptDependencies({ ...maker, roles: ['MAKER', 'CHECKER'] }, { decisionId: 'D1', decisionVersion: v, evidenceRef: 'EMAIL-1' }, 0)).code, 'FORBIDDEN');
  assert.equal((await g.feasibility.confirmReceiptDependencies(checker, { decisionId: 'D1', decisionVersion: v, evidenceRef: ' ' }, 0)).code, 'VALIDATION_ERROR');
  const ok = await g.feasibility.confirmReceiptDependencies(checker, { decisionId: 'D1', decisionVersion: v, evidenceRef: 'CUSTOMER-REMITTANCE-ADVICE-1' }, 0);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.data.receiptConfirmation.receipts, ['AR:AR:INV-C1']);

  // a newer analysis invalidates the confirmation (it was given for another analysis)
  g.latestAnalyses.set(`D1:v${v}`, { ...feasibleAnalysisFixture('D1', v, { cash: conditionalCash }), analysisId: 'AN-NEWER' });
  assert.equal((await g.feasibility.check(T, 'D1', v, 'EXECUTE')).allowed, false);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { cash: conditionalCash }));
  const lcv = (await g.lifecycleStore.get(T, 'D1')).recordVersion;
  assert.equal((await g.lifecycle.transition(maker, { decisionId: 'D1', decisionVersion: v, targetStage: 'EXECUTING' }, lcv)).ok, true);
  // confirming a decision that is not conditional is refused
  const g2 = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v2 = await approved(g2, 'D2');
  assert.equal((await g2.feasibility.confirmReceiptDependencies(checker, { decisionId: 'D2', decisionVersion: v2, evidenceRef: 'X' }, 0)).code, 'VALIDATION_ERROR');
});

test('Gate: a residual shortage must be fully assigned for the latest analysis; stale evidence or versions are refused', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v = await approved(g);
  g.latestAnalyses.set(`D1:v${v}`, feasibleAnalysisFixture('D1', v, { stock: residualStock }));
  const r = await reserve(g, 'D1', v);
  assert.equal(r.code, 'CONFLICT');
  assert.match(r.issues[0].message, /residual shortage of 40 units must be disclosed, assigned/);

  const assign = (actor, extra = {}, ev = 0) => g.feasibility.assignResidualShortage(actor, { decisionId: 'D1', decisionVersion: v, ownerId: 'u-planner', trackingRef: 'KAN-9', residualUnits: 40, ...extra }, ev);
  assert.equal((await assign(maker)).code, 'FORBIDDEN'); // role
  assert.equal((await assign(checker, { residualUnits: 39 })).code, 'VALIDATION_ERROR');
  assert.equal((await assign(checker, { ownerId: '' })).code, 'VALIDATION_ERROR');
  assert.equal((await assign(checker, { decisionVersion: v + 1 })).code, 'STALE_VERSION');
  assert.equal((await assign(checker, {}, 3)).code, 'STALE_VERSION');
  const ok = await assign(checker);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.residualAssignment.analysisId, `AN-FIXTURE-D1-v${v}`);
  const gate = await g.feasibility.check(T, 'D1', v, 'RESERVE');
  assert.equal(gate.allowed, true);
  assert.equal(gate.conditional, true);

  // the assignment belongs to that analysis: a newer run must be assigned again
  g.latestAnalyses.set(`D1:v${v}`, { ...feasibleAnalysisFixture('D1', v, { stock: residualStock }), analysisId: 'AN-NEWER' });
  assert.equal((await reserve(g, 'D1', v)).code, 'CONFLICT');
  assert.equal((await assign(checker, {}, 1)).ok, true);
  assert.equal((await reserve(g, 'D1', v)).ok, true);

  // evidence is tenant-scoped
  assert.equal((await g.feasibility.getEvidence({ tenantId: 't-other', actorAccountId: 'x', roles: ['CHECKER'] }, 'D1', v)).data, null);
});

test('Gate service: a standalone instance reads only the latest analysis it is given', async () => {
  const gate = new FeasibilityGateService(new InMemoryTenantStore('ev'), { latest: async () => null }, { getDecision: async () => null });
  const r = await gate.check('t', 'X', 1, 'EXECUTE');
  assert.equal(r.allowed, false);
  assert.equal(r.code, 'INCOMPLETE');
});
