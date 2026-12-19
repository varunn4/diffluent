import type { LinkageReader } from './m05-decision-links';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { CollisionReport } from '../engines/collision/m11-collision';
import { CounterpartyExposureAssessment, describeExposure } from '../engines/controls/m13-counterparty-exposure';
import { TenantScopedStore } from '../repositories/interfaces';
import { DecisionVersionRecord, decisionMakerIds } from './m05-decision-intake';
import { PolicyVersionRecord } from './m04-policies';

export interface ControlCheckOutcome {
  readonly policyId: string;
  readonly metricKey: string;
  readonly severity: PolicyVersionRecord['severity'];
  readonly passed: boolean;
  readonly reason: string;
}

export interface ControlEvaluationReport {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly overallCleared: boolean;
  readonly requiresHigherApprover: boolean;
  readonly outcomes: readonly ControlCheckOutcome[];
  /** Controls that are not configured (no outcome recorded, never a vacuous pass). */
  readonly disclosures?: readonly string[];
  /** Swetha J: the counterparty exposure assessment the counterparty controls used. */
  readonly counterpartyExposure?: CounterpartyExposureAssessment;
}

/** Policy metrics this evaluator can actually test. Anything else that is ACTIVE fails closed. */
const EVALUABLE_METRICS = new Set(['delegated_limit']);

function decisionCostMinor(d: DecisionVersionRecord): bigint {
  return BigInt(d.quantity) * BigInt(d.unitPriceMinor);
}

/**
 * M13 — Internal Control Testing (pure evaluation). FAILS CLOSED:
 *  - a missing collision analysis is a failed HARD control (BUG-08);
 *  - an ACTIVE policy whose metric cannot be evaluated is reported as failed, never skipped.
 */
