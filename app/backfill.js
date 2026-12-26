/* =============================================================================
   Roost — backfill
   Enter the days you already have on paper, so the forecasts have history to
   work from.

   Two ways in:
     - The grid: deaths, culls, feed bags and bedding bags for every day at
       once — quick, for copying a paper sheet across. The column headings
       stay pinned at the top however far down the days go.
     - A day, in full: tap the day and it opens on its own, clearly marked as
       a backfill for that cycle day and date, with everything the daily
       check records — feed type, bedding (fresh bed or top-up), water,
       litter, health, temperature and notes. It saves on its own.

   Nobody remembers what the litter was like on day 12, so anything not on
   paper can be left as "Not recorded". An invented value is worse than an
   honest gap.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, dateForDay, formatShortDate,
  banner, phaseForDay, loadOpenCycle, myRole, canEdit, lockForViewer
} from './db.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (name) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== name; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showSheetError = (m) => banner($('sheetError'), $('sheetErrorText'), m);

if (!isConfigured) {
  show('setup');
  throw new Error('Supabase is not configured — see app/config.js');
}

const state = {
  cycle: null,
  lastDay: 1,
  readOnly: false,
  saved: new Map(),   // day -> the whole-day ('DAY') check, as the grid edits it
  checks: new Map(),  // day -> every check on that day, any session
  draft: new Map(),   // day -> unsaved grid edits
  bags: new Map(),    // day -> [{ id, phase }] feed bags already recorded, oldest first
  bedOn: false,       // the bedding store exists (035)
  uses: new Map(),    // day -> [{ id, bags, kind }] bedding laid
  sheet: null,        // the day open in full, and its edits
  waterMode: 'off'    // the farm records water: 'meter' or 'litres' (039)
};

const SESSION_NAME = { DAY: 'Whole day', AM: 'Morning', PM: 'Afternoon' };

const bedTotal = (day) => (state.uses.get(day) || []).reduce((n, u) => n + Number(u.bags), 0);
const fmtBags = (n) => (Number(n) % 1 ? Number(n).toFixed(1) : String(Number(n)));

/* What phase a day's bags are on file as, or Roost's best guess if none are
   recorded yet. A day is assumed uniform — every bag on it opened for the
   same feed — which is how it is entered here and everywhere else in Roost. */
function currentPhase(day) {
  const rows = state.bags.get(day);
  return (rows && rows.length) ? rows[0].phase : phaseForDay(day);
}

/* ---------- Load --------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }

  show('app');
  showError(null);

  try {
    state.cycle = await loadOpenCycle();
  } catch (e) {
    showError(e.message);
    return;
  }

  $('cycleLabel').textContent = state.cycle.label;

  // Never offer days that have not happened yet, and never past processing.
  const elapsed = daysBetween(state.cycle.placed_on, today()) + 1;
  state.lastDay = Math.max(1, Math.min(elapsed, state.cycle.target_sale_age));

  state.readOnly = !canEdit(await myRole());
  // Water amounts (039) go on the day sheet when the farm records them.
  const fc = await db.from('cycles').select('farm_id').eq('id', state.cycle.id).maybeSingle();
  if (fc.data) {
    const f = await db.from('farms').select('*').eq('id', fc.data.farm_id).maybeSingle();
    state.waterMode = (f.data && f.data.water_tracking) || 'off';
  }
  pinHeadings();
  await load();

  if (state.readOnly) {
    lockForViewer(document.querySelector('.app-shell'),
      'You have view-only access. Past days are shown, but cannot be filled in.');
  }
}

/* Everything on file for the flock. Unsaved grid edits are kept: saving one
   day in full must not throw away what is being typed into the others. */
