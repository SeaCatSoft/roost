/* =============================================================================
   Roost — pickup and settlement (034)

   For a flock raised under contract: the buyer collects the birds live, load
   by load. Each load is recorded here — birds and the live weight on the
   scale — and the contract is settled on what was actually collected, set
   beside the plan from the Assumptions screen.

   The sums are v_contract_settlement's, never this file's: gross on the
   weight collected, less what the buyer supplied and deducts, is the
   payout; less what the farm spent itself, the result. From here the owner
   can raise the invoice for the payout and close the flock.

   Which flock: ?cycle=ID if given (a closed one, from the history), else the
   selected pen's flock when it is under contract, else the first pen that
   has a contract flock in it.
   ========================================================================== */

import {
  db, isConfigured, $, today, banner, myRole, canEdit, daysBetween, dateForDay,
  loadPens, currentPen, selectPen, mountPenSwitcher, contractPriceText
} from './db.js';
import { buildForecast, describeForecast } from './growth.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showOk = (m) => banner($('appOk'), $('appOkText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const LB_PER_KG = 2.20462262;
const UNIT_WORDS = { per_lb: 'per lb live', per_kg: 'per kg live', per_bird: 'per bird' };

const state = {
  farm: null, role: null, isOwner: false, readOnly: true,
  s: null, alive: null, pickups: [], unit: 'lb', cycle: null, model: null, todayDay: 1
};

const num = (n, d = 0) =>
  Number(n ?? 0).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const money = (n, d = 2) => {
  const v = Number(n ?? 0);
  return `${v < 0 ? '−' : ''}$${num(Math.abs(v), d)}`;
};
const shortDate = (iso) => iso
  ? new Date(iso + 'T00:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  : '—';

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  state.role = await myRole();
  state.isOwner = state.role === 'owner';
  state.readOnly = !canEdit(state.role);

  const { data: farms } = await db.from('farms').select('id, name').order('id').limit(1);
  if (!farms || !farms.length) { showError('No farm is linked to this account yet.'); return; }
  state.farm = farms[0];

  // Which flock.
  const asked = new URLSearchParams(window.location.search).get('cycle');
  const pens = await loadPens();
  let cycleId = asked && /^\d+$/.test(asked) ? Number(asked) : null;
  if (!cycleId && pens && pens.length) {
    const sel = currentPen(pens);
    const pick = sel && sel.contract_id && sel.cycle_id ? sel
      : pens.find((p) => p.contract_id && p.cycle_id);
    if (pick) {
      cycleId = pick.cycle_id;
      selectPen(pick.house_id);
      mountPenSwitcher(pens, pick.house_id);
    } else if (sel) {
      mountPenSwitcher(pens, sel.house_id);
    }
  }

  if (!cycleId) { notContract('No pen has a flock under contract right now. Put a pen under contract on the Pens screen, or start a contract flock.'); return; }

  const [settle, pickups, progress] = await Promise.all([
    db.from('v_contract_settlement').select('*').eq('cycle_id', cycleId).maybeSingle(),
    db.from('contract_pickups').select('*').eq('cycle_id', cycleId)
      .order('picked_up_on', { ascending: false }).order('id', { ascending: false }),
    db.from('v_cycle_progress').select('birds_alive').eq('cycle_id', cycleId).maybeSingle()
  ]);

  if (settle.error) {
    showError(settle.error.message.includes('does not exist')
      ? 'This screen needs migration 034. Run backend/migrations/034_contract_pickups.sql in Supabase.'
      : `Could not load the settlement: ${settle.error.message}`);
    return;
  }
  if (!settle.data) {
    notContract('This pen\'s flock is your own, not under contract. Record your own birds on the Processing screen.');
    return;
  }

  state.s = settle.data;
  state.pickups = pickups.data || [];
  state.alive = progress.data ? Number(progress.data.birds_alive) : null;

  $('notContract').hidden = true;
  $('settleBody').hidden = false;
  renderHead();
  renderSettlement();
  await renderForecast();
  renderPickupForm();
  renderPickups();
  renderInvoice();
  renderClose();
}

