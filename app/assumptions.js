/* =============================================================================
   Roost — assumptions

   The planner, made editable. Every field here belongs to one cycle, so
   changing it never rewrites a finished batch, and the next cycle starts from
   wherever you leave it.

   The outcome strip recalculates as you type using the same formulas as the
   database views. That preview is a convenience; after saving, the figures are
   re-read from the server and compared, because the database is the authority
   and a silent disagreement between the two would be worth knowing about.
   ========================================================================== */

import {
  db, isConfigured, $, banner, loadOpenCycle, myRole, canEdit, lockForViewer, contractPriceText
} from './db.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const LB_PER_KG = 0.45359237;

/* Percentages are stored 0–1 but nobody thinks in 0.05, so they are shown as
   percentages and scaled on the way in and out. */
const GROUPS = [
  {
    title: 'The flock',
    hint: 'Everything downstream keys off these four.',
    fields: [
      { key: 'birds_placed',     src: 'cycle', label: 'Birds placed',        unit: '',      step: 1,    min: 1 },
      { key: 'target_sale_age',  src: 'cycle', label: 'Sale age',            unit: 'days',  step: 1,    min: 21 },
      { key: 'mortality_rate',   scale: 100,   label: 'Mortality',           unit: '%',     step: 0.1,  min: 0, max: 100 },
      { key: 'live_weight_lb',                 label: 'Live weight at sale', unit: 'lb',    step: 0.05, min: 0.1 }
    ]
  },
  {
    title: 'Processing',
    hint: 'Live weight becomes saleable weight through these three.',
    fields: [
      { key: 'dressing_yield',   scale: 100, label: 'Dressing yield',   unit: '%', step: 0.5, min: 1, max: 100 },
      { key: 'shrink_loss',      scale: 100, label: 'Shrink and condemnation', unit: '%', step: 0.1, min: 0, max: 100 },
      { key: 'whole_bird_share', scale: 100, label: 'Sold whole',       unit: '%', step: 1,   min: 0, max: 100 },
      { key: 'cutup_trim_loss',  scale: 100, label: 'Cut-up trim loss', unit: '%', step: 0.1, min: 0, max: 100 }
    ]
  },
  {
    title: 'Feed',
    hint: 'Feed is around two thirds of a cycle. These move the result most.',
    fields: [
      { key: 'bag_size_kg',       label: 'Bag size',          unit: 'kg', step: 1,    min: 1 },
      { key: 'starter_bag_cost',  label: 'Starter, per bag',  unit: '$',  step: 0.25, min: 0 },
      { key: 'grower_bag_cost',   label: 'Grower, per bag',   unit: '$',  step: 0.25, min: 0 },
      { key: 'finisher_bag_cost', label: 'Finisher, per bag', unit: '$',  step: 0.25, min: 0 }
    ]
  },
  {
    title: 'Costs per bird',
    fields: [
      { key: 'chick_cost',         label: 'Day-old chick',        unit: '$', step: 0.05, min: 0 },
      { key: 'processing_fee',     label: 'Processing',           unit: '$', step: 0.05, min: 0 },
      { key: 'whole_packaging',    label: 'Whole-bird packaging', unit: '$', step: 0.05, min: 0 },
      { key: 'cutup_labour',       label: 'Cut-up labour',        unit: '$', step: 0.05, min: 0 },
      { key: 'chilling_fee',       label: 'Ice and chilling',     unit: '$', step: 0.05, min: 0 },
      { key: 'transport_fee',      label: 'Transport',            unit: '$', step: 0.05, min: 0 },
      { key: 'cutup_packaging_lb', label: 'Cut-up packaging',     unit: '$/lb', step: 0.05, min: 0 }
    ]
  },
  {
    title: 'Costs per cycle',
    hint: 'Flat costs, however many birds you place.',
    fields: [
      { key: 'bedding_cost',    label: 'Bedding and litter', unit: '$', step: 5, min: 0 },
      { key: 'utilities_cost',  label: 'Electricity',        unit: '$', step: 5, min: 0 },
      { key: 'labour_cost',     label: 'Labour',             unit: '$', step: 5, min: 0 },
      { key: 'medication_cost', label: 'Medication',         unit: '$', step: 5, min: 0 },
      { key: 'misc_cost',       label: 'Everything else',    unit: '$', step: 5, min: 0 }
    ]
  }
];

