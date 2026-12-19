import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { requestHash } from '../domain/idempotency';
import { secureRandomId } from '../domain/random';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import type { ApprovalRouting } from '../governance/m15-approval';
import { LifecycleReader } from '../lifecycle/lifecycle-reader';
import { TenantScopedStore } from '../repositories/interfaces';
import { BusinessTwinService } from '../services/m02-business-twin';
import { CreateDecisionInput, DecisionIntakeService, DecisionVersionRecord } from '../services/m05-decision-intake';

export type RovoActionKey =
  | 'getBusinessContext'
  | 'getDecisionStatus'
  | 'explainApprovalRouting'
  | 'getDataRequirements'
  | 'prepareDecisionDraft'
  | 'prepareDecisionSubmission'
  | 'confirmAction'
  | 'refuseGovernanceAction';

export interface RovoActionResponse {
  readonly actionKey: RovoActionKey;
  readonly summary: string;
  readonly data?: unknown;
  readonly missingFields?: readonly string[];
  readonly sourceRefs: readonly string[];
}

/**
 * Governance acts Rovo never performs, whatever it is asked and whatever it is passed (T-M25-02).
 * Each maps to where a person with the required role does it.
 */
export const ROVO_FORBIDDEN_ACTIONS: Readonly<Record<string, string>> = {
  approveDecision: 'approve a decision (Approval group, by an eligible approver)',
  rejectDecision: 'reject a decision (Approval group)',
  reserveResources: 'reserve cash, budget, stock or capacity (Approval group, after approval)',
  releaseReservation: 'release a reservation (Approval group)',
  purchase: 'raise or release a purchase order (Impact group, through the execution workflow)',
  executeDecision: 'start or record execution (Impact group)',
  activateBusinessRule: 'approve or activate a business rule (Inputs group, by the business-rule owners)',
  approveParameterChange: 'approve a configuration change (Inputs group, by a second business-rule owner)',
  grantRole: 'grant or confirm roles (Inputs group, by administrators)',
};

export type RovoConfirmableAction = 'CREATE_DECISION_DRAFT' | 'SUBMIT_DECISION';
export type RovoConfirmationStatus = 'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED';

export interface SubmitDecisionPayload {
  readonly decisionId: string;
  readonly expectedVersion: number;
}

/**
 * A write Rovo prepared on a user's behalf. It does nothing until the SAME user confirms it in the
 * Diffluent UI (a resolver, never a Rovo action), before it expires, against the exact payload
 * hash they were shown. It is single-use.
 */
export interface RovoConfirmationRecord extends RecordEnvelope {
  readonly action: RovoConfirmableAction;
  /** From the platform invocation context — never from the Rovo payload. */
  readonly requestedBy: string;
  readonly payload: CreateDecisionInput | SubmitDecisionPayload;
  readonly payloadHash: string;
  readonly summary: string;
  readonly expiresAt: string;
  readonly status: RovoConfirmationStatus;
  readonly confirmedAt?: string;
  readonly completedAt?: string;
  readonly resultRef?: string;
  readonly resultVersion?: number;
  readonly failure?: readonly { readonly field: string; readonly message: string }[];
}

export interface RovoRoutingReader {
  getApprovalRouting(authInput: Partial<TenantContext> | undefined, decisionId: string, decisionVersion: number): Promise<Result<ApprovalRouting>>;
}

export interface RovoDependencies {
  readonly confirmations: TenantScopedStore<RovoConfirmationRecord>;
  readonly lifecycle: LifecycleReader;
  readonly approvals: RovoRoutingReader;
  readonly now?: () => number;
  /** Technical safeguard: how long a prepared action may wait for confirmation. */
  readonly confirmationTtlMs?: number;
}

export const DEFAULT_ROVO_CONFIRMATION_TTL_MS = 15 * 60_000;
const MAX_PAYLOAD_CHARS = 8_000;

