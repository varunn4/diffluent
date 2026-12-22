/**
 * Diffluent Custom UI. Every screen is generated from the operation catalogue (operations.ts),
 * grouped by the six Ribbon Logic V1.0 groups, and talks only to the real resolvers.
 *
 * - Identity and roles are never sent: the backend derives them from the Forge context.
 * - No ids, amounts or metrics are hardcoded; ids come from what the user types or picks ("Use").
 * - Governance-significant writes need a second, explicit click.
 * - Writes that accept an idempotency key get one per intent, reused on retry.
 */
import { invoke } from '@forge/bridge';
import { CONTEXT_FIELDS, GROUPS, OPERATIONS, type FieldSpec, type GroupKey, type OperationSpec, type RowAction } from './operations';
import { buildPayload, IdempotencyKeys, majorToMinor, rowActionPayload } from './payload';
import { el, renderFailure, renderResult, type RenderHooks, type ResultEnvelope } from './render';

type ContextKey = (typeof CONTEXT_FIELDS)[number];
interface UiContext { decisionId?: string; decisionVersion?: number; snapshotId?: string }

interface RibbonNode { id: string; label: string; status: string; detail: string }
interface CommandCentreView {
  decisionId: string | null;
  decisionTitle: string;
  lifecycleStage: string;
  snapshotId: string | null;
  coverageComplete: boolean;
  ribbonNodes: RibbonNode[];
  confidenceLabel: string;
  evidenceCount: number;
  missingFields: string[];
}

const ARM_MS = 10_000;
const ctx: UiContext = {};

function randomKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('Secure random numbers are unavailable; writes that need a request key are disabled.');
  const b = c.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
const keys = new IdempotencyKeys(randomKey);

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

/** Calls a resolver. A transport failure is reported, never hidden, with honest retry advice. */
async function call(op: Pick<OperationSpec, 'resolver' | 'kind' | 'idempotent'>, payload: Record<string, unknown>): Promise<ResultEnvelope> {
  try {
    return (await invoke(op.resolver, payload)) as ResultEnvelope;
  } catch (e) {
    const advice =
      op.kind === 'read'
        ? 'It is safe to try again.'
        : op.idempotent
          ? 'Sending the same request again is safe: it carries the same request key, so it is applied at most once.'
          : 'The change may or may not have been applied. Reload the record before trying again.';
    return { ok: false, code: 'NETWORK_ERROR', issues: [{ field: '', message: `The request did not complete (${e instanceof Error ? e.message : String(e)}). ${advice}` }] };
  }
}

// ------------------------------------------------------------------------------ context bar
const CTX_STORAGE_KEY = 'diffluent.ui.context.v1';

function saveContext(): void {
  try {
    localStorage.setItem(CTX_STORAGE_KEY, JSON.stringify(ctx));
  } catch {
    // ignore storage quota errors
  }
}

function loadSavedContext(): void {
  try {
    const raw = localStorage.getItem(CTX_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<UiContext>;
    if (typeof parsed.decisionId === 'string') ctx.decisionId = parsed.decisionId;
    if (typeof parsed.decisionVersion === 'number') ctx.decisionVersion = parsed.decisionVersion;
    if (typeof parsed.snapshotId === 'string') ctx.snapshotId = parsed.snapshotId;
    for (const k of CONTEXT_FIELDS) {
      if (ctx[k] !== undefined) byId<HTMLInputElement>(`ctx-${k}`).value = String(ctx[k]);
    }
  } catch {
    // ignore
  }
}

function setContext(next: UiContext): void {
  for (const k of CONTEXT_FIELDS) {
    const v = next[k];
    if (v === undefined) continue;
    const prev = ctx[k];
    (ctx as Record<ContextKey, unknown>)[k] = v;
    const input = byId<HTMLInputElement>(`ctx-${k}`);
    input.value = String(v);
    // Forms follow the context unless the user typed something else into them.
    document.querySelectorAll<HTMLInputElement>(`input[data-ctx="${k}"]`).forEach((f) => {
      if (f.value === '' || f.value === String(prev ?? '')) f.value = String(v);
    });
  }
  saveContext();
  void refreshRibbon();
}

function readContextBar(): void {
  const id = byId<HTMLInputElement>('ctx-decisionId').value.trim();
  const ver = byId<HTMLInputElement>('ctx-decisionVersion').value.trim();
  const snap = byId<HTMLInputElement>('ctx-snapshotId').value.trim();
  const versionError = ver !== '' && !/^\d+$/.test(ver);
  byId('ctx-error').textContent = versionError ? 'Decision version must be a whole number.' : '';
  if (versionError) return;
  delete ctx.decisionId; delete ctx.decisionVersion; delete ctx.snapshotId;
  setContext({ ...(id ? { decisionId: id } : {}), ...(ver ? { decisionVersion: Number(ver) } : {}), ...(snap ? { snapshotId: snap } : {}) });
}

const hooks = (rowActions?: readonly RowAction[], onRowAction?: RenderHooks['onRowAction']): RenderHooks => ({
  onUse: (c) => setContext(c),
  ...(rowActions ? { rowActions } : {}),
  ...(onRowAction ? { onRowAction } : {}),
});

// ------------------------------------------------------------------------------ ribbon & home
async function refreshRibbon(): Promise<void> {
  const res = await call({ resolver: 'getCommandCentre', kind: 'read' }, { ...(ctx.decisionId ? { decisionId: ctx.decisionId } : {}), ...(ctx.snapshotId ? { snapshotId: ctx.snapshotId } : {}) });
  const ribbon = byId('ribbon');
  ribbon.replaceChildren();
  if (!res.ok) {
    byId('stage-pill').textContent = res.code === 'FORBIDDEN' || res.code === 'UNAUTHORIZED' ? 'No access' : 'Unavailable';
    ribbon.append(renderFailure(res));
    return;
  }
  const cc = res.data as CommandCentreView;
  byId('decision-heading').textContent = cc.decisionTitle;
  byId('stage-pill').textContent = `Stage: ${cc.lifecycleStage}`;
  for (const n of cc.ribbonNodes) {
    const node = el('button', { class: `ribbon-node ${n.status}`, type: 'button', title: 'Open this group' }, el('div', { class: 'stage-label' }, n.label), el('div', { class: 'stage-detail' }, `${n.status} · ${n.detail}`));
    node.addEventListener('click', () => showGroup(n.id as GroupKey));
    ribbon.append(node);
  }
  byId('card-confidence').textContent = cc.confidenceLabel;
  byId('card-coverage').textContent = `Snapshot ${cc.snapshotId ?? 'not selected'} · coverage ${cc.coverageComplete ? 'complete' : 'incomplete or unknown'} · evidence references ${cc.evidenceCount}`;
  byId('card-missing').textContent = cc.missingFields.length ? `Missing: ${cc.missingFields.join(', ')}` : cc.decisionId ? 'No missing fields reported.' : 'No decision selected.';
}

async function refreshPendingBell(): Promise<void> {
  const res = await call({ resolver: 'listMyPendingActions', kind: 'read' }, {});
  const bell = byId<HTMLButtonElement>('bell-btn');
  if (!res.ok || !Array.isArray(res.data)) {
    bell.textContent = 'Pending actions';
    return;
  }
  const items = res.data as { id: string; title: string; detail: string; group: GroupKey; section: string; priority: string }[];
  bell.textContent = `Pending actions (${items.length})`;
  const inbox = byId('inbox-panel');
  inbox.replaceChildren(
    el('h3', {}, `My Pending Actions (${items.length})`),
    items.length === 0
      ? el('div', { class: 'muted' }, 'No pending approvals, publications, or confirmations assigned to your roles.')
      : el('div', { class: 'table-wrap' }, el('table', {}, el('tbody', {}, ...items.map((it) => {
          const go = el('button', { class: 'link', type: 'button' }, 'Open');
          go.addEventListener('click', () => {
            inbox.hidden = true;
            showGroup(it.group);
            document.getElementById(`sec-${it.group}-${it.section}`)?.scrollIntoView({ behavior: 'smooth' });
          });
          return el('tr', {}, el('td', {}, el('strong', {}, it.title)), el('td', {}, it.detail), el('td', {}, it.priority), el('td', {}, go));
        })))),
  );
}

async function refreshHome(): Promise<void> {
  const [who, rules, rovo, readiness] = await Promise.all([
    call({ resolver: 'whoAmI', kind: 'read' }, {}),
    call({ resolver: 'getBusinessRuleStatus', kind: 'read' }, {}),
    call({ resolver: 'listRovoConfirmations', kind: 'read' }, {}),
    call({ resolver: 'checkAnalysisReadiness', kind: 'read' }, { ...(ctx.decisionId ? { decisionId: ctx.decisionId } : {}) }),
  ]);
  const roles = who.ok ? ((who.data as { roles: string[] }).roles ?? []) : null;
  let ruleText = 'Business-rule status unavailable.';
  if (rules.ok && Array.isArray(rules.data)) {
    const rows = rules.data as { ruleId: string; status: string; effective: boolean }[];
    const effective = rows.filter((r) => r.effective).map((r) => r.ruleId);
    ruleText = `Effective business rules: ${effective.length ? effective.join(', ') : 'none'}; ${rows.filter((r) => !r.effective).length} not effective.`;
  }
  let readyText = '';
  if (readiness.ok && readiness.data) {
    const rd = readiness.data as { ready: boolean; missingParameters: string[]; blockers: { message: string }[] };
    readyText = rd.ready ? ' Analysis prerequisites: READY.' : ` Missing prerequisites (${rd.blockers.length}): ${rd.missingParameters.join(', ') || rd.blockers[0]?.message || 'see Configuration'}.`;
  }
  byId('card-governance').textContent = `Your roles: ${roles === null ? `unverified (${who.code ?? 'error'})` : roles.length ? roles.join(', ') : 'none granted'}. ${ruleText}${readyText}`;
  byId('card-rovo').textContent = rovo.ok && Array.isArray(rovo.data)
    ? `${(rovo.data as { status: string; expired: boolean }[]).filter((r) => r.status === 'PENDING' && !r.expired).length} Rovo request(s) waiting for your confirmation. Rovo never approves, reserves or executes.`
    : `Rovo requests unavailable (${rovo.code ?? 'error'}).`;
  void refreshPendingBell();
}

// ------------------------------------------------------------------------------ forms
const AUTO_ID_PREFIX: Readonly<Record<string, string>> = {
  batchId: 'BATCH',
  snapshotId: 'SNAP',
  decisionId: 'DEC',
  scenarioId: 'SCEN',
  obligationId: 'OBL',
  revisionId: 'REV',
  eventId: 'EVT',
  modelId: 'MOD',
};

const DATALIST_FIELDS: Readonly<Record<string, string>> = {
  sku: 'dl-skus',
  supplierId: 'dl-suppliers',
  locationId: 'dl-locations',
  departmentId: 'dl-departments',
  decisionId: 'dl-decisions',
  sourceId: 'dl-sources',
  legalEntityId: 'dl-legal-entities',
};

function updateDatalist(id: string, values: readonly string[]): void {
  let dl = document.getElementById(id) as HTMLDataListElement | null;
  if (!dl) {
    dl = el('datalist', { id }) as HTMLDataListElement;
    document.body.append(dl);
  }
  dl.replaceChildren(...values.map((v) => el('option', { value: v })));
}

interface SkuDefaultInfo { readonly unit?: string; readonly currency?: string; readonly locationId?: string }
interface SourceOption { readonly sourceId: string; readonly name: string; readonly reportType: string }
let cachedSkuDefaults: Readonly<Record<string, SkuDefaultInfo>> = {};
let cachedSources: readonly SourceOption[] = [];

async function refreshSelectorOptions(): Promise<Awaited<ReturnType<typeof call>> | null> {
  const res = await call({ resolver: 'listSelectorOptions', kind: 'read' }, { ...(ctx.snapshotId ? { snapshotId: ctx.snapshotId } : {}) });
  if (!res.ok || !res.data) return res;
  const d = res.data as {
    skus?: string[];
    suppliers?: string[];
    locations?: string[];
    departments?: string[];
    legalEntities?: string[];
    sources?: SourceOption[];
    skuDefaults?: Record<string, SkuDefaultInfo>;
    decisions?: { decisionId: string }[];
  };
  cachedSkuDefaults = d.skuDefaults ?? {};
  cachedSources = d.sources ?? [];
  updateDatalist('dl-skus', d.skus ?? []);
  updateDatalist('dl-suppliers', d.suppliers ?? []);
  updateDatalist('dl-locations', d.locations ?? []);
  updateDatalist('dl-departments', d.departments ?? []);
  updateDatalist('dl-legal-entities', d.legalEntities ?? []);
  updateDatalist('dl-sources', cachedSources.map((s) => s.sourceId));
  updateDatalist('dl-decisions', (d.decisions ?? []).map((x) => x.decisionId));
  return null;
}

function fieldInput(op: OperationSpec, f: FieldSpec): HTMLElement {
  const id = `f-${op.resolver}-${f.name}`;
  let input: HTMLElement;
  if (f.type === 'select') {
    const sel = el('select', { id, name: f.name }, el('option', { value: '' }, f.optional ? '— none —' : 'Choose…'), ...(f.options ?? []).map((o) => el('option', { value: o }, o)));
    input = sel;
  } else if (f.type === 'json' || f.type === 'textarea') {
    input = el('textarea', { id, name: f.name, rows: f.type === 'json' ? '4' : '3', spellcheck: 'false' });
  } else if (f.type === 'file') {
    input = el('input', { id, name: f.name, type: 'file', accept: '.csv,text/csv' });
  } else {
    const attrs: Record<string, string> = { id, name: f.name, type: f.type === 'date' ? 'date' : 'text', autocomplete: 'off' };
    if (f.type === 'int') attrs['inputmode'] = 'numeric';
    if (f.type === 'money') attrs['inputmode'] = 'decimal';
    if ((CONTEXT_FIELDS as readonly string[]).includes(f.name)) {
      attrs['data-ctx'] = f.name;
      const v = ctx[f.name as ContextKey];
      if (v !== undefined) attrs['value'] = String(v);
    } else if (op.kind === 'write' && AUTO_ID_PREFIX[f.name]) {
      attrs['value'] = `${AUTO_ID_PREFIX[f.name]}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(100 + Math.random() * 900)}`;
    }
    if (DATALIST_FIELDS[f.name]) attrs['list'] = DATALIST_FIELDS[f.name]!;
    input = el('input', attrs);
  }
  return el('label', { class: 'field', for: id }, el('span', {}, `${f.label}${f.optional ? '' : ' *'}`), input, f.hint ? el('small', {}, f.hint) : null);
}

async function readValues(op: OperationSpec, form: HTMLFormElement): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const f of op.fields) {
    const node = form.elements.namedItem(f.name) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    if (!node) continue;
    if (f.type === 'file') {
      const file = (node as HTMLInputElement).files?.[0];
      values[f.name] = file ? await file.text() : '';
    } else values[f.name] = node.value;
  }
  return values;
}

