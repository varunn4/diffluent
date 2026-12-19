/**
 * Standardized error contracts for Diffluent.
 */

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'STALE_VERSION'
  | 'INCOMPLETE'
  | 'UNAVAILABLE'
  | 'PENDING_BUSINESS_RULE'
  | 'STORAGE_ERROR'
  | 'INTEGRATION_ERROR'
  | 'INTERNAL_ERROR';

export class DiffluentError extends Error {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DiffluentError';
    this.code = code;
    this.details = details;
  }
}
