/**
 * Turns form values into a resolver payload. No DOM here, so it is unit-tested directly
 * (tests/workstream-k-ui.test.mjs). The backend validates everything again; this only stops
 * obviously malformed requests and never fills in a value the user did not give.
 */
import type { FieldSpec, OperationSpec } from './operations';

export interface PayloadBuild {
  readonly ok: boolean;
  readonly payload: Record<string, unknown>;
  readonly errors: readonly { readonly field: string; readonly message: string }[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INT = /^-?\d+$/;
const MONEY = /^(\d+)(?:\.(\d{1,2}))?$/;

/** Exact string-to-minor-units conversion (2 decimal places, no binary float). */
export function majorToMinor(raw: string): { value?: number; error?: string } {
  const m = MONEY.exec(raw.trim());
  if (!m) return { error: 'must be a non-negative amount with at most 2 decimal places (e.g. 1500000 or 1500000.50)' };
  const whole = m[1]!;
  const frac = (m[2] ?? '').padEnd(2, '0');
  const minor = Number(`${whole}${frac}`);
  if (!Number.isSafeInteger(minor)) return { error: 'is too large to send exactly' };
  return { value: minor };
}

function parseField(spec: FieldSpec, raw: string): { value?: unknown; error?: string } {
  // Free text, JSON and file contents are sent exactly as given; single-line inputs are trimmed.
  const text = spec.type === 'textarea' || spec.type === 'json' || spec.type === 'file' ? raw : raw.trim();
  if (text.trim() === '') return spec.optional ? {} : { error: 'is required' };
  switch (spec.type) {
    case 'int': {
      if (!INT.test(text)) return { error: 'must be a whole number' };
      const n = Number(text);
      if (!Number.isSafeInteger(n)) return { error: 'is too large to send exactly' };
      return { value: n };
    }
    case 'money': {
      const conv = majorToMinor(text);
      if (conv.error) return conv;
      return { value: spec.asString ? String(conv.value) : conv.value };
    }
    case 'json':
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          if (obj['kind'] === 'MONEY' && obj['amount'] !== undefined && obj['amountMinor'] === undefined) {
            const conv = majorToMinor(String(obj['amount']));
            if (conv.error) return { error: `amount ${conv.error}` };
            const { amount: _ignored, ...rest } = obj;
            return { value: { ...rest, amountMinor: String(conv.value) } };
          }
        }
        return { value: parsed };
      } catch (e) {
        return { error: `is not valid JSON (${e instanceof Error ? e.message : String(e)})` };
      }
    case 'list': {
      const items = text.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      if (items.length === 0) return spec.optional ? {} : { error: 'needs at least one entry' };
      return { value: items };
    }
    case 'select':
      if (!(spec.options ?? []).includes(text)) return { error: 'is not one of the allowed values' };
      return { value: text };
    case 'date':
      if (!DATE.test(text)) return { error: 'must be YYYY-MM-DD' };
      return { value: text };
    default:
      return { value: text };
  }
}

/**
 * @param values raw text per field name (file fields: the file's text, keyed by the field name)
 */
export function buildPayload(op: OperationSpec, values: Readonly<Record<string, string | undefined>>): PayloadBuild {
  const payload: Record<string, unknown> = {};
  const errors: { field: string; message: string }[] = [];
  for (const spec of op.fields) {
    const { value, error } = parseField(spec, values[spec.name] ?? '');
    if (error) errors.push({ field: spec.name, message: `${spec.label} ${error}.` });
    else if (value !== undefined) payload[spec.into ?? spec.name] = value;
  }
  return { ok: errors.length === 0, payload, errors };
}

/**
 * One idempotency key per intent: the same payload reuses its key (a retry after a lost response
 * or a double click replays instead of acting twice); a changed payload gets a new key.
 */
export class IdempotencyKeys {
  private readonly last = new Map<string, { readonly body: string; readonly key: string }>();
  constructor(private readonly newKey: () => string) {}

  keyFor(resolver: string, payload: Readonly<Record<string, unknown>>): string {
    const body = JSON.stringify(payload);
    const prev = this.last.get(resolver);
    if (prev && prev.body === body) return prev.key;
    const key = this.newKey();
    this.last.set(resolver, { body, key });
    return key;
  }
}

/** Values a listed row offers for the context bar ("Use"). Only ids the backend returned. */
export function contextFromRow(row: Readonly<Record<string, unknown>>): { decisionId?: string; decisionVersion?: number; snapshotId?: string } {
  const out: { decisionId?: string; decisionVersion?: number; snapshotId?: string } = {};
  if (typeof row['decisionId'] === 'string') out.decisionId = row['decisionId'];
  const dv = row['decisionVersion'];
  if (typeof dv === 'number' && Number.isSafeInteger(dv)) out.decisionVersion = dv;
  // A decision version record carries its version as recordVersion (and has a typeKey).
  else if (out.decisionId && typeof row['typeKey'] === 'string' && typeof row['recordVersion'] === 'number') out.decisionVersion = row['recordVersion'];
  if (typeof row['snapshotId'] === 'string') out.snapshotId = row['snapshotId'];
  return out;
}

/** A row action's payload, taken only from the row the backend returned. Missing fields → null (no call). */
export function rowActionPayload(map: Readonly<Record<string, string>>, row: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const payload: Record<string, unknown> = {};
  for (const [payloadField, rowField] of Object.entries(map)) {
    const v = row[rowField];
    if (v === undefined || v === null || v === '') return null;
    payload[payloadField] = v;
  }
  return payload;
}
