import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { JiraOutboxService, IntegrationTransportError, correlationLabelOf, outboxItemIdOf, isRetryableHttpStatus } from '../dist/src/integrations/m26-outbox.js';
import { ExecutionWorkflowService, executionPlanIdOf } from '../dist/src/integrations/m18-workflow.js';
import { ForgeJiraTransport, ForgeConfluenceTransport } from '../dist/src/integrations/forge-atlassian-transport.js';
import { EvidenceReferenceService } from '../dist/src/integrations/m26-evidence.js';
import { RovoIntelligenceService, ROVO_FORBIDDEN_ACTIONS, draftInputFromRovoAction } from '../dist/src/integrations/m25-rovo.js';
import { platformInvocationContext, platformTenantId, resolveTenantContext, cloudIdFromInstallContext } from '../dist/src/auth/context.js';
import { SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH } from '../dist/fixtures/day1-inr-paise.js';

const T = 't-j';
const maker = { tenantId: T, actorAccountId: 'u-maker', roles: ['MAKER'] };
const maker2 = { tenantId: T, actorAccountId: 'u-maker2', roles: ['MAKER'] };
const checker = { tenantId: T, actorAccountId: 'u-checker', roles: ['CHECKER'] };
const approver = { tenantId: T, actorAccountId: 'u-appr', roles: ['APPROVER'] };
const admin = { tenantId: T, actorAccountId: 'u-admin', roles: ['ADMIN'] };
const techOwner = { tenantId: T, actorAccountId: 'u-tech', roles: ['TECHNICAL_OWNER'] };
const viewer = { tenantId: T, actorAccountId: 'u-viewer', roles: ['VIEWER'] };
const T0 = Date.parse('2026-12-18T10:00:00.000Z');

/** Fake Jira with an index that can lag behind creates, and injectable failures. */
function fakeJira() {
  const issues = []; // { id, key, project, label, summary, issueTypeName, status, category, deleted }
  const j = {
    issues,
    created: 0,
    searches: 0,
    lagging: false, // when true, newly created issues are not visible to search until indexAll()
    indexed: new Set(),
    failCreate: [], // queue of errors thrown INSTEAD of creating
    failSearch: [],
    loseCreateResponse: 0, // > 0: create succeeds, then the response is lost (throws)
    indexAll() {
      for (const i of issues) j.indexed.add(i.key);
    },
    async createIssue(req) {
      if (j.failCreate.length) throw j.failCreate.shift();
      j.created++;
      const issue = { id: String(10000 + j.created), key: `${req.projectKey}-${j.created}`, project: req.projectKey, label: req.label, summary: req.summary, issueTypeName: req.issueTypeName, status: 'To Do', category: 'new', deleted: false };
      issues.push(issue);
      if (!j.lagging) j.indexed.add(issue.key);
      if (j.loseCreateResponse > 0) {
        j.loseCreateResponse--;
        throw new Error('socket hang up');
      }
      return { id: issue.id, key: issue.key };
    },
    async findIssuesByLabel(projectKey, label) {
      j.searches++;
      if (j.failSearch.length) throw j.failSearch.shift();
      return issues.filter((i) => !i.deleted && i.project === projectKey && i.label === label && j.indexed.has(i.key)).map((i) => ({ id: i.id, key: i.key }));
    },
    async getIssueStatus(key) {
      const i = issues.find((x) => x.key === key && !x.deleted);
      return i ? { key: i.key, statusName: i.status, statusCategory: i.category } : null;
    },
  };
  return j;
}

function harness(opts = {}) {
  let now = T0;
  const clock = { now: () => now, advance: (ms) => (now += ms), set: (ms) => (now = ms) };
  const jira = fakeJira();
  const items = new InMemoryTenantStore('jira-outbox');
  const history = new InMemoryTenantStore('jira-outbox-history');
  const outbox = new JiraOutboxService(items, history, jira, clock.now, { jitterRatio: 0, baseDelayMs: 30_000, maxDelayMs: 3_600_000, maxAttempts: 3, leaseMs: 300_000, searchSettleMs: 600_000, ...opts });
  const positions = new Map([['C', { stage: 'RESERVED', decisionVersion: 3 }]]);
  const lifecycle = { getPosition: async (_t, id) => positions.get(id) ?? null };
  const plans = new InMemoryTenantStore('execution-plans');
  const workflow = new ExecutionWorkflowService(plans, outbox, lifecycle, clock.now);
  return { clock, jira, items, history, outbox, positions, workflow, plans };
}

const PLAN_INPUT = { decisionId: 'C', decisionVersion: 3, projectKey: 'KAN', issueTypeName: 'Task' };

