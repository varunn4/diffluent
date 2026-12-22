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

  const summaryPills: HTMLElement[] = [];
  let hasWarnings = false;
  if (isRecord(res.data)) {
    const d = res.data;
    if (typeof d['succeededCount'] === 'number') summaryPills.push(el('span', { class: 'kpi-pill ok' }, `Succeeded: ${d['succeededCount']}`));
    if (typeof d['skippedCount'] === 'number') summaryPills.push(el('span', { class: 'kpi-pill' }, `Skipped: ${d['skippedCount']}`));
    if (typeof d['failedCount'] === 'number' && d['failedCount'] > 0) {
      hasWarnings = true;
      summaryPills.push(el('span', { class: 'kpi-pill warn' }, `Failed: ${d['failedCount']}`));
    }
    if (typeof d['blockedCount'] === 'number' && d['blockedCount'] > 0) {
      hasWarnings = true;
      summaryPills.push(el('span', { class: 'kpi-pill warn' }, `Blocked: ${d['blockedCount']}`));
    }
    if (typeof d['ready'] === 'boolean') {
      if (!d['ready']) hasWarnings = true;
      summaryPills.push(el('span', { class: `kpi-pill ${d['ready'] ? 'ok' : 'warn'}` }, d['ready'] ? 'Ready' : 'Prerequisites missing'));
    }
    if (typeof d['status'] === 'string') summaryPills.push(el('span', { class: 'kpi-pill' }, `Status: ${d['status']}`));
    if (typeof d['stage'] === 'string') summaryPills.push(el('span', { class: 'kpi-pill' }, `Stage: ${d['stage']}`));
  }

  const exportBtn = el('button', { class: 'link', type: 'button' }, 'Export JSON');
  exportBtn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `diffluent-result-${res.traceId ?? Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  const banner = el(
    'div',
    { class: `result-banner ${hasWarnings ? 'warn' : 'ok'}` },
    el('strong', {}, hasWarnings ? 'Completed with items requiring attention' : 'Completed successfully'),
    el('div', { class: 'kpi-row' }, ...summaryPills, exportBtn),
  );

  const chart = renderAnalyticalChart(res.data);

  const raw = el(
    'details',
    {},
    el('summary', {}, `Advanced technical details${res.version !== undefined ? ` · version ${res.version}` : ''}${res.traceId ? ` · trace ${res.traceId}` : ''}`),
    el('pre', {}, JSON.stringify(res.data, null, 2)),
  );
  return el('div', { class: 'success' }, banner, chart, renderData(res.data, hooks), raw);
}

/** Lightweight SVG analytical bar chart for numeric series (cash events, steps, balances, or items). */
function renderAnalyticalChart(data: unknown): HTMLElement | null {
  if (!isRecord(data)) return null;
  const candidateArrays = ['events', 'cashEvents', 'dailyBalances', 'positions', 'steps', 'items'] as const;
  let series: { label: string; value: number; negative: boolean }[] = [];
  for (const key of candidateArrays) {
    const arr = data[key];
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every(isRecord)) continue;
    const pts: { label: string; value: number; negative: boolean }[] = [];
    for (const row of arr.slice(0, 14)) {
      const num =
        typeof row['headroomMinor'] === 'number' ? row['headroomMinor'] / 100
        : typeof row['balanceMinor'] === 'number' ? row['balanceMinor'] / 100
        : typeof row['amountMinor'] === 'number' ? row['amountMinor'] / 100
        : typeof row['cashReliefMinor'] === 'number' ? row['cashReliefMinor'] / 100
        : typeof row['minCashHeadroomMinor'] === 'number' ? row['minCashHeadroomMinor'] / 100
        : null;
      if (num === null) continue;
      const lbl = String(row['date'] ?? row['decisionId'] ?? row['resourceKey'] ?? row['step'] ?? row['key'] ?? row['ruleId'] ?? pts.length + 1).slice(0, 14);
      pts.push({ label: lbl, value: num, negative: num < 0 });
    }
    if (pts.length > 0) { series = pts; break; }
  }
  if (series.length === 0) return null;

  const maxAbs = Math.max(1, ...series.map((p) => Math.abs(p.value)));
  const w = 520;
  const h = 120;
  const barW = Math.max(14, Math.floor((w - 20) / series.length) - 6);
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h + 24}`);
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('height', '130');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Analytical metrics chart');

  series.forEach((p, idx) => {
    const barH = Math.max(4, Math.round((Math.abs(p.value) / maxAbs) * (h - 20)));
    const x = 10 + idx * (barW + 6);
    const y = h - barH;
    const rect = document.createElementNS(svgNs, 'rect');
    rect.setAttribute('x', String(x));
    rect.setAttribute('y', String(y));
    rect.setAttribute('width', String(barW));
    rect.setAttribute('height', String(barH));
    rect.setAttribute('rx', '3');
    rect.setAttribute('fill', p.negative ? '#D96B28' : '#17A46B');
    const title = document.createElementNS(svgNs, 'title');
    title.textContent = `${p.label}: ${p.value.toLocaleString()}`;
    rect.append(title);
    svg.append(rect);

    const text = document.createElementNS(svgNs, 'text');
    text.setAttribute('x', String(x + barW / 2));
    text.setAttribute('y', String(h + 14));
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', '9');
    text.setAttribute('fill', '#101C24');
    text.textContent = p.label.slice(0, 7);
    svg.append(text);
  });

  return el('div', { class: 'card' }, el('div', { class: 'muted' }, 'Analytical summary chart (hover bars for values)'), svg);
}
