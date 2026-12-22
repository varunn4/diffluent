import { requireAnyRole, requireAuthenticatedContext } from '../auth/authorization';
import { ALL_ROLES, TenantContext } from '../domain/entities';
import { errResult, errorToResult, newTraceId, okResult } from '../domain/result';
import { RecordEnvelope, Result } from '../domain/types';
import {
  ALL_BUSINESS_RULES,
  ApprovedRuleVersion,
  BusinessRuleId,
  IMPLEMENTED_RULE_VERSIONS,
  RULE_DEPENDENCIES,
  RULE_TECHNICAL_PREREQUISITES,
  RuleApprovalSnapshot,
  RuleImplementationCatalogue,
  _claimRegistryIssueToken,
} from '../engines/registry';
import { TenantScopedStore } from '../repositories/interfaces';
import { assertNonEmptyString } from '../validation/validators';

// F-18: claimed once, at module load; no other module can mint a RuleApprovalSnapshot.
const ISSUE_TOKEN = _claimRegistryIssueToken();

/**
 * Persisted business-rule approval registry (A2).
 *
 * - Absence of a record means PENDING_APPROVAL. There is no default, fixture or deployment flag
 *   that approves a rule.
 * - Only an actor holding BUSINESS_RULE_OWNER may record a decision, and each decision captures
 *   rule version, decision, actor, timestamp and evidence.
 * - Dependencies (Amendment V0.2) are enforced at approval time and again when a snapshot is issued.
 * - Every change appends an immutable history event; nothing is overwritten.
 *
 * V0.3.1 (C9): business approval, implementation, technical validation and activation are distinct
 * statuses. A rule is effective (included in the snapshot engines consume) only when it is ACTIVE:
 *   BUSINESS_APPROVED  recorded by the business-rule owner under her own login;
 *   IMPLEMENTED        the approved rule version is in the code-declared implementation catalogue;
 *   TECHNICALLY_VALIDATED  a separate TECHNICAL_OWNER recorded validation (required for BL04, BL05, BL07);
 *   ACTIVE             the business-rule owner recorded an explicit activation act.
 * Re-approving a rule (a new decision) clears its technical validation and activation.
 */
export type RuleLifecycleStage =
  | 'PENDING_APPROVAL'
  | 'REJECTED'
  | 'AMENDMENT_REQUESTED'
  | 'REVOKED'
  | 'BUSINESS_APPROVED'
  | 'IMPLEMENTED'
  | 'TECHNICALLY_VALIDATED'
  | 'ACTIVE';

export type RuleDecisionStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'AMENDMENT_REQUESTED' | 'REVOKED';

export interface BusinessRuleRecord extends RecordEnvelope {
  readonly ruleId: BusinessRuleId;
  readonly ruleVersion: string;
  readonly status: RuleDecisionStatus;
  readonly decidedBy: string;
  readonly decidedAt: string;
  readonly evidenceRef: string;
  /** F-11: technical acceptance (BL04 storage proof, BL07 live-platform validation). */
  readonly technicalAcceptedBy?: string;
  readonly technicalAcceptedAt?: string;
  readonly technicalVerificationRef?: string;
  /** V0.3.1 (C9): explicit activation act, separate from business approval. */
  readonly activatedBy?: string;
  readonly activatedAt?: string;
  readonly activationEvidenceRef?: string;
  /**
   * Swetha 2026-12-18: the governance mode the activation was authorised under, with the exact
   * M04 setting version. A record without it (activated before modes existed) is judged under the
   * strictest mode, ENHANCED_THREE_PERSON.
   */
  readonly activationMode?: RuleActivationMode;
  readonly activationModeRef?: string;
  readonly notes: string;
}

