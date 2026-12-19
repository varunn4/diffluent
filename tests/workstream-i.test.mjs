// Workstream I — approval tiers, scopes, delegation, escalation, authority revalidation (V0.3 Q7),
// counterparty exposure control (Swetha 2026-12-18, J) and reservation dates/validity (M16).
// Authority limits, delegations and settings below are TEST FIXTURES recorded through the real
// services by test identities; none is a business approval. Expected figures are worked by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  T, maker, checker, approver, approver2, ruleOwner, ruleOwner2, viewer,
  buildGovernance, submitDecision, checkDecision, approveDecision, setTestAuthority, moveTo,
} from './helpers/governance.mjs';
import { buildSystem, setTestParameter } from './helpers/system.mjs';
import { assessCounterpartyExposure } from '../dist/src/engines/controls/m13-counterparty-exposure.js';
import { ControlsService } from '../dist/src/services/m13-controls.js';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { StorePortfolioReader } from '../dist/src/analysis/analysis-pipeline.js';
import {
  SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH, SYNTHETIC_CSV_D02_RECEIVABLES, SYNTHETIC_CSV_D03_PAYABLES_WITH_PO, SYNTHETIC_CSV_D04_STOCK,
  SYNTHETIC_CSV_D05_OPEN_PO, SYNTHETIC_CSV_D06_SALES_DEMAND, SYNTHETIC_CSV_D07_BUDGET, SYNTHETIC_D05_SOURCE_ID,
} from '../dist/fixtures/day1-inr-paise.js';

const deputy = { tenantId: T, actorAccountId: 'u-deputy', roles: ['APPROVER'] };
const cfo3 = { tenantId: T, actorAccountId: 'u-cfo3', roles: ['APPROVER'] };
const asParams = (g) => ({ parameterService: g.parameters });

// ---------------------------------------------------------------------------------------------
// Authority matrix (Q7)
// ---------------------------------------------------------------------------------------------
test('I: an authority needs a scope, an effective date and a reason; every change is audited with a snapshot', async () => {
  const g = await buildGovernance();
  const base = {
    approverActorId: 'u-cfo', limitMinor: '5000', currency: 'INR', evidenceRef: 'TEST-FIXTURE-NOT-A-BUSINESS-LIMIT', reason: 'TEST-FIXTURE',
    scope: { kind: 'ORGANISATION' }, effectiveFrom: '2026-12-01T00:00:00.000Z',
  };
  for (const bad of [
    { scope: undefined }, { scope: { kind: 'SCOPED' } }, { scope: { kind: 'SCOPED', departmentIds: [] } }, { effectiveFrom: 'yesterday' },
    { reason: ' ' }, { effectiveTo: '2026-11-01T00:00:00.000Z' }, { monthlyCumulativeLimitMinor: '4999' }, { limitMinor: '12.5' },
  ]) {
    assert.equal((await g.authority.setAuthority(ruleOwner, { ...base, ...bad }, 0)).code, 'VALIDATION_ERROR', JSON.stringify(bad));
  }
  assert.equal((await g.authority.setAuthority({ ...ruleOwner, actorAccountId: 'u-cfo' }, base, 0)).code, 'FORBIDDEN');
  const p = await g.authority.setAuthority(ruleOwner, { ...base, tier: 'TEST-TIER' }, 0);
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal((await g.authority.confirmAuthority(ruleOwner2, 'u-cfo', 1)).ok, true);
  const rev = await g.authority.setAuthority(ruleOwner, { approverActorId: 'u-cfo', status: 'REVOKED', evidenceRef: 'TEST-FIXTURE', reason: 'TEST-FIXTURE: role ended' }, 2);
  assert.equal(rev.data.status, 'REVOKED');
  assert.equal(rev.data.limitMinor, '5000', 'revocation keeps the record it revokes');
  const hist = await g.authority.getAuthorityHistory(checker, 'u-cfo');
  assert.deepEqual(hist.data.map((e) => [e.action, e.byActorId, e.subjectVersion]), [
    ['PROPOSED', 'u-rule-owner', 1], ['CONFIRMED', 'u-rule-owner2', 2], ['REVOKED', 'u-rule-owner', 3],
  ]);
  assert.equal(hist.data[0].snapshot.effectiveFrom, '2026-12-01T00:00:00.000Z');
  assert.equal(hist.data[0].snapshot.tier, 'TEST-TIER');
  assert.equal((await g.authority.getAuthorityHistory(viewer, 'u-cfo')).code, 'FORBIDDEN');
});

