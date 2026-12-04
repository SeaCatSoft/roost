/* =============================================================================
   Roost — expenses

   The real cost of a cycle, set against what the planner assumed. Planned
   figures come from v_cycle_costs via v_cycle_cost_compare (029), so they
   always match the dashboard's profit estimate. Actual feed comes from feed
   deliveries (feed_purchases); everything else is logged here into
   cost_lines. Feed cannot be logged here — it would be counted twice.

   Bedding gets more than a cost: whether it was a fresh bed or a top-up, and
   how much went down, because "when did we last re-bed?" is a question
   about the birds, not just the money.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, banner, myRole, canEdit,
  loadPens, currentPen, mountPenSwitcher
} from './db.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showOk = (m) => banner($('appOk'), $('appOkText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const LABELS = {
  chicks: 'Chicks', feed: 'Feed', bedding: 'Bedding', heating: 'Heating', medication: 'Medication',
  utilities: 'Utilities', labour: 'Labour', processing: 'Processing', misc: 'Other'
};

const ORDER = ['chicks', 'feed', 'bedding', 'heating', 'medication', 'utilities', 'labour', 'processing', 'misc'];
/* The palette has eight category colours and a ninth is never made up, so
   heating (036) wears utilities' colour. Where the rows are named — planned
   against actual — that is enough; in the stacked weekly chart the two are
   folded into one "Utilities & heating" segment. */
const colour = (cat) => `var(--cat-${cat === 'heating' ? 'utilities' : cat})`;
const NS = 'http://www.w3.org/2000/svg';

const state = {
  farm: null, cycle: null, readOnly: false, isOwner: false,
  category: 'bedding', kind: 'new', lines: [], feed: [], amountTouched: false
};

