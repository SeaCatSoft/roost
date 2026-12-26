/* =============================================================================
   Roost — daily check
   Talks straight to Supabase. Row-level security decides what comes back, so
   there is no server in between and nothing here to trust.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, banner, phaseForDay, loadOpenCycle,
  myRole, canEdit, lockForViewer
} from './db.js';
import { nextWeighIn, ageText } from './rossguide.js';

const screens = {
  setup: $('setupScreen'),
  auth:  $('authScreen'),
  app:   $('appScreen')
};

function show(name) {
  Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== name; });
}

/* ---------- Guard against an unconfigured deploy ------------------------- */
if (!isConfigured) {
  show('setup');
  throw new Error('Supabase is not configured — see app/config.js');
}

const showAuthError = (m) => banner($('authError'), $('authErrorText'), m);
const showAppError  = (m) => banner($('appError'),  $('appErrorText'),  m);

/* ---------- Form state --------------------------------------------------- */
const state = {
  cycle: null,
  dayNumber: null,
  session: 'DAY',
  existing: null,
  water: 'OK',
  litter: 'Dry',
  health: 'Normal',
  bagOpened: false,
  // Bedding laid (035). beddingOn: the farm logs bedding on the daily check.
  beddingOn: false, bedLaid: false, bedKind: 'top_up', bedStock: null,
  // Water amount (039): 'off', 'meter' or 'litres'; lastMeter: the reading
  // before this check, to work out litres and catch a typo.
  waterMode: 'off', lastMeter: null
};

/* ---------- Auth --------------------------------------------------------- */
$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showAuthError(null);

  const btn = $('signInBtn');
  btn.disabled = true;
  btn.textContent = 'Signing in…';

  const { error } = await db.auth.signInWithPassword({
    email: $('email').value.trim(),
    password: $('password').value
  });

  btn.disabled = false;
  btn.textContent = 'Sign in';

  if (error) {
    showAuthError(
      error.message === 'Invalid login credentials'
        ? 'That email and password combination was not recognised.'
        : error.message
    );
    return;
  }
  boot();
});

$('signOutBtn').addEventListener('click', async () => {
  await db.auth.signOut();
  show('auth');
});

/* ---------- Segmented controls ------------------------------------------ */
document.querySelectorAll('[data-segment]').forEach((seg) => {
  const key = seg.getAttribute('data-segment');
  seg.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    seg.querySelectorAll('button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b === btn));
    });
    state[key] = btn.getAttribute('data-value');
  });
});

/* Days 1-14 are checked twice. Choosing a session reloads whatever was already
   recorded for it, so switching between morning and afternoon shows each one's
   own figures rather than carrying the other's across. */
document.querySelectorAll('[data-segment="session"] button').forEach((btn) => {
  btn.addEventListener('click', async () => {
    document.querySelectorAll('[data-segment="session"] button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b === btn)));
    state.session = btn.getAttribute('data-value');
    resetForm();
    await loadExistingCheck();
    await setupWater();
  });
});

function resetForm() {
  $('mortality').value = 0;
  $('culls').value = 0;
  $('temp').value = '';
  $('notes').value = '';
  $('waterAmount').value = '';
  setSegment('water', 'OK');
  setSegment('litter', 'Dry');
  setSegment('health', 'Normal');
  $('alreadySaved').hidden = true;
  $('saveBtn').textContent = "Save today's check";
}

function setSegment(key, value) {
  if (!value) return;
  state[key] = value;
  const seg = document.querySelector(`[data-segment="${key}"]`);
  if (!seg) return;
  seg.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === value));
  });
}

/* ---------- Steppers ----------------------------------------------------- */
document.querySelectorAll('[data-step]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = $(btn.getAttribute('data-step'));
    const delta = parseInt(btn.getAttribute('data-delta'), 10);
    // Most counts can fall to zero; a bag count cannot, because the switch
    // being on already means at least one was opened.
    const min = parseInt(btn.getAttribute('data-min'), 10) || 0;
    // Number, not parseInt: bedding goes down in half bags too.
    input.value = Math.max(min, (Number(input.value) || 0) + delta);
  });
});

