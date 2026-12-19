// Test harness wiring the real M05/M13/M15/M16/M17 services over in-memory adapters.
// Nothing here is a production default: rule approvals come from testRuleSnapshot (isolated
// registry), and the authority limit below is a test fixture, not a business-approved limit.
// Every governance step is driven THROUGH the M17 lifecycle, as production requires (F-04).
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../../dist/src/repositories/memory-repository.js';
import { DecisionIntakeService } from '../../dist/src/services/m05-decision-intake.js';
import { ControlsService } from '../../dist/src/services/m13-controls.js';
import { ApprovalService, AuthorityLimitService } from '../../dist/src/governance/m15-approval.js';
import { InMemoryReservationStore, ReservationLedgerService } from '../../dist/src/governance/m16-reservation.js';
import { DecisionLifecycleService } from '../../dist/src/lifecycle/m17-lifecycle.js';
import { StoreLifecycleReader } from '../../dist/src/lifecycle/lifecycle-reader.js';
import { DecisionLinkService } from '../../dist/src/services/m05-decision-links.js';
import { ParameterRegistryService, StorePolicyEpochReader, resolveReservationValidityEnd, settingRefOf } from '../../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../../dist/src/services/m23-passport.js';
import { CounterpartyExposureService } from '../../dist/src/services/m13-counterparty-exposure.js';
import { StorePortfolioReader } from '../../dist/src/analysis/analysis-pipeline.js';
import { StoreAnalysisReader } from '../../dist/src/analysis/analysis-record.js';
import { testRuleSnapshot } from './rules.mjs';
import { FeasibilityGateService } from '../../dist/src/governance/feasibility-gate.js';

export const T = 't-demo';
export const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
export const maker2 = { tenantId: T, actorAccountId: 'u-maker2', roles: ['MAKER'] };
export const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };
export const approver = { tenantId: T, actorAccountId: 'u-cfo', roles: ['APPROVER'] };
export const approver2 = { tenantId: T, actorAccountId: 'u-cfo2', roles: ['APPROVER'] };
export const ruleOwner = { tenantId: T, actorAccountId: 'u-rule-owner', roles: ['BUSINESS_RULE_OWNER'] };
export const ruleOwner2 = { tenantId: T, actorAccountId: 'u-rule-owner2', roles: ['BUSINESS_RULE_OWNER'] };
export const viewer = { tenantId: T, actorAccountId: 'u-viewer', roles: ['VIEWER'] };

export const FEASIBLE_COLLISION_REPORT = {
  snapshotId: 'snap-1',
  baselineCashGapMinor: 0,
  baselineBudgetGapMinor: 0,
  individualResults: [],
  combinedFeasible: true,
  combinedCashGapMinor: 0,
  combinedBudgetGapMinor: 0,
};

/**
 * HARNESS FIXTURE: a latest analysis whose cash and stock-out results are feasible (the governance
 * harness does not run the engines; the pipeline is exercised in workstream-g and e2e-pipeline).
 */
export function feasibleAnalysisFixture(decisionId, decisionVersion, { cash = { feasibility: 'FEASIBLE', receiptDependencies: [], expected: { firstBreachDate: null } }, stock = { classification: 'FEASIBLE', reasons: [], residualShortageUnits: 0, requiresResidualAssignment: false } } = {}) {
  return {
    analysisId: `AN-FIXTURE-${decisionId}-v${decisionVersion}`, decisionId, decisionVersion, status: 'COMPLETE',
    steps: [
      { step: 'cash', module: 'M02', status: 'OK', reasons: [], output: cash },
      { step: 'stock-out', module: 'M08', status: 'OK', reasons: [], output: stock },
    ],
  };
}