const money = (n, d = 2) =>
  `$${Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const num = (n, d = 0) =>
  Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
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

  // The most recent cycle, open or not — between flocks, the last one's
  // costs are still the ones worth looking at. New expenses attach only to
  // an open cycle.
  // With several pens (030), the costs shown are the selected pen's flock.
  const pens = await loadPens();
  const pen = currentPen(pens);
  let cycleQuery = db.from('cycles').select('id, label, house_id, placed_on, closed_at');
  cycleQuery = pen ? cycleQuery.eq('id', pen.cycle_id)
                   : cycleQuery.order('placed_on', { ascending: false }).limit(1);
  const { data: cycles } = await cycleQuery;
  state.cycle = cycles && cycles.length ? cycles[0] : null;
  if (pen) mountPenSwitcher(pens, pen.house_id);
  $('cycleLabel').textContent = state.cycle
    ? `${state.cycle.label}${state.cycle.closed_at ? ' (closed)' : ''}`
    : 'No cycle yet';

  const cycleId = state.cycle?.id ?? -1;
  const [compare, lines, feed, uses] = await Promise.all([
    db.from('v_cycle_cost_compare').select('*').eq('cycle_id', cycleId).order('sort_order'),
    db.from('cost_lines')
      .select('id, category, amount, incurred_on, quantity, unit, bedding_kind, notes, created_at')
      .eq('cycle_id', cycleId)
      .order('incurred_on', { ascending: false }).order('id', { ascending: false }),
    db.from('feed_purchases').select('purchased_on, bags, cost_per_bag').eq('cycle_id', cycleId),
    // 035: bedding laid from the store, with what each lot cost.
    db.from('v_bedding_use_costs').select('*').eq('cycle_id', cycleId).order('used_on', { ascending: false })
  ]);

  if (compare.error && compare.error.message.includes('does not exist')) {
    showError('This screen needs migration 029. Run backend/migrations/029_expenses_weekly_report.sql in Supabase.');
    $('compare').textContent = '';
    return;
  }

  state.lines = lines.data || [];
  state.feed = feed.data || [];
  state.store = !uses.error;              // 035 is in: bedding comes from the store
  state.uses = uses.error ? [] : (uses.data || []);
  applyBeddingStore();
  applyHeating();
  state.compare = compare.data || [];
  renderBedding();
  renderCompare(state.compare);
  renderWeeks();
  renderRecent();
  renderReportSetting();
  renderMoves(pens || []);   // not awaited: a note, never a reason to hold the screen

  $('formPanel').hidden = state.readOnly || !state.cycle || !!state.cycle.closed_at;
  if (!$('formPanel').hidden && !$('eDate').value) $('eDate').value = today();
  fillBeddingCost();
}

/* ---------- Feed moved between pens ---------------------------------------- */
/* A transfer (031) is not spending: nobody paid anything the day the bags
   were carried across. But the bags were paid for by the pen they left, so
   the Feed figure of both flocks is off by their value until someone reads
   it with that in mind. This panel is that reminder: every move in or out of
   this flock's pen while the flock was in it, valued at what the giving pen
   last paid for that ration. Hidden when there is nothing to note, and
   before 031. */
async function renderMoves(pens) {
  const panel = $('movesPanel');
  panel.hidden = true;
  const c = state.cycle;
  if (!c || !c.house_id) return;

  let q = db.from('feed_transfers')
    .select('id, phase, from_house_id, to_house_id, bags, moved_on, notes')
    .or(`from_house_id.eq.${c.house_id},to_house_id.eq.${c.house_id}`)
    .gte('moved_on', c.placed_on);
  if (c.closed_at) q = q.lte('moved_on', c.closed_at.slice(0, 10));
  const [moves, prices, houses] = await Promise.all([
    q.order('moved_on', { ascending: false }).order('id', { ascending: false }),
    db.from('feed_purchases').select('house_id, phase, purchased_on, cost_per_bag')
      .eq('farm_id', state.farm.id).order('purchased_on', { ascending: false }),
    db.from('houses').select('id, name').eq('farm_id', state.farm.id)
  ]);
  if (moves.error || !moves.data || !moves.data.length) return;

  const names = Object.fromEntries((houses.data || []).map((h) => [h.id, h.name]));
  pens.forEach((p) => { names[p.house_id] = p.name; });
  const bought = prices.data || [];

  // What a bag of that ration cost the pen it left: its last delivery on or
  // before the move, else its first after, else the farm's latest price.
  const priceOf = (m) => {
    const same = bought.filter((p) => p.phase === m.phase);
    const theirs = same.filter((p) => p.house_id === m.from_house_id);
    const hit = theirs.find((p) => p.purchased_on <= m.moved_on) || theirs[theirs.length - 1] || same[0];
    return hit ? Number(hit.cost_per_bag) : null;
  };

  const wrap = $('movesList');
  wrap.textContent = '';
  let valueIn = 0, valueOut = 0, bagsIn = 0, bagsOut = 0, unpriced = 0;

  moves.data.forEach((m) => {
    const out = m.from_house_id === c.house_id;
    const price = priceOf(m);
    const value = price === null ? null : price * m.bags;
    if (out) { bagsOut += m.bags; valueOut += value ?? 0; } else { bagsIn += m.bags; valueIn += value ?? 0; }
    if (value === null) unpriced += 1;

    const row = document.createElement('div');
    row.className = 'age-row';
    row.innerHTML =
      `<span class="age-row__label">${shortDate(m.moved_on)}</span>
       <span style="font-size:.8125rem;color:var(--ink-2);min-width:0"></span>
       <span class="age-row__val tnum">${value === null ? '—' : `${out ? '−' : '+'}${money(value, 0)}`}</span>`;
    // Pen names and notes are typed by people — text, never markup.
    row.children[1].textContent =
      `${num(m.bags)} ${m.phase.toLowerCase()} ${out ? 'to' : 'from'} ` +
      `${names[out ? m.to_house_id : m.from_house_id] ?? 'another pen'}` +
      `${price === null ? '' : ` · ${money(price)}/bag`}${m.notes ? ` · ${m.notes}` : ''}`;
    wrap.appendChild(row);
  });

  const net = valueIn - valueOut;
  const bits = [];
  const worth = (v) => (v > 0 ? `, worth about ${money(v, 0)}` : '');
  if (bagsIn) bits.push(`${num(bagsIn)} bag${bagsIn === 1 ? '' : 's'} in${worth(valueIn)}`);
  if (bagsOut) bits.push(`${num(bagsOut)} bag${bagsOut === 1 ? '' : 's'} out${worth(valueOut)}`);
  $('movesSummary').textContent = `${bits.join('; ')}.`;
  const nothingPriced = unpriced === moves.data.length;
  $('movesNote').textContent =
    'Moving feed is not spending, so none of this is in the figures above: a bag\'s cost stays with the pen that bought it. ' +
    (nothingPriced ? ''
      : Math.abs(net) < 0.5 ? 'In and out balance, so the Feed figure is about right.'
      : net > 0 ? `This flock has had about ${money(net, 0)} more feed than its Feed figure shows.`
                : `This flock's Feed figure includes about ${money(-net, 0)} of feed that went to other pens.`) +
    (unpriced ? ' Moves shown with a dash have no delivery price on record to value them at.' : '');
  panel.hidden = false;
}