/* ---------- Bag switch --------------------------------------------------- */
$('bagSwitch').addEventListener('click', () => {
  state.bagOpened = !state.bagOpened;
  $('bagSwitch').setAttribute('aria-checked', String(state.bagOpened));

  // The count only means anything while the switch is on. Reset it each time
  // so yesterday's four bags never ride along into a day that opened one.
  $('bagCountField').hidden = !state.bagOpened;
  if (state.bagOpened) {
    $('bags').value = '1';
    // Roost's best guess for today, pre-selected rather than left blank — it
    // is right most days, and the field stays a normal select the rest of
    // the time the flock is actually mid-changeover.
    $('bagPhase').value = phaseForDay(state.dayNumber);
    $('bagPhaseHint').textContent = `Guessed from day ${state.dayNumber}. Change it if this bag was something else.`;
  }
});

/* ---------- Bedding switch (035) ------------------------------------------ */
$('bedSwitch').addEventListener('click', () => {
  state.bedLaid = !state.bedLaid;
  $('bedSwitch').setAttribute('aria-checked', String(state.bedLaid));
  $('bedFields').hidden = !state.bedLaid;
  if (state.bedLaid) {
    $('bedBags').value = '1';
    setSegment('bedKind', 'top_up');
  }
});

/* Shown only once 035 is in and the farm has it on. The store's figure goes
   in the hint, so someone laying the last bag knows to say so. */
async function loadBedding() {
  const farm = await db.from('farms').select('*').order('id').limit(1);
  const f = farm.data && farm.data[0];
  const stock = f
    ? await db.from('v_bedding_stock').select('on_hand, cost_per_bag').eq('farm_id', f.id)
    : { error: true };
  state.beddingOn = !stock.error && !!f && f.track_bedding !== false;
  state.waterMode = (f && f.water_tracking) || 'off';
  await setupWater();
  $('beddingBlock').hidden = !state.beddingOn;
  if (!state.beddingOn) return;
  const row = (stock.data || [])[0];
  state.bedStock = row ? Number(row.on_hand) : null;
  if (state.bedStock !== null) {
    const n = state.bedStock;
    $('bedHint').textContent = `${n % 1 ? n.toFixed(1) : n} bag${n === 1 ? '' : 's'} in the bedding store. ` +
      'Each bag laid comes out of it and is costed to this flock.';
  }
}

/* ---------- Water amount (039) --------------------------------------------- */
/* A meter reading, or the litres used since the last check, when the farm
   records water (Health). The hint gives the last reading, and once a new
   one is typed, the litres it means. */
async function setupWater() {
  const on = state.waterMode === 'meter' || state.waterMode === 'litres';
  $('waterAmountField').hidden = !on;
  if (!on) return;
  const meter = state.waterMode === 'meter';
  $('waterAmountLabel').textContent = meter ? 'Water meter reading' : 'Water used since the last check (litres)';
  state.lastMeter = null;
  if (meter) {
    const { data } = await db.from('daily_checks').select('day_number, session, water_meter')
      .eq('cycle_id', state.cycle.id).not('water_meter', 'is', null);
    const rank = { AM: 1, DAY: 1, PM: 2 };
    const mine = [state.dayNumber, rank[state.session] || 1];
    const before = (data || []).filter((r) => r.day_number < mine[0] ||
      (r.day_number === mine[0] && (rank[r.session] || 1) < mine[1]))
      .sort((a, b) => a.day_number - b.day_number || (rank[a.session] || 1) - (rank[b.session] || 1));
    state.lastMeter = before.length ? before[before.length - 1] : null;
  }
  // The saved check may have loaded before the farm's setting did.
  const ex = state.existing;
  if (ex && $('waterAmount').value === '') {
    const v = meter ? ex.water_meter : ex.water_litres;
    if (v != null) $('waterAmount').value = v;
  }
  waterHint();
}
function waterHint() {
  const h = $('waterAmountHint');
  if (state.waterMode !== 'meter') { h.textContent = 'Count buckets or tank refills if there is no meter.'; return; }
  const v = $('waterAmount').value;
  const last = state.lastMeter;
  if (!last) { h.textContent = 'The first reading. Litres show from the next one.'; return; }
  const lastTxt = `Last reading ${Number(last.water_meter).toLocaleString('en-US')} on day ${last.day_number}`;
  if (v === '') { h.textContent = `${lastTxt}.`; return; }
  const used = Number(v) - Number(last.water_meter);
  h.textContent = used >= 0
    ? `${lastTxt}: ${used.toLocaleString('en-US', { maximumFractionDigits: 1 })} litres since.`
    : `${lastTxt} — this is lower. Check the number.`;
}
$('waterAmount').addEventListener('input', waterHint);

