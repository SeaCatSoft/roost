/* =============================================================================
   Roost — feed store

   Nothing here is a stored stock level. v_feed_stock takes the last count of
   each ration, adds deliveries since, and subtracts bags ticked as opened on
   the daily check since (026_feed_stock.sql) — so the figure cannot drift
   from the records behind it. This screen writes only the two things no
   other screen knows about: a delivery arriving, and a count of the store.

   "Still needed" comes from the open cycle's own feed plan, the same
   v_cycle_feed_by_phase the feed screen measures against, so the two screens
   can never disagree about how many bags a ration needs.

   From 031 each pen has its own store. The screen shows one pen's store at a
   time, with every pen's bags at a glance above it, and a third thing to
   write: feed moved from one pen's store to another's. Before 031 the farm
   has a single store and the screen behaves exactly as it always did
   (state.perPen is false).
   ========================================================================== */

import {
  db, isConfigured, $, today, banner, myRole, canEdit, loadPens, selectedPenId, selectPen
} from './db.js';
import { loadFeedAlerts, renderFeedAlerts } from './feedalerts.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showOk = (m) => banner($('appOk'), $('appOkText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const PHASES = ['Starter', 'Grower', 'Finisher'];

const state = {
  farm: null, cycle: null, assumptions: null, readOnly: false, isOwner: false,
  stock: [], plan: [], openedThisCycle: {}, alerts: [],
  // 031: one store per pen. pens = the stores that can be opened; pen = the
  // one on screen; penId survives a reload of the data without a page reload.
  perPen: false, pens: [], pen: null, penId: selectedPenId(),
  // 032: the farm's feed brands (null before 032), and the cycle's own row,
  // for which brand it was planned on.
  brands: null, cycleRow: null
};

const BRAND_FIELDS = [
  { key: 'bag_size_kg',       label: 'Bag size', unit: 'kg', step: 1 },
  { key: 'starter_bag_cost',  label: 'Starter',  unit: '$',  step: 0.01 },
  { key: 'grower_bag_cost',   label: 'Grower',   unit: '$',  step: 0.01 },
  { key: 'finisher_bag_cost', label: 'Finisher', unit: '$',  step: 0.01 }
];
const brandCost = (b, phase) => Number(b[`${phase.toLowerCase()}_bag_cost`]);

const num = (n, d = 0) =>
  Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const money = (n) => `$${num(n, 2)}`;
const shortDate = (iso) => iso
  ? new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  : '—';
