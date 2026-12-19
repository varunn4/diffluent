import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { ForgeKvsTenantStore } from '../dist/src/repositories/kvs-repository.js';
import { OrganisationService } from '../dist/src/services/m01-organisation.js';
import { RoleGrantService } from '../dist/src/services/m01-access.js';
import { PolicyService } from '../dist/src/services/m04-policies.js';
import { DiffluentError } from '../dist/src/domain/errors.js';

const adminMaker = { tenantId: 't-demo', actorAccountId: 'user-admin', roles: ['ADMIN', 'MAKER'] };
const checker = { tenantId: 't-demo', actorAccountId: 'user-checker', roles: ['CHECKER'] };
const approver = { tenantId: 't-demo', actorAccountId: 'user-cfo', roles: ['APPROVER'] };
const otherTenant = { tenantId: 't-other', actorAccountId: 'user-other', roles: ['ADMIN', 'CHECKER'] };

test('2A: InMemoryTenantStore enforces tenant isolation and optimistic versioning', async () => {
  const store = new InMemoryTenantStore('test');
  const rec = {
    tenantId: 't-demo',
    id: 'rec-1',
    schemaVersion: 1,
    recordVersion: 1,
    createdAt: new Date().toISOString(),
    actorId: 'u1',
    sourceRef: 'test',
  };
  await store.put('t-demo', rec, 0);
  assert.equal(await store.get('t-other', 'rec-1'), null);
  await assert.rejects(
    () => store.put('t-other', rec, 0),
    (err) => err instanceof DiffluentError && err.code === 'FORBIDDEN',
  );
  await assert.rejects(
    () => store.put('t-demo', { ...rec, recordVersion: 2 }, 99),
    (err) => err instanceof DiffluentError && err.code === 'STALE_VERSION',
  );
});

test('2A: ForgeKvsTenantStore rejects missing tenantId and cross-tenant writes before KVS call', async () => {
  const store = new ForgeKvsTenantStore('test');
  await assert.rejects(
    () => store.get('', 'rec-1'),
    (err) => err instanceof DiffluentError && err.code === 'UNAUTHORIZED',
  );
  await assert.rejects(
    () =>
      store.put('t-other', {
        tenantId: 't-demo',
        id: 'rec-1',
        schemaVersion: 1,
        recordVersion: 1,
        createdAt: new Date().toISOString(),
        actorId: 'u1',
        sourceRef: 'test',
      }, 0),
    (err) => err instanceof DiffluentError && err.code === 'FORBIDDEN',
  );
});

