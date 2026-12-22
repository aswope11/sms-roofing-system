// 12/22/26 his ask: TB = tenant build out. Only a name on the board; billed and logged to QuickBooks exactly like a UC.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as M from '../lib/money.js';
import * as R from '../lib/rules.js';

test('TB is a ticket type and is work', () => {
  assert.ok(R.TAGS.includes('TB'));
  assert.equal(M.isWork('TB'), true);
  assert.deepEqual(R.missingOnJob({ property_id: 1, tag: 'TB', title: 'a' }), R.missingOnJob({ property_id: 1, tag: 'UC', title: 'a' }));
});

test('TB bills exactly like a UC', () => {
  assert.equal(M.isUnitCost('TB'), true);
  assert.equal(M.isUnitCost('UC'), true);
  assert.equal(M.isUnitCost('R'), false);
  assert.equal(M.canPlaceholder('TB'), M.canPlaceholder('UC'));
  assert.equal(M.billsWhileOpen('TB'), M.billsWhileOpen('UC'));
  assert.equal(M.materialMarkup('TB'), M.materialMarkup('UC'));
  assert.equal(M.billMaterial(100, 'TB'), M.billMaterial(100, 'UC'));
  for (const done_at of [null, '2026-12-20']) {
    const tb = { id: 1, tag: 'TB', done_at }, uc = { ...tb, tag: 'UC' };
    assert.equal(M.inInvoicing(tb, []), M.inInvoicing(uc, []));
    assert.deepEqual(M.whereIs(tb, []), M.whereIs(uc, []));
    assert.equal(M.contractFor(tb, [], []), M.contractFor(uc, [], []));
  }
});

test('the server takes TB down the UC path (Complete layout, supply bills, award)', () => {
  const work = readFileSync(new URL('../netlify/functions/work.mts', import.meta.url), 'utf8');
  assert.ok(work.includes('const isUC = M.isUnitCost(job.tag);'));
  assert.ok(work.includes('"UC", "TB", "W"]'));
  assert.ok(!/job\.tag === "UC"|tag === "UC"/.test(work), 'no UC-only check left in work.mts');
  const mig = readFileSync(new URL('../netlify/database/migrations/049_tenant-buildout-tag/migration.sql', import.meta.url), 'utf8');
  assert.match(mig, /'UC','TB'/);
});

test('Invoicing (12/22/26): Sent pill reads Sent-Check Email, Complete pill added, Needs pictures column named Complete', () => {
  const inv = readFileSync(new URL('../public/invoicing.js', import.meta.url), 'utf8');
  assert.ok(inv.includes('>Sent-Check Email</button>'));
  assert.ok(inv.includes('>Complete</button>'));
  assert.ok(inv.includes("{ k: 'pics', l: 'Complete', w: '', c: 'var(--mute)', key: 'Needs pictures' }"));   // saved drag order key kept
  assert.ok(!inv.includes(">Sent</button>"));
  const work = readFileSync(new URL('../netlify/functions/work.mts', import.meta.url), 'utf8');
  assert.ok(work.includes('kind === "complete-pill"'));
  const mig = readFileSync(new URL('../netlify/database/migrations/050_complete-pill/migration.sql', import.meta.url), 'utf8');
  assert.match(mig, /complete_pill_at DATE/);
});