async function load() {
  const [checks, bags, uses] = await Promise.all([
    db.from('daily_checks').select('*').eq('cycle_id', state.cycle.id),
    db.from('feed_bag_openings')
      .select('id, opened_on, phase')
      .eq('cycle_id', state.cycle.id)
      .order('id'),
    db.from('bedding_uses')
      .select('id, used_on, bags, kind')
      .eq('cycle_id', state.cycle.id)
      .order('id')
  ]);

  if (checks.error) { showError(`Could not load existing checks: ${checks.error.message}`); return; }

  state.saved.clear();
  state.checks.clear();
  state.bags.clear();
  state.uses.clear();

  (checks.data || []).forEach((r) => {
    if (!state.checks.has(r.day_number)) state.checks.set(r.day_number, []);
    state.checks.get(r.day_number).push(r);
    // The grid only ever edits the whole-day check — it has no way to ask
    // which half of the day a paper record covers. Days split into morning
    // and afternoon are opened in full instead.
    if (r.session === 'DAY') state.saved.set(r.day_number, r);
  });

  // Bag openings are stored one row per bag, by date; map them back onto day
  // numbers, since a day can have opened several.
  (bags.data || []).forEach((b) => {
    const day = daysBetween(state.cycle.placed_on, b.opened_on) + 1;
    if (!state.bags.has(day)) state.bags.set(day, []);
    state.bags.get(day).push({ id: b.id, phase: b.phase });
  });

  // Bedding laid (035). Before that migration the table is not there, and
  // the bedding column simply does not appear.
  state.bedOn = !uses.error;
  (uses.data || []).forEach((u) => {
    const day = daysBetween(state.cycle.placed_on, u.used_on) + 1;
    if (!state.uses.has(day)) state.uses.set(day, []);
    state.uses.get(day).push({ id: u.id, bags: Number(u.bags), kind: u.kind });
  });

  render();
}

/* The headings stick just under the app bar, whatever its height on this
   screen. */
function pinHeadings() {
  const bar = document.querySelector('.app-bar');
  const set = () => document.documentElement.style.setProperty('--bar-h', `${bar ? bar.offsetHeight : 0}px`);
  set();
  window.addEventListener('resize', set);
}

/* ---------- The grid ------------------------------------------------------ */
function render() {
  $('dayList').classList.toggle('day-list--bed', state.bedOn);
  $('bedHead').hidden = !state.bedOn;

  const rows = $('dayRows');
  rows.textContent = '';
  const frag = document.createDocumentFragment();

  for (let day = 1; day <= state.lastDay; day++) {
    const saved = state.saved.get(day);
    const draft = state.draft.get(day);
    const current = draft || saved;
    const split = (state.checks.get(day) || []).some((c) => c.session !== 'DAY');

    const row = document.createElement('div');
    row.className = 'day-row';
    if ((saved || split) && !draft) row.classList.add('is-saved');
    if (draft) row.classList.add('is-dirty');

    // The day itself opens it in full.
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'day-row__day';
    label.setAttribute('aria-label', `Open day ${day} in full`);
    const already = (state.bags.get(day) || []).length;
    const bagVal = draft ? draft.bag : (already || '');
    const sub = [formatShortDate(dateForDay(state.cycle.placed_on, day))];
    if (Number(bagVal) > 0) sub.push(draft?.phase || currentPhase(day));
    label.innerHTML =
      `<span class="day-row__n">Day ${day}<span class="day-row__open" aria-hidden="true">›</span></span>` +
      `<span class="day-row__date">${sub.join(' · ')}</span>`;
    label.addEventListener('click', () => openDay(day));

    let deaths, culls;
    if (split) {
      // Morning and afternoon counts live in two checks; one box here would
      // have to pick one. Shown as the day's total, edited in full.
      const total = (k) => (state.checks.get(day) || []).reduce((n, c) => n + (c[k] || 0), 0);
      deaths = readOnlyCell(total('mortality'), day);
      culls = readOnlyCell(total('culls'), day);
    } else {
      deaths = numberInput(day, 'mortality', current ? current.mortality : '');
      culls = numberInput(day, 'culls', current ? current.culls : '');
    }

    // A count, not a yes/no: a paper record can easily show three bags on one
    // day, and the number can be corrected either way.
    const bags = numberInput(day, 'bag', bagVal);
    if (already) bags.title = `${already} already recorded. Change this number to correct it.`;

    row.append(label, deaths, culls, bags);

    if (state.bedOn) {
      const have = bedTotal(day);
      const bedVal = draft && draft.bed != null ? draft.bed : (have || '');
      const bed = numberInput(day, 'bed', bedVal, true);
      if (have) bed.title = `${fmtBags(have)} bag${have === 1 ? '' : 's'} already recorded.`;
      row.appendChild(bed);
    }

    frag.appendChild(row);
  }

  rows.appendChild(frag);
  $('rowsLoading').hidden = true;
  $('dayList').hidden = false;
  refreshTotals();
}