const bagsWord = (n) => `${num(n)} bag${Math.abs(n) === 1 ? '' : 's'}`;

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  const role = await myRole();
  state.readOnly = !canEdit(role);
  state.isOwner = role === 'owner';

  // '*' rather than a column list: feed_alert_days (027) and
  // feed_alert_email (028) may not exist yet, and each part of the screen
  // that needs one simply stays hidden until it does.
  const { data: farms } = await db.from('farms').select('*').order('id').limit(1);
  if (!farms || !farms.length) { showError('No farm is linked to this account yet.'); return; }
  state.farm = farms[0];
  $('farmName').textContent = state.farm.name;

  const [stock, pens, alerts] = await Promise.all([
    db.from('v_feed_stock').select('*').eq('farm_id', state.farm.id),
    loadPens(),
    loadFeedAlerts(state.farm.id)
  ]);

  if (stock.error) {
    showError(stock.error.message.includes('does not exist')
      ? 'This screen needs migration 026. Run backend/migrations/026_feed_stock.sql in Supabase.'
      : `Could not load the feed store: ${stock.error.message}`);
    $('list').textContent = '';
    return;
  }
  state.stock = stock.data || [];
  state.alerts = alerts;

  // Per-pen stores exist once 031 has run: the view then says which pen
  // each row is. Until then there is one store and no pen to pick.
  state.perPen = state.stock.length > 0 && 'house_id' in state.stock[0];
  state.pens = state.perPen ? storePens(pens || []) : [];
  state.pen = state.pens.find((p) => p.house_id === state.penId) || state.pens[0] || null;
  if (state.pen) { state.penId = state.pen.house_id; selectPen(state.penId); }

  // No open cycle is a normal state between flocks: the store still has
  // feed in it, there is just nothing planned to use it against.
  if (state.pen) {
    state.cycle = state.pen.cycle_id ? { id: state.pen.cycle_id, label: state.pen.cycle_label } : null;
  } else {
    const { data: cycles } = await db.from('cycles')
      .select('id, label').is('closed_at', null)
      .order('placed_on', { ascending: false }).limit(1);
    state.cycle = cycles && cycles.length ? cycles[0] : null;
  }

  // Everything below is this pen's own: its deliveries, its counts, and
  // the moves in and out of it.
  const mine = (q) => (state.pen ? q.eq('house_id', state.pen.house_id) : q);
  const cycleId = state.cycle?.id ?? -1;
  const [plan, opened, assumptions, purchases, counts, transfers, brands, cycleRow] = await Promise.all([
    db.from('v_cycle_feed_by_phase').select('phase, bags').eq('cycle_id', cycleId),
    db.from('feed_bag_openings').select('phase').eq('cycle_id', cycleId),
    db.from('cycle_assumptions')
      .select('bag_size_kg, starter_bag_cost, grower_bag_cost, finisher_bag_cost')
      .eq('cycle_id', cycleId).maybeSingle(),
    // '*': brand_id (032) may not exist yet.
    mine(db.from('feed_purchases')
      .select('*')
      .eq('farm_id', state.farm.id))
      .order('purchased_on', { ascending: false }).order('id', { ascending: false }).limit(15),
    mine(db.from('feed_stock_counts')
      .select('*')
      .eq('farm_id', state.farm.id))
      .order('counted_on', { ascending: false }).order('id', { ascending: false }).limit(15),
    state.pen
      ? db.from('feed_transfers')
          .select('id, phase, from_house_id, to_house_id, bags, moved_on, notes, created_at')
          .or(`from_house_id.eq.${state.pen.house_id},to_house_id.eq.${state.pen.house_id}`)
          .order('moved_on', { ascending: false }).order('id', { ascending: false }).limit(15)
      : Promise.resolve({ data: [] }),
    db.from('feed_brands').select('*').eq('farm_id', state.farm.id).order('id'),
    db.from('cycles').select('*').eq('id', cycleId).maybeSingle()
  ]);
  state.brands = brands.error ? null : (brands.data || []);
  state.cycleRow = cycleRow.data || null;

  renderFeedAlerts($('feedAlerts'), alerts, { linkToStore: false });
  renderAlertSetting();
  state.plan = plan.data || [];
  state.assumptions = assumptions.data || null;
  state.openedThisCycle = {};
  (opened.data || []).forEach((b) => {
    state.openedThisCycle[b.phase] = (state.openedThisCycle[b.phase] || 0) + 1;
  });

  renderWhere();
  renderStoreHead();
  renderList();

  $('deliveryPanel').hidden = state.readOnly;
  $('countPanel').hidden = state.readOnly;
  $('transferPanel').hidden = state.readOnly || state.pens.length < 2;
  if (!state.readOnly) fillForms(purchases.data || []);
  renderBrands();
  renderRecent(purchases.data || [], counts.data || [], transfers.data || []);
}

/* ---------- Pens ---------------------------------------------------------- */
/* The stores that can be opened: every active pen, plus any retired pen that
   still has bags in it — otherwise that feed could never be moved out. */
function storePens(pens) {
  const out = pens.map((p) => ({ ...p }));
  const seen = new Set(out.map((p) => p.house_id));
  state.stock.forEach((s) => {
    if (seen.has(s.house_id) || s.pen_active || Number(s.on_hand) <= 0) return;
    seen.add(s.house_id);
    out.push({ house_id: s.house_id, name: s.pen_name, retired: true });
  });
  return out;
}

/* This pen's row for a ration. Before 031 there is one row per ration. */
function stockRow(phase, houseId = state.pen?.house_id) {
  return state.stock.find((s) => s.phase === phase && (!state.perPen || s.house_id === houseId)) || {};
}

const penName = (houseId) =>
  state.pens.find((p) => p.house_id === houseId)?.name
  ?? state.stock.find((s) => s.house_id === houseId)?.pen_name
  ?? 'another pen';

async function openStore(houseId) {
  state.penId = houseId;
  selectPen(houseId);
  showError(null); showOk(null);
  await boot();
}

