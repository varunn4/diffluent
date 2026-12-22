// V0.3.1 — acceptance tests for Swetha's answers to clarifications C1–C9 and the configurability
// principle (item 10). Every rule snapshot used here comes from an isolated test registry; no
// production tenant, rule approval or business limit is created.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { BusinessRuleRegistryService } from '../dist/src/governance/business-rule-registry.js';
import { IMPLEMENTED_RULE_VERSIONS } from '../dist/src/engines/registry.js';
import { runTechnicalPlatformVerification } from '../dist/src/governance/technical-validation.js';
import {
  ParameterRegistryService, PARAMETER_CATALOGUE, addDuration, resolveForecastSettings, resolvePlanningHorizonEnd, resolveSafetyStockPolicy, resolveRankingOrder, twinSettingsReader, resolveD05ReceiptConfirmation,
} from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { StoreRevalidationTargets } from '../dist/src/lifecycle/lifecycle-reader.js';
import { IngestionService, getCsvSchemas } from '../dist/src/services/m03-ingestion.js';
import { ForgeConfluenceTransport } from '../dist/src/integrations/forge-atlassian-transport.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { reconcilePurchaseOrders } from '../dist/src/engines/finance/po-reconciliation.js';
import { computeGrossProfit, incrementalGrossProfit } from '../dist/src/engines/finance/m07-gross-profit.js';
import { evaluateForecastModel } from '../dist/src/engines/forecast/m10-forecasting.js';
import { classifyStockOut, stockOutAllowsProceeding } from '../dist/src/engines/operations/m08-stockout.js';
import { generateRepairCandidates } from '../dist/src/engines/repair/m12-repair.js';
import { SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D04_STOCK, SYNTHETIC_CSV_D05_OPEN_PO, SYNTHETIC_CSV_D08_DEMAND_HISTORY, SYNTHETIC_DEMAND_HISTORY_WEEKS } from '../dist/fixtures/day1-inr-paise.js';
import { testRuleSnapshot, testActivationMode } from './helpers/rules.mjs';
import { T, buildGovernance, checker, approver, approver2, maker, maker2, moveTo, ruleOwner, ruleOwner2, setTestAuthority, submitDecision, FEASIBLE_COLLISION_REPORT } from './helpers/governance.mjs';

const L = 10_000_000; // 1 INR lakh in paise
const { snapshot: RULES } = await testRuleSnapshot('t-v031', ['BL01', 'BL02', 'BL03', 'BL06']);
const ingMaker = { tenantId: 't-v031', actorAccountId: 'u-maker', roles: ['MAKER'] };
const ingChecker = { tenantId: 't-v031', actorAccountId: 'u-checker', roles: ['CHECKER'] };

// ------------------------------------------------------------------------------------------
// C9 — business approval, implementation, technical validation and activation are distinct
// ------------------------------------------------------------------------------------------
test('C9: production implementation catalogue declares BL01–BL07; unimplemented versions still cannot be activated', async () => {
  assert.deepEqual(Object.keys(IMPLEMENTED_RULE_VERSIONS), ['BL01', 'BL02', 'BL03', 'BL04', 'BL05', 'BL06', 'BL07']);
  const reg = new BusinessRuleRegistryService(
    new InMemoryTenantStore('r'),
    new InMemoryTenantStore('rh'),
    IMPLEMENTED_RULE_VERSIONS,
    testActivationMode('STANDARD_TWO_PERSON'),
  );
  const owner = { tenantId: 't1', actorAccountId: 'swetha', roles: ['BUSINESS_RULE_OWNER'] };
  const activator = { tenantId: 't1', actorAccountId: 'varunn', roles: ['BUSINESS_RULE_OWNER'] };

  // Unimplemented version must still be blocked
  const badVer = await reg.recordDecision(owner, { ruleId: 'BL01', ruleVersion: 'V99.0', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);
  assert.equal(badVer.ok, true);
  const viewBad = (await reg.getStatus(owner)).data.find((r) => r.ruleId === 'BL01');
  assert.equal(viewBad.stage, 'BUSINESS_APPROVED');
  assert.equal(viewBad.implemented, false);
  assert.equal(viewBad.effective, false);
  const actBad = await reg.activate(activator, { ruleId: 'BL01', ruleVersion: 'V99.0', evidenceRef: 'TEST' }, 1);
  assert.equal(actBad.code, 'PENDING_BUSINESS_RULE');

  // Implemented version ("1" or "V0.3.1") progresses to ACTIVE after independent activation
  const goodVer = await reg.recordDecision(owner, { ruleId: 'BL01', ruleVersion: '1', decision: 'APPROVED', evidenceRef: 'TEST' }, 1);
  assert.equal(goodVer.ok, true);
  const viewGood = (await reg.getStatus(owner)).data.find((r) => r.ruleId === 'BL01');
  assert.equal(viewGood.implemented, true);
  const actGood = await reg.activate(activator, { ruleId: 'BL01', ruleVersion: '1', evidenceRef: 'TEST' }, 2);
  assert.equal(actGood.ok, true);
  assert.equal((await reg.loadSnapshot('t1')).has('BL01'), true);
});

test('Consolidated onboarding: batchApprove, batchRecordTechnicalAcceptance and activateAllEligible preserve existing approvals and governance', async () => {
  const reg = new BusinessRuleRegistryService(
    new InMemoryTenantStore('r'),
    new InMemoryTenantStore('rh'),
    IMPLEMENTED_RULE_VERSIONS,
    testActivationMode('STANDARD_TWO_PERSON'),
  );
  const swetha = { tenantId: 't1', actorAccountId: 'swetha', roles: ['BUSINESS_RULE_OWNER'] };
  const varunn = { tenantId: 't1', actorAccountId: 'varunn', roles: ['TECHNICAL_OWNER', 'BUSINESS_RULE_OWNER'] };

  // Pre-existing BL01 v1 approval (like Swetha's live state) must be preserved and skipped by batchApprove
  assert.equal((await reg.recordDecision(swetha, { ruleId: 'BL01', ruleVersion: '1', decision: 'APPROVED', evidenceRef: 'PRIOR-BL01' }, 0)).ok, true);

  const batchApp = await reg.batchApprove(swetha, {
    ruleIds: ['BL01', 'BL02', 'BL03', 'BL04', 'BL05', 'BL06', 'BL07'],
    ruleVersion: '1',
    evidenceRef: 'BATCH-EV-1',
  });
  assert.equal(batchApp.ok, true);
  assert.equal(batchApp.data.skippedCount, 1); // BL01 skipped
  assert.equal(batchApp.data.succeededCount, 6); // BL02..BL07 approved

  // Same actor cannot record technical acceptance
  const selfTech = await reg.batchRecordTechnicalAcceptance(
    { tenantId: 't1', actorAccountId: 'swetha', roles: ['TECHNICAL_OWNER'] },
    { verificationRef: 'SELF-TRY' },
  );
  assert.equal(selfTech.ok, true);
  assert.equal(selfTech.data.blockedCount, 3); // BL04, BL05, BL07 blocked

  // Varunn records technical acceptance for BL04, BL05, BL07 automatically using stored versions
  const tech = await reg.batchRecordTechnicalAcceptance(varunn, { verificationRef: 'TECH-VER-1' });
  assert.equal(tech.ok, true);
  assert.equal(tech.data.succeededCount, 3);

  // Varunn activates all 7 rules in dependency order; existing PRIOR-BL01 evidence is reused automatically
  const act = await reg.activateAllEligible(varunn);
  assert.equal(act.ok, true);
  assert.equal(act.data.succeededCount, 7);
  assert.equal(act.data.blockedCount, 0);

  const snap = await reg.loadSnapshot('t1');
  for (const id of ['BL01', 'BL02', 'BL03', 'BL04', 'BL05', 'BL06', 'BL07']) {
    assert.equal(snap.has(id), true, `${id} should be active`);
  }
  // Re-running activateAllEligible skips all 7 cleanly
  const act2 = await reg.activateAllEligible(varunn);
  assert.equal(act2.data.skippedCount, 7);
  assert.equal(act2.data.succeededCount, 0);
});

test('Controlled technical verification (BL04, BL05, BL07): requires TECHNICAL_OWNER and reports honest probe outcomes', async () => {
  const probeStore = new InMemoryTenantStore('probe');
  const deps = {
    probeStore,
    reservationStore: { readEpoch: async () => 1 },
    policyEpochCurrent: async () => 2,
    rovoPing: async () => ({ ok: true }),
    jiraRequest: async () => ({ status: 200, body: '{}' }),
    confluenceRequest: async () => ({ status: 200, body: '{}' }),
  };

  // Non-TECHNICAL_OWNER fails closed
  const denied = await runTechnicalPlatformVerification({ tenantId: 't1', actorAccountId: 'swetha', roles: ['BUSINESS_RULE_OWNER'] }, deps);
  assert.equal(denied.code, 'FORBIDDEN');

  // TECHNICAL_OWNER passes all 3 probes when Jira/Confluence/Rovo/storage succeed
  const okRes = await runTechnicalPlatformVerification({ tenantId: 't1', actorAccountId: 'varunn', roles: ['TECHNICAL_OWNER'] }, deps);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.allPassed, true);
  assert.ok(okRes.data.combinedVerificationRef.startsWith('TECH-LIVE-'));

  // Missing Confluence installation fails BL07 honestly without faking pass
  const noConf = await runTechnicalPlatformVerification(
    { tenantId: 't1', actorAccountId: 'varunn', roles: ['TECHNICAL_OWNER'] },
    { ...deps, confluenceRequest: async () => ({ status: 403, body: 'Forbidden' }) },
  );
  assert.equal(noConf.ok, true);
  assert.equal(noConf.data.allPassed, false);
  assert.equal(noConf.data.combinedVerificationRef, undefined);
  assert.equal(noConf.data.probes.find((p) => p.ruleId === 'BL07').passed, false);
});

