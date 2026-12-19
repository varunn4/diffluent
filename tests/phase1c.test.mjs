import test from 'node:test';
import assert from 'node:assert/strict';
import { requireAuthenticatedContext, requireAnyRole } from '../dist/src/auth/authorization.js';
import { assertNonEmptyString, assertValidMoney } from '../dist/src/validation/validators.js';
import { DiffluentError } from '../dist/src/domain/errors.js';

test('requireAuthenticatedContext rejects missing tenantId or actorAccountId', () => {
  assert.throws(
    () => requireAuthenticatedContext({ tenantId: 't1' }),
    (err) => err instanceof DiffluentError && err.code === 'UNAUTHORIZED',
  );
});

test('requireAnyRole enforces server-side role check', () => {
  const ctx = requireAuthenticatedContext({
    tenantId: 't1',
    actorAccountId: 'acc-1',
    roles: ['MAKER'],
  });
  assert.doesNotThrow(() => requireAnyRole(ctx, ['MAKER', 'CHECKER']));
  assert.throws(
    () => requireAnyRole(ctx, ['APPROVER']),
    (err) => err instanceof DiffluentError && err.code === 'FORBIDDEN',
  );
});

test('assertValidMoney rejects floating point minor units and invalid currency', () => {
  assert.doesNotThrow(() => assertValidMoney({ amountMinor: 1050, currency: 'USD' }));
  assert.throws(
    () => assertValidMoney({ amountMinor: 10.5, currency: 'USD' }),
    (err) => err instanceof DiffluentError && err.code === 'VALIDATION_ERROR',
  );
  assert.throws(
    () => assertValidMoney({ amountMinor: 100, currency: 'usd' }),
    (err) => err instanceof DiffluentError && err.code === 'VALIDATION_ERROR',
  );
});

test('assertNonEmptyString trims valid strings and rejects empty', () => {
  assert.equal(assertNonEmptyString('  hello  ', 'title'), 'hello');
  assert.throws(
    () => assertNonEmptyString('   ', 'title'),
    (err) => err instanceof DiffluentError && err.code === 'VALIDATION_ERROR',
  );
});
