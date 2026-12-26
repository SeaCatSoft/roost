/* =============================================================================
   Roost — extreme weather warning (037)

   The settings for the morning weather job (backend/alerts/weather_alerts.py)
   and what it found today. The forecast itself is fetched by that job, from
   MET Norway, on the server: MET requires every request to say who is asking,
   which a browser cannot.

   Location: the device's GPS, an address looked up on OpenStreetMap, or
   latitude and longitude typed in. Each is the owner's own action, on this
   screen; nothing is looked up without being asked.

   The ideal temperatures and limits here mirror coop_climate.py exactly.
   ========================================================================== */

import {
  db, isConfigured, $, today, banner, myRole, loadPens, daysBetween
} from './db.js';

const screens = { setup: $('setupScreen'), auth: $('authScreen'), app: $('appScreen') };
const show = (n) => Object.entries(screens).forEach(([k, el]) => { el.hidden = k !== n; });
const showError = (m) => banner($('appError'), $('appErrorText'), m);
const showOk = (m) => banner($('appOk'), $('appOkText'), m);

if (!isConfigured) { show('setup'); throw new Error('Supabase is not configured'); }

const NS = 'http://www.w3.org/2000/svg';
const state = { farm: null, isOwner: false, loc: null, level: 'warning', outlook: null };

const t1 = (n) => `${Number(n).toFixed(0)}°C`;

/* ---------- The birds' needs (mirrors coop_climate.py) -------------------- */
/* Ross's table: the air temperature birds need at each age, by humidity —
   humid air feels warmer, so they need less of it. Day 1 is day-old. */
const ROSS_AGES = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27];
const ROSS_TEMP = {
  40: [36.0, 33.7, 32.5, 31.3, 30.2, 29.0, 27.7, 26.9, 25.7, 24.8],
  50: [33.2, 31.2, 29.9, 28.6, 27.8, 26.8, 25.5, 24.7, 23.5, 22.7],
  60: [30.8, 28.9, 27.7, 26.7, 25.7, 24.8, 23.6, 22.7, 21.7, 20.7],
  70: [29.2, 27.3, 26.0, 25.0, 24.0, 23.0, 21.9, 21.3, 20.2, 19.3],
  80: [27.0, 26.0, 24.0, 23.0, 23.0, 22.0, 21.0, 20.0, 19.0, 18.0]
};
function byAge(row, age) {
  if (age <= ROSS_AGES[0]) return row[0];
  if (age >= ROSS_AGES[ROSS_AGES.length - 1]) return row[row.length - 1];
  for (let i = 0; i < ROSS_AGES.length - 1; i++) {
    const a = ROSS_AGES[i], b = ROSS_AGES[i + 1];
    if (age >= a && age <= b) return row[i] + (row[i + 1] - row[i]) * (age - a) / (b - a);
  }
  return row[row.length - 1];
}
function idealTemp(day, rh = 60) {
  const age = Math.max(day - 1, 0);
  const h = Math.min(Math.max(Number(rh), 40), 80);
  const lo = Math.min(Math.floor(h / 10) * 10, 70);
  const tLo = byAge(ROSS_TEMP[lo], age), tHi = byAge(ROSS_TEMP[lo + 10], age);
  return tLo + (tHi - tLo) * (h - lo) / 10;
}
function limits(day, rh = 60) {
  const ideal = idealTemp(day, rh);
  const hotWarn = Math.max(idealTemp(day) + 6, 31);
  return { ideal, hotWarn, hotDanger: hotWarn + 4, coldWarn: ideal - 4, coldDanger: ideal - 7 };
}

