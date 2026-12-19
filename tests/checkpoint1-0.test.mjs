// Checkpoint 1.0 (DEC-007) — regression tests for the safeguards approved in the Phase-plan review:
//   decision 1  forecast bias = mean(actual − prediction); safeguards accepted
//   decision 2/I  three distinct people per rule version (approver, technical validator, activator)
//   decision 3/K  approved parameter change ⇒ NEEDS_REVALIDATION; independent checker revalidates
//   decision 4  D05 outstandingMinor is not assumed to be the PO value
//   decision 5  D06 rows are not assumed to be confirmed orders
//   decision 6  no universal SOFT safety-stock default
//   returned inventory tracked as pending treatment (Swetha, question H)
// Every rule snapshot comes from an isolated test registry; nothing is activated for production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { BusinessRuleRegistryService } from '../dist/src/governance/business-rule-registry.js';
import { ALL_BUSINESS_RULES } from '../dist/src/engines/registry.js';
import {
  ParameterRegistryService, PARAMETER_CATALOGUE, POLICY_EPOCH_ID, StorePolicyEpochReader, classifyDemandConfirmation, twinSettingsReader, resolveSafetyStockPolicy,
} from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { StoreRevalidationTargets } from '../dist/src/lifecycle/lifecycle-reader.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { reconcilePurchaseOrders } from '../dist/src/engines/finance/po-reconciliation.js';
import { computeGrossProfit } from '../dist/src/engines/finance/m07-gross-profit.js';
import { evaluateForecastModel } from '../dist/src/engines/forecast/m10-forecasting.js';
import { classifyStockOut, stockOutAllowsProceeding } from '../dist/src/engines/operations/m08-stockout.js';
import { SYNTHETIC_CSV_D06_SALES_DEMAND } from '../dist/fixtures/day1-inr-paise.js';
import { testRuleSnapshot, testActivationMode } from './helpers/rules.mjs';
import { T, approveDecision, approver, buildGovernance, checker, draftInput, maker, moveTo, persistAnalysisRecord, ruleOwner, ruleOwner2, submitDecision } from './helpers/governance.mjs';

const L = 10_000_000;
const { snapshot: RULES } = await testRuleSnapshot('t-c10', ['BL01', 'BL02', 'BL06']);

