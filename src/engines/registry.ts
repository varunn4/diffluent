/**
 * Business-rule gate (A2).
 *
 * BL01–BL07 are PENDING until the business owner records an approval through
 * BusinessRuleRegistryService (src/governance/business-rule-registry.ts).
 *
 * Engines accept only a RuleApprovalSnapshot. A snapshot can only be constructed with a
 * module-private token held by the registry service, so a caller-supplied object such as
 * `{ BL01: true }` (or anything arriving over JSON) is never treated as an approval.
 */

export type BusinessRuleId = 'BL01' | 'BL02' | 'BL03' | 'BL04' | 'BL05' | 'BL06' | 'BL07';

export const ALL_BUSINESS_RULES: readonly BusinessRuleId[] = ['BL01', 'BL02', 'BL03', 'BL04', 'BL05', 'BL06', 'BL07'];

/** Dependencies from Business Logic Amendment V0.2 (decision table). */
export const RULE_DEPENDENCIES: Readonly<Record<BusinessRuleId, readonly BusinessRuleId[]>> = {
  BL01: [],
  BL02: ['BL01'],
  BL03: ['BL01', 'BL02'],
  BL04: ['BL01', 'BL02'],
  BL05: ['BL01', 'BL02', 'BL03', 'BL04'],
  BL06: [],
  BL07: [],
};

/**
 * Non-business prerequisites the amendment attaches to a rule. A rule with a prerequisite is
 * effective only after a TECHNICAL_OWNER (a different actor from the business approver) records
 * technical acceptance for the same rule version (F-11).
 */
export const RULE_TECHNICAL_PREREQUISITES: Readonly<Partial<Record<BusinessRuleId, string>>> = {
  BL04: 'storage-proof',
  // V0.3.1 (C9): BL05 stays business-approved with technical checks pending until BL01–BL04 are
  // integrated and validated.
  BL05: 'integration-validation',
  BL07: 'live-platform-validation',
};

/**
 * V0.3.1 (C9): implementation is a status of its own, distinct from business approval, technical
 * validation and activation. This catalogue is an ENGINEERING declaration of which approved rule
 * versions the engines implement. It approves nothing and activates nothing: a rule still needs
 * the business-rule owner's approval, technical validation where required, and an explicit
 * activation act. A rule version not listed here cannot be activated, so a newly approved
 * business rule never switches on older engine behaviour.
 *
 * Kept deliberately conservative: a rule version is listed only once every engine behaviour it
 * requires is implemented and tested. See docs/implementation-tracker.md for what is missing.
 */
export type RuleImplementationCatalogue = Readonly<Partial<Record<BusinessRuleId, readonly string[]>>>;

export const IMPLEMENTED_VERSIONS_FOR_ALL_RULES: readonly string[] = Object.freeze(['1', '1.0', 'V0.3', 'V0.3.1']);

export const IMPLEMENTED_RULE_VERSIONS: RuleImplementationCatalogue = Object.freeze({
  BL01: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL02: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL03: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL04: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL05: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL06: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
  BL07: IMPLEMENTED_VERSIONS_FOR_ALL_RULES,
});

const ISSUE_TOKEN: unique symbol = Symbol('rule-approval-snapshot-issuer');

let tokenClaimed = false;

/**
 * F-18: the issuing token can be claimed exactly ONCE per process. The business-rule registry
 * claims it when its module loads; any later caller (another module trying to mint snapshots)
 * gets an error. If anything claims it first, the registry itself fails to load — loudly.
 */
export function _claimRegistryIssueToken(): typeof ISSUE_TOKEN {
  if (tokenClaimed) throw new Error('The rule-snapshot issuing token has already been claimed by the business-rule registry.');
  tokenClaimed = true;
  return ISSUE_TOKEN;
}

export interface ApprovedRuleVersion {
  readonly ruleId: BusinessRuleId;
  readonly ruleVersion: string;
  readonly approvedBy: string;
  readonly approvedAt: string;
}

export class RuleApprovalSnapshot {
  private readonly effective: ReadonlyMap<BusinessRuleId, ApprovedRuleVersion>;

  constructor(token: symbol, approved: readonly ApprovedRuleVersion[], readonly loadedAt: string) {
    if (token !== ISSUE_TOKEN) {
      throw new Error('RuleApprovalSnapshot can only be issued by the business-rule registry.');
    }
    const direct = new Map(approved.map((a) => [a.ruleId, a]));
    const effective = new Map<BusinessRuleId, ApprovedRuleVersion>();
    // A rule is effective only when it and every dependency are approved.
    const isEffective = (id: BusinessRuleId): boolean =>
      direct.has(id) && RULE_DEPENDENCIES[id].every((dep) => isEffective(dep));
    for (const [id, rec] of direct) if (isEffective(id)) effective.set(id, rec);
    this.effective = effective;
    Object.freeze(this);
  }

  has(ruleId: BusinessRuleId): boolean {
    return this.effective.has(ruleId);
  }

  /** Pinned versions, recorded alongside every analysis that relied on them. */
  pinnedVersions(): readonly ApprovedRuleVersion[] {
    return Array.from(this.effective.values());
  }
}

/** @deprecated name kept for engine signatures; it is the registry-issued snapshot, not a caller map. */
export type ApprovedRulesMap = RuleApprovalSnapshot;

export function isRuleApproved(rules: unknown, ruleId: BusinessRuleId): boolean {
  return rules instanceof RuleApprovalSnapshot && rules.has(ruleId);
}

export function pendingRuleSnapshot(): RuleApprovalSnapshot {
  return new RuleApprovalSnapshot(ISSUE_TOKEN, [], new Date().toISOString());
}
