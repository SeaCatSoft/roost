/* =============================================================================
   Roost — live-weight forecast

   What will the birds weigh on a given day? Two independent answers, from
   two kinds of evidence, blended — and the gap between them shown as the
   range, so a confident-looking number never hides a disagreement.

   1. GROWTH CURVE (the breed). The Ross 308 standard says what a bird of
      that age should weigh. Weigh-ins say where this flock sits against it —
      say 92% of standard. A flock tracking at 92% tends to keep tracking
      near 92%, so the forecast is the standard for that day x the flock's
      own percentage. Uses the weigh-ins and the breed data.

   2. FEED CONVERSION (the feed). From the last weigh-in, the birds gain
      what they eat divided by how efficiently they turn feed into weight:
        - how much they will eat: the farm's own feed intake curve (grams per
          bird per day, on Assumptions), scaled by how this flock is actually
          eating against that curve over the last week of bag openings;
        - how efficiently: this flock's own recent FCR — feed eaten between
          its last two weigh-ins, over the weight gained between them.
      Uses the bags opened on the daily check and the weigh-ins.

   The forecast is the average of the two when both can be worked out, and
   the growth curve alone when feed has not been logged.

   Stated assumptions, also said on screen:
     - FCR from the last weigh-ins holds. It worsens a little as birds get
       heavier, so the feed answer runs a little high far out.
     - The breed table stops at day 42; past it, the standard is extended at
       its last week's daily gain.
     - Weight is per bird alive; collected or dying birds change the total,
       not the average.
   ========================================================================== */

import { BREED_STANDARD, daysBetween, ageOfDay } from './db.js';

/* The breed standard, extended past its last point at the last week's
   daily gain rather than held flat (db.js's standardWeightAt holds it flat,
   which is right for drawing a chart, wrong for forecasting a late pickup). */
export function breedWeightAt(cycleDay) {
  // A cycle day, looked up at its age (day 1 = day-old): see db.js ageOfDay.
  const day = ageOfDay(cycleDay);
  const keys = Object.keys(BREED_STANDARD).map(Number).sort((a, b) => a - b);
  const first = keys[0], last = keys[keys.length - 1], prev = keys[keys.length - 2];
  if (day <= first) return BREED_STANDARD[first];
  if (day >= last) {
    const gain = (BREED_STANDARD[last] - BREED_STANDARD[prev]) / (last - prev);
    return BREED_STANDARD[last] + gain * (day - last);
  }
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (day >= a && day <= b) {
      return BREED_STANDARD[a] + (BREED_STANDARD[b] - BREED_STANDARD[a]) * ((day - a) / (b - a));
    }
  }
  return null;
}

/* The farm's own target, as a curve: the breed curve's shape, scaled so it
   lands exactly on the target weight on the target day. A flock planned to
   finish at 5.5 lb on day 42 is then measured against where it should be on
   the way there, not only against the breed's own (heavier) objective. */
export function targetWeightAt(day, targetG, targetDay) {
  const end = breedWeightAt(targetDay);
  if (!(targetG > 0) || !(end > 0)) return null;
  return breedWeightAt(day) * (targetG / end);
}

/* Planned grams per bird per day on a day of the cycle, from the weekly
   intake curve; past the last week on file, the last week's rate. */
function plannedIntakeG(curve, day) {
  if (!curve.length) return null;
  const week = Math.ceil(day / 7);
  const row = curve.find((w) => Number(w.week) === week) || curve[curve.length - 1];
  return Number(row.g_per_bird_per_day);
}

/* Everything the forecast needs, gathered once.
     placedOn    cycle's placed_on (ISO date)
     todayDay    today's day of the cycle
     samples     [{ day_number, avg_weight_g }]
     openings    [{ opened_on }] bag ticks from the daily check
     bagSizeKg   kg in a bag
     birdsAlive  birds alive today
     curve       [{ week, g_per_bird_per_day }]
   Returns { ok, reason } or a model with at(day). */
