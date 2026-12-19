import { remainingScopeOf } from '../analysis/remaining-scope';
import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { compareDecimal } from '../domain/decimal';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import type { ReservationLine, ReservationTotals } from '../governance/m16-reservation';
import { TenantScopedStore } from '../repositories/interfaces';
import type { BusinessSnapshot, SnapshotHeadRecord } from '../services/m02-business-twin';
import type { DecisionVersionRecord, PaymentScheduleItem } from '../services/m05-decision-intake';
import type { ActualEventRecord } from '../services/m19-execution';
import type { DecisionLifecycleRecord, LifecycleStage } from './m17-lifecycle';

/**
 * M21 — Decision Recovery (BL05 V01–V03; M21-R01..R04).
 *
 * Only the remaining, unexecuted and unbound scope of a STALE decision is repaired; executed
 * actuals and bound obligations are frozen (never undone) and their holds retained.
 *
 *  1. startRecovery (a maker of the decision): records a RecoveryPlan — the frozen actual events
 *     and bound lines, the unbound claims that will be replaced, and the remaining quantity and
 *     payment schedule measured against the current data head — and moves STALE → RECOVERY.
 *  2. The maker saves a new M05 version for the remainder, pinned to the data head, and links it
 *     (linkRecoveryVersion; RECOVERY → DRAFT). Only the linked version can be resubmitted (M17).
 *  3. The new version goes through the normal path: persisted analysis (M12 repair candidates and
 *     M14 comparison on it), controls, an independent check and a FRESH independent approval (M15).
 *  4. Its reservation (M16) atomically replaces the stale version's unbound holds and carries the
 *     bound ones; a failed amendment leaves the original hold (one all-or-nothing commit).
 *  5. Execution plans (M18) are generated for the new version only; the old tasks are kept.
 * If no feasible version is approved, the decision stays blocked or is cancelled once its unbound
 * hold is released (bound obligations remain).
 */
export interface RecoveryPlanRecord extends RecordEnvelope {
  readonly planId: string;
  readonly decisionId: string;
  readonly staleVersion: number;
  readonly staleVersionId: string;
  readonly triggerRunId?: string;
  readonly reason: string;
  /** Actual events (M19) and bound reservation lines (M16) that are frozen. */
  readonly frozenEventIds: readonly string[];
  readonly boundObligations: readonly { readonly reservationId: string; readonly resourceKey: string; readonly obligationId?: string; readonly boundMinor: number; readonly consumedMinor: number }[];
  /** Unbound holds of the stale version: replaceable only by this decision's recovery version. */
  readonly remainingClaims: readonly { readonly reservationId: string; readonly resourceKey: string; readonly heldUnboundMinor: number }[];
  readonly measuredOnSnapshotId: string;
  readonly decidedQty: string;
  readonly unit: string;
  /** Remaining quantity (exact decimal); null = cannot be established (see quantityIssues). */
  readonly remainingQty: string | null;
  readonly remainingPayments: readonly PaymentScheduleItem[];
  readonly currency: string;
  readonly quantityIssues: readonly string[];
  readonly notes: readonly string[];
  readonly status: 'OPEN' | 'NEW_VERSION_LINKED';
  readonly newVersion?: number;
  readonly linkedBy?: string;
  readonly linkedAt?: string;
  readonly startedBy: string;
}

export type RecoveryStatus = 'OPEN' | 'NEW_VERSION_LINKED' | 'RECOVERED' | 'CANCELLED';

export const recoveryPlanId = (decisionId: string, staleVersion: number): string => `REC.${decisionId}.v${staleVersion}`;

/** M17 port: the version linked for resubmission out of a recovery (null = none linked). */
export interface RecoveryLinkReader {
  linkedVersion(tenantId: string, decisionId: string, staleVersion: number): Promise<number | null>;
}

export class StoreRecoveryLinkReader implements RecoveryLinkReader {
  constructor(private readonly plans: TenantScopedStore<RecoveryPlanRecord>) {}
  async linkedVersion(tenantId: string, decisionId: string, staleVersion: number): Promise<number | null> {
    const plan = await this.plans.get(tenantId, recoveryPlanId(decisionId, staleVersion));
    return plan && plan.status === 'NEW_VERSION_LINKED' && plan.newVersion !== undefined ? plan.newVersion : null;
  }
}

