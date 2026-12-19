import { DiffluentError } from './errors';
import { hashContent } from './hash';

/**
 * Payload-bound, actor- and operation-scoped idempotency (BL04 A02; review F-07/F-08):
 *  - the stored key is scoped by (operation, actor), so another actor or another operation using
 *    the same client key neither sees this result nor blocks this key;
 *  - within that scope, a replay returns the prior result only for an identical request; a
 *    different payload under the same key is rejected with CONFLICT.
 */
export interface IdempotencyEntry<R> {
  readonly requestHash: string;
  readonly result: R;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonical(v);
    }
    return out;
  }
  return value;
}

/** `<scope>.<payload hash>`; the scope part identifies (operation, actor) only. */
export function requestHash(operation: string, actorAccountId: string, payload: unknown): string {
  const scope = hashContent(JSON.stringify({ operation, actorAccountId })).slice(6, 22);
  return `${scope}.${hashContent(JSON.stringify({ operation, actorAccountId, payload: canonical(payload) }))}`;
}

/** The storage key for a client idempotency key, scoped to the (operation, actor) of `hash`. */
export function scopedIdempotencyKey(idempotencyKey: string, hash: string): string {
  const dot = hash.indexOf('.');
  if (dot <= 0) throw new DiffluentError('INTERNAL_ERROR', 'Malformed request hash.');
  return `${idempotencyKey}.${hash.slice(0, dot)}`;
}

export interface IdempotencyBackend {
  getIdempotency<R>(tenantId: string, idempotencyKey: string): Promise<R | null>;
  setIdempotency<R>(tenantId: string, idempotencyKey: string, value: R): Promise<void>;
}

/** Returns the stored result for an identical replay, null for a fresh key; throws CONFLICT on payload mismatch. */
export async function replayOrNull<R>(
  backend: IdempotencyBackend,
  tenantId: string,
  idempotencyKey: string | undefined,
  hash: string,
): Promise<R | null> {
  if (!idempotencyKey) return null;
  const entry = await backend.getIdempotency<IdempotencyEntry<R>>(tenantId, scopedIdempotencyKey(idempotencyKey, hash));
  if (!entry) return null;
  if (entry.requestHash !== hash) {
    throw new DiffluentError('CONFLICT', 'Idempotency key was already used with a different request payload.', {
      idempotencyKey,
    });
  }
  return entry.result;
}

export async function rememberResult<R>(
  backend: IdempotencyBackend,
  tenantId: string,
  idempotencyKey: string | undefined,
  hash: string,
  result: R,
): Promise<void> {
  if (!idempotencyKey) return;
  await backend.setIdempotency<IdempotencyEntry<R>>(tenantId, scopedIdempotencyKey(idempotencyKey, hash), { requestHash: hash, result });
}
