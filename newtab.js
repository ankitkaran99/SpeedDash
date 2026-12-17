'use strict';
const $ = (s, r = document) => r.querySelector(s);
const el = (t, p = {}, ...k) => { const e = document.createElement(t); Object.assign(e, p); k.flat().forEach(x => e.append(x)); return e; };
let cfg, bgUrl = null, feeds = [], readSet = new Set(), feedCache = {}, path = [], rootId, feedSel = 'all', editing = null;

/* ---------- helpers ---------- */
const saveCfg = () => S.set('cfg', cfg);
function hue(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function ago(ts) {
  if (!ts) return '';
  const m = Math.max(0, (Date.now() - ts) / 60000);
  return m < 60 ? Math.floor(m) + 'm' : m < 1440 ? Math.floor(m / 60) + 'h' : Math.floor(m / 1440) + 'd';
}
/* resize/crop to a WebP blob */
async function encode(blob, { w, h, crop }) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const c = document.createElement('canvas'), x = c.getContext('2d');
    const iw = img.naturalWidth || 512, ih = img.naturalHeight || 512;
    if (crop) {
      c.width = w; c.height = h;
      const r = Math.max(w / iw, h / ih), dw = iw * r, dh = ih * r;
      x.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    } else {
      const r = Math.min(1, w / iw, h / ih);
      c.width = Math.round(iw * r); c.height = Math.round(ih * r);
      x.drawImage(img, 0, 0, c.width, c.height);
    }
    const out = await new Promise(res => c.toBlob(res, 'image/webp', 0.85));
    if (!out) throw new Error('Could not process that image');
    return out;
  } finally { URL.revokeObjectURL(url); }
}
const tileImage = b => encode(b, { w: 480, h: 300, crop: true });
async function blobFromUrl(u) { const r = await fetch(u); if (!r.ok) throw new Error('Image download failed'); return r.blob(); }

/* object-URL caches for blobs kept in IndexedDB */
const imgUrl = {}, favUrl = {}, favPending = {};
async function loadBlobUrls(cache, prefix, ids) {
  const need = [...new Set(ids)].filter(i => !(i in cache));
  let bl = [];
  try { bl = await DB.getMany(need.map(i => prefix + i)); } catch (e) { console.warn('IndexedDB unavailable', e); }
  need.forEach((i, n) => {
    const v = bl[n];
    if (typeof v === 'number') cache[i] = Date.now() - v < 864e5 ? 0 : null;   // 0 = recently not found
    else cache[i] = v ? URL.createObjectURL(v) : null;
  });
}
const loadImages = ids => loadBlobUrls(imgUrl, 'img:', ids);
async function setImage(id, blob) { await DB.set('img:' + id, blob); if (imgUrl[id]) URL.revokeObjectURL(imgUrl[id]); imgUrl[id] = URL.createObjectURL(blob); }
async function delImage(id) { await DB.del('img:' + id); if (imgUrl[id]) URL.revokeObjectURL(imgUrl[id]); imgUrl[id] = null; }
function isPrivateHost(h) {
  if (!h.includes('.') || h.includes(':')) return true;   // localhost, bare names, IPv6
  if (/\.(local|lan|internal|home|localdomain)$/i.test(h)) return true;
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h);
}
function fetchFav(h, pageUrl) {
  return favPending[h] = favPending[h] || (async () => {
    const tryGet = async u => {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 8000);
      try {
        const r = await fetch(u, { signal: ctl.signal }); if (!r.ok) return null;
        const b = await r.blob();
        return b.size && b.size < 300e3 && /^image\//.test(b.type) ? b : null;
      } catch (e) { return null; } finally { clearTimeout(to); }
    };
    const direct = () => { try { return tryGet(new URL('/favicon.ico', pageUrl).href); } catch (e) { return null; } };
    const google = () => tryGet('https://www.google.com/s2/favicons?sz=128&domain_url=' + encodeURIComponent(pageUrl));
    // private / self-hosted names are never sent to a third party
    const b = isPrivateHost(h) ? await direct() : (await google() || await direct());
    if (!b) { if (navigator.onLine) DB.set('fav:' + h, Date.now()).catch(() => {}); return null; }
    try { await DB.set('fav:' + h, b); } catch (e) {}
    return favUrl[h] = URL.createObjectURL(b);
  })();
}

