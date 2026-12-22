// Workstream G — the persisted analysis pipeline, end to end over real services:
// M03 ingestion → M02 snapshot → M04 settings → M05 decision → pipeline (M02 cash, M08, M07, M11,
// M12, M06/M09) → immutable AnalysisRecord → M13 controls and M17 revalidation read it.
// Every business setting and rule activation below is a TEST FIXTURE, not a business decision.
import { CounterpartyExposureService } from '../dist/src/services/m13-counterparty-exposure.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { ParameterRegistryService, StorePolicyEpochReader, twinSettingsReader } from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { OrganisationService } from '../dist/src/services/m01-organisation.js';
import { ScenarioService } from '../dist/src/services/m06-scenarios.js';
import { ControlsService } from '../dist/src/services/m13-controls.js';
import { AnalysisPipelineService, StorePortfolioReader, collisionReaderOf, registryAnalysisSettings, unitsThatFit, MATERIAL_STEPS } from '../dist/src/analysis/analysis-pipeline.js';
import { StoreAnalysisReader } from '../dist/src/analysis/analysis-record.js';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES, SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_D05_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';
import { testRuleSnapshot } from './helpers/rules.mjs';

const L = 10_000_000;
const T = 't-g';
const actor = (id, ...roles) => ({ tenantId: T, actorAccountId: id, roles });
const maker = actor('u-maker', 'MAKER');
const maker2 = actor('u-maker2', 'MAKER');
const checker = actor('u-checker', 'CHECKER');
const admin = actor('u-admin', 'ADMIN');
const ro1 = actor('u-ro1', 'BUSINESS_RULE_OWNER');
const ro2 = actor('u-ro2', 'BUSINESS_RULE_OWNER');
const viewer = actor('u-viewer', 'VIEWER');

// D06 with a stated price currency and confirmed-zero expected returns (GP can be computed).
const D06_PRICED = [
  'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus,orderStatus,currency,expectedReturnsQty',
  'SO-1,1,CUST1,RM-001,WH1,100,EA,1400000,2026-12-21,2027-01-10,CONFIRMED,OPEN,INR,0',
  'SO-2,1,CUST1,RM-001,WH1,200,EA,1400000,2026-12-28,2027-01-17,CONFIRMED,OPEN,INR,0',
].join('\n');
const D06_UNPRICED = D06_PRICED.split('\n').map((l) => l.split(',').slice(0, 12).join(',')).join('\n');