function notContract(text) {
  $('buyerLine').textContent = state.farm ? state.farm.name : '';
  $('cycleTitle').textContent = 'Pickup and settlement';
  $('termsLine').textContent = '';
  $('settleBody').hidden = true;
  $('notContract').hidden = false;
  $('notContractText').textContent = text;
}

/* ---------- Head ------------------------------------------------------------ */
function renderHead() {
  const s = state.s;
  $('buyerLine').textContent = `${s.label}${s.closed_at ? ' (closed)' : ''}`;
  $('cycleTitle').textContent = `Collected by ${s.buyer_name}`;
  const bits = [`Pays ${contractPriceText(s)}`];
  if (s.buyer_supplies_chicks) bits.push(`supplies the chicks${s.inputs_deducted ? ` at ${money(s.chick_charge)} each, deducted` : ', covered'}`);
  if (s.buyer_supplies_feed) bits.push(`supplies the feed${s.inputs_deducted ? ', deducted' : ', covered'}`);
  $('termsLine').textContent = bits.join(' · ') + '.';
}

/* ---------- Settlement -------------------------------------------------------- */
function renderSettlement() {
  const s = state.s;
  const picked = Number(s.pickups) > 0;

  $('payoutBig').textContent = picked ? money(s.payout, 0) : money(s.planned_payout, 0);
  $('payoutOf').textContent = picked
    ? `payout on ${num(s.birds_picked)} bird${Number(s.birds_picked) === 1 ? '' : 's'} collected · plan ${money(s.planned_payout, 0)}`
    : 'planned payout · nothing collected yet';

  const avgPlan = Number(s.planned_birds) > 0 ? Number(s.planned_live_lb) / Number(s.planned_birds) : null;
  const rows = [
    ['Birds collected', num(s.planned_birds), picked ? num(s.birds_picked) : '—'],
    ['Live weight', `${num(s.planned_live_lb)} lb`, picked ? `${num(s.live_lb_picked)} lb` : '—'],
    ['Average a bird', avgPlan ? `${num(avgPlan, 2)} lb` : '—', picked ? `${num(s.avg_lb_per_bird, 2)} lb` : '—'],
    ['Gross', money(s.planned_gross, 0), picked ? money(s.gross, 0) : '—', true],
    ['Less what the buyer supplied', money(-Number(s.planned_deductions || 0), 0),
      picked ? money(-Number(s.deductions), 0) : '—'],
    ['Payout', money(s.planned_payout, 0), picked ? money(s.payout, 0) : '—', true],
    ['Your own costs', money(-Number(s.planned_own_costs || 0), 0), money(-Number(s.own_costs), 0)],
    ['Result', money(s.planned_result, 0), picked ? money(s.result, 0) : '—', true]
  ];

  const wrap = $('settleTable');
  wrap.textContent = '';
  const head = document.createElement('div');
  head.className = 'settle-row settle-row--head';
  head.innerHTML = '<span></span><span>Plan</span><span>Actual</span>';
  wrap.appendChild(head);
  rows.forEach(([label, plan, actual, strong]) => {
    const row = document.createElement('div');
    row.className = 'settle-row' + (strong ? ' settle-row--strong' : '');
    [label, plan, actual].forEach((t, i) => {
      const span = document.createElement('span');
      span.textContent = t;
      if (i) span.className = 'tnum';
      row.appendChild(span);
    });
    wrap.appendChild(row);
  });

  // What the actual column is made of, so a surprise can be traced.
  const notes = [];
  if (Number(s.chick_deduction) > 0) notes.push(`chicks ${money(s.chick_deduction, 0)} (${num(s.birds_placed)} placed × ${money(s.chick_charge)})`);
  if (Number(s.feed_deduction) > 0) notes.push(`feed ${money(s.feed_deduction, 0)} (deliveries logged against this flock)`);
  let text = notes.length ? `Deducted: ${notes.join('; ')}. ` : '';
  if (s.buyer_supplies_feed && s.inputs_deducted && Number(s.feed_bought) === 0) {
    text += 'No feed deliveries are logged against this flock yet, so nothing is deducted for feed. Log the buyer\'s deliveries in the Feed store. ';
  }
  text += 'Your own costs are the expenses logged against this flock' +
    (s.buyer_supplies_feed ? '.' : ', plus the feed you bought for it.');
  if (picked && Number(s.planned_birds) > 0) {
    const short = Number(s.planned_birds) - Number(s.birds_picked);
    if (short > 0 && state.alive) text += ` ${num(state.alive)} bird${state.alive === 1 ? '' : 's'} still in the pen.`;
  }
  $('settleNote').textContent = text;
}

