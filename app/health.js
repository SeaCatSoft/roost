/* =============================================================================
   Roost — health: the catch countdown, treatments, the health plan, water

   From the Ross Broiler Management Handbook (2025):
     * treatments and their withdrawal periods — no bird is sold for meat
       until every medicine's withdrawal has passed (039);
     * the pre-catch steps: 23 hours of light for 3 days, feed off 8–12 hours
       before processing, water on until the catch (039);
     * water as the early warning: litres a day and litres per kg of feed (039).
   The health plan is health_tasks (001), seeded with each cycle and shown
   here for the first time. Before 039 only the plan shows.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, banner, loadOpenCycle,
  myRole, canEdit, lockForViewer
} from './db.js';
import {
  waterSummary, catchPlan, TREATMENT_KINDS, ROUTES
} from './rossguide.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const state = {
  cycle: null, farm: null, role: null, editable: false, on039: false,
  isContract: false, catchAt: null, saleOn: null, todayDay: 1,
  treatments: [], tasks: [], water: [], feedKg: new Map(), birdsAlive: null, tempAvg: null,
  kind: 'medication', waterMode: 'off'
};

const fmt = (n, d = 0) =>
  Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const niceDate = (iso) => new Date(`${iso}T12:00:00`)
  .toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const dayOf = (iso) => daysBetween(state.cycle.placed_on, iso) + 1;

/* A row: label, value (with a verdict mark), and an optional note — the
   check-row styling from the chick start. */
function row(label, val, verdict, note, extra) {
  const el = document.createElement('div');
  el.className = 'check-row';
  const l = document.createElement('span'); l.className = 'check-row__label'; l.textContent = label;
  const v = document.createElement('span');
  v.className = `check-row__val${verdict ? ` is-${verdict}` : ''}`; v.textContent = val;
  el.append(l, v);
  if (note) { const n = document.createElement('span'); n.className = 'check-row__note'; n.textContent = note; el.appendChild(n); }
  if (extra) el.appendChild(extra);
  return el;
}
function smallBtn(text, onClick) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'btn btn--glass'; b.setAttribute('data-press', '');
  b.style.cssText = 'grid-column:1/-1;justify-self:start;min-height:34px;padding:.3rem .8rem;font-size:.8rem;margin-top:.25rem';
  b.textContent = text; b.addEventListener('click', onClick);
  return b;
}

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  try { state.cycle = await loadOpenCycle(); }
  catch (e) { showError(e.message); return; }
  $('cycleLabel').textContent = state.cycle.label;

  state.role = await myRole();
  state.editable = canEdit(state.role);
  state.saleOn = addDays(state.cycle.placed_on, state.cycle.target_sale_age - 1);
  state.todayDay = Math.max(1, dayOf(today()));

  // 039's columns: when they are missing, only the health plan shows.
  const extra = await db.from('cycles').select('farm_id, contract_id, catch_at').eq('id', state.cycle.id).maybeSingle();
  state.on039 = !extra.error;
  let farmId = extra.data?.farm_id;
  if (!state.on039) {
    const f = await db.from('cycles').select('farm_id').eq('id', state.cycle.id).maybeSingle();
    farmId = f.data?.farm_id;
  } else {
    state.isContract = !!extra.data?.contract_id;
    state.catchAt = extra.data?.catch_at || null;
  }
  if (farmId != null) {
    const f = await db.from('farms').select('*').eq('id', farmId).maybeSingle();
    state.farm = f.data || null;
  }
  $('needs039').hidden = state.on039;

  await Promise.all([loadTasks(), state.on039 ? loadTreatments() : null, state.on039 ? loadWater() : null]);
  render();

  if (!state.editable) {
    lockForViewer(document.querySelector('.app-shell'),
      'You have view-only access. The health records are shown, but cannot be changed.');
  }
}

async function loadTasks() {
  const { data, error } = await db.from('health_tasks')
    .select('id, day_number, category, task, completed_on, notes')
    .eq('cycle_id', state.cycle.id).order('day_number');
  if (error) { showError(`Could not load the health plan: ${error.message}`); return; }
  state.tasks = data || [];
}

async function loadTreatments() {
  const { data, error } = await db.from('v_treatments').select('*')
    .eq('cycle_id', state.cycle.id).order('started_on');
  if (error) { showError(`Could not load treatments: ${error.message}`); return; }
  state.treatments = data || [];
}