test('I: scope (department, decision type) and effective dates decide whether an authority can approve', async () => {
  const g = await buildGovernance();
  const v = await submitDecision(g, 'S'); // PROC / procurement, 1000
  const chk = await checkDecision(g, 'S', v);
  const tryApprove = () => g.approvals.approve(approver, { decisionId: 'S', decisionVersion: v }, chk.recordVersion);

  await setTestAuthority(g, approver, '5000', { scope: { kind: 'SCOPED', departmentIds: ['FIN'] } });
  let r = await tryApprove();
  assert.equal(r.code, 'FORBIDDEN');
  assert.match(r.issues[0].message, /S fall outside the approver's authority scope \(departments FIN\)/);
  await setTestAuthority(g, approver, '5000', { scope: { kind: 'SCOPED', departmentIds: ['PROC'], decisionTypeKeys: ['capex'] } });
  assert.equal((await tryApprove()).code, 'FORBIDDEN');
  await setTestAuthority(g, approver, '5000', { effectiveFrom: '2027-01-01T00:00:00.000Z' });
  r = await tryApprove();
  assert.equal(r.code, 'PENDING_BUSINESS_RULE');
  assert.match(r.issues[0].message, /not in effect/);
  await setTestAuthority(g, approver, '5000', { effectiveTo: '2026-12-01T00:00:00.000Z' });
  assert.equal((await tryApprove()).code, 'PENDING_BUSINESS_RULE');
  await setTestAuthority(g, approver, '5000', { scope: { kind: 'SCOPED', departmentIds: ['PROC'], decisionTypeKeys: ['procurement'] } });
  r = await tryApprove();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.data.authorityBasis.scope, { kind: 'SCOPED', departmentIds: ['PROC'], decisionTypeKeys: ['procurement'] });
  assert.deepEqual(r.data.aggregatedSubjects, [{ decisionId: 'S', departmentId: 'PROC', typeKey: 'procurement' }]);
  assert.equal(r.data.approvedAt, '2026-12-17T00:00:00.000Z');
});

// ---------------------------------------------------------------------------------------------
// Delegation (Q7: recorded, time-bound, within scope; independent confirmation; no re-delegation)
// ---------------------------------------------------------------------------------------------
test('I: delegation is time-bound, within the delegator\'s limit and scope, confirmed independently and revocable at once', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 100000 });
  await setTestAuthority(g, approver, '5000', { effectiveTo: '2027-06-30T00:00:00.000Z', scope: { kind: 'SCOPED', departmentIds: ['PROC'] } });
  const dl = (extra = {}) => ({
    delegatorActorId: 'u-cfo', delegateActorId: 'u-deputy', limitMinor: '2000', scope: { kind: 'SCOPED', departmentIds: ['PROC'] },
    validFrom: '2026-12-17T00:00:00.000Z', validTo: '2026-12-31T00:00:00.000Z', reason: 'TEST-FIXTURE: leave cover', evidenceRef: 'TEST-FIXTURE', ...extra,
  });
  assert.equal((await g.authority.proposeDelegation(approver, dl({ limitMinor: '6000' }))).code, 'FORBIDDEN');
  assert.equal((await g.authority.proposeDelegation(approver, dl({ scope: { kind: 'ORGANISATION' } }))).code, 'FORBIDDEN');
  assert.equal((await g.authority.proposeDelegation(approver, dl({ validTo: '2027-07-31T00:00:00.000Z' }))).code, 'FORBIDDEN', 'outlasts the authority');
  assert.equal((await g.authority.proposeDelegation(approver, dl({ validTo: '2026-12-10T00:00:00.000Z' }))).code, 'VALIDATION_ERROR');
  assert.equal((await g.authority.proposeDelegation(approver, dl({ validTo: '2028-01-01T00:00:00.000Z' }))).code, 'VALIDATION_ERROR', 'technical window');
  assert.equal((await g.authority.proposeDelegation(deputy, dl())).code, 'FORBIDDEN', 'only the delegator or a rule owner proposes');
  assert.equal((await g.authority.proposeDelegation(approver, dl({ delegateActorId: 'u-cfo' }))).code, 'VALIDATION_ERROR');

  const p = await g.authority.proposeDelegation(approver, dl());
  assert.equal(p.ok, true, JSON.stringify(p));
  const id = p.data.delegationId;

  // A proposed delegation confers nothing.
  const v1 = await submitDecision(g, 'D1');
  const c1 = await checkDecision(g, 'D1', v1);
  assert.equal((await g.approvals.approve(deputy, { decisionId: 'D1', decisionVersion: v1 }, c1.recordVersion)).code, 'PENDING_BUSINESS_RULE');

  // Confirmation: a rule owner independent of the proposer, delegator and delegate.
  for (const who of ['u-cfo', 'u-deputy']) {
    assert.equal((await g.authority.confirmDelegation({ tenantId: T, actorAccountId: who, roles: ['BUSINESS_RULE_OWNER'] }, id, 1)).code, 'FORBIDDEN');
  }
  const conf = await g.authority.confirmDelegation(ruleOwner, id, 1);
  assert.equal(conf.data.status, 'ACTIVE');

  const a1 = await g.approvals.approve(deputy, { decisionId: 'D1', decisionVersion: v1 }, c1.recordVersion);
  assert.equal(a1.ok, true, JSON.stringify(a1));
  assert.deepEqual(
    { kind: a1.data.authorityBasis.kind, holder: a1.data.authorityBasis.holderActorId, id: a1.data.authorityBasis.delegationId, limit: a1.data.authorityBasis.limitMinor },
    { kind: 'DELEGATED', holder: 'u-cfo', id, limit: '2000' },
  );
  await moveTo(g, 'D1', v1, 'APPROVED_PENDING_RESERVE', deputy);

  // Above the delegated limit (3000 > 2000) the delegate cannot approve.
  const v2 = await submitDecision(g, 'D2', { unitPriceMinor: 3000 });
  const c2 = await checkDecision(g, 'D2', v2);
  const over = await g.approvals.approve(deputy, { decisionId: 'D2', decisionVersion: v2 }, c2.recordVersion);
  assert.equal(over.code, 'FORBIDDEN');
  assert.match(over.issues[0].message, /exceeds approver authority 2000 \(delegated by u-cfo\)/);

  // A delegation cannot be used to approve a decision the delegator made.
  const cfoMaker = { tenantId: T, actorAccountId: 'u-cfo', roles: ['MAKER'] };
  const v3 = await submitDecision(g, 'D3', { by: cfoMaker });
  const c3 = await checkDecision(g, 'D3', v3, undefined, { by: cfoMaker });
  const own = await g.approvals.approve(deputy, { decisionId: 'D3', decisionVersion: v3 }, c3.recordVersion);
  assert.equal(own.code, 'FORBIDDEN');
  assert.match(own.issues[0].message, /belongs to a maker or the checker/);

  // No re-delegation: the delegate holds no direct authority to delegate.
  assert.equal((await g.authority.proposeDelegation(deputy, dl({ delegatorActorId: 'u-deputy', delegateActorId: 'u-x' }))).code, 'FORBIDDEN');

  // Revocation takes effect at once: no new approvals, and the earlier approval needs revalidation.
  assert.equal((await g.authority.revokeDelegation(deputy, id, 'not mine', 2)).code, 'FORBIDDEN');
  assert.equal((await g.authority.revokeDelegation(approver, id, 'TEST-FIXTURE: back from leave', 2)).data.status, 'REVOKED');
  assert.equal((await g.approvals.approve(deputy, { decisionId: 'D2', decisionVersion: v2 }, c2.recordVersion)).code, 'PENDING_BUSINESS_RULE');
  const view = await g.approvals.getApproval(T, 'D1', v1);
  assert.equal(view.authorityCurrent, false);
  assert.match(view.authorityNote, /REVOKED/);
  const res = await g.reservations.reserveResources(deputy, { decisionId: 'D1', decisionVersion: v1, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res.code, 'CONFLICT');
  assert.match(res.issues[0].message, /AUTHORITY_REVALIDATION_REQUIRED/);

  const hist = await g.authority.getAuthorityHistory(ruleOwner, id);
  assert.deepEqual(hist.data.map((e) => e.action), ['PROPOSED', 'CONFIRMED', 'REVOKED']);
  const matrix = await g.authority.listAuthorityMatrix(ruleOwner);
  assert.deepEqual(matrix.data.delegations.map((d) => [d.id, d.status]), [[id, 'REVOKED']]);
});

