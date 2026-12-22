import Resolver from '@forge/resolver';
import api, { assumeTrustedRoute, route } from '@forge/api';
import { ForgeFunctionContext, ForgeInvocationContext, extractTrustedIdentity, platformInvocationContext, platformTenantId, resolveTenantContext } from './auth/context';
import { ALL_ROLES, Role, TenantContext } from './domain/entities';
import { requireAnyRole } from './auth/authorization';
import { DiffluentError } from './domain/errors';
import { errorToResult, newTraceId } from './domain/result';
import { Result } from './domain/types';
import { BusinessRuleId, IMPLEMENTED_RULE_VERSIONS } from './engines/registry';
import { BusinessRuleEvent, BusinessRuleRecord, BusinessRuleRegistryService } from './governance/business-rule-registry';
import { runTechnicalPlatformVerification, TechProbeRecord } from './governance/technical-validation';
import { ApprovalEvent, ApprovalRecord, ApprovalService, AuthorityEvent, AuthorityLimitRecord, AuthorityLimitService, DelegationRecord } from './governance/m15-approval';
import { ForgeEntityReservationStore, ReservationLedgerService } from './governance/m16-reservation';
import { DecisionLifecycleRecord, DecisionLifecycleService, LifecycleTransitionEvent } from './lifecycle/m17-lifecycle';
import { StoreLifecycleReader, StoreRevalidationTargets } from './lifecycle/lifecycle-reader';
import { ForgeKvsTenantStore } from './repositories/kvs-repository';
import { GrantEventRecord, RoleGrantRecord, RoleGrantService, SiteAdminVerifier } from './services/m01-access';
import { OrganisationService, OrgProfile, OrgUnit } from './services/m01-organisation';
import { BusinessSnapshot, BusinessTwinService, SnapshotHeadRecord } from './services/m02-business-twin';
import { ContinuousRevalidationService, RevalidationRunRecord, StoreDataRevalidationGate } from './lifecycle/m20-revalidation';
import { DecisionRecoveryService, RecoveryPlanRecord, StoreRecoveryLinkReader } from './lifecycle/m21-recovery';
import { BatchHistoryEvent, BatchIndexRecord, getCsvSchemas, IngestionService, ReportBatch, ReportType } from './services/m03-ingestion';
import { DataSourceRecord, SourceConfirmationPolicy, SourceRegistryService } from './services/m03-source-registry';
import { CashObligationRecord, CashObligationService, NoAdditionalObligationsRecord, ObligationCategory, ObligationRecurrence, PaymentScheduleRevisionRecord } from './services/m03-obligations';
import { PolicyService, PolicyVersionRecord } from './services/m04-policies';
import { activationModeReader, resolveForecastSettings, resolveReservationValidityEnd, resolveRevalidationTolerance, settingRefOf, twinSettingsReader, PolicyEpochRecord, StorePolicyEpochReader, ParameterChangeEvent, ParameterRegistryService, ParameterScope, ParameterSettingRecord, ParameterValue } from './services/m04-parameters';
import { DecisionPassportService, PassportAuditEvent } from './services/m23-passport';
import { DecisionIntakeService, DecisionVersionRecord, LandedCost, PaymentScheduleItem, decisionMakerIds } from './services/m05-decision-intake';
import { ControlEvaluationRecord, ControlsService } from './services/m13-controls';
import { CounterpartyExposureService } from './services/m13-counterparty-exposure';
import { DecisionLinkRecord, DecisionLinkService } from './services/m05-decision-links';
import { DeclaredDecisionLink, LinkBasis } from './services/m05-decision-intake';
import { buildCommandCentreView } from './services/m27-command-centre';
import { RovoConfirmationRecord, RovoIntelligenceService, draftInputFromRovoAction } from './integrations/m25-rovo';
import { ForgeConfluenceTransport, ForgeJiraTransport, ProductRequest, ProductResponse } from './integrations/forge-atlassian-transport';
import { JiraOutboxService, OutboxEventRecord, OutboxItemRecord, OutboxItemStatus } from './integrations/m26-outbox';
import { EvidenceEventRecord, EvidenceReferenceRecord, EvidenceReferenceService } from './integrations/m26-evidence';
import { ExecutionPlanRecord, ExecutionWorkflowService } from './integrations/m18-workflow';
import { ActualEventRecord, ActualEventType, ExecutionMonitoringService } from './services/m19-execution';
import { OutcomeVerificationService, VerifiedOutcomeRecord } from './services/m22-outcomes';
import { AdaptiveLearningService, ModelCandidateRecord, publishedDemandHistory } from './learning/m24-learning';
import type { WeeklyDemandObservation } from './engines/forecast/m10-forecasting';
import type { AuthorityScope } from './governance/m15-authority';
import type { CreatePolicyInput } from './services/m04-policies';
import type { AssumptionOverride, ScenarioType } from './services/m06-scenarios';
import type { LifecycleStage } from './lifecycle/m17-lifecycle';
import { AnalysisLatestPointer, AnalysisRecord, StoreAnalysisReader } from './analysis/analysis-record';
import { AnalysisPipelineService, StorePortfolioReader, collisionReaderOf, registryAnalysisSettings } from './analysis/analysis-pipeline';
import { ScenarioRecord, ScenarioService } from './services/m06-scenarios';
import type { CollisionReport } from './engines/collision/m11-collision';
import { FeasibilityGateService, GateEvidenceRecord } from './governance/feasibility-gate';

// ---------------------------------------------------------------------------------------------
// Composition root. Every resolver derives tenant, actor and roles server-side
// (resolveTenantContext: Forge invocation context + persisted M01 grants). No resolver reads
// identity or roles from its payload.
// ---------------------------------------------------------------------------------------------
const orgStore = new ForgeKvsTenantStore<OrgProfile>('org');
const grantStore = new ForgeKvsTenantStore<RoleGrantRecord>('grants');
const grantEventStore = new ForgeKvsTenantStore<GrantEventRecord>('grant-events');
const ruleStore = new ForgeKvsTenantStore<BusinessRuleRecord>('business-rules');
const ruleHistoryStore = new ForgeKvsTenantStore<BusinessRuleEvent>('business-rule-history');
const polStore = new ForgeKvsTenantStore<PolicyVersionRecord>('policy');
const batchStore = new ForgeKvsTenantStore<ReportBatch>('batches');
const snapStore = new ForgeKvsTenantStore<BusinessSnapshot>('snapshots');
const decStore = new ForgeKvsTenantStore<DecisionVersionRecord>('decisions');
const controlStore = new ForgeKvsTenantStore<ControlEvaluationRecord>('control-evaluations');
const approvalStore = new ForgeKvsTenantStore<ApprovalRecord>('approvals');
const approvalHistoryStore = new ForgeKvsTenantStore<ApprovalEvent>('approval-history');
const authorityStore = new ForgeKvsTenantStore<AuthorityLimitRecord>('approval-authority');
const lifecycleStore = new ForgeKvsTenantStore<DecisionLifecycleRecord>('lifecycle');
const lifecycleHistoryStore = new ForgeKvsTenantStore<LifecycleTransitionEvent>('lifecycle-history');
const parameterStore = new ForgeKvsTenantStore<ParameterSettingRecord>('parameters');
const parameterHistoryStore = new ForgeKvsTenantStore<ParameterChangeEvent>('parameter-history');
const passportStore = new ForgeKvsTenantStore<PassportAuditEvent>('passport');
const analysisStore = new ForgeKvsTenantStore<AnalysisRecord>('analyses');
const analysisPointerStore = new ForgeKvsTenantStore<AnalysisLatestPointer>('analysis-latest');
const scenarioStore = new ForgeKvsTenantStore<ScenarioRecord>('scenarios');

const orgService = new OrganisationService(orgStore);
const grantService = new RoleGrantService(grantStore, grantEventStore, orgService);
// Swetha 2026-12-18: activation governance comes from the approved M04 setting; with none approved,
// activation stays disabled.
const ruleRegistry = new BusinessRuleRegistryService(ruleStore, ruleHistoryStore, IMPLEMENTED_RULE_VERSIONS, activationModeReader(() => parameterService));
const policyService = new PolicyService(polStore);
const ingestionService = new IngestionService(batchStore, new ForgeKvsTenantStore<BatchIndexRecord>('batch-index'), new ForgeKvsTenantStore<BatchHistoryEvent>('batch-history'));
const sourceRegistryService = new SourceRegistryService(new ForgeKvsTenantStore<DataSourceRecord>('data-sources'));
const cashObligationService = new CashObligationService(
  new ForgeKvsTenantStore<CashObligationRecord>('cash-obligations'),
  new ForgeKvsTenantStore<NoAdditionalObligationsRecord>('no-additional-obligations'),
  new ForgeKvsTenantStore<PaymentScheduleRevisionRecord>('payment-revisions'),
);
// DEC-007 (decision 5) / Swetha 2026-12-18: D06 confirmation and the D05 meaning come only from the
// source or an approved per-source setting; freshness from the approved threshold.
// M20: the data head moves atomically with each publication of a newer (or same-dated) snapshot.
const twinService = new BusinessTwinService(snapStore, ingestionService, twinSettingsReader(() => parameterService), undefined, new ForgeKvsTenantStore<SnapshotHeadRecord>('snapshot-head'));
const decisionService = new DecisionIntakeService(decStore, new ForgeKvsTenantStore<DecisionVersionRecord>('decision-versions'));