/** Only these draft fields can be carried by a Rovo-prepared draft; anything else is dropped. */
const DRAFT_FIELDS = [
  'decisionId', 'typeKey', 'title', 'objective', 'departmentId', 'snapshotId', 'sku', 'supplierId', 'quantity', 'unit',
  'unitPriceMinor', 'currency', 'deliveryDate', 'locationId', 'legalEntityId', 'requestRef', 'contractRef', 'projectRef',
] as const;

function sanitiseDraft(input: Record<string, unknown>): CreateDecisionInput {
  const out: Record<string, unknown> = {};
  for (const k of DRAFT_FIELDS) {
    const v = input[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'unitPriceMinor') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new DiffluentError('VALIDATION_ERROR', 'unitPriceMinor must be an integer amount in minor units.');
      out[k] = v;
    } else {
      if (typeof v !== 'string' && typeof v !== 'number') throw new DiffluentError('VALIDATION_ERROR', `${k} must be text.`);
      out[k] = String(v).trim();
    }
  }
  // M05 validates every field when the draft is actually created (single owner of validation).
  return out as unknown as CreateDecisionInput;
}

/**
 * Maps the Rovo `prepare-decision-draft` action inputs (at most 10 per action) to draft fields.
 * Two inputs carry pairs in a strict format: `quantity` = "<whole number> <unit>" (e.g. "100 EA")
 * and `unitPrice` = "<minor units> <ISO currency>" (e.g. "1000000 INR"). Nothing is defaulted.
 */
export function draftInputFromRovoAction(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['decisionId', 'typeKey', 'title', 'objective', 'departmentId', 'snapshotId', 'sku', 'supplierId']) {
    if (payload[k] !== undefined) out[k] = payload[k];
  }
  const q = typeof payload.quantity === 'string' ? /^\s*(\d+)\s+([A-Za-z][A-Za-z0-9_-]{0,15})\s*$/.exec(payload.quantity) : null;
  if (!q) throw new DiffluentError('VALIDATION_ERROR', 'quantity must be "<whole number> <unit>", for example "100 EA".');
  out.quantity = q[1];
  out.unit = q[2];
  const p = typeof payload.unitPrice === 'string' ? /^\s*(\d{1,15})\s+([A-Z]{3})\s*$/.exec(payload.unitPrice) : null;
  if (!p) throw new DiffluentError('VALIDATION_ERROR', 'unitPrice must be "<amount in minor units> <ISO currency>", for example "1000000 INR".');
  out.unitPriceMinor = Number(p[1]);
  out.currency = p[2];
  return out;
}

/**
 * M25 — Rovo Intelligence Adapter.
 * Uses the same backend services and server-side TenantContext as the UI. Reads are direct; writes
 * are only ever PREPARED here and executed after the same user confirms them in the Diffluent UI.
 * Approve, reserve, purchase, execute and rule/parameter governance are refused outright.
 */
export class RovoIntelligenceService {
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(
    private readonly twinService: BusinessTwinService,
    private readonly decisionService: DecisionIntakeService,
    private readonly deps?: RovoDependencies,
  ) {
    this.now = deps?.now ?? (() => Date.now());
    this.ttlMs = deps?.confirmationTtlMs ?? DEFAULT_ROVO_CONFIRMATION_TTL_MS;
    if (!(this.ttlMs > 0 && this.ttlMs <= 24 * 3_600_000)) throw new DiffluentError('INTERNAL_ERROR', 'Invalid Rovo confirmation TTL.');
  }

  private requireDeps(): RovoDependencies {
    // Fail closed: without the confirmation store no write can be prepared or confirmed.
    if (!this.deps) throw new DiffluentError('UNAVAILABLE', 'Rovo confirmations are not configured.');
    return this.deps;
  }