test('I: an expired delegation confers nothing', async () => {
  const g = await buildGovernance();
  await setTestAuthority(g, approver, '5000');
  const p = await g.authority.proposeDelegation(approver, {
    delegatorActorId: 'u-cfo', delegateActorId: 'u-deputy', limitMinor: '2000', scope: { kind: 'ORGANISATION' },
    validFrom: '2026-12-17T00:00:00.000Z', validTo: '2026-12-20T00:00:00.000Z', reason: 'TEST-FIXTURE', evidenceRef: 'TEST-FIXTURE',
  });
  await g.authority.confirmDelegation(ruleOwner, p.data.delegationId, 1);
  assert.equal((await g.authority.effectiveAuthorities(T, 'u-deputy', '2026-12-19T00:00:00.000Z')).bases.length, 1);
  const later = await g.authority.effectiveAuthorities(T, 'u-deputy', '2026-12-20T00:00:00.000Z');
  assert.equal(later.bases.length, 0);
  assert.match(later.notes[0], /not in effect/);
});

// ---------------------------------------------------------------------------------------------
// Routing and escalation (Q7 "escalates to the next eligible approver"; M15-R04 alternate)
// ---------------------------------------------------------------------------------------------
test('I: routing lists independent approvers with sufficient authority, lowest limit first; escalation is recorded', async () => {
  const g = await buildGovernance();
  await setTestAuthority(g, approver, '800');
  await setTestAuthority(g, approver2, '5000');
  await setTestAuthority(g, cfo3, '2000');
  await setTestAuthority(g, checker, '9000'); // holds authority but is this decision's checker
  const v = await submitDecision(g, 'E'); // 1000
  const chk = await checkDecision(g, 'E', v);

  const routing = await g.approvals.getApprovalRouting(viewer, 'E', v);
  assert.equal(routing.ok, true, JSON.stringify(routing));
  assert.deepEqual(routing.data.eligible.map((c) => [c.actorId, c.basis.limitMinor]), [['u-cfo3', '2000'], ['u-cfo2', '5000']]);
  assert.equal(routing.data.nextEligibleActorId, 'u-cfo3');
  const excluded = Object.fromEntries(routing.data.excluded.map((x) => [x.actorId, x.reason]));
  assert.match(excluded['u-cfo'], /exceeds approver authority 800/);
  assert.match(excluded['u-checker'], /Not independent/);

  const below = await g.approvals.approve(approver, { decisionId: 'E', decisionVersion: v }, chk.recordVersion);
  assert.match(below.issues[0].message, /Next eligible approver: u-cfo3/);
  assert.equal((await g.approvals.escalate({ ...maker, roles: ['CHECKER'] }, { decisionId: 'E', decisionVersion: v, reason: 'x' }, chk.recordVersion)).code, 'FORBIDDEN');
  const esc = await g.approvals.escalate(approver, { decisionId: 'E', decisionVersion: v, reason: 'Above my limit' }, chk.recordVersion);
  assert.equal(esc.ok, true, JSON.stringify(esc));
  assert.deepEqual(esc.data.escalations[0].eligibleApproverIds, ['u-cfo3', 'u-cfo2']);
  assert.equal(esc.data.status, 'PENDING_APPROVAL');
  const hist = await g.approvals.getHistory(checker, 'E', v);
  const last = hist.data[hist.data.length - 1];
  assert.deepEqual([last.action, last.fromStatus, last.toStatus], ['ESCALATED', 'PENDING_APPROVAL', 'PENDING_APPROVAL']);
  assert.equal((await g.approvals.approve(cfo3, { decisionId: 'E', decisionVersion: v }, chk.recordVersion)).code, 'STALE_VERSION', 'the escalation moved the record on');
  const ok = await g.approvals.approve(cfo3, { decisionId: 'E', decisionVersion: v }, esc.data.recordVersion);
  assert.equal(ok.ok, true, JSON.stringify(ok));

  // Nobody can cover it: escalation reports the gap rather than inventing an approver.
  const vf = await submitDecision(g, 'F', { unitPriceMinor: 100000 });
  const cf = await checkDecision(g, 'F', vf);
  assert.equal((await g.approvals.escalate(approver, { decisionId: 'F', decisionVersion: vf, reason: 'Above my limit' }, cf.recordVersion)).code, 'INCOMPLETE');
});