test('2B M01: create, activate (maker != checker), reject duplicate unit, block self-grant APPROVER, deactivate unit', async () => {
  const store = new InMemoryTenantStore('org');
  const svc = new OrganisationService(store);

  // Duplicate unit rejected (T-M01-02)
  const dupRes = await svc.createOrUpdateDraft(adminMaker, {
    id: 'org-1',
    name: 'Demo Mfg',
    industry: 'Manufacturing',
    units: [
      { id: 'PROC', name: 'Procurement', type: 'DEPARTMENT', active: true },
      { id: 'PROC', name: 'Procurement Dup', type: 'DEPARTMENT', active: true },
    ],
  });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.code, 'CONFLICT');

  // Valid create (T-M01-01) with idempotency (T-M01-91)
  const createRes = await svc.createOrUpdateDraft(
    adminMaker,
    {
      id: 'org-1',
      name: 'Demo Mfg',
      industry: 'Manufacturing',
      units: [{ id: 'WH1', name: 'Main Warehouse', type: 'LOCATION', active: true, referenced: true }],
    },
    undefined,
    'idem-org-1',
  );
  assert.equal(createRes.ok, true);
  assert.equal(createRes.data.baseCurrency, 'INR');
  assert.equal(createRes.data.timezone, 'Asia/Kolkata');

  // Same key + different payload is a conflict, never a silent replay (F-07)
  const repeatRes = await svc.createOrUpdateDraft(adminMaker, { id: 'org-1', name: 'Changed', industry: 'Other' }, undefined, 'idem-org-1');
  assert.equal(repeatRes.code, 'CONFLICT');
  assert.equal((await svc.getProfile(checker, 'org-1')).data.name, 'Demo Mfg');

  // Self-activation blocked (BR-M01-01)
  const selfAct = await svc.activateProfile({ ...adminMaker, roles: ['ADMIN', 'CHECKER'] }, 'org-1', 1);
  assert.equal(selfAct.ok, false);
  assert.equal(selfAct.code, 'FORBIDDEN');

  // Independent checker activates
  const actRes = await svc.activateProfile(checker, 'org-1', 1);
  assert.equal(actRes.ok, true);
  assert.equal(actRes.data.status, 'ACTIVE');

  // Cross-tenant read denied / isolated (T-M01-03)
  const crossRead = await svc.getProfile(otherTenant, 'org-1');
  assert.equal(crossRead.ok, false);
  assert.equal(crossRead.code, 'NOT_FOUND');

  // Admin cannot grant self APPROVER or CHECKER (T-M01-04) — grants now live in RoleGrantService (A1)
  const grants = new RoleGrantService(new InMemoryTenantStore('grants'), new InMemoryTenantStore('grant-events'), svc);
  const selfGrantApprover = await grants.grantRole(adminMaker, { targetActorId: 'user-admin', role: 'APPROVER', scopeUnitIds: ['WH1'], orgId: 'org-1' });
  assert.equal(selfGrantApprover.ok, false);
  assert.equal(selfGrantApprover.code, 'FORBIDDEN');

  const selfGrantChecker = await grants.grantRole(adminMaker, { targetActorId: 'user-admin', role: 'CHECKER', scopeUnitIds: ['WH1'], orgId: 'org-1' });
  assert.equal(selfGrantChecker.ok, false);
  assert.equal(selfGrantChecker.code, 'FORBIDDEN');

  // Foreign/unknown scopeUnitIds rejected
  const badScope = await grants.grantRole(adminMaker, { targetActorId: 'user-cfo', role: 'APPROVER', scopeUnitIds: ['FOREIGN-UNIT'], orgId: 'org-1' });
  assert.equal(badScope.ok, false);
  assert.equal(badScope.code, 'VALIDATION_ERROR');

  // Valid scoped grant to another actor is persisted and becomes that actor's server-side role
  const goodGrant = await grants.grantRole(adminMaker, { targetActorId: 'user-cfo', role: 'APPROVER', scopeUnitIds: ['WH1'], orgId: 'org-1' });
  assert.equal(goodGrant.ok, true);
  assert.deepEqual(await grants.activeRolesFor('t-demo', 'user-cfo'), ['APPROVER']);
  assert.deepEqual(await grants.activeRolesFor('t-other', 'user-cfo'), []);

  // Stale expectedVersion rejected
  const staleUpdate = await svc.createOrUpdateDraft(adminMaker, { id: 'org-1', name: 'Stale', industry: 'Mfg' }, 1);
  assert.equal(staleUpdate.ok, false);
  assert.equal(staleUpdate.code, 'STALE_VERSION');

  // Deactivate preserves unit in history (T-M01-05)
  const deactRes = await svc.deactivateUnit(adminMaker, 'org-1', 'WH1', 2);
  assert.equal(deactRes.ok, true);
  assert.equal(deactRes.data.units[0].active, false);
});

