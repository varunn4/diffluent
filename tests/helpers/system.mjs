// In-memory mirror of the composition root (src/index.ts): the same services wired the same way,
// over InMemoryTenantStore / InMemoryReservationStore instead of Forge storage. Used by end-to-end
// tests so they exercise the real wiring (analysis pipeline → controls → approvals → reservations
// → lifecycle revalidation), not hand-made engine inputs.
//
// Business rules come from the TEST-FIXTURE registry (tests/helpers/rules.mjs); settings, authority
// limits and activations made through this harness are TEST FIXTURES, never business decisions.
import { CounterpartyExposureService } from '../../dist/src/services/m13-counterparty-exposure.js';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../../dist/src/repositories/memory-repository.js';
import { InMemoryReservationStore, ReservationLedgerService } from '../../dist/src/governance/m16-reservation.js';
import { OrganisationService } from '../../dist/src/services/m01-organisation.js';
import { PolicyService } from '../../dist/src/services/m04-policies.js';
import { IngestionService } from '../../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../../dist/src/services/m05-decision-intake.js';
import { ScenarioService } from '../../dist/src/services/m06-scenarios.js';
import { ControlsService } from '../../dist/src/services/m13-controls.js';
import { DecisionLinkService } from '../../dist/src/services/m05-decision-links.js';
import { ApprovalService, AuthorityLimitService } from '../../dist/src/governance/m15-approval.js';
import { DecisionLifecycleService } from '../../dist/src/lifecycle/m17-lifecycle.js';
import { StoreLifecycleReader, StoreRevalidationTargets } from '../../dist/src/lifecycle/lifecycle-reader.js';
import { ParameterRegistryService, StorePolicyEpochReader, resolveReservationValidityEnd, settingRefOf, twinSettingsReader } from '../../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../../dist/src/services/m23-passport.js';
import { StoreAnalysisReader } from '../../dist/src/analysis/analysis-record.js';
import { AnalysisPipelineService, StorePortfolioReader, collisionReaderOf, registryAnalysisSettings } from '../../dist/src/analysis/analysis-pipeline.js';
import { testRuleSnapshot } from './rules.mjs';
import { FeasibilityGateService } from '../../dist/src/governance/feasibility-gate.js';
import { ContinuousRevalidationService, StoreDataRevalidationGate } from '../../dist/src/lifecycle/m20-revalidation.js';
import { DecisionRecoveryService, StoreRecoveryLinkReader } from '../../dist/src/lifecycle/m21-recovery.js';
import { ExecutionMonitoringService } from '../../dist/src/services/m19-execution.js';
import { resolveRevalidationTolerance } from '../../dist/src/services/m04-parameters.js';

