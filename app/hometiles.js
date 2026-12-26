/* =============================================================================
   Roost — the home screens' tiles, in one place

   Both home screens (the flock dashboard and My Farm) draw their tiles from
   this one list, so they cannot drift apart. Each home shows four big
   shortcuts at the top for what is used most, and everything else folded
   into five groups — Today, Flock, Stores, Money, Farm — that open with a
   tap. Which groups are left open is remembered on this device.

   Owner-only screens are left out for everyone else: the database refuses
   them anyway (016), so offering the door would only be a locked door.
   ========================================================================== */

const ICON = {
  farm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 4l9 6.5V20a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z"/><path d="M9.5 21v-6h5v6"/></svg>',
  flock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20c0-4.4 3.6-8 8-8"/><circle cx="16" cy="8" r="4"/><path d="M12 12a8 8 0 0 1 8 8"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11.5l2.5 2.5L20 5.5"/><path d="M20 12.5V19a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9.5"/></svg>',
  weights: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v16M4 8h16"/><path d="M7 8l-3 7h6zM17 8l-3 7h6z"/></svg>',
  feed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16l-1.4 12.2A2 2 0 0 1 16.6 21H7.4a2 2 0 0 1-2-1.8L4 7Z"/><path d="M4 7V5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5V7"/></svg>',
  feedstore: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 21h12"/><path d="M7 21V9.5a5 5 0 0 1 10 0V21"/><path d="M7 14h10"/></svg>',
  bedding: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5 12 6l8 3.5v8L12 21l-8-3.5Z"/><path d="M4 9.5 12 13l8-3.5M12 13v8"/><path d="M8 4.5c1-1 2-1 3 0M13 4.5c1-1 2-1 3 0"/></svg>',
  weather: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 14.8V5a2 2 0 1 0-4 0v9.8a4 4 0 1 0 4 0Z"/><path d="M12 9v7"/><path d="M18 5h2M18 9h2"/></svg>',
  expenses: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6.5 9.5v.01M17.5 14.5v.01"/></svg>',
  log: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H18a2 2 0 0 1 2 2v13a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2Z"/><path d="M8 8.5h8M8 12h8M8 15.5h5"/></svg>',
  backfill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="M7 15l4-5 3 3 4-6"/></svg>',
  people: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 5.2a3.5 3.5 0 0 1 0 5.6M18 20a6.4 6.4 0 0 0-1.6-4.2"/></svg>',
  assumptions: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1 2 2 0 1 1-4 0 1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 3 15a2 2 0 1 1 0-4 1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 9.6 4.4a2 2 0 1 1 4 0 1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0 1.1 2.7 2 2 0 1 1 0 4Z"/></svg>',
  orders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/></svg>',
  stock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5 12 4l9 4.5v7L12 20l-9-4.5Z"/><path d="M3 8.5 12 13l9-4.5M12 13v7"/></svg>',
  processing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7.2 8.7 5 8.7-5M12 22.1V12.2"/></svg>',
  invoices: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
  customers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
  followups: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M3.5 6.5 12 13l8.5-6.5"/></svg>',
  start: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>',
  pens: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="8" height="7" rx="1.5"/><rect x="13" y="4" width="8" height="7" rx="1.5"/><rect x="3" y="13" width="8" height="7" rx="1.5"/><path d="M17 14.5v4M15 16.5h4"/></svg>',
  planning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9.5h18M8 3v3M16 3v3"/><path d="M8.5 14.5l2 2 4-4.5"/></svg>',
  health: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z"/><path d="M12 10.5v5M9.5 13h5"/></svg>',
  settle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h11v9H3z"/><path d="M14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17" cy="18" r="1.8"/></svg>'
};

/* Every screen a home can offer. `owner`: shown to owners only. `id` and
   `badge`: a tile the home's script writes into (processing's booked date). */