/* ---------- Load ---------------------------------------------------------- */
async function boot() {
  const { data: { session } } = await db.auth.getSession();
  if (!session) { show('auth'); return; }
  show('app');
  showError(null);

  state.isOwner = (await myRole()) === 'owner';
  const { data: farms } = await db.from('farms').select('*').order('id').limit(1);
  if (!farms || !farms.length) { showError('No farm is linked to this account yet.'); return; }
  state.farm = farms[0];
  $('farmName').textContent = state.farm.name;

  if (!('weather_alerts' in state.farm)) {
    showError('This screen needs migration 037. Run backend/migrations/037_weather_warning.sql in Supabase.');
    return;
  }

  const [pens, outlook] = await Promise.all([
    loadPens(),
    db.from('weather_outlooks').select('*').eq('farm_id', state.farm.id)
      .order('for_date', { ascending: false }).limit(1)
  ]);
  state.outlook = outlook.data && outlook.data[0];

  // Today's humidity, from this morning's outlook, for the ideal temperature.
  const hrs = state.outlook && state.outlook.for_date === today() ? (state.outlook.hours || []) : [];
  state.rh = hrs.length ? hrs.reduce((n, h) => n + Number(h.rh), 0) / hrs.length : null;
  renderNeeds(pens || []);
  renderOutlook();
  renderSettings();
}

/* ---------- What each flock needs today --------------------------------------- */
function renderNeeds(pens) {
  const flocks = pens.filter((p) => p.cycle_id);
  $('needsPanel').hidden = !flocks.length;
  const wrap = $('needsTable');
  wrap.textContent = '';
  const head = document.createElement('div');
  head.className = 'settle-row settle-row--head settle-row--4';
  head.innerHTML = `<span>Pen</span><span>Ideal${state.rh != null ? ` at ${Math.round(state.rh)}%` : ''}</span><span>Too hot</span><span>Too cold</span>`;
  wrap.appendChild(head);
  flocks.forEach((p) => {
    const day = Math.max(1, daysBetween(p.placed_on, today()) + 1);
    const l = limits(day, state.rh ?? 60);
    const row = document.createElement('div');
    row.className = 'settle-row settle-row--4';
    const name = document.createElement('span');
    name.textContent = `${p.name} · day ${day}`;   // pen names are typed by the owner
    row.appendChild(name);
    [t1(l.ideal), `feels ${t1(l.hotWarn)}+`, `below ${t1(l.coldWarn)}`].forEach((t) => {
      const s = document.createElement('span');
      s.className = 'tnum';
      s.textContent = t;
      row.appendChild(s);
    });
    wrap.appendChild(row);
  });
}

/* ---------- Today's outlook --------------------------------------------------- */
const LEVEL_TEXT = { ok: 'No warning', watch: 'Worth watching', warning: 'Warning', danger: 'Danger' };

function renderOutlook() {
  const o = state.outlook;
  $('outlookPanel').hidden = !o;
  if (!o) return;
  const isToday = o.for_date === today();
  $('outlookTitle').textContent = isToday ? 'Today' : `Last outlook · ${o.for_date}`;
  const hrs = o.hours || [];
  const outs = hrs.map((h) => h.out);
  $('outlookWhen').textContent =
    `${o.place ? `${o.place} · ` : ''}${outs.length ? `${t1(Math.min(...outs))}–${t1(Math.max(...outs))} outside over the next 24 hours` : ''}` +
    (o.emailed_at ? ' · owners emailed' : '');

  const wrap = $('outlookPens');
  wrap.textContent = '';
  (o.pens || []).forEach((p) => {
    const box = document.createElement('div');
    box.style.cssText = 'padding:.55rem 0;border-top:1px solid color-mix(in srgb, var(--ink) 8%, transparent)';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;gap:.5rem;align-items:baseline;justify-content:space-between';
    const name = document.createElement('strong');
    name.textContent = `${p.pen} · day ${p.day}`;
    const badge = document.createElement('span');
    badge.className = `wx-level wx-level--${p.level}`;
    badge.textContent = LEVEL_TEXT[p.level] || p.level;
    head.append(name, badge);
    const lines = [];
    if (p.hot_windows && p.hot_windows.length) {
      lines.push(`Too hot ${p.hot_windows.join(', ')}: coop up to ${t1(p.max_coop)}, feels like ${t1(p.max_feels)} around ${p.max_at}.`);
    }
    if (p.cold_windows && p.cold_windows.length) {
      lines.push(`Too cold ${p.cold_windows.join(', ')}: coop down to ${t1(p.min_coop)} around ${p.min_at}.`);
    }
    if (!lines.length) lines.push(`Coop ${t1(p.min_coop)}–${t1(p.max_coop)}, ideal ${t1(p.ideal)}.`);
    const text = document.createElement('p');
    text.className = 'caption';
    text.style.marginTop = '.2rem';
    text.textContent = lines.join(' ');
    box.append(head, text);
    wrap.appendChild(box);
  });

  drawChart(o);
}