/**
 * Rule-activation governance (Swetha 2026-12-18), configured in M04 `governance.ruleActivationMode`.
 *   STANDARD_TWO_PERSON   at least two distinct people: the technical validator (where required)
 *                         is never the business approver; without a technical validator the
 *                         activator is not the approver; with one, the activator may be either.
 *   ENHANCED_THREE_PERSON business approver, technical validator and activator all distinct.
 * No mode is chosen in code: until one is approved, activation is refused (PENDING_BUSINESS_RULE).
 * The STANDARD reading above is the engineering interpretation, flagged for Swetha's confirmation.
 */
export type RuleActivationMode = 'STANDARD_TWO_PERSON' | 'ENHANCED_THREE_PERSON';

export interface ActivationModeReader {
  resolveActivationMode(tenantId: string): Promise<{ readonly mode: RuleActivationMode; readonly settingRef: string } | null>;
}

/** Composition-root default: nothing configured, so activation is disabled. */
export const UNCONFIGURED_ACTIVATION_MODE: ActivationModeReader = { resolveActivationMode: async () => null };

/** The separation breach for `activator` under `mode`, or null when the separation holds. */
export function activationSeparationBreach(
  mode: RuleActivationMode,
  rec: Pick<BusinessRuleRecord, 'decidedBy' | 'technicalAcceptedBy'>,
  activator: string,
): 'APPROVER' | 'VALIDATOR' | null {
  const hasValidator = rec.technicalAcceptedBy !== undefined;
  if (activator === rec.decidedBy && (mode === 'ENHANCED_THREE_PERSON' || !hasValidator)) return 'APPROVER';
  if (hasValidator && activator === rec.technicalAcceptedBy && mode === 'ENHANCED_THREE_PERSON') return 'VALIDATOR';
  return null;
}

export interface BusinessRuleEvent extends RecordEnvelope {
  readonly ruleId: BusinessRuleId;
  readonly ruleVersion: string;
  readonly fromStatus: RuleDecisionStatus;
  readonly toStatus: RuleDecisionStatus;
  readonly byActorId: string;
  readonly at: string;
  readonly evidenceRef: string;
  readonly notes: string;
}

export interface RuleStatusView {
  readonly ruleId: BusinessRuleId;
  readonly status: RuleDecisionStatus;
  readonly effective: boolean;
  readonly ruleVersion?: string;
  readonly recordVersion: number;
  readonly evidenceRef?: string;
  readonly decidedBy?: string;
  readonly decidedAt?: string;
  readonly technicalAcceptedBy?: string;
  readonly activatedBy?: string;
  readonly technicalAcceptancePending: boolean;
  readonly stage: RuleLifecycleStage;
  readonly implemented: boolean;
  readonly implementedVersions: readonly string[];
  readonly technicalValidationRequired: boolean;
  readonly technicalValidated: boolean;
  readonly technicalPrerequisite?: string;
  readonly active: boolean;
  readonly dependencies: readonly BusinessRuleId[];
  readonly blockedBy: readonly BusinessRuleId[];
  readonly blockers: readonly string[];
  readonly activationMode?: RuleActivationMode;
}

export interface BatchRuleItemResult {
  readonly ruleId: BusinessRuleId;
  readonly outcome: 'APPROVED' | 'ACCEPTED' | 'ACTIVATED' | 'SKIPPED' | 'BLOCKED';
  readonly ruleVersion?: string;
  readonly recordVersion?: number;
  readonly code?: string;
  readonly reason?: string;
}

export interface BatchRuleOperationResult {
  readonly items: readonly BatchRuleItemResult[];
  readonly succeededCount: number;
  readonly skippedCount: number;
  readonly blockedCount: number;
}

export interface RuleSnapshotReader {
  loadSnapshot(tenantId: string): Promise<RuleApprovalSnapshot>;
}

function isRuleId(value: unknown): value is BusinessRuleId {
  return typeof value === 'string' && (ALL_BUSINESS_RULES as readonly string[]).includes(value);
}

