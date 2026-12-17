import test from 'node:test';
import assert from 'node:assert/strict';
import {belongsElsewhere, borrowedRows, qbUnposted, payrollMarker, hasPayrollDay} from '../lib/payroll-bridge.js';

// 12/16/26 at 2600 Regent: R and CO are two tickets on one QuickBooks customer.
const line = d => ({DetailType: 'SalesItemLineDetail', Amount: 200, Description: `Date: ${d}\n\nPuma cost $133.33 × 1.5 = $200.00`});
const rPlaceholder = {Id: '15139', PrivateNote: 'R-12/16/26', CustomerRef: {value: '1778'}, Line: [line('12/16/26')]};
const coMarker = payrollMarker('2026-12-16', 205);

test('another ticket\'s invoice with the same date line is not this ticket\'s', () => {
  assert.equal(hasPayrollDay(rPlaceholder, coMarker), true);           // the old check alone matched it
  assert.equal(belongsElsewhere(rPlaceholder, {marker: coMarker, memo: 'CO-12/16/26'}, new Set(['15139'])), true);
  assert.equal(belongsElsewhere(rPlaceholder, {marker: coMarker, memo: 'CO-12/16/26'}), true);   // memo tag alone
  assert.equal(belongsElsewhere(rPlaceholder, {marker: payrollMarker('2026-12-16', 204), memo: 'R-12/16/26'}), false);
});

test('a legacy marker for this ticket always counts as this ticket\'s', () => {
  const inv = {...rPlaceholder, PrivateNote: 'R-12/16/26\n' + coMarker};
  assert.equal(belongsElsewhere(inv, {marker: coMarker, memo: 'CO-12/16/26'}, new Set(['15139'])), false);
});

test('a later row on another ticket that points at the same invoice is borrowed', () => {
  const rows = [{id: 50, job_id: 204, qb_id: '15139'}, {id: 51, job_id: 205, qb_id: '15139'}, {id: 52, job_id: 204, qb_id: '15142'}];
  assert.deepEqual(borrowedRows(rows).map(r => r.id), [51]);
});

test('the robot recheck lists the CO ticket until it has an invoice of its own', () => {
  const rows = [
    {id: 50, job_id: 204, qb_id: '15139', kind: 'placeholder', days: {'2026-12-16': 350}},
    {id: 51, job_id: 205, qb_id: '15139', kind: 'placeholder', days: {'2026-12-16': 350}},
    {id: 52, job_id: 204, qb_id: '15142', kind: 'real', covers_through: '2026-12-16'}];
  assert.deepEqual(qbUnposted('2026-12-16', [204, 205], rows), [205]);
  rows.push({id: 60, job_id: 205, qb_id: '15200', kind: 'placeholder', days: {'2026-12-16': 350}});
  assert.deepEqual(qbUnposted('2026-12-16', [204, 205], rows), []);
});

test('days before the recheck date are never listed', () => {
  assert.deepEqual(qbUnposted('2026-12-15', [205], []), []);
  assert.deepEqual(qbUnposted('2026-12-16', [205], []), [205]);
});
