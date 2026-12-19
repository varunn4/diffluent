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
import { buildPayload, IdempotencyKeys, rowActionPayload } from './payload';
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

async function refreshHome(): Promise<void> {
  const [who, rules, rovo] = await Promise.all([
    call({ resolver: 'whoAmI', kind: 'read' }, {}),
    call({ resolver: 'getBusinessRuleStatus', kind: 'read' }, {}),
    call({ resolver: 'listRovoConfirmations', kind: 'read' }, {}),
  ]);
  const roles = who.ok ? ((who.data as { roles: string[] }).roles ?? []) : null;
  let ruleText = 'Business-rule status unavailable.';
  if (rules.ok && Array.isArray(rules.data)) {
    const rows = rules.data as { ruleId: string; status: string; effective: boolean }[];
    const effective = rows.filter((r) => r.effective).map((r) => r.ruleId);
    ruleText = `Effective business rules: ${effective.length ? effective.join(', ') : 'none'}; ${rows.filter((r) => !r.effective).length} not effective.`;
  }
  byId('card-governance').textContent = `Your roles: ${roles === null ? `unverified (${who.code ?? 'error'})` : roles.length ? roles.join(', ') : 'none granted'}. ${ruleText}`;
  byId('card-rovo').textContent = rovo.ok && Array.isArray(rovo.data)
    ? `${(rovo.data as { status: string; expired: boolean }[]).filter((r) => r.status === 'PENDING' && !r.expired).length} Rovo request(s) waiting for your confirmation. Rovo never approves, reserves or executes.`
    : `Rovo requests unavailable (${rovo.code ?? 'error'}).`;
}

// ------------------------------------------------------------------------------ forms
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
    }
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
    ...sections.map((s) => el('section', { class: 'op-section', id: `sec-${group}-${s}` }, el('h3', {}, s), el('div', { class: 'op-grid' }, ...ops.filter((o) => o.section === s).map(operationCard)))),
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
  byId('ctx-apply').addEventListener('click', readContextBar);
  byId('ctx-form').addEventListener('submit', (e) => { e.preventDefault(); readContextBar(); });
  byId('ctx-clear').addEventListener('click', () => {
    delete ctx.decisionId; delete ctx.decisionVersion; delete ctx.snapshotId;
    for (const k of CONTEXT_FIELDS) byId<HTMLInputElement>(`ctx-${k}`).value = '';
    void refreshRibbon();
  });
  byId('open-rovo').addEventListener('click', () => {
    showGroup('DECISION');
    document.getElementById('op-listRovoConfirmations')?.scrollIntoView({ behavior: 'smooth' });
  });
  showGroup('HOME');
  void refreshRibbon();
}

try {
  init();
} catch (e) {
  document.body.prepend(renderFailure({ ok: false, code: 'UI_ERROR', issues: [{ field: '', message: e instanceof Error ? e.message : String(e) }] }));
}