const FIELD_LABEL = { mortality: 'Deaths', culls: 'Culls', bag: 'Feed bags opened', bed: 'Bedding bags laid' };

function numberInput(day, field, value, halves = false) {
  const input = document.createElement('input');
  input.type = 'number';
  input.inputMode = halves ? 'decimal' : 'numeric';
  input.min = '0';
  input.step = halves ? '0.5' : '1';
  input.className = 'day-row__num';
  input.value = value === null || value === undefined ? '' : value;
  input.placeholder = '–';
  input.setAttribute('aria-label', `${FIELD_LABEL[field]} on day ${day}`);
  input.disabled = state.readOnly;

  input.addEventListener('input', () => {
    const d = ensureDraft(day);
    const v = input.value === '' ? null : Math.max(0, Number(input.value) || 0);
    d[field] = v === null ? null : (halves ? Math.round(v * 2) / 2 : Math.floor(v));
    input.closest('.day-row').classList.add('is-dirty');
    refreshTotals();
  });

  return input;
}

function readOnlyCell(value, day) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'day-row__num day-row__num--split';
  b.textContent = value;
  b.title = 'Recorded morning and afternoon. Open the day to change it.';
  b.addEventListener('click', () => openDay(day));
  return b;
}

function ensureDraft(day) {
  if (!state.draft.has(day)) {
    const saved = state.saved.get(day);
    state.draft.set(day, {
      mortality: saved ? saved.mortality : null,
      culls: saved ? saved.culls : null,
      bag: (state.bags.get(day) || []).length,
      phase: currentPhase(day),
      bed: state.bedOn ? bedTotal(day) : null
    });
  }
  return state.draft.get(day);
}

/* ---------- Totals -------------------------------------------------------- */
function refreshTotals() {
  let recorded = 0;
  let losses = 0;

  for (let day = 1; day <= state.lastDay; day++) {
    const d = state.draft.get(day);
    const all = state.checks.get(day) || [];
    if (all.some((c) => c.session !== 'DAY')) {
      recorded++;
      losses += all.reduce((n, c) => n + (c.mortality || 0) + (c.culls || 0), 0);
      continue;
    }
    const row = d || state.saved.get(day);
    if (row && (row.mortality !== null || row.culls !== null)) {
      recorded++;
      losses += (row.mortality || 0) + (row.culls || 0);
    }
  }

  $('daysRecorded').textContent = `${recorded}/${state.lastDay}`;
  $('lossesSoFar').textContent = losses.toLocaleString('en-US');
  $('birdsAlive').textContent = (state.cycle.birds_placed - losses).toLocaleString('en-US');

  const pending = countPending();
  const btn = $('saveBtn');
  btn.disabled = pending === 0 || state.readOnly;
  btn.textContent = pending === 0
    ? 'Nothing to save yet'
    : `Save ${pending} day${pending === 1 ? '' : 's'}`;

  // Warn before the database refuses the batch.
  if (losses > state.cycle.birds_placed) {
    showError(
      `Those losses total ${losses.toLocaleString('en-US')}, more than the ` +
      `${state.cycle.birds_placed.toLocaleString('en-US')} birds placed. Check for a typo.`
    );
  } else {
    showError(null);
  }
}