/** Two-click arming: the first click shows what will be sent; the second, within ARM_MS, sends it. */
function armable(button: HTMLButtonElement, idleLabel: string, armedLabel: string) {
  let armedAt = 0;
  return {
    isArmed: () => armedAt > 0 && Date.now() - armedAt < ARM_MS,
    arm() {
      armedAt = Date.now();
      button.textContent = armedLabel;
      button.classList.add('armed');
      window.setTimeout(() => { if (armedAt && Date.now() - armedAt >= ARM_MS) this.disarm(); }, ARM_MS + 50);
    },
    disarm() {
      armedAt = 0;
      button.textContent = idleLabel;
      button.classList.remove('armed');
    },
  };
}

function operationCard(op: OperationSpec): HTMLElement {
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const idle = op.kind === 'read' ? 'Load' : op.title;
  const run = el('button', { class: op.confirm ? 'primary governance' : 'primary', type: 'submit' }, idle);
  const keyNote = el('small', { class: 'muted key-note' });
  const form = el('form', { class: 'op-form', novalidate: 'true' }, ...op.fields.map((f) => fieldInput(op, f)), el('div', { class: 'row' }, run, keyNote));
  const arming = armable(run, idle, `Confirm: ${op.title}`);
  form.addEventListener('input', () => arming.disarm());

  const onRowAction = async (action: RowAction, row: Readonly<Record<string, unknown>>, button: HTMLButtonElement) => {
    const payload = rowActionPayload(action.map, row);
    if (!payload) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: '', message: `This row has no ${Object.values(action.map).join('/')} to act on.` }] }));
      return;
    }
    if (action.confirm && button.dataset['armed'] !== '1') {
      button.dataset['armed'] = '1';
      button.textContent = `Confirm ${action.label.toLowerCase()}?`;
      button.classList.add('armed');
      window.setTimeout(() => { button.dataset['armed'] = ''; button.textContent = action.label; button.classList.remove('armed'); }, ARM_MS);
      return;
    }
    button.disabled = true;
    const target = OPERATIONS.find((o) => o.resolver === action.resolver);
    const res = await call({ resolver: action.resolver, kind: 'write', idempotent: target?.idempotent ?? false }, payload);
    out.prepend(el('div', { class: 'row-action-result' }, el('div', { class: 'muted' }, `${action.label}:`), renderResult(res, hooks())));
    button.disabled = false;
    if (res.ok) { await execute(); void refreshRibbon(); }
  };

  async function execute(): Promise<void> {
    const values = await readValues(op, form);
    const built = buildPayload(op, values);
    if (!built.ok) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: built.errors }));
      return;
    }
    const payload: Record<string, unknown> = { ...built.payload };
    if (op.kind === 'write' && op.idempotent) {
      try {
        payload['idempotencyKey'] = keys.keyFor(op.resolver, built.payload);
        keyNote.textContent = `Request key ${String(payload['idempotencyKey']).slice(0, 8)}…`;
      } catch (e) {
        out.replaceChildren(renderFailure({ ok: false, code: 'UNAVAILABLE', issues: [{ field: '', message: e instanceof Error ? e.message : String(e) }] }));
        return;
      }
    }
    run.disabled = true;
    out.replaceChildren(el('div', { class: 'muted' }, 'Working…'));
    const res = await call(op, payload);
    run.disabled = false;
    out.replaceChildren(renderResult(res, hooks(op.rowActions, onRowAction)));
    if (op.kind === 'write' && res.ok) void refreshRibbon();
  }

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void (async () => {
      if (op.confirm && !arming.isArmed()) {
        const built = buildPayload(op, await readValues(op, form));
        if (!built.ok) {
          out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: built.errors }));
          return;
        }
        out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, `You are about to run "${op.title}" with:`), el('pre', {}, JSON.stringify(built.payload, null, 2)), el('div', { class: 'muted' }, 'Click again to confirm. Editing the form cancels.')));
        arming.arm();
        return;
      }
      arming.disarm();
      await execute();
    })().catch((e) => out.replaceChildren(renderFailure({ ok: false, code: 'UI_ERROR', issues: [{ field: '', message: e instanceof Error ? e.message : String(e) }] })));
  });

  return el(
    'article',
    { class: `op-card ${op.kind}`, id: `op-${op.resolver}` },
    el('header', {}, el('h4', {}, op.title), el('span', { class: `badge ${op.kind}` }, op.kind === 'read' ? 'Read' : op.confirm ? 'Governed change' : 'Change')),
    op.description ? el('p', { class: 'muted' }, op.description) : null,
    form,
    out,
  );
}

// ------------------------------------------------------------------------------ business-rule onboarding
const RULE_DEFINITIONS: Readonly<Record<string, string>> = {
  BL01: 'Dated cash, stock, budget, accrual & GP foundation (M02, M07, M08)',
  BL02: 'Collective collision detection, stock-out & attribution (M11, M13)',
  BL03: 'Bounded quantitative repair & lexicographic ranking (M12, M14)',
  BL04: 'Atomic reservations, holds & approval governance (M15–M18)',
  BL05: 'Continuous revalidation, recovery & outcome evidence (M19–M23)',
  BL06: 'Forecasting backtest, stress testing & controlled learning (M09, M10, M24)',
  BL07: 'Native Rovo actions, Jira outbox & Confluence evidence (M25–M27)',
};