const state = {
  cycle: null, assumptions: null, curve: [], mix: [], lines: [],
  dirty: false, saved: null,
  // 032: how this cycle's feed is costed. brands is null before 032.
  feedMode: 'plan', brandId: null, brands: null, boughtFeed: 0, isOwner: false,
  contract: null
};

const PRICE_KEYS = ['starter_bag_cost', 'grower_bag_cost', 'finisher_bag_cost'];

/* ---------- A flock under contract (033) ------------------------------------
   The buyer collects the birds live, so processing, packaging and the price
   list do not apply: the screen shows only what a contract flock costs the
   farm, and the outcome is the payout and the break-even contract price.
   Mirrors v_cycle_costs / v_cycle_pnl in 033_contract_pnl.sql. */
const CONTRACT_GROUPS = [
  { title: 'The flock', hint: 'The buyer pays on what these four produce.', from: 'The flock' },
  { title: 'Feed', from: 'Feed' },
  {
    title: 'Chicks',
    fields: [{ key: 'chick_cost', label: 'Day-old chick', unit: '$', step: 0.05, min: 0 }],
    when: () => !state.contract.buyer_supplies_chicks
  },
  { title: 'Costs per cycle', hint: 'What the farm still pays itself, whatever the buyer pays.', from: 'Costs per cycle' }
];
const UNIT_LIVE = { per_lb: '/lb live', per_kg: '/kg live', per_bird: '/bird' };
const UNIT_WORDS = { per_lb: 'per lb live', per_kg: 'per kg live', per_bird: 'per bird' };
const brand = () => (state.brands || []).find((b) => b.id === state.brandId) || null;

/* Bedding (035): planned as bags a cycle x price a bag, in place of the flat
   figure. Before 035, or for a field set that lacks the columns, the flat
   figure stays. Mirrors v_cycle_costs. */
const BEDDING_FIELDS = [
  { key: 'bedding_bags',     label: 'Bedding, bags a cycle', unit: 'bags', step: 0.5,  min: 0 },
  { key: 'bedding_bag_cost', label: 'Bedding, price a bag',  unit: '$',    step: 0.01, min: 0 }
];
/* Heating (036): LPG bottles a cycle x price a bottle. 0 bottles until set. */
const HEATING_FIELDS = [
  { key: 'heating_bottles',     label: 'Heating, LPG bottles a cycle', unit: 'bottles', step: 1,    min: 0 },
  { key: 'heating_bottle_cost', label: 'Heating, price a bottle',      unit: '$',       step: 0.01, min: 0 }
];
const heatingCost = (a) => (a.heating_bottles != null
  ? Math.round(Number(a.heating_bottles) * Number(a.heating_bottle_cost || 0) * 100) / 100 : 0);
const beddingCost = (a) => (a.bedding_bags != null && a.bedding_bag_cost != null
  ? Math.round(Number(a.bedding_bags) * Number(a.bedding_bag_cost) * 100) / 100
  : Number(a.bedding_cost));