/* Every pen's bags, side by side. Only worth showing with a choice to make. */
function renderWhere() {
  const panel = $('wherePanel');
  panel.hidden = state.pens.length < 2;
  if (panel.hidden) return;

  const wrap = $('whereRows');
  wrap.textContent = '';
  wrap.insertAdjacentHTML('beforeend',
    `<div class="store-row store-row--head"><span>Pen</span>${
      PHASES.map((p) => `<span>${p}</span>`).join('')}</div>`);

  state.pens.forEach((p) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'store-row' + (p.house_id === state.pen.house_id ? ' is-current' : '');
    row.setAttribute('aria-pressed', String(p.house_id === state.pen.house_id));

    const name = document.createElement('span');
    name.textContent = p.name;   // typed by the owner: text, never markup
    const sub = document.createElement('span');
    sub.className = 'store-row__sub';
    sub.textContent = p.retired ? 'Retired' : (p.cycle_label || 'Empty');
    name.appendChild(sub);
    row.appendChild(name);

    PHASES.forEach((phase) => {
      const n = Number(stockRow(phase, p.house_id).on_hand ?? 0);
      const cell = document.createElement('span');
      cell.className = 'tnum';
      cell.textContent = num(n);
      if (n < 0) cell.style.color = 'var(--warn)';
      else if (n === 0) cell.style.color = 'var(--ink-3)';
      row.appendChild(cell);
    });

    row.addEventListener('click', () => openStore(p.house_id));
    wrap.appendChild(row);
  });
}

function renderStoreHead() {
  const many = state.pens.length > 1;
  $('storeHead').hidden = !many;
  const name = many ? state.pen.name : null;
  $('deliveryTitle').textContent = many ? `Log a delivery to ${name}` : 'Log a delivery';
  $('countTitle').textContent = many ? `Count ${name}'s store` : 'Count the store';
  $('recentTitle').textContent = many ? `Recent in ${name}'s store` : 'Recent deliveries and counts';
  if (!many) return;

  $('storeTitle').textContent = `${name}'s store`;
  const p = state.pen;
  $('storeMeta').textContent = [
    p.retired ? 'Retired pen' : (p.cycle_label ? `Feeding ${p.cycle_label}` : 'No flock in this pen'),
    p.buyer_supplies_feed ? `feed supplied by ${p.buyer_name}` : null
  ].filter(Boolean).join(' · ');
}

/* ---------- The three rations --------------------------------------------- */
function stillNeeded(phase) {
  if (!state.cycle) return null;
  const planned = state.plan.find((p) => p.phase === phase);
  if (!planned) return null;
  return Math.max(0, Number(planned.bags) - (state.openedThisCycle[phase] || 0));
}

function renderList() {
  const wrap = $('list');
  wrap.textContent = '';

  PHASES.forEach((phase) => {
    const r = stockRow(phase);
    const onHand = Number(r.on_hand ?? 0);
    const need = stillNeeded(phase);
    const toBuy = need === null ? null : Math.max(0, need - Math.max(0, onHand));

    // Days left only means something for a ration in use and counted —
    // v_feed_alerts (027) decides that, so this never second-guesses it.
    const a = state.alerts.find((x) => x.phase === phase
      && (!state.perPen || x.house_id === state.pen?.house_id));
    const showDays = a && (a.level === 'ok' || a.level === 'low' || a.level === 'out');
    const daysLeft = showDays ? Number(a.days_left) : null;
    const urgent = a && (a.level === 'low' || a.level === 'out');

    const meta = [
      r.counted_on ? `counted ${shortDate(r.counted_on)}` : 'never counted',
      a && a.bags_per_day ? `using ${num(a.bags_per_day, 1)} a day` : null,
      r.last_bought_on ? `last delivery ${shortDate(r.last_bought_on)}` : null,
      Number(r.moved_in_since) ? `${num(r.moved_in_since)} moved in` : null,
      Number(r.moved_out_since) ? `${num(r.moved_out_since)} moved out` : null
    ].filter(Boolean).join(' · ');

    const card = document.createElement('article');
    card.className = 'batch';
    card.innerHTML =
      `<div class="batch__head">
         <div>
           <div class="batch__name">${phase}</div>
           <div class="batch__meta">${meta}</div>
         </div>
       </div>
       <div class="batch__grid">
         <div><span class="metric__k">On hand</span><span class="batch__v tnum" style="color:${
           onHand < 0 ? 'var(--warn)' : 'inherit'}">${num(onHand)}</span></div>
         <div><span class="metric__k">Still needed</span><span class="batch__v tnum">${
           need === null ? '—' : num(need)}</span></div>
         <div><span class="metric__k">To buy</span><span class="batch__v tnum" style="color:${
           toBuy ? 'var(--warn)' : toBuy === 0 ? 'var(--accent)' : 'inherit'}">${
           toBuy === null ? '—' : num(toBuy)}</span></div>
         <div><span class="metric__k">Days left</span><span class="batch__v tnum" style="color:${
           urgent ? 'var(--warn)' : 'inherit'}">${
           daysLeft === null ? '—' : num(daysLeft, daysLeft < 3 ? 1 : 0)}</span></div>
       </div>`;

    // Negative is never a real number of bags. It means bags were opened
    // that no count or delivery accounts for — almost always because the
    // store has not been counted since logging began.
    let note = '';
    if (onHand < 0) {
      note = r.counted_on
        ? `${bagsWord(Math.abs(onHand))} more opened than counted or delivered since ${
            shortDate(r.counted_on)}. A delivery may be missing — or count the store again.`
        : 'Bags have been opened with no count or delivery behind them. Count the store below to set the starting point.';
    } else if (toBuy) {
      note = `Order ${bagsWord(toBuy)} of ${phase.toLowerCase()} to finish ${state.cycle.label}.`;
    }
    if (note) {
      card.insertAdjacentHTML('beforeend',
        `<p class="caption" style="margin-top:.6rem;color:var(--warn)">${note}</p>`);
    }

    wrap.appendChild(card);
  });

  if (!state.cycle) {
    wrap.insertAdjacentHTML('beforeend',
      `<p class="caption" style="margin-top:.75rem">${state.pens.length > 1
        ? 'No flock in this pen, so there is no plan to say what is still needed.'
        : 'No open cycle, so there is no plan to say what is still needed.'}</p>`);
  }
}

