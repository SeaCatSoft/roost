/* =============================================================================
   Roost — sample weights

   Built around how weighing actually happens: you catch a handful of birds and
   weigh them one at a time. Entering the individual weights rather than a
   pre-computed average costs nothing extra and buys flock uniformity, which a
   single average can never show.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, banner, loadOpenCycle,
  myRole, canEdit, lockForViewer, standardWeightAt as standardAt
} from './db.js';
import { targetWeightAt } from './growth.js';
import {
  nextWeighIn, ageText, sampleSizeFor, uniformityFromCv, uniformityOf, broodingScore,
  SEVEN_DAY_MULTIPLE, FIRST_WEEK_MORTALITY, CROP_FILL_TARGETS, VENT_TEMP
} from './rossguide.js';

const G_PER_LB = 453.59237;

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const TO_GRAMS = { g: 1, kg: 1000, lb: 453.59237 };

const state = {
  cycle: null, unit: 'g', weights: [], samples: [], currentDay: 1, editable: false,
  // 038: the chick start; startOn is false before the migration.
  start: null, startOn: false, birdsAlive: null, firstWeekLosses: 0
};

const fmt = (n, d = 0) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });


/* ---------- Load --------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  try { state.cycle = await loadOpenCycle(); }
  catch (e) { showError(e.message); return; }

  $('cycleLabel').textContent = state.cycle.label;

  state.currentDay = Math.max(1, Math.min(
    daysBetween(state.cycle.placed_on, today()) + 1, state.cycle.target_sale_age
  ));
  $('dayInput').value = state.currentDay;
  $('dayInput').max = state.cycle.target_sale_age;

  state.editable = canEdit(await myRole());
  // The farm's own target: live weight at sale, on the sale day, from
  // Assumptions. The growth curve and every "vs" figure measure against it.
  const { data: a } = await db.from('cycle_assumptions').select('live_weight_lb')
    .eq('cycle_id', state.cycle.id).maybeSingle();
  state.targetG = a && Number(a.live_weight_lb) > 0 ? Number(a.live_weight_lb) * G_PER_LB : null;

  // The chick start, the birds alive (for Ross's sample size), and the
  // losses in the first 7 days (cycle days 1-8).
  const [cs, prog, losses] = await Promise.all([
    db.from('chick_starts').select('*').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('v_cycle_progress').select('birds_alive').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('daily_checks').select('day_number, mortality, culls').eq('cycle_id', state.cycle.id).lte('day_number', 8)
  ]);
  state.startOn = !cs.error;
  state.start = cs.data || null;
  state.birdsAlive = prog.data ? Number(prog.data.birds_alive) : Number(state.cycle.birds_placed);
  state.firstWeekLosses = (losses.data || []).reduce((n, r) => n + (r.mortality || 0) + (r.culls || 0), 0);
  await loadSamples();

  if (!state.editable) {
    lockForViewer(document.querySelector('.panel:nth-of-type(2)'),
      'You have view-only access. Weighings are shown, but cannot be recorded.');
  }
}

async function loadSamples() {
  let { data, error } = await db
    .from('sample_weights')
    .select('id, day_number, birds_sampled, avg_weight_g, weight_cv_pct')
    .eq('cycle_id', state.cycle.id)
    .order('day_number');

  if (error && error.message.includes('does not exist')) {
    // Migration 024 not applied yet — fall back to the columns that have
    // always existed rather than blanking the whole screen over one that
    // hasn't. Uniformity just stays unshown until it runs.
    ({ data, error } = await db
      .from('sample_weights')
      .select('id, day_number, birds_sampled, avg_weight_g')
      .eq('cycle_id', state.cycle.id)
      .order('day_number'));
  }

  if (error) { showError(`Could not load weighings: ${error.message}`); return; }

  state.samples = data || [];
  renderStart();
  renderHeadline();
  renderChart();
  renderHistory();
}

/* ---------- Against the target and the standard --------------------------- */
const targetAt = (day) => (state.targetG ? targetWeightAt(day, state.targetG, state.cycle.target_sale_age) : null);
const pctText = (pct) => `${pct >= 0 ? '+' : '−'}${fmt(Math.abs(pct), 1)}%`;