const decisionReader = { getDecision: (tenantId: string, decisionId: string) => decStore.get(tenantId, decisionId) };
// DEC-007: the policy epoch is bumped atomically with each approved parameter change; M17 and the
// lifecycle reader use it to require independent revalidation of affected decisions.
const policyEpochStore = new ForgeKvsTenantStore<PolicyEpochRecord>('policy-epoch');
const policyEpochReader = new StorePolicyEpochReader(policyEpochStore);
// M15/M16 read the authoritative M17 position directly from its store (F-04).
// M20: one revalidation run per (decision version, data head); the data gate reads it by key.
const revalidationRunStore = new ForgeKvsTenantStore<RevalidationRunRecord>('revalidation-runs');
const dataRevalidationGate = new StoreDataRevalidationGate(revalidationRunStore, twinService);
const recoveryPlanStore = new ForgeKvsTenantStore<RecoveryPlanRecord>('recovery-plans');
const lifecycleReader = new StoreLifecycleReader(lifecycleStore, policyEpochReader, decisionReader, dataRevalidationGate);
// V0.3.1 C8: related-decision linkage (maker declares, checker confirms, detection raises potentials).
const linkService = new DecisionLinkService(
  new ForgeKvsTenantStore<DecisionLinkRecord>('decision-links'),
  { getDecision: decisionReader.getDecision, listDecisions: (tenantId: string) => decStore.listByTenant(tenantId) },
  lifecycleReader,
);
const controlsService = new ControlsService(
  controlStore,
  decisionReader,
  { listActivePolicies: async (tenantId: string) => (await polStore.listByTenant(tenantId)).filter((p) => p.status === 'ACTIVE') },
  // Workstream G: the collision report of the latest COMPLETE persisted analysis of the exact
  // decision version; none = the collision control fails closed. (Thunk: the pipeline is wired below.)
  { getCollisionReport: (tenantId: string, decisionId: string, decisionVersion: number): Promise<CollisionReport | null> => collisionReaderOf(analysisPipeline).getCollisionReport(tenantId, decisionId, decisionVersion) },
  linkService,
  // Swetha J: counterparty exposure limits (M04) against the pinned snapshot and active decisions.
  new CounterpartyExposureService({
    registry: () => parameterService,
    snapshots: { loadSnapshot: (tenantId: string, snapshotId: string) => twinService.loadSnapshot(tenantId, snapshotId) },
    portfolio: { otherCommitments: (tenantId: string, excludeDecisionId: string) => portfolioReader.otherCommitments(tenantId, excludeDecisionId) },
    decisions: decisionReader,
  }),
);
// V0.3 Q7: tiered, scoped, dated authority with delegation; every change is audited.
const authorityService = new AuthorityLimitService(authorityStore, new ForgeKvsTenantStore<AuthorityEvent>('approval-authority-history'), new ForgeKvsTenantStore<DelegationRecord>('approval-delegations'));
const approvalService = new ApprovalService(approvalStore, approvalHistoryStore, decisionReader, controlsService, authorityService, lifecycleReader, linkService);
// Workstream G / C4 / Swetha F: reservation and execution need a feasible latest persisted analysis.
const feasibilityGate: FeasibilityGateService = new FeasibilityGateService(
  new ForgeKvsTenantStore<GateEvidenceRecord>('feasibility-evidence'),
  { latest: (tenantId: string, decisionId: string, decisionVersion: number) => analysisPipeline.latest(tenantId, decisionId, decisionVersion) },
  decisionReader,
);
// Lines carry server-derived required dates and the approved `reservation.validity` (none = not configured).
const reservationAtomicStore = new ForgeEntityReservationStore();
const techProbeStore = new ForgeKvsTenantStore<TechProbeRecord>('tech-probes');
const reservationService = new ReservationLedgerService(reservationAtomicStore, approvalService, ruleRegistry, lifecycleReader, feasibilityGate, undefined, {
  decisions: decisionReader,
  validityEnd: async (tenantId: string, fromDate: string) => {
    const r = await resolveReservationValidityEnd(parameterService, tenantId, fromDate);
    return { ...(r.validUntil ? { validUntil: r.validUntil } : {}), ...(r.used[0] ? { ref: settingRefOf(r.used[0]) } : {}) };
  },
});
// V0.3.1 item 10: configurable parameters (M04). Approved changes are written to the Passport of
// every unexecuted decision, which is reported as needing revalidation.
const passportService = new DecisionPassportService(passportStore);
const parameterService = new ParameterRegistryService(parameterStore, parameterHistoryStore, new StoreRevalidationTargets(lifecycleStore, decisionReader), passportService, policyEpochStore);
const lifecycleService = new DecisionLifecycleService(lifecycleStore, lifecycleHistoryStore, {
  decisions: decisionReader,
  controls: controlsService,
  approvals: approvalService,
  reservations: reservationService,
  // VERIFIED needs an independent M22 outcome of exactly this version (owner/actuals from storage).
  outcomes: { hasVerifiedOutcome: (tenantId: string, decisionId: string, decisionVersion: number) => outcomeService.hasVerifiedOutcome(tenantId, decisionId, decisionVersion) },
  policyEpoch: policyEpochReader,
  // Workstream G: revalidation requires a persisted COMPLETE analysis under the current epoch.
  analyses: new StoreAnalysisReader(analysisStore),
  feasibility: feasibilityGate,
  // M20/M21: newer data needs revalidation before a hold or execution; only a linked recovery version is resubmitted.
  dataRevalidation: dataRevalidationGate,
  recovery: new StoreRecoveryLinkReader(recoveryPlanStore),
});
const scenarioService = new ScenarioService(scenarioStore, twinService);

// ---- Workstream J: Jira outbox (as the app), Confluence evidence (as the user), Rovo ----
// Paths are built only inside the transports, from fixed templates with escaped parameters.
const jiraAsApp: ProductRequest = async (path, init) => (await api.asApp().requestJira(assumeTrustedRoute(path), init)) as unknown as ProductResponse;
const confluenceAsUser: ProductRequest = async (path, init) => (await api.asUser().requestConfluence(assumeTrustedRoute(path), init)) as unknown as ProductResponse;
const confluenceAsApp: ProductRequest = async (path, init) => (await api.asApp().requestConfluence(assumeTrustedRoute(path), init)) as unknown as ProductResponse;
const outboxService = new JiraOutboxService(
  new ForgeKvsTenantStore<OutboxItemRecord>('jira-outbox'),
  new ForgeKvsTenantStore<OutboxEventRecord>('jira-outbox-history'),
  new ForgeJiraTransport(jiraAsApp),
);
const executionWorkflowService = new ExecutionWorkflowService(new ForgeKvsTenantStore<ExecutionPlanRecord>('execution-plans'), outboxService, lifecycleReader);
const evidenceService = new EvidenceReferenceService(
  new ForgeKvsTenantStore<EvidenceReferenceRecord>('evidence-refs'),
  new ForgeKvsTenantStore<EvidenceEventRecord>('evidence-history'),
  new ForgeConfluenceTransport(confluenceAsUser),
  decisionReader,
);
const rovoService = new RovoIntelligenceService(twinService, decisionService, {
  confirmations: new ForgeKvsTenantStore<RovoConfirmationRecord>('rovo-confirmations'),
  lifecycle: lifecycleReader,
  approvals: approvalService,
});

// ---- Execution actuals (M19), independent outcomes (M22), controlled learning (M24) ----
const actualsService = new ExecutionMonitoringService(new ForgeKvsTenantStore<ActualEventRecord>('actual-events'), lifecycleReader);
const outcomeService = new OutcomeVerificationService(
  new ForgeKvsTenantStore<VerifiedOutcomeRecord>('verified-outcomes'),
  { getDecision: decisionReader.getDecision, getVersion: (tenantId: string, decisionId: string, version: number) => decisionService.versionRecord(tenantId, decisionId, version) },
  actualsService,
  lifecycleReader,
);
const learningService = new AdaptiveLearningService(new ForgeKvsTenantStore<ModelCandidateRecord>('model-candidates'), {
  demandHistory: (tenantId: string, sku: string, locationId: string) => publishedDemandHistory(ingestionService, tenantId, sku, locationId),
  outcome: (tenantId: string, outcomeId: string) => outcomeService.getOutcomeById(tenantId, outcomeId),
  forecastSettings: async (tenantId: string, sku: string, locationId: string) => (await resolveForecastSettings(parameterService, tenantId, { sku, locationId })).settings,
  rules: (tenantId: string) => ruleRegistry.loadSnapshot(tenantId),
});
// Other decisions' holds (M16) and in-flight proposals (M17/M05), shared by M02 analysis and M13 exposure.
const portfolioReader: StorePortfolioReader = new StorePortfolioReader(lifecycleStore, decisionReader, reservationService);
// Workstream G: the only writer of analysis records. Settings come from approved M04 parameters and
// the activated M01 profile; other decisions' holds and proposals from M17/M16/M05.
const analysisPipeline: AnalysisPipelineService = new AnalysisPipelineService({
  analyses: analysisStore,
  pointers: analysisPointerStore,
  decisions: decisionReader,
  snapshots: { loadSnapshot: (tenantId: string, snapshotId: string) => twinService.loadSnapshot(tenantId, snapshotId) },
  rules: ruleRegistry,
  epochs: policyEpochReader,
  settings: registryAnalysisSettings(() => parameterService, orgService),
  portfolio: portfolioReader,
  scenarios: { getScenario: (tenantId: string, scenarioId: string) => scenarioStore.get(tenantId, scenarioId) },
  // M20/M21: the decision's own lines and actuals, so a run analyses its remaining scope.
  execution: {
    ownLines: (tenantId: string, decisionId: string) => reservationService.getDecisionHolds(tenantId, decisionId),
    actuals: (tenantId: string, decisionId: string) => actualsService.eventsFor(tenantId, decisionId),
  },
});
// M20 continuous revalidation and M21 recovery (user-triggered by independent checkers / makers).
const revalidationService = new ContinuousRevalidationService({
  runs: revalidationRunStore,
  lifecycle: lifecycleStore,
  twin: twinService,
  decisions: decisionReader,
  analyses: analysisPipeline,
  transitions: lifecycleService,
  tolerance: async (tenantId: string) => {
    const r = await resolveRevalidationTolerance(parameterService, tenantId);
    return { ...(r.tolerance ? { tolerance: r.tolerance } : {}), ...(r.used[0] ? { ref: settingRefOf(r.used[0]) } : {}) };
  },
});
const recoveryService = new DecisionRecoveryService({
  plans: recoveryPlanStore,
  lifecycle: lifecycleStore,
  decisions: { getDecision: decisionReader.getDecision, getVersion: (tenantId: string, decisionId: string, version: number) => decisionService.versionRecord(tenantId, decisionId, version) },
  twin: twinService,
  reservations: reservationService,
  actuals: actualsService,
  staleRun: async (tenantId: string, decisionId: string, decisionVersion: number) =>
    (await revalidationRunStore.listByTenant(tenantId)).filter((r) => r.decisionId === decisionId && r.decisionVersion === decisionVersion && r.outcome === 'STALE').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.runId,
  transitions: lifecycleService,
});