function countPending() {
  let n = 0;
  state.draft.forEach((d, day) => {
    const already = state.bags.get(day) || [];
    const bagChanged = (d.bag || 0) !== already.length;
    const phaseChanged = already.length > 0 && d.phase && d.phase !== currentPhase(day);
    const bedChanged = state.bedOn && d.bed != null && d.bed !== bedTotal(day);
    if (d.mortality !== null || d.culls !== null || bagChanged || phaseChanged || bedChanged) n++;
  });
  return n;
}

/* ---------- Bulk actions -------------------------------------------------- */
$('fillZeros').addEventListener('click', () => {
  for (let day = 1; day <= state.lastDay; day++) {
    if (state.checks.has(day)) continue;
    const d = state.draft.get(day);
    if (d && (d.mortality !== null || d.culls !== null)) continue;
    const draft = ensureDraft(day);
    draft.mortality = 0;
    draft.culls = 0;
  }
  render();
});

$('clearAll').addEventListener('click', () => {
  state.draft.clear();
  render();
});

/* ---------- Writing feed bags and bedding --------------------------------- */
/* What it takes to make a day's feed bags read `want`, all of `phase`.
   Raising the count adds bags, lowering it removes them, and the feed type
   is corrected on the bags kept. Which rows survive does not matter — a bag
   carries nothing beyond its date and feed type. */
function bagOps(day, want, phase) {
  const have = state.bags.get(day) || [];
  const ops = { inserts: [], deletes: [], updates: [] };
  const keep = have.slice(0, Math.min(want, have.length));
  if (keep.length && keep.some((r) => r.phase !== phase)) ops.updates.push({ ids: keep.map((r) => r.id), phase });
  have.slice(want).forEach((r) => ops.deletes.push(r.id));
  for (let i = have.length; i < want; i++) {
    ops.inserts.push({ cycle_id: state.cycle.id, opened_on: dateForDay(state.cycle.placed_on, day), phase });
  }
  return ops;
}

async function applyBagOps(all) {
  const errors = [];
  const inserts = all.flatMap((o) => o.inserts);
  const deletes = all.flatMap((o) => o.deletes);
  const updates = all.flatMap((o) => o.updates);
  if (inserts.length) {
    const { error } = await db.from('feed_bag_openings').insert(inserts);
    if (error) errors.push(`some feed bags were not added (${error.message})`);
  }
  if (deletes.length) {
    const { error } = await db.from('feed_bag_openings').delete().in('id', deletes);
    if (error) errors.push(`some feed bags were not removed (${error.message})`);
  }
  for (const u of updates) {
    const { error } = await db.from('feed_bag_openings').update({ phase: u.phase }).in('id', u.ids);
    if (error) { errors.push(`some feed types were not corrected (${error.message})`); break; }
  }
  return errors;
}

/* The grid has one bedding box a day, so a day's bedding becomes one entry
   of that many bags. The first bedding of the flock is its fresh bed; after
   that, top-ups. (The day in full keeps entries apart, and says which.) */
async function setDayBedding(day, want) {
  const have = state.uses.get(day) || [];
  const date = dateForDay(state.cycle.placed_on, day);
  if (want <= 0) {
    if (!have.length) return null;
    const { error } = await db.from('bedding_uses').delete().in('id', have.map((u) => u.id));
    return error;
  }
  if (!have.length) {
    const earlier = [...state.uses.keys()].some((d) => d < day);
    const { error } = await db.from('bedding_uses').insert({
      cycle_id: state.cycle.id, used_on: date, bags: want, kind: earlier ? 'top_up' : 'new'
    });
    return error;
  }
  const [first, ...rest] = have;
  if (rest.length) {
    const { error } = await db.from('bedding_uses').delete().in('id', rest.map((u) => u.id));
    if (error) return error;
  }
  const { error } = await db.from('bedding_uses').update({ bags: want }).eq('id', first.id);
  return error;
}