test('J1 M18: plan and its 6 outbox items are persisted atomically; replay is idempotent; refusals persist nothing', async () => {
  const h = harness();
  const plan = await h.workflow.generatePlan(approver, PLAN_INPUT);
  assert.equal(plan.ok, true, JSON.stringify(plan.issues));
  assert.equal(plan.data.total, 6);
  assert.equal(plan.data.synced, 0);
  assert.ok(plan.data.tasks.every((t) => t.syncStatus === 'PENDING_SYNC'));
  const items = await h.items.listByTenant(T);
  assert.equal(items.length, 6);
  const rp = items.find((i) => i.correlationId === 'C:v3:release-po');
  assert.equal(rp.correlationLabel, correlationLabelOf(T, 'C:v3:release-po'));
  assert.match(rp.correlationLabel, /^dfl-[0-9a-f]{32}$/);
  assert.equal(rp.status, 'PENDING');
  assert.equal(rp.enqueuedBy, 'u-appr');

  // Replay: same plan, nothing new enqueued.
  const again = await h.workflow.generatePlan(approver, PLAN_INPUT);
  assert.equal(again.ok, true);
  assert.equal((await h.items.listByTenant(T)).length, 6);
  // A different target for the same decision version is refused, not regenerated.
  const other = await h.workflow.generatePlan(approver, { ...PLAN_INPUT, projectKey: 'OPS' });
  assert.equal(other.code, 'CONFLICT');

  // Not cleared (DRAFT), viewer, invalid project key: nothing persisted.
  const h2 = harness();
  h2.positions.set('C', { stage: 'PENDING_APPROVAL', decisionVersion: 3 });
  assert.equal((await h2.workflow.generatePlan(approver, PLAN_INPUT)).code, 'FORBIDDEN');
  h2.positions.set('C', { stage: 'RESERVED', decisionVersion: 3 });
  assert.equal((await h2.workflow.generatePlan(viewer, PLAN_INPUT)).code, 'FORBIDDEN');
  assert.equal((await h2.workflow.generatePlan(approver, { ...PLAN_INPUT, projectKey: 'kan"' })).code, 'VALIDATION_ERROR');
  assert.equal((await h2.workflow.generatePlan(approver, { ...PLAN_INPUT, issueTypeName: ' ' })).code, 'VALIDATION_ERROR');
  assert.equal((await h2.items.listByTenant(T)).length, 0);
  assert.equal(await h2.plans.get(T, executionPlanIdOf('C', 3)), null);

  // Atomicity: one conflicting outbox item makes the whole group fail — no plan, no other items.
  const h3 = harness();
  const label = correlationLabelOf(T, 'C:v3:record-receipt');
  await h3.items.put(T, { tenantId: T, id: outboxItemIdOf(label), schemaVersion: 1, recordVersion: 1, createdAt: 'x', actorId: 'x', sourceRef: 'x' }, 0);
  const failed = await h3.workflow.generatePlan(approver, PLAN_INPUT);
  assert.equal(failed.ok, false);
  assert.equal(await h3.plans.get(T, executionPlanIdOf('C', 3)), null);
  assert.equal((await h3.items.listByTenant(T)).length, 1, 'only the pre-existing record');
});

test('J2 M26: dispatch creates each issue once, with its correlation label; a re-run creates nothing', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  const r1 = await h.outbox.dispatchDue(T);
  assert.equal(r1.dispatched.length, 6);
  assert.equal(h.jira.created, 6);
  assert.ok(h.jira.issues.every((i) => /^dfl-[0-9a-f]{32}$/.test(i.label) && i.issueTypeName === 'Task' && i.project === 'KAN'));
  assert.equal(new Set(h.jira.issues.map((i) => i.label)).size, 6);
  const r2 = await h.outbox.dispatchDue(T);
  assert.equal(r2.considered, 0);
  assert.equal(h.jira.created, 6);
  const view = await h.workflow.getPlan(viewer, 'C', 3);
  assert.equal(view.data.synced, 6);
  assert.ok(view.data.tasks.every((t) => t.syncStatus === 'SYNCED' && /^KAN-\d+$/.test(t.issueKey)));
  const hist = await h.outbox.getItemHistory(viewer, view.data.tasks[0].outboxItemId);
  assert.deepEqual(hist.data.map((e) => e.action), ['CLAIMED', 'CREATE_REQUESTED', 'DISPATCHED']);
});

test('J3 M26: a lost create response is reconciled by label on retry — no duplicate issue', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  h.jira.loseCreateResponse = 1;
  const r1 = await h.outbox.dispatchDue(T);
  assert.equal(r1.retryScheduled.length, 1);
  assert.equal(h.jira.created, 6, 'the issue was created although the response was lost');
  const lost = (await h.items.listByTenant(T)).find((i) => i.status === 'FAILED');
  assert.ok(lost.createRequestedAt, 'the create request is recorded before the call');
  assert.equal(lost.nextAttemptAt, new Date(T0 + 30_000).toISOString());

  h.clock.advance(30_000);
  const r2 = await h.outbox.dispatchDue(T);
  assert.deepEqual(r2.dispatched, [lost.id]);
  assert.equal(h.jira.created, 6, 'found by label, not created again');
  const done = await h.items.get(T, lost.id);
  assert.equal(done.status, 'DISPATCHED');
  assert.equal(done.completedBy, 'SEARCH');
});

test('J4 M26: search-index lag — an empty search is not trusted inside the settle window', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  h.jira.lagging = true;
  h.jira.loseCreateResponse = 1;
  await h.outbox.dispatchDue(T);
  const lost = (await h.items.listByTenant(T)).find((i) => i.status === 'FAILED');
  const attemptsBefore = lost.attempts;

  h.clock.advance(30_000); // retry due, but the index has not caught up
  const r2 = await h.outbox.dispatchDue(T);
  assert.deepEqual(r2.deferred, [lost.id]);
  assert.equal(h.jira.created, 6, 'no second create while the index may lag');
  const deferred = await h.items.get(T, lost.id);
  assert.equal(deferred.status, 'PENDING');
  assert.equal(deferred.nextAttemptAt, new Date(Date.parse(lost.createRequestedAt) + 600_000).toISOString());
  assert.equal(deferred.attempts, attemptsBefore, 'a deferral does not consume the attempt budget');

  h.jira.indexAll(); // the index catches up
  h.clock.set(Date.parse(deferred.nextAttemptAt));
  const r3 = await h.outbox.dispatchDue(T);
  assert.ok(r3.dispatched.includes(lost.id));
  assert.equal(h.jira.created, 6);
  assert.equal((await h.items.get(T, lost.id)).completedBy, 'SEARCH');

  // Documented residual: if the index lags beyond the settle window, the empty search is trusted.
  const h2 = harness();
  await h2.workflow.generatePlan(approver, PLAN_INPUT);
  h2.jira.lagging = true;
  h2.jira.loseCreateResponse = 1;
  await h2.outbox.dispatchDue(T);
  const l2 = (await h2.items.listByTenant(T)).find((i) => i.status === 'FAILED');
  h2.clock.set(Date.parse(l2.createRequestedAt) + 600_000);
  await h2.outbox.dispatchDue(T);
  assert.equal(h2.jira.created, 7, 'residual risk, disclosed in docs/live-verification.md');
  h2.jira.indexAll();
  const rec = await h2.outbox.reconcileTenant(T);
  assert.equal(rec.duplicates.length, 0, 'the first DISPATCHED record does not know the earlier orphan');
});