test('Amendment v0.3 P0: batchPropose/batchApprove parameters and batchStage/batchPublish CSVs preserve governance', async () => {
  const reg = new ParameterRegistryService(
    new InMemoryTenantStore('p'),
    new InMemoryTenantStore('pe'),
    { listUnexecutedDecisions: async () => [] },
    { appendEvent: async () => ({ ok: true }) },
    new InMemoryTenantStore('ep'),
  );
  const o1 = { tenantId: 't-p0', actorAccountId: 'swetha', roles: ['BUSINESS_RULE_OWNER'] };
  const o2 = { tenantId: 't-p0', actorAccountId: 'varunn', roles: ['BUSINESS_RULE_OWNER'] };

  const prop = await reg.batchPropose(o1, [
    { key: 'cash.minimumBuffer', value: { kind: 'MONEY', amountMinor: '150000000', currency: 'INR' }, reason: 'Demo', evidenceRef: 'EV-1' },
    { key: 'stock.safetyStockPolicy', value: { kind: 'ENUM', value: 'SOFT' }, reason: 'Demo', evidenceRef: 'EV-1' },
    { key: 'unknown.key', value: { kind: 'ENUM', value: 'X' }, reason: 'Bad', evidenceRef: 'EV-1' },
  ]);
  assert.equal(prop.ok, true);
  assert.equal(prop.data.succeededCount, 2);
  assert.equal(prop.data.failedCount, 1);

  // Same actor cannot approve their own proposals
  const selfApp = await reg.batchApprove(o1);
  assert.equal(selfApp.data.failedCount, 2);

  // Second owner approves all pending together
  const app = await reg.batchApprove(o2);
  assert.equal(app.ok, true);
  assert.equal(app.data.succeededCount, 2);
  assert.equal(app.data.failedCount, 0);

  // CSV schemas + batch stage + batch publish
  const schemas = getCsvSchemas();
  assert.equal(schemas.length, 10);
  const ing = new IngestionService(new InMemoryTenantStore('b'), new InMemoryTenantStore('bi'), new InMemoryTenantStore('bh'));
  const maker = { tenantId: 't-p0', actorAccountId: 'm1', roles: ['MAKER'] };
  const checker = { tenantId: 't-p0', actorAccountId: 'c1', roles: ['CHECKER'] };
  const staged = await ing.batchStageCsvUploads(maker, {
    items: [
      { reportType: 'D01_CASH', asOf: '2026-12-14', csvContent: 'accountId,asOf,currency,balanceMinor,restrictedMinor\nB1,2026-12-14,INR,100000,0\n' },
      { reportType: 'D09_FX_RATES', asOf: '2026-12-14', csvContent: 'baseCurrency,quoteCurrency,rate,rateDate,rateType,source\nUSD,INR,84.50,2026-12-14,MARKET,RBI\n' },
    ],
  });
  assert.equal(staged.ok, true);
  assert.equal(staged.data.succeededCount, 2);
  assert.equal((await ing.batchPublishBatches(checker)).data.succeededCount, 2);
});

test('Confluence publishing: ForgeConfluenceTransport.publishPage posts storage page and validates spaceId', async () => {
  let seenPath = '';
  let seenBody = '';
  const tr = new ForgeConfluenceTransport(async (path, init) => {
    seenPath = path;
    seenBody = init?.body ?? '';
    return {
      ok: true,
      status: 201,
      headers: { get: () => null },
      json: async () => ({ id: '9988', title: 'Decision Report', _links: { webui: '/spaces/FIN/pages/9988' } }),
      text: async () => '',
    };
  });
  const res = await tr.publishPage('12345', 'Decision Report', '<p>Summary</p>');
  assert.equal(seenPath, '/wiki/api/v2/pages');
  assert.ok(seenBody.includes('"spaceId":"12345"'));
  assert.equal(res.id, '9988');
  await assert.rejects(() => tr.publishPage('bad-space', 'T', '<p>x</p>'), /Invalid Confluence spaceId/);
});

