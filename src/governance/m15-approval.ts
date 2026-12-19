import type { LinkageReader } from '../services/m05-decision-links';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { replayOrNull, rememberResult, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { LifecycleReader, lifecycleAt } from '../lifecycle/lifecycle-reader';
import { ControlEvaluationReader, DecisionReader } from '../services/m13-controls';
import { decisionMakerIds } from '../services/m05-decision-intake';
import { assertNonEmptyString } from '../validation/validators';
import { ApprovalForReservation, ApprovalReader } from './m16-reservation';
import { AuthorityBasis, AuthorityReader, ScopeSubject, describeScope, isIsoTimestamp, scopeCovers, scopeWithin } from './m15-authority';

// The authority matrix lives in m15-authority.ts (one owner); re-exported for existing callers.
export {
  AuthorityLimitService,
  MAX_DELEGATION_WINDOW_MS,
  scopeCovers,
  scopeWithin,
  type AuthorityBasis,
  type AuthorityEvent,
  type AuthorityLimitRecord,
  type AuthorityReader,
  type AuthorityScope,
  type DelegationRecord,
  type ScopeSubject,
} from './m15-authority';

export type ApprovalStatus = 'PENDING_APPROVAL' | 'APPROVED_PENDING_RESERVE' | 'REJECTED' | 'EXPIRED' | 'STALE';

export interface ApprovalRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  /** Loaded from the persisted decision (owner + submitting actor); never caller-supplied. */
  readonly makerActorIds: readonly string[];
  readonly checkerActorId: string;
  readonly approverActorId?: string;
  readonly rejectedByActorId?: string;
  readonly snapshotId: string;
  readonly controlsRecordVersion: number;
  readonly policyVersions: readonly { readonly policyId: string; readonly recordVersion: number }[];
  readonly approvedAmountMinor: number;
  readonly currency: string;
  readonly requiresHigherApprover: boolean;
  /** V0.3.1 C8: this decision plus its confirmed related decisions, assessed against authority. */
  readonly aggregatedAmountMinor?: number;
  readonly linkedDecisionIds?: readonly string[];
  readonly authorityLimitVersion?: number;
  /** V0.3 Q7: the authority (direct or delegated) the approval relied on, with its versions. */
  readonly authorityBasis?: AuthorityBasis;
  /** The decisions the authority was assessed against (this one and confirmed related decisions). */
  readonly aggregatedSubjects?: readonly ScopeSubject[];
  readonly approvedAt?: string;
  /** Controls required a higher approver; satisfied by an authority covering the aggregated amount. */
  readonly higherApproverRequired?: boolean;
  readonly escalations?: readonly ApprovalEscalation[];
  readonly authorityRevalidations?: readonly { readonly at: string; readonly byActorId: string; readonly authorityVersion: number; readonly delegationVersion?: number }[];
  readonly conditions: readonly string[];
  readonly reason?: string;
  readonly expiresAt: string;
  readonly status: ApprovalStatus;
}

export interface ApprovalEscalation {
  readonly at: string;
  readonly byActorId: string;
  readonly reason: string;
  readonly requiredAmountMinor: number;
  /** Eligible approvers at the time, lowest sufficient limit first (Q7: "next eligible approver"). */
  readonly eligibleApproverIds: readonly string[];
}

export interface ApprovalEvent extends RecordEnvelope {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly fromStatus: ApprovalStatus | 'NONE';
  readonly toStatus: ApprovalStatus;
  readonly byActorId: string;
  readonly reason?: string;
  /** Status change (default), escalation or authority revalidation (status unchanged). */
  readonly action?: 'STATUS' | 'ESCALATED' | 'AUTHORITY_REVALIDATED';
}

/** One approver who could approve the decision now, and the authority they would use. */
export interface RoutingCandidate {
  readonly actorId: string;
  readonly basis: AuthorityBasis;
}

