import test from 'node:test';
import assert from 'node:assert/strict';
import { runFinancialSimulation } from '../dist/src/engines/finance/m07-financial-sim.js';
import { runOperationalSimulation } from '../dist/src/engines/operations/m08-operational-sim.js';
import { runStressTest } from '../dist/src/engines/stress/m09-stress-testing.js';
import { evaluateForecastModel } from '../dist/src/engines/forecast/m10-forecasting.js';
import { detectCollisions } from '../dist/src/engines/collision/m11-collision.js';
import { generateRepairCandidates } from '../dist/src/engines/repair/m12-repair.js';
import { evaluateInternalControls } from '../dist/src/services/m13-controls.js';
import { compareScenarios } from '../dist/src/services/m14-comparison.js';

const L = 10_000_000; // 1 INR lakh = 10,000,000 paise
import { testRuleSnapshot } from './helpers/rules.mjs';
// Rules approved through the real registry in an isolated test store (not a production approval).
const { snapshot: APPROVED } = await testRuleSnapshot('t-demo', ['BL01', 'BL02', 'BL03', 'BL06']);

test('Phase 3 Gate: unapproved BL01/BL06 return PENDING_BUSINESS_RULE by default', () => {
  const fin = runFinancialSimulation({
    snapshotId: 'snap-1',
    decisionVersionId: 'd1',
    scenarioId: 'base',
    policyVersion: 1,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    cashEvents: [],
    proposalBudgetChargeMinor: 0,
  });
  assert.equal(fin.ok, false);
  assert.equal(fin.code, 'PENDING_BUSINESS_RULE');

  const fc = evaluateForecastModel({ series: [], trainSize: 10 });
  assert.equal(fc.ok, false);
  assert.equal(fc.code, 'PENDING_BUSINESS_RULE');
});

