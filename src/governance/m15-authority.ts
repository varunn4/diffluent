import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

/**
 * M15 — Delegation-of-authority matrix (V0.3 Q7; spec CFG-M15-01/02).
 *
 * - Tiered, scoped, dated and versioned authority per approver. Limits, tiers and scopes are
 *   business settings: a BUSINESS_RULE_OWNER proposes, a second one confirms (F-11). Nothing is
 *   assumed in code; an approver without an ACTIVE authority in effect cannot approve.
 * - Delegation is recorded, time-bound and within scope (Q7). Only DIRECT authority can be
 *   delegated (no re-delegation), never above the delegator's limit or outside their scope, and it
 *   confers nothing until a rule owner independent of the proposer, delegator and delegate confirms.
 * - Every change is written atomically with an audit event: actor, reason, effective dates and
 *   version (Q7). Revocation takes effect at once.
 */

/**
 * Where an authority applies (Q7: own department, authorised departments/categories,
 * organisation-wide). A SCOPED authority covers a decision only when every listed dimension
 * matches; `decisionTypeKeys` is the decision category (M05 typeKey).
 */
export type AuthorityScope =
  | { readonly kind: 'ORGANISATION' }
  | { readonly kind: 'SCOPED'; readonly departmentIds?: readonly string[]; readonly decisionTypeKeys?: readonly string[] };

/** What an authority is assessed against: the decision and every confirmed related decision. */
export interface ScopeSubject {
  readonly decisionId: string;
  readonly departmentId: string;
  readonly typeKey: string;
}

export function scopeCovers(scope: AuthorityScope, s: ScopeSubject): boolean {
  if (scope.kind === 'ORGANISATION') return true;
  if (scope.departmentIds && !scope.departmentIds.includes(s.departmentId)) return false;
  if (scope.decisionTypeKeys && !scope.decisionTypeKeys.includes(s.typeKey)) return false;
  return true;
}

/** True when every decision `inner` covers is also covered by `outer` (delegation within scope). */
export function scopeWithin(inner: AuthorityScope, outer: AuthorityScope): boolean {
  if (outer.kind === 'ORGANISATION') return true;
  if (inner.kind === 'ORGANISATION') return false;
  const subset = (a: readonly string[] | undefined, b: readonly string[] | undefined) => b === undefined || (a !== undefined && a.every((x) => b.includes(x)));
  return subset(inner.departmentIds, outer.departmentIds) && subset(inner.decisionTypeKeys, outer.decisionTypeKeys);
}

export function describeScope(scope: AuthorityScope): string {
  if (scope.kind === 'ORGANISATION') return 'organisation-wide';
  return [scope.departmentIds ? `departments ${scope.departmentIds.join(', ')}` : '', scope.decisionTypeKeys ? `decision types ${scope.decisionTypeKeys.join(', ')}` : '']
    .filter(Boolean)
    .join('; ');
}

function parseScope(v: unknown): AuthorityScope {
  const o = v as { kind?: unknown; departmentIds?: unknown; decisionTypeKeys?: unknown } | undefined;
  if (!o || typeof o !== 'object') {
    throw new DiffluentError('VALIDATION_ERROR', 'scope is required: { kind: "ORGANISATION" } or { kind: "SCOPED", departmentIds?, decisionTypeKeys? }.');
  }
  if (o.kind === 'ORGANISATION') return { kind: 'ORGANISATION' };
  if (o.kind !== 'SCOPED') throw new DiffluentError('VALIDATION_ERROR', 'scope.kind must be ORGANISATION or SCOPED.');
  const list = (x: unknown, name: string): readonly string[] | undefined => {
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || x.length === 0 || x.some((e) => typeof e !== 'string' || e.trim() === '')) {
      throw new DiffluentError('VALIDATION_ERROR', `scope.${name} must be a non-empty list of identifiers.`);
    }
    return Array.from(new Set(x.map((e: string) => e.trim()))).sort();
  };
  const departmentIds = list(o.departmentIds, 'departmentIds');
  const decisionTypeKeys = list(o.decisionTypeKeys, 'decisionTypeKeys');
  if (!departmentIds && !decisionTypeKeys) throw new DiffluentError('VALIDATION_ERROR', 'A SCOPED authority must list departments or decision types.');
  return { kind: 'SCOPED', ...(departmentIds ? { departmentIds } : {}), ...(decisionTypeKeys ? { decisionTypeKeys } : {}) };
}

