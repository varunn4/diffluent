/**
 * Generic rendering of backend Results. Every backend string goes through text nodes and is never
 * parsed as markup. Amounts are shown exactly as the backend sent them: integer minor units or exact
 * decimal strings, never converted through floating point.
 */
import type { RowAction } from './operations';
import { contextFromRow } from './payload';

export interface ResultEnvelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly version?: number;
  readonly code?: string;
  readonly issues?: readonly { readonly field: string; readonly message: string }[];
  readonly traceId?: string;
}

export interface RenderHooks {
  readonly onUse: (ctx: ReturnType<typeof contextFromRow>) => void;
  readonly rowActions?: readonly RowAction[];
  readonly onRowAction?: (action: RowAction, row: Readonly<Record<string, unknown>>, button: HTMLButtonElement) => void;
}

type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Readonly<Record<string, string>> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return node;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One cell: primitives as text, structures as compact JSON (full text in the title). */
function cellText(v: unknown): string {
  if (v === undefined) return '';
  if (v === null) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v);
}

function cell(v: unknown): HTMLTableCellElement {
  const text = cellText(v);
  const short = text.length > 140 ? `${text.slice(0, 140)}…` : text;
  const td = el('td', text !== short ? { title: text } : {}, short);
  if (typeof v === 'string' && /^(HARD|FAIL|FAILED|DEAD|BLOCKED|NOT_FEASIBLE|INCOMPLETE|REJECTED|STALE|REMOTE_MISSING|EXPIRED|CHANGED)$/.test(v)) td.className = 'flag';
  return td;
}

const PREFERRED = ['id', 'decisionId', 'decisionVersion', 'title', 'status', 'stage', 'recordVersion', 'snapshotId', 'createdAt'];

function columnsOf(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  const cols = [...seen].filter((k) => k !== 'tenantId');
  return [...PREFERRED.filter((k) => cols.includes(k)), ...cols.filter((k) => !PREFERRED.includes(k))];
}

function actionVisible(a: RowAction, row: Readonly<Record<string, unknown>>): boolean {
  return !a.when || a.when.values.includes(row[a.when.field]);
}

export function renderTable(rows: readonly Record<string, unknown>[], hooks: RenderHooks): HTMLElement {
  if (rows.length === 0) return el('div', { class: 'muted' }, 'No records.');
  const cols = columnsOf(rows);
  const head = el('tr', {}, el('th', {}, ''), ...cols.map((c) => el('th', {}, c)));
  const body = rows.map((row) => {
    const actions = el('td', { class: 'row-actions' });
    const ctx = contextFromRow(row);
    if (ctx.decisionId || ctx.snapshotId) {
      const use = el('button', { class: 'link', type: 'button', title: 'Put these ids in the context bar' }, 'Use');
      use.addEventListener('click', () => hooks.onUse(ctx));
      actions.append(use);
    }
    for (const a of hooks.rowActions ?? []) {
      if (!actionVisible(a, row)) continue;
      const b = el('button', { class: a.confirm ? 'link governance' : 'link', type: 'button' }, a.label);
      b.addEventListener('click', () => hooks.onRowAction?.(a, row, b));
      actions.append(b);
    }
    return el('tr', {}, actions, ...cols.map((c) => cell(row[c])));
  });
  return el('div', { class: 'table-wrap' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...body)));
}

export function renderKeyValue(obj: Readonly<Record<string, unknown>>, hooks: RenderHooks, depth = 0): HTMLElement {
  const rows: HTMLElement[] = [];
  const nested: HTMLElement[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'tenantId') continue;
    if (depth < 2 && Array.isArray(v) && v.length > 0 && v.every(isRecord)) {
      nested.push(el('div', { class: 'nested' }, el('div', { class: 'nested-title' }, `${k} (${v.length})`), renderTable(v as Record<string, unknown>[], { onUse: hooks.onUse })));
    } else if (depth < 2 && isRecord(v) && Object.keys(v).length > 0 && Object.keys(v).length <= 24) {
      nested.push(el('div', { class: 'nested' }, el('div', { class: 'nested-title' }, k), renderKeyValue(v, hooks, depth + 1)));
    } else {
      rows.push(el('tr', {}, el('th', {}, k), cell(v)));
    }
  }
  const ctx = depth === 0 ? contextFromRow(obj) : {};
  const use = ctx.decisionId || ctx.snapshotId ? el('button', { class: 'link', type: 'button' }, 'Use these ids') : null;
  use?.addEventListener('click', () => hooks.onUse(ctx));
  return el('div', {}, use, rows.length ? el('table', { class: 'kv' }, el('tbody', {}, ...rows)) : null, ...nested);
}

export function renderData(data: unknown, hooks: RenderHooks): HTMLElement {
  if (Array.isArray(data)) {
    if (data.every(isRecord)) return renderTable(data as Record<string, unknown>[], hooks);
    return el('ul', {}, ...data.map((d) => el('li', {}, cellText(d))));
  }
  if (isRecord(data)) return renderKeyValue(data, hooks);
  return el('div', {}, cellText(data));
}

/** A failure: Exception Amber, the code, every issue, and the trace id for support. */
export function renderFailure(res: ResultEnvelope): HTMLElement {
  const issues = res.issues ?? [];
  return el(
    'div',
    { class: 'failure', role: 'alert' },
    el('div', { class: 'failure-code' }, res.code ?? 'ERROR'),
    issues.length ? el('ul', {}, ...issues.map((i) => el('li', {}, i.field ? `${i.field}: ${i.message}` : i.message))) : el('div', {}, 'No detail was returned.'),
    res.traceId ? el('div', { class: 'muted' }, `Trace ${res.traceId}`) : null,
  );
}

export function renderResult(res: ResultEnvelope, hooks: RenderHooks): HTMLElement {
  if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') {
    return renderFailure({ ok: false, code: 'UNEXPECTED_RESPONSE', issues: [{ field: '', message: 'The backend returned something that is not a Result.' }] });
  }
  if (!res.ok) return renderFailure(res);
  const raw = el('details', {}, el('summary', {}, 'Raw response'), el('pre', {}, JSON.stringify(res.data, null, 2)));
  return el('div', { class: 'success' }, el('div', { class: 'muted' }, `OK${res.version !== undefined ? ` · version ${res.version}` : ''}${res.traceId ? ` · trace ${res.traceId}` : ''}`), renderData(res.data, hooks), raw);
}