// ------------------------------------------------------------------------------------------
// Decision 2 / I — three distinct people per rule version
// ------------------------------------------------------------------------------------------
async function ruleRegistry() {
  const catalogue = Object.fromEntries(ALL_BUSINESS_RULES.map((r) => [r, ['V-test']]));
  const store = new InMemoryTenantStore('rules');
  return { store, reg: new BusinessRuleRegistryService(store, new InMemoryTenantStore('rules-h'), catalogue, testActivationMode('ENHANCED_THREE_PERSON')) };
}
const person = (id, roles) => ({ tenantId: 't-r', actorAccountId: id, roles });
/** BL04 depends on BL01 and BL02: approve (swetha) and activate (third) those first. */
async function activateDependencies(reg) {
  for (const ruleId of ['BL01', 'BL02']) {
    const a = await reg.recordDecision(person('swetha', ['BUSINESS_RULE_OWNER']), { ruleId, ruleVersion: 'V-test', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);
    assert.equal(a.ok, true, JSON.stringify(a));
    const act = await reg.activate(person('third', ['BUSINESS_RULE_OWNER']), { ruleId, ruleVersion: 'V-test', evidenceRef: 'e' }, a.data.recordVersion);
    assert.equal(act.ok, true, JSON.stringify(act));
  }
}

test('DEC-007 I: the business approver cannot activate; neither can the technical validator, even holding BUSINESS_RULE_OWNER', async () => {
  const { reg } = await ruleRegistry();
  const approverP = person('swetha', ['BUSINESS_RULE_OWNER']);
  const dual = person('dual', ['BUSINESS_RULE_OWNER', 'TECHNICAL_OWNER']); // one person, both roles
  const third = person('third', ['BUSINESS_RULE_OWNER']);
  await activateDependencies(reg);
  const a = await reg.recordDecision(approverP, { ruleId: 'BL04', ruleVersion: 'V-test', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);
  assert.equal(a.ok, true, JSON.stringify(a));
  const t = await reg.recordTechnicalAcceptance(dual, { ruleId: 'BL04', ruleVersion: 'V-test', verificationRef: 'TEST' }, a.data.recordVersion);
  assert.equal(t.ok, true, JSON.stringify(t));
  const v = t.data.recordVersion;

  assert.equal((await reg.activate(approverP, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v)).code, 'FORBIDDEN');
  assert.equal((await reg.activate(dual, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v)).code, 'FORBIDDEN');
  assert.equal((await reg.loadSnapshot('t-r')).has('BL04'), false);

  const ok = await reg.activate(third, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual([ok.data.decidedBy, ok.data.technicalAcceptedBy, ok.data.activatedBy], ['swetha', 'dual', 'third']);
  assert.equal((await reg.loadSnapshot('t-r')).has('BL04'), true);
});

test('DEC-007 I: a stored record whose activator equals the approver or validator is never treated as active', async () => {
  const { store, reg } = await ruleRegistry();
  await activateDependencies(reg);
  assert.equal((await reg.loadSnapshot('t-r')).has('BL02'), true);
  // Simulate a record written outside the service (or by a defective path).
  const bl02 = await store.get('t-r', 'BL02');
  await store.put('t-r', { ...bl02, recordVersion: bl02.recordVersion + 1, activatedBy: 'swetha' }, bl02.recordVersion);
  assert.equal((await reg.loadSnapshot('t-r')).has('BL02'), false);
  await store.put('t-r', { ...bl02, recordVersion: bl02.recordVersion + 2 }, bl02.recordVersion + 1); // restore for BL04

  const b = await reg.recordDecision(person('swetha', ['BUSINESS_RULE_OWNER']), { ruleId: 'BL04', ruleVersion: 'V-test', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);
  const tb = await reg.recordTechnicalAcceptance(person('varunn', ['TECHNICAL_OWNER']), { ruleId: 'BL04', ruleVersion: 'V-test', verificationRef: 'TEST' }, b.data.recordVersion);
  const okb = await reg.activate(person('third', ['BUSINESS_RULE_OWNER']), { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, tb.data.recordVersion);
  assert.equal(okb.ok, true, JSON.stringify(okb));
  await store.put('t-r', { ...okb.data, recordVersion: okb.data.recordVersion + 1, activatedBy: 'varunn' }, okb.data.recordVersion);
  assert.equal((await reg.loadSnapshot('t-r')).has('BL04'), false);
});

// ------------------------------------------------------------------------------------------
// Decision 1 — bias sign and accepted safeguards
// ------------------------------------------------------------------------------------------
test('DEC-007 1: forecast bias is mean(actual − prediction): under-forecasting is positive', () => {
  const start = Date.parse('2026-05-18T00:00:00Z');
  const observations = Array.from({ length: 30 }, (_, i) => ({
    weekStart: new Date(start + i * 7 * 86400000).toISOString().slice(0, 10),
    qty: i < 24 ? 10 : 20, // flat training history, then demand doubles in the 6 test weeks
    source: 'SYNTHETIC',
  }));
  const r = evaluateForecastModel({ observations, settings: { minimumHistoryWeeks: 26, testWeeks: 6 }, approvedRules: RULES });
  assert.equal(r.ok, true, JSON.stringify(r));
  const naive = r.data.models.find((m) => m.model === 'NAIVE' || m.model === 'naive') ?? r.data.models[0];
  assert.equal(naive.metrics.bias, 10); // actual 20 − prediction 10
  assert.ok(r.data.models.every((m) => m.metrics.bias > 0));
  for (const key of ['forecast.testWindow', 'forecast.trainingWindow']) {
    const def = PARAMETER_CATALOGUE.find((d) => d.key === key);
    assert.ok(!JSON.stringify(def).includes('to confirm'), key);
  }
});

// ------------------------------------------------------------------------------------------
// Decision 3 / K — NEEDS_REVALIDATION after an approved parameter change
// ------------------------------------------------------------------------------------------
async function revalidationHarness() {
  const g = await buildGovernance({ rules: ['BL01', 'BL02', 'BL04'] });
  const passportStore = new InMemoryTenantStore('passport');
  const reg = new ParameterRegistryService(
    new InMemoryTenantStore('params'),
    new InMemoryTenantStore('params-h'),
    new StoreRevalidationTargets(g.lifecycleStore, g.decisionReader),
    new DecisionPassportService(passportStore),
    g.policyEpochStore,
  );
  const changeParameter = async (value) => {
    const cur = await reg.resolve(T, 'stock.planningHorizon');
    const existing = (await reg.listParameters(ruleOwner)).data.find((e) => e.definition.key === 'stock.planningHorizon').settings[0];
    const p = await reg.proposeChange(ruleOwner, { key: 'stock.planningHorizon', value: { kind: 'DURATION', duration: { amount: value, unit: 'WEEKS' } }, reason: 'r', evidenceRef: 'e' }, existing?.recordVersion ?? 0);
    assert.equal(p.ok, true, JSON.stringify(p) + JSON.stringify(cur));
    const a = await reg.approveChange(ruleOwner2, { key: 'stock.planningHorizon' }, p.data.recordVersion);
    assert.equal(a.ok, true, JSON.stringify(a));
    return a.data;
  };
  return { g, reg, passportStore, changeParameter };
}

test('DEC-007 3: each approved parameter change advances the policy epoch in the same write', async () => {
  const { g, reg, changeParameter } = await revalidationHarness();
  assert.equal(await g.policyEpochStore.get(T, POLICY_EPOCH_ID), null);
  await changeParameter(3);
  await changeParameter(4);
  const epoch = await g.policyEpochStore.get(T, POLICY_EPOCH_ID);
  assert.equal(epoch.epoch, 2);
  assert.equal(epoch.lastChange.approvedBy, ruleOwner2.actorAccountId);
  assert.equal(epoch.lastChange.settingId, 'stock.planningHorizon:ORG');
  // a proposal alone (not approved) does not advance it
  const existing = (await reg.listParameters(ruleOwner)).data.find((e) => e.definition.key === 'stock.planningHorizon').settings[0];
  await reg.proposeChange(ruleOwner, { key: 'stock.planningHorizon', value: { kind: 'DURATION', duration: { amount: 5, unit: 'WEEKS' } }, reason: 'r', evidenceRef: 'e' }, existing.recordVersion);
  assert.equal((await g.policyEpochStore.get(T, POLICY_EPOCH_ID)).epoch, 2);
});

test('DEC-007 3/K + Swetha 2026-12-18: an affecting policy change blocks reservation and further execution until an independent checker revalidates against a persisted analysis', async () => {
  const { g, passportStore, changeParameter } = await revalidationHarness();
  await g.reservationStore.provisionPool({ tenantId: T, resourceKey: 'CASH:BANK1', version: 1, freeMinor: 10_000 });
  const v = await submitDecision(g, 'D1');
  assert.equal((await g.lifecycleStore.get(T, 'D1')).validatedPolicyEpoch, 0);
  await approveDecision(g, 'D1', v);
  const approval = await g.approvals.getApproval(T, 'D1', v);
  assert.equal((await g.lifecycle.getRevalidationStatus(checker, 'D1')).data.status, 'CURRENT');

  await changeParameter(3);
  const status = await g.lifecycle.getRevalidationStatus(checker, 'D1');
  assert.deepEqual([status.data.status, status.data.validatedPolicyEpoch, status.data.currentPolicyEpoch], ['NEEDS_REVALIDATION', 0, 1]);
  assert.deepEqual(status.data.affectingChanges.map((c) => c.settingId), ['stock.planningHorizon:ORG']);
  // Passport event and approval are kept
  assert.ok((await passportStore.listByTenant(T)).some((e) => e.decisionId === 'D1' && e.eventType === 'POLICY_PARAMETER_CHANGED_REVALIDATION_REQUIRED'));
  assert.deepEqual(await g.approvals.getApproval(T, 'D1', v), approval);

  // M16 reservation and the M17 move to RESERVED are both blocked
  const req = { decisionId: 'D1', decisionVersion: v, allocations: [{ resourceKey: 'CASH:BANK1', amountMinor: 1000 }] };
  const reserveBlocked = await g.reservations.reserveResources(approver, req);
  assert.equal(reserveBlocked.code, 'CONFLICT', JSON.stringify(reserveBlocked));
  assert.match(reserveBlocked.issues[0].message, /NEEDS_REVALIDATION/);
  const lc = await g.lifecycleStore.get(T, 'D1');
  const blocked = await g.lifecycle.transition(approver, { decisionId: 'D1', decisionVersion: v, targetStage: 'RESERVED' }, lc.recordVersion);
  assert.equal(blocked.code, 'CONFLICT');
  assert.match(blocked.issues[0].message, /NEEDS_REVALIDATION/);

  // the analysis reference must be a persisted, complete run of this version under the current epoch
  await persistAnalysisRecord(g, { analysisId: 'an-D1-v-old', decisionId: 'D1', decisionVersion: v, policyEpoch: 0 });
  await persistAnalysisRecord(g, { analysisId: 'an-D1-other', decisionId: 'D9', decisionVersion: v, policyEpoch: 1 });
  await persistAnalysisRecord(g, { analysisId: 'an-D1-inc', decisionId: 'D1', decisionVersion: v, policyEpoch: 1, status: 'INCOMPLETE' });
  await persistAnalysisRecord(g, { analysisId: 'an-D1-e1', decisionId: 'D1', decisionVersion: v, policyEpoch: 1 });
  const rv = (actor, extra = {}) => g.lifecycle.recordRevalidation(actor, { decisionId: 'D1', decisionVersion: v, analysisRef: 'an-D1-e1', policyEpoch: 1, ...extra }, lc.recordVersion);
  assert.equal((await rv(approver)).code, 'FORBIDDEN'); // CHECKER role required
  assert.equal((await rv({ ...maker, roles: ['MAKER', 'CHECKER'] })).code, 'FORBIDDEN'); // maker is not independent
  assert.equal((await rv(checker, { analysisRef: '  ' })).code, 'VALIDATION_ERROR');
  assert.equal((await rv(checker, { policyEpoch: 0 })).code, 'STALE_VERSION');
  assert.equal((await rv(checker, { decisionVersion: v + 1 })).code, 'STALE_VERSION');
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D1', decisionVersion: v, analysisRef: 'an-D1-e1', policyEpoch: 1 }, lc.recordVersion - 1)).code, 'STALE_VERSION');
  assert.equal((await rv(checker, { analysisRef: 'analysis:D1:v1:typed-by-hand' })).code, 'NOT_FOUND'); // not persisted
  assert.equal((await rv(checker, { analysisRef: 'an-D1-other' })).code, 'CONFLICT'); // another decision
  assert.equal((await rv(checker, { analysisRef: 'an-D1-v-old' })).code, 'STALE_VERSION'); // older epoch
  assert.equal((await rv(checker, { analysisRef: 'an-D1-inc' })).code, 'INCOMPLETE');

  const ok = await rv(checker);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.data.stage, 'APPROVED_PENDING_RESERVE'); // stage unchanged
  assert.deepEqual(
    { ...ok.data.revalidation, validatedAt: undefined },
    { checkerActorId: checker.actorAccountId, analysisRef: 'an-D1-e1', validatedAt: undefined, decisionVersion: v, policyEpoch: 1 },
  );
  assert.ok(ok.data.revalidation.validatedAt);
  assert.equal((await g.lifecycle.getRevalidationStatus(checker, 'D1')).data.status, 'CURRENT');
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D1', decisionVersion: v, analysisRef: 'an-D1-e1', policyEpoch: 1 }, ok.data.recordVersion)).code, 'CONFLICT');
  const hist = (await g.lifecycle.getHistory(checker, 'D1')).data;
  assert.equal(hist.at(-1).eventKind, 'REVALIDATION');
  assert.equal(hist.at(-1).byActorId, checker.actorAccountId);

  const reserved = await g.reservations.reserveResources(approver, req);
  assert.equal(reserved.ok, true, JSON.stringify(reserved));
  const lineId = reserved.data[0].reservationId;
  await moveTo(g, 'D1', v, 'RESERVED', approver);
  // a further change after reservation blocks EXECUTING
  await changeParameter(4);
  const lc2 = await g.lifecycleStore.get(T, 'D1');
  const exec = await g.lifecycle.transition(approver, { decisionId: 'D1', decisionVersion: v, targetStage: 'EXECUTING' }, lc2.recordVersion);
  assert.equal(exec.code, 'CONFLICT');
  await persistAnalysisRecord(g, { analysisId: 'an-D1-e2', decisionId: 'D1', decisionVersion: v, policyEpoch: 2 });
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D1', decisionVersion: v, analysisRef: 'an-D1-e2', policyEpoch: 2 }, lc2.recordVersion)).ok, true);
  await moveTo(g, 'D1', v, 'EXECUTING', approver);
  const bound = await g.reservations.bindToObligation(approver, lineId, 400, 'PO-1', 1);
  assert.equal(bound.ok, true, JSON.stringify(bound));

  // Swetha 2026-12-18: the unexecuted remainder of an executing decision is revalidated too
  assert.equal((await g.lifecycle.getRevalidationStatus(checker, 'D1')).data.status, 'CURRENT');
  await changeParameter(5);
  assert.equal((await g.lifecycle.getRevalidationStatus(checker, 'D1')).data.status, 'NEEDS_REVALIDATION');
  const bind2 = await g.reservations.bindToObligation(approver, lineId, 100, 'PO-2', bound.data.recordVersion);
  assert.equal(bind2.code, 'CONFLICT');
  assert.match(bind2.issues[0].message, /NEEDS_REVALIDATION/);
  const consumeBlocked = await g.reservations.consume(approver, lineId, 400, bound.data.recordVersion);
  assert.equal(consumeBlocked.code, 'CONFLICT');
  const lc3 = await g.lifecycleStore.get(T, 'D1');
  const partial = await g.lifecycle.transition(maker, { decisionId: 'D1', decisionVersion: v, targetStage: 'PARTIALLY_EXECUTED' }, lc3.recordVersion);
  assert.equal(partial.code, 'CONFLICT');
  assert.match(partial.issues[0].message, /NEEDS_REVALIDATION/);
  // nothing was consumed or rebound while blocked
  assert.deepEqual(
    [(await g.reservationStore.getLine(T, lineId)).convertedBoundMinor, (await g.reservationStore.getLine(T, lineId)).consumedActualMinor],
    [400, 0],
  );
  await persistAnalysisRecord(g, { analysisId: 'an-D1-e3', decisionId: 'D1', decisionVersion: v, policyEpoch: 3 });
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D1', decisionVersion: v, analysisRef: 'an-D1-e3', policyEpoch: 3 }, lc3.recordVersion)).ok, true);
  assert.equal((await g.reservations.consume(approver, lineId, 400, bound.data.recordVersion)).ok, true);
  await moveTo(g, 'D1', v, 'PARTIALLY_EXECUTED', maker);
});

test('Swetha 2026-12-18: only decisions affected by a change are revalidated (scope targeting); NONE-class settings revalidate nothing', async () => {
  const { g, reg, passportStore } = await revalidationHarness();
  const vA = await submitDecision(g, 'DA'); // supplier SUP-A, sku RM-001
  const vB = await submitDecision(g, 'DB');
  // DB is moved to a different supplier and SKU by the maker before submission
  const dbRec = await g.decStore.get(T, 'DB');
  const edited = await g.decisions.createOrUpdateDraft(maker, { ...draftInput('DB'), supplierId: 'SUP-B', sku: 'RM-999' }, dbRec.recordVersion);
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const subB = await g.decisions.submitDecision(maker, 'DB', edited.version);
  await moveTo(g, 'DB', vB, 'REJECTED', checker);
  await moveTo(g, 'DB', vB, 'DRAFT', maker);
  await moveTo(g, 'DB', subB.data.recordVersion, 'SUBMITTED', maker);

  const approve = async (key, value, scope) => {
    const existing = (await reg.listParameters(ruleOwner)).data.find((e) => e.definition.key === key).settings.find((st) => JSON.stringify(st.scope ?? {}) === JSON.stringify(scope ?? {}));
    const p = await reg.proposeChange(ruleOwner, { key, value, scope, reason: 'r', evidenceRef: 'TEST-FIXTURE' }, existing?.recordVersion ?? 0);
    assert.equal(p.ok, true, JSON.stringify(p));
    const a = await reg.approveChange(ruleOwner2, { key, scope }, p.data.recordVersion);
    assert.equal(a.ok, true, JSON.stringify(a));
  };
  const statusOf = async (id) => (await g.lifecycle.getRevalidationStatus(checker, id)).data.status;

  // SKU-scoped change: only the RM-001 decision
  await approve('stock.planningHorizon', { kind: 'DURATION', duration: { amount: 6, unit: 'WEEKS' } }, { sku: 'RM-001' });
  assert.deepEqual([await statusOf('DA'), await statusOf('DB')], ['NEEDS_REVALIDATION', 'CURRENT']);
  // supplier-scoped exposure setting (TEST FIXTURE value, not a business limit): only SUP-B
  await approve('counterparty.decisionExposureLimit', { kind: 'MONEY', amountMinor: '100000', currency: 'INR' }, { counterpartyId: 'SUPPLIER.SUP-B' });
  assert.deepEqual([await statusOf('DA'), await statusOf('DB')], ['NEEDS_REVALIDATION', 'NEEDS_REVALIDATION']);
  const passportFor = async (id) => (await passportStore.listByTenant(T)).filter((e) => e.decisionId === id).length;
  assert.deepEqual([await passportFor('DA'), await passportFor('DB')], [1, 1]);
  // a governance setting (revalidation NONE) affects no decision and writes no passport event
  await approve('governance.ruleActivationMode', { kind: 'ENUM', value: 'ENHANCED_THREE_PERSON' }, undefined);
  assert.deepEqual([await passportFor('DA'), await passportFor('DB')], [1, 1]);
  const st = (await g.lifecycle.getRevalidationStatus(checker, 'DA')).data;
  assert.deepEqual(st.affectingChanges.map((c) => c.settingId), ['stock.planningHorizon:SKU.RM-001']);
  assert.equal(st.currentPolicyEpoch, 3);
  assert.ok(vA >= 1);
});

test('Revalidation race: a gated move whose policy epoch changes before commit is refused (check-only write)', async () => {
  const { g, changeParameter } = await revalidationHarness();
  await changeParameter(3);
  const reader = new StorePolicyEpochReader(g.policyEpochStore);
  const head = await reader.headCheck(T);
  assert.equal(head.epoch, 1);
  await changeParameter(4); // the epoch moves between read and commit
  const probe = { tenantId: T, id: 'probe', schemaVersion: 1, recordVersion: 1, createdAt: 'x', actorId: 'a', sourceRef: 's' };
  const probeStore = new InMemoryTenantStore('probe');
  await assert.rejects(probeStore.putAtomic(T, [{ store: probeStore, record: probe, expectedVersion: 0 }, head.check]), /STALE|version/i);
  assert.equal(await probeStore.get(T, 'probe'), null); // nothing written
  const fresh = await reader.headCheck(T);
  await probeStore.putAtomic(T, [{ store: probeStore, record: probe, expectedVersion: 0 }, fresh.check]);
  assert.equal((await probeStore.get(T, 'probe')).id, 'probe');
  assert.equal((await g.policyEpochStore.get(T, POLICY_EPOCH_ID)).epoch, 2); // the check wrote nothing
});

test('DEC-007 K: a materially changed decision is not revalidated; it is resubmitted, captures the new epoch and is approved again', async () => {
  const { g, changeParameter } = await revalidationHarness();
  const v1 = await submitDecision(g, 'D2');
  await changeParameter(3);
  const lc0 = await g.lifecycleStore.get(T, 'D2');
  await persistAnalysisRecord(g, { analysisId: 'an-D2-v1', decisionId: 'D2', decisionVersion: v1, policyEpoch: 1 });
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D2', decisionVersion: v1, analysisRef: 'an-D2-v1', policyEpoch: 1 }, lc0.recordVersion)).ok, true);
  // the maker edits the decision (a new M05 version) — revalidation of the old version is refused
  const draft = await g.decisions.createOrUpdateDraft(maker, draftInput('D2', { quantity: '2' }), (await g.decStore.get(T, 'D2')).recordVersion);
  assert.equal(draft.ok, true, JSON.stringify(draft));
  const lc = await g.lifecycleStore.get(T, 'D2');
  assert.equal((await g.lifecycle.recordRevalidation(checker, { decisionId: 'D2', decisionVersion: v1, analysisRef: 'a', policyEpoch: 1 }, lc.recordVersion)).code, 'STALE_VERSION');
  // resubmission path: the checker rejects the pinned version, the maker resubmits the new one,
  // which is validated under the current epoch and must go through check and approval again
  const sub = await g.decisions.submitDecision(maker, 'D2', draft.version);
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const v2 = sub.data.recordVersion;
  await moveTo(g, 'D2', v1, 'REJECTED', checker);
  await moveTo(g, 'D2', v1, 'DRAFT', maker);
  await moveTo(g, 'D2', v2, 'SUBMITTED', maker);
  const rec = await g.lifecycleStore.get(T, 'D2');
  assert.deepEqual([rec.decisionVersion, rec.validatedPolicyEpoch, rec.revalidation], [v2, 1, undefined]);
  assert.equal((await g.lifecycle.getRevalidationStatus(checker, 'D2')).data.status, 'CURRENT');
  assert.equal(await g.approvals.getApproval(T, 'D2', v2), null); // no approval carried to the new version
});

// ------------------------------------------------------------------------------------------
// Decision 4 — the D05 amount is not assumed to be the PO value
// ------------------------------------------------------------------------------------------
test('DEC-007 4: an unconfirmed PO value with matched invoices leaves uninvoiced, claim and over-invoicing unknown', () => {
  const inv = { invoiceId: 'I1', poId: 'PO-1', supplierId: 'S', invoiceAmountMinor: 12 * L, paidMinor: 2 * L, outstandingMinor: 10 * L, currency: 'INR', sourceRef: 't' };
  const r = reconcilePurchaseOrders([{ poId: 'PO-1', amountMinor: 10 * L, valueConfirmed: false, currency: 'INR', sourceRefs: ['d05'] }], [inv]);
  const line = r.lines[0];
  assert.deepEqual([line.uninvoicedMinor, line.claimMinor, line.overInvoicedMinor, line.poAmountMinor], [null, null, null, null]);
  assert.equal(line.payableMinor, 10 * L); // interpretation-independent
  assert.equal(line.sourceAmountMinor, 10 * L);
  const kinds = r.exceptions.map((e) => e.kind);
  assert.ok(kinds.includes('PO_VALUE_UNCONFIRMED'));
  assert.ok(!kinds.includes('OVER_INVOICED')); // not derivable without a confirmed value

  const confirmed = reconcilePurchaseOrders([{ poId: 'PO-1', amountMinor: 10 * L, valueConfirmed: true, currency: 'INR', sourceRefs: ['x'] }], [inv]).lines[0];
  assert.deepEqual([confirmed.uninvoicedMinor, confirmed.claimMinor, confirmed.overInvoicedMinor], [0, 10 * L, 2 * L]);

  // nothing invoiced: both readings agree, so the commitment is known and no exception is raised
  const none = reconcilePurchaseOrders([{ poId: 'PO-2', amountMinor: 7 * L, valueConfirmed: false, currency: 'INR', sourceRefs: ['d05'] }], []);
  assert.deepEqual([none.lines[0].uninvoicedMinor, none.lines[0].claimMinor], [7 * L, 7 * L]);
  assert.equal(none.exceptions.length, 0);

  // aggregation: one unconfirmed line makes the whole PO unconfirmed
  const mixed = reconcilePurchaseOrders(
    [{ poId: 'PO-3', amountMinor: 5, valueConfirmed: true, currency: 'INR', sourceRefs: ['a'] }, { poId: 'PO-3', amountMinor: 5, valueConfirmed: false, currency: 'INR', sourceRefs: ['b'] }],
    [{ ...inv, invoiceId: 'I3', poId: 'PO-3', invoiceAmountMinor: 4, paidMinor: 0, outstandingMinor: 4 }],
  );
  assert.equal(mixed.lines[0].valueConfirmed, false);
  assert.equal(mixed.lines[0].claimMinor, null);
});

// ------------------------------------------------------------------------------------------
// Decision 5 — D06 confirmation is explicit or mapped, never assumed
// ------------------------------------------------------------------------------------------
test('DEC-007 5: classification of D06 confirmation (explicit, approved mapping, otherwise UNKNOWN)', () => {
  assert.equal(classifyDemandConfirmation(undefined, undefined), 'UNKNOWN');
  assert.equal(classifyDemandConfirmation('', undefined), 'UNKNOWN');
  assert.equal(classifyDemandConfirmation('yes', undefined), 'UNKNOWN');
  assert.equal(classifyDemandConfirmation('CONFIRMED', undefined), 'CONFIRMED');
  assert.equal(classifyDemandConfirmation('UNCONFIRMED', 'ROWS_ARE_CONFIRMED_ORDERS'), 'UNCONFIRMED');
  assert.equal(classifyDemandConfirmation(undefined, 'ROWS_ARE_CONFIRMED_ORDERS'), 'CONFIRMED');
  assert.equal(classifyDemandConfirmation(undefined, 'ROWS_ARE_UNCONFIRMED'), 'UNCONFIRMED');
  const def = PARAMETER_CATALOGUE.find((d) => d.key === 'demand.d06ConfirmationMapping');
  assert.equal(def.approvedDefault, undefined);
  assert.equal(def.whenUnset, 'NOT_CONFIGURED');
});

test('DEC-007 5 + Swetha 2026-12-18: DEMAND confirmation comes from the source or the approved mapping of THAT source; others stay UNKNOWN', async () => {
  const tenant = 't-d06';
  const mk = { tenantId: tenant, actorAccountId: 'u-maker', roles: ['MAKER'] };
  const ck = { tenantId: tenant, actorAccountId: 'u-checker', roles: ['CHECKER'] };
  const ro = { tenantId: tenant, actorAccountId: 'u-ro1', roles: ['BUSINESS_RULE_OWNER'] };
  const ro2 = { tenantId: tenant, actorAccountId: 'u-ro2', roles: ['BUSINESS_RULE_OWNER'] };
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const params = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('snaps'), ing, twinSettingsReader(() => params));

  const head = 'orderId,lineId,customerId,sku,locationId,pendingQty,unit,priceMinor,deliveryDate,collectionDate,confirmationStatus';
  const bad = await ing.stageCsvUpload(mk, { batchId: 'bad', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: `${head}\nSO-9,1,C,RM-001,WH1,1,EA,1,2026-12-21,2027-01-10,MAYBE` });
  assert.equal(bad.code, 'VALIDATION_ERROR');
  assert.deepEqual(bad.issues.map((i) => i.field), ['row:2.confirmationStatus']);

  const csv = `${head}\nSO-1,1,C,RM-001,WH1,100,EA,1,2026-12-21,2027-01-10,CONFIRMED\nSO-2,1,C,RM-001,WH1,50,EA,1,2026-12-22,2027-01-10,\nSO-3,1,C,RM-001,WH1,10,EA,1,2026-12-23,2027-01-10,UNCONFIRMED`;
  assert.equal((await ing.stageCsvUpload(mk, { batchId: 'b6', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: csv, sourceId: 'DEMO-OPEN-SO' })).ok, true);
  assert.equal((await ing.publishBatch(ck, 'b6', 1)).ok, true);
  // a second, undesignated feed of the same report type
  const csv2 = `${head}\nSO-7,1,C,RM-001,WH1,5,EA,1,2026-12-22,2027-01-10,`;
  assert.equal((await ing.stageCsvUpload(mk, { batchId: 'b6x', reportType: 'D06_SALES_DEMAND', asOf: '2026-12-14', csvContent: csv2, sourceId: 'OTHER-FEED' })).ok, true);
  assert.equal((await ing.publishBatch(ck, 'b6x', 1)).ok, true);

  const conf = (snap) => Object.fromEntries(snap.positions.filter((p) => p.kind === 'DEMAND').map((p) => [p.resourceKey, [p.demandConfirmation, p.demandConfirmationSource]]));
  const s1 = await twin.publishSnapshot(ck, { snapshotId: 's1', asOf: '2026-12-14' });
  assert.equal(s1.ok, true, JSON.stringify(s1));
  assert.deepEqual(conf(s1.data), { 'DEMAND:SO-1:1': ['CONFIRMED', 'SOURCE'], 'DEMAND:SO-2:1': ['UNKNOWN', 'NONE'], 'DEMAND:SO-3:1': ['UNCONFIRMED', 'SOURCE'], 'DEMAND:SO-7:1': ['UNKNOWN', 'NONE'] });
  assert.equal(s1.data.demandConfirmationMappings, undefined);

  const p = await params.proposeChange(ro, { key: 'demand.d06ConfirmationMapping', value: { kind: 'ENUM', value: 'ROWS_ARE_CONFIRMED_ORDERS' }, scope: { sourceId: 'DEMO-OPEN-SO' }, reason: 'source ERP exports only confirmed orders', evidenceRef: 'DM-1' }, 0);
  assert.equal(p.ok, true, JSON.stringify(p));
  // proposal alone changes nothing
  assert.equal(conf((await twin.publishSnapshot(ck, { snapshotId: 's2', asOf: '2026-12-14' })).data)['DEMAND:SO-2:1'][0], 'UNKNOWN');
  assert.equal((await params.approveChange(ro2, { key: 'demand.d06ConfirmationMapping', scope: { sourceId: 'DEMO-OPEN-SO' } }, p.data.recordVersion)).ok, true);
  const s3 = await twin.publishSnapshot(ck, { snapshotId: 's3', asOf: '2026-12-14' });
  // explicit source statuses win; the mapping applies only to the designated source
  assert.deepEqual(conf(s3.data), { 'DEMAND:SO-1:1': ['CONFIRMED', 'SOURCE'], 'DEMAND:SO-2:1': ['CONFIRMED', 'APPROVED_MAPPING'], 'DEMAND:SO-3:1': ['UNCONFIRMED', 'SOURCE'], 'DEMAND:SO-7:1': ['UNKNOWN', 'NONE'] });
  assert.deepEqual(s3.data.demandConfirmationMappings.map((m) => [m.sourceId, m.value]), [['DEMO-OPEN-SO', 'ROWS_ARE_CONFIRMED_ORDERS']]);
  assert.match(s3.data.demandConfirmationMappings[0].settingRef, /policyVersion:1$/);
  // the synthetic fixture states confirmation explicitly
  assert.ok(SYNTHETIC_CSV_D06_SALES_DEMAND.split('\n')[0].split(',').includes('confirmationStatus'));
});

const stockBase = (extra = {}) => ({
  dataDate: '2026-12-14',
  planningHorizonEnd: '2027-01-04',
  openingStock: { qty: 100, verified: true },
  orders: [],
  baselineMovements: [],
  decisionId: 'D',
  decisionMovements: [],
  safetyStock: 0,
  safetyStockPolicy: 'SOFT',
  approvedRules: RULES,
  ...extra,
});

test('DEC-007 5: UNKNOWN-confirmation demand is uncertain demand, kept apart from required demand and disclosed', () => {
  const orders = [
    { orderId: 'C1', dueDate: '2026-12-20', qty: 60, confirmation: 'CONFIRMED' },
    { orderId: 'U1', dueDate: '2026-12-21', qty: 70, confirmation: 'UNKNOWN' },
    { orderId: 'N1', dueDate: '2026-12-22', qty: 5, confirmation: 'UNCONFIRMED' },
  ];
  const r = classifyStockOut(stockBase({ orders }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.requiredDemandUnits, 60);
  assert.equal(r.data.uncertainDemandUnits, 70);
  assert.deepEqual(r.data.unknownConfirmationOrderIdsExcluded, ['U1']);
  assert.deepEqual(r.data.unconfirmedOrderIdsExcluded, ['N1']);
  assert.ok(r.data.warnings.includes('UNKNOWN_CONFIRMATION_DEMAND_EXCLUDED'));
  // the legacy boolean shape is rejected, not silently read as confirmed
  assert.equal(classifyStockOut(stockBase({ orders: [{ orderId: 'X', dueDate: '2026-12-20', qty: 1, confirmed: true }] })).code, 'VALIDATION_ERROR');
});

// ------------------------------------------------------------------------------------------
// Decision 6 — no universal safety-stock default
// ------------------------------------------------------------------------------------------
test('DEC-007 6: an unconfigured safety-stock policy is reported; a decision-caused breach makes feasibility unavailable', async () => {
  const def = PARAMETER_CATALOGUE.find((d) => d.key === 'stock.safetyStockPolicy');
  assert.equal(def.approvedDefault, undefined);
  const draw = [{ eventId: 'X', date: '2026-12-16', kind: 'DEMAND', qty: 30, confirmed: true }];
  const breach = classifyStockOut(stockBase({ safetyStock: 80, safetyStockPolicy: undefined, decisionMovements: draw })).data;
  assert.equal(breach.classification, 'FEASIBILITY_UNAVAILABLE');
  assert.deepEqual(breach.reasons, ['SAFETY_POLICY_NOT_CONFIGURED']);
  const gate = stockOutAllowsProceeding(breach);
  assert.equal(gate.allowed, false);
  assert.match(gate.message, /not configured/);

  const noBreach = classifyStockOut(stockBase({ safetyStock: 10, safetyStockPolicy: undefined })).data;
  assert.equal(noBreach.classification, 'FEASIBLE');
  assert.ok(noBreach.warnings.includes('SAFETY_POLICY_NOT_CONFIGURED'));

  // a shortage the decision creates is still BLOCKED (the stronger finding is not hidden)
  const shortage = classifyStockOut(stockBase({ safetyStock: 80, safetyStockPolicy: undefined, orders: [{ orderId: 'C', dueDate: '2026-12-20', qty: 90, confirmation: 'CONFIRMED' }], decisionMovements: draw })).data;
  assert.equal(shortage.classification, 'BLOCKED');
  assert.ok(shortage.reasons.includes('CREATES_OR_WORSENS_SHORTAGE'));

  assert.equal(classifyStockOut(stockBase({ safetyStockPolicy: 'NONE' })).code, 'VALIDATION_ERROR');
});

// ------------------------------------------------------------------------------------------
// Returned inventory — Swetha 2026-12-18 (H): approved treatment, nothing assumed
// ------------------------------------------------------------------------------------------
const receipt = (txnId, date, qty, purchaseCostMinor) => ({
  kind: 'RECEIPT', txnId, date, qty, purchaseCostMinor,
  freight: { status: 'CONFIRMED_ZERO' }, purchaseDiscount: { status: 'CONFIRMED_ZERO' }, nonRecoverableTax: { status: 'CONFIRMED_ZERO' },
});
const sale = (txnId, date, qty, price) => ({ kind: 'SALE', txnId, date, qty, netUnitPriceMinor: price, returns: { status: 'CONFIRMED_ZERO' } });
const ret = (txnId, date, originalSaleTxnId, qty, condition = 'RESALEABLE', extra = {}) => ({ kind: 'RETURN', txnId, date, originalSaleTxnId, qty, condition, ...extra });

test('Returned inventory: an UNKNOWN condition stays pending and kept out of stock; non-resaleable needs a configured recoverable-value method', () => {
  const base = [receipt('R1', '2026-12-01', 10, 1000), sale('S1', '2026-12-02', 6, 300)];
  const clean = computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: base, approvedRules: RULES }).data;
  assert.equal(clean.available, true);
  assert.deepEqual(clean.returnedUnitsPendingTreatment, []);
  assert.equal(clean.engineVersion, 'm07-gp-v0.4');

  const unknown = computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: [...base, ret('RT1', '2026-12-03', 'S1', 2, 'UNKNOWN')], approvedRules: RULES });
  assert.equal(unknown.ok, true, JSON.stringify(unknown));
  assert.equal(unknown.data.available, false);
  assert.deepEqual(unknown.data.missing, ['RT1.returnCondition']);
  assert.equal(unknown.data.grossProfitMinor, null);
  assert.equal(unknown.data.closingInventoryQty, 4); // the 2 returned units are not silently restocked
  assert.deepEqual(unknown.data.returnedUnitsPendingTreatment, [{ txnId: 'RT1', originalSaleTxnId: 'S1', qty: 2, condition: 'UNKNOWN' }]);

  // non-resaleable without a configured method: GP unavailable, nothing written down by assumption
  const noMethod = computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: [...base, ret('RT1', '2026-12-03', 'S1', 2, 'NON_RESALEABLE')], approvedRules: RULES }).data;
  assert.equal(noMethod.available, false);
  assert.deepEqual(noMethod.missing, ['returns.recoverableValueMethod']);
  assert.equal(noMethod.closingInventoryQty, 4);
  assert.equal(noMethod.quarantinedInventory.qty, 0);

  const bad = (txns) => computeGrossProfit({ openingInventory: { qty: 0, costMinor: 0 }, transactions: txns, approvedRules: RULES }).code;
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S1', 7)]), 'VALIDATION_ERROR'); // more than sold
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S1', 4), ret('RT2', '2026-12-04', 'S1', 3)]), 'VALIDATION_ERROR'); // cumulative
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S-UNKNOWN', 1)]), 'VALIDATION_ERROR');
  assert.equal(bad([receipt('R1', '2026-12-01', 10, 1000), ret('RT1', '2026-12-01', 'S1', 1), sale('S1', '2026-12-02', 6, 300)]), 'VALIDATION_ERROR'); // before the sale
  assert.equal(bad([receipt('R1', '2026-12-01', 10, 1000), ret('RT1', '2026-12-01', 'S1', 1, 'RESALEABLE', { priorPeriodSale: true, originalUnitCostMinor: 1, revenueReversalMinor: 1 }), sale('S1', '2026-12-02', 6, 300)]), 'VALIDATION_ERROR'); // prior-period claim for an in-period sale
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S1', 1, 'GOOD')]), 'VALIDATION_ERROR');
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'R1', 1)]), 'VALIDATION_ERROR'); // a receipt is not a sale
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'R1', 1, 'RESALEABLE', { priorPeriodSale: true, originalUnitCostMinor: 1, revenueReversalMinor: 1 })]), 'VALIDATION_ERROR');
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S1', 1, 'RESALEABLE', { priorPeriodSale: true })]), 'VALIDATION_ERROR'); // in-period sale flagged prior
  assert.equal(bad([...base, ret('RT1', '2026-12-03', 'S1', 1, 'NON_RESALEABLE', { recoverableValueMinor: -1 })]), 'VALIDATION_ERROR');
});

test('DEC-007 6: resolveSafetyStockPolicy never falls back to SOFT', async () => {
  const reg = new ParameterRegistryService(new InMemoryTenantStore('p'), new InMemoryTenantStore('ph'), { listUnexecutedDecisions: async () => [] }, new DecisionPassportService(new InMemoryTenantStore('pp')), new InMemoryTenantStore('pe'));
  const r = await resolveSafetyStockPolicy(reg, 't-x', { locationId: 'WH1', sku: 'RM-001' });
  assert.equal(r.mode, undefined);
  assert.deepEqual(r.used, []);
});