async function loadWater() {
  const [water, bags, a, prog, temps] = await Promise.all([
    db.from('v_water_daily').select('day_number, litres_per_day, meter_went_back').eq('cycle_id', state.cycle.id).order('day_number'),
    db.from('feed_bag_openings').select('opened_on').eq('cycle_id', state.cycle.id),
    db.from('cycle_assumptions').select('bag_size_kg').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('v_cycle_progress').select('birds_alive').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('daily_checks').select('day_number, house_temp_c').eq('cycle_id', state.cycle.id)
      .gte('day_number', Math.max(1, state.todayDay - 7))
  ]);
  state.water = water.data || [];
  const bagKg = Number(a.data?.bag_size_kg) || 30;
  state.feedKg = new Map();
  (bags.data || []).forEach((b) => {
    const d = dayOf(b.opened_on);
    state.feedKg.set(d, (state.feedKg.get(d) || 0) + bagKg);
  });
  state.birdsAlive = prog.data ? Number(prog.data.birds_alive) : Number(state.cycle.birds_placed);
  const t = (temps.data || []).map((r) => r.house_temp_c).filter((v) => v != null).map(Number);
  state.tempAvg = t.length ? t.reduce((x, y) => x + y, 0) / t.length : null;
  state.waterMode = state.farm?.water_tracking || 'off';
}

/* ---------- Render -------------------------------------------------------- */
function render() {
  renderHead();
  renderCatch();
  renderTreatments();
  renderTasks();
  renderWater();
}

function renderHead() {
  const left = daysBetween(today(), state.saleOn);
  $('saleDay').textContent = niceDate(state.saleOn).replace(/^\w+,?\s*/, '');
  $('saleSub').textContent = left > 1 ? `in ${left} days · day ${state.cycle.target_sale_age}`
    : left === 1 ? 'tomorrow' : left === 0 ? 'today' : `${-left} days ago`;

  if (!state.on039) { $('withdrawalStat').textContent = '—'; $('waterStat').textContent = '—'; return; }
  const clash = state.treatments.filter((t) => t.clashes_with_sale);
  const inW = state.treatments.filter((t) => t.clear_on > today());
  if (clash.length) {
    $('withdrawalStat').textContent = `▲ ${clash.length}`;
    $('withdrawalSub').textContent = 'not clear by sale day';
  } else if (inW.length) {
    const last = inW.map((t) => t.clear_on).sort().pop();
    $('withdrawalStat').textContent = 'Clear';
    $('withdrawalSub').textContent = `from ${niceDate(last)}`;
  } else {
    $('withdrawalStat').textContent = 'Clear';
    $('withdrawalSub').textContent = state.treatments.length ? 'nothing in withdrawal' : 'no treatments logged';
  }

  const w = waterSummary(state.water, state.feedKg, state.birdsAlive, state.tempAvg);
  if (w) {
    $('waterStat').textContent = `${fmt(w.litres)} L`;
    $('waterSub').textContent = `day ${w.lastDay}` + (w.change != null ? ` · ${w.change >= 0 ? '+' : '−'}${fmt(Math.abs(w.change))}%` : '');
  } else {
    $('waterStat').textContent = '—';
    $('waterSub').textContent = state.waterMode === 'off' ? 'not recorded' : 'none yet';
  }
}