const MINOR = /^\d{1,15}$/;
function minorString(v: unknown, field: string): string {
  if (typeof v !== 'string' || !MINOR.test(v)) throw new DiffluentError('VALIDATION_ERROR', `${field} must be an integer minor-unit string.`);
  return v;
}

export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

function timestamp(v: unknown, field: string): string {
  if (!isIsoTimestamp(v)) throw new DiffluentError('VALIDATION_ERROR', `${field} must be an ISO timestamp.`);
  return new Date(v).toISOString();
}

/**
 * Approval authority per approver (spec CFG-M15-01; V0.3 Q7).
 */
export interface AuthorityLimitRecord extends RecordEnvelope {
  readonly approverActorId: string;
  /** Inclusive per-decision limit (Q7: "limits are inclusive"), integer minor units. */
  readonly limitMinor: string;
  readonly currency: string;
  /** F-11: a proposed limit confers nothing until a second BUSINESS_RULE_OWNER confirms it. */
  readonly status: 'PROPOSED' | 'ACTIVE' | 'REVOKED';
  readonly setBy: string;
  readonly confirmedBy?: string;
  readonly revokedBy?: string;
  readonly evidenceRef: string;
  /** Business tier label as configured (e.g. the role in the delegation-of-authority matrix). */
  readonly tier?: string;
  /** Required for every record written under the Q7 matrix; a record without one confers nothing. */
  readonly scope?: AuthorityScope;
  readonly effectiveFrom?: string;
  /** Undefined = open-ended. */
  readonly effectiveTo?: string;
  /** Optional policy (Q7): cumulative amount this authority may approve per calendar month (UTC). */
  readonly monthlyCumulativeLimitMinor?: string;
  readonly reason?: string;
}

/** Q7: delegation must be recorded, time-bound and within scope. */
export interface DelegationRecord extends RecordEnvelope {
  readonly delegationId: string;
  readonly delegatorActorId: string;
  readonly delegateActorId: string;
  /** Inclusive; never above the delegator's own limit (checked when proposed, confirmed and used). */
  readonly limitMinor: string;
  readonly currency: string;
  readonly scope: AuthorityScope;
  readonly validFrom: string;
  readonly validTo: string;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly status: 'PROPOSED' | 'ACTIVE' | 'REVOKED';
  readonly proposedBy: string;
  readonly confirmedBy?: string;
  readonly revokedBy?: string;
  readonly revocationReason?: string;
  /** The delegator's authority version the delegation was last checked against. */
  readonly delegatorAuthorityVersion: number;
}

/** Audit trail of every authority and delegation change (Q7: actor, reason, effective dates, version). */
export interface AuthorityEvent extends RecordEnvelope {
  readonly subjectKind: 'AUTHORITY' | 'DELEGATION';
  readonly subjectId: string;
  readonly subjectVersion: number;
  readonly action: 'PROPOSED' | 'CONFIRMED' | 'REVOKED';
  readonly byActorId: string;
  readonly reason?: string;
  readonly snapshot: AuthorityLimitRecord | DelegationRecord;
}

/** How an approver's authority to approve one decision was established. */
export interface AuthorityBasis {
  readonly kind: 'DIRECT' | 'DELEGATED';
  /** Whose authority is used: the approver (DIRECT) or the delegator (DELEGATED). */
  readonly holderActorId: string;
  readonly authorityVersion: number;
  readonly delegationId?: string;
  readonly delegationVersion?: number;
  /** Effective limit: for a delegation, the lower of the delegated and the delegator's limit. */
  readonly limitMinor: string;
  readonly currency: string;
  readonly scope: AuthorityScope;
  readonly tier?: string;
  readonly monthlyCumulativeLimitMinor?: string;
}