test('I: an optional monthly cumulative limit counts approvals granted this month under the same authority', async () => {
  const g = await buildGovernance();
  await setTestAuthority(g, approver, '5000', { monthlyCumulativeLimitMinor: '5000' });
  const ids = ['M1', 'M2', 'M3'];
  const chk = {};
  for (const id of ids) {
    const v = await submitDecision(g, id, { unitPriceMinor: 2000 });
    chk[id] = { v, rec: await checkDecision(g, id, v) };
  }
  assert.equal((await g.approvals.approve(approver, { decisionId: 'M1', decisionVersion: chk.M1.v }, chk.M1.rec.recordVersion)).ok, true);
  assert.equal((await g.approvals.approve(approver, { decisionId: 'M2', decisionVersion: chk.M2.v }, chk.M2.rec.recordVersion)).ok, true);
  const third = await g.approvals.approve(approver, { decisionId: 'M3', decisionVersion: chk.M3.v }, chk.M3.rec.recordVersion);
  assert.equal(third.code, 'FORBIDDEN');
  assert.match(third.issues[0].message, /Monthly cumulative approvals under u-cfo's authority would reach 6000, above the monthly limit 5000/);
  g.clock.now = '2027-01-04T00:00:00.000Z';
  assert.equal((await g.approvals.approve(approver, { decisionId: 'M3', decisionVersion: chk.M3.v }, chk.M3.rec.recordVersion)).ok, true, 'a new month');
});

// ---------------------------------------------------------------------------------------------
// Authority changes revalidate unexecuted approvals (Q7; Swetha 2026-12-18 revalidation)
// ---------------------------------------------------------------------------------------------
test('I: an authority change that still covers an approval keeps it; one that does not makes it stale (history kept)', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 100000 });
  const v = await submitDecision(g, 'R');
  const app = await approveDecision(g, 'R', v);
  assert.equal(app.authorityBasis.authorityVersion, 2);

  await setTestAuthority(g, approver, '200000000'); // raised: still covers 1000
  assert.equal((await g.approvals.getApproval(T, 'R', v)).authorityCurrent, true);
  const kept = await g.approvals.revalidateAuthority(checker, { decisionId: 'R', decisionVersion: v }, app.recordVersion);
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.equal(kept.data.status, 'APPROVED_PENDING_RESERVE');
  assert.equal(kept.data.authorityBasis.authorityVersion, 4);
  assert.equal(kept.data.authorityRevalidations.length, 1);

  await setTestAuthority(g, approver, '500'); // lowered below the approved amount
  const view = await g.approvals.getApproval(T, 'R', v);
  assert.equal(view.authorityCurrent, false);
  assert.match(view.authorityNote, /no longer covers 1000/);
  const blocked = await g.reservations.reserveResources(approver, { decisionId: 'R', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(blocked.code, 'CONFLICT');
  assert.match(blocked.issues[0].message, /AUTHORITY_REVALIDATION_REQUIRED/);
  assert.equal((await g.approvals.revalidateAuthority({ ...maker, roles: ['CHECKER'] }, { decisionId: 'R', decisionVersion: v }, kept.data.recordVersion)).code, 'FORBIDDEN');
  const stale = await g.approvals.revalidateAuthority(checker, { decisionId: 'R', decisionVersion: v }, kept.data.recordVersion);
  assert.equal(stale.data.status, 'STALE');
  assert.match(stale.data.reason, /^AUTHORITY_CHANGED: /);
  const hist = await g.approvals.getHistory(checker, 'R', v);
  assert.deepEqual(hist.data.map((e) => [e.action ?? 'STATUS', e.toStatus]), [
    ['STATUS', 'PENDING_APPROVAL'], ['STATUS', 'APPROVED_PENDING_RESERVE'], ['AUTHORITY_REVALIDATED', 'APPROVED_PENDING_RESERVE'], ['STATUS', 'STALE'],
  ]);

  // Fresh independent check and approval by an approver with sufficient authority.
  await moveTo(g, 'R', v, 'STALE', checker);
  await moveTo(g, 'R', v, 'RECOVERY', maker);
  const rechk = await g.approvals.recordCheck(checker, { decisionId: 'R', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(rechk.ok, true, JSON.stringify(rechk));
  await moveTo(g, 'R', v, 'PENDING_APPROVAL', checker);
  await setTestAuthority(g, approver2, '5000');
  const again = await g.approvals.approve(approver2, { decisionId: 'R', decisionVersion: v }, rechk.data.recordVersion);
  assert.equal(again.ok, true, JSON.stringify(again));
  await moveTo(g, 'R', v, 'APPROVED_PENDING_RESERVE', approver2);
  const res = await g.reservations.reserveResources(approver2, { decisionId: 'R', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res.ok, true, JSON.stringify(res));
});

// ---------------------------------------------------------------------------------------------
// M16: server-derived required dates and the approved reservation validity
// ---------------------------------------------------------------------------------------------
test('I: reservation lines carry the decision\'s required date and the approved validity; an expired hold cannot be bound or executed', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 100000 });
  await setTestParameter(asParams(g), T, 'reservation.validity', { kind: 'DURATION', duration: { amount: 10, unit: 'DAYS' } });
  const v = await submitDecision(g, 'V'); // payment and delivery on 2026-12-20
  await approveDecision(g, 'V', v);
  const res = await g.reservations.reserveResources(approver, { decisionId: 'V', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const line = res.data[0];
  assert.equal(line.requiredDate, '2026-12-20');
  assert.equal(line.validUntil, '2026-12-27'); // reserved 17 Dec + 10 days
  assert.match(line.validityRef, /reservation\.validity/);
  await moveTo(g, 'V', v, 'RESERVED', approver);
  const others = await new StorePortfolioReader(g.lifecycleStore, g.decisionReader, g.reservations).otherCommitments(T, 'another');
  assert.deepEqual(others.holds.map((h) => [h.decisionId, h.requiredDate, h.heldUnboundMinor]), [['V', '2026-12-20', 1000]]);

  // A second decision starts executing while its hold is valid.
  const v2 = await submitDecision(g, 'V2');
  await approveDecision(g, 'V2', v2);
  const res2 = await g.reservations.reserveResources(approver, { decisionId: 'V2', decisionVersion: v2, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  await moveTo(g, 'V2', v2, 'RESERVED', approver);
  await moveTo(g, 'V2', v2, 'EXECUTING', approver);

  g.clock.now = '2026-12-28T00:00:00.000Z';
  // After the validity end the unbound hold can no longer be bound, even during execution ...
  const line2 = res2.data[0];
  const bind = await g.reservations.bindToObligation(approver, line2.reservationId, 500, 'PO-NEW', line2.recordVersion);
  assert.equal(bind.code, 'CONFLICT');
  assert.match(bind.issues[0].message, /RESERVATION_EXPIRED/);
  // ... and execution cannot start on an expired hold.
  const cur = await g.lifecycleStore.get(T, 'V');
  const exec = await g.lifecycle.transition(approver, { decisionId: 'V', decisionVersion: v, targetStage: 'EXECUTING' }, cur.recordVersion);
  assert.equal(exec.code, 'CONFLICT');
  assert.match(exec.issues[0].message, /RESERVATION_EXPIRED/);
  // releasing the expired hold is still allowed
  assert.equal((await g.reservations.cancelUnbound(approver, line.reservationId, line.recordVersion, 'TEST: expired')).ok, true);
});

test('I: without an approved validity a hold has no expiry (not configured, never invented)', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 100000 });
  const v = await submitDecision(g, 'N');
  await approveDecision(g, 'N', v);
  const res = await g.reservations.reserveResources(approver, { decisionId: 'N', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] });
  assert.equal(res.data[0].validUntil, undefined);
  assert.equal(res.data[0].requiredDate, '2026-12-20');
});