/**
 * Platform check used only to bootstrap the first tenant ADMIN.
 *
 * F-17 — what this actually checks: `ADMINISTER` is the Jira global "Administer Jira" permission
 * (held by jira-administrators and any group granted it). It is NOT Atlassian organisation admin
 * or site admin. This is a deliberate, documented choice: the first Diffluent ADMIN is any Jira
 * administrator of this installation, and only one bootstrap can ever succeed per tenant
 * (create-only marker, F-13). Governance roles still require a second ADMIN (F-11).
 */
const jiraSiteAdminVerifier: SiteAdminVerifier = {
  async isSiteAdministrator() {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
    if (!res.ok) return false;
    const body = (await res.json()) as { permissions?: { ADMINISTER?: { havePermission?: boolean } } };
    return body.permissions?.ADMINISTER?.havePermission === true;
  },
};

type Payload = Record<string, unknown> | undefined;

function requiredString(payload: Payload, field: string): string {
  const v = payload?.[field];
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new DiffluentError('VALIDATION_ERROR', `${field} is required.`);
  }
  return v.trim();
}

function optionalString(payload: Payload, field: string): string | undefined {
  const v = payload?.[field];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new DiffluentError('VALIDATION_ERROR', `${field} must be a string.`);
  return v.trim();
}

function requiredInt(payload: Payload, field: string): number {
  const v = payload?.[field];
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
    throw new DiffluentError('VALIDATION_ERROR', `${field} must be an integer.`);
  }
  return v;
}

function optionalInt(payload: Payload, field: string): number | undefined {
  return payload?.[field] === undefined ? undefined : requiredInt(payload, field);
}

/** Runs a handler with a server-derived context; identity failures and validation errors become Results. */
function defineAuthed<T>(name: string, handler: (auth: TenantContext, payload: Payload) => Promise<Result<T>>): void {
  resolver.define(name, async ({ payload, context }) => {
    const traceId = newTraceId();
    try {
      const auth = await resolveTenantContext(context as ForgeInvocationContext, grantService);
      return await handler(auth, payload as Payload);
    } catch (err) {
      return errorToResult<T>(err, traceId);
    }
  });
}

const resolver = new Resolver();

// ---- Identity & access (M01) ----
defineAuthed('whoAmI', async (auth) => ({
  ok: true,
  data: { actorAccountId: auth.actorAccountId, roles: auth.roles },
  version: 1,
  traceId: newTraceId(),
}));

resolver.define('bootstrapTenantAdmin', async ({ context }) => {
  const traceId = newTraceId();
  try {
    return await grantService.bootstrapTenantAdmin(extractTrustedIdentity(context as ForgeInvocationContext), jiraSiteAdminVerifier);
  } catch (err) {
    return errorToResult(err, traceId);
  }
});

defineAuthed('grantRole', async (auth, p) =>
  grantService.grantRole(
    auth,
    {
      targetActorId: requiredString(p, 'targetActorId'),
      role: requiredString(p, 'role') as Role,
      scopeUnitIds: Array.isArray(p?.scopeUnitIds) ? (p.scopeUnitIds as unknown[]).map(String) : [],
      orgId: optionalString(p, 'orgId'),
    },
    optionalString(p, 'idempotencyKey'),
  ),
);

// F-11: governance-role grants (BUSINESS_RULE_OWNER, TECHNICAL_OWNER) need a second ADMIN.
defineAuthed('confirmRoleGrant', async (auth, p) =>
  grantService.confirmGrant(auth, { targetActorId: requiredString(p, 'targetActorId'), role: requiredString(p, 'role') as Role }, requiredInt(p, 'expectedVersion')),
);

defineAuthed('revokeRole', async (auth, p) =>
  grantService.revokeRole(auth, { targetActorId: requiredString(p, 'targetActorId'), role: requiredString(p, 'role') as Role }, requiredInt(p, 'expectedVersion')),
);

defineAuthed('listGrants', async (auth) => grantService.listGrants(auth));

// ---- Business-rule governance (A2) ----
defineAuthed('getBusinessRuleStatus', async (auth) => ruleRegistry.getStatus(auth));

defineAuthed('recordBusinessRuleDecision', async (auth, p) =>
  ruleRegistry.recordDecision(
    auth,
    {
      ruleId: requiredString(p, 'ruleId') as BusinessRuleId,
      ruleVersion: requiredString(p, 'ruleVersion'),
      decision: requiredString(p, 'decision') as 'APPROVED' | 'REJECTED' | 'AMENDMENT_REQUESTED',
      evidenceRef: requiredString(p, 'evidenceRef'),
      notes: optionalString(p, 'notes'),
    },
    requiredInt(p, 'expectedVersion'),
  ),
);

// F-11: BL04/BL07 become effective only after a separate TECHNICAL_OWNER records acceptance.
defineAuthed('recordTechnicalAcceptance', async (auth, p) =>
  ruleRegistry.recordTechnicalAcceptance(
    auth,
    { ruleId: requiredString(p, 'ruleId') as BusinessRuleId, ruleVersion: requiredString(p, 'ruleVersion'), verificationRef: requiredString(p, 'verificationRef') },
    requiredInt(p, 'expectedVersion'),
  ),
);

// V0.3.1 (C9): activation is a separate, explicit act by the business-rule owner.
defineAuthed('activateBusinessRule', async (auth, p) =>
  ruleRegistry.activate(
    auth,
    { ruleId: requiredString(p, 'ruleId') as BusinessRuleId, ruleVersion: requiredString(p, 'ruleVersion'), evidenceRef: requiredString(p, 'evidenceRef') },
    requiredInt(p, 'expectedVersion'),
  ),
);

defineAuthed('revokeBusinessRule', async (auth, p) =>
  ruleRegistry.revoke(auth, requiredString(p, 'ruleId') as BusinessRuleId, requiredString(p, 'reason'), requiredString(p, 'evidenceRef'), requiredInt(p, 'expectedVersion')),
);

defineAuthed('batchApproveBusinessRules', async (auth, p) =>
  ruleRegistry.batchApprove(auth, {
    ruleIds: Array.isArray(p?.ruleIds) ? (p.ruleIds as unknown[]).map((r) => String(r) as BusinessRuleId) : [],
    ruleVersion: requiredString(p, 'ruleVersion'),
    evidenceRef: requiredString(p, 'evidenceRef'),
    notes: optionalString(p, 'notes'),
  }),
);

defineAuthed('batchTechnicalAcceptBusinessRules', async (auth, p) =>
  ruleRegistry.batchRecordTechnicalAcceptance(auth, {
    ruleIds: Array.isArray(p?.ruleIds) ? (p.ruleIds as unknown[]).map((r) => String(r) as BusinessRuleId) : undefined,
    verificationRef: requiredString(p, 'verificationRef'),
  }),
);

defineAuthed('activateAllEligibleRules', async (auth, p) =>
  ruleRegistry.activateAllEligible(auth, { evidenceRef: optionalString(p, 'evidenceRef') }),
);

defineAuthed('runTechnicalPlatformVerification', async (auth) =>
  runTechnicalPlatformVerification(auth, {
    probeStore: techProbeStore,
    reservationStore: reservationAtomicStore,
    policyEpochCurrent: (tenantId) => policyEpochReader.currentEpoch(tenantId),
    rovoPing,
    jiraRequest: jiraAsApp,
    confluenceRequest: confluenceAsUser,
    confluenceAppRequest: confluenceAsApp,
  }),
);

// ---- Consolidated Config, Bulk Ingestion, Readiness & Pending Inbox (Amendment v0.3 P0) ----
defineAuthed('batchProposeParameters', async (auth, p) => {
  const rawItems = Array.isArray(p?.items) ? (p.items as Payload[]) : [];
  const items = rawItems.map((it) => ({
    key: requiredString(it, 'key'),
    scope: parameterScope(it),
    value: parameterValue(it),
    reason: requiredString(it, 'reason'),
    evidenceRef: requiredString(it, 'evidenceRef'),
  }));
  return parameterService.batchPropose(auth, items);
});

defineAuthed('batchApproveParameters', async (auth, p) => {
  const rawItems = Array.isArray(p?.items) ? (p.items as Payload[]) : undefined;
  const items = rawItems?.map((it) => ({ key: requiredString(it, 'key'), scope: parameterScope(it) }));
  return parameterService.batchApprove(auth, items);
});

defineAuthed('getCsvSchemas', async () => ({
  ok: true,
  data: getCsvSchemas(),
  version: 1,
  traceId: newTraceId(),
}));

defineAuthed('batchStageCsvBatches', async (auth, p) => {
  const rawItems = Array.isArray(p?.items) ? (p.items as Payload[]) : [];
  const items = rawItems.map((it) => ({
    batchId: optionalString(it, 'batchId'),
    reportType: requiredString(it, 'reportType') as ReportType,
    asOf: requiredString(it, 'asOf'),
    csvContent: requiredString(it, 'csvContent'),
    sourceId: optionalString(it, 'sourceId'),
  }));
  return ingestionService.batchStageCsvUploads(auth, { items });
});

defineAuthed('batchPublishBatches', async (auth, p) => {
  const batchIds = Array.isArray(p?.batchIds) ? (p.batchIds as unknown[]).map(String) : undefined;
  return ingestionService.batchPublishBatches(auth, { batchIds });
});

