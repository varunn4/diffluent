/**
 * Shared domain types for Diffluent.
 * All financial amounts use integer minor units (e.g., cents/paise) — never binary floating-point.
 */

export type CurrencyCode = string; // ISO 4217, e.g., "USD", "INR"

export interface Money {
  /** Integer minor units (e.g., 1050 = $10.50). */
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
}

export type ModuleStatus =
  | 'NOT STARTED'
  | 'SCAFFOLDED'
  | 'IMPLEMENTED'
  | 'INTEGRATED'
  | 'TESTED'
  | 'ACCEPTED'
  | 'BLOCKED';

export type ApprovalRuleStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';

export interface VersionedRecord {
  readonly id: string;
  readonly version: number;
  readonly createdAt: string; // ISO 8601
  readonly createdBy: string;
}

export interface CalculationMetadata {
  readonly snapshotVersion: number;
  readonly decisionVersion: number;
  readonly scenarioId: string;
  readonly policyVersion: number;
  readonly engineVersion: string;
  readonly assumptions: readonly string[];
  readonly missingInformation: readonly string[];
}