/* ---------- Collection day forecast ------------------------------------------------ */
/* The weight on the day the buyer collects, from growth.js, and what that
   would pay at the contract price. Open flocks only: once it is closed the
   pickups have said what the weight was. */
async function renderForecast() {
  const s = state.s;
  $('forecastPanel').hidden = !!s.closed_at;
  if (s.closed_at) return;

  const [cyc, samples, bags, assumptions, curve] = await Promise.all([
    db.from('cycles').select('id, placed_on, birds_placed, target_sale_age').eq('id', s.cycle_id).maybeSingle(),
    db.from('sample_weights').select('day_number, avg_weight_g').eq('cycle_id', s.cycle_id).order('day_number'),
    db.from('feed_bag_openings').select('opened_on').eq('cycle_id', s.cycle_id),
    db.from('cycle_assumptions').select('bag_size_kg, live_weight_lb').eq('cycle_id', s.cycle_id).maybeSingle(),
    db.from('feed_intake_curve').select('week, g_per_bird_per_day').eq('cycle_id', s.cycle_id).order('week')
  ]);
  state.cycle = cyc.data;
  if (!state.cycle) { $('forecastPanel').hidden = true; return; }
  state.plannedLb = Number(assumptions.data?.live_weight_lb ?? 0);

  state.todayDay = Math.max(1, daysBetween(state.cycle.placed_on, today()) + 1);
  state.model = buildForecast({
    placedOn: state.cycle.placed_on,
    todayDay: state.todayDay,
    samples: samples.data || [],
    openings: bags.data || [],
    bagSizeKg: Number(assumptions.data?.bag_size_kg ?? 30),
    birdsAlive: state.alive ?? state.cycle.birds_placed,
    curve: curve.data || []
  });

  const input = $('fDate');
  input.min = today();
  if (!input.value) {
    const target = dateForDay(state.cycle.placed_on, state.cycle.target_sale_age);
    input.value = target < today() ? today() : target;
  }
  forecastFor();
}

$('fDate').addEventListener('change', forecastFor);