/* one-time move from the old storage layout to IndexedDB / per-feed keys */
async function migrate() {
  if (await S.get('mig2', false)) return;
  const all = await browser.storage.local.get(null), rm = [];
  const toBlob = async d => (await fetch(d)).blob();
  for (const k in all) {
    try {
      if (k.startsWith('img:') && typeof all[k] === 'string') { await DB.set(k, await toBlob(all[k])); rm.push(k); }
      else if (k === 'images') { for (const id in all.images) if (all.images[id]) await DB.set('img:' + id, await toBlob(all.images[id])); rm.push(k); }
      else if (k === 'bg') { if (all.bg) await DB.set('bg', await toBlob(all.bg)); rm.push(k); }
      else if (k === 'feedCache') { for (const u in all.feedCache) await S.set('fc:' + u, all.feedCache[u]); rm.push(k); }
    } catch (e) { console.warn('migrate', k, e); }
  }
  if (rm.length) await browser.storage.local.remove(rm);
  await S.set('mig2', true);
}

/* ---------- init ---------- */
async function init() {
  cfg = { ...DEFAULTS, ...await S.get('cfg', {}) };
  if (cfg.bgColor === '#1b1f27') cfg.bgColor = '';   // old dark default → follow the theme
  applyCfg();                                  // theme + layout first, avoids a light flash
  await resetRoot();
  try { await migrate(); } catch (e) { console.warn('migration skipped', e); }
  applyCfg(); initUi(); initSidebar(); await initNotes();
  await renderGrid();                          // first paint: top bar + dials only
  tick(); setInterval(tick, 20000);
  let gridT;   // bookmarks changed elsewhere (also notices a "Speed Dials" folder being created/renamed)
  const gridDirty = () => { clearTimeout(gridT); gridT = setTimeout(async () => {
    try { if (await ensureRoot() !== rootId) await resetRoot(); } catch (e) {}
    renderGrid();
  }, 300); };
  ['onCreated', 'onRemoved', 'onChanged', 'onMoved'].forEach(ev => browser.bookmarks[ev].addListener(gridDirty));
  loadWeather();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); loadWeather(); } });
  loadBg();                                    // heavy, non-blocking
  if (cfg.sidebar) startFeeds();
  browser.storage.onChanged.addListener((ch, area) => {   // background refresh finished → update list
    if (area !== 'local') return;
    if (ch.notes && !document.hasFocus()) { notes = ch.notes.newValue || []; renderNotes(); }   // edited in another tab
    let dirty = false;
    if (ch.feeds && feedsLoaded) { feeds = ch.feeds.newValue || []; dirty = true; }
    if (ch.read) (ch.read.newValue || []).forEach(l => readSet.add(l));
    if (ch.cfg && !document.hasFocus()) syncCfg(ch.cfg.newValue);
    for (const k in ch) if (k.startsWith('fc:')) { feedCache[k.slice(3)] = ch[k].newValue; dirty = true; }
    if (dirty) scheduleRender();
  });
}
function syncCfg(next) {
  const old = cfg; cfg = { ...DEFAULTS, ...next };
  applyCfg();
  if (cfg.units !== old.units || cfg.loc.lat !== old.loc.lat || cfg.loc.lon !== old.loc.lon) loadWeather();
  if (cfg.bgCleared !== old.bgCleared) loadBg();
  if (cfg.sidebar && !old.sidebar) startFeeds();
}
async function loadBg() {
  const b = await DB.get('bg').catch(() => null);   // still show the default if IndexedDB fails
  if (bgUrl && bgUrl.startsWith('blob:')) URL.revokeObjectURL(bgUrl);
  bgUrl = b ? URL.createObjectURL(b) : (cfg.bgCleared ? null : 'firefox-speed-dial-bg-color.png');
  applyCfg();
}
function applyCfg() {
  const r = document.documentElement.style;
  r.setProperty('--cols', cfg.cols); r.setProperty('--tile', cfg.tileW + 'px');
  r.setProperty('--sbw', cfg.sidebarW + 'px'); r.setProperty('--dim', cfg.dim);
  if (cfg.bgColor) r.setProperty('--bgc', cfg.bgColor); else r.removeProperty('--bgc');
  document.documentElement.dataset.theme = cfg.theme;
  document.body.style.backgroundImage = bgUrl ? `url("${bgUrl}")` : 'none';
  document.body.classList.toggle('nosb', !cfg.sidebar);
  document.body.classList.toggle('nonotes', !cfg.notesOpen);
  $('#notesToggle').setAttribute('aria-expanded', cfg.notesOpen);
  $('#locName').textContent = cfg.loc.name;
}
function tick() { $('#clock').textContent = new Date().toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }

