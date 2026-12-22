/**
 * The UI's catalogue of backend operations, grouped by the six Ribbon Logic V1.0 groups.
 *
 * Every entry names a resolver defined in src/index.ts (checked by tests/workstream-k-ui.test.mjs)
 * and the payload fields that resolver reads. Nothing here carries identity, roles or sample
 * values: identity is derived server-side, and every id or amount is typed by the user or picked
 * from a list the backend returned.
 */

export type GroupKey = 'INPUTS' | 'EVIDENCE' | 'ANALYSIS' | 'DECISION' | 'APPROVAL' | 'IMPACT';

export type FieldType = 'text' | 'int' | 'money' | 'json' | 'list' | 'textarea' | 'select' | 'file' | 'date';

export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type: FieldType;
  readonly optional?: boolean;
  readonly options?: readonly string[];
  /** Shown under the field: format or meaning (never a value). */
  readonly hint?: string;
  /** For `file` or `money`: the payload field that receives the converted value. */
  readonly into?: string;
  /** For `money`: send integer minor units as a string (for string-typed backend fields). */
  readonly asString?: boolean;
}

export interface OperationSpec {
  readonly resolver: string;
  readonly title: string;
  readonly group: GroupKey;
  readonly section: string;
  readonly kind: 'read' | 'write';
  readonly fields: readonly FieldSpec[];
  /** Write accepts an idempotency key: the UI sends one per attempt and reuses it on retry. */
  readonly idempotent?: boolean;
  /** Governance-significant write: a second, explicit click is required. */
  readonly confirm?: boolean;
  readonly description?: string;
  /** Not shown as a form: reached only through a row action, so the user acts on what they see. */
  readonly rowOnly?: boolean;
  /** Buttons on each listed row; payload fields are copied from the row (payload field → row field). */
  readonly rowActions?: readonly RowAction[];
}

export interface RowAction {
  readonly label: string;
  readonly resolver: string;
  readonly map: Readonly<Record<string, string>>;
  readonly confirm?: boolean;
  /** Shown only when the row's field has one of these values. */
  readonly when?: { readonly field: string; readonly values: readonly unknown[] };
}

export const GROUPS: readonly { readonly key: GroupKey; readonly label: string; readonly blurb: string }[] = [
  { key: 'INPUTS', label: 'Inputs', blurb: 'Organisation, data batches, snapshots, configuration, rules and access.' },
  { key: 'EVIDENCE', label: 'Evidence', blurb: 'Confluence evidence, related decisions and the decision passport.' },
  { key: 'ANALYSIS', label: 'Analysis', blurb: 'Persisted analyses, scenarios, feasibility and forecasting.' },
  { key: 'DECISION', label: 'Decision', blurb: 'Drafts, versions, submission, Rovo requests and revalidation.' },
  { key: 'APPROVAL', label: 'Approval', blurb: 'Controls, approval routing, authority, delegation and reservations.' },
  { key: 'IMPACT', label: 'Impact', blurb: 'Lifecycle, execution tasks in Jira, actuals and verified outcomes.' },
];

const REPORT_TYPES = ['D01_CASH', 'D02_RECEIVABLES', 'D03_PAYABLES', 'D04_STOCK', 'D05_OPEN_PO', 'D06_SALES_DEMAND', 'D07_BUDGET', 'D08_DEMAND_HISTORY', 'D09_FX_RATES', 'MANUAL_RETURNS'];
const ORG_UNIT_TYPES = 'DEPARTMENT|LOCATION|COST_CENTRE';
const ROLES = ['MAKER', 'CHECKER', 'APPROVER', 'ADMIN', 'VIEWER', 'BUSINESS_RULE_OWNER', 'TECHNICAL_OWNER'];
const RULE_IDS = ['BL01', 'BL02', 'BL03', 'BL04', 'BL05', 'BL06', 'BL07'];
const STAGES = ['SUBMITTED', 'EVALUATING', 'REVIEW', 'PENDING_APPROVAL', 'APPROVED_PENDING_RESERVE', 'RESERVED', 'EXECUTING', 'PARTIALLY_EXECUTED', 'COMPLETED', 'VERIFIED', 'CLOSED', 'STALE', 'RECOVERY', 'REVISION_REQUESTED', 'REJECTED', 'CANCELLED', 'EXPIRED'];
const OUTBOX_STATUSES = ['PENDING', 'IN_FLIGHT', 'FAILED', 'DISPATCHED', 'DEAD', 'REMOTE_MISSING'];

const f = {
  text: (name: string, label: string, hint?: string): FieldSpec => ({ name, label, type: 'text', ...(hint ? { hint } : {}) }),
  opt: (name: string, label: string, hint?: string): FieldSpec => ({ name, label, type: 'text', optional: true, ...(hint ? { hint } : {}) }),
  int: (name: string, label: string, hint?: string): FieldSpec => ({ name, label, type: 'int', ...(hint ? { hint } : {}) }),
  optInt: (name: string, label: string, hint?: string): FieldSpec => ({ name, label, type: 'int', optional: true, ...(hint ? { hint } : {}) }),
  json: (name: string, label: string, hint: string, optional = false): FieldSpec => ({ name, label, type: 'json', hint, ...(optional ? { optional } : {}) }),
  list: (name: string, label: string, optional = false): FieldSpec => ({ name, label, type: 'list', hint: 'Comma-separated', ...(optional ? { optional } : {}) }),
  select: (name: string, label: string, options: readonly string[], optional = false): FieldSpec => ({ name, label, type: 'select', options, ...(optional ? { optional } : {}) }),
  date: (name: string, label: string, optional = false): FieldSpec => ({ name, label, type: 'date', ...(optional ? { optional } : {}) }),
  money: (name: string, into: string, label: string, hint = 'Normal currency units (e.g. 1500000 or 1500000.50); converted to minor units internally', asString = false): FieldSpec => ({
    name, into, label, type: 'money', hint, ...(asString ? { asString } : {}),
  }),
  optMoney: (name: string, into: string, label: string, hint = 'Normal currency units (e.g. 1500000 or 1500000.50); converted to minor units internally', asString = false): FieldSpec => ({
    name, into, label, type: 'money', optional: true, hint, ...(asString ? { asString } : {}),
  }),
};

