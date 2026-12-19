import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { LifecycleReader } from '../lifecycle/lifecycle-reader';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';
import { DecisionVersionRecord, decisionMakerIds, LINK_BASES, LinkBasis } from './m05-decision-intake';

/**
 * Related-decision linkage (V0.3 Q7, V0.3.1 C8).
 *
 *  - The maker DECLARES related decisions on the decision (M05 `declaredLinks`).
 *  - Diffluent DETECTS potentially undeclared relationships and raises them as POTENTIAL links
 *    for control review. Detection never links anything by itself.
 *  - A CHECKER who is not a maker of either decision CONFIRMS or REJECTS each link.
 *  - Only CONFIRMED links count. Confirmed related decisions (transitively) are aggregated for the
 *    authority assessment (M13 delegated limits, M15 approver authority) to prevent splitting.
 *  - Unresolved DECLARED or POTENTIAL links keep the linkage control (M13) from clearing.
 */

export type LinkStatus = 'DECLARED' | 'POTENTIAL' | 'CONFIRMED' | 'REJECTED';

export interface DecisionLinkRecord extends RecordEnvelope {
  /** Sorted pair. */
  readonly decisionIds: readonly [string, string];
  readonly origin: 'DECLARED' | 'DETECTED';
  readonly basis?: LinkBasis;
  readonly reference?: string;
  readonly declaredBy?: string;
  /** Why detection raised it (DETECTED only). */
  readonly signals: readonly string[];
  readonly status: LinkStatus;
  readonly reviewedBy?: string;
  readonly reviewedAt?: string;
  readonly reviewReason?: string;
}

export interface LinkageState {
  /** Confirmed related decisions, transitively, excluding the decision itself. */
  readonly confirmedGroup: readonly string[];
  /** Links touching the decision that still await checker review. */
  readonly unresolved: readonly DecisionLinkRecord[];
}

export interface LinkageReader {
  getLinkageState(tenantId: string, decisionId: string): Promise<LinkageState>;
}

export interface DecisionLister {
  getDecision(tenantId: string, decisionId: string): Promise<DecisionVersionRecord | null>;
  listDecisions(tenantId: string): Promise<readonly DecisionVersionRecord[]>;
}

/** Stages whose decisions no longer carry economic weight for aggregation or detection. */
const INACTIVE_STAGES = new Set(['CANCELLED', 'REJECTED', 'EXPIRED']);

export function linkIdFor(a: string, b: string): string {
  const [x, y] = [a, b].sort();
  return `${x}--${y}`;
}

/** Signals of a possibly undeclared relationship. Shared budget or department alone is not one. */
export function linkageSignals(a: DecisionVersionRecord, b: DecisionVersionRecord): string[] {
  const signals: string[] = [];
  if (a.requestRef && a.requestRef === b.requestRef) signals.push(`same request ${a.requestRef}`);
  if (a.contractRef && a.contractRef === b.contractRef) signals.push(`same contract ${a.contractRef}`);
  if (a.projectRef && a.projectRef === b.projectRef) signals.push(`same project ${a.projectRef}`);
  if (a.supplierId === b.supplierId && a.sku === b.sku) signals.push(`same supplier ${a.supplierId} and SKU ${a.sku} (possible split purchase)`);
  return signals;
}

