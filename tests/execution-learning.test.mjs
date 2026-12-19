import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { AdaptiveLearningService, publishedDemandHistory, isoWeekStart } from '../dist/src/learning/m24-learning.js';
import { addDecimal, subtractDecimal, compareDecimal, toDecimalQty } from '../dist/src/domain/decimal.js';
import { SYNTHETIC_CSV_D08_DEMAND_HISTORY, SYNTHETIC_DEMAND_HISTORY_WEEKS } from '../dist/fixtures/day1-inr-paise.js';
import { testRuleSnapshot } from './helpers/rules.mjs';

const T = 't-learn';
const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };

test('decimal quantities: exact arithmetic, canonical text, no binary floats', () => {
  assert.equal(addDecimal('0.1', '0.2'), '0.3');
  assert.equal(subtractDecimal('90', '100'), '-10');
  assert.equal(subtractDecimal('1.25', '1.25'), '0');
  assert.equal(addDecimal('999999999999999.999999', '0.000001'), '1000000000000000');
  assert.equal(compareDecimal('2.50', '2.5'), 0);
  assert.equal(toDecimalQty('007.500', 'qty'), '7.5');
  assert.equal(toDecimalQty(12, 'qty'), '12');
  for (const bad of [1.5, -1, '1e3', '1.1234567', '', ' ', NaN, '0x10']) assert.throws(() => toDecimalQty(bad, 'qty'), /qty/);
  assert.equal(isoWeekStart('2026-12-01'), '2026-11-30');
  assert.equal(isoWeekStart('2026-11-30'), '2026-11-30');
  assert.equal(isoWeekStart('2026-12-06'), '2026-11-30');
});

test('M24 history comes from published D08 batches; superseded publications are excluded', async () => {
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const staged = await ing.stageCsvUpload(maker, { batchId: 'd08-1', reportType: 'D08_DEMAND_HISTORY', asOf: '2026-12-07', csvContent: SYNTHETIC_CSV_D08_DEMAND_HISTORY });
  assert.equal(staged.ok, true, JSON.stringify(staged.issues));
  assert.equal((await publishedDemandHistory(ing, T, 'RM-001', 'WH1')).size, 0, 'staged is not published');
  assert.equal((await ing.publishBatch(checker, 'd08-1', staged.version)).ok, true);
  const h1 = await publishedDemandHistory(ing, T, 'RM-001', 'WH1');
  assert.equal(h1.size, SYNTHETIC_DEMAND_HISTORY_WEEKS);
  const first = h1.get('2026-05-18');
  assert.equal(first.source, 'SYNTHETIC');
  assert.match(first.ref, /^d08-1:HIST:RM-001:WH1:2026-05-18$/);
  assert.equal((await publishedDemandHistory(ing, T, 'RM-002', 'WH1')).size, 0);

  // A later publication of the same source supersedes the earlier batch.
  const lines = SYNTHETIC_CSV_D08_DEMAND_HISTORY.split('\n');
  lines[1] = 'RM-001,WH1,2026-05-18,77,EA,UPLOAD';
  const s2 = await ing.stageCsvUpload(maker, { batchId: 'd08-2', reportType: 'D08_DEMAND_HISTORY', asOf: '2026-12-14', csvContent: lines.slice(0, 3).join('\n') });
  assert.equal((await ing.publishBatch(checker, 'd08-2', s2.version)).ok, true);
  const h2 = await publishedDemandHistory(ing, T, 'RM-001', 'WH1');
  assert.equal(h2.size, 2, 'only the current publication counts');
  assert.deepEqual([h2.get('2026-05-18').qty, h2.get('2026-05-18').source], ['77', 'UPLOAD']);

  // End to end: the learning service accepts exactly the published rows, nothing else.
  const { snapshot: RULES } = await testRuleSnapshot(T, ['BL06']);
  const learn = new AdaptiveLearningService(new InMemoryTenantStore('model-candidates'), {
    demandHistory: (t, sku, loc) => publishedDemandHistory(ing, t, sku, loc),
    outcome: async () => null,
    forecastSettings: async () => ({ minimumHistoryWeeks: 26, testWeeks: 6 }),
    rules: async () => RULES,
  });
  const relabelled = await learn.trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm1', sku: 'RM-001', locationId: 'WH1', history: [{ weekStart: '2026-05-18', qty: 77, source: 'SYNTHETIC' }] });
  assert.equal(relabelled.code, 'VALIDATION_ERROR');
  const tooShort = await learn.trainCandidateFromVerifiedOutcomes(maker, { modelId: 'm1', sku: 'RM-001', locationId: 'WH1', history: [{ weekStart: '2026-05-18', qty: 77, source: 'UPLOAD' }] });
  assert.equal(tooShort.code, 'INCOMPLETE', 'backed, but below the 26-week floor');
  assert.equal(tooShort.issues.some((i) => i.field === 'history'), false, 'the observation itself was accepted as evidence-backed');
});