/* ---------- Bedding ------------------------------------------------------- */
/* Once there is a bedding store (035), bedding is laid on the daily check
   and bought in the store, so it is no longer typed in here: the Bedding
   choice leaves the expense form, which opens on Medication instead. */
/* Heating can be logged once 036 is in (the farm then has a bottle price). */
function applyHeating() {
  const btn = document.querySelector('[data-segment="category"] [data-value="heating"]');
  if (btn) btn.hidden = !(state.farm && 'heating_bottle_price' in state.farm);
}

function applyBeddingStore() {
  $('bedStoreLink').hidden = !state.store;
  $('bedMoved').hidden = !state.store;
  const btn = document.querySelector('[data-segment="category"] [data-value="bedding"]');
  if (btn) btn.hidden = !!state.store;
  if (state.store && state.category === 'bedding') {
    const med = document.querySelector('[data-segment="category"] [data-value="medication"]');
    if (med) med.click();
  }
}

function renderBedding() {
  // Bedding typed in as an expense before the store, and bedding laid from
  // the store since, side by side in one shape.
  const bedding = [
    ...state.lines.filter((l) => l.category === 'bedding'),
    ...(state.uses || []).map((u) => ({
      incurred_on: u.used_on, bedding_kind: u.kind, quantity: u.bags, unit: 'bags',
      amount: u.cost, created_at: u.created_at
    }))
  ].sort((a, b) => b.incurred_on.localeCompare(a.incurred_on) || String(b.created_at).localeCompare(String(a.created_at)));
  const lastNew = bedding.find((l) => l.bedding_kind === 'new');
  const topups = bedding.filter((l) =>
    l.bedding_kind === 'top_up' && (!lastNew || l.incurred_on >= lastNew.incurred_on));

  $('bedLast').textContent = lastNew ? shortDate(lastNew.incurred_on) : '—';
  $('bedTopups').textContent = bedding.length ? num(topups.length) : '—';
  $('bedSpend').textContent = money(bedding.reduce((s, l) => s + Number(l.amount), 0), 0);

  const note = $('bedNote');
  if (!bedding.length) {
    note.textContent = state.store
      ? 'No bedding laid for this cycle yet. Switch on "Bedding laid" on the daily check when the fresh bed goes down, and for each top-up.'
      : 'No bedding logged for this cycle yet. Log the fresh bed below, and each top-up as it goes down.';
  } else if (lastNew) {
    const days = daysBetween(lastNew.incurred_on, today());
    note.textContent = `Fresh bed went down ${days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`}` +
      (lastNew.quantity ? ` (${num(lastNew.quantity, lastNew.quantity % 1 ? 1 : 0)} ${lastNew.unit || ''})` : '') + '.';
  } else {
    note.textContent = 'Only top-ups logged — the fresh bed for this cycle has not been recorded.';
  }
}

/* ---------- Planned against actual ---------------------------------------- */
/* ---------- Chart helpers -------------------------------------------------- */
function el(name, attrs, parent) {
  const n = document.createElementNS(NS, name);
  Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v));
  if (parent) parent.appendChild(n);
  return n;
}

/* A bar with only its data end rounded — the baseline end stays square. */
function hbar(x, y, w, h, r = 4) {
  if (w <= 0) return '';
  r = Math.min(r, w, h / 2);
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
}
function vbar(x, y, w, h, r = 4) {   // rounded at the top only
  if (h <= 0) return '';
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/* Tooltip placed beside the mark, kept inside the chart. */
function tip(wrapId, tipId, svg, vbW) {
  const wrap = $(wrapId), t = $(tipId);
  return {
    show(html, svgX, svgY) {
      t.innerHTML = html;
      const scale = wrap.clientWidth / vbW;
      let left = svgX * scale + 12;
      if (left + t.offsetWidth > wrap.clientWidth) left = svgX * scale - t.offsetWidth - 12;
      t.style.left = `${Math.max(0, left)}px`;
      t.style.top = `${Math.max(0, svgY * scale - 10)}px`;
      t.classList.add('is-on');
    },
    hide() { t.classList.remove('is-on'); }
  };
}
const tipRow = (cat, value, name = LABELS[cat]) =>
  `<div class="chart-tip__row"><i class="chart-legend__chip" style="background:${colour(cat)}"></i>` +
  `<span>${name}</span><span>${value}</span></div>`;

/* ---------- Planned against actual: one bar per category -------------------
   Each row is drawn against its OWN plan (the tick), not one shared scale:
   feed's plan is forty times bedding's, and a shared scale would leave
   bedding an invisible sliver. The dollar figures carry the size; the bar
   carries "how far through its plan". */
/* One cost with no plan behind it: its figure and a plain bar, no tick. */
function unplannedRow(svg, t, r, y, W, ROW) {
  const a = Number(r.actual);
  const label = el('text', { x: 0, y: y + 13, 'font-size': 12.5, fill: 'var(--ink-2)' }, svg);
  label.textContent = LABELS[r.category];
  const val = el('text', { x: W, y: y + 13, 'font-size': 12, 'text-anchor': 'end', fill: 'var(--ink-3)',
    style: 'font-variant-numeric:tabular-nums' }, svg);
  val.textContent = `${money(a, 0)} bought as needed`;
  el('rect', { x: 0, y: y + 20, width: W, height: 10, rx: 5, fill: 'var(--chart-grid)', opacity: .6 }, svg);
  if (a > 0) el('path', { d: hbar(0, y + 20, W, 10), fill: colour(r.category), opacity: .55 }, svg);

  const hit = el('rect', { x: 0, y, width: W, height: ROW, class: 'chart-hit' }, svg);
  el('rect', { x: -4, y: y + 1, width: W + 8, height: ROW - 2, rx: 6, class: 'chart-hl' }, svg);
  const show = () => t.show(
    `<div class="chart-tip__title">${LABELS[r.category]}</div>` +
    tipRow(r.category, money(a, 2)) +
    '<div class="chart-tip__row"><span>Planned</span><span>none, bought as needed</span></div>', W / 2, y);
  hit.addEventListener('mouseenter', show);
  hit.addEventListener('click', show);
  hit.addEventListener('mouseleave', t.hide);
}

function renderCompare(rows) {
  const svg = $('compareChart');
  svg.querySelectorAll(':scope > :not(desc)').forEach((n) => n.remove());

  if (!rows.length) {
    $('spentTotal').textContent = '—';
    $('spentOf').textContent = 'No cycle to compare against yet.';
    return;
  }

  // A cycle fed as bought (032) has no feed plan: that row's planned is null.
  const unplanned = rows.filter((r) => r.planned == null);
  const planned = rows.reduce((s, r) => s + Number(r.planned ?? 0), 0);
  const actual = rows.reduce((s, r) => s + Number(r.actual), 0);
  const actualPlanned = rows.filter((r) => r.planned != null).reduce((s, r) => s + Number(r.actual), 0);
  $('spentTotal').textContent = money(actual, 0);
  $('spentOf').textContent = unplanned.length
    ? `spent · ${money(actualPlanned, 0)} of ${money(planned, 0)} planned ` +
      `(${num(planned ? actualPlanned / planned * 100 : 0)}%), plus feed bought as needed`
    : `spent of ${money(planned, 0)} planned (${num(planned ? actual / planned * 100 : 0)}%)`;

  // Drawn at the panel's real pixel width, so text is true size, not scaled.
  const W = Math.max(260, $('compareWrap').clientWidth || 340), ROW = 40, TICK = W * 0.8;
  const H = rows.length * ROW;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const t = tip('compareWrap', 'compareTip', svg, W);

  rows.forEach((r, i) => {
    const y = i * ROW;
    if (r.planned == null) { unplannedRow(svg, t, r, y, W, ROW); return; }
    const p = Number(r.planned), a = Number(r.actual);
    const over = a > p + 0.005;
    const frac = p > 0 ? Math.min(a / p, 1.25) : (a > 0 ? 1.25 : 0);

    const label = el('text', { x: 0, y: y + 13, 'font-size': 12.5, fill: 'var(--ink-2)' }, svg);
    label.textContent = LABELS[r.category];
    const val = el('text', { x: W, y: y + 13, 'font-size': 12, 'text-anchor': 'end',
      fill: over ? 'var(--warn)' : 'var(--ink-3)', 'font-weight': over ? 600 : 400,
      style: 'font-variant-numeric:tabular-nums' }, svg);
    val.textContent = `${over ? '▲ ' : ''}${money(a, 0)} of ${money(p, 0)}`;

    el('rect', { x: 0, y: y + 20, width: W, height: 10, rx: 5, fill: 'var(--chart-grid)', opacity: .6 }, svg);
    el('path', { d: hbar(0, y + 20, frac * TICK, 10), fill: colour(r.category) }, svg);
    // The plan tick, with a 2px surface ring so it reads over the bar.
    el('rect', { x: TICK - 2, y: y + 16, width: 4, height: 18, rx: 1, fill: 'var(--page-2)' }, svg);
    el('rect', { x: TICK - 1, y: y + 17, width: 2, height: 16, rx: 1, fill: 'var(--chart-plan)' }, svg);

    const hit = el('rect', { x: 0, y, width: W, height: ROW, class: 'chart-hit' }, svg);
    el('rect', { x: -4, y: y + 1, width: W + 8, height: ROW - 2, rx: 6, class: 'chart-hl' }, svg);
    const diff = p - a;
    const show = () => t.show(
      `<div class="chart-tip__title">${LABELS[r.category]}</div>` +
      tipRow(r.category, money(a, 2)) +
      `<div class="chart-tip__row"><span>Planned</span><span>${money(p, 2)}</span></div>` +
      `<div class="chart-tip__row"><span>${over ? 'Over by' : 'Left in plan'}</span><span>${money(Math.abs(diff), 2)}</span></div>`,
      frac * TICK, y);
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('click', show);
    hit.addEventListener('mouseleave', t.hide);
  });

  if (unplanned.length) {
    $('compareNote').textContent =
      'Feed on this cycle is bought as needed, so it has no plan to fill toward: it counts at what the ' +
      'deliveries logged against it cost. Every other bar fills toward its tick, the planner\'s figure for ' +
      'the whole cycle. ▲ marks a cost already past its plan.';
    return;
  }

  // A cycle under plan halfway through is not under plan — most of the cost
  // stack (processing, the last feed) lands at the end. Say so, rather than
  // let a short bar read as good news.
  $('compareNote').textContent =
    'Each bar fills toward its tick, the planner\'s figure for the whole cycle. Processing and the last ' +
    'of the feed land near the end, so a cycle normally looks under plan until then. ▲ marks a cost ' +
    'already past its plan.';
}

/* ---------- Spending by week: stacked columns --------------------------------
   Week 1 starts the day the chicks were placed. Anything bought before that
   — chicks, the first bedding — goes in a "Before" column rather than being
   squeezed into week 1. */
function renderWeeks() {
  const svg = $('weekChart');
  svg.querySelectorAll(':scope > :not(desc)').forEach((n) => n.remove());
  $('weekLegend').textContent = '';
  if (!state.cycle) return;

  const weekOf = (iso) => {
    const d = daysBetween(state.cycle.placed_on, iso);
    return d < 0 ? 0 : Math.floor(d / 7) + 1;
  };
  const spend = new Map();   // week -> {category: amount}
  const add = (wk, cat, amt) => {
    const w = spend.get(wk) || {};
    w[cat] = (w[cat] || 0) + amt;
    spend.set(wk, w);
  };
  // Heating folds into utilities here: one colour, one segment, named for both.
  state.lines.forEach((l) => add(weekOf(l.incurred_on), l.category === 'heating' ? 'utilities' : l.category, Number(l.amount)));
  const heated = state.lines.some((l) => l.category === 'heating');
  const weekLabel = (c) => (c === 'utilities' && heated ? 'Utilities & heating' : LABELS[c]);
  state.feed.forEach((f) => add(weekOf(f.purchased_on), 'feed', Number(f.bags) * Number(f.cost_per_bag)));
  (state.uses || []).forEach((u) => add(weekOf(u.used_on), 'bedding', Number(u.cost)));

  if (!spend.size) {
    $('weekNote').textContent = 'Nothing spent on this cycle has been logged yet.';
    return;
  }

  const lastWeek = Math.max(weekOf(state.cycle.closed_at ? state.cycle.closed_at.slice(0, 10) : today()), ...spend.keys());
  const weeks = [];
  if (spend.has(0)) weeks.push(0);
  for (let w = 1; w <= lastWeek; w++) weeks.push(w);

  const totals = {};
  spend.forEach((w) => Object.entries(w).forEach(([c, v]) => { totals[c] = (totals[c] || 0) + v; }));
  const cats = ORDER.filter((c) => totals[c]);

  // Legend doubles as the value table: every category with its cycle total.
  cats.forEach((c) => {
    $('weekLegend').insertAdjacentHTML('beforeend',
      `<span class="chart-legend__item"><i class="chart-legend__chip" style="background:${colour(c)}"></i>` +
      `${weekLabel(c)} <span class="chart-legend__val">${money(totals[c], 0)}</span></span>`);
  });

  const W = Math.max(260, $('weekWrap').clientWidth || 340), H = 200, L = 40, R = 4, T = 8, B = 22;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const t = tip('weekWrap', 'weekTip', svg, W);
  const colTotal = (wk) => Object.values(spend.get(wk) || {}).reduce((a, b) => a + b, 0);
  const max = Math.max(...weeks.map(colTotal), 1) * 1.1;
  const y = (v) => H - B - (v / max) * (H - T - B);
  const slot = (W - L - R) / weeks.length;
  const bw = Math.min(28, slot * 0.62);

  for (let i = 0; i <= 3; i++) {
    const v = (max / 3) * i;
    el('line', { x1: L, x2: W - R, y1: y(v), y2: y(v),
      stroke: i === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)', 'stroke-width': 1 }, svg);
    el('text', { x: L - 6, y: y(v) + 3, 'text-anchor': 'end', 'font-size': 10.5, fill: 'var(--ink-3)',
      style: 'font-variant-numeric:tabular-nums' }, svg)
      .textContent = v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${Math.round(v)}`;
  }

  const every = weeks.length > 9 ? 2 : 1;
  weeks.forEach((wk, i) => {
    const cx = L + slot * i + slot / 2;
    const x = cx - bw / 2;
    const w = spend.get(wk) || {};
    const present = ORDER.filter((c) => w[c]);
    let base = 0;
    present.forEach((c, j) => {
      const top = j === present.length - 1;
      const y0 = y(base), y1 = y(base + w[c]);
      // 2px surface gap between stacked segments.
      const h = Math.max(0, y0 - y1 - (j > 0 ? 2 : 0));
      el('path', { d: top ? vbar(x, y1, bw, h) : `M${x},${y1}h${bw}v${h}h${-bw}Z`, fill: colour(c) }, svg);
      base += w[c];
    });

    if (i % every === 0 || i === weeks.length - 1) {
      el('text', { x: cx, y: H - 8, 'text-anchor': 'middle', 'font-size': 10.5, fill: 'var(--ink-3)' }, svg)
        .textContent = wk === 0 ? 'Before' : `Wk ${wk}`;
    }

    const hit = el('rect', { x: L + slot * i, y: T, width: slot, height: H - T - B, class: 'chart-hit' }, svg);
    el('rect', { x: L + slot * i + 1, y: T, width: slot - 2, height: H - T - B, rx: 4, class: 'chart-hl' }, svg);
    const show = () => t.show(
      `<div class="chart-tip__title">${wk === 0 ? 'Before placement' : `Week ${wk}`}</div>` +
      (present.length
        ? present.slice().reverse().map((c) => tipRow(c, money(w[c], 0), weekLabel(c))).join('') +
          `<div class="chart-tip__row" style="font-weight:600;margin-top:.15rem"><span>Total</span><span>${money(colTotal(wk), 0)}</span></div>`
        : '<div class="caption">Nothing logged</div>'),
      cx + bw / 2, y(colTotal(wk)));
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('click', show);
    hit.addEventListener('mouseleave', t.hide);
  });

  $('weekNote').textContent = 'Tap or hover a week for its breakdown. Feed is counted in the week it was delivered, not when it was eaten' +
    (state.store ? '; bedding in the week it was laid.' : '.');
}

