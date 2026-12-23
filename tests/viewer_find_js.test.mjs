// The map's Find results (200, 210, 240), the search box's network side
// (300), tile retries (110) and the sign reader's failures (305), run as
// they ship against stubbed browser globals: what happens when a request, a
// storage or a canvas fails, when a newer action overtakes a slow one, and
// which keys belong to whom.
//
//   node tests/viewer_find_js.test.mjs
//
// STREETZIM_VIEWER_PARTS=<dir>: run on another checkout's parts.
import assert from 'node:assert';
import fs from 'node:fs';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const PARTS = process.env.STREETZIM_VIEWER_PARTS || `${REPO}/resources/viewer/src/index`;
(0, eval)(fs.readFileSync(`${REPO}/resources/viewer/i18n/runtime.js`, 'utf8'));
const part = (n) => fs.readFileSync(`${PARTS}/${n}`, 'utf8');
const cut = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} .. ${to} not found`);
  return src.slice(a, b);
};
const S110 = part('110-debug-and-zimtile-protocol.js');
const S120 = part('120-map-init-and-style.js');
const S300 = part('300-search.js');
const HELPERS = S110.includes('function szHttpUrl') ? cut(S110, 'function szHttpUrl', 'function showFatalError') : '';

let pass = 0;
async function ok(name, fn) {
  try { await fn(); console.log('ok   ', name); pass++; }
  catch (e) { console.error('FAIL ', name, '\n      ', e.stack || e.message); process.exitCode = 1; }
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const json = (data, status = 200) => Promise.resolve({
  ok: status === 200, status, statusText: '', type: 'basic', headers: { get: () => null }, json: () => Promise.resolve(data) });

// ---- A page with the Find code in it ----------------------------------
function fakeDom() {
  const doc = { activeElement: null };
  function el(tag) {
    const e = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null, style: { setProperty() {}, removeProperty() {} }, dataset: {}, on: {}, attrs: {},
      textContent: '', offsetWidth: 300, clientWidth: 300, scrollLeft: 0,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      appendChild(c) { c.parentNode = e; e.children.push(c); return c; },
      insertBefore(c) { return e.appendChild(c); },
      removeChild(c) { e.children = e.children.filter((x) => x !== c); c.parentNode = null; },
      setAttribute(k, v) { e.attrs[k] = String(v); }, getAttribute: (k) => e.attrs[k],
      hasAttribute: (k) => k in e.attrs, removeAttribute(k) { delete e.attrs[k]; },
      addEventListener(t, f) { e.on[t] = f; },
      all() { return [e].concat(e.children.flatMap((c) => c.all())); },
      querySelector: () => null,
      querySelectorAll: () => e.all().filter((c) => c !== e && (c.tagName === 'BUTTON' || (c.tagName === 'A' && c.href))),
      contains: (x) => e.all().includes(x),
      closest(sel) {
        for (let x = e; x; x = x.parentNode) {
          if (sel.split(',').some((s) => s.trim() === x.tagName.toLowerCase()
              || (s.trim() === 'a[href]' && x.tagName === 'A' && x.href))) return x;
        }
        return null;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      scrollTo() {}, scrollIntoView() {}, focus() { doc.activeElement = e; }, click() { if (e.on.click) e.on.click({}); },
      get childElementCount() { return e.children.length; },
      get isConnected() { for (let x = e; x; x = x.parentNode) if (x === doc.body) return true; return false; },
    };
    return e;
  }
  const input = el('input');
  input.placeholder = 'Search';
  Object.assign(doc, {
    body: el('body'), documentElement: el('html'), input, createElement: el, el, createTextNode: () => el('#text'),
    getElementById: (id) => (id === 'search-input' ? input : null),
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
  });
  return doc;
}
const FIND_SRC = ['200-find-results-view.js', '210-place-detail-sheet.js', '220-explore-menu-and-chip-rail.js',
                  '230-chip-shards.js', '240-on-map-find-ui.js'].map(part).join('\n');
const FIND_API = ['_findResultsState', 'renderFindResultsFromStash', '_findResultsKeydown', '_applySubFilter',
  'loadChipOnMap', '_searchAreaApply', 'EXPLORE_CHIPS', '_showPlaceDetail', '_hidePlaceDetail', '_findResultCard'];
const ITEMS = [{ n: 'A', s: 'cafe', a: 43.7, o: 7.4 }, { n: 'B', s: 'bakery', a: 43.71, o: 7.41 }];

function findPage({ storageThrows = false, fetch = null, wd = null, on = {} } = {}) {
  const document = fakeDom(), log = [], store = new Map();
  const deny = () => { if (storageThrows) throw new Error('QuotaExceededError'); };
  const sessionStorage = {
    getItem(k) { deny(); return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { deny(); store.set(k, String(v)); }, removeItem: (k) => store.delete(k),
  };
  class LngLatBounds { constructor(a) { this.w = a[0]; } getWest() { return this.w; } extend() {} }
  class Marker {
    setLngLat() { return this; } addTo() { return this; } setPopup() { return this; }
    getElement() { return document.el('div'); } getPopup() { return null; } remove() {}
  }
  const at = () => ({ lng: 7.4, lat: 43.7, wrap() { return this; } });
  const map = {
    keyboard: { enable() {}, disable() {} }, on() {}, off() {}, once() {}, stop() {},
    fitBounds: (b, o) => log.push(['fit', o.maxZoom]), easeTo() {}, flyTo() {}, panTo() {},
    getCenter: at, unproject: at, project: () => ({ x: 100, y: 100 }), getZoom: () => 16,
    getBounds: () => ({ getWest: () => 7, getEast: () => 8, getSouth: () => 43, getNorth: () => 44 }),
    getCanvas: () => document.el('canvas'), getContainer: () => document.el('div'),
    getPitch: () => 0, getBearing: () => 0, isMoving: () => false, triggerRepaint() {}, loaded: () => true, getMaxBounds: () => null,
  };
  if (wd) Object.assign(map, wd);
  const known = {
    document, sessionStorage, baseUrl: 'z/', fetch, navigator: {}, maplibregl: { LngLatBounds, Marker, Popup: class { setDOMContent() { return this; } } },
    window: { addEventListener() {}, innerWidth: 800, innerHeight: 600, open: (u) => log.push(['open', u]), matchMedia: () => ({ matches: false }) },
    console: { log() {}, warn() {}, error() {} }, requestAnimationFrame() {}, setTimeout: () => 0, clearTimeout() {},
    szCardHidden: () => false, szArrowStep: (k) => (k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : 0),
    _wikiArticleLinks: () => [], _wikiAlsoIn: () => null, _wikiSheetLabel: () => '', _wikiLocalFacts: (x) => x,
    getComputedStyle: () => ({}), IntersectionObserver: class { observe() {} disconnect() {} }, SZ_LANG2: '', ...on,
  };
  // Whatever else the parts use of one another answers nothing.
  const scope = new Proxy(known, {
    has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : () => ''),
  });
  const api = new Function('scope', `with (scope) { ${HELPERS}\n${FIND_SRC}\n return { ${FIND_API.join(', ')},`
    + ' closeStrip: function() { _findResultsState.strip.all().find((b) => b.title === "Clear results").on.click({}); },'
    + ' overtake: typeof _cancelChipLoad === "function" ? _cancelChipLoad : function() {} }; }')(scope);
  return Object.assign(api, { document, map, log, store, state: api._findResultsState,
    toasts: () => document.body.children.filter((c) => c.attrs.role === 'status').map((c) => c.textContent) });
}
const [CHIP_A, CHIP_B] = findPage().EXPLORE_CHIPS;
const chips = (m) => (u) => {
  if (/manifest/.test(u)) return json({ chips: { [CHIP_A.id]: { count: 2 }, [CHIP_B.id]: { count: 2 } } });
  return m(u);
};
const key = (p, k, target, extra) => {
  const e = Object.assign({ key: k, target, defaultPrevented: false, preventDefault() { e.defaultPrevented = true; } }, extra);
  p._findResultsKeydown(e);
  return e;
};

await ok('Find: a chip, a sub-filter and "Search this area" work with the storage refused or full', async () => {
  const p = findPage({ storageThrows: true, fetch: chips(() => json(ITEMS)) });
  await p.loadChipOnMap(p.map, CHIP_A);
  assert.ok(p.state.strip, 'the chip\'s results show');
  p._applySubFilter(p.map, 'cafe');
  assert.deepStrictEqual(p.state.items.map((r) => r.n), ['A']);
  assert.strictEqual(p.state.allItems.length, 2, 'the row of sub-filters still counts them all');
});

await ok('Find: results places.html left in the storage still open, once', () => {
  const p = findPage();
  p.store.set('streetzim_find_results', JSON.stringify({ label: 'Name search', items: ITEMS }));
  p.renderFindResultsFromStash(p.map);
  assert.strictEqual(p.state.items.length, 2);
  assert.strictEqual(p.store.size, 0);
  p.store.set('streetzim_find_results', 'not JSON');
  p.renderFindResultsFromStash(p.map);
  assert.strictEqual(p.state.strip, null);
});

await ok('Find: a sub-filter on results found in the view leaves the camera alone too', async () => {
  const p = findPage({ fetch: chips(() => json(ITEMS)) });
  p.renderFindResultsFromStash(p.map, { label: 'x', items: ITEMS.slice(), chipId: CHIP_A.id, fromView: true });
  p.store.set('streetzim_find_results', JSON.stringify({ label: 'x', items: ITEMS, chipId: CHIP_A.id, fromView: true }));
  if (!p.state.strip) p.renderFindResultsFromStash(p.map);
  p.log.length = 0;
  p._applySubFilter(p.map, 'cafe');
  assert.deepStrictEqual(p.log, []);
  p._applySubFilter(p.map, null);
  assert.deepStrictEqual(p.log, [], 'and back to All');
});

await ok('Find: a chip that fails leaves the open strip its own chip', async () => {
  const p = findPage({ fetch: chips((u) => (u.includes('chip-' + CHIP_A.id) ? json(ITEMS) : json(null, 500))) });
  await p.loadChipOnMap(p.map, CHIP_A);
  await p.loadChipOnMap(p.map, CHIP_B);
  assert.ok(p.state.strip);
  assert.strictEqual(p.state.activeChip.id, CHIP_A.id, '"Search this area" searches what is shown');
  assert.ok(p.toasts().some((t) => /Couldn.t load/.test(t)));
  assert.strictEqual(p.document.input.placeholder, 'Search');
});

await ok('Find: a chip still loading does not open over what came after it', async () => {
  for (const how of ['close', 'overtake', 'overtake before the manifest']) {
    let release, releaseManifest;
    const slow = new Promise((r) => { release = () => r({ ok: true, json: () => Promise.resolve(ITEMS) }); });
    const early = how === 'overtake before the manifest';
    const answer = chips((u) => (u.includes('chip-' + CHIP_A.id) ? json(ITEMS) : slow));
    const p = findPage({ fetch: (u) => (early && /manifest/.test(u)
      ? new Promise((r) => { releaseManifest = () => r(answer(u)); }) : answer(u)) });
    let load;
    if (early) {
      load = p.loadChipOnMap(p.map, CHIP_A);
      p.overtake();
      releaseManifest();
    } else {
      await p.loadChipOnMap(p.map, CHIP_A);
      load = p.loadChipOnMap(p.map, CHIP_B);
      await tick(5);
      assert.match(p.document.input.placeholder, /^Loading/);
      if (how === 'close') p.closeStrip(); else p.overtake();
      assert.strictEqual(p.document.input.placeholder, 'Search');
      release();
    }
    await load;
    if (how === 'overtake') assert.strictEqual(p.state.activeChip.id, CHIP_A.id, 'the open strip stays');
    else assert.strictEqual(p.state.strip, null, how);
  }
});

await ok('Find keys: Enter on a button is the button\'s, on the map it opens the current card', async () => {
  const p = findPage();
  p.renderFindResultsFromStash(p.map, { label: 'x', items: ITEMS.slice() });
  p.store.set('streetzim_find_results', JSON.stringify({ label: 'x', items: ITEMS }));
  if (!p.state.strip) p.renderFindResultsFromStash(p.map);
  p.state.active = 0;
  const inner = p.document.el('span');
  const button = p.document.el('button');
  button.appendChild(inner);
  const link = p.document.el('a');
  link.href = '#';
  for (const t of [button, inner, link]) {
    assert.strictEqual(key(p, 'Enter', t).defaultPrevented, false, t.tagName);
    assert.ok(!p.state.detailPanel);
  }
  // another handler's arrows (the photo's) are not the carousel's
  const seen = key(p, 'ArrowRight', p.document.el('div'), { defaultPrevented: true, preventDefault() { throw new Error('taken'); } });
  assert.ok(seen.defaultPrevented);
  assert.strictEqual(key(p, 'Enter', p.document.el('canvas')).defaultPrevented, true);
  assert.ok(p.state.detailPanel);
  // under the open sheet the cards stay put; Escape closes the sheet, then the strip
  assert.strictEqual(key(p, 'ArrowRight', p.document.body).defaultPrevented, false);
  key(p, 'Escape', button);
  assert.ok(!p.state.detailPanel && p.state.strip);
  key(p, 'Escape', button);
  assert.strictEqual(p.state.strip, null);
});

await ok('Find cards: the camera follows the keyboard\'s focus, not a tap on a card\'s button', () => {
  // [what brings the focus, whether directions are on top by the time it settles]
  for (const [how, hidden, moves] of [['key', false, true], ['tap', false, false], ['key', true, false]]) {
    let timers = [];
    const p = findPage({ on: { setTimeout: (f) => timers.push(f), szCardHidden: () => hidden } });
    p.renderFindResultsFromStash(p.map, { label: 'x', items: ITEMS.slice() });
    p.store.set('streetzim_find_results', JSON.stringify({ label: 'x', items: ITEMS }));
    if (!p.state.strip) p.renderFindResultsFromStash(p.map);
    p.state.active = 0; timers = [];
    const card = p.state.track.children[1], button = card.all().find((c) => c.tagName === 'BUTTON' || (c.tagName === 'A' && c.href));
    if (how === 'tap') card.on.mousedown({ target: button });
    card.on.focusin({ target: button });
    timers.forEach((f) => f());
    assert.strictEqual(p.state.active, moves ? 1 : 0, `${how} ${hidden}`);
  }
});
await ok('place sheet: focus goes in, Tab stays in, and it returns where it was', () => {
  const p = findPage();
  p.state.items = ITEMS;
  const before = p.document.body.appendChild(p.document.el('button'));
  before.focus();
  p._showPlaceDetail(p.map, ITEMS[0], 0);
  const sheet = p.state.detailPanel;
  assert.ok(sheet.contains(p.document.activeElement), 'focus is in the sheet');
  assert.strictEqual(p.document.activeElement.attrs['aria-label'], 'Close');
  const stops = sheet.querySelectorAll();
  stops[stops.length - 1].focus();
  let kept = false;
  sheet.on.keydown({ key: 'Tab', shiftKey: false, preventDefault() { kept = true; } });
  assert.ok(kept);
  assert.strictEqual(p.document.activeElement, stops[0]);
  p._hidePlaceDetail();
  assert.strictEqual(p.document.activeElement, before);
});

await ok('place sheet: the facts are the place\'s own item\'s, its brand\'s only without one', () => {
  const asked = (r) => {
    let got = null;
    const p = findPage({ wd: { _getWdPrefix: (q) => { got = q; return 'Q1'; }, _fetchWdChunk: () => Promise.resolve({}) } });
    p.state.items = [r];
    p._showPlaceDetail(p.map, r, 0);
    return got;
  };
  assert.strictEqual(asked({ n: 'Golden Gate', a: 1, o: 2, q: 'Q123' }), 'Q123');
  assert.strictEqual(asked({ n: 'Cafe', a: 1, o: 2, q: 'Q123', wd: 'Q9' }), 'Q123');
  assert.strictEqual(asked({ n: 'Cafe', a: 1, o: 2, wd: 'Q9' }), 'Q9');
  assert.strictEqual(asked({ n: 'Cafe', a: 1, o: 2 }), null);
});

await ok('websites from the map data: a bare host gets https, only http(s) is ever a link', () => {
  const linksOf = (ws, soc) => {
    const p = findPage();
    const r = { n: 'X', a: 1, o: 2, ws, soc };
    p.state.items = [r];
    p._showPlaceDetail(p.map, r, 0);
    const btn = p.state.detailPanel.all().find((b) => b.on.click && b.all().some((c) => c.textContent === 'Website'));
    if (btn) btn.click();
    return p.state.detailPanel.all().concat(p._findResultCard(p.map, r, 0).all())
      .filter((e) => e.tagName === 'A' && e.href && !/^javascript:void/.test(e.href)).map((e) => e.href)
      .concat(p.log.map((l) => l[1]));
  };
  assert.deepStrictEqual(linksOf('www.example.com'), Array(3).fill('https://www.example.com'));
  assert.deepStrictEqual(linksOf(' HTTP://Example.com/a '), Array(3).fill('HTTP://Example.com/a'));
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'me@example.com', 'N/A', '/etc', '', 7, null]) {
    assert.deepStrictEqual(linksOf(bad, ['javascript:alert(1)']), [], String(bad));
  }
  assert.deepStrictEqual(linksOf(null, ['javascript:x', 'facebook.com/x']), ['https://facebook.com/x']);
});

// ---- Requests ----------------------------------------------------------
await ok('search manifest: a dropped request is asked again; a missing index is not', async () => {
  const src = cut(S300, '  // Load manifest', '  // Fetch a chunk by prefix');
  const lib = S120.includes('function fetchZimJson') ? cut(S120, 'function fetchZimJson', '\nfunction fetchConfig') : '';
  const run = async (answers) => {
    const asked = [];
    const input = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    const fetch = (u) => { asked.push(u); const a = answers[Math.min(asked.length, answers.length) - 1]; return typeof a === 'number' ? json({ e: 1 }, a) : a ? json(a) : Promise.reject(new TypeError('dropped')); };
    new Function('fetch', 'input', 'baseUrl', 'dbg', 'describeError', 'setTimeout', `var manifest, document = {}; ${lib}\n${src}`)(
      fetch, input, 'z/', () => {}, String, (f) => f());
    for (let i = 0; i < 30; i++) await tick();
    return [input.attrs['data-sz-search'], !!input.disabled, asked.length];
  };
  assert.deepStrictEqual(await run([null, { total: 3 }]), ['ready', false, 2]);
  assert.deepStrictEqual(await run([500, null, { total: 3 }]).then((r) => r[0]), 'unavailable', 'a ZIM that does not open');
  assert.deepStrictEqual(await run([404]), ['unavailable', true, 1]);
  assert.deepStrictEqual(await run([null]), ['unavailable', true, 4]);
});

const norm = new Function(cut(S300, '// BEGIN search-shards', '// END search-shards') + '\nreturn SEARCH_SHARDS.fold;')();
const FORMS = new Function(cut(S300, '// BEGIN admin-search', '// END admin-search') + '\nreturn { _szFormsContain };')();
const streamWith = (fetchChunk) => new Function('fetchChunk', 'normalizeText', '_szFormsContain',
  cut(S300, '  function streamFilterChunks(', '  // Determine which chunk prefixes') + '\nreturn streamFilterChunks;')(
  fetchChunk, norm, FORMS._szFormsContain);

await ok('search: the chunks of a query typed past are not asked for any more', async () => {
  const waiting = [], asked = [];
  const stream = streamWith((p) => { asked.push(p); return new Promise((r) => waiting.push(() => r([{ n: 'Santa', t: 'place' }]))); });
  let stale = false;
  const all = Array.from({ length: 40 }, (_, i) => 'sa-' + i);
  const done = stream(all, 'sa', null, false, () => stale);
  stale = true;
  while (waiting.length) { waiting.shift()(); await tick(); }
  assert.strictEqual((await done).length, 0);
  assert.strictEqual(asked.length, 6, 'only the ones under way');
  // One still wanted reads them all.
  asked.length = 0;
  const wanted = stream(all, 'sa', null, false, () => false);
  while (waiting.length) { waiting.shift()(); await tick(); }
  assert.strictEqual((await wanted).length, 40);
  assert.strictEqual(asked.length, 40);
});

await ok('search: a chunk that did not arrive is counted, asked again, and not "No results"', async () => {
  const src = cut(S300, '  // Fetch a chunk by prefix', '  // Lowercase + strip diacritics');
  let status = 503;
  const asked = [];
  const fetchChunk = new Function('fetch', 'baseUrl', 'dbg', 'describeError', `
    var chunkCache = {}, chunkCacheBytes = {}, chunkCacheOrder = [], chunkCacheTotal = 0, pendingFetches = {}, CHUNK_CACHE_BUDGET = 1e6;
    function touchChunk() {}
    ${src}\nreturn fetchChunk;`)((u) => { asked.push(u); return json([{ n: 'Basel', t: 'place' }], status); }, 'z/', () => {}, String);
  const stream = streamWith(fetchChunk);
  const down = await stream(['ba'], 'basel');
  assert.deepStrictEqual([down.length, down.failed], [0, 1]);
  status = 200;
  const up = await stream(['ba'], 'basel');
  assert.deepStrictEqual([up.length, up.failed, asked.length], [1, 0, 2]);
  status = 404;                                      // not in this map: an answer, kept
  await stream(['zz'], 'zz');
  assert.strictEqual((await stream(['zz'], 'zz')).failed, 0);
  assert.strictEqual(asked.length, 3);
  // What the reader is told.
  const el = { style: {}, removeAttribute() {}, set innerHTML(v) { this.firstChild = {}; } };
  const render = new Function('resultsEl', 'input', 'liveEl', 'szT', 'var activeIdx, lastSearchMatches, listFailed; function listIn() {}\n'
    + cut(S300, '  function renderResults(matches', '\n  var searchSeq = 0;') + '\nreturn renderResults;')(
    el, { removeAttribute() {} }, {}, (k, fb) => fb);
  render([], 1);
  assert.strictEqual(el.firstChild.textContent, 'Search unavailable');
  render([], 0);
  assert.strictEqual(el.firstChild.textContent, 'No results found');
});

await ok('search: a corner typed with short street types ("Main Blvd & Oak Rd") finds its streets', async () => {
  const names = [];
  const main = { n: 'Main Boulevard', t: 'street', a: 1, o: 2 }, oak = { n: 'Oak Road', t: 'street', a: 1, o: 2 };
  const shop = { n: 'Main Blvd Shop', t: 'poi', a: 1, o: 2 };
  const signs = cut(part('305-ocr-search.js'), '// BEGIN sign-lines', '// END sign-lines');
  const cornerRows = new Function('streamFilterChunks', 'getPrefixes', 'normalizeText', 'map', '_szProximityLabel', 'searchSeq', 'seen',
    cut(S300, '// BEGIN admin-search', '// END admin-search') + signs + '\n_szCorners = function(a, b) { seen.push(a.map((r) => r.n), b.map((r) => r.n)); return []; };\n'
    + cut(S300, '  function cornerRows(', '\n  // `corners` (a promise') + '\nreturn cornerRows;')(
    streamWith(() => Promise.resolve([main, oak, shop])), () => ['x'], norm,
    { getCenter: () => ({ lat: 1, lng: 2 }) }, () => '', 1, names);
  await cornerRows(['Main Blvd', 'Oak Rd'], 1);
  assert.deepStrictEqual(names, [['Main Boulevard'], ['Oak Road']]);
});

await ok('tiles: one that left the view gives its slot back at once and is no failure', async () => {
  const logged = [];
  const win = {};
  const src = cut(S110, '  function fetchWithRetry(url, signal) {', '  // The script fonts');
  const make = (fetch) => new Function('fetch', 'dbg', 'describeError', 'window', src + '\nreturn fetchWithRetry;')(
    fetch, (...a) => logged.push(a), String, win);
  const quit = new AbortController();
  const t0 = Date.now();
  const waiting = make(() => Promise.reject(new TypeError('dropped')))('t', quit.signal);
  await tick(20);
  assert.strictEqual(logged.length, 1);
  quit.abort();                                       // during the back-off
  await assert.rejects(waiting);
  assert.ok(Date.now() - t0 < 400, 'not after the wait');
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(make(() => Promise.reject(new DOMException('x', 'AbortError')))('t', gone.signal));
  assert.strictEqual(logged.length, 1, 'an abort is not logged');
  // One still wanted is tried again.
  let n = 0;
  const got = await make(() => (n++ ? Promise.resolve({ ok: true, arrayBuffer: () => 'B' }) : Promise.reject(new TypeError('x'))))(
    't', new AbortController().signal);
  assert.deepStrictEqual([got.data, n], ['B', 2]);
});

await ok('the error panel shows an error\'s text as text', () => {
  const info = { style: {} };
  new Function('document', 'navigator', 'baseUrl', '_debugLog', cut(S110, 'function describeError', '// The MapLibre this page runs')
    + '\nshowFatalError("T", new SyntaxError("Unexpected token \'<\', \\"<img src=x>\\" is not JSON"), "u?<b>");')(
    { getElementById: (id) => (id === 'info' ? info : null) }, { userAgent: '<i>' }, 'z/', []);
  assert.ok(!/<img|<b>|<i>/.test(info.innerHTML), info.innerHTML);
  assert.ok(info.innerHTML.includes('&lt;img src=x&gt;'));
});

await ok('shared search (routing fields): "nothing here" and "did not arrive" are told apart', async () => {
  const src = cut(S300, '  map._queryPlaces = function(query) {', '\n}\n');
  const make = (manifest, chunks, targeted) => {
    const map = {};
    const found = (rows, failed) => Object.assign([...rows], { failed });
    let n = 0;
    new Function('map', 'manifest', 'manifestAsked', 'getPrefixes', 'streamFilterChunks', 'scoreResults', src)(
      map, manifest, Promise.resolve(), () => Object.assign(['a'], { targeted }),
      () => Promise.resolve(found(...chunks[n++])), (rows) => [...rows]);
    return map._queryPlaces('main st');
  };
  await assert.rejects(make(null, []), /no search index/);
  await assert.rejects(make({}, [[[], 1]]), /incomplete/);
  await assert.rejects(make({}, [[[], 1], [[], 0]], true), /incomplete/);
  assert.deepStrictEqual(await make({}, [[[], 0]]), []);
  assert.deepStrictEqual(await make({}, [[['x'], 1]]), ['x'], 'what did arrive is shown');
  assert.deepStrictEqual(await make({}, [[[], 0], [['y'], 1]], true), ['y']);
});

// ---- The sign reader on a phone out of canvas memory --------------------
await ok('sign reader: a canvas that gives no context ends in "Could not read the photo"', async () => {
  const unhandled = [];
  const note = (e) => unhandled.push(e.message);
  process.on('unhandledRejection', note);
  const mk = (tag) => ({
    tagName: tag, hidden: true, style: {}, attrs: {}, on: {}, children: [], textContent: '', width: 1, height: 1, clientWidth: 300, clientHeight: 300,
    classList: { add() {}, remove() {}, toggle() {} }, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    addEventListener(k, f) { this.on[k] = f; }, appendChild(c) { this.children.push(c); }, querySelector: () => null, querySelectorAll: () => [],
    focus() {}, getContext: () => null, firstElementChild: { style: {} },
  });
  const ids = {};
  const win = { addEventListener() {}, matchMedia: () => ({ matches: false }), dispatchEvent() {} };
  const g = {
    document: { body: mk('body'), createElement: mk, getElementById: (i) => ids[i] || (ids[i] = mk(i)), addEventListener() {}, querySelectorAll: () => [] },
    window: win, Image: class { set src(u) { this.naturalWidth = 4000; this.naturalHeight = 3000; setTimeout(() => this.onload(), 1); } },
    URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} }, Worker: function () {}, MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} }, navigator: { userAgent: 'iPhone' }, location: { protocol: 'https:' }, dbg() {},
    describeError: (e) => e.message, baseUrl: 'z/',
  };
  new Function(...Object.keys(g), part('305-ocr-search.js') + '\ninitSignSearch({ _searchSign() {} }, { ocr: "ocr/manifest.json" });')(...Object.values(g));
  // the photo's own canvas: no context at all
  win.__szSignSearch.read({ type: 'image/jpeg' });
  await tick(60);
  assert.strictEqual(ids['ocr-status'].textContent, 'Could not read the photo');
  // that one drawn, but not the one the recognizers read
  const ctx = new Proxy({}, { get: () => () => {}, set: () => true });
  ids['ocr-photo'] && (ids['ocr-photo'].getContext = () => ctx);
  for (const id in ids) ids[id].getContext = () => ctx;
  win.__szSignSearch.read({ type: 'image/jpeg' });
  await tick(60);
  assert.strictEqual(ids['ocr-status'].textContent, 'Could not read the photo');
  process.off('unhandledRejection', note);
  assert.deepStrictEqual(unhandled, []);
});

console.log(`\n${pass} passed`);
process.exit();