test('K: resolver inventory — every service operation is exposed, every resolver derives identity server-side', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const authed = [...src.matchAll(/defineAuthed\('([A-Za-z]+)'/g)].map((m) => m[1]);
  const raw = [...src.matchAll(/resolver\.define\('([A-Za-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(raw, ['bootstrapTenantAdmin'], 'only the bootstrap bypasses role resolution (it verifies site admin itself)');
  assert.equal(new Set(authed).size, authed.length, 'no duplicate resolver names');
  const required = [
    // Inputs
    'stageCsvBatch', 'stageManualReturns', 'stageManualCapacity', 'publishBatch', 'getBatch', 'listBatches', 'listPublishedBatches', 'getBatchHistory',
    'publishSnapshot', 'listSnapshots', 'getSnapshot', 'saveOrgDraft', 'getOrgProfile', 'activateOrgProfile', 'deactivateOrgUnit',
    'listParameters', 'getParameterHistory', 'proposeParameterChange', 'approveParameterChange', 'rejectParameterChange',
    'listPolicies', 'getPolicy', 'savePolicyDraft', 'publishPolicy', 'archivePolicy', 'rollbackPolicy',
    'getBusinessRuleStatus', 'getBusinessRuleHistory', 'recordBusinessRuleDecision', 'recordTechnicalAcceptance', 'activateBusinessRule', 'revokeBusinessRule',
    'whoAmI', 'grantRole', 'confirmRoleGrant', 'revokeRole', 'listGrants',
    // Evidence
    'pinConfluenceEvidence', 'verifyEvidence', 'withdrawEvidence', 'listEvidence', 'getEvidenceHistory',
    // Analysis
    'runAnalysis', 'getAnalysis', 'getLatestAnalysis', 'listAnalyses', 'compareAnalyses', 'getFeasibilityEvidence', 'assignResidualShortage', 'confirmReceiptDependencies',
    'listScenarios', 'getScenario', 'saveScenario', 'listForecastCandidates', 'trainForecastCandidate', 'promoteForecastCandidate',
    // Decision
    'saveDecisionDraft', 'listDecisions', 'getDecision', 'getDecisionVersion', 'submitDecision', 'scanDecisionLinks', 'listDecisionLinks', 'reviewDecisionLink',
    'listRovoConfirmations', 'confirmRovoAction', 'cancelRovoAction',
    // Approval
    'evaluateControls', 'getApprovalRecord', 'getApprovalHistory', 'getApprovalRouting', 'recordApprovalCheck', 'approveDecision', 'rejectDecision', 'markApprovalStale',
    'escalateApproval', 'revalidateApprovalAuthority', 'listAuthorityMatrix', 'getAuthorityHistory', 'setApprovalAuthority', 'confirmApprovalAuthority',
    'proposeDelegation', 'confirmDelegation', 'revokeDelegation', 'reserveResources', 'cancelReservation', 'bindReservation', 'consumeReservation',
    'getDecisionReservation', 'listCommitments',
    // Impact
    'getLifecycleState', 'getLifecycleHistory', 'transitionLifecycle', 'getDecisionRevalidationStatus', 'recordDecisionRevalidation',
    'generateExecutionPlan', 'getExecutionPlan', 'listOutbox', 'getOutboxItemHistory', 'dispatchOutboxNow', 'reconcileOutboxNow', 'retryOutboxItem',
    'recordActualEvent', 'listActualEvents', 'verifyOutcome', 'getOutcome', 'getPassportTimeline', 'getCommandCentre',
  ];
  const missing = required.filter((r) => !authed.includes(r));
  assert.deepEqual(missing, []);
  // No resolver reads identity or roles from its payload.
  for (const forbidden of ["p?.actorAccountId", "p?.tenantId", "p?.roles", "payload?.accountId", "'actorAccountId')", "'tenantId')"]) {
    assert.equal(src.includes(forbidden), false, forbidden);
  }
});

test('F-12: policy and scenario reads and listings require a Diffluent role', async () => {
  const { PolicyService } = await import('../dist/src/services/m04-policies.js');
  const { ScenarioService } = await import('../dist/src/services/m06-scenarios.js');
  const pol = new PolicyService(new InMemoryTenantStore('policy'));
  const scen = new ScenarioService(new InMemoryTenantStore('scenarios'), null);
  const nobody = { tenantId: T, actorAccountId: 'u-nobody', roles: [] };
  const viewer = { tenantId: T, actorAccountId: 'u-viewer', roles: ['VIEWER'] };
  assert.equal((await pol.getPolicy(nobody, 'P1')).code, 'FORBIDDEN');
  assert.equal((await pol.listPolicies(nobody)).code, 'FORBIDDEN');
  assert.equal((await scen.getScenario(nobody, 'S1')).code, 'FORBIDDEN');
  assert.equal((await scen.listScenarios(nobody)).code, 'FORBIDDEN');
  assert.equal((await pol.getPolicy(viewer, 'P1')).code, 'NOT_FOUND');
  assert.deepEqual((await pol.listPolicies(viewer)).data, []);
  assert.deepEqual((await scen.listScenarios(viewer, 'C')).data, []);
});
