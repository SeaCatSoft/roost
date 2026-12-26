/* =============================================================================
   Roost — start a cycle

   Reached from the landing page CTAs. Three outcomes:
     - not signed in        -> sign in first, then continue here
     - a cycle is running   -> carry on with it, or replace it
     - no open cycle        -> straight to the new cycle form

   Replacing asks what becomes of the old cycle. Archiving is preselected:
   comparing a flock against the last one is most of the point, and deleting
   is the one action here that cannot be walked back.
   ========================================================================== */

import {
  db, isConfigured, $, today, daysBetween, banner, loadOpenCycle,
  loadPens, selectedPenId, selectPen, contractPriceText
} from './db.js';
import { createContractForm } from './contractform.js';
import { loadPenFacts } from './penfacts.js';
import { densityCheck, REST_DAYS } from './rossguide.js';
import { breedWeightAt } from './growth.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showAuthError = (m) => banner($('authError'), $('authErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const steps = { existing: $('existingStep'), form: $('formStep'), done: $('doneStep') };
const step = (n) => Object.entries(steps).forEach(([k, el]) => { el.hidden = k !== n; });

const state = {
  farmId: null, current: null, pen: null, pens: null, disposal: 'archive', assumptions: 'carry',
  // 032: the farm's feed brands, and the choice for this cycle — a brand's id,
  // or 'mixed' for feed costed as bought. brands is null before 032.
  brands: null, feed: null, feedBase: null, feedTouched: false,
  // 030: whose flock this is. 'own' or 'contract'; form is the shared
  // contract form, built once the farm's customers are known.
  owner: 'own', form: null, customers: []
};

const money2 = (n) => `$${Number(n).toFixed(2)}`;

const fmt = (n) => Number(n).toLocaleString('en-US');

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
    showAuthError(error.message === 'Invalid login credentials'
      ? 'That email and password combination was not recognised.'
      : error.message);
    return;
  }
  boot();
});

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }

  show('app');
  showError(null);

  const { data: farms, error: farmErr } = await db.from('farms').select('id, name').order('id').limit(1);
  if (farmErr || !farms || !farms.length) {
    showError('No farm is linked to this account yet.');
    return;
  }
  state.farmId = farms[0].id;

  // A cycle starts in one pen (030), and only the flock already in THAT pen
  // is in its way. Before 030 there is one pen in effect, so this falls back
  // to the farm's single open cycle.
  state.pens = await loadPens();
  if (state.pens && state.pens.length) {
    const wanted = selectedPenId();
    // Coming here to start something: prefer an empty pen unless one was asked for.
    state.pen = state.pens.find((p) => p.house_id === wanted)
      || state.pens.find((p) => !p.cycle_id) || state.pens[0];
    selectPen(state.pen.house_id);

    state.current = null;
    if (state.pen.cycle_id) {
      const { data } = await db.from('cycles')
        .select('id, label, breed, placed_on, birds_placed, target_sale_age')
        .eq('id', state.pen.cycle_id).maybeSingle();
      state.current = data || null;
    }
    renderPens();
  } else {
    try {
      state.current = await loadOpenCycle();
    } catch {
      state.current = null;      // nothing open is a normal state, not a failure
    }
  }

  if (state.current) {
    const day = Math.max(1, daysBetween(state.current.placed_on, today()) + 1);
    if (state.pen && state.pens.length > 1) {
      $('existingCaption').textContent = `${state.pen.name} already has a cycle running`;
    }
    $('existingTitle').textContent = state.current.label;
    $('existingMeta').textContent =
      `Day ${day} of ${state.current.target_sale_age} · ` +
      `${fmt(state.current.birds_placed)} birds placed on ` +
      `${new Date(state.current.placed_on + 'T00:00:00').toLocaleDateString(undefined,
        { day: 'numeric', month: 'long', year: 'numeric' })}`;
    step('existing');
  } else {
    await prepareForm();
    step('form');
  }
}

/* ---------- Which pen ------------------------------------------------------ */
/* One card per pen, shown above both steps, so a farm whose pens are all full
   can still choose which flock to replace. Picking one reloads on that pen. */