export interface RecoveryDeps {
  readonly plans: TenantScopedStore<RecoveryPlanRecord>;
  readonly lifecycle: TenantScopedStore<DecisionLifecycleRecord>;
  readonly decisions: {
    getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null>;
    getVersion(tenantId: string, decisionId: string, version: number): Promise<DecisionVersionRecord | null>;
  };
  readonly twin: {
    getHead(tenantId: string): Promise<SnapshotHeadRecord | null>;
    loadSnapshot(tenantId: string, snapshotId: string): Promise<BusinessSnapshot | null>;
  };
  readonly reservations: {
    getDecisionHolds(tenantId: string, decisionId: string): Promise<readonly ReservationLine[]>;
    getReservationTotals(tenantId: string, decisionId: string, decisionVersion: number): Promise<ReservationTotals | null>;
  };
  readonly actuals: { eventsFor(tenantId: string, decisionId: string): Promise<readonly ActualEventRecord[]> };
  /** The latest STALE revalidation run of the version, for the plan's trigger reference. */
  readonly staleRun?: (tenantId: string, decisionId: string, decisionVersion: number) => Promise<string | undefined>;
  readonly transitions: {
    transition(
      auth: Partial<TenantContext> | undefined,
      input: { readonly decisionId: string; readonly decisionVersion: number; readonly targetStage: LifecycleStage; readonly reason?: string },
      expectedVersion: number,
    ): Promise<Result<DecisionLifecycleRecord>>;
  };
  readonly now?: () => string;
}

export class DecisionRecoveryService {
  private readonly now: () => string;