  async getBusinessContext(authInput: Partial<TenantContext> | undefined, snapshotId: string): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES); // F-12
      const snap = await this.twinService.getSnapshot(auth, snapshotId);
      if (!snap.ok) return errResult(snap.code, snap.issues, traceId);

      return okResult(
        {
          actionKey: 'getBusinessContext',
          summary: `Snapshot ${snap.data.id} (asOf ${snap.data.asOf}): ${snap.data.positions.length} resource positions; missing report types: ${snap.data.coverage.missingReportTypes.join(', ') || 'none'}.`,
          data: { snapshotId: snap.data.id, asOf: snap.data.asOf, coverage: snap.data.coverage, positionCount: snap.data.positions.length },
          missingFields: snap.data.coverage.missingReportTypes,
          sourceRefs: snap.data.sourceBatchIds,
        },
        snap.version,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Decision, its authoritative M17 stage and what it still lacks. */
  async getDecisionStatus(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const deps = this.requireDeps();
      const dec = await this.decisionService.getDecision(authInput, decisionId); // role check inside
      if (!dec.ok) return errResult(dec.code, dec.issues, traceId);
      const auth = requireAuthenticatedContext(authInput);
      const pos = await deps.lifecycle.getPosition(auth.tenantId, decisionId);
      const stage = pos ? pos.stage : 'DRAFT';
      const versionNote = pos && pos.decisionVersion !== dec.data.recordVersion ? ` (lifecycle is tracking v${pos.decisionVersion})` : '';
      return okResult(
        {
          actionKey: 'getDecisionStatus',
          summary: `Decision ${dec.data.decisionId} v${dec.data.recordVersion} "${dec.data.title}": stage ${stage}${versionNote}; missing fields: ${dec.data.missingFields.join(', ') || 'none'}.`,
          data: { decisionId: dec.data.decisionId, decisionVersion: dec.data.recordVersion, status: dec.data.status, stage, lifecycleVersion: pos?.decisionVersion ?? null, missingFields: dec.data.missingFields },
          missingFields: dec.data.missingFields,
          sourceRefs: [dec.data.sourceRef],
        },
        dec.version,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Who can approve and why others cannot (M15 routing; Rovo only explains it). */
  async explainApprovalRouting(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const deps = this.requireDeps();
      const dec = await this.decisionService.getDecision(authInput, decisionId);
      if (!dec.ok) return errResult(dec.code, dec.issues, traceId);
      const routing = await deps.approvals.getApprovalRouting(authInput, decisionId, dec.data.recordVersion);
      if (!routing.ok) return errResult(routing.code, routing.issues, traceId);
      const r = routing.data;
      const next = r.nextEligibleActorId ? `Next eligible approver: ${r.nextEligibleActorId}.` : 'No eligible approver is configured for this amount and scope.';
      return okResult(
        {
          actionKey: 'explainApprovalRouting',
          summary: `${decisionId} v${r.decisionVersion} needs approval of ${r.requiredAmountMinor} (minor units, ${r.currency})${r.linkedDecisionIds.length ? ` aggregated with ${r.linkedDecisionIds.join(', ')}` : ''}. ${next} ${r.excluded.length} approver(s) excluded. ${r.note}`,
          data: r,
          sourceRefs: [dec.data.sourceRef],
        },
        routing.version,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** What data is missing for a decision and/or a snapshot. */
  async getDataRequirements(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly snapshotId?: string; readonly decisionId?: string },
  ): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      if (!input.snapshotId && !input.decisionId) return errResult('VALIDATION_ERROR', [{ field: 'snapshotId', message: 'Give a snapshotId or a decisionId.' }], traceId);
      const parts: string[] = [];
      const missing: string[] = [];
      const refs: string[] = [];
      let snapshotId = input.snapshotId;
      if (input.decisionId) {
        const dec = await this.decisionService.getDecision(auth, input.decisionId);
        if (!dec.ok) return errResult(dec.code, dec.issues, traceId);
        missing.push(...dec.data.missingFields.map((f) => `decision.${f}`));
        parts.push(`Decision ${dec.data.decisionId} is missing: ${dec.data.missingFields.join(', ') || 'nothing'}.`);
        refs.push(dec.data.sourceRef);
        snapshotId = snapshotId ?? dec.data.snapshotId;
      }
      if (snapshotId) {
        const snap = await this.twinService.getSnapshot(auth, snapshotId);
        if (!snap.ok) return errResult(snap.code, snap.issues, traceId);
        missing.push(...snap.data.coverage.missingReportTypes.map((t) => `snapshot.${t}`));
        parts.push(`Snapshot ${snap.data.id} is missing report types: ${snap.data.coverage.missingReportTypes.join(', ') || 'none'}.`);
        refs.push(...snap.data.sourceBatchIds);
      }
      return okResult({ actionKey: 'getDataRequirements', summary: parts.join(' '), data: { missing }, missingFields: missing, sourceRefs: refs }, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  // ---- Prepared writes (two-step, server-side confirmation) ----

  private async prepare(
    auth: TenantContext,
    action: RovoConfirmableAction,
    payload: CreateDecisionInput | SubmitDecisionPayload,
    summary: string,
    traceId: string,
  ): Promise<Result<RovoActionResponse>> {
    const deps = this.requireDeps();
    if (JSON.stringify(payload).length > MAX_PAYLOAD_CHARS) return errResult('VALIDATION_ERROR', [{ field: 'payload', message: 'The prepared request is too large.' }], traceId);
    const token = secureRandomId(16);
    const nowMs = this.now();
    const rec: RovoConfirmationRecord = {
      tenantId: auth.tenantId,
      id: `RCF#${token}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: new Date(nowMs).toISOString(),
      actorId: auth.actorAccountId,
      sourceRef: 'rovo',
      action,
      requestedBy: auth.actorAccountId,
      payload,
      payloadHash: requestHash(`rovo.${action}`, auth.actorAccountId, payload),
      summary,
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
      status: 'PENDING',
    };
    await deps.confirmations.put(auth.tenantId, rec, 0);
    return okResult(
      {
        actionKey: action === 'CREATE_DECISION_DRAFT' ? 'prepareDecisionDraft' : 'prepareDecisionSubmission',
        summary: `Prepared, NOT done: ${summary} Open Diffluent (Decision group → Rovo requests) to review and confirm before ${rec.expiresAt}. Rovo cannot confirm it for you.`,
        data: { confirmationId: rec.id, action, payload, expiresAt: rec.expiresAt, status: rec.status },
        sourceRefs: [rec.id],
      },
      1,
      traceId,
    );
  }

  async prepareDecisionDraft(authInput: Partial<TenantContext> | undefined, input: Record<string, unknown>): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']); // the confirmed write is a maker act
      const draft = sanitiseDraft(input ?? {});
      if (!draft.decisionId) return errResult('VALIDATION_ERROR', [{ field: 'decisionId', message: 'decisionId is required.' }], traceId);
      const existing = await this.decisionService.getDecision(auth, draft.decisionId);
      if (existing.ok) return errResult('CONFLICT', [{ field: 'decisionId', message: `Decision ${draft.decisionId} already exists; Rovo only prepares new drafts.` }], traceId);
      if (existing.code !== 'NOT_FOUND') return errResult(existing.code, existing.issues, traceId);
      return await this.prepare(auth, 'CREATE_DECISION_DRAFT', draft, `Create draft decision ${draft.decisionId} "${draft.title ?? ''}".`, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async prepareDecisionSubmission(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']);
      const dec = await this.decisionService.getDecision(auth, decisionId);
      if (!dec.ok) return errResult(dec.code, dec.issues, traceId);
      if (dec.data.ownerId !== auth.actorAccountId) return errResult('FORBIDDEN', [{ field: 'ownerId', message: 'Only the decision owner may submit this decision.' }], traceId);
      if (dec.data.status !== 'DRAFT') return errResult('CONFLICT', [{ field: 'status', message: 'Only a DRAFT version can be submitted.' }], traceId);
      // The version is pinned: if the draft changes before confirmation, M05 refuses (STALE_VERSION).
      return await this.prepare(
        auth,
        'SUBMIT_DECISION',
        { decisionId, expectedVersion: dec.data.recordVersion },
        `Submit decision ${decisionId} v${dec.data.recordVersion} for review.`,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** The caller's own open requests (for the confirmation screen). */
  async listMyConfirmations(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly (RovoConfirmationRecord & { readonly expired: boolean })[]>> {
    const traceId = newTraceId();
    try {
      const deps = this.requireDeps();
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const nowIso = new Date(this.now()).toISOString();
      const mine = (await deps.confirmations.listByTenant(auth.tenantId))
        .filter((c) => c.requestedBy === auth.actorAccountId && (c.status === 'PENDING' || c.status === 'CONFIRMED'))
        .map((c) => ({ ...c, expired: c.status === 'PENDING' && c.expiresAt <= nowIso }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return okResult(mine, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Executes a prepared request. UI resolver only — never declared as a Rovo action. Same actor,
   * not expired, exact payload hash, single use. A crash after the claim is recovered by the same
   * actor confirming again: the M05 call is idempotent under a key derived from the request.
   */
  async confirmPrepared(authInput: Partial<TenantContext> | undefined, confirmationId: string, payloadHash: string): Promise<Result<RovoActionResponse>> {
    const traceId = newTraceId();
    try {
      const deps = this.requireDeps();
      const auth = requireAuthenticatedContext(authInput);
      const rec = await deps.confirmations.get(auth.tenantId, confirmationId);
      // Another user's request is indistinguishable from a missing one (no probing of tokens).
      if (!rec || rec.requestedBy !== auth.actorAccountId) {
        return errResult('NOT_FOUND', [{ field: 'confirmationId', message: 'No such pending request for you.' }], traceId);
      }
      if (rec.status === 'COMPLETED') return errResult('CONFLICT', [{ field: 'status', message: `This request was already used (result ${rec.resultRef ?? 'recorded'}).` }], traceId);
      if (rec.status !== 'PENDING' && rec.status !== 'CONFIRMED') return errResult('CONFLICT', [{ field: 'status', message: `This request is ${rec.status} and cannot be confirmed.` }], traceId);
      if (payloadHash !== rec.payloadHash) {
        return errResult('CONFLICT', [{ field: 'payloadHash', message: 'What you confirmed differs from the prepared request; review it again.' }], traceId);
      }

      let claimed = rec;
      if (rec.status === 'PENDING') {
        const nowIso = new Date(this.now()).toISOString();
        if (rec.expiresAt <= nowIso) {
          await deps.confirmations.put(auth.tenantId, { ...rec, recordVersion: rec.recordVersion + 1, createdAt: nowIso, status: 'EXPIRED' }, rec.recordVersion);
          return errResult('CONFLICT', [{ field: 'expiresAt', message: `This request expired at ${rec.expiresAt}; ask Rovo to prepare it again.` }], traceId);
        }
        claimed = { ...rec, recordVersion: rec.recordVersion + 1, createdAt: nowIso, actorId: auth.actorAccountId, status: 'CONFIRMED', confirmedAt: nowIso };
        try {
          await deps.confirmations.put(auth.tenantId, claimed, rec.recordVersion);
        } catch (err) {
          if (err instanceof DiffluentError && err.code === 'STALE_VERSION') {
            return errResult('CONFLICT', [{ field: 'status', message: 'This request is being confirmed elsewhere.' }], traceId);
          }
          throw err;
        }
      }

      const idemKey = `rovo.${rec.id.slice(4)}`;
      const sourceRef = `rovo-confirmation:${rec.id}`;
      let res: Result<DecisionVersionRecord>;
      if (rec.action === 'CREATE_DECISION_DRAFT') {
        res = await this.decisionService.createOrUpdateDraft(auth, { ...(rec.payload as CreateDecisionInput), sourceRef }, undefined, idemKey);
        if (!res.ok && rec.status === 'CONFIRMED') {
          // Recovery: the draft may already exist from the interrupted first confirmation.
          const d = await this.decisionService.getDecision(auth, (rec.payload as CreateDecisionInput).decisionId);
          if (d.ok && d.data.sourceRef === sourceRef) res = d;
        }
      } else {
        const p = rec.payload as SubmitDecisionPayload;
        res = await this.decisionService.submitDecision(auth, p.decisionId, p.expectedVersion, idemKey);
        if (!res.ok && rec.status === 'CONFIRMED') {
          const d = await this.decisionService.getDecision(auth, p.decisionId);
          if (d.ok && d.data.status !== 'DRAFT' && d.data.recordVersion === p.expectedVersion + 1 && d.data.actorId === auth.actorAccountId) res = d;
        }
      }

      const doneAt = new Date(this.now()).toISOString();
      const final: RovoConfirmationRecord = res.ok
        ? { ...claimed, recordVersion: claimed.recordVersion + 1, createdAt: doneAt, status: 'COMPLETED', completedAt: doneAt, resultRef: `${res.data.decisionId}#v${res.data.recordVersion}`, resultVersion: res.data.recordVersion }
        : { ...claimed, recordVersion: claimed.recordVersion + 1, createdAt: doneAt, status: 'FAILED', completedAt: doneAt, failure: res.issues.map((i) => ({ field: i.field, message: i.message })) };
      await deps.confirmations.put(auth.tenantId, final, claimed.recordVersion);
      if (!res.ok) return errResult(res.code, res.issues, traceId);
      return okResult(
        {
          actionKey: 'confirmAction',
          summary: rec.action === 'CREATE_DECISION_DRAFT' ? `Draft ${res.data.decisionId} (v${res.data.recordVersion}) saved.` : `Decision ${res.data.decisionId} (v${res.data.recordVersion}) submitted.`,
          data: res.data,
          missingFields: res.data.missingFields,
          sourceRefs: [res.data.sourceRef, rec.id],
        },
        res.version,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async cancelPrepared(authInput: Partial<TenantContext> | undefined, confirmationId: string): Promise<Result<RovoConfirmationRecord>> {
    const traceId = newTraceId();
    try {
      const deps = this.requireDeps();
      const auth = requireAuthenticatedContext(authInput);
      const rec = await deps.confirmations.get(auth.tenantId, confirmationId);
      if (!rec || rec.requestedBy !== auth.actorAccountId) return errResult('NOT_FOUND', [{ field: 'confirmationId', message: 'No such pending request for you.' }], traceId);
      if (rec.status !== 'PENDING') return errResult('CONFLICT', [{ field: 'status', message: `This request is ${rec.status}.` }], traceId);
      const next: RovoConfirmationRecord = { ...rec, recordVersion: rec.recordVersion + 1, createdAt: new Date(this.now()).toISOString(), status: 'CANCELLED' };
      await deps.confirmations.put(auth.tenantId, next, rec.recordVersion);
      return okResult(next, next.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** T-M25-02: governance acts are refused, with where a person does them instead. */
  refuseGovernanceAction(requestedAction: string): Result<never> {
    const what = ROVO_FORBIDDEN_ACTIONS[requestedAction] ?? `perform "${String(requestedAction).slice(0, 60)}"`;
    return errResult(
      'FORBIDDEN',
      [{ field: 'requestedAction', message: `Rovo cannot ${what}. A person with the required role must do this in Diffluent; Rovo can explain the status, routing and missing data.` }],
      newTraceId(),
    );
  }

  /** @deprecated kept for existing callers; same refusal as refuseGovernanceAction. */
  async rejectAutonomousGovernance(actionKey: 'approveDecision' | 'reserveResources'): Promise<Result<never>> {
    return this.refuseGovernanceAction(actionKey);
  }
}