/* ---------- grid ---------- */
let rootTitle = ROOT_TITLE;
async function resetRoot() {
  rootId = await ensureRoot();
  try { rootTitle = (await browser.bookmarks.get(rootId))[0].title || ROOT_TITLE; } catch (e) { rootTitle = ROOT_TITLE; }
  path = [{ id: rootId, title: rootTitle }];
}
async function fillRootSelect() {
  const [tree] = await browser.bookmarks.getTree(), opts = [el('option', { value: '', textContent: 'Auto — folder named “' + ROOT_TITLE + '”' })];
  const walk = (n, d) => (n.children || []).forEach(c => {
    if (c.type !== 'folder') return;
    opts.push(el('option', { value: c.id, textContent: '\u00a0\u00a0'.repeat(d) + (c.title || '(untitled)') })); walk(c, d + 1);
  });
  walk(tree, 0);
  const sel = $('#setRoot'); sel.replaceChildren(...opts);
  sel.value = (await S.get('rootPinned', false)) ? rootId : '';
}
let renderSeq = 0;
async function renderGrid() {
  const my = ++renderSeq;
  const load = async () => (await browser.bookmarks.getSubTree(path[path.length - 1].id))[0].children || [];   // one call also gives folder counts
  let kids;
  try { kids = await load(); }
  catch (e) {   // folder was deleted elsewhere → fall back to (re-created) root
    try { await resetRoot(); kids = await load(); } catch (e2) { kids = []; }
  }
  kids = kids.filter(b => b.type !== 'separator' && (!b.url || /^(https?|ftp|file|about|moz-extension):/.test(b.url)));
  await Promise.all([loadImages(kids.map(k => k.id)), loadBlobUrls(favUrl, 'fav:', kids.filter(b => b.url).map(b => host(b.url)))]);
  if (my !== renderSeq) return;   // a newer render superseded this one
  $('#crumbs').replaceChildren(...path.map((p, i) => el('button', { textContent: p.title, onclick: () => { path = path.slice(0, i + 1); renderGrid(); } })));
  $('#grid').replaceChildren(...(kids.length ? kids.map(tile) : [el('div', { className: 'empty emptyGrid', textContent: 'This folder is empty. Add bookmarks to it from Firefox (Ctrl+D, or the bookmarks manager) and they will show up here.' })]));
}
function tile(b) {
  const isF = !b.url, thumb = el('div', { className: 'thumb' });
  if (imgUrl[b.id]) thumb.style.backgroundImage = `url("${imgUrl[b.id]}")`;
  else if (isF) thumb.append('📁', el('span', { className: 'count', textContent: (b.children || []).filter(c => c.type !== 'separator').length }));
  else {
    const h = host(b.url), hh = hue(h);
    thumb.classList.add('auto'); thumb.style.setProperty('--h', hh); thumb.style.setProperty('--h2', (hh + 40) % 360);
    const letter = () => { img.remove(); thumb.textContent = (b.title || h)[0].toUpperCase(); };
    const img = el('img', { decoding: 'async', onerror: letter });
    thumb.append(img);
    if (favUrl[h]) img.src = favUrl[h];
    else if (favUrl[h] !== 0 && /^https?:/.test(b.url)) fetchFav(h, b.url).then(u => u ? img.src = u : letter());
    else letter();
  }
  const a = el('a', { className: 'tile', href: isF ? '#' : b.url, draggable: true }, thumb, el('div', { className: 'tname', textContent: b.title || host(b.url), title: b.url || b.title }));
  a.onclick = e => {
    if (isF) { e.preventDefault(); path.push({ id: b.id, title: b.title }); renderGrid(); }
    else if (!/^https?:/.test(b.url)) {   // about:/file: links are blocked from extension pages
      e.preventDefault();
      browser.tabs.create({ url: b.url }).catch(() => alert('Firefox does not allow opening this address from an extension page.'));
    }
  };
  a.oncontextmenu = e => { e.preventDefault(); showMenu(e, b); };
  a.ondragstart = e => e.dataTransfer.setData('text/x-dial', b.id);
  a.ondragover = e => { if (e.dataTransfer.types.includes('text/x-dial')) { e.preventDefault(); a.classList.add('over'); } };
  a.ondragleave = () => a.classList.remove('over');
  a.ondrop = async e => {
    e.preventDefault(); a.classList.remove('over');
    const id = e.dataTransfer.getData('text/x-dial');
    if (!id || id === b.id) return;
    await browser.bookmarks.move(id, { parentId: b.parentId, index: b.index });
    renderGrid();
  };
  return a;
}