const n2 = (v, d = 2) =>
  Number(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

const money = (v) => (v < 0 ? '−$' : '$') + n2(Math.abs(v), 0);

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  try { state.cycle = await loadOpenCycle(); }
  catch (e) { showError(e.message); return; }

  $('cycleLabel').textContent = state.cycle.label;

  const [aRes, cRes, mRes, lRes, cycRes, bRes, fRes, role] = await Promise.all([
    db.from('cycle_assumptions').select('*').eq('cycle_id', state.cycle.id).maybeSingle(),
    db.from('feed_intake_curve').select('*').eq('cycle_id', state.cycle.id).order('week'),
    db.from('cycle_product_mix').select('*').eq('cycle_id', state.cycle.id),
    db.from('product_lines').select('*').order('sort_order'),
    db.from('cycles').select('*').eq('id', state.cycle.id).maybeSingle(),
    db.from('feed_brands').select('*').order('id'),
    db.from('feed_purchases').select('bags, cost_per_bag').eq('cycle_id', state.cycle.id),
    myRole()
  ]);

  state.isOwner = role === 'owner';
  state.brands = bRes.error ? null : (bRes.data || []);
  state.feedMode = cycRes.data?.feed_mode || 'plan';
  state.brandId = cycRes.data?.feed_brand_id ?? null;
  state.boughtFeed = (fRes.data || []).reduce((s, p) => s + Number(p.bags) * Number(p.cost_per_bag), 0);

  // The contract this flock is raised under, if any (030). Its terms are
  // changed on the Pens screen, not here.
  state.contract = null;
  if (cycRes.data?.contract_id) {
    const { data: k } = await db.from('pen_contracts').select('*').eq('id', cycRes.data.contract_id).maybeSingle();
    state.contract = k || null;
  }

  if (aRes.error || !aRes.data) {
    showError('This cycle has no assumptions row, so there is nothing to edit.');
    return;
  }

  state.assumptions = { ...aRes.data };

  // 035: a cycle planned before bedding was counted in bags gets its flat
  // figure turned into bags at the farm's price, to be saved by the owner.
  state.beddingBags = 'bedding_bags' in aRes.data;
  state.beddingConverted = null;
  if (state.beddingBags && aRes.data.bedding_bags == null) {
    const { data: farm } = await db.from('farms').select('bedding_bag_price').eq('id', state.cycle.farm_id ?? -1).maybeSingle();
    const { data: farms } = farm ? { data: [farm] } : await db.from('farms').select('bedding_bag_price').order('id').limit(1);
    const price = Number(farms?.[0]?.bedding_bag_price ?? 43.32);
    const was = Number(aRes.data.bedding_cost);
    state.assumptions.bedding_bag_cost = price;
    state.assumptions.bedding_bags = price > 0 ? Math.round((was / price) * 2) / 2 : 0;
    state.beddingConverted = { was, bags: state.assumptions.bedding_bags, price };
  }
  state.curve = (cRes.data || []).map((r) => ({ ...r }));
  state.lines = lRes.data || [];
  state.mix = (mRes.data || []).map((r) => ({ ...r }));

  renderForm();
  recalc();
  // Only an owner can save the plan (016), so only an owner is asked to.
  if (state.beddingConverted && role === 'owner') {
    const c = state.beddingConverted;
    markDirty();
    $('savedNote').textContent =
      `Bedding is now planned in bags: ${c.bags} bags at $${n2(c.price, 2)} ` +
      `(was a flat $${n2(c.was, 2)}). Save to keep it, or change the bags first.`;
  }

  if (!canEdit(role)) {
    lockForViewer(document.querySelector('.app-shell'),
      'You have view-only access. These figures drive the model, but only an owner or member can change them.');
  }
}

/* ---------- Form ---------------------------------------------------------- */
function renderForm() {
  const host = $('formHost');
  host.textContent = '';

  if (state.contract) {
    host.appendChild(renderContract());
    CONTRACT_GROUPS.forEach((g) => {
      if (g.when && !g.when()) return;
      const base = g.from ? GROUPS.find((x) => x.title === g.from) : {};
      host.appendChild(renderGroup({ ...base, ...g, fields: g.fields || base.fields }));
    });
    host.appendChild(renderCurve());
    return;
  }

  GROUPS.forEach((group) => host.appendChild(renderGroup(group)));
  host.appendChild(renderCurve());
  host.appendChild(renderPrices());
}

/* The terms, read-only, and what the buyer's supplies mean for the sums. */
function renderContract() {
  const k = state.contract;
  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.innerHTML =
    `<div class="panel__head"><h2 class="panel__title">Contract</h2>
       <a class="panel__link" href="pens.html">Change terms</a></div>
     <ul class="pen-terms"></ul>
     <p class="caption" style="margin-top:.6rem">Processing, packaging and your price list do not
       apply to a contract flock: the buyer collects the birds live.</p>`;
  const ul = panel.querySelector('ul');
  const supplied = (what, charge) => (k.inputs_deducted
    ? `${what} supplied by the buyer${charge}, taken off your payout`
    : `${what} supplied and covered by the buyer — no cost to you`);
  [
    `${k.buyer_name} pays ${contractPriceText(k)}`,
    k.buyer_supplies_chicks
      ? supplied('Chicks', k.chick_charge != null ? ` at $${Number(k.chick_charge).toFixed(2)} each` : '')
      : 'You supply the chicks',
    k.buyer_supplies_feed ? supplied('Feed', '') : 'You supply the feed'
  ].forEach((t) => {
    const li = document.createElement('li');
    li.textContent = t;              // the buyer's name is typed by the owner
    ul.appendChild(li);
  });
  return panel;
}

