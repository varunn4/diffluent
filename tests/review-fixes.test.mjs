// Regression tests for CHECKPOINT1_SECURITY_REVIEW.md findings F-01 … F-21 (service logic over
// in-memory adapters; Forge-adapter races are in forge-adapters.test.mjs). Each test reproduces
// the review's scenario and asserts the exact outcome code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { OrganisationService } from '../dist/src/services/m01-organisation.js';
import { RoleGrantService } from '../dist/src/services/m01-access.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { buildCommandCentreView } from '../dist/src/services/m27-command-centre.js';
import * as registryModule from '../dist/src/engines/registry.js';
import {
  T, maker, maker2, checker, approver, approver2, ruleOwner, ruleOwner2, viewer,
  buildGovernance, submitDecision, checkDecision, approveDecision, setTestAuthority, moveTo, draftInput,
} from './helpers/governance.mjs';

const noRole = { tenantId: T, actorAccountId: 'u-nobody', roles: [] };

test('F-01: a rejected decision version cannot be re-checked or resubmitted; rework needs a new version', async () => {
  const g = await buildGovernance();
  await setTestAuthority(g, approver);
  const v = await submitDecision(g, 'R1');
  const chk = await checkDecision(g, 'R1', v);
  const rej = await g.approvals.reject(approver, { decisionId: 'R1', decisionVersion: v, reason: 'Supplier risk' }, chk.recordVersion);
  assert.equal(rej.ok, true);
  await moveTo(g, 'R1', v, 'REJECTED', approver);
  await moveTo(g, 'R1', v, 'DRAFT', maker);

  // the review's R1 path: resubmitting the SAME version is refused
  const atDraft = await g.lifecycleStore.get(T, 'R1');
  assert.equal(atDraft.stage, 'DRAFT');
  assert.equal(atDraft.decisionVersion, v, 'REJECTED -> DRAFT keeps the version pinned');
  const sameVersion = await g.lifecycle.transition(maker, { decisionId: 'R1', decisionVersion: v, targetStage: 'SUBMITTED' }, atDraft.recordVersion);
  assert.equal(sameVersion.code, 'CONFLICT');
  // and the rejected approval record cannot be re-checked
  const recheck = await g.approvals.recordCheck({ ...checker, actorAccountId: 'u-checker2' }, { decisionId: 'R1', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(recheck.code, 'CONFLICT');
  const rec = await g.approvals.getRecord(checker, 'R1', v);
  assert.equal(rec.data.status, 'REJECTED');
  assert.equal(rec.data.rejectedByActorId, 'u-cfo');

  // A new M05 version can go through the full review again
  const v2 = await submitDecision(g, 'R1', { lifecycle: false });
  assert.ok(v2 > v);
  const resub = await g.lifecycle.transition(maker, { decisionId: 'R1', decisionVersion: v2, targetStage: 'SUBMITTED' }, atDraft.recordVersion);
  assert.equal(resub.ok, true, JSON.stringify(resub));
  const chk2 = await checkDecision(g, 'R1', v2);
  assert.equal(chk2.status, 'PENDING_APPROVAL');
});

test('F-02: ownership is fixed; another maker cannot edit or submit; ADMIN cannot write decisions', async () => {
  const g = await buildGovernance();
  const author = { tenantId: T, actorAccountId: 'u-author', roles: ['MAKER', 'APPROVER'] };
  const d = await g.decisions.createOrUpdateDraft(author, draftInput('L'), 0);
  assert.equal(d.ok, true);
  // the review's R2 laundering step: a colleague re-saves the draft
  const launder = await g.decisions.createOrUpdateDraft(maker2, draftInput('L', { title: 'mine now' }), 1);
  assert.equal(launder.code, 'FORBIDDEN');
  assert.equal((await g.decStore.get(T, 'L')).ownerId, 'u-author');
  assert.equal((await g.decisions.submitDecision(maker2, 'L', 1)).code, 'FORBIDDEN');
  const admin = { tenantId: T, actorAccountId: 'u-admin', roles: ['ADMIN'] };
  assert.equal((await g.decisions.createOrUpdateDraft(admin, draftInput('ADM'), 0)).code, 'FORBIDDEN');

  // the author cannot approve their own decision
  const sub = await g.decisions.submitDecision(author, 'L', 1);
  assert.equal(sub.ok, true);
  await moveTo(g, 'L', sub.data.recordVersion, 'SUBMITTED', author);
  const chk = await checkDecision(g, 'L', sub.data.recordVersion, undefined, { by: author });
  assert.deepEqual(chk.makerActorIds, ['u-author']);
  await setTestAuthority(g, author);
  assert.equal((await g.approvals.approve(author, { decisionId: 'L', decisionVersion: sub.data.recordVersion }, chk.recordVersion)).code, 'FORBIDDEN');

  // editing a SUBMITTED version produces a new DRAFT version with contributors preserved
  const edit = await g.decisions.createOrUpdateDraft(author, draftInput('L', { title: 'v3' }), sub.data.recordVersion);
  assert.equal(edit.ok, true);
  assert.equal(edit.data.status, 'DRAFT');
  assert.equal(edit.data.ownerId, 'u-author');
  assert.ok(edit.data.contributorIds.includes('u-author'));
});

test('F-04: approval and reservation cannot run outside the lifecycle (cancelled decision)', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 1000 });
  await setTestAuthority(g, approver);
  const v = await submitDecision(g, 'Z');
  const chk = await checkDecision(g, 'Z', v);
  await moveTo(g, 'Z', v, 'CANCELLED', maker);
  const app = await g.approvals.approve(approver, { decisionId: 'Z', decisionVersion: v }, chk.recordVersion);
  assert.equal(app.code, 'CONFLICT');
  const res = await g.reservations.reserveResources(approver, { decisionId: 'Z', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res.code, 'FORBIDDEN'); // no approval awaiting reservation
  assert.equal((await g.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 1000);

  // approved, then cancelled before reservation: reservation still refused by the lifecycle gate
  const v2 = await submitDecision(g, 'Z2');
  await approveDecision(g, 'Z2', v2);
  await moveTo(g, 'Z2', v2, 'CANCELLED', maker);
  const res2 = await g.reservations.reserveResources(approver, { decisionId: 'Z2', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res2.code, 'CONFLICT');
  assert.equal((await g.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 1000);
});

test('F-05: unrelated actors cannot drive a decision or its ledger; bound amounts block cancellation', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 1000 });
  const v = await submitDecision(g, 'X');
  await approveDecision(g, 'X', v);
  const hold = await g.reservations.reserveResources(approver, { decisionId: 'X', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(hold.ok, true);
  await moveTo(g, 'X', v, 'RESERVED', approver);
  const lc = await g.lifecycleStore.get(T, 'X');

  // the review's R4: an unrelated MAKER moves X to EXECUTING
  const unrelated = await g.lifecycle.transition(maker2, { decisionId: 'X', decisionVersion: v, targetStage: 'EXECUTING' }, lc.recordVersion);
  assert.equal(unrelated.code, 'FORBIDDEN');
  const otherApprover = await g.lifecycle.transition(approver2, { decisionId: 'X', decisionVersion: v, targetStage: 'EXECUTING' }, lc.recordVersion);
  assert.equal(otherApprover.code, 'FORBIDDEN');
  await moveTo(g, 'X', v, 'EXECUTING', maker);

  const id = hold.data[0].reservationId;
  assert.equal((await g.reservations.bindToObligation(maker2, id, 500, 'PO-FAKE', 1)).code, 'FORBIDDEN');
  assert.equal((await g.reservations.cancelUnbound(maker2, id, 1, 'not mine')).code, 'FORBIDDEN');
  assert.equal((await g.reservations.bindToObligation(maker, id, 500, 'PO-1', 1)).ok, true);
  assert.equal((await g.reservations.cancelUnbound(maker, id, 2, 'release rest')).ok, true);

  const cur = await g.lifecycleStore.get(T, 'X');
  const cancel = await g.lifecycle.transition(maker, { decisionId: 'X', decisionVersion: v, targetStage: 'CANCELLED' }, cur.recordVersion);
  assert.equal(cancel.code, 'CONFLICT'); // 500 bound to PO-1 remains
});

test('F-06: the approved amount caps the total per resource class, not each key', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  for (const k of ['CASH:BANK1', 'CASH:BANK2', 'BUDGET:B1']) await g.reservationStore.provisionPool({ tenantId: T, resourceKey: k, version: 1, freeMinor: 5000 });
  const v = await submitDecision(g, 'S6'); // approved amount 1000
  await approveDecision(g, 'S6', v);
  const split = await g.reservations.reserveResources(approver, {
    decisionId: 'S6', decisionVersion: v,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }, { resourceKey: 'CASH:BANK2', amountMinor: 1000 }],
  });
  assert.equal(split.code, 'VALIDATION_ERROR');
  const ok = await g.reservations.reserveResources(approver, {
    decisionId: 'S6', decisionVersion: v,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 600 }, { resourceKey: 'CASH:BANK2', amountMinor: 400 }, { resourceKey: 'BUDGET:B1', amountMinor: 1000 }],
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test('F-07: an idempotency key reused by another actor or operation never returns someone else\'s result', async () => {
  const store = new InMemoryTenantStore('decisions');
  const svc = new DecisionIntakeService(store, new InMemoryTenantStore('decision-versions'));
  const a = await svc.createOrUpdateDraft(maker, draftInput('SECRET', { title: 'Confidential acquisition' }), 0, 'k-1');
  assert.equal(a.ok, true);
  // the review's R3: B reuses A's key — B's own request is processed; A's record is not returned
  const b = await svc.createOrUpdateDraft(maker2, draftInput('MINE'), 0, 'k-1');
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.data.decisionId, 'MINE');
  assert.equal(JSON.stringify(b).includes('Confidential'), false);
  assert.equal((await store.get(T, 'MINE')).ownerId, 'u-maker2');
  // same actor, same key, different payload -> CONFLICT; identical replay -> same result
  assert.equal((await svc.createOrUpdateDraft(maker, draftInput('OTHER'), 0, 'k-1')).code, 'CONFLICT');
  assert.deepEqual(await svc.createOrUpdateDraft(maker, draftInput('SECRET', { title: 'Confidential acquisition' }), 0, 'k-1'), a);

  const orgs = new OrganisationService(new InMemoryTenantStore('org'));
  const admin = { tenantId: T, actorAccountId: 'u-admin', roles: ['ADMIN', 'CHECKER'] };
  assert.equal((await orgs.createOrUpdateDraft(admin, { id: 'o', name: 'O', industry: 'I' }, 0, 'k-2')).ok, true);
  const act = await orgs.activateProfile({ ...checker }, 'o', 1, 'k-2');
  assert.equal(act.ok, true, 'different actor, different operation: the key does not collide');
  // same actor, other operation, same key: scoped separately, so it neither replays nor conflicts
  const reDraft = await orgs.createOrUpdateDraft(admin, { id: 'o', name: 'O', industry: 'I' }, 0, 'k-2');
  assert.equal(reDraft.ok, true);
  assert.equal(reDraft.data.recordVersion, 1, 'identical replay of the original upsert');
});

