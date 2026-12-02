/* =============================================================================
   Roost — bedding store (035)

   Bedding handled like feed: bought into the store (by the case or the bag),
   counted now and then, and laid on the daily check. Nothing here is a stored
   level — v_bedding_stock works out what is in the store from the records,
   and v_bedding_use_costs what each bag laid cost its flock.

   This screen writes three things: a purchase, a count, and (owner) the
   farm's bedding settings — the price a bag before anything is bought, how
   many bags make a case, and whether the daily check asks about bedding.
   ========================================================================== */

import { db, isConfigured, $, today, banner, myRole, canEdit } from './db.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showOk = (m) => banner($('appOk'), $('appOkText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const state = { farm: null, stock: null, readOnly: true, isOwner: false, by: 'case', cycles: {} };

const num = (n, d = 0) =>
  Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const bagsText = (n) => { const v = Number(n); return `${num(v, v % 1 ? 1 : 0)} bag${v === 1 ? '' : 's'}`; };
const money = (n) => `$${num(n, 2)}`;
const shortDate = (iso) => iso
  ? new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  : '—';

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  const role = await myRole();
  state.readOnly = !canEdit(role);
  state.isOwner = role === 'owner';

  const { data: farms } = await db.from('farms').select('*').order('id').limit(1);
  if (!farms || !farms.length) { showError('No farm is linked to this account yet.'); return; }
  state.farm = farms[0];
  $('farmName').textContent = state.farm.name;

  const fid = state.farm.id;
  const [stock, buys, counts, uses, cycles] = await Promise.all([
    db.from('v_bedding_stock').select('*').eq('farm_id', fid).maybeSingle(),
    db.from('bedding_purchases').select('*').eq('farm_id', fid)
      .order('purchased_on', { ascending: false }).order('id', { ascending: false }).limit(15),
    db.from('bedding_counts').select('*').eq('farm_id', fid)
      .order('counted_on', { ascending: false }).order('id', { ascending: false }).limit(10),
    db.from('v_bedding_use_costs').select('*').eq('farm_id', fid)
      .order('used_on', { ascending: false }).order('id', { ascending: false }).limit(15),
    db.from('cycles').select('id, label').eq('farm_id', fid)
  ]);

  if (stock.error) {
    showError(stock.error.message.includes('does not exist')
      ? 'This screen needs migration 035. Run backend/migrations/035_bedding_store.sql in Supabase.'
      : `Could not load the bedding store: ${stock.error.message}`);
    return;
  }
  state.stock = stock.data;
  state.cycles = Object.fromEntries((cycles.data || []).map((c) => [c.id, c.label]));

  renderStore();
  $('buyPanel').hidden = state.readOnly;
  $('countPanel').hidden = state.readOnly;
  if (!state.readOnly) fillForms(buys.data || []);
  renderSettings();
  renderRecent(buys.data || [], counts.data || [], uses.data || []);
}

/* ---------- The store ---------------------------------------------------------- */
function renderStore() {
  const s = state.stock || {};
  const onHand = Number(s.on_hand ?? 0);
  $('onHand').textContent = bagsText(onHand);
  $('onHand').style.color = onHand < 0 ? 'var(--warn)' : '';
  $('onHandOf').textContent = s.counted_on ? `in the store · counted ${shortDate(s.counted_on)}` : 'in the store';
  $('bagPriceV').textContent = money(s.cost_per_bag ?? state.farm.bedding_bag_price);
  $('casePriceK').textContent = `A case of ${num(s.bags_per_case ?? 4)}`;
  $('casePriceV').textContent = money(s.cost_per_case ?? 0);
  $('used28').textContent = bagsText(s.used_28d ?? 0);

  const used = Number(s.used_28d ?? 0);
  let note = s.last_bought_on ? `Last bought ${shortDate(s.last_bought_on)}. ` : 'Nothing bought yet: the price a bag below is used until it is. ';
  if (onHand < 0) {
    note += `${bagsText(Math.abs(onHand))} more laid than bought or counted. A purchase may be missing, or count the store.`;
  } else if (used > 0) {
    const weeks = onHand / (used / 4);
    note += `At the last four weeks' rate of ${bagsText(used / 4)} a week, that lasts about ${num(weeks, weeks < 2 ? 1 : 0)} week${Math.round(weeks) === 1 ? '' : 's'}.`;
  }
  $('storeNote').textContent = note;
}

