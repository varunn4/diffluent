import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';
import { rememberResult, replayOrNull, requestHash } from '../domain/idempotency';
import { errResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';
import { OrgUnitReader } from './m01-access';

export type OrgUnitType = 'DEPARTMENT' | 'LOCATION' | 'COST_CENTRE';

export interface OrgUnit {
  readonly id: string;
  readonly name: string;
  readonly type: OrgUnitType;
  readonly active: boolean;
  readonly referenced?: boolean;
}

export interface OrgProfile extends RecordEnvelope {
  readonly name: string;
  readonly industry: string;
  readonly baseCurrency: string;
  readonly timezone: string;
  readonly fiscalStart: string; // MM-DD
  readonly planningHorizonWeeks: number;
  readonly units: readonly OrgUnit[];
  readonly status: 'DRAFT' | 'ACTIVE';
  /** F-10: author of the current draft content; activation must be by a different actor. */
  readonly draftAuthorId: string;
  /** F-10: the last activated content, kept separate so a later draft edit cannot alter it. */
  readonly activeSnapshot?: {
    readonly recordVersion: number;
    readonly name: string;
    readonly industry: string;
    readonly baseCurrency: string;
    readonly timezone: string;
    readonly fiscalStart: string;
    readonly planningHorizonWeeks: number;
    readonly units: readonly OrgUnit[];
    readonly activatedBy: string;
  };
}

const UNIT_TYPES: ReadonlySet<string> = new Set<OrgUnitType>(['DEPARTMENT', 'LOCATION', 'COST_CENTRE']);

/** F-10: units arrive from the client; accept only well-formed, known fields. */
function sanitiseUnits(raw: unknown): OrgUnit[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new DiffluentError('VALIDATION_ERROR', 'units must be an array.');
  return raw.map((u: unknown, i) => {
    const o = (u ?? {}) as Record<string, unknown>;
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(o.id)) throw new DiffluentError('VALIDATION_ERROR', `units[${i}].id is invalid.`);
    if (typeof o.name !== 'string' || !o.name.trim()) throw new DiffluentError('VALIDATION_ERROR', `units[${i}].name is required.`);
    if (typeof o.type !== 'string' || !UNIT_TYPES.has(o.type)) throw new DiffluentError('VALIDATION_ERROR', `units[${i}].type is invalid.`);
    if (o.active !== undefined && typeof o.active !== 'boolean') throw new DiffluentError('VALIDATION_ERROR', `units[${i}].active must be boolean.`);
    if (o.referenced !== undefined && typeof o.referenced !== 'boolean') throw new DiffluentError('VALIDATION_ERROR', `units[${i}].referenced must be boolean.`);
    return { id: o.id, name: o.name.trim(), type: o.type as OrgUnitType, active: o.active ?? true, ...(o.referenced !== undefined ? { referenced: o.referenced } : {}) };
  });
}

export interface UpsertOrgInput {
  readonly id: string;
  readonly name: string;
  readonly industry: string;
  readonly baseCurrency?: string;
  readonly timezone?: string;
  readonly fiscalStart?: string;
  readonly planningHorizonWeeks?: number;
  readonly units?: readonly OrgUnit[];
  readonly sourceRef?: string;
}

/**
 * M01 — Organisation profile and units. Role grants are owned by RoleGrantService (m01-access.ts).
 */
export class OrganisationService implements OrgUnitReader {
  constructor(private readonly store: TenantScopedStore<OrgProfile>) {}

  /**
   * Trusted internal read (Workstream G): the base currency of the tenant's ACTIVATED organisation
   * profile. Undefined when no profile has been activated or more than one has (ambiguous) — the
   * caller reports it; no currency is assumed. Listing is eventually consistent on Forge.
   */
  async activeBaseCurrency(tenantId: string): Promise<{ readonly currency: string; readonly ref: string } | undefined> {
    const active = (await this.store.listByTenant(tenantId)).filter((p) => p.activeSnapshot !== undefined);
    if (active.length !== 1) return undefined;
    const a = active[0]!;
    return { currency: a.activeSnapshot!.baseCurrency, ref: `m01:org:${a.id}:v${a.activeSnapshot!.recordVersion}` };
  }

  /** Trusted internal read used to validate scoped grants. */
  async unitIdsFor(tenantId: string, orgId: string): Promise<readonly string[] | null> {
    const profile = await this.store.get(tenantId, orgId);
    if (!profile) return null;
    // Scoped grants validate against ACTIVATED units when an activation exists (F-10).
    return (profile.activeSnapshot?.units ?? profile.units).map((u) => u.id);
  }

  async createOrUpdateDraft(
    authInput: Partial<TenantContext> | undefined,
    input: UpsertOrgInput,
    expectedVersion?: number,
    idempotencyKey?: string,
  ): Promise<Result<OrgProfile>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']); // F-10: org structure is an administrative record

