// Swetha 2026-12-18 answers — regression tests for configurable governance and settings.
// Every mode, limit and calendar used here is a TEST FIXTURE value, never a business setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { BusinessRuleRegistryService, UNCONFIGURED_ACTIVATION_MODE, activationSeparationBreach } from '../dist/src/governance/business-rule-registry.js';
import { ALL_BUSINESS_RULES } from '../dist/src/engines/registry.js';
import {
  ParameterRegistryService, PARAMETER_CATALOGUE, activationModeReader, resolveBusinessCalendar, resolveCounterpartyLimits, resolveD05Interpretation,
  resolveDemandConfirmationMapping, resolveFxMaxRateAge, resolveCashHorizonEnd, resolveReservationValidityEnd, resolveFreshnessCutoff, parseParameterOverride, parameterDefinition,
} from '../dist/src/services/m04-parameters.js';
import { DecisionPassportService } from '../dist/src/services/m23-passport.js';
import { CONSERVATIVE_ALL_DAYS, addBusinessDays, businessDaysBetween, isBusinessDay } from '../dist/src/domain/calendar.js';
import { testActivationMode } from './helpers/rules.mjs';

const TEN = 't-s18';
const person = (id, roles) => ({ tenantId: TEN, actorAccountId: id, roles });
const swetha = person('swetha', ['BUSINESS_RULE_OWNER']);
const owner2 = person('owner2', ['BUSINESS_RULE_OWNER']);
const varunn = person('varunn', ['TECHNICAL_OWNER', 'BUSINESS_RULE_OWNER']);
const third = person('third', ['BUSINESS_RULE_OWNER']);

function registry(modeReader) {
  const catalogue = Object.fromEntries(ALL_BUSINESS_RULES.map((r) => [r, ['V-test']]));
  const store = new InMemoryTenantStore('rules');
  return { store, reg: new BusinessRuleRegistryService(store, new InMemoryTenantStore('rules-h'), catalogue, modeReader) };
}

function params() {
  return new ParameterRegistryService(
    new InMemoryTenantStore('p'),
    new InMemoryTenantStore('ph'),
    { listUnexecutedDecisions: async () => [] },
    new DecisionPassportService(new InMemoryTenantStore('pp')),
    new InMemoryTenantStore('pe'),
  );
}

async function approveSetting(reg, key, value, scope) {
  const existing = (await reg.listParameters(swetha)).data.find((e) => e.definition.key === key).settings.find((st) => JSON.stringify(st.scope ?? {}) === JSON.stringify(scope ?? {}));
  const p = await reg.proposeChange(swetha, { key, value, scope, reason: 'r', evidenceRef: 'TEST-FIXTURE' }, existing?.recordVersion ?? 0);
  assert.equal(p.ok, true, JSON.stringify(p));
  const a = await reg.approveChange(owner2, { key, scope }, p.data.recordVersion);
  assert.equal(a.ok, true, JSON.stringify(a));
  return a.data.setting;
}

const approve = (reg, ruleId, by = swetha) => reg.recordDecision(by, { ruleId, ruleVersion: 'V-test', decision: 'APPROVED', evidenceRef: 'TEST' }, 0);

// ------------------------------------------------------------------------------------------
// Rule activation governance
// ------------------------------------------------------------------------------------------
test('Activation mode: with no approved mode, no rule can be activated (no default chosen in code)', async () => {
  const { reg } = registry(); // composition default = UNCONFIGURED
  const a = await approve(reg, 'BL01');
  const act = await reg.activate(third, { ruleId: 'BL01', ruleVersion: 'V-test', evidenceRef: 'e' }, a.data.recordVersion);
  assert.equal(act.code, 'PENDING_BUSINESS_RULE');
  assert.match(act.issues[0].message, /governance.ruleActivationMode/);
  assert.equal((await reg.loadSnapshot(TEN)).has('BL01'), false);
  assert.equal(await UNCONFIGURED_ACTIVATION_MODE.resolveActivationMode(TEN), null);
  const def = parameterDefinition('governance.ruleActivationMode');
  assert.equal(def.approvedDefault, undefined);
  assert.equal(def.revalidation, 'NONE');
});