export interface AuthorityReader {
  getAuthority(tenantId: string, approverActorId: string): Promise<AuthorityLimitRecord | null>;
  getDelegation(tenantId: string, delegationId: string): Promise<DelegationRecord | null>;
  /** Authorities `actorId` can use at `at`: their own and confirmed delegations to them. */
  effectiveAuthorities(tenantId: string, actorId: string, at: string): Promise<{ readonly bases: readonly AuthorityBasis[]; readonly notes: readonly string[] }>;
  /** Every actor holding an ACTIVE authority or an ACTIVE delegation (for routing and escalation). */
  authorityHolders(tenantId: string): Promise<readonly string[]>;
}

/** F-20-style technical bound: a delegation cannot run longer than this (not a business value). */
export const MAX_DELEGATION_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

export const inEffect = (from: string | undefined, to: string | undefined, at: string): boolean => from !== undefined && from <= at && (to === undefined || at < to);

function basisOf(a: AuthorityLimitRecord, kind: AuthorityBasis['kind']): AuthorityBasis {
  return {
    kind,
    holderActorId: a.approverActorId,
    authorityVersion: a.recordVersion,
    limitMinor: a.limitMinor,
    currency: a.currency,
    scope: a.scope!,
    ...(a.tier ? { tier: a.tier } : {}),
    ...(a.monthlyCumulativeLimitMinor ? { monthlyCumulativeLimitMinor: a.monthlyCumulativeLimitMinor } : {}),
  };
}

/** Why the delegator's direct authority cannot support this delegation (undefined = it can). */
export function delegationSourceProblem(
  source: AuthorityLimitRecord | null,
  d: { readonly limitMinor: string; readonly scope: AuthorityScope; readonly validTo: string; readonly currency?: string },
  at?: string,
): string | undefined {
  if (!source || source.status !== 'ACTIVE') return 'the delegator has no ACTIVE authority of their own.';
  if (!source.scope || !source.effectiveFrom) return "the delegator's authority predates the Q7 matrix and must be re-recorded.";
  if (at !== undefined && !inEffect(source.effectiveFrom, source.effectiveTo, at)) return "the delegator's authority is not in effect.";
  if (d.currency !== undefined && d.currency !== source.currency) return `the delegation is in ${d.currency}; the delegator's authority is in ${source.currency}.`;
  if (BigInt(d.limitMinor) > BigInt(source.limitMinor)) return `the delegated limit ${d.limitMinor} exceeds the delegator's limit ${source.limitMinor}.`;
  if (!scopeWithin(d.scope, source.scope)) return `the delegated scope is wider than the delegator's (${describeScope(source.scope)}).`;
  if (source.effectiveTo !== undefined && d.validTo > source.effectiveTo) return "the delegation outlasts the delegator's authority.";
  return undefined;
}