export function evaluateInternalControls(
  authInput: Partial<TenantContext> | undefined,
  input: {
    readonly decision: DecisionVersionRecord;
    readonly relatedDecisions?: readonly DecisionVersionRecord[];
    readonly activePolicies: readonly PolicyVersionRecord[];
    readonly collisionReport?: CollisionReport | null;
    readonly checkerActorId?: string;
    readonly approverActorId?: string;
    /** V0.3.1 C8: links touching this decision that still await checker review. */
    readonly unresolvedLinks?: readonly { readonly linkId: string; readonly status: string; readonly signals: readonly string[] }[];
    /** Swetha J: counterparty exposure; 'NOT_WIRED' fails closed. Undefined = not assessed by this caller. */
    readonly counterpartyExposure?: CounterpartyExposureAssessment | 'NOT_WIRED';
  },
): Result<ControlEvaluationReport> {
  const traceId = newTraceId();
  try {
    requireAuthenticatedContext(authInput);
  } catch (err) {
    return errorToResult(err, traceId);
  }

  const outcomes: ControlCheckOutcome[] = [];
  let requiresHigherApprover = false;

  const hasEvidence = input.decision.evidenceIds.length > 0 && input.decision.missingFields.length === 0;
  outcomes.push({
    policyId: 'CTRL-EVIDENCE',
    metricKey: 'required_evidence',
    severity: 'HARD',
    passed: hasEvidence,
    reason: hasEvidence ? 'Required evidence present.' : 'Missing required quote or evidence.',
  });

  // F-19: independence can only be evaluated against named reviewers. When none is supplied (the
  // persisted pre-check evaluation), no outcome is recorded rather than a vacuous "pass";
  // M15 enforces independence against every contributor at check and approval time.
  if (input.checkerActorId !== undefined || input.approverActorId !== undefined) {
    const makerIds = new Set(decisionMakerIds(input.decision));
    const selfReview =
      (input.checkerActorId !== undefined && makerIds.has(input.checkerActorId)) ||
      (input.approverActorId !== undefined && makerIds.has(input.approverActorId));
    outcomes.push({
      policyId: 'CTRL-INDEPENDENCE',
      metricKey: 'maker_checker_independence',
      severity: 'HARD',
      passed: !selfReview,
      reason: selfReview ? 'Self-approval or self-check is blocked.' : 'Named reviewers are independent of every decision contributor.',
    });
  }

  if (!input.collisionReport) {
    outcomes.push({
      policyId: 'CTRL-COLLISION',
      metricKey: 'collective_feasibility',
      severity: 'HARD',
      passed: false,
      reason: 'Collision analysis is unavailable for this decision version; control cannot clear.',
    });
  } else {
    const colOk = input.collisionReport.combinedFeasible;
    outcomes.push({
      policyId: 'CTRL-COLLISION',
      metricKey: 'collective_feasibility',
      severity: 'HARD',
      passed: colOk,
      reason: colOk
        ? 'No collective cash, budget, or capacity collisions.'
        : `Collision detected: cashGap=${input.collisionReport.combinedCashGapMinor}, budgetGap=${input.collisionReport.combinedBudgetGapMinor}`,
    });
  }

  // V0.3.1 C8: a declared or detected relationship must be confirmed or rejected by a checker
  // before the authority assessment can rely on the aggregation.
  if (input.unresolvedLinks !== undefined) {
    const pending = input.unresolvedLinks;
    outcomes.push({
      policyId: 'CTRL-LINKAGE',
      metricKey: 'related_decision_linkage',
      severity: 'HARD',
      passed: pending.length === 0,
      reason:
        pending.length === 0
          ? 'No related-decision links await review.'
          : `Related-decision links await checker review: ${pending.map((l) => `${l.linkId} (${l.status}${l.signals.length ? `: ${l.signals.join('; ')}` : ''})`).join(', ')}.`,
    });
  }

  // Swetha J: counterparty exposure limits, separate from approval authority. Not configured = no
  // outcome (disclosed); configured = a HARD control that fails closed when exposure is unknown.
  const disclosures: string[] = [];
  const exposure = input.counterpartyExposure;
  if (exposure === 'NOT_WIRED') {
    outcomes.push({ policyId: 'CTRL-COUNTERPARTY', metricKey: 'counterparty_exposure', severity: 'HARD', passed: false, reason: 'The counterparty exposure control is not wired in this deployment; it cannot clear.' });
  } else if (exposure) {
    const checks = [
      { policyId: 'CTRL-COUNTERPARTY-DECISION', metricKey: 'counterparty_decision_exposure', name: 'Decision', check: exposure.decisionLimit, setting: 'counterparty.decisionExposureLimit' },
      { policyId: 'CTRL-COUNTERPARTY-CUMULATIVE', metricKey: 'counterparty_cumulative_exposure', name: 'Cumulative', check: exposure.cumulativeLimit, setting: 'counterparty.cumulativeExposureLimit' },
    ];
    for (const c of checks) {
      if (c.check.status === 'NOT_CONFIGURED') {
        disclosures.push(`No ${c.setting} is configured for ${exposure.counterpartyId}; that control is not applied.`);
        continue;
      }
      outcomes.push({ policyId: c.policyId, metricKey: c.metricKey, severity: 'HARD', passed: c.check.status === 'WITHIN', reason: `${exposure.counterpartyId}: ${describeExposure(c.name, c.check)}` });
    }
  }

  const totalCostMinor =
    decisionCostMinor(input.decision) + (input.relatedDecisions ?? []).reduce((sum, d) => sum + decisionCostMinor(d), 0n);

  for (const pol of input.activePolicies) {
    if (pol.status !== 'ACTIVE') continue;
    if (!EVALUABLE_METRICS.has(pol.metricKey)) {
      outcomes.push({
        policyId: pol.policyId,
        metricKey: pol.metricKey,
        severity: pol.severity,
        passed: false,
        reason: `Active policy metric '${pol.metricKey}' cannot be evaluated by the current control engine; it does not pass by default.`,
      });
      continue;
    }
    // delegated_limit: threshold is integer minor units.
    if (!/^\d+$/.test(pol.threshold)) {
      outcomes.push({ policyId: pol.policyId, metricKey: pol.metricKey, severity: pol.severity, passed: false, reason: 'Delegated limit threshold is not an integer minor-unit amount.' });
      continue;
    }
    const limitMinor = BigInt(pol.threshold);
    const withinLimit = totalCostMinor <= limitMinor;
    if (!withinLimit) requiresHigherApprover = true;
    outcomes.push({
      policyId: pol.policyId,
      metricKey: pol.metricKey,
      severity: pol.severity,
      passed: withinLimit,
      reason: withinLimit
        ? `Aggregated spend ${totalCostMinor} <= ${limitMinor}.`
        : `Aggregated spend ${totalCostMinor} exceeds delegated limit ${limitMinor}; higher approver required.`,
    });
  }

  const hardFailed = outcomes.some((o) => !o.passed && o.severity === 'HARD');
  return okResult(
    {
      decisionId: input.decision.decisionId,
      decisionVersion: input.decision.recordVersion,
      overallCleared: !hardFailed,
      requiresHigherApprover,
      outcomes,
      ...(disclosures.length ? { disclosures } : {}),
      ...(exposure && exposure !== 'NOT_WIRED' ? { counterpartyExposure: exposure } : {}),
    },
    1,
    traceId,
  );
}