test('Activation mode: a caller cannot pick the mode; production reads only the approved M04 setting', async () => {
  const p = params();
  const reader = activationModeReader(() => p);
  assert.equal(await reader.resolveActivationMode(TEN), null);
  // a proposal alone does not configure it
  const prop = await p.proposeChange(swetha, { key: 'governance.ruleActivationMode', value: { kind: 'ENUM', value: 'STANDARD_TWO_PERSON' }, reason: 'r', evidenceRef: 'e' }, 0);
  assert.equal(prop.ok, true);
  assert.equal(await reader.resolveActivationMode(TEN), null);
  // self-approval by the proposer is refused
  assert.equal((await p.approveChange(swetha, { key: 'governance.ruleActivationMode' }, prop.data.recordVersion)).code, 'FORBIDDEN');
  assert.equal((await p.approveChange(owner2, { key: 'governance.ruleActivationMode' }, prop.data.recordVersion)).ok, true);
  const r = await reader.resolveActivationMode(TEN);
  assert.equal(r.mode, 'STANDARD_TWO_PERSON');
  assert.match(r.settingRef, /^governance.ruleActivationMode@SETTING:ORG:policyVersion:1$/);
  // the value is not overridable as a scenario assumption into policy, and unknown modes are refused
  const bad = await p.proposeChange(swetha, { key: 'governance.ruleActivationMode', value: { kind: 'ENUM', value: 'ONE_PERSON' }, reason: 'r', evidenceRef: 'e' }, 2);
  assert.equal(bad.code, 'VALIDATION_ERROR');
});

test('STANDARD_TWO_PERSON: approver ≠ validator always; non-technical rules need activator ≠ approver; technical rules may be activated by either', async () => {
  const { reg } = registry(testActivationMode('STANDARD_TWO_PERSON'));
  // BL01 (no technical prerequisite): the approver alone is one person — refused
  const bl01 = await approve(reg, 'BL01');
  assert.equal((await reg.activate(swetha, { ruleId: 'BL01', ruleVersion: 'V-test', evidenceRef: 'e' }, bl01.data.recordVersion)).code, 'FORBIDDEN');
  const act01 = await reg.activate(owner2, { ruleId: 'BL01', ruleVersion: 'V-test', evidenceRef: 'e' }, bl01.data.recordVersion);
  assert.equal(act01.ok, true, JSON.stringify(act01));
  assert.equal(act01.data.activationMode, 'STANDARD_TWO_PERSON');
  assert.match(act01.data.activationModeRef, /TEST-FIXTURE/);
  const bl02 = await approve(reg, 'BL02');
  assert.equal((await reg.activate(owner2, { ruleId: 'BL02', ruleVersion: 'V-test', evidenceRef: 'e' }, bl02.data.recordVersion)).ok, true);

  // BL04 (technical prerequisite): the approver may not validate; once validated by another, either may activate
  const bl04 = await approve(reg, 'BL04');
  const selfValidate = await reg.recordTechnicalAcceptance(person('swetha', ['TECHNICAL_OWNER', 'BUSINESS_RULE_OWNER']), { ruleId: 'BL04', ruleVersion: 'V-test', verificationRef: 'T' }, bl04.data.recordVersion);
  assert.equal(selfValidate.code, 'FORBIDDEN');
  const tv = await reg.recordTechnicalAcceptance(varunn, { ruleId: 'BL04', ruleVersion: 'V-test', verificationRef: 'T' }, bl04.data.recordVersion);
  assert.equal(tv.ok, true);
  const act04 = await reg.activate(swetha, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, tv.data.recordVersion);
  assert.equal(act04.ok, true, JSON.stringify(act04));
  assert.equal((await reg.loadSnapshot(TEN)).has('BL04'), true);
  const view = (await reg.getStatus(swetha)).data.find((r) => r.ruleId === 'BL04');
  assert.equal(view.activationMode, 'STANDARD_TWO_PERSON');
});

