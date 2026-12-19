import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { GrantReader, TrustedIdentity } from '../auth/context';
import { ALL_ROLES, Role, TenantContext } from '../domain/entities';
import { replayOrNull, rememberResult, requestHash } from '../domain/idempotency';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

/**
 * M01 — Role grant registry (A1). Single owner of who holds which role in a tenant.
 *
 * Rules enforced here:
 *  - Only ADMIN manages grants; nobody can grant or revoke a role for themselves.
 *  - ADMIN carries no financial authority (spec §Roles): it is never implied by other roles and
 *    holding ADMIN does not give MAKER/CHECKER/APPROVER.
 *  - The very first ADMIN of a tenant is bootstrapped only when no tenant admin exists yet AND
 *    the platform confirms the caller is a site administrator.
 *  - Grants are versioned; revocation keeps the record and an append-only event trail.
 *  - F-11: governance roles (BUSINESS_RULE_OWNER, TECHNICAL_OWNER) need dual control: one ADMIN
 *    requests the grant, a DIFFERENT ADMIN confirms it. Until confirmed it confers nothing.
 *  - F-13/F-15: every grant change is written together with its audit event in one atomic store
 *    operation; the bootstrap marker is create-only, so concurrent bootstraps cannot both win.
 */
export interface RoleGrantRecord extends RecordEnvelope {
  readonly targetActorId: string;
  readonly role: Role;
  readonly scopeUnitIds: readonly string[];
  readonly status: 'PENDING_CONFIRMATION' | 'ACTIVE' | 'REVOKED';
  readonly grantedBy: string;
  readonly grantedAt: string;
  readonly confirmedBy?: string;
  readonly confirmedAt?: string;
  readonly revokedBy?: string;
  readonly revokedAt?: string;
}

export interface GrantEventRecord extends RecordEnvelope {
  readonly eventType: 'BOOTSTRAP_ADMIN' | 'GRANT_REQUESTED' | 'GRANTED' | 'REVOKED';
  readonly targetActorId: string;
  readonly role: Role;
  readonly byActorId: string;
  readonly at: string;
}

export interface SiteAdminVerifier {
  /** Must consult the platform (e.g. Jira global ADMINISTER permission) — never caller input. */
  isSiteAdministrator(actorAccountId: string): Promise<boolean>;
}

export interface OrgUnitReader {
  unitIdsFor(tenantId: string, orgId: string): Promise<readonly string[] | null>;
}

const BOOTSTRAP_EVENT_ID = 'tenant-admin-bootstrap';

/** Roles that govern the governors (F-11): granted only under dual control. */
export const DUAL_CONTROL_ROLES: ReadonlySet<Role> = new Set<Role>(['BUSINESS_RULE_OWNER', 'TECHNICAL_OWNER']);

function grantId(targetActorId: string, role: Role): string {
  return `${targetActorId}::${role}`;
}

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ALL_ROLES as readonly string[]).includes(value);
}

export class RoleGrantService implements GrantReader {
  constructor(
    private readonly grantStore: TenantScopedStore<RoleGrantRecord>,
    private readonly eventStore: TenantScopedStore<GrantEventRecord>,
    private readonly orgUnits?: OrgUnitReader,
  ) {}

  async activeRolesFor(tenantId: string, actorAccountId: string): Promise<readonly Role[]> {
    const records = await Promise.all(
      ALL_ROLES.map((role) => this.grantStore.get(tenantId, grantId(actorAccountId, role))),
    );
    const roles: Role[] = [];
    for (let i = 0; i < ALL_ROLES.length; i++) {
      const rec = records[i];
      if (rec && rec.status === 'ACTIVE' && rec.targetActorId === actorAccountId) {
        roles.push(ALL_ROLES[i]!);
      }
    }
    return roles;
  }

