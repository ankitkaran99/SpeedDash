'use strict';
/* Shared by the background page and the new tab page */
const S = {
  get: async (k, d) => { const r = await browser.storage.local.get(k); return r[k] === undefined ? d : r[k]; },
  set: (k, v) => browser.storage.local.set({ [k]: v })
};
const DEFAULTS = { cols: 5, tileW: 220, units: 'c', sidebar: true, sidebarW: 340, notesOpen: true, bgColor: '', bgCleared: false, theme: 'light', dim: 0.35,
  loc: { name: 'Jaipur', sub: 'Rajasthan, IN', lat: 26.9124, lon: 75.7873 } };
const STALE = 12 * 60e3;
const host = u => { try { return new URL(u).hostname; } catch (e) { return u; } };

/* IndexedDB blob store: images, favicons, background (no base64 overhead) */
const DB = {
  _p: null,
  open() {
    return this._p || (this._p = new Promise((res, rej) => {
      const r = indexedDB.open('dialfeeds', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('b');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const t = db.transaction('b', mode), out = fn(t.objectStore('b'));
      t.oncomplete = () => res(Array.isArray(out) ? out.map(r => r.result) : out && out.result);
      t.onerror = () => rej(t.error);
    });
  },
  get: k => DB.run('readonly', s => s.get(k)),
  getMany: keys => keys.length ? DB.run('readonly', s => keys.map(k => s.get(k))) : Promise.resolve([]),
  set: (k, v) => DB.run('readwrite', s => s.put(v, k)),
  del: k => DB.run('readwrite', s => s.delete(k))
};

const ROOT_TITLE = 'Speed Dials';
const isRoot = n => !!n && !n.url && (n.title || '').trim().toLowerCase() === ROOT_TITLE.toLowerCase();
/* Source folder: the one picked in Settings ("pinned"); otherwise auto — a folder named "Speed Dials"
   anywhere in the bookmarks, falling back to the old "Speed Dial" folder, else it is created. */
async function ensureRoot() {
  const id = await S.get('rootId', null), pinned = await S.get('rootPinned', false);
  let cur = null;
  if (id) { try { cur = (await browser.bookmarks.get(id))[0]; } catch (e) {} }
  if (cur && !cur.url && (pinned || isRoot(cur))) return cur.id;
  if (pinned) await S.set('rootPinned', false);   // pinned folder was deleted → back to auto
  let pick = (await browser.bookmarks.search({ title: ROOT_TITLE })).find(isRoot);
  if (!pick && cur && !cur.url) pick = cur;
  if (!pick) pick = (await browser.bookmarks.search({ title: 'Speed Dial' })).find(n => !n.url && n.title.trim().toLowerCase() === 'speed dial');
  if (!pick) pick = await browser.bookmarks.create({ parentId: 'menu________', title: ROOT_TITLE });
  await S.set('rootId', pick.id);
  return pick.id;
}

/* ---------- feeds ---------- */
function parseFeed(xml, base) {
  xml = xml.replace(/^\uFEFF/, '').trim();
  const dp = new DOMParser();
  let doc = dp.parseFromString(xml, 'text/xml');
  if (doc.querySelector('parsererror')) {   // retry with bare "&" / HTML entities (&nbsp; …) escaped
    doc = dp.parseFromString(xml.replace(/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/gi, '&amp;'), 'text/xml');
    if (doc.querySelector('parsererror')) throw new Error('Not a valid feed');
  }
  const atom = !!doc.querySelector('feed > entry');
  const nodes = [...doc.querySelectorAll(atom ? 'entry' : 'item')];
  if (!nodes.length && !doc.querySelector('channel,feed')) throw new Error('Not a valid feed');
  // direct children only, matched by local name (ignores nested media:title, atom:link in RSS items, etc.)
  const kids = (n, name) => [...n.children].filter(c => c.localName === name);
  const txt = (n, name) => { const e = kids(n, name).find(c => c.textContent.trim()); return e ? e.textContent.trim() : ''; };
  const decode = t => /[&<]/.test(t) ? (dp.parseFromString(t, 'text/html').body.textContent || '').trim() : t;
  const abs = u => { try { const x = new URL(u, base); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch (e) { return ''; } };
  const root = doc.documentElement, ch = atom ? root : (kids(root, 'channel')[0] || root);
  const items = nodes.slice(0, 30).map(n => {
    const ls = kids(n, 'link');
    let link = '';
    if (atom) {
      const l = ls.find(c => c.getAttribute('rel') === 'alternate') || ls.find(c => !c.getAttribute('rel')) || ls[0];
      link = l ? l.getAttribute('href') || '' : '';
    } else {
      link = txt(n, 'link');
      if (!link) { const g = txt(n, 'guid'); if (/^https?:/.test(g)) link = g; }
      if (!link) { const l = ls.find(c => c.getAttribute('href')); link = l ? l.getAttribute('href') : ''; }
    }
    link = abs(link);
    const ds = txt(n, 'pubDate') || txt(n, 'published') || txt(n, 'updated') || txt(n, 'date');
    const raw = txt(n, 'description') || txt(n, 'summary') || txt(n, 'content') || txt(n, 'encoded');
    const sum = raw ? dp.parseFromString(raw.slice(0, 1500), 'text/html').body.textContent.trim().slice(0, 160) : '';
    return { title: decode(txt(n, 'title')) || link, link, date: Math.min(Date.parse(ds) || 0, Date.now()), sum };
  }).filter(i => i.link);
  return { title: decode(txt(ch, 'title')), items };
}
async function fetchFeed(url, signal) {
  const get = async u => {
    const r = await fetch(u, { cache: 'no-cache', signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = await r.arrayBuffer();   // honour non-UTF-8 feeds (charset header or <?xml encoding=…?>)
    let enc = (/charset=([\w-]+)/i.exec(r.headers.get('content-type') || '') || [])[1];
    if (!enc) enc = (/encoding=["']([\w-]+)/i.exec(new TextDecoder('latin1').decode(buf.slice(0, 200))) || [])[1];
    try { return new TextDecoder(enc || 'utf-8').decode(buf); } catch (e) { return new TextDecoder().decode(buf); }
  };
  const txt = await get(url);
  try { return { ...parseFeed(txt, url), url }; }
  catch (e) {
    const html = new DOMParser().parseFromString(txt, 'text/html');
    const l = html.querySelector('link[rel="alternate"][type*="rss"],link[rel="alternate"][type*="atom"]');
    if (!l) throw e;
    const real = new URL(l.getAttribute('href'), url).href;
    return { ...parseFeed(await get(real), real), url: real };
  }
}
/* each feed is stored under its own key (fc:<url>), so writers never clobber each other */
async function refreshAllFeeds({ force = false, maxAge = STALE } = {}) {
  const feeds = await S.get('feeds', []);
  if (!feeds.length) return;
  const cache = await browser.storage.local.get(feeds.map(f => 'fc:' + f.url));
  const due = feeds.filter(f => { const c = cache['fc:' + f.url]; return force || !c || Date.now() - c.t >= maxAge; });
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const f = due[next++], old = cache['fc:' + f.url], ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
      let val;
      try { val = { t: Date.now(), items: (await fetchFeed(f.url, ctl.signal)).items }; }
      catch (e) { val = { items: [], ...old, t: Date.now(), err: String(e.message || e) }; }
      clearTimeout(to);
      if ((await S.get('feeds', [])).some(x => x.url === f.url)) await S.set('fc:' + f.url, val);   // skip feeds removed meanwhile
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, due.length) }, worker));
}

/* ---------- weather ---------- */
async function refreshWeather(cfg, maxAge = 15 * 60e3) {
  const { lat, lon } = cfg.loc, key = `${lat},${lon},${cfg.units}`;
  const c = await S.get('wxCache', null);
  if (c && c.key === key && c.days && Date.now() - c.t < maxAge) return c;
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 10000);
  try {
    const unitQs = cfg.units === 'f' ? '&temperature_unit=fahrenheit&wind_speed_unit=mph' : '';
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,cloud_cover,surface_pressure,wind_speed_10m,wind_direction_10m` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,uv_index_max,sunrise,sunset` +
      `&timezone=auto&forecast_days=7${unitQs}`;
    const r = await fetch(u, { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    if (!d.current || !d.daily) throw new Error('Invalid weather response');
    const cur = d.current, day = d.daily;
    const days = day.time.map((date, i) => ({
      date,
      code: day.weather_code[i],
      hi: day.temperature_2m_max[i],
      lo: day.temperature_2m_min[i],
      pop: day.precipitation_probability_max[i] ?? 0
    }));
    const n = {
      key, t: Date.now(),
      temp: cur.temperature_2m,
      feels: cur.apparent_temperature,
      humidity: cur.relative_humidity_2m,
      cloud: cur.cloud_cover,
      pressure: cur.surface_pressure,
      wind: cur.wind_speed_10m,
      windDir: cur.wind_direction_10m,
      windUnit: cfg.units === 'f' ? 'mph' : 'km/h',
      code: cur.weather_code,
      hi: day.temperature_2m_max[0],
      lo: day.temperature_2m_min[0],
      uv: day.uv_index_max?.[0] ?? null,
      sunrise: day.sunrise?.[0] || '',
      sunset: day.sunset?.[0] || '',
      days
    };
    await S.set('wxCache', n); return n;
  } catch (e) { return c && c.key === key ? c : null; } finally { clearTimeout(to); }
}
