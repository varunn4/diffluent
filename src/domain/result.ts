import { DiffluentError, ErrorCode } from './errors';
import { Result, ValidationIssue } from './types';

export function okResult<T>(data: T, version: number, traceId: string): Result<T> {
  return { ok: true, data, version, traceId };
}

export function errResult<T>(
  code: ErrorCode,
  issues: readonly ValidationIssue[],
  traceId: string,
): Result<T> {
  return { ok: false, code, issues, traceId };
}

/**
 * Maps a thrown error to a Result, preserving domain error codes (never collapsing them to INTERNAL_ERROR).
 * Unknown errors are reported as INTERNAL_ERROR with their message; nothing is silently swallowed.
 */
export function errorToResult<T>(err: unknown, traceId: string): Result<T> {
  if (err instanceof DiffluentError) {
    return errResult(err.code, [{ field: 'service', message: err.message }], traceId);
  }
  return errResult('INTERNAL_ERROR', [{ field: 'service', message: err instanceof Error ? err.message : String(err) }], traceId);
}

export function newTraceId(): string {
  return `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
