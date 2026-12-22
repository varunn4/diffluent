import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTenantStore } from '../dist/src/repositories/memory-repository.js';
import { IngestionService } from '../dist/src/services/m03-ingestion.js';
import { BusinessTwinService } from '../dist/src/services/m02-business-twin.js';
import { DecisionIntakeService } from '../dist/src/services/m05-decision-intake.js';
import { RovoIntelligenceService } from '../dist/src/integrations/m25-rovo.js';
import { AtlassianIntegrationService } from '../dist/src/integrations/m26-atlassian.js';
import { buildCommandCentreView } from '../dist/src/services/m27-command-centre.js';
import { SYNTHETIC_AS_OF, SYNTHETIC_CSV_D01_CASH } from '../dist/fixtures/day1-inr-paise.js';

const maker = { tenantId: 't-demo', actorAccountId: 'u-maker', roles: ['MAKER'] };
const checker = { tenantId: 't-demo', actorAccountId: 'u-checker', roles: ['CHECKER'] };

test('Phase 6 M25: Rovo requires confirmation for draft/submit and forbids autonomous approve/reserve', async () => {
  const ing = new IngestionService(new InMemoryTenantStore('batches'), new InMemoryTenantStore('batch-index'), new InMemoryTenantStore('batch-history'));
  const twin = new BusinessTwinService(new InMemoryTenantStore('snapshots'), ing);
  const dec = new DecisionIntakeService(new InMemoryTenantStore('decisions'), new InMemoryTenantStore('decision-versions'));
  const rovo = new RovoIntelligenceService(twin, dec, {
    confirmations: new InMemoryTenantStore('rovo-confirmations'),
    lifecycle: { getPosition: async () => null },
    approvals: { getApprovalRouting: async () => ({ ok: false, code: 'NOT_FOUND', issues: [], traceId: 't' }) },
  });

  await ing.stageCsvUpload(maker, { batchId: 'b1', reportType: 'D01_CASH', asOf: SYNTHETIC_AS_OF, csvContent: SYNTHETIC_CSV_D01_CASH });
  await ing.publishBatch(checker, 'b1', 1);
  await twin.publishSnapshot(checker, { snapshotId: 'snap-1', asOf: SYNTHETIC_AS_OF });

  const ctx = await rovo.getBusinessContext(maker, 'snap-1');
  assert.equal(ctx.ok, true);
  assert.ok(ctx.data.missingFields.includes('D07_BUDGET'));

  // Workstream J: a caller-supplied `confirmed` flag is no longer accepted anywhere. Rovo only
  // PREPARES; nothing is persisted as a decision until the same user confirms in the UI.
  assert.equal(rovo.createDecisionDraftConfirmed, undefined);
  assert.equal(rovo.submitDecisionConfirmed, undefined);
  const prepared = await rovo.prepareDecisionDraft(maker, {
    decisionId: 'D-R1',
    typeKey: 'procurement',
    title: 'Rovo Draft',
    objective: 'Demand',
    departmentId: 'PROC',
    snapshotId: 'snap-1',
    sku: 'RM-001',
    supplierId: 'SUP-A',
    quantity: '100',
    unit: 'EA',
    unitPriceMinor: 1000000,
    currency: 'INR',
    confirmed: true,
  });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.data.data.status, 'PENDING');
  const notCreated = await dec.getDecision(maker, 'D-R1');
  assert.equal(notCreated.ok, false);
  assert.equal(notCreated.code, 'NOT_FOUND');

  const noAuto = await rovo.rejectAutonomousGovernance('approveDecision');
  assert.equal(noAuto.ok, false);
  assert.equal(noAuto.code, 'FORBIDDEN');
});

test('Phase 6 M26 & M27: idempotent Jira outbox reconciliation & RibbonView derives from backend state', async () => {
  let createdCount = 0;
  const fakeIssues = new Map();
  const jiraTransport = {
    async findIssueByCorrelation(_proj, corr) {
      return fakeIssues.get(corr) ?? null;
    },
    async createIssue(_proj, _sum, corr) {
      createdCount++;
      const issue = { id: `100${createdCount}`, key: `KAN-${createdCount}` };
      fakeIssues.set(corr, issue);
      return issue;
    },
  };
  const m26 = new AtlassianIntegrationService(jiraTransport);
  const outboxItem = {
    event: {
      eventId: 'e1',
      tenantId: 't-demo',
      eventType: 'JIRA_CREATE_EXECUTION_TASK',
      aggregateId: 'C',
      occurredAt: new Date().toISOString(),
      idempotencyKey: 'C:v1:release-po',
      payload: { projectKey: 'KAN', summary: 'Release PO', correlationId: 'C:v1:release-po' },
    },
    status: 'PENDING',
    attempts: 0,
  };

  const first = await m26.dispatchOutboxItem(maker, outboxItem);
  const retry = await m26.dispatchOutboxItem(maker, outboxItem);
  assert.equal(first.ok, true);
  assert.equal(retry.ok, true);
  assert.equal(createdCount, 1);

  const view = buildCommandCentreView(maker, { snapshot: null, decision: null, lifecycleStage: 'STALE' });
  assert.equal(view.ok, true);
  assert.equal(view.data.ribbonNodes.length, 6);
  assert.ok(view.data.confidenceLabel.includes('Unavailable'));
  assert.equal(view.data.ribbonNodes.find((n) => n.id === 'APPROVAL')?.status, 'REWORK');

  const rejView = buildCommandCentreView(maker, { snapshot: null, decision: null, lifecycleStage: 'REJECTED' });
  assert.equal(rejView.data.ribbonNodes.find((n) => n.id === 'APPROVAL')?.status, 'UNAVAILABLE');
  assert.equal(rejView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.status, 'UNAVAILABLE');
  assert.equal(rejView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.detail, 'NOT APPLICABLE — Decision rejected');

  const revView = buildCommandCentreView(maker, { snapshot: null, decision: null, lifecycleStage: 'REVISION_REQUESTED' });
  assert.equal(revView.data.ribbonNodes.find((n) => n.id === 'APPROVAL')?.status, 'REWORK');
  assert.equal(revView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.status, 'UPCOMING');
  assert.equal(revView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.detail, 'Awaiting revised decision');

  const apprView = buildCommandCentreView(maker, { snapshot: null, decision: null, lifecycleStage: 'APPROVED_PENDING_RESERVE' });
  assert.equal(apprView.data.ribbonNodes.find((n) => n.id === 'APPROVAL')?.status, 'COMPLETED');
  assert.equal(apprView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.status, 'ACTIVE');
  assert.match(apprView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.detail ?? '', /ready to reserve/i);

  const compView = buildCommandCentreView(maker, { snapshot: null, decision: null, lifecycleStage: 'COMPLETED' });
  assert.equal(compView.data.ribbonNodes.find((n) => n.id === 'IMPACT')?.status, 'COMPLETED');
});