test('F-10: only ADMIN edits the org; activation is checked against the draft author; units are validated', async () => {
  const orgs = new OrganisationService(new InMemoryTenantStore('org'));
  const adminA = { tenantId: T, actorAccountId: 'u-adminA', roles: ['ADMIN'] };
  const adminB = { tenantId: T, actorAccountId: 'u-adminB', roles: ['ADMIN', 'CHECKER'] };
  assert.equal((await orgs.createOrUpdateDraft(maker, { id: 'o', name: 'Hijack', industry: 'x' }, 0)).code, 'FORBIDDEN');
  assert.equal((await orgs.createOrUpdateDraft(adminA, { id: 'o', name: 'O', industry: 'I', units: [{ id: 'U/1', name: 'n', type: 'DEPARTMENT' }] }, 0)).code, 'VALIDATION_ERROR');
  assert.equal((await orgs.createOrUpdateDraft(adminA, { id: 'o', name: 'O', industry: 'I', units: [{ id: 'U1', name: 'n', type: 'GALAXY' }] }, 0)).code, 'VALIDATION_ERROR');
  assert.equal((await orgs.createOrUpdateDraft(adminA, { id: 'o', name: 'O', industry: 'I', units: [{ id: 'U1', name: 'Unit', type: 'DEPARTMENT', extra: 'x' }] }, 0)).ok, true);
  assert.equal((await orgs.activateProfile(checker, 'o', 1)).ok, true);
  assert.deepEqual(await orgs.unitIdsFor(T, 'o'), ['U1']);

  // B edits the active profile: activation by B (the draft author) is refused even with CHECKER
  const edit = await orgs.createOrUpdateDraft(adminB, { id: 'o', name: 'O2', industry: 'I', units: [{ id: 'U9', name: 'Injected', type: 'DEPARTMENT' }] }, 2);
  assert.equal(edit.ok, true);
  assert.equal((await orgs.activateProfile(adminB, 'o', 3)).code, 'FORBIDDEN');
  // until re-activation, scoped grants still validate against the ACTIVE units
  assert.deepEqual(await orgs.unitIdsFor(T, 'o'), ['U1']);
  assert.equal(edit.data.activeSnapshot.name, 'O');
});