/* ---------- context menu / image picking ---------- */
function showMenu(e, b) {
  const m = $('#ctx'); m.replaceChildren();
  const item = (t, fn, cls) => m.append(el('button', { textContent: t, className: cls || '', onclick: () => { m.hidden = true; fn(); } }));
  if (b.url) item('Open in new tab', () => browser.tabs.create({ url: b.url }).catch(() => alert('Firefox does not allow opening this address from an extension page.')));
  item('Edit…', () => openEditor(b));
  item('Change image…', () => pickImage(b));
  if (imgUrl[b.id]) item('Remove custom image', async () => { await delImage(b.id); renderGrid(); });
  item('Delete', async () => {
    if (!confirm(`Delete "${b.title}"${b.url ? '' : ' and everything inside it'}?`)) return;
    if (b.url) await browser.bookmarks.remove(b.id); else await browser.bookmarks.removeTree(b.id);
    const ids = n => [n.id, ...(n.children || []).flatMap(ids)];
    await Promise.all(ids(b).map(delImage)); renderGrid();
  }, 'danger');
  m.hidden = false;
  m.style.left = Math.max(10, Math.min(e.clientX, innerWidth - 210)) + 'px';
  m.style.top = Math.max(10, Math.min(e.clientY, innerHeight - m.offsetHeight - 10)) + 'px';
}
function pickImage(b) {
  const p = $('#picker'); p.value = '';
  p.onchange = async () => {
    if (!p.files[0]) return;
    try { await setImage(b.id, await tileImage(p.files[0])); renderGrid(); } catch (e) { alert(e.message || e); }
  };
  p.click();
}

/* ---------- editor ---------- */
function openEditor(b) {
  editing = b;
  $('#edTitle').textContent = 'Edit ' + (!b.url ? 'folder' : 'dial');
  $('#edName').value = b ? b.title : ''; $('#edUrl').value = b && b.url ? b.url : '';
  $('#edFile').value = ''; $('#edImgUrl').value = ''; $('#edClear').checked = false; $('#edErr').textContent = '';
  $('#edPreview').style.backgroundImage = b && imgUrl[b.id] ? `url("${imgUrl[b.id]}")` : 'none';
  syncType(); $('#editor').showModal();
}
function syncType() {
  const folder = !editing.url;
  $('#edUrlRow').hidden = folder; $('#edUrl').required = !folder;
}
async function saveEditor(ev) {
  ev.preventDefault();
  const title = $('#edName').value.trim(), url = $('#edUrl').value.trim();
  try {
    const folder = !editing.url;
    const f = $('#edFile').files[0], iu = $('#edImgUrl').value.trim();
    const blob = f ? await tileImage(f) : iu ? await tileImage(await blobFromUrl(iu)) : null;   // fail early, before saving anything
    const id = editing.id;
    await browser.bookmarks.update(id, folder ? { title } : { title, url });
    if (blob) await setImage(id, blob);
    else if ($('#edClear').checked) await delImage(id);
    $('#editor').close(); renderGrid();
  } catch (e) { $('#edErr').textContent = String(e.message || e); }
}

/* ---------- weather ---------- */
const WX = [[[0], '☀️', 'Clear'], [[1], '🌤️', 'Mostly clear'], [[2], '⛅', 'Partly cloudy'], [[3], '☁️', 'Overcast'], [[45, 48], '🌫️', 'Fog'],
  [[51, 53, 55, 56, 57], '🌦️', 'Drizzle'], [[61, 63, 65, 66, 67, 80, 81, 82], '🌧️', 'Rain'], [[71, 73, 75, 77, 85, 86], '🌨️', 'Snow'], [[95, 96, 99], '⛈️', 'Thunderstorm']];