// ---------------------------------------------------------------------------------------------
// Counterparty exposure (Swetha J) — pure engine, worked by hand
// ---------------------------------------------------------------------------------------------
const dec = (id, supplierId, qty, price, currency = 'INR', extra = {}) => ({ decisionId: id, recordVersion: 1, supplierId, quantity: String(qty), unitPriceMinor: price, currency, snapshotId: 'S', ...extra });
const INR = (amountMinor) => ({ amountMinor: String(amountMinor), currency: 'INR' });
function snapshotFixture(extraLines = [], extraPositions = []) {
  const pos = (kind, resourceKey, counterpartyId, extra = {}) => ({ kind, resourceKey, counterpartyId, canonicalObligationId: resourceKey.startsWith('AP:') ? resourceKey : extra.poId ?? resourceKey, ...extra });
  return {
    asOf: '2026-12-14',
    positions: [
      pos('OPEN_PO', 'PO:PO-A:1', 'SUPPLIER.SUP-A', { poId: 'PO-A' }),
      pos('OPEN_PO', 'PO:PO-B:1', 'SUPPLIER.SUP-B', { poId: 'PO-B' }),
      pos('PAYABLE', 'AP:INV-1', 'SUPPLIER.SUP-A'),
      pos('PAYABLE', 'AP:INV-2', 'SUPPLIER.SUP-B'),
      { kind: 'CASH', resourceKey: 'CASH:BANK1', currency: 'INR', canonicalObligationId: 'CASH:BANK1' },
      ...extraPositions,
    ],
    poReconciliation: {
      lines: [
        { poId: 'PO-A', currency: 'INR', currencyVerified: true, claimMinor: 500 },
        { poId: 'PO-B', currency: 'INR', currencyVerified: true, claimMinor: 999 },
        ...extraLines,
      ],
      unmatched: [{ invoiceId: 'INV-1', currency: 'INR', payableMinor: 200 }, { invoiceId: 'INV-2', currency: 'INR', payableMinor: 777 }],
      exceptions: [],
    },
    fxRates: [{ baseCurrency: 'USD', quoteCurrency: 'INR', rate: '83.25', rateDate: '2026-12-14', rateType: 'MARKET', source: 'TEST-FIXTURE' }],
  };
}
const OTHERS = {
  inFlight: [dec('F1', 'SUP-A', 2, 100), dec('F2', 'SUP-B', 5, 100)],
  holds: [
    { decisionId: 'H1', reservationId: 'H1:CASH', resourceKey: 'CASH:BANK1', heldUnboundMinor: 300, convertedBoundMinor: 100, obligationId: 'PO-A' },
    { decisionId: 'H2', reservationId: 'H2:CASH', resourceKey: 'CASH:BANK1', heldUnboundMinor: 0, convertedBoundMinor: 50, obligationId: 'PO-NEW' },
    { decisionId: 'H1', reservationId: 'H1:STOCK', resourceKey: 'STOCK:RM-001:WH1', heldUnboundMinor: 9, convertedBoundMinor: 0 },
    { decisionId: 'H3', reservationId: 'H3:CASH', resourceKey: 'CASH:BANK1', heldUnboundMinor: 4000, convertedBoundMinor: 0 },
  ],
  holdDecisions: new Map([['H1', dec('H1', 'SUP-A', 1, 1)], ['H2', dec('H2', 'SUP-A', 1, 1)], ['H3', dec('H3', 'SUP-B', 1, 1)]]),
  note: 'fixture',
};