function renderPens() {
  $('penPanel').hidden = state.pens.length < 2;
  if ($('penPanel').hidden) return;

  const wrap = $('penChoices');
  wrap.textContent = '';
  state.pens.forEach((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice__card' + (p.house_id === state.pen.house_id ? ' choice__card--selected' : '');
    btn.setAttribute('data-press', '');
    btn.setAttribute('aria-pressed', String(p.house_id === state.pen.house_id));
    const span = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = p.name;              // typed by the owner: text, not markup
    const em = document.createElement('em');
    const day = p.cycle_id ? Math.max(1, daysBetween(p.placed_on, today()) + 1) : null;
    em.textContent = [
      p.cycle_id ? `${p.cycle_label} is in it, day ${day}` : 'Empty',
      p.contract_id ? `under contract to ${p.buyer_name}` : 'your own'
    ].join(' · ');
    span.append(strong, em);
    btn.appendChild(span);
    btn.addEventListener('click', () => {
      if (p.house_id === state.pen.house_id) return;
      window.location.href = `start.html?pen=${p.house_id}`;
    });
    wrap.appendChild(btn);
  });
}

/* ---------- Own flock, or under contract -------------------------------------- */
/* The contract belongs to the pen (030): terms set here stay with the pen
   for the flocks after this one, until changed here or on the Pens screen.
   They are saved only when the cycle is started. */
async function prepareContract() {
  $('contractPanel').hidden = !state.pen;
  if (!state.pen) return;

  if (!state.form) {
    const { data } = await db.from('customers').select('id, name').eq('active', true).order('name');
    state.customers = data || [];
    state.form = createContractForm($('contractFields'), {
      customers: state.customers,
      onChange: () => { if (state.brands) applyFeedDefault(); }
    });
  }
  state.form.set(state.pen.contract_id ? state.pen : {});
  setOwner(state.pen.contract_id ? 'contract' : 'own');
}

function setOwner(v) {
  state.owner = v;
  document.querySelectorAll('[data-segment="owner"] button').forEach((b) =>
    b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === v)));
  $('contractFields').hidden = v !== 'contract';

  const p = state.pen;
  const name = state.pens && state.pens.length > 1 ? p.name : 'this pen';
  $('contractHint').textContent = v === 'contract'
    ? (p.contract_id
        ? `${name} is under contract to ${p.buyer_name} at ${contractPriceText(p)}. Change the terms below, or leave them as they are. Changed terms stay with the pen for later flocks too.`
        : `The terms are saved with ${name} and carry on to later flocks there, until you change them.`)
    : (p.contract_id
        ? `${name} is under contract to ${p.buyer_name} now. Starting your own flock ends that contract; flocks already raised under it keep its terms.`
        : 'You buy the chicks and feed, and sell the birds yourself.');
  if (state.brands) applyFeedDefault();
}

document.querySelectorAll('[data-segment="owner"] button').forEach((b) =>
  b.addEventListener('click', () => setOwner(b.getAttribute('data-value'))));

const buyerFeeds = () => state.owner === 'contract' && !!state.form && state.form.buyerFeeds();

/* ---------- Choices ------------------------------------------------------- */
$('continueBtn').addEventListener('click', () => { window.location.href = 'check.html'; });

$('startOverBtn').addEventListener('click', async () => {
  await prepareForm();
  step('form');
  window.scrollTo({ top: 0, behavior: 'auto' });
});

document.querySelectorAll('[data-disposal]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.disposal = btn.getAttribute('data-disposal');
    document.querySelectorAll('[data-disposal]').forEach((b) =>
      b.classList.toggle('choice__card--selected', b === btn));
    $('deleteConfirm').hidden = state.disposal !== 'delete';
    $('confirmInput').value = '';
    updateCreateButton();
  });
});

document.querySelectorAll('[data-assumptions]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.assumptions = btn.getAttribute('data-assumptions');
    document.querySelectorAll('[data-assumptions]').forEach((b) =>
      b.classList.toggle('choice__card--selected', b === btn));
    $('freshNote').hidden = state.assumptions !== 'fresh';
  });
});

$('confirmInput').addEventListener('input', updateCreateButton);

function updateCreateButton() {
  const btn = $('createBtn');
  if (state.disposal === 'delete' && state.current) {
    const typed = $('confirmInput').value.trim().toLowerCase();
    const needed = state.current.label.trim().toLowerCase();
    btn.disabled = typed !== needed;
    btn.textContent = btn.disabled ? 'Type the name to confirm' : 'Delete and start fresh';
  } else {
    btn.disabled = false;
    btn.textContent = 'Start the cycle';
  }
}