/* ---------- Headline ------------------------------------------------------ */
function renderHeadline() {
  const latest = state.samples[state.samples.length - 1];

  // When Ross would weigh next: day-old, 7, 14, 21 days, weekly, and just
  // before the sale.
  const todayDay = Math.max(1, daysBetween(state.cycle.placed_on, today()) + 1);
  const due = nextWeighIn(todayDay, state.samples.map((s) => s.day_number),
    state.cycle.target_sale_age, !state.startOn || !!(state.start && state.start.chick_weight_g));
  const wn = $('weighNext');
  wn.textContent = '';
  if (due) {
    const when = due.day < todayDay ? 'overdue' : due.day === todayDay ? 'today' : `in ${due.day - todayDay} day${due.day - todayDay === 1 ? '' : 's'}`;
    wn.textContent = `Next weigh-in: day ${due.day} (${ageText(due.day)}), ${when} — ${due.reason}.`;
  }

  if (!latest) {
    $('latestWeight').textContent = '—';
    $('vsTarget').textContent = '—';
    $('vsStandard').textContent = '';
    $('uniformity').textContent = '—';
    return;
  }

  const g = Number(latest.avg_weight_g);
  $('latestWeight').textContent = g >= 1000 ? `${fmt(g / 1000, 2)} kg` : `${fmt(g)} g`;

  // Against the farm's own target first; the breed standard underneath.
  const tgt = targetAt(latest.day_number);
  const std = standardAt(latest.day_number);
  const pctT = tgt ? ((g / tgt) - 1) * 100 : null;
  const pctS = std ? ((g / std) - 1) * 100 : null;
  $('vsTarget').textContent = pctT !== null ? pctText(pctT) : (pctS !== null ? pctText(pctS) : '—');
  $('vsTarget').style.color = (pctT ?? pctS ?? 0) < -8 ? 'var(--warn)' : '';
  $('vsStandard').textContent = pctT !== null && pctS !== null ? `${pctText(pctS)} vs standard` : (pctT === null ? 'vs standard' : '');

  // Only present from 024_weight_uniformity.sql onward, and only for a
  // sample of two or more birds — a spread needs more than one bird to mean
  // anything. A weighing recorded before that migration, or as a single
  // bird, has no way to reconstruct this after the fact: only the average
  // was ever kept, not the individual weights behind it.
  // Ross's uniformity: the share of birds within 10% of the average, read
  // from the spread (CV) by Handbook Table 3.1.
  const cvL = latest.weight_cv_pct != null ? Number(latest.weight_cv_pct) : null;
  const uni = uniformityFromCv(cvL);
  $('uniformity').textContent = uni != null ? `${fmt(uni)}%` : '—';
  $('uniformitySub').textContent = cvL != null ? `within 10% · spread ${fmt(cvL, 1)}%` : '';
}

/* ---------- Chick start (038) ----------------------------------------------- */
/* Ross's first-week checks, from the chick start and the flock's own
   records. Shown from placement; the form is open until the day-old weight
   is in. */
