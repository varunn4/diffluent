import test from 'node:test';
import assert from 'node:assert/strict';
import { generateExecutionWorkflow } from '../dist/src/integrations/m18-workflow.js';
import {
  T, maker, checker, approver, approver2, viewer,
  buildGovernance, submitDecision, checkDecision, setTestAuthority, approveDecision, moveTo, draftInput, FEASIBLE_COLLISION_REPORT, feasibleAnalysisFixture } from './helpers/governance.mjs';

// ------------------------------------------------------------------------------------------
// M15 — independent approval (A5)
// ------------------------------------------------------------------------------------------
test('Phase 4 M15: Maker != Checker != Approver, server-loaded controls, outputs APPROVED_PENDING_RESERVE', async () => {
  const g = await buildGovernance();
  const v = await submitDecision(g, 'C');

  // Outside REVIEW in the lifecycle, no check can be recorded (F-04)
  const notInReview = await g.approvals.recordCheck(checker, { decisionId: 'C', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(notInReview.code, 'CONFLICT');

  // Self-check blocked: maker identity comes from the stored decision, not the request
  const selfChk = await g.approvals.recordCheck({ ...maker, roles: ['CHECKER'] }, { decisionId: 'C', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' });
  assert.equal(selfChk.code, 'FORBIDDEN');

  const chk = await checkDecision(g, 'C', v);
  assert.equal(chk.status, 'PENDING_APPROVAL');
  assert.deepEqual(chk.makerActorIds, ['u-maker']);
  assert.equal(chk.approvedAmountMinor, 1000);

  // Checker cannot also approve
  const sameApprover = await g.approvals.approve({ ...checker, roles: ['APPROVER'] }, { decisionId: 'C', decisionVersion: v }, 1);
  assert.equal(sameApprover.code, 'FORBIDDEN');

  // No recorded authority limit -> PENDING_BUSINESS_RULE (limits are Swetha's decision; none assumed)
  const noAuthority = await g.approvals.approve(approver, { decisionId: 'C', decisionVersion: v }, 1);
  assert.equal(noAuthority.code, 'PENDING_BUSINESS_RULE');

  // Over authority -> FORBIDDEN
  await setTestAuthority(g, approver, '999');
  const over = await g.approvals.approve(approver, { decisionId: 'C', decisionVersion: v }, 1);
  assert.equal(over.code, 'FORBIDDEN');

  await setTestAuthority(g, approver, '1000');
  const app = await g.approvals.approve(approver, { decisionId: 'C', decisionVersion: v, conditions: ['Supplier must confirm W2'] }, 1);
  assert.equal(app.ok, true, JSON.stringify(app));
  assert.equal(app.data.status, 'APPROVED_PENDING_RESERVE');
  assert.equal(app.data.authorityLimitVersion, 4); // proposed+confirmed twice (dual control)

  const hist = await g.approvals.getHistory(checker, 'C', v);
  assert.deepEqual(hist.data.map((e) => e.toStatus ?? e.status ?? e.eventType).length, 2);
});

test('Phase 4 M15: stale decision, expiry, and authorised rejection', async () => {
  const g = await buildGovernance();
  await setTestAuthority(g, approver);

  // Decision edited after the check -> STALE_VERSION
  const v1 = await submitDecision(g, 'S');
  await checkDecision(g, 'S', v1);
  const edit = await g.decisions.createOrUpdateDraft(maker, draftInput('S', { quantity: '2', title: 'Edited' }), v1);
  assert.equal(edit.ok, true, JSON.stringify(edit));
  const stale = await g.approvals.approve(approver, { decisionId: 'S', decisionVersion: v1 }, 1);
  assert.equal(stale.code, 'STALE_VERSION');

  // Approval window expired -> CONFLICT
  const ve = await submitDecision(g, 'E');
  await checkDecision(g, 'E', ve, '2026-12-18T00:00:00.000Z');
  g.clock.now = '2026-12-19T00:00:00.000Z';
  const expired = await g.approvals.approve(approver, { decisionId: 'E', decisionVersion: ve }, 1);
  assert.equal(expired.code, 'CONFLICT');
  g.clock.now = '2026-12-17T00:00:00.000Z';

  // Rejection needs a reason, cannot come from the maker, and is kept in history
  const vr = await submitDecision(g, 'R');
  await checkDecision(g, 'R', vr);
  const noReason = await g.approvals.reject(approver, { decisionId: 'R', decisionVersion: vr, reason: ' ' }, 1);
  assert.equal(noReason.code, 'VALIDATION_ERROR');
  const byMaker = await g.approvals.reject({ ...maker, roles: ['APPROVER'] }, { decisionId: 'R', decisionVersion: vr, reason: 'no' }, 1);
  assert.equal(byMaker.code, 'FORBIDDEN');
  const rej = await g.approvals.reject(approver, { decisionId: 'R', decisionVersion: vr, reason: 'Supplier risk' }, 1);
  assert.equal(rej.ok, true);
  assert.equal(rej.data.status, 'REJECTED');
  const approveAfterReject = await g.approvals.approve(approver, { decisionId: 'R', decisionVersion: vr }, 2);
  assert.equal(approveAfterReject.code, 'CONFLICT');
  const hist = await g.approvals.getHistory(checker, 'R', vr);
  assert.equal(hist.data.length, 2);
});

// ------------------------------------------------------------------------------------------
// M16 — reservation ledger (A3). In-memory store: proves service logic only, NOT Forge atomicity.
// ------------------------------------------------------------------------------------------
async function reservedFixture({ pools = [['CASH:BANK1', 10]], decisions = ['D1'] } = {}) {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  for (const [resourceKey, freeMinor] of pools) await g.reservationStore.provisionPool({ tenantId: T, resourceKey, version: 1, freeMinor });
  const versions = {};
  for (const d of decisions) {
    versions[d] = await submitDecision(g, d);
    await approveDecision(g, d, versions[d]);
  }
  const free = async (k) => (await g.reservationStore.getPool(T, k)).freeMinor;
  return { g, versions, free };
}

test('Phase 4 M16 gate: BL04 pending blocks reservation; a caller-built rule object cannot unlock it', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02'] }); // BL04 NOT approved
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 10 });
  const v = await submitDecision(g, 'D1');
  await approveDecision(g, 'D1', v);
  const res = await g.reservations.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 5 }] });
  assert.equal(res.code, 'PENDING_BUSINESS_RULE');

  // A substituted reader returning a look-alike `{ has: () => true }` is still not an approval.
  const { ReservationLedgerService } = await import('../dist/src/governance/m16-reservation.js');
  const forged = new ReservationLedgerService(g.reservationStore, g.approvals, { loadSnapshot: async () => ({ has: () => true, BL04: true }) }, g.lifecycleReader);
  const forgedRes = await forged.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 5 }] });
  assert.equal(forgedRes.code, 'PENDING_BUSINESS_RULE');
  assert.equal((await g.reservationStore.getPool(T, 'CASH:BANK1')).freeMinor, 10);
});

