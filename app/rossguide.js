/* =============================================================================
   Roost — rules from the Ross broiler manuals, in one place

   From the Ross Broiler Management Handbook (2025) and the Ross Broiler
   Pocket Guide (2015). Kept together so the Weights screen and the daily
   check say the same thing.

   Day numbers here are Roost's cycle days: day 1 is the day the chicks
   arrive, which Ross calls day-old (age 0). "7 days of age" is day 8.
   ========================================================================== */

/* When Ross says to weigh (Handbook, Key Management Timetable): day-old,
   7, 14 and 21 days of age, then weekly. As cycle days. */
export const WEIGH_AGES = [0, 7, 14, 21, 28, 35, 42, 49, 56];
export const ageText = (day) => {
  const age = Math.max(0, day - 1);
  return age === 0 ? 'day-old' : `${age} day${age === 1 ? '' : 's'} old`;
};

/* The next weigh-in Ross would want, from today: a scheduled age not yet
   covered by a weighing within a day of it, plus one within 2-3 days of
   the sale day (Handbook: "repeatedly sampled close to processing age").
   Returns { day, reason } or null. */
export function nextWeighIn(todayDay, sampleDays, saleDay, chickStartDone) {
  const covered = (d) => sampleDays.some((s) => Math.abs(s - d) <= 1);
  const due = [];
  if (!chickStartDone) due.push({ day: 1, reason: 'the day-old chick weight' });
  WEIGH_AGES.slice(1).forEach((age) => {
    const day = age + 1;
    if (day <= saleDay && !covered(day)) {
      due.push({ day, reason: age === 7 ? 'the 4.5× check on the chick start' : 'the weekly weight' });
    }
  });
  const pre = saleDay - 2;
  if (pre > 1 && !covered(pre)) due.push({ day: pre, reason: '2–3 days before the sale, for the final weight' });
  // Overdue ones still count until a day has passed; then the next one.
  const live = due.filter((d) => d.day >= todayDay - 1).sort((a, b) => a.day - b.day);
  return live[0] || null;
}

/* How many birds to weigh (Handbook, Monitoring Live Weight): at least 100
   or 1% of the flock, whichever is larger — and more for an uneven flock
   (Table 3.2: 65 at CV 8%, 100 at 10%, 140 at 12%). */
export function sampleSizeFor(birdsAlive, cv) {
  const base = Math.max(100, Math.ceil((Number(birdsAlive) || 0) * 0.01));
  const byCv = cv == null ? 0 : cv <= 8 ? 65 : cv <= 10 ? 100 : 140;
  return Math.max(base, byCv);
}

/* Uniformity% — the share of birds within ±10% of the average — from CV%
   (Handbook Table 3.1), or exactly from individual weights when there are. */
const CV_TO_UNI = [[5, 95], [6, 90], [7, 85], [8, 79], [9, 73], [10, 68], [11, 64],
  [12, 60], [13, 56], [14, 52], [15, 50], [16, 47]];
export function uniformityFromCv(cv) {
  if (cv == null) return null;
  if (cv <= 5) return 95;
  if (cv >= 16) return 47;
  for (let i = 0; i < CV_TO_UNI.length - 1; i++) {
    const [c0, u0] = CV_TO_UNI[i], [c1, u1] = CV_TO_UNI[i + 1];
    if (cv >= c0 && cv <= c1) return u0 + (u1 - u0) * (cv - c0) / (c1 - c0);
  }
  return null;
}
export function uniformityOf(weights) {
  if (!weights || weights.length < 2) return null;
  const mean = weights.reduce((a, b) => a + b, 0) / weights.length;
  const within = weights.filter((w) => Math.abs(w - mean) <= mean * 0.1).length;
  return (within / weights.length) * 100;
}

/* The chick start (Handbook, Chick Management and Table 3.3). */
export const SEVEN_DAY_MULTIPLE = 4.5;          // 7-day weight / day-old weight, minimum
export const FIRST_WEEK_MORTALITY = 1;          // %, Pocket Guide: high early mortality is >1%
export const CROP_FILL_TARGETS = [               // % of chicks with full crops
  { key: 'crop_fill_2h', hours: 2, target: 75, op: '≥' },
  { key: 'crop_fill_8h', hours: 8, target: 80, op: '>' },
  { key: 'crop_fill_24h', hours: 24, target: 95, op: '>' },
  { key: 'crop_fill_48h', hours: 48, target: 100, op: '≥' }
];
export const VENT_TEMP = [39.4, 40.5];           // C, first 4-5 days
export const BROODING_SCORE = ['Excellent', 'Very good', 'Good', 'Average', 'Poor', 'Very poor'];
/* How much more uneven the flock got from day-old to 7 days, in CV points:
   0 excellent ... +5 very poor. Over +3, review brooding before the next flock. */
