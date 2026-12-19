import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

export const SUPPORTED_DECISION_TYPES = new Set<string>(['procurement']);

export interface PaymentScheduleItem {
  readonly date: string; // ISO YYYY-MM-DD
  readonly amountMinor: number;
}

export interface DecisionVersionRecord extends RecordEnvelope {
  readonly decisionId: string;
  readonly typeKey: string;
  readonly title: string;
  readonly objective: string;
  readonly ownerId: string;
  /** Every actor who has authored any version (owner included). Used for maker/checker separation (F-02). */
  readonly contributorIds: readonly string[];
  readonly departmentId: string;
  readonly snapshotId: string;
  readonly sku: string;
  readonly supplierId: string;
  readonly quantity: string; // integer or decimal string > 0
  readonly unit: string;
  readonly unitPriceMinor: number;
  readonly currency: string;
  readonly deliveryDate?: string;
  /** Delivery location (optional). Used for location-scoped policy matching and stock analysis. */
  readonly locationId?: string;
  /** Paying legal entity (Swetha C: cash is pooled within a legal entity). Optional when only one entity exists. */
  readonly legalEntityId?: string;
  /** FX contract that fixes the rate for this decision's payments (Swetha D), if any. */
  readonly fxContractRef?: string;
  /**
   * Attributable landed-cost components of the purchase (V0.3.1 C7), in the decision currency.
   * Absent = unknown (GP for the decision is then unavailable); 0 = confirmed zero.
   */
  readonly landedCost?: LandedCost;
  readonly payments: readonly PaymentScheduleItem[];
  readonly evidenceIds: readonly string[];
  readonly missingFields: readonly string[];
  /** V0.3.1 C8: related decisions declared by the maker (confirmed by a checker in M05 links). */
  readonly declaredLinks?: readonly DeclaredDecisionLink[];
  /** Optional references used to evidence linkage and to detect undeclared relationships. */
  readonly requestRef?: string;
  readonly contractRef?: string;
  readonly projectRef?: string;
  readonly status: 'DRAFT' | 'SUBMITTED';
}

/**
 * V0.3 Q7: linkage is shown by linked requests, contracts, projects or a common economic purpose.
 * A shared budget or proximity alone does not establish it, so neither is a declarable basis.
 */
export const LINK_BASES = ['LINKED_REQUEST', 'CONTRACT', 'PROJECT', 'COMMON_ECONOMIC_PURPOSE'] as const;
export type LinkBasis = (typeof LINK_BASES)[number];

export interface DeclaredDecisionLink {
  readonly decisionId: string;
  readonly basis: LinkBasis;
  /** The request, contract or project reference, or a description of the common purpose. */
  readonly reference: string;
}

export interface LandedCost {
  readonly freightMinor?: number;
  readonly purchaseDiscountMinor?: number;
  readonly nonRecoverableTaxMinor?: number;
}