/* ---------- Buying ---------------------------------------------------------------- */
const perCase = () => Number(state.stock?.bags_per_case ?? state.farm.bedding_bags_per_case ?? 4);
const bagPrice = () => Number(state.stock?.cost_per_bag ?? state.farm.bedding_bag_price ?? 43.32);

function fillForms(buys) {
  $('bDate').value = today();
  $('cDate').value = today();
  setBy(state.by);
  const suppliers = [...new Set(buys.map((b) => b.supplier).filter(Boolean))];
  $('bSupplierList').replaceChildren(...suppliers.map((v) => {
    const o = document.createElement('option'); o.value = v; return o;
  }));
}

function setBy(v) {
  state.by = v;
  document.querySelectorAll('[data-segment="by"] button').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === v)));
  $('bQtyLabel').textContent = v === 'case' ? 'Cases' : 'Bags';
  $('bPriceLabel').textContent = v === 'case' ? `Price a case of ${perCase()}` : 'Price a bag';
  $('bPrice').value = (v === 'case' ? bagPrice() * perCase() : bagPrice()).toFixed(2);
  buyHint();
}
document.querySelectorAll('[data-segment="by"] button').forEach((b) =>
  b.addEventListener('click', () => setBy(b.getAttribute('data-value'))));
['bQty', 'bPrice'].forEach((id) => $(id).addEventListener('input', buyHint));

function bought() {
  const qty = Number($('bQty').value), price = Number($('bPrice').value);
  const bags = state.by === 'case' ? qty * perCase() : qty;
  const perBag = state.by === 'case' ? price / perCase() : price;
  return { qty, bags, perBag, total: bags * perBag };
}

function buyHint() {
  const b = bought();
  $('bHint').textContent = b.qty > 0 && b.perBag >= 0
    ? `${bagsText(b.bags)} at ${money(b.perBag)} a bag — ${money(b.total)} in all.`
    : (state.by === 'case' ? `A case is ${perCase()} bags.` : '');
}

$('buyBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const b = bought();
  if (!(b.qty > 0) || !Number.isInteger(b.qty)) { showError(`Enter how many ${state.by === 'case' ? 'cases' : 'bags'} — a whole number.`); return; }
  if ($('bPrice').value === '' || !(b.perBag >= 0)) { showError('Enter the price. Use 0 if it was free.'); return; }

  const btn = $('buyBtn');
  btn.disabled = true; btn.textContent = 'Logging…';
  const { error } = await db.from('bedding_purchases').insert({
    farm_id: state.farm.id,
    purchased_on: $('bDate').value || today(),
    bags: b.bags,
    cost_per_bag: Math.round(b.perBag * 100) / 100,
    supplier: $('bSupplier').value.trim() || null
  });
  btn.disabled = false; btn.textContent = 'Log purchase';
  if (error) { showError(error.message); return; }

  $('bQty').value = '';
  showOk(`${bagsText(b.bags)} of bedding logged — ${money(b.total)}.`);
  await boot();
});

/* ---------- Counting ------------------------------------------------------------- */
$('countBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const raw = $('cBags').value.trim();
  const n = Number(raw);
  if (raw === '' || !(n >= 0) || (n * 2) % 1) { showError('Enter the bags in the store, in whole or half bags.'); return; }

  const btn = $('countBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('bedding_counts')
    .upsert({ farm_id: state.farm.id, counted_on: $('cDate').value || today(), bags: n },
      { onConflict: 'farm_id,counted_on' });
  btn.disabled = false; btn.textContent = 'Save count';
  if (error) { showError(error.message); return; }

  $('cBags').value = '';
  showOk(`Count saved: ${bagsText(n)}.`);
  await boot();
});

/* ---------- Settings ------------------------------------------------------------- */
function renderSettings() {
  $('settingsPanel').hidden = !state.isOwner;
  if (!state.isOwner) return;
  $('sPrice').value = Number(state.farm.bedding_bag_price ?? 43.32).toFixed(2);
  $('sCase').value = state.farm.bedding_bags_per_case ?? 4;
  $('sTrack').checked = state.farm.track_bedding !== false;
  settingsHint();
}
['sPrice', 'sCase'].forEach((id) => $(id).addEventListener('input', settingsHint));
function settingsHint() {
  const p = Number($('sPrice').value), c = Number($('sCase').value);
  $('sHint').textContent = p >= 0 && c > 0 ? `A case of ${c} at that price is ${money(p * c)}.` : '';
}