function renderStart() {
  $('startPanel').hidden = !state.startOn;
  if (!state.startOn) return;
  const cs = state.start || {};
  const todayDay = Math.max(1, daysBetween(state.cycle.placed_on, today()) + 1);
  const rows = [];
  const add = (label, val, verdict, note) => rows.push({ label, val, verdict, note });

  // 1. The 4.5x rule: weight 7 days after arrival (day 8) against day-old.
  const s7 = state.samples.filter((s) => s.day_number >= 7 && s.day_number <= 9)
    .sort((a, b) => Math.abs(a.day_number - 8) - Math.abs(b.day_number - 8))[0];
  const chickG = cs.chick_weight_g ? Number(cs.chick_weight_g) : null;
  if (s7 && chickG) {
    const x = Number(s7.avg_weight_g) / chickG;
    add('7-day weight', `${fmt(x, 2)}× day-old`, x >= SEVEN_DAY_MULTIPLE ? 'good' : 'bad',
      `${fmt(Number(s7.avg_weight_g))} g on day ${s7.day_number} against ${fmt(chickG, 1)} g at arrival. ` +
      `Ross: at least ${SEVEN_DAY_MULTIPLE}× (${fmt(chickG * SEVEN_DAY_MULTIPLE)} g).`);
  } else if (chickG) {
    add('7-day weight', `aim ≥ ${fmt(chickG * SEVEN_DAY_MULTIPLE)} g`, null,
      `Weigh on day 8 (7 days old). Ross: at least ${SEVEN_DAY_MULTIPLE}× the day-old weight.`);
  } else {
    add('7-day weight', '—', null, 'Record the day-old weight below to check Ross\'s 4.5× rule on day 8.');
  }

  // 2. First-week mortality, cycle days 1-8.
  const placed = Number(state.cycle.birds_placed) || 0;
  if (placed) {
    const pct = (state.firstWeekLosses / placed) * 100;
    const done = todayDay > 8;
    add(done ? 'First-week losses' : 'First-week losses so far', `${fmt(pct, 2)}%`,
      pct > FIRST_WEEK_MORTALITY ? 'bad' : done ? 'good' : null,
      `${fmt(state.firstWeekLosses)} of ${fmt(placed)} in the first 7 days. Ross: over ${FIRST_WEEK_MORTALITY}% is high — ` +
      'check chick quality, brooding temperature and that every chick finds feed and water.');
  }

  // 3. Brooding score: CV day-old against CV at 7 days.
  const score = broodingScore(cs.chick_cv_pct != null ? Number(cs.chick_cv_pct) : null,
    s7 && s7.weight_cv_pct != null ? Number(s7.weight_cv_pct) : null);
  if (score) {
    add('Brooding (evenness)', `${score.label} (${score.diff >= 0 ? '+' : ''}${score.diff} CV)`,
      score.diff <= 2 ? 'good' : score.diff > 3 ? 'bad' : null,
      'How much more uneven the flock got from day-old to 7 days. Ross: over +3, review brooding before the next flock.');
  }

  // 4. Crop fill against Ross's targets.
  CROP_FILL_TARGETS.forEach((t) => {
    if (cs[t.key] == null) return;
    const v = Number(cs[t.key]);
    const ok = t.op === '>' ? v > t.target : v >= t.target;
    add(`Full crops at ${t.hours} hours`, `${fmt(v)}%`, ok ? 'good' : 'bad',
      ok ? '' : `Ross: ${t.op} ${t.target}%. Something is stopping chicks finding feed or water — check now.`);
  });

  // 5. Vent temperature.
  if (cs.vent_temp_c != null) {
    const v = Number(cs.vent_temp_c);
    const ok = v >= VENT_TEMP[0] && v <= VENT_TEMP[1];
    add('Vent temperature', `${fmt(v, 1)}°C`, ok ? 'good' : 'bad',
      ok ? '' : (v < VENT_TEMP[0] ? 'Chicks are cold: raise the brooding temperature.' : 'Chicks are too warm: lower the temperature.') +
        ` Ross: ${VENT_TEMP[0]}–${VENT_TEMP[1]}°C.`);
  }

  // 6. Dead on arrival, and the parent flock's age.
  if (cs.dead_on_arrival) {
    add('Dead on arrival', `${fmt(cs.dead_on_arrival)} (${fmt(placed ? cs.dead_on_arrival / placed * 100 : 0, 2)}%)`, null,
      'Worth raising with the hatchery if it is more than a handful.');
  }
  if (cs.parent_flock_weeks != null && Number(cs.parent_flock_weeks) < 30) {
    add('Young parent flock', `${cs.parent_flock_weeks} weeks`, null,
      'Ross: chicks from parent flocks under 30 weeks want a start about 1°C warmer.');
  }

  const wrap = $('startChecks');
  wrap.textContent = '';
  rows.forEach((r) => {
    const el = document.createElement('div');
    el.className = 'check-row';
    const l = document.createElement('span'); l.className = 'check-row__label'; l.textContent = r.label;
    const v = document.createElement('span'); v.className = `check-row__val${r.verdict ? ` is-${r.verdict}` : ''}`; v.textContent = r.val;
    el.append(l, v);
    if (r.note) { const n = document.createElement('span'); n.className = 'check-row__note'; n.textContent = r.note; el.appendChild(n); }
    wrap.appendChild(el);
  });

  // The form: filled from what is on file; open until the day-old weight is in.
  $('startBox').open = !chickG && todayDay <= 10;
  $('startSummary').textContent = state.start ? 'Change the chick start' : 'Record the chick start';
  const set = (id, v) => { $(id).value = v == null ? '' : v; };
  set('csArrived', cs.arrived_at ? toLocalInput(cs.arrived_at) : '');
  set('csWeighed', cs.chicks_weighed); set('csWeight', cs.chick_weight_g); set('csCv', cs.chick_cv_pct);
  set('csDoa', cs.dead_on_arrival ?? ''); set('csParent', cs.parent_flock_weeks);
  set('csCrop2', cs.crop_fill_2h); set('csCrop8', cs.crop_fill_8h); set('csCrop24', cs.crop_fill_24h); set('csCrop48', cs.crop_fill_48h);
  set('csVent', cs.vent_temp_c); set('csHatchery', cs.hatchery); set('csNotes', cs.notes);
  $('csSaveBtn').hidden = !state.editable;
}