defineAuthed('checkAnalysisReadiness', async (auth, p) => {
  const traceId = newTraceId();
  const [rulesRes, paramsRes, head] = await Promise.all([
    ruleRegistry.getStatus(auth),
    parameterService.listParameters(auth),
    twinService.getHead(auth.tenantId),
  ]);
  const blockers: { readonly area: string; readonly key: string; readonly message: string; readonly group: string; readonly section: string }[] = [];

  if (rulesRes.ok) {
    for (const r of rulesRes.data) {
      if (!r.active) {
        blockers.push({ area: 'Business rule', key: r.ruleId, message: `${r.ruleId} is ${r.stage}: ${r.blockers.join('; ')}`, group: 'INPUTS', section: 'Business rules' });
      }
    }
  }
  const requiredParams = ['cash.minimumBuffer', 'stock.safetyStockPolicy', 'stock.planningHorizon', 'fx.maxRateAge', 'repair.rankingOrder', 'reservation.validity', 'governance.ruleActivationMode'];
  const missingParameters: string[] = [];
  if (paramsRes.ok) {
    for (const k of requiredParams) {
      const entry = paramsRes.data.find((x) => x.definition.key === k);
      const isSet = Boolean(entry && (entry.definition.approvedDefault !== undefined || entry.settings.some((s) => s.active !== undefined)));
      if (!isSet) {
        missingParameters.push(k);
        blockers.push({ area: 'Configuration', key: k, message: `${k} is not configured.`, group: 'INPUTS', section: 'Configuration' });
      }
    }
  }
  if (!head) {
    blockers.push({ area: 'Business Twin', key: 'snapshot', message: 'No published business snapshot exists yet.', group: 'INPUTS', section: 'Snapshots' });
  }
  const decisionId = optionalString(p, 'decisionId');
  let decisionStatus: string | undefined;
  if (decisionId) {
    const dec = await decisionService.getDecision(auth, decisionId);
    if (!dec.ok) blockers.push({ area: 'Decision', key: decisionId, message: `Decision ${decisionId} not found.`, group: 'DECISION', section: 'Decisions' });
    else decisionStatus = dec.data.status;
  }
  return {
    ok: true,
    data: {
      ready: blockers.length === 0,
      blockers,
      missingParameters,
      snapshotHead: head,
      activeRules: rulesRes.ok ? rulesRes.data.filter((r) => r.active).map((r) => r.ruleId) : [],
      ...(decisionStatus ? { decisionStatus } : {}),
    },
    version: 1,
    traceId,
  };
});

defineAuthed('listMyPendingActions', async (auth) => {
  const traceId = newTraceId();
  const items: { readonly id: string; readonly kind: string; readonly title: string; readonly detail: string; readonly group: string; readonly section: string; readonly priority: 'HIGH' | 'MEDIUM' }[] = [];

  if (auth.roles.includes('CHECKER') || auth.roles.includes('ADMIN')) {
    const batches = await ingestionService.listBatches(auth);
    if (batches.ok) {
      for (const b of batches.data) {
        if (b.status === 'STAGED' && b.actorId !== auth.actorAccountId) {
          items.push({ id: `batch:${b.id}`, kind: 'DATA_PUBLISH', title: `Publish batch ${b.id}`, detail: `${b.reportType} · ${b.validRows.length} valid rows`, group: 'INPUTS', section: 'Data batches', priority: 'MEDIUM' });
        }
      }
    }
  }
  if (auth.roles.includes('BUSINESS_RULE_OWNER')) {
    const params = await parameterService.listParameters(auth);
    if (params.ok) {
      for (const p of params.data) {
        for (const s of p.settings) {
          if (s.pending && s.pending.proposedBy !== auth.actorAccountId) {
            items.push({ id: `param:${p.definition.key}:${s.scopeKey}`, kind: 'PARAMETER_APPROVAL', title: `Approve parameter ${p.definition.key}`, detail: `Scope ${s.scopeKey} · proposed by ${s.pending.proposedBy}`, group: 'INPUTS', section: 'Configuration', priority: 'HIGH' });
          }
        }
      }
    }
  }
  const rules = await ruleRegistry.getStatus(auth);
  if (rules.ok) {
    for (const r of rules.data) {
      if (r.active) continue;
      if (r.status !== 'APPROVED' && auth.roles.includes('BUSINESS_RULE_OWNER')) {
        items.push({ id: `rule-app:${r.ruleId}`, kind: 'RULE_APPROVAL', title: `Approve business rule ${r.ruleId}`, detail: r.blockers.join('; '), group: 'INPUTS', section: 'Business rules', priority: 'HIGH' });
      } else if (r.technicalAcceptancePending && auth.roles.includes('TECHNICAL_OWNER') && r.decidedBy !== auth.actorAccountId) {
        items.push({ id: `rule-tech:${r.ruleId}`, kind: 'RULE_TECH_ACCEPTANCE', title: `Technical acceptance for ${r.ruleId}`, detail: r.technicalPrerequisite ?? 'verification', group: 'INPUTS', section: 'Business rules', priority: 'HIGH' });
      } else if (r.status === 'APPROVED' && !r.technicalAcceptancePending && auth.roles.includes('BUSINESS_RULE_OWNER')) {
        items.push({ id: `rule-act:${r.ruleId}`, kind: 'RULE_ACTIVATION', title: `Activate rule ${r.ruleId}`, detail: r.blockers.join('; '), group: 'INPUTS', section: 'Business rules', priority: 'HIGH' });
      }
    }
  }
  const rovo = await rovoService.listMyConfirmations(auth);
  if (rovo.ok) {
    for (const c of rovo.data) {
      if (!c.expired) items.push({ id: `rovo:${c.id}`, kind: 'ROVO_CONFIRMATION', title: `Confirm Rovo request ${c.action}`, detail: `Expires ${c.expiresAt}`, group: 'DECISION', section: 'Rovo requests', priority: 'HIGH' });
    }
  }
  const decs = await decisionService.listDecisions(auth);
  if (decs.ok) {
    for (const d of decs.data) {
      const lc = await lifecycleService.getState(auth, d.decisionId);
      const stage = lc.ok ? lc.data.stage : 'DRAFT';
      const isMaker = decisionMakerIds(d).includes(auth.actorAccountId);
      // REJECTED / CANCELLED / EXPIRED / COMPLETED / VERIFIED / CLOSED are concluded (never pending rework)
      if (stage === 'REVISION_REQUESTED' && isMaker) {
        items.push({ id: `dec-rev:${d.decisionId}`, kind: 'DECISION_REVISION', title: `Revise returned decision ${d.decisionId}`, detail: 'Awaiting revised decision', group: 'DECISION', section: 'Decisions', priority: 'HIGH' });
      } else if ((stage === 'REVIEW' || stage === 'PENDING_APPROVAL') && !isMaker && (auth.roles.includes('CHECKER') || auth.roles.includes('APPROVER'))) {
        items.push({ id: `dec-appr:${d.decisionId}`, kind: 'DECISION_APPROVAL', title: `Review / decide ${d.decisionId} v${d.recordVersion}`, detail: `Stage: ${stage}`, group: 'APPROVAL', section: 'Controls', priority: 'HIGH' });
      }
    }
  }
  return { ok: true, data: items, version: 1, traceId };
});