test('ENHANCED_THREE_PERSON: approver, technical validator and activator are all distinct', async () => {
  const { reg } = registry(testActivationMode('ENHANCED_THREE_PERSON'));
  for (const r of ['BL01', 'BL02']) {
    const a = await approve(reg, r);
    assert.equal((await reg.activate(third, { ruleId: r, ruleVersion: 'V-test', evidenceRef: 'e' }, a.data.recordVersion)).ok, true);
  }
  const bl04 = await approve(reg, 'BL04');
  const tv = await reg.recordTechnicalAcceptance(varunn, { ruleId: 'BL04', ruleVersion: 'V-test', verificationRef: 'T' }, bl04.data.recordVersion);
  const v = tv.data.recordVersion;
  assert.equal((await reg.activate(swetha, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v)).code, 'FORBIDDEN');
  assert.equal((await reg.activate(varunn, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v)).code, 'FORBIDDEN');
  const ok = await reg.activate(third, { ruleId: 'BL04', ruleVersion: 'V-test', evidenceRef: 'e' }, v);
  assert.equal(ok.ok, true);
  assert.equal(ok.data.activationMode, 'ENHANCED_THREE_PERSON');
});

test('Activation mode is recorded per activation: tampered or legacy records are judged under their recorded (or the strictest) mode', async () => {
  const { store, reg } = registry(testActivationMode('STANDARD_TWO_PERSON'));
  const bl01 = await approve(reg, 'BL01');
  const act = await reg.activate(owner2, { ruleId: 'BL01', ruleVersion: 'V-test', evidenceRef: 'e' }, bl01.data.recordVersion);
  assert.equal((await reg.loadSnapshot(TEN)).has('BL01'), true);
  // a record claiming STANDARD with the approver as activator of a non-technical rule is not active
  await store.put(TEN, { ...act.data, recordVersion: act.data.recordVersion + 1, activatedBy: 'swetha' }, act.data.recordVersion);
  assert.equal((await reg.loadSnapshot(TEN)).has('BL01'), false);
  // a legacy record (no mode) with activator = validator is judged ENHANCED, so not active
  assert.equal(activationSeparationBreach('ENHANCED_THREE_PERSON', { decidedBy: 'a', technicalAcceptedBy: 'b' }, 'b'), 'VALIDATOR');
  assert.equal(activationSeparationBreach('STANDARD_TWO_PERSON', { decidedBy: 'a', technicalAcceptedBy: 'b' }, 'b'), null);
  assert.equal(activationSeparationBreach('STANDARD_TWO_PERSON', { decidedBy: 'a', technicalAcceptedBy: 'b' }, 'a'), null);
  assert.equal(activationSeparationBreach('STANDARD_TWO_PERSON', { decidedBy: 'a' }, 'a'), 'APPROVER');
  const cur = await store.get(TEN, 'BL01');
  const { activationMode: _m, activationModeRef: _r, ...legacy } = { ...cur, activatedBy: 'owner2' };
  await store.put(TEN, { ...legacy, recordVersion: cur.recordVersion + 1 }, cur.recordVersion);
  assert.equal((await reg.loadSnapshot(TEN)).has('BL01'), true); // approver ≠ activator, no validator: valid under ENHANCED too
});

