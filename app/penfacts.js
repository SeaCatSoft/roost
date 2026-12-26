/* =============================================================================
   Roost — what Ross would want to know about each pen (Batch 3)

   For Pens and Start a cycle:
     * floor area (houses.floor_area_m2, 001) and, with a flock in, its
       stocking density now (from the latest weighing) and at the sale weight
       (the flock's target, or the breed curve if it has none);
     * for an empty pen, the rest since the last flock left — from its last
       processing run or pickup, or the day it was closed.
   ========================================================================== */

import { db, daysBetween, today } from './db.js';
import { breedWeightAt } from './growth.js';

const KG_PER_LB = 0.45359237;
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00`); d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/* pens: rows of v_pens. Returns Map house_id -> facts. */
export async function loadPenFacts(pens) {
  const facts = new Map();
  if (!pens || !pens.length) return facts;
  const houseIds = pens.map((p) => p.house_id);
  const openIds = pens.filter((p) => p.cycle_id).map((p) => p.cycle_id);

  const [houses, closed, samples, assume] = await Promise.all([
    db.from('houses').select('id, floor_area_m2').in('id', houseIds),
    db.from('cycles').select('id, label, house_id, closed_at')
      .in('house_id', houseIds).not('closed_at', 'is', null).order('closed_at', { ascending: false }),
    openIds.length ? db.from('sample_weights').select('cycle_id, day_number, avg_weight_g').in('cycle_id', openIds) : { data: [] },
    openIds.length ? db.from('cycle_assumptions').select('cycle_id, live_weight_lb').in('cycle_id', openIds) : { data: [] }
  ]);
  const area = new Map((houses.data || []).map((h) => [h.id, h.floor_area_m2 == null ? null : Number(h.floor_area_m2)]));

  // The last flock out of each empty pen.
  const lastClosed = new Map();
  (closed.data || []).forEach((c) => { if (!lastClosed.has(c.house_id)) lastClosed.set(c.house_id, c); });
  const lastIds = [...lastClosed.values()].map((c) => c.id);
  let outDates = new Map();
  if (lastIds.length) {
    const [runs, picks] = await Promise.all([
      db.from('processing_runs').select('cycle_id, processed_on').in('cycle_id', lastIds),
      db.from('contract_pickups').select('cycle_id, picked_up_on').in('cycle_id', lastIds)
    ]);
    [...(runs.data || []).map((r) => [r.cycle_id, r.processed_on]),
     ...((picks.error ? [] : picks.data) || []).map((r) => [r.cycle_id, r.picked_up_on])]
      .forEach(([id, d]) => { if (!outDates.has(id) || d > outDates.get(id)) outDates.set(id, d); });
  }

  pens.forEach((p) => {
    const f = { area: area.get(p.house_id) ?? null };
    if (p.cycle_id) {
      const alive = Number(p.birds_alive ?? p.birds_placed) || 0;
      const latest = (samples.data || []).filter((s) => s.cycle_id === p.cycle_id)
        .sort((a, b) => b.day_number - a.day_number)[0];
      const a = (assume.data || []).find((x) => x.cycle_id === p.cycle_id);
      const targetKg = a && Number(a.live_weight_lb) > 0 ? Number(a.live_weight_lb) * KG_PER_LB
        : breedWeightAt(p.target_sale_age) / 1000;
      f.alive = alive;
      f.targetKg = targetKg;
      f.targetFromBreed = !(a && Number(a.live_weight_lb) > 0);
      f.saleOn = addDays(p.placed_on, p.target_sale_age - 1);
      if (f.area > 0) {
        f.nowKgM2 = latest ? alive * Number(latest.avg_weight_g) / 1000 / f.area : null;
        f.nowDay = latest ? latest.day_number : null;
        f.saleKgM2 = alive * targetKg / f.area;
        f.birdsM2 = alive / f.area;
      }
    } else {
      const c = lastClosed.get(p.house_id);
      if (c) {
        const out = outDates.get(c.id) || String(c.closed_at).slice(0, 10);
        f.lastLabel = c.label;
        f.lastOutOn = out;
        f.restDays = daysBetween(out, today());
      }
    }
    facts.set(p.house_id, f);
  });
  return facts;
}