/* ---------- Save the grid -------------------------------------------------- */
$('saveBtn').addEventListener('click', async () => {
  const btn = $('saveBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  showError(null);

  const { data: { session } } = await db.auth.getSession();

  const checkRows = [];
  const ops = [];
  const bedDays = [];

  state.draft.forEach((d, day) => {
    const split = (state.checks.get(day) || []).some((c) => c.session !== 'DAY');
    if (!split && (d.mortality !== null || d.culls !== null)) {
      const saved = state.saved.get(day);
      checkRows.push({
        // Keep what the day in full recorded; the grid only changes counts.
        ...(saved ? { water: saved.water, litter: saved.litter, health: saved.health,
                      house_temp_c: saved.house_temp_c, notes: saved.notes } : {}),
        cycle_id: state.cycle.id,
        day_number: day,
        session: 'DAY',
        checked_on: dateForDay(state.cycle.placed_on, day),
        mortality: d.mortality || 0,
        culls: d.culls || 0,
        recorded_by: session?.user?.id ?? null
      });
    }
    ops.push(bagOps(day, Math.max(0, d.bag || 0), d.phase || currentPhase(day)));
    if (state.bedOn && d.bed != null && d.bed !== bedTotal(day)) bedDays.push([day, d.bed]);
  });

  if (checkRows.length) {
    // Ordered by day so the running-total guard in the database sees a
    // coherent sequence rather than an arbitrary one.
    checkRows.sort((a, b) => a.day_number - b.day_number);
    const { error } = await db
      .from('daily_checks')
      .upsert(checkRows, { onConflict: 'cycle_id,day_number,session' });
    if (error) {
      btn.disabled = false;
      refreshTotals();
      showError(error.message);
      return;
    }
  }

  const errors = await applyBagOps(ops);
  for (const [day, want] of bedDays) {
    const error = await setDayBedding(day, want);
    if (error) { errors.push(`bedding on day ${day} was not saved (${error.message})`); break; }
  }

  // Re-read rather than assume the write landed as sent.
  state.draft.clear();
  await load();
  if (errors.length) showError(`Days saved, but ${errors.join('; ')}.`);

  btn.textContent = 'Saved';
  setTimeout(refreshTotals, 1500);
});

/* ---------- One day, in full ------------------------------------------------ */
/* Opens from the grid's day. Says plainly that this is a backfill of a past
   day of this cycle — not today's daily check — with the cycle, the day and
   the full date. Starts from what is on file, or from what has been typed
   into the grid for that day and not yet saved. */
function openDay(day) {
  const all = state.checks.get(day) || [];
  const sessions = all.length ? all.map((c) => c.session) : ['DAY'];
  const order = { AM: 0, PM: 1, DAY: 2 };
  sessions.sort((a, b) => order[a] - order[b]);

  const draft = state.draft.get(day);
  const bagCount = draft ? (draft.bag || 0) : (state.bags.get(day) || []).length;
  const anyBedding = (state.uses.get(day) || []).length || [...state.uses.keys()].some((d) => d < day);

  state.sheet = {
    day,
    sessions,
    session: sessions[0],
    removeUses: new Set()
  };

  const date = new Date(dateForDay(state.cycle.placed_on, day) + 'T00:00:00');
  $('sheetTitle').textContent = `Backfill · Day ${day}`;
  $('sheetWhen').textContent =
    `${state.cycle.label} · ${date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`;
  $('sheetNote').textContent =
    `You are filling in a past day of ${state.cycle.label}, day ${day} of ${state.cycle.target_sale_age}. ` +
    'This is not today\'s daily check.';

  // Morning and afternoon, when the day was checked twice.
  const seg = $('sSession');
  seg.textContent = '';
  $('sSessionField').hidden = sessions.length < 2;
  sessions.forEach((s) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('data-press', '');
    b.dataset.value = s;
    b.textContent = SESSION_NAME[s];
    b.addEventListener('click', () => { state.sheet.session = s; fillSession(); });
    seg.appendChild(b);
  });

  $('sBags').value = bagCount;
  $('sPhase').value = draft?.phase || currentPhase(day);
  $('sBedBlock').hidden = !state.bedOn;
  $('sBedNew').value = '';
  setSheetSegment('sBedKind', anyBedding ? 'top_up' : 'new');
  renderSheetBedding();
  fillSession();

  showSheetError(null);
  $('sSaveBtn').hidden = state.readOnly;
  $('sSaveBtn').disabled = false;
  $('sSaveBtn').textContent = `Save day ${day}`;
  $('daySheet').querySelectorAll('input, select, textarea, .segment button').forEach((el) => { el.disabled = state.readOnly; });
  $('sPhase').disabled = state.readOnly || !(bagCount > 0);
  $('daySheet').hidden = false;
  document.body.style.overflow = 'hidden';
}

