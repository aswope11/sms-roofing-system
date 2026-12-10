import test from 'node:test';
import assert from 'node:assert/strict';
import { newBuildingPlan } from '../lib/whoswho.js';

const qb = [
  { Id: '1477', DisplayName: 'Four Corners Property Company', Active: true },
  { Id: '300', DisplayName: 'Standridge Companies', Active: true },
  { Id: '301', DisplayName: '1470 W Spring Valley Rd', Active: true, ParentRef: { value: '300' } },
  { Id: '1700', DisplayName: '1480 N. Custer Rd, Allen', Active: true, ParentRef: { value: '1477' } },
];
const plan = (address, tenant = '', company = 'Four Corners Property Company', city = 'Frisco') =>
  newBuildingPlan(qb, { company, address, city, tenant });

test('9090 1st Street: new building under Four Corners, no tenant', () => {
  const p = plan('9090 1st Street');
  assert.equal(p.ok, true);
  assert.equal(p.parent.Id, '1477');
  assert.equal(p.building, null);
  assert.equal(p.buildingName, '9090 1st Street, Frisco');
  assert.equal(p.tenantName, '');
});
test('new tenant at a building already under the company: tenant only', () => {
  const p = plan('1480 N. Custer Rd', 'New Shop', 'Four Corners Property Company', 'Allen');
  assert.equal(p.ok, true);
  assert.equal(p.building.Id, '1700');
  assert.equal(p.tenantName, '1480 N. Custer Rd - New Shop');
});
test('building under a different company stops', () => {
  const p = plan('1470 W Spring Valley Rd', 'Some Tenant', 'Four Corners Property Company', 'Richardson');
  assert.equal(p.ok, false);
  assert.match(p.why, /not under Four Corners/);
});
test('company not in QuickBooks stops', () => {
  assert.equal(plan('9090 1st Street', '', 'Nobody LLC').ok, false);
});
test('no street address stops', () => {
  assert.equal(plan('MDJ Genero Series LLC').ok, false);
});
test('an owner name in front of the street stops (fix the property first)', () => {
  const p = plan('MDJ Genero Series LLC - 9090 1st Street');
  assert.equal(p.ok, false);
  assert.match(p.why, /street number/);
});
