import { Role, TenantContext } from '../domain/entities';
import { DiffluentError } from '../domain/errors';

/**
 * Server-side authorization guard.
 * Never trust tenant IDs, user IDs, or roles supplied by the frontend.
 */
export function requireAuthenticatedContext(context: Partial<TenantContext> | undefined): TenantContext {
  if (!context || !context.tenantId || !context.actorAccountId) {
    throw new DiffluentError('UNAUTHORIZED', 'Authenticated server-side tenant and actor context required.');
  }
  return {
    tenantId: context.tenantId,
    actorAccountId: context.actorAccountId,
    roles: context.roles ?? [],
  };
}

export function requireAnyRole(context: TenantContext, allowedRoles: readonly Role[]): void {
  const hasRole = context.roles.some((role) => allowedRoles.includes(role));
  if (!hasRole) {
    throw new DiffluentError('FORBIDDEN', 'Actor lacks required role for this operation.', {
      requiredRoles: allowedRoles,
      actorRoles: context.roles,
    });
  }
}