test('J5 M26: exponential backoff, Retry-After, attempt budget → DEAD; permanent errors go DEAD at once', async () => {
  const h = harness();
  assert.equal(h.outbox.backoffMs(1, 'dfl-0'), 30_000);
  assert.equal(h.outbox.backoffMs(2, 'dfl-0'), 60_000);
  assert.equal(h.outbox.backoffMs(3, 'dfl-0'), 120_000);
  assert.equal(h.outbox.backoffMs(20, 'dfl-0'), 3_600_000, 'capped');
  const jit = harness({ jitterRatio: 0.2 }).outbox;
  const lbl = correlationLabelOf(T, 'x');
  const d = jit.backoffMs(1, lbl);
  assert.ok(d >= 30_000 && d <= 36_000);
  assert.equal(jit.backoffMs(1, lbl), d, 'deterministic per item');
  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(503), true);
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(isRetryableHttpStatus(403), false);

  const { writes } = h.outbox.enqueueWrites(T, 'u-appr', [{ correlationId: 'X:v1:a', aggregateId: 'X', aggregateVersion: 1, projectKey: 'KAN', issueTypeName: 'Task', summary: 'a', description: '' }]);
  await h.items.putAtomic(T, writes);
  const id = outboxItemIdOf(correlationLabelOf(T, 'X:v1:a'));
  h.jira.failSearch.push(new IntegrationTransportError('HTTP 503', true, 503));
  await h.outbox.dispatchDue(T);
  let it = await h.items.get(T, id);
  assert.equal(it.status, 'FAILED');
  assert.equal(it.nextAttemptAt, new Date(T0 + 30_000).toISOString());
  h.clock.advance(29_999);
  assert.equal((await h.outbox.dispatchDue(T)).considered, 0, 'not before the backoff');
  h.clock.advance(1);
  h.jira.failSearch.push(new IntegrationTransportError('HTTP 429', true, 429, 120_000));
  await h.outbox.dispatchDue(T);
  it = await h.items.get(T, id);
  assert.equal(it.nextAttemptAt, new Date(T0 + 30_000 + 120_000).toISOString(), 'Retry-After (120 s) beats the 60 s backoff');
  h.clock.set(Date.parse(it.nextAttemptAt));
  h.jira.failCreate.push(new Error('ECONNRESET'));
  const r = await h.outbox.dispatchDue(T);
  assert.deepEqual(r.dead, [id]);
  it = await h.items.get(T, id);
  assert.equal(it.status, 'DEAD');
  assert.equal(it.attempts, 3);
  assert.equal(h.jira.created, 0);
  h.clock.advance(10 * 3_600_000);
  assert.equal((await h.outbox.dispatchDue(T)).considered, 0, 'DEAD is never retried automatically');

  // Permanent failure: DEAD after one attempt.
  const h2 = harness();
  await h2.workflow.generatePlan(approver, PLAN_INPUT);
  h2.jira.failCreate.push(new IntegrationTransportError('HTTP 400: issuetype invalid', false, 400));
  const r2 = await h2.outbox.dispatchDue(T);
  assert.equal(r2.dead.length, 1);
  const dead = await h2.items.get(T, r2.dead[0]);
  assert.equal(dead.attempts, 1);
  assert.equal(dead.lastError.httpStatus, 400);
  assert.equal(dead.lastError.retryable, false);
});

test('J5b M26: a create Jira rejected (4xx) is retried without the settle wait; an ambiguous one (5xx) waits', async () => {
  const h = harness();
  const { writes } = h.outbox.enqueueWrites(T, 'u-appr', [{ correlationId: 'Y:v1:a', aggregateId: 'Y', aggregateVersion: 1, projectKey: 'KAN', issueTypeName: 'Task', summary: 'a', description: '' }]);
  await h.items.putAtomic(T, writes);
  const id = outboxItemIdOf(correlationLabelOf(T, 'Y:v1:a'));
  h.jira.failCreate.push(new IntegrationTransportError('HTTP 429', true, 429));
  await h.outbox.dispatchDue(T);
  let it = await h.items.get(T, id);
  assert.equal(it.createRequestedAt, undefined, 'a rejected create leaves nothing to wait for');
  h.clock.advance(30_000);
  h.jira.failCreate.push(new IntegrationTransportError('HTTP 502', true, 502));
  await h.outbox.dispatchDue(T);
  it = await h.items.get(T, id);
  assert.ok(it.createRequestedAt, 'a 5xx create is ambiguous: it may have landed');
  h.clock.advance(60_000);
  const r = await h.outbox.dispatchDue(T);
  assert.deepEqual(r.deferred, [id], 'so the next attempt waits for the search index');
  assert.equal(h.jira.created, 0);
});

test('J6 M26: manual retry is operator-only, needs a reason and a current version, and is audited', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  h.jira.failCreate.push(new IntegrationTransportError('HTTP 403', false, 403));
  const r = await h.outbox.dispatchDue(T);
  const id = r.dead[0];
  const dead = await h.items.get(T, id);
  assert.equal((await h.outbox.retryItem(maker, id, dead.recordVersion, 'fix')).code, 'FORBIDDEN');
  assert.equal((await h.outbox.retryItem(approver, id, dead.recordVersion, 'fix')).code, 'FORBIDDEN');
  assert.equal((await h.outbox.retryItem(admin, id, dead.recordVersion, '  ')).code, 'VALIDATION_ERROR');
  assert.equal((await h.outbox.retryItem(admin, id, dead.recordVersion - 1, 'fix')).code, 'STALE_VERSION');
  const ok = await h.outbox.retryItem(techOwner, id, dead.recordVersion, 'Project permission granted to the app');
  assert.equal(ok.ok, true);
  assert.equal(ok.data.status, 'PENDING');
  assert.equal(ok.data.attemptBudgetStart, dead.attempts, 'fresh attempt budget');
  const hist = await h.outbox.getItemHistory(viewer, id);
  const manual = hist.data.find((e) => e.action === 'MANUAL_RETRY');
  assert.equal(manual.byActorId, 'u-tech');
  assert.equal(manual.detail, 'Project permission granted to the app');
  const pending = (await h.items.listByTenant(T)).find((i) => i.status === 'DISPATCHED');
  assert.equal((await h.outbox.retryItem(admin, pending.id, pending.recordVersion, 'again')).code, 'CONFLICT', 'a dispatched item cannot be re-sent');
  await h.outbox.dispatchDue(T);
  assert.equal(h.jira.created, 6);
});