const wxInfo = code => WX.find(w => w[0].includes(code)) || [0, '🌡️', ''];
const compass = deg => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(((deg % 360) + 360) % 360 / 22.5) % 16];
const fmtClock = iso => iso && iso.includes('T') ? iso.slice(11, 16) : '—';
async function loadWeather() {
  const key = `${cfg.loc.lat},${cfg.loc.lon},${cfg.units}`, cached = await S.get('wxCache', null);
  if (cached && cached.key === key) showWx(cached);          // instant, even if stale
  const c = await refreshWeather(cfg);                       // network only when older than 15 min
  if (key !== `${cfg.loc.lat},${cfg.loc.lon},${cfg.units}`) return;   // location/unit changed meanwhile
  if (c) showWx(c);
  else if (!cached || cached.key !== key) { $('#wxTemp').textContent = ''; $('#wxDesc').textContent = 'Weather unavailable'; }
}
function showWx(c) {
  const [, icon, desc] = wxInfo(c.code), u = cfg.units.toUpperCase();
  $('#wxIcon').textContent = icon;
  $('#wxTemp').textContent = Math.round(c.temp) + '°' + u;
  $('#wxDesc').textContent = `${desc} · H ${Math.round(c.hi)}° L ${Math.round(c.lo)}°`;

  $('#wxPopLoc').textContent = [cfg.loc.name, cfg.loc.sub].filter(Boolean).join(', ');
  $('#wxPopTemp').textContent = `${Math.round(c.temp)} °${u}`;
  $('#wxPopIcon').textContent = icon;
  $('#wxPopDesc').textContent = desc;
  $('#wxPopArrow').style.transform = `rotate(${((c.windDir ?? 0) + 180) % 360}deg)`;
  $('#wxPopWind').textContent = c.wind != null ? `${Number(c.wind).toFixed(1)} ${c.windUnit || 'km/h'}` : '';

  if (c.days) {
    $('#wxDays').replaceChildren(...c.days.map(d => {
      const [, dIcon] = wxInfo(d.code);
      const dayName = new Date(d.date + 'T12:00:00').toLocaleDateString([], { weekday: 'short' });
      const pop = d.pop > 0 ? `☂${Math.round(d.pop)}%` : '·';
      return el('div', { className: 'wxDay' },
        el('div', { className: 'wxDayName', textContent: dayName }),
        el('div', { className: 'wxDayIcon', textContent: dIcon }),
        el('div', { className: 'wxDayPop', textContent: pop }),
        el('div', { className: 'wxDayHi', textContent: `${Math.round(d.hi)} °${u}` }),
        el('div', { className: 'wxDayLo', textContent: `${Math.round(d.lo)} °${u}` })
      );
    }));
  }
  const rows = [
    ['Feels like', c.feels != null ? `${Math.round(c.feels)} °${u}` : '—'],
    ['High / Low', `${Math.round(c.hi)}° / ${Math.round(c.lo)}°`],
    ['Humidity', c.humidity != null ? `${Math.round(c.humidity)}%` : '—'],
    ['Wind', c.wind != null ? `${Number(c.wind).toFixed(1)} ${c.windUnit || 'km/h'} ${compass(c.windDir ?? 0)}` : '—'],
    ['Pressure', c.pressure != null ? `${Math.round(c.pressure)} hPa` : '—'],
    ['Cloud cover', c.cloud != null ? `${Math.round(c.cloud)}%` : '—'],
    ['UV index', c.uv != null ? String(Math.round(c.uv * 10) / 10) : '—'],
    ['Sunrise / Sunset', `${fmtClock(c.sunrise)} / ${fmtClock(c.sunset)}`]
  ];
  $('#wxDetails').replaceChildren(...rows.map(([k, v]) =>
    el('div', { className: 'wxDetRow' }, el('span', { textContent: k }), el('strong', { textContent: v }))
  ));
}
let wxPinned = false, wxTimer;
function closeWxPop() { wxPinned = false; $('#wxPop').hidden = true; }
function initWeatherPop() {
  const wrap = $('#wxWrap'), pop = $('#wxPop');
  const open = () => { clearTimeout(wxTimer); $('#locPop').hidden = true; pop.hidden = false; };
  wrap.addEventListener('mouseenter', open);
  wrap.addEventListener('mouseleave', () => { if (!wxPinned) wxTimer = setTimeout(() => { pop.hidden = true; }, 180); });
  $('#weather').onclick = e => { e.stopPropagation(); wxPinned = !pop.hidden && wxPinned ? false : true; if (wxPinned) open(); else pop.hidden = true; };
  $('#weather').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#weather').click(); } };
  pop.onclick = e => e.stopPropagation();
  pop.querySelectorAll('.wxTab').forEach(b => b.onclick = () => {
    pop.querySelectorAll('.wxTab').forEach(t => t.classList.toggle('active', t === b));
    const showDays = b.dataset.tab === 'days';
    $('#wxDays').hidden = !showDays;
    $('#wxDetails').hidden = showDays;
  });
}
function setLoc(loc) { cfg.loc = loc; saveCfg(); S.set('wxCache', null).then(() => { applyCfg(); loadWeather(); }); $('#locPop').hidden = true; }
let locTimer, locCtl;
function initLocation() {
  $('#locBtn').onclick = e => { e.stopPropagation(); closeWxPop(); const p = $('#locPop'); p.hidden = !p.hidden; if (!p.hidden) $('#locQ').focus(); };
  $('#locPop').onclick = e => e.stopPropagation();
  $('#locQ').oninput = () => {
    clearTimeout(locTimer);
    if (locCtl) locCtl.abort();
    const q = $('#locQ').value.trim();
    if (q.length < 2) return $('#locRes').replaceChildren();
    locTimer = setTimeout(async () => {
      locCtl = new AbortController();
      try {
        const r = await fetch('https://geocoding-api.open-meteo.com/v1/search?count=7&language=en&name=' + encodeURIComponent(q), { signal: locCtl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        $('#locRes').replaceChildren(...(d.results || []).map(r => el('li', { onclick: () => setLoc({ name: r.name, sub: [r.admin1, r.country_code].filter(Boolean).join(', '), lat: r.latitude, lon: r.longitude }) },
          r.name, ' ', el('small', { textContent: [r.admin1, r.country].filter(Boolean).join(', ') }))));
      } catch (e) { if (e.name !== 'AbortError') $('#locRes').replaceChildren(el('li', { textContent: 'Search failed' })); }
    }, 300);
  };
  $('#locGeo').onclick = () => {
    if (!navigator.geolocation) return alert('Geolocation is not supported.');
    navigator.geolocation.getCurrentPosition(
      p => setLoc({ name: 'My location', lat: p.coords.latitude, lon: p.coords.longitude }),
      () => alert('Could not get your location.'));
  };
}

/* Firefox MV3 lets users withhold site access; without it feed fetches are blocked by CORS.
   Must be called directly from a click/submit, before any await. No prompt if already granted. */
const askSiteAccess = () => browser.permissions.request({ origins: ['<all_urls>'] }).catch(() => false);
const NO_ACCESS = 'Allow “Access your data for all websites” for SpeedDash to load feeds.';

/* ---------- RSS sidebar (data comes from the background refresher; lazy-rendered) ---------- */
let feedsLoaded = null, renderTimer = 0, saveReadTimer;
const loadFeeds = () => feedsLoaded = feedsLoaded || (async () => {
  feeds = await S.get('feeds', []); readSet = new Set(await S.get('read', []));
  const r = await browser.storage.local.get(feeds.map(f => 'fc:' + f.url));
  feeds.forEach(f => feedCache[f.url] = r['fc:' + f.url]);
  renderFeeds(true);
})();
const startFeeds = () => loadFeeds().then(() => refreshAllFeeds({ maxAge: 30 * 60e3 }));   // normally a no-op: background keeps it fresh
const scheduleRender = () => { clearTimeout(renderTimer); renderTimer = setTimeout(() => renderFeeds(false), 250); };
const saveRead = () => { clearTimeout(saveReadTimer); saveReadTimer = setTimeout(() => { saveReadTimer = 0; S.set('read', [...readSet].slice(-5000)); }, 800); };
window.addEventListener('pagehide', () => { if (saveReadTimer) { clearTimeout(saveReadTimer); saveReadTimer = 0; S.set('read', [...readSet].slice(-5000)); } });

const PAGE = 25;
let feedRows = [], feedShown = 0, feedObs, feedSig = '', feedListSig = '';
const sentinel = el('div', { className: 'empty', textContent: 'Loading…' });
function feedRow(i) {
  const a = el('a', { className: 'item' + (readSet.has(i.link) ? ' read' : ''), href: /^https?:/.test(i.link) ? i.link : '#', target: '_blank', rel: 'noopener', title: i.sum },
    el('div', { className: 't', textContent: i.title }), el('div', { className: 'm', textContent: `${i.src}${i.date ? ' · ' + ago(i.date) : ''}` }));
  const mark = () => { readSet.add(i.link); a.classList.add('read'); saveRead(); };
  a.onclick = mark; a.onauxclick = mark;
  return a;
}
function appendRows(n) {
  const box = $('#feedItems');
  feedObs.unobserve(sentinel); sentinel.remove();
  const frag = document.createDocumentFragment();
  feedRows.slice(feedShown, feedShown + n).forEach(i => frag.append(feedRow(i)));
  feedShown = Math.min(feedRows.length, feedShown + n);
  box.append(frag);
  if (feedShown < feedRows.length) { box.append(sentinel); feedObs.observe(sentinel); }
}
function renderFeeds(reset) {
  const sel = $('#feedFilter');
  if (feedSel !== 'all' && !feeds.some(f => f.url === feedSel)) feedSel = 'all';
  const sig = feeds.map(f => f.url + '\n' + f.title).join('|');
  if (sig !== feedSig) {
    feedSig = sig;
    sel.replaceChildren(el('option', { value: 'all', textContent: 'All feeds' }), ...feeds.map(f => el('option', { value: f.url, textContent: f.title })));
  }
  sel.value = feedSel;
  feedRows = [];
  feeds.filter(f => feedSel === 'all' || f.url === feedSel).forEach(f => ((feedCache[f.url] || {}).items || []).forEach(i => feedRows.push({ ...i, src: f.title })));
  feedRows.sort((a, b) => b.date - a.date);
  const keep = reset ? PAGE : Math.max(PAGE, feedShown), box = $('#feedItems'), st = reset ? 0 : box.scrollTop;
  feedShown = 0; box.replaceChildren();
  if (!feedRows.length) box.append(el('div', { className: 'empty', textContent: feeds.length ? 'No items yet' : 'No feeds yet — press ☰ to add one.' }));
  else { appendRows(keep); box.scrollTop = st; }
  const listSig = feeds.map(f => f.url + '\n' + f.title + '\n' + ((feedCache[f.url] || {}).err ? '1' : '0')).join('|');
  if (listSig !== feedListSig) {
    feedListSig = listSig;
    $('#feedList').replaceChildren(...feeds.map(f => el('li', {},
      el('span', { textContent: f.title, title: f.url, className: (feedCache[f.url] || {}).err ? 'err' : '' }),
      el('button', { className: 'ico', textContent: '✕', title: 'Remove', onclick: async () => {
        feeds = feeds.filter(x => x.url !== f.url); delete feedCache[f.url];
        await S.set('feeds', feeds); await browser.storage.local.remove('fc:' + f.url); renderFeeds(false);
      } }))));
  }
}
function initSidebar() {
  feedObs = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) appendRows(PAGE); }, { root: $('#feedItems'), rootMargin: '400px' });
  $('#feedFilter').onchange = e => { feedSel = e.target.value; $('#feedItems').scrollTop = 0; renderFeeds(true); };
  $('#feedRefresh').onclick = async e => {
    const btn = e.currentTarget, access = askSiteAccess(); btn.disabled = true;   // no overlapping refreshes
    if (!await access) { $('#feedManagePanel').hidden = false; $('#feedMsg').textContent = NO_ACCESS; btn.disabled = false; return; }
    $('#feedMsg').textContent = '';
    try { await loadFeeds(); await refreshAllFeeds({ force: true }); } finally { btn.disabled = false; }
  };
  $('#feedManage').onclick = () => { const p = $('#feedManagePanel'); p.hidden = !p.hidden; };
  $('#feedReadAll').onclick = () => {
    feedRows.forEach(i => readSet.add(i.link));   // only the feed(s) currently shown
    saveRead(); renderFeeds(false);
  };
  $('#feedForm').onsubmit = async e => {
    e.preventDefault(); const msg = $('#feedMsg'), access = askSiteAccess();
    if (!await access) { msg.textContent = NO_ACCESS; return; }
    msg.textContent = 'Checking…';
    let u = $('#feedUrl').value.trim(); if (!/^https?:/.test(u)) u = 'https://' + u;
    try {
      await loadFeeds();
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
      const f = await fetchFeed(u, ctl.signal).finally(() => clearTimeout(to));
      if (feeds.some(x => x.url === f.url)) throw new Error('Already added');
      feeds.push({ url: f.url, title: f.title || host(f.url) });
      feedCache[f.url] = { t: Date.now(), items: f.items };
      await S.set('feeds', feeds); await S.set('fc:' + f.url, feedCache[f.url]);
      $('#feedUrl').value = ''; msg.textContent = ''; renderFeeds(false);
    } catch (err) { msg.textContent = String(err.message || err); }
  };
  const rz = $('#resizer');
  rz.onpointerdown = e => {
    e.preventDefault(); rz.setPointerCapture(e.pointerId); rz.classList.add('drag');
    let raf = 0;
    rz.onpointermove = ev => {
      cfg.sidebarW = Math.max(220, Math.min(innerWidth * 0.7, innerWidth - ev.clientX, innerWidth - $('#notes').offsetWidth - 300));
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; document.documentElement.style.setProperty('--sbw', cfg.sidebarW + 'px'); });
    };
    rz.onlostpointercapture = () => { rz.onpointermove = rz.onlostpointercapture = null; rz.classList.remove('drag'); saveCfg(); };
  };
}