async function harness({ rules = ['BL01', 'BL02', 'BL03', 'BL06'], d06 = D06_PRICED, capacity = true, settings = {}, activateOrg = true } = {}) {
  const mem = (ns) => new InMemoryTenantStore(ns);
  const epochStore = mem('policy-epoch');
  const lifecycleStore = mem('lifecycle');
  const decStore = mem('decisions');
  const decisions = new DecisionIntakeService(decStore, mem('decision-versions'));
  const decisionReader = { getDecision: (t, id) => decStore.get(t, id) };
  const params = new ParameterRegistryService(mem('p'), mem('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(mem('pp')), epochStore);
  const ing = new IngestionService(mem('b'), mem('bi'), mem('bh'));
  const twin = new BusinessTwinService(mem('s'), ing, twinSettingsReader(() => params));
  const org = new OrganisationService(mem('org'));
  const scenarioStore = mem('scenarios');
  const scenarios = new ScenarioService(scenarioStore, twin);
  const { registry } = await testRuleSnapshot(T, rules);
  const holds = [];
  const portfolio = new StorePortfolioReader(lifecycleStore, decisionReader, { getActiveReservation: async (_t, d, v) => holds.find((h) => h.decisionId === d && h.decisionVersion === v) ?? null });
  const analyses = mem('analyses');
  const pointers = mem('analysis-latest');
  const epochReader = new StorePolicyEpochReader(epochStore);
  const settingsPort = registryAnalysisSettings(() => params, org);
  const hooks = { beforeCash: async () => {} };
  const pipeline = new AnalysisPipelineService({
    analyses,
    pointers,
    decisions: decisionReader,
    snapshots: { loadSnapshot: (t, id) => twin.loadSnapshot(t, id) },
    rules: registry,
    epochs: epochReader,
    settings: { ...settingsPort, cash: async (...a) => { await hooks.beforeCash(); return settingsPort.cash(...a); } },
    portfolio,
    scenarios: { getScenario: (t, id) => scenarioStore.get(t, id) },
    now: () => '2026-12-17T00:00:00.000Z',
  });
  const setParam = async (key, value, scope) => {
    const cur = (await params.listParameters(ro1)).data.find((x) => x.definition.key === key)?.settings.find((s) => JSON.stringify(s.scope ?? {}) === JSON.stringify(scope ?? {}) || (!scope && (!s.scope || Object.keys(s.scope).length === 0)));
    const p = await params.proposeChange(ro1, { key, value, ...(scope ? { scope } : {}), reason: 'TEST-FIXTURE', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-SETTING' }, cur?.recordVersion ?? 0);
    assert.equal(p.ok, true, JSON.stringify(p));
    const a = await params.approveChange(ro2, { key, ...(scope ? { scope } : {}) }, p.data.recordVersion);
    assert.equal(a.ok, true, JSON.stringify(a));
  };
  // TEST FIXTURE settings (the V0.3 acceptance buffer; Swetha's demo-org SOFT policy is recorded by her, not here).
  const s = { buffer: true, horizon: true, safety: true, ...settings };
  if (s.buffer) await setParam('cash.minimumBuffer', { kind: 'MONEY', amountMinor: String(15 * L), currency: 'INR' });
  if (s.horizon) await setParam('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 30, unit: 'DAYS' } });
  if (s.safety) await setParam('stock.safetyStockPolicy', { kind: 'ENUM', value: 'SOFT' });

  if (activateOrg) {
    const draft = await org.createOrUpdateDraft(admin, { id: 'ORG1', name: 'Demo Org (synthetic)', industry: 'Manufacturing', baseCurrency: 'INR' });
    assert.equal(draft.ok, true, JSON.stringify(draft));
    assert.equal((await org.activateProfile(checker, 'ORG1', draft.data.recordVersion)).ok, true);
  }

  const files = [
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH],
    ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES],
    ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK],
    ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO_EMPTY, SYNTHETIC_D05_SOURCE_ID],
    ['D06_SALES_DEMAND', d06],
    ['D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
  ];
  let i = 0;
  for (const [type, csv, sourceId] of files) {
    const id = `b${++i}`;
    const st = await ing.stageCsvUpload(maker, { batchId: id, reportType: type, asOf: SYNTHETIC_AS_OF, csvContent: csv, ...(sourceId ? { sourceId } : {}) });
    assert.equal(st.ok, true, JSON.stringify(st));
    assert.equal((await ing.publishBatch(checker, id, 1)).ok, true);
  }
  if (capacity) {
    const c = await ing.stageManualCapacity(maker, { batchId: 'cap1', asOf: SYNTHETIC_AS_OF, resourceId: 'RACKS', locationId: 'WH1', maxQty: '1000', usedQty: '100', unit: 'SLOT' });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal((await ing.publishBatch(checker, 'cap1', 1)).ok, true);
  }
  const snap = await twin.publishSnapshot(checker, { snapshotId: 'snap', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap.ok, true, JSON.stringify(snap));
  const exposure = new CounterpartyExposureService({ registry: () => params, snapshots: { loadSnapshot: (t, id) => twin.loadSnapshot(t, id) }, portfolio, decisions: decisionReader });
  return { params, setParam, decisions, decStore, decisionReader, lifecycleStore, pipeline, analyses, pointers, epochStore, holds, scenarios, hooks, org, twin, registry, portfolio, exposure };
}

// ₹10,000 × 150 = ₹15L paid on 22 Dec, delivered 20 Dec (the Q1 decision C, without other holds).
const decisionInput = (id, extra = {}) => ({
  decisionId: id, typeKey: 'procurement', title: `Buy RM-001 (${id})`, objective: 'Cover confirmed demand', departmentId: 'PROC', snapshotId: 'snap',
  sku: 'RM-001', supplierId: 'SUP9', quantity: '150', unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR', deliveryDate: '2026-12-20', locationId: 'WH1',
  legalEntityId: 'LE-DEMO', payments: [{ date: '2026-12-22', amountMinor: 15 * L }], evidenceIds: ['QUOTE-1'],
  landedCost: { freightMinor: 0, purchaseDiscountMinor: 0, nonRecoverableTaxMinor: 0 }, ...extra,
});
async function draft(h, id, extra = {}, by = maker) {
  const r = await h.decisions.createOrUpdateDraft(by, decisionInput(id, extra));
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data;
}
const stepOf = (rec, name) => rec.steps.find((s) => s.step === name);

test('G: a run persists an immutable, reproducible record; material steps decide COMPLETE', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  const r = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  assert.equal(r.ok, true, JSON.stringify(r));
  const rec = r.data;
  assert.equal(rec.status, 'COMPLETE', JSON.stringify(rec.steps.map((s) => [s.step, s.status, s.reasons])));
  assert.deepEqual(MATERIAL_STEPS, ['cash', 'stock-out', 'collision']);
  assert.equal(rec.analysisId, `AN.D-C.v${d.recordVersion}.r1`);
  assert.equal(rec.snapshotId, 'snap');
  assert.equal(rec.policyEpoch, 3); // three approved TEST-FIXTURE settings
  assert.deepEqual(Object.keys(rec.ruleVersions).sort(), ['BL01', 'BL02', 'BL03', 'BL06']);

  // cash: 60L − 5L (15 Dec) − 15L (22 Dec, before the 20L receipt) → 40L low on both paths
  const cash = stepOf(rec, 'cash');
  assert.equal(cash.status, 'OK');
  assert.equal(cash.output.feasibility, 'FEASIBLE');
  assert.equal(cash.output.expected.minBalanceMinor, 40 * L);
  assert.equal(cash.output.committedOnly.minBalanceMinor, 40 * L);
  assert.equal(cash.output.bufferMinor, 15 * L);

  // stock-out: 100 on hand; +150 on 20 Dec; SO-1 100 (21 Dec), SO-2 200 (28 Dec) → 50 still short (was 200)
  const so = stepOf(rec, 'stock-out');
  assert.equal(so.status, 'OK');
  assert.equal(so.output.classification, 'CONDITIONAL_IMPROVEMENT');
  assert.equal(so.output.baseline.unmetRequiredUnits, 200);
  assert.equal(so.output.withDecision.unmetRequiredUnits, 50);

  // collision: the only proposal; 900 more units fit (1000 − 100 slots, 1 slot per unit)
  const col = stepOf(rec, 'collision');
  assert.equal(col.status, 'OK');
  assert.equal(col.output.combinedFeasible, true);
  assert.equal(col.output.combinedMinHeadroomMinor, 25 * L);
  assert.equal(col.output.combinedRemainingBudgetMinor, 25 * L); // 40L free − 15L
  assert.ok(col.reasons.some((x) => x.startsWith('CAPACITY: 100 on hand + 900')));

  // GP with and without the decision (₹10,000 cost, ₹14,000 net price, zero expected returns)
  const gp = stepOf(rec, 'gross-profit');
  assert.equal(gp.status, 'OK', JSON.stringify(gp.reasons));
  assert.equal(gp.output.baseline.grossProfitMinor, 100 * 400_000); // 100 sold
  assert.equal(gp.output.withDecision.grossProfitMinor, 250 * 400_000); // 250 sold
  assert.equal(gp.output.incrementalGrossProfitMinor, 150 * 400_000);
  assert.equal(stepOf(rec, 'repair').status, 'NOT_APPLICABLE');

  // immutable: the run cannot be overwritten; a re-run is a new record with the same hashes
  await assert.rejects(() => h.analyses.put(T, { ...rec, status: 'FAILED' }, 0));
  const again = await h.pipeline.runAnalysis(checker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  assert.equal(again.data.analysisId, `AN.D-C.v${d.recordVersion}.r2`);
  assert.equal(again.data.inputHash, rec.inputHash);
  assert.equal(again.data.outputHash, rec.outputHash);
  assert.equal((await h.pipeline.getLatestAnalysis(viewer, 'D-C', d.recordVersion)).data.analysisId, again.data.analysisId);
  assert.deepEqual((await h.pipeline.getAnalysis(viewer, rec.analysisId)).data, rec);
  assert.deepEqual((await h.pipeline.listAnalyses(viewer, 'D-C', d.recordVersion)).data.map((x) => x.analysisId), [rec.analysisId, again.data.analysisId]);
});

test('G: with no active rules every engine step is persisted as PENDING_BUSINESS_RULE and the run is INCOMPLETE', async () => {
  const h = await harness({ rules: [] });
  const d = await draft(h, 'D-C');
  const rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  assert.equal(rec.status, 'INCOMPLETE');
  assert.deepEqual(rec.ruleVersions, {});
  for (const s of ['cash', 'stock-out', 'gross-profit', 'collision']) assert.equal(stepOf(rec, s).status, 'PENDING_BUSINESS_RULE', s);
  assert.equal(stepOf(rec, 'repair').status, 'NOT_APPLICABLE');
  // the collision control can never clear on it
  assert.equal(await collisionReaderOf(h.pipeline).getCollisionReport(T, 'D-C', d.recordVersion), null);
});

test('G: missing settings and data are reported, never defaulted', async () => {
  const h = await harness({ settings: { buffer: false, horizon: false, safety: false }, capacity: false, activateOrg: false, d06: D06_UNPRICED });
  const d = await draft(h, 'D-C', { landedCost: undefined });
  let rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  assert.equal(rec.status, 'INCOMPLETE');
  assert.ok(stepOf(rec, 'cash').reasons.some((x) => x.startsWith('BASE_CURRENCY_UNKNOWN')));
  assert.ok(stepOf(rec, 'stock-out').reasons.some((x) => x.includes('stock.planningHorizon')));

  // activate the org: the buffer is still unset → cash INCOMPLETE (never tested against zero)
  const o = await h.org.createOrUpdateDraft(admin, { id: 'ORG1', name: 'Demo', industry: 'Mfg', baseCurrency: 'INR' });
  await h.org.activateProfile(checker, 'ORG1', o.data.recordVersion);
  await h.setParam('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 30, unit: 'DAYS' } });
  rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  assert.equal(stepOf(rec, 'cash').status, 'INCOMPLETE');
  assert.equal(stepOf(rec, 'cash').output.feasibility, 'INCOMPLETE');
  assert.ok(stepOf(rec, 'cash').reasons.some((x) => x.startsWith('CASH_BUFFER_NOT_CONFIGURED')));
  // safety stock 0 is never breached here, so the unset policy is a warning, not a block
  assert.ok(stepOf(rec, 'stock-out').reasons.includes('WARNING: SAFETY_POLICY_NOT_CONFIGURED'));
  assert.ok(stepOf(rec, 'collision').reasons.some((x) => x.startsWith('CASH_PROJECTION_UNAVAILABLE')));
  assert.ok(stepOf(rec, 'collision').reasons.some((x) => x.startsWith('CAPACITY_UNKNOWN')));
  // GP: price currency unstated, landed cost unknown → listed, not assumed
  const gp = stepOf(rec, 'gross-profit');
  assert.equal(gp.status, 'INCOMPLETE');
  assert.ok(gp.reasons.some((x) => x.startsWith('SALE_PRICE_UNAVAILABLE')));
  assert.ok(gp.reasons.includes('MISSING: DEC:D-C.freight'));
  assert.equal(gp.output.incrementalGrossProfitMinor, null);
});

test('G: other decisions are included once — in-flight proposals collide; reserved decisions count as holds; repair proposes quantities', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  // D-B (another maker, submitted) pays 30L on 21 Dec; it competes for the same cash and budget.
  const b = await draft(h, 'D-B', { quantity: '300', payments: [{ date: '2026-12-21', amountMinor: 30 * L }], deliveryDate: '2026-12-26' }, maker2);
  const lc = (decisionId, decisionVersion, stage) => ({ tenantId: T, id: decisionId, schemaVersion: 1, recordVersion: 1, createdAt: 'x', actorId: 'u-maker2', sourceRef: 'test-seed', decisionId, decisionVersion, stage, makerActorIds: ['u-maker2'], externalJiraSyncState: 'NONE' });
  await h.lifecycleStore.put(T, lc('D-B', b.recordVersion, 'SUBMITTED'), 0); // seeded M17 position (lifecycle rules are tested elsewhere)
  const rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  const col = stepOf(rec, 'collision');
  assert.equal(col.status, 'OK');
  // combined: 60 − 5 − 30 − 15 = 10L on 22 Dec → 5L below the buffer; alone each is feasible
  assert.equal(col.output.combinedFeasible, false);
  assert.equal(col.output.combinedCashGapMinor, 5 * L);
  assert.deepEqual(col.output.individualResults.map((x) => [x.decisionId, x.feasible]), [['D-C', true], ['D-B', true]]);
  assert.equal(col.output.marginalRelief.find((m) => m.decisionId === 'D-C').cashReliefMinor, 5 * L);
  // the collision is material: the record is COMPLETE (it was analysed) but M12 now proposes repairs
  const rep = stepOf(rec, 'repair');
  assert.equal(rep.status, 'OK', JSON.stringify(rep));
  assert.equal(rep.output.optimalityClaimed, false);
  assert.ok(rep.output.rankedFeasible.length > 0);
  assert.ok(rep.output.rankedFeasible.every((c) => c.newQuantity < 150));
  // only quantities paying ≤ 10L stay feasible; every one meets all demand (D-B's 300 units arrive
  // 26 Dec), so economic benefit decides — incremental GP from M07, not the cheapest quantity
  assert.deepEqual(rep.output.rankedFeasible.map((c) => c.newQuantity), [90, 75, 60, 45, 30, 15]);
  assert.equal(rep.output.rankedFeasible[0].incrementalGrossProfitMinor, 90 * 400_000);
  assert.equal(rep.output.rationale[1].decidedBy, 'ECONOMIC_BENEFIT');
  assert.ok(rep.reasons.includes('ECONOMIC_BENEFIT: incremental GP from M07 per candidate.'));

  // the decision's own cash projection is unaffected by D-B (proposals are not holds)
  assert.equal(stepOf(rec, 'cash').output.feasibility, 'FEASIBLE');

  // D-B reserved: its hold appears in the cash projection (once) and it is no longer a proposal
  await h.lifecycleStore.put(T, { ...lc('D-B', b.recordVersion, 'RESERVED'), recordVersion: 2 }, 1);
  h.holds.push({ decisionId: 'D-B', decisionVersion: b.recordVersion, activeHeldMinor: 30 * L, activeBoundMinor: 0, lines: [{ decisionId: 'D-B', reservationId: `D-B:v${b.recordVersion}:CASH:BANK1`, resourceKey: 'CASH:BANK1', heldUnboundMinor: 30 * L, convertedBoundMinor: 0 }] });
  const rec2 = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  const cash2 = stepOf(rec2, 'cash').output;
  assert.deepEqual(cash2.events.filter((e) => e.kind === 'HOLD').map((e) => [e.eventId, e.amountMinor]), [[`HOLD:D-B:v${b.recordVersion}:CASH:BANK1:unbound`, 30 * L]]);
  assert.equal(cash2.expected.minBalanceMinor, 10 * L); // 60 − 30 (held, data date) − 5 − 15
  assert.equal(cash2.feasibility, 'NOT_FEASIBLE');
  assert.deepEqual(stepOf(rec2, 'collision').output.individualResults.map((x) => x.decisionId), ['D-C']);
  assert.notEqual(rec2.inputHash, rec.inputHash);
});

test('G: M13 reads the collision report from the persisted analysis; without one the control fails closed', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  const controls = new ControlsService(new InMemoryTenantStore('ctl'), h.decisionReader, { listActivePolicies: async () => [] }, collisionReaderOf(h.pipeline), {
    getLinkageState: async () => ({ confirmedGroup: [], unresolved: [] }),
  }, h.exposure);
  const before = await controls.evaluateAndRecord(maker, 'D-C', d.recordVersion);
  assert.equal(before.data.report.outcomes.find((o) => o.policyId === 'CTRL-COLLISION').passed, false);
  await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  const after = await controls.evaluateAndRecord(maker, 'D-C', d.recordVersion);
  assert.equal(after.data.report.outcomes.find((o) => o.policyId === 'CTRL-COLLISION').passed, true);
  // a later INCOMPLETE run (buffer revoked by a scenario-free policy change) is never used
  await h.setParam('cash.minimumBuffer', { kind: 'MONEY', amountMinor: String(15 * L), currency: 'USD' });
  const inc = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  assert.equal(inc.data.status, 'INCOMPLETE');
  assert.equal(await collisionReaderOf(h.pipeline).getCollisionReport(T, 'D-C', d.recordVersion), null);
});

test('G: the M17 analysis reader sees the pipeline run with its epoch; a policy change makes the next run carry the new epoch', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  const run1 = (await h.pipeline.runAnalysis(checker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  const reader = new StoreAnalysisReader(h.analyses);
  assert.deepEqual(await reader.getAnalysisSummary(T, run1.analysisId), {
    analysisId: run1.analysisId, decisionId: 'D-C', decisionVersion: d.recordVersion, snapshotId: 'snap', policyEpoch: 3, status: 'COMPLETE', completedAt: run1.completedAt,
  });
  await h.setParam('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 60, unit: 'DAYS' } });
  const run2 = (await h.pipeline.runAnalysis(checker, { decisionId: 'D-C', decisionVersion: d.recordVersion })).data;
  assert.equal(run2.policyEpoch, 4);
  assert.notEqual(run2.inputHash, run1.inputHash);
});

test('G: a policy change that commits while a run is in progress makes the run fail with CONFLICT; nothing is written', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  let fired = false;
  h.hooks.beforeCash = async () => {
    if (fired) return;
    fired = true;
    await h.setParam('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 45, unit: 'DAYS' } });
  };
  const r = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  assert.equal(r.code, 'CONFLICT', JSON.stringify(r));
  assert.equal(await h.pointers.get(T, `latest.D-C.v${d.recordVersion}`), null);
  assert.equal(await h.analyses.get(T, `AN.D-C.v${d.recordVersion}.r1`), null);
  const retry = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion });
  assert.equal(retry.ok, true);
  assert.equal(retry.data.policyEpoch, 4);
});

test('G: scenarios re-run under scenario-only assumptions; FX scenario rates; unsupported overrides; stress via M09', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  const save = async (scenarioId, type, overrides) => {
    const r = await h.scenarios.saveScenario(maker, { scenarioId, decisionId: 'D-C', decisionVersion: d.recordVersion, baseSnapshotId: 'snap', type, overrides });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  await save('SC-BUF', 'CUSTOM', [{ variable: 'param:cash.minimumBuffer', value: `${45 * L} INR`, reason: 'What if the buffer were 45L?' }]);
  await save('SC-BAD', 'CUSTOM', [{ variable: 'demandGrowthPct', value: '10', reason: 'not supported' }]);
  await save('SC-STRESS', 'STRESS', [{ variable: 'stress.collectionDelayDays', value: '10', reason: 'late customer' }, { variable: 'stress.extraOutflowMinor', value: String(30 * L), reason: 'shock' }, { variable: 'stress.required', value: 'true', reason: 'mandatory' }]);
  const rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion, scenarioIds: ['SC-BUF', 'SC-BAD', 'SC-STRESS'] })).data;
  assert.equal(rec.status, 'COMPLETE'); // scenarios are disclosed, never material
  const buf = stepOf(rec, 'scenario.SC-BUF');
  assert.equal(buf.output.feasibility, 'NOT_FEASIBLE'); // 40L low < 45L scenario buffer
  assert.equal(buf.output.bufferMinor, 45 * L);
  assert.equal(stepOf(rec, 'cash').output.bufferMinor, 15 * L); // the policy value is untouched
  assert.equal(stepOf(rec, 'scenario.SC-BAD').status, 'INCOMPLETE');
  const st = stepOf(rec, 'scenario.SC-STRESS');
  assert.equal(st.module, 'M09');
  assert.equal(st.status, 'OK', JSON.stringify(st));
  assert.equal(st.output.breached, true); // 40L − 30L shock = 10L < 15L
  assert.ok(st.reasons.includes('REQUIRED_SCENARIO'));

  // a USD decision under a scenario FX rate (Swetha D: scenario/stress rates configurable)
  const usd = await draft(h, 'D-USD', { currency: 'USD', unitPriceMinor: 10_000, payments: [{ date: '2026-12-22', amountMinor: 1_500_000 }] }); // $15,000
  const r0 = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-USD', decisionVersion: usd.recordVersion })).data;
  assert.equal(stepOf(r0, 'cash').status, 'INCOMPLETE'); // no D09 rates were published
  assert.ok(stepOf(r0, 'cash').reasons.some((x) => x.startsWith('FX_RATE_MISSING')));
  await h.scenarios.saveScenario(maker, { scenarioId: 'SC-FX', decisionId: 'D-USD', decisionVersion: usd.recordVersion, baseSnapshotId: 'snap', type: 'CUSTOM', overrides: [{ variable: 'fx.rate:USD/INR', value: '85', reason: 'stress rate' }] });
  const r1 = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-USD', decisionVersion: usd.recordVersion, scenarioIds: ['SC-FX'] })).data;
  assert.equal(stepOf(r1, 'scenario.SC-FX').status, 'OK', JSON.stringify(stepOf(r1, 'scenario.SC-FX')));
  assert.equal(stepOf(r1, 'scenario.SC-FX').output.expected.minBalanceMinor, 55 * L - 1_500_000 * 85);

  // a scenario of another decision cannot be attached
  assert.equal((await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion, scenarioIds: ['SC-FX'] })).code, 'CONFLICT');
});