// ------------------------------------------------------------------------------------------
// Settings resolvers: nothing unset is silently defaulted
// ------------------------------------------------------------------------------------------
test('Settings: FX max age defaults to the approved 3 business days; calendar, D05 meaning, counterparty limits stay unset until approved', async () => {
  const p = params();
  const fx = await resolveFxMaxRateAge(p, TEN);
  assert.equal(fx.businessDays, 3);
  assert.equal(fx.used[0].source, 'APPROVED_DEFAULT');
  // scenario-only override (never becomes policy)
  const fx2 = await resolveFxMaxRateAge(p, TEN, [{ variable: 'param:fx.maxRateAge', value: '5 BUSINESS_DAYS' }]);
  assert.deepEqual([fx2.businessDays, fx2.used[0].scenarioOnly], [5, true]);
  assert.equal((await resolveFxMaxRateAge(p, TEN)).businessDays, 3);

  assert.equal((await resolveBusinessCalendar(p, TEN)).calendar, undefined);
  assert.equal((await resolveD05Interpretation(p, TEN, 'ERP-PO')).interpretation, undefined);
  assert.equal((await resolveD05Interpretation(p, TEN, undefined)).interpretation, undefined);
  const lim = await resolveCounterpartyLimits(p, TEN, 'SUPPLIER.SUP-A');
  assert.deepEqual([lim.decisionLimit, lim.cumulativeLimit, lim.used.length], [undefined, undefined, 0]);
  assert.equal((await resolveReservationValidityEnd(p, TEN, '2026-12-18')).validUntil, undefined);
  assert.equal((await resolveFreshnessCutoff(p, TEN, '2026-12-18')).staleBefore, undefined);
  assert.equal((await resolveCashHorizonEnd(p, TEN, '2026-12-18')).horizonEnd, '2027-03-18'); // approved 90-day default
  for (const key of ['calendar.businessDays', 'd05.outstandingMeaning', 'returns.recoverableValueMethod', 'counterparty.decisionExposureLimit', 'counterparty.cumulativeExposureLimit', 'demand.d06ConfirmationMapping', 'reservation.validity', 'data.freshnessThreshold']) {
    assert.equal(parameterDefinition(key).approvedDefault, undefined, key);
  }
});

test('Settings: D06 mapping and D05 meaning are per source; counterparty limits fall back from the counterparty to the ORG setting', async () => {
  const p = params();
  await approveSetting(p, 'demand.d06ConfirmationMapping', { kind: 'ENUM', value: 'ROWS_ARE_CONFIRMED_ORDERS' }, { sourceId: 'DEMO-OPEN-SO' });
  assert.equal((await resolveDemandConfirmationMapping(p, TEN, 'DEMO-OPEN-SO')).mapping, 'ROWS_ARE_CONFIRMED_ORDERS');
  assert.equal((await resolveDemandConfirmationMapping(p, TEN, 'OTHER-FEED')).mapping, undefined);
  assert.equal((await resolveDemandConfirmationMapping(p, TEN, undefined)).mapping, undefined);
  // an ORG-level D06 mapping is not allowed at all
  const org = await p.proposeChange(swetha, { key: 'demand.d06ConfirmationMapping', value: { kind: 'ENUM', value: 'ROWS_ARE_CONFIRMED_ORDERS' }, reason: 'r', evidenceRef: 'e' }, 0);
  assert.equal(org.code, 'VALIDATION_ERROR');

  await approveSetting(p, 'd05.outstandingMeaning', { kind: 'ENUM', value: 'REMAINING_UNINVOICED_COMMITMENT' }, { sourceId: 'DEMO-PO' });
  assert.equal((await resolveD05Interpretation(p, TEN, 'DEMO-PO')).interpretation, 'REMAINING_UNINVOICED_COMMITMENT');
  assert.equal((await resolveD05Interpretation(p, TEN, 'OTHER')).interpretation, undefined);

  await approveSetting(p, 'counterparty.decisionExposureLimit', { kind: 'MONEY', amountMinor: '5000000000', currency: 'INR' }, undefined);
  await approveSetting(p, 'counterparty.decisionExposureLimit', { kind: 'MONEY', amountMinor: '1000000000', currency: 'INR' }, { counterpartyId: 'SUPPLIER.SUP-A' });
  assert.deepEqual((await resolveCounterpartyLimits(p, TEN, 'SUPPLIER.SUP-A')).decisionLimit, { amountMinor: '1000000000', currency: 'INR' });
  assert.deepEqual((await resolveCounterpartyLimits(p, TEN, 'SUPPLIER.SUP-B')).decisionLimit, { amountMinor: '5000000000', currency: 'INR' });
  // malformed money and counterparty ids are refused
  for (const value of [{ kind: 'MONEY', amountMinor: '10.5', currency: 'INR' }, { kind: 'MONEY', amountMinor: '-1', currency: 'INR' }, { kind: 'MONEY', amountMinor: '1', currency: 'inr' }]) {
    assert.equal((await p.proposeChange(swetha, { key: 'counterparty.cumulativeExposureLimit', value, reason: 'r', evidenceRef: 'e' }, 0)).code, 'VALIDATION_ERROR', JSON.stringify(value));
  }
  assert.equal((await p.proposeChange(swetha, { key: 'counterparty.cumulativeExposureLimit', value: { kind: 'MONEY', amountMinor: '1', currency: 'INR' }, scope: { counterpartyId: 'SUP-A' }, reason: 'r', evidenceRef: 'e' }, 0)).code, 'VALIDATION_ERROR');
  assert.deepEqual(parseParameterOverride(parameterDefinition('counterparty.decisionExposureLimit'), '500000000 INR'), { kind: 'MONEY', amountMinor: '500000000', currency: 'INR' });
});