function renderGroup(group) {
  const panel = document.createElement('section');
  panel.className = 'panel';

  const head = document.createElement('div');
  head.innerHTML =
    `<h2 class="panel__title">${group.title}</h2>` +
    (group.hint ? `<p class="caption" style="margin-top:.25rem">${group.hint}</p>` : '');
  panel.appendChild(head);

  if (group.title === 'Feed' && state.contract && state.contract.buyer_supplies_feed) {
    const note = document.createElement('p');
    note.className = 'caption';
    note.style.marginTop = '.5rem';
    note.textContent = state.contract.inputs_deducted
      ? 'The buyer supplies the feed and takes its cost off your payout, so the feed cost below is what comes off.'
      : 'The buyer supplies and covers the feed, so it costs you nothing. These figures only plan the bags.';
    head.appendChild(note);
  }
  if (group.title === 'Feed') panel.appendChild(renderFeedChoice(head));

  const grid = document.createElement('div');
  grid.className = 'setting-grid';

  let fields = state.beddingBags && group.title === 'Costs per cycle'
    ? group.fields.flatMap((f) => (f.key === 'bedding_cost' ? BEDDING_FIELDS : [f]))
    : group.fields;
  if (group.title === 'Costs per cycle' && state.assumptions && 'heating_bottles' in state.assumptions) {
    fields = fields.flatMap((f) => (f.key === 'utilities_cost' ? [...HEATING_FIELDS, f] : [f]));
  }
  fields.forEach((f) => {
    const source = f.src === 'cycle' ? state.cycle : state.assumptions;
    const raw = Number(source[f.key]);
    const shown = f.scale ? raw * f.scale : raw;

    const row = document.createElement('label');
    row.className = 'setting';
    row.innerHTML =
      `<span class="setting__label">${f.label}</span>
       <span class="setting__input">
         <input type="number" inputmode="decimal" step="${f.step}"
                ${f.min != null ? `min="${f.min}"` : ''} ${f.max != null ? `max="${f.max}"` : ''}
                value="${round(shown)}">
         <span class="setting__unit">${f.unit}</span>
       </span>`;

    const input = row.querySelector('input');
    // On a brand, the bag size and prices are the brand's (032), changed on
    // its price list. Fed as bought, the prices are not used at all; the bag
    // size still says how many bags the plan needs.
    if ((brand() && state.feedMode === 'plan' && (f.key === 'bag_size_kg' || PRICE_KEYS.includes(f.key)))
        || (state.feedMode === 'as_purchased' && PRICE_KEYS.includes(f.key))) {
      input.disabled = true;
      row.style.opacity = '.55';
    }
    input.addEventListener('input', () => {
      const v = input.value === '' ? null : Number(input.value);
      if (v === null || !Number.isFinite(v)) return;
      const stored = f.scale ? v / f.scale : v;
      if (f.src === 'cycle') state.cycle[f.key] = stored;
      else state.assumptions[f.key] = stored;
      markDirty();
      recalc();
    });

    grid.appendChild(row);
  });

  panel.appendChild(grid);
  return panel;
}

/* How this cycle's feed is costed: on one brand, or as bought. Hidden before
   032 and for a farm with no brands. Changing it saves at once — it rewrites
   the feed figures below — so it waits until other edits are saved. */