test('J7 M26: concurrent workers never double-create; an abandoned lease is reclaimed only after it expires', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  const [a, b] = await Promise.all([h.outbox.dispatchDue(T, 'w1'), h.outbox.dispatchDue(T, 'w2')]);
  assert.equal(h.jira.created, 6);
  assert.equal(a.dispatched.length + b.dispatched.length, 6);
  assert.equal(a.skipped.length + b.skipped.length, 6);

  const h2 = harness();
  await h2.workflow.generatePlan(approver, PLAN_INPUT);
  // A worker claimed an item and died (simulated by writing the claimed state).
  const it = (await h2.items.listByTenant(T))[0];
  await h2.items.put(T, { ...it, recordVersion: 2, status: 'IN_FLIGHT', attempts: 1, leaseOwner: 'dead-worker', leaseUntil: new Date(T0 + 300_000).toISOString() }, 1);
  const r1 = await h2.outbox.dispatchDue(T);
  assert.equal(r1.dispatched.includes(it.id), false, 'a live lease is respected');
  h2.clock.advance(300_000);
  const r2 = await h2.outbox.dispatchDue(T);
  assert.deepEqual(r2.dispatched, [it.id]);
  assert.equal(h2.jira.created, 6);
  const hist = await h2.outbox.getItemHistory(viewer, it.id);
  assert.match(hist.data[0].detail, /Reclaimed an abandoned lease of dead-worker/);
});

test('J8 M26: reconciliation — remote status, deleted issues, recovered failures, duplicates', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  await h.outbox.dispatchDue(T);
  h.jira.issues[0].status = 'Done';
  h.jira.issues[0].category = 'done';
  h.jira.issues[1].deleted = true;
  const rep = await h.outbox.reconcileTenant(T);
  assert.equal(rep.checked, 6);
  assert.equal(rep.remoteMissing.length, 1);
  assert.equal(rep.statusUpdated.length, 5, 'first status read for the five remaining issues');
  const view = await h.workflow.getPlan(viewer, 'C', 3);
  const doneTask = view.data.tasks.find((t) => t.issueKey === h.jira.issues[0].key);
  assert.deepEqual([doneTask.remote.statusName, doneTask.remote.statusCategory], ['Done', 'done']);
  assert.equal(view.data.tasks.filter((t) => t.syncStatus === 'REMOTE_MISSING').length, 1);
  const rep2 = await h.outbox.reconcileTenant(T);
  assert.equal(rep2.statusUpdated.length, 0, 'unchanged status is not rewritten');

  // Re-creating a deleted issue is an explicit operator act.
  const missing = (await h.items.listByTenant(T)).find((i) => i.status === 'REMOTE_MISSING');
  const retry = await h.outbox.retryItem(admin, missing.id, missing.recordVersion, 'Issue deleted by mistake');
  assert.equal(retry.ok, true);
  assert.equal(retry.data.issue, undefined);
  await h.outbox.dispatchDue(T);
  assert.equal(h.jira.created, 7);

  // A FAILED item whose create actually landed is recovered by reconciliation.
  const h2 = harness();
  await h2.workflow.generatePlan(approver, PLAN_INPUT);
  h2.jira.loseCreateResponse = 1;
  await h2.outbox.dispatchDue(T);
  const rep3 = await h2.outbox.reconcileTenant(T);
  assert.equal(rep3.recovered.length, 1);
  assert.equal((await h2.items.listByTenant(T)).filter((i) => i.status === 'DISPATCHED').length, 6);

  // Two issues carrying one label (created outside Diffluent's protocol) are reported.
  const h3 = harness();
  await h3.workflow.generatePlan(approver, PLAN_INPUT);
  const first = (await h3.items.listByTenant(T))[0];
  await h3.jira.createIssue({ projectKey: 'KAN', issueTypeName: 'Task', summary: 'manual copy 1', description: '', label: first.correlationLabel });
  await h3.jira.createIssue({ projectKey: 'KAN', issueTypeName: 'Task', summary: 'manual copy 2', description: '', label: first.correlationLabel });
  await h3.outbox.dispatchDue(T);
  const dup = await h3.items.get(T, first.id);
  assert.equal(dup.issue.key, 'KAN-1', 'the oldest is used');
  assert.deepEqual(dup.duplicateIssueKeys, ['KAN-2']);
  const rep4 = await h3.outbox.reconcileTenant(T);
  assert.deepEqual(rep4.duplicates, [{ itemId: first.id, issueKeys: ['KAN-1', 'KAN-2'] }]);
});

test('J9 M26: tenant isolation and role gates on outbox entry points', async () => {
  const h = harness();
  await h.workflow.generatePlan(approver, PLAN_INPUT);
  const other = { tenantId: 't-other', actorAccountId: 'u-admin', roles: ['ADMIN'] };
  assert.equal((await h.outbox.listItems(other)).data.length, 0);
  const anyItem = (await h.items.listByTenant(T))[0];
  assert.equal((await h.outbox.retryItem(other, anyItem.id, 1, 'x')).code, 'NOT_FOUND');
  assert.equal((await h.outbox.dispatchDue('t-other')).considered, 0);
  assert.equal(h.jira.created, 0);
  assert.equal((await h.outbox.dispatchNow(viewer)).code, 'FORBIDDEN');
  assert.equal((await h.outbox.reconcileNow(maker)).code, 'FORBIDDEN');
  assert.equal((await h.outbox.listItems(undefined)).code, 'UNAUTHORIZED');
  const now = await h.outbox.dispatchNow(maker);
  assert.equal(now.data.dispatched.length, 6);
  assert.equal((await h.outbox.listItems(viewer, { status: 'DISPATCHED', aggregateId: 'C' })).data.length, 6);
});