const DEC = f.text('decisionId', 'Decision id');
const VER = f.int('decisionVersion', 'Decision version');
const EXP = f.int('expectedVersion', 'Expected record version', 'The version you are changing (from the record you loaded)');
const SCOPE: readonly FieldSpec[] = [
  f.opt('locationId', 'Location scope'),
  f.opt('sku', 'SKU scope'),
  f.opt('sourceId', 'Data source scope'),
  f.opt('counterpartyId', 'Counterparty scope', 'e.g. SUPPLIER.<id> or CUSTOMER.<id>'),
  f.opt('currency', 'Currency scope', 'ISO 4217'),
  f.opt('jurisdiction', 'Jurisdiction scope', 'e.g. IN'),
];
const AUTH_SCOPE_HINT = '{"kind":"ORGANISATION"} or {"kind":"SCOPED","departmentIds":[…],"decisionTypeKeys":[…]}';

export const OPERATIONS: readonly OperationSpec[] = [
  // ---------------------------------------------------------------- INPUTS
  { resolver: 'whoAmI', title: 'My identity and roles', group: 'INPUTS', section: 'Access', kind: 'read', fields: [] },
  { resolver: 'listGrants', title: 'Role grants', group: 'INPUTS', section: 'Access', kind: 'read', fields: [] },
  { resolver: 'grantRole', title: 'Grant a role', group: 'INPUTS', section: 'Access', kind: 'write', idempotent: true, fields: [f.text('targetActorId', 'Atlassian account id'), f.select('role', 'Role', ROLES), f.list('scopeUnitIds', 'Unit scope', true), f.opt('orgId', 'Organisation id')], description: 'Governance roles need a second administrator to confirm.' },
  { resolver: 'confirmRoleGrant', title: 'Confirm a governance role grant', group: 'INPUTS', section: 'Access', kind: 'write', confirm: true, fields: [f.text('targetActorId', 'Atlassian account id'), f.select('role', 'Role', ROLES), EXP] },
  { resolver: 'revokeRole', title: 'Revoke a role', group: 'INPUTS', section: 'Access', kind: 'write', confirm: true, fields: [f.text('targetActorId', 'Atlassian account id'), f.select('role', 'Role', ROLES), EXP] },
  { resolver: 'bootstrapTenantAdmin', title: 'Claim the first tenant administrator', group: 'INPUTS', section: 'Access', kind: 'write', confirm: true, fields: [], description: 'One time only, for a Jira administrator of this site.' },

  { resolver: 'getOrgProfile', title: 'Organisation profile', group: 'INPUTS', section: 'Organisation', kind: 'read', fields: [f.text('orgId', 'Organisation id')] },
  { resolver: 'saveOrgDraft', title: 'Save organisation draft', group: 'INPUTS', section: 'Organisation', kind: 'write', idempotent: true, fields: [f.text('id', 'Organisation id'), f.text('name', 'Name'), f.text('industry', 'Industry'), f.opt('baseCurrency', 'Base currency', 'ISO 4217'), f.opt('timezone', 'Time zone', 'IANA, e.g. Asia/Kolkata'), f.opt('fiscalStart', 'Fiscal year start', 'MM-DD'), f.json('units', 'Units', `[{"id":…,"name":…,"type":"${ORG_UNIT_TYPES}","active":true}]`, true), f.optInt('expectedVersion', 'Expected record version')] },
  { resolver: 'activateOrgProfile', title: 'Activate organisation profile', group: 'INPUTS', section: 'Organisation', kind: 'write', confirm: true, idempotent: true, fields: [f.text('orgId', 'Organisation id'), EXP] },
  { resolver: 'deactivateOrgUnit', title: 'Deactivate an organisation unit', group: 'INPUTS', section: 'Organisation', kind: 'write', confirm: true, fields: [f.text('orgId', 'Organisation id'), f.text('unitId', 'Unit id'), EXP] },

  { resolver: 'stageCsvBatch', title: 'Upload a CSV report', group: 'INPUTS', section: 'Data batches', kind: 'write', idempotent: true, fields: [f.text('batchId', 'Batch id'), f.select('reportType', 'Report type', REPORT_TYPES), f.date('asOf', 'Data as of'), f.opt('sourceId', 'Data source id', 'Per-source settings (D05 meaning, D06 mapping) key on it'), { name: 'csvFile', label: 'CSV file', type: 'file', into: 'csvContent', hint: 'Header row first; see the D01–D09 contracts' }] },
  { resolver: 'stageManualReturns', title: 'Enter returns manually', group: 'INPUTS', section: 'Data batches', kind: 'write', idempotent: true, fields: [f.text('batchId', 'Batch id'), f.date('asOf', 'Data as of'), f.opt('sourceId', 'Data source id'), f.json('rows', 'Return rows', 'Text values: returnId, orderId, sku, locationId, qty, unit, condition (RESALEABLE|NON_RESALEABLE), returnDate, currency, revenueReversalMinor, refundMinor, refundDate; optional lineId, customerId, originalUnitCostMinor, recoverableValueMinor')] },
  { resolver: 'stageManualCapacity', title: 'Enter capacity manually', group: 'INPUTS', section: 'Data batches', kind: 'write', fields: [f.text('batchId', 'Batch id'), f.date('asOf', 'Data as of'), f.text('resourceId', 'Resource id'), f.text('locationId', 'Location id'), f.text('maxQty', 'Maximum quantity', 'Exact decimal'), f.text('usedQty', 'Used quantity', 'Exact decimal'), f.text('unit', 'Unit')] },
  { resolver: 'batchStageCsvBatches', title: 'Upload multiple CSV reports', group: 'INPUTS', section: 'Data batches', kind: 'write', fields: [f.json('items', 'Batch items', '[{"reportType":"D01_CASH","asOf":"YYYY-MM-DD","csvContent":"..."}]')] },
  { resolver: 'batchPublishBatches', title: 'Publish all staged batches (checker)', group: 'INPUTS', section: 'Data batches', kind: 'write', confirm: true, fields: [f.list('batchIds', 'Batch ids (leave blank for all staged)', true)] },
  { resolver: 'getCsvSchemas', title: 'CSV schemas & templates', group: 'INPUTS', section: 'Data batches', kind: 'read', fields: [] },
  { resolver: 'listBatches', title: 'All batches', group: 'INPUTS', section: 'Data batches', kind: 'read', fields: [] },
  { resolver: 'listPublishedBatches', title: 'Published batches', group: 'INPUTS', section: 'Data batches', kind: 'read', fields: [] },
  { resolver: 'getBatch', title: 'Batch detail', group: 'INPUTS', section: 'Data batches', kind: 'read', fields: [f.text('batchId', 'Batch id')] },
  { resolver: 'getBatchHistory', title: 'Batch history', group: 'INPUTS', section: 'Data batches', kind: 'read', fields: [f.text('batchId', 'Batch id')] },
  { resolver: 'publishBatch', title: 'Publish a batch (checker)', group: 'INPUTS', section: 'Data batches', kind: 'write', confirm: true, idempotent: true, fields: [f.text('batchId', 'Batch id'), EXP, f.opt('acceptPartialReason', 'Accept partial: reason', 'Only when quarantined rows remain and you accept the valid rows')] },

  { resolver: 'publishSnapshot', title: 'Publish a business snapshot', group: 'INPUTS', section: 'Snapshots', kind: 'write', confirm: true, fields: [f.text('snapshotId', 'Snapshot id'), f.date('asOf', 'As of')] },
  { resolver: 'listSnapshots', title: 'Snapshots', group: 'INPUTS', section: 'Snapshots', kind: 'read', fields: [] },
  { resolver: 'getSnapshotHead', title: 'Current data head', group: 'INPUTS', section: 'Snapshots', kind: 'read', fields: [], description: 'The published snapshot with the latest data date; approved decisions are revalidated against it.' },
  { resolver: 'getSnapshot', title: 'Snapshot detail', group: 'INPUTS', section: 'Snapshots', kind: 'read', fields: [f.text('snapshotId', 'Snapshot id')] },

  { resolver: 'registerSourceDraft', title: 'Register data source draft', group: 'INPUTS', section: 'Data sources', kind: 'write', fields: [f.text('sourceId', 'Source id'), f.text('name', 'Source name'), f.select('reportType', 'Report type', REPORT_TYPES), f.select('confirmationPolicy', 'Confirmation policy', ['CONFIRMED_ONLY', 'ROW_LEVEL', 'UNCONFIRMED']), f.optInt('expectedVersion', 'Expected record version')] },
  { resolver: 'approveDataSource', title: 'Approve data source (checker)', group: 'INPUTS', section: 'Data sources', kind: 'write', confirm: true, fields: [f.text('sourceId', 'Source id'), f.text('evidenceRef', 'Evidence reference'), EXP] },
  { resolver: 'getDataSource', title: 'Data source detail', group: 'INPUTS', section: 'Data sources', kind: 'read', fields: [f.text('sourceId', 'Source id')] },
  { resolver: 'listDataSources', title: 'Data sources', group: 'INPUTS', section: 'Data sources', kind: 'read', fields: [] },

  { resolver: 'recordCashObligation', title: 'Record cash obligation', group: 'INPUTS', section: 'Cash obligations', kind: 'write', fields: [f.text('obligationId', 'Obligation id'), f.select('category', 'Category', ['PAYROLL', 'STATUTORY', 'LOAN_PRINCIPAL', 'LOAN_INTEREST', 'RENT', 'UTILITIES', 'CONTRACTUAL', 'REFUND']), f.text('description', 'Description'), f.money('amountMajor', 'amountMinor', 'Amount (currency units)'), f.text('currency', 'Currency', 'ISO 4217'), f.date('dueDate', 'Contractual due date', true), f.date('expectedDate', 'Expected payment date', true), f.date('confirmedPaymentDate', 'Confirmed payment date', true), f.date('authorisationDate', 'Refund authorisation date', true), f.money('paidMajor', 'paidMinor', 'Paid (currency units)'), f.money('outstandingMajor', 'outstandingMinor', 'Outstanding (currency units)'), f.select('paymentStatus', 'Payment status', ['UNPAID', 'PARTIAL', 'PAID']), f.select('recurrence', 'Recurrence', ['NONE', 'WEEKLY', 'MONTHLY', 'QUARTERLY']), f.list('evidenceIds', 'Evidence ids', true), f.list('relatedObligationIds', 'Related obligation ids', true), f.opt('creditNoteId', 'Credit note id'), f.opt('linkedSupplierInvoiceId', 'Linked supplier invoice id')] },
  { resolver: 'confirmNoAdditionalObligations', title: 'Confirm no additional obligations', group: 'INPUTS', section: 'Cash obligations', kind: 'write', confirm: true, fields: [f.date('asOf', 'As of'), f.text('note', 'Confirmation note')] },
  { resolver: 'proposePaymentRevision', title: 'Propose supplier payment revision', group: 'INPUTS', section: 'Cash obligations', kind: 'write', fields: [f.text('revisionId', 'Revision id'), f.text('invoiceOrObligationId', 'Invoice or obligation id'), f.date('originalDueDate', 'Original contractual due date'), f.date('previousDate', 'Previous scheduled date'), f.date('revisedDate', 'Revised payment date'), f.money('amountMajor', 'amountMinor', 'Amount (currency units)'), f.text('currency', 'Currency', 'ISO 4217'), f.text('reason', 'Reason'), f.list('evidenceIds', 'Evidence ids', true), f.select('supplierAgreed', 'Supplier agreed', ['true', 'false']), f.date('effectiveDate', 'Effective date')] },
  { resolver: 'validatePaymentRevision', title: 'Validate payment revision (checker)', group: 'INPUTS', section: 'Cash obligations', kind: 'write', confirm: true, fields: [f.text('revisionId', 'Revision id'), EXP] },
  { resolver: 'listCashObligations', title: 'Cash obligations', group: 'INPUTS', section: 'Cash obligations', kind: 'read', fields: [] },
  { resolver: 'listPaymentRevisions', title: 'Payment schedule revisions', group: 'INPUTS', section: 'Cash obligations', kind: 'read', fields: [] },
  { resolver: 'getNoAdditionalObligations', title: 'No-additional-obligations confirmation', group: 'INPUTS', section: 'Cash obligations', kind: 'read', fields: [f.date('asOf', 'As of')] },

  { resolver: 'listParameters', title: 'Configuration parameters', group: 'INPUTS', section: 'Configuration', kind: 'read', fields: [] },
  { resolver: 'getParameterHistory', title: 'Parameter history', group: 'INPUTS', section: 'Configuration', kind: 'read', fields: [f.text('key', 'Parameter key'), ...SCOPE] },
  { resolver: 'proposeParameterChange', title: 'Propose a parameter change', group: 'INPUTS', section: 'Configuration', kind: 'write', fields: [f.text('key', 'Parameter key'), ...SCOPE, f.json('value', 'Value', 'For MONEY use normal currency units: {"kind":"MONEY","amount":"1500000","currency":"INR"} (converted to minor units internally); or {"kind":"DURATION","duration":{…}} / {"kind":"ENUM","value":…} / {"kind":"CALENDAR","weekendDays":[0,6],"holidays":[…]}'), f.text('reason', 'Reason'), f.text('evidenceRef', 'Evidence reference'), EXP], description: 'Takes effect only after a second business-rule owner approves.' },
  { resolver: 'approveParameterChange', title: 'Approve a parameter change', group: 'INPUTS', section: 'Configuration', kind: 'write', confirm: true, fields: [f.text('key', 'Parameter key'), ...SCOPE, EXP] },
  { resolver: 'rejectParameterChange', title: 'Reject a parameter change', group: 'INPUTS', section: 'Configuration', kind: 'write', fields: [f.text('key', 'Parameter key'), ...SCOPE, f.text('reason', 'Reason'), EXP] },
  { resolver: 'batchProposeParameters', title: 'Propose multiple parameters', group: 'INPUTS', section: 'Configuration', kind: 'write', fields: [f.json('items', 'Parameter changes', '[{"key":…,"value":…,"reason":…,"evidenceRef":…}]')] },
  { resolver: 'batchApproveParameters', title: 'Approve pending parameters', group: 'INPUTS', section: 'Configuration', kind: 'write', confirm: true, fields: [f.json('items', 'Parameters to approve (leave blank for all pending)', '[{"key":…}]', true)] },
  { resolver: 'checkAnalysisReadiness', title: 'Check configuration & data readiness', group: 'INPUTS', section: 'Configuration', kind: 'read', fields: [f.opt('decisionId', 'Decision id')] },
  { resolver: 'listMyPendingActions', title: 'My pending actions', group: 'INPUTS', section: 'Access', kind: 'read', fields: [] },
  { resolver: 'listSelectorOptions', title: 'Searchable selector options', group: 'INPUTS', section: 'Snapshots', kind: 'read', fields: [f.opt('snapshotId', 'Snapshot id')] },

  { resolver: 'listPolicies', title: 'Policies', group: 'INPUTS', section: 'Policies', kind: 'read', fields: [] },
  { resolver: 'getPolicy', title: 'Policy detail', group: 'INPUTS', section: 'Policies', kind: 'read', fields: [f.text('policyId', 'Policy id')] },
  { resolver: 'savePolicyDraft', title: 'Save policy draft', group: 'INPUTS', section: 'Policies', kind: 'write', idempotent: true, fields: [f.json('policy', 'Policy', '{"policyId","name","metricKey","operator":">=|<=|>|<|==","threshold":"decimal","unit","severity":"HARD|SOFT|CONDITIONAL|ADVISORY","validFrom":"YYYY-MM-DD","evidenceId","scope"}'), f.optInt('expectedVersion', 'Expected record version')] },
  { resolver: 'publishPolicy', title: 'Publish a policy', group: 'INPUTS', section: 'Policies', kind: 'write', confirm: true, idempotent: true, fields: [f.text('policyId', 'Policy id'), EXP] },
  { resolver: 'archivePolicy', title: 'Archive a policy', group: 'INPUTS', section: 'Policies', kind: 'write', confirm: true, fields: [f.text('policyId', 'Policy id'), EXP] },
  { resolver: 'rollbackPolicy', title: 'Roll back a policy', group: 'INPUTS', section: 'Policies', kind: 'write', confirm: true, idempotent: true, fields: [f.text('policyId', 'Policy id'), f.int('targetRecordVersion', 'Version to restore')] },

  { resolver: 'getBusinessRuleStatus', title: 'Business-rule status', group: 'INPUTS', section: 'Business rules', kind: 'read', fields: [] },
  { resolver: 'getBusinessRuleHistory', title: 'Business-rule history', group: 'INPUTS', section: 'Business rules', kind: 'read', fields: [f.select('ruleId', 'Rule', RULE_IDS)] },
  { resolver: 'recordBusinessRuleDecision', title: 'Record a business-rule decision (rule owner)', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.select('ruleId', 'Rule', RULE_IDS), f.text('ruleVersion', 'Rule version', 'Implemented versions: 1, 1.0, V0.3, V0.3.1'), f.select('decision', 'Decision', ['APPROVED', 'REJECTED', 'AMENDMENT_REQUESTED']), f.text('evidenceRef', 'Evidence reference'), f.opt('notes', 'Notes'), EXP], description: 'Records the business owner\'s own decision. Nothing is approved by default.' },
  { resolver: 'recordTechnicalAcceptance', title: 'Record technical acceptance', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.select('ruleId', 'Rule', RULE_IDS), f.text('ruleVersion', 'Rule version', 'Must match the approved rule version (e.g. 1 or V0.3.1)'), f.text('verificationRef', 'Verification reference'), EXP] },
  { resolver: 'activateBusinessRule', title: 'Activate a business rule (rule owner)', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.select('ruleId', 'Rule', RULE_IDS), f.text('ruleVersion', 'Rule version', 'Must match the approved rule version (e.g. 1 or V0.3.1)'), f.text('evidenceRef', 'Evidence reference'), EXP] },
  { resolver: 'revokeBusinessRule', title: 'Revoke a business rule', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.select('ruleId', 'Rule', RULE_IDS), f.text('reason', 'Reason'), f.text('evidenceRef', 'Evidence reference'), EXP] },
  { resolver: 'batchApproveBusinessRules', title: 'Approve selected business rules', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.list('ruleIds', 'Rule ids', true), f.text('ruleVersion', 'Rule version'), f.text('evidenceRef', 'Evidence reference'), f.opt('notes', 'Notes')] },
  { resolver: 'batchTechnicalAcceptBusinessRules', title: 'Record technical acceptance (BL04, BL05, BL07)', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.list('ruleIds', 'Rule ids', true), f.text('verificationRef', 'Verification reference')] },
  { resolver: 'activateAllEligibleRules', title: 'Activate all eligible rules', group: 'INPUTS', section: 'Business rules', kind: 'write', confirm: true, fields: [f.opt('evidenceRef', 'Evidence reference')] },
  { resolver: 'runTechnicalPlatformVerification', title: 'Run live technical verification (BL04, BL05, BL07)', group: 'INPUTS', section: 'Business rules', kind: 'write', fields: [], description: 'TECHNICAL_OWNER only: tests live storage atomicity/concurrency, integration stores, and Rovo/Jira/Confluence without touching business data.' },

  // ---------------------------------------------------------------- EVIDENCE
  { resolver: 'listEvidence', title: 'Evidence references', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'read', fields: [DEC] },
  { resolver: 'publishReportToConfluence', title: 'Publish report to Confluence', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'write', confirm: true, fields: [f.text('spaceId', 'Confluence space id', 'Numeric space ID'), f.text('title', 'Page title'), { name: 'summary', label: 'Report summary', type: 'textarea' }] },
  { resolver: 'pinConfluenceEvidence', title: 'Pin a Confluence page as evidence', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'write', fields: [DEC, f.text('pageId', 'Confluence page id', 'Numeric id from the page URL'), f.opt('note', 'Note'), f.int('expectedVersion', 'Expected record version', '0 to pin a new page; the current version to re-pin')], description: 'Read as you: you can only cite pages you can see.' },
  { resolver: 'verifyEvidence', title: 'Verify evidence is unchanged', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'write', fields: [DEC] },
  { resolver: 'withdrawEvidence', title: 'Withdraw evidence', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'write', confirm: true, fields: [DEC, f.text('pageId', 'Confluence page id'), f.text('reason', 'Reason'), EXP] },
  { resolver: 'getEvidenceHistory', title: 'Evidence history', group: 'EVIDENCE', section: 'Confluence evidence', kind: 'read', fields: [DEC, f.text('pageId', 'Confluence page id')] },

  { resolver: 'scanDecisionLinks', title: 'Scan for related decisions', group: 'EVIDENCE', section: 'Related decisions', kind: 'write', fields: [DEC] },
  { resolver: 'listDecisionLinks', title: 'Related decisions', group: 'EVIDENCE', section: 'Related decisions', kind: 'read', fields: [DEC] },
  { resolver: 'reviewDecisionLink', title: 'Confirm or reject a relationship (checker)', group: 'EVIDENCE', section: 'Related decisions', kind: 'write', confirm: true, fields: [DEC, f.text('linkedDecisionId', 'Related decision id'), f.select('outcome', 'Outcome', ['CONFIRMED', 'REJECTED']), f.text('reason', 'Reason'), f.opt('basis', 'Basis'), f.opt('reference', 'Reference'), EXP], description: 'A shared counterparty alone is not a relationship.' },

  { resolver: 'getPassportTimeline', title: 'Decision passport', group: 'EVIDENCE', section: 'Passport', kind: 'read', fields: [DEC] },

  // ---------------------------------------------------------------- ANALYSIS
  { resolver: 'runAnalysis', title: 'Run analysis', group: 'ANALYSIS', section: 'Analyses', kind: 'write', idempotent: true, fields: [DEC, VER, f.list('scenarioIds', 'Scenario ids', true)] },
  { resolver: 'getLatestAnalysis', title: 'Latest analysis', group: 'ANALYSIS', section: 'Analyses', kind: 'read', fields: [DEC, VER] },
  { resolver: 'listAnalyses', title: 'Analysis runs', group: 'ANALYSIS', section: 'Analyses', kind: 'read', fields: [DEC, VER] },
  { resolver: 'getAnalysis', title: 'Analysis detail', group: 'ANALYSIS', section: 'Analyses', kind: 'read', fields: [f.text('analysisId', 'Analysis id')] },
  { resolver: 'compareAnalyses', title: 'Compare analyses', group: 'ANALYSIS', section: 'Analyses', kind: 'read', fields: [f.list('analysisIds', 'Analysis ids')] },

  { resolver: 'getFeasibilityEvidence', title: 'Feasibility evidence', group: 'ANALYSIS', section: 'Feasibility', kind: 'read', fields: [DEC, VER] },
  { resolver: 'assignResidualShortage', title: 'Assign a residual shortage', group: 'ANALYSIS', section: 'Feasibility', kind: 'write', fields: [DEC, VER, f.text('ownerId', 'Owner account id'), f.text('trackingRef', 'Tracking reference'), f.int('residualUnits', 'Residual units'), EXP] },
  { resolver: 'confirmReceiptDependencies', title: 'Confirm receipt dependencies', group: 'ANALYSIS', section: 'Feasibility', kind: 'write', confirm: true, fields: [DEC, VER, f.text('evidenceRef', 'Evidence reference'), EXP] },

  { resolver: 'listScenarios', title: 'Scenarios', group: 'ANALYSIS', section: 'Scenarios', kind: 'read', fields: [f.opt('decisionId', 'Decision id')] },
  { resolver: 'getScenario', title: 'Scenario detail', group: 'ANALYSIS', section: 'Scenarios', kind: 'read', fields: [f.text('scenarioId', 'Scenario id')] },
  { resolver: 'saveScenario', title: 'Save a scenario', group: 'ANALYSIS', section: 'Scenarios', kind: 'write', idempotent: true, fields: [f.text('scenarioId', 'Scenario id'), DEC, VER, f.text('baseSnapshotId', 'Base snapshot id'), f.select('type', 'Type', ['BASELINE', 'PROPOSED', 'CUSTOM', 'STRESS', 'REPAIRED']), f.json('overrides', 'Assumption overrides', '[{"variable":…,"value":"text","unit":…,"reason":…}] — variables from the parameter catalogue'), f.optInt('expectedVersion', 'Expected record version')] },

  { resolver: 'listForecastCandidates', title: 'Forecast model candidates', group: 'ANALYSIS', section: 'Forecasting', kind: 'read', fields: [] },
  { resolver: 'trainForecastCandidate', title: 'Train a forecast candidate', group: 'ANALYSIS', section: 'Forecasting', kind: 'write', fields: [f.text('modelId', 'Model id'), f.text('sku', 'SKU'), f.text('locationId', 'Location id'), f.json('history', 'Weekly history', '[{"weekStart":"YYYY-MM-DD (Monday)","qty":<number>,"source":"UPLOAD|SYNTHETIC|VERIFIED_OUTCOME","ref":…}] — each row must match published D08 data or a verified outcome (ref = outcome id)')] },
  { resolver: 'promoteForecastCandidate', title: 'Promote a candidate (independent reviewer)', group: 'ANALYSIS', section: 'Forecasting', kind: 'write', confirm: true, fields: [f.text('modelId', 'Model id'), EXP] },

  // ---------------------------------------------------------------- DECISION
  { resolver: 'listDecisions', title: 'Decisions', group: 'DECISION', section: 'Decisions', kind: 'read', fields: [] },
  { resolver: 'getDecision', title: 'Decision detail', group: 'DECISION', section: 'Decisions', kind: 'read', fields: [DEC] },
  { resolver: 'getDecisionVersion', title: 'A decision version', group: 'DECISION', section: 'Decisions', kind: 'read', fields: [DEC, f.int('version', 'Version')] },
  {
    resolver: 'saveDecisionDraft', title: 'Save decision draft', group: 'DECISION', section: 'Decisions', kind: 'write', idempotent: true,
    fields: [
      DEC, f.text('typeKey', 'Decision type', 'Supported: procurement'), f.text('title', 'Title'), f.text('objective', 'Objective'), f.text('departmentId', 'Department id'),
      f.text('snapshotId', 'Snapshot id'), f.text('sku', 'SKU'), f.text('supplierId', 'Supplier id'), f.text('quantity', 'Quantity', 'Whole number'),
      f.text('unit', 'Unit'), f.int('unitPriceMinor', 'Unit price (minor units)'), f.text('currency', 'Currency', 'ISO 4217'),
      f.date('deliveryDate', 'Delivery date', true), f.opt('locationId', 'Location id'), f.opt('legalEntityId', 'Legal entity id'), f.opt('fxContractRef', 'FX contract reference'),
      f.json('landedCost', 'Landed cost components', '{"freightMinor":…,"purchaseDiscountMinor":…,"nonRecoverableTaxMinor":…} — integers; omit unknown components', true),
      f.json('payments', 'Payment schedule', '[{"date":"YYYY-MM-DD","amountMinor":…}] — must reconcile to quantity × price', true),
      f.list('evidenceIds', 'Evidence ids', true), f.json('declaredLinks', 'Declared related decisions', '[{"decisionId":…,"basis":"LINKED_REQUEST|CONTRACT|PROJECT|COMMON_ECONOMIC_PURPOSE","reference":…}]', true),
      f.opt('requestRef', 'Request reference'), f.opt('contractRef', 'Contract reference'), f.opt('projectRef', 'Project reference'), f.optInt('expectedVersion', 'Expected record version'),
    ],
  },
  { resolver: 'submitDecision', title: 'Submit for review', group: 'DECISION', section: 'Decisions', kind: 'write', confirm: true, idempotent: true, fields: [DEC, EXP] },

  {
    resolver: 'listRovoConfirmations', title: 'My pending Rovo requests', group: 'DECISION', section: 'Rovo requests', kind: 'read', fields: [],
    description: 'Requests Rovo prepared for you. Read the content below; nothing happens until you confirm it here.',
    rowActions: [
      { label: 'Confirm', resolver: 'confirmRovoAction', map: { confirmationId: 'id', payloadHash: 'payloadHash' }, confirm: true, when: { field: 'expired', values: [false] } },
      { label: 'Cancel', resolver: 'cancelRovoAction', map: { confirmationId: 'id' }, when: { field: 'status', values: ['PENDING'] } },
    ],
  },
  { resolver: 'confirmRovoAction', title: 'Confirm a Rovo request', group: 'DECISION', section: 'Rovo requests', kind: 'write', confirm: true, rowOnly: true, fields: [f.text('confirmationId', 'Request id'), f.text('payloadHash', 'Content hash')] },
  { resolver: 'cancelRovoAction', title: 'Cancel a Rovo request', group: 'DECISION', section: 'Rovo requests', kind: 'write', rowOnly: true, fields: [f.text('confirmationId', 'Request id')] },

  { resolver: 'getDecisionRevalidationStatus', title: 'Revalidation status', group: 'DECISION', section: 'Revalidation', kind: 'read', fields: [DEC] },
  { resolver: 'recordDecisionRevalidation', title: 'Record revalidation', group: 'DECISION', section: 'Revalidation', kind: 'write', confirm: true, fields: [DEC, VER, f.text('analysisRef', 'Analysis id'), f.int('policyEpoch', 'Policy epoch'), EXP] },
  { resolver: 'getDataRevalidationStatus', title: 'Revalidation against new data', group: 'DECISION', section: 'Revalidation', kind: 'read', fields: [DEC] },
  { resolver: 'revalidateDecision', title: 'Revalidate on the current data (independent)', group: 'DECISION', section: 'Revalidation', kind: 'write', confirm: true, fields: [DEC], description: 'Re-runs the remaining scope on the data head. A failed hard constraint or a worse verdict marks the decision STALE; holds are kept.' },
  { resolver: 'revalidateActiveDecisions', title: 'Revalidate all approved decisions', group: 'DECISION', section: 'Revalidation', kind: 'write', confirm: true, fields: [], description: 'Processes up to 10 decisions per run; decisions you made are skipped.' },
  { resolver: 'listRevalidationRuns', title: 'Revalidation runs', group: 'DECISION', section: 'Revalidation', kind: 'read', fields: [DEC] },
  { resolver: 'startRecovery', title: 'Start recovery of a stale decision', group: 'DECISION', section: 'Recovery', kind: 'write', confirm: true, fields: [DEC, f.text('reason', 'Reason')], description: 'Freezes executed and bound events and measures the remaining scope. Then save a new version for the remainder, pinned to the current data, and link it.' },
  { resolver: 'getRecoveryPlan', title: 'Recovery plan', group: 'DECISION', section: 'Recovery', kind: 'read', fields: [DEC] },
  { resolver: 'linkRecoveryVersion', title: 'Link the recovery version', group: 'DECISION', section: 'Recovery', kind: 'write', confirm: true, fields: [DEC, f.int('newVersion', 'New decision version'), EXP], description: 'Only the remaining quantity can be covered; the version then needs a fresh independent approval.' },

  // ---------------------------------------------------------------- APPROVAL
  { resolver: 'evaluateControls', title: 'Evaluate internal controls', group: 'APPROVAL', section: 'Controls', kind: 'write', fields: [DEC, VER] },
  { resolver: 'getApprovalWorkspaceState', title: 'Approval workspace state', group: 'APPROVAL', section: 'Controls', kind: 'read', fields: [DEC] },
  { resolver: 'reconcileLifecycle', title: 'Reconcile lifecycle with submitted decision', group: 'APPROVAL', section: 'Controls', kind: 'write', fields: [DEC, VER] },

  { resolver: 'getApprovalRecord', title: 'Approval record', group: 'APPROVAL', section: 'Approval', kind: 'read', fields: [DEC, VER] },
  { resolver: 'getApprovalRouting', title: 'Who can approve, and why', group: 'APPROVAL', section: 'Approval', kind: 'read', fields: [DEC, VER] },
  { resolver: 'getApprovalHistory', title: 'Approval history', group: 'APPROVAL', section: 'Approval', kind: 'read', fields: [DEC, VER] },
  { resolver: 'recordApprovalCheck', title: 'Record checker review', group: 'APPROVAL', section: 'Approval', kind: 'write', confirm: true, idempotent: true, fields: [DEC, VER, f.text('expiresAt', 'Check expires at', 'ISO timestamp')] },
  { resolver: 'approveDecision', title: 'Approve', group: 'APPROVAL', section: 'Approval', kind: 'write', confirm: true, idempotent: true, fields: [DEC, VER, f.list('conditions', 'Conditions', true), EXP] },
  { resolver: 'rejectDecision', title: 'Reject', group: 'APPROVAL', section: 'Approval', kind: 'write', confirm: true, fields: [DEC, VER, f.text('reason', 'Reason'), EXP] },
  { resolver: 'escalateApproval', title: 'Escalate to the next eligible approver', group: 'APPROVAL', section: 'Approval', kind: 'write', confirm: true, fields: [DEC, VER, f.text('reason', 'Reason'), EXP] },
  { resolver: 'markApprovalStale', title: 'Mark approval stale', group: 'APPROVAL', section: 'Approval', kind: 'write', confirm: true, fields: [DEC, VER, f.text('reason', 'Reason'), EXP] },
  { resolver: 'revalidateApprovalAuthority', title: 'Revalidate approver authority', group: 'APPROVAL', section: 'Approval', kind: 'write', fields: [DEC, VER, EXP] },

  { resolver: 'listAuthorityMatrix', title: 'Authority matrix', group: 'APPROVAL', section: 'Authority & delegation', kind: 'read', fields: [] },
  { resolver: 'getAuthorityHistory', title: 'Authority history', group: 'APPROVAL', section: 'Authority & delegation', kind: 'read', fields: [f.text('subjectId', 'Approver or delegation id')] },
  {
    resolver: 'setApprovalAuthority', title: 'Propose approver authority (rule owner)', group: 'APPROVAL', section: 'Authority & delegation', kind: 'write', confirm: true,
    fields: [
      f.text('approverActorId', 'Approver account id'), f.optMoney('limitMajor', 'limitMinor', 'Limit (currency units)', 'Set by the business owner in normal currency units (e.g. 500000 for ₹5L) — converted to minor units internally', true), f.opt('currency', 'Currency'),
      f.text('evidenceRef', 'Evidence reference'), f.select('status', 'Status', ['ACTIVE', 'REVOKED'], true), f.opt('tier', 'Tier'),
      f.json('scope', 'Scope', AUTH_SCOPE_HINT, true), f.opt('effectiveFrom', 'Effective from', 'ISO timestamp'), f.opt('effectiveTo', 'Effective to', 'ISO timestamp'),
      f.optMoney('monthlyCumulativeLimitMajor', 'monthlyCumulativeLimitMinor', 'Monthly cumulative limit (currency units)', 'Normal currency units — converted to minor units internally', true), f.opt('reason', 'Reason'), EXP,
    ],
    description: 'A second business-rule owner must confirm before it can be used.',
  },
  { resolver: 'confirmApprovalAuthority', title: 'Confirm approver authority', group: 'APPROVAL', section: 'Authority & delegation', kind: 'write', confirm: true, fields: [f.text('approverActorId', 'Approver account id'), EXP] },
  { resolver: 'proposeDelegation', title: 'Propose a delegation', group: 'APPROVAL', section: 'Authority & delegation', kind: 'write', confirm: true, fields: [f.text('delegatorActorId', 'Delegator account id'), f.text('delegateActorId', 'Delegate account id'), f.money('limitMajor', 'limitMinor', 'Limit (currency units)', 'Normal currency units (e.g. 500000 for ₹5L) — converted to minor units internally', true), f.json('scope', 'Scope', AUTH_SCOPE_HINT), f.text('validFrom', 'Valid from', 'ISO timestamp'), f.text('validTo', 'Valid to', 'ISO timestamp'), f.text('reason', 'Reason'), f.text('evidenceRef', 'Evidence reference')] },
  { resolver: 'confirmDelegation', title: 'Confirm a delegation', group: 'APPROVAL', section: 'Authority & delegation', kind: 'write', confirm: true, fields: [f.text('delegationId', 'Delegation id'), EXP] },
  { resolver: 'revokeDelegation', title: 'Revoke a delegation', group: 'APPROVAL', section: 'Authority & delegation', kind: 'write', confirm: true, fields: [f.text('delegationId', 'Delegation id'), f.text('reason', 'Reason'), EXP] },

  { resolver: 'getDecisionReservation', title: 'Reservation of a decision', group: 'APPROVAL', section: 'Reservations', kind: 'read', fields: [DEC, VER] },
  { resolver: 'listCommitments', title: 'All active holds and in-flight proposals', group: 'APPROVAL', section: 'Reservations', kind: 'read', fields: [] },
  { resolver: 'reserveResources', title: 'Reserve resources', group: 'APPROVAL', section: 'Reservations', kind: 'write', confirm: true, idempotent: true, fields: [DEC, VER, f.json('allocations', 'Allocations', '[{"resourceKey":"CASH:<account>|BUDGET:<budget>:<dept>|STOCK:<sku>:<location>|CAP:<resource>:<location>","amountMinor":<integer>}] — keys as in the snapshot')] },
  { resolver: 'cancelReservation', title: 'Release an unbound hold', group: 'APPROVAL', section: 'Reservations', kind: 'write', confirm: true, idempotent: true, fields: [f.text('reservationId', 'Reservation id'), EXP, f.text('reason', 'Reason')] },
  { resolver: 'bindReservation', title: 'Bind a hold to an obligation', group: 'APPROVAL', section: 'Reservations', kind: 'write', confirm: true, idempotent: true, fields: [f.text('reservationId', 'Reservation id'), f.money('bindAmountMajor', 'bindAmountMinor', 'Amount (currency units)'), f.text('obligationId', 'Obligation id'), EXP] },
  { resolver: 'consumeReservation', title: 'Consume against actuals', group: 'APPROVAL', section: 'Reservations', kind: 'write', confirm: true, idempotent: true, fields: [f.text('reservationId', 'Reservation id'), f.money('consumeAmountMajor', 'consumeAmountMinor', 'Amount (currency units)'), EXP] },

  // ---------------------------------------------------------------- IMPACT
  { resolver: 'getCommandCentre', title: 'Command Centre', group: 'IMPACT', section: 'Command Centre', kind: 'read', fields: [f.opt('decisionId', 'Decision id'), f.opt('snapshotId', 'Snapshot id')], description: 'The Ribbon above shows this for the decision in context.' },
  { resolver: 'getLifecycleState', title: 'Lifecycle stage', group: 'IMPACT', section: 'Lifecycle', kind: 'read', fields: [DEC] },
  { resolver: 'getLifecycleHistory', title: 'Lifecycle history', group: 'IMPACT', section: 'Lifecycle', kind: 'read', fields: [DEC] },
  { resolver: 'transitionLifecycle', title: 'Move to the next stage', group: 'IMPACT', section: 'Lifecycle', kind: 'write', confirm: true, idempotent: true, fields: [DEC, VER, f.select('targetStage', 'Target stage', STAGES), f.opt('reason', 'Reason'), EXP], description: 'Each stage has server-side prerequisites and role rules.' },

  { resolver: 'generateExecutionPlan', title: 'Generate Jira execution tasks', group: 'IMPACT', section: 'Execution in Jira', kind: 'write', confirm: true, fields: [DEC, VER, f.text('projectKey', 'Jira project key'), f.text('issueTypeName', 'Jira issue type')], description: 'Tasks are queued and sent to Jira by the outbox; re-running never duplicates them.' },
  { resolver: 'getExecutionPlan', title: 'Execution plan and Jira sync', group: 'IMPACT', section: 'Execution in Jira', kind: 'read', fields: [DEC, VER] },
  { resolver: 'listOutbox', title: 'Jira outbox', group: 'IMPACT', section: 'Execution in Jira', kind: 'read', fields: [f.opt('aggregateId', 'Decision id'), f.select('status', 'Status', OUTBOX_STATUSES, true)] },
  { resolver: 'getOutboxItemHistory', title: 'Outbox item history', group: 'IMPACT', section: 'Execution in Jira', kind: 'read', fields: [f.text('itemId', 'Outbox item id')] },
  { resolver: 'dispatchOutboxNow', title: 'Send due items to Jira now', group: 'IMPACT', section: 'Execution in Jira', kind: 'write', fields: [] },
  { resolver: 'reconcileOutboxNow', title: 'Reconcile with Jira', group: 'IMPACT', section: 'Execution in Jira', kind: 'write', fields: [] },
  { resolver: 'retryOutboxItem', title: 'Retry a failed item', group: 'IMPACT', section: 'Execution in Jira', kind: 'write', confirm: true, fields: [f.text('itemId', 'Outbox item id'), EXP, f.text('reason', 'Reason')] },

  { resolver: 'recordActualEvent', title: 'Record an actual', group: 'IMPACT', section: 'Actuals & outcomes', kind: 'write', idempotent: true, fields: [f.text('eventId', 'Event id'), DEC, f.text('taskId', 'Task or document id'), f.select('eventType', 'Type', ['RECEIPT', 'INVOICE', 'PAYMENT', 'JIRA_DONE']), f.date('effectiveDate', 'Effective date'), f.opt('qty', 'Quantity', 'Exact decimal; required for receipts'), f.opt('unit', 'Unit'), f.optMoney('amountMajor', 'amountMinor', 'Amount (currency units)', 'Required for invoices and payments; converted to minor units internally', true), f.opt('currency', 'Currency'), f.list('evidenceIds', 'Evidence ids', true)] },
  { resolver: 'listActualEvents', title: 'Actuals', group: 'IMPACT', section: 'Actuals & outcomes', kind: 'read', fields: [DEC] },
  { resolver: 'verifyOutcome', title: 'Verify the outcome (independent)', group: 'IMPACT', section: 'Actuals & outcomes', kind: 'write', confirm: true, fields: [DEC, VER, f.list('evidenceIds', 'Your evidence ids'), f.opt('notes', 'Notes')], description: 'Planned figures come from the decision, actuals from recorded receipts and invoices.' },
  { resolver: 'getOutcome', title: 'Verified outcome', group: 'IMPACT', section: 'Actuals & outcomes', kind: 'read', fields: [DEC, VER] },
];

/** Context fields the user can pin once and reuse across forms. */
export const CONTEXT_FIELDS = ['decisionId', 'decisionVersion', 'snapshotId'] as const;