const toLocalInput = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

$('csSaveBtn').addEventListener('click', async () => {
  showError(null);
  const num = (id) => ($(id).value === '' ? null : Number($(id).value));
  const row = {
    cycle_id: state.cycle.id,
    arrived_at: $('csArrived').value ? new Date($('csArrived').value).toISOString() : null,
    chicks_weighed: num('csWeighed'), chick_weight_g: num('csWeight'), chick_cv_pct: num('csCv'),
    dead_on_arrival: num('csDoa') ?? 0, parent_flock_weeks: num('csParent'),
    crop_fill_2h: num('csCrop2'), crop_fill_8h: num('csCrop8'), crop_fill_24h: num('csCrop24'), crop_fill_48h: num('csCrop48'),
    vent_temp_c: num('csVent'),
    hatchery: $('csHatchery').value.trim() || null, notes: $('csNotes').value.trim() || null,
    updated_at: new Date().toISOString()
  };
  if (row.chick_weight_g != null && !(row.chick_weight_g >= 20 && row.chick_weight_g <= 80)) {
    showError('A day-old chick weighs about 35–50 g. Check the weight is in grams, for one chick on average.');
    return;
  }
  const btn = $('csSaveBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('chick_starts').upsert(row, { onConflict: 'cycle_id' });
  btn.disabled = false; btn.textContent = 'Save chick start';
  if (error) { showError(error.message); return; }
  state.start = { ...(state.start || {}), ...row };
  renderStart();
  renderHeadline();
});

/* ---------- Chart --------------------------------------------------------- */
function renderChart() {
  const lastDay = state.cycle.target_sale_age;
  const W = 340, H = 190, L = 42, R = 8, T = 10, B = 26;

  const maxG = Math.max(
    standardAt(lastDay),
    state.targetG || 0,
    ...state.samples.map((s) => Number(s.avg_weight_g)),
    1
  ) * 1.08;

  const x = (d) => L + ((d / lastDay) * (W - L - R));
  const y = (g) => H - B - ((g / maxG) * (H - T - B));

  const stdPts = [];
  for (let d = 1; d <= lastDay; d++) stdPts.push(`${x(d).toFixed(1)},${y(standardAt(d)).toFixed(1)}`);
  $('stdLine').setAttribute('d', 'M' + stdPts.join('L'));

  // The curve to the farm's own target, ending on a marked point.
  const mark = $('targetMark');
  mark.textContent = '';
  $('targetLegend').hidden = !state.targetG;
  if (state.targetG) {
    const tPts = [];
    for (let d = 1; d <= lastDay; d++) tPts.push(`${x(d).toFixed(1)},${y(targetAt(d)).toFixed(1)}`);
    $('targetLine').setAttribute('d', 'M' + tPts.join('L'));
    const NSm = 'http://www.w3.org/2000/svg';
    const c = document.createElementNS(NSm, 'circle');
    c.setAttribute('cx', x(lastDay)); c.setAttribute('cy', y(state.targetG)); c.setAttribute('r', '4');
    c.setAttribute('fill', 'var(--page-2)'); c.setAttribute('stroke', 'var(--ink-2)'); c.setAttribute('stroke-width', '2');
    const t = document.createElementNS(NSm, 'text');
    t.setAttribute('x', x(lastDay) - 7); t.setAttribute('y', y(state.targetG) - 7);
    t.setAttribute('text-anchor', 'end'); t.setAttribute('font-size', '9'); t.setAttribute('fill', 'var(--ink-2)');
    t.textContent = `Target ${fmt(state.targetG / G_PER_LB, 2)} lb`;
    mark.append(c, t);
  } else {
    $('targetLine').setAttribute('d', '');
  }

  const actPts = state.samples.map((s) =>
    `${x(s.day_number).toFixed(1)},${y(Number(s.avg_weight_g)).toFixed(1)}`);
  $('actLine').setAttribute('d', actPts.length > 1 ? 'M' + actPts.join('L') : '');

  const dots = $('actDots');
  dots.textContent = '';
  const NS = 'http://www.w3.org/2000/svg';
  state.samples.forEach((s) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', x(s.day_number));
    c.setAttribute('cy', y(Number(s.avg_weight_g)));
    c.setAttribute('r', '4');
    c.setAttribute('fill', 'var(--accent)');
    c.setAttribute('stroke', 'var(--page-2)');
    c.setAttribute('stroke-width', '2');
    dots.appendChild(c);
  });

  const grid = $('gGrid'), labels = $('gLabels');
  grid.textContent = ''; labels.textContent = '';

  for (let i = 0; i <= 3; i++) {
    const g = (maxG / 3) * i;
    const gy = y(g);
    const ln = document.createElementNS(NS, 'line');
    ln.setAttribute('x1', L); ln.setAttribute('x2', W - R);
    ln.setAttribute('y1', gy); ln.setAttribute('y2', gy);
    ln.setAttribute('stroke', 'var(--hairline-2)');
    grid.appendChild(ln);

    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', L - 6); t.setAttribute('y', gy + 3);
    t.setAttribute('text-anchor', 'end'); t.setAttribute('font-size', '9');
    t.setAttribute('fill', 'var(--ink-3)');
    t.textContent = g >= 1000 ? `${(g / 1000).toFixed(1)}kg` : Math.round(g);
    labels.appendChild(t);
  }

  [1, Math.round(lastDay / 2), lastDay].forEach((d) => {
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', x(d)); t.setAttribute('y', H - 8);
    t.setAttribute('text-anchor', d === 1 ? 'start' : d === lastDay ? 'end' : 'middle');
    t.setAttribute('font-size', '9'); t.setAttribute('fill', 'var(--ink-3)');
    t.textContent = `Day ${d}`;
    labels.appendChild(t);
  });

  $('growthNote').textContent = state.samples.length
    ? 'Solid grey is your target: the breed curve\'s shape, scaled to finish on your own target weight. Dashed is the Ross 308 as-hatched objective.'
    : 'No weighings yet. Record one below and it will appear against your target and the standard.';
  const note = $('targetNote');
  note.textContent = state.targetG
    ? `Target: ${fmt(state.targetG / G_PER_LB, 2)} lb (${fmt(state.targetG / 1000, 2)} kg) live on day ${lastDay} — the live weight at sale and sale age on Assumptions. `
    : 'No target weight is set for this cycle. Set the live weight at sale on Assumptions. ';
  const link = document.createElement('a');
  link.href = 'assumptions.html';
  link.textContent = 'Change it';
  link.style.textDecoration = 'underline';
  note.appendChild(link);
}