test('Phase 4 M16: approval prerequisites — no approval, maker reserving own decision, over-approved claim', async () => {
  const { g, versions, free } = await reservedFixture();
  const v = versions.D1;

  const unapprovedV = await submitDecision(g, 'D-NOAPP');
  const noApp = await g.reservations.reserveResources(approver, { decisionId: 'D-NOAPP', decisionVersion: unapprovedV, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1 }] });
  assert.equal(noApp.code, 'FORBIDDEN');

  const byMaker = await g.reservations.reserveResources({ ...maker, roles: ['APPROVER'] }, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1 }] });
  assert.equal(byMaker.code, 'FORBIDDEN');

  const byMakerRole = await g.reservations.reserveResources(maker, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1 }] });
  assert.equal(byMakerRole.code, 'FORBIDDEN');

  const overApproved = await g.reservations.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1001 }] });
  assert.equal(overApproved.code, 'VALIDATION_ERROR');
  assert.equal(await free('CASH:BANK1'), 10);
});

test('Phase 4 M16 BUG-03: duplicate resource keys are aggregated before the balance check', async () => {
  const { g, versions, free } = await reservedFixture();
  const dup = await g.reservations.reserveResources(approver, {
    decisionId: 'D1', decisionVersion: versions.D1,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 6 }, { resourceKey: 'CASH:BANK1', amountMinor: 6 }],
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'CONFLICT');
  assert.equal(await free('CASH:BANK1'), 10);
  assert.equal(g.reservationStore.ledgerEvents(T).length, 0);
});