export function broodingScore(cvDayOld, cvDay7) {
  if (cvDayOld == null || cvDay7 == null) return null;
  const diff = Math.round(cvDay7 - cvDayOld);
  return { diff, label: BROODING_SCORE[Math.min(Math.max(diff, 0), 5)] };
}

/* ---------- Water (039) ------------------------------------------------------
   Ross: at 21°C birds drink 1.6–1.8 litres of water per kg of feed, and
   about 6.5% more for each degree warmer. A change in water intake is often
   the first sign of a health problem. */
export const WATER_RATIO_21C = [1.6, 1.8];
export function expectedWaterRatio(tempC) {
  const t = Number.isFinite(Number(tempC)) && tempC !== null ? Number(tempC) : 21;
  const k = 1 + 0.065 * Math.max(0, t - 21);
  return [WATER_RATIO_21C[0] * k, WATER_RATIO_21C[1] * k];
}

/* The water picture from v_water_daily rows ({day_number, litres_per_day})
   and the feed opened each day (Map day -> kg). Compares the latest day
   with the three before it, and water with feed over the last 7 days that
   have water. tempC: the average house temperature recorded, if any. */
export function waterSummary(rows, feedKgByDay, birdsAlive, tempC) {
  const days = rows.filter((r) => Number(r.litres_per_day) > 0)
    .map((r) => ({ day: Number(r.day_number), litres: Number(r.litres_per_day) }))
    .sort((a, b) => a.day - b.day);
  if (!days.length) return null;
  const last = days[days.length - 1];
  const before = days.filter((d) => d.day < last.day && d.day >= last.day - 3);
  const prevAvg = before.length ? before.reduce((n, d) => n + d.litres, 0) / before.length : null;
  const change = prevAvg ? (last.litres - prevAvg) / prevAvg * 100 : null;

  const week = days.filter((d) => d.day > last.day - 7);
  const water = week.reduce((n, d) => n + d.litres, 0);
  let feed = 0;
  for (let d = last.day - 6; d <= last.day; d++) feed += feedKgByDay.get(d) || 0;
  const ratio = feed > 0 && week.length >= 3 ? water / feed : null;
  const expected = expectedWaterRatio(tempC);

  const notes = [];
  // Birds drink more every day as they grow, so a fall is the warning sign.
  if (change != null && change <= -10) {
    notes.push(`Water is down ${Math.round(-change)}% on the days before. Ross: a drop in water is often the first sign of trouble — check drinkers, the lines and the birds.`);
  } else if (change != null && change >= 30) {
    notes.push(`Water is up ${Math.round(change)}% on the days before — a hot day, or worth checking for a leak.`);
  }
  if (ratio != null && ratio < expected[0] * 0.85) {
    notes.push(`${ratio.toFixed(1)} litres per kg of feed is low for the temperature (Ross: about ${expected[0].toFixed(1)}–${expected[1].toFixed(1)}). Check the birds can reach water easily.`);
  } else if (ratio != null && ratio > expected[1] * 1.5) {
    notes.push(`${ratio.toFixed(1)} litres per kg of feed is high (Ross: about ${expected[0].toFixed(1)}–${expected[1].toFixed(1)} at this temperature). Water may be going to waste — leaks or spillage wet the litter — or the birds are hot.`);
  }
  return {
    lastDay: last.day, litres: last.litres, prevAvg, change, ratio, expected,
    per1000: birdsAlive ? last.litres / birdsAlive * 1000 : null,
    days, notes
  };
}

/* ---------- Withdrawal (039) ------------------------------------------------- */
export const TREATMENT_KINDS = { vaccine: 'Vaccine', medication: 'Medication', vitamin: 'Vitamins', other: 'Other' };
export const ROUTES = { water: 'In the water', feed: 'In the feed', injection: 'Injection', spray: 'Spray', eye_drop: 'Eye drop', other: 'Other' };

/* ---------- The catch (039) ---------------------------------------------------
   Ross: 23 hours of light for at least 3 days before catching; feed off 8–12
   hours before processing (counting the catch and the journey); water on
   until catching starts; feeders raised, heaters off, lights dimmed or blue
   during the catch. Returns the steps with the date each one is due, given
   the sale date (YYYY-MM-DD) and, if set, when catching starts. For a
   contract flock the plant processes after a journey, so the feed-off
   window allows about 2 hours for it. */