/* ---------- History ------------------------------------------------------- */
function renderHistory() {
  const wrap = $('history');
  wrap.textContent = '';

  if (!state.samples.length) {
    wrap.innerHTML = '<p class="caption">Nothing recorded yet.</p>';
    return;
  }

  [...state.samples].reverse().forEach((s) => {
    const g = Number(s.avg_weight_g);
    // Against the target when there is one, the standard otherwise.
    const std = targetAt(s.day_number) || standardAt(s.day_number);
    const pct = std ? ((g / std) - 1) * 100 : null;

    const row = document.createElement('div');
    row.className = state.editable ? 'weigh-row weigh-row--editable' : 'weigh-row';
    row.innerHTML =
      `<div>
         <div class="weigh-row__day">Day ${s.day_number}</div>
         <div class="weigh-row__meta">${s.birds_sampled} bird${s.birds_sampled === 1 ? '' : 's'}${
           s.weight_cv_pct != null ? ` · ${fmt(Number(s.weight_cv_pct), 1)}% spread` : ''}</div>
       </div>
       <div class="weigh-row__val tnum">${g >= 1000 ? fmt(g / 1000, 2) + ' kg' : fmt(g) + ' g'}</div>
       <div class="weigh-row__delta tnum${pct !== null && pct < -8 ? ' is-behind' : ''}">${
         pct === null ? '' : (pct >= 0 ? '+' : '−') + fmt(Math.abs(pct), 1) + '%'
       }</div>`;
    if (state.editable) row.appendChild(removeButton(s));
    wrap.appendChild(row);
  });
}