/* The countdown, from a week before the sale; before that, one line. */
function renderCatch() {
  $('catchPanel').hidden = !state.on039;
  if (!state.on039) return;
  const left = daysBetween(today(), state.saleOn);
  const who = state.isContract ? 'pickup' : 'catch';
  $('catchTitle').textContent = state.isContract ? 'Getting ready for the pickup' : 'Getting ready for the catch';
  $('catchAtLabel').textContent = state.isContract ? 'When the pickup starts' : 'When catching starts';
  const steps = catchPlan(state.saleOn, state.catchAt, state.isContract);
  const wrap = $('catchSteps');
  wrap.textContent = '';

  if (left > 10) {
    $('catchIntro').textContent = `The ${who} is planned for ${niceDate(state.saleOn)}, day ${state.cycle.target_sale_age}. ` +
      'The countdown starts a week before, and shows on the home screen.';
    $('catchTimeField').hidden = true;
    return;
  }
  $('catchTimeField').hidden = false;
  $('catchIntro').textContent = left >= 0
    ? `The ${who} is planned for ${niceDate(state.saleOn)}${left ? `, in ${left} day${left === 1 ? '' : 's'}` : ', today'}. Ross's steps:`
    : `The sale day, ${niceDate(state.saleOn)}, has passed. Change it on Assumptions if the flock is staying longer.`;

  const clash = state.treatments.filter((t) => t.clashes_with_sale);
  steps.forEach((s) => {
    const when = s.on < today() ? 'done' : s.on === today() ? 'Today' : niceDate(s.on);
    let verdict = s.on === today() ? 'bad' : null;
    let note = s.text;
    if (s.key === 'withdrawal') {
      verdict = clash.length ? 'bad' : 'good';
      note = clash.length
        ? `${clash.map((t) => `${t.product} is clear from ${niceDate(t.clear_on)}`).join('; ')} — after the sale day. Move the sale, or check the label with your vet.`
        : (state.treatments.length ? 'Every treatment logged is clear by the sale day.' : 'No treatments logged for this flock.');
    }
    const val = s.key === 'withdrawal' ? (clash.length ? 'Not clear' : 'All clear')
      : s.on < today() ? `${niceDate(s.on)} · passed` : when;
    const el = row(s.title, val, verdict, note);
    if (s.on < today() && s.key !== 'withdrawal') el.style.opacity = '.6';
    if (s.href) {
      const a = document.createElement('a'); a.href = s.href; a.textContent = 'Open Weights';
      a.className = 'check-row__note'; a.style.textDecoration = 'underline';
      el.appendChild(a);
    }
    wrap.appendChild(el);
  });

  if (state.catchAt) {
    const d = new Date(state.catchAt);
    const p = (x) => String(x).padStart(2, '0');
    $('catchAt').value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  $('catchSaveBtn').hidden = !state.editable;
}

function renderTreatments() {
  $('treatPanel').hidden = !state.on039;
  if (!state.on039) return;
  const wrap = $('treatList');
  wrap.textContent = '';
  if (!state.treatments.length) {
    const p = document.createElement('p'); p.className = 'caption';
    p.textContent = 'Nothing logged yet.';
    wrap.appendChild(p);
  }
  state.treatments.forEach((t) => {
    const first = dayOf(t.started_on), last = dayOf(t.last_given_on);
    const days = first === last ? `Day ${first}` : `Days ${first}–${last}`;
    let val, verdict;
    if (t.clashes_with_sale) { val = `Clear ${niceDate(t.clear_on)}`; verdict = 'bad'; }
    else if (t.clear_on > today()) { val = `Withdrawal to ${niceDate(addDays(t.clear_on, -1))}`; verdict = null; }
    else { val = 'Clear'; verdict = 'good'; }
    const bits = [days, ROUTES[t.route] || null, t.dose, t.reason ? `for ${t.reason}` : null,
      t.withdrawal_days ? `${t.withdrawal_days}-day withdrawal` : 'no withdrawal'].filter(Boolean);
    let note = bits.join(' · ');
    if (t.clashes_with_sale) note += `. Not clear until after the sale day (${niceDate(t.sale_on)}).`;
    if (t.notes) note += `. ${t.notes}`;
    const del = state.editable ? smallBtn('Remove', () => removeTreatment(t)) : null;
    wrap.appendChild(row(`${t.product} · ${TREATMENT_KINDS[t.kind] || t.kind}`, val, verdict, note, del));
  });
  if (!$('tStart').value) $('tStart').value = today();
  $('treatBox').hidden = !state.editable;
  updateClearHint();
}

function renderTasks() {
  const wrap = $('taskList');
  wrap.textContent = '';
  if (!state.tasks.length) {
    const p = document.createElement('p'); p.className = 'caption';
    p.textContent = 'No jobs planned for this flock.';
    wrap.appendChild(p);
  }
  state.tasks.forEach((k) => {
    const done = !!k.completed_on;
    const overdue = !done && k.day_number < state.todayDay;
    const val = done ? `Done ${niceDate(k.completed_on)}` : overdue ? 'Overdue'
      : k.day_number === state.todayDay ? 'Today' : `Day ${k.day_number}`;
    const btn = state.editable ? smallBtn(done ? 'Not done' : 'Mark done', () => toggleTask(k)) : null;
    const el = row(`Day ${k.day_number} · ${k.category}: ${k.task}`, val,
      done ? 'good' : overdue || k.day_number === state.todayDay ? 'bad' : null, k.notes || '', btn);
    if (done) el.style.opacity = '.7';
    wrap.appendChild(el);
  });
  $('taskBox').hidden = !state.editable;
  if (!$('kDay').value) $('kDay').value = state.todayDay;
}

function renderWater() {
  $('waterPanel').hidden = !state.on039;
  if (!state.on039) return;
  const owner = state.role === 'owner';
  $('waterSetting').hidden = !owner;
  setSeg('waterMode', state.waterMode);

  const notes = $('waterNotes'), list = $('waterDays');
  notes.textContent = ''; list.textContent = '';
  const w = waterSummary(state.water, state.feedKg, state.birdsAlive, state.tempAvg);
  if (!w) {
    const p = document.createElement('p'); p.className = 'caption'; p.style.marginTop = '.5rem';
    p.textContent = state.waterMode === 'off'
      ? (owner ? 'Water isn\'t recorded yet. Turn it on below and it appears on the daily check.' : 'Water isn\'t recorded on this farm.')
      : 'No water recorded yet. It shows here after two meter readings, or the first litres entered.';
    list.appendChild(p);
    return;
  }
  w.notes.forEach((t) => {
    const b = document.createElement('div');
    b.className = 'banner banner--warn'; b.style.marginTop = '.75rem';
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 8.5v5M12 17h.01"/><circle cx="12" cy="12" r="9.5"/></svg><div></div>';
    b.lastChild.textContent = t;
    notes.appendChild(b);
  });
  const ratioText = w.ratio != null
    ? `${w.ratio.toFixed(1)} L per kg of feed over the last 7 days. Ross: about ${w.expected[0].toFixed(1)}–${w.expected[1].toFixed(1)}` +
      (state.tempAvg != null ? ` at the ${fmt(state.tempAvg)}°C recorded in the house.` : ' at 21°C; more in hotter weather (record the house temperature for a closer figure).')
    : 'Litres per kg of feed shows once there are 3 days of water and the feed bags opened.';
  list.appendChild(row('Water to feed', w.ratio != null ? `${w.ratio.toFixed(1)} : 1` : '—',
    w.ratio == null ? null : (w.ratio < w.expected[0] * 0.85 || w.ratio > w.expected[1] * 1.5) ? 'bad' : 'good', ratioText));
  if (w.per1000 != null) list.appendChild(row('Per 1,000 birds', `${fmt(w.per1000)} L a day`, null, `On day ${w.lastDay}, with ${fmt(state.birdsAlive)} birds.`));
  w.days.slice(-7).reverse().forEach((d) => {
    const odd = state.water.find((r) => Number(r.day_number) === d.day && r.meter_went_back);
    list.appendChild(row(`Day ${d.day}`, `${fmt(d.litres)} L`, null,
      odd ? 'The meter reading went down on this day — check the numbers on the daily check.' : ''));
  });
}

/* ---------- Segments ------------------------------------------------------ */
function setSeg(key, value) {
  document.querySelectorAll(`[data-segment="${key}"] button`).forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.value === value)));
}
document.querySelectorAll('[data-segment="tKind"] button').forEach((b) => b.addEventListener('click', () => {
  state.kind = b.dataset.value; setSeg('tKind', state.kind);
  if (state.kind === 'vaccine' || state.kind === 'vitamin') $('tWithdrawal').value = $('tWithdrawal').value || '0';
}));
document.querySelectorAll('[data-segment="waterMode"] button').forEach((b) => b.addEventListener('click', async () => {
  const mode = b.dataset.value;
  if (mode === state.waterMode || !state.farm) return;
  showError(null);
  const { error } = await db.from('farms').update({ water_tracking: mode }).eq('id', state.farm.id);
  if (error) { showError(`Could not change the water setting: ${error.message}`); return; }
  state.waterMode = mode; state.farm.water_tracking = mode;
  setSeg('waterMode', mode);
  $('waterModeHint').textContent = mode === 'off' ? 'Water amounts are no longer asked for on the daily check.'
    : mode === 'meter' ? 'The daily check now asks for the meter reading. Read it at the same time each day.'
    : 'The daily check now asks for the litres used since the last check.';
  renderHead(); renderWater();
}));