export function buildForecast({ placedOn, todayDay, samples, openings, bagSizeKg, birdsAlive, curve, chickG = null }) {
  const s = (samples || [])
    .map((x) => ({ day: Number(x.day_number), g: Number(x.avg_weight_g) }))
    .filter((x) => x.day > 0 && x.g > 0)
    .sort((a, b) => a.day - b.day);
  if (!s.length) return { ok: false, reason: 'Weigh a sample of birds first: the forecast starts from a real weight.' };

  const latest = s[s.length - 1];
  const sortedCurve = (curve || []).slice().sort((a, b) => a.week - b.week);
  const birds = Math.max(Number(birdsAlive) || 0, 1);
  const bagG = (Number(bagSizeKg) || 30) * 1000;
  const openDays = (openings || []).map((o) => daysBetween(placedOn, o.opened_on) + 1);
  const feedPerBirdG = (fromDay, toDay) =>   // bags opened on days fromDay < d <= toDay
    openDays.filter((d) => d > fromDay && d <= toDay).length * bagG / birds;

  // ---- 1. Where the flock sits against the breed. The latest weigh-in
  // counts double the one before it (if that was within ten days), so one
  // odd weigh-in moves the forecast without swinging it.
  const ratioOf = (x) => x.g / breedWeightAt(x.day);
  const before = s.length > 1 ? s[s.length - 2] : null;
  const ratio = before && latest.day - before.day <= 10
    ? (2 * ratioOf(latest) + ratioOf(before)) / 3
    : ratioOf(latest);

  // ---- 2a. How efficiently: feed eaten between a weigh-in about a week or
  // more back and the latest, over the weight gained. With only one
  // weigh-in, everything since the chicks arrived (42 g at day 0).
  const base = s.slice(0, -1).reverse().find((x) => latest.day - x.day >= 7)
    || (s.length > 1 ? s[s.length - 2] : { day: 1, g: chickG || BREED_STANDARD[0] });
  const gain = latest.g - base.g;
  const eaten = feedPerBirdG(base.day, latest.day);
  let fcr = gain > 0 && eaten > 0 ? eaten / gain : null;
  if (fcr !== null && (fcr < 0.8 || fcr > 4)) fcr = null;   // not believable: a feed gap or a bad weigh-in

  // ---- 2b. How much: the last seven days' bag openings against the plan
  // for those days. Held between 60% and 140% — beyond that it is far more
  // likely a gap in the ticks than a real change in appetite.
  let intake = null;
  if (sortedCurve.length) {
    const from = Math.max(todayDay - 7, 0);
    const actual = feedPerBirdG(from, todayDay);
    let planned = 0;
    for (let d = from + 1; d <= todayDay; d++) planned += plannedIntakeG(sortedCurve, d) || 0;
    if (actual > 0 && planned > 0) intake = Math.min(1.4, Math.max(0.6, actual / planned));
  }
  const feedOk = fcr !== null && sortedCurve.length > 0;
  const intakeUsed = intake ?? 1;

  function at(day) {
    const growth = breedWeightAt(day) * ratio;
    let feed = null;
    if (feedOk) {
      let g = 0;
      for (let d = latest.day + 1; d <= day; d++) g += (plannedIntakeG(sortedCurve, d) || 0) * intakeUsed;
      feed = latest.g + g / fcr;
      if (day <= latest.day) feed = latest.g;
    }
    const g = feed === null ? growth : (growth + feed) / 2;
    return {
      day, g, growth, feed,
      low: feed === null ? growth : Math.min(growth, feed),
      high: feed === null ? growth : Math.max(growth, feed),
      totalKg: g * birds / 1000
    };
  }

  const warnings = [];
  if (todayDay - latest.day > 7) {
    warnings.push(`The last weigh-in was ${todayDay - latest.day} days ago. Weigh again for a sharper forecast.`);
  }
  if (!openDays.length) warnings.push('No bags have been ticked as opened, so only the growth curve is used.');
  else if (fcr === null) warnings.push('The feed and weigh-ins do not give a believable FCR yet, so only the growth curve is used.');
  else if (intake === null) warnings.push('No bags were ticked in the last week, so the flock is assumed to be eating to plan.');

  return {
    ok: true, at, latest, ratio, fcr, intake, intakeUsed, birds, feedOk, warnings,
    base
  };
}

/* One sentence on how the forecast was made, for under the number. */
export function describeForecast(m) {
  const pct = Math.round(m.ratio * 100);
  const parts = [`Growth curve: this flock is at ${pct}% of the Ross 308 standard, from the weigh-in on day ${m.latest.day}.`];
  if (m.feedOk) {
    parts.push(`Feed conversion: FCR ${m.fcr.toFixed(2)} since day ${m.base.day}` +
      (m.intake !== null ? `, eating ${Math.round(m.intake * 100)}% of the planned intake this week.` : ', eating to plan.'));
    parts.push('The forecast is the average of the two; the range is the gap between them.');
  }
  return parts.join(' ');
}