export interface CreateDecisionInput {
  readonly decisionId: string;
  readonly typeKey: string;
  readonly title: string;
  readonly objective: string;
  readonly departmentId: string;
  readonly snapshotId: string;
  readonly sku: string;
  readonly supplierId: string;
  readonly quantity: string;
  readonly unit: string;
  readonly unitPriceMinor: number;
  readonly currency: string;
  readonly deliveryDate?: string;
  readonly locationId?: string;
  readonly legalEntityId?: string;
  readonly fxContractRef?: string;
  readonly landedCost?: LandedCost;
  readonly payments?: readonly PaymentScheduleItem[];
  readonly evidenceIds?: readonly string[];
  readonly declaredLinks?: readonly DeclaredDecisionLink[];
  readonly requestRef?: string;
  readonly contractRef?: string;
  readonly projectRef?: string;
  readonly sourceRef?: string;
}

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const d = new Date(`${val}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(val);
}

/**
 * All actors who acted as maker on a decision: the immutable owner plus every
 * contributor who authored a version. M15/M17 exclude all of them from
 * checker/approver duties (F-02).
 */
export function decisionMakerIds(dec: Pick<DecisionVersionRecord, 'ownerId' | 'contributorIds' | 'actorId'>): readonly string[] {
  return [...new Set([dec.ownerId, dec.actorId, ...(dec.contributorIds ?? [])])];
}

/**
 * M05 — Decision intake. The current version lives in `store` (id = decisionId); every version
 * ever written is also kept immutably in `versions` (id = `<decisionId>.v<n>`), written in the
 * same atomic operation, so an edit after submission never loses the submitted version (BUG-12).
 */
export class DecisionIntakeService {
  constructor(
    private readonly store: TenantScopedStore<DecisionVersionRecord>,
    private readonly versions: TenantScopedStore<DecisionVersionRecord>,
  ) {}

  /** Writes the current version and its immutable copy together. */
  private async saveVersion(tenantId: string, record: DecisionVersionRecord, expectedVersion: number): Promise<void> {
    await this.store.putAtomic(tenantId, [
      { store: this.store, record, expectedVersion },
      { store: this.versions, record: { ...record, id: `${record.decisionId}.v${record.recordVersion}`, recordVersion: 1 }, expectedVersion: 0 },
    ]);
  }

  /** Port for other modules (M22): a specific version by tenant. Callers authorise. */
  async versionRecord(tenantId: string, decisionId: string, version: number): Promise<DecisionVersionRecord | null> {
    const copy = await this.versions.get(tenantId, `${decisionId}.v${version}`);
    return copy ? { ...copy, id: decisionId, recordVersion: version } : null;
  }

  /** A specific historical version (read-only, any role). */
  async getVersion(authInput: Partial<TenantContext> | undefined, decisionId: string, version: number): Promise<Result<DecisionVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const copy = await this.versions.get(auth.tenantId, `${decisionId}.v${version}`);
      if (!copy) return errResult('NOT_FOUND', [{ field: 'version', message: `Version ${version} of ${decisionId} not found.` }], traceId);
      return okResult({ ...copy, id: decisionId, recordVersion: version }, version, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  /** Current versions of all decisions in the tenant (read-only, any role). */
  async listDecisions(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly DecisionVersionRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const all = await this.store.listByTenant(auth.tenantId);
      return okResult([...all].sort((a, b) => a.decisionId.localeCompare(b.decisionId)), 1, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async createOrUpdateDraft(
    authInput: Partial<TenantContext> | undefined,
    input: CreateDecisionInput,
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Result<DecisionVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']);

      const idemHash = requestHash('m05.upsert', auth.actorAccountId, { input, expectedVersion });
      const cached = await replayOrNull<Result<DecisionVersionRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const decisionId = assertNonEmptyString(input.decisionId, 'decisionId');
      if (!SUPPORTED_DECISION_TYPES.has(input.typeKey)) {
        return errResult('VALIDATION_ERROR', [{ field: 'typeKey', message: `Unsupported decision type: ${input.typeKey}` }], traceId);
      }
      const title = assertNonEmptyString(input.title, 'title');
      const objective = assertNonEmptyString(input.objective, 'objective');
      const departmentId = assertNonEmptyString(input.departmentId, 'departmentId');
      const snapshotId = assertNonEmptyString(input.snapshotId, 'snapshotId');
      const sku = assertNonEmptyString(input.sku, 'sku');
      const supplierId = assertNonEmptyString(input.supplierId, 'supplierId');
      const unit = assertNonEmptyString(input.unit, 'unit');

      if (!/^\d+$/.test(input.quantity) || BigInt(input.quantity) <= 0n) {
        return errResult('VALIDATION_ERROR', [{ field: 'quantity', message: 'quantity must be a positive integer.' }], traceId);
      }
      if (!Number.isInteger(input.unitPriceMinor) || input.unitPriceMinor < 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'unitPriceMinor', message: 'unitPriceMinor must be a non-negative integer.' }], traceId);
      }
      if (!/^[A-Z]{3}$/.test(input.currency)) {
        return errResult('VALIDATION_ERROR', [{ field: 'currency', message: 'currency must be a 3-letter ISO code.' }], traceId);
      }
      if (input.deliveryDate !== undefined && !isValidIsoDate(input.deliveryDate)) {
        return errResult('VALIDATION_ERROR', [{ field: 'deliveryDate', message: 'deliveryDate must be ISO YYYY-MM-DD.' }], traceId);
      }
      const locationId = input.locationId === undefined || input.locationId.trim() === '' ? undefined : input.locationId.trim();
      if (locationId !== undefined && !/^[A-Za-z0-9._-]{1,100}$/.test(locationId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'locationId', message: 'locationId may contain letters, digits, ".", "_" and "-" only.' }], traceId);
      }
      const optId = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v.trim());
      const legalEntityId = optId(input.legalEntityId);
      if (legalEntityId !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(legalEntityId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'legalEntityId', message: 'legalEntityId may contain letters, digits, ".", "_" and "-" only.' }], traceId);
      }
      const fxContractRef = optId(input.fxContractRef);
      if (fxContractRef !== undefined && !/^[A-Za-z0-9._\-/ ]{1,100}$/.test(fxContractRef)) {
        return errResult('VALIDATION_ERROR', [{ field: 'fxContractRef', message: 'Invalid FX contract reference.' }], traceId);
      }

      let landedCost: LandedCost | undefined;
      if (input.landedCost !== undefined && input.landedCost !== null) {
        if (typeof input.landedCost !== 'object') return errResult('VALIDATION_ERROR', [{ field: 'landedCost', message: 'landedCost must be an object.' }], traceId);
        const lc: Record<string, number> = {};
        for (const [k, v] of Object.entries(input.landedCost as Record<string, unknown>)) {
          if (k !== 'freightMinor' && k !== 'purchaseDiscountMinor' && k !== 'nonRecoverableTaxMinor') {
            return errResult('VALIDATION_ERROR', [{ field: 'landedCost', message: `Unknown landed-cost component ${k}.` }], traceId);
          }
          if (v === undefined || v === null) continue;
          if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
            return errResult('VALIDATION_ERROR', [{ field: `landedCost.${k}`, message: 'Must be non-negative integer minor units (omit when unknown).' }], traceId);
          }
          lc[k] = v;
        }
        if (Object.keys(lc).length > 0) landedCost = lc as LandedCost;
      }

      const payments = input.payments ?? [];
      for (const p of payments) {
        if (!isValidIsoDate(p.date) || !Number.isInteger(p.amountMinor) || p.amountMinor < 0) {
          return errResult('VALIDATION_ERROR', [{ field: 'payments', message: 'Invalid payment schedule item.' }], traceId);
        }
      }

      // Exact integer reconciliation check (Day 1 Pack p. 8)
      if (payments.length > 0) {
        const expectedTotal = BigInt(input.quantity) * BigInt(input.unitPriceMinor);
        const actualTotal = payments.reduce((acc, p) => acc + BigInt(p.amountMinor), 0n);
        if (actualTotal !== expectedTotal) {
          return errResult(
            'VALIDATION_ERROR',
            [{ field: 'payments', message: `Schedule does not reconcile: expected ${expectedTotal}, got ${actualTotal}.` }],
            traceId,
          );
        }
      }

      const declaredLinks: DeclaredDecisionLink[] = [];
      for (const l of input.declaredLinks ?? []) {
        const linkedId = typeof l?.decisionId === 'string' ? l.decisionId.trim() : '';
        if (!linkedId || linkedId === decisionId) {
          return errResult('VALIDATION_ERROR', [{ field: 'declaredLinks', message: 'Each link must name another decision.' }], traceId);
        }
        if (!(LINK_BASES as readonly string[]).includes(l.basis)) {
          return errResult('VALIDATION_ERROR', [{ field: 'declaredLinks', message: `Link basis must be one of ${LINK_BASES.join(', ')} (a shared budget or proximity alone does not establish linkage).` }], traceId);
        }
        if (declaredLinks.some((d) => d.decisionId === linkedId)) {
          return errResult('VALIDATION_ERROR', [{ field: 'declaredLinks', message: `Decision ${linkedId} is declared more than once.` }], traceId);
        }
        declaredLinks.push({ decisionId: linkedId, basis: l.basis, reference: assertNonEmptyString(l.reference, 'declaredLinks.reference') });
      }
      const refs: { requestRef?: string; contractRef?: string; projectRef?: string } = {};
      for (const f of ['requestRef', 'contractRef', 'projectRef'] as const) {
        const v = input[f];
        if (v !== undefined && v.trim() !== '') refs[f] = assertNonEmptyString(v, f);
      }

      const evidenceIds = input.evidenceIds ?? [];
      const missingFields: string[] = [];
      if (!input.deliveryDate) missingFields.push('deliveryDate');
      if (payments.length === 0) missingFields.push('payments');
      if (evidenceIds.length === 0) missingFields.push('evidenceIds');

      const existing = await this.store.get(auth.tenantId, decisionId);
      // F-02: ownership is fixed at the first version; only the owner may edit.
      if (existing && existing.ownerId !== auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'ownerId', message: 'Only the decision owner may edit this decision.' }], traceId);
      }
      const baseVersion = existing?.recordVersion ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== baseVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Expected version ${expectedVersion} but current is ${baseVersion}.` }], traceId);
      }
      const nextVersion = baseVersion + 1;
      const contributorIds = [...new Set([...(existing?.contributorIds ?? []), ...(existing ? [existing.ownerId, existing.actorId] : []), auth.actorAccountId])];
      const record: DecisionVersionRecord = {
        tenantId: auth.tenantId,
        id: decisionId,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: input.sourceRef ?? 'ui:m05',
        decisionId,
        typeKey: input.typeKey,
        title,
        objective,
        ownerId: existing?.ownerId ?? auth.actorAccountId,
        contributorIds,
        departmentId,
        snapshotId,
        sku,
        supplierId,
        quantity: input.quantity,
        unit,
        unitPriceMinor: input.unitPriceMinor,
        currency: input.currency,
        deliveryDate: input.deliveryDate,
        ...(locationId ? { locationId } : {}),
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(fxContractRef ? { fxContractRef } : {}),
        ...(landedCost ? { landedCost } : {}),
        payments,
        evidenceIds,
        missingFields,
        declaredLinks,
        // Absent references are omitted (not stored as undefined) so replays round-trip exactly.
        ...refs,
        status: 'DRAFT',
      };

      // Editing a SUBMITTED decision produces a new DRAFT version (recordVersion
      // increments); M17 requires a strictly newer version for resubmission (F-01).
      await this.saveVersion(auth.tenantId, record, baseVersion);
      const res = okResult(record, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async submitDecision(
    authInput: Partial<TenantContext> | undefined,
    decisionId: string,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<DecisionVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['MAKER']);

      const idemHash = requestHash('m05.submit', auth.actorAccountId, { decisionId, expectedVersion });
      const cached = await replayOrNull<Result<DecisionVersionRecord>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const existing = await this.store.get(auth.tenantId, decisionId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      }
      if (existing.ownerId !== auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'ownerId', message: 'Only the decision owner may submit this decision.' }], traceId);
      }
      if (existing.status !== 'DRAFT') {
        return errResult('CONFLICT', [{ field: 'status', message: 'Only a DRAFT version can be submitted.' }], traceId);
      }
      if (existing.missingFields.length > 0) {
        return errResult(
          'INCOMPLETE',
          existing.missingFields.map((f) => ({ field: f, message: `Missing required field for submission: ${f}` })),
          traceId,
        );
      }

      const nextVersion = existing.recordVersion + 1;
      const submitted: DecisionVersionRecord = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        contributorIds: [...new Set([...(existing.contributorIds ?? []), existing.ownerId, auth.actorAccountId])],
        status: 'SUBMITTED',
      };
      await this.saveVersion(auth.tenantId, submitted, expectedVersion);
      const res = okResult(submitted, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getDecision(authInput: Partial<TenantContext> | undefined, decisionId: string): Promise<Result<DecisionVersionRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      // F-12: reads require a Diffluent role.
      requireAnyRole(auth, ALL_ROLES);
      const dec = await this.store.get(auth.tenantId, decisionId);
      if (!dec) {
        return errResult('NOT_FOUND', [{ field: 'decisionId', message: `Decision ${decisionId} not found.` }], traceId);
      }
      return okResult(dec, dec.recordVersion, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  private mapError<T>(err: unknown, traceId: string): Result<T> {
    if (err instanceof DiffluentError) {
      return errResult(err.code, [{ field: 'service', message: err.message }], traceId);
    }
    return errResult('INTERNAL_ERROR', [{ field: 'service', message: String(err) }], traceId);
  }
}