/* ---------- Form ---------------------------------------------------------- */
function wireSegment(name, onPick) {
  document.querySelectorAll(`[data-segment="${name}"] button`).forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll(`[data-segment="${name}"] button`).forEach((b) =>
        b.setAttribute('aria-pressed', String(b === btn)));
      onPick(btn.getAttribute('data-value'));
    });
  });
}

wireSegment('category', (v) => {
  state.category = v;
  $('beddingFields').hidden = v !== 'bedding';
  $('heatingFields').hidden = v !== 'heating';
  if (v === 'heating' && !$('hPrice').value) $('hPrice').value = bottlePrice().toFixed(2);
  fillHeatingCost();
  fillBeddingCost();
});
wireSegment('kind', (v) => { state.kind = v; });

/* Price per bag: the last bedding actually logged in bags, so a price change
   follows itself in; before any, the farm's set price (43.32, 029). */
function bagPrice() {
  const last = state.lines.find((l) =>
    l.category === 'bedding' && l.unit === 'bags' && Number(l.quantity) > 0 && Number(l.amount) > 0);
  if (last) return Number(last.amount) / Number(last.quantity);
  return Number(state.farm?.bedding_bag_price ?? 43.32);
}

/* Fills the cost from bags × price — until the cost is typed over, after
   which it is left alone. Bales and loads have no set price, so those stay
   typed by hand. */