test('Phase 3 Master Golden Fixture (M07-M14): singles pass, A+B+C collides by 5L cash & 5L budget, Repair C100 passes', () => {
  const baseCashEvents = [
    { eventId: 'w1-pay', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 5 * L, sourceRef: 'AP:INV-S1' },
    { eventId: 'w2-rec', date: '2026-12-22', kind: 'INFLOW', amountMinor: 20 * L, sourceRef: 'AR:INV-C1' },
  ];
  const baseStockEvents = [
    { eventId: 'd-w1', date: '2026-12-21', kind: 'DEMAND', qty: 100 },
    { eventId: 'd-w2', date: '2026-12-28', kind: 'DEMAND', qty: 200 },
  ];

  const proposals = [
    {
      decisionId: 'A',
      quantity: 180,
      budgetChargeMinor: 18 * L,
      cashEvents: [{ eventId: 'pay-A', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 18 * L, sourceRef: 'A' }],
      stockEvents: [{ eventId: 'rec-A', date: '2026-12-15', kind: 'RECEIPT', qty: 180 }],
    },
    {
      decisionId: 'B',
      quantity: 120,
      budgetChargeMinor: 12 * L,
      cashEvents: [{ eventId: 'pay-B', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 12 * L, sourceRef: 'B' }],
      stockEvents: [{ eventId: 'rec-B', date: '2026-12-15', kind: 'RECEIPT', qty: 120 }],
    },
    {
      decisionId: 'C',
      quantity: 150,
      budgetChargeMinor: 15 * L,
      cashEvents: [{ eventId: 'pay-C', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 15 * L, sourceRef: 'C' }],
      stockEvents: [{ eventId: 'rec-C', date: '2026-12-15', kind: 'RECEIPT', qty: 150 }],
    },
  ];

  // M11 Collision: each single passes, combined A+B+C fails by 5L cash & 5L budget, peak stock 550
  const col = detectCollisions({
    snapshotId: 'snap-1',
    policyVersion: 1,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    baselineCashEvents: baseCashEvents,
    baselineStockEvents: baseStockEvents,
    proposals,
    approvedRules: APPROVED,
  });
  assert.equal(col.ok, true);
  assert.ok(col.data.individualResults.every((r) => r.feasible));
  assert.equal(col.data.combinedFeasible, false);
  assert.equal(col.data.combinedCashGapMinor, 5 * L);
  assert.equal(col.data.combinedBudgetGapMinor, 5 * L);
  assert.equal(col.data.combinedPeakStock, 550);

  // Leave-one-out marginal relief: each removes 5L gap (BL02 C02)
  assert.ok(col.data.marginalRelief.every((m) => m.cashReliefMinor === 5 * L && m.budgetReliefMinor === 5 * L));

  // M12 Repair: C100 ranks above C90 and passes with 0 gaps
  const rep = generateRepairCandidates({
    snapshotId: 'snap-1',
    policyVersion: 1,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    baselineCashEvents: baseCashEvents,
    baselineStockEvents: baseStockEvents,
    fixedProposals: [proposals[0], proposals[1]],
    targetProposal: proposals[2],
    unitPriceMinor: 1_000_000, // 0.10L
    candidateQuantities: [150, 100, 90],
    paymentDate: '2026-12-15',
    receiptDate: '2026-12-15',
    approvedRules: APPROVED,
  });
  assert.equal(rep.ok, true);
  // V0.3.1 C6 ranking: both C=100 and C=90 fulfil 100% of required demand; GP is not supplied,
  // so the relevant total cost decides and C=90 ranks first. C=100 stays feasible (the V0.3 Q3
  // acceptance check asks for feasibility, not optimality).
  assert.deepEqual(rep.data.rankedFeasible.map((c) => c.newQuantity), [90, 100]);
  assert.equal(rep.data.rationale[1].decidedBy, 'ECONOMIC_BENEFIT');
  assert.equal(rep.data.optimalityClaimed, false);
  assert.equal(rep.data.rejectedCandidates[0].newQuantity, 150);

  // M07 + M08 + M14 Comparison: Repaired C100 (ending stock 200, GP 12L) vs Original
  const finOrig = runFinancialSimulation({
    snapshotId: 'snap-1',
    decisionVersionId: 'ABC-orig',
    scenarioId: 'orig',
    policyVersion: 1,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    cashEvents: [...baseCashEvents, ...proposals.flatMap((p) => p.cashEvents)],
    proposalBudgetChargeMinor: 45 * L,
    revenueMinor: 42 * L,
    cogsMinor: 30 * L,
    approvedRules: APPROVED,
  });
  const finRep = runFinancialSimulation({
    snapshotId: 'snap-1',
    decisionVersionId: 'ABC-rep',
    scenarioId: 'rep',
    policyVersion: 1,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    cashEvents: [
      ...baseCashEvents,
      ...proposals[0].cashEvents,
      ...proposals[1].cashEvents,
      { eventId: 'pay-C100', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 10 * L, sourceRef: 'C100' },
    ],
    proposalBudgetChargeMinor: 40 * L,
    revenueMinor: 42 * L,
    cogsMinor: 30 * L,
    approvedRules: APPROVED,
  });
  const opsRep = runOperationalSimulation({
    snapshotId: 'snap-1',
    decisionVersionId: 'ABC-rep',
    scenarioId: 'rep',
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    events: [
      ...baseStockEvents,
      ...proposals[0].stockEvents,
      ...proposals[1].stockEvents,
      { eventId: 'rec-C100', date: '2026-12-15', kind: 'RECEIPT', qty: 100 },
    ],
    approvedRules: APPROVED,
  });
  assert.equal(finRep.ok, true);
  assert.equal(finRep.data.minCashMinor, 15 * L);
  assert.equal(finRep.data.remainingBudgetMinor, 0);
  assert.equal(finRep.data.grossProfitMinor, 12 * L);
  assert.equal(opsRep.ok, true);
  assert.equal(opsRep.data.peakStock, 500);
  assert.equal(opsRep.data.endingStock, 200);

  const cmp = compareScenarios([
    { label: 'Original A+B+C', snapshotId: 'snap-1', policyVersion: 1, feasible: false, financial: finOrig.data, operational: opsRep.data },
    { label: 'Repaired C100', snapshotId: 'snap-1', policyVersion: 1, feasible: true, financial: finRep.data, operational: opsRep.data },
  ]);
  assert.equal(cmp.ok, true);
  assert.equal(cmp.data.entries[1].cashDeltaVsFirstMinor, 5 * L);

  // M09 Stress test: unexpected W1 outflow 8L -> headroom drops by 8L
  const stress = runStressTest(
    {
      snapshotId: 'snap-1',
      decisionVersionId: 'ABC-rep',
      scenarioId: 'rep',
      policyVersion: 1,
      openingCashMinor: 60 * L,
      cashBufferMinor: 15 * L,
      budgetFreeMinor: 40 * L,
      cashEvents: [
        ...baseCashEvents,
        ...proposals[0].cashEvents,
        ...proposals[1].cashEvents,
        { eventId: 'pay-C100', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 10 * L, sourceRef: 'C100' },
      ],
      proposalBudgetChargeMinor: 40 * L,
      approvedRules: APPROVED,
    },
    { name: 'unexpected-8L', extraOutflowMinor: 8 * L, required: true },
    APPROVED,
  );
  assert.equal(stress.ok, true);
  assert.equal(stress.data.breached, true);
  assert.equal(stress.data.headroomDeltaMinor, -8 * L);

  // M10 Forecast: the Master V0.1 p. 64 toy series (4 points) is now refused. V0.3 Q6 / V0.3.1 C3
  // require 26 usable weeks and no caller may bypass the floor. Full V0.3.1 forecasting cases are in
  // tests/v031-clarifications.test.mjs.
  const toy = ['2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'].map((weekStart, i) => ({ weekStart, qty: [102, 104, 106, 110][i], source: 'UPLOAD' }));
  assert.equal(evaluateForecastModel({ observations: toy, settings: { minimumHistoryWeeks: 26, testWeeks: 6 }, approvedRules: APPROVED }).code, 'INCOMPLETE');
  assert.equal(evaluateForecastModel({ observations: toy, settings: { minimumHistoryWeeks: 4, testWeeks: 1 }, approvedRules: APPROVED }).code, 'VALIDATION_ERROR');

  // M13 Controls: self-approval blocked
  const ctrl = evaluateInternalControls(
    { tenantId: 't-demo', actorAccountId: 'u-checker', roles: ['CHECKER'] },
    {
      decision: {
        tenantId: 't-demo',
        id: 'C',
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: 'u-maker',
        sourceRef: 'test',
        decisionId: 'C',
        typeKey: 'procurement',
        title: 'C',
        objective: 'Demand',
        ownerId: 'u-maker',
        departmentId: 'PROC',
        snapshotId: 'snap-1',
        sku: 'RM-001',
        supplierId: 'SUP-A',
        quantity: '100',
        unit: 'EA',
        unitPriceMinor: 1_000_000,
        currency: 'INR',
        payments: [{ date: '2026-12-15', amountMinor: 10 * L }],
        evidenceIds: ['ev-1'],
        missingFields: [],
        status: 'SUBMITTED',
      },
      activePolicies: [],
      approverActorId: 'u-maker',
    },
  );
  assert.equal(ctrl.ok, true);
  assert.equal(ctrl.data.overallCleared, false);
});