/* ---------- Weigh-in days (Ross) ------------------------------------------ */
/* A reminder when Ross would weigh today (day-old, 7, 14, 21 days, weekly,
   and just before the sale) and it has not been done; and, in the first
   days, a prompt for the chick start. Says nothing on other days. */
async function loadWeighDue() {
  const box = $('weighDue');
  box.textContent = '';
  const [samples, start] = await Promise.all([
    db.from('sample_weights').select('day_number').eq('cycle_id', state.cycle.id),
    db.from('chick_starts').select('chick_weight_g').eq('cycle_id', state.cycle.id).maybeSingle()
  ]);
  const startOn = !start.error;
  const startDone = !startOn || !!(start.data && start.data.chick_weight_g);
  const due = nextWeighIn(state.dayNumber, (samples.data || []).map((s) => s.day_number),
    state.cycle.target_sale_age, startDone);
  if (!due || due.day > state.dayNumber) return;

  const el = document.createElement('div');
  el.className = 'banner banner--warn';
  el.style.marginTop = '1rem';
  el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 4v16M4 8h16"/><path d="M7 8l-3 7h6zM17 8l-3 7h6z"/></svg><div></div>';
  el.lastChild.textContent = due.day === 1
    ? 'Chick start: weigh 3 boxes of chicks one by one, count any dead on arrival, and check crop fill. '
    : `Weigh-in ${due.day < state.dayNumber ? 'overdue' : 'today'}: Ross weighs at ${ageText(due.day)} — ${due.reason}. `;
  const a = document.createElement('a');
  a.href = 'weights.html';
  a.textContent = due.day === 1 ? 'Record it on Weights' : 'Weigh now';
  a.style.textDecoration = 'underline';
  el.lastChild.appendChild(a);
  box.appendChild(el);
}

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }

  show('app');
  showAppError(null);

  try {
    state.cycle = await loadOpenCycle();
  } catch (e) {
    showAppError(e.message);
    return;
  }

  state.dayNumber = Math.max(1, daysBetween(state.cycle.placed_on, today()) + 1);

  $('cycleLabel').textContent = state.cycle.label;
  $('dayNumber').textContent = `Day ${state.dayNumber}`;
  $('dayOf').textContent = `of ${state.cycle.target_sale_age}`;

  // Brooding gets two checks a day; grow-out gets one.
  const twice = state.dayNumber <= 14;
  $('sessionField').hidden = !twice;

  if (twice) {
    // Default to whichever half of the day it is, rather than making someone
    // choose the obvious thing every time.
    state.session = new Date().getHours() < 12 ? 'AM' : 'PM';
    document.querySelectorAll('[data-segment="session"] button').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === state.session)));
    $('sessionHint').textContent =
      'The first fortnight is checked twice a day. Both are recorded separately.';
  } else {
    state.session = 'DAY';
  }

  await Promise.all([loadProgress(), loadExistingCheck(), loadBedding(), loadWeighDue()]);

  if (!canEdit(await myRole())) {
    lockForViewer($('checkForm'), 'You have view-only access. Today\'s figures are shown, but cannot be changed.');
  }
}

async function loadProgress() {
  const { data, error } = await db
    .from('v_cycle_progress')
    .select('birds_alive, mortality_to_date, bags_opened')
    .eq('cycle_id', state.cycle.id)
    .maybeSingle();

  if (error || !data) return;

  $('birdsAlive').textContent = Number(data.birds_alive).toLocaleString('en-US');
  $('mortalityPct').textContent =
    data.mortality_to_date == null ? '0%' : `${(data.mortality_to_date * 100).toFixed(1)}%`;
  $('bagsOpened').textContent = data.bags_opened ?? 0;
}

// Re-opening the app on the same day shows what was already entered, so a
// second visit edits the record rather than silently creating a conflict.
async function loadExistingCheck() {
  const { data, error } = await db
    .from('daily_checks')
    .select('*')
    .eq('cycle_id', state.cycle.id)
    .eq('day_number', state.dayNumber)
    .eq('session', state.session)
    .maybeSingle();

  if (error) return;

  $('checkHeading').textContent =
    new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

  if (!data) { state.existing = null; return; }

  state.existing = data;
  $('alreadySaved').hidden = false;
  $('mortality').value = data.mortality ?? 0;
  $('culls').value = data.culls ?? 0;
  $('temp').value = data.house_temp_c ?? '';
  $('notes').value = data.notes ?? '';
  setSegment('water', data.water);
  setSegment('litter', data.litter);
  setSegment('health', data.health);
  if (state.waterMode === 'meter' && data.water_meter != null) $('waterAmount').value = data.water_meter;
  if (state.waterMode === 'litres' && data.water_litres != null) $('waterAmount').value = data.water_litres;
  waterHint();
  $('saveBtn').textContent = 'Update today\'s check';
}