      const idemHash = requestHash('m01.org.upsert', auth.actorAccountId, { input, expectedVersion });
      const cached = await replayOrNull<Result<OrgProfile>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const id = assertNonEmptyString(input.id, 'id');
      const name = assertNonEmptyString(input.name, 'name');
      const industry = assertNonEmptyString(input.industry, 'industry');
      const baseCurrency = input.baseCurrency ?? 'INR';
      if (!/^[A-Z]{3}$/.test(baseCurrency)) {
        return errResult('VALIDATION_ERROR', [{ field: 'baseCurrency', message: 'Must be 3-letter ISO currency code.' }], traceId);
      }

      const units = sanitiseUnits(input.units);
      const seenUnitIds = new Set<string>();
      for (const u of units) {
        if (seenUnitIds.has(u.id)) {
          return errResult('CONFLICT', [{ field: 'units', message: `Duplicate unit ID: ${u.id}` }], traceId);
        }
        seenUnitIds.add(u.id);
      }

      const existing = await this.store.get(auth.tenantId, id);
      const baseVersion = existing?.recordVersion ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== baseVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Expected version ${expectedVersion} but current is ${baseVersion}.` }], traceId);
      }
      const nextVersion = baseVersion + 1;
      const profile: OrgProfile = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        sourceRef: input.sourceRef ?? 'ui:m01',
        name,
        industry,
        baseCurrency,
        timezone: input.timezone ?? 'Asia/Kolkata',
        fiscalStart: input.fiscalStart ?? '04-01',
        planningHorizonWeeks: input.planningHorizonWeeks ?? 13,
        units,
        status: 'DRAFT',
        draftAuthorId: auth.actorAccountId,
        ...(existing?.activeSnapshot ? { activeSnapshot: existing.activeSnapshot } : {}),
      };

      await this.store.put(auth.tenantId, profile, baseVersion);
      const res = okResult(profile, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async activateProfile(
    authInput: Partial<TenantContext> | undefined,
    orgId: string,
    expectedVersion: number,
    idempotencyKey?: string,
  ): Promise<Result<OrgProfile>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['CHECKER', 'APPROVER']);

      const idemHash = requestHash('m01.org.activate', auth.actorAccountId, { orgId, expectedVersion });
      const cached = await replayOrNull<Result<OrgProfile>>(this.store, auth.tenantId, idempotencyKey, idemHash);
      if (cached) return cached;

      const existing = await this.store.get(auth.tenantId, orgId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'orgId', message: `Organisation ${orgId} not found.` }], traceId);
      }
      if (existing.status !== 'DRAFT') {
        return errResult('CONFLICT', [{ field: 'status', message: 'Only a DRAFT profile can be activated.' }], traceId);
      }
      // F-10: compare against the draft's author, not the last writer of any kind.
      if ((existing.draftAuthorId ?? existing.actorId) === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Maker-checker violation: cannot activate own draft.' }], traceId);
      }

      const nextVersion = existing.recordVersion + 1;
      const active: OrgProfile = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        activeSnapshot: {
          recordVersion: nextVersion,
          name: existing.name,
          industry: existing.industry,
          baseCurrency: existing.baseCurrency,
          timezone: existing.timezone,
          fiscalStart: existing.fiscalStart,
          planningHorizonWeeks: existing.planningHorizonWeeks,
          units: existing.units,
          activatedBy: auth.actorAccountId,
        },
      };
      await this.store.put(auth.tenantId, active, expectedVersion);
      const res = okResult(active, nextVersion, traceId);
      await rememberResult(this.store, auth.tenantId, idempotencyKey, idemHash, res);
      return res;
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async deactivateUnit(
    authInput: Partial<TenantContext> | undefined,
    orgId: string,
    unitId: string,
    expectedVersion: number,
  ): Promise<Result<OrgProfile>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']);

      const existing = await this.store.get(auth.tenantId, orgId);
      if (!existing) {
        return errResult('NOT_FOUND', [{ field: 'orgId', message: `Organisation ${orgId} not found.` }], traceId);
      }
      const target = existing.units.find((u) => u.id === unitId);
      if (!target) {
        return errResult('NOT_FOUND', [{ field: 'unitId', message: `Unit ${unitId} not found.` }], traceId);
      }

      // M01-R02 / T-M01-05: Deactivate rather than delete referenced units
      const nextVersion = existing.recordVersion + 1;
      const updated: OrgProfile = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: new Date().toISOString(),
        actorId: auth.actorAccountId,
        units: existing.units.map((u) => (u.id === unitId ? { ...u, active: false } : u)),
      };
      await this.store.put(auth.tenantId, updated, expectedVersion);
      return okResult(updated, nextVersion, traceId);
    } catch (err) {
      return this.mapError(err, traceId);
    }
  }

  async getProfile(authInput: Partial<TenantContext> | undefined, orgId: string): Promise<Result<OrgProfile>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES); // F-12
      const profile = await this.store.get(auth.tenantId, orgId);
      if (!profile) {
        return errResult('NOT_FOUND', [{ field: 'orgId', message: `Organisation ${orgId} not found.` }], traceId);
      }
      return okResult(profile, profile.recordVersion, traceId);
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