test('I: counterparty exposure — related decisions aggregate per decision; obligations and active decisions accumulate without double counting', () => {
  const a = assessCounterpartyExposure({
    decision: dec('X', 'SUP-A', 3, 100),
    relatedDecisions: [dec('R1', 'SUP-A', 1, 100), dec('R2', 'SUP-B', 1, 9999)],
    decisionLimit: INR(400),
    cumulativeLimit: INR(1549),
    limitRefs: ['m04:test'],
    snapshot: snapshotFixture(),
    others: OTHERS,
  });
  assert.equal(a.counterpartyId, 'SUPPLIER.SUP-A');
  // X 300 + R1 100 = 400 ≤ 400 (inclusive); R2 is another counterparty.
  assert.equal(a.decisionLimit.status, 'WITHIN');
  assert.equal(a.decisionLimit.exposureMinor, 400);
  // PO-A claim 500 + INV-1 200 + F1 200 + H1 unbound 300 + H2 bound not in data 50 + X 300 = 1550.
  // H1's bound 100 is already PO-A in the data (counted once); STOCK holds and SUP-B items are not exposure.
  assert.deepEqual(a.cumulativeLimit.components.map((c) => [c.kind, c.convertedMinor]), [
    ['OPEN_PO_CLAIM', 500], ['UNMATCHED_PAYABLE', 200], ['IN_FLIGHT_DECISION', 200], ['UNBOUND_HOLD', 300], ['BOUND_HOLD_NOT_IN_DATA', 50], ['THIS_DECISION', 300],
  ]);
  assert.equal(a.cumulativeLimit.exposureMinor, 1550);
  assert.equal(a.cumulativeLimit.status, 'EXCEEDED');
  const at = assessCounterpartyExposure({ decision: dec('X', 'SUP-A', 3, 100), relatedDecisions: [], cumulativeLimit: INR(1550), limitRefs: [], snapshot: snapshotFixture(), others: OTHERS });
  assert.equal(at.cumulativeLimit.status, 'WITHIN');
  assert.equal(at.decisionLimit.status, 'NOT_CONFIGURED');
});