export interface ApprovalRouting {
  readonly decisionId: string;
  readonly decisionVersion: number;
  readonly requiredAmountMinor: number;
  readonly currency: string;
  readonly linkedDecisionIds: readonly string[];
  /** Lowest sufficient limit first; the first is the next eligible approver (Q7). */
  readonly eligible: readonly RoutingCandidate[];
  readonly nextEligibleActorId?: string;
  readonly excluded: readonly { readonly actorId: string; readonly reason: string }[];
  readonly note: string;
}

type Failure = Extract<Result<never>, { readonly ok: false }>;

interface Aggregation {
  readonly amount: bigint;
  readonly subjects: readonly ScopeSubject[];
  readonly linked: readonly string[];
}

/**
 * F-20: technical upper bound on an approval window so a checker cannot issue an effectively
 * permanent approval (e.g. year 9999). PROVISIONAL engineering safeguard, not a business-approved
 * policy value; it can be tightened (never relaxed) once the business sets an approval-validity rule.
 */
export const MAX_APPROVAL_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * M15 — Independent Approval Engine.
 * Approval never reserves or executes resources; it outputs APPROVED_PENDING_RESERVE.
 * Maker identity, decision version, snapshot and control results are all loaded server-side.
 */
export class ApprovalService implements ApprovalReader {
  constructor(
    private readonly store: TenantScopedStore<ApprovalRecord>,
    private readonly history: TenantScopedStore<ApprovalEvent>,
    private readonly decisions: DecisionReader,
    private readonly controls: ControlEvaluationReader,
    private readonly authority: AuthorityReader,
    private readonly lifecycle: LifecycleReader,
    private readonly linkage: LinkageReader,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  static approvalIdFor(decisionId: string, decisionVersion: number): string {
    return `${decisionId}:v${decisionVersion}`;
  }

  async getApproval(tenantId: string, decisionId: string, decisionVersion: number): Promise<ApprovalForReservation | null> {
    const rec = await this.store.get(tenantId, ApprovalService.approvalIdFor(decisionId, decisionVersion));
    if (!rec) return null;
    // V0.3 Q7: an authority change after approval is revalidated before reservation and execution.
    const problem = rec.status === 'APPROVED_PENDING_RESERVE' ? await this.currentAuthorityProblem(tenantId, rec) : undefined;
    return {
      approvalId: rec.id,
      decisionId: rec.decisionId,
      decisionVersion: rec.decisionVersion,
      status: rec.status,
      makerActorIds: rec.makerActorIds,
      approverActorId: rec.approverActorId,
      approvedAmountMinor: rec.approvedAmountMinor,
      expiresAt: rec.expiresAt,
      ...(rec.status === 'APPROVED_PENDING_RESERVE' ? { authorityCurrent: problem === undefined } : {}),
      ...(problem ? { authorityNote: problem } : {}),
    };
  }

  async getRecord(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const rec = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(decisionId, decisionVersion));
      if (!rec) return errResult('NOT_FOUND', [{ field: 'approval', message: 'No approval record for this decision version.' }], traceId);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Independent checker review. Requires a submitted decision at exactly this version and cleared, persisted controls. */
  async recordCheck(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly expiresAt: string },
    idempotencyKey?: string,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER']);
      const hash = requestHash('m15.check', auth.actorAccountId, input);
      const replay = await replayOrNull<Result<ApprovalRecord>>(this.store, auth.tenantId, idempotencyKey, hash);
      if (replay) return replay;

      const decision = await this.decisions.getDecision(auth.tenantId, input.decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'Decision not found.' }], traceId);
      if (decision.recordVersion !== input.decisionVersion) {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: `Decision is at version ${decision.recordVersion}.` }], traceId);
      }
      if (decision.status !== 'SUBMITTED') {
        return errResult('CONFLICT', [{ field: 'status', message: 'Only a submitted decision can be checked.' }], traceId);
      }
      // F-02: every contributor across versions is a maker, not just the last editor.
      const makerActorIds = decisionMakerIds(decision);
      if (makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Self-check is forbidden: checker must be independent of the maker.' }], traceId);
      }
      // F-04: the check is only possible while M17 has the decision version in REVIEW (or RECOVERY).
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, input.decisionId, input.decisionVersion, ['REVIEW', 'RECOVERY']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'The decision version is not in REVIEW in the lifecycle (M17).' }], traceId);
      }
      if (!isIsoTimestamp(input.expiresAt) || input.expiresAt <= this.now()) {
        return errResult('VALIDATION_ERROR', [{ field: 'expiresAt', message: 'expiresAt must be a future ISO timestamp.' }], traceId);
      }
      if (Date.parse(input.expiresAt) - Date.parse(this.now()) > MAX_APPROVAL_WINDOW_MS) {
        return errResult('VALIDATION_ERROR', [{ field: 'expiresAt', message: 'expiresAt exceeds the maximum approval window.' }], traceId);
      }
      const controls = await this.controls.getEvaluation(auth.tenantId, input.decisionId, input.decisionVersion);
      if (!controls) {
        return errResult('INCOMPLETE', [{ field: 'controls', message: 'No persisted control evaluation exists for this decision version.' }], traceId);
      }
      if (!controls.report.overallCleared) {
        return errResult('CONFLICT', [{ field: 'controls', message: 'Internal controls have not cleared.' }], traceId);
      }
      const cost = BigInt(decision.quantity) * BigInt(decision.unitPriceMinor);
      if (cost > BigInt(Number.MAX_SAFE_INTEGER)) {
        return errResult('VALIDATION_ERROR', [{ field: 'amount', message: 'Decision amount exceeds the supported range.' }], traceId);
      }

      const id = ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion);
      const existing = await this.store.get(auth.tenantId, id);
      // F-01: REJECTED is terminal for a decision version; rework needs a new M05 version.
      if (existing?.status === 'REJECTED') {
        return errResult('CONFLICT', [{ field: 'approval', message: 'This decision version was rejected; a new decision version is required.' }], traceId);
      }
      if (existing && existing.status !== 'STALE' && existing.status !== 'EXPIRED') {
        return errResult('CONFLICT', [{ field: 'approval', message: `An approval is already ${existing.status} for this version.` }], traceId);
      }
      const record: ApprovalRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: (existing?.recordVersion ?? 0) + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm15:check',
        decisionId: input.decisionId,
        decisionVersion: input.decisionVersion,
        makerActorIds,
        checkerActorId: auth.actorAccountId,
        snapshotId: decision.snapshotId,
        controlsRecordVersion: controls.recordVersion,
        policyVersions: controls.policyVersions,
        approvedAmountMinor: Number(cost),
        currency: decision.currency,
        requiresHigherApprover: controls.report.requiresHigherApprover,
        conditions: [],
        expiresAt: input.expiresAt,
        status: 'PENDING_APPROVAL',
      };
      await this.saveWithHistory(auth, record, existing?.recordVersion ?? 0, existing?.status ?? 'NONE');
      const res = okResult(record, record.recordVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, hash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async approve(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly conditions?: readonly string[] },
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER']);
      const hash = requestHash('m15.approve', auth.actorAccountId, { input, expectedVersion });
      const replay = await replayOrNull<Result<ApprovalRecord>>(this.store, auth.tenantId, idempotencyKey, hash);
      if (replay) return replay;

      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'No checked approval request for this decision version.' }], traceId);
      if (existing.status !== 'PENDING_APPROVAL') {
        return errResult('CONFLICT', [{ field: 'status', message: `Cannot approve from status ${existing.status}.` }], traceId);
      }
      if (existing.makerActorIds.includes(auth.actorAccountId) || existing.checkerActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Approver must be independent of maker and checker.' }], traceId);
      }
      if (this.now() > existing.expiresAt) {
        return errResult('CONFLICT', [{ field: 'expiresAt', message: 'Approval window expired.' }], traceId);
      }
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, input.decisionId, input.decisionVersion, ['PENDING_APPROVAL']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'The decision version is not PENDING_APPROVAL in the lifecycle (M17).' }], traceId);
      }
      // Reject stale approvals: the decision and its controls must be unchanged since the check.
      const decision = await this.decisions.getDecision(auth.tenantId, input.decisionId);
      if (!decision || decision.recordVersion !== existing.decisionVersion || decision.status !== 'SUBMITTED') {
        return errResult('STALE_VERSION', [{ field: 'decisionVersion', message: 'Decision changed after review; revalidation and a new check are required.' }], traceId);
      }
      const controls = await this.controls.getEvaluation(auth.tenantId, input.decisionId, input.decisionVersion);
      if (!controls || controls.recordVersion !== existing.controlsRecordVersion || !controls.report.overallCleared) {
        return errResult('STALE_VERSION', [{ field: 'controls', message: 'Control results changed after review; a new check is required.' }], traceId);
      }
      // V0.3.1 C8: economically related decisions (confirmed links) are aggregated to prevent splitting.
      const agg = await this.aggregate(auth.tenantId, existing, traceId);
      if ('ok' in agg) return agg;
      // V0.3 Q7: tiered, scoped, dated authority (direct or delegated); thresholds are business settings.
      const now = this.now();
      const { bases, notes } = await this.authority.effectiveAuthorities(auth.tenantId, auth.actorAccountId, now);
      if (bases.length === 0) {
        return errResult('PENDING_BUSINESS_RULE', [{ field: 'authority', message: ['No approved authority limit is in effect for this approver (business decision pending).', ...notes].join(' ') }], traceId);
      }
      const problems: string[] = [];
      let chosen: AuthorityBasis | undefined;
      for (const basis of bases) {
        const problem = await this.basisProblem(auth.tenantId, basis, existing, agg, now);
        if (!problem) {
          chosen = basis;
          break;
        }
        problems.push(problem);
      }
      if (!chosen) {
        // F-19 / Q7: an approver without sufficient authority cannot approve; the decision escalates.
        const routing = await this.route(auth.tenantId, existing, agg, now);
        const next = routing.nextEligibleActorId ? ` Next eligible approver: ${routing.nextEligibleActorId}.` : ' No configured approver has sufficient authority; the business must record one (V0.3 Q7).';
        return errResult('FORBIDDEN', [{ field: 'authority', message: `${problems.join(' ')}${next}` }], traceId);
      }

      const approved: ApprovalRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        approverActorId: auth.actorAccountId,
        aggregatedAmountMinor: Number(agg.amount),
        linkedDecisionIds: agg.linked,
        authorityLimitVersion: chosen.authorityVersion,
        authorityBasis: chosen,
        aggregatedSubjects: agg.subjects,
        approvedAt: now,
        ...(existing.requiresHigherApprover ? { higherApproverRequired: true } : {}),
        conditions: (input.conditions ?? []).map((c) => String(c)),
        status: 'APPROVED_PENDING_RESERVE',
      };
      await this.saveWithHistory(auth, approved, expectedVersion, existing.status);
      const res = okResult(approved, approved.recordVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, hash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Authorised rejection; preserved in history (T-M15-03). The decision returns to rework. */
  async reject(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly reason: string },
    expectedVersion: number,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const reason = assertNonEmptyString(input.reason, 'reason');
      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'No approval record for this decision version.' }], traceId);
      if (existing.status !== 'PENDING_APPROVAL' && existing.status !== 'APPROVED_PENDING_RESERVE') {
        return errResult('CONFLICT', [{ field: 'status', message: `Cannot reject from status ${existing.status}.` }], traceId);
      }
      if (existing.makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'The maker cannot reject their own decision through review.' }], traceId);
      }
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, input.decisionId, input.decisionVersion, ['REVIEW', 'RECOVERY', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'The decision version is not under review or awaiting reservation in the lifecycle (M17).' }], traceId);
      }
      const rejected: ApprovalRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        rejectedByActorId: auth.actorAccountId,
        reason,
        status: 'REJECTED',
      };
      await this.saveWithHistory(auth, rejected, expectedVersion, existing.status, reason);
      return okResult(rejected, rejected.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async markStale(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly reason: string },
    expectedVersion: number,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const reason = assertNonEmptyString(input.reason, 'reason');
      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'Approval not found.' }], traceId);
      if (existing.status !== 'PENDING_APPROVAL' && existing.status !== 'APPROVED_PENDING_RESERVE') {
        return errResult('CONFLICT', [{ field: 'status', message: `Cannot mark ${existing.status} approval stale.` }], traceId);
      }
      const stale: ApprovalRecord = { ...existing, recordVersion: existing.recordVersion + 1, createdAt: this.now(), actorId: auth.actorAccountId, reason, status: 'STALE' };
      await this.saveWithHistory(auth, stale, expectedVersion, existing.status, reason);
      return okResult(stale, stale.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Q7 / AI-M15 "explain routing": who could approve this decision version now, lowest sufficient limit first. */
  async getApprovalRouting(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<ApprovalRouting>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(decisionId, decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'No checked approval request for this decision version.' }], traceId);
      const agg = await this.aggregate(auth.tenantId, existing, traceId);
      if ('ok' in agg) return agg;
      return okResult(await this.route(auth.tenantId, existing, agg, this.now()), existing.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Q7 / M15-R04: above a limit, or when the assigned approver is unavailable, the decision escalates
   * to the next eligible approver. The escalation is recorded with the eligible approvers at the
   * time; any of them may approve (authority is re-assessed at approval).
   */
  async escalate(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number; readonly reason: string },
    expectedVersion: number,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const reason = assertNonEmptyString(input.reason, 'reason');
      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'No checked approval request for this decision version.' }], traceId);
      if (existing.status !== 'PENDING_APPROVAL') return errResult('CONFLICT', [{ field: 'status', message: `Cannot escalate from status ${existing.status}.` }], traceId);
      if (existing.makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'The maker cannot route their own decision.' }], traceId);
      }
      const agg = await this.aggregate(auth.tenantId, existing, traceId);
      if ('ok' in agg) return agg;
      const now = this.now();
      const routing = await this.route(auth.tenantId, existing, agg, now);
      const eligible = routing.eligible.map((c) => c.actorId).filter((id) => id !== auth.actorAccountId);
      if (eligible.length === 0) {
        return errResult('INCOMPLETE', [{ field: 'authority', message: 'No other configured approver has sufficient authority; the business must record one (V0.3 Q7).' }], traceId);
      }
      const escalation: ApprovalEscalation = { at: now, byActorId: auth.actorAccountId, reason, requiredAmountMinor: Number(agg.amount), eligibleApproverIds: eligible };
      const updated: ApprovalRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        escalations: [...(existing.escalations ?? []), escalation],
      };
      await this.saveWithHistory(auth, updated, expectedVersion, existing.status, `ESCALATED to ${eligible.join(', ')}: ${reason}`, 'ESCALATED');
      return okResult(updated, updated.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Q7: "Preserve previous approvals, and revalidate unexecuted decisions when authority changes."
   * Re-assesses an approval against the CURRENT authority it relied on. Still sufficient: the
   * approval stands and the revalidation is recorded. Otherwise the approval becomes STALE (history
   * kept) and the decision needs a fresh check and an approval by an eligible approver.
   */
  async revalidateAuthority(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly decisionVersion: number },
    expectedVersion: number,
  ): Promise<Result<ApprovalRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);
      const existing = await this.store.get(auth.tenantId, ApprovalService.approvalIdFor(input.decisionId, input.decisionVersion));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'approval', message: 'Approval not found.' }], traceId);
      if (existing.status !== 'APPROVED_PENDING_RESERVE') {
        return errResult('CONFLICT', [{ field: 'status', message: `Only a granted approval can be revalidated (status ${existing.status}).` }], traceId);
      }
      if (existing.makerActorIds.includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'The maker cannot revalidate their own decision.' }], traceId);
      }
      // Unexecuted decisions, including the unexecuted remainder of a partially executed one.
      if (!(await lifecycleAt(this.lifecycle, auth.tenantId, input.decisionId, input.decisionVersion, ['APPROVED_PENDING_RESERVE', 'RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED']))) {
        return errResult('CONFLICT', [{ field: 'stage', message: 'Only an approved, unexecuted (or partially executed) decision version can be revalidated.' }], traceId);
      }
      const now = this.now();
      const problem = await this.currentAuthorityProblem(auth.tenantId, existing);
      if (problem) {
        const stale: ApprovalRecord = { ...existing, recordVersion: existing.recordVersion + 1, createdAt: now, actorId: auth.actorAccountId, reason: `AUTHORITY_CHANGED: ${problem}`, status: 'STALE' };
        await this.saveWithHistory(auth, stale, expectedVersion, existing.status, stale.reason);
        return okResult(stale, stale.recordVersion, traceId);
      }
      const basis = existing.authorityBasis!;
      const holder = await this.authority.getAuthority(auth.tenantId, basis.holderActorId);
      const delegation = basis.delegationId ? await this.authority.getDelegation(auth.tenantId, basis.delegationId) : null;
      const refreshed: AuthorityBasis = {
        ...basis,
        authorityVersion: holder!.recordVersion,
        ...(delegation ? { delegationVersion: delegation.recordVersion } : {}),
      };
      const updated: ApprovalRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        authorityBasis: refreshed,
        authorityLimitVersion: refreshed.authorityVersion,
        authorityRevalidations: [
          ...(existing.authorityRevalidations ?? []),
          { at: now, byActorId: auth.actorAccountId, authorityVersion: refreshed.authorityVersion, ...(delegation ? { delegationVersion: delegation.recordVersion } : {}) },
        ],
      };
      await this.saveWithHistory(auth, updated, expectedVersion, existing.status, 'Authority revalidated: the current authority still covers this approval.', 'AUTHORITY_REVALIDATED');
      return okResult(updated, updated.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** This decision plus its confirmed related decisions (C8); unresolved links block the assessment. */
  private async aggregate(tenantId: string, existing: ApprovalRecord, traceId: string): Promise<Aggregation | Failure> {
    const linkState = await this.linkage.getLinkageState(tenantId, existing.decisionId);
    if (linkState.unresolved.length > 0) {
      return errResult<never>('CONFLICT', [{ field: 'linkage', message: 'Related-decision links await checker review; authority cannot be assessed.' }], traceId) as Failure;
    }
    const decision = await this.decisions.getDecision(tenantId, existing.decisionId);
    if (!decision) return errResult<never>('NOT_FOUND', [{ field: 'decisionId', message: 'Decision not found.' }], traceId) as Failure;
    let amount = BigInt(existing.approvedAmountMinor);
    const subjects: ScopeSubject[] = [{ decisionId: decision.decisionId, departmentId: decision.departmentId, typeKey: decision.typeKey }];
    for (const id of linkState.confirmedGroup) {
      const related = await this.decisions.getDecision(tenantId, id);
      if (!related) return errResult<never>('INCOMPLETE', [{ field: 'linkage', message: `Confirmed related decision ${id} cannot be loaded.` }], traceId) as Failure;
      if (related.currency !== existing.currency) {
        return errResult<never>('INCOMPLETE', [{ field: 'linkage', message: `Related decision ${id} is in ${related.currency}; aggregation needs a validated dated exchange rate.` }], traceId) as Failure;
      }
      amount += BigInt(related.quantity) * BigInt(related.unitPriceMinor);
      subjects.push({ decisionId: related.decisionId, departmentId: related.departmentId, typeKey: related.typeKey });
    }
    return { amount, subjects, linked: linkState.confirmedGroup };
  }

  /** Why `basis` cannot approve this request now (undefined = it can). */
  private async basisProblem(tenantId: string, basis: AuthorityBasis, existing: ApprovalRecord, agg: Aggregation, now: string): Promise<string | undefined> {
    const via = basis.kind === 'DELEGATED' ? ` (delegated by ${basis.holderActorId})` : '';
    if (basis.currency !== existing.currency) return `Approver authority${via} is in ${basis.currency}; decision is in ${existing.currency}.`;
    if (basis.kind === 'DELEGATED' && (existing.makerActorIds.includes(basis.holderActorId) || existing.checkerActorId === basis.holderActorId)) {
      return `The delegated authority${via} belongs to a maker or the checker of this decision; it cannot be used to approve it.`;
    }
    const outside = agg.subjects.filter((s) => !scopeCovers(basis.scope, s));
    if (outside.length > 0) {
      return `Decision(s) ${outside.map((s) => s.decisionId).join(', ')} fall outside the approver's authority scope${via} (${describeScope(basis.scope)}).`;
    }
    if (agg.amount > BigInt(basis.limitMinor)) {
      const linked = agg.linked.length > 0 ? ` (aggregated with related decisions ${agg.linked.join(', ')})` : '';
      return `Amount ${agg.amount}${linked} exceeds approver authority ${basis.limitMinor}${via}; escalate to an approver with sufficient authority.`;
    }
    if (basis.monthlyCumulativeLimitMinor !== undefined) {
      const used = await this.monthlyUsed(tenantId, basis.holderActorId, now.slice(0, 7), existing.id);
      const after = used + BigInt(existing.approvedAmountMinor);
      if (after > BigInt(basis.monthlyCumulativeLimitMinor)) {
        return `Monthly cumulative approvals under ${basis.holderActorId}'s authority would reach ${after}, above the monthly limit ${basis.monthlyCumulativeLimitMinor}${via}.`;
      }
    }
    return undefined;
  }

  /** Approved amounts granted this calendar month (UTC) under `holder`'s authority, excluding one approval. */
  private async monthlyUsed(tenantId: string, holder: string, month: string, excludeId: string): Promise<bigint> {
    let used = 0n;
    for (const r of await this.store.listByTenant(tenantId)) {
      if (r.id === excludeId || r.status !== 'APPROVED_PENDING_RESERVE') continue;
      if ((r.authorityBasis?.holderActorId ?? r.approverActorId) !== holder) continue;
      if ((r.approvedAt ?? r.createdAt).slice(0, 7) !== month) continue;
      used += BigInt(r.approvedAmountMinor);
    }
    return used;
  }

  private async route(tenantId: string, existing: ApprovalRecord, agg: Aggregation, now: string): Promise<ApprovalRouting> {
    const eligible: RoutingCandidate[] = [];
    const excluded: { actorId: string; reason: string }[] = [];
    for (const actorId of await this.authority.authorityHolders(tenantId)) {
      if (existing.makerActorIds.includes(actorId) || existing.checkerActorId === actorId) {
        excluded.push({ actorId, reason: 'Not independent of the maker and checker.' });
        continue;
      }
      const { bases, notes } = await this.authority.effectiveAuthorities(tenantId, actorId, now);
      let found: AuthorityBasis | undefined;
      const reasons: string[] = [...notes];
      for (const b of bases) {
        const p = await this.basisProblem(tenantId, b, existing, agg, now);
        if (!p) {
          found = b;
          break;
        }
        reasons.push(p);
      }
      if (found) eligible.push({ actorId, basis: found });
      else excluded.push({ actorId, reason: reasons.join(' ') || 'No authority in effect.' });
    }
    eligible.sort((a, b) => {
      const d = BigInt(a.basis.limitMinor) - BigInt(b.basis.limitMinor);
      return d < 0n ? -1 : d > 0n ? 1 : a.actorId.localeCompare(b.actorId);
    });
    return {
      decisionId: existing.decisionId,
      decisionVersion: existing.decisionVersion,
      requiredAmountMinor: Number(agg.amount),
      currency: existing.currency,
      linkedDecisionIds: agg.linked,
      eligible,
      ...(eligible[0] ? { nextEligibleActorId: eligible[0].actorId } : {}),
      excluded,
      note: 'Authority holders are listed from the tenant store (eventually consistent on Forge); approval re-assesses authority by key.',
    };
  }

  /**
   * Whether the authority an approval relied on still covers it (undefined = yes). A natural expiry
   * after the approval does not invalidate it (the approval was valid when signed); a revocation,
   * a lower limit, a narrower scope or a currency change does.
   */
  private async currentAuthorityProblem(tenantId: string, rec: ApprovalRecord): Promise<string | undefined> {
    const basis = rec.authorityBasis;
    if (!basis) return 'The approval records no authority basis; a fresh approval is required.';
    const holder = await this.authority.getAuthority(tenantId, basis.holderActorId);
    if (!holder || holder.status !== 'ACTIVE') return `The authority of ${basis.holderActorId} is ${holder?.status ?? 'absent'}.`;
    if (!holder.scope) return `The authority of ${basis.holderActorId} has no scope.`;
    let limit = holder.limitMinor;
    let scope = holder.scope;
    if (basis.kind === 'DELEGATED') {
      const d = basis.delegationId ? await this.authority.getDelegation(tenantId, basis.delegationId) : null;
      if (!d || d.status !== 'ACTIVE') return `Delegation ${basis.delegationId ?? '?'} is ${d?.status ?? 'absent'}.`;
      if (!scopeWithin(d.scope, holder.scope)) return `Delegation ${d.id} is now wider than the delegator's scope.`;
      if (BigInt(d.limitMinor) < BigInt(limit)) limit = d.limitMinor;
      scope = d.scope;
    }
    if (holder.currency !== rec.currency) return `The authority of ${basis.holderActorId} is now in ${holder.currency}.`;
    const outside = (rec.aggregatedSubjects ?? []).filter((s) => !scopeCovers(scope, s));
    if (outside.length > 0) return `Decision(s) ${outside.map((s) => s.decisionId).join(', ')} are now outside the authority scope (${describeScope(scope)}).`;
    const amount = BigInt(rec.aggregatedAmountMinor ?? rec.approvedAmountMinor);
    if (amount > BigInt(limit)) return `The authority used (${limit}) no longer covers ${amount}.`;
    return undefined;
  }

  async getHistory(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<readonly ApprovalEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const id = ApprovalService.approvalIdFor(decisionId, decisionVersion);
      const current = await this.store.get(auth.tenantId, id);
      const events: ApprovalEvent[] = [];
      for (let v = 1; v <= (current?.recordVersion ?? 0); v++) {
        const ev = await this.history.get(auth.tenantId, `${id}:e${v}`);
        if (ev) events.push(ev);
      }
      return okResult(events, current?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** F-15: the record and its history event are written in one atomic store operation. */
  private async saveWithHistory(
    auth: TenantContext,
    rec: ApprovalRecord,
    expectedVersion: number,
    fromStatus: ApprovalStatus | 'NONE',
    reason?: string,
    action: ApprovalEvent['action'] = 'STATUS',
  ): Promise<void> {
    const event: ApprovalEvent = {
      tenantId: auth.tenantId,
      id: `${rec.id}:e${rec.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: rec.createdAt,
      actorId: auth.actorAccountId,
      sourceRef: 'm15:history',
      decisionId: rec.decisionId,
      decisionVersion: rec.decisionVersion,
      fromStatus,
      toStatus: rec.status,
      byActorId: auth.actorAccountId,
      reason,
      action,
    };
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record: rec, expectedVersion },
      { store: this.history, record: event, expectedVersion: 0 },
    ]);
  }
}