test('F-11: governance roles and authority limits need a second, different actor; technical acceptance gates BL04', async () => {
  const grants = new RoleGrantService(new InMemoryTenantStore('grants'), new InMemoryTenantStore('grant-events'));
  await grants.bootstrapTenantAdmin({ tenantId: T, actorAccountId: 'adm1' }, { isSiteAdministrator: async () => true });
  const adm1 = { tenantId: T, actorAccountId: 'adm1', roles: ['ADMIN'] };
  const adm2 = { tenantId: T, actorAccountId: 'adm2', roles: ['ADMIN'] };
  assert.equal((await grants.grantRole(adm1, { targetActorId: 'adm2', role: 'ADMIN' })).ok, true);
  const req = await grants.grantRole(adm1, { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER' });
  assert.equal(req.data.status, 'PENDING_CONFIRMATION');
  assert.deepEqual(await grants.activeRolesFor(T, 'owner'), []);
  assert.equal((await grants.confirmGrant(adm1, { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER' }, 1)).code, 'FORBIDDEN');
  assert.equal((await grants.confirmGrant({ ...adm2, actorAccountId: 'owner' }, { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER' }, 1)).code, 'FORBIDDEN');
  assert.equal((await grants.confirmGrant(adm2, { targetActorId: 'owner', role: 'BUSINESS_RULE_OWNER' }, 1)).ok, true);
  assert.deepEqual(await grants.activeRolesFor(T, 'owner'), ['BUSINESS_RULE_OWNER']);

  const g = await buildGovernance();
  const proposed = await g.authority.setAuthority(ruleOwner, { approverActorId: 'u-cfo', limitMinor: '5000', currency: 'INR', evidenceRef: 'TEST', scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-01-01T00:00:00.000Z', reason: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT' }, 0);
  assert.equal(proposed.data.status, 'PROPOSED');
  assert.equal((await g.authority.confirmAuthority(ruleOwner, 'u-cfo', 1)).code, 'FORBIDDEN');
  const v = await submitDecision(g, 'A11');
  const chk = await checkDecision(g, 'A11', v);
  assert.equal((await g.approvals.approve(approver, { decisionId: 'A11', decisionVersion: v }, chk.recordVersion)).code, 'PENDING_BUSINESS_RULE');
  assert.equal((await g.authority.confirmAuthority(ruleOwner2, 'u-cfo', 1)).ok, true);
  assert.equal((await g.approvals.approve(approver, { decisionId: 'A11', decisionVersion: v }, chk.recordVersion)).ok, true);
});

test('F-12: reads require a Diffluent role; authorisation failures are not masked', async () => {
  const g = await buildGovernance();
  await submitDecision(g, 'P');
  assert.equal((await g.decisions.getDecision(noRole, 'P')).code, 'FORBIDDEN');
  assert.equal((await g.decisions.getDecision(viewer, 'P')).ok, true);
  assert.equal((await g.lifecycle.getState(noRole, 'P')).code, 'FORBIDDEN');
  assert.equal((await g.approvals.getRecord(noRole, 'P', 2)).code, 'FORBIDDEN');
  const orgs = new OrganisationService(new InMemoryTenantStore('org'));
  assert.equal((await orgs.getProfile(noRole, 'o')).code, 'FORBIDDEN');
  const twin = new BusinessTwinService(new InMemoryTenantStore('snap'), new IngestionService(new InMemoryTenantStore('b'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history')));
  assert.equal((await twin.getSnapshot(noRole, 'snap-1')).code, 'FORBIDDEN');
  assert.equal(buildCommandCentreView(noRole, { snapshot: null, decision: null, lifecycleStage: 'NONE' }).code, 'FORBIDDEN');
});

test('F-18: the rule-snapshot issuing token is not exported and cannot be claimed twice', () => {
  assert.equal('_registryIssueToken' in registryModule, false);
  assert.throws(() => registryModule._claimRegistryIssueToken(), /already been claimed/);
});

test('F-19: no vacuous independence pass is persisted; a higher-approver requirement is met only by sufficient authority (V0.3 Q7 routing)', async () => {
  const g = await buildGovernance();
  g.policies.push({ policyId: 'DL', metricKey: 'delegated_limit', severity: 'SOFT', status: 'ACTIVE', threshold: '500', recordVersion: 1 });
  const v = await submitDecision(g, 'H'); // cost 1000 > 500
  const chk = await checkDecision(g, 'H', v);
  const ctl = await g.controls.getEvaluation(T, 'H', v);
  assert.equal(ctl.report.outcomes.some((o) => o.policyId === 'CTRL-INDEPENDENCE'), false);
  assert.equal(ctl.report.requiresHigherApprover, true);
  // No authority recorded at all: still pending the business (nothing is assumed).
  assert.equal((await g.approvals.approve(approver, { decisionId: 'H', decisionVersion: v }, chk.recordVersion)).code, 'PENDING_BUSINESS_RULE');
  // TEST FIXTURE limits: an ordinary approver (800) cannot satisfy it; the decision escalates.
  await setTestAuthority(g, approver, '800');
  await setTestAuthority(g, approver2, '1000'); // Q7: limits are inclusive
  const ordinary = await g.approvals.approve(approver, { decisionId: 'H', decisionVersion: v }, chk.recordVersion);
  assert.equal(ordinary.code, 'FORBIDDEN');
  assert.match(ordinary.issues[0].message, /exceeds approver authority 800.*Next eligible approver: u-cfo2/);
  const higher = await g.approvals.approve(approver2, { decisionId: 'H', decisionVersion: v }, chk.recordVersion);
  assert.equal(higher.ok, true, JSON.stringify(higher));
  assert.equal(higher.data.higherApproverRequired, true);
  assert.equal(higher.data.authorityBasis.kind, 'DIRECT');
});

test('F-20: an approval window cannot be effectively permanent', async () => {
  const g = await buildGovernance();
  const v = await submitDecision(g, 'W');
  await moveTo(g, 'W', v, 'EVALUATING', maker);
  g.collisionReports.set(`W:v${v}`, { combinedFeasible: true, combinedCashGapMinor: 0, combinedBudgetGapMinor: 0 });
  await g.controls.evaluateAndRecord(checker, 'W', v);
  await moveTo(g, 'W', v, 'REVIEW', checker);
  const forever = await g.approvals.recordCheck(checker, { decisionId: 'W', decisionVersion: v, expiresAt: '9999-12-31T00:00:00.000Z' });
  assert.equal(forever.code, 'VALIDATION_ERROR');
});

test('F-21: DRAFT -> CANCELLED with a bogus version cannot skip the held-funds check', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 1000 });
  const v = await submitDecision(g, 'Q');
  const app = await approveDecision(g, 'Q', v);
  assert.equal((await g.reservations.reserveResources(approver, { decisionId: 'Q', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] })).ok, true);
  assert.equal((await g.approvals.reject(approver, { decisionId: 'Q', decisionVersion: v, reason: 'late risk' }, app.recordVersion)).ok, true);
  await moveTo(g, 'Q', v, 'REJECTED', approver);
  await moveTo(g, 'Q', v, 'DRAFT', maker);
  const cur = await g.lifecycleStore.get(T, 'Q');
  const bogus = await g.lifecycle.transition(maker, { decisionId: 'Q', decisionVersion: 999, targetStage: 'CANCELLED' }, cur.recordVersion);
  assert.equal(bogus.code, 'STALE_VERSION');
  const pinned = await g.lifecycle.transition(maker, { decisionId: 'Q', decisionVersion: v, targetStage: 'CANCELLED' }, cur.recordVersion);
  assert.equal(pinned.code, 'CONFLICT'); // the 1000 hold must be released first
});
