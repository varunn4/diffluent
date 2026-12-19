// Resolver-level authorisation tests: calls the real composition root (dist/src/index.js) the way
// Forge does — `handler({ call: { functionKey, payload }, context }, { principal })` — over the
// conditional fake KVS. Identity comes only from the invocation context and persisted grants.
// The Jira permission call used by bootstrap is stubbed; nothing here touches a live site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import './helpers/fakekvs.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const forgeApi = require('@forge/api');
const jira = { isAdmin: true };
forgeApi.default.asUser = () => ({
  requestJira: async () => ({ ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: jira.isAdmin } } }) }),
});

const { handler } = await import('../dist/src/index.js');

function call(functionKey, { cloudId, installContext, accountId, payload } = {}) {
  // As in Forge: cloudId arrives on the call context; installContext and the principal come from
  // the backend runtime payload (@forge/resolver overwrites them on the context).
  return handler({ call: { functionKey, payload }, context: { cloudId } }, { installContext, ...(accountId ? { principal: { accountId } } : {}) });
}
const as = (cloudId, accountId) => (fn, payload) => call(fn, { cloudId, accountId, payload });

async function bootstrap(cloudId, adminId) {
  jira.isAdmin = true;
  const r = await as(cloudId, adminId)('bootstrapTenantAdmin');
  assert.equal(r.ok, true, JSON.stringify(r));
}

const draft = (decisionId) => ({
  decisionId, typeKey: 'procurement', title: 'T', objective: 'O', departmentId: 'PROC', snapshotId: 'snap-1',
  sku: 'RM-001', supplierId: 'SUP-A', quantity: '1', unit: 'EA', unitPriceMinor: 1000, currency: 'INR',
});

test('Resolver: identity and roles come from the platform context, never from the payload', async () => {
  const u = as('cloud-a', 'u-nobody');
  const who = await u('whoAmI', { actorAccountId: 'u-admin', roles: ['ADMIN'], tenantId: 'cloud-b' });
  assert.deepEqual(who.data, { actorAccountId: 'u-nobody', roles: [] });
  const forged = await u('saveDecisionDraft', { ...draft('D1'), roles: ['MAKER'], actorAccountId: 'u-maker', tenantId: 'cloud-a' });
  assert.equal(forged.code, 'FORBIDDEN');
  const anon = await call('whoAmI', { cloudId: 'cloud-a', payload: { actorAccountId: 'u-x' } });
  assert.equal(anon.code, 'UNAUTHORIZED');
  const noTenant = await call('whoAmI', { accountId: 'u-x' });
  assert.equal(noTenant.code, 'UNAUTHORIZED');
});

test('Resolver: bootstrap needs the Jira ADMINISTER permission and succeeds once per tenant', async () => {
  jira.isAdmin = false;
  assert.equal((await as('cloud-b', 'u-1')('bootstrapTenantAdmin')).code, 'FORBIDDEN');
  await bootstrap('cloud-b', 'u-1');
  assert.equal((await as('cloud-b', 'u-2')('bootstrapTenantAdmin')).code, 'CONFLICT');
  assert.deepEqual((await as('cloud-b', 'u-1')('whoAmI')).data.roles, ['ADMIN']);
  assert.deepEqual((await as('cloud-b', 'u-2')('whoAmI')).data.roles, []);
  // a tenant identified only by its installContext ARI works the same way
  jira.isAdmin = true;
  const ari = await call('bootstrapTenantAdmin', { installContext: 'ari:cloud:jira::site/xyz-1', accountId: 'u-ari' });
  assert.equal(ari.ok, true, JSON.stringify(ari));
  // ...and it is the SAME tenant as the site's cloudId: one site never splits into two tenant keys.
  assert.deepEqual((await as('xyz-1', 'u-ari')('whoAmI')).data.roles, ['ADMIN']);
  assert.equal((await as('xyz-1', 'u-other')('bootstrapTenantAdmin')).code, 'CONFLICT');
});

test('Resolver: grants drive access; zero-role reads are refused, not masked (F-12)', async () => {
  await bootstrap('cloud-c', 'adm');
  const adm = as('cloud-c', 'adm');
  assert.equal((await adm('saveDecisionDraft', draft('D1'))).code, 'FORBIDDEN'); // ADMIN carries no MAKER authority
  assert.equal((await adm('grantRole', { targetActorId: 'mk', role: 'MAKER' })).ok, true);
  assert.equal((await adm('grantRole', { targetActorId: 'vw', role: 'VIEWER' })).ok, true);
  const saved = await as('cloud-c', 'mk')('saveDecisionDraft', { ...draft('D1'), expectedVersion: 0 });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.data.ownerId, 'mk');

  assert.equal((await as('cloud-c', 'nobody')('getCommandCentre', { decisionId: 'D1' })).code, 'FORBIDDEN');
  assert.equal((await as('cloud-c', 'nobody')('getOrgProfile', { orgId: 'o' })).code, 'FORBIDDEN');
  const view = await as('cloud-c', 'vw')('getCommandCentre', { decisionId: 'D1' });
  assert.equal(view.ok, true, JSON.stringify(view));
  // other tenants see nothing
  assert.equal((await as('cloud-other', 'mk')('saveDecisionDraft', draft('D1'))).code, 'FORBIDDEN');
});

test('Resolver: governance roles need a second ADMIN (F-11)', async () => {
  await bootstrap('cloud-d', 'adm1');
  const adm1 = as('cloud-d', 'adm1');
  assert.equal((await adm1('grantRole', { targetActorId: 'adm2', role: 'ADMIN' })).ok, true);
  const req = await adm1('grantRole', { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER' });
  assert.equal(req.data.status, 'PENDING_CONFIRMATION');
  assert.deepEqual((await as('cloud-d', 'owner')('whoAmI')).data.roles, []);
  assert.equal((await adm1('confirmRoleGrant', { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER', expectedVersion: 1 })).code, 'FORBIDDEN');
  assert.equal((await as('cloud-d', 'adm2')('confirmRoleGrant', { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER', expectedVersion: 1 })).ok, true);
  assert.deepEqual((await as('cloud-d', 'owner')('whoAmI')).data.roles, ['BUSINESS_RULE_OWNER']);
  // business approval of BL04 is recorded, but it is not effective without technical acceptance
  const owner = as('cloud-d', 'owner');
  for (const ruleId of ['BL01', 'BL02', 'BL04']) {
    const r = await owner('recordBusinessRuleDecision', { ruleId, ruleVersion: 'TEST-ONLY', decision: 'APPROVED', evidenceRef: 'TEST-ONLY', expectedVersion: 0 });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const bl04 = (await owner('getBusinessRuleStatus')).data.find((r) => r.ruleId === 'BL04');
  assert.equal(bl04.effective, false);
  assert.equal(bl04.technicalAcceptancePending, true);
  // a caller-supplied technical reference on the business decision is not accepted any more
  assert.equal((await owner('recordTechnicalAcceptance', { ruleId: 'BL04', ruleVersion: 'TEST-ONLY', verificationRef: 'x', expectedVersion: 1 })).code, 'FORBIDDEN');
});

test('Resolver: spike and test endpoints are not defined', async () => {
  for (const fn of ['writeStorage', 'readStorage', 'listProjects', 'createTestIssue', 'phase1bTestAtomicity', 'getIdentity']) {
    await assert.rejects(() => as('cloud-e', 'u')(fn), /no definition/);
  }
});