test('Phase 4 M16 T-A02 & BUG-04: multi-resource shortfall and storage failure leave no partial state', async () => {
  const { g, versions, free } = await reservedFixture({ pools: [['CASH:BANK1', 10], ['BUDGET:B1', 5]] });
  const v = versions.D1;

  const shortfall = await g.reservations.reserveResources(approver, {
    decisionId: 'D1', decisionVersion: v,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }, { resourceKey: 'BUDGET:B1', amountMinor: 8 }],
  });
  assert.equal(shortfall.code, 'CONFLICT');
  assert.equal(await free('CASH:BANK1'), 10);
  assert.equal(await free('BUDGET:B1'), 5);

  g.reservationStore.failNextCommits(1);
  const failed = await g.reservations.reserveResources(approver, {
    decisionId: 'D1', decisionVersion: v,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }, { resourceKey: 'BUDGET:B1', amountMinor: 5 }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'STORAGE_ERROR');
  assert.equal(await free('CASH:BANK1'), 10);
  assert.equal(await free('BUDGET:B1'), 5);
  assert.equal(await g.reservationStore.getHeader(T, 'D1'), null);
  assert.equal(await g.reservationStore.getLine(T, `D1:v${v}:CASH:BANK1`), null);
  assert.equal(g.reservationStore.ledgerEvents(T).length, 0);

  // Retrying after the outage succeeds exactly once
  const ok = await g.reservations.reserveResources(approver, {
    decisionId: 'D1', decisionVersion: v,
    allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }, { resourceKey: 'BUDGET:B1', amountMinor: 5 }],
  });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(await free('CASH:BANK1'), 3);
  assert.equal(await free('BUDGET:B1'), 0);
  const again = await g.reservations.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1 }] });
  assert.equal(again.code, 'CONFLICT');
});

test('Phase 4 M16 T-A01: two concurrent reservations of 7 against free 10 -> exactly one succeeds', async () => {
  const { g, versions, free } = await reservedFixture({ decisions: ['D-CON1', 'D-CON2'] });
  const [r1, r2] = await Promise.all([
    g.reservations.reserveResources(approver, { decisionId: 'D-CON1', decisionVersion: versions['D-CON1'], allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }] }),
    g.reservations.reserveResources(approver, { decisionId: 'D-CON2', decisionVersion: versions['D-CON2'], allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 7 }] }),
  ]);
  assert.equal([r1, r2].filter((r) => r.ok).length, 1);
  assert.equal([r1, r2].find((r) => !r.ok).code, 'CONFLICT');
  assert.equal(await free('CASH:BANK1'), 3);
  assert.equal(g.reservationStore.ledgerEvents(T).filter((e) => e.eventType === 'RESERVED').length, 1);
});

test('Phase 4 M16 BUG-05: concurrent cancellations release the hold exactly once', async () => {
  const { g, versions, free } = await reservedFixture();
  const res = await g.reservations.reserveResources(approver, { decisionId: 'D1', decisionVersion: versions.D1, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 }] });
  assert.equal(res.ok, true);
  assert.equal(await free('CASH:BANK1'), 0);
  const id = res.data[0].reservationId;

  // A different approver who did not approve this decision cannot touch its reservation (F-05)
  const unrelated = await g.reservations.cancelUnbound(approver2, id, 1, 'not mine');
  assert.equal(unrelated.code, 'FORBIDDEN');

  const results = await Promise.all([
    g.reservations.cancelUnbound(approver, id, 1, 'cancel A'),
    g.reservations.cancelUnbound(approver, id, 1, 'cancel B'),
    g.reservations.cancelUnbound(approver, id, 1, 'cancel C'),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.code), ['STALE_VERSION', 'STALE_VERSION']);
  assert.equal(await free('CASH:BANK1'), 10); // never 20 or 30
  const line = await g.reservationStore.getLine(T, id);
  assert.equal(line.releasedMinor, 10);
  assert.equal(line.originalAmountMinor, line.heldUnboundMinor + line.convertedBoundMinor + line.consumedActualMinor + line.releasedMinor);
  assert.equal(g.reservationStore.ledgerEvents(T).filter((e) => e.eventType === 'RELEASED').length, 1);
});