function renderFeedChoice(head) {
  const box = document.createElement('div');
  const brands = (state.brands || []).filter((b) => b.active || b.id === state.brandId);
  if (!state.brands || !brands.length) return box;

  box.className = 'field';
  box.style.marginTop = '1rem';
  box.innerHTML = '<label for="feedChoice">Feed for this cycle</label><select id="feedChoice"></select>' +
    '<span class="field__hint" id="feedChoiceHint"></span>';
  const sel = box.querySelector('select');

  const add = (value, text) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;           // brand names are typed by the owner
    sel.appendChild(o);
  };
  brands.forEach((b) => add(`brand:${b.id}`, `${b.name} (${Number(b.bag_size_kg)} kg bags)`));
  add('mixed', 'Several brands, costed as bought');
  if (state.feedMode === 'plan' && !brand()) add('typed', 'Prices typed below');

  sel.value = state.feedMode === 'as_purchased' ? 'mixed' : (brand() ? `brand:${state.brandId}` : 'typed');
  sel.disabled = !state.isOwner;

  const b = brand();
  const hint = box.querySelector('#feedChoiceHint');
  if (state.feedMode === 'as_purchased') {
    hint.textContent = `Feed counts at what the deliveries logged against this cycle cost — ` +
      `${money(state.boughtFeed)} so far. The prices below are not used. Bag size still sets how many bags the plan needs.`;
    head.querySelector('.caption')?.remove();
  } else if (b) {
    hint.textContent = `Bag size and prices come from the ${b.name} price list, on the Feed store screen. ` +
      'Change them there and every open cycle on this brand follows.';
  } else {
    hint.textContent = 'Choose a brand to take its bag size and prices, or several brands to cost feed as bought.';
  }

  sel.addEventListener('change', async () => {
    showError(null);
    const was = state.feedMode === 'as_purchased' ? 'mixed' : (brand() ? `brand:${state.brandId}` : 'typed');
    if (sel.value === 'typed') return;
    if (state.dirty) {
      sel.value = was;
      showError('Save your other changes first. Changing the feed saves straight away and reloads the figures.');
      return;
    }
    sel.disabled = true;
    const mixed = sel.value === 'mixed';
    const { error } = await db.rpc('set_cycle_feed', {
      p_cycle_id: state.cycle.id,
      p_mode: mixed ? 'as_purchased' : 'plan',
      p_brand_id: mixed ? null : Number(sel.value.split(':')[1])
    });
    if (error) { sel.value = was; sel.disabled = false; showError(error.message); return; }
    await boot();
  });
  return box;
}

function renderCurve() {
  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.innerHTML =
    `<h2 class="panel__title">Weekly feed intake</h2>
     <p class="caption" style="margin-top:.25rem">
       Grams per bird per day. This is the single biggest driver of the conversion
       ratio — if the planner predicts worse than your birds achieve, it is usually
       these numbers rather than the flock.
     </p>`;

  const grid = document.createElement('div');
  grid.className = 'setting-grid';

  state.curve.forEach((wk) => {
    const row = document.createElement('label');
    row.className = 'setting';
    row.innerHTML =
      `<span class="setting__label">Week ${wk.week} <em class="setting__sub">${wk.phase}</em></span>
       <span class="setting__input">
         <input type="number" inputmode="decimal" step="5" min="0" value="${round(wk.g_per_bird_per_day)}">
         <span class="setting__unit">g/day</span>
       </span>`;
    const input = row.querySelector('input');
    input.addEventListener('input', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v)) return;
      wk.g_per_bird_per_day = v;
      markDirty();
      recalc();
    });
    grid.appendChild(row);
  });

  panel.appendChild(grid);
  return panel;
}

function renderPrices() {
  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.innerHTML =
    `<h2 class="panel__title">Sales mix and prices</h2>
     <p class="caption" style="margin-top:.25rem">
       Share of cut-up weight, and what each line sells for. Whole birds have no
       share — they are priced on their own weight.
     </p>
     <div class="mixtotal" id="mixTotal"></div>`;

  const wrap = document.createElement('div');
  wrap.className = 'price-list';

  state.lines.forEach((line) => {
    let row = state.mix.find((m) => m.product_line_id === line.id);
    if (!row) {
      row = { cycle_id: state.cycle.id, product_line_id: line.id,
              mix_share: line.is_whole_bird ? null : 0, price_per_lb: 0 };
      state.mix.push(row);
    }

    const el = document.createElement('div');
    el.className = 'price-row';
    el.innerHTML =
      `<span class="price-row__name">${line.name}</span>
       <span class="setting__input price-row__mix">
         ${line.is_whole_bird
           ? '<span class="price-row__na">whole</span>'
           : `<input type="number" inputmode="decimal" step="0.5" min="0" max="100"
                     value="${round((row.mix_share ?? 0) * 100)}" aria-label="${line.name} share of cut-up weight">
              <span class="setting__unit">%</span>`}
       </span>
       <span class="setting__input price-row__price">
         <span class="setting__unit">$</span>
         <input type="number" inputmode="decimal" step="0.05" min="0"
                value="${round(row.price_per_lb)}" aria-label="${line.name} price per pound">
         <span class="setting__unit">/lb</span>
       </span>`;

    const inputs = el.querySelectorAll('input');
    if (!line.is_whole_bird) {
      inputs[0].addEventListener('input', () => {
        const v = Number(inputs[0].value);
        if (!Number.isFinite(v)) return;
        row.mix_share = v / 100;
        markDirty(); recalc();
      });
    }
    const priceInput = inputs[inputs.length - 1];
    priceInput.addEventListener('input', () => {
      const v = Number(priceInput.value);
      if (!Number.isFinite(v)) return;
      row.price_per_lb = v;
      markDirty(); recalc();
    });

    wrap.appendChild(el);
  });

  panel.appendChild(wrap);
  return panel;
}