test('C9: stages BUSINESS_APPROVED → IMPLEMENTED → TECHNICALLY_VALIDATED → ACTIVE; BL05 needs technical validation', async () => {
  const catalogue = Object.fromEntries(['BL01', 'BL02', 'BL03', 'BL04', 'BL05'].map((r) => [r, ['V0.3.1']]));
  const reg = new BusinessRuleRegistryService(new InMemoryTenantStore('r'), new InMemoryTenantStore('rh'), catalogue, testActivationMode('ENHANCED_THREE_PERSON'));
  const owner = { tenantId: 't1', actorAccountId: 'swetha', roles: ['BUSINESS_RULE_OWNER'] };
  const tech = { tenantId: 't1', actorAccountId: 'varunn', roles: ['TECHNICAL_OWNER'] };
  const activator = { tenantId: 't1', actorAccountId: 'activator', roles: ['BUSINESS_RULE_OWNER'] };
  const stage = async (id) => (await reg.getStatus(owner)).data.find((r) => r.ruleId === id);
  for (const ruleId of ['BL01', 'BL02', 'BL03', 'BL04', 'BL05']) {
    const r = await reg.recordDecision(owner, { ruleId, ruleVersion: 'V0.3.1', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);
    assert.equal(r.ok, true, `${ruleId}: ${JSON.stringify(r)}`); // business approval needs deps approved, not active
  }
  assert.equal((await stage('BL01')).stage, 'IMPLEMENTED');
  const bl05 = await stage('BL05');
  assert.equal(bl05.stage, 'IMPLEMENTED');
  assert.equal(bl05.technicalValidationRequired, true);
  assert.equal(bl05.technicalValidated, false);
  // activation is refused before technical validation, by a non-owner, and before dependencies are active
  assert.equal((await reg.activate(owner, { ruleId: 'BL05', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 1)).code, 'PENDING_BUSINESS_RULE');
  assert.equal((await reg.recordTechnicalAcceptance(tech, { ruleId: 'BL05', ruleVersion: 'V0.3.1', verificationRef: 'INTEGRATION-RUN' }, 1)).ok, true);
  assert.equal((await stage('BL05')).stage, 'TECHNICALLY_VALIDATED');
  assert.equal((await reg.activate(activator, { ruleId: 'BL05', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 2)).code, 'CONFLICT');
  assert.equal((await reg.activate(tech, { ruleId: 'BL01', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 1)).code, 'FORBIDDEN');
  assert.equal((await reg.activate(owner, { ruleId: 'BL01', ruleVersion: 'V0.2', evidenceRef: 'E' }, 1)).code, 'STALE_VERSION');
  assert.equal((await reg.activate(owner, { ruleId: 'BL01', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 1)).code, 'FORBIDDEN'); // approver cannot activate
  const act = await reg.activate(activator, { ruleId: 'BL01', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 1);
  assert.equal(act.ok, true);
  assert.equal((await stage('BL01')).stage, 'ACTIVE');
  assert.equal((await reg.loadSnapshot('t1')).has('BL01'), true);
  assert.equal((await reg.activate(activator, { ruleId: 'BL01', ruleVersion: 'V0.3.1', evidenceRef: 'E' }, 2)).code, 'CONFLICT');
  // a new business decision (new version, not implemented) clears activation
  assert.equal((await reg.recordDecision(owner, { ruleId: 'BL01', ruleVersion: 'V0.3.2', decision: 'APPROVED', evidenceRef: 'TEST' }, 2)).ok, true);
  assert.equal((await stage('BL01')).stage, 'BUSINESS_APPROVED');
  assert.equal((await reg.loadSnapshot('t1')).has('BL01'), false);
  // the history keeps every step
  assert.equal((await reg.getHistory(owner, 'BL01')).data.length, 3);
});

// ------------------------------------------------------------------------------------------
// Item 10 — configurable parameters (dynamic, not hardcoded)
// ------------------------------------------------------------------------------------------
async function parameterHarness() {
  const g = await buildGovernance();
  const passportStore = new InMemoryTenantStore('passport');
  const reg = new ParameterRegistryService(
    new InMemoryTenantStore('params'),
    new InMemoryTenantStore('params-h'),
    new StoreRevalidationTargets(g.lifecycleStore, g.decisionReader),
    new DecisionPassportService(passportStore),
    g.policyEpochStore,
  );
  return { g, reg, passportStore };
}

test('Item 10: approved values are defaults; parameters without an approved value are NOT_CONFIGURED', async () => {
  const { reg } = await parameterHarness();
  const cash = await reg.resolve(T, 'cash.horizon');
  assert.deepEqual(cash.parameter.value, { kind: 'DURATION', duration: { amount: 90, unit: 'DAYS' } });
  assert.equal(cash.parameter.source, 'APPROVED_DEFAULT');
  for (const key of ['stock.planningHorizon', 'reservation.validity', 'data.freshnessThreshold', 'stock.safetyStockPolicy', 'demand.d06ConfirmationMapping']) {
    const r = await reg.resolve(T, key);
    assert.equal(r.configured, false, key);
  }
  assert.equal((await reg.resolve(T, 'forecast.trainingWindow')).whenUnset, 'ALL_ELIGIBLE_HISTORY');
  assert.deepEqual((await resolveForecastSettings(reg, T)).settings, { minimumHistoryWeeks: 26, testWeeks: 6 });
  assert.equal((await resolveSafetyStockPolicy(reg, T)).mode, undefined); // DEC-007: no universal default
  assert.deepEqual((await resolveRankingOrder(reg, T)).order, ['DEMAND_FULFILMENT', 'ECONOMIC_BENEFIT', 'FINANCIAL_RESILIENCE', 'MINIMUM_DISRUPTION']);
  assert.equal((await resolvePlanningHorizonEnd(reg, T, '2026-12-14')).horizonEnd, undefined);
  // every catalogue entry names where its default comes from
  assert.ok(PARAMETER_CATALOGUE.every((d) => d.defaultSource.length > 0));
});

test('Item 10: changes need a BUSINESS_RULE_OWNER, independent approval, and respect methodological minimums', async () => {
  const { g, reg, passportStore } = await parameterHarness();
  const v = await submitDecision(g, 'D-OPEN'); // an unexecuted decision that must be revalidated
  const horizon = { kind: 'DURATION', duration: { amount: 3, unit: 'WEEKS' } };
  const propose = (actor, input, ev = 0) => reg.proposeChange(actor, { reason: 'Demo planning horizon', evidenceRef: 'EV-1', ...input }, ev);

  assert.equal((await propose(maker, { key: 'stock.planningHorizon', value: horizon })).code, 'FORBIDDEN');
  assert.equal((await propose(ruleOwner, { key: 'forecast.minimumHistory', value: { kind: 'DURATION', duration: { amount: 20, unit: 'WEEKS' } } })).code, 'VALIDATION_ERROR');
  assert.equal((await propose(ruleOwner, { key: 'forecast.testWindow', value: { kind: 'DURATION', duration: { amount: 2, unit: 'MONTHS' } } })).code, 'VALIDATION_ERROR');
  assert.equal((await propose(ruleOwner, { key: 'repair.rankingOrder', value: { kind: 'ORDERED_LIST', values: ['DEMAND_FULFILMENT'] } })).code, 'VALIDATION_ERROR');
  assert.equal((await propose(ruleOwner, { key: 'no.such.parameter', value: horizon })).code, 'VALIDATION_ERROR');

  const p = await propose(ruleOwner, { key: 'stock.planningHorizon', value: horizon });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal((await reg.resolve(T, 'stock.planningHorizon')).configured, false); // a proposal is not policy
  assert.equal((await propose(ruleOwner2, { key: 'stock.planningHorizon', value: horizon }, 1)).code, 'CONFLICT');
  assert.equal((await reg.approveChange(ruleOwner, { key: 'stock.planningHorizon' }, 1)).code, 'FORBIDDEN'); // proposer cannot approve

  const a = await reg.approveChange(ruleOwner2, { key: 'stock.planningHorizon' }, 1);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.data.setting.policyVersion, 1);
  assert.deepEqual(a.data.revalidationRequired, [{ decisionId: 'D-OPEN', decisionVersion: v }]);
  assert.deepEqual(a.data.passportFailures, []);
  const passport = await passportStore.listByTenant(T);
  assert.equal(passport.length, 1);
  assert.equal(passport[0].eventType, 'POLICY_PARAMETER_CHANGED_REVALIDATION_REQUIRED');
  assert.equal(passport[0].decisionId, 'D-OPEN');

  const r = await reg.resolve(T, 'stock.planningHorizon');
  assert.equal(r.parameter.source, 'SETTING');
  assert.equal((await resolvePlanningHorizonEnd(reg, T, '2026-12-14')).horizonEnd, '2027-01-04');
  const hist = await reg.getHistory(checker, 'stock.planningHorizon');
  assert.deepEqual(hist.data.map((e) => e.action), ['PROPOSED', 'APPROVED']);
});

test('Item 10: scoped settings (organisation, location, SKU) resolve most-specific first; scenario overrides never become policy', async () => {
  const { reg } = await parameterHarness();
  const set = async (scope, mode) => {
    const p = await reg.proposeChange(ruleOwner, { key: 'stock.safetyStockPolicy', scope, value: { kind: 'ENUM', value: mode }, reason: 'r', evidenceRef: 'e' }, 0);
    assert.equal(p.ok, true, JSON.stringify(p));
    assert.equal((await reg.approveChange(ruleOwner2, { key: 'stock.safetyStockPolicy', scope }, 1)).ok, true);
  };
  await set({ locationId: 'WH1' }, 'HARD');
  await set({ locationId: 'WH1', sku: 'RM-002' }, 'SOFT');
  assert.equal((await resolveSafetyStockPolicy(reg, T, { locationId: 'WH1', sku: 'RM-001' })).mode, 'HARD');
  assert.equal((await resolveSafetyStockPolicy(reg, T, { locationId: 'WH1', sku: 'RM-002' })).mode, 'SOFT');
  // DEC-007 (decision 6): no universal default; an unconfigured scope is reported, never read as SOFT
  const unset = await resolveSafetyStockPolicy(reg, T, { locationId: 'WH2' });
  assert.equal(unset.mode, undefined);
  assert.deepEqual(unset.used, []);
  assert.equal((await reg.proposeChange(ruleOwner, { key: 'repair.rankingOrder', scope: { locationId: 'WH1' }, value: { kind: 'ORDERED_LIST', values: ['DEMAND_FULFILMENT', 'ECONOMIC_BENEFIT', 'FINANCIAL_RESILIENCE', 'MINIMUM_DISRUPTION'] }, reason: 'r', evidenceRef: 'e' }, 0)).code, 'VALIDATION_ERROR');

  // a scenario assumption (M06 override) applies to one analysis only
  const overrides = [{ variable: 'param:stock.planningHorizon', value: '2 MONTHS', reason: 'stress' }];
  const scen = await reg.resolveForScenario(T, 'stock.planningHorizon', undefined, overrides);
  assert.equal(scen.parameter.source, 'SCENARIO_ASSUMPTION');
  assert.equal(scen.parameter.scenarioOnly, true);
  assert.equal((await resolvePlanningHorizonEnd(reg, T, '2026-12-31', undefined, overrides)).horizonEnd, '2027-02-28');
  assert.equal((await reg.resolve(T, 'stock.planningHorizon')).configured, false);
  await assert.rejects(() => reg.resolveForScenario(T, 'forecast.minimumHistory', undefined, [{ variable: 'param:forecast.minimumHistory', value: '10 WEEKS' }]), /minimum/);
  assert.equal(addDuration('2026-01-31', { amount: 1, unit: 'MONTHS' }), '2026-02-28');
});

// ------------------------------------------------------------------------------------------
// C1 / Q5 — D03 amounts and PO reconciliation
// ------------------------------------------------------------------------------------------
test('C1: the V0.3 acceptance table (PO, invoiced, paid → uninvoiced, payable, claim, exception)', () => {
  const rows = [
    [10, 0, 0, 10, 0, 10, 0],
    [10, 4, 0, 6, 4, 10, 0],
    [10, 7, 3, 3, 4, 7, 0],
    [10, 10, 4, 0, 6, 6, 0],
    [10, 12, 0, 0, 12, 12, 2],
    [10, 10, 10, 0, 0, 0, 0],
  ];
  rows.forEach(([po, inv, paid, uninv, payable, claim, over], i) => {
    const invoices = inv === 0 ? [] : [{ invoiceId: `INV-${i}`, poId: `PO-${i}`, supplierId: 'S', invoiceAmountMinor: inv * L, paidMinor: paid * L, outstandingMinor: (inv - paid) * L, currency: 'INR', sourceRef: 't' }];
    const r = reconcilePurchaseOrders([{ poId: `PO-${i}`, amountMinor: po * L, valueConfirmed: true, currency: 'INR', sourceRefs: ['t'] }], invoices);
    const line = r.lines[0];
    assert.deepEqual([line.uninvoicedMinor, line.payableMinor, line.claimMinor, line.overInvoicedMinor], [uninv * L, payable * L, claim * L, over * L], `row ${i + 1}`);
    assert.equal(r.exceptions.some((e) => e.kind === 'OVER_INVOICED'), over > 0, `row ${i + 1}`);
  });
});

test('C1: partial invoices aggregate per PO; duplicates, unmatched payables, mismatches and unknown PO currency are flagged', () => {
  const inv = (invoiceId, poId, amount, paid, extra = {}) => ({ invoiceId, poId, supplierId: 'S', invoiceAmountMinor: amount, paidMinor: paid, outstandingMinor: amount - paid, currency: 'INR', sourceRef: 't', ...extra });
  const r = reconcilePurchaseOrders(
    [{ poId: 'PO-1', amountMinor: 10 * L, valueConfirmed: true, sourceRefs: ['d05'] }], // states no currency
    [inv('I1', 'PO-1', 4 * L, 4 * L), inv('I2', 'PO-1', 3 * L, 0), inv('I2', 'PO-1', 3 * L, 0), inv('I3', undefined, 2 * L, 0), inv('I4', 'PO-9', 1 * L, 0), inv('I5', 'PO-1', 1 * L, 0, { outstandingMinor: 5 })],
  );
  const line = r.lines[0];
  assert.deepEqual(line.invoiceIds, ['I1', 'I2', 'I5']); // identical duplicate I2 counted once
  assert.equal(line.invoicedMinor, 8 * L);
  assert.equal(line.uninvoicedMinor, 2 * L);
  assert.equal(line.payableMinor, 4 * L);
  assert.equal(line.claimMinor, 6 * L);
  assert.equal(line.currency, 'INR');
  assert.equal(line.currencyVerified, false);
  assert.deepEqual(r.unmatched.map((u) => u.invoiceId), ['I3', 'I4']);
  const kinds = r.exceptions.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ['CURRENCY_UNVERIFIED', 'INVOICE_BALANCE_MISMATCH', 'UNMATCHED_PAYABLE', 'UNMATCHED_PAYABLE']);
  const conflict = reconcilePurchaseOrders([], [inv('X', undefined, 5, 0), inv('X', undefined, 9, 0)]);
  assert.equal(conflict.exceptions[0].kind, 'DUPLICATE_INVOICE_CONFLICT');
  assert.equal(conflict.unmatched[0].payableMinor, 9); // conservative
});

test('C1/C2: D03 needs invoice and paid amounts; D08 history validates weeks; the snapshot reconciles every invoice', async () => {
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('snaps'), ing);
  const stage = (batchId, reportType, csvContent) => ing.stageCsvUpload(ingMaker, { batchId, reportType, asOf: '2026-12-14', csvContent });

  const oldD03 = 'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId\nI1,S,2026-12-14,5,2026-12-15,2026-12-15,INR,';
  assert.equal((await stage('old', 'D03_PAYABLES', oldD03)).code, 'VALIDATION_ERROR');

  const head = 'invoiceId,supplierId,asOf,outstandingMinor,dueDate,expectedDate,currency,poId,invoiceAmountMinor,paidMinor,lineId';
  const dup = await stage('dup', 'D03_PAYABLES', `${head}\nI1,S,2026-12-14,10,2026-12-15,2026-12-15,INR,PO-1,10,0,\nI1,S,2026-12-14,10,2026-12-15,2026-12-15,INR,PO-1,10,0,`);
  assert.equal(dup.code, 'VALIDATION_ERROR'); // duplicate invoice ID in one file is quarantined

  const d03 = [head, `I1,S,2026-12-14,${4 * L},2026-12-15,2026-12-15,INR,PO-1,${4 * L},0,`, `I2,S,2026-12-14,${4 * L},2026-12-20,2026-12-20,INR,PO-1,${7 * L},${3 * L},L1`].join('\n');
  const d05 = `poId,lineId,supplierId,sku,locationId,pendingQty,unit,unitPriceMinor,receiptDate,paymentDate,outstandingMinor,currency\nPO-1,1,S,RM-001,WH1,100,EA,100000,2026-12-20,2026-12-20,${20 * L},INR`;
  for (const [id, type, csv] of [['b3', 'D03_PAYABLES', d03], ['b5', 'D05_OPEN_PO', d05], ['b8', 'D08_DEMAND_HISTORY', SYNTHETIC_CSV_D08_DEMAND_HISTORY]]) {
    const st = await stage(id, type, csv);
    assert.equal(st.ok, true, `${id}: ${JSON.stringify(st.issues)}`);
    assert.equal((await ing.publishBatch(ingChecker, id, 1)).ok, true);
  }
  const hist = await ing.listPublishedBatches(ingChecker);
  assert.equal(hist.data.find((b) => b.id === 'b8').validRows.length, SYNTHETIC_DEMAND_HISTORY_WEEKS);

  const bad = 'sku,locationId,weekStart,qty,unit,source\nRM-001,WH1,2026-12-08,10,EA,SYNTHETIC\nRM-001,WH1,2026-12-14,10,EA,GUESS';
  const badRes = await stage('bad8', 'D08_DEMAND_HISTORY', bad);
  assert.deepEqual(badRes.issues.map((i) => i.field), ['row:2.weekStart', 'row:3.source']);

  const snap = await twin.publishSnapshot(ingChecker, { snapshotId: 's1', asOf: '2026-12-14' });
  assert.equal(snap.ok, true, JSON.stringify(snap));
  assert.equal(snap.data.positions.filter((p) => p.kind === 'PAYABLE').length, 2); // both invoices kept (no PO-level dedupe)
  const line = snap.data.poReconciliation.lines[0];
  // DEC-007 (decision 4): D05 outstandingMinor is not assumed to be the PO value
  assert.deepEqual([line.invoicedMinor, line.paidMinor, line.uninvoicedMinor, line.payableMinor, line.claimMinor], [11 * L, 3 * L, null, 8 * L, null]);
  assert.equal(line.valueConfirmed, false);
  assert.equal(line.poAmountMinor, null);
  assert.equal(line.sourceAmountMinor, 20 * L);
  assert.ok(snap.data.poReconciliation.exceptions.some((e) => e.kind === 'PO_VALUE_UNCONFIRMED' && e.poId === 'PO-1'));
  assert.equal(snap.data.positions.some((p) => p.resourceKey.startsWith('HIST')), false);
});

// ------------------------------------------------------------------------------------------
// C7 / Q4 — gross profit
// ------------------------------------------------------------------------------------------
const receipt = (txnId, date, qty, purchaseCostMinor, comps = {}) => ({
  kind: 'RECEIPT', txnId, date, qty, purchaseCostMinor,
  freight: { status: 'CONFIRMED_ZERO' }, purchaseDiscount: { status: 'CONFIRMED_ZERO' }, nonRecoverableTax: { status: 'CONFIRMED_ZERO' }, ...comps,
});
const sale = (txnId, date, qty, netUnitPriceMinor, returns = { status: 'CONFIRMED_ZERO' }) => ({ kind: 'SALE', txnId, date, qty, netUnitPriceMinor, returns });

test('C7: V0.3 acceptance — buy 1,000 at ₹100 + ₹5 freight, sell 600 at ₹150 net of GST', () => {
  const r = computeGrossProfit({
    openingInventory: { qty: 0, costMinor: 0 },
    transactions: [receipt('R1', '2026-12-01', 1000, 10_000_000, { freight: { status: 'KNOWN', amountMinor: 500_000 } }), sale('S1', '2026-12-10', 600, 15_000)],
    approvedRules: RULES,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.revenueMinor, 9_000_000); // ₹90,000
  assert.equal(r.data.cogsMinor, 6_300_000); // ₹63,000
  assert.equal(r.data.grossProfitMinor, 2_700_000); // ₹27,000
  assert.equal(r.data.grossMarginBp, 3000); // 30%
  assert.equal(r.data.closingInventoryCostMinor, 4_200_000); // ₹42,000 stays inventory
  assert.equal(r.data.closingInventoryQty, 400);
});

test('C7: weighted average covers existing + new inventory in transaction order', () => {
  const both = computeGrossProfit({ openingInventory: { qty: 100, costMinor: 900_000 }, transactions: [receipt('R1', '2026-12-02', 100, 1_100_000), sale('S1', '2026-12-03', 150, 20_000)], approvedRules: RULES });
  assert.equal(both.data.cogsMinor, 1_500_000);
  assert.equal(both.data.closingInventoryCostMinor, 500_000);
  // timing: a sale before the receipt is costed at the opening average only
  const timed = computeGrossProfit({
    openingInventory: { qty: 100, costMinor: 900_000 },
    transactions: [sale('S0', '2026-12-01', 50, 20_000), receipt('R1', '2026-12-02', 100, 1_100_000), sale('S1', '2026-12-03', 50, 20_000)],
    approvedRules: RULES,
  });
  assert.equal(timed.data.cogsMinor, 450_000 + 516_667);
  assert.equal(computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: [receipt('R', '2026-12-02', 1, 1), sale('S', '2026-12-01', 1, 1)], approvedRules: RULES }).code, 'VALIDATION_ERROR');
});

test('C7: missing components are never zero; confirmed zeros and disclosed assumptions are allowed', () => {
  const unknown = computeGrossProfit({
    openingInventory: { qty: 0, costMinor: 0 },
    transactions: [receipt('R1', '2026-12-01', 10, 1000, { freight: { status: 'UNKNOWN' } }), sale('S1', '2026-12-02', 5, 300)],
    approvedRules: RULES,
  });
  assert.equal(unknown.data.available, false);
  assert.deepEqual(unknown.data.missing, ['R1.freight']);
  assert.equal(unknown.data.grossProfitMinor, null);
  const noPrice = computeGrossProfit({ openingInventory: { qty: 10, costMinor: 1000 }, transactions: [sale('S1', '2026-12-02', 5, undefined)], approvedRules: RULES });
  assert.deepEqual(noPrice.data.missing, ['S1.netUnitPrice']);
  assert.equal(computeGrossProfit({ transactions: [], approvedRules: RULES }).data.missing[0], 'openingInventory');

  const assumed = computeGrossProfit({
    openingInventory: { qty: 0, costMinor: 0 },
    transactions: [receipt('R1', '2026-12-01', 10, 1000, { freight: { status: 'ASSUMED', amountMinor: 0, note: 'Demo: freight assumed nil' } }), sale('S1', '2026-12-02', 5, 300)],
    approvedRules: RULES,
  });
  assert.equal(assumed.data.available, true);
  assert.deepEqual(assumed.data.assumptions, [{ txnId: 'R1', component: 'freight', amountMinor: 0, note: 'Demo: freight assumed nil' }]);
  assert.ok(assumed.data.confirmedZeros.includes('R1.purchaseDiscount'));
  assert.equal(incrementalGrossProfit(assumed.data, unknown.data), null);
  assert.equal(incrementalGrossProfit(assumed.data, assumed.data), 0);
  const zeroRevenue = computeGrossProfit({ openingInventory: { qty: 1, costMinor: 5 }, transactions: [sale('S1', '2026-12-02', 1, 0)], approvedRules: RULES });
  assert.equal(zeroRevenue.data.grossMarginBp, null);
  assert.equal(computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: [] }).code, 'PENDING_BUSINESS_RULE');
});