export async function buildGovernance({ rules = [], store = (ns) => new InMemoryTenantStore(ns), reservationStore = new InMemoryReservationStore() } = {}) {
  const clock = { now: '2026-12-17T00:00:00.000Z' };
  const now = () => clock.now;
  const decStore = store('decisions');
  const decisions = new DecisionIntakeService(decStore, store('decision-versions'));
  const decisionReader = { getDecision: (t, id) => decStore.get(t, id) };
  const collisionReports = new Map();
  const policies = [];
  const lifecycleStore = store('lifecycle');
  // DEC-007: the policy epoch store shared with any M04 registry built over this harness.
  const policyEpochStore = store('policy-epoch');
  const policyEpochReader = new StorePolicyEpochReader(policyEpochStore);
  const lifecycleReader = new StoreLifecycleReader(lifecycleStore, policyEpochReader, decisionReader);
  const analysisStore = store('analyses');
  const links = new DecisionLinkService(store('decision-links'), { getDecision: decisionReader.getDecision, listDecisions: (t) => decStore.listByTenant(t) }, lifecycleReader, now);
  // Swetha J: the real counterparty exposure control over a real (initially empty) M04 registry.
  // This harness has no Twin, so a configured limit cannot be assessed and fails closed.
  const parameters = new ParameterRegistryService(store('parameters'), store('parameter-history'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(store('passport')), policyEpochStore);
  let reservationsRef;
  const exposure = new CounterpartyExposureService({
    registry: () => parameters,
    snapshots: { loadSnapshot: async () => null },
    portfolio: { otherCommitments: (t, id) => new StorePortfolioReader(lifecycleStore, decisionReader, reservationsRef).otherCommitments(t, id) },
    decisions: decisionReader,
  });
  const controls = new ControlsService(
    store('controls'),
    decisionReader,
    { listActivePolicies: async () => policies },
    { getCollisionReport: async (_t, d, v) => collisionReports.get(`${d}:v${v}`) ?? null },
    links,
    exposure,
  );
  const authority = new AuthorityLimitService(store('authority'), store('authority-history'), store('delegations'), now);
  const approvals = new ApprovalService(
    store('approvals'),
    store('approval-history'),
    decisionReader,
    controls,
    authority,
    lifecycleReader,
    links,
    now,
  );
  const { registry } = await testRuleSnapshot(T, rules);
  // Workstream G: the real feasibility gate over harness-provided latest analyses (checkDecision
  // records a feasible fixture analysis, like the feasible collision report above).
  const latestAnalyses = new Map();
  const gateStore = store('feasibility-evidence');
  const feasibility = new FeasibilityGateService(gateStore, { latest: async (_t, d, v) => latestAnalyses.get(`${d}:v${v}`) ?? null }, decisionReader, now);
  const reservations = new ReservationLedgerService(reservationStore, approvals, registry, lifecycleReader, feasibility, now, {
    decisions: decisionReader,
    validityEnd: async (t, from) => {
      const r = await resolveReservationValidityEnd(parameters, t, from);
      return { ...(r.validUntil ? { validUntil: r.validUntil } : {}), ...(r.used[0] ? { ref: settingRefOf(r.used[0]) } : {}) };
    },
  });
  reservationsRef = reservations;
  const verifiedOutcomes = new Set();
  const lifecycle = new DecisionLifecycleService(lifecycleStore, store('lifecycle-history'), {
    decisions: decisionReader,
    controls,
    approvals,
    reservations,
    outcomes: { hasVerifiedOutcome: async (_t, d, v) => verifiedOutcomes.has(`${d}:v${v}`) },
    policyEpoch: policyEpochReader,
    analyses: new StoreAnalysisReader(analysisStore),
    feasibility,
    now,
  });
  return {
    clock, decStore, decisions, decisionReader, links, controls, collisionReports, policies, authority, approvals, registry,
    reservationStore, reservations, lifecycle, lifecycleStore, lifecycleReader, verifiedOutcomes, policyEpochStore, analysisStore,
    latestAnalyses, feasibility, gateStore, parameters, exposure,
  };
}

/**
 * Writes a persisted analysis record directly (governance-harness tests only, which do not run the
 * engines). End-to-end tests produce analysis records through the real AnalysisPipelineService.
 */
export async function persistAnalysisRecord(g, { analysisId, decisionId, decisionVersion, policyEpoch, status = 'COMPLETE', snapshotId = 'snap-1' }) {
  const rec = {
    tenantId: T, id: analysisId, schemaVersion: 1, recordVersion: 1, createdAt: g.clock.now, actorId: 'u-checker', sourceRef: 'test-harness',
    analysisId, decisionId, decisionVersion, snapshotId, snapshotVersion: 1, policyEpoch, scenarioIds: [], ruleVersions: {}, status, steps: [],
    inputHash: `in-${analysisId}`, outputHash: `out-${analysisId}`, startedAt: g.clock.now, completedAt: g.clock.now, runBy: 'u-checker', traceId: 'trace-test',
  };
  await g.analysisStore.put(T, rec, 0);
  return rec;
}

/** Moves the lifecycle to `stage`, asserting success; uses the current record version. */
export async function moveTo(g, decisionId, decisionVersion, stage, actor) {
  const cur = await g.lifecycleStore.get(T, decisionId);
  const res = await g.lifecycle.transition(actor, { decisionId, decisionVersion, targetStage: stage }, cur?.recordVersion ?? 0);
  assert.equal(res.ok, true, `-> ${stage}: ${JSON.stringify(res)}`);
  return res.data;
}

export function draftInput(decisionId, { quantity = '1', unitPriceMinor = 1000, title } = {}) {
  return {
    decisionId,
    typeKey: 'procurement',
    title: title ?? `Decision ${decisionId}`,
    objective: 'Test objective',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity,
    unit: 'EA',
    unitPriceMinor,
    currency: 'INR',
    deliveryDate: '2026-12-20',
    payments: [{ date: '2026-12-20', amountMinor: Number(quantity) * unitPriceMinor }],
    evidenceIds: ['ev-1'],
  };
}

/**
 * Drafts and submits a complete decision through M05 and (by default) moves the lifecycle to
 * SUBMITTED. Returns the submitted decision version.
 */
export async function submitDecision(g, decisionId, { quantity = '1', unitPriceMinor = 1000, lifecycle = true, by = maker } = {}) {
  const existing = await g.decStore.get(T, decisionId);
  const draft = await g.decisions.createOrUpdateDraft(by, draftInput(decisionId, { quantity, unitPriceMinor }), existing?.recordVersion ?? 0);
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const sub = await g.decisions.submitDecision(by, decisionId, draft.version);
  assert.equal(sub.ok, true, JSON.stringify(sub));
  if (lifecycle) await moveTo(g, decisionId, sub.data.recordVersion, 'SUBMITTED', by);
  return sub.data.recordVersion;
}

/**
 * SUBMITTED -> EVALUATING -> controls (with a feasible collision report) -> REVIEW -> independent
 * check -> PENDING_APPROVAL. Returns the approval record.
 */
export async function checkDecision(g, decisionId, version, expiresAt = '2027-01-31T00:00:00.000Z', { by = maker } = {}) {
  await moveTo(g, decisionId, version, 'EVALUATING', by);
  g.collisionReports.set(`${decisionId}:v${version}`, FEASIBLE_COLLISION_REPORT);
  g.latestAnalyses.set(`${decisionId}:v${version}`, feasibleAnalysisFixture(decisionId, version));
  const ctl = await g.controls.evaluateAndRecord(checker, decisionId, version);
  assert.equal(ctl.ok, true, JSON.stringify(ctl));
  await moveTo(g, decisionId, version, 'REVIEW', checker);
  const chk = await g.approvals.recordCheck(checker, { decisionId, decisionVersion: version, expiresAt });
  assert.equal(chk.ok, true, JSON.stringify(chk));
  await moveTo(g, decisionId, version, 'PENDING_APPROVAL', checker);
  return chk.data;
}

/**
 * TEST FIXTURE authority limit for an approver (not a business-approved limit). Proposed by one
 * rule owner and confirmed by a second (dual control, F-11).
 */
/** TEST FIXTURE authority (organisation-wide unless `extra` says otherwise); not a business limit. */
export async function setTestAuthority(g, actor, limitMinor = '100000000', extra = {}) {
  const existing = await g.authority.getAuthority(T, actor.actorAccountId);
  const res = await g.authority.setAuthority(
    ruleOwner,
    { approverActorId: actor.actorAccountId, limitMinor, currency: 'INR', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT', scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-01-01T00:00:00.000Z', reason: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT', ...extra },
    existing?.recordVersion ?? 0,
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.data.status, 'PROPOSED');
  const conf = await g.authority.confirmAuthority(ruleOwner2, actor.actorAccountId, res.data.recordVersion);
  assert.equal(conf.ok, true, JSON.stringify(conf));
  return conf.data;
}

/** Check + approve + lifecycle APPROVED_PENDING_RESERVE. */
export async function approveDecision(g, decisionId, version, opts = {}) {
  const chk = await checkDecision(g, decisionId, version, undefined, opts);
  await setTestAuthority(g, approver);
  const app = await g.approvals.approve(approver, { decisionId, decisionVersion: version }, chk.recordVersion);
  assert.equal(app.ok, true, JSON.stringify(app));
  await moveTo(g, decisionId, version, 'APPROVED_PENDING_RESERVE', approver);
  return app.data;
}
