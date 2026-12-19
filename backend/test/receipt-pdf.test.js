import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReceiptPdf, inr } from '../src/lib/receiptPdf.js';

test('inr formats Indian currency', () => {
  assert.equal(inr(2000), 'Rs. 2,000.00');
  assert.equal(inr(150000), 'Rs. 1,50,000.00');
  assert.equal(inr(0), 'Rs. 0.00');
});

test('receipt pdf is a valid partial-payment receipt', () => {
  const pdf = buildReceiptPdf({
    gymName: 'FITZONE FITNESS',
    gymContact: '9876543210',
    receiptNumber: 'INV-TEST-1',
    memberName: 'Rahul (Sharma)',
    memberPhone: '9876543210',
    planName: 'Quarterly',
    paymentDate: '19/12/2026',
    totalAmount: 3000,
    previouslyPaid: 1000,
    amountReceived: 1000,
    remainingBalance: 1000,
    method: 'upi',
    reference: 'UPI123',
  });
  const text = pdf.toString('utf8');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.includes('FITZONE FITNESS'));
  assert.ok(text.includes('Rs. 1,000.00'));
  assert.ok(text.includes('Remaining balance'));
  assert.ok(text.includes('%%EOF'));
});