  async bootstrapTenantAdmin(identity: TrustedIdentity, verifier: SiteAdminVerifier): Promise<Result<RoleGrantRecord>> {
    const traceId = newTraceId();
    try {
      const existingBootstrap = await this.eventStore.get(identity.tenantId, BOOTSTRAP_EVENT_ID);
      if (existingBootstrap) {
        return errResult('CONFLICT', [{ field: 'tenant', message: 'Tenant administrator already bootstrapped; ask an existing ADMIN for grants.' }], traceId);
      }
      if (!(await verifier.isSiteAdministrator(identity.actorAccountId))) {
        return errResult('FORBIDDEN', [{ field: 'actor', message: 'Only a site administrator can bootstrap the first tenant ADMIN.' }], traceId);
      }
      const now = new Date().toISOString();
      const marker: GrantEventRecord = {
          tenantId: identity.tenantId,
          id: BOOTSTRAP_EVENT_ID,
          schemaVersion: 1,
          recordVersion: 1,
          createdAt: now,
          actorId: identity.actorAccountId,
          sourceRef: 'm01:bootstrap',
          eventType: 'BOOTSTRAP_ADMIN',
          targetActorId: identity.actorAccountId,
          role: 'ADMIN',
          byActorId: identity.actorAccountId,
          at: now,
      };
      const record: RoleGrantRecord = {
        tenantId: identity.tenantId,
        id: grantId(identity.actorAccountId, 'ADMIN'),
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: now,
        actorId: identity.actorAccountId,
        sourceRef: 'm01:bootstrap',
        targetActorId: identity.actorAccountId,
        role: 'ADMIN',
        scopeUnitIds: [],
        status: 'ACTIVE',
        grantedBy: 'platform:site-admin-bootstrap',
        grantedAt: now,
      };
      // F-13: the marker is the first (create-only) write; a concurrent bootstrap loses with
      // STALE_VERSION and its grant is never written.
      await this.eventStore.putAtomic(identity.tenantId, [
        { store: this.eventStore, record: marker, expectedVersion: 0 },
        { store: this.grantStore, record, expectedVersion: 0 },
      ]);
      return okResult(record, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async grantRole(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly targetActorId: string; readonly role: Role; readonly scopeUnitIds?: readonly string[]; readonly orgId?: string },
    idempotencyKey?: string,
  ): Promise<Result<RoleGrantRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']);
      const hash = requestHash('m01.grantRole', auth.actorAccountId, input);
      const replay = await replayOrNull<Result<RoleGrantRecord>>(this.grantStore, auth.tenantId, idempotencyKey, hash);
      if (replay) return replay;

      const targetActorId = assertNonEmptyString(input.targetActorId, 'targetActorId');
      if (!isRole(input.role)) {
        return errResult('VALIDATION_ERROR', [{ field: 'role', message: `Unknown role: ${String(input.role)}` }], traceId);
      }
      if (targetActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'targetActorId', message: 'Actors cannot grant roles to themselves.' }], traceId);
      }

      const scopeUnitIds = input.scopeUnitIds ?? [];
      if (scopeUnitIds.length > 0) {
        if (!input.orgId || !this.orgUnits) {
          return errResult('VALIDATION_ERROR', [{ field: 'orgId', message: 'Scoped grants require a known organisation.' }], traceId);
        }
        const units = await this.orgUnits.unitIdsFor(auth.tenantId, input.orgId);
        if (!units) return errResult('NOT_FOUND', [{ field: 'orgId', message: `Organisation ${input.orgId} not found.` }], traceId);
        const known = new Set(units);
        const unknown = scopeUnitIds.filter((u) => !known.has(u));
        if (unknown.length > 0) {
          return errResult('VALIDATION_ERROR', [{ field: 'scopeUnitIds', message: `Unknown or out-of-tenant unit IDs: ${unknown.join(', ')}` }], traceId);
        }
      }

      const id = grantId(targetActorId, input.role);
      const existing = await this.grantStore.get(auth.tenantId, id);
      if (existing?.status === 'ACTIVE' || existing?.status === 'PENDING_CONFIRMATION') {
        return errResult('CONFLICT', [{ field: 'role', message: `${targetActorId} already holds or awaits ${input.role}.` }], traceId);
      }
      const dual = DUAL_CONTROL_ROLES.has(input.role);
      const now = new Date().toISOString();
      const nextVersion = (existing?.recordVersion ?? 0) + 1;
      const record: RoleGrantRecord = {
        tenantId: auth.tenantId,
        id,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: now,
        actorId: auth.actorAccountId,
        sourceRef: 'm01:grant',
        targetActorId,
        role: input.role,
        scopeUnitIds,
        status: dual ? 'PENDING_CONFIRMATION' : 'ACTIVE',
        grantedBy: auth.actorAccountId,
        grantedAt: now,
      };
      await this.saveWithEvent(auth, record, existing?.recordVersion ?? 0, dual ? 'GRANT_REQUESTED' : 'GRANTED');
      const res = okResult(record, nextVersion, traceId);
      await rememberResult(this.grantStore, auth.tenantId, idempotencyKey, hash, res);
      return res;
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** F-11: a DIFFERENT ADMIN (not the requester, not the grantee) confirms a governance-role grant. */
  async confirmGrant(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly targetActorId: string; readonly role: Role },
    expectedVersion: number,
  ): Promise<Result<RoleGrantRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']);
      if (!isRole(input.role)) return errResult('VALIDATION_ERROR', [{ field: 'role', message: `Unknown role: ${String(input.role)}` }], traceId);
      const existing = await this.grantStore.get(auth.tenantId, grantId(input.targetActorId, input.role));
      if (!existing || existing.status !== 'PENDING_CONFIRMATION') {
        return errResult('NOT_FOUND', [{ field: 'role', message: 'No grant awaiting confirmation.' }], traceId);
      }
      if (existing.grantedBy === auth.actorAccountId || existing.targetActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'A governance-role grant must be confirmed by a different administrator than the requester or grantee.' }], traceId);
      }
      const now = new Date().toISOString();
      const confirmed: RoleGrantRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        status: 'ACTIVE',
        confirmedBy: auth.actorAccountId,
        confirmedAt: now,
      };
      await this.saveWithEvent(auth, confirmed, expectedVersion, 'GRANTED');
      return okResult(confirmed, confirmed.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async revokeRole(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly targetActorId: string; readonly role: Role },
    expectedVersion: number,
  ): Promise<Result<RoleGrantRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']);
      if (input.targetActorId === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'targetActorId', message: 'Actors cannot revoke their own roles.' }], traceId);
      }
      const existing = await this.grantStore.get(auth.tenantId, grantId(input.targetActorId, input.role));
      if (!existing || existing.status === 'REVOKED') {
        return errResult('NOT_FOUND', [{ field: 'role', message: 'No active or pending grant to revoke.' }], traceId);
      }
      const now = new Date().toISOString();
      const nextVersion = existing.recordVersion + 1;
      const revoked: RoleGrantRecord = {
        ...existing,
        recordVersion: nextVersion,
        createdAt: now,
        actorId: auth.actorAccountId,
        status: 'REVOKED',
        revokedBy: auth.actorAccountId,
        revokedAt: now,
      };
      await this.saveWithEvent(auth, revoked, expectedVersion, 'REVOKED');
      return okResult(revoked, nextVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async listGrants(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly RoleGrantRecord[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['ADMIN']);
      const all = await this.grantStore.listByTenant(auth.tenantId);
      return okResult(all, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  private async saveWithEvent(
    auth: TenantContext,
    record: RoleGrantRecord,
    expectedVersion: number,
    eventType: GrantEventRecord['eventType'],
  ): Promise<void> {
    const event: GrantEventRecord = {
      tenantId: auth.tenantId,
      id: `${record.id}::v${record.recordVersion}`,
      schemaVersion: 1,
      recordVersion: 1,
      createdAt: record.createdAt,
      actorId: auth.actorAccountId,
      sourceRef: 'm01:grant-event',
      eventType,
      targetActorId: record.targetActorId,
      role: record.role,
      byActorId: auth.actorAccountId,
      at: record.createdAt,
    };
    await this.grantStore.putAtomic(auth.tenantId, [
      { store: this.grantStore, record, expectedVersion },
      { store: this.eventStore, record: event, expectedVersion: 0 },
    ]);
  }
}