test('I: counterparty exposure — unknown claims, ambiguous suppliers, missing data and FX fail closed; exact conversion when rates are valid', () => {
  const base = { relatedDecisions: [], limitRefs: [], others: OTHERS };
  const nullClaim = assessCounterpartyExposure({ ...base, decision: dec('X', 'SUP-A', 1, 1), cumulativeLimit: INR(1e9), snapshot: snapshotFixture([{ poId: 'PO-C', currency: 'INR', currencyVerified: true, claimMinor: null }], [{ kind: 'OPEN_PO', poId: 'PO-C', resourceKey: 'PO:PO-C:1', counterpartyId: 'SUPPLIER.SUP-A', canonicalObligationId: 'PO-C' }]) });
  assert.equal(nullClaim.cumulativeLimit.status, 'UNAVAILABLE');
  assert.match(nullClaim.cumulativeLimit.reasons.join(' '), /PO PO-C: the outstanding claim is unknown/);
  const ambiguous = assessCounterpartyExposure({ ...base, decision: dec('X', 'SUP-A', 1, 1), cumulativeLimit: INR(1e9), snapshot: snapshotFixture([], [{ kind: 'OPEN_PO', poId: 'PO-A', resourceKey: 'PO:PO-A:2', counterpartyId: 'SUPPLIER.SUP-Z', canonicalObligationId: 'PO-A' }]) });
  assert.match(ambiguous.cumulativeLimit.reasons.join(' '), /PO PO-A: lines name more than one supplier/);
  const noRecon = assessCounterpartyExposure({ ...base, decision: dec('X', 'SUP-A', 1, 1), cumulativeLimit: INR(1e9), snapshot: { ...snapshotFixture(), poReconciliation: undefined } });
  assert.match(noRecon.cumulativeLimit.reasons.join(' '), /reconciliation is unavailable/);
  const noSnap = assessCounterpartyExposure({ ...base, decision: dec('X', 'SUP-A', 1, 1), decisionLimit: INR(5), cumulativeLimit: INR(1e9), snapshot: null });
  assert.equal(noSnap.cumulativeLimit.status, 'UNAVAILABLE');
  assert.equal(noSnap.decisionLimit.status, 'WITHIN', 'the per-decision limit needs no snapshot in one currency');
  const noSupplier = assessCounterpartyExposure({ ...base, decision: dec('Y', '', 1, 1), decisionLimit: INR(5), snapshot: null });
  assert.equal(noSupplier.decisionLimit.status, 'UNAVAILABLE');

  // USD decision, INR limit: $30.00 × 83.25 = ₹2,497.50 = 249,750 paise (exact).
  const usd = dec('U', 'SUP-A', 3, 1000, 'USD');
  const fx = { maxAgeBusinessDays: 3 };
  const conv = assessCounterpartyExposure({ ...base, decision: usd, decisionLimit: INR(249750), snapshot: snapshotFixture(), fx });
  assert.equal(conv.decisionLimit.status, 'WITHIN');
  assert.equal(conv.decisionLimit.components[0].convertedMinor, 249750);
  assert.equal(conv.decisionLimit.components[0].rate.rateDate, '2026-12-14');
  assert.equal(assessCounterpartyExposure({ ...base, decision: usd, decisionLimit: INR(249749), snapshot: snapshotFixture(), fx }).decisionLimit.status, 'EXCEEDED');
  assert.equal(assessCounterpartyExposure({ ...base, decision: usd, decisionLimit: INR(1e9), snapshot: snapshotFixture() }).decisionLimit.status, 'UNAVAILABLE', 'no FX policy configured');
  const stale = { ...snapshotFixture(), fxRates: [{ baseCurrency: 'USD', quoteCurrency: 'INR', rate: '83.25', rateDate: '2026-12-08', rateType: 'MARKET', source: 'TEST-FIXTURE' }] };
  const st = assessCounterpartyExposure({ ...base, decision: usd, decisionLimit: INR(1e9), snapshot: stale, fx });
  assert.equal(st.decisionLimit.status, 'UNAVAILABLE');
  assert.match(st.decisionLimit.reasons[0], /business day\(s\) old/);
});

test('I: a ControlsService without the counterparty port fails closed', async () => {
  const g = await buildGovernance();
  const v = await submitDecision(g, 'W');
  const bare = new ControlsService(new InMemoryTenantStore('ctl-bare'), g.decisionReader, { listActivePolicies: async () => [] }, { getCollisionReport: async () => ({ combinedFeasible: true, combinedCashGapMinor: 0, combinedBudgetGapMinor: 0 }) }, g.links);
  const r = await bare.evaluateAndRecord(checker, 'W', v);
  assert.equal(r.data.report.overallCleared, false);
  assert.equal(r.data.report.outcomes.find((o) => o.policyId === 'CTRL-COUNTERPARTY').passed, false);
  // With the real port and no limit configured: no outcome, but a disclosure.
  g.collisionReports.set(`W:v${v}`, { combinedFeasible: true, combinedCashGapMinor: 0, combinedBudgetGapMinor: 0 });
  const wired = await g.controls.evaluateAndRecord(checker, 'W', v);
  assert.equal(wired.data.report.outcomes.some((o) => o.policyId.startsWith('CTRL-COUNTERPARTY')), false);
  assert.equal(wired.data.report.disclosures.length, 2);
  // A configured cumulative limit cannot be assessed without the pinned snapshot: fails closed.
  await setTestParameter(asParams(g), T, 'counterparty.cumulativeExposureLimit', { kind: 'MONEY', amountMinor: '100000', currency: 'INR' });
  const closed = await g.controls.evaluateAndRecord(checker, 'W', v);
  const o = closed.data.report.outcomes.find((x) => x.policyId === 'CTRL-COUNTERPARTY-CUMULATIVE');
  assert.equal(o.passed, false);
  assert.match(o.reason, /snapshot snap-1 is unavailable/);
});

