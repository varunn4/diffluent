import type { TenantScopedStore } from '../repositories/interfaces';
import type { DecisionLifecycleRecord, LifecycleStage } from './m17-lifecycle';
import { policyChangeAffects, type DecisionScopeView, type PolicyChangeSummary } from '../services/m04-parameters';
import type { DecisionVersionRecord } from '../services/m05-decision-intake';
import { DATA_REVALIDATION_STAGES, type DataRevalidationGate } from './m20-revalidation';

/**
 * Read-only view of the authoritative M17 lifecycle (F-04). M15 and M16 consult it so that
 * approval and reservation cannot run outside the lifecycle. It reads the lifecycle store
 * directly, so M15/M16 do not depend on the M17 service (which itself depends on them).
 */
export interface LifecyclePosition {
  readonly stage: LifecycleStage;
  readonly decisionVersion: number;
}

export interface LifecycleReader {
  getPosition(tenantId: string, decisionId: string): Promise<LifecyclePosition | null>;
  /**
   * DEC-007 / Swetha 2026-12-18: true when an approved policy change affecting this decision
   * followed its last validation and no independent revalidation has been recorded since.
   * M16 refuses reservation, binding and consumption while it is true.
   */
  revalidationOutstanding(tenantId: string, decisionId: string): Promise<boolean>;
  /**
   * M20: why an approved, unfinished decision may not take new commitments on the current data
   * head (newer data not yet revalidated, or revalidated as STALE); null = it may.
   */
  dataRevalidationOutstanding?(tenantId: string, decisionId: string): Promise<string | null>;
}

/** Narrow read of the M04 policy epoch (head + per-change entries). */
export interface PolicyEpochReader {
  currentEpoch(tenantId: string): Promise<number>;
  changesBetween(tenantId: string, afterEpoch: number, upToEpoch: number): Promise<readonly PolicyChangeSummary[]>;
}

export interface DecisionRecordReader {
  getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null>;
}

/**
 * Decisions not yet fully executed. Swetha 2026-12-18: revalidation also covers the unexecuted
 * remainder of partially executed decisions, so EXECUTING and PARTIALLY_EXECUTED are included.
 */
export const UNEXECUTED_STAGES: readonly LifecycleStage[] = [
  'DRAFT', 'SUBMITTED', 'EVALUATING', 'REVIEW', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE', 'RESERVED', 'STALE', 'RECOVERY',
  'EXECUTING', 'PARTIALLY_EXECUTED',
];

export function decisionScopeOf(d: DecisionVersionRecord | null, decisionId: string): DecisionScopeView {
  if (!d) return { decisionId }; // unknown attributes: every scoped change counts as affecting it
  return { decisionId, sku: d.sku, supplierId: d.supplierId, ...(d.locationId ? { locationId: d.locationId } : {}) };
}

export interface RevalidationRequirement {
  readonly applicable: boolean;
  readonly required: boolean;
  readonly validatedPolicyEpoch: number;
  readonly currentPolicyEpoch: number;
  /** Affecting changes approved since the decision was last validated. */
  readonly affectingChanges: readonly PolicyChangeSummary[];
}

/**
 * The single place that decides whether a decision needs revalidation (used by M17 and M16).
 * Records created before DEC-007 have no validated epoch and are read as epoch 0.
 */
export async function computeRevalidationRequirement(
  rec: Pick<DecisionLifecycleRecord, 'stage' | 'validatedPolicyEpoch' | 'decisionId'>,
  decision: DecisionVersionRecord | null,
  epochs: PolicyEpochReader,
  tenantId: string,
): Promise<RevalidationRequirement> {
  const current = await epochs.currentEpoch(tenantId);
  const validated = rec.validatedPolicyEpoch ?? 0;
  const applicable = UNEXECUTED_STAGES.includes(rec.stage);
  if (!applicable || validated >= current) {
    return { applicable, required: false, validatedPolicyEpoch: validated, currentPolicyEpoch: current, affectingChanges: [] };
  }
  const scope = decisionScopeOf(decision, rec.decisionId);
  const affecting = (await epochs.changesBetween(tenantId, validated, current)).filter((c) => policyChangeAffects(c, scope));
  return { applicable, required: affecting.length > 0, validatedPolicyEpoch: validated, currentPolicyEpoch: current, affectingChanges: affecting };
}

export class StoreLifecycleReader implements LifecycleReader {
  constructor(
    private readonly store: TenantScopedStore<DecisionLifecycleRecord>,
    private readonly epochs: PolicyEpochReader,
    private readonly decisions: DecisionRecordReader,
    private readonly dataGate?: DataRevalidationGate,
  ) {}

  async dataRevalidationOutstanding(tenantId: string, decisionId: string): Promise<string | null> {
    if (!this.dataGate) return null;
    const rec = await this.store.get(tenantId, decisionId);
    if (!rec || !DATA_REVALIDATION_STAGES.includes(rec.stage)) return null;
    const decision = await this.decisions.getDecision(tenantId, decisionId);
    if (!decision) return 'DATA_REVALIDATION_REQUIRED: the decision cannot be read.';
    return this.dataGate.outstanding(tenantId, decisionId, rec.decisionVersion, decision.snapshotId);
  }

  async getPosition(tenantId: string, decisionId: string): Promise<LifecyclePosition | null> {
    const rec = await this.store.get(tenantId, decisionId);
    return rec ? { stage: rec.stage, decisionVersion: rec.decisionVersion } : null;
  }

  async revalidationOutstanding(tenantId: string, decisionId: string): Promise<boolean> {
    const rec = await this.store.get(tenantId, decisionId);
    if (!rec) return false;
    const decision = await this.decisions.getDecision(tenantId, decisionId);
    return (await computeRevalidationRequirement(rec, decision, this.epochs, tenantId)).required;
  }
}

/** True when the lifecycle is at one of `stages` for exactly `decisionVersion`. */
export async function lifecycleAt(
  reader: LifecycleReader,
  tenantId: string,
  decisionId: string,
  decisionVersion: number,
  stages: readonly LifecycleStage[],
): Promise<boolean> {
  const pos = await reader.getPosition(tenantId, decisionId);
  return pos !== null && pos.decisionVersion === decisionVersion && stages.includes(pos.stage);
}

/** M04 revalidation targets: unexecuted decisions with the attributes a change is matched against. */
export class StoreRevalidationTargets {
  constructor(
    private readonly store: TenantScopedStore<DecisionLifecycleRecord>,
    private readonly decisions: DecisionRecordReader,
  ) {}

  async listUnexecutedDecisions(tenantId: string): Promise<readonly (DecisionScopeView & { decisionVersion: number })[]> {
    const all = await this.store.listByTenant(tenantId);
    const out: (DecisionScopeView & { decisionVersion: number })[] = [];
    for (const r of all.filter((x) => UNEXECUTED_STAGES.includes(x.stage)).sort((a, b) => a.decisionId.localeCompare(b.decisionId))) {
      out.push({ ...decisionScopeOf(await this.decisions.getDecision(tenantId, r.decisionId), r.decisionId), decisionVersion: r.decisionVersion });
    }
    return out;
  }
}
