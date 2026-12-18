import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePaymentDate } from '../src/routes/saas.routes.js';

test('payment date: omitted is allowed', () => {
  assert.equal(validatePaymentDate(undefined), null);
  assert.equal(validatePaymentDate(''), null);
});

test('payment date: valid past date allowed', () => {
  assert.equal(validatePaymentDate('2026-12-01'), null);
});

test('payment date: future date rejected', () => {
  assert.match(validatePaymentDate('2999-01-01'), /future/);
});

test('payment date: malformed and impossible dates rejected', () => {
  assert.match(validatePaymentDate('01/12/2026'), /YYYY-MM-DD/);
  assert.match(validatePaymentDate('2026-02-30'), /valid calendar date/);
});