/* ---------- Treatments ---------------------------------------------------- */
function updateClearHint() {
  const start = $('tStart').value;
  const days = Number($('tDays').value) || 1;
  const w = Number($('tWithdrawal').value) || 0;
  if (!start) return;
  const clear = addDays(start, days - 1 + w + 1);
  const late = clear > state.saleOn;
  $('tClearHint').textContent = (w ? `Clear from ${niceDate(clear)}` : 'No withdrawal period') +
    (late ? ` — after the sale day (${niceDate(state.saleOn)}).` : w ? `, before the sale day (${niceDate(state.saleOn)}).` : '.') +
    ' The withdrawal period is on the label.';
  $('tClearHint').style.color = late ? 'var(--warn)' : '';
}
['tStart', 'tDays', 'tWithdrawal'].forEach((id) => $(id).addEventListener('input', updateClearHint));

$('tSaveBtn').addEventListener('click', async () => {
  showError(null);
  const product = $('tProduct').value.trim();
  const days = Number($('tDays').value);
  const w = $('tWithdrawal').value === '' ? 0 : Number($('tWithdrawal').value);
  const cost = $('tCost').value === '' ? null : Number($('tCost').value);
  if (!product) { showError('Enter the product name.'); return; }
  if (!$('tStart').value) { showError('Enter the first day it was given.'); return; }
  if (!(Number.isInteger(days) && days >= 1 && days <= 60)) { showError('Days given is a whole number from 1 to 60.'); return; }
  if (!(Number.isInteger(w) && w >= 0 && w <= 365)) { showError('The withdrawal period is a whole number of days, 0 or more.'); return; }
  if (cost != null && !(cost >= 0)) { showError('The cost should be a number, 0 or more.'); return; }

  const btn = $('tSaveBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('treatments').insert({
    cycle_id: state.cycle.id, kind: state.kind, product,
    reason: $('tReason').value.trim() || null, route: $('tRoute').value,
    started_on: $('tStart').value, days_given: days, withdrawal_days: w,
    dose: $('tDose').value.trim() || null, notes: $('tNotes').value.trim() || null
  });
  let costErr = null;
  if (!error && cost) {
    const r = await db.from('cost_lines').insert({
      farm_id: state.farm?.id, cycle_id: state.cycle.id, category: 'medication',
      amount: cost, incurred_on: $('tStart').value, notes: product
    });
    costErr = r.error;
  }
  btn.disabled = false; btn.textContent = 'Save treatment';
  if (error) { showError(error.message); return; }
  ['tProduct', 'tReason', 'tDose', 'tNotes', 'tCost'].forEach((id) => { $(id).value = ''; });
  $('tDays').value = '1'; $('tWithdrawal').value = '0';
  $('treatBox').open = false;
  await loadTreatments();
  renderHead(); renderCatch(); renderTreatments();
  if (costErr) showError(`Treatment saved, but the cost was not added to Expenses: ${costErr.message}`);
});

