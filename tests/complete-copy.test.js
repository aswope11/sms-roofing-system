import test from 'node:test';
import assert from 'node:assert/strict';
import { pickOpenPlaceholder, buildCopyPayload, copyMatches, buildZeroPayload, completeWriteAllowed } from '../lib/complete-copy.js';
import * as CC from '../lib/complete-copy.js';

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

test('UC layout: his scope on line 1, work date + TPO Unit Cost in the note, amount and memo untouched', () => {
  const ph = { PrivateNote: 'UC-12/7/26', TotalAmt: 300, CustomerRef: { value: '1784' },
    Line: [{ Id: '1', DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Date: 12/7/26\n2 men @ 3 hours\n$300.00', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 6, UnitPrice: 50 } }] };
  assert.equal(CC.workDateOf(ph, null), '2026-12-07');
  assert.equal(CC.workDateOf(ph, '2026-12-06'), '2026-12-06');
  const p = CC.buildCopyPayload(ph, { docNumber: '4990', txnDate: '2026-12-11' });
  const scope = 'Original Scope of Work:\n\n● (2) - Pitch Pans\n\nActual Scope of Work:\n\n● (3) - Pre-Molded Pipe Boots';
  CC.applyUnitCostLayout(p, { scope, workIso: '2026-12-07' });
  assert.equal(p.Line[0].Description, scope);
  assert.equal(p.Line[0].Amount, 300);
  assert.equal(p.PrivateNote, 'UC-12/7/26');
  assert.match(p.CustomerMemo.value, /^Work Performed as of 12\/07\/26\n\nTPO Unit Cost:\n\n● Curb flashings: \$60\.00\/ft/);
  assert.equal(ph.Line[0].Description, 'Date: 12/7/26\n2 men @ 3 hours\n$300.00');
  const q = CC.applyUnitCostLayout(CC.buildCopyPayload(ph, { docNumber: '4990', txnDate: '2026-12-11' }), { scope: '', workIso: '2026-12-07' });
  assert.equal(q.Line[0].Description, 'Date: 12/7/26\n2 men @ 3 hours\n$300.00');
  assert.ok(CC.completeWriteAllowed('POST', 'invoice?requestid=' + 'a'.repeat(40), p));
});

test('his price (12/10/26): one Services Rendered line at his price; customer, memo, addresses kept; read-back checks his price', () => {
  const two = { ...ph, TotalAmt: 300, Line: [
    { Id: '1', DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Date: 12/9/26\n\nFrancisco cost $200.00 × 1.5 = $300.00', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 200, UnitPrice: 1.5 } },
    { Id: '7', DetailType: 'SalesItemLineDetail', Amount: 0, Description: 'Total: $300.00', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 1, UnitPrice: 0 } }] };
  const c = CC.applyPrice(buildCopyPayload(two, { docNumber: '4990', txnDate: '2026-12-10', noPay: {} }), 400);
  assert.equal(c.Line.length, 1); assert.equal(c.Line[0].Amount, 400); assert.equal(c.Line[0].SalesItemLineDetail.Qty, 1);
  assert.equal(c.Line[0].SalesItemLineDetail.UnitPrice, 400); assert.doesNotMatch(JSON.stringify(c.Line), /Francisco|cost/);
  assert.deepEqual(c.CustomerRef, two.CustomerRef); assert.equal(c.PrivateNote, two.PrivateNote); assert.deepEqual(c.ShipAddr, two.ShipAddr);
  const back = { ...c, TotalAmt: 400 };
  assert.equal(copyMatches(two, back, { docNumber: '4990', txnDate: '2026-12-10', price: 400 }), '');
  assert.match(copyMatches(two, { ...back, TotalAmt: 300 }, { docNumber: '4990', txnDate: '2026-12-10', price: 400 }), /total/);
  assert.match(copyMatches(two, back, { docNumber: '4990', txnDate: '2026-12-10' }), /total/);   // no price → must match the placeholder
  assert.equal(CC.applyPrice(buildCopyPayload(two, { docNumber: '1', txnDate: 'x' }), 0).Line.length, 2);   // no price → plain copy
  assert.equal(completeWriteAllowed('POST', 'invoice?requestid=' + 'a'.repeat(40), c), true);
});