export async function buildSystem(tenantId, { rules = ['BL01', 'BL02', 'BL03', 'BL04', 'BL06'], now = () => '2026-12-17T00:00:00.000Z' } = {}) {
  const mem = (ns) => new InMemoryTenantStore(ns);
  const s = {
    org: mem('org'), pol: mem('policy'), batches: mem('batches'), snaps: mem('snapshots'), decisions: mem('decisions'), controls: mem('control-evaluations'),
    approvals: mem('approvals'), approvalHistory: mem('approval-history'), authority: mem('approval-authority'), authorityHistory: mem('approval-authority-history'), delegations: mem('approval-delegations'), lifecycle: mem('lifecycle'),
    lifecycleHistory: mem('lifecycle-history'), parameters: mem('parameters'), parameterHistory: mem('parameter-history'), passport: mem('passport'),
    analyses: mem('analyses'), analysisLatest: mem('analysis-latest'), scenarios: mem('scenarios'), epoch: mem('policy-epoch'),
    heads: mem('snapshot-head'), revalidationRuns: mem('revalidation-runs'), recoveryPlans: mem('recovery-plans'), actuals: mem('actual-events'),
  };
  const reservationStore = new InMemoryReservationStore();
  const orgService = new OrganisationService(s.org);
  const { registry: ruleRegistry } = await testRuleSnapshot(tenantId, rules);
  const policyService = new PolicyService(s.pol);
  const ingestionService = new IngestionService(s.batches, mem('batch-index'), mem('batch-history'));
  let parameterService;
  const twinService = new BusinessTwinService(s.snaps, ingestionService, twinSettingsReader(() => parameterService), undefined, s.heads);
  const decisionService = new DecisionIntakeService(s.decisions, mem('decision-versions'));
  const decisionReader = { getDecision: (t, id) => s.decisions.get(t, id) };
  const policyEpochReader = new StorePolicyEpochReader(s.epoch);
  const dataRevalidationGate = new StoreDataRevalidationGate(s.revalidationRuns, twinService);
  const lifecycleReader = new StoreLifecycleReader(s.lifecycle, policyEpochReader, decisionReader, dataRevalidationGate);
  const linkService = new DecisionLinkService(mem('decision-links'), { getDecision: decisionReader.getDecision, listDecisions: (t) => s.decisions.listByTenant(t) }, lifecycleReader, now);
  let analysisPipeline;
  let portfolioReader;
  const controlsService = new ControlsService(
    s.controls,
    decisionReader,
    { listActivePolicies: async (t) => (await s.pol.listByTenant(t)).filter((p) => p.status === 'ACTIVE') },
    { getCollisionReport: (t, d, v) => collisionReaderOf(analysisPipeline).getCollisionReport(t, d, v) },
    linkService,
    new CounterpartyExposureService({
      registry: () => parameterService,
      snapshots: { loadSnapshot: (t, id) => twinService.loadSnapshot(t, id) },
      portfolio: { otherCommitments: (t, id) => portfolioReader.otherCommitments(t, id) },
      decisions: decisionReader,
    }),
  );
  const authorityService = new AuthorityLimitService(s.authority, s.authorityHistory, s.delegations, now);
  const approvalService = new ApprovalService(s.approvals, s.approvalHistory, decisionReader, controlsService, authorityService, lifecycleReader, linkService, now);
  const feasibilityGate = new FeasibilityGateService(mem('feasibility-evidence'), { latest: (t, d, v) => analysisPipeline.latest(t, d, v) }, decisionReader, now);
  const reservationService = new ReservationLedgerService(reservationStore, approvalService, ruleRegistry, lifecycleReader, feasibilityGate, now, {
    decisions: decisionReader,
    validityEnd: async (t, from) => {
      const r = await resolveReservationValidityEnd(parameterService, t, from);
      return { ...(r.validUntil ? { validUntil: r.validUntil } : {}), ...(r.used[0] ? { ref: settingRefOf(r.used[0]) } : {}) };
    },
  });
  const passportService = new DecisionPassportService(s.passport);
  parameterService = new ParameterRegistryService(s.parameters, s.parameterHistory, new StoreRevalidationTargets(s.lifecycle, decisionReader), passportService, s.epoch);
  const lifecycleService = new DecisionLifecycleService(s.lifecycle, s.lifecycleHistory, {
    decisions: decisionReader,
    controls: controlsService,
    approvals: approvalService,
    reservations: reservationService,
    outcomes: { hasVerifiedOutcome: async () => false },
    policyEpoch: policyEpochReader,
    analyses: new StoreAnalysisReader(s.analyses),
    feasibility: feasibilityGate,
    dataRevalidation: dataRevalidationGate,
    recovery: new StoreRecoveryLinkReader(s.recoveryPlans),
    now,
  });
  const actualsService = new ExecutionMonitoringService(s.actuals, lifecycleReader);
  const scenarioService = new ScenarioService(s.scenarios, twinService);
  portfolioReader = new StorePortfolioReader(s.lifecycle, decisionReader, reservationService);
  analysisPipeline = new AnalysisPipelineService({
    analyses: s.analyses,
    pointers: s.analysisLatest,
    decisions: decisionReader,
    snapshots: { loadSnapshot: (t, id) => twinService.loadSnapshot(t, id) },
    rules: ruleRegistry,
    epochs: policyEpochReader,
    settings: registryAnalysisSettings(() => parameterService, orgService),
    portfolio: portfolioReader,
    scenarios: { getScenario: (t, id) => s.scenarios.get(t, id) },
    execution: { ownLines: (t, id) => reservationService.getDecisionHolds(t, id), actuals: (t, id) => actualsService.eventsFor(t, id) },
    now,
  });
  const revalidationService = new ContinuousRevalidationService({
    runs: s.revalidationRuns, lifecycle: s.lifecycle, twin: twinService, decisions: decisionReader, analyses: analysisPipeline, transitions: lifecycleService,
    tolerance: async (t) => {
      const r = await resolveRevalidationTolerance(parameterService, t);
      return { ...(r.tolerance ? { tolerance: r.tolerance } : {}), ...(r.used[0] ? { ref: settingRefOf(r.used[0]) } : {}) };
    },
    now,
  });
  const recoveryService = new DecisionRecoveryService({
    plans: s.recoveryPlans, lifecycle: s.lifecycle,
    decisions: { getDecision: decisionReader.getDecision, getVersion: (t, id, v) => decisionService.versionRecord(t, id, v) },
    twin: twinService, reservations: reservationService, actuals: actualsService,
    staleRun: async (t, id, v) => (await s.revalidationRuns.listByTenant(t)).filter((r) => r.decisionId === id && r.decisionVersion === v && r.outcome === 'STALE').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.runId,
    transitions: lifecycleService, now,
  });
  return {
    stores: s, reservationStore, orgService, ruleRegistry, policyService, ingestionService, twinService, decisionService, decisionReader, policyEpochReader,
    lifecycleReader, linkService, controlsService, authorityService, approvalService, reservationService, passportService, parameterService, lifecycleService,
    scenarioService, analysisPipeline, feasibilityGate, dataRevalidationGate, actualsService, revalidationService, recoveryService,
  };
}

/** TEST FIXTURE setting: proposed by one rule owner, approved by a second. */
export async function setTestParameter(sys, tenantId, key, value, scope) {
  const ro1 = { tenantId, actorAccountId: 'u-ro1', roles: ['BUSINESS_RULE_OWNER'] };
  const ro2 = { tenantId, actorAccountId: 'u-ro2', roles: ['BUSINESS_RULE_OWNER'] };
  const list = (await sys.parameterService.listParameters(ro1)).data.find((x) => x.definition.key === key);
  const existing = list?.settings.find((st) => JSON.stringify(st.scope ?? {}) === JSON.stringify(scope ?? {}));
  const p = await sys.parameterService.proposeChange(ro1, { key, value, ...(scope ? { scope } : {}), reason: 'TEST-FIXTURE', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-SETTING' }, existing?.recordVersion ?? 0);
  assert.equal(p.ok, true, JSON.stringify(p));
  const a = await sys.parameterService.approveChange(ro2, { key, ...(scope ? { scope } : {}) }, p.data.recordVersion);
  assert.equal(a.ok, true, JSON.stringify(a));
  return a.data;
}