test('G: authorisation, versions, idempotency and tenant isolation', async () => {
  const h = await harness();
  const d = await draft(h, 'D-C');
  assert.equal((await h.pipeline.runAnalysis(viewer, { decisionId: 'D-C', decisionVersion: d.recordVersion })).code, 'FORBIDDEN');
  assert.equal((await h.pipeline.runAnalysis(admin, { decisionId: 'D-C', decisionVersion: d.recordVersion })).code, 'FORBIDDEN');
  assert.equal((await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion + 1 })).code, 'STALE_VERSION');
  assert.equal((await h.pipeline.runAnalysis(maker, { decisionId: 'D-NONE', decisionVersion: 1 })).code, 'NOT_FOUND');
  assert.equal((await h.pipeline.runAnalysis(undefined, { decisionId: 'D-C', decisionVersion: 1 })).ok, false);
  const a = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion }, 'idem-1');
  const b = await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: d.recordVersion }, 'idem-1');
  assert.equal(b.data.analysisId, a.data.analysisId); // replayed, not a second run
  assert.equal((await h.pointers.get(T, `latest.D-C.v${d.recordVersion}`)).runCount, 1);
  const other = { tenantId: 't-other', actorAccountId: 'u-x', roles: ['MAKER'] };
  assert.equal((await h.pipeline.getAnalysis(other, a.data.analysisId)).code, 'NOT_FOUND');
  assert.equal((await h.pipeline.runAnalysis(other, { decisionId: 'D-C', decisionVersion: d.recordVersion })).code, 'NOT_FOUND');
});