/* ---------- Warning window ------------------------------------------------- */
/* Owner-set (farms_write, 009). Everyone else is told what it is, so a member
   seeing "low" knows what low means here. Hidden entirely before 027. */
function renderAlertSetting() {
  const days = state.farm.feed_alert_days;
  $('alertPanel').hidden = days == null;
  if (days == null) return;

  $('alertEdit').hidden = !state.isOwner;
  $('alertBtn').hidden = !state.isOwner;
  $('alertDays').value = days;
  if (!state.isOwner) {
    $('alertExplain').textContent =
      `A ration is flagged low when the bags left, at the last week's average use, ` +
      `will not last ${days} day${days === 1 ? '' : 's'}. The farm owner sets this.`;
  }

  const email = state.farm.feed_alert_email;
  $('emailRow').hidden = !state.isOwner || email == null;
  if (email != null) $('alertEmail').checked = email;
  renderLastEmail();
}

async function renderLastEmail() {
  const el = $('lastEmail');
  el.textContent = '';
  if (!state.isOwner || state.farm.feed_alert_email == null) return;
  const { data } = await db.from('feed_alert_emails')
    .select('sent_on, phase, level').eq('farm_id', state.farm.id)
    .order('created_at', { ascending: false }).limit(1);
  el.textContent = data && data.length
    ? `Last emailed ${shortDate(data[0].sent_on)}: ${data[0].phase.toLowerCase()} ${data[0].level}.`
    : 'No alert emailed yet.';
}

$('alertEmail').addEventListener('change', async () => {
  showError(null); showOk(null);
  const on = $('alertEmail').checked;
  const { error } = await db.from('farms').update({ feed_alert_email: on }).eq('id', state.farm.id);
  if (error) { $('alertEmail').checked = !on; showError(error.message); return; }
  state.farm.feed_alert_email = on;
  showOk(on ? 'Owners will be emailed when feed runs low.' : 'Low-feed emails are off. The alerts still show in the app.');
});

$('alertBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const n = Number($('alertDays').value);
  if (!Number.isInteger(n) || n < 1 || n > 60) { showError('Enter a whole number of days, 1 to 60.'); return; }

  const btn = $('alertBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('farms').update({ feed_alert_days: n }).eq('id', state.farm.id);
  btn.disabled = false; btn.textContent = 'Save';
  if (error) { showError(error.message); return; }

  showOk(`You'll be warned when any ration has less than ${n} day${n === 1 ? '' : 's'} left.`);
  await boot();
});

/* ---------- Forms --------------------------------------------------------- */
function plannedCost(phase) {
  const a = state.assumptions;
  if (!a) return null;
  return { Starter: a.starter_bag_cost, Grower: a.grower_bag_cost, Finisher: a.finisher_bag_cost }[phase];
}

/* Prefill from the last delivery of that ration — feed is usually bought the
   same way each time — falling back to the planner's own figures. */
