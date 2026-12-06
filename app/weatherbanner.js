/* =============================================================================
   Roost — today's weather warning, as a banner (037)

   Shown on the dashboard and My Farm when this morning's weather job found a
   pen likely to be too hot or too cold today. It reads the job's saved
   outlook; it never fetches a forecast itself. Nothing shows before 037, or
   on a day with no warning.
   ========================================================================== */

import { db, today } from './db.js';

const ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
  'aria-hidden="true"><path d="M12 8.5v5M12 17h.01"/><circle cx="12" cy="12" r="9.5"/></svg>';

export async function showWeatherBanner(farmId, after) {
  if (!after) return;
  const { data, error } = await db.from('weather_outlooks').select('pens, worst')
    .eq('farm_id', farmId).eq('for_date', today()).maybeSingle();
  if (error || !data || !['warning', 'danger'].includes(data.worst)) return;

  const bits = (data.pens || [])
    .filter((p) => ['warning', 'danger'].includes(p.level))
    .map((p) => {
      const hot = p.hot_windows && p.hot_windows.length;
      return hot
        ? `${p.pen} may feel like ${Math.round(p.max_feels)}°C around ${p.max_at}`
        : `${p.pen} may fall to ${Math.round(p.min_coop)}°C around ${p.min_at}`;
    });
  const el = document.createElement('div');
  el.className = `banner ${data.worst === 'danger' ? 'banner--error' : 'banner--warn'}`;
  el.style.marginTop = '1.25rem';
  el.innerHTML = `${ICON}<div></div>`;
  // Pen names are typed by the owner: text, never markup.
  el.lastChild.textContent =
    `${data.worst === 'danger' ? 'Weather danger' : 'Weather warning'} today: ${bits.join('; ')}. `;
  const a = document.createElement('a');
  a.href = 'weather.html';
  a.textContent = 'Weather';
  a.style.textDecoration = 'underline';
  el.lastChild.appendChild(a);
  after.insertAdjacentElement('afterend', el);
}
