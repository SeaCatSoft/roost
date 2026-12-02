/* =============================================================================
   Roost — processing planner

   Answers one question: pick a date, what will the birds weigh. The
   forecast is growth.js's: the flock's own place against the Ross 308 growth
   curve, and its own recent feed conversion carried forward on the farm's
   feed intake curve, averaged, with the gap between the two as the range.
   Both methods and their assumptions are stated on screen.

   Read-only. Nothing here writes anything, so there is no database policy
   backing the owner-only gate below — it exists because deciding when to
   book the processor is a business call, not because the underlying reads
   are restricted.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, dateForDay, banner, myRole,
  loadPens, currentPen, mountPenSwitcher
} from './db.js';
import { buildForecast, describeForecast } from './growth.js';

const screens = {
  setup: $('setupScreen'), auth: $('authScreen'), deny: $('denyScreen'), app: $('appScreen')
};
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const state = { cycle: null, birdsAlive: 0, model: null };

const num = (n, d = 0) =>
  Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const LB_PER_KG = 2.2046226;

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }

  const role = await myRole();
  if (role !== 'owner') {
    $('denyText').textContent =
      `Your account has ${role} access to this farm. Only an owner can open the processing planner.`;
    show('deny');
    return;
  }

  show('app');
  showError(null);

  // With several pens (030), plan for the selected pen's flock.
  const pens = await loadPens();
  const pen = currentPen(pens);
  let cycleQuery = db.from('cycles')
    .select('id, label, placed_on, birds_placed, target_sale_age')
    .is('closed_at', null);
  cycleQuery = pen ? cycleQuery.eq('id', pen.cycle_id)
                   : cycleQuery.order('placed_on', { ascending: false }).limit(1);
  const { data: cycles } = await cycleQuery;
  if (pen) mountPenSwitcher(pens, pen.house_id);

  if (!cycles || !cycles.length) {
    showError('No open cycle to plan for. Start one and this fills in.');
    $('cycleLabel').textContent = 'No open cycle';
    return;
  }

  state.cycle = cycles[0];
  $('cycleLabel').textContent = state.cycle.label;

  const day = Math.max(1, Math.min(
    daysBetween(state.cycle.placed_on, today()) + 1, state.cycle.target_sale_age + 30));
  state.today = day;
  $('cycleLabel').textContent = `${state.cycle.label} · day ${day} today`;

  const [progress, samples, bags, assumptions, curve] = await Promise.all([
    db.from('v_cycle_progress').select('birds_alive').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('sample_weights').select('day_number, avg_weight_g')
      .eq('cycle_id', state.cycle.id).order('day_number'),
    db.from('feed_bag_openings').select('opened_on').eq('cycle_id', state.cycle.id),
    db.from('cycle_assumptions').select('bag_size_kg').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('feed_intake_curve').select('week, g_per_bird_per_day')
      .eq('cycle_id', state.cycle.id).order('week')
  ]);

  state.birdsAlive = Number(progress.data?.birds_alive ?? state.cycle.birds_placed);
  state.model = buildForecast({
    placedOn: state.cycle.placed_on,
    todayDay: day,
    samples: samples.data || [],
    openings: bags.data || [],
    bagSizeKg: Number(assumptions.data?.bag_size_kg ?? 30),
    birdsAlive: state.birdsAlive,
    curve: curve.data || []
  });

  if (!state.model.ok) {
    $('latestWeight').textContent = '—';
    $('currentFcr').textContent = '—';
    $('cycleLabel').textContent = `${state.cycle.label} — weigh a sample first`;
    showError(state.model.reason);
    return;
  }

  const m = state.model;
  $('latestWeight').textContent = `${num(m.latest.g)} g on day ${m.latest.day}`;
  $('currentFcr').textContent = m.fcr ? num(m.fcr, 2) : '—';
  $('vsBreed').textContent = `${num(m.ratio * 100)}%`;

  setupCalculator();
}

/* ---------- The forecast for a day ----------------------------------------- */
function predictAt(day) {
  const r = state.model.at(day);
  return { day, perBirdG: r.g, lowG: r.low, highG: r.high, totalLiveKg: r.totalKg };
}

/* ---------- Calculator ------------------------------------------------------ */
function setupCalculator() {
  $('calcPanel').hidden = false;

  const minDate = dateForDay(state.cycle.placed_on, state.today);
  const maxDay = state.cycle.target_sale_age + 21;
  const maxDate = dateForDay(state.cycle.placed_on, maxDay);

  const dateInput = $('targetDate');
  dateInput.min = minDate;
  dateInput.max = maxDate;
  dateInput.value = dateForDay(state.cycle.placed_on, state.cycle.target_sale_age);

  renderQuickPicks(minDate, maxDate);
  dateInput.addEventListener('change', () => { syncQuickPicks(); calculate(); });

  calculate();
  renderLookahead(maxDay);
}