function prefillDelivery() {
  const phase = $('dPhase').value;

  // A brand on the list prices the bag from its list. Change the list when
  // the mill changes its prices; change the box for a one-off.
  const brand = chosenBrand();
  if (brand) {
    $('dSize').value = Number(brand.bag_size_kg);
    $('dCost').value = brandCost(brand, phase).toFixed(2);
    return;
  }

  // This pen's last delivery of the ration; failing that, the most recent
  // one anywhere on the farm — the supplier's price is the same in any pen.
  const last = stockRow(phase).last_bought_on
    ? stockRow(phase)
    : state.stock.filter((s) => s.phase === phase && s.last_bought_on)
        .sort((a, b) => b.last_bought_on.localeCompare(a.last_bought_on))[0];
  const size = last?.last_bag_size_kg ?? state.assumptions?.bag_size_kg ?? 30;
  const cost = last?.last_cost_per_bag ?? plannedCost(phase);
  $('dSize').value = Number(size);
  $('dCost').value = cost != null ? Number(cost).toFixed(2) : '';
}

const chosenBrand = () =>
  (state.brands || []).find((b) => String(b.id) === $('dBrand').value) || null;

/* The brand picker: active brands, then "Other". It opens on the brand the
   flock in this pen is planned on, else the brand last delivered here. */
function fillBrands(purchases) {
  const active = (state.brands || []).filter((b) => b.active);
  $('dBrandField').hidden = !active.length;
  if (!active.length) return;

  const keep = $('dBrand').value;
  const opts = active.map((b) => {
    const o = document.createElement('option');
    o.value = b.id;
    o.textContent = `${b.name} (${Number(b.bag_size_kg)} kg)`;
    return o;
  });
  const other = document.createElement('option');
  other.value = '';
  other.textContent = 'Other brand';
  $('dBrand').replaceChildren(...opts, other);

  const planned = state.cycleRow?.feed_mode === 'plan' ? state.cycleRow.feed_brand_id : null;
  const lastHere = purchases.find((p) => p.brand_id)?.brand_id;
  const pick = [keep, planned, lastHere, active[0].id]
    .map((v) => (v == null ? '' : String(v)))
    .find((v) => v && active.some((b) => String(b.id) === v));
  $('dBrand').value = pick ?? '';
  brandHint();
}

function brandHint() {
  const b = chosenBrand();
  const c = state.cycleRow;
  let hint = '';
  if (c && c.feed_mode === 'as_purchased') {
    hint = `${state.cycle.label} is costed as bought, so this delivery's price is what its feed costs.`;
  } else if (b && c && c.feed_brand_id && c.feed_brand_id !== b.id) {
    const planned = (state.brands || []).find((x) => x.id === c.feed_brand_id);
    hint = planned
      ? `${state.cycle.label} is planned on ${planned.name}. This delivery still counts at its own price.`
      : '';
  } else if (!b) {
    hint = 'Enter the bag size and price as charged. Add the brand to the list below to keep its prices.';
  }
  $('dBrandHint').textContent = hint;
}
$('dBrand').addEventListener('change', () => { brandHint(); prefillDelivery(); });

function fillForms(purchases) {
  $('dDate').value = today();
  $('cDate').value = today();
  fillBrands(purchases);
  prefillDelivery();
  fillTransferForm();

  const suppliers = [...new Set(purchases.map((p) => p.supplier).filter(Boolean))];
  $('supplierList').innerHTML = suppliers.map((s) => `<option value="${s.replace(/"/g, '&quot;')}">`).join('');
}
$('dPhase').addEventListener('change', prefillDelivery);

$('deliveryBtn').addEventListener('click', async () => {
  showError(null); showOk(null);

  const phase = $('dPhase').value;
  const bags = Number($('dBags').value);
  const size = Number($('dSize').value);
  const cost = Number($('dCost').value);
  const date = $('dDate').value || today();

  if (!Number.isInteger(bags) || bags <= 0) { showError('Enter how many bags arrived — a whole number.'); return; }
  if (!(size > 0)) { showError('Enter the bag size in kg.'); return; }
  if ($('dCost').value === '' || cost < 0) { showError('Enter the price per bag. Use 0 if it was free.'); return; }

  const btn = $('deliveryBtn');
  btn.disabled = true; btn.textContent = 'Logging…';

  const { error } = await db.from('feed_purchases').insert({
    farm_id: state.farm.id,
    ...(state.pen ? { house_id: state.pen.house_id } : {}),
    cycle_id: state.cycle?.id ?? null,
    phase,
    purchased_on: date,
    bags,
    bag_size_kg: size,
    cost_per_bag: cost,
    supplier: $('dSupplier').value.trim() || null,
    ...(state.brands && state.brands.length ? { brand_id: chosenBrand()?.id ?? null } : {})
  });

  btn.disabled = false; btn.textContent = 'Log delivery';
  if (error) { showError(error.message); return; }

  $('dBags').value = '';
  showOk(`${bagsWord(bags)} of ${chosenBrand() ? `${chosenBrand().name} ` : ''}${phase.toLowerCase()} logged${
    state.pens.length > 1 ? ` to ${state.pen.name}` : ''} — ${money(bags * cost)}.`);
  await boot();
});