function round(v) {
  return Math.round(Number(v ?? 0) * 1000) / 1000;
}

/* ---------- The model ----------------------------------------------------
   Deliberately mirrors 002_views.sql. If these ever drift, the check after
   saving will surface it rather than letting the screen quietly lie.
   ------------------------------------------------------------------------ */
function model() {
  const a = state.assumptions;
  const placed = Number(state.cycle.birds_placed) || 0;
  const mort = Number(a.mortality_rate) || 0;

  const birdsSold = Math.round(placed * (1 - mort));
  const netLb = Number(a.live_weight_lb) * Number(a.dressing_yield) * (1 - Number(a.shrink_loss));
  const totalNetLb = birdsSold * netLb;

  const wholeBirds = Math.round(placed * (1 - mort) * Number(a.whole_bird_share));
  const cutupBirds = birdsSold - wholeBirds;
  const wholeLb = wholeBirds * netLb;
  const cutupLb = cutupBirds * netLb * (1 - Number(a.cutup_trim_loss));

  // Feed, week by week, mortality spread evenly across the weeks.
  const weeks = state.curve.length || 1;
  const bagSize = Number(a.bag_size_kg) || 30;
  const phaseKg = { Starter: 0, Grower: 0, Finisher: 0 };
  let totalFeedKg = 0;

  state.curve.forEach((wk) => {
    const avgBirds = placed - (placed * mort / weeks) * (wk.week - 0.5);
    const kg = (Number(wk.g_per_bird_per_day) * 7 * avgBirds) / 1000;
    phaseKg[wk.phase] = (phaseKg[wk.phase] || 0) + kg;
    totalFeedKg += kg;
  });

  const bagCost = {
    Starter: Number(a.starter_bag_cost),
    Grower: Number(a.grower_bag_cost),
    Finisher: Number(a.finisher_bag_cost)
  };

  let bags = 0, feedCost = 0;
  Object.keys(phaseKg).forEach((p) => {
    const b = Math.ceil(phaseKg[p] / bagSize);
    bags += b;
    feedCost += b * (bagCost[p] || 0);
  });
  // Fed as bought (032): the cost is the deliveries, as in v_cycle_costs.
  if (state.feedMode === 'as_purchased') feedCost = state.boughtFeed;

  // Revenue
  let revenue = 0;
  state.lines.forEach((line) => {
    const row = state.mix.find((m) => m.product_line_id === line.id);
    if (!row) return;
    revenue += line.is_whole_bird
      ? wholeLb * Number(row.price_per_lb)
      : cutupLb * Number(row.mix_share || 0) * Number(row.price_per_lb);
  });

  const cost =
    placed * Number(a.chick_cost) +
    feedCost +
    birdsSold * Number(a.processing_fee) +
    wholeBirds * Number(a.whole_packaging) +
    cutupBirds * Number(a.cutup_labour) +
    cutupLb * Number(a.cutup_packaging_lb) +
    birdsSold * Number(a.chilling_fee) +
    birdsSold * Number(a.transport_fee) +
    beddingCost(a) + heatingCost(a) + Number(a.utilities_cost) + Number(a.labour_cost) +
    Number(a.medication_cost) + Number(a.misc_cost);

  const liveKg = birdsSold * Number(a.live_weight_lb) * LB_PER_KG;

  if (state.contract) return contractModel({ birdsSold, totalNetLb, totalFeedKg, bags, feedCost, liveKg });

  return {
    birdsSold, totalNetLb, totalFeedKg, bags, revenue, cost,
    profit: revenue - cost,
    breakeven: totalNetLb > 0 ? cost / totalNetLb : 0,
    blended: totalNetLb > 0 ? revenue / totalNetLb : 0,
    fcr: liveKg > 0 ? totalFeedKg / liveKg : 0
  };
}

/* The contract's sums, the same as 033's views: gross on live weight, the
   buyer's supplies deducted (or covered), no processing. */
