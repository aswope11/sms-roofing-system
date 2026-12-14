// INVOICING (12/14/26, his order): just a place to store finished tickets after he hits Complete on the Schedule page.
// One button per ticket: Done. Pressing it takes the ticket off Invoicing; it stays filed on the customer page.
// No mail, no QuickBooks, nothing else on this page.
import { esc, $app, call, crumbs, setTab, fail, toast } from './ui.js';
import { ticketName, shortDate } from './money.js';

// TENANT ON THE FRONT OF EVERY TICKET (10/1/26): tenant first, then the customer.
const who = j => [j.tenant || j.tenant_name, j.customer_name].filter(Boolean).join(' · ');
export async function invoicingPage() {
  setTab('invoicing'); crumbs([['Invoicing']]);
  const d = await call('/w/invoicing');
  const rows = d.tickets.map(t => `<div class="prow" style="border-left-color:var(--ok)">
      <a class="pmain" href="#/job/${t.id}"><div class="pt">${esc(ticketName(t))}</div>
        <div class="ps">${esc(who(t))}${t.last_work_date ? ' · ' + shortDate(t.last_work_date) : ''}</div></a>
      <div class="lanebtns"><button class="lb send sent" data-job="${t.id}">Done</button></div>
    </div>`).join('');
  $app().innerHTML = `<div class="oldgrid oldinv"><h1>Invoicing <span class="lanen big">${d.tickets.length}</span></h1>${rows || '<div class="card empty">Nothing here.</div>'}</div>`;

  // MOVE TICKETS UP AND DOWN (10/4/26, his ask): drag a ticket; the order is saved on the server so every computer sees it.
  let invOrder = {}; try { invOrder = await call('/w/inv-order'); } catch (e) {}
  const box = $app().querySelector('.oldinv');
  const rowJob = el => { const a = el.querySelector('a[href^="#/job/"]'); const m = a && a.getAttribute('href').match(/#\/job\/(\d+)/); return m ? m[1] : null; };
  const list = () => [...box.querySelectorAll('.prow')];
  const key = 'invOrder:Invoicing';
  const saved = (invOrder && invOrder[key]) || [];
  const at = el => { const i = saved.indexOf(rowJob(el)); return i < 0 ? 1e9 : i; };
  if (saved.length) list().sort((a, b) => at(a) - at(b)).forEach(el => box.appendChild(el));
  let dragging = null;
  list().forEach(el => {
    el.draggable = true; el.style.cursor = 'grab';
    el.addEventListener('dragstart', e => { dragging = el; el.style.opacity = '.5'; e.dataTransfer.effectAllowed = 'move'; });
    el.addEventListener('dragend', () => { el.style.opacity = ''; dragging = null; call('/w/inv-order', { method: 'PUT', body: { section: key, order: list().map(rowJob) } }).then(() => toast('Order saved')).catch(fail); });
    el.addEventListener('dragover', e => { if (!dragging || dragging === el) return; e.preventDefault(); const r = el.getBoundingClientRect(); box.insertBefore(dragging, (e.clientY - r.top) > r.height / 2 ? el.nextSibling : el); });
  });

  $app().querySelectorAll('.sent').forEach(b => b.onclick = async () => {
    const job = Number(b.dataset.job); b.disabled = true;
    try {
      await call(`/w/bill-sent/${job}`, { method: 'POST', body: {} });
      const back = await call('/w/invoicing');
      if (back.tickets.some(t => t.id === job)) throw new Error('That did not stick. The ticket is still on Invoicing.');
      toast('Done. Moved to the customer page.');
      invoicingPage();
    } catch (e) { b.disabled = false; fail(e); }
  });
}