/* Outside and the oldest flock's coop, hour by hour, with that flock's heat
   warning line. Drawn at the panel's real width so text is true size. */
function drawChart(o) {
  const hrs = o.hours || [];
  const svg = $('wxChart');
  svg.querySelectorAll(':scope > :not(desc)').forEach((n) => n.remove());
  const lead = (o.pens || []).slice().sort((a, b) => b.day - a.day)[0];
  if (!hrs.length || !lead || hrs[0].coop == null) { $('wxWrap').hidden = true; $('wxLegend').textContent = ''; return; }
  $('wxWrap').hidden = false;

  $('wxLegend').innerHTML =
    '<span class="chart-legend__item"><i class="chart-legend__chip" style="background:var(--wx-coop)"></i>Coop</span>' +
    '<span class="chart-legend__item"><i class="chart-legend__chip" style="background:var(--wx-out)"></i>Outside</span>' +
    `<span class="chart-legend__item"><i class="chart-legend__chip chart-legend__chip--line"></i>Too hot (feels ${t1(lead.hot_at)})</span>`;

  const W = Math.max(280, $('wxWrap').clientWidth || 340), H = 190, L = 32, R = 6, T = 10, B = 22;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const vals = hrs.flatMap((h) => [h.out, h.coop]).concat([lead.hot_at]);
  const lo = Math.floor(Math.min(...vals) - 1), hi = Math.ceil(Math.max(...vals) + 1);
  const x = (i) => L + (i / Math.max(hrs.length - 1, 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const el = (n, a) => { const e = document.createElementNS(NS, n); Object.entries(a).forEach(([k, v]) => e.setAttribute(k, v)); svg.appendChild(e); return e; };

  // Grid and y labels.
  const step = hi - lo > 12 ? 4 : 2;
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    el('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: 'var(--chart-grid)', 'stroke-width': 1 });
    const t = el('text', { x: L - 6, y: y(v) + 4, 'font-size': 11, 'text-anchor': 'end', fill: 'var(--ink-3)' });
    t.textContent = `${v}°`;
  }
  // x labels every 6 hours.
  hrs.forEach((h, i) => {
    if (i % 6) return;
    const t = el('text', { x: x(i), y: H - 6, 'font-size': 11, 'text-anchor': i ? 'middle' : 'start', fill: 'var(--ink-3)' });
    t.textContent = h.t.slice(11, 16);
  });
  // The flock's heat line: dashed, neutral ink.
  el('line', { x1: L, x2: W - R, y1: y(lead.hot_at), y2: y(lead.hot_at), stroke: 'var(--chart-plan)', 'stroke-width': 1.5, 'stroke-dasharray': '4 4', opacity: 0.7 });

  const path = (key) => hrs.map((h, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(h[key]).toFixed(1)}`).join('');
  el('path', { d: path('out'), fill: 'none', stroke: 'var(--wx-out)', 'stroke-width': 2, 'stroke-linejoin': 'round' });
  el('path', { d: path('coop'), fill: 'none', stroke: 'var(--wx-coop)', 'stroke-width': 2, 'stroke-linejoin': 'round' });

  // Hover: a crosshair and the hour's figures.
  const cross = el('line', { y1: T, y2: H - B, stroke: 'var(--chart-axis)', 'stroke-width': 1, opacity: 0 });
  const dots = ['out', 'coop'].map((k) => el('circle', { r: 4, fill: k === 'out' ? 'var(--wx-out)' : 'var(--wx-coop)', stroke: 'var(--page-2)', 'stroke-width': 2, opacity: 0 }));
  const hit = el('rect', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent' });
  const tip = $('wxTip');
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = (ev.clientX - r.left) * (W / r.width);
    const i = Math.max(0, Math.min(hrs.length - 1, Math.round((px - L) / (W - L - R) * (hrs.length - 1))));
    const h = hrs[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('opacity', 1);
    dots[0].setAttribute('cx', x(i)); dots[0].setAttribute('cy', y(h.out)); dots[0].setAttribute('opacity', 1);
    dots[1].setAttribute('cx', x(i)); dots[1].setAttribute('cy', y(h.coop)); dots[1].setAttribute('opacity', 1);
    tip.innerHTML =
      `<div class="chart-tip__title">${h.t.slice(11, 16)}</div>` +
      `<div class="chart-tip__row"><i class="chart-legend__chip" style="background:var(--wx-coop)"></i><span>Coop</span><span>${h.coop.toFixed(1)}°C</span></div>` +
      `<div class="chart-tip__row"><span>Feels like</span><span>${h.feels.toFixed(1)}°C</span></div>` +
      `<div class="chart-tip__row"><i class="chart-legend__chip" style="background:var(--wx-out)"></i><span>Outside</span><span>${h.out.toFixed(1)}°C</span></div>` +
      `<div class="chart-tip__row"><span>Humidity</span><span>${h.rh}%</span></div>`;
    tip.style.left = `${(x(i) / W) * 100}%`;
    tip.style.top = '0px';
    tip.classList.add('is-on');
  };
  hit.addEventListener('pointermove', move);
  hit.addEventListener('pointerdown', move);
  hit.addEventListener('pointerleave', () => {
    tip.classList.remove('is-on');
    [cross, ...dots].forEach((e) => e.setAttribute('opacity', 0));
  });

  $('wxNote').textContent = `Coop line is for ${lead.pen} (day ${lead.day}), the oldest flock. Forecast from MET Norway.`;
}
window.addEventListener('resize', () => { if (state.outlook) drawChart(state.outlook); });

/* ---------- Settings (owner) ---------------------------------------------------- */
function renderSettings() {
  const f = state.farm;
  $('setPanel').hidden = !state.isOwner;
  if (!state.isOwner) return;
  $('wxOn').checked = !!f.weather_alerts;
  state.loc = f.weather_lat != null
    ? { lat: Number(f.weather_lat), lon: Number(f.weather_lon), place: f.weather_place || '', tz: f.weather_tz || deviceTz() }
    : null;
  renderLoc();
  setLevel(f.weather_email_level || 'warning');
  $('adjInput').value = Number(f.coop_offset_adjust ?? 0);
}

const deviceTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

function renderLoc() {
  const l = state.loc;
  $('locNow').textContent = l
    ? `${l.place ? `${l.place} · ` : ''}${l.lat.toFixed(4)}, ${l.lon.toFixed(4)} · time zone ${l.tz}`
    : 'Not set yet. The warning cannot run until it is.';
  if (l) { $('latInput').value = l.lat.toFixed(4); $('lonInput').value = l.lon.toFixed(4); }
}

function setLevel(v) {
  state.level = v;
  $('levelSeg').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.value === v)));
}
$('levelSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setLevel(b.dataset.value); });

/* GPS: the device's own location, asked for by the browser. The address is
   then looked up on OpenStreetMap only to show which place that is. */
$('gpsBtn').addEventListener('click', () => {
  showError(null); showOk(null);
  if (!navigator.geolocation) { showError('This browser cannot give a location. Type the address instead.'); return; }
  const btn = $('gpsBtn');
  btn.disabled = true; btn.textContent = 'Finding you…';
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const lat = pos.coords.latitude, lon = pos.coords.longitude;
    let place = '';
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${lat}&lon=${lon}`,
        { headers: { Accept: 'application/json' } });
      if (r.ok) place = shortPlace((await r.json()).display_name || '');
    } catch { /* the coordinates are what matter */ }
    state.loc = { lat, lon, place, tz: deviceTz() };
    renderLoc();
    btn.disabled = false; btn.textContent = 'Use my location (GPS)';
    showOk(`Found${place ? `: ${place}` : ''}. Press Save to keep it.`);
  }, (err) => {
    btn.disabled = false; btn.textContent = 'Use my location (GPS)';
    showError(err.code === 1
      ? 'Location was not allowed. Allow it in the browser, or type the address.'
      : 'The location could not be found. Try again outside, or type the address.');
  }, { enableHighAccuracy: true, timeout: 15000 });
});