function forecastFor() {
  const m = state.model, s = state.s;
  $('fUseBtn').hidden = true;
  if (!m || !m.ok) {
    $('fWeight').textContent = '—';
    $('fSub').textContent = '';
    $('fStats').innerHTML = '';
    $('fNote').textContent = m ? m.reason : '';
    return;
  }
  const date = $('fDate').value || today();
  const day = daysBetween(state.cycle.placed_on, date) + 1;
  const r = m.at(day);
  const lb = r.g / 453.59237;
  const birds = state.alive ?? m.birds;
  const totalLb = lb * birds;

  const gross = s.price_basis === 'per_lb' ? totalLb * s.price
    : s.price_basis === 'per_kg' ? (totalLb / LB_PER_KG) * s.price : birds * s.price;
  // Deductions do not depend on the weight; the plan's are the best guess.
  const payout = gross - Number(s.planned_deductions || 0);

  $('fWeight').textContent = `${num(lb, 2)} lb`;
  $('fSub').textContent = `a bird on day ${day}` + (r.high - r.low > 20
    ? ` · likely ${num(r.low / 453.59237, 2)}–${num(r.high / 453.59237, 2)} lb` : '');
  $('fStats').innerHTML =
    `<div><div class="metric__k">Total live</div><div class="metric__v tnum">${num(totalLb)} lb</div></div>
     <div><div class="metric__k">Gross</div><div class="metric__v tnum">${money(gross, 0)}</div></div>
     <div><div class="metric__k">Payout</div><div class="metric__v tnum">${money(payout, 0)}</div></div>`;
  $('fNote').textContent =
    `${describeForecast(m)} For the ${num(birds)} bird${birds === 1 ? '' : 's'} in the pen today, ` +
    `less ${money(s.planned_deductions || 0, 0)} the plan expects to be deducted. ` +
    (m.warnings.length ? `${m.warnings.join(' ')} ` : '') +
    `The plan on Assumptions has ${num(state.plannedLb, 2)} lb a bird on day ${state.cycle.target_sale_age}.`;

  // Owners can carry the forecast into the plan, so the settlement's plan
  // column and the profit figures follow it.
  const differs = Math.abs(lb - state.plannedLb) >= 0.01 || day !== Number(state.cycle.target_sale_age);
  $('fUseBtn').hidden = !state.isOwner || !differs;
  $('fUseBtn').textContent = `Use ${num(lb, 2)} lb on day ${day} as the plan`;
  state.forecastPick = { lb: Math.round(lb * 100) / 100, day };
}

$('fUseBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const pick = state.forecastPick;
  if (!pick) return;
  const btn = $('fUseBtn');
  btn.disabled = true;
  const [a, c] = await Promise.all([
    db.from('cycle_assumptions').update({ live_weight_lb: pick.lb }).eq('cycle_id', state.s.cycle_id),
    db.from('cycles').update({ target_sale_age: pick.day }).eq('id', state.s.cycle_id)
  ]);
  btn.disabled = false;
  const err = a.error || c.error;
  if (err) { showError(`Could not update the plan: ${err.message}`); return; }
  showOk(`The plan now has ${num(pick.lb, 2)} lb a bird, collected on day ${pick.day}. Change it any time on Assumptions.`);
  await boot();
});

/* ---------- Recording a pickup -------------------------------------------------- */
function renderPickupForm() {
  const open = !state.s.closed_at;
  $('pickupPanel').hidden = state.readOnly || !open;
  if ($('pickupPanel').hidden) return;
  if (!$('pDate').value) $('pDate').value = today();
  if (!$('pBirds').value && state.alive) $('pBirds').placeholder = `up to ${num(state.alive)}`;
  pickupHint();
}

document.querySelectorAll('[data-segment="unit"] button').forEach((b) => b.addEventListener('click', () => {
  state.unit = b.getAttribute('data-value');
  document.querySelectorAll('[data-segment="unit"] button').forEach((x) =>
    x.setAttribute('aria-pressed', String(x === b)));
  $('pWeightUnit').textContent = state.unit;
  pickupHint();
}));
['pBirds', 'pWeight'].forEach((id) => $(id).addEventListener('input', pickupHint));

const weightLb = () => {
  const w = Number($('pWeight').value);
  return state.unit === 'kg' ? w * LB_PER_KG : w;
};

function pickupHint() {
  const birds = Number($('pBirds').value), lb = weightLb();
  if (!(birds > 0) || !(lb > 0)) {
    $('pHint').textContent = state.unit === 'kg'
      ? 'Kilos are kept as pounds; the contract price is applied in its own unit either way.'
      : '';
    return;
  }
  const s = state.s;
  const gross = s.price_basis === 'per_lb' ? lb * s.price
    : s.price_basis === 'per_kg' ? (lb / LB_PER_KG) * s.price : birds * s.price;
  $('pHint').textContent = `${num(lb / birds, 2)} lb a bird · this load is worth ${money(gross, 0)} before deductions.`;
}

