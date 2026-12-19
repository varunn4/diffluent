import { Money, VersionedRecord } from './types';

/**
 * Activity roles. ADMIN manages configuration and grants but carries no financial authority.
 * BUSINESS_RULE_OWNER records business-rule (BL01–BL07) and authority-limit decisions.
 * TECHNICAL_OWNER records technical acceptance of rules with a technical prerequisite (F-11).
 */
export type Role = 'MAKER' | 'CHECKER' | 'APPROVER' | 'ADMIN' | 'VIEWER' | 'BUSINESS_RULE_OWNER' | 'TECHNICAL_OWNER';

export const ALL_ROLES: readonly Role[] = ['MAKER', 'CHECKER', 'APPROVER', 'ADMIN', 'VIEWER', 'BUSINESS_RULE_OWNER', 'TECHNICAL_OWNER'];

export interface TenantContext {
  readonly tenantId: string;
  readonly actorAccountId: string;
  readonly roles: readonly Role[];
}

export interface Snapshot extends VersionedRecord {
  readonly tenantId: string;
  readonly status: 'DRAFT' | 'PUBLISHED' | 'SUPERSEDED';
  readonly publishedAt?: string;
}

export interface Policy extends VersionedRecord {
  readonly tenantId: string;
  readonly name: string;
  readonly status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
}

export type DecisionStatus =
  | 'DRAFT'
  | 'SIMULATED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'RESERVED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'INVALIDATED';

export interface Decision extends VersionedRecord {
  readonly tenantId: string;
  readonly title: string;
  readonly status: DecisionStatus;
  readonly requestedAmount?: Money;
}