export class AuthorityLimitService implements AuthorityReader {
  constructor(
    private readonly store: TenantScopedStore<AuthorityLimitRecord>,
    private readonly history: TenantScopedStore<AuthorityEvent>,
    private readonly delegations: TenantScopedStore<DelegationRecord>,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  async getAuthority(tenantId: string, approverActorId: string): Promise<AuthorityLimitRecord | null> {
    return this.store.get(tenantId, approverActorId);
  }

  async getDelegation(tenantId: string, delegationId: string): Promise<DelegationRecord | null> {
    return this.delegations.get(tenantId, delegationId);
  }

  /**
   * Proposes (or re-proposes) an approver's authority. Any grant or change needs a second rule
   * owner's confirmation; revocation (status REVOKED) takes effect at once (fail-safe).
   */
  async setAuthority(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly approverActorId: string;
      readonly limitMinor?: string;
      readonly currency?: string;
      readonly evidenceRef: string;
      readonly status?: 'ACTIVE' | 'REVOKED';
      readonly tier?: string;
      readonly scope?: AuthorityScope;
      readonly effectiveFrom?: string;
      readonly effectiveTo?: string;
      readonly monthlyCumulativeLimitMinor?: string;
      readonly reason?: string;
    },
    expectedVersion: number,
  ): Promise<Result<AuthorityLimitRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const approverActorId = assertNonEmptyString(input.approverActorId, 'approverActorId');
      if (approverActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'approverActorId', message: 'Actors cannot set their own approval authority.' }], traceId);
      }
      const reason = assertNonEmptyString(input.reason, 'reason');
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');
      const existing = await this.store.get(auth.tenantId, approverActorId);
      if (input.status === 'REVOKED') {
        if (!existing || existing.status === 'REVOKED') return errResult('NOT_FOUND', [{ field: 'approverActorId', message: 'No authority to revoke.' }], traceId);
        const revoked: AuthorityLimitRecord = {
          ...existing,
          recordVersion: existing.recordVersion + 1,
          createdAt: this.now(),
          actorId: auth.actorAccountId,
          status: 'REVOKED',
          revokedBy: auth.actorAccountId,
          reason,
          evidenceRef,
        };
        await this.saveAuthority(auth, revoked, expectedVersion, 'REVOKED', reason);
        return okResult(revoked, revoked.recordVersion, traceId);
      }
      const limitMinor = minorString(input.limitMinor, 'limitMinor');
      if (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) {
        return errResult('VALIDATION_ERROR', [{ field: 'currency', message: 'currency must be a 3-letter ISO code.' }], traceId);
      }
      const scope = parseScope(input.scope);
      const effectiveFrom = timestamp(input.effectiveFrom, 'effectiveFrom');
      const effectiveTo = input.effectiveTo === undefined ? undefined : timestamp(input.effectiveTo, 'effectiveTo');
      if (effectiveTo !== undefined && effectiveTo <= effectiveFrom) {
        return errResult('VALIDATION_ERROR', [{ field: 'effectiveTo', message: 'effectiveTo must be after effectiveFrom.' }], traceId);
      }
      const monthly = input.monthlyCumulativeLimitMinor === undefined ? undefined : minorString(input.monthlyCumulativeLimitMinor, 'monthlyCumulativeLimitMinor');
      if (monthly !== undefined && BigInt(monthly) < BigInt(limitMinor)) {
        return errResult('VALIDATION_ERROR', [{ field: 'monthlyCumulativeLimitMinor', message: 'A monthly cumulative limit below the per-decision limit is contradictory.' }], traceId);
      }
      const tier = input.tier === undefined ? undefined : assertNonEmptyString(input.tier, 'tier');
      const record: AuthorityLimitRecord = {
        tenantId: auth.tenantId,
        id: approverActorId,
        schemaVersion: 2,
        recordVersion: (existing?.recordVersion ?? 0) + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm15:authority',
        approverActorId,
        limitMinor,
        currency: input.currency,
        status: 'PROPOSED',
        setBy: auth.actorAccountId,
        evidenceRef,
        scope,
        effectiveFrom,
        ...(effectiveTo ? { effectiveTo } : {}),
        ...(monthly ? { monthlyCumulativeLimitMinor: monthly } : {}),
        ...(tier ? { tier } : {}),
        reason,
      };
      await this.saveAuthority(auth, record, expectedVersion, 'PROPOSED', reason);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** F-11: a DIFFERENT BUSINESS_RULE_OWNER (not the proposer, not the holder) activates a proposed limit. */
  async confirmAuthority(authInput: Partial<TenantContext> | undefined, approverActorId: string, expectedVersion: number): Promise<Result<AuthorityLimitRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const existing = await this.store.get(auth.tenantId, approverActorId);
      if (!existing || existing.status !== 'PROPOSED') {
        return errResult('NOT_FOUND', [{ field: 'approverActorId', message: 'No proposed authority limit to confirm.' }], traceId);
      }
      if (existing.setBy === auth.actorAccountId || approverActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'An authority limit must be confirmed by a second rule owner, not its proposer or holder.' }], traceId);
      }
      const record: AuthorityLimitRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        confirmedBy: auth.actorAccountId,
      };
      await this.saveAuthority(auth, record, expectedVersion, 'CONFIRMED', existing.reason);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Records a time-bound delegation of the delegator's own (direct) authority. Proposed by the
   * delegator (an APPROVER) or a BUSINESS_RULE_OWNER; it confers nothing until confirmed.
   */
  async proposeDelegation(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly delegatorActorId: string;
      readonly delegateActorId: string;
      readonly limitMinor: string;
      readonly scope: AuthorityScope;
      readonly validFrom: string;
      readonly validTo: string;
      readonly reason: string;
      readonly evidenceRef: string;
    },
  ): Promise<Result<DelegationRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER', 'BUSINESS_RULE_OWNER']);
      const delegatorActorId = assertNonEmptyString(input.delegatorActorId, 'delegatorActorId');
      const delegateActorId = assertNonEmptyString(input.delegateActorId, 'delegateActorId');
      if (delegatorActorId === delegateActorId) {
        return errResult('VALIDATION_ERROR', [{ field: 'delegateActorId', message: 'An approver cannot delegate to themself.' }], traceId);
      }
      const isDelegator = auth.actorAccountId === delegatorActorId && auth.roles.includes('APPROVER');
      const isOwner = auth.roles.includes('BUSINESS_RULE_OWNER') && auth.actorAccountId !== delegateActorId;
      if (!isDelegator && !isOwner) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Only the delegator or an independent business-rule owner can propose a delegation.' }], traceId);
      }
      const reason = assertNonEmptyString(input.reason, 'reason');
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');
      const limitMinor = minorString(input.limitMinor, 'limitMinor');
      const scope = parseScope(input.scope);
      const validFrom = timestamp(input.validFrom, 'validFrom');
      const validTo = timestamp(input.validTo, 'validTo');
      if (validTo <= validFrom) return errResult('VALIDATION_ERROR', [{ field: 'validTo', message: 'validTo must be after validFrom.' }], traceId);
      if (validTo <= this.now()) return errResult('VALIDATION_ERROR', [{ field: 'validTo', message: 'A delegation must end in the future.' }], traceId);
      if (Date.parse(validTo) - Date.parse(validFrom) > MAX_DELEGATION_WINDOW_MS) {
        return errResult('VALIDATION_ERROR', [{ field: 'validTo', message: 'A delegation cannot exceed the maximum delegation window (technical safeguard).' }], traceId);
      }
      const source = await this.store.get(auth.tenantId, delegatorActorId);
      const problem = delegationSourceProblem(source, { limitMinor, scope, validTo });
      if (problem) return errResult('FORBIDDEN', [{ field: 'delegatorActorId', message: `Delegation refused: ${problem}` }], traceId);
      const delegationId = `DLG#${delegatorActorId}#${delegateActorId}#${validFrom}`;
      if (await this.delegations.get(auth.tenantId, delegationId)) {
        return errResult('CONFLICT', [{ field: 'delegationId', message: `Delegation ${delegationId} already exists; revoke it or choose another start.` }], traceId);
      }
      const record: DelegationRecord = {
        tenantId: auth.tenantId,
        id: delegationId,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        sourceRef: 'm15:delegation',
        delegationId,
        delegatorActorId,
        delegateActorId,
        limitMinor,
        currency: source!.currency,
        scope,
        validFrom,
        validTo,
        reason,
        evidenceRef,
        status: 'PROPOSED',
        proposedBy: auth.actorAccountId,
        delegatorAuthorityVersion: source!.recordVersion,
      };
      await this.saveDelegation(auth, record, 0, 'PROPOSED', reason);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** A business-rule owner independent of the proposer, the delegator and the delegate confirms. */
  async confirmDelegation(authInput: Partial<TenantContext> | undefined, delegationId: string, expectedVersion: number): Promise<Result<DelegationRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const existing = await this.delegations.get(auth.tenantId, delegationId);
      if (!existing || existing.status !== 'PROPOSED') return errResult('NOT_FOUND', [{ field: 'delegationId', message: 'No proposed delegation to confirm.' }], traceId);
      if ([existing.proposedBy, existing.delegatorActorId, existing.delegateActorId].includes(auth.actorAccountId)) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'A delegation must be confirmed by a rule owner independent of its proposer, delegator and delegate.' }], traceId);
      }
      if (existing.validTo <= this.now()) return errResult('CONFLICT', [{ field: 'validTo', message: 'The delegation has already ended.' }], traceId);
      const source = await this.store.get(auth.tenantId, existing.delegatorActorId);
      const problem = delegationSourceProblem(source, existing);
      if (problem) return errResult('FORBIDDEN', [{ field: 'delegatorActorId', message: `Delegation refused: ${problem}` }], traceId);
      const record: DelegationRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        confirmedBy: auth.actorAccountId,
        delegatorAuthorityVersion: source!.recordVersion,
      };
      await this.saveDelegation(auth, record, expectedVersion, 'CONFIRMED', existing.reason);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Revocation by the delegator or a business-rule owner takes effect at once. */
  async revokeDelegation(authInput: Partial<TenantContext> | undefined, delegationId: string, reason: string, expectedVersion: number): Promise<Result<DelegationRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['APPROVER', 'BUSINESS_RULE_OWNER']);
      const why = assertNonEmptyString(reason, 'reason');
      const existing = await this.delegations.get(auth.tenantId, delegationId);
      if (!existing || existing.status === 'REVOKED') return errResult('NOT_FOUND', [{ field: 'delegationId', message: 'No delegation to revoke.' }], traceId);
      const allowed = (auth.actorAccountId === existing.delegatorActorId && auth.roles.includes('APPROVER')) || auth.roles.includes('BUSINESS_RULE_OWNER');
      if (!allowed) return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Only the delegator or a business-rule owner can revoke a delegation.' }], traceId);
      const record: DelegationRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: this.now(),
        actorId: auth.actorAccountId,
        status: 'REVOKED',
        revokedBy: auth.actorAccountId,
        revocationReason: why,
      };
      await this.saveDelegation(auth, record, expectedVersion, 'REVOKED', why);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** Read model for the authority editor (M01 role and delegation editor). */
  async listAuthorityMatrix(
    authInput: Partial<TenantContext> | undefined,
  ): Promise<Result<{ readonly authorities: readonly AuthorityLimitRecord[]; readonly delegations: readonly DelegationRecord[]; readonly note: string }>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER', 'APPROVER', 'CHECKER', 'ADMIN']);
      const authorities = [...(await this.store.listByTenant(auth.tenantId))].sort((a, b) => a.id.localeCompare(b.id));
      const delegations = [...(await this.delegations.listByTenant(auth.tenantId))].sort((a, b) => a.id.localeCompare(b.id));
      return okResult({ authorities, delegations, note: 'Listed from the tenant store (eventually consistent on Forge); every use re-reads the record by key.' }, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getAuthorityHistory(authInput: Partial<TenantContext> | undefined, subjectId: string): Promise<Result<readonly AuthorityEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER', 'APPROVER', 'CHECKER', 'ADMIN']);
      const id = assertNonEmptyString(subjectId, 'subjectId');
      const current = (await this.store.get(auth.tenantId, id)) ?? (await this.delegations.get(auth.tenantId, id));
      const events: AuthorityEvent[] = [];
      for (let v = 1; v <= (current?.recordVersion ?? 0); v++) {
        const ev = await this.history.get(auth.tenantId, `${id}:e${v}`);
        if (ev) events.push(ev);
      }
      return okResult(events, current?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async effectiveAuthorities(tenantId: string, actorId: string, at: string): Promise<{ readonly bases: readonly AuthorityBasis[]; readonly notes: readonly string[] }> {
    const bases: AuthorityBasis[] = [];
    const notes: string[] = [];
    const own = await this.store.get(tenantId, actorId);
    if (own && own.status === 'ACTIVE') {
      if (!own.scope || !own.effectiveFrom) notes.push(`The authority of ${actorId} (v${own.recordVersion}) has no scope or effective date; it must be re-recorded under the Q7 matrix.`);
      else if (!inEffect(own.effectiveFrom, own.effectiveTo, at)) notes.push(`The authority of ${actorId} is not in effect at ${at} (${own.effectiveFrom} to ${own.effectiveTo ?? 'open'}).`);
      else bases.push(basisOf(own, 'DIRECT'));
    }
    // Listing is eventually consistent; each candidate is re-read by key so a revocation is never missed.
    const listed = (await this.delegations.listByTenant(tenantId)).filter((d) => d.delegateActorId === actorId).map((d) => d.id).sort();
    for (const id of listed) {
      const d = await this.delegations.get(tenantId, id);
      if (!d || d.status !== 'ACTIVE') continue;
      if (!inEffect(d.validFrom, d.validTo, at)) {
        notes.push(`Delegation ${d.id} is not in effect at ${at}.`);
        continue;
      }
      const source = await this.store.get(tenantId, d.delegatorActorId);
      const problem = delegationSourceProblem(source, d, at);
      if (problem) {
        notes.push(`Delegation ${d.id} cannot be used: ${problem}`);
        continue;
      }
      bases.push({
        ...basisOf(source!, 'DELEGATED'),
        delegationId: d.id,
        delegationVersion: d.recordVersion,
        limitMinor: d.limitMinor,
        scope: d.scope,
      });
    }
    return { bases, notes };
  }

  async authorityHolders(tenantId: string): Promise<readonly string[]> {
    const ids = new Set<string>();
    for (const a of await this.store.listByTenant(tenantId)) if (a.status === 'ACTIVE') ids.add(a.approverActorId);
    for (const d of await this.delegations.listByTenant(tenantId)) if (d.status === 'ACTIVE') ids.add(d.delegateActorId);
    return Array.from(ids).sort();
  }

  private async saveAuthority(auth: TenantContext, rec: AuthorityLimitRecord, expectedVersion: number, action: AuthorityEvent['action'], reason?: string): Promise<void> {
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record: rec, expectedVersion },
      { store: this.history, record: this.event(auth, 'AUTHORITY', rec, action, reason), expectedVersion: 0 },
    ]);
  }

  private async saveDelegation(auth: TenantContext, rec: DelegationRecord, expectedVersion: number, action: AuthorityEvent['action'], reason?: string): Promise<void> {
    await this.delegations.putAtomic(auth.tenantId, [
      { store: this.delegations, record: rec, expectedVersion },
      { store: this.history, record: this.event(auth, 'DELEGATION', rec, action, reason), expectedVersion: 0 },
    ]);
  }

  private event(auth: TenantContext, subjectKind: AuthorityEvent['subjectKind'], rec: AuthorityLimitRecord | DelegationRecord, action: AuthorityEvent['action'], reason?: string): AuthorityEvent {
    return {
      tenantId: auth.tenantId,
      id: `${rec.id}:e${rec.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: rec.createdAt,
      actorId: auth.actorAccountId,
      sourceRef: 'm15:authority-history',
      subjectKind,
      subjectId: rec.id,
      subjectVersion: rec.recordVersion,
      action,
      byActorId: auth.actorAccountId,
      ...(reason ? { reason } : {}),
      snapshot: rec,
    };
  }
}
