// Test-only helper: obtains a RuleApprovalSnapshot through the real BusinessRuleRegistryService
// in an isolated in-memory store. It does NOT approve anything for production tenants and does
// not represent a business-owner decision; evidenceRef marks every record as a test fixture.
// V0.3.1 (C9): a rule is effective only when ACTIVE, so the helper also supplies a TEST implementation
// catalogue (the production catalogue is the code-declared IMPLEMENTED_RULE_VERSIONS) and records
// the explicit activation act. None of this touches a production tenant.
import assert from 'node:assert/strict';
import { BusinessRuleRegistryService } from '../../dist/src/governance/business-rule-registry.js';
import { ALL_BUSINESS_RULES, RULE_TECHNICAL_PREREQUISITES } from '../../dist/src/engines/registry.js';
import { InMemoryTenantStore } from '../../dist/src/repositories/memory-repository.js';

/**
 * TEST FIXTURE activation-mode reader (not a business setting). Production reads the approved M04
 * `governance.ruleActivationMode`; with none approved, activation is disabled.
 */
export const testActivationMode = (mode = 'ENHANCED_THREE_PERSON') => ({
  resolveActivationMode: async () => ({ mode, settingRef: `TEST-FIXTURE-NOT-A-BUSINESS-SETTING:${mode}` }),
});

export async function testRuleSnapshot(tenantId, ruleIds) {
  const testCatalogue = Object.fromEntries(ALL_BUSINESS_RULES.map((r) => [r, ['test-fixture']]));
  const registry = new BusinessRuleRegistryService(new InMemoryTenantStore('rules'), new InMemoryTenantStore('rules-h'), testCatalogue, testActivationMode());
  const owner = { tenantId, actorAccountId: 'test-rule-owner', roles: ['BUSINESS_RULE_OWNER'] };
  const activator = { tenantId, actorAccountId: 'test-rule-activator', roles: ['BUSINESS_RULE_OWNER'] };
  for (const ruleId of ALL_BUSINESS_RULES.filter((r) => ruleIds.includes(r))) {
    const res = await registry.recordDecision(
      owner,
      {
        ruleId,
        ruleVersion: 'test-fixture',
        decision: 'APPROVED',
        evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-APPROVAL',
      },
      0,
    );
    assert.equal(res.ok, true, `test approval of ${ruleId} failed: ${JSON.stringify(res)}`);
    let version = res.data.recordVersion;
    if (RULE_TECHNICAL_PREREQUISITES[ruleId]) {
      // A separate technical owner accepts the prerequisite (F-11); still a test fixture only.
      const tech = await registry.recordTechnicalAcceptance(
        { tenantId, actorAccountId: 'test-technical-owner', roles: ['TECHNICAL_OWNER'] },
        { ruleId, ruleVersion: 'test-fixture', verificationRef: 'TEST-FIXTURE-NOT-A-LIVE-VERIFICATION' },
        version,
      );
      assert.equal(tech.ok, true, `test technical acceptance of ${ruleId} failed: ${JSON.stringify(tech)}`);
      version = tech.data.recordVersion;
    }
    // DEC-007: the activator is a third person (not the approver, not the technical validator).
    const act = await registry.activate(activator, { ruleId, ruleVersion: 'test-fixture', evidenceRef: 'TEST-FIXTURE-NOT-AN-ACTIVATION' }, version);
    assert.equal(act.ok, true, `test activation of ${ruleId} failed: ${JSON.stringify(act)}`);
  }
  return { registry, snapshot: await registry.loadSnapshot(tenantId) };
}