$('countBtn').addEventListener('click', async () => {
  showError(null); showOk(null);

  const date = $('cDate').value || today();
  const rows = [];
  for (const phase of PHASES) {
    const raw = $(`c${phase}`).value.trim();
    if (raw === '') continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) { showError(`${phase}: enter a whole number of bags, 0 or more.`); return; }
    rows.push({
      farm_id: state.farm.id, phase, counted_on: date, bags: n,
      ...(state.pen ? { house_id: state.pen.house_id } : {})
    });
  }
  if (!rows.length) { showError('Enter a count for at least one ration.'); return; }

  const btn = $('countBtn');
  btn.disabled = true; btn.textContent = 'Saving…';

  const { error } = await db.from('feed_stock_counts')
    .upsert(rows, { onConflict: state.perPen ? 'house_id,phase,counted_on' : 'farm_id,phase,counted_on' });

  btn.disabled = false; btn.textContent = 'Save count';
  if (error) { showError(error.message); return; }

  PHASES.forEach((p) => { $(`c${p}`).value = ''; });
  showOk(`Count saved for ${rows.map((r) => r.phase.toLowerCase()).join(', ')}.`);
  await boot();
});

/* ---------- Moving feed between pens --------------------------------------- */
function fillTransferForm() {
  if (state.pens.length < 2) return;
  const opts = (skipRetired) => state.pens
    .filter((p) => !(skipRetired && p.retired))
    .map((p) => {
      const o = document.createElement('option');
      o.value = p.house_id;
      o.textContent = p.name;
      return o;
    });

  // From the store on screen, to the first other pen — the usual move. A
  // retired pen can be emptied but not filled.
  const keepPhase = $('tPhase').value;
  $('tFrom').replaceChildren(...opts(false));
  $('tTo').replaceChildren(...opts(true));
  $('tFrom').value = state.pen.house_id;
  const other = state.pens.find((p) => p.house_id !== state.pen.house_id && !p.retired);
  if (other) $('tTo').value = other.house_id;
  $('tPhase').value = keepPhase;
  $('tDate').value = today();
  transferHint();
}

function transferHint() {
  const from = Number($('tFrom').value);
  const phase = $('tPhase').value;
  const n = Number(stockRow(phase, from).on_hand ?? 0);
  $('tHint').textContent = n > 0
    ? `${penName(from)} has ${bagsWord(n)} of ${phase.toLowerCase()} on record.`
    : `${penName(from)} has no ${phase.toLowerCase()} on record.`;
}
['tFrom', 'tPhase'].forEach((id) => $(id).addEventListener('change', transferHint));

$('transferBtn').addEventListener('click', async () => {
  showError(null); showOk(null);

  const phase = $('tPhase').value;
  const name = phase.toLowerCase();
  const bags = Number($('tBags').value);
  const from = Number($('tFrom').value);
  const to = Number($('tTo').value);
  const date = $('tDate').value || today();

  if (!Number.isInteger(bags) || bags <= 0) { showError('Enter how many bags are being moved — a whole number.'); return; }
  if (from === to) { showError('Choose two different pens to move feed between.'); return; }
  if (date > today()) { showError('A move cannot be dated in the future.'); return; }

  // A count is the store at the END of its day, so a move dated on or before
  // a pen's last count is already inside that count and would change
  // nothing. Better to say so than to save a move that silently does not show.
  for (const id of [from, to]) {
    const counted = stockRow(phase, id).counted_on;
    if (counted && date <= counted) {
      showError(`${penName(id)}'s ${name} was counted on ${shortDate(counted)}, and a count covers the whole of its day, ` +
        `so a move dated ${date === counted ? 'that day' : 'before it'} would change nothing. ` +
        `Date the move after the count, or count ${penName(id)} again once the bags have been moved.`);
      return;
    }
  }

  const have = Math.max(0, Number(stockRow(phase, from).on_hand ?? 0));
  if (bags > have) {
    showError(`${penName(from)} has only ${bagsWord(have)} of ${name} on record. ` +
      'If there are more than that, count its store first.');
    return;
  }

  const btn = $('transferBtn');
  btn.disabled = true; btn.textContent = 'Moving…';

  const { error } = await db.from('feed_transfers').insert({
    farm_id: state.farm.id, phase, bags, moved_on: date,
    from_house_id: from, to_house_id: to,
    notes: $('tNotes').value.trim() || null
  });

  btn.disabled = false; btn.textContent = 'Move feed';
  if (error) { showError(error.message); return; }

  $('tBags').value = '';
  $('tNotes').value = '';
  showOk(`${bagsWord(bags)} of ${name} moved from ${penName(from)} to ${penName(to)}.`);
  await boot();
});