const shortPlace = (s) => s.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 3).join(', ');

$('addrBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const q = $('addrInput').value.trim();
  if (q.length < 3) { showError('Type more of the address.'); return; }
  const btn = $('addrBtn');
  btn.disabled = true; btn.textContent = 'Finding…';
  const wrap = $('addrResults');
  wrap.textContent = '';
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(q)}`,
      { headers: { Accept: 'application/json' } });
    const list = r.ok ? await r.json() : [];
    if (!list.length) { wrap.innerHTML = '<p class="caption">Nothing found. Try the parish or a nearby village.</p>'; }
    list.forEach((hit) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn';
      b.style.cssText = 'display:block;width:100%;text-align:left;white-space:normal;margin-bottom:.35rem';
      b.textContent = hit.display_name;   // from OpenStreetMap: text, never markup
      b.addEventListener('click', () => {
        state.loc = { lat: Number(hit.lat), lon: Number(hit.lon), place: shortPlace(hit.display_name), tz: deviceTz() };
        renderLoc();
        wrap.textContent = '';
        showOk('Location chosen. Press Save to keep it.');
      });
      wrap.appendChild(b);
    });
  } catch {
    showError('The address search could not be reached. Try again, or use GPS.');
  }
  btn.disabled = false; btn.textContent = 'Find';
});

$('coordBtn').addEventListener('click', () => {
  showError(null); showOk(null);
  const lat = Number($('latInput').value), lon = Number($('lonInput').value);
  if ($('latInput').value === '' || !(lat >= -90 && lat <= 90)) { showError('Latitude is a number from -90 to 90.'); return; }
  if ($('lonInput').value === '' || !(lon >= -180 && lon <= 180)) { showError('Longitude is a number from -180 to 180.'); return; }
  state.loc = { lat, lon, place: state.loc?.place && Math.abs(state.loc.lat - lat) < 0.01 ? state.loc.place : '', tz: state.loc?.tz || deviceTz() };
  renderLoc();
  showOk('Press Save to keep it.');
});

$('saveBtn').addEventListener('click', async () => {
  showError(null); showOk(null);
  const on = $('wxOn').checked;
  const adj = Number($('adjInput').value || 0);
  if (!(adj >= -5 && adj <= 5)) { showError('The coop correction is -5 to 5°C.'); return; }
  if (on && !state.loc) { showError('Set the farm\'s location first: the warning needs to know where to look.'); return; }

  const btn = $('saveBtn');
  btn.disabled = true; btn.textContent = 'Saving…';
  const { error } = await db.from('farms').update({
    weather_alerts: on,
    weather_lat: state.loc ? Math.round(state.loc.lat * 1e5) / 1e5 : null,
    weather_lon: state.loc ? Math.round(state.loc.lon * 1e5) / 1e5 : null,
    weather_place: state.loc?.place || null,
    weather_tz: state.loc?.tz || null,
    weather_email_level: state.level,
    coop_offset_adjust: Math.round(adj * 2) / 2
  }).eq('id', state.farm.id);
  btn.disabled = false; btn.textContent = 'Save';
  if (error) { showError(error.message); return; }
  showOk(on
    ? `Saved. The owners will be emailed at ${state.level === 'danger' ? 'danger only' : 'a warning or worse'}, checked each morning at 6am.`
    : 'Saved. The weather warning is off.');
  await boot();
});

boot();
