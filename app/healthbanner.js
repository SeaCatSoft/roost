/* =============================================================================
   Roost — health on the home screen, as a banner (039)

   Shown on the dashboard and My Farm, for each open flock:
     * a treatment that won't be clear of its withdrawal period by the sale
       day (error banner — the birds can't be sold for meat until it is);
     * the catch countdown, from 7 days out: today's step, or the next one;
     * a drop of 10% or more in water against the days before (Ross: often
       the first sign of trouble).
   Says nothing before 039, or when there is nothing to say.
   ========================================================================== */

import { db, today, daysBetween } from './db.js';
import { catchPlan } from './rossguide.js';

const ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
  'aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z"/></svg>';

const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const nice = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

export async function showHealthBanner(farmId, after) {
  if (!after) return;
  const cyc = await db.from('cycles')
    .select('id, label, house_id, placed_on, target_sale_age, contract_id, catch_at')
    .eq('farm_id', farmId).is('closed_at', null);
  if (cyc.error || !cyc.data || !cyc.data.length) return;
  const ids = cyc.data.map((c) => c.id);
  const [treat, water, pens] = await Promise.all([
    db.from('v_treatments').select('cycle_id, product, clear_on, clashes_with_sale').in('cycle_id', ids),
    db.from('v_water_daily').select('cycle_id, day_number, litres_per_day').in('cycle_id', ids),
    db.from('v_pens').select('cycle_id, name').eq('farm_id', farmId)
  ]);
  if (treat.error) return;
  const penName = new Map((pens.data || []).map((p) => [p.cycle_id, p.name]));
  const many = cyc.data.length > 1;

  const bad = [], warn = [];
  cyc.data.forEach((c) => {
    const who = many ? `${penName.get(c.id) || c.label}: ` : '';
    const saleOn = addDays(c.placed_on, c.target_sale_age - 1);

    (treat.data || []).filter((t) => t.cycle_id === c.id && t.clashes_with_sale).forEach((t) => {
      bad.push(`${who}${t.product} isn't clear until ${nice(t.clear_on)}, after the sale day (${nice(saleOn)})`);
    });

    const left = daysBetween(today(), saleOn);
    if (left >= 0 && left <= 7) {
      const steps = catchPlan(saleOn, c.catch_at, !!c.contract_id).filter((s) => s.key !== 'withdrawal');
      const now = steps.filter((s) => s.on === today());
      const next = steps.find((s) => s.on > today());
      const what = c.contract_id ? 'pickup' : 'catch';
      const head = left === 0 ? `${what} today` : `${what} in ${left} day${left === 1 ? '' : 's'}`;
      warn.push(`${who}${head}` + (now.length ? ` — today: ${now.map((s) => s.title.toLowerCase()).join('; ')}`
        : next ? ` — next: ${next.title.toLowerCase()}, ${nice(next.on)}` : ''));
    }

    const days = (water.data || []).filter((w) => w.cycle_id === c.id && Number(w.litres_per_day) > 0)
      .map((w) => ({ d: Number(w.day_number), l: Number(w.litres_per_day) })).sort((a, b) => a.d - b.d);
    const last = days[days.length - 1];
    const dayNow = daysBetween(c.placed_on, today()) + 1;
    if (last && last.d >= dayNow - 1) {
      const prev = days.filter((x) => x.d < last.d && x.d >= last.d - 3);
      const avg = prev.length ? prev.reduce((n, x) => n + x.l, 0) / prev.length : null;
      if (avg && (last.l - avg) / avg <= -0.1) {
        warn.push(`${who}water down ${Math.round((avg - last.l) / avg * 100)}% on day ${last.d} — check the drinkers and the birds`);
      }
    }
  });

  if (!bad.length && !warn.length) return;
  const el = document.createElement('div');
  el.className = `banner ${bad.length ? 'banner--error' : 'banner--warn'}`;
  el.style.marginTop = '1.25rem';
  el.innerHTML = `${ICON}<div></div>`;
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  // Pen and product names are typed by people: text, never markup.
  el.lastChild.textContent = [...bad, ...warn].map(cap).join('. ') + '. ';
  const a = document.createElement('a');
  a.href = 'health.html';
  a.textContent = 'Health';
  a.style.textDecoration = 'underline';
  el.lastChild.appendChild(a);
  after.insertAdjacentElement('afterend', el);
}