export class DecisionLinkService implements LinkageReader {
  constructor(
    private readonly store: TenantScopedStore<DecisionLinkRecord>,
    private readonly decisions: DecisionLister,
    private readonly lifecycle: LifecycleReader,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * Records the maker's declared links and raises POTENTIAL links for detected relationships.
   * Existing records are never downgraded: a reviewed link keeps its review.
   */
  async scanDecision(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly DecisionLinkRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER', 'CHECKER']);
      const decision = await this.decisions.getDecision(auth.tenantId, decisionId);
      if (!decision) return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      const created: DecisionLinkRecord[] = [];
      const base = (id: string): Omit<DecisionLinkRecord, 'decisionIds' | 'origin' | 'signals' | 'status'> => ({
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm05:links',
      });

      for (const l of decision.declaredLinks ?? []) {
        const id = linkIdFor(decisionId, l.decisionId);
        const existing = await this.store.get(auth.tenantId, id);
        if (existing && existing.origin === 'DECLARED') continue;
        if (!(await this.decisions.getDecision(auth.tenantId, l.decisionId))) {
          return errResult('VALIDATION_ERROR', [{ field: 'declaredLinks', message: `Declared related decision ${l.decisionId} does not exist.` }], traceId);
        }
        const pair = [decisionId, l.decisionId].sort() as [string, string];
        // A declaration supersedes an unreviewed detection; a reviewed detection keeps its review.
        if (existing && existing.status !== 'POTENTIAL') continue;
        const rec: DecisionLinkRecord = {
          ...base(id),
          recordVersion: (existing?.recordVersion ?? 0) + 1,
          decisionIds: pair,
          origin: 'DECLARED',
          basis: l.basis,
          reference: l.reference,
          declaredBy: decision.ownerId,
          signals: existing?.signals ?? [],
          status: 'DECLARED',
        };
        await this.store.put(auth.tenantId, rec, existing?.recordVersion ?? 0);
        created.push(rec);
      }

      for (const other of await this.decisions.listDecisions(auth.tenantId)) {
        if (other.decisionId === decisionId) continue;
        const pos = await this.lifecycle.getPosition(auth.tenantId, other.decisionId);
        if (pos && INACTIVE_STAGES.has(pos.stage)) continue;
        const signals = linkageSignals(decision, other);
        if (signals.length === 0) continue;
        const id = linkIdFor(decisionId, other.decisionId);
        if (await this.store.get(auth.tenantId, id)) continue;
        const rec: DecisionLinkRecord = {
          ...base(id),
          decisionIds: [decisionId, other.decisionId].sort() as [string, string],
          origin: 'DETECTED',
          signals,
          status: 'POTENTIAL',
        };
        await this.store.put(auth.tenantId, rec, 0);
        created.push(rec);
      }
      return okResult(created, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Checker review of a DECLARED or POTENTIAL link. The checker must not be a maker of either decision. */
  async reviewLink(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly decisionId: string; readonly linkedDecisionId: string; readonly outcome: 'CONFIRMED' | 'REJECTED'; readonly reason: string; readonly basis?: LinkBasis; readonly reference?: string },
    expectedVersion: number,
  ): Promise<Result<DecisionLinkRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER']);
      if (input.outcome !== 'CONFIRMED' && input.outcome !== 'REJECTED') {
        return errResult('VALIDATION_ERROR', [{ field: 'outcome', message: 'Outcome must be CONFIRMED or REJECTED.' }], traceId);
      }
      const reason = assertNonEmptyString(input.reason, 'reason');
      const existing = await this.store.get(auth.tenantId, linkIdFor(input.decisionId, input.linkedDecisionId));
      if (!existing) return errResult('NOT_FOUND', [{ field: 'link', message: 'No declared or detected link between these decisions.' }], traceId);
      if (existing.status === 'CONFIRMED' || existing.status === 'REJECTED') {
        return errResult('CONFLICT', [{ field: 'link', message: `Link already ${existing.status}.` }], traceId);
      }
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Link is at version ${existing.recordVersion}.` }], traceId);
      }
      for (const id of existing.decisionIds) {
        const d = await this.decisions.getDecision(auth.tenantId, id);
        if (d && decisionMakerIds(d).includes(auth.actorAccountId)) {
          return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Link review must be independent of the makers of both decisions.' }], traceId);
        }
      }
      // Confirming a detected link needs an evidenced basis, as a declaration would.
      let basis = existing.basis;
      let reference = existing.reference;
      if (input.outcome === 'CONFIRMED' && existing.origin === 'DETECTED') {
        if (!input.basis || !(LINK_BASES as readonly string[]).includes(input.basis)) {
          return errResult('VALIDATION_ERROR', [{ field: 'basis', message: `Confirming a detected link needs a basis: ${LINK_BASES.join(', ')}.` }], traceId);
        }
        basis = input.basis;
        reference = assertNonEmptyString(input.reference, 'reference');
      }
      const at = this.now();
      const rec: DecisionLinkRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: at,
        actorId: auth.actorAccountId,
        basis,
        reference,
        status: input.outcome,
        reviewedBy: auth.actorAccountId,
        reviewedAt: at,
        reviewReason: reason,
      };
      await this.store.put(auth.tenantId, rec, expectedVersion);
      return okResult(rec, rec.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listLinks(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<readonly DecisionLinkRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult(all.filter((l) => l.decisionIds.includes(decisionId)), 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Trusted internal read: the transitive group of CONFIRMED links (inactive decisions excluded) and unresolved links. */
  async getLinkageState(tenantId: string, decisionId: string): Promise<LinkageState> {
    const all = await this.store.listByTenant(tenantId);
    const confirmed = all.filter((l) => l.status === 'CONFIRMED');
    const group = new Set<string>([decisionId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const l of confirmed) {
        const [a, b] = l.decisionIds;
        if (group.has(a) !== group.has(b)) {
          group.add(a);
          group.add(b);
          grew = true;
        }
      }
    }
    group.delete(decisionId);
    const active: string[] = [];
    for (const id of [...group].sort()) {
      const pos = await this.lifecycle.getPosition(tenantId, id);
      if (!pos || !INACTIVE_STAGES.has(pos.stage)) active.push(id);
    }
    return {
      confirmedGroup: active,
      unresolved: all.filter((l) => l.decisionIds.includes(decisionId) && (l.status === 'DECLARED' || l.status === 'POTENTIAL')),
    };
  }
}
