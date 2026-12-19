import { Role, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';

/**
 * Trusted server-side identity resolution (A1).
 *
 * The ONLY inputs are values Forge puts on the invocation context (`context.cloudId`,
 * `context.installContext`, `context.accountId`). Nothing from the request payload is read.
 * Roles are never taken from the caller; they are loaded from persisted M01 grants.
 * Missing identity or missing grants fail closed.
 */
export interface ForgeInvocationContext {
  readonly accountId?: unknown;
  readonly cloudId?: unknown;
  readonly installContext?: unknown;
}

export interface TrustedIdentity {
  readonly tenantId: string;
  readonly actorAccountId: string;
}

export interface GrantReader {
  /** Active roles persisted for the actor in this tenant. Never derived from caller input. */
  activeRolesFor(tenantId: string, actorAccountId: string): Promise<readonly Role[]>;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function extractTrustedIdentity(context: ForgeInvocationContext | undefined | null): TrustedIdentity {
  // Same derivation on every entry point (resolvers, Rovo actions, scheduled triggers): cloudId,
  // else the cloudId inside a site installation ARI, else the ARI itself. One site, one tenant key.
  const tenantId = nonEmpty(context?.cloudId) ?? cloudIdFromInstallContext(context?.installContext) ?? nonEmpty(context?.installContext);
  const actorAccountId = nonEmpty(context?.accountId);
  if (!tenantId) {
    throw new DiffluentError('UNAUTHORIZED', 'Missing trusted tenant identity on invocation context.');
  }
  if (!actorAccountId) {
    throw new DiffluentError('UNAUTHORIZED', 'Missing trusted actor identity on invocation context (anonymous access is not permitted).');
  }
  return { tenantId, actorAccountId };
}

export async function resolveTenantContext(
  context: ForgeInvocationContext | undefined | null,
  grants: GrantReader,
): Promise<TenantContext> {
  const identity = extractTrustedIdentity(context);
  let roles: readonly Role[];
  try {
    roles = await grants.activeRolesFor(identity.tenantId, identity.actorAccountId);
  } catch (err) {
    // Fail closed: an unreadable grant registry must never widen access.
    throw new DiffluentError('UNAVAILABLE', 'Role grants could not be verified.', { cause: String(err) });
  }
  return { tenantId: identity.tenantId, actorAccountId: identity.actorAccountId, roles };
}

/**
 * Forge function invocations other than Custom UI resolvers (Rovo actions, scheduled triggers)
 * receive the platform context as the handler's SECOND argument. The actor is
 * `principal.accountId` (or `accountId`); the site is `cloudId` or, when only `installContext` is
 * present, the cloudId inside the installation ARI — normalised so the tenant key is the same one
 * the UI resolvers use. The Rovo/trigger PAYLOAD is never read for identity.
 */
export interface ForgeFunctionContext {
  readonly principal?: { readonly accountId?: unknown } | null;
  readonly accountId?: unknown;
  readonly cloudId?: unknown;
  readonly installContext?: unknown;
}

const SITE_ARI = /^ari:cloud:[a-z-]+::site\/([A-Za-z0-9-]+)$/;

export function cloudIdFromInstallContext(installContext: unknown): string | null {
  const v = nonEmpty(installContext);
  const m = v ? SITE_ARI.exec(v) : null;
  return m ? m[1]! : null;
}

export function platformInvocationContext(context: ForgeFunctionContext | undefined | null): ForgeInvocationContext {
  const cloudId = nonEmpty(context?.cloudId) ?? cloudIdFromInstallContext(context?.installContext);
  return {
    accountId: context?.principal?.accountId ?? context?.accountId,
    cloudId: cloudId ?? undefined,
    installContext: context?.installContext,
  };
}

/** Tenant only (scheduled triggers run without a user). Fails closed without a platform tenant. */
export function platformTenantId(context: ForgeFunctionContext | undefined | null): string {
  const c = platformInvocationContext(context);
  const tenantId = nonEmpty(c.cloudId) ?? nonEmpty(c.installContext);
  if (!tenantId) throw new DiffluentError('UNAUTHORIZED', 'Missing trusted tenant identity on invocation context.');
  return tenantId;
}
