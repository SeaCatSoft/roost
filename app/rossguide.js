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
