import type { FeasibilityGate } from '../governance/feasibility-gate';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, Role, TenantContext } from '../domain/entities';
import { replayOrNull, rememberResult, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { ApprovalReader, ReservationReader, reservationExpired } from '../governance/m16-reservation';
import { TenantScopedStore } from '../repositories/interfaces';
import { ControlEvaluationReader, DecisionReader } from '../services/m13-controls';
import { decisionMakerIds } from '../services/m05-decision-intake';
import { computeRevalidationRequirement, UNEXECUTED_STAGES } from './lifecycle-reader';
import type { PolicyChangeSummary } from '../services/m04-parameters';
import type { StoreWrite } from '../repositories/interfaces';
import type { DataRevalidationGate } from './m20-revalidation';
import type { RecoveryLinkReader } from './m21-recovery';

export type LifecycleStage =
  | 'DRAFT'
  | 'SUBMITTED'
  | 'EVALUATING'
  | 'REVIEW'
  | 'PENDING_APPROVAL'
  | 'APPROVED_PENDING_RESERVE'
  | 'RESERVED'
  | 'EXECUTING'
  | 'PARTIALLY_EXECUTED'
  | 'COMPLETED'
  | 'VERIFIED'
  | 'CLOSED'
  | 'STALE'
  | 'RECOVERY'
  | 'REVISION_REQUESTED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'EXPIRED';

export const ALLOWED_TRANSITIONS: Readonly<Record<LifecycleStage, readonly LifecycleStage[]>> = {
  DRAFT: ['SUBMITTED', 'CANCELLED'],
  SUBMITTED: ['EVALUATING', 'REVISION_REQUESTED', 'REJECTED', 'CANCELLED'],
  EVALUATING: ['REVIEW', 'REVISION_REQUESTED', 'REJECTED', 'CANCELLED'],
  REVIEW: ['PENDING_APPROVAL', 'REVISION_REQUESTED', 'REJECTED', 'CANCELLED'],
  PENDING_APPROVAL: ['APPROVED_PENDING_RESERVE', 'REVISION_REQUESTED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  APPROVED_PENDING_RESERVE: ['RESERVED', 'STALE', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  RESERVED: ['EXECUTING', 'STALE', 'CANCELLED', 'EXPIRED'],
  EXECUTING: ['PARTIALLY_EXECUTED', 'COMPLETED', 'STALE', 'CANCELLED'],
  PARTIALLY_EXECUTED: ['COMPLETED', 'STALE', 'CANCELLED'],
  COMPLETED: ['VERIFIED'],
  VERIFIED: ['CLOSED'],
  CLOSED: [],
  STALE: ['RECOVERY', 'CANCELLED'],
  // M21: RECOVERY → DRAFT once the recovery version is linked; it is then resubmitted (new version).
  RECOVERY: ['PENDING_APPROVAL', 'DRAFT', 'CANCELLED'],
  REVISION_REQUESTED: ['DRAFT', 'CANCELLED'],
  REJECTED: ['DRAFT'],
  CANCELLED: [],
  EXPIRED: ['DRAFT'],
};

/** Who may move a decision INTO each stage. */
export const STAGE_ROLES: Readonly<Record<LifecycleStage, readonly Role[]>> = {
  DRAFT: ['MAKER'],
  SUBMITTED: ['MAKER'],
  EVALUATING: ['MAKER', 'CHECKER'],
  REVIEW: ['CHECKER'],
  PENDING_APPROVAL: ['CHECKER'],
  APPROVED_PENDING_RESERVE: ['APPROVER'],
  RESERVED: ['APPROVER'],
  EXECUTING: ['MAKER', 'APPROVER'],
  PARTIALLY_EXECUTED: ['MAKER'],
  COMPLETED: ['MAKER'],
  VERIFIED: ['CHECKER'],
  CLOSED: ['CHECKER', 'APPROVER'],
  STALE: ['CHECKER', 'APPROVER'],
  RECOVERY: ['MAKER'],
  REVISION_REQUESTED: ['CHECKER', 'APPROVER'],
  REJECTED: ['CHECKER', 'APPROVER'],
  CANCELLED: ['MAKER', 'APPROVER'],
  EXPIRED: ['CHECKER', 'APPROVER'],
};

/**
 * Stages a MAKER may only enter for a decision they made (F-05). Other roles listed in
 * STAGE_ROLES are independent reviewers/approvers and are scoped in checkPrerequisites.
 */
const OWNER_SCOPED: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>([
  'DRAFT', 'SUBMITTED', 'EVALUATING', 'EXECUTING', 'PARTIALLY_EXECUTED', 'COMPLETED', 'RECOVERY', 'CANCELLED',
]);

/** Stages at which the decision version must still be the current, submitted version. */
const PRE_EXECUTION: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>([
  'EVALUATING', 'REVIEW', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE', 'RESERVED', 'EXECUTING',
]);

/**
 * DEC-007 (decision 3 / K): unexecuted stages. A decision at one of these stages whose validated
 * policy epoch is older than the tenant's current epoch needs revalidation.
 */
export const REVALIDATION_STAGES: readonly LifecycleStage[] = UNEXECUTED_STAGES;

/**
 * Stages that cannot be entered while revalidation is outstanding: reservation and any further
 * execution of the unexecuted remainder (Swetha 2026-12-18).
 */
const REVALIDATION_BLOCKS: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>(['RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED', 'COMPLETED']);

/**
 * M20-R02/R04: stages that need the version to be current with the published data head (or
 * revalidated on it, not STALE): taking a hold and starting execution. Recording progress of an
 * execution already under way and completing it are not new commitments.
 */
const DATA_GATED: ReadonlySet<LifecycleStage> = new Set<LifecycleStage>(['RESERVED', 'EXECUTING']);

export interface RevalidationEvidence {
  readonly checkerActorId: string;
  /** Reference to the latest analysis the checker reviewed (checker-attested). */
  readonly analysisRef: string;
  readonly validatedAt: string;
  readonly decisionVersion: number;
  readonly policyEpoch: number;
}

export interface DecisionLifecycleRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly stage: LifecycleStage;
  readonly makerActorIds: readonly string[];
  readonly externalJiraSyncState: 'NONE' | 'SYNCED' | 'MISMATCH' | 'FAILED';
  /**
   * DEC-007: the policy epoch this decision version was last validated under — captured at
   * (re)submission and advanced only by an independent revalidation. Missing (records created
   * before DEC-007) is read as 0, so any approved parameter change requires revalidation.
   */
  readonly validatedPolicyEpoch?: number;
  readonly revalidation?: RevalidationEvidence;
}

export interface PolicyEpochReader {
  currentEpoch(tenantId: string): Promise<number>;
  changesBetween(tenantId: string, afterEpoch: number, upToEpoch: number): Promise<readonly PolicyChangeSummary[]>;
  /** The epoch plus a check-only write asserting it is unchanged when the caller's write commits. */
  headCheck(tenantId: string): Promise<{ readonly epoch: number; readonly check: StoreWrite | null }>;
}

/** A persisted analysis run (Workstream G), as revalidation needs it. */
export interface AnalysisSummary {
  readonly analysisId: string;
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly snapshotId: string;
  readonly policyEpoch: number;
  readonly status: 'COMPLETE' | 'INCOMPLETE' | 'FAILED';
  readonly completedAt: string;
}

export interface AnalysisReader {
  getAnalysisSummary(tenantId: string, analysisId: string): Promise<AnalysisSummary | null>;
}

export interface RevalidationStatus {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly stage: LifecycleStage;
  readonly status: 'NEEDS_REVALIDATION' | 'CURRENT' | 'NOT_APPLICABLE';
  readonly validatedPolicyEpoch: number;
  readonly currentPolicyEpoch: number;
  /** Approved changes since validation that affect this decision. */
  readonly affectingChanges: readonly PolicyChangeSummary[];
  readonly revalidation?: RevalidationEvidence;
}

export interface LifecycleTransitionEvent extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly fromStage: LifecycleStage;
  readonly toStage: LifecycleStage;
  readonly byActorId: string;
  readonly reason?: string;
  /** Absent = a stage transition. REVALIDATION keeps the stage and records the checker's evidence. */
  readonly eventKind?: 'TRANSITION' | 'REVALIDATION';
}