function isTechnicallyValidated(ruleId: BusinessRuleId, rec: BusinessRuleRecord | null): boolean {
  if (!RULE_TECHNICAL_PREREQUISITES[ruleId]) return true;
  return rec?.technicalAcceptedBy !== undefined && rec.technicalAcceptedBy !== rec.decidedBy;
}

export class BusinessRuleRegistryService implements RuleSnapshotReader {
  /**
   * @param implementation the code-declared implementation catalogue. The composition root
   *   passes IMPLEMENTED_RULE_VERSIONS; it is never taken from a request.
   */
  constructor(
    private readonly store: TenantScopedStore<BusinessRuleRecord>,
    private readonly history: TenantScopedStore<BusinessRuleEvent>,
    private readonly implementation: RuleImplementationCatalogue = IMPLEMENTED_RULE_VERSIONS,
    private readonly activationModes: ActivationModeReader = UNCONFIGURED_ACTIVATION_MODE,
  ) {}

  private isImplemented(ruleId: BusinessRuleId, ruleVersion: string | undefined): boolean {
    return ruleVersion !== undefined && (this.implementation[ruleId] ?? []).includes(ruleVersion);
  }

  /** ACTIVE = approved + implemented + technically validated (where required) + activated, all for the same version. */
  private isActiveRecord(ruleId: BusinessRuleId, rec: BusinessRuleRecord | null): boolean {
    return (
      rec !== null &&
      rec.status === 'APPROVED' &&
      this.isImplemented(ruleId, rec.ruleVersion) &&
      isTechnicallyValidated(ruleId, rec) &&
      rec.activatedBy !== undefined &&
      activationSeparationBreach(rec.activationMode ?? 'ENHANCED_THREE_PERSON', rec, rec.activatedBy) === null
    );
  }

  private stageOf(ruleId: BusinessRuleId, rec: BusinessRuleRecord | null): RuleLifecycleStage {
    if (!rec) return 'PENDING_APPROVAL';
    if (rec.status !== 'APPROVED') return rec.status;
    if (this.isActiveRecord(ruleId, rec)) return 'ACTIVE';
    if (!this.isImplemented(ruleId, rec.ruleVersion)) return 'BUSINESS_APPROVED';
    if (RULE_TECHNICAL_PREREQUISITES[ruleId] && !isTechnicallyValidated(ruleId, rec)) return 'IMPLEMENTED';
    return RULE_TECHNICAL_PREREQUISITES[ruleId] ? 'TECHNICALLY_VALIDATED' : 'IMPLEMENTED';
  }

  /** Trusted internal read: builds the snapshot engines consume. Only ACTIVE rules are included. */
  async loadSnapshot(tenantId: string): Promise<RuleApprovalSnapshot> {
    const approved: ApprovedRuleVersion[] = [];
    for (const ruleId of ALL_BUSINESS_RULES) {
      const rec = await this.store.get(tenantId, ruleId);
      if (rec && this.isActiveRecord(ruleId, rec)) {
        approved.push({ ruleId, ruleVersion: rec.ruleVersion, approvedBy: rec.decidedBy, approvedAt: rec.decidedAt });
      }
    }
    return new RuleApprovalSnapshot(ISSUE_TOKEN, approved, new Date().toISOString());
  }

