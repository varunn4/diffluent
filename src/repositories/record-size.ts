import { DiffluentError } from '../domain/errors';

/**
 * Stored-value size limits and the chunk codec shared by the storage adapters.
 *
 * Forge stores at most 240 KiB per key-value value or entity object (FORGE_STORAGE_RESEARCH.md §3).
 * Measured (scratch measurement, 2026-12-18): a 1,000-row D04 batch record is ~238 KB and a
 * snapshot with 1,000 positions ~326 KB, so ordinary volumes exceed one object. Larger values are
 * split into chunks written under a per-write nonce; the primary row keeps only a small marker.
 */
export const FORGE_OBJECT_LIMIT_BYTES = 240 * 1024;
/** A row is stored inline up to this size; the rest of the object limit is margin for the row's other attributes. */
export const INLINE_ROW_LIMIT_BYTES = FORGE_OBJECT_LIMIT_BYTES - 8 * 1024;
/** Encoded size budget of one chunk's text. */
export const CHUNK_BUDGET_BYTES = 192 * 1024;
/** Upper bound per record (~3 MiB encoded): keeps one write well inside request and time limits. */
export const MAX_CHUNKS = 16;
export const MAX_RECORD_BYTES = MAX_CHUNKS * CHUNK_BUDGET_BYTES;

export interface ChunkMarker {
  readonly $dflChunks: 1;
  readonly nonce: string;
  readonly count: number;
  readonly length: number;
  readonly digest: string;
}

export function isChunkMarker(v: unknown): v is ChunkMarker {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  return m['$dflChunks'] === 1 && typeof m['nonce'] === 'string' && Number.isSafeInteger(m['count']) && Number.isSafeInteger(m['length']) && typeof m['digest'] === 'string';
}

/** Upper bound of the bytes one UTF-16 code unit occupies once JSON-encoded and sent as UTF-8. */
function encodedCost(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2; // \" and \\
  if (code < 0x20) return 6; // \u00XX
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdfff) return 6; // a surrogate half (over-estimates a pair; never under)
  return 3;
}

/** Conservative JSON-encoded UTF-8 size of a string value (including its quotes). */
export function encodedSize(s: string): number {
  let n = 2;
  for (let i = 0; i < s.length; i++) n += encodedCost(s.charCodeAt(i));
  return n;
}

/** Splits text into pieces whose encoded size fits the chunk budget, never inside a surrogate pair. */
export function splitForChunks(text: string, budget = CHUNK_BUDGET_BYTES): string[] {
  const pieces: string[] = [];
  let start = 0;
  let size = 2;
  for (let i = 0; i < text.length; i++) {
    const cost = encodedCost(text.charCodeAt(i));
    if (size + cost > budget && i > start) {
      let cut = i;
      const c = text.charCodeAt(cut);
      if (c >= 0xdc00 && c <= 0xdfff && cut - 1 > start) cut -= 1; // keep a surrogate pair together
      pieces.push(text.slice(start, cut));
      start = cut;
      size = 2;
      for (let j = cut; j <= i; j++) size += encodedCost(text.charCodeAt(j));
      continue;
    }
    size += cost;
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** Integrity digest of reassembled text (two 32-bit FNV-1a lanes + length). Not a security hash. */
export function chunkDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((c + i) & 0xffff), 0x01000193) >>> 0;
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}-${text.length}`;
}

/** Refuses a value above the per-record capacity, with an actionable message (never an opaque platform error). */
export function assertStorable(text: string, what: string): void {
  const size = encodedSize(text);
  if (size > MAX_RECORD_BYTES) {
    throw new DiffluentError('VALIDATION_ERROR', `${what} is ${size} bytes, above the ${MAX_RECORD_BYTES}-byte storage limit per record. Split the data into smaller batches.`, {
      field: 'record',
      sizeBytes: size,
      limitBytes: MAX_RECORD_BYTES,
    });
  }
}