test('Phase 4 M16: idempotency is payload-bound; versions are enforced; bind -> consume -> cancelUnbound conserves value', async () => {
  const { g, versions, free } = await reservedFixture({ pools: [['CASH:TEST', 10]] });
  const v = versions.D1;
  const req = { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:TEST', amountMinor: 10 }] };

  const r1 = await g.reservations.reserveResources(approver, req, 'idem-res-1');
  const r2 = await g.reservations.reserveResources(approver, req, 'idem-res-1');
  assert.equal(r1.ok, true);
  assert.deepEqual(r2, r1);
  assert.equal(await free('CASH:TEST'), 0);
  const different = await g.reservations.reserveResources(approver, { ...req, allocations: [{ resourceKey: 'CASH:TEST', amountMinor: 9 }] }, 'idem-res-1');
  assert.equal(different.code, 'CONFLICT');

  const id = r1.data[0].reservationId;
  // Bind/consume only while EXECUTING (F-05)
  const notExecuting = await g.reservations.bindToObligation(approver, id, 6, 'PO-100', 1);
  assert.equal(notExecuting.code, 'CONFLICT');
  await moveTo(g, 'D1', v, 'RESERVED', approver);
  await moveTo(g, 'D1', v, 'EXECUTING', maker);
  const staleBind = await g.reservations.bindToObligation(approver, id, 6, 'PO-100', 99);
  assert.equal(staleBind.code, 'STALE_VERSION');
  const unrelatedBind = await g.reservations.bindToObligation(approver2, id, 6, 'PO-FAKE', 1);
  assert.equal(unrelatedBind.code, 'FORBIDDEN');

  const bound = await g.reservations.bindToObligation(approver, id, 6, 'PO-100', 1);
  assert.equal(bound.ok, true);
  assert.equal(bound.data.convertedBoundMinor, 6);
  assert.equal(bound.data.heldUnboundMinor, 4);

  const c1 = await g.reservations.consume(approver, id, 4, 2, 'idem-cons-1');
  const c2 = await g.reservations.consume(approver, id, 4, 2, 'idem-cons-1');
  assert.equal(c1.ok, true);
  assert.deepEqual(c2, c1);
  // Same key, different payload is a conflict, not a silent replay (previously returned ok)
  const c3 = await g.reservations.consume(approver, id, 4, 99, 'idem-cons-1');
  assert.equal(c3.code, 'CONFLICT');
  assert.equal(c1.data.consumedActualMinor, 4);

  const noReason = await g.reservations.cancelUnbound(approver, id, 3, '');
  assert.equal(noReason.code, 'VALIDATION_ERROR');
  const cancelled = await g.reservations.cancelUnbound(approver, id, 3, 'Scope reduced');
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.data.heldUnboundMinor, 0);
  assert.equal(cancelled.data.releasedMinor, 4);
  assert.equal(cancelled.data.convertedBoundMinor, 2);
  assert.equal(await free('CASH:TEST'), 4);

  const events = g.reservationStore.ledgerEvents(T).map((e) => e.eventType).sort();
  assert.deepEqual(events, ['BOUND', 'CONSUMED', 'RELEASED', 'RESERVED']);
});

test('Phase 4 M16: unprovisioned tenant fails closed', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const v = await submitDecision(g, 'D1');
  await approveDecision(g, 'D1', v);
  const res = await g.reservations.reserveResources(approver, { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1 }] });
  assert.equal(res.code, 'UNAVAILABLE');
});