/* ---------- Form ---------------------------------------------------------- */
async function prepareForm() {
  $('placedInput').value = today();

  const { data: suggested } = await db.rpc('suggest_cycle_label', { p_farm_id: state.farmId });
  $('labelInput').value = suggested || 'Cycle 1';

  if (state.current) {
    $('disposalPanel').hidden = false;
    $('disposalName').textContent = state.current.label;
    $('confirmWord').textContent = state.current.label;
    $('birdsInput').value = state.current.birds_placed;
    $('breedInput').value = state.current.breed || '';
    $('ageInput').value = state.current.target_sale_age;

    const counts = await countRecords(state.current.id);
    $('deleteWhat').innerHTML =
      `This permanently removes <strong>${state.current.label}</strong> and everything in it: ` +
      `${counts.checks} daily check${counts.checks === 1 ? '' : 's'}, ` +
      `${counts.bags} bag opening${counts.bags === 1 ? '' : 's'} and ` +
      `${counts.weights} weighing${counts.weights === 1 ? '' : 's'}. There is no undo.`;
  } else {
    $('disposalPanel').hidden = true;
  }

  // The choice only means something when there is a previous cycle to copy —
  // and that includes closed ones, which is why this asks the table rather
  // than reusing the open cycle above.
  const { data: prev } = await db
    .from('cycles')
    .select('label')
    .eq('farm_id', state.farmId)
    .order('placed_on', { ascending: false })
    .limit(1);

  const previous = prev && prev.length ? prev[0] : null;
  $('assumptionsPanel').hidden = !previous;
  if (previous) {
    $('assumptionsFrom').textContent = previous.label;
    // Always reopen on the safe option rather than remembering a one-off
    // "from scratch" from a previous visit to this screen.
    state.assumptions = 'carry';
    document.querySelectorAll('[data-assumptions]').forEach((b) =>
      b.classList.toggle('choice__card--selected', b.getAttribute('data-assumptions') === 'carry'));
    $('freshNote').hidden = true;
  }

  await prepareContract();
  await prepareFeed();
  await prepareRoss();
  updateCreateButton();
}

/* ---------- Ross: rest and density (Batch 3) ----------------------------------- */
/* A warning when the pen has rested less than Ross's 10–14 days since the
   last flock left, and the stocking density the new flock will reach at its
   sale weight — the last cycle's target, or the breed curve — as the birds
   and sale age are typed. */
async function prepareRoss() {
  state.penFact = null;
  state.targetKg = null;
  if (state.pen) {
    const facts = await loadPenFacts([state.pen.cycle_id ? { ...state.pen, cycle_id: null } : state.pen]);
    state.penFact = facts.get(state.pen.house_id) || null;
  }
  const { data: last } = await db.from('cycles').select('id').eq('farm_id', state.farmId)
    .order('placed_on', { ascending: false }).limit(1);
  if (last && last.length) {
    const { data: a } = await db.from('cycle_assumptions').select('live_weight_lb').eq('cycle_id', last[0].id).maybeSingle();
    if (a && Number(a.live_weight_lb) > 0) state.targetKg = Number(a.live_weight_lb) * 0.45359237;
  }
  renderRest();
  renderDensity();
}

function renderRest() {
  const box = $('restWarn');
  const f = state.penFact;
  // A flock still in the pen is being replaced today: no rest at all.
  const rest = state.current ? 0 : (f && f.lastOutOn ? f.restDays : null);
  box.hidden = rest == null || rest >= REST_DAYS[0];
  if (box.hidden) return;
  const name = state.pens && state.pens.length > 1 ? state.pen.name : 'The pen';
  box.lastElementChild.textContent = state.current
    ? `${name} still has ${state.current.label} in it. Ross: leave ${REST_DAYS[0]}–${REST_DAYS[1]} days empty between flocks to clean and break the disease cycle.`
    : `${name} has rested ${rest} day${rest === 1 ? '' : 's'} since ${f.lastLabel} left. Ross: ${REST_DAYS[0]}–${REST_DAYS[1]} days between flocks, to clean and break the disease cycle. You can still start it.`;
}