function contractModel({ birdsSold, totalNetLb, totalFeedKg, bags, feedCost, liveKg }) {
  const a = state.assumptions, k = state.contract;
  const placed = Number(state.cycle.birds_placed) || 0;
  const liveLb = birdsSold * Number(a.live_weight_lb);
  const price = Number(k.price);
  const gross = k.price_basis === 'per_lb' ? liveLb * price
    : k.price_basis === 'per_kg' ? liveLb * LB_PER_KG * price
    : birdsSold * price;

  const chicks = !k.buyer_supplies_chicks ? placed * Number(a.chick_cost)
    : k.inputs_deducted ? placed * Number(k.chick_charge || 0) : 0;
  const feed = k.buyer_supplies_feed && !k.inputs_deducted ? 0 : feedCost;
  const deductions = (k.buyer_supplies_chicks && k.inputs_deducted ? chicks : 0)
    + (k.buyer_supplies_feed && k.inputs_deducted ? feed : 0);

  const cost = chicks + feed +
    beddingCost(a) + heatingCost(a) + Number(a.utilities_cost) + Number(a.labour_cost) +
    Number(a.medication_cost) + Number(a.misc_cost);

  const unitQty = k.price_basis === 'per_lb' ? liveLb : k.price_basis === 'per_kg' ? liveLb * LB_PER_KG : birdsSold;
  return {
    birdsSold, totalNetLb, totalFeedKg, bags, revenue: gross, cost,
    profit: gross - cost,
    // Per lb live, as v_cycle_pnl.breakeven_price_lb has it for a contract.
    breakeven: liveLb > 0 ? cost / liveLb : 0,
    blended: liveLb > 0 ? gross / liveLb : 0,
    fcr: liveKg > 0 ? totalFeedKg / liveKg : 0,
    contract: {
      liveLb, gross, deductions, payout: gross - deductions, ownCost: cost - deductions, price,
      breakevenUnit: unitQty > 0 ? cost / unitQty : 0
    }
  };
}

function recalc() {
  const m = model();
  const labels = document.querySelectorAll('#outcome .metric__k');

  if (m.contract) {
    const c = m.contract, unit = UNIT_LIVE[state.contract.price_basis];
    labels[0].textContent = `Break-even, ${UNIT_WORDS[state.contract.price_basis]}`;
    labels[1].textContent = 'Contract price';
    labels[2].textContent = 'Result';
    $('oBreakeven').textContent = `$${n2(c.breakevenUnit, 2)}`;
    $('oBlended').textContent = `$${n2(c.price, 2)}`;
    const pe = $('oProfit');
    pe.textContent = money(m.profit);
    pe.style.color = m.profit < 0 ? 'var(--warn)' : 'var(--accent)';
    const gap = c.price - c.breakevenUnit;
    $('oNote').textContent =
      `${m.birdsSold.toLocaleString('en-US')} birds · ${n2(c.liveLb, 0)} lb live · ` +
      `payout ${money(c.payout)}` + (c.deductions > 0.005 ? ` after ${money(c.deductions)} deducted` : '') +
      ` · your own costs ${money(c.ownCost)} · ${m.bags} bags · FCR ${n2(m.fcr, 2)} · ` +
      (gap >= 0 ? `$${n2(gap, 2)}${unit} clear` : `$${n2(Math.abs(gap), 2)}${unit} short`);
    return;
  }

  labels[0].textContent = 'Breakeven';
  labels[1].textContent = 'Selling at';
  labels[2].textContent = 'Result';

  $('oBreakeven').textContent = `$${n2(m.breakeven, 2)}`;
  $('oBlended').textContent = `$${n2(m.blended, 2)}`;

  const profitEl = $('oProfit');
  profitEl.textContent = money(m.profit);
  profitEl.style.color = m.profit < 0 ? 'var(--warn)' : 'var(--accent)';

  const gap = m.blended - m.breakeven;
  $('oNote').textContent =
    `${m.birdsSold.toLocaleString('en-US')} birds sold · ${n2(m.totalFeedKg, 0)} kg feed · ` +
    `${m.bags} bags · FCR ${n2(m.fcr, 2)} · ` +
    (state.feedMode === 'as_purchased' ? `feed ${money(state.boughtFeed)} bought so far · ` : '') +
    (gap >= 0
      ? `${n2(gap, 2)} a pound clear`
      : `${n2(Math.abs(gap), 2)} a pound short`);

  // The mix has to add to 100% or every part is mispriced. The database
  // rejects over 100; under 100 is legal but almost always a mistake.
  const total = state.mix
    .filter((m2) => m2.mix_share != null)
    .reduce((acc, m2) => acc + Number(m2.mix_share || 0), 0) * 100;

  const el = $('mixTotal');
  if (el) {
    const off = Math.abs(total - 100) > 0.05;
    el.className = 'mixtotal' + (off ? ' mixtotal--off' : '');
    el.textContent = off
      ? `Cut-up shares total ${n2(total, 1)}% — they should come to 100%.`
      : `Cut-up shares total 100%.`;
  }
}

