import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { extractTrustedIdentity, resolveTenantContext } from '../dist/src/auth/context.js';
import { RoleGrantService } from '../dist/src/services/m01-access.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { BusinessRuleRegistryService } from '../dist/src/governance/business-rule-registry.js';
import { RuleApprovalSnapshot, isRuleApproved, pendingRuleSnapshot } from '../dist/src/engines/registry.js';
import { runFinancialSimulation } from '../dist/src/engines/finance/m07-financial-sim.js';
import { evaluateInternalControls } from '../dist/src/services/m13-controls.js';
import { testRuleSnapshot, testActivationMode } from './helpers/rules.mjs';

const FIN_INPUT = {
  snapshotId: 'snap-1', decisionVersionId: 'd1', scenarioId: 'base', policyVersion: 1,
  openingCashMinor: 100, cashBufferMinor: 10, budgetFreeMinor: 100, cashEvents: [], proposalBudgetChargeMinor: 0,
};

// ------------------------------------------------------------------------------------------
// A1 — trusted identity & roles
// ------------------------------------------------------------------------------------------
test('A1: identity comes only from the Forge context; missing tenant or actor fails closed', async () => {
  assert.throws(() => extractTrustedIdentity({ cloudId: 'c1' }), (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => extractTrustedIdentity({ accountId: 'a1' }), (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => extractTrustedIdentity(undefined), (e) => e.code === 'UNAUTHORIZED');
  assert.throws(() => extractTrustedIdentity({ cloudId: ' ', accountId: 'a1' }), (e) => e.code === 'UNAUTHORIZED');
  assert.deepEqual(extractTrustedIdentity({ cloudId: 'c1', accountId: 'a1' }), { tenantId: 'c1', actorAccountId: 'a1' });
  // Unexpected fields (as a caller might smuggle in) are ignored
  const id = extractTrustedIdentity({ cloudId: 'c1', accountId: 'a1', tenantId: 'evil', roles: ['ADMIN'] });
  assert.deepEqual(id, { tenantId: 'c1', actorAccountId: 'a1' });
});

test('A1: roles are loaded from persisted grants; no grant = no roles; unreadable grants = UNAVAILABLE', async () => {
  const grants = new RoleGrantService(new InMemoryTenantStore('g'), new InMemoryTenantStore('ge'));
  const ctx = await resolveTenantContext({ cloudId: 'c1', accountId: 'nobody' }, grants);
  assert.deepEqual(ctx.roles, []);

  await assert.rejects(
    resolveTenantContext({ cloudId: 'c1', accountId: 'a1' }, { activeRolesFor: async () => { throw new Error('kvs down'); } }),
    (e) => e.code === 'UNAVAILABLE',
  );
});

test('A1: first ADMIN only via platform-verified site admin, once; grants are ADMIN-only, no self-grant, tenant-isolated', async () => {
  const grants = new RoleGrantService(new InMemoryTenantStore('g'), new InMemoryTenantStore('ge'));
  const notAdmin = { isSiteAdministrator: async () => false };
  const siteAdmin = { isSiteAdministrator: async () => true };

  const denied = await grants.bootstrapTenantAdmin({ tenantId: 'c1', actorAccountId: 'a1' }, notAdmin);
  assert.equal(denied.code, 'FORBIDDEN');
  const boot = await grants.bootstrapTenantAdmin({ tenantId: 'c1', actorAccountId: 'a1' }, siteAdmin);
  assert.equal(boot.ok, true);
  const second = await grants.bootstrapTenantAdmin({ tenantId: 'c1', actorAccountId: 'a2' }, siteAdmin);
  assert.equal(second.code, 'CONFLICT');

  const admin = await resolveTenantContext({ cloudId: 'c1', accountId: 'a1' }, grants);
  assert.deepEqual(admin.roles, ['ADMIN']);

  for (const role of ['APPROVER', 'CHECKER', 'BUSINESS_RULE_OWNER', 'ADMIN']) {
    const self = await grants.grantRole(admin, { targetActorId: 'a1', role });
    assert.equal(self.code, 'FORBIDDEN', `self-grant of ${role}`);
  }
  const unknownRole = await grants.grantRole(admin, { targetActorId: 'a2', role: 'SUPERUSER' });
  assert.equal(unknownRole.code, 'VALIDATION_ERROR');

  const g1 = await grants.grantRole(admin, { targetActorId: 'a2', role: 'CHECKER' }, 'idem-g1');
  assert.equal(g1.ok, true);
  assert.deepEqual(await grants.grantRole(admin, { targetActorId: 'a2', role: 'CHECKER' }, 'idem-g1'), g1);
  assert.equal((await grants.grantRole(admin, { targetActorId: 'a2', role: 'APPROVER' }, 'idem-g1')).code, 'CONFLICT');

  const checkerCtx = await resolveTenantContext({ cloudId: 'c1', accountId: 'a2' }, grants);
  assert.deepEqual(checkerCtx.roles, ['CHECKER']);
  assert.equal((await grants.grantRole(checkerCtx, { targetActorId: 'a3', role: 'APPROVER' })).code, 'FORBIDDEN');

  // Cross-tenant: the same account in another site has nothing
  assert.deepEqual((await resolveTenantContext({ cloudId: 'c2', accountId: 'a2' }, grants)).roles, []);
  assert.deepEqual((await resolveTenantContext({ cloudId: 'c2', accountId: 'a1' }, grants)).roles, []);

  // Revocation takes effect on the next request; ADMIN cannot revoke themselves
  assert.equal((await grants.revokeRole(admin, { targetActorId: 'a1', role: 'ADMIN' }, 1)).code, 'FORBIDDEN');
  assert.equal((await grants.revokeRole(admin, { targetActorId: 'a2', role: 'CHECKER' }, 1)).ok, true);
  assert.deepEqual((await resolveTenantContext({ cloudId: 'c1', accountId: 'a2' }, grants)).roles, []);
});

// ------------------------------------------------------------------------------------------
// A2 — business-rule gates
// ------------------------------------------------------------------------------------------
test('A2: caller-supplied rule maps never enable a rule', () => {
  for (const forged of [{ BL01: true }, { BL01: true, BL06: true }, { has: () => true }, new Map([['BL01', true]]), 'BL01', true]) {
    assert.equal(isRuleApproved(forged, 'BL01'), false);
    const fin = runFinancialSimulation({ ...FIN_INPUT, approvedRules: forged });
    assert.equal(fin.code, 'PENDING_BUSINESS_RULE');
  }
  assert.throws(() => new RuleApprovalSnapshot(Symbol('rule-approval-snapshot-issuer'), [{ ruleId: 'BL01' }], 'x'));
  assert.equal(pendingRuleSnapshot().has('BL01'), false);
});

test('A2: a JSON round-trip of a real snapshot (e.g. via a resolver payload) is not an approval', async () => {
  const { snapshot } = await testRuleSnapshot('t1', ['BL01']);
  assert.equal(isRuleApproved(snapshot, 'BL01'), true);
  const viaJson = JSON.parse(JSON.stringify(snapshot));
  assert.equal(isRuleApproved(viaJson, 'BL01'), false);
  assert.equal(runFinancialSimulation({ ...FIN_INPUT, approvedRules: viaJson }).code, 'PENDING_BUSINESS_RULE');
});

test('A2: registry defaults to PENDING; only BUSINESS_RULE_OWNER decides; dependencies & technical acceptance enforced; revocation cascades', async () => {
  // test implementation catalogue (production uses the code-declared IMPLEMENTED_RULE_VERSIONS)
  const catalogue = { BL01: ['v0.2'], BL02: ['v0.2'], BL04: ['v0.2'] };
  const reg = new BusinessRuleRegistryService(new InMemoryTenantStore('r'), new InMemoryTenantStore('rh'), catalogue, testActivationMode('ENHANCED_THREE_PERSON'));
  const owner = { tenantId: 't1', actorAccountId: 'owner', roles: ['BUSINESS_RULE_OWNER'] };
  const admin = { tenantId: 't1', actorAccountId: 'adm', roles: ['ADMIN', 'MAKER', 'CHECKER', 'APPROVER'] };
  const decide = (auth, ruleId, extra = {}, v = 0) =>
    reg.recordDecision(auth, { ruleId, ruleVersion: 'v0.2', decision: 'APPROVED', evidenceRef: 'EV', ...extra }, v);

  const status = await reg.getStatus(admin);
  assert.ok(status.data.every((r) => r.status === 'PENDING_APPROVAL' && r.effective === false));

  assert.equal((await decide(admin, 'BL01')).code, 'FORBIDDEN');
  assert.equal((await decide(owner, 'BL02')).code, 'CONFLICT'); // BL01 not yet approved
  assert.equal((await decide(owner, 'BL01', { evidenceRef: '' })).ok, false);
  assert.equal((await decide(owner, 'BL09')).code, 'VALIDATION_ERROR');
  assert.equal((await decide(owner, 'BL01')).ok, true);
  assert.equal((await decide(owner, 'BL02')).ok, true);
  // BL04: business approval alone is not effective; a separate TECHNICAL_OWNER must accept (F-11)
  const bl04 = await decide(owner, 'BL04');
  assert.equal(bl04.ok, true);
  assert.equal((await reg.loadSnapshot('t1')).has('BL04'), false);
  assert.equal((await reg.getStatus(admin)).data.find((r) => r.ruleId === 'BL04').technicalAcceptancePending, true);
  const techOwner = { tenantId: 't1', actorAccountId: 'tech', roles: ['TECHNICAL_OWNER'] };
  const accept = (auth, extra = {}, v = 1) => reg.recordTechnicalAcceptance(auth, { ruleId: 'BL04', ruleVersion: 'v0.2', verificationRef: 'LIVE-TEST-RUN-1', ...extra }, v);
  assert.equal((await accept(owner)).code, 'FORBIDDEN'); // business owner lacks TECHNICAL_OWNER
  assert.equal((await accept({ ...owner, roles: ['TECHNICAL_OWNER'] })).code, 'FORBIDDEN'); // same actor as approver
  assert.equal((await accept(techOwner, { ruleVersion: 'v9' })).code, 'STALE_VERSION');
  assert.equal((await accept(techOwner, { verificationRef: ' ' })).code, 'VALIDATION_ERROR');
  assert.equal((await reg.recordTechnicalAcceptance(techOwner, { ruleId: 'BL01', ruleVersion: 'v0.2', verificationRef: 'x' }, 1)).code, 'CONFLICT');
  assert.equal((await accept(techOwner)).ok, true);
  // V0.3.1 (C9): approved + implemented + validated is still not effective without the activation act
  assert.equal((await reg.loadSnapshot('t1')).has('BL04'), false);
  const activator = { tenantId: 't1', actorAccountId: 'activator', roles: ['BUSINESS_RULE_OWNER'] };
  const activate = (ruleId, v) => reg.activate(activator, { ruleId, ruleVersion: 'v0.2', evidenceRef: 'ACT' }, v);
  assert.equal((await activate('BL04', 2)).code, 'CONFLICT'); // dependencies BL01/BL02 not active yet
  assert.equal((await activate('BL01', 1)).ok, true);
  assert.equal((await activate('BL02', 1)).ok, true);
  assert.equal((await activate('BL04', 2)).ok, true);
  assert.equal((await reg.loadSnapshot('t1')).has('BL04'), true);

  // Other tenants are unaffected
  assert.equal((await reg.loadSnapshot('t2')).has('BL01'), false);

  let snap = await reg.loadSnapshot('t1');
  assert.equal(snap.has('BL02'), true);
  assert.equal((await reg.revoke(owner, 'BL01', 'Amendment requested', 'EV-2', 2)).ok, true);
  snap = await reg.loadSnapshot('t1');
  assert.equal(snap.has('BL01'), false);
  assert.equal(snap.has('BL02'), false); // dependency no longer effective
  assert.equal(snap.has('BL04'), false);

  const hist = await reg.getHistory(admin, 'BL01');
  assert.equal(hist.data.length, 3); // approved, activated, revoked
});

// ------------------------------------------------------------------------------------------
// M13 fails closed (BUG-10/11)
// ------------------------------------------------------------------------------------------
test('M13: missing collision analysis or an unsupported active metric cannot clear controls', () => {
  const decision = {
    tenantId: 't1', id: 'C', schemaVersion: 1, recordVersion: 2, createdAt: '2026-12-17T00:00:00.000Z', actorId: 'm', sourceRef: 't',
    decisionId: 'C', typeKey: 'procurement', title: 'C', objective: 'o', ownerId: 'm', departmentId: 'P', snapshotId: 's',
    sku: 'X', supplierId: 'S', quantity: '1', unit: 'EA', unitPriceMinor: 100, currency: 'INR', payments: [], evidenceIds: ['e'], missingFields: [], status: 'SUBMITTED',
  };
  const ctx = { tenantId: 't1', actorAccountId: 'c', roles: ['CHECKER'] };
  const feasible = { combinedFeasible: true, combinedCashGapMinor: 0, combinedBudgetGapMinor: 0 };

  assert.equal(evaluateInternalControls(ctx, { decision, activePolicies: [] }).data.overallCleared, false);
  assert.equal(evaluateInternalControls(ctx, { decision, activePolicies: [], collisionReport: feasible }).data.overallCleared, true);

  const unsupported = { policyId: 'P1', metricKey: 'cash_buffer', severity: 'HARD', status: 'ACTIVE', threshold: '100' };
  const r = evaluateInternalControls(ctx, { decision, activePolicies: [unsupported], collisionReport: feasible });
  assert.equal(r.data.overallCleared, false);
});

// ------------------------------------------------------------------------------------------
// A6 — test endpoints and insecure fallbacks removed from the production entry point
// ------------------------------------------------------------------------------------------
test('A6: production resolver exposes no spike endpoints, no default identity, no payload defaults', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  for (const removed of ['writeStorage', 'readStorage', 'listProjects', 'createTestIssue', 'phase1bTestAtomicity', "'getIdentity'", 'phase1a:test-record']) {
    assert.equal(src.includes(removed), false, `${removed} must not be exposed`);
  }
  for (const forbidden of ['diffluent-default-tenant', "'anonymous'", 'deriveServerAuth', "'DEC-1'", "'snap-1'", 'payload?.roles', 'payload.roles']) {
    assert.equal(src.includes(forbidden), false, `${forbidden} must not appear`);
  }
  assert.ok(src.includes('resolveTenantContext('));

  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  assert.equal(manifest.includes('phase1a:test-record'), false, 'phase1a:test-record must be removed from manifest');
  // Workstream J: write:jira-work is back ONLY for the persisted outbox. No resolver may write to
  // Jira directly: every Jira write goes through ForgeJiraTransport inside JiraOutboxService.
  if (manifest.includes('write:jira-work')) {
    assert.ok(src.includes('new ForgeJiraTransport(jiraAsApp)'), 'Jira writes must go through the outbox transport');
    assert.equal(/requestJira\(route`\/rest\/api\/3\/issue/.test(src), false, 'no direct Jira issue writes from resolvers');
    assert.equal((src.match(/requestJira\(/g) ?? []).length, 2, 'only the admin check and the outbox transport call Jira');
    assert.equal(/method:\s*'POST'/.test(src), false, 'no direct POSTs from the composition root');
  }
  for (const entity of ['diffluent-record', 'diffluent-alloc-epoch', 'diffluent-resource-pool', 'diffluent-reservation-line', 'diffluent-reservation-header', 'diffluent-ledger-event', 'diffluent-reservation-idem']) {
    assert.ok(manifest.includes(entity), `manifest must declare ${entity}`);
  }
});