export function catchPlan(saleOn, catchAt, isContract) {
  const day = (n) => { const d = new Date(`${saleOn}T12:00:00`); d.setDate(d.getDate() + n); return d; };
  const iso = (d) => { const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const clock = (d) => d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const steps = [
    { on: iso(day(-7)), key: 'withdrawal', title: 'Check every treatment is clear by sale day',
      text: 'No bird can be sold until each medicine\'s withdrawal period has passed. Roost checks the treatments logged below.' },
    { on: iso(day(-3)), key: 'light', title: 'Lights on 23 hours a day until the catch',
      text: 'Ross: at least 3 days of 23 hours\' light before catching, so the birds keep eating steadily. If the house has lights.' },
    { on: iso(day(-3)), key: 'weigh', title: 'Weigh for the final weight',
      text: 'A sample 2–3 days out tells you, and the buyer, what to expect on the day.', href: 'weights.html' },
    { on: iso(day(-2)), key: 'prepare', title: 'Book the catch and get ready',
      text: (isContract ? 'Confirm the pickup time and the number of crates with the buyer. ' : 'Confirm the processing time and crates. ') +
        'Replace wet litter by the doors and clear the way out. Don\'t change the feeding or lights from here on — it upsets the birds\' eating.' }
  ];
  let feed = 'Take the feed away 8–12 hours before the birds are processed, counting the catching and any journey. Leave the water on.';
  if (catchAt) {
    const c = new Date(catchAt);
    const lead = isContract ? 2 : 0;     // hours from catching to processing
    const from = new Date(c.getTime() - (12 - lead) * 3600e3);
    const to = new Date(c.getTime() - (8 - lead) * 3600e3);
    feed = `Take the feed away between ${clock(from)} and ${clock(to)}` +
      (isContract ? ' (allowing about 2 hours from pickup to the plant). ' : '. ') +
      'Leave the water on until catching starts, then lift the drinkers.';
  }
  steps.push({ on: catchAt ? iso(new Date(new Date(catchAt).getTime() - 10 * 3600e3)) : iso(day(-1)), key: 'feed', title: 'Feed off', text: feed });
  steps.push({ on: catchAt ? iso(new Date(catchAt)) : saleOn, key: 'catch', title: isContract ? 'Pickup' : 'Catch',
    text: 'Raise the feeders out of the way, heaters off, keep air moving. Dim the lights or use a blue light so the birds stay calm, and catch gently.' });
  return steps;
}

/* ---------- Stocking density (Batch 3) ----------------------------------------
   Ross, Stocking Density in Hot Climates: in open-sided houses with poor
   environmental control, at most 20–25 kg of bird per m² at processing, and
   16–18 kg/m² at the hottest times of the year; with no environmental
   control, birds are not recommended above 3 kg live. Roost's coops are
   taken as open-sided with no cooling (as the weather warning assumes).
   Hottest months in Barbados: June to October. */
export const DENSITY = { ok: 20, max: 25, hot: 18 };
export const HOT_MONTHS = [5, 6, 7, 8, 9];            // Jun–Oct, as Date.getMonth()
export function densityCheck(kgPerM2, saleIso) {
  if (kgPerM2 == null || !Number.isFinite(kgPerM2)) return null;
  const hot = saleIso ? HOT_MONTHS.includes(new Date(`${saleIso}T12:00:00`).getMonth()) : false;
  if (kgPerM2 > DENSITY.max) {
    return { level: 'bad', text: `Over Ross's ${DENSITY.ok}–${DENSITY.max} kg/m² for open-sided houses in a hot climate. Fewer birds, or sell some earlier.` };
  }
  if (hot && kgPerM2 > DENSITY.hot) {
    return { level: 'bad', text: `The sale falls in the hottest months, when Ross advises 16–${DENSITY.hot} kg/m² in open-sided houses.` };
  }
  if (kgPerM2 > DENSITY.ok) {
    return { level: 'warn', text: `At the top of Ross's ${DENSITY.ok}–${DENSITY.max} kg/m² for open-sided houses — watch them closely in hot weather.` };
  }
  return { level: 'good', text: `Within Ross's ${DENSITY.ok}–${DENSITY.max} kg/m² for open-sided houses in a hot climate.` };
}

/* ---------- Rest between flocks ------------------------------------------------
   Ross: "a good rule for broilers is to leave 10–14 days of downtime before
   placing the next flock" — the time between the last birds leaving and the
   next chicks arriving. */
export const REST_DAYS = [10, 14];

/* ---------- Flock results --------------------------------------------------------
   Ross, Appendix 4. PEF = livability % × live weight kg ÷ (age days × FCR)
   × 100 — higher is better, and best compared at similar ages. Adjusted FCR
   = FCR + (target kg − actual kg) ÷ 4.5, to compare flocks at one weight;
   Ross warns that adjusting by more than about 0.227 kg distorts it. */
export function pef(livabilityPct, liveKg, ageDays, fcr) {
  if (!(livabilityPct > 0 && liveKg > 0 && ageDays > 0 && fcr > 0)) return null;
  return (livabilityPct * liveKg) / (ageDays * fcr) * 100;
}
export function adjustedFcr(fcr, actualKg, targetKg) {
  if (!(fcr > 0 && actualKg > 0 && targetKg > 0)) return null;
  return { value: fcr + (targetKg - actualKg) / 4.5, stretched: Math.abs(targetKg - actualKg) > 0.227 };
}
