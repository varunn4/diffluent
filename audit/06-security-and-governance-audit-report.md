# 06 — Security and Governance Audit Report

## Findings Summary: **PASS (0 P0/P1 Security Defects)**

1. **Server-Side Identity & Fail-Closed Auth (`src/auth/context.ts`, `src/auth/authorization.ts`):**
   - `extractTrustedIdentity` reads **only** Forge invocation context (`cloudId`, `installContext`, `accountId`); missing tenant or actor throws `UNAUTHORIZED`.
   - `resolveTenantContext` loads roles exclusively from `RoleGrantService.activeRolesFor` (parallel lookup with fail-closed `UNAVAILABLE` on store error).
   - `K3` static test confirms zero UI fields send `tenantId`, `cloudId`, `actorId`, `actorAccountId`, `accountId`, `roles`, or `userId`.

2. **Role Governance & Dual Control (`src/services/m01-access.ts`):**
   - `bootstrapTenantAdmin` checks Jira site-admin permission server-side via `SiteAdminVerifier` and uses a create-only marker (`BOOTSTRAP_EVENT_ID`).
   - Administrators cannot grant/revoke roles for themselves; `BUSINESS_RULE_OWNER` and `TECHNICAL_OWNER` require a second `ADMIN` (`confirmRoleGrant`).

3. **Business-Rule Token Gate & Governance Modes (`src/engines/registry.ts`, `src/governance/business-rule-registry.ts`):**
   - `_claimRegistryIssueToken()` can be claimed once per process; forged caller objects like `{ BL01: true }` return `PENDING_BUSINESS_RULE` (verified in `audit_verify.mjs`).
   - `STANDARD_TWO_PERSON`: enforces `decidedBy !== technicalAcceptedBy` (when validator required) and `activator !== decidedBy` (when no validator required).
   - `ENHANCED_THREE_PERSON`: enforces 3 distinct actors (`decidedBy`, `technicalAcceptedBy`, `activatedBy`).
   - No circular dependency: `ParameterRegistryService` allows approving `governance.ruleActivationMode` via two `BUSINESS_RULE_OWNER`s first, which then unblocks rule activation.

4. **Tenant Isolation & UI Safety:**
   - Every repository call goes through `TenantScopedStore<T>` keyed by `auth.tenantId`.
   - `K6` confirms no `innerHTML` / HTML injection sinks in `frontend/src/`.