test('J10 Forge transports: request shapes, JQL injection refused, HTTP error classification', async () => {
  const calls = [];
  let reply = { status: 201, body: { id: '10001', key: 'KAN-1' }, headers: {} };
  const request = async (path, init) => {
    calls.push({ path, init });
    const r = reply;
    return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: (n) => r.headers[n] ?? null }, json: async () => r.body, text: async () => JSON.stringify(r.body) };
  };
  const jira = new ForgeJiraTransport(request);
  const label = correlationLabelOf(T, 'C:v3:release-po');
  const issue = await jira.createIssue({ projectKey: 'KAN', issueTypeName: 'Task', summary: 'Release PO', description: 'step', label });
  assert.deepEqual(issue, { id: '10001', key: 'KAN-1' });
  assert.equal(calls[0].path, '/rest/api/3/issue');
  assert.equal(calls[0].init.method, 'POST');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.fields.labels, [label]);
  assert.deepEqual(body.fields.project, { key: 'KAN' });
  assert.deepEqual(body.fields.issuetype, { name: 'Task' });
  assert.equal(body.fields.description.type, 'doc');

  reply = { status: 200, body: { issues: [{ id: '10001', key: 'KAN-1' }] }, headers: {} };
  assert.deepEqual(await jira.findIssuesByLabel('KAN', label), [{ id: '10001', key: 'KAN-1' }]);
  assert.equal(calls[1].path, '/rest/api/3/search/jql');
  assert.equal(JSON.parse(calls[1].init.body).jql, `project = "KAN" AND labels = "${label}" ORDER BY created ASC`);

  const before = calls.length;
  await assert.rejects(() => jira.findIssuesByLabel('KAN" OR project is not EMPTY OR "x', label), (e) => e instanceof IntegrationTransportError && e.retryable === false);
  await assert.rejects(() => jira.findIssuesByLabel('KAN', 'dfl-x" OR labels is not EMPTY'), IntegrationTransportError);
  await assert.rejects(() => jira.getIssueStatus('KAN-1/../../admin'), IntegrationTransportError);
  assert.equal(calls.length, before, 'refused before any request');

  reply = { status: 429, body: { errorMessages: ['rate'] }, headers: { 'Retry-After': '7' } };
  await assert.rejects(() => jira.createIssue({ projectKey: 'KAN', issueTypeName: 'Task', summary: 's', description: '', label }), (e) => e.retryable === true && e.httpStatus === 429 && e.retryAfterMs === 7000);
  reply = { status: 400, body: { errors: { issuetype: 'invalid' } }, headers: {} };
  await assert.rejects(() => jira.createIssue({ projectKey: 'KAN', issueTypeName: 'Nope', summary: 's', description: '', label }), (e) => e.retryable === false && e.httpStatus === 400);
  reply = { status: 503, body: {}, headers: {} };
  await assert.rejects(() => jira.findIssuesByLabel('KAN', label), (e) => e.retryable === true);
  reply = { status: 404, body: {}, headers: {} };
  assert.equal(await jira.getIssueStatus('KAN-9'), null);
  reply = { status: 200, body: { key: 'KAN-1', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }, headers: {} };
  assert.deepEqual(await jira.getIssueStatus('KAN-1'), { key: 'KAN-1', statusName: 'In Progress', statusCategory: 'indeterminate' });
  assert.equal(calls.at(-1).path, '/rest/api/3/issue/KAN-1?fields=status');

  const conf = new ForgeConfluenceTransport(request);
  await assert.rejects(() => conf.getPage('12/../x'), IntegrationTransportError);
  reply = { status: 200, body: { id: '123', title: 'Board minute', spaceId: '9', status: 'current', version: { number: 4 }, body: { storage: { value: '<p>ok</p>' } }, _links: { webui: '/spaces/X/pages/123' } }, headers: {} };
  const page = await conf.getPage('123');
  assert.equal(calls.at(-1).path, '/wiki/api/v2/pages/123?body-format=storage');
  assert.equal(page.versionNumber, 4);
  assert.match(page.bodyHash, /^fnv1a-/);
  assert.equal(JSON.stringify(page).includes('<p>ok</p>'), false, 'the body itself is not kept');
  reply = { status: 404, body: {}, headers: {} };
  assert.equal(await conf.getPage('123'), null);
  reply = { status: 403, body: {}, headers: {} };
  await assert.rejects(() => conf.getPage('123'), (e) => e.httpStatus === 403 && e.retryable === false);
});

function confluenceAsUser() {
  // Pages visible per user: simulates `api.asUser()` — the transport sees what the caller sees.
  const state = { user: null, pages: new Map(), visibleTo: new Map(), forbidden: new Set() };
  return {
    state,
    async getPage(pageId) {
      if (state.forbidden.has(state.user)) throw new IntegrationTransportError('HTTP 403', false, 403);
      const p = state.pages.get(pageId);
      if (!p || !(state.visibleTo.get(pageId) ?? new Set()).has(state.user)) return null;
      return { ...p };
    },
  };
}