function fillBeddingCost() {
  if (state.amountTouched) return;
  const qty = Number($('eQty').value);
  const auto = state.category === 'bedding' && $('eUnit').value === 'bags' && qty > 0;
  $('eAmount').value = auto ? (qty * bagPrice()).toFixed(2) : '';
  $('bagHint').textContent = state.category === 'bedding' && $('eUnit').value === 'bags'
    ? `At ${money(bagPrice())} a bag.` : '';
}
/* Heating (036): the price a bottle is the last heating logged by the
   bottle, so a price change follows itself in; before any, the farm's
   (39.50). The cost fills in as bottles x price until it is typed over. */
function bottlePrice() {
  const last = state.lines.find((l) =>
    l.category === 'heating' && l.unit === 'bottles' && Number(l.quantity) > 0 && Number(l.amount) > 0);
  if (last) return Number(last.amount) / Number(last.quantity);
  return Number(state.farm?.heating_bottle_price ?? 39.5);
}
function fillHeatingCost() {
  if (state.category !== 'heating') return;
  const qty = Number($('hQty').value), price = Number($('hPrice').value);
  if (!state.amountTouched) $('eAmount').value = qty > 0 && price >= 0 ? (qty * price).toFixed(2) : '';
  $('heatHint').textContent = qty > 0 && price >= 0
    ? `${qty} bottle${qty === 1 ? '' : 's'} at $${price.toFixed(2)} a bottle.` : 'LPG bottles used for heating the house.';
}
['hQty', 'hPrice'].forEach((id) => $(id).addEventListener('input', fillHeatingCost));