/* ---------- notes sidebar ---------- */
const MAX_NOTES = 5;
let notes = [];
const saveNotes = () => S.set('notes', notes);
function renderNotes() {
  $('#noteList').replaceChildren(...notes.map((text, i) => {
    const box = document.createElement('div'), ta = document.createElement('textarea'), del = document.createElement('button');
    box.className = 'note';
    ta.value = text; ta.placeholder = 'Write a note…'; ta.setAttribute('aria-label', `Note ${i + 1}`);
    ta.oninput = () => { notes[i] = ta.value; saveNotes(); };
    del.type = 'button'; del.textContent = '✕'; del.title = 'Delete note';
    del.onclick = () => {
      if (notes[i].trim() && !confirm('Delete this note?')) return;
      notes.splice(i, 1); saveNotes(); $('#noteWarn').hidden = true; renderNotes();
    };
    box.append(ta, del);
    return box;
  }));
  if (!notes.length) {
    const p = document.createElement('div');
    p.className = 'empty'; p.textContent = 'No notes yet. Click “+ Add note” to write one.';
    $('#noteList').append(p);
  }
  $('#noteCount').textContent = `${notes.length}/${MAX_NOTES}`;
}
async function initNotes() {
  notes = await S.get('notes', []);
  renderNotes();
  $('#notesToggle').onclick = () => { cfg.notesOpen = !cfg.notesOpen; saveCfg(); applyCfg(); };
  $('#noteAdd').onclick = () => {
    const warn = $('#noteWarn');
    if (notes.length >= MAX_NOTES) {
      warn.textContent = `You can only add ${MAX_NOTES} notes. Delete one to add another.`;
      warn.hidden = false;
      return;
    }
    notes.push(''); saveNotes(); renderNotes();
    $('#noteList .note:last-child textarea').focus();
  };
}