test('J11 M26: Confluence evidence is pinned as the user, verified for drift, withdrawn with a reason', async () => {
  const conf = confluenceAsUser();
  const decisions = { getDecision: async (_t, id) => (id === 'C' ? { recordVersion: 3 } : null) };
  let now = T0;
  const ev = new EvidenceReferenceService(new InMemoryTenantStore('evidence-refs'), new InMemoryTenantStore('evidence-history'), conf, decisions, () => now);
  const as = (a) => {
    conf.state.user = a.actorAccountId;
    return a;
  };
  conf.state.pages.set('555', { id: '555', title: 'Supplier quote', spaceId: '9', status: 'current', versionNumber: 4, bodyHash: 'h4' });
  conf.state.pages.set('777', { id: '777', title: 'Draft memo', spaceId: '9', status: 'draft', versionNumber: 1, bodyHash: 'd1' });
  conf.state.visibleTo.set('555', new Set(['u-maker', 'u-checker']));
  conf.state.visibleTo.set('777', new Set(['u-maker']));

  assert.equal((await ev.pinConfluencePage(as(viewer), { decisionId: 'C', pageId: '555' }, 0)).code, 'FORBIDDEN');
  assert.equal((await ev.pinConfluencePage(as(approver), { decisionId: 'C', pageId: '555' }, 0)).code, 'NOT_FOUND', 'a page the user cannot see cannot be cited');
  assert.equal((await ev.pinConfluencePage(as(maker), { decisionId: 'NOPE', pageId: '555' }, 0)).code, 'NOT_FOUND');
  assert.equal((await ev.pinConfluencePage(as(maker), { decisionId: 'C', pageId: 'abc' }, 0)).code, 'VALIDATION_ERROR');
  assert.equal((await ev.pinConfluencePage(as(maker), { decisionId: 'C', pageId: '777' }, 0)).code, 'VALIDATION_ERROR', 'drafts are not evidence');
  conf.state.forbidden.add('u-admin');
  assert.equal((await ev.pinConfluencePage(as(admin), { decisionId: 'C', pageId: '555' }, 0)).code, 'FORBIDDEN');
  assert.equal((await ev.listEvidence(viewer, 'C')).data.length, 0, 'refusals store nothing');

  const pinned = await ev.pinConfluencePage(as(maker), { decisionId: 'C', pageId: '555', note: 'Quote for 100 EA' }, 0);
  assert.equal(pinned.ok, true);
  assert.equal(pinned.data.pinnedVersion, 4);
  assert.equal(pinned.data.pinnedBodyHash, 'h4');
  assert.equal(pinned.data.decisionVersion, 3);
  assert.equal(pinned.data.pinnedBy, 'u-maker');
  assert.equal((await ev.pinConfluencePage(as(maker), { decisionId: 'C', pageId: '555' }, 0)).code, 'STALE_VERSION', 'no silent re-pin');

  conf.state.pages.set('555', { ...conf.state.pages.get('555'), versionNumber: 5, bodyHash: 'h5' });
  now += 60_000;
  const v1 = await ev.verifyEvidence(as(checker), 'C');
  assert.equal(v1.data[0].verification.status, 'CHANGED');
  assert.equal(v1.data[0].verification.currentVersion, 5);
  assert.equal(v1.data[0].pinnedVersion, 4, 'verification never re-pins');
  conf.state.visibleTo.get('555').delete('u-checker');
  const v2 = await ev.verifyEvidence(as(checker), 'C');
  assert.equal(v2.data[0].verification.status, 'NOT_FOUND_OR_NOT_VISIBLE');
  const repin = await ev.pinConfluencePage(as(maker), { decisionId: 'C', pageId: '555' }, v2.data[0].recordVersion);
  assert.equal(repin.data.pinnedVersion, 5);
  assert.equal((await ev.withdrawEvidence(as(maker), { decisionId: 'C', pageId: '555', reason: '' }, repin.data.recordVersion)).code, 'VALIDATION_ERROR');
  const wd = await ev.withdrawEvidence(as(maker), { decisionId: 'C', pageId: '555', reason: 'Superseded by signed PO' }, repin.data.recordVersion);
  assert.equal(wd.data.status, 'WITHDRAWN');
  const hist = await ev.getEvidenceHistory(viewer, 'C', '555');
  assert.deepEqual(hist.data.map((e) => e.action), ['PINNED', 'VERIFIED', 'VERIFIED', 'REPINNED', 'WITHDRAWN']);
  assert.equal((await ev.verifyEvidence(as(checker), 'C')).data.length, 0, 'withdrawn references are not re-verified');
});

async function rovoHarness() {
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('snapshots'), ing);
  const dec = new DecisionIntakeService(new InMemoryTenantStore('decisions'), new InMemoryTenantStore('decision-versions'));
  await ing.stageCsvUpload(maker, { batchId: 'b1', reportType: 'D01_CASH', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D01_CASH });
  await ing.publishBatch(checker, 'b1', 1);
  await twin.publishSnapshot(checker, { snapshotId: 'snap-j', asOf: SYNTHETIC_AS_OF });
  let now = T0;
  const confirmations = new InMemoryTenantStore('rovo-confirmations');
  const positions = new Map();
  const routing = {
    decisionId: 'D-R1', decisionVersion: 1, requiredAmountMinor: 100000000, currency: 'INR', linkedDecisionIds: [],
    eligible: [{ actorId: 'u-cfo', basis: {} }], nextEligibleActorId: 'u-cfo', excluded: [{ actorId: 'u-mgr', reason: 'limit 50000000 below amount' }], note: 'Lowest sufficient limit first.',
  };
  const rovo = new RovoIntelligenceService(twin, dec, {
    confirmations,
    lifecycle: { getPosition: async (_t, id) => positions.get(id) ?? null },
    approvals: { getApprovalRouting: async (auth, id, v) => ({ ok: true, data: { ...routing, decisionId: id, decisionVersion: v }, version: 1, traceId: 't' }) },
    now: () => now,
  });
  return { rovo, dec, twin, confirmations, positions, clock: { advance: (ms) => (now += ms) } };
}

const DRAFT = {
  decisionId: 'D-R1', typeKey: 'procurement', title: 'Rovo Draft', objective: 'Demand cover', departmentId: 'PROC', snapshotId: 'snap-j',
  sku: 'RM-001', supplierId: 'SUP-A', quantity: '100', unit: 'EA', unitPriceMinor: 1000000, currency: 'INR',
};