/* ---------- Save --------------------------------------------------------- */
$('checkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  showAppError(null);

  const btn = $('saveBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';

  const { data: { session } } = await db.auth.getSession();

  const row = {
    cycle_id: state.cycle.id,
    day_number: state.dayNumber,
    session: state.session,
    checked_on: today(),
    mortality: parseInt($('mortality').value, 10) || 0,
    culls: parseInt($('culls').value, 10) || 0,
    water: state.water,
    litter: state.litter,
    health: state.health,
    house_temp_c: $('temp').value === '' ? null : Number($('temp').value),
    notes: $('notes').value.trim() || null,
    recorded_by: session?.user?.id ?? null
  };

  // Water amount (039), only when the farm records it — before 039 the
  // columns are not there to send.
  if (state.waterMode === 'meter' || state.waterMode === 'litres') {
    const raw = $('waterAmount').value.trim();
    const v = raw === '' ? null : Number(raw);
    if (v != null && !(v >= 0)) {
      btn.disabled = false; btn.textContent = 'Save today\'s check';
      showAppError('The water figure should be a number, 0 or more.');
      return;
    }
    if (state.waterMode === 'meter' && v != null && state.lastMeter && v < Number(state.lastMeter.water_meter)) {
      btn.disabled = false; btn.textContent = 'Save today\'s check';
      showAppError(`The meter reading is lower than the last one (${Number(state.lastMeter.water_meter).toLocaleString('en-US')} on day ${state.lastMeter.day_number}). Check the number — a meter only counts up.`);
      return;
    }
    row[state.waterMode === 'meter' ? 'water_meter' : 'water_litres'] = v;
  }

  // One row per cycle-day: a second save the same day updates rather than
  // duplicating, which is what the unique constraint expects.
  const { error } = await db
    .from('daily_checks')
    .upsert(row, { onConflict: 'cycle_id,day_number,session' });

  if (error) {
    btn.disabled = false;
    btn.textContent = 'Save today\'s check';
    // The mortality guard in the database raises a readable message; surface it.
    showAppError(error.message);
    return;
  }

  if (state.bagOpened) {
    const bags = Math.max(1, parseInt($('bags').value, 10) || 1);
    // Roost's guess pre-fills this field; whatever it reads now — guessed or
    // corrected — is what actually went into the feeders today.
    const phase = $('bagPhase').value || phaseForDay(state.dayNumber);

    // One row per bag, never one row carrying a quantity: every figure in the
    // app counts these rows (v_cycle_summary, the feed dashboard), so a
    // quantity column would be invisible to all of them.
    const { error: bagErr } = await db.from('feed_bag_openings').insert(
      Array.from({ length: bags }, () => ({
        cycle_id: state.cycle.id,
        opened_on: today(),
        phase
      }))
    );

    if (bagErr) {
      showAppError(`Check saved, but the ${bags === 1 ? 'bag was' : 'bags were'} not recorded: ${bagErr.message}`);
    }

    state.bagOpened = false;
    $('bagSwitch').setAttribute('aria-checked', 'false');
    $('bagCountField').hidden = true;
    $('bags').value = '1';
  }

  if (state.beddingOn && state.bedLaid) {
    const bags = Number($('bedBags').value);
    if (!(bags > 0) || (bags * 2) % 1) {
      showAppError('Check saved, but the bedding was not: enter the bags laid in whole or half bags.');
    } else {
      const { error: bedErr } = await db.from('bedding_uses').insert({
        cycle_id: state.cycle.id, used_on: today(), bags, kind: state.bedKind || 'top_up'
      });
      if (bedErr) {
        showAppError(`Check saved, but the bedding was not recorded: ${bedErr.message}`);
      } else {
        state.bedLaid = false;
        $('bedSwitch').setAttribute('aria-checked', 'false');
        $('bedFields').hidden = true;
        await loadBedding();
      }
    }
  }

  btn.disabled = false;
  btn.textContent = 'Saved';
  $('alreadySaved').hidden = false;

  await Promise.all([loadProgress(), loadExistingCheck()]);

  setTimeout(() => { btn.textContent = 'Update today\'s check'; }, 1600);
});

/* ---------- Go ----------------------------------------------------------- */
db.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_OUT') show('auth');
});

boot();