/* ---------- Feed brands ----------------------------------------------------- */
/* Everyone sees the list; only an owner changes it (032 policies). A brand
   that has been used is retired rather than deleted, so the cycles and
   deliveries that name it keep their name. */
function brandInputs(grid, values) {
  grid.textContent = '';
  const inputs = {};
  BRAND_FIELDS.forEach((f) => {
    const row = document.createElement('label');
    row.className = 'setting';
    row.innerHTML =
      `<span class="setting__label">${f.label}</span>
       <span class="setting__input">${f.unit === '$' ? '<span class="setting__unit">$</span>' : ''}
         <input type="number" inputmode="decimal" min="0" step="${f.step}">
         ${f.unit === 'kg' ? '<span class="setting__unit">kg</span>' : ''}</span>`;
    const input = row.querySelector('input');
    if (values) input.value = f.unit === '$' ? Number(values[f.key]).toFixed(2) : Number(values[f.key]);
    input.disabled = !state.isOwner;
    inputs[f.key] = input;
    grid.appendChild(row);
  });
  return inputs;
}

function readBrand(inputs) {
  const out = {};
  for (const f of BRAND_FIELDS) {
    const v = Number(inputs[f.key].value);
    if (inputs[f.key].value === '' || !Number.isFinite(v) || v < 0 || (f.unit === 'kg' && v <= 0)) {
      showError(`${f.label}: enter ${f.unit === 'kg' ? 'the bag size in kg' : 'a price per bag, 0 or more'}.`);
      return null;
    }
    out[f.key] = v;
  }
  return out;
}

function renderBrands() {
  const panel = $('brandsPanel');
  panel.hidden = !state.brands || (!state.brands.length && !state.isOwner);
  if (panel.hidden) return;

  const wrap = $('brandsList');
  wrap.textContent = '';
  if (!state.brands.length) {
    wrap.innerHTML = '<p class="caption">No brands yet. Add the feeds you buy, and each delivery and cycle can name one.</p>';
  }

  state.brands.forEach((b) => {
    const box = document.createElement('div');
    box.style.cssText = 'padding:.9rem 0;border-top:1px solid color-mix(in srgb, var(--ink) 10%, transparent)';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:.6rem;margin-bottom:.6rem';
    const name = document.createElement('strong');
    name.textContent = b.name;
    name.style.flex = '1';
    head.appendChild(name);
    if (!b.active) {
      const tag = document.createElement('span');
      tag.className = 'pen-badge';
      tag.textContent = 'Retired';
      head.appendChild(tag);
    }
    box.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'setting-grid';
    const inputs = brandInputs(grid, b);
    box.appendChild(grid);

    if (state.isOwner) {
      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:.5rem;margin-top:.75rem;flex-wrap:wrap';

      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'chip-btn';
      save.setAttribute('data-press', '');
      save.textContent = 'Save prices';
      save.addEventListener('click', async () => {
        showError(null); showOk(null);
        const values = readBrand(inputs);
        if (!values) return;
        save.disabled = true;
        const { error } = await db.from('feed_brands').update(values).eq('id', b.id);
        save.disabled = false;
        if (error) { showError(error.message); return; }
        showOk(`${b.name} saved. Open cycles planned on it now use these figures.`);
        await boot();
      });

      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'chip-btn';
      toggle.setAttribute('data-press', '');
      toggle.textContent = b.active ? 'Retire' : 'Bring back';
      toggle.addEventListener('click', async () => {
        showError(null); showOk(null);
        const { error } = await db.from('feed_brands').update({ active: !b.active }).eq('id', b.id);
        if (error) { showError(error.message); return; }
        showOk(b.active
          ? `${b.name} retired. It is no longer offered, and past records still name it.`
          : `${b.name} is back on the list.`);
        await boot();
      });

      actions.append(save, toggle);
      box.appendChild(actions);
    }
    wrap.appendChild(box);
  });

  $('brandAdd').hidden = !state.isOwner;
  if (state.isOwner && !$('bNewGrid').children.length) {
    state.newBrand = brandInputs($('bNewGrid'), null);
  }
}