defineAuthed('publishReportToConfluence', async (auth, p) => {
  const traceId = newTraceId();
  try {
    requireAnyRole(auth, ['MAKER', 'CHECKER', 'APPROVER', 'ADMIN', 'BUSINESS_RULE_OWNER']);
    const spaceId = requiredString(p, 'spaceId');
    const title = requiredString(p, 'title');
    const summary = requiredString(p, 'summary');
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<h2>${esc(title)}</h2><p>${esc(summary)}</p><p><em>Published from Diffluent by ${esc(auth.actorAccountId)}</em></p>`;
    const transport = new ForgeConfluenceTransport(confluenceAsUser);
    const page = await transport.publishPage(spaceId, title, html);
    return { ok: true, data: page, version: 1, traceId };
  } catch (err) {
    return errorToResult(err, traceId);
  }
});

defineAuthed('listSelectorOptions', async (auth, p) => {
  const traceId = newTraceId();
  const snapId = optionalString(p, 'snapshotId') ?? (await twinService.getHead(auth.tenantId))?.snapshotId;
  const skus = new Set<string>();
  const suppliers = new Set<string>();
  const customers = new Set<string>();
  const locations = new Set<string>();
  const departments = new Set<string>();
  const legalEntities = new Set<string>();
  const skuDefaults: Record<string, { unit?: string; currency?: string; locationId?: string }> = {};
  if (snapId) {
    const loadedSnap = await twinService.loadSnapshot(auth.tenantId, snapId);
    for (const pos of loadedSnap ? loadedSnap.positions : []) {
      if (pos.sku) {
        skus.add(pos.sku);
        const cur = skuDefaults[pos.sku] ?? {};
        if (!cur.unit && pos.unit) cur.unit = pos.unit;
        if (!cur.currency && pos.currency) cur.currency = pos.currency;
        if (!cur.locationId && pos.locationId) cur.locationId = pos.locationId;
        skuDefaults[pos.sku] = cur;
      }
      if (pos.counterpartyId?.startsWith('SUPPLIER.')) suppliers.add(pos.counterpartyId.slice('SUPPLIER.'.length));
      if (pos.counterpartyId?.startsWith('CUSTOMER.')) customers.add(pos.counterpartyId.slice('CUSTOMER.'.length));
      if (pos.locationId) locations.add(pos.locationId);
      if (pos.departmentId) departments.add(pos.departmentId);
      if (pos.legalEntityId) legalEntities.add(pos.legalEntityId);
    }
  }
  const sourceMap = new Map<string, { sourceId: string; name: string; reportType: string }>();
  const regSources = await sourceRegistryService.listSources(auth);
  if (!regSources.ok) return regSources;
  for (const s of regSources.data) sourceMap.set(s.sourceId, { sourceId: s.sourceId, name: s.name, reportType: s.reportType });
  const batches = await ingestionService.listBatches(auth);
  if (!batches.ok) return batches;
  for (const b of batches.data) {
    const sid = b.sourceId ?? b.sourceRef;
    if (sid && !sourceMap.has(sid)) {
      sourceMap.set(sid, { sourceId: sid, name: b.sourceId ? b.sourceId : `${b.reportType} (${b.sourceRef})`, reportType: b.reportType });
    }
  }
  const decs = await decisionService.listDecisions(auth);
  const decisions = decs.ok ? decs.data.map((d) => ({ decisionId: d.decisionId, title: d.title, version: d.recordVersion, status: d.status })) : [];
  if (decs.ok) {
    for (const d of decs.data) if (d.legalEntityId) legalEntities.add(d.legalEntityId);
  }
  return {
    ok: true,
    data: {
      snapshotId: snapId ?? null,
      skus: [...skus].sort(),
      suppliers: [...suppliers].sort(),
      customers: [...customers].sort(),
      locations: [...locations].sort(),
      departments: [...departments].sort(),
      legalEntities: [...legalEntities].sort(),
      sources: [...sourceMap.values()].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
      skuDefaults,
      decisions,
    },
    version: 1,
    traceId,
  };
});

// ---- Related-decision linkage (M05, V0.3.1 C8) ----
defineAuthed('scanDecisionLinks', async (auth, p) => linkService.scanDecision(auth, requiredString(p, 'decisionId')));
defineAuthed('listDecisionLinks', async (auth, p) => linkService.listLinks(auth, requiredString(p, 'decisionId')));
defineAuthed('reviewDecisionLink', async (auth, p) =>
  linkService.reviewLink(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      linkedDecisionId: requiredString(p, 'linkedDecisionId'),
      outcome: requiredString(p, 'outcome') as 'CONFIRMED' | 'REJECTED',
      reason: requiredString(p, 'reason'),
      basis: optionalString(p, 'basis') as LinkBasis | undefined,
      reference: optionalString(p, 'reference'),
    },
    requiredInt(p, 'expectedVersion'),
  ),
);

// ---- Configurable parameters (M04, V0.3.1 item 10) ----
function parameterScope(p: Payload): ParameterScope {
  return {
    locationId: optionalString(p, 'locationId'),
    sku: optionalString(p, 'sku'),
    sourceId: optionalString(p, 'sourceId'),
    counterpartyId: optionalString(p, 'counterpartyId'),
    currency: optionalString(p, 'currency'),
    jurisdiction: optionalString(p, 'jurisdiction'),
  };
}
function parameterValue(p: Payload): ParameterValue {
  // Shape and bounds are validated against the catalogue by the service.
  const v = p?.['value'];
  if (!v || typeof v !== 'object') throw new DiffluentError('VALIDATION_ERROR', 'value must be an object.');
  const rec = v as Record<string, unknown>;
  if (rec['kind'] === 'MONEY' && rec['amount'] !== undefined && rec['amountMinor'] === undefined) {
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(rec['amount']).trim());
    if (!m) throw new DiffluentError('VALIDATION_ERROR', 'MONEY amount must be a non-negative decimal with at most 2 decimal places.');
    const minor = `${m[1]!}${(m[2] ?? '').padEnd(2, '0')}`;
    const { amount: _ignored, ...rest } = rec;
    return { ...rest, amountMinor: minor } as unknown as ParameterValue;
  }
  return v as ParameterValue;
}
defineAuthed('listParameters', async (auth) => parameterService.listParameters(auth));
defineAuthed('getParameterHistory', async (auth, p) => parameterService.getHistory(auth, requiredString(p, 'key'), parameterScope(p)));
defineAuthed('proposeParameterChange', async (auth, p) =>
  parameterService.proposeChange(
    auth,
    { key: requiredString(p, 'key'), scope: parameterScope(p), value: parameterValue(p), reason: requiredString(p, 'reason'), evidenceRef: requiredString(p, 'evidenceRef') },
    requiredInt(p, 'expectedVersion'),
  ),
);
defineAuthed('approveParameterChange', async (auth, p) =>
  parameterService.approveChange(auth, { key: requiredString(p, 'key'), scope: parameterScope(p) }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('rejectParameterChange', async (auth, p) =>
  parameterService.rejectChange(auth, { key: requiredString(p, 'key'), scope: parameterScope(p), reason: requiredString(p, 'reason') }, requiredInt(p, 'expectedVersion')),
);

// ---- Policy-change revalidation (M17, DEC-007 decision 3 / K) ----
defineAuthed('getDecisionRevalidationStatus', async (auth, p) => lifecycleService.getRevalidationStatus(auth, requiredString(p, 'decisionId')));
defineAuthed('recordDecisionRevalidation', async (auth, p) =>
  lifecycleService.recordRevalidation(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      analysisRef: requiredString(p, 'analysisRef'),
      policyEpoch: requiredInt(p, 'policyEpoch'),
    },
    requiredInt(p, 'expectedVersion'),
  ),
);

// ---- Analysis pipeline (Workstream G) ----
defineAuthed('runAnalysis', async (auth, p) => {
  const decisionId = requiredString(p, 'decisionId');
  const decisionVersion = requiredInt(p, 'decisionVersion');
  const res = await analysisPipeline.runAnalysis(
    auth,
    {
      decisionId,
      decisionVersion,
      scenarioIds: Array.isArray(p?.scenarioIds) ? (p.scenarioIds as unknown[]).map(String) : [],
    },
    optionalString(p, 'idempotencyKey'),
  );
  if (res.ok) {
    const d = await decisionService.getDecision(auth, decisionId);
    if (d.ok && d.data.status === 'SUBMITTED' && d.data.recordVersion === decisionVersion) {
      await lifecycleService.reconcileSubmitted(auth, decisionId, decisionVersion, true);
    }
  }
  return res;
});
defineAuthed('getAnalysis', async (auth, p) => analysisPipeline.getAnalysis(auth, requiredString(p, 'analysisId')));
defineAuthed('getLatestAnalysis', async (auth, p) => analysisPipeline.getLatestAnalysis(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('listAnalyses', async (auth, p) => analysisPipeline.listAnalyses(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('compareAnalyses', async (auth, p) =>
  analysisPipeline.compareAnalyses(auth, Array.isArray(p?.analysisIds) ? (p.analysisIds as unknown[]).map(String) : []),
);
defineAuthed('getFeasibilityEvidence', async (auth, p) => feasibilityGate.getEvidence(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('assignResidualShortage', async (auth, p) =>
  feasibilityGate.assignResidualShortage(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      ownerId: requiredString(p, 'ownerId'),
      trackingRef: requiredString(p, 'trackingRef'),
      residualUnits: requiredInt(p, 'residualUnits'),
    },
    requiredInt(p, 'expectedVersion'),
  ),
);
defineAuthed('confirmReceiptDependencies', async (auth, p) =>
  feasibilityGate.confirmReceiptDependencies(
    auth,
    { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion'), evidenceRef: requiredString(p, 'evidenceRef') },
    requiredInt(p, 'expectedVersion'),
  ),
);

// ---- Organisation (M01) ----
defineAuthed('saveOrgDraft', async (auth, p) =>
  orgService.createOrUpdateDraft(
    auth,
    {
      id: requiredString(p, 'id'),
      name: requiredString(p, 'name'),
      industry: requiredString(p, 'industry'),
      baseCurrency: optionalString(p, 'baseCurrency'),
      timezone: optionalString(p, 'timezone'),
      fiscalStart: optionalString(p, 'fiscalStart'),
      units: Array.isArray(p?.units) ? (p.units as OrgUnit[]) : undefined,
    },
    optionalInt(p, 'expectedVersion'),
    optionalString(p, 'idempotencyKey'),
  ),
);

defineAuthed('getOrgProfile', async (auth, p) => orgService.getProfile(auth, requiredString(p, 'orgId')));

defineAuthed('activateOrgProfile', async (auth, p) =>
  orgService.activateProfile(auth, requiredString(p, 'orgId'), requiredInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey')),
);

// ---- Business data (M03 / M02) ----
defineAuthed('stageCsvBatch', async (auth, p) =>
  ingestionService.stageCsvUpload(auth, {
    batchId: requiredString(p, 'batchId'),
    reportType: requiredString(p, 'reportType') as Exclude<ReportType, 'MANUAL_CAPACITY'>,
    asOf: requiredString(p, 'asOf'),
    csvContent: requiredString(p, 'csvContent'),
    sourceId: optionalString(p, 'sourceId'),
  }, optionalString(p, 'idempotencyKey')),
);

defineAuthed('publishSnapshot', async (auth, p) =>
  twinService.publishSnapshot(auth, { snapshotId: requiredString(p, 'snapshotId'), asOf: requiredString(p, 'asOf') }),
);

// ---- Designated Data Sources (M03, Swetha 2026-12-19 #2) ----
defineAuthed('registerSourceDraft', async (auth, p) =>
  sourceRegistryService.registerDraft(
    auth,
    {
      sourceId: requiredString(p, 'sourceId'),
      name: requiredString(p, 'name'),
      reportType: requiredString(p, 'reportType') as ReportType,
      confirmationPolicy: requiredString(p, 'confirmationPolicy') as SourceConfirmationPolicy,
    },
    optionalInt(p, 'expectedVersion'),
  ),
);

defineAuthed('approveDataSource', async (auth, p) =>
  sourceRegistryService.approveSource(
    auth,
    requiredString(p, 'sourceId'),
    requiredString(p, 'evidenceRef'),
    requiredInt(p, 'expectedVersion'),
  ),
);

defineAuthed('getDataSource', async (auth, p) =>
  sourceRegistryService.getSource(auth, requiredString(p, 'sourceId')),
);

defineAuthed('listDataSources', async (auth) =>
  sourceRegistryService.listSources(auth),
);

// ---- Cash Obligations & Payment Schedule Revisions (M03, Swetha 2026-12-19 #5, #6, #7) ----
defineAuthed('recordCashObligation', async (auth, p) =>
  cashObligationService.recordObligation(auth, {
    obligationId: requiredString(p, 'obligationId'),
    category: requiredString(p, 'category') as ObligationCategory,
    description: requiredString(p, 'description'),
    amountMinor: requiredInt(p, 'amountMinor'),
    currency: requiredString(p, 'currency'),
    dueDate: optionalString(p, 'dueDate'),
    expectedDate: optionalString(p, 'expectedDate'),
    confirmedPaymentDate: optionalString(p, 'confirmedPaymentDate'),
    authorisationDate: optionalString(p, 'authorisationDate'),
    paidMinor: requiredInt(p, 'paidMinor'),
    outstandingMinor: requiredInt(p, 'outstandingMinor'),
    paymentStatus: requiredString(p, 'paymentStatus') as 'UNPAID' | 'PARTIAL' | 'PAID',
    recurrence: requiredString(p, 'recurrence') as ObligationRecurrence,
    evidenceIds: Array.isArray(p?.evidenceIds) ? (p.evidenceIds as unknown[]).map(String) : [],
    relatedObligationIds: Array.isArray(p?.relatedObligationIds) ? (p.relatedObligationIds as unknown[]).map(String) : [],
    creditNoteId: optionalString(p, 'creditNoteId'),
    linkedSupplierInvoiceId: optionalString(p, 'linkedSupplierInvoiceId'),
  }),
);

defineAuthed('confirmNoAdditionalObligations', async (auth, p) =>
  cashObligationService.confirmNoAdditionalObligations(auth, requiredString(p, 'asOf'), requiredString(p, 'note')),
);

defineAuthed('proposePaymentRevision', async (auth, p) =>
  cashObligationService.proposePaymentRevision(auth, {
    revisionId: requiredString(p, 'revisionId'),
    invoiceOrObligationId: requiredString(p, 'invoiceOrObligationId'),
    originalDueDate: requiredString(p, 'originalDueDate'),
    previousDate: requiredString(p, 'previousDate'),
    revisedDate: requiredString(p, 'revisedDate'),
    amountMinor: requiredInt(p, 'amountMinor'),
    currency: requiredString(p, 'currency'),
    reason: requiredString(p, 'reason'),
    evidenceIds: Array.isArray(p?.evidenceIds) ? (p.evidenceIds as unknown[]).map(String) : [],
    supplierAgreed: requiredString(p, 'supplierAgreed') === 'true',
    effectiveDate: requiredString(p, 'effectiveDate'),
  }),
);

defineAuthed('validatePaymentRevision', async (auth, p) =>
  cashObligationService.validatePaymentRevision(auth, requiredString(p, 'revisionId'), requiredInt(p, 'expectedVersion')),
);

defineAuthed('listCashObligations', async (auth) =>
  cashObligationService.listObligations(auth),
);

defineAuthed('listPaymentRevisions', async (auth) =>
  cashObligationService.listPaymentRevisions(auth),
);

defineAuthed('getNoAdditionalObligations', async (auth, p) =>
  cashObligationService.getNoAdditionalObligations(auth, requiredString(p, 'asOf')),
);

// ---- Decisions (M05) ----
defineAuthed('saveDecisionDraft', async (auth, p) => {
  const unitPriceMinor = requiredInt(p, 'unitPriceMinor');
  return decisionService.createOrUpdateDraft(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      typeKey: requiredString(p, 'typeKey'),
      title: requiredString(p, 'title'),
      objective: requiredString(p, 'objective'),
      departmentId: requiredString(p, 'departmentId'),
      snapshotId: requiredString(p, 'snapshotId'),
      sku: requiredString(p, 'sku'),
      supplierId: requiredString(p, 'supplierId'),
      quantity: requiredString(p, 'quantity'),
      unit: requiredString(p, 'unit'),
      unitPriceMinor,
      currency: requiredString(p, 'currency'),
      deliveryDate: optionalString(p, 'deliveryDate'),
      locationId: optionalString(p, 'locationId'),
      legalEntityId: optionalString(p, 'legalEntityId'),
      fxContractRef: optionalString(p, 'fxContractRef'),
      // Integer minor-unit components; validated by M05 (omit when unknown).
      landedCost: p?.landedCost && typeof p.landedCost === 'object' ? (p.landedCost as LandedCost) : undefined,
      payments: Array.isArray(p?.payments) ? (p.payments as PaymentScheduleItem[]) : undefined,
      evidenceIds: Array.isArray(p?.evidenceIds) ? (p.evidenceIds as unknown[]).map(String) : [],
      // Shapes are validated by M05 (basis allow-list, non-empty reference, no self-link).
      declaredLinks: Array.isArray(p?.declaredLinks) ? (p.declaredLinks as DeclaredDecisionLink[]) : undefined,
      requestRef: optionalString(p, 'requestRef'),
      contractRef: optionalString(p, 'contractRef'),
      projectRef: optionalString(p, 'projectRef'),
    },
    optionalInt(p, 'expectedVersion'),
    optionalString(p, 'idempotencyKey'),
  );
});

// ---- Command Centre (M27): stage comes from the authoritative M17 record ----
defineAuthed('getCommandCentre', async (auth, p) => {
  const snapId = optionalString(p, 'snapshotId');
  const decId = optionalString(p, 'decisionId');
  const snapRes = snapId ? await twinService.getSnapshot(auth, snapId) : null;
  const decRes = decId ? await decisionService.getDecision(auth, decId) : null;
  const lcRes = decId ? await lifecycleService.getState(auth, decId) : null;
  // F-12: an authorisation or storage failure is surfaced, never replaced by a fallback stage.
  // Only NOT_FOUND has a defined meaning (no snapshot / no decision / no lifecycle record = DRAFT).
  for (const r of [snapRes, decRes, lcRes]) {
    if (r && !r.ok && r.code !== 'NOT_FOUND') return r as Result<never>;
  }
  // The ANALYSIS node reflects the latest persisted analysis of the exact decision version.
  const latest = decRes && decRes.ok ? await analysisPipeline.latest(auth.tenantId, decRes.data.decisionId, decRes.data.recordVersion) : null;
  return buildCommandCentreView(auth, {
    snapshot: snapRes && snapRes.ok ? snapRes.data : null,
    decision: decRes && decRes.ok ? decRes.data : null,
    lifecycleStage: lcRes && lcRes.ok ? lcRes.data.stage : decRes && decRes.ok ? 'DRAFT' : 'NONE',
    hasAnalysisRun: latest !== null,
    ...(latest ? { analysis: { analysisId: latest.id, status: latest.status } } : {}),
  });
});

// ---- Execution workflow & Jira outbox (M18 / M26, Workstream J) ----
defineAuthed('generateExecutionPlan', async (auth, p) =>
  executionWorkflowService.generatePlan(auth, {
    decisionId: requiredString(p, 'decisionId'),
    decisionVersion: requiredInt(p, 'decisionVersion'),
    projectKey: requiredString(p, 'projectKey'),
    issueTypeName: requiredString(p, 'issueTypeName'),
  }),
);
defineAuthed('getExecutionPlan', async (auth, p) => executionWorkflowService.getPlan(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('listOutbox', async (auth, p) =>
  outboxService.listItems(auth, { aggregateId: optionalString(p, 'aggregateId'), status: optionalString(p, 'status') as OutboxItemStatus | undefined }),
);
defineAuthed('getOutboxItemHistory', async (auth, p) => outboxService.getItemHistory(auth, requiredString(p, 'itemId')));
defineAuthed('dispatchOutboxNow', async (auth) => outboxService.dispatchNow(auth));
defineAuthed('reconcileOutboxNow', async (auth) => outboxService.reconcileNow(auth));
defineAuthed('retryOutboxItem', async (auth, p) =>
  outboxService.retryItem(auth, requiredString(p, 'itemId'), requiredInt(p, 'expectedVersion'), requiredString(p, 'reason')),
);

// ---- Confluence evidence references (M26, read as the calling user) ----
defineAuthed('pinConfluenceEvidence', async (auth, p) =>
  evidenceService.pinConfluencePage(
    auth,
    { decisionId: requiredString(p, 'decisionId'), pageId: requiredString(p, 'pageId'), note: optionalString(p, 'note') },
    requiredInt(p, 'expectedVersion'),
  ),
);
defineAuthed('verifyEvidence', async (auth, p) => evidenceService.verifyEvidence(auth, requiredString(p, 'decisionId')));
defineAuthed('withdrawEvidence', async (auth, p) =>
  evidenceService.withdrawEvidence(
    auth,
    { decisionId: requiredString(p, 'decisionId'), pageId: requiredString(p, 'pageId'), reason: requiredString(p, 'reason') },
    requiredInt(p, 'expectedVersion'),
  ),
);
defineAuthed('listEvidence', async (auth, p) => evidenceService.listEvidence(auth, requiredString(p, 'decisionId')));
defineAuthed('getEvidenceHistory', async (auth, p) => evidenceService.getEvidenceHistory(auth, requiredString(p, 'decisionId'), requiredString(p, 'pageId')));

// ---- Rovo requests: confirmed only here, by the same user, in the UI (never a Rovo action) ----
defineAuthed('listRovoConfirmations', async (auth) => rovoService.listMyConfirmations(auth));
defineAuthed('confirmRovoAction', async (auth, p) => rovoService.confirmPrepared(auth, requiredString(p, 'confirmationId'), requiredString(p, 'payloadHash')));
defineAuthed('cancelRovoAction', async (auth, p) => rovoService.cancelPrepared(auth, requiredString(p, 'confirmationId')));

// ---- Business data: batches & snapshots (M03 / M02) ----
defineAuthed('stageManualReturns', async (auth, p) =>
  ingestionService.stageManualReturns(
    auth,
    {
      batchId: requiredString(p, 'batchId'),
      asOf: requiredString(p, 'asOf'),
      sourceId: optionalString(p, 'sourceId'),
      rows: Array.isArray(p?.rows) ? (p.rows as Record<string, string>[]) : [],
    },
    optionalString(p, 'idempotencyKey'),
  ),
);
defineAuthed('stageManualCapacity', async (auth, p) =>
  ingestionService.stageManualCapacity(auth, {
    batchId: requiredString(p, 'batchId'),
    asOf: requiredString(p, 'asOf'),
    resourceId: requiredString(p, 'resourceId'),
    locationId: requiredString(p, 'locationId'),
    maxQty: requiredString(p, 'maxQty'),
    usedQty: requiredString(p, 'usedQty'),
    unit: requiredString(p, 'unit'),
  }),
);
// BUG-09: publication is a checker act with the batch's current version.
defineAuthed('publishBatch', async (auth, p) => {
  const partialReason = optionalString(p, 'acceptPartialReason');
  return ingestionService.publishBatch(auth, requiredString(p, 'batchId'), requiredInt(p, 'expectedVersion'), partialReason ? { acceptPartial: { reason: partialReason } } : {}, optionalString(p, 'idempotencyKey'));
});
defineAuthed('getBatch', async (auth, p) => ingestionService.getBatch(auth, requiredString(p, 'batchId')));
defineAuthed('listBatches', async (auth) => ingestionService.listBatches(auth));
defineAuthed('listPublishedBatches', async (auth) => ingestionService.listPublishedBatches(auth));
defineAuthed('getBatchHistory', async (auth, p) => ingestionService.getBatchHistory(auth, requiredString(p, 'batchId')));
defineAuthed('listSnapshots', async (auth) => twinService.listSnapshots(auth));
defineAuthed('getSnapshotHead', async (auth) => twinService.getSnapshotHead(auth));
defineAuthed('getSnapshot', async (auth, p) => twinService.getSnapshot(auth, requiredString(p, 'snapshotId')));

// ---- Policies (M04) ----
defineAuthed('listPolicies', async (auth) => policyService.listPolicies(auth));
defineAuthed('getPolicy', async (auth, p) => policyService.getPolicy(auth, requiredString(p, 'policyId')));
defineAuthed('savePolicyDraft', async (auth, p) => {
  const v = p?.['policy'];
  if (!v || typeof v !== 'object') throw new DiffluentError('VALIDATION_ERROR', 'policy must be an object.');
  // Field shapes are validated by M04.
  return policyService.createDraft(auth, v as CreatePolicyInput, optionalInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey'));
});
defineAuthed('publishPolicy', async (auth, p) => policyService.publishPolicy(auth, requiredString(p, 'policyId'), requiredInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey')));
defineAuthed('archivePolicy', async (auth, p) => policyService.archivePolicy(auth, requiredString(p, 'policyId'), requiredInt(p, 'expectedVersion')));
defineAuthed('rollbackPolicy', async (auth, p) => policyService.rollbackPolicy(auth, requiredString(p, 'policyId'), requiredInt(p, 'targetRecordVersion'), optionalString(p, 'idempotencyKey')));

// ---- Organisation & rule history ----
defineAuthed('deactivateOrgUnit', async (auth, p) => orgService.deactivateUnit(auth, requiredString(p, 'orgId'), requiredString(p, 'unitId'), requiredInt(p, 'expectedVersion')));
defineAuthed('getBusinessRuleHistory', async (auth, p) => ruleRegistry.getHistory(auth, requiredString(p, 'ruleId') as BusinessRuleId));

// ---- Decisions & scenarios (M05 / M06) ----
defineAuthed('listDecisions', async (auth) => decisionService.listDecisions(auth));
defineAuthed('getDecision', async (auth, p) => decisionService.getDecision(auth, requiredString(p, 'decisionId')));
defineAuthed('getDecisionVersion', async (auth, p) => decisionService.getVersion(auth, requiredString(p, 'decisionId'), requiredInt(p, 'version')));
defineAuthed('submitDecision', async (auth, p) => {
  const decisionId = requiredString(p, 'decisionId');
  const res = await decisionService.submitDecision(auth, decisionId, requiredInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey'));
  if (res.ok) await lifecycleService.reconcileSubmitted(auth, decisionId, res.data.recordVersion);
  return res;
});
defineAuthed('listScenarios', async (auth, p) => scenarioService.listScenarios(auth, optionalString(p, 'decisionId')));
defineAuthed('getScenario', async (auth, p) => scenarioService.getScenario(auth, requiredString(p, 'scenarioId')));
defineAuthed('saveScenario', async (auth, p) =>
  scenarioService.saveScenario(
    auth,
    {
      scenarioId: requiredString(p, 'scenarioId'),
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      baseSnapshotId: requiredString(p, 'baseSnapshotId'),
      type: requiredString(p, 'type') as ScenarioType,
      // Variables and values are validated against the parameter catalogue by M06/M04.
      overrides: Array.isArray(p?.overrides) ? (p.overrides as AssumptionOverride[]) : [],
    },
    optionalInt(p, 'expectedVersion'),
    optionalString(p, 'idempotencyKey'),
  ),
);

// ---- Controls, approvals and authority (M13 / M15) ----
defineAuthed('evaluateControls', async (auth, p) => {
  const decisionId = requiredString(p, 'decisionId');
  const decisionVersion = requiredInt(p, 'decisionVersion');
  const res = await controlsService.evaluateAndRecord(auth, decisionId, decisionVersion);
  if (res.ok) await lifecycleService.reconcileSubmitted(auth, decisionId, decisionVersion, true);
  return res;
});
defineAuthed('reconcileLifecycle', async (auth, p) => {
  const decisionId = requiredString(p, 'decisionId');
  const decisionVersion = requiredInt(p, 'decisionVersion');
  const latest = await analysisPipeline.getLatestAnalysis(auth, decisionId, decisionVersion);
  return lifecycleService.reconcileSubmitted(auth, decisionId, decisionVersion, latest.ok && latest.data !== null);
});
defineAuthed('getApprovalWorkspaceState', async (auth, p) => {
  const traceId = newTraceId();
  const decisionId = requiredString(p, 'decisionId');
  const decRes = await decisionService.getDecision(auth, decisionId);
  if (!decRes.ok) return decRes;
  const d = decRes.data;
  const ver = d.recordVersion;
  const [lcRes, latestRes, controls, apprRes, resvRes] = await Promise.all([
    lifecycleService.getState(auth, decisionId),
    analysisPipeline.getLatestAnalysis(auth, decisionId, ver),
    controlsService.getEvaluation(auth.tenantId, decisionId, ver),
    approvalService.getRecord(auth, decisionId, ver),
    reservationService.getDecisionReservation(auth, decisionId, ver),
  ]);
  const lifecycle = lcRes.ok ? lcRes.data : null;
  const latestAnalysis = latestRes.ok ? latestRes.data : null;
  const approval = apprRes.ok ? apprRes.data : null;
  const routingRes = approval ? await approvalService.getApprovalRouting(auth, decisionId, ver) : null;
  const isMaker = decisionMakerIds(d).includes(auth.actorAccountId);
  const needsReconciliation = d.status === 'SUBMITTED' && (!lifecycle || lifecycle.stage === 'DRAFT' || (lifecycle.stage === 'SUBMITTED' && latestAnalysis !== null));
  const defaultExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 16);
  return {
    ok: true,
    data: {
      decision: d,
      lifecycle,
      analysis: latestAnalysis,
      controls,
      approval,
      routing: routingRes && routingRes.ok ? routingRes.data : null,
      reservation: resvRes.ok ? resvRes.data : null,
      actor: { actorAccountId: auth.actorAccountId, roles: auth.roles, isMaker },
      needsReconciliation,
      defaultExpiresAt,
    },
    version: 1,
    traceId,
  };
});
defineAuthed('getApprovalRecord', async (auth, p) => approvalService.getRecord(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('getApprovalHistory', async (auth, p) => approvalService.getHistory(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('getApprovalRouting', async (auth, p) => approvalService.getApprovalRouting(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('recordApprovalCheck', async (auth, p) =>
  approvalService.recordCheck(auth, { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion'), expiresAt: requiredString(p, 'expiresAt') }, optionalString(p, 'idempotencyKey')),
);
defineAuthed('approveDecision', async (auth, p) =>
  approvalService.approve(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      conditions: Array.isArray(p?.conditions) ? (p.conditions as unknown[]).map(String) : undefined,
    },
    requiredInt(p, 'expectedVersion'),
    optionalString(p, 'idempotencyKey'),
  ),
);
defineAuthed('rejectDecision', async (auth, p) =>
  approvalService.reject(auth, { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion'), reason: requiredString(p, 'reason') }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('markApprovalStale', async (auth, p) =>
  approvalService.markStale(auth, { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion'), reason: requiredString(p, 'reason') }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('escalateApproval', async (auth, p) =>
  approvalService.escalate(auth, { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion'), reason: requiredString(p, 'reason') }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('revalidateApprovalAuthority', async (auth, p) =>
  approvalService.revalidateAuthority(auth, { decisionId: requiredString(p, 'decisionId'), decisionVersion: requiredInt(p, 'decisionVersion') }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('listAuthorityMatrix', async (auth) => authorityService.listAuthorityMatrix(auth));
defineAuthed('getAuthorityHistory', async (auth, p) => authorityService.getAuthorityHistory(auth, requiredString(p, 'subjectId')));
defineAuthed('setApprovalAuthority', async (auth, p) =>
  authorityService.setAuthority(
    auth,
    {
      approverActorId: requiredString(p, 'approverActorId'),
      limitMinor: optionalString(p, 'limitMinor'),
      currency: optionalString(p, 'currency'),
      evidenceRef: requiredString(p, 'evidenceRef'),
      status: optionalString(p, 'status') as 'ACTIVE' | 'REVOKED' | undefined,
      tier: optionalString(p, 'tier'),
      // Shape validated by M15 (parseScope).
      scope: p?.scope as AuthorityScope | undefined,
      effectiveFrom: optionalString(p, 'effectiveFrom'),
      effectiveTo: optionalString(p, 'effectiveTo'),
      monthlyCumulativeLimitMinor: optionalString(p, 'monthlyCumulativeLimitMinor'),
      reason: optionalString(p, 'reason'),
    },
    requiredInt(p, 'expectedVersion'),
  ),
);
defineAuthed('confirmApprovalAuthority', async (auth, p) => authorityService.confirmAuthority(auth, requiredString(p, 'approverActorId'), requiredInt(p, 'expectedVersion')));
defineAuthed('proposeDelegation', async (auth, p) =>
  authorityService.proposeDelegation(auth, {
    delegatorActorId: requiredString(p, 'delegatorActorId'),
    delegateActorId: requiredString(p, 'delegateActorId'),
    limitMinor: requiredString(p, 'limitMinor'),
    scope: p?.scope as AuthorityScope,
    validFrom: requiredString(p, 'validFrom'),
    validTo: requiredString(p, 'validTo'),
    reason: requiredString(p, 'reason'),
    evidenceRef: requiredString(p, 'evidenceRef'),
  }),
);
defineAuthed('confirmDelegation', async (auth, p) => authorityService.confirmDelegation(auth, requiredString(p, 'delegationId'), requiredInt(p, 'expectedVersion')));
defineAuthed('revokeDelegation', async (auth, p) => authorityService.revokeDelegation(auth, requiredString(p, 'delegationId'), requiredString(p, 'reason'), requiredInt(p, 'expectedVersion')));

// ---- Reservations (M16) ----
defineAuthed('reserveResources', async (auth, p) =>
  reservationService.reserveResources(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      // Keys and integer amounts are validated by M16.
      allocations: Array.isArray(p?.allocations) ? (p.allocations as { resourceKey: string; amountMinor: number }[]) : [],
    },
    optionalString(p, 'idempotencyKey'),
  ),
);
defineAuthed('cancelReservation', async (auth, p) =>
  reservationService.cancelUnbound(auth, requiredString(p, 'reservationId'), requiredInt(p, 'expectedVersion'), requiredString(p, 'reason'), optionalString(p, 'idempotencyKey')),
);
defineAuthed('bindReservation', async (auth, p) =>
  reservationService.bindToObligation(auth, requiredString(p, 'reservationId'), requiredInt(p, 'bindAmountMinor'), requiredString(p, 'obligationId'), requiredInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey')),
);
defineAuthed('consumeReservation', async (auth, p) =>
  reservationService.consume(auth, requiredString(p, 'reservationId'), requiredInt(p, 'consumeAmountMinor'), requiredInt(p, 'expectedVersion'), optionalString(p, 'idempotencyKey')),
);
defineAuthed('getDecisionReservation', async (auth, p) => reservationService.getDecisionReservation(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('listCommitments', async (auth) => {
  // Every decision's active holds and in-flight proposals (eventually consistent listing on Forge).
  requireAnyRole(auth, ALL_ROLES);
  return { ok: true, data: await portfolioReader.otherCommitments(auth.tenantId, ''), version: 1, traceId: newTraceId() };
});

// ---- Lifecycle (M17) ----
defineAuthed('getLifecycleState', async (auth, p) => lifecycleService.getState(auth, requiredString(p, 'decisionId')));
defineAuthed('getLifecycleHistory', async (auth, p) => lifecycleService.getHistory(auth, requiredString(p, 'decisionId')));
defineAuthed('transitionLifecycle', async (auth, p) =>
  lifecycleService.transition(
    auth,
    {
      decisionId: requiredString(p, 'decisionId'),
      decisionVersion: requiredInt(p, 'decisionVersion'),
      targetStage: requiredString(p, 'targetStage') as LifecycleStage,
      reason: optionalString(p, 'reason'),
    },
    requiredInt(p, 'expectedVersion'),
    optionalString(p, 'idempotencyKey'),
  ),
);

// ---- Continuous revalidation (M20) and recovery (M21) ----
defineAuthed('revalidateDecision', async (auth, p) => revalidationService.revalidateDecision(auth, { decisionId: requiredString(p, 'decisionId') }));
defineAuthed('revalidateActiveDecisions', async (auth) => revalidationService.revalidateActiveDecisions(auth));
defineAuthed('getDataRevalidationStatus', async (auth, p) => revalidationService.getDataRevalidationStatus(auth, requiredString(p, 'decisionId')));
defineAuthed('listRevalidationRuns', async (auth, p) => revalidationService.listRevalidationRuns(auth, requiredString(p, 'decisionId')));
defineAuthed('startRecovery', async (auth, p) => recoveryService.startRecovery(auth, { decisionId: requiredString(p, 'decisionId'), reason: requiredString(p, 'reason') }));
defineAuthed('linkRecoveryVersion', async (auth, p) =>
  recoveryService.linkRecoveryVersion(auth, { decisionId: requiredString(p, 'decisionId'), newVersion: requiredInt(p, 'newVersion') }, requiredInt(p, 'expectedVersion')),
);
defineAuthed('getRecoveryPlan', async (auth, p) => recoveryService.getRecoveryPlan(auth, requiredString(p, 'decisionId')));

// ---- Actuals, outcomes, passport, learning (M19 / M22 / M23 / M24) ----
defineAuthed('recordActualEvent', async (auth, p) =>
  actualsService.recordEvent(
    auth,
    {
      eventId: requiredString(p, 'eventId'),
      decisionId: requiredString(p, 'decisionId'),
      taskId: requiredString(p, 'taskId'),
      eventType: requiredString(p, 'eventType') as ActualEventType,
      effectiveDate: requiredString(p, 'effectiveDate'),
      amountMinor: optionalString(p, 'amountMinor'),
      currency: optionalString(p, 'currency'),
      qty: optionalString(p, 'qty'),
      unit: optionalString(p, 'unit'),
      evidenceIds: Array.isArray(p?.evidenceIds) ? (p.evidenceIds as unknown[]).map(String) : [],
    },
    optionalString(p, 'idempotencyKey'),
  ),
);
defineAuthed('listActualEvents', async (auth, p) => actualsService.listEvents(auth, requiredString(p, 'decisionId')));
defineAuthed('verifyOutcome', async (auth, p) =>
  outcomeService.verifyOutcome(auth, {
    decisionId: requiredString(p, 'decisionId'),
    decisionVersion: requiredInt(p, 'decisionVersion'),
    evidenceIds: Array.isArray(p?.evidenceIds) ? (p.evidenceIds as unknown[]).map(String) : [],
    notes: optionalString(p, 'notes'),
  }),
);
defineAuthed('getOutcome', async (auth, p) => outcomeService.getOutcome(auth, requiredString(p, 'decisionId'), requiredInt(p, 'decisionVersion')));
defineAuthed('getPassportTimeline', async (auth, p) => passportService.getTimeline(auth, requiredString(p, 'decisionId')));
defineAuthed('trainForecastCandidate', async (auth, p) =>
  learningService.trainCandidateFromVerifiedOutcomes(auth, {
    modelId: requiredString(p, 'modelId'),
    sku: requiredString(p, 'sku'),
    locationId: requiredString(p, 'locationId'),
    // Every observation is checked against published D08 rows or M22 outcomes by M24.
    history: Array.isArray(p?.history) ? (p.history as WeeklyDemandObservation[]) : [],
  }),
);
defineAuthed('promoteForecastCandidate', async (auth, p) => learningService.promoteCandidate(auth, requiredString(p, 'modelId'), requiredInt(p, 'expectedVersion')));
defineAuthed('listForecastCandidates', async (auth) => learningService.listCandidates(auth));

export const handler = resolver.getDefinitions();

/** Rovo action: liveness only. It reads no tenant data and changes nothing. */
export async function rovoPing() {
  return { ok: true, source: 'rovo-ping-fn', timestamp: new Date().toISOString() };
}

// ---------------------------------------------------------------------------------------------
// Rovo actions. Handler signature (payload, context): identity comes ONLY from the platform
// context (second argument), never from the payload; roles from persisted M01 grants. Reads are
// direct. Writes are only PREPARED (confirmed later by the same user in the UI). Governance acts
// are refused. The exact context shape is a live-verification item (docs/live-verification.md).
// ---------------------------------------------------------------------------------------------
type RovoPayload = Record<string, unknown> | undefined;

async function rovoAuthed<T>(context: ForgeFunctionContext | undefined, fn: (auth: TenantContext) => Promise<Result<T>>): Promise<Result<T>> {
  const traceId = newTraceId();
  try {
    const auth = await resolveTenantContext(platformInvocationContext(context), grantService);
    return await fn(auth);
  } catch (err) {
    return errorToResult<T>(err, traceId);
  }
}

export async function rovoGetBusinessContext(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, (auth) => rovoService.getBusinessContext(auth, requiredString(payload, 'snapshotId')));
}

export async function rovoGetDecisionStatus(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, (auth) => rovoService.getDecisionStatus(auth, requiredString(payload, 'decisionId')));
}

export async function rovoExplainApprovalRouting(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, (auth) => rovoService.explainApprovalRouting(auth, requiredString(payload, 'decisionId')));
}

export async function rovoGetDataRequirements(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, (auth) =>
    rovoService.getDataRequirements(auth, { snapshotId: optionalString(payload, 'snapshotId'), decisionId: optionalString(payload, 'decisionId') }),
  );
}

export async function rovoPrepareDecisionDraft(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, async (auth) => rovoService.prepareDecisionDraft(auth, draftInputFromRovoAction(payload ?? {})));
}

export async function rovoPrepareDecisionSubmission(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, (auth) => rovoService.prepareDecisionSubmission(auth, requiredString(payload, 'decisionId')));
}

/** Always refuses; exists so the agent answers governance requests with a definite "no". */
export async function rovoRequestGovernanceAction(payload: RovoPayload, context?: ForgeFunctionContext) {
  return rovoAuthed(context, async () => rovoService.refuseGovernanceAction(typeof payload?.requestedAction === 'string' ? payload.requestedAction : 'unspecified'));
}

/**
 * Scheduled trigger: dispatch due Jira outbox items, then reconcile. Runs without a user; the
 * tenant comes from the platform context, and only already-authorised (enqueued) work is done.
 */
export async function outboxScheduledRun(_event: unknown, context?: ForgeFunctionContext) {
  const traceId = newTraceId();
  try {
    const tenantId = platformTenantId(context);
    const dispatch = await outboxService.dispatchDue(tenantId);
    const reconcile = await outboxService.reconcileTenant(tenantId);
    return { ok: true, data: { dispatch, reconcile }, version: 1, traceId };
  } catch (err) {
    return errorToResult(err, traceId);
  }
}

export { policyService, approvalService, reservationService, lifecycleService, controlsService, authorityService, analysisPipeline, scenarioService, outboxService, executionWorkflowService, evidenceService, actualsService, outcomeService, learningService };