test('2B M04: validate metrics, block self-check, protect nonOverridable, rollback creates new version', async () => {
  const store = new InMemoryTenantStore('policy');
  const svc = new PolicyService(store);

  // Unknown metric rejected
  const badMetric = await svc.createDraft(adminMaker, {
    policyId: 'pol-1',
    name: 'Unknown',
    metricKey: 'magic_score',
    operator: '>=',
    threshold: '10',
    unit: 'INR',
    severity: 'HARD',
    validFrom: '2026-12-01',
    evidenceId: 'ev-1',
    scope: 'GLOBAL',
  });
  assert.equal(badMetric.ok, false);
  assert.equal(badMetric.code, 'VALIDATION_ERROR');

  // Unsupported operator and invalid calendar date rejected
  const badOp = await svc.createDraft(adminMaker, {
    policyId: 'pol-bad',
    name: 'Bad Op',
    metricKey: 'cash_buffer',
    operator: '!=',
    threshold: '10',
    unit: 'INR',
    severity: 'HARD',
    validFrom: '2026-12-01',
    evidenceId: 'ev-1',
    scope: 'GLOBAL',
  });
  assert.equal(badOp.ok, false);
  assert.equal(badOp.code, 'VALIDATION_ERROR');

  const badDate = await svc.createDraft(adminMaker, {
    policyId: 'pol-bad',
    name: 'Bad Date',
    metricKey: 'cash_buffer',
    operator: '>=',
    threshold: '10',
    unit: 'INR',
    severity: 'HARD',
    validFrom: '2026-02-31',
    evidenceId: 'ev-1',
    scope: 'GLOBAL',
  });
  assert.equal(badDate.ok, false);
  assert.equal(badDate.code, 'VALIDATION_ERROR');

  // Valid draft v1
  const v1 = await svc.createDraft(adminMaker, {
    policyId: 'pol-1',
    name: 'Min Cash Buffer',
    metricKey: 'cash_buffer',
    operator: '>=',
    threshold: '1500000',
    unit: 'INR_PAISE',
    severity: 'HARD',
    validFrom: '2026-12-01',
    evidenceId: 'ev-sop-1',
    scope: 'GLOBAL',
    nonOverridable: true,
  });
  assert.equal(v1.ok, true);
  assert.equal(v1.version, 1);

  // Self-check blocked (T-M04-03)
  const selfPub = await svc.publishPolicy({ ...adminMaker, roles: ['ADMIN', 'CHECKER'] }, 'pol-1', 1);
  assert.equal(selfPub.ok, false);
  assert.equal(selfPub.code, 'FORBIDDEN');

  // Independent checker publishes v2 (T-M04-01)
  const v2 = await svc.publishPolicy(checker, 'pol-1', 1);
  assert.equal(v2.ok, true);
  assert.equal(v2.version, 2);
  assert.equal(v2.data.status, 'ACTIVE');

  // Non-overridable safeguard cannot be disabled/archived (BR-M04-01)
  const archiveRes = await svc.archivePolicy(approver, 'pol-1', 2);
  assert.equal(archiveRes.ok, false);
  assert.equal(archiveRes.code, 'FORBIDDEN');

  // Stale expectedVersion on createDraft rejected
  const stalePolicy = await svc.createDraft(
    adminMaker,
    {
      policyId: 'pol-1',
      name: 'Min Cash Buffer',
      metricKey: 'cash_buffer',
      operator: '>=',
      threshold: '999',
      unit: 'INR_PAISE',
      severity: 'HARD',
      validFrom: '2026-12-01',
      evidenceId: 'ev-sop-stale',
      scope: 'GLOBAL',
    },
    1,
  );
  assert.equal(stalePolicy.ok, false);
  assert.equal(stalePolicy.code, 'STALE_VERSION');

  // Update threshold in v3, then rollback to v2 -> creates v4 without mutating v2/v3 (T-M04-05)
  const v3 = await svc.createDraft(adminMaker, {
    policyId: 'pol-1',
    name: 'Min Cash Buffer',
    metricKey: 'cash_buffer',
    operator: '>=',
    threshold: '2000000',
    unit: 'INR_PAISE',
    severity: 'HARD',
    validFrom: '2026-12-01',
    evidenceId: 'ev-sop-2',
    scope: 'GLOBAL',
    nonOverridable: true,
  });
  assert.equal(v3.ok, true);
  assert.equal(v3.version, 3);

  const v4 = await svc.rollbackPolicy(approver, 'pol-1', 2);
  assert.equal(v4.ok, true);
  assert.equal(v4.version, 4);
  assert.equal(v4.data.threshold, '1500000');
  assert.equal(v4.data.history.length, 3);
});