$('eQty').addEventListener('input', fillBeddingCost);
$('eUnit').addEventListener('change', fillBeddingCost);
$('eAmount').addEventListener('input', () => { state.amountTouched = $('eAmount').value !== ''; });

$('saveBtn').addEventListener('click', async () => {
  showError(null); showOk(null);

  const amount = Number($('eAmount').value);
  if ($('eAmount').value === '' || !(amount >= 0)) { showError('Enter what it cost. Use 0 if it was free.'); return; }

  const isBedding = state.category === 'bedding';
  const isHeating = state.category === 'heating';
  const qtyRaw = (isHeating ? $('hQty') : $('eQty')).value.trim();
  const qty = qtyRaw === '' ? null : Number(qtyRaw);
  if (isBedding && qty !== null && !(qty > 0)) { showError('Enter how much bedding went down, or leave it empty.'); return; }
  if (isHeating && qty !== null && !(Number.isInteger(qty) && qty > 0)) { showError('Enter the LPG bottles as a whole number, or leave it empty.'); return; }

  const btn = $('saveBtn');
  btn.disabled = true; btn.textContent = 'Logging…';

  const { error } = await db.from('cost_lines').insert({
    farm_id: state.farm.id,
    cycle_id: state.cycle.id,
    category: state.category,
    amount,
    incurred_on: $('eDate').value || today(),
    quantity: isBedding || isHeating ? qty : null,
    unit: qty === null ? null : (isBedding ? $('eUnit').value : isHeating ? 'bottles' : null),
    bedding_kind: isBedding ? state.kind : null,
    notes: $('eNotes').value.trim() || null
  });

  btn.disabled = false; btn.textContent = 'Log it';
  if (error) { showError(error.message); return; }

  $('eAmount').value = ''; $('eQty').value = ''; $('eNotes').value = ''; $('hQty').value = '';
  state.amountTouched = false;
  showOk(isBedding
    ? `${state.kind === 'new' ? 'Fresh bed' : 'Top-up'} logged — ${money(amount)}.`
    : isHeating && qty
      ? `Heating logged — ${qty} LPG bottle${qty === 1 ? '' : 's'}, ${money(amount)}.`
      : `${LABELS[state.category]} logged — ${money(amount)}.`);
  await boot();
});