test('J12 M25: Rovo writes need the same user to confirm the exact payload in time, once', async () => {
  const r = await rovoHarness();
  assert.equal((await r.rovo.prepareDecisionDraft(viewer, DRAFT)).code, 'FORBIDDEN');
  assert.equal((await r.rovo.prepareDecisionDraft(checker, DRAFT)).code, 'FORBIDDEN');
  const p = await r.rovo.prepareDecisionDraft(maker, { ...DRAFT, actorAccountId: 'u-evil', ownerId: 'u-evil', roles: ['ADMIN'], confirmed: true, tenantId: 't-other' });
  assert.equal(p.ok, true, JSON.stringify(p.issues));
  assert.match(p.data.summary, /^Prepared, NOT done/);
  const id = p.data.data.confirmationId;
  assert.match(id, /^RCF#[0-9a-f]{32}$/);
  const stored = await r.confirmations.get(T, id);
  assert.equal(stored.requestedBy, 'u-maker');
  for (const smuggled of ['actorAccountId', 'ownerId', 'roles', 'confirmed', 'tenantId']) assert.equal(smuggled in stored.payload, false, smuggled);
  assert.equal((await r.dec.getDecision(maker, 'D-R1')).code, 'NOT_FOUND', 'nothing written before confirmation');

  // Only the requester sees and can confirm it; others cannot even tell it exists.
  assert.equal((await r.rovo.listMyConfirmations(maker2)).data.length, 0);
  const mine = await r.rovo.listMyConfirmations(maker);
  assert.equal(mine.data.length, 1);
  const hash = mine.data[0].payloadHash;
  assert.equal((await r.rovo.confirmPrepared(maker2, id, hash)).code, 'NOT_FOUND');
  assert.equal((await r.rovo.confirmPrepared({ ...maker, tenantId: 't-other' }, id, hash)).code, 'NOT_FOUND');
  assert.equal((await r.rovo.confirmPrepared(maker, id, 'tampered')).code, 'CONFLICT');
  assert.equal((await r.rovo.confirmPrepared(maker, 'RCF#00', hash)).code, 'NOT_FOUND');

  const ok = await r.rovo.confirmPrepared(maker, id, hash);
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  const created = await r.dec.getDecision(viewer, 'D-R1');
  assert.equal(created.data.ownerId, 'u-maker');
  assert.equal(created.data.sourceRef, `rovo-confirmation:${id}`);
  assert.equal((await r.confirmations.get(T, id)).status, 'COMPLETED');
  assert.equal((await r.rovo.confirmPrepared(maker, id, hash)).code, 'CONFLICT', 'single use');
  assert.equal(created.data.recordVersion, 1);

  // Expiry.
  const p2 = await r.rovo.prepareDecisionDraft(maker, { ...DRAFT, decisionId: 'D-R2' });
  const rec2 = await r.confirmations.get(T, p2.data.data.confirmationId);
  r.clock.advance(15 * 60_000);
  const late = await r.rovo.confirmPrepared(maker, rec2.id, rec2.payloadHash);
  assert.equal(late.code, 'CONFLICT');
  assert.match(late.issues[0].message, /expired/);
  assert.equal((await r.confirmations.get(T, rec2.id)).status, 'EXPIRED');
  assert.equal((await r.dec.getDecision(maker, 'D-R2')).code, 'NOT_FOUND');

  // Cancel: requester only; a cancelled request cannot be confirmed.
  const p3 = await r.rovo.prepareDecisionDraft(maker, { ...DRAFT, decisionId: 'D-R3' });
  const id3 = p3.data.data.confirmationId;
  assert.equal((await r.rovo.cancelPrepared(maker2, id3)).code, 'NOT_FOUND');
  assert.equal((await r.rovo.cancelPrepared(maker, id3)).data.status, 'CANCELLED');
  assert.equal((await r.rovo.confirmPrepared(maker, id3, (await r.confirmations.get(T, id3)).payloadHash)).code, 'CONFLICT');

  // An existing decision id is not overwritten through Rovo.
  assert.equal((await r.rovo.prepareDecisionDraft(maker, DRAFT)).code, 'CONFLICT');
});

test('J12b M25: crash after the claim is recovered by the same user without a second write; stale submissions fail', async () => {
  const r = await rovoHarness();
  const p = await r.rovo.prepareDecisionDraft(maker, DRAFT);
  const rec = await r.confirmations.get(T, p.data.data.confirmationId);
  // The first confirmation dies after M05 saved the draft, before the request was completed.
  const realCreate = r.dec.createOrUpdateDraft.bind(r.dec);
  r.dec.createOrUpdateDraft = async (...args) => {
    await realCreate(...args);
    throw new Error('runtime terminated');
  };
  const crashed = await r.rovo.confirmPrepared(maker, rec.id, rec.payloadHash);
  assert.equal(crashed.code, 'INTERNAL_ERROR');
  assert.equal((await r.confirmations.get(T, rec.id)).status, 'CONFIRMED');
  r.dec.createOrUpdateDraft = realCreate;
  assert.equal((await r.rovo.confirmPrepared(maker2, rec.id, rec.payloadHash)).code, 'NOT_FOUND', 'recovery is the requester only');
  const recovered = await r.rovo.confirmPrepared(maker, rec.id, rec.payloadHash);
  assert.equal(recovered.ok, true, JSON.stringify(recovered.issues));
  assert.equal((await r.confirmations.get(T, rec.id)).status, 'COMPLETED');
  assert.equal((await r.dec.getDecision(maker, 'D-R1')).data.recordVersion, 1, 'exactly one write');

  // Submission pins the version: an edit after preparation makes the confirmation fail.
  const sub = await r.rovo.prepareDecisionSubmission(maker, 'D-R1');
  assert.equal(sub.ok, true);
  assert.equal((await r.rovo.prepareDecisionSubmission(maker2, 'D-R1')).code, 'FORBIDDEN', 'owner only');
  await r.dec.createOrUpdateDraft(maker, { ...DRAFT, title: 'Edited after preparation' }, 1);
  const subRec = await r.confirmations.get(T, sub.data.data.confirmationId);
  const stale = await r.rovo.confirmPrepared(maker, subRec.id, subRec.payloadHash);
  assert.equal(stale.ok, false);
  assert.equal((await r.confirmations.get(T, subRec.id)).status, 'FAILED');
  assert.equal((await r.dec.getDecision(maker, 'D-R1')).data.status, 'DRAFT');
});

test('J13 M25: read actions use the authoritative services; governance acts are always refused', async () => {
  const r = await rovoHarness();
  const p = await r.rovo.prepareDecisionDraft(maker, DRAFT);
  const rec = await r.confirmations.get(T, p.data.data.confirmationId);
  await r.rovo.confirmPrepared(maker, rec.id, rec.payloadHash);
  r.positions.set('D-R1', { stage: 'PENDING_APPROVAL', decisionVersion: 1 });
  const st = await r.rovo.getDecisionStatus(viewer, 'D-R1');
  assert.equal(st.data.data.stage, 'PENDING_APPROVAL');
  assert.match(st.data.summary, /stage PENDING_APPROVAL/);
  assert.equal((await r.rovo.getDecisionStatus(undefined, 'D-R1')).code, 'UNAUTHORIZED');
  const route = await r.rovo.explainApprovalRouting(viewer, 'D-R1');
  assert.match(route.data.summary, /Next eligible approver: u-cfo/);
  const req = await r.rovo.getDataRequirements(viewer, { decisionId: 'D-R1' });
  assert.ok(req.data.missingFields.includes('snapshot.D07_BUDGET'));
  assert.equal((await r.rovo.getDataRequirements(viewer, {})).code, 'VALIDATION_ERROR');

  for (const action of [...Object.keys(ROVO_FORBIDDEN_ACTIONS), 'somethingElse']) {
    const res = r.rovo.refuseGovernanceAction(action);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'FORBIDDEN');
    assert.match(res.issues[0].message, /^Rovo cannot /);
  }
  for (const m of ['approveDecision', 'reserveResources', 'createDecisionDraftConfirmed', 'submitDecisionConfirmed', 'executeDecision']) {
    assert.equal(r.rovo[m], undefined, `${m} must not exist on the Rovo adapter`);
  }

  // Manifest: confirmation is not a Rovo action; prepare actions are CREATE/UPDATE (automation-
  // triggered agents cannot invoke them); no action points at a governance function.
  const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
  const actionsYaml = manifest.slice(manifest.indexOf('  action:'), manifest.indexOf('  scheduledTrigger:'));
  const keysAndFns = [...actionsYaml.matchAll(/^\s+(?:- key|function): (\S+)$/gm)].map((m) => m[1]);
  assert.equal(keysAndFns.length, 16);
  assert.equal(keysAndFns.some((k) => /confirm|approve|reserve|execute|purchase|activate/i.test(k)), false, keysAndFns.join(','));
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("defineAuthed('confirmRovoAction'"));
  assert.equal(/export async function rovo\w*(Approve|Reserve|Confirm|Execute|Purchase)/.test(src), false);
  assert.match(manifest, /key: prepare-decision-draft[\s\S]*?actionVerb: CREATE/);
  assert.match(manifest, /key: prepare-decision-submission[\s\S]*?actionVerb: UPDATE/);
});