$('bAddBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const name = $('bName').value.trim();
  if (!name) { showError('Give the brand a name.'); return; }
  if ((state.brands || []).some((b) => b.name.trim().toLowerCase() === name.toLowerCase())) {
    showError(`${name} is already on the list.`);
    return;
  }
  const values = readBrand(state.newBrand);
  if (!values) return;

  const btn = $('bAddBtn');
  btn.disabled = true;
  const { error } = await db.from('feed_brands').insert({ farm_id: state.farm.id, name, ...values });
  btn.disabled = false;
  if (error) { showError(error.message); return; }

  $('bName').value = '';
  Object.values(state.newBrand).forEach((i) => { i.value = ''; });
  showOk(`${name} added.`);
  await boot();
});

/* ---------- Recent -------------------------------------------------------- */
function renderRecent(purchases, counts, transfers) {
  const items = [
    ...purchases.map((p) => ({ kind: 'delivery', date: p.purchased_on, row: p })),
    // A new pen's store is opened at zero by the database (031), with nobody
    // as the counter. That is bookkeeping, not something a person did.
    ...counts.filter((c) => !('house_id' in c) || c.counted_by !== null || Number(c.bags) !== 0)
      .map((c) => ({ kind: 'count', date: c.counted_on, row: c })),
    ...transfers.map((t) => ({ kind: 'move', date: t.moved_on, row: t }))
  ].sort((a, b) => (b.date.localeCompare(a.date)) || (b.row.created_at || '').localeCompare(a.row.created_at || ''))
   .slice(0, 15);

  $('recentSection').hidden = !items.length;
  const wrap = $('recentList');
  wrap.textContent = '';

  items.forEach(({ kind, date, row }) => {
    const el = document.createElement('div');
    el.className = state.readOnly ? 'age-row' : 'age-row age-row--removable';

    const movedOut = kind === 'move' && row.from_house_id === state.pen.house_id;
    const brand = kind === 'delivery' && row.brand_id
      ? (state.brands || []).find((b) => b.id === row.brand_id)?.name : null;
    const from = [brand, row.supplier && row.supplier !== brand ? row.supplier : null].filter(Boolean).join(' · ');
    const what = kind === 'delivery'
      ? `${row.phase} delivered · ${money(row.cost_per_bag)}/bag${from ? ` · ${from}` : ''}`
      : kind === 'count'
        ? `${row.phase} counted`
        : `${row.phase} moved ${movedOut ? `to ${penName(row.to_house_id)}` : `from ${penName(row.from_house_id)}`}${
            row.notes ? ` · ${row.notes}` : ''}`;
    const val = kind === 'count' ? `= ${num(row.bags)}`
      : movedOut ? `−${num(row.bags)}` : `+${num(row.bags)}`;
    const gain = kind === 'delivery' || (kind === 'move' && !movedOut);

    el.innerHTML =
      `<span class="age-row__label">${shortDate(date)}</span>
       <span style="font-size:.8125rem;color:var(--ink-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
       <span class="age-row__val tnum" style="color:${gain ? 'var(--accent)' : 'inherit'}">${val}</span>`;
    // Supplier, note and pen name are free text someone typed — set as text,
    // never as markup.
    el.children[1].textContent = what;

    if (!state.readOnly) {
      const table = { delivery: 'feed_purchases', count: 'feed_stock_counts', move: 'feed_transfers' }[kind];
      el.appendChild(removeButton(table, row.id, kind));
    }
    wrap.appendChild(el);
  });
}

/* Two taps, the same as removing a weighing: the first arms it, the second
   deletes. Disarms itself if left alone. */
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
    btn.textContent = 'Removing…';
    showError(null); showOk(null);

    const { error } = await db.from(table).delete().eq('id', id);
    if (error) {
      showError(`Could not remove that ${noun}: ${error.message}`);
      armed = null;
      btn.disabled = false;
      btn.textContent = 'Remove';
      return;
    }
    await boot();
  });
  return btn;
}

boot();
