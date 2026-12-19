import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { OrganisationService } from '../dist/src/services/m01-organisation.js';
import { PolicyService } from '../dist/src/services/m04-policies.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { ScenarioService } from '../dist/src/services/m06-scenarios.js';
import { detectCollisions } from '../dist/src/engines/collision/m11-collision.js';
import { generateRepairCandidates } from '../dist/src/engines/repair/m12-repair.js';
import { ControlsService } from '../dist/src/services/m13-controls.js';
import { ApprovalService, AuthorityLimitService } from '../dist/src/governance/m15-approval.js';
import { InMemoryReservationStore, ReservationLedgerService } from '../dist/src/governance/m16-reservation.js';
import { testRuleSnapshot } from './helpers/rules.mjs';
import { feasibleAnalysisFixture } from './helpers/governance.mjs';
import { FeasibilityGateService } from '../dist/src/governance/feasibility-gate.js';
import { DecisionLifecycleService } from '../dist/src/lifecycle/m17-lifecycle.js';
import { DecisionLinkService } from '../dist/src/services/m05-decision-links.js';
import { StoreLifecycleReader } from '../dist/src/lifecycle/lifecycle-reader.js';
import { ParameterRegistryService, StorePolicyEpochReader } from '../dist/src/services/m04-parameters.js';
import { CounterpartyExposureService } from '../dist/src/services/m13-counterparty-exposure.js';
import { generateExecutionWorkflow } from '../dist/src/integrations/m18-workflow.js';
import { ExecutionMonitoringService } from '../dist/src/services/m19-execution.js';
import { OutcomeVerificationService } from '../dist/src/services/m22-outcomes.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { buildCommandCentreView } from '../dist/src/services/m27-command-centre.js';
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

const L = 10_000_000;
// Rules approved through the real registry in an isolated test store (not a production approval).
const { snapshot: APPROVED, registry: RULES } = await testRuleSnapshot('t-e2e', ['BL01', 'BL02', 'BL03', 'BL04', 'BL06']);
const adminMaker = { tenantId: 't-e2e', actorAccountId: 'u-maker', roles: ['ADMIN', 'MAKER'] };
const checker = { tenantId: 't-e2e', actorAccountId: 'u-checker', roles: ['CHECKER'] };
const approver = { tenantId: 't-e2e', actorAccountId: 'u-cfo', roles: ['APPROVER'] };