export interface VerifiedOutcomeReader {
  hasVerifiedOutcome(tenantId: string, decisionId: string, decisionVersion: number): Promise<boolean>;
}

export interface LifecycleDependencies {
  readonly decisions: DecisionReader;
  readonly controls: ControlEvaluationReader;
  readonly approvals: ApprovalReader;
  readonly reservations: ReservationReader;
  readonly outcomes: VerifiedOutcomeReader;
  /** DEC-007: the M04 policy epoch (approved parameter changes). */
  readonly policyEpoch: PolicyEpochReader;
  /** Workstream G: persisted analysis runs; revalidation must reference one. */
  readonly analyses: AnalysisReader;
  /** Workstream G / C4 / Swetha F: execution requires a feasible latest analysis. Absent = fail closed. */
  readonly feasibility?: FeasibilityGate;
  /** M20: newer published data requires revalidation before a hold is taken or execution starts. */
  readonly dataRevalidation?: DataRevalidationGate;
  /** M21: the recovery version linked for resubmission. Absent = RECOVERY → DRAFT is refused. */
  readonly recovery?: RecoveryLinkReader;
  readonly now?: () => string;
}

/**
 * M17 — Authoritative Decision Lifecycle State Machine.
 * A decision starts in DRAFT; every move follows the guard table, the actor's server-side roles,
 * the exact decision version, and prerequisites loaded from their owning modules. Stage skips and
 * caller-asserted prerequisites fail closed. External Jira changes never create clearance.
 */