test('Settings: the business-day calendar validates its weekdays and holidays', async () => {
  const p = params();
  const bad = [
    { kind: 'CALENDAR', weekendDays: [0, 1, 2, 3, 4, 5, 6], holidays: [] },
    { kind: 'CALENDAR', weekendDays: [7], holidays: [] },
    { kind: 'CALENDAR', weekendDays: [0, 0], holidays: [] },
    { kind: 'CALENDAR', weekendDays: [0], holidays: ['2026-02-30'] },
  ];
  for (const value of bad) assert.equal((await p.proposeChange(swetha, { key: 'calendar.businessDays', value, reason: 'r', evidenceRef: 'e' }, 0)).code, 'VALIDATION_ERROR', JSON.stringify(value));
  await approveSetting(p, 'calendar.businessDays', { kind: 'CALENDAR', weekendDays: [0, 6], holidays: ['2026-12-25'] }, undefined);
  assert.deepEqual((await resolveBusinessCalendar(p, TEN)).calendar, { weekendDays: [0, 6], holidays: ['2026-12-25'] });
});

test('Calendar arithmetic: weekends and holidays are skipped; without a calendar every day counts (never lenient)', () => {
  const cal = { weekendDays: [0, 6], holidays: ['2026-12-25'] };
  assert.equal(isBusinessDay('2026-12-19', cal), false); // Saturday
  assert.equal(isBusinessDay('2026-12-25', cal), false); // holiday
  assert.equal(addBusinessDays('2026-12-24', 1, cal), '2026-12-28'); // Thu → (Fri holiday, weekend) → Mon
  assert.equal(addBusinessDays('2026-12-18', 0, cal), '2026-12-18');
  assert.equal(businessDaysBetween('2026-12-18', '2026-12-21', cal), 1); // Fri → Mon
  assert.equal(businessDaysBetween('2026-12-21', '2026-12-18', cal), 0);
  assert.equal(businessDaysBetween('2026-12-18', '2026-12-21', CONSERVATIVE_ALL_DAYS), 3);
  assert.throws(() => addBusinessDays('2026-12-18', -1, cal), /non-negative/);
  assert.throws(() => businessDaysBetween('2026-02-30', '2026-03-01', cal), /real calendar date/);
  assert.throws(() => addBusinessDays('2026-12-18', 1, { weekendDays: [0, 1, 2, 3, 4, 5, 6], holidays: [] }), /working weekday/);
});

test('Catalogue: every Swetha 2026-12-18 parameter exists and is configurable without a code change', () => {
  const keys = PARAMETER_CATALOGUE.map((d) => d.key);
  for (const k of ['cash.horizon', 'fx.maxRateAge', 'calendar.businessDays', 'd05.outstandingMeaning', 'demand.d06ConfirmationMapping', 'stock.safetyStockPolicy', 'reservation.validity', 'data.freshnessThreshold', 'counterparty.decisionExposureLimit', 'counterparty.cumulativeExposureLimit', 'governance.ruleActivationMode', 'returns.recoverableValueMethod']) {
    assert.ok(keys.includes(k), k);
  }
  assert.deepEqual(parameterDefinition('fx.maxRateAge').approvedDefault, { kind: 'DURATION', duration: { amount: 3, unit: 'BUSINESS_DAYS' } });
  assert.equal(parameterDefinition('stock.safetyStockPolicy').approvedDefault, undefined); // Swetha records SOFT herself
});