/* Two taps, not a dialog: the first arms it, the second deletes. A stray tap
   on a phone in a chicken house shouldn't cost a weighing, and the label
   says which day is about to go. Disarms itself if left alone. */
function removeButton(s) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip-btn chip-btn--danger';
  btn.setAttribute('data-press', '');
  btn.textContent = 'Remove';

  let armed = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      btn.textContent = `Remove day ${s.day_number}?`;
      armed = setTimeout(() => { armed = null; btn.textContent = 'Remove'; }, 4000);
      return;
    }
    clearTimeout(armed);
    btn.disabled = true;
    btn.textContent = 'Removing…';
    showError(null);

    const { error } = await db.from('sample_weights').delete().eq('id', s.id);
    if (error) {
      showError(`Could not remove the day ${s.day_number} weighing: ${error.message}`);
      armed = null;
      btn.disabled = false;
      btn.textContent = 'Remove';
      return;
    }
    await loadSamples();
  });
  return btn;
}

/* ---------- Entry --------------------------------------------------------- */
document.querySelectorAll('[data-segment="unit"] button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-segment="unit"] button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b === btn)));
    state.unit = btn.getAttribute('data-value');
    recalc();
  });
});

$('weightsInput').addEventListener('input', recalc);
$('dayInput').addEventListener('input', recalc);

/* ---------- One at a time -------------------------------------------------
   A phone showing a number pad has no space bar, which made the all-at-once
   box impossible to type into on the very device it gets used on. Adding one
   weight per tap keeps the pad up and never needs a separator. The box below
   still holds everything, so a mistake is fixed by editing it directly. */
function addOneWeight() {
  const field = $('oneWeight');
  const raw = field.value.trim();
  const n = Number(raw);

  if (!raw || !Number.isFinite(n) || n <= 0) {
    field.focus();
    return;
  }

  const box = $('weightsInput');
  const existing = box.value.trim();
  box.value = existing ? `${existing} ${raw}` : raw;

  field.value = '';
  field.focus();          // keeps the number pad open for the next bird
  recalc();
}

$('addWeightBtn').addEventListener('click', addOneWeight);

/* Enter adds too — a bench scale that types for you sends one. */
$('oneWeight').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); addOneWeight(); }
});

function parseWeights(text) {
  return text
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
}

/* Sample standard deviation, then CV — the standard flock uniformity measure.
   One definition, used both for the live tally below and for what actually
   gets saved (weight_cv_pct, 024_weight_uniformity.sql), so the number shown
   while entering a weighing can never drift from the one kept afterward.
   null rather than 0 for a single bird — a spread needs more than one bird
   to mean anything, and 0% would misread as "perfectly uniform." */
function computeStats(weights) {
  const n = weights.length;
  const mean = n ? weights.reduce((a, b) => a + b, 0) / n : 0;
  if (n < 2) return { n, mean, cv: null };
  const variance = weights.reduce((acc, w) => acc + Math.pow(w - mean, 2), 0) / (n - 1);
  const cv = mean > 0 ? (Math.sqrt(variance) / mean) * 100 : null;
  return { n, mean, cv };
}