function renderQuickPicks(minDate, maxDate) {
  const marks = [
    ['+1 week', 7], ['+2 weeks', 14], ['+3 weeks', 21],
    ['Target day', state.cycle.target_sale_age - state.today]
  ].filter(([, offset]) => offset > 0);

  const wrap = $('quickPicks');
  wrap.textContent = '';
  marks.forEach(([label, offset]) => {
    const d = dateForDay(state.cycle.placed_on, state.today + offset);
    if (d < minDate || d > maxDate) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip-btn';
    b.setAttribute('data-press', '');
    b.setAttribute('data-date', d);
    b.textContent = label;
    b.addEventListener('click', () => { $('targetDate').value = d; syncQuickPicks(); calculate(); });
    wrap.appendChild(b);
  });
}

function syncQuickPicks() {
  const v = $('targetDate').value;
  document.querySelectorAll('#quickPicks .chip-btn').forEach((b) =>
    b.classList.toggle('is-selected', b.getAttribute('data-date') === v));
}

function calculate() {
  const dateVal = $('targetDate').value;
  if (!dateVal) return;

  const day = daysBetween(state.cycle.placed_on, dateVal) + 1;
  const warnBox = $('predictWarn');
  warnBox.textContent = '';

  if (day < state.today) {
    $('predictWeight').textContent = '—';
    $('predictSub').textContent = '';
    $('predictStats').innerHTML = '';
    $('predictNote').textContent = 'Pick a date from today onward.';
    return;
  }

  const result = predictAt(day);
  if (!result) {
    $('predictWeight').textContent = '—';
    $('predictNote').textContent = 'Could not project that date.';
    return;
  }

  const lb = (result.perBirdG / 453.59237);
  $('predictWeight').textContent = `${num(lb, 2)} lb`;
  const spread = result.highG - result.lowG > 20
    ? ` · likely ${num(result.lowG / 453.59237, 2)}–${num(result.highG / 453.59237, 2)} lb` : '';
  $('predictSub').textContent =
    `${num(result.perBirdG)} g per bird, day ${day} of the cycle${spread}`;

  $('predictStats').innerHTML =
    `<div><div class="metric__k">Total live weight</div><div class="metric__v tnum">${
      num(result.totalLiveKg * LB_PER_KG)} lb</div></div>
     <div><div class="metric__k">Birds</div><div class="metric__v tnum">${num(state.birdsAlive)}</div></div>
     <div><div class="metric__k">Days from today</div><div class="metric__v tnum">${num(day - state.today)}</div></div>`;

  const daysOut = day - state.today;
  $('predictNote').textContent =
    `${describeForecast(state.model)} Total weight assumes the ${num(state.birdsAlive)} birds alive today stay alive. ` +
    (daysOut > 21
      ? 'That is a long reach from today — treat it as a rough steer, not a booking number.'
      : 'FCR usually worsens a little as birds near market weight, so the feed answer runs slightly high far out.') +
    (state.model.warnings.length ? ` ${state.model.warnings.join(' ')}` : '');

  if (day > state.cycle.target_sale_age + 7) {
    warnBox.innerHTML =
      `<div class="banner banner--warn" style="margin-top:1rem;text-align:left">
         <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 8.5v5M12 17h.01"/><circle cx="12" cy="12" r="9.5"/></svg>
         <div>That is well past this cycle's planned ${num(state.cycle.target_sale_age)}-day finish.
         Past day 42 the breed table is extended at its last week's gain, and the feed curve
         is held at its last week's intake, so treat it as a rough steer.</div>
       </div>`;
  }
}

/* ---------- Week by week --------------------------------------------------- */
function renderLookahead(maxDay) {
  const wrap = $('lookaheadList');
  wrap.textContent = '';
  $('lookaheadSection').hidden = false;

  const days = [];
  for (let d = Math.ceil(state.today / 7) * 7; d <= maxDay; d += 7) {
    if (d > state.today) days.push(d);
  }
  // A week from today first, then the week marks, in order and once each.
  if (!days.includes(state.today + 7)) days.push(state.today + 7);
  days.sort((a, b) => a - b);

  days.forEach((d) => {
    const r = predictAt(d);
    if (!r) return;
    const row = document.createElement('div');
    row.className = 'age-row';
    const isTarget = d === state.cycle.target_sale_age;
    row.innerHTML =
      `<span class="age-row__label">Day ${d}${isTarget ? ' · target' : ''}</span>
       <span style="font-size:.8125rem;color:var(--ink-2)">${
         new Date(dateForDay(state.cycle.placed_on, d) + 'T00:00:00')
           .toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</span>
       <span class="age-row__val tnum">${num(r.perBirdG / 453.59237, 2)} lb</span>`;
    wrap.appendChild(row);
  });
}

boot();