// ------------------------------------------------------------------------------------------
// C2 / C3 / Q6 — forecasting
// ------------------------------------------------------------------------------------------
const fixtureHistory = SYNTHETIC_CSV_D08_DEMAND_HISTORY.split('\n').slice(1).map((line) => {
  const [, , weekStart, qty, , source] = line.split(',');
  return { weekStart, qty: Number(qty), source };
});
const SETTINGS = { minimumHistoryWeeks: 26, testWeeks: 6 };

test('C3: most recent 6 weeks test, all earlier history trains; naive, linear and decision tree; confidence unavailable', () => {
  const r = evaluateForecastModel({ observations: fixtureHistory, settings: SETTINGS, approvedRules: RULES });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.usableObservations, 30);
  assert.equal(r.data.testCount, 6);
  assert.equal(r.data.trainCount, 24);
  assert.equal(r.data.testWindow.to, '2026-12-07');
  assert.deepEqual(r.data.models.map((m) => m.model), ['NAIVE', 'LINEAR', 'DECISION_TREE']);
  for (const m of r.data.models) {
    assert.equal(m.predictions.length, 6);
    assert.ok(m.metrics.wape !== null && m.metrics.mae >= 0 && m.metrics.rmse >= m.metrics.mae);
  }
  assert.equal(r.data.selectionMetric, 'WAPE');
  assert.equal(r.data.containsSyntheticHistory, true);
  assert.equal(r.data.decisionConfidence, 'UNAVAILABLE');
  assert.equal(r.data.confidenceIntervalAvailable, false);
  // a configured training window is honoured
  assert.equal(evaluateForecastModel({ observations: fixtureHistory, settings: { ...SETTINGS, trainingWeeks: 20 }, approvedRules: RULES }).data.trainCount, 20);
});

