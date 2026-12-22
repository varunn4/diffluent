// Workstream K: the Custom UI is generated from frontend/src/operations.ts. These tests keep that
// catalogue and the resolvers in src/index.ts in step (both directions, field by field), exercise the
// DOM-free payload builder, and check the UI's safety properties statically.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

async function loadUiModules() {
  const out = await esbuild.build({
    stdin: { contents: "export * from './operations'; export * from './payload';", resolveDir: path.join(root, 'frontend/src'), loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

/** Resolver name → the text of its handler in src/index.ts. */
function resolverHandlers() {
  const src = readFileSync(path.join(root, 'src/index.ts'), 'utf8');
  const body = src.slice(0, src.indexOf('export const handler'));
  const re = /(?:defineAuthed|resolver\.define)\('([A-Za-z0-9]+)'/g;
  const starts = [...body.matchAll(re)].map((m) => ({ name: m[1], at: m.index }));
  const map = new Map();
  starts.forEach((s, i) => {
    const block = body.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : body.length);
    // A block ends where top-level code (a helper function, a section comment) begins.
    const end = block.search(/\n(?:function |\/\/ |const |type |async function )/);
    map.set(s.name, end < 0 ? block : block.slice(0, end));
  });
  return map;
}

/** Payload fields a handler reads, split into required and optional. */
function handlerFields(text) {
  const required = new Set([...text.matchAll(/required(?:String|Int)\(p, '([A-Za-z0-9]+)'\)/g)].map((m) => m[1]));
  const optional = new Set([
    ...[...text.matchAll(/optional(?:String|Int)\(p, '([A-Za-z0-9]+)'\)/g)].map((m) => m[1]),
    ...[...text.matchAll(/p\?\.(?:\[')?([A-Za-z0-9]+)/g)].map((m) => m[1]),
  ]);
  if (text.includes('parameterScope(p)')) for (const k of ['locationId', 'sku', 'sourceId', 'counterpartyId', 'currency', 'jurisdiction']) optional.add(k);
  if (text.includes('parameterValue(p)')) required.add('value');
  for (const r of required) optional.delete(r);
  return { required, optional };
}

test('K1: catalogue ⇄ resolvers — every UI operation exists, and every resolver is reachable from the UI', async () => {
  const { OPERATIONS, GROUPS } = await loadUiModules();
  const handlers = resolverHandlers();
  const catalogue = new Set(OPERATIONS.map((o) => o.resolver));
  assert.equal(catalogue.size, OPERATIONS.length, 'no resolver is listed twice');
  for (const o of OPERATIONS) {
    assert.ok(handlers.has(o.resolver), `UI calls ${o.resolver}, which src/index.ts does not define`);
    for (const a of o.rowActions ?? []) assert.ok(handlers.has(a.resolver) && catalogue.has(a.resolver), `row action ${a.resolver} must be a catalogued resolver`);
    assert.ok(GROUPS.some((g) => g.key === o.group), `${o.resolver} is in an unknown group`);
  }
  const reachable = new Set([...OPERATIONS.filter((o) => !o.rowOnly).map((o) => o.resolver), ...OPERATIONS.flatMap((o) => (o.rowActions ?? []).map((a) => a.resolver))]);
  const unreachable = [...handlers.keys()].filter((n) => !reachable.has(n));
  assert.deepEqual(unreachable, [], `resolvers with no way in from the UI: ${unreachable.join(', ')}`);
  assert.deepEqual(GROUPS.map((g) => g.label), ['Inputs', 'Evidence', 'Analysis', 'Decision', 'Approval', 'Impact']);
  for (const g of GROUPS) assert.ok(OPERATIONS.some((o) => o.group === g.key), `${g.label} has operations`);
});

test('K2: field parity — the UI sends exactly what each resolver reads (no phantom, no missing, no dropped optional)', async () => {
  const { OPERATIONS } = await loadUiModules();
  const handlers = resolverHandlers();
  for (const o of OPERATIONS) {
    const { required, optional } = handlerFields(handlers.get(o.resolver));
    const sent = new Set(o.fields.map((f) => f.into ?? f.name));
    for (const s of sent) assert.ok(required.has(s) || optional.has(s), `${o.resolver}: UI sends ${s}, which the resolver never reads`);
    for (const r of required) assert.ok(sent.has(r), `${o.resolver}: resolver requires ${r}, which the UI never sends`);
    for (const opt of optional) if (opt !== 'idempotencyKey') assert.ok(sent.has(opt), `${o.resolver}: resolver accepts ${opt}, which the UI cannot send`);
    for (const f of o.fields) {
      const key = f.into ?? f.name;
      if (required.has(key)) assert.ok(!f.optional, `${o.resolver}: ${key} is required by the resolver but optional in the UI`);
    }
    assert.equal(Boolean(o.idempotent), optional.has('idempotencyKey'), `${o.resolver}: idempotent flag must match whether the resolver accepts an idempotency key`);
  }
});

test('K3: governed writes need a second click; identity is never a form field', async () => {
  const { OPERATIONS } = await loadUiModules();
  const governed = [
    'confirmRoleGrant', 'revokeRole', 'bootstrapTenantAdmin', 'activateOrgProfile', 'publishBatch', 'publishSnapshot', 'approveParameterChange',
    'publishPolicy', 'archivePolicy', 'rollbackPolicy', 'recordBusinessRuleDecision', 'recordTechnicalAcceptance', 'activateBusinessRule', 'revokeBusinessRule',
    'reviewDecisionLink', 'withdrawEvidence', 'confirmReceiptDependencies', 'promoteForecastCandidate', 'submitDecision', 'confirmRovoAction',
    'batchApproveBusinessRules', 'batchTechnicalAcceptBusinessRules', 'activateAllEligibleRules', 'batchApproveParameters', 'batchPublishBatches', 'publishReportToConfluence',
    'recordDecisionRevalidation', 'recordApprovalCheck', 'approveDecision', 'rejectDecision', 'escalateApproval', 'markApprovalStale',
    'setApprovalAuthority', 'confirmApprovalAuthority', 'proposeDelegation', 'confirmDelegation', 'revokeDelegation',
    'reserveResources', 'cancelReservation', 'bindReservation', 'consumeReservation', 'transitionLifecycle', 'generateExecutionPlan', 'retryOutboxItem', 'verifyOutcome',
  ];
  for (const name of governed) assert.equal(OPERATIONS.find((o) => o.resolver === name)?.confirm, true, `${name} must require confirmation`);
  for (const o of OPERATIONS) {
    if (o.kind === 'read') assert.ok(!o.confirm, `${o.resolver}: reads are never gated`);
    for (const f of o.fields) assert.ok(!/^(tenantId|cloudId|actorId|actorAccountId|accountId|roles|principal|userId)$/.test(f.name), `${o.resolver}: ${f.name} would send caller identity`);
  }
  const rovo = OPERATIONS.find((o) => o.resolver === 'listRovoConfirmations');
  const confirm = rovo.rowActions.find((a) => a.resolver === 'confirmRovoAction');
  assert.deepEqual(confirm.map, { confirmationId: 'id', payloadHash: 'payloadHash' }, 'the confirmed hash is the one the user is shown');
  assert.equal(confirm.confirm, true);
  assert.deepEqual(confirm.when, { field: 'expired', values: [false] });
  assert.ok(OPERATIONS.find((o) => o.resolver === 'confirmRovoAction').rowOnly, 'a Rovo request is confirmed from its listed row, never from a hand-typed hash');
});

test('K4: payload builder — exact integers, strict JSON, omitted optionals, allowed values, file text', async () => {
  const { OPERATIONS, buildPayload } = await loadUiModules();
  const op = (n) => OPERATIONS.find((o) => o.resolver === n);

  const draft = buildPayload(op('saveDecisionDraft'), {
    decisionId: ' D-1 ', typeKey: 'PURCHASE', title: 'T', objective: 'O', departmentId: 'dep', snapshotId: 's', sku: 'k', supplierId: 'sup',
    quantity: '100', unit: 'EA', unitPriceMinor: '9007199254740991', currency: 'INR', landedCost: '{"freightMinor":5}', evidenceIds: 'e1, ,e2', expectedVersion: '',
  });
  assert.equal(draft.ok, true, JSON.stringify(draft.errors));
  assert.equal(draft.payload.decisionId, 'D-1');
  assert.equal(draft.payload.unitPriceMinor, 9007199254740991);
  assert.deepEqual(draft.payload.landedCost, { freightMinor: 5 });
  assert.deepEqual(draft.payload.evidenceIds, ['e1', 'e2']);
  for (const k of ['expectedVersion', 'payments', 'locationId', 'deliveryDate']) assert.ok(!(k in draft.payload), `${k} omitted when blank`);

  const bad = buildPayload(op('saveDecisionDraft'), { unitPriceMinor: '9007199254740993', landedCost: '{freight:', quantity: '' });
  assert.equal(bad.ok, false);
  const fields = bad.errors.map((e) => e.field);
  for (const k of ['unitPriceMinor', 'landedCost', 'quantity', 'decisionId']) assert.ok(fields.includes(k), `${k} rejected`);
  assert.equal(buildPayload(op('approveDecision'), { decisionId: 'D', decisionVersion: '1.5', expectedVersion: '1' }).ok, false, 'no fractional versions');
  assert.equal(buildPayload(op('approveDecision'), { decisionId: 'D', decisionVersion: '1e3', expectedVersion: '1' }).ok, false, 'no exponent notation');

  const sel = buildPayload(op('transitionLifecycle'), { decisionId: 'D', decisionVersion: '1', targetStage: 'APPROVED', expectedVersion: '2' });
  assert.equal(sel.ok, false, 'a stage outside the list is refused');
  assert.equal(buildPayload(op('stageCsvBatch'), { batchId: 'b', reportType: 'D01_CASH', asOf: '2026-12-31', csvFile: '' }).ok, false, 'the CSV file is required');
  const csv = buildPayload(op('stageCsvBatch'), { batchId: 'b', reportType: 'D01_CASH', asOf: '2026-12-31', csvFile: 'a,b\n1,2\n' });
  assert.equal(csv.ok, true);
  assert.equal(csv.payload.csvContent, 'a,b\n1,2\n', 'the file text is sent as csvContent, unchanged');
  assert.ok(!('csvFile' in csv.payload));
  assert.equal(buildPayload(op('stageCsvBatch'), { batchId: 'b', reportType: 'D01_CASH', asOf: '31/12/2026', csvFile: 'x' }).ok, false, 'dates are ISO');

  // Swetha 2026-12-19 #4: monetary configuration inputs accept normal currency units (e.g. rupees) and convert internally.
  const paramMoney = buildPayload(op('proposeParameterChange'), {
    key: 'cash.minimumBuffer',
    value: '{"kind":"MONEY","amount":"1500000.50","currency":"INR"}',
    reason: 'Swetha demo buffer',
    evidenceRef: 'DOC-1',
    expectedVersion: '0',
  });
  assert.equal(paramMoney.ok, true, JSON.stringify(paramMoney.errors));
  assert.deepEqual(paramMoney.payload.value, { kind: 'MONEY', amountMinor: '150000050', currency: 'INR' });

  const authMoney = buildPayload(op('setApprovalAuthority'), {
    approverActorId: 'u-app',
    limitMajor: '500000',
    currency: 'INR',
    evidenceRef: 'AUTH-1',
    expectedVersion: '0',
  });
  assert.equal(authMoney.ok, true, JSON.stringify(authMoney.errors));
  assert.equal(authMoney.payload.limitMinor, '50000000');
  assert.equal('limitMajor' in authMoney.payload, false);
});

test('K5: idempotency keys per intent; context and row actions use only backend-returned values', async () => {
  const { IdempotencyKeys, contextFromRow, rowActionPayload } = await loadUiModules();
  let n = 0;
  const keys = new IdempotencyKeys(() => `k${++n}`);
  const a = keys.keyFor('approveDecision', { decisionId: 'D', decisionVersion: 1 });
  assert.equal(keys.keyFor('approveDecision', { decisionId: 'D', decisionVersion: 1 }), a, 'retry of the same request reuses its key');
  const b = keys.keyFor('approveDecision', { decisionId: 'D', decisionVersion: 2 });
  assert.notEqual(b, a, 'a different request gets a new key');
  assert.notEqual(keys.keyFor('rejectDecision', { decisionId: 'D', decisionVersion: 2 }), b, 'keys are per resolver');

  assert.deepEqual(contextFromRow({ decisionId: 'D', typeKey: 'P', recordVersion: 3, snapshotId: 'S' }), { decisionId: 'D', decisionVersion: 3, snapshotId: 'S' });
  assert.deepEqual(contextFromRow({ decisionId: 'D', decisionVersion: 2, recordVersion: 7 }), { decisionId: 'D', decisionVersion: 2 }, 'a non-decision record’s own version is not a decision version');
  assert.deepEqual(contextFromRow({ decisionId: 'D', recordVersion: 7 }), { decisionId: 'D' });
  assert.deepEqual(contextFromRow({ decisionVersion: '2' }), {}, 'strings are not versions');

  assert.deepEqual(rowActionPayload({ confirmationId: 'id', payloadHash: 'payloadHash' }, { id: 'RCF#1', payloadHash: 'h' }), { confirmationId: 'RCF#1', payloadHash: 'h' });
  assert.equal(rowActionPayload({ confirmationId: 'id', payloadHash: 'payloadHash' }, { id: 'RCF#1' }), null, 'nothing is sent when the row lacks a field');
  assert.equal(rowActionPayload({ confirmationId: 'id', payloadHash: 'payloadHash' }, { id: 'RCF#1', payloadHash: '' }), null, 'or when the field is empty');
  assert.equal(rowActionPayload({ confirmationId: 'id' }, { id: null }), null);
});

test('K6: UI safety — no HTML injection sinks, no sample metrics, Ribbon Logic palette and groups', () => {
  const dir = path.join(root, 'frontend/src');
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]);
  const html = readFileSync(path.join(root, 'frontend/public/index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'frontend/public/styles.css'), 'utf8');
  for (const [f, s] of sources) {
    for (const sink of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) assert.ok(!s.includes(sink), `${f} uses ${sink}`);
    assert.ok(!/\b\d{1,3}(\.\d+)?\s?%/.test(s), `${f} contains a hardcoded percentage`);
    assert.ok(!/\b(D|DEC|SNAP|PO|SUP)-\d{2,}\b/.test(s), `${f} contains a hardcoded record id`);
  }
  assert.ok(!/\b\d{1,3}(\.\d+)?\s?%/.test(html.replace(/(width|height|max-width|min-width|flex|grid[^;]*):[^;]*;/g, '')), 'index.html shows no hardcoded percentage');
  assert.ok(!/<script(?![^>]*src="\.\/app\.js")/.test(html), 'only the bundled app script runs');
  assert.ok(!/https?:\/\//.test(html + css), 'no external resources (Forge CSP; no egress declared for the UI)');
  // Forge Custom UI's default CSP blocks inline styles and inline event handlers.
  assert.ok(!/<style|\sstyle=|\son[a-z]+=/i.test(html), 'no inline styles or inline handlers');
  assert.ok(html.includes('<link rel="stylesheet" href="./styles.css" />'), 'styles come from the bundled file');
  for (const c of ['#0E3A32', '#FBF7EF', '#17A46B', '#216BFF', '#EEEBFA', '#D96B28']) assert.ok(css.includes(c), `palette colour ${c}`);
  assert.ok(css.includes("'Playfair Display'") && css.includes("'Inter'"), 'Ribbon Logic typefaces are declared');
  assert.ok(!/\b\d{1,3}(\.\d+)?\s?%/.test(css.replace(/(width|height|max-width|min-width|flex|grid[^;]*|border-radius):[^;]*;/g, '')), 'no percentage figures in styles');
  const main = sources.find(([f]) => f === 'main.ts')[1];
  assert.ok(main.includes("call({ resolver: 'getCommandCentre'"), 'the Ribbon is built from the backend Command Centre');
  assert.ok(!/invoke\([^)]*(tenantId|accountId|roles)/.test(main), 'identity is never sent');
});