function renderDensity() {
  const hint = $('densityHint');
  const area = state.penFact && state.penFact.area;
  const birds = Number($('birdsInput').value);
  const age = Number($('ageInput').value);
  hint.className = 'field__hint';
  if (!(area > 0)) {
    hint.textContent = state.pen ? 'Set the pen\'s floor area on Pens to see how crowded it will get.' : '';
    return;
  }
  if (!(birds > 0 && age > 0)) { hint.textContent = ''; return; }
  const kg = state.targetKg || breedWeightAt(age) / 1000;
  const kgM2 = birds * 0.96 * kg / area;        // allowing ~4% losses
  const placed = $('placedInput').value || today();
  const d = new Date(`${placed}T12:00:00`); d.setDate(d.getDate() + age - 1);
  const p = (x) => String(x).padStart(2, '0');
  const chk = densityCheck(kgM2, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`);
  hint.textContent = `${(birds / area).toFixed(1)} birds per m². At ${kg.toFixed(2)} kg each` +
    `${state.targetKg ? '' : ' (Ross standard)'}, about ${kgM2.toFixed(1)} kg/m² at sale. ${chk.text}`;
  if (chk.level !== 'good') hint.className = 'field__hint pen-facts__warn';
}
['birdsInput', 'ageInput', 'placedInput'].forEach((id) => $(id).addEventListener('input', () => { if (state.penFact !== undefined) renderDensity(); }));

/* ---------- Feed ------------------------------------------------------------ */
/* One card per brand on the farm's list, and one for several brands. Hidden
   before 032, or when the farm keeps no brand list — the cycle is then
   costed from the planner's typed prices, as it always was. */
async function prepareFeed() {
  const [brands, prev] = await Promise.all([
    db.from('feed_brands').select('*').eq('farm_id', state.farmId).eq('active', true).order('id'),
    db.from('cycles').select('feed_mode, feed_brand_id').eq('farm_id', state.farmId)
      .order('placed_on', { ascending: false }).limit(1)
  ]);
  state.brands = brands.error ? null : (brands.data || []);
  $('feedPanel').hidden = !state.brands || !state.brands.length;
  if ($('feedPanel').hidden) { state.feed = null; return; }

  // Start where the last cycle was — the usual case is the same feed again.
  // A buyer who supplies the feed charges per delivery, so a contract like
  // that starts on "as bought" (applyFeedDefault).
  const last = prev.data && prev.data[0];
  state.feedBase = last && last.feed_mode === 'as_purchased' ? 'mixed'
    : (last && state.brands.some((b) => b.id === last.feed_brand_id)) ? last.feed_brand_id
    : state.brands[0].id;
  state.feedTouched = false;
  state.feed = buyerFeeds() ? 'mixed' : state.feedBase;

  const wrap = $('feedChoices');
  wrap.textContent = '';
  const card = (value, title, sub) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'choice__card';
    btn.setAttribute('data-press', '');
    btn.dataset.feed = String(value);
    const span = document.createElement('span');
    const strong = document.createElement('strong');
    strong.textContent = title;            // brand names are typed by the owner
    const em = document.createElement('em');
    em.textContent = sub;
    span.append(strong, em);
    btn.appendChild(span);
    btn.addEventListener('click', () => { state.feed = value; state.feedTouched = true; renderFeedChoice(); });
    wrap.appendChild(btn);
  };

  state.brands.forEach((b) => card(b.id, b.name,
    `${Number(b.bag_size_kg)} kg bags · starter ${money2(b.starter_bag_cost)}, ` +
    `grower ${money2(b.grower_bag_cost)}, finisher ${money2(b.finisher_bag_cost)} a bag`));
  card('mixed', 'Several brands',
    'Feed is costed at what each delivery actually cost. The planner\'s feed prices are not used.');
  renderFeedChoice();
}

/* Follows the contract until the feed is picked by hand: ticking "the buyer
   supplies the feed" moves it to "as bought", unticking moves it back. */
function applyFeedDefault() {
  if (state.feedTouched || $('feedPanel').hidden) return;
  state.feed = buyerFeeds() ? 'mixed' : state.feedBase;
  renderFeedChoice();
}

function renderFeedChoice() {
  document.querySelectorAll('[data-feed]').forEach((b) =>
    b.classList.toggle('choice__card--selected', b.dataset.feed === String(state.feed)));
  $('feedHint').textContent = state.feed === 'mixed'
    ? 'Until feed is delivered and logged in the feed store against this cycle, its feed cost reads as nothing.' +
      (buyerFeeds() ? ' The buyer supplies the feed, so this is the usual choice here.' : '')
    : 'Every delivery in the feed store still records its own brand and price.';
}

// Counted so the confirmation names what is actually at stake, rather than
// warning in the abstract.
async function countRecords(cycleId) {
  const head = { count: 'exact', head: true };
  const [c, b, w] = await Promise.all([
    db.from('daily_checks').select('id', head).eq('cycle_id', cycleId),
    db.from('feed_bag_openings').select('id', head).eq('cycle_id', cycleId),
    db.from('sample_weights').select('id', head).eq('cycle_id', cycleId)
  ]);
  return { checks: c.count ?? 0, bags: b.count ?? 0, weights: w.count ?? 0 };
}

/* ---------- Create -------------------------------------------------------- */
$('createBtn').addEventListener('click', async () => {
  const btn = $('createBtn');
  showError(null);

  const label = $('labelInput').value.trim();
  const birds = parseInt($('birdsInput').value, 10);
  const placed = $('placedInput').value;
  const breed = $('breedInput').value.trim() || null;
  const age = parseInt($('ageInput').value, 10) || 42;

  if (!label) { showError('Give the cycle a name.'); return; }
  if (!birds || birds <= 0) { showError('Birds placed must be a positive number.'); return; }
  if (!placed) { showError('Pick the date the birds were placed.'); return; }

  // Checked before anything is changed, so a missing price never leaves the
  // old flock closed and the new one not started.
  let contract = null;
  if (state.pen && state.owner === 'contract') {
    const r = state.form.read();
    if (r.error) { showError(`Contract: ${r.error}`); return; }
    contract = r.args;
  }

  btn.disabled = true;
  btn.textContent = 'Starting…';

  // Deal with the outgoing cycle first, so a failure there stops the whole
  // thing rather than leaving two open cycles.
  if (state.current) {
    const fn = state.disposal === 'delete' ? 'delete_cycle' : 'archive_cycle';
    const { error } = await db.rpc(fn, { p_cycle_id: state.current.id });
    if (error) {
      btn.disabled = false;
      updateCreateButton();
      showError(`Could not ${state.disposal === 'delete' ? 'delete' : 'close'} ${state.current.label}: ${error.message}`);
      return;
    }
    // Done, whatever happens next: a second press must not try it again.
    state.closedNote = ` · ${state.current.label} ${state.disposal === 'delete' ? 'deleted' : 'closed and kept'}`;
    state.current = null;
    $('disposalPanel').hidden = true;
    updateCreateButton();
  }

  // The contract, after the old flock is out of the pen (saving terms moves
  // the open flock in the pen onto them) and before the new one goes in (it
  // picks up the pen's contract as it is created).
  if (state.pen) {
    let res = null;
    if (contract && !state.form.sameAs(state.pen)) {
      res = await db.rpc('save_pen_contract', { p_house_id: state.pen.house_id, ...contract });
    } else if (!contract && state.pen.contract_id) {
      res = await db.rpc('end_pen_contract', { p_house_id: state.pen.house_id });
    }
    if (res && res.error) {
      btn.disabled = false;
      updateCreateButton();
      showError(`Could not save the contract: ${res.error.message}` +
        (state.closedNote ? ` The old flock is already ${state.disposal === 'delete' ? 'deleted' : 'closed'}; ` +
          'fix the contract and press Start again.' : ''));
      return;
    }
  }

  const { data: newId, error } = await db.rpc('start_new_cycle', {
    p_farm_id: state.farmId,
    p_label: label,
    p_birds_placed: birds,
    p_placed_on: placed,
    p_breed: breed,
    p_target_age: age,
    p_house_id: state.pen ? state.pen.house_id : null,
    p_carry_over: state.assumptions === 'carry'
  });

  if (error) {
    btn.disabled = false;
    updateCreateButton();
    showError(`Could not start the cycle: ${error.message}`);
    return;
  }

  // The feed choice is a second call: start_new_cycle is unchanged, so an
  // older database keeps working. If it fails, the cycle is still started and
  // the choice can be made on the Assumptions screen.
  let feedNote = '';
  if (state.feed !== null && newId) {
    const mixed = state.feed === 'mixed';
    const { error: feedErr } = await db.rpc('set_cycle_feed', {
      p_cycle_id: newId, p_mode: mixed ? 'as_purchased' : 'plan', p_brand_id: mixed ? null : state.feed
    });
    feedNote = feedErr
      ? ' · the feed choice was not saved, set it on Assumptions'
      : (mixed ? ' · feed costed as bought'
               : ` · feed: ${state.brands.find((b) => b.id === state.feed).name}`);
  }

  $('doneTitle').textContent = `${label} started`;
  $('doneMeta').textContent =
    `${fmt(birds)} birds · ${age} day grow-out` +
    (state.pen && state.pens && state.pens.length > 1 ? ` · in ${state.pen.name}` : '') +
    (state.pen ? (contract ? ` · under contract to ${contract.p_buyer_name}` : ' · your own flock') : '') +
    (state.closedNote || '') +
    ($('assumptionsPanel').hidden
      ? ''
      : ` · costs and prices ${state.assumptions === 'carry' ? 'carried over' : 'from scratch'}`) +
    feedNote;
  $('penPanel').hidden = true;
  step('done');
  window.scrollTo({ top: 0, behavior: 'auto' });
  void newId;
});

boot();