/* ---------- Dirty state --------------------------------------------------- */
function markDirty() {
  state.dirty = true;
  const btn = $('saveBtn');
  btn.disabled = false;
  btn.textContent = 'Save assumptions';
  $('savedNote').textContent = '';
}

/* ---------- Save ---------------------------------------------------------- */
$('saveBtn').addEventListener('click', async () => {
  const btn = $('saveBtn');
  showError(null);

  const total = state.mix
    .filter((m) => m.mix_share != null)
    .reduce((acc, m) => acc + Number(m.mix_share || 0), 0);

  if (total > 1.0001) {
    showError(`Cut-up shares total ${n2(total * 100, 1)}%. Bring them to 100% before saving.`);
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Saving…';

  const a = state.assumptions;
  // The flat figure is kept equal to bags x price, so anything still reading
  // it agrees with the bag plan.
  if (state.beddingBags && a.bedding_bags != null && a.bedding_bag_cost != null) {
    a.bedding_cost = beddingCost(a);
  }
  const { cycle_id, ...assumptionFields } = a;

  const results = await Promise.all([
    db.from('cycle_assumptions').update(assumptionFields).eq('cycle_id', state.cycle.id),
    db.from('cycles').update({
      birds_placed: Math.round(Number(state.cycle.birds_placed)),
      target_sale_age: Math.round(Number(state.cycle.target_sale_age))
    }).eq('id', state.cycle.id),
    db.from('feed_intake_curve').upsert(
      state.curve.map((w) => ({
        cycle_id: state.cycle.id, week: w.week, phase: w.phase,
        g_per_bird_per_day: w.g_per_bird_per_day
      })), { onConflict: 'cycle_id,week' }
    ),
    db.from('cycle_product_mix').upsert(
      state.mix.map((m) => ({
        cycle_id: state.cycle.id, product_line_id: m.product_line_id,
        mix_share: m.mix_share, price_per_lb: m.price_per_lb
      })), { onConflict: 'cycle_id,product_line_id' }
    )
  ]);

  const failed = results.find((r) => r.error);
  if (failed) {
    btn.disabled = false;
    btn.textContent = 'Save assumptions';
    showError(failed.error.message);
    return;
  }

  state.dirty = false;
  btn.textContent = 'Saved';

  // The database is the authority. Read back what it now says and compare with
  // the preview, so a formula that has drifted shows up here rather than in a
  // decision made off a wrong number.
  const { data: pnl } = await db
    .from('v_cycle_pnl')
    .select('*')
    .eq('cycle_id', state.cycle.id)
    .maybeSingle();

  if (pnl) {
    const m = model();
    // For a contract flock (033) both sides are per lb live.
    const drift = Math.abs(Number(pnl.breakeven_price_lb) - m.breakeven);
    $('savedNote').textContent = drift > 0.005
      ? `Saved. Note: the server calculates breakeven at $${n2(pnl.breakeven_price_lb, 2)}, ` +
        `which differs from the preview — trust the server figure.`
      : (state.contract
          ? `Saved. Server agrees: payout ${money(Number(pnl.payout ?? pnl.operating_profit))}, ` +
            `result ${money(Number(pnl.operating_profit))}.`
          : `Saved. Server agrees: breakeven $${n2(pnl.breakeven_price_lb, 2)}, ` +
            `result ${money(Number(pnl.operating_profit))}.`);
  }

  setTimeout(() => {
    if (!state.dirty) { btn.textContent = 'No changes yet'; btn.disabled = true; }
  }, 1600);
});

/* Leaving with unsaved edits loses them, so say so. */
window.addEventListener('beforeunload', (e) => {
  if (!state.dirty) return;
  e.preventDefault();
  e.returnValue = '';
});

boot();
