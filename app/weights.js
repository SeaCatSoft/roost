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

const G_PER_LB = 453.59237;

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const TO_GRAMS = { g: 1, kg: 1000, lb: 453.59237 };

const state = { cycle: null, unit: 'g', weights: [], samples: [], currentDay: 1, editable: false };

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
  $('uniformity').textContent = latest.weight_cv_pct != null ? `${fmt(Number(latest.weight_cv_pct), 1)}%` : '—';
}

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
  for (let d = 0; d <= lastDay; d++) stdPts.push(`${x(d).toFixed(1)},${y(standardAt(d)).toFixed(1)}`);
  $('stdLine').setAttribute('d', 'M' + stdPts.join('L'));

  // The curve to the farm's own target, ending on a marked point.
  const mark = $('targetMark');
  mark.textContent = '';
  $('targetLegend').hidden = !state.targetG;
  if (state.targetG) {
    const tPts = [];
    for (let d = 0; d <= lastDay; d++) tPts.push(`${x(d).toFixed(1)},${y(targetAt(d)).toFixed(1)}`);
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
    messages.push(`${n} bird${n === 1 ? '' : 's'} is a small sample; ten or more is far steadier.`);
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