function recalc() {
  if (!state.cycle) return;   // form is hidden before sign-in, but never assume it

  const raw = parseWeights($('weightsInput').value);
  const factor = TO_GRAMS[state.unit];
  state.weights = raw.map((n) => n * factor);

  const tally = $('tally');
  const warn = $('tallyWarn');
  const btn = $('saveBtn');

  // Confirms each tap landed, without having to count the box by eye.
  $('addedCount').textContent = state.weights.length
    ? `${state.weights.length} bird${state.weights.length === 1 ? '' : 's'}`
    : '';

  if (!state.weights.length) {
    tally.hidden = true;
    warn.hidden = true;
    btn.disabled = true;
    return;
  }

  tally.hidden = false;
  const { n, mean, cv } = computeStats(state.weights);

  $('tallyCount').textContent = n;
  $('tallyAvg').textContent = mean >= 1000 ? `${fmt(mean / 1000, 2)} kg` : `${fmt(mean)} g`;
  $('tallyCv').textContent = cv != null ? `${fmt(cv, 1)}%` : '—';
  const uni = uniformityOf(state.weights);
  $('tallyUni').textContent = uni != null ? `${fmt(uni)}% within 10%` : '';
  // Ross's sample: 100 birds or 1% of the flock, more for an uneven flock.
  const need = sampleSizeFor(state.birdsAlive, cv);
  $('tallySample').textContent = n >= need
    ? `${n} birds — enough for Ross's estimate (within about 2% of the true average).`
    : `Ross recommends at least ${fmt(need)} birds for this flock${cv != null && cv > 10 ? ' (more, because it is uneven)' : ''}, from at least 3 spots. ${fmt(need - n)} to go.`;

  const messages = [];

  // A weight far off the standard is usually a units mistake, not a miracle bird.
  const day = parseInt($('dayInput').value, 10);
  const std = standardAt(day);
  if (std && (mean > std * 2.5 || mean < std * 0.4)) {
    messages.push(
      `An average of ${fmt(mean)} g on day ${day} is a long way from the ~${fmt(std)} g ` +
      `standard. Check the scale units above are right.`
    );
  }
  if (n > 1 && cv > 12) {
    messages.push(
      `A spread of ${fmt(cv, 1)}% is wide — over about 12% usually means uneven feed or ` +
      `water access rather than a bad sample.`
    );
  }
  if (n < 10) {
    messages.push(`${n} bird${n === 1 ? '' : 's'} is a very small sample; the average could easily be well off.`);
  }

  warn.hidden = messages.length === 0;
  warn.textContent = messages.join(' ');

  btn.disabled = !(day >= 1 && day <= state.cycle.target_sale_age);
}

/* ---------- Save ---------------------------------------------------------- */
$('saveBtn').addEventListener('click', async () => {
  const btn = $('saveBtn');
  const day = parseInt($('dayInput').value, 10);
  if (!state.weights.length || !day) return;

  btn.disabled = true;
  btn.textContent = 'Saving…';
  showError(null);

  const { mean, cv } = computeStats(state.weights);
  const { data: { session } } = await db.auth.getSession();

  // One weighing per cycle-day, so re-weighing the same day corrects it.
  const { error } = await db.from('sample_weights').upsert({
    cycle_id: state.cycle.id,
    day_number: day,
    birds_sampled: state.weights.length,
    avg_weight_g: Math.round(mean * 10) / 10,
    weight_cv_pct: cv != null ? Math.round(cv * 100) / 100 : null,
    recorded_by: session?.user?.id ?? null
  }, { onConflict: 'cycle_id,day_number' });

  if (error) {
    btn.disabled = false;
    btn.textContent = 'Save weighing';
    showError(error.message);
    return;
  }

  $('weightsInput').value = '';
  $('oneWeight').value = '';
  $('addedCount').textContent = '';
  state.weights = [];
  $('tally').hidden = true;
  $('tallyWarn').hidden = true;

  await loadSamples();

  btn.textContent = 'Saved';
  setTimeout(() => { btn.textContent = 'Save weighing'; btn.disabled = true; }, 1500);
});

boot();