test('C3: the 26-week floor and the safeguards cannot be lowered; insufficient history gives no forecast', () => {
  assert.equal(evaluateForecastModel({ observations: fixtureHistory.slice(0, 25), settings: SETTINGS, approvedRules: RULES }).code, 'INCOMPLETE');
  assert.equal(evaluateForecastModel({ observations: fixtureHistory, settings: { ...SETTINGS, minimumHistoryWeeks: 12 }, approvedRules: RULES }).code, 'VALIDATION_ERROR');
  assert.equal(evaluateForecastModel({ observations: fixtureHistory, settings: { ...SETTINGS, testWeeks: 3 }, approvedRules: RULES }).code, 'VALIDATION_ERROR');
  assert.equal(evaluateForecastModel({ observations: fixtureHistory, settings: { ...SETTINGS, trainingWeeks: 10 }, approvedRules: RULES }).code, 'VALIDATION_ERROR');
  assert.equal(evaluateForecastModel({ observations: fixtureHistory, settings: SETTINGS }).code, 'PENDING_BUSINESS_RULE');
});

test('C2: verified outcomes supersede uploads; duplicates and non-Monday weeks are rejected; gaps are not zero', () => {
  const withVerified = [...fixtureHistory, { weekStart: '2026-12-07', qty: 99, source: 'VERIFIED_OUTCOME', ref: 'out-1' }];
  const r = evaluateForecastModel({ observations: withVerified, settings: SETTINGS, approvedRules: RULES });
  assert.deepEqual(r.data.supersededWeeks, ['2026-12-07']);
  assert.equal(evaluateForecastModel({ observations: [...fixtureHistory, fixtureHistory[0]], settings: SETTINGS, approvedRules: RULES }).code, 'VALIDATION_ERROR');
  assert.equal(evaluateForecastModel({ observations: [...fixtureHistory.slice(1), { ...fixtureHistory[0], weekStart: '2026-05-19' }], settings: SETTINGS, approvedRules: RULES }).code, 'VALIDATION_ERROR');
  const gappy = fixtureHistory.filter((_, i) => i !== 5 && i !== 9);
  const g = evaluateForecastModel({ observations: gappy, settings: SETTINGS, approvedRules: RULES });
  assert.equal(g.data.usableObservations, 28);
  assert.equal(g.data.missingWeeks, 2);
});

test('C3: model selection is out of sample, ties go to the simpler model, and WAPE is unavailable on zero demand', () => {
  const week = (i) => new Date(Date.UTC(2026, 4, 18) + i * 7 * 86_400_000).toISOString().slice(0, 10);
  const step = Array.from({ length: 30 }, (_, i) => ({ weekStart: week(i), qty: i < 12 ? 50 : 80, source: 'UPLOAD' }));
  const s = evaluateForecastModel({ observations: step, settings: SETTINGS, approvedRules: RULES });
  assert.equal(s.data.models.find((m) => m.model === 'DECISION_TREE').metrics.mae, 0);
  assert.equal(s.data.selectedModel, 'NAIVE');
  assert.equal(s.data.beatsNaive, false);
  const zeros = Array.from({ length: 30 }, (_, i) => ({ weekStart: week(i), qty: i < 24 ? 10 : 0, source: 'UPLOAD' }));
  const z = evaluateForecastModel({ observations: zeros, settings: SETTINGS, approvedRules: RULES });
  assert.equal(z.data.selectionMetric, 'MAE');
  assert.ok(z.data.models.every((m) => m.metrics.wape === null));
});

// ------------------------------------------------------------------------------------------
// C4 / C5 / Q2 — stock-out classification
// ------------------------------------------------------------------------------------------
const ORDERS = [
  { orderId: 'O-OVERDUE', dueDate: '2026-12-10', qty: 20, confirmation: 'CONFIRMED', criticality: 'CRITICAL' },
  { orderId: 'O1', dueDate: '2026-12-21', qty: 100, confirmation: 'CONFIRMED' },
  { orderId: 'O2', dueDate: '2026-12-28', qty: 200, confirmation: 'CONFIRMED' },
  { orderId: 'O-UNCONF', dueDate: '2026-12-22', qty: 50, confirmation: 'UNCONFIRMED' },
  { orderId: 'O-LATER', dueDate: '2027-02-01', qty: 500, confirmation: 'CONFIRMED' },
];
const stockInput = (decisionMovements, extra = {}) => ({
  dataDate: '2026-12-14',
  planningHorizonEnd: '2027-01-04',
  openingStock: { qty: 100, verified: true },
  orders: ORDERS,
  baselineMovements: [],
  decisionId: 'D',
  decisionMovements,
  safetyStock: 0,
  safetyStockPolicy: 'SOFT',
  approvedRules: RULES,
  ...extra,
});
const rec = (eventId, date, qty, confirmed = true) => ({ eventId, date, kind: 'RECEIPT', qty, confirmed });

