# API Contracts

Contracts will be documented here as each module's input/output schemas and Forge resolver endpoints are defined.

## Shared Contracts
- `Money`: `{ amountMinor: number; currency: string }` (integer minor units only)
- `DiffluentError`: `{ code: ErrorCode; message: string; details?: Record<string, unknown> }`
