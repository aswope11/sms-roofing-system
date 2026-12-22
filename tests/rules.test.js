import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as R from '../lib/rules.js';

test('same address written two ways = same property', () => {
  assert.equal(R.addressKey('2409 Eastlake Hill Dr.'), R.addressKey('2409 eastlake  hill DRIVE'));
  assert.notEqual(R.addressKey('2409 Eastlake Hill Dr'), R.addressKey('2411 Eastlake Hill Dr'));
});
test('tags are exactly BID R WT TC CO UC TB JC W', () => {
  assert.deepEqual(R.TAGS, ['BID', 'R', 'WT', 'TC', 'CO', 'UC', 'TB', 'JC', 'W']);
});
test('files over 4 MB are cut into pieces', () => {
  assert.equal(R.chunkCount(0), 1);
  assert.equal(R.chunkCount(4 * 1024 * 1024), 1);
  assert.equal(R.chunkCount(4 * 1024 * 1024 + 1), 2);
  assert.equal(R.chunkCount(60 * 1024 * 1024), 15);
});
test('nothing saves with a missing required field', () => {
  assert.deepEqual(R.missingOnCustomer({ name: ' ' }), ['Customer name']);
  assert.deepEqual(R.missingOnProperty({ customer_id: 1, address: '' }), ['Address']);
  assert.deepEqual(R.missingOnJob({ property_id: 1, tag: 'X', title: 'a' }), ['Tag (BID, R, WT, TC, CO, UC, TB, JC or W)']);
  assert.deepEqual(R.missingOnJob({ property_id: 1, tag: 'JC', title: 'Roof' }), []);
});
test('browser copy of the rules matches the server copy', () => {
  assert.equal(readFileSync('public/rules.js', 'utf8'), readFileSync('lib/rules.js', 'utf8'));
});
test('the app starts empty: no import, no seed data', () => {
  const sql = readFileSync('netlify/database/migrations/001_job-file/migration.sql', 'utf8');
  assert.ok(!/INSERT/i.test(sql));
});
test('nothing in the job file can be deleted from the API', () => {
  const api = readFileSync('netlify/functions/api.mts', 'utf8');
  assert.ok(!/DELETE\s+FROM/i.test(api));
});
test('a city, state, zip or suite typed into the address is still the same roof (12/1/26 audit)', () => {
  const k = R.addressKey('1480 N. Custer Rd');
  assert.equal(R.addressKey('1480 N. Custer Rd, Ste 110'), k);
  assert.equal(R.addressKey('1480 N Custer Road Suite 100, Allen, TX 75013'), k);
  assert.equal(R.addressKey('4860 E. I - 30'), R.addressKey('4860 E I-30, Fate, TX 75189'));
  assert.equal(R.addressKey('1901 Farm to Market Road 546, McKinney, TX 75069'), R.addressKey('1901 FM 546'));
  assert.notEqual(R.addressKey('1201 E Levee St, Dallas, TX'), R.addressKey('1205 E Levee St'));
  assert.equal(R.cityKey('Dallas, TX 75230'), 'dallas');
  assert.equal(R.cityKey('', '3041 N Belt Line, Irving'), 'irving');
});
test('findProperty hands back the roof on file, never one in another city', () => {
  const props = [{ id: 43, customer_id: 7, address: '1480 N. Custer Rd', city: 'Allen' }, { id: 30, customer_id: 7, address: '2155 Marsh Lane', city: '' }];
  assert.equal(R.findProperty(props, '1480 N Custer Rd Ste 110', 'Allen, TX').id, 43);
  assert.equal(R.findProperty(props, '1480 N Custer Rd', 'Plano'), null);
  assert.equal(R.findProperty(props, '2155 Marsh Ln, Ste 106', 'Carrollton').id, 30);
  assert.equal(R.findProperty(props, '2155 Marsh Ln', '', 8), null);
});