interface RuleStatusRow {
  readonly ruleId: string;
  readonly status: string;
  readonly stage: string;
  readonly ruleVersion?: string;
  readonly recordVersion?: number;
  readonly evidenceRef?: string;
  readonly decidedBy?: string;
  readonly technicalAcceptedBy?: string;
  readonly activatedBy?: string;
  readonly implementedVersions?: readonly string[];
  readonly dependencies?: readonly string[];
  readonly blockers?: readonly string[];
  readonly active?: boolean;
}

function businessRulesOnboardingPanel(): HTMLElement {
  const tableHost = el('div', { class: 'table-wrap' }, el('div', { class: 'muted' }, 'Loading business-rule status…'));
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const verSel = el('select', { id: 'onb-ruleVersion' }, ...['1', '1.0', 'V0.3', 'V0.3.1'].map((v) => el('option', { value: v }, v)));
  const refInput = el('input', { id: 'onb-ref', type: 'text', placeholder: 'e.g. V0.3-APPROVAL or LIVE-TEST-01', autocomplete: 'off' });
  const notesInput = el('input', { id: 'onb-notes', type: 'text', placeholder: 'Optional approval notes', autocomplete: 'off' });

  const approveBtn = el('button', { class: 'primary governance', type: 'button' }, 'Approve selected rules');
  const probeBtn = el('button', { class: 'secondary', type: 'button' }, 'Run technical verification (BL04, BL05, BL07)');
  const techBtn = el('button', { class: 'primary governance', type: 'button' }, 'Technical acceptance (BL04, BL05, BL07)');
  const activateBtn = el('button', { class: 'primary governance', type: 'button' }, 'Activate all eligible rules');
  const refreshBtn = el('button', { class: 'secondary', type: 'button' }, 'Refresh');

  const approveArm = armable(approveBtn, 'Approve selected rules', 'Confirm: Approve selected rules');
  const techArm = armable(techBtn, 'Technical acceptance (BL04, BL05, BL07)', 'Confirm: Record technical acceptance');
  const activateArm = armable(activateBtn, 'Activate all eligible rules', 'Confirm: Activate all eligible rules');

  let currentRows: readonly RuleStatusRow[] = [];
  const selected = new Set<string>();

  function renderTable(): void {
    if (currentRows.length === 0) {
      tableHost.replaceChildren(el('div', { class: 'muted' }, 'No rule status loaded yet.'));
      return;
    }
    const tbody = el('tbody', {}, ...currentRows.map((r) => {
      const cb = el('input', { type: 'checkbox' }) as HTMLInputElement;
      cb.checked = selected.has(r.ruleId);
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(r.ruleId);
        else selected.delete(r.ruleId);
        approveArm.disarm();
      });
      const blockers = r.blockers && r.blockers.length > 0 ? r.blockers.join('; ') : (r.active ? 'None (Active)' : '—');
      const actors = [
        r.decidedBy ? `Approved: ${r.decidedBy}` : null,
        r.technicalAcceptedBy ? `Tech: ${r.technicalAcceptedBy}` : null,
        r.activatedBy ? `Active: ${r.activatedBy}` : null,
      ].filter(Boolean).join(' | ') || '—';
      return el(
        'tr',
        {},
        el('td', {}, cb),
        el('td', {}, el('strong', {}, r.ruleId), el('div', { class: 'muted' }, RULE_DEFINITIONS[r.ruleId] ?? '')),
        el('td', {}, (r.implementedVersions ?? []).join(', ') || 'None'),
        el('td', {}, (r.dependencies ?? []).join(', ') || 'None'),
        el('td', { class: r.active ? '' : 'flag' }, `${r.stage}${r.ruleVersion ? ` (${r.ruleVersion})` : ''} · v${r.recordVersion ?? 0}`),
        el('td', {}, actors),
        el('td', { class: r.active ? '' : 'flag' }, blockers),
      );
    }));
    tableHost.replaceChildren(el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Sel'), el('th', {}, 'Rule & definition'), el('th', {}, 'Implemented'),
      el('th', {}, 'Dependencies'), el('th', {}, 'Stage & version'), el('th', {}, 'Actors'), el('th', {}, 'Outstanding blockers'),
    )), tbody));
  }

  async function loadRules(): Promise<void> {
    const res = await call({ resolver: 'getBusinessRuleStatus', kind: 'read', idempotent: false }, {});
    if (!res.ok) {
      tableHost.replaceChildren(renderFailure(res));
      return;
    }
    currentRows = Array.isArray(res.data) ? (res.data as RuleStatusRow[]) : [];
    selected.clear();
    for (const r of currentRows) if (r.status !== 'APPROVED' && !r.active) selected.add(r.ruleId);
    renderTable();
  }

  async function runBatch(
    resolver: string,
    payload: Record<string, unknown>,
    btn: HTMLButtonElement,
  ): Promise<void> {
    btn.disabled = true;
    out.replaceChildren(el('div', { class: 'muted' }, 'Working…'));
    const res = await call({ resolver, kind: 'write', idempotent: false }, payload);
    btn.disabled = false;
    out.replaceChildren(renderResult(res, hooks()));
    await loadRules();
    void refreshRibbon();
  }

  approveBtn.addEventListener('click', () => {
    const ref = refInput.value.trim();
    if (!ref || selected.size === 0) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: '', message: 'Select at least one rule and enter an Evidence / Verification reference.' }] }));
      return;
    }
    const payload = { ruleIds: [...selected], ruleVersion: verSel.value, evidenceRef: ref, ...(notesInput.value.trim() ? { notes: notesInput.value.trim() } : {}) };
    if (!approveArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, 'Approve selected rules:'), el('pre', {}, JSON.stringify(payload, null, 2)), el('div', { class: 'muted' }, 'Click again to confirm.')));
      approveArm.arm();
      return;
    }
    approveArm.disarm();
    void runBatch('batchApproveBusinessRules', payload, approveBtn);
  });

  techBtn.addEventListener('click', () => {
    const ref = refInput.value.trim();
    if (!ref) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'verificationRef', message: 'Enter an Evidence / Verification reference.' }] }));
      return;
    }
    const payload = { ruleIds: [...selected].filter((id) => ['BL04', 'BL05', 'BL07'].includes(id)), verificationRef: ref };
    if (!techArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, 'Record technical acceptance (BL04, BL05, BL07):'), el('pre', {}, JSON.stringify(payload, null, 2)), el('div', { class: 'muted' }, 'Click again to confirm.')));
      techArm.arm();
      return;
    }
    techArm.disarm();
    void runBatch('batchTechnicalAcceptBusinessRules', payload, techBtn);
  });

  activateBtn.addEventListener('click', () => {
    const payload = refInput.value.trim() ? { evidenceRef: refInput.value.trim() } : {};
    if (!activateArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, 'Activate all eligible rules in dependency order (BL01 -> BL07):'), el('pre', {}, JSON.stringify(payload, null, 2)), el('div', { class: 'muted' }, 'Click again to confirm.')));
      activateArm.arm();
      return;
    }
    activateArm.disarm();
    void runBatch('activateAllEligibleRules', payload, activateBtn);
  });

  probeBtn.addEventListener('click', () => {
    void (async () => {
      probeBtn.disabled = true;
      out.replaceChildren(el('div', { class: 'muted' }, 'Running live technical verification (BL04, BL05, BL07)…'));
      const res = await call({ resolver: 'runTechnicalPlatformVerification', kind: 'write', idempotent: false }, {});
      probeBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      const data = res.ok ? (res.data as { combinedVerificationRef?: string }) : undefined;
      if (data?.combinedVerificationRef) refInput.value = data.combinedVerificationRef;
    })();
  });

  refreshBtn.addEventListener('click', () => { void loadRules(); });
  void loadRules();

  return el(
    'article',
    { class: 'op-card', id: 'business-rules-onboarding' },
    el('header', {}, el('h4', {}, 'Organisation Onboarding — Consolidated Business Rules (BL01–BL07)'), el('span', { class: 'badge write' }, 'One-time setup')),
    el('p', { class: 'muted' }, 'Review all seven rules, approve selected rules, run live technical verification & record acceptance (BL04/BL05/BL07), and activate eligible rules in dependency order. Record versions and existing evidence are retrieved automatically; governance separation remains strictly enforced.'),
    tableHost,
    el('div', { class: 'row' },
      el('label', { class: 'field' }, el('span', {}, 'Rule version'), verSel),
      el('label', { class: 'field' }, el('span', {}, 'Evidence / verification reference'), refInput),
      el('label', { class: 'field' }, el('span', {}, 'Notes (optional)'), notesInput),
    ),
    el('div', { class: 'row' }, approveBtn, probeBtn, techBtn, activateBtn, refreshBtn),
    out,
  );
}

// ------------------------------------------------------------------------------ configuration wizard
interface ParamListItem {
  readonly key: string;
  readonly label: string;
  readonly kind: 'DURATION' | 'ENUM' | 'MONEY' | 'ORDERED_LIST' | 'CALENDAR';
  readonly modules: readonly string[];
  readonly scopeLevels: readonly string[];
  readonly scopeKey: string;
  readonly configured: boolean;
  readonly source: string;
  readonly defaultSource: string;
  readonly allowedUnits?: readonly string[];
  readonly enumValues?: readonly string[];
  readonly listItems?: readonly string[];
  readonly active?: { readonly value: Record<string, unknown> };
  readonly pending?: { readonly value: Record<string, unknown>; readonly proposedBy: string };
}

function formatParamValue(v: Record<string, unknown> | undefined): string {
  if (!v) return '—';
  if (v['kind'] === 'MONEY') return `${Number(v['amountMinor'] ?? 0) / 100} ${v['currency'] ?? ''}`;
  if (v['kind'] === 'DURATION') {
    const d = v['duration'] as { amount?: number; unit?: string } | undefined;
    return d ? `${d.amount} ${d.unit}` : '—';
  }
  if (v['kind'] === 'ENUM') return String(v['value'] ?? '—');
  if (v['kind'] === 'ORDERED_LIST') return Array.isArray(v['values']) ? (v['values'] as string[]).join(', ') : '—';
  if (v['kind'] === 'CALENDAR') return `${Array.isArray(v['holidays']) ? (v['holidays'] as string[]).length : 0} holidays`;
  return JSON.stringify(v);
}

