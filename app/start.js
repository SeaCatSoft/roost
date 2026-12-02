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
  brands: null, feed: null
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
    renderPenChoice();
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
function renderPenChoice() {
  const sel = $('penSelect');
  sel.textContent = '';
  state.pens.forEach((p) => {
    const o = document.createElement('option');
    o.value = p.house_id;
    o.textContent = p.cycle_id ? `${p.name} — ${p.cycle_label} is in it` : `${p.name} — empty`;
    o.selected = p.house_id === state.pen.house_id;
    sel.appendChild(o);
  });
  $('penField').hidden = state.pens.length < 2 && !state.pen.contract_id;
  sel.disabled = state.pens.length < 2;

  // Say so up front when the flock about to be started is somebody else's,
  // and where the terms are set: contracts belong to the pen, not the cycle.
  const hint = $('penHint');
  hint.textContent = state.pen.contract_id
    ? `Under contract to ${state.pen.buyer_name}, at ${contractPriceText(state.pen)}. This cycle will be raised on those terms. `
    : (state.pens.length > 1 ? 'Your own pen. ' : '');
  const a = document.createElement('a');
  a.href = 'pens.html';
  a.textContent = state.pen.contract_id ? 'Change the contract' : 'Put this pen under contract';
  a.style.textDecoration = 'underline';
  hint.appendChild(a);
}

$('penSelect').addEventListener('change', () => {
  window.location.href = `start.html?pen=${$('penSelect').value}`;
});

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

  await prepareFeed();
  updateCreateButton();
}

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
  // A buyer who supplies the feed charges per delivery, so a contract pen
  // like that starts on "as bought".
  const last = prev.data && prev.data[0];
  const buyerFeeds = !!(state.pen && state.pen.contract_id && state.pen.buyer_supplies_feed);
  state.feed = buyerFeeds ? 'mixed'
    : last && last.feed_mode === 'as_purchased' ? 'mixed'
    : (last && state.brands.some((b) => b.id === last.feed_brand_id)) ? last.feed_brand_id
    : state.brands[0].id;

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
    btn.addEventListener('click', () => { state.feed = value; renderFeedChoice(); });
    wrap.appendChild(btn);
  };

  state.brands.forEach((b) => card(b.id, b.name,
    `${Number(b.bag_size_kg)} kg bags · starter ${money2(b.starter_bag_cost)}, ` +
    `grower ${money2(b.grower_bag_cost)}, finisher ${money2(b.finisher_bag_cost)} a bag`));
  card('mixed', 'Several brands',
    'Feed is costed at what each delivery actually cost. The planner\'s feed prices are not used.');
  renderFeedChoice();
}

function renderFeedChoice() {
  document.querySelectorAll('[data-feed]').forEach((b) =>
    b.classList.toggle('choice__card--selected', b.dataset.feed === String(state.feed)));
  const buyerFeeds = !!(state.pen && state.pen.contract_id && state.pen.buyer_supplies_feed);
  $('feedHint').textContent = state.feed === 'mixed'
    ? 'Until feed is delivered and logged in the feed store against this cycle, its feed cost reads as nothing.' +
      (buyerFeeds ? ` ${state.pen.buyer_name} supplies the feed in this pen, so this is the usual choice here.` : '')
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
    (state.current
      ? ` · ${state.current.label} ${state.disposal === 'delete' ? 'deleted' : 'closed and kept'}`
      : '') +
    ($('assumptionsPanel').hidden
      ? ''
      : ` · costs and prices ${state.assumptions === 'carry' ? 'carried over' : 'from scratch'}`) +
    feedNote;
  step('done');
  window.scrollTo({ top: 0, behavior: 'auto' });
  void newId;
});

boot();