test('C4: required demand = confirmed orders within the horizon, including overdue; unconfirmed and later orders excluded', () => {
  const r = classifyStockOut(stockInput([rec('R', '2026-12-15', 400)]));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.requiredDemandUnits, 320);
  assert.deepEqual(r.data.overdueOrderIds, ['O-OVERDUE']);
  assert.deepEqual(r.data.unconfirmedOrderIdsExcluded, ['O-UNCONF']);
  assert.equal(r.data.baseline.unmetRequiredUnits, 220);
  assert.equal(r.data.classification, 'FEASIBLE');
  assert.equal(classifyStockOut(stockInput([], { planningHorizonEnd: undefined })).code, 'INCOMPLETE');
});

test('C4: improving a shortage is conditional until the residual is assigned and tracked; worsening one is blocked', () => {
  const improve = classifyStockOut(stockInput([rec('R', '2026-12-15', 150)])).data;
  assert.equal(improve.classification, 'CONDITIONAL_IMPROVEMENT');
  assert.equal(improve.residualShortageUnits, 70);
  assert.equal(improve.requiresResidualAssignment, true);
  assert.equal(stockOutAllowsProceeding(improve).allowed, false);
  assert.equal(stockOutAllowsProceeding(improve, { ownerId: 'u-planner', trackingRef: 'JIRA-12', residualUnits: 60 }).allowed, false);
  const ok = stockOutAllowsProceeding(improve, { ownerId: 'u-planner', trackingRef: 'JIRA-12', residualUnits: 70 });
  assert.deepEqual([ok.allowed, ok.conditional], [true, true]);

  const worsen = classifyStockOut(stockInput([{ eventId: 'X', date: '2026-12-16', kind: 'DEMAND', qty: 30, confirmed: true }])).data;
  assert.equal(worsen.classification, 'BLOCKED');
  assert.deepEqual(worsen.reasons, ['CREATES_OR_WORSENS_SHORTAGE']);
  assert.equal(stockOutAllowsProceeding(worsen, { ownerId: 'x', trackingRef: 'y', residualUnits: worsen.residualShortageUnits }).allowed, false);

  const unrelated = classifyStockOut(stockInput([rec('R', '2027-01-20', 10)])).data; // outside the horizon
  assert.equal(unrelated.classification, 'FEASIBLE_WITH_PRE_EXISTING_SHORTAGE');
  assert.equal(stockOutAllowsProceeding(unrelated).allowed, true);
  assert.deepEqual(unrelated.withDecision.unmetOrders.find((o) => o.orderId === 'O-OVERDUE'), undefined);
  assert.equal(classifyStockOut(stockInput([], { openingStock: { qty: 100, verified: false } })).data.classification, 'FEASIBILITY_UNAVAILABLE');
  assert.equal(classifyStockOut(stockInput([rec('R', '2026-12-15', 400)], { mandatoryPolicyBreaches: ['POL-X'] })).data.classification, 'BLOCKED');
  // unconfirmed replenishment never establishes feasibility
  const unconf = classifyStockOut(stockInput([rec('R', '2026-12-15', 400, false)])).data;
  assert.equal(unconf.classification, 'FEASIBLE_WITH_PRE_EXISTING_SHORTAGE');
  assert.ok(unconf.warnings.includes('DEPENDS_ON_UNCONFIRMED_REPLENISHMENT'));
});

test('C4: criticality is carried on unmet orders; C5: safety stock is SOFT (warning) or HARD (blocking)', () => {
  const r = classifyStockOut(stockInput([], { openingStock: { qty: 10, verified: true } })).data;
  assert.equal(r.baseline.unmetOrders.find((o) => o.orderId === 'O-OVERDUE').criticality, 'CRITICAL');
  const draw = [{ eventId: 'X', date: '2026-12-16', kind: 'DEMAND', qty: 30, confirmed: true }];
  const base = { orders: [], openingStock: { qty: 100, verified: true }, safetyStock: 80 };
  const soft = classifyStockOut(stockInput(draw, { ...base, safetyStockPolicy: 'SOFT' })).data;
  assert.equal(soft.classification, 'FEASIBLE');
  assert.ok(soft.warnings.includes('SAFETY_STOCK_SOFT_BREACH'));
  const hard = classifyStockOut(stockInput(draw, { ...base, safetyStockPolicy: 'HARD' })).data;
  assert.equal(hard.classification, 'BLOCKED');
  assert.deepEqual(hard.reasons, ['HARD_SAFETY_STOCK']);
});

// ------------------------------------------------------------------------------------------
// C6 / Q3 — repair ranking
// ------------------------------------------------------------------------------------------
const repairInput = (extra = {}) => ({
  snapshotId: 'snap-1',
  policyVersion: 1,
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
  approvedRules: RULES,
  ...extra,
});

test('C6: feasibility → demand fulfilment → incremental GP (cost when GP unavailable) → resilience → disruption → ID', () => {
  const noGp = generateRepairCandidates(repairInput()).data;
  assert.deepEqual(noGp.rejectedCandidates.map((c) => c.newQuantity), [150]);
  assert.deepEqual(noGp.rankedFeasible.map((c) => c.newQuantity), [90, 100]);
  assert.equal(noGp.rankedFeasible[0].demandFulfilmentBp, 10000);
  assert.equal(noGp.rationale[1].decidedBy, 'ECONOMIC_BENEFIT');
  assert.match(noGp.rationale[1].detail, /GP unavailable; relevant cost/);
  // C = 100 meets the V0.3 Q3 acceptance figures (min cash 15L, free budget 0L)
  const c100 = noGp.rankedFeasible.find((c) => c.newQuantity === 100);
  assert.deepEqual([c100.minCashHeadroomMinor, c100.remainingBudgetMinor, c100.relevantCostMinor], [0, 0, 10 * L]);

  // with GP supplied by M07, a higher incremental GP ranks first
  const gp = generateRepairCandidates(repairInput({ grossProfitByQuantity: { 100: 12 * L, 90: 11 * L }, baselineGrossProfitMinor: 10 * L })).data;
  assert.deepEqual(gp.rankedFeasible.map((c) => c.newQuantity), [100, 90]);
  assert.equal(gp.rankedFeasible[0].incrementalGrossProfitMinor, 2 * L);
  assert.match(gp.rationale[1].detail, /incremental GP/);

  // a reordered (approved) ranking: minimum disruption first
  const custom = generateRepairCandidates(repairInput({ rankingOrder: ['MINIMUM_DISRUPTION', 'DEMAND_FULFILMENT', 'ECONOMIC_BENEFIT', 'FINANCIAL_RESILIENCE'] })).data;
  assert.deepEqual(custom.rankedFeasible.map((c) => c.newQuantity), [100, 90]);
  assert.equal(custom.rationale[1].decidedBy, 'MINIMUM_DISRUPTION');
  assert.equal(generateRepairCandidates(repairInput({ rankingOrder: ['MINIMUM_DISRUPTION'] })).code, 'VALIDATION_ERROR');
  assert.equal(noGp.optimalityClaimed, false);
});

test('C6: lower demand fulfilment ranks below full fulfilment regardless of cost', () => {
  const r = generateRepairCandidates(repairInput({
    fixedProposals: [],
    budgetFreeMinor: 100 * L,
    openingCashMinor: 100 * L,
    targetProposal: { decisionId: 'C', quantity: 200, budgetChargeMinor: 20 * L, cashEvents: [], stockEvents: [] },
    candidateQuantities: [100, 200],
  })).data;
  assert.deepEqual(r.rankedFeasible.map((c) => c.newQuantity), [200, 100]);
  assert.equal(r.rationale[1].decidedBy, 'DEMAND_FULFILMENT');
});