$('pickupBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const date = $('pDate').value || today();
  const birds = Number($('pBirds').value);
  const lb = weightLb();

  if (!Number.isInteger(birds) || birds <= 0) { showError('Enter how many birds were collected — a whole number.'); return; }
  if (!(lb > 0)) { showError('Enter the live weight of the load.'); return; }
  if (date > today()) { showError('A pickup cannot be dated in the future.'); return; }
  // A live broiler is a few pounds. Far outside that, the weight is almost
  // always one bird's, or in the other unit.
  const each = lb / birds;
  if (each < 1 || each > 15) {
    showError(`That is ${num(each, 2)} lb a bird. Enter the weight of the whole load, and check pounds or kilos is set right.`);
    return;
  }
  if (state.alive != null && birds > state.alive) {
    showError(`Only ${num(state.alive)} bird${state.alive === 1 ? '' : 's'} are recorded as alive in this flock. ` +
      'Check the count, or the losses on the daily check.');
    return;
  }

  const btn = $('pickupBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('contract_pickups').insert({
    farm_id: state.farm.id, cycle_id: state.s.cycle_id, picked_up_on: date, birds,
    live_weight_lb: Math.round(lb * 100) / 100,
    notes: $('pNotes').value.trim() || null
  });
  btn.disabled = false; btn.textContent = 'Record pickup';
  if (error) { showError(error.message); return; }

  $('pBirds').value = ''; $('pWeight').value = ''; $('pNotes').value = '';
  showOk(`${num(birds)} birds, ${num(lb)} lb live, recorded.`);
  await boot();
});

/* ---------- The pickups -------------------------------------------------------- */
function renderPickups() {
  $('pickupsSection').hidden = !state.pickups.length;
  const wrap = $('pickupsList');
  wrap.textContent = '';
  const canRemove = !state.readOnly && !state.s.closed_at;

  state.pickups.forEach((p) => {
    const el = document.createElement('div');
    el.className = canRemove ? 'age-row age-row--removable' : 'age-row';
    el.innerHTML =
      `<span class="age-row__label">${shortDate(p.picked_up_on)}</span>
       <span style="font-size:.8125rem;color:var(--ink-2);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
       <span class="age-row__val tnum">${num(p.live_weight_lb)} lb</span>`;
    // Notes are typed by people: text, never markup.
    // The plant's report (040): dead on arrival and condemned, when known.
    const hasReport = 'birds_doa' in p;
    const lost = hasReport ? Number(p.birds_doa || 0) + Number(p.birds_condemned || 0) : 0;
    el.children[1].textContent = `${num(p.birds)} birds · ${num(Number(p.live_weight_lb) / p.birds, 2)} lb each` +
      (lost ? ` · plant: ${num(p.birds_doa)} DOA, ${num(p.birds_condemned)} condemned` : '') +
      (p.notes ? ` · ${p.notes}` : '');
    if (canRemove) el.appendChild(twoTap('Remove', 'Remove pickup?', async () => {
      const { error } = await db.from('contract_pickups').delete().eq('id', p.id);
      if (error) { showError(`Could not remove that pickup: ${error.message}`); return; }
      await boot();
    }, 'chip-btn chip-btn--danger'));
    wrap.appendChild(el);
    if (hasReport && !state.readOnly) wrap.appendChild(plantReport(p));
  });
}

/* The plant's report on a pickup (040), which usually comes a day or two
   later: birds dead on arrival and condemned. Ross counts both among a
   flock's results (they show on Batches); the payout is unchanged. */