// ---------------------------------------------------------------------------------------------
// Persisted control evaluations: the only source M15 trusts for control results.
// ---------------------------------------------------------------------------------------------
export interface DecisionReader {
  getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null>;
}

export interface ActivePolicyReader {
  listActivePolicies(tenantId: string): Promise<readonly PolicyVersionRecord[]>;
}

/** Persisted collision analysis for an exact decision version (provided by the analysis pipeline). */
export interface CollisionAnalysisReader {
  getCollisionReport(tenantId: string, decisionId: string, decisionVersion: number): Promise<CollisionReport | null>;
}

/** Swetha J: counterparty exposure of a decision (with its confirmed related decisions). */
export interface CounterpartyExposurePort {
  assess(tenantId: string, decision: DecisionVersionRecord, relatedDecisions: readonly DecisionVersionRecord[]): Promise<CounterpartyExposureAssessment>;
}

export interface ControlEvaluationRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly report: ControlEvaluationReport;
  readonly policyVersions: readonly { readonly policyId: string; readonly recordVersion: number }[];
}

export interface ControlEvaluationReader {
  getEvaluation(tenantId: string, decisionId: string, decisionVersion: number): Promise<ControlEvaluationRecord | null>;
}

export class ControlsService implements ControlEvaluationReader {
  constructor(
    private readonly store: TenantScopedStore<ControlEvaluationRecord>,
    private readonly decisions: DecisionReader,
    private readonly policies: ActivePolicyReader,
    private readonly collisions: CollisionAnalysisReader,
    private readonly linkage: LinkageReader,
    /** Required in production; when absent the counterparty control fails closed. */
    private readonly exposure?: CounterpartyExposurePort,
  ) {}

  async getEvaluation(tenantId: string, decisionId: string, decisionVersion: number): Promise<ControlEvaluationRecord | null> {
    return this.store.get(tenantId, `${decisionId}:v${decisionVersion}`);
  }

  /** Loads decision, policies and collision analysis server-side, evaluates, and persists the result. */
  async evaluateAndRecord(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    decisionVersion: number,
  ): Promise<Result<ControlEvaluationRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'CHECKER']);
      const decision = await this.decisions.getDecision(auth.tenantId, decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      if (decision.recordVersion !== decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `Decision is at version ${decision.recordVersion}.` }], traceId);
      }
      const activePolicies = await this.policies.listActivePolicies(auth.tenantId);
      const collision = await this.collisions.getCollisionReport(auth.tenantId, decisionId, decisionVersion);
      // C8: confirmed related decisions are aggregated; unresolved links block the control.
      const linkState = await this.linkage.getLinkageState(auth.tenantId, decisionId);
      const relatedDecisions: DecisionVersionRecord[] = [];
      for (const id of linkState.confirmedGroup) {
        const d = await this.decisions.getDecision(auth.tenantId, id);
        if (!d) return errResult('INCOMPLETE', [{ field: 'linkage', message: `Confirmed related decision ${id} cannot be loaded.` }], traceId);
        relatedDecisions.push(d);
      }
      const evaluated = evaluateInternalControls(auth, {
        decision,
        relatedDecisions,
        activePolicies,
        collisionReport: collision,
        unresolvedLinks: linkState.unresolved.map((l) => ({ linkId: l.id, status: l.status, signals: l.signals })),
        counterpartyExposure: this.exposure ? await this.exposure.assess(auth.tenantId, decision, relatedDecisions) : 'NOT_WIRED',
      });
      if (!evaluated.ok) return evaluated;

      const id = `${decisionId}:v${decisionVersion}`;
      const existing = await this.store.get(auth.tenantId, id);
      const record: ControlEvaluationRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: (existing?.recordVersion ?? 0) + 1,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: 'm13:evaluate',
        decisionId,
        decisionVersion,
        report: evaluated.data,
        policyVersions: activePolicies.map((p) => ({ policyId: p.policyId, recordVersion: p.recordVersion })),
      };
      await this.store.put(auth.tenantId, record, existing?.recordVersion ?? 0);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
