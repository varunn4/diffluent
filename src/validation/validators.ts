import { Money } from '../domain/types';
import { DiffluentError } from '../domain/errors';

/**
 * Validates that Money uses integer minor units and a 3-letter ISO currency code.
 */
export function assertValidMoney(money: Money, fieldName = 'money'): void {
  if (!Number.isInteger(money.amountMinor)) {
    throw new DiffluentError('VALIDATION_ERROR', `${fieldName}.amountMinor must be an integer (minor units).`, {
      amountMinor: money.amountMinor,
    });
  }
  if (!/^[A-Z]{3}$/.test(money.currency)) {
    throw new DiffluentError('VALIDATION_ERROR', `${fieldName}.currency must be a 3-letter uppercase ISO code.`, {
      currency: money.currency,
    });
  }
}

export function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DiffluentError('VALIDATION_ERROR', `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}