function plantReport(p) {
  const box = document.createElement('details');
  box.className = 'plant-report';
  const sum = document.createElement('summary');
  sum.textContent = Number(p.birds_doa || 0) + Number(p.birds_condemned || 0)
    ? 'Change the plant report' : 'Add the plant report';
  box.appendChild(sum);
  const body = document.createElement('div');
  body.className = 'plant-report__body';
  const field = (label, value) => {
    const l = document.createElement('label');
    l.className = 'setting';
    l.innerHTML = '<span class="setting__label"></span><span class="setting__input"><input type="number" inputmode="numeric" min="0" step="1"></span>';
    l.firstChild.textContent = label;
    l.querySelector('input').value = value || 0;
    body.appendChild(l);
    return l.querySelector('input');
  };
  const doa = field('Dead on arrival', p.birds_doa);
  const con = field('Condemned at the plant', p.birds_condemned);
  const save = document.createElement('button');
  save.type = 'button'; save.className = 'chip-btn'; save.setAttribute('data-press', '');
  save.textContent = 'Save';
  save.addEventListener('click', async () => {
    showError(null); showOk(null);
    const a = Number(doa.value || 0), b = Number(con.value || 0);
    if (![a, b].every((n) => Number.isInteger(n) && n >= 0)) { showError('The plant counts are whole numbers, 0 or more.'); return; }
    if (a + b > p.birds) { showError(`That is more than the ${num(p.birds)} birds on this pickup.`); return; }
    const { error } = await db.from('contract_pickups').update({ birds_doa: a, birds_condemned: b }).eq('id', p.id);
    if (error) { showError(error.message); return; }
    showOk(`Plant report saved: ${num(a)} dead on arrival, ${num(b)} condemned.`);
    await boot();
  });
  body.appendChild(save);
  box.appendChild(body);
  return box;
}

/* ---------- The invoice ---------------------------------------------------------- */
/* One line for the payout, with the working in the description and notes:
   invoice lines cannot be negative, so the deductions are shown, not billed. */
function renderInvoice() {
  const s = state.s;
  $('invoicePanel').hidden = !state.isOwner;
  if (!state.isOwner) return;

  const picked = Number(s.pickups) > 0;
  $('invoiceBtn').hidden = true;
  $('invoiceLink').hidden = true;

  if (s.invoice_id) {
    const differs = Math.abs(Number(s.invoice_total) - Number(s.payout)) > 0.005;
    $('invoiceText').textContent = `${s.invoice_number} raised for ${money(s.invoice_total)} (${s.invoice_status}).` +
      (differs ? ` The payout is now ${money(s.payout)} — pickups or deductions changed since. ` +
        'Void that invoice in Invoices and raise it again here.' : '');
    $('invoiceLink').hidden = false;
    return;
  }
  if (!picked) {
    $('invoiceText').textContent = 'Record the pickups first. The invoice is for the payout on what was actually collected.';
    return;
  }
  if (!(Number(s.payout) > 0)) {
    $('invoiceText').textContent = `The payout is ${money(s.payout)}, so there is nothing to invoice: what the buyer supplied comes to more than the birds are worth.`;
    return;
  }
  $('invoiceText').textContent = `A draft invoice to ${s.buyer_name} for the payout, ${money(s.payout)}, ` +
    'with the weight, the price and each deduction written on it. Check it and send it from Invoices.';
  $('invoiceBtn').hidden = false;
  $('invoiceBtn').textContent = `Raise invoice for ${money(s.payout)}`;
}