function configurationWizardPanel(): HTMLElement {
  const host = el('div', { class: 'table-wrap' }, el('div', { class: 'muted' }, 'Loading configuration parameters…'));
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const reasonInput = el('input', { type: 'text', placeholder: 'Reason for configuration update', autocomplete: 'off' });
  const evInput = el('input', { type: 'text', placeholder: 'Evidence reference (e.g. CONFIG-2026-12)', autocomplete: 'off' });
  const proposeBtn = el('button', { class: 'primary', type: 'button' }, 'Propose selected parameters');
  const approveBtn = el('button', { class: 'primary governance', type: 'button' }, 'Approve all pending parameters');
  const refreshBtn = el('button', { class: 'secondary', type: 'button' }, 'Refresh');
  const approveArm = armable(approveBtn, 'Approve all pending parameters', 'Confirm: Approve all pending parameters');

  const editors = new Map<
    string,
    {
      key: string;
      label: string;
      checked: HTMLInputElement;
      readValue: () => Record<string, unknown> | null;
      readScope: () => Record<string, string>;
    }
  >();

  async function loadParams(): Promise<void> {
    const selErr = await refreshSelectorOptions();
    if (selErr) out.replaceChildren(renderFailure(selErr));
    const res = await call({ resolver: 'listParameters', kind: 'read' }, {});
    if (!res.ok || !Array.isArray(res.data)) {
      host.replaceChildren(renderFailure(res));
      return;
    }
    editors.clear();
    const rawRows = res.data as {
      definition: {
        readonly key: string;
        readonly label: string;
        readonly kind: 'DURATION' | 'ENUM' | 'MONEY' | 'ORDERED_LIST' | 'CALENDAR';
        readonly modules: readonly string[];
        readonly scopeLevels: readonly string[];
        readonly defaultSource: string;
        readonly approvedDefault?: Record<string, unknown>;
        readonly allowedUnits?: readonly string[];
        readonly enumValues?: readonly string[];
        readonly listItems?: readonly string[];
      };
      settings: readonly {
        readonly scopeKey: string;
        readonly scope?: Record<string, string>;
        readonly active?: { readonly value: Record<string, unknown> };
        readonly pending?: { readonly value: Record<string, unknown>; readonly proposedBy: string };
      }[];
    }[];

    const scopeFieldForLevel = (lvl: string): string | null => {
      switch (lvl) {
        case 'SOURCE': return 'sourceId';
        case 'LOCATION': return 'locationId';
        case 'SKU': return 'sku';
        case 'COUNTERPARTY': return 'counterpartyId';
        case 'CURRENCY': return 'currency';
        case 'JURISDICTION': return 'jurisdiction';
        default: return null;
      }
    };

    const tbody = el('tbody', {}, ...rawRows.map(({ definition: d, settings }) => {
      const cb = el('input', { type: 'checkbox' }) as HTMLInputElement;
      const allowedLevels = d.scopeLevels.length > 0 ? d.scopeLevels : ['ORG'];
      const defaultLevel = allowedLevels.includes('ORG') ? 'ORG' : allowedLevels[0]!;
      const initialSetting = settings.find((s) => s.scopeKey === 'ORG') ?? settings[0];

      // Scope controls derived dynamically from definition.scopeLevels
      const levelSel = el(
        'select',
        {},
        ...allowedLevels.map((lvl) => el('option', { value: lvl }, lvl)),
      ) as HTMLSelectElement;
      levelSel.value = defaultLevel;
      if (allowedLevels.length === 1) levelSel.disabled = true;

      const sourceFilter = d.key.startsWith('d05.') ? 'D05_OPEN_PO' : d.key.startsWith('demand.') ? 'D06_SALES_DEMAND' : '';
      const filteredSources = cachedSources.filter((s) => !sourceFilter || s.reportType === sourceFilter);
      const matchingSources = filteredSources.length > 0 ? filteredSources : cachedSources;
      const sourceSel = el(
        'select',
        {},
        el('option', { value: '' }, 'Choose source…'),
        ...matchingSources.map((s) => el('option', { value: s.sourceId }, `${s.sourceId} (${s.name})`)),
      ) as HTMLSelectElement;
      const scopeValInput = el('input', { type: 'text', placeholder: 'Scope id', size: '14', autocomplete: 'off' }) as HTMLInputElement;
      const statusCell = el('td', {});

      const readScope = (): Record<string, string> => {
        const lvl = levelSel.value;
        const field = scopeFieldForLevel(lvl);
        if (!field) return {};
        const val = lvl === 'SOURCE' ? (sourceSel.value || scopeValInput.value.trim()) : scopeValInput.value.trim();
        return val ? { [field]: val } : {};
      };

      const currentScopeKey = (): string => {
        const lvl = levelSel.value;
        if (lvl === 'ORG') return 'ORG';
        const sc = readScope();
        const field = scopeFieldForLevel(lvl);
        const val = field ? sc[field] : '';
        return val ? `${lvl}:${val}` : lvl;
      };

      const matchingSetting = () => {
        const sk = currentScopeKey();
        return settings.find((s) => s.scopeKey === sk);
      };

      const refreshScopeUi = () => {
        const lvl = levelSel.value;
        sourceSel.hidden = lvl !== 'SOURCE';
        scopeValInput.hidden = lvl === 'ORG';
        if (lvl === 'SOURCE') {
          scopeValInput.setAttribute('list', 'dl-sources');
          scopeValInput.placeholder = 'Or type sourceId';
        } else if (lvl === 'LOCATION') {
          scopeValInput.setAttribute('list', 'dl-locations');
          scopeValInput.placeholder = 'Location id';
        } else if (lvl === 'SKU') {
          scopeValInput.setAttribute('list', 'dl-skus');
          scopeValInput.placeholder = 'SKU';
        } else if (lvl === 'COUNTERPARTY') {
          scopeValInput.setAttribute('list', 'dl-suppliers');
          scopeValInput.placeholder = 'Counterparty id';
        } else {
          scopeValInput.removeAttribute('list');
          scopeValInput.placeholder = `${lvl} id`;
        }
        const matched = matchingSetting();
        const activeVal = matched?.active?.value ?? (lvl === 'ORG' ? d.approvedDefault : undefined);
        const pendingSummary = settings.filter((s) => s.pending).map((s) => `${s.scopeKey}: ${formatParamValue(s.pending?.value)}`);
        const activeSummary = settings.filter((s) => s.active).map((s) => `${s.scopeKey}: ${formatParamValue(s.active?.value)}`);
        const badgeText = matched?.pending
          ? `Pending (${formatParamValue(matched.pending.value)})`
          : matched?.active
            ? `Active (${formatParamValue(matched.active.value)})`
            : lvl === 'ORG' && d.approvedDefault
              ? `Default (${d.defaultSource})`
              : pendingSummary.length > 0
                ? `Pending (${pendingSummary.join('; ')})`
                : activeSummary.length > 0
                  ? `Active (${activeSummary.join('; ')})`
                  : 'Missing / Unset';
        statusCell.className = !matched?.active && !(lvl === 'ORG' && d.approvedDefault) && activeSummary.length === 0 ? 'flag' : '';
        statusCell.textContent = badgeText;
        void activeVal;
      };

      // Pre-select first pending or active SOURCE if SOURCE-only and not yet chosen
      if (defaultLevel === 'SOURCE') {
        const existingSrc = initialSetting?.scope?.['sourceId'] ?? matchingSources[0]?.sourceId ?? '';
        if (existingSrc) {
          if (matchingSources.some((s) => s.sourceId === existingSrc)) sourceSel.value = existingSrc;
          else scopeValInput.value = existingSrc;
        }
      }

      const activeForInit = (matchingSetting()?.active ?? (defaultLevel === 'ORG' && d.approvedDefault ? { value: d.approvedDefault } : undefined));

      let readValue: () => Record<string, unknown> | null = () => null;
      let ctrl: HTMLElement;

      if (d.kind === 'ENUM') {
        const sel = el('select', {}, el('option', { value: '' }, 'Choose…'), ...(d.enumValues ?? []).map((o) => el('option', { value: o }, o))) as HTMLSelectElement;
        if (activeForInit?.value?.['value']) sel.value = String(activeForInit.value['value']);
        sel.addEventListener('change', () => { cb.checked = sel.value !== ''; });
        readValue = () => (sel.value ? { kind: 'ENUM', value: sel.value } : null);
        ctrl = sel;
      } else if (d.kind === 'MONEY') {
        const amt = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Amount in currency units (e.g. 1500000)', size: '14' }) as HTMLInputElement;
        const cur = el('input', { type: 'text', value: String(activeForInit?.value?.['currency'] ?? 'INR'), size: '5' }) as HTMLInputElement;
        if (activeForInit?.value?.['amountMinor'] !== undefined) amt.value = String(Number(activeForInit.value['amountMinor']) / 100);
        amt.addEventListener('input', () => { cb.checked = amt.value.trim() !== ''; });
        readValue = () => {
          const conv = majorToMinor(amt.value);
          if (conv.value === undefined) return null;
          return { kind: 'MONEY', amountMinor: String(conv.value), currency: cur.value.trim().toUpperCase() || 'INR' };
        };
        ctrl = el('div', { class: 'row' }, amt, cur);
      } else if (d.kind === 'DURATION') {
        const num = el('input', { type: 'text', inputmode: 'numeric', placeholder: 'Amount', size: '6' }) as HTMLInputElement;
        const unit = el('select', {}, ...(d.allowedUnits ?? ['DAYS', 'WEEKS', 'MONTHS']).map((u) => el('option', { value: u }, u))) as HTMLSelectElement;
        const dur = activeForInit?.value?.['duration'] as { amount?: number; unit?: string } | undefined;
        if (dur?.amount !== undefined) num.value = String(dur.amount);
        if (dur?.unit) unit.value = dur.unit;
        num.addEventListener('input', () => { cb.checked = num.value.trim() !== ''; });
        readValue = () => (/^\d+$/.test(num.value.trim()) ? { kind: 'DURATION', duration: { amount: Number(num.value.trim()), unit: unit.value } } : null);
        ctrl = el('div', { class: 'row' }, num, unit);
      } else if (d.kind === 'CALENDAR') {
        const hol = el('input', { type: 'text', placeholder: 'Holidays YYYY-MM-DD, comma-separated', size: '24' }) as HTMLInputElement;
        if (Array.isArray(activeForInit?.value?.['holidays'])) hol.value = (activeForInit.value['holidays'] as string[]).join(', ');
        hol.addEventListener('input', () => { cb.checked = hol.value.trim() !== ''; });
        readValue = () => ({ kind: 'CALENDAR', weekendDays: [0, 6], holidays: hol.value.split(',').map((s) => s.trim()).filter(Boolean) });
        ctrl = hol;
      } else {
        const txt = el('input', { type: 'text', placeholder: (d.listItems ?? []).join(', '), size: '24' }) as HTMLInputElement;
        if (Array.isArray(activeForInit?.value?.['values'])) txt.value = (activeForInit.value['values'] as string[]).join(', ');
        txt.addEventListener('input', () => { cb.checked = txt.value.trim() !== ''; });
        readValue = () => {
          const vals = txt.value.split(',').map((s) => s.trim()).filter(Boolean);
          return vals.length ? { kind: 'ORDERED_LIST', values: vals } : null;
        };
        ctrl = txt;
      }

      levelSel.addEventListener('change', refreshScopeUi);
      sourceSel.addEventListener('change', () => { scopeValInput.value = ''; refreshScopeUi(); });
      scopeValInput.addEventListener('input', refreshScopeUi);
      refreshScopeUi();

      editors.set(d.key, { key: d.key, label: d.label, checked: cb, readValue, readScope });
      return el(
        'tr',
        {},
        el('td', {}, cb),
        el('td', {}, el('strong', {}, d.label), el('div', { class: 'muted' }, `${d.key} · ${d.modules.join(', ')} · allowed: ${allowedLevels.join(', ')}`)),
        el('td', {}, el('div', { class: 'row' }, levelSel, sourceSel, scopeValInput)),
        statusCell,
        el('td', {}, ctrl),
      );
    }));

    host.replaceChildren(el('table', {}, el('thead', {}, el('tr', {},
      el('th', {}, 'Sel'), el('th', {}, 'Parameter & modules'), el('th', {}, 'Scope'), el('th', {}, 'Current / pending'), el('th', {}, 'Set value (no JSON)'),
    )), tbody));
  }

  proposeBtn.addEventListener('click', () => {
    void (async () => {
      const reason = reasonInput.value.trim();
      const evidenceRef = evInput.value.trim();
      if (!reason || !evidenceRef) {
        out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: '', message: 'Enter a Reason and Evidence reference.' }] }));
        return;
      }
      const items: Record<string, unknown>[] = [];
      for (const e of editors.values()) {
        if (!e.checked.checked) continue;
        const val = e.readValue();
        if (!val) {
          out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: e.key, message: `${e.label}: enter a valid value.` }] }));
          return;
        }
        const scope = e.readScope();
        items.push({ key: e.key, ...scope, value: val, reason, evidenceRef });
      }
      if (items.length === 0) {
        out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'items', message: 'Select at least one parameter to propose.' }] }));
        return;
      }
      proposeBtn.disabled = true;
      const res = await call({ resolver: 'batchProposeParameters', kind: 'write' }, { items });
      proposeBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      await loadParams();
    })();
  });

  approveBtn.addEventListener('click', () => {
    if (!approveArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, 'Approve all pending parameter proposals under your independent BUSINESS_RULE_OWNER login.'), el('div', { class: 'muted' }, 'Click again to confirm.')));
      approveArm.arm();
      return;
    }
    approveArm.disarm();
    void (async () => {
      approveBtn.disabled = true;
      const res = await call({ resolver: 'batchApproveParameters', kind: 'write' }, {});
      approveBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      await loadParams();
      void refreshRibbon();
    })();
  });

  refreshBtn.addEventListener('click', () => { void loadParams(); });
  void loadParams();

  return el(
    'article',
    { class: 'op-card', id: 'config-wizard' },
    el('header', {}, el('h4', {}, 'Consolidated Business Policy & Configuration Wizard (22 Parameters)'), el('span', { class: 'badge write' }, 'Structured setup')),
    el('p', { class: 'muted' }, 'Driven dynamically from the backend parameter catalogue. Enter rupee amounts, durations, or dropdown choices directly (no JSON), propose together, and have a second BUSINESS_RULE_OWNER approve together.'),
    host,
    el('div', { class: 'row' }, reasonInput, evInput),
    el('div', { class: 'row' }, proposeBtn, approveBtn, refreshBtn),
    out,
  );
}