// ---------------------------------------------------------------------------------------------
// Counterparty exposure — real composition (M03 → M02 → M04 → M13)
// ---------------------------------------------------------------------------------------------
test('I: counterparty limits from approved settings are enforced by M13 on the pinned snapshot (specific over ORG)', async () => {
  const TT = 't-cp';
  const sys = await buildSystem(TT);
  const a = (id, ...roles) => ({ tenantId: TT, actorAccountId: id, roles });
  const mk = a('u-maker', 'MAKER');
  const ck = a('u-checker', 'CHECKER');
  const org = await sys.orgService.createOrUpdateDraft(a('u-admin', 'ADMIN'), { id: 'ORG', name: 'Demo (synthetic)', industry: 'Manufacturing', baseCurrency: 'INR', units: [{ id: 'PROC', name: 'Procurement', type: 'DEPARTMENT', active: true }] });
  await sys.orgService.activateProfile(ck, 'ORG', org.data.recordVersion);
  await setTestParameter(sys, TT, 'd05.outstandingMeaning', { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, { sourceId: SYNTHETIC_D05_SOURCE_ID });
  const files = [
    ['D01_CASH', SYNTHETIC_CSV_D01_CASH], ['D02_RECEIVABLES', SYNTHETIC_CSV_D02_RECEIVABLES], ['D03_PAYABLES', SYNTHETIC_CSV_D03_PAYABLES_WITH_PO],
    ['D04_STOCK', SYNTHETIC_CSV_D04_STOCK], ['D05_OPEN_PO', SYNTHETIC_CSV_D05_OPEN_PO, SYNTHETIC_D05_SOURCE_ID],
    ['D06_SALES_DEMAND', SYNTHETIC_CSV_D06_SALES_DEMAND], ['D07_BUDGET', SYNTHETIC_CSV_D07_BUDGET],
  ];
  let n = 0;
  for (const [type, csv, sourceId] of files) {
    const id = `b${++n}`;
    assert.equal((await sys.ingestionService.stageCsvUpload(mk, { batchId: id, reportType: type, asOf: SYNTHETIC_AS_OF, csvContent: csv, ...(sourceId ? { sourceId } : {}) })).ok, true);
    assert.equal((await sys.ingestionService.publishBatch(ck, id, 1)).ok, true);
  }
  assert.equal((await sys.twinService.publishSnapshot(ck, { snapshotId: 'snap', asOf: SYNTHETIC_AS_OF })).ok, true);

  const submit = async (id, supplierId, qty) => {
    const d = await sys.decisionService.createOrUpdateDraft(mk, {
      decisionId: id, typeKey: 'procurement', title: id, objective: 'o', departmentId: 'PROC', snapshotId: 'snap', sku: 'RM-001', supplierId,
      quantity: String(qty), unit: 'EA', unitPriceMinor: 1_000_000, currency: 'INR', deliveryDate: '2026-12-20', locationId: 'WH1', legalEntityId: 'LE-DEMO',
      payments: [{ date: '2026-12-22', amountMinor: qty * 1_000_000 }], evidenceIds: [`Q-${id}`],
    });
    const s = await sys.decisionService.submitDecision(mk, id, d.data.recordVersion);
    assert.equal(s.ok, true, JSON.stringify(s));
    const cur = await sys.stores.lifecycle.get(TT, id);
    assert.equal((await sys.lifecycleService.transition(mk, { decisionId: id, decisionVersion: s.data.recordVersion, targetStage: 'SUBMITTED' }, cur?.recordVersion ?? 0)).ok, true);
    return s.data.recordVersion;
  };
  const vx = await submit('X', 'SUP2', 10); // ₹1L
  await submit('Y', 'SUP2', 20); // ₹2L, in flight, same supplier but not related
  await submit('Z', 'SUP1', 5); // other supplier
  const L = 10_000_000;
  const evaluate = async () => (await sys.controlsService.evaluateAndRecord(ck, 'X', vx)).data.report;
  const outcome = (r, id) => r.outcomes.find((o) => o.policyId === id);

  assert.equal((await evaluate()).disclosures.length, 2, 'no limits configured: nothing enforced, both disclosed');

  await setTestParameter(sys, TT, 'counterparty.decisionExposureLimit', { kind: 'MONEY', amountMinor: String(1 * L), currency: 'INR' }, { counterpartyId: 'SUPPLIER.SUP2' });
  await setTestParameter(sys, TT, 'counterparty.cumulativeExposureLimit', { kind: 'MONEY', amountMinor: String(10 * L), currency: 'INR' });
  let r = await evaluate();
  assert.equal(outcome(r, 'CTRL-COUNTERPARTY-DECISION').passed, true, 'X alone: ₹1L within ₹1L (Y is not related)');
  // PO-1 claim ₹8L (₹3L invoiced unpaid + ₹5L uninvoiced) + Y ₹2L + X ₹1L = ₹11L > ₹10L; SUP1 items excluded.
  assert.equal(r.counterpartyExposure.cumulativeLimit.exposureMinor, 11 * L);
  assert.deepEqual(r.counterpartyExposure.cumulativeLimit.components.map((c) => [c.kind, c.ref, c.convertedMinor]), [
    ['OPEN_PO_CLAIM', 'PO PO-1', 8 * L], ['IN_FLIGHT_DECISION', 'decision Y v2', 2 * L], ['THIS_DECISION', 'decision X v2', 1 * L],
  ]);
  assert.equal(outcome(r, 'CTRL-COUNTERPARTY-CUMULATIVE').passed, false);
  assert.equal(r.overallCleared, false);
  assert.equal(r.counterpartyExposure.limitRefs.some((ref) => ref.includes('counterparty.cumulativeExposureLimit')), true);

  // The counterparty-specific setting wins over the ORG setting.
  await setTestParameter(sys, TT, 'counterparty.cumulativeExposureLimit', { kind: 'MONEY', amountMinor: String(11 * L), currency: 'INR' }, { counterpartyId: 'SUPPLIER.SUP2' });
  r = await evaluate();
  assert.equal(outcome(r, 'CTRL-COUNTERPARTY-CUMULATIVE').passed, true);

  // A limit in another currency needs a validated dated rate; none is loaded, so it fails closed.
  await setTestParameter(sys, TT, 'counterparty.decisionExposureLimit', { kind: 'MONEY', amountMinor: '100000', currency: 'USD' }, { counterpartyId: 'SUPPLIER.SUP2' });
  r = await evaluate();
  assert.equal(outcome(r, 'CTRL-COUNTERPARTY-DECISION').passed, false);
  assert.match(outcome(r, 'CTRL-COUNTERPARTY-DECISION').reason, /cannot be established: decision X v2: No validated INR\/USD rate/);
});