test('E2E Decision Lifecycle: Org -> Twin -> A+B+C Collision -> Repair C100 -> Approve -> Atomic Reserve -> Jira Plan -> Revalidate -> Recover -> Verify -> Passport', async () => {
  const orgSvc = new OrganisationService(new InMemoryTenantStore('org'));
  const polSvc = new PolicyService(new InMemoryTenantStore('pol'));
  const ingSvc = new IngestionService(new InMemoryTenantStore('bat'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twinSvc = new BusinessTwinService(new InMemoryTenantStore('snap'), ingSvc);
  const scenSvc = new ScenarioService(new InMemoryTenantStore('scen'), twinSvc);
  const decStore = new InMemoryTenantStore('dec');
  const decSvc = new DecisionIntakeService(decStore, new InMemoryTenantStore('decision-versions'));
  const decisionReader = { getDecision: (t, id) => decStore.get(t, id) };
  const collisionReports = new Map(); // persisted analysis results keyed by decision version
  const lcStore = new InMemoryTenantStore('lc');
  const epochReader = new StorePolicyEpochReader(new InMemoryTenantStore('policy-epoch'));
  const lcReader = new StoreLifecycleReader(lcStore, epochReader, decisionReader);
  const linkSvc = new DecisionLinkService(new InMemoryTenantStore('links'), { getDecision: decisionReader.getDecision, listDecisions: (t) => decStore.listByTenant(t) }, lcReader);
  // Swetha J: the real counterparty control over an empty M04 registry (no exposure limit configured).
  const exposure = new CounterpartyExposureService({
    registry: () => paramSvc,
    snapshots: { loadSnapshot: (t, id) => twinSvc.loadSnapshot(t, id) },
    portfolio: { otherCommitments: async () => ({ holds: [], inFlight: [], note: 'engine-level journey' }) },
    decisions: decisionReader,
  });
  const paramSvc = new ParameterRegistryService(new InMemoryTenantStore('params'), new InMemoryTenantStore('params-h'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('params-pp')), new InMemoryTenantStore('params-epoch'));
  const ctlSvc = new ControlsService(new InMemoryTenantStore('ctl'), decisionReader, { listActivePolicies: async () => [] }, { getCollisionReport: async (_t, d, v) => collisionReports.get(`${d}:v${v}`) ?? null }, linkSvc, exposure);
  const authSvc = new AuthorityLimitService(new InMemoryTenantStore('authority'), new InMemoryTenantStore('authority-history'), new InMemoryTenantStore('delegations'));
  const appSvc = new ApprovalService(new InMemoryTenantStore('app'), new InMemoryTenantStore('app-h'), decisionReader, ctlSvc, authSvc, lcReader, linkSvc);
  const resStore = new InMemoryReservationStore();
  // Engine-level journey: the latest analysis for C v3 is a harness fixture (the real pipeline
  // journey is tests/e2e-pipeline.test.mjs); the gate itself is the real one.
  const latestAnalyses = new Map();
  const gate = new FeasibilityGateService(new InMemoryTenantStore('gate'), { latest: async (_t, d, v) => latestAnalyses.get(`${d}:v${v}`) ?? null }, decisionReader);
  const resSvc = new ReservationLedgerService(resStore, appSvc, RULES, lcReader, gate);
  const outStore = new InMemoryTenantStore('out');
  const execSvc = new ExecutionMonitoringService(new InMemoryTenantStore('exec'), lcReader);
  // M22 reads the owner and planned figures from M05 and the actuals from M19 — never from the caller.
  const outSvc = new OutcomeVerificationService(outStore, { getDecision: decisionReader.getDecision, getVersion: (t, id, v) => decSvc.versionRecord(t, id, v) }, execSvc, lcReader);
  const lcSvc = new DecisionLifecycleService(lcStore, new InMemoryTenantStore('lc-h'), {
    decisions: decisionReader,
    controls: ctlSvc,
    approvals: appSvc,
    reservations: resSvc,
    outcomes: { hasVerifiedOutcome: (t, d, v) => outSvc.hasVerifiedOutcome(t, d, v) },
    policyEpoch: epochReader,
    analyses: { getAnalysisSummary: async () => null },
    feasibility: gate,
  });
  const passSvc = new DecisionPassportService(new InMemoryTenantStore('pass'));

  // 1-3: Org & Policy
  const org = await orgSvc.createOrUpdateDraft(adminMaker, {
    id: 'org-e2e',
    name: 'Demo Manufacturing Ltd',
    industry: 'Manufacturing',
    units: [
      { id: 'PROC', name: 'Procurement', type: 'DEPARTMENT', active: true },
      { id: 'WH1', name: 'Main Warehouse', type: 'LOCATION', active: true },
    ],
  });
  assert.equal(org.ok, true);
  assert.equal((await orgSvc.activateProfile(checker, 'org-e2e', 1)).ok, true);

  const pol = await polSvc.createDraft(adminMaker, {
    policyId: 'pol-cash',
    name: 'Cash Buffer 15L',
    metricKey: 'cash_buffer',
    operator: '>=',
    threshold: String(15 * L),
    unit: 'INR_PAISE',
    severity: 'HARD',
    validFrom: '2026-12-01',
    evidenceId: 'ev-sop',
    scope: 'GLOBAL',
    nonOverridable: true,
  });
  assert.equal(pol.ok, true);
  assert.equal((await polSvc.publishPolicy(checker, 'pol-cash', 1)).ok, true);

  // 4-6: Ingest D01-D07 + Publish Business Twin
  const reports = [
    ['b1', 'D01_CASH', SYNTHETIC_CSV_D01_CASH],
    ['b2', 'D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
    ['b3', 'D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['b4', 'D04_STOCK', SYNTHETIC_CSV_D04_STOCK],
    ['b5', 'D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY],
    ['b6', 'D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND],
    ['b7', 'D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
  ];
  for (const [id, type, csv] of reports) {
    assert.equal((await ingSvc.stageCsvUpload(adminMaker, { batchId: id, reportType: type, asOf: SYNTHETIC_AS_OF, csvContent: csv })).ok, true);
    assert.equal((await ingSvc.publishBatch(checker, id, 1)).ok, true);
  }
  const snap = await twinSvc.publishSnapshot(checker, { snapshotId: 'snap-e2e', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap.ok, true);
  assert.equal(snap.data.coverage.isComplete, true);

  // 7-11: Decision C150 -> Collides with A+B -> Repaired to C100
  const decC = await decSvc.createOrUpdateDraft(adminMaker, {
    decisionId: 'C',
    typeKey: 'procurement',
    title: 'Replenish RM-001 (C)',
    objective: 'Meet W1-W2 demand',
    departmentId: 'PROC',
    snapshotId: 'snap-e2e',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '150',
    unit: 'EA',
    unitPriceMinor: 1_000_000,
    currency: 'INR',
    deliveryDate: '2026-12-15',
    payments: [{ date: '2026-12-15', amountMinor: 15 * L }],
    evidenceIds: ['ev-quote-C'],
  });
  assert.equal(decC.ok, true);

  const col = detectCollisions({
    snapshotId: 'snap-e2e',
    policyVersion: 2,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    baselineCashEvents: [
      { eventId: 'w1-pay', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 5 * L, sourceRef: 'AP' },
      { eventId: 'w2-rec', date: '2026-12-22', kind: 'INFLOW', amountMinor: 20 * L, sourceRef: 'AR' },
    ],
    baselineStockEvents: [
      { eventId: 'd1', date: '2026-12-21', kind: 'DEMAND', qty: 100 },
      { eventId: 'd2', date: '2026-12-28', kind: 'DEMAND', qty: 200 },
    ],
    proposals: [
      { decisionId: 'A', quantity: 180, budgetChargeMinor: 18 * L, cashEvents: [{ eventId: 'pA', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 18 * L, sourceRef: 'A' }], stockEvents: [{ eventId: 'rA', date: '2026-12-15', kind: 'RECEIPT', qty: 180 }] },
      { decisionId: 'B', quantity: 120, budgetChargeMinor: 12 * L, cashEvents: [{ eventId: 'pB', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 12 * L, sourceRef: 'B' }], stockEvents: [{ eventId: 'rB', date: '2026-12-15', kind: 'RECEIPT', qty: 120 }] },
      { decisionId: 'C', quantity: 150, budgetChargeMinor: 15 * L, cashEvents: [{ eventId: 'pC', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 15 * L, sourceRef: 'C' }], stockEvents: [{ eventId: 'rC', date: '2026-12-15', kind: 'RECEIPT', qty: 150 }] },
    ],
    approvedRules: APPROVED,
  });
  assert.equal(col.data.combinedFeasible, false);

  const rep = generateRepairCandidates({
    snapshotId: 'snap-e2e',
    policyVersion: 2,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    baselineCashEvents: [
      { eventId: 'w1-pay', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 5 * L, sourceRef: 'AP' },
      { eventId: 'w2-rec', date: '2026-12-22', kind: 'INFLOW', amountMinor: 20 * L, sourceRef: 'AR' },
    ],
    baselineStockEvents: [
      { eventId: 'd1', date: '2026-12-21', kind: 'DEMAND', qty: 100 },
      { eventId: 'd2', date: '2026-12-28', kind: 'DEMAND', qty: 200 },
    ],
    fixedProposals: [
      { decisionId: 'A', quantity: 180, budgetChargeMinor: 18 * L, cashEvents: [{ eventId: 'pA', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 18 * L, sourceRef: 'A' }], stockEvents: [{ eventId: 'rA', date: '2026-12-15', kind: 'RECEIPT', qty: 180 }] },
      { decisionId: 'B', quantity: 120, budgetChargeMinor: 12 * L, cashEvents: [{ eventId: 'pB', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 12 * L, sourceRef: 'B' }], stockEvents: [{ eventId: 'rB', date: '2026-12-15', kind: 'RECEIPT', qty: 120 }] },
    ],
    targetProposal: { decisionId: 'C', quantity: 150, budgetChargeMinor: 15 * L, cashEvents: [], stockEvents: [] },
    unitPriceMinor: 1_000_000,
    candidateQuantities: [150, 100, 90],
    paymentDate: '2026-12-15',
    receiptDate: '2026-12-15',
    approvedRules: APPROVED,
  });
  // V0.3.1 C6 ranking: both C=100 and C=90 fulfil 100% of required demand; GP is not supplied,
  // so the relevant total cost decides and C=90 ranks first. C=100 stays feasible (the V0.3 Q3
  // acceptance check asks for feasibility, not optimality).
  assert.deepEqual(rep.data.rankedFeasible.map((c) => c.newQuantity), [90, 100]);
  assert.equal(rep.data.rationale[1].decidedBy, 'ECONOMIC_BENEFIT');
  assert.equal(rep.data.optimalityClaimed, false);

  // Update C to repaired 100 & submit + save scenario
  await decSvc.createOrUpdateDraft(
    adminMaker,
    {
      decisionId: 'C',
      typeKey: 'procurement',
      title: 'Replenish RM-001 (C Repaired 100)',
      objective: 'Meet W1-W2 demand',
      departmentId: 'PROC',
      snapshotId: 'snap-e2e',
      sku: 'RM-001',
      supplierId: 'SUP-A',
      quantity: '100',
      unit: 'EA',
      unitPriceMinor: 1_000_000,
      currency: 'INR',
      deliveryDate: '2026-12-15',
      payments: [{ date: '2026-12-15', amountMinor: 10 * L }],
      evidenceIds: ['ev-quote-C'],
    },
    1,
  );
  const subC = await decSvc.submitDecision(adminMaker, 'C', 2);
  assert.equal(subC.ok, true);
  await scenSvc.saveScenario(adminMaker, {
    scenarioId: 'scen-C-rep',
    decisionId: 'C',
    decisionVersion: 3,
    baseSnapshotId: 'snap-e2e',
    type: 'REPAIRED',
    overrides: [{ variable: 'quantity', value: '100', unit: 'EA', reason: 'Resolve 5L collision' }],
  });

  // 12: Collision analysis for the repaired portfolio (A + B + C100), computed by the M11 engine and
  // persisted against C v3 — the only source M13 trusts.
  const colRepaired = detectCollisions({
    snapshotId: 'snap-e2e',
    policyVersion: 2,
    openingCashMinor: 60 * L,
    cashBufferMinor: 15 * L,
    budgetFreeMinor: 40 * L,
    openingStock: 100,
    warehouseCapacity: 550,
    safetyStock: 0,
    baselineCashEvents: [
      { eventId: 'w1-pay', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 5 * L, sourceRef: 'AP' },
      { eventId: 'w2-rec', date: '2026-12-22', kind: 'INFLOW', amountMinor: 20 * L, sourceRef: 'AR' },
    ],
    baselineStockEvents: [
      { eventId: 'd1', date: '2026-12-21', kind: 'DEMAND', qty: 100 },
      { eventId: 'd2', date: '2026-12-28', kind: 'DEMAND', qty: 200 },
    ],
    proposals: [
      { decisionId: 'A', quantity: 180, budgetChargeMinor: 18 * L, cashEvents: [{ eventId: 'pA', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 18 * L, sourceRef: 'A' }], stockEvents: [{ eventId: 'rA', date: '2026-12-15', kind: 'RECEIPT', qty: 180 }] },
      { decisionId: 'B', quantity: 120, budgetChargeMinor: 12 * L, cashEvents: [{ eventId: 'pB', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 12 * L, sourceRef: 'B' }], stockEvents: [{ eventId: 'rB', date: '2026-12-15', kind: 'RECEIPT', qty: 120 }] },
      { decisionId: 'C', quantity: 100, budgetChargeMinor: 10 * L, cashEvents: [{ eventId: 'pC', date: '2026-12-15', kind: 'OUTFLOW', amountMinor: 10 * L, sourceRef: 'C' }], stockEvents: [{ eventId: 'rC', date: '2026-12-15', kind: 'RECEIPT', qty: 100 }] },
    ],
    approvedRules: APPROVED,
  });
  assert.equal(colRepaired.ok, true);
  assert.equal(colRepaired.data.combinedFeasible, true);
  collisionReports.set('C:v3', colRepaired.data);
  latestAnalyses.set('C:v3', feasibleAnalysisFixture('C', 3));

  // 13-18: Lifecycle + Controls -> Check -> Approve -> Atomic Reserve -> Execute (each step server-verified)
  const step = async (actor, targetStage, expected) => {
    const r = await lcSvc.transition(actor, { decisionId: 'C', decisionVersion: 3, targetStage }, expected);
    assert.equal(r.ok, true, `${targetStage}: ${JSON.stringify(r)}`);
  };
  await step(adminMaker, 'SUBMITTED', 0);
  await step(adminMaker, 'EVALUATING', 1);
  const ctrl = await ctlSvc.evaluateAndRecord(checker, 'C', 3);
  assert.equal(ctrl.ok, true);
  assert.equal(ctrl.data.report.overallCleared, true);
  await step(checker, 'REVIEW', 2);

  const checked = await appSvc.recordCheck(checker, { decisionId: 'C', decisionVersion: 3, expiresAt: '2026-12-31T23:59:59.000Z' });
  assert.equal(checked.ok, true, JSON.stringify(checked));
  await step(checker, 'PENDING_APPROVAL', 3);

  // Authority limit: TEST FIXTURE proposed by one rule owner and confirmed by a second (dual
  // control, F-11). Real limits await the business owner.
  const owner = { tenantId: 't-e2e', actorAccountId: 'u-rule-owner', roles: ['BUSINESS_RULE_OWNER'] };
  const owner2 = { tenantId: 't-e2e', actorAccountId: 'u-rule-owner2', roles: ['BUSINESS_RULE_OWNER'] };
  assert.equal((await authSvc.setAuthority(owner, { approverActorId: 'u-cfo', limitMinor: String(10 * L), currency: 'INR', evidenceRef: 'TEST-FIXTURE', scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-01-01T00:00:00.000Z', reason: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT' }, 0)).ok, true);
  assert.equal((await authSvc.confirmAuthority(owner2, 'u-cfo', 1)).ok, true);
  const approved = await appSvc.approve(approver, { decisionId: 'C', decisionVersion: 3 }, 1);
  assert.equal(approved.data.status, 'APPROVED_PENDING_RESERVE');
  await step(approver, 'APPROVED_PENDING_RESERVE', 4);

  await resStore.provisionPool({ tenantId: 't-e2e', resourceKey: 'BUDGET:B1:PROC', version: 1, freeMinor: 10 * L });
  const reserved = await resSvc.reserveResources(approver, {
    decisionId: 'C',
    decisionVersion: 3,
    allocations: [{ resourceKey: 'BUDGET:B1:PROC', amountMinor: 10 * L }],
  });
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  await step(approver, 'RESERVED', 5);
  await step(adminMaker, 'EXECUTING', 6);

  const wf = await generateExecutionWorkflow(approver, lcReader, { decisionId: 'C', decisionVersion: 3, projectKey: 'KAN' });
  assert.equal(wf.ok, true, JSON.stringify(wf));

  const exec = await execSvc.recordEvent(adminMaker, {
    eventId: 'ex-1',
    decisionId: 'C',
    taskId: 'KAN-1',
    eventType: 'RECEIPT',
    effectiveDate: '2026-12-30',
    qty: 90,
    evidenceIds: ['grn-90'],
  });
  assert.equal(exec.ok, true, JSON.stringify(exec));
  assert.equal(exec.data.qty, '90');
  const inv = await execSvc.recordEvent(adminMaker, {
    eventId: 'ex-2',
    decisionId: 'C',
    taskId: 'KAN-2',
    eventType: 'INVOICE',
    effectiveDate: '2026-12-31',
    amountMinor: 9 * L,
    currency: 'INR',
    evidenceIds: ['inv-9L'],
  });
  assert.equal(inv.ok, true, JSON.stringify(inv));

  // 19-26: Verify -> Passport -> Command Centre. Revalidation (M20) and recovery (M21) run over
  // real snapshots and reservations in tests/workstream-m20-m21.test.mjs (BL05 V03 journey).
  // M22: verification waits for COMPLETED, is independent of the makers, and derives every figure.
  assert.equal((await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 3, evidenceIds: ['site-visit-1'] })).code, 'CONFLICT');
  await step(adminMaker, 'COMPLETED', 7);
  assert.equal((await outSvc.verifyOutcome({ ...adminMaker, roles: ['ADMIN'] }, { decisionId: 'C', decisionVersion: 3, evidenceIds: ['site-visit-1'] })).code, 'FORBIDDEN');
  const out = await outSvc.verifyOutcome(checker, { decisionId: 'C', decisionVersion: 3, evidenceIds: ['site-visit-1'] });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(
    [out.data.plannedQty, out.data.actualQty, out.data.qtyVariance, out.data.plannedCostMinor, out.data.actualCostMinor, out.data.costVarianceMinor],
    ['100', '90', '-10', String(10 * L), String(9 * L), String(-1 * L)],
  );

  await passSvc.appendEvent(approver, { eventId: 'pa-1', decisionId: 'C', decisionVersion: 3, eventType: 'OUTCOME_VERIFIED', correlationId: 'corr-1', summary: 'Verified 90 units' });
  const tl = await passSvc.getTimeline(checker, 'C');
  assert.equal(tl.data.length, 1);

  // Lifecycle reaches VERIFIED only because an independent M22 outcome exists for C v3
  await step(checker, 'VERIFIED', 8);
  const state = await lcSvc.getState(checker, 'C');
  assert.equal(state.data.stage, 'VERIFIED');

  const cc = buildCommandCentreView(checker, {
    snapshot: snap.data,
    decision: subC.data,
    lifecycleStage: state.data.stage,
    hasAnalysisRun: true,
  });
  assert.equal(cc.ok, true);
  assert.ok(cc.data.ribbonNodes.every((n) => n.status === 'COMPLETED'));
});