// ------------------------------------------------------------------------------ unified CSV ingestion wizard
interface CsvSchemaInfo {
  readonly reportType: string;
  readonly requiredHeaders: readonly string[];
  readonly optionalHeaders: readonly string[];
  readonly isDay1Required: boolean;
  readonly templateCsv: string;
}

function csvIngestionWizardPanel(): HTMLElement {
  const schemaHost = el('div', { class: 'muted' }, 'Loading report schemas…');
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const asOfInput = el('input', { type: 'date', value: new Date().toISOString().slice(0, 10) }) as HTMLInputElement;
  const filesInput = el('input', { type: 'file', multiple: 'true', accept: '.csv,text/csv' }) as HTMLInputElement;
  const uploadBtn = el('button', { class: 'primary', type: 'button' }, 'Stage & validate selected CSVs');
  const pubBtn = el('button', { class: 'primary governance', type: 'button' }, 'Publish all staged batches (checker)');
  const pubArm = armable(pubBtn, 'Publish all staged batches (checker)', 'Confirm: Publish all staged batches');

  let schemas: readonly CsvSchemaInfo[] = [];

  async function loadSchemas(): Promise<void> {
    const res = await call({ resolver: 'getCsvSchemas', kind: 'read' }, {});
    if (!res.ok || !Array.isArray(res.data)) {
      schemaHost.replaceChildren(renderFailure(res));
      return;
    }
    schemas = res.data as CsvSchemaInfo[];
    schemaHost.replaceChildren(el('div', { class: 'table-wrap' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Report'), el('th', {}, 'Required headers'), el('th', {}, 'Optional headers'), el('th', {}, 'Template'))),
      el('tbody', {}, ...schemas.map((s) => {
        const dl = el('button', { class: 'link', type: 'button' }, 'Download CSV');
        dl.addEventListener('click', () => {
          const blob = new Blob([s.templateCsv], { type: 'text/csv' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${s.reportType.toLowerCase()}-template.csv`;
          a.click();
          URL.revokeObjectURL(url);
        });
        return el('tr', {}, el('td', {}, el('strong', {}, s.reportType), s.isDay1Required ? ' (Required)' : ' (Conditional)'), el('td', {}, s.requiredHeaders.join(', ')), el('td', {}, s.optionalHeaders.join(', ') || '—'), el('td', {}, dl));
      })),
    )));
  }

  function detectReportType(firstLine: string): string | null {
    const cols = new Set(firstLine.split(',').map((c) => c.trim()));
    let best: { type: string; score: number } | null = null;
    for (const s of schemas) {
      if (s.requiredHeaders.every((h) => cols.has(h))) {
        if (!best || s.requiredHeaders.length > best.score) best = { type: s.reportType, score: s.requiredHeaders.length };
      }
    }
    return best?.type ?? null;
  }

  uploadBtn.addEventListener('click', () => {
    void (async () => {
      const files = Array.from(filesInput.files ?? []);
      const asOf = asOfInput.value.trim();
      if (files.length === 0 || !asOf) {
        out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'files', message: 'Select one or more .csv files and an As-of date.' }] }));
        return;
      }
      const items: { reportType: string; asOf: string; csvContent: string }[] = [];
      for (const f of files) {
        const text = await f.text();
        const headerLine = text.split(/\r?\n/, 1)[0] ?? '';
        const detected = detectReportType(headerLine);
        if (!detected) {
          out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: f.name, message: `Could not auto-detect report type from headers in ${f.name}. Download a template above or use single-report upload.` }] }));
          return;
        }
        items.push({ reportType: detected, asOf, csvContent: text });
      }
      uploadBtn.disabled = true;
      const res = await call({ resolver: 'batchStageCsvBatches', kind: 'write' }, { items });
      uploadBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
    })();
  });

  pubBtn.addEventListener('click', () => {
    if (!pubArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, 'Publish all staged batches as an independent CHECKER.'), el('div', { class: 'muted' }, 'Click again to confirm.')));
      pubArm.arm();
      return;
    }
    pubArm.disarm();
    void (async () => {
      pubBtn.disabled = true;
      const res = await call({ resolver: 'batchPublishBatches', kind: 'write' }, {});
      pubBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      void refreshRibbon();
    })();
  });

  void loadSchemas();

  return el(
    'article',
    { class: 'op-card', id: 'csv-ingestion-wizard' },
    el('header', {}, el('h4', {}, 'Unified CSV Schemas, Multi-File Upload & Bulk Publication'), el('span', { class: 'badge write' }, 'All 9 reports')),
    el('p', { class: 'muted' }, 'Download exact CSV templates, upload multiple CSV files together (auto-detected by headers with auto-generated batch IDs), and publish staged batches as an independent checker.'),
    schemaHost,
    el('div', { class: 'row' },
      el('label', { class: 'field' }, el('span', {}, 'Data as of'), asOfInput),
      el('label', { class: 'field' }, el('span', {}, 'CSV files (multi-select)'), filesInput),
    ),
    el('div', { class: 'row' }, uploadBtn, pubBtn),
    out,
  );
}

// ------------------------------------------------------------------------------ guided decision workspace
function decisionWorkspacePanel(): HTMLElement {
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const existingSel = el('select', {}, el('option', { value: '' }, '— Create new decision —')) as HTMLSelectElement;
  const idInput = el('input', { type: 'text', value: `DEC-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(100 + Math.random() * 900)}`, list: 'dl-decisions' }) as HTMLInputElement;
  const typeSel = el('select', {}, el('option', { value: 'procurement' }, 'procurement')) as HTMLSelectElement;
  const titleInput = el('input', { type: 'text', placeholder: 'e.g. Replenish RM-001' }) as HTMLInputElement;
  const objInput = el('input', { type: 'text', placeholder: 'e.g. Meet confirmed demand' }) as HTMLInputElement;
  const deptInput = el('input', { type: 'text', list: 'dl-departments', placeholder: 'Department' }) as HTMLInputElement;
  const snapInput = el('input', { type: 'text', value: ctx.snapshotId ?? '', 'data-ctx': 'snapshotId' }) as HTMLInputElement;
  const skuInput = el('input', { type: 'text', list: 'dl-skus', placeholder: 'Select SKU' }) as HTMLInputElement;
  const supInput = el('input', { type: 'text', list: 'dl-suppliers', placeholder: 'Select supplier' }) as HTMLInputElement;
  const locInput = el('input', { type: 'text', list: 'dl-locations', placeholder: 'Location (optional)' }) as HTMLInputElement;
  const leInput = el('input', { type: 'text', list: 'dl-legal-entities', placeholder: 'Legal entity (optional)' }) as HTMLInputElement;
  const qtyInput = el('input', { type: 'text', inputmode: 'numeric', placeholder: 'Quantity' }) as HTMLInputElement;
  const unitInput = el('input', { type: 'text', placeholder: 'Unit (auto-derived from SKU)' }) as HTMLInputElement;
  const priceInput = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Unit price in currency units (e.g. 1000)' }) as HTMLInputElement;
  const curInput = el('input', { type: 'text', value: 'INR', size: '5' }) as HTMLInputElement;
  const delivInput = el('input', { type: 'date', value: new Date().toISOString().slice(0, 10) }) as HTMLInputElement;
  const payDateInput = el('input', { type: 'date', value: new Date().toISOString().slice(0, 10) }) as HTMLInputElement;
  const freightInput = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Freight (optional, currency units)' }) as HTMLInputElement;
  const discInput = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Discount (optional, currency units)' }) as HTMLInputElement;
  const taxInput = el('input', { type: 'text', inputmode: 'decimal', placeholder: 'Non-recoverable tax (optional)' }) as HTMLInputElement;
  const evInput = el('input', { type: 'text', placeholder: 'Evidence ids (comma-separated, optional)' }) as HTMLInputElement;
  let loadedVersion: number | undefined;

  skuInput.addEventListener('change', () => {
    const def = cachedSkuDefaults[skuInput.value.trim()];
    if (!def) return;
    if (def.unit && !unitInput.value.trim()) unitInput.value = def.unit;
    if (def.currency) curInput.value = def.currency;
    if (def.locationId && !locInput.value.trim()) locInput.value = def.locationId;
  });

  async function loadDecisionList(): Promise<void> {
    const res = await call({ resolver: 'listDecisions', kind: 'read' }, {});
    if (!res.ok || !Array.isArray(res.data)) return;
    const rows = res.data as { decisionId: string; title: string; recordVersion: number; status: string }[];
    existingSel.replaceChildren(
      el('option', { value: '' }, '— Create new decision —'),
      ...rows.map((r) => el('option', { value: r.decisionId }, `${r.decisionId} · ${r.title} (${r.status} v${r.recordVersion})`)),
    );
  }

  existingSel.addEventListener('change', () => {
    const id = existingSel.value;
    if (!id) {
      loadedVersion = undefined;
      idInput.value = `DEC-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(100 + Math.random() * 900)}`;
      leInput.value = '';
      payDateInput.value = new Date().toISOString().slice(0, 10);
      freightInput.value = '';
      discInput.value = '';
      taxInput.value = '';
      evInput.value = '';
      return;
    }
    void (async () => {
      const res = await call({ resolver: 'getDecision', kind: 'read' }, { decisionId: id });
      if (!res.ok || !res.data) { out.replaceChildren(renderFailure(res)); return; }
      const d = res.data as Record<string, unknown>;
      loadedVersion = typeof d['recordVersion'] === 'number' ? d['recordVersion'] : undefined;
      idInput.value = String(d['decisionId'] ?? id);
      titleInput.value = String(d['title'] ?? '');
      objInput.value = String(d['objective'] ?? '');
      deptInput.value = String(d['departmentId'] ?? '');
      snapInput.value = String(d['snapshotId'] ?? '');
      skuInput.value = String(d['sku'] ?? '');
      supInput.value = String(d['supplierId'] ?? '');
      locInput.value = String(d['locationId'] ?? '');
      leInput.value = String(d['legalEntityId'] ?? '');
      qtyInput.value = String(d['quantity'] ?? '');
      unitInput.value = String(d['unit'] ?? '');
      priceInput.value = typeof d['unitPriceMinor'] === 'number' ? String(d['unitPriceMinor'] / 100) : '';
      curInput.value = String(d['currency'] ?? 'INR');
      delivInput.value = String(d['deliveryDate'] ?? '');
      const payments = Array.isArray(d['payments']) ? (d['payments'] as { date?: string }[]) : [];
      payDateInput.value = payments[0]?.date ? String(payments[0].date) : '';
      const lc = d['landedCost'] as Record<string, number> | undefined;
      freightInput.value = lc?.['freightMinor'] !== undefined ? String(lc['freightMinor'] / 100) : '';
      discInput.value = lc?.['purchaseDiscountMinor'] !== undefined ? String(lc['purchaseDiscountMinor'] / 100) : '';
      taxInput.value = lc?.['nonRecoverableTaxMinor'] !== undefined ? String(lc['nonRecoverableTaxMinor'] / 100) : '';
      evInput.value = Array.isArray(d['evidenceIds']) ? (d['evidenceIds'] as string[]).join(', ') : '';
      setContext({ decisionId: idInput.value, ...(loadedVersion ? { decisionVersion: loadedVersion } : {}), ...(snapInput.value ? { snapshotId: snapInput.value } : {}) });
    })();
  });

  const saveBtn = el('button', { class: 'primary', type: 'button' }, 'Save decision draft');
  const submitBtn = el('button', { class: 'primary governance', type: 'button' }, 'Submit decision');
  const analyseBtn = el('button', { class: 'secondary', type: 'button' }, 'Run progressive analysis');
  const submitArm = armable(submitBtn, 'Submit decision', 'Confirm: Submit decision');

  saveBtn.addEventListener('click', () => {
    void (async () => {
      const priceConv = majorToMinor(priceInput.value);
      if (priceConv.value === undefined || !/^\d+$/.test(qtyInput.value.trim())) {
        out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'unitPrice', message: 'Enter a valid whole quantity and unit price in currency units.' }] }));
        return;
      }
      const totalMinor = Number(qtyInput.value.trim()) * priceConv.value;
      const pDate = payDateInput.value.trim() || delivInput.value.trim();
      const landedCost: Record<string, number> = {};
      if (freightInput.value.trim()) { const c = majorToMinor(freightInput.value); if (c.value !== undefined) landedCost['freightMinor'] = c.value; }
      if (discInput.value.trim()) { const c = majorToMinor(discInput.value); if (c.value !== undefined) landedCost['purchaseDiscountMinor'] = c.value; }
      if (taxInput.value.trim()) { const c = majorToMinor(taxInput.value); if (c.value !== undefined) landedCost['nonRecoverableTaxMinor'] = c.value; }

      const payload: Record<string, unknown> = {
        decisionId: idInput.value.trim(),
        typeKey: typeSel.value,
        title: titleInput.value.trim(),
        objective: objInput.value.trim(),
        departmentId: deptInput.value.trim(),
        snapshotId: snapInput.value.trim(),
        sku: skuInput.value.trim(),
        supplierId: supInput.value.trim(),
        quantity: qtyInput.value.trim(),
        unit: unitInput.value.trim(),
        unitPriceMinor: priceConv.value,
        currency: curInput.value.trim().toUpperCase() || 'INR',
        ...(delivInput.value.trim() ? { deliveryDate: delivInput.value.trim() } : {}),
        ...(locInput.value.trim() ? { locationId: locInput.value.trim() } : {}),
        ...(leInput.value.trim() ? { legalEntityId: leInput.value.trim() } : {}),
        ...(Object.keys(landedCost).length ? { landedCost } : {}),
        ...(pDate ? { payments: [{ date: pDate, amountMinor: totalMinor }] } : {}),
        evidenceIds: evInput.value.split(',').map((s) => s.trim()).filter(Boolean),
        ...(loadedVersion !== undefined ? { expectedVersion: loadedVersion } : {}),
      };
      saveBtn.disabled = true;
      const res = await call({ resolver: 'saveDecisionDraft', kind: 'write', idempotent: true }, { ...payload, idempotencyKey: keys.keyFor('saveDecisionDraft', payload) });
      saveBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      if (res.ok && res.data) {
        const d = res.data as { decisionId?: string; recordVersion?: number; snapshotId?: string };
        loadedVersion = d.recordVersion;
        if (d.decisionId) setContext({ decisionId: d.decisionId, ...(d.recordVersion ? { decisionVersion: d.recordVersion } : {}), ...(d.snapshotId ? { snapshotId: d.snapshotId } : {}) });
        void loadDecisionList();
      }
    })();
  });

  submitBtn.addEventListener('click', () => {
    const did = idInput.value.trim();
    const ver = loadedVersion ?? ctx.decisionVersion;
    if (!did || !ver) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'decisionId', message: 'Save or load a decision draft before submitting.' }] }));
      return;
    }
    if (!submitArm.isArmed()) {
      out.replaceChildren(el('div', { class: 'confirm-preview' }, el('div', {}, `Submit ${did} (version ${ver}) for analysis and review.`), el('div', { class: 'muted' }, 'Click again to confirm.')));
      submitArm.arm();
      return;
    }
    submitArm.disarm();
    void (async () => {
      submitBtn.disabled = true;
      const res = await call({ resolver: 'submitDecision', kind: 'write', idempotent: true }, { decisionId: did, expectedVersion: ver, idempotencyKey: keys.keyFor('submitDecision', { decisionId: did, expectedVersion: ver }) });
      submitBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      void refreshRibbon();
      void loadDecisionList();
    })();
  });

  analyseBtn.addEventListener('click', () => {
    const did = idInput.value.trim() || ctx.decisionId;
    const ver = loadedVersion ?? ctx.decisionVersion;
    if (!did || !ver) {
      out.replaceChildren(renderFailure({ ok: false, code: 'VALIDATION_ERROR', issues: [{ field: 'decisionId', message: 'Save or load a decision first.' }] }));
      return;
    }
    void (async () => {
      analyseBtn.disabled = true;
      const res = await call({ resolver: 'runAnalysis', kind: 'write', idempotent: true }, { decisionId: did, decisionVersion: ver, scenarioIds: [], idempotencyKey: keys.keyFor('runAnalysis', { decisionId: did, decisionVersion: ver }) });
      analyseBtn.disabled = false;
      out.replaceChildren(renderResult(res, hooks()));
      void refreshRibbon();
    })();
  });

  void loadDecisionList();

  return el(
    'article',
    { class: 'op-card', id: 'decision-workspace' },
    el('header', {}, el('h4', {}, 'Guided Decision Workspace'), el('span', { class: 'badge write' }, 'Auto-derived & rupee units')),
    el('p', { class: 'muted' }, 'Create or edit a decision using searchable selectors, auto-derived SKU unit/currency, and normal rupee prices (minor units and reconciled payment schedules are handled automatically).'),
    el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'Load existing decision (optional)'), existingSel), el('label', { class: 'field' }, el('span', {}, 'Decision id'), idInput), el('label', { class: 'field' }, el('span', {}, 'Decision type'), typeSel)),
    el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'Title *'), titleInput), el('label', { class: 'field' }, el('span', {}, 'Objective *'), objInput), el('label', { class: 'field' }, el('span', {}, 'Department *'), deptInput), el('label', { class: 'field' }, el('span', {}, 'Snapshot *'), snapInput)),
    el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'SKU *'), skuInput), el('label', { class: 'field' }, el('span', {}, 'Supplier *'), supInput), el('label', { class: 'field' }, el('span', {}, 'Location'), locInput), el('label', { class: 'field' }, el('span', {}, 'Legal entity'), leInput)),
    el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'Quantity *'), qtyInput), el('label', { class: 'field' }, el('span', {}, 'Unit *'), unitInput), el('label', { class: 'field' }, el('span', {}, 'Unit price (currency units) *'), priceInput), el('label', { class: 'field' }, el('span', {}, 'Currency *'), curInput), el('label', { class: 'field' }, el('span', {}, 'Delivery date'), delivInput), el('label', { class: 'field' }, el('span', {}, 'Payment date'), payDateInput)),
    el('details', {}, el('summary', {}, 'Optional & advanced details (landed cost, evidence)'),
      el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'Freight (currency units)'), freightInput), el('label', { class: 'field' }, el('span', {}, 'Purchase discount (currency units)'), discInput), el('label', { class: 'field' }, el('span', {}, 'Non-recoverable tax (currency units)'), taxInput), el('label', { class: 'field' }, el('span', {}, 'Evidence ids'), evInput)),
    ),
    el('div', { class: 'row' }, saveBtn, submitBtn, analyseBtn),
    out,
  );
}

// ------------------------------------------------------------------------------ guided approval & lifecycle workspace
function approvalWorkspacePanel(): HTMLElement {
  const host = el('div', { class: 'table-wrap' }, el('div', { class: 'muted' }, 'Select or load a decision to view its approval & lifecycle state…'));
  const out = el('div', { class: 'result', 'aria-live': 'polite' });
  const decInput = el('input', { type: 'text', value: ctx.decisionId ?? '', list: 'dl-decisions', placeholder: 'Decision id', 'data-ctx': 'decisionId' }) as HTMLInputElement;
  const expiresInput = el('input', { type: 'datetime-local' }) as HTMLInputElement;
  const reasonInput = el('input', { type: 'text', placeholder: 'Reason (required for reject / return)', autocomplete: 'off' }) as HTMLInputElement;
  const loadBtn = el('button', { class: 'secondary', type: 'button' }, 'Refresh state');
  const actionsRow = el('div', { class: 'row' });

  async function refreshState(): Promise<void> {
    const did = decInput.value.trim() || ctx.decisionId;
    if (!did) {
      host.replaceChildren(el('div', { class: 'muted' }, 'Enter or select a Decision id above.'));
      actionsRow.replaceChildren();
      return;
    }
    const res = await call({ resolver: 'getApprovalWorkspaceState', kind: 'read' }, { decisionId: did });
    if (!res.ok || !res.data) {
      host.replaceChildren(renderFailure(res));
      actionsRow.replaceChildren();
      return;
    }
    const st = res.data as {
      decision: { decisionId: string; recordVersion: number; status: string; title: string; quantity: string; unitPriceMinor: number; currency: string };
      lifecycle: { stage: string; recordVersion: number; decisionVersion: number } | null;
      analysis: { analysisId: string; status: string; steps: { step: string; status: string; reasons: string[]; output?: Record<string, unknown> }[] } | null;
      controls: { recordVersion: number; report: { overallCleared: boolean; checks: { controlKey: string; severity: string; passed: boolean; message: string }[] } } | null;
      approval: { recordVersion: number; status: string; expiresAt: string; checkerActorId: string } | null;
      routing: { eligibleApprovers?: { actorId: string; limitMinor?: string }[]; reason?: string } | null;
      reservation: { reservationId: string; recordVersion: number; status: string; activeHeldMinor: number; validUntil: string } | null;
      actor: { actorAccountId: string; roles: string[]; isMaker: boolean };
      needsReconciliation: boolean;
      defaultExpiresAt: string;
    };
    if (!expiresInput.value && st.defaultExpiresAt) expiresInput.value = st.defaultExpiresAt;
    setContext({ decisionId: st.decision.decisionId, decisionVersion: st.decision.recordVersion });

    const stage = st.lifecycle?.stage ?? 'DRAFT';
    const lcVer = st.lifecycle?.recordVersion ?? 0;
    const decVer = st.decision.recordVersion;
    const cashStep = st.analysis?.steps.find((s) => s.step === 'cash');
    const colStep = st.analysis?.steps.find((s) => s.step === 'collision');
    const repStep = st.analysis?.steps.find((s) => s.step === 'repair');
    const colOut = colStep?.output as { combinedFeasible?: boolean; combinedCashGapMinor?: number; combinedBudgetGapMinor?: number } | undefined;
    const repOut = repStep?.output as { rankedFeasible?: { newQuantity: number; totalCostMinor: number }[] } | undefined;
    const failedHard = (st.controls?.report.checks ?? []).filter((c) => !c.passed && c.severity === 'HARD');

    const statusLines: HTMLElement[] = [
      el('div', {}, el('strong', {}, `${st.decision.decisionId} v${decVer}`), ` · M05: ${st.decision.status} · M17 Lifecycle: ${stage} (v${lcVer}) · Role: ${st.actor.isMaker ? 'MAKER' : st.actor.roles.join(', ')}`),
    ];
    if (st.analysis) {
      const cashFeas = (cashStep?.output as { feasibility?: string } | undefined)?.feasibility ?? cashStep?.status ?? 'UNKNOWN';
      const feasibleText = colOut?.combinedFeasible === false ? 'Analysis completed — decision not financially feasible.' : `Analysis ${st.analysis.status} (Cash: ${cashFeas})`;
      statusLines.push(el('div', { class: colOut?.combinedFeasible === false ? 'flag' : '' }, feasibleText));
      if (colOut && colOut.combinedFeasible === false) {
        statusLines.push(el('div', { class: 'muted' }, `Financial gap — Cash: ${(colOut.combinedCashGapMinor ?? 0) / 100} ${st.decision.currency}, Budget: ${(colOut.combinedBudgetGapMinor ?? 0) / 100} ${st.decision.currency}`));
      }
      if (repOut?.rankedFeasible && repOut.rankedFeasible.length > 0) {
        statusLines.push(el('div', {}, `Available repair alternatives (M12): ${repOut.rankedFeasible.slice(0, 3).map((r) => `qty ${r.newQuantity} (${r.totalCostMinor / 100} ${st.decision.currency})`).join(', ')}`));
      }
    } else {
      statusLines.push(el('div', { class: 'flag' }, 'Analysis not yet run for this decision version.'));
    }
    if (st.controls) {
      statusLines.push(el('div', { class: st.controls.report.overallCleared ? '' : 'flag' }, st.controls.report.overallCleared ? 'Internal controls evaluated — cleared.' : `Internal controls evaluated — clearance denied (${failedHard.map((c) => `${c.controlKey}: ${c.message}`).join('; ')}).`));
    } else {
      statusLines.push(el('div', { class: 'muted' }, 'Internal controls not yet evaluated for this version.'));
    }
    if (st.approval) {
      statusLines.push(el('div', {}, `Approval: ${st.approval.status} (v${st.approval.recordVersion}, expires ${st.approval.expiresAt})${st.routing?.eligibleApprovers?.length ? ` · Eligible approvers: ${st.routing.eligibleApprovers.map((a) => a.actorId).join(', ')}` : ''}`));
    } else if (stage === 'REJECTED') {
      statusLines.push(el('div', { class: 'muted' }, 'Concluded — Decision rejected without execution. Impact: NOT APPLICABLE — Decision rejected.'));
    } else if (stage === 'REVISION_REQUESTED') {
      statusLines.push(el('div', { class: 'flag' }, 'Returned for revision — open rework pathway. Impact: Awaiting revised decision.'));
    } else {
      statusLines.push(el('div', { class: 'muted' }, st.controls && !st.controls.report.overallCleared ? 'Approval blocked — HARD financial control failed. Next permitted action: Reject (conclude) or Return for revision.' : 'Approval history retrieved — no approval records for this version.'));
    }
    if (st.reservation) {
      statusLines.push(el('div', {}, `Reservation ${st.reservation.reservationId}: ${st.reservation.status} (v${st.reservation.recordVersion}, held ${st.reservation.activeHeldMinor / 100} ${st.decision.currency})`));
    }
    host.replaceChildren(...statusLines);

    const btns: HTMLElement[] = [];
    const runAction = async (op: { resolver: string; kind: 'write'; idempotent?: boolean }, payload: Record<string, unknown>) => {
      const r = await call(op, payload);
      out.replaceChildren(renderResult(r, hooks()));
      await refreshState();
      void refreshRibbon();
    };

    if (st.needsReconciliation) {
      const b = el('button', { class: 'primary', type: 'button' }, 'Reconcile lifecycle (sync M17 with M05)');
      b.addEventListener('click', () => void runAction({ resolver: 'reconcileLifecycle', kind: 'write' }, { decisionId: st.decision.decisionId, decisionVersion: decVer }));
      btns.push(b);
    }
    if (st.decision.status === 'DRAFT') {
      const b = el('button', { class: 'primary governance', type: 'button' }, 'Submit decision');
      b.addEventListener('click', () => void runAction({ resolver: 'submitDecision', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, expectedVersion: decVer, idempotencyKey: keys.keyFor('submitDecision', { decisionId: st.decision.decisionId, expectedVersion: decVer }) }));
      btns.push(b);
    }
    if (st.decision.status === 'SUBMITTED' && !st.analysis) {
      const b = el('button', { class: 'primary', type: 'button' }, 'Run analysis');
      b.addEventListener('click', () => void runAction({ resolver: 'runAnalysis', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, scenarioIds: [], idempotencyKey: keys.keyFor('runAnalysis', { decisionId: st.decision.decisionId, decisionVersion: decVer }) }));
      btns.push(b);
    }
    if (st.decision.status === 'SUBMITTED' && st.analysis && !st.controls) {
      const b = el('button', { class: 'primary', type: 'button' }, 'Evaluate internal controls');
      b.addEventListener('click', () => void runAction({ resolver: 'evaluateControls', kind: 'write' }, { decisionId: st.decision.decisionId, decisionVersion: decVer }));
      btns.push(b);
    }
    if (st.controls?.report.overallCleared && stage === 'REVIEW' && !st.approval && !st.actor.isMaker) {
      const b = el('button', { class: 'primary governance', type: 'button' }, 'Record checker review');
      b.addEventListener('click', () => {
        const expIso = expiresInput.value ? new Date(expiresInput.value).toISOString() : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        void runAction({ resolver: 'recordApprovalCheck', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, expiresAt: expIso, idempotencyKey: keys.keyFor('recordApprovalCheck', { decisionId: st.decision.decisionId, decisionVersion: decVer }) });
      });
      btns.push(b);
    }
    if (st.approval?.status === 'PENDING_APPROVAL' && !st.actor.isMaker) {
      const b = el('button', { class: 'primary governance', type: 'button' }, 'Approve decision');
      b.addEventListener('click', () => void runAction({ resolver: 'approveDecision', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, expectedVersion: st.approval!.recordVersion, idempotencyKey: keys.keyFor('approveDecision', { decisionId: st.decision.decisionId, decisionVersion: decVer }) }));
      btns.push(b);
    }
    if ((stage === 'EVALUATING' || stage === 'REVIEW' || stage === 'PENDING_APPROVAL') && !st.actor.isMaker) {
      const retBtn = el('button', { class: 'secondary', type: 'button' }, 'Return for revision');
      retBtn.addEventListener('click', () => {
        const reason = reasonInput.value.trim() || 'Returned for revision; adjust parameters/schedule and resubmit.';
        void runAction({ resolver: 'transitionLifecycle', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, targetStage: 'REVISION_REQUESTED', reason, expectedVersion: lcVer, idempotencyKey: keys.keyFor('transitionLifecycle', { decisionId: st.decision.decisionId, targetStage: 'REVISION_REQUESTED', expectedVersion: lcVer }) });
      });
      btns.push(retBtn);

      const rejBtn = el('button', { class: 'secondary', type: 'button' }, 'Reject (conclude without execution)');
      rejBtn.addEventListener('click', () => {
        const reason = reasonInput.value.trim() || 'Rejected — concluded without execution.';
        if (st.approval && (st.approval.status === 'PENDING_APPROVAL' || st.approval.status === 'APPROVED_PENDING_RESERVE')) {
          void runAction({ resolver: 'rejectDecision', kind: 'write' }, { decisionId: st.decision.decisionId, decisionVersion: decVer, reason, expectedVersion: st.approval.recordVersion });
        } else {
          void runAction({ resolver: 'transitionLifecycle', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, targetStage: 'REJECTED', reason, expectedVersion: lcVer, idempotencyKey: keys.keyFor('transitionLifecycle', { decisionId: st.decision.decisionId, targetStage: 'REJECTED', expectedVersion: lcVer }) });
        }
      });
      btns.push(rejBtn);
    }
    if (stage === 'REVISION_REQUESTED' && st.actor.isMaker) {
      const b = el('button', { class: 'primary', type: 'button' }, 'Reopen as Draft (create revision)');
      b.addEventListener('click', () => void runAction({ resolver: 'transitionLifecycle', kind: 'write', idempotent: true }, { decisionId: st.decision.decisionId, decisionVersion: decVer, targetStage: 'DRAFT', reason: reasonInput.value.trim() || 'Reopened for revision', expectedVersion: lcVer, idempotencyKey: keys.keyFor('transitionLifecycle', { decisionId: st.decision.decisionId, targetStage: 'DRAFT', expectedVersion: lcVer }) }));
      btns.push(b);
    }
    actionsRow.replaceChildren(...btns);
  }

  loadBtn.addEventListener('click', () => { void refreshState(); });
  decInput.addEventListener('change', () => { void refreshState(); });
  void refreshState();

  return el(
    'article',
    { class: 'op-card', id: 'approval-workspace' },
    el('header', {}, el('h4', {}, 'Guided Approval, Controls & Lifecycle Workspace'), el('span', { class: 'badge write' }, 'Auto-versioned')),
    el('p', { class: 'muted' }, 'Shows current M05/M17/M13/M15/M16 state, failed controls or repair options, and the exact next permitted actions with automatic record versions.'),
    el('div', { class: 'row' }, el('label', { class: 'field' }, el('span', {}, 'Decision id'), decInput), el('label', { class: 'field' }, el('span', {}, 'Check expires at (for Checker review)'), expiresInput), el('label', { class: 'field' }, el('span', {}, 'Reason (for reject / return)'), reasonInput)),
    el('div', { class: 'row' }, loadBtn),
    host,
    actionsRow,
    out,
  );
}

// ------------------------------------------------------------------------------ navigation
function showGroup(group: GroupKey | 'HOME'): void {
  document.querySelectorAll<HTMLButtonElement>('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset['group'] === group));
  const home = byId('home');
  const panel = byId('group-panel');
  home.hidden = group !== 'HOME';
  panel.hidden = group === 'HOME';
  if (group === 'HOME') {
    void refreshHome();
    return;
  }
  const meta = GROUPS.find((g) => g.key === group);
  const ops = OPERATIONS.filter((o) => o.group === group && !o.rowOnly);
  const sections = [...new Set(ops.map((o) => o.section))];
  panel.replaceChildren(
    el('h2', {}, meta?.label ?? group),
    el('p', { class: 'muted' }, meta?.blurb ?? ''),
    el('nav', { class: 'section-nav' }, ...sections.map((s) => {
      const a = el('button', { class: 'link', type: 'button' }, s);
      a.addEventListener('click', () => document.getElementById(`sec-${group}-${s}`)?.scrollIntoView({ behavior: 'smooth' }));
      return a;
    })),
    ...sections.map((s) => el(
      'section',
      { class: 'op-section', id: `sec-${group}-${s}` },
      el('h3', {}, s),
      group === 'INPUTS' && s === 'Business rules' ? businessRulesOnboardingPanel() : null,
      group === 'INPUTS' && s === 'Configuration' ? configurationWizardPanel() : null,
      group === 'INPUTS' && s === 'Data batches' ? csvIngestionWizardPanel() : null,
      group === 'DECISION' && s === 'Decisions' ? decisionWorkspacePanel() : null,
      group === 'APPROVAL' && s === 'Controls' ? approvalWorkspacePanel() : null,
      el('div', { class: 'op-grid' }, ...ops.filter((o) => o.section === s).map(operationCard)),
    )),
  );
}

function init(): void {
  const nav = byId('nav');
  const homeBtn = el('button', { class: 'nav-item active', type: 'button', 'data-group': 'HOME' }, 'Command Centre');
  homeBtn.addEventListener('click', () => showGroup('HOME'));
  nav.append(homeBtn);
  for (const g of GROUPS) {
    const b = el('button', { class: 'nav-item', type: 'button', 'data-group': g.key, title: g.blurb }, g.label);
    b.addEventListener('click', () => showGroup(g.key));
    nav.append(b);
  }
  loadSavedContext();
  if (!ctx.snapshotId) {
    void call({ resolver: 'getSnapshotHead', kind: 'read' }, {}).then((r) => {
      if (r.ok && r.data && typeof (r.data as { snapshotId?: unknown }).snapshotId === 'string') {
        setContext({ snapshotId: (r.data as { snapshotId: string }).snapshotId });
      }
    });
  }
  byId('bell-btn').addEventListener('click', () => {
    const inbox = byId('inbox-panel');
    inbox.hidden = !inbox.hidden;
    if (!inbox.hidden) void refreshPendingBell();
  });
  byId('ctx-apply').addEventListener('click', readContextBar);
  byId('ctx-form').addEventListener('submit', (e) => { e.preventDefault(); readContextBar(); });
  byId('ctx-clear').addEventListener('click', () => {
    delete ctx.decisionId; delete ctx.decisionVersion; delete ctx.snapshotId;
    saveContext();
    for (const k of CONTEXT_FIELDS) byId<HTMLInputElement>(`ctx-${k}`).value = '';
    void refreshRibbon();
  });
  byId('open-rovo').addEventListener('click', () => {
    showGroup('DECISION');
    document.getElementById('op-listRovoConfirmations')?.scrollIntoView({ behavior: 'smooth' });
  });
  showGroup('HOME');
  void refreshRibbon();
  void refreshSelectorOptions();
}

try {
  init();
} catch (e) {
  document.body.prepend(renderFailure({ ok: false, code: 'UI_ERROR', issues: [{ field: '', message: e instanceof Error ? e.message : String(e) }] }));
}