// ------------------------------------------------------------------------------------------
// M17 — lifecycle (A4) & M18
// ------------------------------------------------------------------------------------------
test('Phase 4 M17: role, version and stage guards; caller-asserted prerequisites are ignored', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 10 });
  const v = await submitDecision(g, 'C', { lifecycle: false });
  const lc = g.lifecycle;

  const byViewer = await lc.transition(viewer, { decisionId: 'C', decisionVersion: v, targetStage: 'SUBMITTED' }, 0);
  assert.equal(byViewer.code, 'FORBIDDEN');
  for (const targetStage of ['EXECUTING', 'RESERVED', 'VERIFIED', 'APPROVED_PENDING_RESERVE']) {
    const skip = await lc.transition({ ...approver, roles: ['MAKER', 'CHECKER', 'APPROVER'] }, { decisionId: 'C', decisionVersion: v, targetStage, hasActiveReservation: true }, 0);
    assert.equal(skip.code, 'CONFLICT', `DRAFT -> ${targetStage} must be an illegal transition`);
  }

  const byOther = await lc.transition({ ...checker, roles: ['MAKER'] }, { decisionId: 'C', decisionVersion: v, targetStage: 'SUBMITTED' }, 0);
  assert.equal(byOther.code, 'FORBIDDEN');
  const sub = await lc.transition(maker, { decisionId: 'C', decisionVersion: v, targetStage: 'SUBMITTED' }, 0);
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const stale = await lc.transition(maker, { decisionId: 'C', decisionVersion: v, targetStage: 'EVALUATING' }, 0);
  assert.equal(stale.code, 'STALE_VERSION');
  // An unrelated MAKER cannot drive someone else's decision (F-05)
  const otherMaker = await lc.transition({ ...checker, actorAccountId: 'u-other', roles: ['MAKER'] }, { decisionId: 'C', decisionVersion: v, targetStage: 'EVALUATING' }, 1);
  assert.equal(otherMaker.code, 'FORBIDDEN');
  assert.equal((await lc.transition(maker, { decisionId: 'C', decisionVersion: v, targetStage: 'EVALUATING' }, 1)).ok, true);

  const reviewNoCtl = await lc.transition(checker, { decisionId: 'C', decisionVersion: v, targetStage: 'REVIEW' }, 2);
  assert.equal(reviewNoCtl.code, 'INCOMPLETE');
  g.collisionReports.set(`C:v${v}`, FEASIBLE_COLLISION_REPORT);
  g.latestAnalyses.set(`C:v${v}`, feasibleAnalysisFixture('C', v));
  assert.equal((await g.controls.evaluateAndRecord(checker, 'C', v)).ok, true);
  assert.equal((await lc.transition(checker, { decisionId: 'C', decisionVersion: v, targetStage: 'REVIEW' }, 2)).ok, true);
  const pendingNoCheck = await lc.transition(checker, { decisionId: 'C', decisionVersion: v, targetStage: 'PENDING_APPROVAL' }, 3);
  assert.equal(pendingNoCheck.code, 'INCOMPLETE');
  assert.equal((await g.approvals.recordCheck(checker, { decisionId: 'C', decisionVersion: v, expiresAt: '2027-01-31T00:00:00.000Z' })).ok, true);
  assert.equal((await lc.transition(checker, { decisionId: 'C', decisionVersion: v, targetStage: 'PENDING_APPROVAL' }, 3)).ok, true);

  const notApproved = await lc.transition(approver, { decisionId: 'C', decisionVersion: v, targetStage: 'APPROVED_PENDING_RESERVE' }, 4);
  assert.equal(notApproved.code, 'INCOMPLETE');
  await setTestAuthority(g, approver);
  assert.equal((await g.approvals.approve(approver, { decisionId: 'C', decisionVersion: v }, 1)).ok, true);
  assert.equal((await lc.transition(approver, { decisionId: 'C', decisionVersion: v, targetStage: 'APPROVED_PENDING_RESERVE' }, 4)).ok, true);

  // RESERVED requires a real M16 reservation; an asserted flag does nothing
  const noHold = await lc.transition(approver, { decisionId: 'C', decisionVersion: v, targetStage: 'RESERVED', hasActiveReservation: true }, 5);
  assert.equal(noHold.code, 'FORBIDDEN');

  // External Jira "Approved" before clearance -> MISMATCH, no stage change (T-M17-05)
  const jira = await lc.recordExternalJiraMove(maker, 'C', 'Approved');
  assert.equal(jira.data.externalJiraSyncState, 'MISMATCH');
  assert.equal(jira.data.stage, 'APPROVED_PENDING_RESERVE');

  const hold = await g.reservations.reserveResources(approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 }] });
  assert.equal(hold.ok, true, JSON.stringify(hold));
  assert.equal((await lc.transition(approver, { decisionId: 'C', decisionVersion: v, targetStage: 'RESERVED' }, 6)).ok, true);
  assert.equal((await lc.transition(maker, { decisionId: 'C', decisionVersion: v, targetStage: 'EXECUTING' }, 7)).ok, true);

  const hist = await lc.getHistory(viewer, 'C');
  assert.deepEqual(hist.data.map((e) => e.toStage), [
    'SUBMITTED', 'EVALUATING', 'REVIEW', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE', 'APPROVED_PENDING_RESERVE', 'RESERVED', 'EXECUTING',
  ]);
});

test('Phase 4 M18: execution workflow reads the stage from M17; a caller-asserted stage is ignored', async () => {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 10 });
  const v = await submitDecision(g, 'C');
  await approveDecision(g, 'C', v);

  const wfBlocked = await generateExecutionWorkflow(approver, g.lifecycleReader, { decisionId: 'C', decisionVersion: v, currentStage: 'RESERVED', projectKey: 'KAN' });
  assert.equal(wfBlocked.code, 'FORBIDDEN');

  assert.equal((await g.reservations.reserveResources(approver, { decisionId: 'C', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 10 }] })).ok, true);
  await moveTo(g, 'C', v, 'RESERVED', approver);
  const wrongVersion = await generateExecutionWorkflow(approver, g.lifecycleReader, { decisionId: 'C', decisionVersion: v + 1, projectKey: 'KAN' });
  assert.equal(wrongVersion.code, 'FORBIDDEN');
  const wfOk = await generateExecutionWorkflow(approver, g.lifecycleReader, { decisionId: 'C', decisionVersion: v, projectKey: 'KAN' });
  assert.equal(wfOk.ok, true, JSON.stringify(wfOk));
  assert.equal(wfOk.data.tasks.length, 6);
  assert.equal(wfOk.data.outboxEvents[0].event.idempotencyKey, `C:v${v}:confirm-demand`);
});