/* The figures of the session being edited. A whole-day check typed into the
   grid but not saved yet starts from what was typed. */
function fillSession() {
  const s = state.sheet;
  const row = (state.checks.get(s.day) || []).find((c) => c.session === s.session);
  const draft = s.session === 'DAY' ? state.draft.get(s.day) : null;
  document.querySelectorAll('#sSession button').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.value === s.session)));

  $('sDeaths').value = draft && draft.mortality != null ? draft.mortality : (row ? row.mortality : '');
  $('sCulls').value = draft && draft.culls != null ? draft.culls : (row ? row.culls : '');
  setSheetSegment('sWater', row?.water ?? '');
  setSheetSegment('sLitter', row?.litter ?? '');
  setSheetSegment('sHealth', row?.health ?? '');
  $('sTemp').value = row?.house_temp_c ?? '';
  $('sNotes').value = row?.notes ?? '';
  const meter = state.waterMode === 'meter';
  $('sWaterAmountField').hidden = !(meter || state.waterMode === 'litres');
  $('sWaterAmountLabel').textContent = meter ? 'Water meter reading' : 'Water used (litres)';
  $('sWaterAmount').value = (meter ? row?.water_meter : row?.water_litres) ?? '';
}

function setSheetSegment(id, value) {
  $(id).querySelectorAll('button').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.dataset.value === String(value))));
}
const sheetSegmentValue = (id) =>
  $(id).querySelector('button[aria-pressed="true"]')?.dataset.value ?? '';

['sWater', 'sLitter', 'sHealth', 'sBedKind'].forEach((id) => {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    setSheetSegment(id, b.dataset.value);
  });
});

$('sBags').addEventListener('input', () => {
  $('sPhase').disabled = state.readOnly || !(Number($('sBags').value) > 0);
});

/* Bedding already laid that day, each entry with its own remove. */
function renderSheetBedding() {
  const s = state.sheet;
  const wrap = $('sBedList');
  wrap.textContent = '';
  const have = state.uses.get(s.day) || [];
  $('sBedNone').hidden = have.length > 0;
  have.forEach((u) => {
    const row = document.createElement('div');
    row.className = 'age-row age-row--removable';
    const gone = s.removeUses.has(u.id);
    row.style.opacity = gone ? '.45' : '';
    row.innerHTML =
      `<span class="age-row__label">${u.kind === 'new' ? 'Fresh bed' : 'Top-up'}</span>
       <span></span>
       <span class="age-row__val tnum">${fmtBags(u.bags)} bag${u.bags === 1 ? '' : 's'}</span>`;
    if (!state.readOnly) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn chip-btn--danger';
      b.setAttribute('data-press', '');
      b.textContent = gone ? 'Keep' : 'Remove';
      b.addEventListener('click', () => {
        if (s.removeUses.has(u.id)) s.removeUses.delete(u.id); else s.removeUses.add(u.id);
        renderSheetBedding();
      });
      row.appendChild(b);
    }
    wrap.appendChild(row);
  });
}

