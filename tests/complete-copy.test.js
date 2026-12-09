import test from 'node:test';
import assert from 'node:assert/strict';
import { pickOpenPlaceholder, buildCopyPayload, copyMatches, buildZeroPayload, completeWriteAllowed } from '../lib/complete-copy.js';

const ph = {
  Id: '15117', SyncToken: '3', DocNumber: '4983', TxnDate: '2026-12-21', TotalAmt: 300, Balance: 300, EmailStatus: 'NotSet',
  CustomerRef: { value: '1784', name: 'Med-Tech' }, BillAddr: { Line1: 'A' }, ShipAddr: { Line1: 'B' },
  CustomerMemo: { value: 'note' }, PrivateNote: 'UC-12/7/26', AllowOnlineCreditCardPayment: true, MetaData: { x: 1 },
  Line: [
    { Id: '1', LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 300, Description: '12/7/26 2 men @ 3 hours', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 6, UnitPrice: 50 } },
    { DetailType: 'SubTotalLineDetail', Amount: 300, SubTotalLineDetail: {} },
  ],
};

test('one open placeholder is picked; none or two stop', () => {
  assert.equal(pickOpenPlaceholder([ph, { ...ph, Id: '2', TotalAmt: 0, Balance: 0 }]).placeholder.Id, '15117');
  assert.match(pickOpenPlaceholder([]).error, /no open placeholder/);
  assert.match(pickOpenPlaceholder([ph, { ...ph, Id: '9', DocNumber: '4990' }]).error, /#4983, #4990/);
  assert.match(pickOpenPlaceholder([{ ...ph, EmailStatus: 'EmailSent' }]).error, /no open/);
});

test('copy keeps customer, addresses, notes, memo, lines and totals; new number and date', () => {
  const c = buildCopyPayload(ph, { docNumber: '4986', txnDate: '2026-12-11', noPay: {} });
  assert.equal(c.DocNumber, '4986'); assert.equal(c.TxnDate, '2026-12-11'); assert.equal(c.DueDate, '2026-12-11');
  assert.deepEqual(c.CustomerRef, ph.CustomerRef); assert.deepEqual(c.ShipAddr, ph.ShipAddr); assert.equal(c.PrivateNote, 'UC-12/7/26');
  assert.equal(c.Line.length, 1); assert.equal(c.Line[0].Id, undefined); assert.equal(c.Line[0].Amount, 300);
  assert.equal(c.Id, undefined); assert.equal(c.MetaData, undefined);
  const np = buildCopyPayload(ph, { docNumber: '1', txnDate: 'x', noPay: { AllowOnlineCreditCardPayment: false } });
  assert.equal(np.AllowOnlineCreditCardPayment, false);
});

test('read-back must match', () => {
  const back = { ...ph, DocNumber: '4986', TxnDate: '2026-12-11' };
  assert.equal(copyMatches(ph, back, { docNumber: '4986', txnDate: '2026-12-11' }), '');
  assert.match(copyMatches(ph, { ...back, TotalAmt: 150 }, { docNumber: '4986', txnDate: '2026-12-11' }), /total/);
  assert.match(copyMatches(ph, { ...back, CustomerRef: { value: '9' } }, { docNumber: '4986', txnDate: '2026-12-11' }), /customer/);
});

test('zero keeps every line and quantity, rate and amount 0', () => {
  const z = buildZeroPayload(ph);
  assert.equal(z.Line.length, 1); assert.equal(z.Line[0].Amount, 0); assert.equal(z.Line[0].SalesItemLineDetail.Qty, 6);
  assert.equal(z.Line[0].SalesItemLineDetail.UnitPrice, 0); assert.equal(z.Line[0].Description, ph.Line[0].Description);
});

test('guard lets through only a new invoice or a zeroing', () => {
  const c = buildCopyPayload(ph, { docNumber: '1', txnDate: 'x' });
  assert.equal(completeWriteAllowed('POST', 'invoice?requestid=' + 'a'.repeat(40), c), true);
  assert.equal(completeWriteAllowed('POST', 'invoice', buildZeroPayload(ph)), true);
  assert.equal(completeWriteAllowed('POST', 'invoice', { ...buildZeroPayload(ph), TxnDate: '2026-01-01' }), false);
  assert.equal(completeWriteAllowed('POST', 'invoice', { Id: '1', SyncToken: '0', sparse: true, Line: [{ Amount: 5 }] }), false);
  assert.equal(completeWriteAllowed('POST', 'invoice?operation=delete', { Id: '1', SyncToken: '0' }), false);
  assert.equal(completeWriteAllowed('POST', 'customer', { DisplayName: 'x' }), false);
  assert.equal(completeWriteAllowed('POST', 'invoice?requestid=' + 'a'.repeat(40), { ...c, Id: '5' }), false);
});