test('J14 identity for Rovo actions and triggers comes only from the platform context', async () => {
  const grants = { activeRolesFor: async (t, a) => (t === 'abc-123' && a === 'u-1' ? ['MAKER'] : []) };
  assert.equal(cloudIdFromInstallContext('ari:cloud:jira::site/abc-123'), 'abc-123');
  assert.equal(cloudIdFromInstallContext('ari:cloud:jira::site/abc-123/../x'), null);
  const ctx = platformInvocationContext({ principal: { accountId: 'u-1' }, installContext: 'ari:cloud:jira::site/abc-123' });
  const auth = await resolveTenantContext(ctx, grants);
  assert.deepEqual([auth.tenantId, auth.actorAccountId, [...auth.roles]], ['abc-123', 'u-1', ['MAKER']]);
  // The tenant key equals the one a Custom UI resolver gets from context.cloudId.
  const ui = await resolveTenantContext({ accountId: 'u-1', cloudId: 'abc-123', installContext: 'ari:cloud:jira::site/abc-123' }, grants);
  assert.equal(ui.tenantId, auth.tenantId);
  await assert.rejects(() => resolveTenantContext(platformInvocationContext({ installContext: 'ari:cloud:jira::site/abc-123' }), grants), /actor identity/);
  await assert.rejects(() => resolveTenantContext(platformInvocationContext(undefined), grants), /tenant identity/);
  assert.equal(platformTenantId({ installContext: 'ari:cloud:jira::site/abc-123' }), 'abc-123');
  assert.throws(() => platformTenantId({}), /tenant identity/);

  // Rovo action inputs: strict formats, identity-looking inputs are ignored.
  const d = draftInputFromRovoAction({ ...DRAFT, quantity: '100 EA', unitPrice: '1000000 INR', accountId: 'u-evil', unit: 'KG', currency: 'USD' });
  assert.deepEqual([d.quantity, d.unit, d.unitPriceMinor, d.currency], ['100', 'EA', 1000000, 'INR']);
  assert.equal('accountId' in d, false);
  for (const bad of [{ quantity: '1.5 EA', unitPrice: '1 INR' }, { quantity: '100', unitPrice: '1 INR' }, { quantity: '100 EA', unitPrice: '10.50 INR' }, { quantity: '100 EA', unitPrice: '100 inr' }]) {
    assert.throws(() => draftInputFromRovoAction({ ...DRAFT, ...bad }), /must be/);
  }
});