/* ---------- Weekly report switch ------------------------------------------- */
async function renderReportSetting() {
  const on = state.farm.weekly_report_email;
  $('reportPanel').hidden = !state.isOwner || on == null;
  if ($('reportPanel').hidden) return;
  $('reportEmail').checked = on;

  const { data } = await db.from('weekly_reports')
    .select('week_start, week_end, sent_at').eq('farm_id', state.farm.id)
    .order('week_start', { ascending: false }).limit(1);
  $('lastReport').textContent = data && data.length
    ? `Last sent for ${shortDate(data[0].week_start)} – ${shortDate(data[0].week_end)}.`
    : 'No report sent yet. The first arrives next Monday.';
}

$('reportEmail').addEventListener('change', async () => {
  showError(null); showOk(null);
  const on = $('reportEmail').checked;
  const { error } = await db.from('farms').update({ weekly_report_email: on }).eq('id', state.farm.id);
  if (error) { $('reportEmail').checked = !on; showError(error.message); return; }
  state.farm.weekly_report_email = on;
  showOk(on ? 'The weekly report will arrive every Monday at 6am.' : 'Weekly report emails are off.');
});

/* ---------- Logged this cycle --------------------------------------------- */
function renderRecent() {
  const wrap = $('recentList');
  wrap.textContent = '';
  $('recentSection').hidden = !state.lines.length;

  state.lines.forEach((l) => {
    const el = document.createElement('div');
    el.className = state.readOnly ? 'age-row' : 'age-row age-row--removable';

    let what = LABELS[l.category] || l.category;
    if (l.category === 'bedding') {
      what = l.bedding_kind === 'new' ? 'Fresh bed' : l.bedding_kind === 'top_up' ? 'Bedding top-up' : 'Bedding';
      if (l.quantity) what += ` · ${num(l.quantity, l.quantity % 1 ? 1 : 0)} ${l.unit || ''}`;
    }
    if (l.notes) what += ` · ${l.notes}`;

    el.innerHTML =
      `<span class="age-row__label">${shortDate(l.incurred_on)}</span>
       <span style="font-size:.8125rem;color:var(--ink-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
       <span class="age-row__val tnum">${money(l.amount)}</span>`;
    el.children[1].textContent = what;   // notes are typed text — never markup

    if (!state.readOnly) el.appendChild(removeButton(l.id));
    wrap.appendChild(el);
  });
}

/* Two taps, the same as everywhere else in Roost. */
function removeButton(id) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip-btn chip-btn--danger';
  btn.setAttribute('data-press', '');
  btn.textContent = 'Remove';

  let armed = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      btn.textContent = 'Remove it?';
      armed = setTimeout(() => { armed = null; btn.textContent = 'Remove'; }, 4000);
      return;
    }
    clearTimeout(armed);
    btn.disabled = true; btn.textContent = 'Removing…';
    showError(null); showOk(null);
    const { error } = await db.from('cost_lines').delete().eq('id', id);
    if (error) {
      showError(`Could not remove it: ${error.message}`);
      armed = null; btn.disabled = false; btn.textContent = 'Remove';
      return;
    }
    await boot();
  });
  return btn;
}

/* Redraw at the new width when the screen turns or the window resizes. */
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.compare) { renderCompare(state.compare); renderWeeks(); } }, 150);
});

boot();