async function removeTreatment(t) {
  if (!confirm(`Remove ${t.product} from this flock's treatments? A cost in Expenses stays there.`)) return;
  const { error } = await db.from('treatments').delete().eq('id', t.id);
  if (error) { showError(error.message); return; }
  await loadTreatments();
  renderHead(); renderCatch(); renderTreatments();
}

/* ---------- Health plan --------------------------------------------------- */
async function toggleTask(k) {
  showError(null);
  const { error } = await db.from('health_tasks')
    .update({ completed_on: k.completed_on ? null : today() }).eq('id', k.id);
  if (error) { showError(error.message); return; }
  await loadTasks();
  renderTasks();
}

$('kSaveBtn').addEventListener('click', async () => {
  showError(null);
  const day = Number($('kDay').value);
  const task = $('kTask').value.trim();
  if (!(Number.isInteger(day) && day >= 1)) { showError('The day is a whole number, 1 or more.'); return; }
  if (!task) { showError('Describe the job.'); return; }
  const { error } = await db.from('health_tasks').insert({
    cycle_id: state.cycle.id, day_number: day, category: $('kCategory').value, task
  });
  if (error) { showError(error.message); return; }
  $('kTask').value = '';
  $('taskBox').open = false;
  await loadTasks();
  renderTasks();
});

/* ---------- Catch time ---------------------------------------------------- */
$('catchSaveBtn').addEventListener('click', async () => {
  showError(null);
  const v = $('catchAt').value;
  const at = v ? new Date(v).toISOString() : null;
  const { error } = await db.rpc('set_catch_time', { p_cycle_id: state.cycle.id, p_at: at });
  if (error) { showError(error.message); return; }
  state.catchAt = at;
  renderCatch();
  $('catchHint').textContent = at ? 'Saved. The feed-off times above use it.' : 'Cleared.';
});

boot();