/* ---------- ui wiring ---------- */
function initUi() {
  initWeatherPop();
  initLocation();
  document.addEventListener('click', () => { $('#ctx').hidden = true; $('#locPop').hidden = true; closeWxPop(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { $('#ctx').hidden = true; $('#locPop').hidden = true; closeWxPop(); } });
  $('#feedToggle').onclick = () => { cfg.sidebar = !cfg.sidebar; saveCfg(); applyCfg(); if (cfg.sidebar) startFeeds(); };
  $('#edCancel').onclick = () => $('#editor').close();
  $('#editForm').onsubmit = saveEditor;
  $('#edFile').onchange = async e => {
    if (!e.target.files[0]) return;
    try {
      const u = URL.createObjectURL(await tileImage(e.target.files[0]));
      $('#edPreview').style.backgroundImage = `url("${u}")`; setTimeout(() => URL.revokeObjectURL(u), 60000);
    } catch (err) { $('#edErr').textContent = String(err.message || err); }
  };
  $('#settingsBtn').onclick = () => {
    fillRootSelect();
    $('#setBgColor').value = cfg.bgColor || getComputedStyle(document.documentElement).getPropertyValue('--bgc').trim();
    $('#setTheme').value = cfg.theme; $('#setDim').value = cfg.dim; $('#setCols').value = cfg.cols;
    $('#setTile').value = cfg.tileW; $('#setUnits').value = cfg.units; $('#setBgFile').value = ''; $('#settings').showModal();
  };
  $('#setClose').onclick = () => $('#settings').close();
  $('#setForm').onsubmit = e => e.preventDefault();
  let saveT;
  const live = (id, fn) => $(id).oninput = e => { fn(e.target); applyCfg(); clearTimeout(saveT); saveT = setTimeout(saveCfg, 400); };
  live('#setBgColor', t => cfg.bgColor = t.value);
  live('#setDim', t => cfg.dim = +t.value);
  live('#setCols', t => cfg.cols = Math.max(2, Math.min(10, +t.value || 5)));
  live('#setTile', t => cfg.tileW = Math.max(120, Math.min(400, +t.value || 220)));
  $('#setTheme').onchange = e => { cfg.theme = e.target.value; saveCfg(); applyCfg(); };
  $('#setBgColorReset').onclick = () => { cfg.bgColor = ''; saveCfg(); applyCfg(); $('#setBgColor').value = getComputedStyle(document.documentElement).getPropertyValue('--bgc').trim(); };
  $('#setRoot').onchange = async e => {
    if (e.target.value) { await S.set('rootId', e.target.value); await S.set('rootPinned', true); }
    else { await S.set('rootPinned', false); await browser.storage.local.remove('rootId'); }   // back to auto-detect
    await resetRoot(); renderGrid(); fillRootSelect();
  };
  $('#setUnits').onchange = e => { cfg.units = e.target.value; saveCfg(); loadWeather(); };
  $('#setBgFile').onchange = async e => {
    if (!e.target.files[0]) return;
    try { await DB.set('bg', await encode(e.target.files[0], { w: 2560, h: 1440, crop: false })); cfg.bgCleared = false; saveCfg(); loadBg(); } catch (err) { alert(err.message || err); }
  };
  $('#setBgClear').onclick = async () => { await DB.del('bg'); cfg.bgCleared = true; saveCfg(); loadBg(); };
}
init().catch(e => console.error('init failed', e));