  constructor(private readonly deps: RecoveryDeps) {
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  private async makerLifecycle(auth: TenantContext, decisionId: string): Promise<DecisionLifecycleRecord> {
    const lc = await this.deps.lifecycle.get(auth.tenantId, decisionId);
    if (!lc) throw new DiffluentError('NOT_FOUND', 'No lifecycle record for this decision.');
    if (!lc.makerActorIds.includes(auth.actorAccountId)) throw new DiffluentError('FORBIDDEN', 'Only a maker of this decision can recover it.');
    return lc;
  }

  async startRecovery(authInput: Partial<TenantContext> | undefined, input: { readonly decisionId: string; readonly reason: string }): Promise<Result<{ readonly plan: RecoveryPlanRecord; readonly stage: LifecycleStage }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']);
      const t = auth.tenantId;
      const decisionId = typeof input.decisionId === 'string' ? input.decisionId.trim() : '';
      if (!decisionId) return errResult('VALIDATION_ERROR', [{ field: 'decisionId', message: 'decisionId is required.' }], traceId);
      const lc = await this.makerLifecycle(auth, decisionId);
      const planId = recoveryPlanId(decisionId, lc.decisionVersion);
      const existing = await this.deps.plans.get(t, planId);
      if (existing) return okResult(await this.enterRecovery(auth, lc, existing), existing.recordVersion, traceId);
      if (lc.stage !== 'STALE') return errResult('CONFLICT', [{ field: 'stage', message: `Recovery starts from STALE; the decision is ${lc.stage}.` }], traceId);
      const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (!reason || reason.length > 500) return errResult('VALIDATION_ERROR', [{ field: 'reason', message: 'A reason (at most 500 characters) is required.' }], traceId);

      const stale = await this.deps.decisions.getVersion(t, decisionId, lc.decisionVersion);
      if (!stale) throw new DiffluentError('STORAGE_ERROR', `Version ${lc.decisionVersion} of ${decisionId} cannot be read.`);
      const head = await this.deps.twin.getHead(t);
      const snapshotId = head?.snapshotId ?? stale.snapshotId;
      const snapshot = await this.deps.twin.loadSnapshot(t, snapshotId);
      if (!snapshot) throw new DiffluentError('STORAGE_ERROR', `Snapshot ${snapshotId} cannot be read.`);
      const lines = await this.deps.reservations.getDecisionHolds(t, decisionId);
      const actuals = await this.deps.actuals.eventsFor(t, decisionId);
      const scope = remainingScopeOf({ decision: stale, snapshot, lines, actuals, forRecoveryPlan: true });
      const own = lines.filter((l) => l.decisionId === decisionId);
      const triggerRunId = this.deps.staleRun ? await this.deps.staleRun(t, decisionId, lc.decisionVersion) : undefined;
      const at = this.now();
      const plan: RecoveryPlanRecord = {
        tenantId: t,
        id: planId,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        sourceRef: 'm21:recovery',
        planId,
        decisionId,
        staleVersion: lc.decisionVersion,
        staleVersionId: `${decisionId}.v${lc.decisionVersion}`,
        ...(triggerRunId ? { triggerRunId } : {}),
        reason,
        frozenEventIds: [
          ...actuals.filter((e) => e.decisionVersion <= lc.decisionVersion).map((e) => `M19:${e.eventId}`),
          ...own.filter((l) => l.convertedBoundMinor + l.consumedActualMinor > 0).map((l) => `M16:${l.reservationId}`),
        ],
        boundObligations: own
          .filter((l) => l.convertedBoundMinor + l.consumedActualMinor > 0)
          .map((l) => ({ reservationId: l.reservationId, resourceKey: l.resourceKey, ...(l.obligationId ? { obligationId: l.obligationId } : {}), boundMinor: l.convertedBoundMinor, consumedMinor: l.consumedActualMinor })),
        remainingClaims: own.filter((l) => l.heldUnboundMinor > 0).map((l) => ({ reservationId: l.reservationId, resourceKey: l.resourceKey, heldUnboundMinor: l.heldUnboundMinor })),
        measuredOnSnapshotId: snapshot.id,
        decidedQty: stale.quantity,
        unit: stale.unit,
        remainingQty: scope.quantity ?? null,
        remainingPayments: scope.payments,
        currency: stale.currency,
        quantityIssues: scope.quantityIssues,
        notes: scope.notes,
        status: 'OPEN',
        startedBy: auth.actorAccountId,
      };
      try {
        await this.deps.plans.put(t, plan, 0);
      } catch (err) {
        const winner = err instanceof DiffluentError && (err.code === 'STALE_VERSION' || err.code === 'CONFLICT') ? await this.deps.plans.get(t, planId) : null;
        if (!winner) throw err;
        return okResult(await this.enterRecovery(auth, lc, winner), winner.recordVersion, traceId);
      }
      return okResult(await this.enterRecovery(auth, lc, plan), plan.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** STALE → RECOVERY through M17 (retried on every repeat until recorded). */
  private async enterRecovery(auth: TenantContext, lc: DecisionLifecycleRecord, plan: RecoveryPlanRecord): Promise<{ readonly plan: RecoveryPlanRecord; readonly stage: LifecycleStage }> {
    if (lc.stage !== 'STALE' || lc.decisionVersion !== plan.staleVersion) return { plan, stage: lc.stage };
    const moved = await this.deps.transitions.transition(auth, { decisionId: plan.decisionId, decisionVersion: plan.staleVersion, targetStage: 'RECOVERY', reason: `M21 ${plan.planId}: ${plan.reason}` }, lc.recordVersion);
    if (!moved.ok) throw new DiffluentError(moved.code === 'STALE_VERSION' ? 'STALE_VERSION' : 'CONFLICT', `The recovery plan is recorded but the lifecycle could not enter RECOVERY (${moved.issues.map((i) => i.message).join(' ')}); retry.`);
    return { plan, stage: moved.data.stage };
  }

  /**
   * Links the maker's new M05 version for the remainder. It must be newer than the stale version,
   * pinned to the current data head, for the same SKU, unit and currency, and no larger than the
   * remaining quantity. RECOVERY → DRAFT, after which only this version can be resubmitted.
   */
  async linkRecoveryVersion(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly newVersion: number },
    expectedVersion: number,
  ): Promise<Result<{ readonly plan: RecoveryPlanRecord; readonly stage: LifecycleStage }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']);
      const t = auth.tenantId;
      const lc = await this.makerLifecycle(auth, input.decisionId);
      const plan = await this.deps.plans.get(t, recoveryPlanId(input.decisionId, lc.decisionVersion));
      if (!plan) return errResult('NOT_FOUND', [{ field: 'decisionId', message: 'No recovery plan for the version the lifecycle tracks; start recovery first.' }], traceId);
      if (plan.recordVersion !== expectedVersion) return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `The recovery plan is at version ${plan.recordVersion}.` }], traceId);
      if (lc.stage !== 'RECOVERY' && lc.stage !== 'DRAFT') return errResult('CONFLICT', [{ field: 'stage', message: `A recovery version is linked at RECOVERY or DRAFT; the decision is ${lc.stage}.` }], traceId);
      const decision = await this.deps.decisions.getDecision(t, input.decisionId);
      if (!decision || !Number.isSafeInteger(input.newVersion) || decision.recordVersion !== input.newVersion || input.newVersion <= plan.staleVersion) {
        return errResult('CONFLICT', [{ field: 'newVersion', message: `Link the current M05 version, newer than v${plan.staleVersion}.` }], traceId);
      }
      const stale = await this.deps.decisions.getVersion(t, input.decisionId, plan.staleVersion);
      const head = await this.deps.twin.getHead(t);
      if (head && decision.snapshotId !== head.snapshotId) {
        return errResult('CONFLICT', [{ field: 'snapshotId', message: `The recovery version must be pinned to the current data head ${head.snapshotId}.` }], traceId);
      }
      if (!stale || decision.sku !== stale.sku || decision.unit !== plan.unit || decision.currency !== plan.currency) {
        return errResult('VALIDATION_ERROR', [{ field: 'newVersion', message: 'A recovery version keeps the SKU, unit and currency of the stale version (a different purchase is a new decision).' }], traceId);
      }
      if (plan.remainingQty === null) return errResult('INCOMPLETE', [{ field: 'remainingQty', message: `The remaining quantity cannot be established: ${plan.quantityIssues.join(' ')}` }], traceId);
      if (compareDecimal(decision.quantity, plan.remainingQty) > 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'quantity', message: `A recovery version covers only the unexecuted, unbound remainder (${plan.remainingQty} ${plan.unit}).` }], traceId);
      }
      const at = this.now();
      const next: RecoveryPlanRecord = { ...plan, recordVersion: plan.recordVersion + 1, createdAt: at, actorId: auth.actorAccountId, status: 'NEW_VERSION_LINKED', newVersion: input.newVersion, linkedBy: auth.actorAccountId, linkedAt: at };
      await this.deps.plans.put(t, next, plan.recordVersion);
      if (lc.stage !== 'RECOVERY') return okResult({ plan: next, stage: lc.stage }, next.recordVersion, traceId);
      const moved = await this.deps.transitions.transition(auth, { decisionId: plan.decisionId, decisionVersion: plan.staleVersion, targetStage: 'DRAFT', reason: `M21 ${plan.planId}: recovery version v${input.newVersion} linked` }, lc.recordVersion);
      if (!moved.ok) return errResult(moved.code, [{ field: 'stage', message: `The version is linked but the lifecycle could not return to DRAFT: ${moved.issues.map((i) => i.message).join(' ')} Link again to retry.` }], traceId);
      return okResult({ plan: next, stage: moved.data.stage }, next.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getRecoveryPlan(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<{ readonly plan: RecoveryPlanRecord; readonly status: RecoveryStatus }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const t = auth.tenantId;
      const plans = (await this.deps.plans.listByTenant(t)).filter((p) => p.decisionId === decisionId).sort((a, b) => b.staleVersion - a.staleVersion);
      const lc = await this.deps.lifecycle.get(t, decisionId);
      // Key read first (strongly consistent), the listing only for an older plan.
      const plan = (lc ? await this.deps.plans.get(t, recoveryPlanId(decisionId, lc.decisionVersion)) : null) ?? plans[0] ?? null;
      if (!plan) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `No recovery plan for ${decisionId}.` }], traceId);
      let status: RecoveryStatus = plan.status;
      if (lc?.stage === 'CANCELLED') status = 'CANCELLED';
      else if (plan.newVersion !== undefined && (await this.deps.reservations.getReservationTotals(t, decisionId, plan.newVersion))) status = 'RECOVERED';
      return okResult({ plan, status }, plan.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