$('sSaveBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const p = Number($('sPrice').value), c = Number($('sCase').value);
  if ($('sPrice').value === '' || !(p >= 0)) { showError('Enter the price a bag.'); return; }
  if (!Number.isInteger(c) || c < 1 || c > 100) { showError('Bags in a case: a whole number, 1 to 100.'); return; }
  const { error } = await db.from('farms')
    .update({ bedding_bag_price: p, bedding_bags_per_case: c }).eq('id', state.farm.id);
  if (error) { showError(error.message); return; }
  showOk(`Saved: ${money(p)} a bag, ${c} to a case (${money(p * c)}).`);
  await boot();
});

$('sTrack').addEventListener('change', async () => {
  showError(null); showOk(null);
  const on = $('sTrack').checked;
  const { error } = await db.from('farms').update({ track_bedding: on }).eq('id', state.farm.id);
  if (error) { $('sTrack').checked = !on; showError(error.message); return; }
  state.farm.track_bedding = on;
  showOk(on ? 'The daily check now asks about bedding laid.' : 'The daily check no longer asks about bedding.');
});

/* ---------- Recent --------------------------------------------------------------- */
function renderRecent(buys, counts, uses) {
  const items = [
    ...buys.map((r) => ({ kind: 'buy', date: r.purchased_on, row: r })),
    ...counts.map((r) => ({ kind: 'count', date: r.counted_on, row: r })),
    ...uses.map((r) => ({ kind: 'use', date: r.used_on, row: r }))
  ].sort((a, b) => b.date.localeCompare(a.date) || String(b.row.created_at).localeCompare(String(a.row.created_at)))
   .slice(0, 20);

  $('recentSection').hidden = !items.length;
  const wrap = $('recentList');
  wrap.textContent = '';
  items.forEach(({ kind, date, row }) => {
    const el = document.createElement('div');
    el.className = state.readOnly ? 'age-row' : 'age-row age-row--removable';
    const what = kind === 'buy'
      ? `Bought · ${money(row.cost_per_bag)} a bag${row.supplier ? ` · ${row.supplier}` : ''}`
      : kind === 'count' ? 'Counted'
      : `${row.kind === 'new' ? 'Fresh bed' : 'Top-up'} · ${state.cycles[row.cycle_id] || 'a flock'} · ${money(row.cost)}`;
    const val = kind === 'buy' ? `+${num(row.bags, row.bags % 1 ? 1 : 0)}`
      : kind === 'count' ? `= ${num(row.bags, row.bags % 1 ? 1 : 0)}` : `−${num(row.bags, row.bags % 1 ? 1 : 0)}`;
    el.innerHTML =
      `<span class="age-row__label">${shortDate(date)}</span>
       <span style="font-size:.8125rem;color:var(--ink-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
       <span class="age-row__val tnum" style="color:${kind === 'buy' ? 'var(--accent)' : 'inherit'}">${val}</span>`;
    el.children[1].textContent = what;   // supplier and labels are typed text
    if (!state.readOnly) {
      const table = { buy: 'bedding_purchases', count: 'bedding_counts', use: 'bedding_uses' }[kind];
      el.appendChild(removeButton(table, row.id, { buy: 'purchase', count: 'count', use: 'entry' }[kind]));
    }
    wrap.appendChild(el);
  });
}

/* Two taps: the first arms it, the second deletes. */
function removeButton(table, id, noun) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip-btn chip-btn--danger';
  btn.setAttribute('data-press', '');
  btn.textContent = 'Remove';
  let armed = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      btn.textContent = `Remove ${noun}?`;
      armed = setTimeout(() => { armed = null; btn.textContent = 'Remove'; }, 4000);
      return;
    }
    clearTimeout(armed);
    btn.disabled = true;
    showError(null); showOk(null);
    const { error } = await db.from(table).delete().eq('id', id);
    if (error) { showError(`Could not remove that ${noun}: ${error.message}`); btn.disabled = false; armed = null; btn.textContent = 'Remove'; return; }
    await boot();
  });
  return btn;
}

boot();