  async getStatus(authInput: Partial<TenantContext> | undefined): Promise<Result<readonly RuleStatusView[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ALL_ROLES);
      const snapshot = await this.loadSnapshot(auth.tenantId);
      const views: RuleStatusView[] = [];
      for (const ruleId of ALL_BUSINESS_RULES) {
        const rec = await this.store.get(auth.tenantId, ruleId);
        const implemented = this.isImplemented(ruleId, rec?.ruleVersion);
        const technicalValidationRequired = !!RULE_TECHNICAL_PREREQUISITES[ruleId];
        const technicalValidated = rec?.status === 'APPROVED' && technicalValidationRequired && isTechnicallyValidated(ruleId, rec);
        const blockedBy = RULE_DEPENDENCIES[ruleId].filter((d) => !snapshot.has(d));
        const active = snapshot.has(ruleId);
        const blockers: string[] = [];
        if (rec?.status !== 'APPROVED') blockers.push('Awaiting business approval (BUSINESS_RULE_OWNER)');
        else {
          if (!implemented) blockers.push(`Version ${rec.ruleVersion} is not in implemented catalogue`);
          if (technicalValidationRequired && !technicalValidated) blockers.push(`Technical acceptance pending (TECHNICAL_OWNER: ${RULE_TECHNICAL_PREREQUISITES[ruleId]})`);
          if (blockedBy.length > 0) blockers.push(`Waiting on dependencies: ${blockedBy.join(', ')}`);
          if (!active && blockers.length === 0) blockers.push('Awaiting independent activation');
        }
        views.push({
          ruleId,
          status: rec?.status ?? 'PENDING_APPROVAL',
          effective: active,
          ruleVersion: rec?.ruleVersion,
          recordVersion: rec?.recordVersion ?? 0,
          evidenceRef: rec?.evidenceRef,
          decidedBy: rec?.decidedBy,
          decidedAt: rec?.decidedAt,
          technicalAcceptedBy: rec?.technicalAcceptedBy,
          activatedBy: rec?.activatedBy,
          technicalAcceptancePending: rec?.status === 'APPROVED' && technicalValidationRequired && !rec.technicalAcceptedBy,
          stage: this.stageOf(ruleId, rec),
          implemented,
          implementedVersions: this.implementation[ruleId] ?? [],
          technicalValidationRequired,
          technicalValidated,
          ...(RULE_TECHNICAL_PREREQUISITES[ruleId] ? { technicalPrerequisite: RULE_TECHNICAL_PREREQUISITES[ruleId] } : {}),
          active,
          dependencies: RULE_DEPENDENCIES[ruleId],
          blockedBy,
          blockers,
          ...(rec?.activatedBy ? { activationMode: rec.activationMode ?? 'ENHANCED_THREE_PERSON' } : {}),
        });
      }
      return okResult(views, 1, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async recordDecision(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly ruleId: BusinessRuleId;
      readonly ruleVersion: string;
      readonly decision: 'APPROVED' | 'REJECTED' | 'AMENDMENT_REQUESTED';
      readonly evidenceRef: string;
      readonly notes?: string;
    },
    expectedVersion: number,
  ): Promise<Result<BusinessRuleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      if (!isRuleId(input.ruleId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'ruleId', message: `Unknown business rule: ${String(input.ruleId)}` }], traceId);
      }
      if (!['APPROVED', 'REJECTED', 'AMENDMENT_REQUESTED'].includes(input.decision)) {
        return errResult('VALIDATION_ERROR', [{ field: 'decision', message: 'Decision must be APPROVED, REJECTED or AMENDMENT_REQUESTED.' }], traceId);
      }
      const ruleVersion = assertNonEmptyString(input.ruleVersion, 'ruleVersion');
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');

      if (input.decision === 'APPROVED') {
        // Business approval needs its dependencies business-approved; activation (below) needs them ACTIVE.
        const missing: BusinessRuleId[] = [];
        for (const d of RULE_DEPENDENCIES[input.ruleId]) {
          if ((await this.store.get(auth.tenantId, d))?.status !== 'APPROVED') missing.push(d);
        }
        if (missing.length > 0) {
          return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} depends on unapproved rule(s): ${missing.join(', ')}.` }], traceId);
        }
      }

      const existing = await this.store.get(auth.tenantId, input.ruleId);
      if ((existing?.recordVersion ?? 0) !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Rule record is at version ${existing?.recordVersion ?? 0}.` }], traceId);
      }
      const now = new Date().toISOString();
      const nextVersion = (existing?.recordVersion ?? 0) + 1;
      const record: BusinessRuleRecord = {
        tenantId: auth.tenantId,
        id: input.ruleId,
        schemaVersion: 1,
        recordVersion: nextVersion,
        createdAt: now,
        actorId: auth.actorAccountId,
        sourceRef: 'governance:business-rule-registry',
        ruleId: input.ruleId,
        ruleVersion,
        status: input.decision,
        decidedBy: auth.actorAccountId,
        decidedAt: now,
        evidenceRef,
        notes: input.notes ?? '',
      };
      await this.saveWithHistory(auth, record, expectedVersion, existing?.status ?? 'PENDING_APPROVAL');
      return okResult(record, nextVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * F-11: technical acceptance of a business-approved rule that carries a technical prerequisite
   * (BL04 storage proof, BL07 live-platform validation). Recorded by a TECHNICAL_OWNER who is not
   * the business approver, against the exact approved rule version, with a verification reference
   * (the recorded live-test evidence). Until then the rule is not effective.
   */
  async recordTechnicalAcceptance(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly ruleId: BusinessRuleId; readonly ruleVersion: string; readonly verificationRef: string },
    expectedVersion: number,
  ): Promise<Result<BusinessRuleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['TECHNICAL_OWNER']);
      if (!isRuleId(input.ruleId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'ruleId', message: `Unknown business rule: ${String(input.ruleId)}` }], traceId);
      }
      if (!RULE_TECHNICAL_PREREQUISITES[input.ruleId]) {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} has no technical prerequisite.` }], traceId);
      }
      const verificationRef = assertNonEmptyString(input.verificationRef, 'verificationRef');
      const existing = await this.store.get(auth.tenantId, input.ruleId);
      if (!existing || existing.status !== 'APPROVED') {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} is not business-approved.` }], traceId);
      }
      if (existing.ruleVersion !== input.ruleVersion) {
        return errResult('STALE_VERSION', [{ field: 'ruleVersion', message: `Approved rule version is ${existing.ruleVersion}.` }], traceId);
      }
      if (existing.decidedBy === auth.actorAccountId) {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: 'Technical acceptance must be recorded by someone other than the business approver.' }], traceId);
      }
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Rule record is at version ${existing.recordVersion}.` }], traceId);
      }
      const now = new Date().toISOString();
      const record: BusinessRuleRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        technicalAcceptedBy: auth.actorAccountId,
        technicalAcceptedAt: now,
        technicalVerificationRef: verificationRef,
      };
      await this.saveWithHistory(auth, record, expectedVersion, existing.status, `technical acceptance: ${verificationRef}`);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * V0.3.1 (C9): the explicit activation act, by a business-rule owner, only for an approved rule
   * version that is implemented, technically validated where required, and whose dependencies are
   * already ACTIVE. Separation follows the approved activation mode (Swetha 2026-12-18); with no
   * approved mode, activation is refused. Never performed by code, fixtures or deployment settings.
   */
  async activate(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly ruleId: BusinessRuleId; readonly ruleVersion: string; readonly evidenceRef: string },
    expectedVersion: number,
  ): Promise<Result<BusinessRuleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      if (!isRuleId(input.ruleId)) {
        return errResult('VALIDATION_ERROR', [{ field: 'ruleId', message: `Unknown business rule: ${String(input.ruleId)}` }], traceId);
      }
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');
      const existing = await this.store.get(auth.tenantId, input.ruleId);
      if (!existing || existing.status !== 'APPROVED') {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} is not business-approved.` }], traceId);
      }
      if (existing.ruleVersion !== input.ruleVersion) {
        return errResult('STALE_VERSION', [{ field: 'ruleVersion', message: `Approved rule version is ${existing.ruleVersion}.` }], traceId);
      }
      if (existing.activatedBy !== undefined) {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} ${existing.ruleVersion} is already active.` }], traceId);
      }
      if (!this.isImplemented(input.ruleId, existing.ruleVersion)) {
        return errResult('PENDING_BUSINESS_RULE', [{ field: 'ruleVersion', message: `${input.ruleId} ${existing.ruleVersion} is business-approved but not implemented; it cannot be activated.` }], traceId);
      }
      if (!isTechnicallyValidated(input.ruleId, existing)) {
        return errResult('PENDING_BUSINESS_RULE', [{ field: 'ruleId', message: `${input.ruleId} needs technical validation before activation.` }], traceId);
      }
      const modeSetting = await this.activationModes.resolveActivationMode(auth.tenantId);
      if (!modeSetting) {
        return errResult('PENDING_BUSINESS_RULE', [{ field: 'activationMode', message: 'No rule-activation governance mode is approved (governance.ruleActivationMode); activation is disabled until one is.' }], traceId);
      }
      const breach = activationSeparationBreach(modeSetting.mode, existing, auth.actorAccountId);
      if (breach === 'APPROVER') {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: `Under ${modeSetting.mode}, activation must be authorised by someone other than the business approver.` }], traceId);
      }
      if (breach === 'VALIDATOR') {
        return errResult('FORBIDDEN', [{ field: 'actorId', message: `Under ${modeSetting.mode}, activation must be authorised by someone other than the technical validator.` }], traceId);
      }
      const snapshot = await this.loadSnapshot(auth.tenantId);
      const inactive = RULE_DEPENDENCIES[input.ruleId].filter((d) => !snapshot.has(d));
      if (inactive.length > 0) {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${input.ruleId} depends on rule(s) that are not active: ${inactive.join(', ')}.` }], traceId);
      }
      if (existing.recordVersion !== expectedVersion) {
        return errResult('STALE_VERSION', [{ field: 'expectedVersion', message: `Rule record is at version ${existing.recordVersion}.` }], traceId);
      }
      const now = new Date().toISOString();
      const record: BusinessRuleRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        activatedBy: auth.actorAccountId,
        activatedAt: now,
        activationEvidenceRef: evidenceRef,
        activationMode: modeSetting.mode,
        activationModeRef: modeSetting.settingRef,
      };
      await this.saveWithHistory(auth, record, expectedVersion, existing.status, `activated under ${modeSetting.mode}: ${evidenceRef}`);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async revoke(
    authInput: Partial<TenantContext> | undefined,
    ruleId: BusinessRuleId,
    reason: string,
    evidenceRef: string,
    expectedVersion: number,
  ): Promise<Result<BusinessRuleRecord>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const existing = await this.store.get(auth.tenantId, ruleId);
      if (!existing || existing.status !== 'APPROVED') {
        return errResult('CONFLICT', [{ field: 'ruleId', message: `${ruleId} is not currently approved.` }], traceId);
      }
      const now = new Date().toISOString();
      const record: BusinessRuleRecord = {
        ...existing,
        recordVersion: existing.recordVersion + 1,
        createdAt: now,
        actorId: auth.actorAccountId,
        status: 'REVOKED',
        decidedBy: auth.actorAccountId,
        decidedAt: now,
        evidenceRef: assertNonEmptyString(evidenceRef, 'evidenceRef'),
        notes: assertNonEmptyString(reason, 'reason'),
      };
      await this.saveWithHistory(auth, record, expectedVersion, existing.status);
      return okResult(record, record.recordVersion, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  async getHistory(authInput: Partial<TenantContext> | undefined, ruleId: BusinessRuleId): Promise<Result<readonly BusinessRuleEvent[]>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER', 'ADMIN', 'APPROVER', 'CHECKER']);
      const current = await this.store.get(auth.tenantId, ruleId);
      const events: BusinessRuleEvent[] = [];
      for (let v = 1; v <= (current?.recordVersion ?? 0); v++) {
        const ev = await this.history.get(auth.tenantId, `${ruleId}:v${v}`);
        if (ev) events.push(ev);
      }
      return okResult(events, current?.recordVersion ?? 0, traceId);
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /** F-15: record and history event in one atomic store operation. */
  private async saveWithHistory(auth: TenantContext, record: BusinessRuleRecord, expectedVersion: number, fromStatus: RuleDecisionStatus, note?: string): Promise<void> {
    const event: BusinessRuleEvent = {
        tenantId: auth.tenantId,
        id: `${record.ruleId}:v${record.recordVersion}`,
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: record.decidedAt,
        actorId: auth.actorAccountId,
        sourceRef: 'governance:business-rule-history',
        ruleId: record.ruleId,
        ruleVersion: record.ruleVersion,
        fromStatus,
        toStatus: record.status,
        byActorId: auth.actorAccountId,
        at: record.decidedAt,
        evidenceRef: record.evidenceRef,
        notes: note ?? record.notes,
    };
    await this.store.putAtomic(auth.tenantId, [
      { store: this.store, record, expectedVersion },
      { store: this.history, record: event, expectedVersion: 0 },
    ]);
  }

  /**
   * Consolidated onboarding: approve multiple selected rules in dependency order, skipping
   * rules already approved for the same version or already active. Preserves individual audit events.
   */
  async batchApprove(
    authInput: Partial<TenantContext> | undefined,
    input: {
      readonly ruleIds: readonly BusinessRuleId[];
      readonly ruleVersion: string;
      readonly evidenceRef: string;
      readonly notes?: string;
    },
  ): Promise<Result<BatchRuleOperationResult>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const selected = new Set(input.ruleIds);
      if (selected.size === 0) {
        return errResult('VALIDATION_ERROR', [{ field: 'ruleIds', message: 'Select at least one business rule to approve.' }], traceId);
      }
      const ruleVersion = assertNonEmptyString(input.ruleVersion, 'ruleVersion');
      const evidenceRef = assertNonEmptyString(input.evidenceRef, 'evidenceRef');
      const items: BatchRuleItemResult[] = [];
      for (const ruleId of ALL_BUSINESS_RULES) {
        if (!selected.has(ruleId)) continue;
        const existing = await this.store.get(auth.tenantId, ruleId);
        if (existing && (this.isActiveRecord(ruleId, existing) || (existing.status === 'APPROVED' && existing.ruleVersion === ruleVersion))) {
          items.push({ ruleId, outcome: 'SKIPPED', ruleVersion: existing.ruleVersion, recordVersion: existing.recordVersion, reason: 'Already approved.' });
          continue;
        }
        const res = await this.recordDecision(
          authInput,
          { ruleId, ruleVersion, decision: 'APPROVED', evidenceRef, notes: input.notes },
          existing?.recordVersion ?? 0,
        );
        if (res.ok) {
          items.push({ ruleId, outcome: 'APPROVED', ruleVersion: res.data.ruleVersion, recordVersion: res.data.recordVersion });
        } else {
          items.push({ ruleId, outcome: 'BLOCKED', code: res.code, reason: res.issues[0]?.message ?? res.code });
        }
      }
      return okResult(
        {
          items,
          succeededCount: items.filter((i) => i.outcome === 'APPROVED').length,
          skippedCount: items.filter((i) => i.outcome === 'SKIPPED').length,
          blockedCount: items.filter((i) => i.outcome === 'BLOCKED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Consolidated onboarding: record technical acceptance for BL04, BL05 and BL07 using their
   * current approved ruleVersion and recordVersion automatically.
   */
  async batchRecordTechnicalAcceptance(
    authInput: Partial<TenantContext> | undefined,
    input: { readonly ruleIds?: readonly BusinessRuleId[]; readonly verificationRef: string },
  ): Promise<Result<BatchRuleOperationResult>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['TECHNICAL_OWNER']);
      const verificationRef = assertNonEmptyString(input.verificationRef, 'verificationRef');
      const requested = input.ruleIds && input.ruleIds.length > 0 ? new Set(input.ruleIds) : null;
      const items: BatchRuleItemResult[] = [];
      for (const ruleId of ALL_BUSINESS_RULES) {
        if (!RULE_TECHNICAL_PREREQUISITES[ruleId]) continue;
        if (requested && !requested.has(ruleId)) continue;
        const existing = await this.store.get(auth.tenantId, ruleId);
        if (!existing || existing.status !== 'APPROVED') {
          items.push({ ruleId, outcome: 'BLOCKED', code: 'CONFLICT', reason: `${ruleId} is not business-approved yet.` });
          continue;
        }
        if (this.isActiveRecord(ruleId, existing) || existing.technicalAcceptedBy !== undefined) {
          items.push({ ruleId, outcome: 'SKIPPED', ruleVersion: existing.ruleVersion, recordVersion: existing.recordVersion, reason: 'Already technically accepted.' });
          continue;
        }
        const res = await this.recordTechnicalAcceptance(
          authInput,
          { ruleId, ruleVersion: existing.ruleVersion, verificationRef },
          existing.recordVersion,
        );
        if (res.ok) {
          items.push({ ruleId, outcome: 'ACCEPTED', ruleVersion: res.data.ruleVersion, recordVersion: res.data.recordVersion });
        } else {
          items.push({ ruleId, outcome: 'BLOCKED', code: res.code, reason: res.issues[0]?.message ?? res.code });
        }
      }
      return okResult(
        {
          items,
          succeededCount: items.filter((i) => i.outcome === 'ACCEPTED').length,
          skippedCount: items.filter((i) => i.outcome === 'SKIPPED').length,
          blockedCount: items.filter((i) => i.outcome === 'BLOCKED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }

  /**
   * Consolidated onboarding: activate all eligible rules in dependency order (BL01 -> BL07),
   * using stored ruleVersion, recordVersion and evidenceRef automatically.
   */
  async activateAllEligible(
    authInput: Partial<TenantContext> | undefined,
    input?: { readonly evidenceRef?: string },
  ): Promise<Result<BatchRuleOperationResult>> {
    const traceId = newTraceId();
    try {
      const auth = requireAuthenticatedContext(authInput);
      requireAnyRole(auth, ['BUSINESS_RULE_OWNER']);
      const items: BatchRuleItemResult[] = [];
      for (const ruleId of ALL_BUSINESS_RULES) {
        const existing = await this.store.get(auth.tenantId, ruleId);
        if (this.isActiveRecord(ruleId, existing)) {
          items.push({ ruleId, outcome: 'SKIPPED', ruleVersion: existing?.ruleVersion, recordVersion: existing?.recordVersion, reason: 'Already active.' });
          continue;
        }
        if (!existing || existing.status !== 'APPROVED') {
          items.push({ ruleId, outcome: 'BLOCKED', code: 'CONFLICT', reason: `${ruleId} is not business-approved.` });
          continue;
        }
        const evidenceRef = input?.evidenceRef?.trim() || existing.evidenceRef;
        const res = await this.activate(
          authInput,
          { ruleId, ruleVersion: existing.ruleVersion, evidenceRef },
          existing.recordVersion,
        );
        if (res.ok) {
          items.push({ ruleId, outcome: 'ACTIVATED', ruleVersion: res.data.ruleVersion, recordVersion: res.data.recordVersion });
        } else {
          items.push({ ruleId, outcome: 'BLOCKED', ruleVersion: existing.ruleVersion, recordVersion: existing.recordVersion, code: res.code, reason: res.issues[0]?.message ?? res.code });
        }
      }
      return okResult(
        {
          items,
          succeededCount: items.filter((i) => i.outcome === 'ACTIVATED').length,
          skippedCount: items.filter((i) => i.outcome === 'SKIPPED').length,
          blockedCount: items.filter((i) => i.outcome === 'BLOCKED').length,
        },
        1,
        traceId,
      );
    } catch (err) {
      return errorToResult(err, traceId);
    }
  }
}