test('G: capacity arithmetic is exact (decimal slots) and an over-full location fits a negative number of units', () => {
  assert.equal(unitsThatFit('1000', '100', '1'), 900);
  assert.equal(unitsThatFit('10.5', '0', '0.25'), 42);
  assert.equal(unitsThatFit('10', '9.9', '0.3'), 0);
  assert.equal(unitsThatFit('10', '11', '1'), -1);
  assert.equal(unitsThatFit('10', '10.5', '1'), -1); // floor, not truncation
  assert.equal(unitsThatFit('10', '0', '0'), null);
  assert.equal(unitsThatFit('ten', '0', '1'), null);
});

test('G/M14: comparisons read persisted runs only, on one snapshot version and policy epoch; unknowns stay null', async () => {
  const h = await harness();
  const c = await draft(h, 'D-C');
  const e = await draft(h, 'D-E', { quantity: '50', payments: [{ date: '2026-12-22', amountMinor: 5 * L }] });
  await h.scenarios.saveScenario(maker, { scenarioId: 'SC-BUF', decisionId: 'D-C', decisionVersion: c.recordVersion, baseSnapshotId: 'snap', type: 'CUSTOM', overrides: [{ variable: 'param:cash.minimumBuffer', value: `${45 * L} INR`, reason: 'what-if' }] });
  const rc = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-C', decisionVersion: c.recordVersion, scenarioIds: ['SC-BUF'] })).data;
  const re = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-E', decisionVersion: e.recordVersion })).data;
  const cmp = await h.pipeline.compareAnalyses(viewer, [rc.analysisId, re.analysisId]);
  assert.equal(cmp.ok, true, JSON.stringify(cmp));
  assert.deepEqual(cmp.data.entries.map((x) => [x.label, x.cashFeasibility, x.expectedMinBalanceMinor, x.minBalanceDeltaVsFirstMinor]), [
    [`D-C v${c.recordVersion}`, 'FEASIBLE', 40 * L, 0],
    [`D-C v${c.recordVersion} / SC-BUF`, 'NOT_FEASIBLE', 40 * L, 0],
    [`D-E v${e.recordVersion}`, 'FEASIBLE', 50 * L, 10 * L],
  ]);
  assert.equal(cmp.data.entries[0].incrementalGrossProfitMinor, 150 * 400_000);
  assert.equal(cmp.data.entries[1].stockClassification, null); // a scenario re-runs cash only: not 0, not inherited
  assert.equal(cmp.data.policyEpoch, rc.policyEpoch);

  // a run under another epoch cannot be mixed in
  await h.setParam('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 31, unit: 'DAYS' } });
  const later = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-E', decisionVersion: e.recordVersion })).data;
  assert.equal((await h.pipeline.compareAnalyses(viewer, [rc.analysisId, later.analysisId])).code, 'CONFLICT');
  assert.equal((await h.pipeline.compareAnalyses(viewer, [rc.analysisId, 'AN.nope'])).code, 'NOT_FOUND');
  assert.equal((await h.pipeline.compareAnalyses(viewer, [re.analysisId])).code, 'VALIDATION_ERROR'); // one run, no scenarios
  assert.equal((await h.pipeline.compareAnalyses({ tenantId: 't-other', actorAccountId: 'x', roles: ['VIEWER'] }, [rc.analysisId, re.analysisId])).code, 'NOT_FOUND');
});

test('Progressive analysis (Swetha 2026-12-22): omitted landedCost gives provisional GP, unknown demand qualifies M08, missing capacity does not block M11/M12', async () => {
  const d06WithUnknown = [
    'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus,orderStatus,currency,expectedReturnsQty',
    'SO-1,1,CUST1,RM-001,WH1,100,EA,1400000,2026-12-21,2027-01-10,CONFIRMED,OPEN,INR,0',
    'SO-2,1,CUST1,RM-001,WH1,50,EA,1400000,2026-12-28,2027-01-17,,OPEN,INR,0',
  ].join('\n');
  const h = await harness({ capacity: false, d06: d06WithUnknown });
  // Large payment causes a cash/budget collision even though capacity is missing and landedCost is omitted.
  const d = await draft(h, 'D-PROG', { quantity: '850', payments: [{ date: '2026-12-22', amountMinor: 85 * L }], landedCost: undefined });
  const rec = (await h.pipeline.runAnalysis(maker, { decisionId: 'D-PROG', decisionVersion: d.recordVersion })).data;

  // M08: QUALIFIED_FEASIBLE (not unqualified FEASIBLE) when unknown-confirmation demand is excluded
  const so = stepOf(rec, 'stock-out');
  assert.equal(so.status, 'OK');
  assert.equal(so.output.classification, 'QUALIFIED_FEASIBLE');
  assert.deepEqual(so.output.unknownConfirmationOrderIdsExcluded, ['DEMAND:SO-2:1']);

  // M07: preserves INCOMPLETE + grossProfitMinor=null, while exposing provisional GP excluding unstated landed costs
  const gp = stepOf(rec, 'gross-profit');
  assert.equal(gp.status, 'INCOMPLETE');
  assert.equal(gp.output.incrementalGrossProfitMinor, null);
  assert.ok(typeof gp.output.provisionalIncrementalGrossProfitMinor === 'number');
  assert.ok(gp.reasons.some((r) => r.startsWith('PROVISIONAL_GP_AVAILABLE')));

  // M11: missing capacity does NOT block financial collision; reported as UNVERIFIED
  const col = stepOf(rec, 'collision');
  assert.equal(col.status, 'OK');
  assert.equal(col.output.capacityStatus, 'UNVERIFIED');
  assert.equal(col.output.combinedFeasible, false);
  assert.ok(col.reasons.includes('CAPACITY_UNVERIFIED'));
  assert.ok(col.reasons.some((r) => r.startsWith('CAPACITY_UNKNOWN')));

  // M12: repair runs on the financial collision even when capacity is unverified
  const rep = stepOf(rec, 'repair');
  assert.equal(rep.status, 'OK');
  assert.ok(rep.output.rankedFeasible.length > 0);
});