function closeSheet() {
  $('daySheet').hidden = true;
  document.body.style.overflow = '';
  state.sheet = null;
}
document.querySelectorAll('[data-close-sheet]').forEach((el) => el.addEventListener('click', closeSheet));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.sheet) closeSheet(); });

$('sSaveBtn').addEventListener('click', async () => {
  const s = state.sheet;
  if (!s) return;
  showSheetError(null);

  const deaths = $('sDeaths').value === '' ? 0 : Number($('sDeaths').value);
  const culls = $('sCulls').value === '' ? 0 : Number($('sCulls').value);
  const bags = $('sBags').value === '' ? 0 : Number($('sBags').value);
  const newBed = $('sBedNew').value === '' ? 0 : Number($('sBedNew').value);
  const tempRaw = $('sTemp').value.trim();

  if (![deaths, culls, bags].every((n) => Number.isInteger(n) && n >= 0)) {
    showSheetError('Deaths, culls and feed bags are whole numbers, 0 or more.');
    return;
  }
  if (!(newBed >= 0) || (newBed * 2) % 1) { showSheetError('Bedding goes in whole or half bags.'); return; }
  if (tempRaw !== '' && !Number.isFinite(Number(tempRaw))) { showSheetError('The temperature should be a number, in °C.'); return; }
  const waterOn = state.waterMode === 'meter' || state.waterMode === 'litres';
  const waterRaw = waterOn ? $('sWaterAmount').value.trim() : '';
  if (waterRaw !== '' && !(Number(waterRaw) >= 0)) { showSheetError('The water figure should be a number, 0 or more.'); return; }

  const btn = $('sSaveBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';

  const { data: { session } } = await db.auth.getSession();
  const check = {
    cycle_id: state.cycle.id,
    day_number: s.day,
    session: s.session,
    checked_on: dateForDay(state.cycle.placed_on, s.day),
    mortality: deaths,
    culls,
    water: sheetSegmentValue('sWater') || null,
    litter: sheetSegmentValue('sLitter') || null,
    health: sheetSegmentValue('sHealth') || null,
    house_temp_c: tempRaw === '' ? null : Number(tempRaw),
    notes: $('sNotes').value.trim() || null,
    recorded_by: session?.user?.id ?? null
  };
  if (waterOn) check[state.waterMode === 'meter' ? 'water_meter' : 'water_litres'] = waterRaw === '' ? null : Number(waterRaw);
  const { error } = await db.from('daily_checks').upsert(check, { onConflict: 'cycle_id,day_number,session' });

  if (error) {
    btn.disabled = false;
    btn.textContent = `Save day ${s.day}`;
    // The mortality guard in the database raises a readable message.
    showSheetError(error.message);
    return;
  }

  const errors = await applyBagOps([bagOps(s.day, bags, $('sPhase').value)]);
  if (state.bedOn) {
    if (s.removeUses.size) {
      const { error: e1 } = await db.from('bedding_uses').delete().in('id', [...s.removeUses]);
      if (e1) errors.push(`bedding was not removed (${e1.message})`);
    }
    if (newBed > 0) {
      const { error: e2 } = await db.from('bedding_uses').insert({
        cycle_id: state.cycle.id, used_on: dateForDay(state.cycle.placed_on, s.day),
        bags: newBed, kind: sheetSegmentValue('sBedKind') || 'top_up'
      });
      if (e2) errors.push(`bedding was not added (${e2.message})`);
    }
  }

  // The day is saved in full, so whatever was typed for it in the grid is
  // settled; the other days' unsaved edits stay as they are.
  state.draft.delete(s.day);
  const day = s.day;
  closeSheet();
  await load();
  if (errors.length) showError(`Day ${day} saved, but ${errors.join('; ')}.`);
});

/* ---------- Go ------------------------------------------------------------ */
boot();
