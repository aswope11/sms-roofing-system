// INVOICING (12/14/26, his order): just the finished tickets, after he hits Complete on the Schedule page.
// Ready to bill → three little grids (Ready to bill [was Needs both] / Sent-Check Email [was Needs the scope] / Complete [was Needs pictures]) → Tabled. No mail, no QuickBooks on this page.
// DONE (12/14/26, his ask): one little Done button on every ticket. Pressing it moves the ticket off Invoicing to the customer page. Nothing else changed.
import { esc, $app, call, doAndProve, crumbs, setTab, fail, ask, toast } from './ui.js';
import { money, ticketName, invoicingLane, isBill, shortDate, round2 } from './money.js';


// TENANT ON THE FRONT OF EVERY TICKET (10/1/26): tenant first, then the customer.
const who = j => [j.tenant || j.tenant_name, j.customer_name].filter(Boolean).join(' · ');
export async function invoicingPage() {
  setTab('invoicing'); crumbs([['Invoicing']]);
  const d = await call('/w/invoicing');
  const live = d.tickets.filter(t => !t.tabled_at);
  const tabled = d.tickets.filter(t => t.tabled_at);
  // NO OLD READY-TO-BILL SECTION (10/4/26): a worked ticket not drawn anywhere else goes in the bottom columns by its scope/pictures checks
  // 10/4/26: only FINISHED tickets come here. A UC still being worked stays on the Schedule (the contract rule lives in lib/money.js).
  // 12/17/26 his ask: a ticket with the Sent pill sits in the Sent column (the old Needs the scope column).
  // 12/22/26 his ask: a ticket with the Complete pill sits in the Complete column (the old Needs pictures column).
  const laneOf = t => { if (t.complete_pill_at) return 'pics'; if (t.sent_pill_at) return 'scope'; const l = invoicingLane(t, t.invoices); if (l !== 'checks') return l; return !t.scope_ok ? 'both' : 'pics'; };
  const by = k => live.filter(t => laneOf(t) === k);
  // the tab count and every list agree: each ticket counted once, tabled included, nothing counted that isn't drawn
  const onPage = new Set([...live.map(t => t.id), ...tabled.map(t => t.id)]).size;
  const billsOf = t => t.invoices.filter(isBill);
  const amt = t => round2(billsOf(t).reduce((a, i) => a + Number(i.amount), 0));
  const open = id => `href="#/job/${id}"`;

  const invRow = (t, color) => `<div class="prow" style="border-left-color:${color}">
      <a class="pmain" ${open(t.id)}>
        <div class="pt">${esc(ticketName(t))}</div>
        <div class="ps">${esc(who(t))}${t.last_work_date ? ' · ' + shortDate(t.last_work_date) : ''}${amt(t) ? ` · <b class="greentxt">${money(amt(t))}</b>` : ''}${t.cost ? ` · cost so far ${money(t.cost)}` : ''}</div>
        ${billsOf(t).map(i => `<div class="ps">${i.kind === 'draw' ? 'Draw' : 'Invoice'} ${esc(i.number) || 'no number'} · ${money(i.amount)} · ${i.sent_at ? 'sent ' + shortDate(i.sent_at) : '<span class="ambertxt">not sent</span>'}</div>`).join('')}
      </a>
      <div class="lanebtns">
        ${billsOf(t).filter(i => !i.sent_at).map(i => `<button class="lb send sent" data-id="${i.id}" data-job="${t.id}">Mark ${esc(i.number) || 'it'} sent</button>`).join('')}
        <button class="lb tbl" data-job="${t.id}">Table it</button>
        <button class="lb sentpill ${t.sent_pill_at ? 'on' : ''}" data-job="${t.id}" data-v="${t.sent_pill_at ? 0 : 1}">Sent-Check Email</button>
        <button class="lb completepill ${t.complete_pill_at ? 'on' : ''}" data-job="${t.id}" data-v="${t.complete_pill_at ? 0 : 1}">Complete</button>
      </div>
    </div>`;
  const mini = t => `<div class="minirow">
      <a ${open(t.id)}><div class="mt">${esc(ticketName(t))}</div><div class="ms">${esc(who(t))}${t.last_work_date ? ' · ' + shortDate(t.last_work_date) : ''}</div></a>
      <div class="lanebtns">
        <button class="lb chk ${t.scope_ok ? 'on' : ''}" data-job="${t.id}" data-which="scope" data-v="${t.scope_ok ? 0 : 1}">Scope</button>
        <button class="lb chk ${t.pics_ok ? 'on' : ''}" data-job="${t.id}" data-which="pics" data-v="${t.pics_ok ? 0 : 1}">Pictures</button>
        <button class="lb sentpill ${t.sent_pill_at ? 'on' : ''}" data-job="${t.id}" data-v="${t.sent_pill_at ? 0 : 1}">Sent-Check Email</button>
        <button class="lb completepill ${t.complete_pill_at ? 'on' : ''}" data-job="${t.id}" data-v="${t.complete_pill_at ? 0 : 1}">Complete</button>
      </div></div>`;
  const grp = (color, title, n, body, sub = '') => n ? `<div class="billgrp" style="--lane:${color}"><div class="bgh"><b>${title}</b> <span class="lanen">${n}</span>${sub ? `<span class="spacer"></span><small>${sub}</small>` : ''}</div>${body}</div>` : '';

  let html = '';
  // READY TO BILL (10/4/26): invoice written, scope AND pictures checked — all that's left is emailing the customer
  // 10/4/26: no 'Real invoice owed' section. The app writes the invoice itself (work complete / both boxes ticked); if one ever didn't land, it shows here.
  const readyList = [...by('send'), ...by('write')];
  html += grp('var(--ok)', 'Ready to bill', readyList.length, readyList.map(t => invRow(t, 'var(--bad)')).join(''));
  // THREE LITTLE GRIDS
  // 12/17/26 his ask: Needs both is named Ready to bill, Needs the scope is named Sent. Saved drag orders keep the old keys.
  // 12/22/26 his ask: Sent column/pill reads Sent-Check Email; Needs pictures (Ashley) column is named Complete.
  const WAIT = [{ k: 'both', l: 'Ready to bill', w: 'scope AND pictures', c: '#ffd24d', key: 'Needs both' }, { k: 'scope', l: 'Sent-Check Email', w: '', c: 'var(--brand)', key: 'Needs the scope' }, { k: 'pics', l: 'Complete', w: '', c: 'var(--mute)', key: 'Needs pictures' }];
  if (WAIT.some(L => by(L.k).length)) html += `<div class="lanegrid">${WAIT.map(L => `<div class="lanecol" data-key="${L.key || L.l}" style="--lane:${L.c}">
      <div class="lch"><span class="lanen">${by(L.k).length}</span><b>${L.l}</b><small>${L.w}</small></div>
      <div class="lcb">${by(L.k).map(mini).join('') || '<div class="lcempty">clear</div>'}</div></div>`).join('')}</div>`;
  // TABLED
  html += grp('var(--line)', 'Tabled — not billing yet', tabled.length, tabled.map(t => `<div class="prow" style="border-left-color:var(--line)">
      <a class="pmain" ${open(t.id)}><div class="pt">${esc(ticketName(t))}</div><div class="ps">${esc(who(t))} · tabled ${shortDate(t.tabled_at)} — "${esc(t.tabled_why)}"</div></a>
      <div class="lanebtns"><button class="lb back" data-job="${t.id}">Bring it back</button><button class="lb done" data-job="${t.id}">Done</button></div></div>`).join(''));

  $app().innerHTML = `<div class="oldgrid oldinv"><h1>Invoicing <span class="lanen big">${onPage}</span></h1>${html || '<div class="card empty">Nothing waiting to be billed.</div>'}</div>`;

  // MOVE TICKETS UP AND DOWN (10/4/26, his ask): drag any ticket inside its own section; the order is saved on the server so every computer sees it.
  let invOrder = {}; try { invOrder = await call('/w/inv-order'); } catch (e) {}
  const rowJob = el => { const a = el.matches('a[href^="#/job/"]') ? el : el.querySelector('a[href^="#/job/"]'); const m = a && a.getAttribute('href').match(/#\/job\/(\d+)/); return m ? m[1] : null; };
  const boxName = box => box.closest('.lanecol')?.dataset.key || (box.closest('.billgrp')?.querySelector('.bgh b') || box.closest('.lanecol')?.querySelector('.lch b'))?.textContent || '';
  [...$app().querySelectorAll('.billgrp'), ...$app().querySelectorAll('.lanecol .lcb')].forEach(box => {
    const rows = () => [...box.children].filter(el => (el.classList.contains('prow') || el.classList.contains('minirow')) && rowJob(el));
    const key = 'invOrder:' + boxName(box);
    const saved = (invOrder && invOrder[key]) || [];
    const at = el => { const i = saved.indexOf(rowJob(el)); return i < 0 ? 1e9 : i; };
    if (saved.length) rows().sort((a, b) => at(a) - at(b)).forEach(el => box.appendChild(el));
    let dragging = null;
    rows().forEach(el => {
      el.draggable = true; el.style.cursor = 'grab';
      el.addEventListener('dragstart', e => { dragging = el; el.style.opacity = '.5'; e.dataTransfer.effectAllowed = 'move'; });
      el.addEventListener('dragend', () => { el.style.opacity = ''; dragging = null; call('/w/inv-order', { method: 'PUT', body: { section: key, order: rows().map(rowJob) } }).then(() => toast('Order saved')).catch(fail); });
      el.addEventListener('dragover', e => { if (!dragging || dragging === el || dragging.parentNode !== box) return; e.preventDefault(); const r = el.getBoundingClientRect(); box.insertBefore(dragging, (e.clientY - r.top) > r.height / 2 ? el.nextSibling : el); });
    });
  });
  const again = () => invoicingPage();
  const run = async fn => { try { await fn(); again(); } catch (e) { fail(e); } };
  const prove = (path, method, body, check, msg) => doAndProve(path, { method, body }, '/w/invoicing', check, msg);
  $app().querySelectorAll('.chk').forEach(c => c.onclick = () => {
    const id = Number(c.dataset.job), which = c.dataset.which, value = c.dataset.v === '1';
    run(() => doAndProve(`/w/job/${id}/check`, { method: 'PUT', body: { which, value } }, `/w/job/${id}`, bk => bk.job[which === 'scope' ? 'scope_ok' : 'pics_ok'] === value));
  });
  $app().querySelectorAll('.sent').forEach(b => b.onclick = () => {
    if (!confirm('Mark it sent? This moves it off Invoicing.')) return;
    const id = Number(b.dataset.id), job = Number(b.dataset.job); b.disabled = true;
    run(() => doAndProve(`/w/invoices/${id}/sent`, { method: 'POST', body: { value: true, plain: true } }, `/w/job/${job}`, bk => !!bk.invoices.find(i => i.id === id).sent_at, 'Marked sent'));
  });
  $app().querySelectorAll('.tbl').forEach(b => b.onclick = () => {
    const why = ask('Why are you tabling it?'); if (why === null) return;   // no reason yet is fine
    const job = Number(b.dataset.job);
    run(() => prove(`/w/job/${job}/table`, 'POST', { why }, bk => bk.tickets.some(t => t.id === job && t.tabled_at), 'Tabled — read back and it matches'));
  });
  $app().querySelectorAll('.done').forEach(b => b.onclick = () => {
    const job = Number(b.dataset.job); b.disabled = true;
    run(() => prove(`/w/bill-sent/${job}`, 'POST', {}, bk => !bk.tickets.some(t => t.id === job), 'Done. Moved to the customer page.'));
  });
  // 12/17/26 his ask: the Done button is now Sent. Clicking it moves the ticket into the Sent column; clicking again moves it back.
  $app().querySelectorAll('.sentpill').forEach(b => b.onclick = () => {
    const job = Number(b.dataset.job), value = b.dataset.v === '1'; b.disabled = true;
    run(() => prove('/w/sent-pill', 'POST', { ids: [job], value }, bk => bk.tickets.some(t => t.id === job && !!t.sent_pill_at === value), value ? 'Moved to Sent-Check Email' : 'Moved back'));
  });
  // 12/22/26 his ask: Complete pill. Clicking it moves the ticket into the Complete column; clicking again moves it back.
  $app().querySelectorAll('.completepill').forEach(b => b.onclick = () => {
    const job = Number(b.dataset.job), value = b.dataset.v === '1'; b.disabled = true;
    run(() => prove('/w/complete-pill', 'POST', { ids: [job], value }, bk => bk.tickets.some(t => t.id === job && !!t.complete_pill_at === value), value ? 'Moved to Complete' : 'Moved back'));
  });
  $app().querySelectorAll('.back').forEach(b => b.onclick = () => {
    const job = Number(b.dataset.job);
    run(() => prove(`/w/job/${job}/untable`, 'POST', {}, bk => bk.tickets.some(t => t.id === job && !t.tabled_at), 'Back on Invoicing — read back and it matches'));
  });
}