export class DecisionLifecycleService {
  private readonly now: () => string;

  constructor(
    private readonly store: TenantScopedStore<DecisionLifecycleRecord>,
    private readonly history: TenantScopedStore<LifecycleTransitionEvent>,
    private readonly deps: LifecycleDependencies,
  ) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  async getState(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<DecisionLifecycleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const rec = await this.store.get(auth.tenantId, decisionId);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No lifecycle record; the decision is in DRAFT.' }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Idempotently reconciles M17 lifecycle state with an already-submitted M05 decision version
   * (e.g. if M05 was submitted without advancing M17 from DRAFT, or after controls are evaluated).
   * Preserves all historical transitions and maker-checker independence.
   */
  async reconcileSubmitted(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    decisionVersion: number,
    hasAnalysis = false,
  ): Promise<Result<DecisionLifecycleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'CHECKER', 'APPROVER']);
      const decision = await this.deps.decisions.getDecision(auth.tenantId, decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'Decision not found.' }], traceId);
      if (decision.recordVersion !== decisionVersion || decision.status !== 'SUBMITTED') {
        return errResult('CONFLICT', [{ field: 'decisionVersion', message: `Decision ${decisionId} v${decisionVersion} is not currently SUBMITTED.` }], traceId);
      }

      const makerActorIds = decisionMakerIds(decision);
      const isMaker = makerActorIds.includes(auth.actorAccountId);
      const epoch = await this.deps.policyEpoch.currentEpoch(auth.tenantId);
      const ctl = await this.deps.controls.getEvaluation(auth.tenantId, decisionId, decisionVersion);
      let rec = await this.store.get(auth.tenantId, decisionId);

      // Step 1: Ensure M17 is at least SUBMITTED if M05 is SUBMITTED at this version
      if (!rec || rec.stage === 'DRAFT' || ((rec.stage === 'REJECTED' || rec.stage === 'EXPIRED' || rec.stage === 'REVISION_REQUESTED') && rec.decisionVersion < decisionVersion)) {
        const fromStage: LifecycleStage = rec?.stage ?? 'DRAFT';
        const expected = rec?.recordVersion ?? 0;
        const next: DecisionLifecycleRecord = {
          tenantId: auth.tenantId,
          id: decisionId,
          schemaVersion: 1,
          recordVersion: expected + 1,
          createdAt: this.now(),
          actorId: auth.actorAccountId,
          sourceRef: 'm17:reconcile',
          decisionId,
          decisionVersion,
          stage: 'SUBMITTED',
          makerActorIds,
          externalJiraSyncState: rec?.externalJiraSyncState ?? 'NONE',
          validatedPolicyEpoch: epoch,
        };
        await this.saveWithHistory(auth, next, expected, fromStage, 'Reconciled lifecycle with submitted decision (M05).');
        rec = next;
      }

      // Step 2: Advance SUBMITTED -> EVALUATING if analysis or controls exist
      if (rec.stage === 'SUBMITTED' && rec.decisionVersion === decisionVersion && (hasAnalysis || ctl !== null)) {
        const next: DecisionLifecycleRecord = {
          ...rec,
          recordVersion: rec.recordVersion + 1,
          createdAt: this.now(),
          actorId: auth.actorAccountId,
          sourceRef: 'm17:reconcile',
          stage: 'EVALUATING',
          validatedPolicyEpoch: epoch,
        };
        await this.saveWithHistory(auth, next, rec.recordVersion, 'SUBMITTED', 'Analysis / controls initiated.');
        rec = next;
      }

      // Step 3: Advance EVALUATING -> REVIEW if controls are evaluated and actor is an independent CHECKER
      if (rec.stage === 'EVALUATING' && rec.decisionVersion === decisionVersion && ctl !== null && !isMaker && auth.roles.includes('CHECKER')) {
        const next: DecisionLifecycleRecord = {
          ...rec,
          recordVersion: rec.recordVersion + 1,
          createdAt: this.now(),
          actorId: auth.actorAccountId,
          sourceRef: 'm17:reconcile',
          stage: 'REVIEW',
          validatedPolicyEpoch: epoch,
        };
        await this.saveWithHistory(auth, next, rec.recordVersion, 'EVALUATING', 'Controls evaluated; ready for independent review.');
        rec = next;
      }

      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async transition(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly targetStage: LifecycleStage; readonly reason?: string },
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<DecisionLifecycleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      const target = input.targetStage;
      if (!(target in ALLOWED_TRANSITIONS)) {
        return errResult('VALIDATION_ERROR', [{ field: 'targetStage', message: `Unknown stage ${String(target)}.` }], traceId);
      }
      requireAnyRole(auth, STAGE_ROLES[target]);
      const hash = requestHash('m17.transition', auth.actorAccountId, { input: { ...input }, expectedVersion });
      const replay = await replayOrNull<Result<DecisionLifecycleRecord>>(this.store, auth.tenantId, idempotencyKey, hash);
      if (replay) return replay;

      const existing = await this.store.get(auth.tenantId, input.decisionId);
      // A decision with no lifecycle record is in DRAFT: there is no way to create it at any other stage.
      const current: LifecycleStage = existing?.stage ?? 'DRAFT';
      if ((existing?.recordVersion ?? 0) !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Lifecycle record is at version ${existing?.recordVersion ?? 0}.` }], traceId);
      }
      if (!ALLOWED_TRANSITIONS[current].includes(target)) {
        return errResult('CONFLICT', [{ field: 'stage', message: `Illegal lifecycle transition: ${current} -> ${target}.` }], traceId);
      }
      // Once a lifecycle record exists it is pinned to one decision version — including through
      // REJECTED/EXPIRED -> DRAFT and DRAFT -> CANCELLED (F-01, F-21). The only move that changes
      // the version is a resubmission, which must carry a strictly newer M05 version (F-01).
      const resubmission = existing !== null && current === 'DRAFT' && target === 'SUBMITTED';
      if (existing && !resubmission && existing.decisionVersion !== input.decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `Lifecycle tracks decision version ${existing.decisionVersion}.` }], traceId);
      }
      if (resubmission && input.decisionVersion <= existing.decisionVersion) {
        return errResult('CONFLICT', [{ field: 'decisionVersion', message: `Resubmission requires a decision version newer than ${existing.decisionVersion}.` }], traceId);
      }

      const decision = await this.deps.decisions.getDecision(auth.tenantId, input.decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'Decision not found.' }], traceId);
      // F-02: makers = every contributor to any version, accumulated across resubmissions.
      const makerActorIds = existing && !resubmission
        ? existing.makerActorIds
        : Array.from(new Set([...(existing?.makerActorIds ?? []), ...decisionMakerIds(decision)]));

      // DEC-007: (re)submission validates the version under the current policy epoch; otherwise
      // the validated epoch is carried forward. Reservation and further execution wait for
      // revalidation (checked first, so the blocking reason is the one reported).
      const head = await this.deps.policyEpoch.headCheck(auth.tenantId);
      const epoch = head.epoch;
      const submitting = target === 'SUBMITTED';
      const validatedPolicyEpoch = submitting ? epoch : existing?.validatedPolicyEpoch ?? 0;
      const gated = REVALIDATION_BLOCKS.has(target);
      if (gated && existing) {
        const req = await computeRevalidationRequirement(existing, decision, this.deps.policyEpoch, auth.tenantId);
        if (req.required) {
          return errResult('CONFLICT', [{ field: 'revalidation', message: `NEEDS_REVALIDATION: ${req.affectingChanges.length} approved policy change(s) affecting this decision followed its validation (epoch ${req.validatedPolicyEpoch}, now ${req.currentPolicyEpoch}). An independent checker must revalidate before reservation or further execution.` }], traceId);
        }
      }

      if (DATA_GATED.has(target) && this.deps.dataRevalidation) {
        const stale = await this.deps.dataRevalidation.outstanding(auth.tenantId, input.decisionId, input.decisionVersion, decision.snapshotId);
        if (stale) return errResult('CONFLICT', [{ field: 'revalidation', message: stale }], traceId);
      }
      // M21: out of a recovery only the linked recovery version can be resubmitted.
      if (resubmission && this.deps.recovery) {
        const linked = await this.deps.recovery.linkedVersion(auth.tenantId, input.decisionId, existing.decisionVersion);
        if (linked !== null && linked !== input.decisionVersion) {
          return errResult('CONFLICT', [{ field: 'decisionVersion', message: `Only the linked recovery version v${linked} can be resubmitted (M21).` }], traceId);
        }
      }
      if (target === 'DRAFT' && current === 'RECOVERY') {
        const linked = this.deps.recovery ? await this.deps.recovery.linkedVersion(auth.tenantId, input.decisionId, existing!.decisionVersion) : null;
        if (linked === null) return errResult('INCOMPLETE', [{ field: 'stage', message: 'Link the recovery version first (M21 linkRecoveryVersion).' }], traceId);
      }

      const blocked = await this.checkPrerequisites(auth, target, input, decision.recordVersion, decision.status, makerActorIds, existing);
      if (blocked) return errResult(blocked.code, [{ field: 'stage', message: blocked.message }], traceId);
      const revalidation = submitting ? undefined : existing?.revalidation;

      const record: DecisionLifecycleRecord = {
        tenantId: auth.tenantId,
        id: input.decisionId,
        schemaVersion: 1,
        recordVersion: expectedVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm17:lifecycle',
        decisionId: input.decisionId,
        decisionVersion: input.decisionVersion,
        stage: target,
        makerActorIds,
        externalJiraSyncState: existing?.externalJiraSyncState ?? 'NONE',
        validatedPolicyEpoch,
        ...(revalidation ? { revalidation } : {}),
      };
      // A gated move commits only if the policy epoch is still the one checked above.
      await this.saveWithHistory(auth, record, expectedVersion, current, input.reason, undefined, gated && head.check ? [head.check] : []);
      const res = okResult(record, record.recordVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, hash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getHistory(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly LifecycleTransitionEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const current = await this.store.get(auth.tenantId, decisionId);
      const events: LifecycleTransitionEvent[] = [];
      for (let v = 1; v <= (current?.recordVersion ?? 0); v++) {
        const ev = await this.history.get(auth.tenantId, `${decisionId}:t${v}`);
        if (ev) events.push(ev);
      }
      return okResult(events, current?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** DEC-007: whether this decision needs revalidation after an approved policy change. */
  async getRevalidationStatus(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<RevalidationStatus>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const rec = await this.store.get(auth.tenantId, decisionId);
      if (!rec) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No lifecycle record; the decision is in DRAFT.' }], traceId);
      const decision = await this.deps.decisions.getDecision(auth.tenantId, decisionId);
      const req = await computeRevalidationRequirement(rec, decision, this.deps.policyEpoch, auth.tenantId);
      const status: RevalidationStatus['status'] = !req.applicable ? 'NOT_APPLICABLE' : req.required ? 'NEEDS_REVALIDATION' : 'CURRENT';
      return okResult(
        {
          decisionId,
          decisionVersion: rec.decisionVersion,
          stage: rec.stage,
          status,
          validatedPolicyEpoch: req.validatedPolicyEpoch,
          currentPolicyEpoch: req.currentPolicyEpoch,
          affectingChanges: req.affectingChanges,
          ...(rec.revalidation ? { revalidation: rec.revalidation } : {}),
        },
        rec.recordVersion,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * DEC-007 (decision K): an independent checker (CHECKER, not a maker of the decision) revalidates
   * a decision after an affecting policy change. The checker names the analysis reviewed, which
   * must be a persisted, COMPLETE analysis of this exact decision version run under the current
   * policy epoch (not a caller-asserted reference). The decision version must still be the
   * lifecycle's and M05's current version (a materially changed decision is resubmitted and
   * approved again instead). Approvals and Passport events are kept; the stage does not change.
   */
  async recordRevalidation(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly analysisRef: string; readonly policyEpoch: number },
    expectedVersion: number,
  ): Promise<Result<DecisionLifecycleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER']);
      const analysisRef = typeof input.analysisRef === 'string' ? input.analysisRef.trim() : '';
      if (analysisRef === '' || analysisRef.length > 200) {
        return errResult('VALIDATION_ERROR', [{ field: 'analysisRef', message: 'A reference to the latest analysis reviewed is required (at most 200 characters).' }], traceId);
      }
      const existing = await this.store.get(auth.tenantId, input.decisionId);
      if (!existing) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No lifecycle record.' }], traceId);
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Lifecycle record is at version ${existing.recordVersion}.` }], traceId);
      }
      if (existing.makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Revalidation must be performed by a checker independent of the decision maker.' }], traceId);
      }
      if (!REVALIDATION_STAGES.includes(existing.stage)) {
        return errResult('CONFLICT', [{ field: 'stage', message: `A decision at ${existing.stage} is not revalidated (it has started execution or is closed).` }], traceId);
      }
      const decision = await this.deps.decisions.getDecision(auth.tenantId, input.decisionId);
      if (!decision || existing.decisionVersion !== input.decisionVersion || decision.recordVersion !== input.decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: 'The decision has changed since validation; it must be resubmitted and approved again.' }], traceId);
      }
      const head = await this.deps.policyEpoch.headCheck(auth.tenantId);
      const epoch = head.epoch;
      if (input.policyEpoch !== epoch) {
        return errResult('STALE_VERSION', [{ field: 'policyEpoch', message: `The current policy epoch is ${epoch}; review the analysis against it.` }], traceId);
      }
      const req = await computeRevalidationRequirement(existing, decision, this.deps.policyEpoch, auth.tenantId);
      if (!req.required) {
        return errResult('CONFLICT', [{ field: 'revalidation', message: 'No approved policy change affecting this decision version is awaiting revalidation.' }], traceId);
      }
      const analysis = await this.deps.analyses.getAnalysisSummary(auth.tenantId, analysisRef);
      if (!analysis) {
        return errResult('NOT_FOUND', [{ field: 'analysisRef', message: 'No persisted analysis has this reference.' }], traceId);
      }
      if (analysis.decisionId !== input.decisionId || analysis.decisionVersion !== input.decisionVersion) {
        return errResult('CONFLICT', [{ field: 'analysisRef', message: 'The analysis belongs to a different decision or decision version.' }], traceId);
      }
      if (analysis.policyEpoch !== epoch) {
        return errResult('STALE_VERSION', [{ field: 'analysisRef', message: `The analysis was run under policy epoch ${analysis.policyEpoch}; rerun it under the current epoch ${epoch}.` }], traceId);
      }
      if (analysis.status !== 'COMPLETE') {
        return errResult('INCOMPLETE', [{ field: 'analysisRef', message: `The analysis is ${analysis.status}; a complete analysis is required for revalidation.` }], traceId);
      }
      const at = this.now();
      const record: DecisionLifecycleRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        validatedPolicyEpoch: epoch,
        revalidation: { checkerActorId: auth.actorAccountId, analysisRef, validatedAt: at, decisionVersion: input.decisionVersion, policyEpoch: epoch },
      };
      await this.saveWithHistory(auth, record, expectedVersion, existing.stage, `REVALIDATED under policy epoch ${epoch}; analysis ${analysisRef}`, 'REVALIDATION', head.check ? [head.check] : []);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * T-M17-05: an external Jira move to Approved never grants internal clearance; it is recorded as a mismatch.
   */
  async recordExternalJiraMove(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    externalStatus: string,
  ): Promise<Result<DecisionLifecycleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN', 'MAKER', 'CHECKER', 'APPROVER']);
      const existing = await this.store.get(auth.tenantId, decisionId);
      if (!existing) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'Decision not found.' }], traceId);
      const cleared: ReadonlySet<LifecycleStage> = new Set(['RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED', 'COMPLETED', 'VERIFIED', 'CLOSED']);
      const isMismatch = String(externalStatus).toUpperCase() === 'APPROVED' && !cleared.has(existing.stage);
      const updated: DecisionLifecycleRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        externalJiraSyncState: isMismatch ? 'MISMATCH' : 'SYNCED',
      };
      await this.saveWithHistory(auth, updated, existing.recordVersion, existing.stage, `external Jira status: ${externalStatus}`);
      return okResult(updated, updated.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async checkPrerequisites(
    auth: TenantContext,
    target: LifecycleStage,
    input: { readonly decisionId: string; readonly decisionVersion: number },
    currentDecisionVersion: number,
    decisionStatus: string,
    makerActorIds: readonly string[],
    existing: DecisionLifecycleRecord | null,
  ): Promise<{ code: 'FORBIDDEN' | 'CONFLICT' | 'STALE_VERSION' | 'INCOMPLETE'; message: string } | null> {
    const t = auth.tenantId;
    const isMaker = makerActorIds.includes(auth.actorAccountId);

    // F-05: scope the actor to THIS decision. A MAKER may only drive owner stages of a decision
    // they made; an APPROVER entering EXECUTING/CANCELLED must be the approver of this version;
    // a CHECKER entering EVALUATING must be independent of the maker.
    if (OWNER_SCOPED.has(target)) {
      const viaMaker = isMaker && auth.roles.includes('MAKER') && STAGE_ROLES[target].includes('MAKER');
      if (!viaMaker) {
        const otherRoles = STAGE_ROLES[target].filter((r) => r !== 'MAKER' && auth.roles.includes(r));
        if (otherRoles.length === 0) return { code: 'FORBIDDEN', message: 'Only a maker of this decision can move it to this stage.' };
        if (otherRoles.includes('APPROVER') && !otherRoles.includes('CHECKER')) {
          const appr = await this.deps.approvals.getApproval(t, input.decisionId, existing?.decisionVersion ?? input.decisionVersion);
          if (!appr || appr.approverActorId !== auth.actorAccountId) {
            return { code: 'FORBIDDEN', message: 'Only the approver of this decision version can move it to this stage.' };
          }
        }
        if (isMaker) return { code: 'FORBIDDEN', message: 'A maker cannot act on their own decision through an independent role.' };
      }
    }

    if (target === 'SUBMITTED') {
      if (!isMaker) return { code: 'FORBIDDEN', message: 'Only the decision maker can submit it.' };
      if (decisionStatus !== 'SUBMITTED' || currentDecisionVersion !== input.decisionVersion) {
        return { code: 'CONFLICT', message: 'The decision must be submitted (M05) at exactly this version.' };
      }
    }
    if (PRE_EXECUTION.has(target) && currentDecisionVersion !== input.decisionVersion) {
      return { code: 'STALE_VERSION', message: 'The decision changed; dependent results and approvals are invalid.' };
    }
    if ((target === 'REVIEW' || target === 'PENDING_APPROVAL' || target === 'APPROVED_PENDING_RESERVE' || target === 'REVISION_REQUESTED') && isMaker) {
      return { code: 'FORBIDDEN', message: 'Review and approval stages require an actor independent of the maker.' };
    }
    if (target === 'REVIEW') {
      const ctl = await this.deps.controls.getEvaluation(t, input.decisionId, input.decisionVersion);
      if (!ctl) return { code: 'INCOMPLETE', message: 'Controls have not been evaluated for this decision version.' };
    }
    if (target === 'PENDING_APPROVAL') {
      const appr = await this.deps.approvals.getApproval(t, input.decisionId, input.decisionVersion);
      if (!appr || appr.status !== 'PENDING_APPROVAL') return { code: 'INCOMPLETE', message: 'An independent check has not been recorded (M15).' };
    }
    if (target === 'APPROVED_PENDING_RESERVE') {
      const appr = await this.deps.approvals.getApproval(t, input.decisionId, input.decisionVersion);
      if (!appr || appr.status !== 'APPROVED_PENDING_RESERVE') return { code: 'INCOMPLETE', message: 'The decision version has not been approved (M15).' };
    }
    if (target === 'RESERVED' || target === 'EXECUTING') {
      const res = await this.deps.reservations.getActiveReservation(t, input.decisionId, input.decisionVersion);
      if (!res) return { code: 'FORBIDDEN', message: 'No active resource reservation exists for this decision version (M16).' };
    }
    if (target === 'EXECUTING') {
      const appr = await this.deps.approvals.getApproval(t, input.decisionId, input.decisionVersion);
      if (!appr || appr.status !== 'APPROVED_PENDING_RESERVE') return { code: 'FORBIDDEN', message: 'Approval is no longer valid for execution.' };
      if (appr.authorityCurrent === false) return { code: 'CONFLICT', message: `AUTHORITY_REVALIDATION_REQUIRED: ${appr.authorityNote ?? 'the approving authority changed.'}` };
      const held = await this.deps.reservations.getActiveReservation(t, input.decisionId, input.decisionVersion);
      if (held && held.activeHeldMinor > 0 && reservationExpired(held.validUntil, this.now())) {
        return { code: 'CONFLICT', message: `RESERVATION_EXPIRED: the reservation was valid until ${held.validUntil}; release it and reserve again.` };
      }
      const gate = this.deps.feasibility
        ? await this.deps.feasibility.check(t, input.decisionId, input.decisionVersion, 'EXECUTE')
        : ({ allowed: false, code: 'INCOMPLETE', message: 'FEASIBILITY_GATE_NOT_CONFIGURED' } as const);
      if (!gate.allowed) return { code: gate.code, message: gate.message };
      if (this.now() > appr.expiresAt) return { code: 'CONFLICT', message: 'Approval has expired; execution is blocked.' };
    }
    if (target === 'VERIFIED') {
      if (isMaker) return { code: 'FORBIDDEN', message: 'Outcome verification must be independent of the maker.' };
      if (!(await this.deps.outcomes.hasVerifiedOutcome(t, input.decisionId, input.decisionVersion))) {
        return { code: 'INCOMPLETE', message: 'No verified outcome evidence exists for this decision version.' };
      }
    }
    if (target === 'CANCELLED') {
      // F-05/F-21: check the PINNED version (and the requested one); bound commitments and
      // consumed actuals cannot be cancelled away, and an unbound hold must be released first.
      const versions = new Set([existing?.decisionVersion ?? input.decisionVersion, input.decisionVersion]);
      for (const v of versions) {
        const totals = await this.deps.reservations.getReservationTotals(t, input.decisionId, v);
        if (!totals) continue;
        if (totals.boundMinor > 0 || totals.consumedMinor > 0) {
          return { code: 'CONFLICT', message: 'Bound or consumed amounts exist; the decision cannot be cancelled (use recovery).' };
        }
        if (totals.heldMinor > 0) return { code: 'CONFLICT', message: 'Release the unbound reservation before cancelling.' };
      }
    }
    return null;
  }

  /** F-15: the lifecycle record and its transition event are written in one atomic store operation. */
  private async saveWithHistory(
    auth: TenantContext,
    rec: DecisionLifecycleRecord,
    expectedVersion: number,
    fromStage: LifecycleStage,
    reason?: string,
    eventKind?: LifecycleTransitionEvent['eventKind'],
    checks: readonly StoreWrite[] = [],
  ): Promise<void> {
    const event: LifecycleTransitionEvent = {
      tenantId: auth.tenantId,
      id: `${rec.decisionId}:t${rec.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: rec.createdAt,
      actorId: auth.actorAccountId,
      sourceRef: 'm17:history',
      decisionId: rec.decisionId,
      decisionVersion: rec.decisionVersion,
      fromStage,
      toStage: rec.stage,
      byActorId: auth.actorAccountId,
      reason,
      ...(eventKind ? { eventKind } : {}),
    };
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record: rec, expectedVersion },
      { store: this.history, record: event, expectedVersion: 0 },
      ...checks,
    ]);
  }
}