$('invoiceBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const s = state.s;
  const btn = $('invoiceBtn');
  btn.disabled = true;

  // The buyer as a customer: the one the contract names, else one of the
  // same name, else a new one — remembered on the contract for next time.
  let customerId = s.customer_id;
  let terms = 30;
  if (!customerId) {
    const { data: found } = await db.from('customers').select('id, payment_terms_days')
      .eq('farm_id', state.farm.id).eq('name', s.buyer_name).maybeSingle();
    if (found) { customerId = found.id; terms = found.payment_terms_days; }
    else {
      const { data: made, error } = await db.from('customers')
        .insert({ farm_id: state.farm.id, name: s.buyer_name }).select('id, payment_terms_days').single();
      if (error) { btn.disabled = false; showError(`Could not add ${s.buyer_name} as a customer: ${error.message}`); return; }
      customerId = made.id; terms = made.payment_terms_days;
    }
    await db.from('pen_contracts').update({ customer_id: customerId }).eq('id', s.contract_id);
  } else {
    const { data: c } = await db.from('customers').select('payment_terms_days').eq('id', customerId).maybeSingle();
    if (c) terms = c.payment_terms_days;
  }

  const due = new Date(today() + 'T00:00:00');
  due.setDate(due.getDate() + Number(terms ?? 30));
  const p = (n) => String(n).padStart(2, '0');
  const dueISO = `${due.getFullYear()}-${p(due.getMonth() + 1)}-${p(due.getDate())}`;

  const qty = s.price_basis === 'per_bird' ? `${num(s.birds_picked)} birds`
    : s.price_basis === 'per_kg' ? `${num(Number(s.live_lb_picked) / LB_PER_KG, 1)} kg live`
    : `${num(s.live_lb_picked, 1)} lb live`;
  const working = [`Gross ${money(s.gross)} (${qty} at ${money(s.price)} ${UNIT_WORDS[s.price_basis]})`];
  if (Number(s.chick_deduction) > 0) working.push(`less chicks supplied ${money(s.chick_deduction)} (${num(s.birds_placed)} × ${money(s.chick_charge)})`);
  if (Number(s.feed_deduction) > 0) working.push(`less feed supplied ${money(s.feed_deduction)}`);

  const { error } = await db.rpc('save_invoice', {
    p_farm_id: state.farm.id,
    p_customer_id: customerId,
    p_issued_on: today(),
    p_due_on: dueISO,
    p_lines: [{
      description: `${s.label}: ${num(s.birds_picked)} birds collected live, ${qty} at ${money(s.price)} ${UNIT_WORDS[s.price_basis]}, net of deductions`,
      units: 1,
      unit_price: Number(Number(s.payout).toFixed(2))
    }],
    p_cycle_id: s.cycle_id,
    p_notes: `${working.join(', ')} = payout ${money(s.payout)}.`
  });
  btn.disabled = false;
  if (error) { showError(`Could not raise the invoice: ${error.message}`); return; }

  showOk(`Draft invoice to ${s.buyer_name} for ${money(s.payout)} raised. Check it and send it from Invoices.`);
  await boot();
});

/* ---------- Closing the flock ---------------------------------------------------- */
function renderClose() {
  const s = state.s;
  $('closePanel').hidden = !state.isOwner || !!s.closed_at || !Number(s.pickups);
  if ($('closePanel').hidden) return;
  $('closeText').textContent = state.alive
    ? `${num(state.alive)} bird${state.alive === 1 ? '' : 's'} still recorded in the pen. Close ${s.label} once the buyer has collected the last load; ` +
      'its records stay for comparison and the pen is free for the next flock.'
    : `Every bird is accounted for. Close ${s.label} to free the pen for the next flock; its records stay for comparison.`;

  const old = $('closeBtn');
  const btn = twoTap(`Close ${s.label}`, `Close ${s.label}?`, async () => {
    const { error } = await db.rpc('archive_cycle', { p_cycle_id: s.cycle_id });
    if (error) { showError(`Could not close ${s.label}: ${error.message}`); return; }
    showOk(`${s.label} closed. Start the next flock from Start a cycle.`);
    window.location.href = `settle.html?cycle=${s.cycle_id}`;
  }, 'btn btn--glass');
  btn.id = 'closeBtn';
  btn.style.cssText = 'width:100%;min-height:44px';
  old.replaceWith(btn);
}

/* Two taps: the first arms it, the second acts. Disarms if left alone. */
function twoTap(label, askLabel, action, className) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.setAttribute('data-press', '');
  btn.textContent = label;
  let armed = null;
  btn.addEventListener('click', async () => {
    if (!armed) {
      btn.textContent = askLabel;
      armed = setTimeout(() => { armed = null; btn.textContent = label; }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    btn.disabled = true;
    showError(null); showOk(null);
    await action();
    btn.disabled = false;
    btn.textContent = label;
  });
  return btn;
}

boot();