// ------------------------------------------------------------------------------------------
// C8 / Q7 — linked decisions
// ------------------------------------------------------------------------------------------
test('C8: maker declares, detection raises potentials, checker confirms, and authority uses the aggregated 45L', async () => {
  const g = await buildGovernance();
  const draft = async (by, id, qty, extra) => {
    const existing = await g.decStore.get(T, id);
    const res = await g.decisions.createOrUpdateDraft(by, {
      decisionId: id, typeKey: 'procurement', title: id, objective: 'o', departmentId: 'PROC', snapshotId: 'snap-1',
      sku: 'RM-001', supplierId: 'SUP-A', quantity: String(qty), unit: 'EA', unitPriceMinor: 100_000, currency: 'INR',
      deliveryDate: '2026-12-20', payments: [{ date: '2026-12-20', amountMinor: qty * 100_000 }], evidenceIds: ['ev'], ...extra,
    }, existing?.recordVersion ?? 0);
    assert.equal(res.ok, true, JSON.stringify(res));
    const sub = await g.decisions.submitDecision(by, id, res.version);
    await moveTo(g, id, sub.data.recordVersion, 'SUBMITTED', by);
    return sub.data.recordVersion;
  };
  await draft(maker2, 'A', 1800, { supplierId: 'SUP-X', projectRef: 'PRJ-9' }); // 18L
  await draft(maker2, 'B', 1200, {}); // 12L, same supplier + SKU as C, nothing declared
  assert.equal((await g.decisions.createOrUpdateDraft(maker, { ...(await g.decStore.get(T, 'A')), decisionId: 'Z', declaredLinks: [{ decisionId: 'A', basis: 'SHARED_BUDGET', reference: 'B1' }] }, 0)).code, 'VALIDATION_ERROR');
  const vC = await draft(maker, 'C', 1500, { projectRef: 'PRJ-9', declaredLinks: [{ decisionId: 'A', basis: 'PROJECT', reference: 'PRJ-9' }] }); // 15L

  const scan = await g.links.scanDecision(maker, 'C');
  assert.equal(scan.ok, true, JSON.stringify(scan));
  const byId = Object.fromEntries(scan.data.map((l) => [l.id, l]));
  assert.equal(byId['A--C'].status, 'DECLARED');
  assert.equal(byId['B--C'].status, 'POTENTIAL');
  assert.match(byId['B--C'].signals[0], /same supplier SUP-A and SKU RM-001/);

  // unresolved links keep the linkage control from clearing
  await moveTo(g, 'C', vC, 'EVALUATING', maker);
  g.collisionReports.set(`C:v${vC}`, FEASIBLE_COLLISION_REPORT);
  const blocked = await g.controls.evaluateAndRecord(checker, 'C', vC);
  assert.equal(blocked.data.report.overallCleared, false);
  assert.equal(blocked.data.report.outcomes.find((o) => o.policyId === 'CTRL-LINKAGE').passed, false);

  // review: independent checker only; a detected link needs an evidenced basis
  assert.equal((await g.links.reviewLink({ ...checker, actorAccountId: 'u-maker2' }, { decisionId: 'C', linkedDecisionId: 'A', outcome: 'CONFIRMED', reason: 'r' }, 1)).code, 'FORBIDDEN');
  assert.equal((await g.links.reviewLink(maker, { decisionId: 'C', linkedDecisionId: 'A', outcome: 'CONFIRMED', reason: 'r' }, 1)).code, 'FORBIDDEN');
  assert.equal((await g.links.reviewLink(checker, { decisionId: 'C', linkedDecisionId: 'A', outcome: 'CONFIRMED', reason: 'Same project' }, 1)).ok, true);
  assert.equal((await g.links.reviewLink(checker, { decisionId: 'C', linkedDecisionId: 'B', outcome: 'CONFIRMED', reason: 'r' }, 1)).code, 'VALIDATION_ERROR');
  assert.equal((await g.links.reviewLink(checker, { decisionId: 'B', linkedDecisionId: 'C', outcome: 'CONFIRMED', reason: 'Split order', basis: 'COMMON_ECONOMIC_PURPOSE', reference: 'Q1 restock' }, 1)).ok, true);

  const cleared = await g.controls.evaluateAndRecord(checker, 'C', vC);
  assert.equal(cleared.data.report.overallCleared, true, JSON.stringify(cleared.data.report));
  await moveTo(g, 'C', vC, 'REVIEW', checker);
  const chk = await g.approvals.recordCheck(checker, { decisionId: 'C', decisionVersion: vC, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(chk.ok, true, JSON.stringify(chk));
  await moveTo(g, 'C', vC, 'PENDING_APPROVAL', checker);

  // TEST FIXTURE limits: 20L is enough for C alone (15L) but not for the related A+B+C (45L)
  await setTestAuthority(g, approver, String(20 * L));
  const denied = await g.approvals.approve(approver, { decisionId: 'C', decisionVersion: vC }, chk.data.recordVersion);
  assert.equal(denied.code, 'FORBIDDEN');
  assert.match(denied.issues[0].message, /450000000 \(aggregated with related decisions A, B\)/);
  await setTestAuthority(g, approver2, String(50 * L));
  const ok = await g.approvals.approve(approver2, { decisionId: 'C', decisionVersion: vC }, chk.data.recordVersion);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.aggregatedAmountMinor, 45 * L);
  assert.deepEqual(ok.data.linkedDecisionIds, ['A', 'B']);
});

test('C8: rejected or cancelled related decisions are not aggregated', async () => {
  const g = await buildGovernance();
  await submitDecision(g, 'P', { quantity: '10', by: maker2 });
  await submitDecision(g, 'Q', { quantity: '10' });
  const scan = await g.links.scanDecision(maker, 'Q');
  assert.equal(scan.data[0].status, 'POTENTIAL');
  assert.equal((await g.links.reviewLink(checker, { decisionId: 'Q', linkedDecisionId: 'P', outcome: 'REJECTED', reason: 'Independent purchases' }, 1)).ok, true);
  let state = await g.links.getLinkageState(T, 'Q');
  assert.deepEqual([state.confirmedGroup, state.unresolved], [[], []]);
  // a confirmed link to a cancelled decision carries no weight
  await submitDecision(g, 'R', { quantity: '10', by: maker2 });
  await g.links.scanDecision(maker, 'Q');
  assert.equal((await g.links.reviewLink(checker, { decisionId: 'Q', linkedDecisionId: 'R', outcome: 'CONFIRMED', reason: 'r', basis: 'LINKED_REQUEST', reference: 'REQ-1' }, 1)).ok, true);
  assert.deepEqual((await g.links.getLinkageState(T, 'Q')).confirmedGroup, ['R']);
  const cur = await g.lifecycleStore.get(T, 'R');
  assert.equal((await g.lifecycle.transition(maker2, { decisionId: 'R', decisionVersion: cur.decisionVersion, targetStage: 'CANCELLED' }, cur.recordVersion)).ok, true);
  state = await g.links.getLinkageState(T, 'Q');
  assert.deepEqual(state.confirmedGroup, []);
});

test('Mixed-scope bulk propose/approve: ORG + SOURCE parameters resolve in BusinessTwin and engines', async () => {
  const { reg } = await parameterHarness();
  const prop = await reg.batchPropose(ruleOwner, [
    { key: 'cash.minimumBuffer', value: { kind: 'MONEY', amountMinor: '150000000', currency: 'INR' }, reason: 'Demo buffer', evidenceRef: 'CFG-1' },
    { key: 'demand.d06ConfirmationMapping', scope: { sourceId: 'SRC-D06-DEMO' }, value: { kind: 'ENUM', value: 'ROWS_ARE_CONFIRMED_ORDERS' }, reason: 'Demo D06', evidenceRef: 'CFG-1' },
    { key: 'd05.outstandingMeaning', scope: { sourceId: 'SRC-D05-DEMO' }, value: { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, reason: 'Demo D05', evidenceRef: 'CFG-1' },
    { key: 'd05.receiptConfirmation', scope: { sourceId: 'SRC-D05-DEMO' }, value: { kind: 'ENUM', value: 'CONFIRMED_REPLENISHMENT' }, reason: 'Demo D05', evidenceRef: 'CFG-1' },
  ]);
  assert.equal(prop.ok, true, JSON.stringify(prop));
  assert.equal(prop.data.succeededCount, 4);
  assert.equal(prop.data.failedCount, 0);

  // Independent approval of all mixed-scope pending proposals in one batch
  const app = await reg.batchApprove(ruleOwner2);
  assert.equal(app.ok, true, JSON.stringify(app));
  assert.equal(app.data.succeededCount, 4);
  assert.equal(app.data.failedCount, 0);

  // Verify engines/readers resolve each source-specific setting
  const d06Map = await reg.resolve(T, 'demand.d06ConfirmationMapping', { sourceId: 'SRC-D06-DEMO' });
  const d05Mean = await reg.resolve(T, 'd05.outstandingMeaning', { sourceId: 'SRC-D05-DEMO' });
  const d05Rcpt = await reg.resolve(T, 'd05.receiptConfirmation', { sourceId: 'SRC-D05-DEMO' });
  assert.equal(d06Map.configured, true);
  assert.equal(d06Map.parameter.value.value, 'ROWS_ARE_CONFIRMED_ORDERS');
  assert.equal(d05Mean.configured, true);
  assert.equal(d05Mean.parameter.value.value, 'REMAINING_UNINVOICED_COMMITMENT');
  assert.equal(d05Rcpt.configured, true);
  assert.equal(d05Rcpt.parameter.value.value, 'CONFIRMED_REPLENISHMENT');
  // Unconfigured source stays unset
  assert.equal((await reg.resolve(T, 'demand.d06ConfirmationMapping', { sourceId: 'OTHER-SRC' })).configured, false);
});

test('Historical batches (csv:D05_OPEN_PO / csv:D06_SALES_DEMAND): SOURCE scope accepts colon refs, rejects bad ids, and BusinessTwin + engines consume them', async () => {
  const { g, reg } = await parameterHarness();
  const ing = new IngestionService(new InMemoryTenantStore('hist-b'), new InMemoryTenantStore('hist-i'), new InMemoryTenantStore('hist-h'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('hist-s'), ing, twinSettingsReader(() => reg));

  // Stage & publish historical D05 and D06 batches WITHOUT explicit sourceId (sourceRef = 'csv:D05_OPEN_PO', 'csv:D06_SALES_DEMAND')
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-d01', reportType: 'D01_CASH', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D01_CASH })).ok, true);
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-d04', reportType: 'D04_STOCK', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D04_STOCK })).ok, true);
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-d05', reportType: 'D05_OPEN_PO', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D05_OPEN_PO })).ok, true);
  const d06Blank = [
    'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus,orderStatus',
    'SO-H1,1,CUST1,RM-001,WH1,40,EA,1400000,2026-12-21,2027-01-10,,OPEN',
  ].join('\n');
  assert.equal((await ing.stageCsvUpload(maker, { batchId: 'b-d06', reportType: 'D06_SALES_DEMAND', asOf: SYNTHETIC_AS_OF, csvContent: d06Blank })).ok, true);
  for (const id of ['b-d01', 'b-d04', 'b-d05', 'b-d06']) {
    assert.equal((await ing.publishBatch(checker, id, 1)).ok, true);
  }

  const batches = await ing.listBatches(checker);
  assert.equal(batches.ok, true);
  const discovered = batches.data.map((b) => b.sourceId ?? b.sourceRef);
  assert.ok(discovered.includes('csv:D05_OPEN_PO'));
  assert.ok(discovered.includes('csv:D06_SALES_DEMAND'));

  // Propose & approve mixed ORG + colon SOURCE scopes; invalid locationId with ':' still fails
  const prop = await reg.batchPropose(ruleOwner, [
    { key: 'cash.minimumBuffer', value: { kind: 'MONEY', amountMinor: '150000000', currency: 'INR' }, reason: 'r', evidenceRef: 'e' },
    { key: 'demand.d06ConfirmationMapping', scope: { sourceId: 'csv:D06_SALES_DEMAND' }, value: { kind: 'ENUM', value: 'ROWS_ARE_CONFIRMED_ORDERS' }, reason: 'r', evidenceRef: 'e' },
    { key: 'd05.outstandingMeaning', scope: { sourceId: 'csv:D05_OPEN_PO' }, value: { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, reason: 'r', evidenceRef: 'e' },
    { key: 'd05.receiptConfirmation', scope: { sourceId: 'csv:D05_OPEN_PO' }, value: { kind: 'ENUM', value: 'CONFIRMED_REPLENISHMENT' }, reason: 'r', evidenceRef: 'e' },
    { key: 'stock.safetyStockPolicy', scope: { locationId: 'bad:loc' }, value: { kind: 'ENUM', value: 'SOFT' }, reason: 'r', evidenceRef: 'e' },
  ]);
  assert.equal(prop.ok, true);
  assert.equal(prop.data.succeededCount, 4);
  assert.equal(prop.data.failedCount, 1);
  assert.equal(prop.data.items[4].code, 'VALIDATION_ERROR');

  const app = await reg.batchApprove(ruleOwner2);
  assert.equal(app.ok, true);
  assert.equal(app.data.succeededCount, 4);

  // BusinessTwin resolves the SOURCE-scoped settings using batch.sourceRef fallback
  const snap = await twin.publishSnapshot(checker, { snapshotId: 'snap-hist', asOf: SYNTHETIC_AS_OF });
  assert.equal(snap.ok, true, JSON.stringify(snap));
  const demandPos = snap.data.positions.find((p) => p.kind === 'DEMAND');
  const poPos = snap.data.positions.find((p) => p.kind === 'OPEN_PO');
  assert.equal(demandPos.sourceId, 'csv:D06_SALES_DEMAND');
  assert.equal(demandPos.demandConfirmation, 'CONFIRMED');
  assert.equal(demandPos.demandConfirmationSource, 'APPROVED_MAPPING');
  assert.equal(poPos.sourceId, 'csv:D05_OPEN_PO');
  assert.equal((await resolveD05ReceiptConfirmation(reg, T, poPos.sourceId)).confirmed, true);
  assert.equal(snap.data.d05Interpretations?.[0]?.value, 'REMAINING_UNINVOICED_COMMITMENT');
});

test('M17 reconcileSubmitted: syncs M05 SUBMITTED with M17 DRAFT -> SUBMITTED -> EVALUATING -> REVIEW; infeasible decision rejects & reopens cleanly', async () => {
  const g = await buildGovernance();
  // Create & submit in M05 only (simulating unsynced SUBMITTED decision with no M17 record)
  const dDraft = await g.decisions.createOrUpdateDraft(maker, {
    decisionId: 'DEC-SYNC', typeKey: 'procurement', title: 'Buy RM-001', objective: 'Cover demand',
    departmentId: 'PROC', snapshotId: 'snap-1', sku: 'RM-001', supplierId: 'SUP1',
    quantity: '10', unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR',
    deliveryDate: '2026-12-20', locationId: 'WH1',
    payments: [{ date: '2026-12-22', amountMinor: 10_000_000 }], evidenceIds: ['EV-1'],
  });
  assert.equal(dDraft.ok, true, JSON.stringify(dDraft));
  const dSub = await g.decisions.submitDecision(maker, 'DEC-SYNC', dDraft.data.recordVersion);
  assert.equal(dSub.ok, true, JSON.stringify(dSub));
  const v = dSub.data.recordVersion;
  assert.equal((await g.lifecycle.getState(maker, 'DEC-SYNC')).code, 'NOT_FOUND');

  // Cannot reconcile a DRAFT decision (or wrong version)
  assert.equal((await g.lifecycle.reconcileSubmitted(maker, 'DEC-SYNC', v + 1)).code, 'CONFLICT');

  // Maker reconciles M05 SUBMITTED -> M17 SUBMITTED
  const r1 = await g.lifecycle.reconcileSubmitted(maker, 'DEC-SYNC', v);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.data.stage, 'SUBMITTED');

  // Record failed controls via real ControlsService (infeasible negative path)
  g.collisionReports.set(`DEC-SYNC:v${v}`, { ...FEASIBLE_COLLISION_REPORT, combinedFeasible: false, combinedCashGapMinor: 10_000_000 });
  const ctlRes = await g.controls.evaluateAndRecord(checker, 'DEC-SYNC', v);
  assert.equal(ctlRes.ok, true, JSON.stringify(ctlRes));
  assert.equal(ctlRes.data.report.overallCleared, false);

  // Maker reconciling cannot enter REVIEW (maker != checker) -> stops at EVALUATING
  const r2 = await g.lifecycle.reconcileSubmitted(maker, 'DEC-SYNC', v, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.data.stage, 'EVALUATING');

  // Independent CHECKER reconciling advances EVALUATING -> REVIEW
  const r3 = await g.lifecycle.reconcileSubmitted(checker, 'DEC-SYNC', v, true);
  assert.equal(r3.ok, true);
  assert.equal(r3.data.stage, 'REVIEW');

  // Infeasible decision cannot be cleared by Checker (HARD control safeguard preserved)
  const chk = await g.approvals.recordCheck(checker, { decisionId: 'DEC-SYNC', decisionVersion: v, expiresAt: '2027-01-01T00:00:00.000Z' });
  assert.equal(chk.code, 'CONFLICT');

  // Checker rejects infeasible decision in M17 (REVIEW -> REJECTED) and Maker reopens (REJECTED -> DRAFT)
  const rej = await g.lifecycle.transition(checker, { decisionId: 'DEC-SYNC', decisionVersion: v, targetStage: 'REJECTED', reason: 'Cash collision' }, r3.data.recordVersion);
  assert.equal(rej.ok, true, JSON.stringify(rej));
  assert.equal(rej.data.stage, 'REJECTED');
  const reopen = await g.lifecycle.transition(maker, { decisionId: 'DEC-SYNC', decisionVersion: v, targetStage: 'DRAFT', reason: 'Revise quantity' }, rej.data.recordVersion);
  assert.equal(reopen.ok, true, JSON.stringify(reopen));
  assert.equal(reopen.data.stage, 'DRAFT');
});