const SCREENS = {
  farm:        { href: 'farm.html',        label: 'My Farm', owner: true },
  flock:       { href: './?flock=1',       label: 'The flock' },
  check:       { href: 'check.html',       label: 'Daily check' },
  weights:     { href: 'weights.html',     label: 'Weights' },
  health:      { href: 'health.html',      label: 'Health' },
  backfill:    { href: 'backfill.html',    label: 'Backfill' },
  log:         { href: 'log.html',         label: 'Check log' },
  feed:        { href: 'feed.html',        label: 'Feed' },
  planning:    { href: 'planning.html',    label: 'When ready', owner: true },
  processing:  { href: 'processing.html',  label: 'Processing', badge: 'processingBadge' },
  settle:      { href: 'settle.html',      label: 'Pickup' },
  history:     { href: 'history.html',     label: 'Batches' },
  start:       { href: 'start.html',       label: 'New cycle', owner: true },
  feedstore:   { href: 'feedstore.html',   label: 'Feed store' },
  bedding:     { href: 'bedding.html',     label: 'Bedding store' },
  weather:     { href: 'weather.html',     label: 'Weather' },
  expenses:    { href: 'expenses.html',    label: 'Expenses' },
  assumptions: { href: 'assumptions.html', label: 'Assumptions', owner: true },
  orders:      { href: 'orders.html',      label: 'Orders' },
  stock:       { href: 'stock.html',       label: 'Stock' },
  invoices:    { href: 'invoices.html',    label: 'Invoices', owner: true },
  customers:   { href: 'customers.html',   label: 'Customers', owner: true },
  followups:   { href: 'followups.html',   label: 'Follow-ups', owner: true },
  pens:        { href: 'pens.html',        label: 'Pens' },
  people:      { href: 'people.html',      label: 'People', owner: true }
};

const GROUPS = [
  { key: 'today',  title: 'Today',  items: ['check', 'weights', 'health', 'backfill', 'log'] },
  { key: 'flock',  title: 'Flock',  items: ['flock', 'feed', 'planning', 'processing', 'settle', 'history', 'start'] },
  { key: 'stores', title: 'Stores', items: ['feedstore', 'bedding', 'weather'] },
  { key: 'money',  title: 'Money',  items: ['expenses', 'assumptions', 'orders', 'stock', 'invoices', 'customers', 'followups'] },
  { key: 'farm',   title: 'Farm',   items: ['farm', 'pens', 'people'] }
];

const OPEN_KEY = 'roost.homeGroups';
const readOpen = () => { try { return JSON.parse(localStorage.getItem(OPEN_KEY) || '[]'); } catch { return []; } };
const writeOpen = (keys) => { try { localStorage.setItem(OPEN_KEY, JSON.stringify(keys)); } catch { /* fine */ } };

function tile(key, big) {
  const s = SCREENS[key];
  const a = document.createElement('a');
  a.className = big ? 'tile tile--big' : 'tile';
  a.href = s.href;
  a.setAttribute('data-press', '');
  a.innerHTML = `${ICON[key]}<span>${s.label}</span>` +
    (s.badge ? `<span class="tile__badge" id="${s.badge}" hidden></span>` : '');
  return a;
}

/* Draws a home's tiles.
     shortcutsEl  where the big shortcuts go
     groupsEl     where the folding groups go
     role         the viewer's role
     shortcuts    the screen keys to put at the top, in order
     skip         screen keys not to offer on this home (itself) */
export function renderHomeTiles({ shortcutsEl, groupsEl, role, shortcuts, skip = [] }) {
  const allowed = (k) => SCREENS[k] && !skip.includes(k) && (role === 'owner' || !SCREENS[k].owner);
  const top = shortcuts.filter(allowed);

  if (shortcutsEl) {
    shortcutsEl.textContent = '';
    top.forEach((k) => shortcutsEl.appendChild(tile(k, true)));
  }

  if (groupsEl) {
    groupsEl.textContent = '';
    const open = readOpen();
    GROUPS.forEach((g) => {
      // A shortcut is not repeated in its group: it is already a tap away.
      const items = g.items.filter((k) => allowed(k) && !top.includes(k));
      if (!items.length) return;
      const box = document.createElement('details');
      box.className = 'tile-group';
      box.open = open.includes(g.key);
      const sum = document.createElement('summary');
      sum.innerHTML = `<span class="tile-group__title">${g.title}</span>` +
        `<span class="tile-group__names">${items.map((k) => SCREENS[k].label).join(' · ')}</span>`;
      const grid = document.createElement('nav');
      grid.className = 'tiles tiles--group';
      items.forEach((k) => grid.appendChild(tile(k, false)));
      box.append(sum, grid);
      box.addEventListener('toggle', () => {
        const now = new Set(readOpen());
        if (box.open) now.add(g.key); else now.delete(g.key);
        writeOpen([...now]);
      });
      groupsEl.appendChild(box);
    });
  }
}
