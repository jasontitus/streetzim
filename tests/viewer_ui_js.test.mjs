// The viewer's last-view memory, Home button and About text
// (140-view-home-about.js) and the full-page error for a browser that
// cannot run it (025-home-about-fatal.html). Runs the code straight out of
// resources/viewer/index.html against stubbed browser globals.
//
//   node tests/viewer_ui_js.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
// The UI-string runtime (szT, szFixed, …) as globals, as index.html has it:
// the code under test calls it (docs/i18n.md). Indirect eval: global scope.
(0, eval)(fs.readFileSync(`${REPO}/resources/viewer/i18n/runtime.js`, 'utf8'));
// The parts joined, as written: resources/viewer/index.html is the same
// code without comments (tools/viewer_compact.py; tools/lint_viewer.mjs
// proves the token streams equal), and these tests find code by them.
const PARTS_DIR = `${REPO}/resources/viewer/src/index`;
const HTML = fs.readdirSync(PARTS_DIR).filter((n) => /^\d{3}-[\w-]+\.(html|js)$/.test(n)).sort()
  .map((n) => fs.readFileSync(`${PARTS_DIR}/${n}`, 'utf8')).join('');

let pass = 0;
async function ok(name, fn) {
  try { await fn(); console.log('ok   ', name); pass++; }
  catch (e) { console.error('FAIL ', name, '\n      ', e.stack || e.message); process.exitCode = 1; }
}

function slice(from, to) {
  const a = HTML.indexOf(from), b = HTML.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} .. ${to} not found in index.html`);
  return HTML.slice(a, b);
}
const VIEW_SRC = slice('// BEGIN view-home-about', '// END view-home-about');
const FATAL_SRC = slice('function szFatalPage', '</script>');

// Just enough DOM for these functions.
function fakeDocument() {
  const byId = {};
  const listeners = {};
  function el(tag) {
    const e = {
      tag, children: [], style: {}, attrs: {}, textContent: '', parentNode: null,
      classList: { set: new Set(), contains(c) { return this.set.has(c); }, add(c) { this.set.add(c); } },
      appendChild(c) { c.parentNode = e; e.children.push(c); if (c.id) byId[c.id] = c; return c; },
      removeChild(c) { e.children = e.children.filter((x) => x !== c); delete byId[c.id]; },
      setAttribute(k, v) { e.attrs[k] = v; },
      addEventListener(t, f) { (e.on = e.on || {})[t] = f; },
      text() { return [e.textContent].concat(e.children.map((c) => c.text())).join(' '); },
    };
    return e;
  }
  const body = el('body');
  return {
    body, documentElement: el('html'), title: '', visibilityState: 'visible',
    createElement: el,
    getElementById: (id) => byId[id] || null,
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    _byId: byId, _el: el, _listeners: listeners,
  };
}

function memStorage(opts = {}) {
  const m = new Map();
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { if (opts.throwOnSet) throw new Error('QuotaExceededError'); m.set(k, String(v)); },
    removeItem: (k) => m.delete(k),
  };
}

function loadView(env = {}) {
  const document = env.document || fakeDocument();
  const winOn = {};
  const window = { addEventListener(t, f) { (winOn[t] = winOn[t] || []).push(f); }, _on: winOn };
  if (env.history) window.history = env.history;
  if ('storage' in env) {
    Object.defineProperty(window, 'localStorage', {
      get() { if (env.storage === 'throws') throw new Error('SecurityError'); return env.storage; },
    });
  }
  // env.build: the fingerprint tools/build_viewer.py writes in (empty in the parts)
  const src = env.build ? VIEW_SRC.replace("var SZ_VIEWER_BUILD = '';", `var SZ_VIEWER_BUILD = '${env.build}';`) : VIEW_SRC;
  const fn = new Function('window', 'document', 'location', 'setTimeout', 'clearTimeout',
    src + '\nreturn { SZ_VIEWER_VERSION, _szStorage, _szViewKey, _szHashSetsView, _szHashView, _szViewHash,' +
    ' _szReadView, _szWriteView, _szOpeningCamera, _szMaxBounds, _szClearZoom, initViewMemory, initHomeButton,' +
    ' _szAboutText, _szMonth, initAbout, _szSatellite, _szSatelliteCreditHtml,' +
    ' szLocaleUnit, szReadUnit, szWriteUnit, szUnit, szFormatDistance, initCompassVisibility };');
  // Fake timers: `timers` holds the pending ones; runTimers() fires them.
  const timers = new Map();
  let next = 1;
  const location = env.location || { pathname: env.pathname || '/C/index.html' };
  const api = fn(window, document, location,
    (f, ms) => { timers.set(next, { f, ms }); return next++; }, (id) => { timers.delete(id); });
  const pending = (ms) => [...timers.values()].filter((t) => ms === undefined || t.ms === ms).length;
  const runTimers = (ms) => {
    const due = [...timers.entries()].filter(([, t]) => ms === undefined || t.ms === ms);
    due.forEach(([id]) => timers.delete(id));
    due.forEach(([, t]) => t.f());
  };
  return { ...api, document, window, timers, pending, runTimers };
}

const CONFIG = { name: 'Monaco', center: [7.42, 43.74], zoom: 13, minZoom: 0,
  bounds: [7.40, 43.72, 7.44, 43.76] };

await ok('storage: a throwing or missing localStorage reads as none', () => {
  assert.strictEqual(loadView({ storage: 'throws' })._szStorage(), null);
  assert.strictEqual(loadView({ storage: null })._szStorage(), null);
  assert.strictEqual(loadView({})._szStorage(), null);
  assert.strictEqual(loadView({ storage: memStorage({ throwOnSet: true }) })._szStorage(), null);
  assert.ok(loadView({ storage: memStorage() })._szStorage());
});

await ok('a saved view reopens; bearing and pitch only when used', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  assert.ok(v._szWriteView(CONFIG, s, { lng: 7.43123456, lat: 43.7312345, zoom: 15.456, bearing: 0, pitch: 0 }));
  const raw = JSON.parse([...s.m.values()][0]);
  assert.deepStrictEqual(raw, { c: [7.43123, 43.73123], z: 15.46, h: '7.42,43.74,13' });
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '', s),
    { center: [7.43123, 43.73123], zoom: 15.46, bearing: 0, pitch: 0 });
  v._szWriteView(CONFIG, s, { lng: 7.43, lat: 43.73, zoom: 16, bearing: -30.26, pitch: 45 });
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '', s),
    { center: [7.43, 43.73], zoom: 16, bearing: -30.3, pitch: 45 });
});

await ok('deep links win over the saved view; a #map= view is where the map opens', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  v._szWriteView(CONFIG, s, { lng: 7.43, lat: 43.73, zoom: 16 });
  const home = { center: CONFIG.center, zoom: CONFIG.zoom, bearing: 0, pitch: 0 };
  for (const h of ['#dest=43.7,7.4&label=x', '#origin=43.7,7.4', '#pin=43.7,7.4', '#find=results',
                   '#bounds=7.40,43.72,7.44,43.76&map=12/43.74/7.42',   // bounds= frames instead
                   '#map=99/43.7/7.4', '#map=16/91/7.4', '#map=16/43.7/181']) {
    assert.deepStrictEqual(v._szOpeningCamera(CONFIG, h, s), home, h);
  }
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '#map=16.5/43.7312/7.4251', s),
    { center: [7.4251, 43.7312], zoom: 16.5, bearing: 0, pitch: 0 });
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '#label=a&map=14/43.75/7.43&pin=1,2', s),
    { center: [7.43, 43.75], zoom: 14, bearing: 0, pitch: 0 });
  // A view off this map (the /drive/ app shows every map at one address, so
  // the URL can still name the last one) or below its minZoom: map-config's.
  for (const h of ['#map=3/1/-2', '#map=14/43.70/7.42', '#map=14/43.74/7.46']) {
    assert.deepStrictEqual(v._szOpeningCamera(CONFIG, h, s), home, h);
  }
  assert.deepStrictEqual(v._szOpeningCamera({ ...CONFIG, minZoom: 10 }, '#map=9/43.74/7.42', s),
    { ...home }, 'below minZoom');
  assert.ok(v._szHashView('#map=9/43.74/7.42'));                 // without a map, only the form is checked
  assert.strictEqual(v._szHashView('#map=9/43.74/7.42', { ...CONFIG, minZoom: 10 }), null);
  // Other fragments and none at all leave the choice to the saved view.
  assert.strictEqual(v._szOpeningCamera(CONFIG, '#label=x', s).zoom, 16);
  assert.strictEqual(v._szOpeningCamera(CONFIG, '', s).zoom, 16);
});

await ok('a map across the antimeridian opens at links and saved views on either side of it', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  const alaska = { name: 'Alaska', bounds: [172, 51, 230, 72], center: [-151, 61.5], zoom: 4, minZoom: 0 };
  const at = (hash, config = alaska) => v._szOpeningCamera(config, hash, s).center;
  assert.deepStrictEqual(at('#map=11/61.2181/-149.9003'), [-149.9003, 61.2181]);       // Anchorage
  assert.deepStrictEqual(at('#map=11/52.9/173.1'), [173.1, 52.9]);                      // Attu
  assert.deepStrictEqual(at('#map=11/61.2181/210.0997').map((x) => +x.toFixed(4)), [-149.9003, 61.2181]);   // written by an older viewer
  for (const off of ['#map=11/47.6/-122.3', '#map=11/61/-129', '#map=11/61/171', '#map=11/61/999']) {
    assert.deepStrictEqual(at(off), alaska.center, off);
  }
  // Panned there and reloaded; the camera can be past 180.
  for (const lng of [-149.9003, 210.0997]) {
    const cam = { lng, lat: 61.2181, zoom: 11, bearing: 20, pitch: 0 };
    v._szWriteView(alaska, s, cam);
    assert.deepStrictEqual(at(''), [-149.9003, 61.2181]);
    assert.strictEqual(v._szViewHash('', cam), '#map=11/61.2181/-149.9003');
    assert.strictEqual(v._szOpeningCamera(alaska, v._szViewHash('', cam), s).bearing, 20);
  }
  // Other maps as before: a turn further is not on them.
  assert.strictEqual(v._szHashView('#map=14/43.74/7.42', CONFIG).center[0], 7.42);
  assert.strictEqual(v._szHashView('#map=14/43.74/-172.58', CONFIG), null);
});

await ok('a reload keeps the bearing and pitch the URL cannot carry', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  v._szWriteView(CONFIG, s, { lng: 7.4312345, lat: 43.7398765, zoom: 15.456, bearing: -45, pitch: 30 });
  // The URL written by the same move: same view, so its bearing and pitch.
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '#map=15.46/43.73988/7.43123', s),
    { center: [7.43123, 43.73988], zoom: 15.46, bearing: -45, pitch: 30 });
  // Another view: north up, flat.
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '#map=15.46/43.73988/7.43124', s),
    { center: [7.43124, 43.73988], zoom: 15.46, bearing: 0, pitch: 0 });
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, '#map=15.47/43.73988/7.43123', s),
    { center: [7.43123, 43.73988], zoom: 15.47, bearing: 0, pitch: 0 });
});

await ok('views are kept per map and invalid ones ignored', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  const other = { ...CONFIG, name: 'Andorra', bounds: [1.4, 42.4, 1.8, 42.7], center: [1.6, 42.5] };
  v._szWriteView(CONFIG, s, { lng: 7.43, lat: 43.73, zoom: 16 });
  assert.notStrictEqual(v._szViewKey(CONFIG), v._szViewKey(other));
  assert.strictEqual(v._szReadView(other, s), null);
  // Same name, new release with the same bounds: same key.
  assert.strictEqual(v._szViewKey({ ...CONFIG, zoom: 9 }), v._szViewKey(CONFIG));
  // No name or bounds: the page path.
  assert.strictEqual(v._szViewKey({}), 'streetzim.view./C/index.html');
  const key = v._szViewKey(CONFIG);
  for (const bad of ['not json', '{"c":[7.43]}', '{"c":[7.43,43.73],"z":"9"}',
                     '{"c":[999,43.73],"z":9}', '{"c":[2.35,48.85],"z":9}',   // outside bounds
                     '{"c":[7.43,43.73],"z":99}', 'null']) {
    s.m.set(key, bad);
    assert.strictEqual(v._szReadView(CONFIG, s), null, bad);
  }
  s.m.set(key, '{"c":[7.43,43.73],"z":14,"b":"x","p":400,"h":"7.42,43.74,13"}');
  assert.deepStrictEqual(v._szReadView(CONFIG, s), { center: [7.43, 43.73], zoom: 14, bearing: 0, pitch: 0 });
  assert.strictEqual(v._szReadView(CONFIG, null), null);
  assert.strictEqual(v._szWriteView(CONFIG, memStorage({ throwOnSet: true }), { lng: 1, lat: 1, zoom: 1 }), false);
});

// A map whose camera methods move `cam` and fire movestart/moveend like
// MapLibre (no movestart while already moving; `hold` leaves a move open).
function fakeMap() {
  const on = {};
  const canvasOn = {};
  const map = {
    cam: { lng: 7.425, lat: 43.735, zoom: 17, bearing: 0 },
    moving: false,
    on: (t, f) => { (on[t] = on[t] || []).push(f); },
    fire(t, e) { (on[t] || []).forEach((f) => f(e || {})); },
    controls: [], eased: null,
    addControl(c, pos) { this.controls.push([c, pos]); },
    getCanvasContainer: () => ({ addEventListener: (t, f) => { canvasOn[t] = f; } }),
    input(t) { canvasOn[t]({ type: t }); },
    start(e) { if (!this.moving) { this.moving = true; this.fire('movestart', e); } },
    end(e) { this.moving = false; this.fire('moveend', e); },
    move(o, e, hold) { this.start(e); Object.assign(this.cam, o); if (!hold) this.end(e); },
    easeTo(o, e, hold) { this.eased = o; this.move(o.center ? { lng: o.center[0], lat: o.center[1], zoom: o.zoom } : o, e, hold); },
    flyTo(o, e, hold) { this.easeTo(o, e, hold); },
    jumpTo(o, e) { this.easeTo(o, e); },
    getCenter() { return { lng: this.cam.lng, lat: this.cam.lat }; },
    getZoom() { return this.cam.zoom; }, getBearing() { return this.cam.bearing; }, getPitch: () => 0,
  };
  return map;
}

const GESTURE = { originalEvent: { type: 'mousedown' } };

await ok('reader moves are saved, but not while driving', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.fire('movestart', GESTURE);
  map.fire('moveend', {});          // e.g. the end of a drag's inertia
  v.runTimers();
  assert.deepStrictEqual(JSON.parse(storage.m.get(v._szViewKey(CONFIG))),
    { c: [7.425, 43.735], z: 17, h: '7.42,43.74,13' });
  storage.m.clear();
  const hud = v.document._el('div'); hud.id = 'drive-hud'; hud.classList.add('visible');
  v.document.body.appendChild(hud);
  map.fire('movestart', GESTURE);
  map.fire('moveend', GESTURE);
  v.runTimers();
  assert.strictEqual(storage.m.size, 0);
});

const saved = (v, storage) => JSON.parse(storage.m.get(v._szViewKey(CONFIG)) || 'null');

await ok('a plain wheel notch (no originalEvent) is saved', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.input('wheel');
  map.move({ zoom: 16 }, {});
  assert.strictEqual(v.pending(400), 1);
  v.runTimers();
  assert.strictEqual(saved(v, storage).z, 16);
});

await ok('code that cuts into a drag is not saved as the reader\'s', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.input('pointerdown');
  map.move({ lng: 7.43 }, GESTURE, true);              // drag, button still down
  map.flyTo({ center: [7.41, 43.73], zoom: 14 });      // no movestart: already moving
  v.runTimers();
  assert.strictEqual(saved(v, storage), null);
});

await ok('a wheel during a flyTo that carries on does not make it the reader\'s', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.flyTo({ center: [7.43, 43.74], zoom: 15 }, undefined, true);
  map.input('wheel');
  map.end({});
  v.runTimers();
  assert.strictEqual(saved(v, storage), null);
  // The reader's next move is theirs again.
  map.input('wheel');
  map.move({ zoom: 15.5 }, {});
  v.runTimers();
  assert.strictEqual(saved(v, storage).z, 15.5);
});

await ok('pan then Home: the pan is saved, not a mid-ease or Home camera', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.move({ lng: 7.431, zoom: 15 }, GESTURE);          // pan ends, save pending
  assert.strictEqual(v.pending(400), 1);
  v.runTimers(0);                                       // the event loop turns before a click
  map.easeTo({ center: CONFIG.center, zoom: 13 });
  assert.strictEqual(v.pending(400), 0);
  v.runTimers();
  assert.deepStrictEqual(saved(v, storage).c, [7.431, 43.735]);
  assert.strictEqual(saved(v, storage).z, 15);
});

await ok('a new movestart cancels the pending save', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.move({ zoom: 15 }, GESTURE);
  map.start({});                                        // unmarked, no recent input
  assert.strictEqual(v.pending(400), 0);
  map.end({});
  v.runTimers();
  assert.strictEqual(saved(v, storage), null);
});

await ok('a small rotate is saved after its snap to north', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.input('touchstart');
  map.move({ bearing: -3.4 }, GESTURE);
  // MapLibre calls resetNorth() from inside that moveend, without an event.
  const fire = map.fire;
  let snapped = false;
  map.fire = function(t, e) {
    fire.call(this, t, e);
    if (t === 'moveend' && !snapped) { snapped = true; map.easeTo({ bearing: 0 }, undefined); }
  };
  map.cam.bearing = -3.4;
  map.start(GESTURE); map.end(GESTURE);
  v.runTimers();
  assert.strictEqual(map.cam.bearing, 0);
  assert.strictEqual(saved(v, storage).b, undefined);
});

await ok('opening, deep links and other programmatic moves save nothing', () => {
  const storage = memStorage();
  const v = loadView({ storage });
  v._szWriteView(CONFIG, storage, { lng: 7.43, lat: 43.73, zoom: 16 });
  const before = storage.m.get(v._szViewKey(CONFIG));
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.fire('moveend', {});                            // the opening camera
  map.fire('movestart', {}); map.fire('moveend', {}); // unmarked moves
  map.flyTo({ center: [7.41, 43.74], zoom: 16 });      // #map= / #pin= deep link
  map.easeTo({ center: CONFIG.center, zoom: 13 });     // Home
  assert.strictEqual(v.pending(400), 0);
  assert.strictEqual(storage.m.get(v._szViewKey(CONFIG)), before);
});

await ok('a changed opening view in map-config drops the saved view', () => {
  const v = loadView({ storage: memStorage() });
  const s = v._szStorage();
  v._szWriteView(CONFIG, s, { lng: 7.43, lat: 43.73, zoom: 16 });
  assert.ok(v._szReadView(CONFIG, s));
  // Same name and bounds (the key), new --map-center / --map-zoom.
  assert.strictEqual(v._szViewKey({ ...CONFIG, center: [7.41, 43.73] }), v._szViewKey(CONFIG));
  assert.strictEqual(v._szReadView({ ...CONFIG, center: [7.41, 43.73] }, s), null);
  assert.strictEqual(v._szReadView({ ...CONFIG, zoom: 12 }, s), null);
  // A view saved without the fingerprint is not trusted either.
  s.m.set(v._szViewKey(CONFIG), '{"c":[7.43,43.73],"z":16}');
  assert.strictEqual(v._szReadView(CONFIG, s), null);
});

await ok('no storage: nothing is saved, nothing throws, the URL still gets the view', () => {
  const hist = fakeHistory('/C/index.html', '');
  const v = loadView({ storage: 'throws', history: hist, location: hist.location });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.fire('moveend', GESTURE);
  v.runTimers();
  assert.deepStrictEqual(hist.calls, ['/C/index.html#map=17/43.735/7.425']);
});

// history.replaceState, keeping location in step as a browser does.
function fakeHistory(pathname, hash, search = '') {
  const location = { pathname, search, hash };
  return {
    location, calls: [], state: { s: 1 },
    replaceState(state, title, url) {
      assert.deepStrictEqual(state, { s: 1 });
      this.calls.push(url);
      location.hash = url.slice(url.indexOf('#'));
    },
  };
}

await ok('a reader move writes #map= into the URL, keeping the other fragments', () => {
  const hist = fakeHistory('/content/osm-monaco/index.html', '#pin=43.73,7.42&label=Casino', '?uilang=fr');
  const storage = memStorage();
  const v = loadView({ storage, history: hist, location: hist.location });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.move({ lng: 7.4312345, lat: 43.7398765, zoom: 15.456 }, GESTURE);
  v.runTimers();
  assert.deepStrictEqual(hist.calls,
    ['/content/osm-monaco/index.html?uilang=fr#map=15.46/43.73988/7.43123&pin=43.73,7.42&label=Casino']);
  assert.strictEqual(saved(v, storage).z, 15.46);
  // The next move replaces map= in place; an unchanged view writes nothing.
  map.move({ zoom: 16 }, GESTURE);
  v.runTimers();
  assert.strictEqual(hist.location.hash, '#map=16/43.73988/7.43123&pin=43.73,7.42&label=Casino');
  map.move({}, GESTURE);
  v.runTimers();
  assert.strictEqual(hist.calls.length, 2);
  // What it wrote is what the map opens with.
  assert.deepStrictEqual(v._szOpeningCamera(CONFIG, hist.location.hash, null),
    { center: [7.43123, 43.73988], zoom: 16, bearing: 0, pitch: 0 });
});

await ok('code moves and driving leave the URL alone', () => {
  const hist = fakeHistory('/C/index.html', '#dest=43.7,7.4');
  const v = loadView({ storage: memStorage(), history: hist, location: hist.location });
  const map = fakeMap();
  v.initViewMemory(map, CONFIG);
  map.fire('moveend', {});                              // the opening camera
  map.flyTo({ center: [7.41, 43.74], zoom: 16 });       // a deep link, search, Home
  v.runTimers();
  const hud = v.document._el('div'); hud.id = 'drive-hud'; hud.classList.add('visible');
  v.document.body.appendChild(hud);
  map.move({ zoom: 12 }, GESTURE);
  v.runTimers();
  assert.deepStrictEqual(hist.calls, []);
});

const v0 = loadView({});
await ok('the URL view: bounds= goes, other fragments stay, numbers rounded', () => {
  const cam = { lng: -7.123456, lat: 43.0000049, zoom: 3.14159 };
  assert.strictEqual(v0._szViewHash('', cam), '#map=3.14/43/-7.12346');
  assert.strictEqual(v0._szViewHash(undefined, cam), '#map=3.14/43/-7.12346');
  assert.strictEqual(v0._szViewHash('#bounds=1,2,3,4&map=9/1/2&label=a%26b', cam),
    '#map=3.14/43/-7.12346&label=a%26b');
  assert.strictEqual(v0._szViewHash('#find=results', cam), '#map=3.14/43/-7.12346&find=results');
  assert.deepStrictEqual(v0._szHashView(v0._szViewHash('#find=results', cam)),
    { center: [-7.12346, 43], zoom: 3.14, bearing: 0, pitch: 0 });
  assert.strictEqual(v0._szHashView('#xmap=3/1/2'), null);
  assert.strictEqual(v0._szHashView(''), null);
});

await ok('Home returns to the config view, and not while driving', () => {
  const v = loadView({});
  const map = fakeMap();
  v.initHomeButton(map, CONFIG);
  const [ctrl, pos] = map.controls[0];
  assert.strictEqual(pos, 'top-right');
  const div = ctrl.onAdd(map);
  const btn = div.children[0];
  assert.match(btn.attrs['aria-label'], /whole map/);
  btn.on.click();
  assert.deepStrictEqual(map.eased, { center: CONFIG.center, zoom: 13, bearing: 0, pitch: 0, duration: 800 });
  map.eased = null;
  const hud = v.document._el('div'); hud.id = 'drive-hud'; hud.classList.add('visible');
  v.document.body.appendChild(hud);
  btn.on.click();
  assert.strictEqual(map.eased, null);
});

await ok('maxBounds is the built box itself: no margin of empty map around it', () => {
  const v = loadView({});
  assert.deepStrictEqual(v._szMaxBounds(CONFIG), [[7.40, 43.72], [7.44, 43.76]]);
  // Across the antimeridian the box is unwrapped (east past 180) and passes through.
  assert.deepStrictEqual(v._szMaxBounds({ bounds: [172.8, -23.2, 183.5, -11.2] }), [[172.8, -23.2], [183.5, -11.2]]);
  for (const bad of [undefined, null, [], [1, 2, 3], [7.44, 43.72, 7.40, 43.76], [7.4, 43.76, 7.44, 43.72],
                     ['7.4', 43.72, 7.44, 43.76], [7.4, NaN, 7.44, 43.76]]) {
    assert.strictEqual(v._szMaxBounds({ bounds: bad }), undefined, JSON.stringify(bad));
  }
  assert.strictEqual(v._szMaxBounds({}), undefined);
  // World and near-world boxes: no maxBounds (a 360-degree one makes
  // MapLibre 5.23 throw in _calcMatrices and the viewer shows "Error
  // loading map"). World ZIMs are built with -180,-85,180,85.
  for (const w of [[-180, -85, 180, 85], [-180, -85.0511, 180, 85.0511], [-180, -90, 180, 90],
                   [-180, -60, 180, 75], [-179.95, -85, 179.95, 85], [100, -60, 460, 75]]) {
    assert.strictEqual(v._szMaxBounds({ bounds: w }), undefined, JSON.stringify(w));
  }
  assert.deepStrictEqual(v._szMaxBounds({ bounds: [-179.9, -85, 179.9, 85] }), [[-179.9, -85], [179.9, 85]]);
  // Latitudes past Web Mercator's limit are clamped to it.
  assert.deepStrictEqual(v._szMaxBounds({ bounds: [-10, -90, 10, 90] }), [[-10, -85.0511], [10, 85.0511]]);
  assert.deepStrictEqual(v._szMaxBounds({ bounds: [-170, -85.06, 170, 85.06] }), [[-170, -85.0511], [170, 85.0511]]);
  assert.strictEqual(v._szMaxBounds({ bounds: [0, 86, 10, 89] }), undefined);
  // The map is built with it (the old code padded by 0.01 degrees, which
  // showed as a blank strip -- the sea cut off -- at every edge).
  assert.match(HTML, /maxBounds: _szMaxBounds\(config\)/);
  assert.doesNotMatch(HTML, /config\.bounds\[\d\] [-+] 0\.01/);
});

await ok('a result held at the box edge under a sheet is cleared by zooming in', () => {
  const v = loadView({});
  // 844 px phone, 200 px strip at the bottom, 110 px of search box on top.
  const Z = (y, z, yN, yS) => v._szClearZoom(y, 844, 110, 200, z, 20, yN, yS);
  assert.strictEqual(Z(312, 17, -5000, 5000), null);             // clear: nothing to do
  // Under the strip, 100 px from the south edge: zoom in log2(240/100).
  assert.ok(Math.abs(Z(744, 17, -5000, 844) - (17 + Math.log2(2.4))) < 1e-9);
  // Above the screen (MapLibre's offset at the north edge), 32 px below the
  // north edge: log2(150/32).
  assert.ok(Math.abs(Z(-78, 15, -110, 3000) - (15 + Math.log2(150 / 32))) < 1e-9);
  // Hidden but far from any edge: recentre at the same zoom.
  assert.strictEqual(Z(800, 15, -3000, 3000), 15);
  // Capped at maxZoom; nothing to do on the edge itself.
  assert.strictEqual(Z(834, 18, -5000, 844), 20);
  assert.strictEqual(Z(844, 17, -5000, 844), null);
  // The find strip, search and wiki fly through it.
  for (const pat of [/_szFlyToClear\(map, \{\s*center: \[r\.o, r\.a\]/, /_szFlyToClear\(map, \{ center: \[lon, lat\], zoom: zoom/,
                     /_szFlyToClear\(map, \{ center: \[lon, lat\], zoom: targetZoom/, /_szFlyToClear\(map, \{ center: \[lng, lat\]/]) {
    assert.match(HTML, pat);
  }
});

await ok('the ease-in after a flight waits for the event and gives way to a newer move', () => {
  // A MapLibre-like camera: a new flight or stop() ends the one going,
  // which fires its moveend inside that call. MapLibre 5 left a second
  // frame callback when an easeTo began inside such a moveend, and it
  // threw "_onEaseFrame is not a function" (Alaska, landscape, slow CPU).
  const v = loadView({});
  const on = {};
  let moving = false, inEvent = 0;
  const eases = [], flights = [];
  const fire = (t) => {
    const fs = on[t] || [];
    on[t] = fs.filter((x) => !x.once);
    inEvent++;
    try { fs.forEach((x) => x.f()); } finally { inEvent--; }
  };
  const map = {
    getMaxBounds: () => ({ getNorth: () => 72, getSouth: () => 51 }),
    once: (t, f) => (on[t] = on[t] || []).push({ f, once: true }),
    isMoving: () => moving,
    stop: () => { if (moving) { moving = false; fire('moveend'); } },
    flyTo: (o) => { map.stop(); moving = true; flights.push(o.center); },
    easeTo: (o) => { assert.strictEqual(inEvent, 0, 'easeTo inside a moveend'); map.stop(); moving = true; eases.push(o); },
    land: () => { moving = false; fire('moveend'); },
    getCanvas: () => ({ clientHeight: 844, getBoundingClientRect: () => ({ top: 0, bottom: 844, height: 844 }) }),
    getZoom: () => 12, getMaxZoom: () => 20,
    // the target just below the screen, the box's edges far off
    project: (p) => ({ y: (p.lat ?? p[1]) === 72 ? -5000 : (p.lat ?? p[1]) === 51 ? 5000 : 900 }),
  };
  const fly = v.window.__szFlyToClear;
  globalThis.maplibregl = { LngLat: { convert: (c) => ({ lng: c[0], lat: c[1] }) } };
  try {
    // One flight: once it lands, the ease-in comes after the event.
    fly(map, { center: [-150, 61], zoom: 12 });
    map.land();
    assert.strictEqual(eases.length, 0);
    v.runTimers();
    assert.deepStrictEqual(eases.map((o) => [o.center.lng, o.center.lat, o.zoom]), [[-150, 61, 12]]);
    map.land();
    // A second pin mid-flight: the first flight's end eases nowhere, the
    // second's eases in on the second pin.
    eases.length = 0;
    fly(map, { center: [-149, 61.2], zoom: 12 });
    fly(map, { center: [-147, 64.8], zoom: 12 });
    v.runTimers();
    assert.strictEqual(eases.length, 0);
    map.land();
    v.runTimers();
    assert.deepStrictEqual(eases.map((o) => [o.center.lng, o.center.lat]), [[-147, 64.8]]);
    // A drag begun before the timer: no ease-in.
    map.land();
    eases.length = 0;
    fly(map, { center: [-150, 61], zoom: 12 });
    map.land();
    moving = true;
    v.runTimers();
    assert.strictEqual(eases.length, 0);
  } finally {
    delete globalThis.maplibregl;
  }
});

await ok('units: one setting for every distance, locale default, kept across visits', () => {
  const v = loadView({ storage: memStorage() });
  const f = v.szFormatDistance;
  for (const [m, unit, want] of [[850, 'metric', '850 m'], [1400, 'metric', '1.4 km'], [12400, 'metric', '12 km'],
                                 [150, 'imperial', '492 ft'], [1500, 'imperial', '0.9 mi'], [2253, 'imperial', '1.4 mi'],
                                 [19312, 'imperial', '12 mi'], [null, 'metric', ''], [NaN, 'imperial', '']]) {
    assert.strictEqual(f(m, unit), want, `${m} ${unit}`);
  }
  // Nothing saved: the locale decides. Imperial for US English and a US,
  // Liberian or Myanmar region; metric otherwise (en-GB included).
  const nav = (...l) => ({ languages: l, language: l[0] });
  for (const [n, want] of [[nav('en-US'), 'imperial'], [nav('en-us', 'de'), 'imperial'],
                           [nav('es-US'), 'imperial'], [nav('en-LR'), 'imperial'], [nav('my-MM'), 'imperial'],
                           [nav('de-CH'), 'metric'], [nav('en-GB'), 'metric'], [nav('fr'), 'metric'],
                           [nav('en'), 'metric'], [nav('de-CH', 'en-US'), 'metric'],
                           [nav('zh-Hant-TW'), 'metric'], [{ language: 'en-US' }, 'imperial'],
                           [{}, 'metric'], [null, 'metric']]) {
    assert.strictEqual(v.szLocaleUnit(n), want, JSON.stringify(n));
  }
  const s = v._szStorage();
  assert.strictEqual(v.szReadUnit(s, nav('en-US')), 'imperial');
  assert.strictEqual(v.szReadUnit(s, nav('de-CH')), 'metric');
  // A saved choice wins over the locale, both ways.
  v.szWriteUnit(s, 'metric');
  assert.strictEqual(v.szReadUnit(s, nav('en-US')), 'metric');
  v.szWriteUnit(s, 'imperial');
  assert.strictEqual(v.szReadUnit(s, nav('de-CH')), 'imperial');
  assert.strictEqual(v.szUnit(), 'imperial');                        // no map yet: the stored choice
  v.window.__szMap = { _streetzimUnit: 'metric' };
  assert.strictEqual(v.szUnit(), 'metric');                          // the map's live setting wins
  assert.strictEqual(v.szReadUnit(null, nav('en-GB')), 'metric');
  assert.strictEqual(v.szReadUnit({ getItem() { throw new Error('SecurityError'); } }, nav('en-US')), 'imperial');
  // The scale bar starts from and saves the setting; Find cards, "Nearby",
  // the place sheet and the routing panel format through it.
  assert.match(HTML, /var scaleUnit = szReadUnit\(_szStorage\(\)\);/);
  assert.match(HTML, /szWriteUnit\(_szStorage\(\), scaleUnit\);/);
  assert.match(HTML, /function _formatDistanceStrip\(m\) \{\s*return szFormatDistance\(m, szUnit\(\)\);/);
  assert.match(HTML, /'Nearby \(within \{dist\}\)', \{ dist: szFormatDistance\(1500, szUnit\(\)\) \}/);
  assert.match(HTML, /function formatDistance\(meters\) \{\s*return szFormatDistance\(meters, szUnit\(\)\);/);
  assert.doesNotMatch(HTML, /1\.5 km/);
  // places.html reads the same key and prints the same strings.
  const P = fs.readFileSync(`${REPO}/resources/viewer/places.html`, 'utf8');
  const src = P.slice(P.indexOf('function distanceUnit(nav)'), P.indexOf('\n}\n', P.indexOf('function formatDistance(m, unit)')) + 3);
  const store = new Map();
  const window = { localStorage: { getItem: (k) => store.get(k) ?? null } };
  const places = new Function('window', src + '\nreturn { distanceUnit, formatDistance };')(window);
  // Same locale default and the same saved-choice rule as the viewer.
  for (const n of [nav('en-US'), nav('de-CH'), nav('en-GB'), nav('my-MM'), nav('en'), {}, null]) {
    assert.strictEqual(places.distanceUnit(n), v.szLocaleUnit(n), JSON.stringify(n));
  }
  store.set('streetzim.units', 'metric');
  assert.strictEqual(places.distanceUnit(nav('en-US')), 'metric');
  store.set('streetzim.units', 'imperial');
  assert.strictEqual(places.distanceUnit(nav('de-CH')), 'imperial');
  for (const m of [150, 850, 1400, 2253, 12400, 19312]) {
    for (const unit of ['metric', 'imperial']) assert.strictEqual(places.formatDistance(m, unit), f(m, unit));
  }
});

await ok('About text from new and old map-config.json', () => {
  const v = loadView({});
  const full = v._szAboutText({ name: 'Monaco', title: 'OSM - Monaco', description: 'Offline map.',
    buildDate: '2026/09', generator: 'streetzim 1.0.0' });
  assert.strictEqual(full.title, 'OSM - Monaco');
  assert.strictEqual(full.desc, 'Offline map.');
  assert.strictEqual(full.meta, 'Built September 2026 with streetzim 1.0.0 · viewer: streetzim '
    + v.SZ_VIEWER_VERSION);
  // A built viewer names itself: two viewers of one release told apart.
  assert.ok(VIEW_SRC.includes("var SZ_VIEWER_BUILD = '';"));
  assert.strictEqual(loadView({ build: 'de480cd1' })._szAboutText({ name: 'Monaco' }).meta,
    'viewer: streetzim ' + v.SZ_VIEWER_VERSION + ' (de480cd1)');
  const old = v._szAboutText({ name: 'Hawaii', buildDate: '2026/04' });
  assert.strictEqual(old.title, 'Hawaii');
  assert.strictEqual(old.desc, '');
  assert.match(old.meta, /^Built April 2026 · viewer: streetzim /);
  assert.strictEqual(v._szAboutText(null).title, 'Offline OpenStreetMap');
  assert.strictEqual(v._szMonth('sometime'), 'sometime');
  assert.strictEqual(v._szMonth('2026-07-14'), 'July 2026');
  assert.strictEqual(v._szAboutText({ generator: 'streetzim 2.0.0' }).meta.split(' \u00b7 ')[0], 'Built with streetzim 2.0.0');
  const doc = fakeDocument();
  const w = loadView({ document: doc });
  for (const id of ['about-title', 'about-desc', 'about-meta']) {
    const e = doc._el('p'); e.id = id; doc.body.appendChild(e);
  }
  w.initAbout({ name: '<b>x</b>' });
  assert.strictEqual(doc.getElementById('about-title').textContent, '<b>x</b>');
});

await ok('About and credits name the satellite source and flag non-commercial imagery', () => {
  const v = loadView({});
  const free = { hasSatellite: true, satelliteSource: 's2cloudless-2016', satelliteLicense: 'CC BY 4.0',
    satelliteLicenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    satelliteAttribution: 'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH' +
      ' (Contains modified Copernicus Sentinel data 2016 & 2017)',
    satelliteNonCommercial: false };
  const nc = Object.assign({}, free, { satelliteSource: 's2cloudless-2021',
    satelliteLicense: 'CC BY-NC-SA 4.0', satelliteNonCommercial: true,
    satelliteLicenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
    satelliteAttribution: 'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH' +
      ' (Contains modified Copernicus Sentinel data 2021)' });
  assert.strictEqual(v._szSatellite({}), null);
  assert.strictEqual(v._szAboutText({}).notice, '');
  assert.strictEqual(v._szAboutText(free).notice, '');
  assert.strictEqual(v._szAboutText(free).satLicense,
    'CC BY 4.0 \u2014 creativecommons.org/licenses/by/4.0/');
  assert.match(v._szAboutText(nc).notice, /^Restricted: .*CC BY-NC-SA 4\.0.*non-commercial/);
  assert.match(v._szAboutText(nc).satLicense, /^CC BY-NC-SA 4\.0, non-commercial use only/);
  // A ZIM from before the choice: the 2021 mosaic, non-commercial.
  const old = v._szSatellite({ hasSatellite: true });
  assert.ok(old.nonCommercial && old.license === 'CC BY-NC-SA 4.0');
  for (const [cfg, restricted] of [[nc, true], [free, false], [{ name: 'x' }, false]]) {
    const doc = fakeDocument();
    const w = loadView({ document: doc });
    for (const id of ['about-title', 'about-desc', 'about-meta', 'about-notice',
                      'attr-satellite-by', 'attr-satellite-license']) {
      const e = doc._el('p'); e.id = id; e.textContent = 'static'; doc.body.appendChild(e);
    }
    w.initAbout(cfg);
    assert.strictEqual(doc.getElementById('about-notice').style.display, restricted ? '' : 'none');
    assert.strictEqual(doc.getElementById('attr-satellite-by').textContent,
      cfg.hasSatellite ? cfg.satelliteAttribution : 'static');
  }
});

await ok('on-map satellite credit: short, linked, escaped, wired into the source', () => {
  const v = loadView({});
  const free = v._szSatelliteCreditHtml({ hasSatellite: true, satelliteYear: '2016',
    satelliteLicense: 'CC BY 4.0', satelliteLicenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    satelliteAttribution: 'EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (x)',
    satelliteNonCommercial: false });
  assert.strictEqual(free, '&copy; <a href="https://cloudless.eox.at" target="_blank" rel="noopener">EOxCloudless</a> 2016' +
    ' by <a href="https://eox.at" target="_blank" rel="noopener">EOX</a> &middot; ' +
    '<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>');
  const nc = v._szSatelliteCreditHtml({ hasSatellite: true, satelliteYear: '2021', satelliteLicense: 'CC BY-NC-SA 4.0',
    satelliteLicenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/', satelliteAttribution: 'a',
    satelliteNonCommercial: true });
  assert.match(nc, /EOxCloudless<\/a> 2021 .*CC BY-NC-SA 4\.0<\/a> \(non-commercial\)$/);
  assert.match(v._szSatelliteCreditHtml({ hasSatellite: true }), /EOxCloudless<\/a> 2021 .*CC BY-NC-SA 4\.0/);
  assert.strictEqual(v._szSatelliteCreditHtml({}), '');
  // Imagery that is not EOX's is not credited to EOX.
  assert.strictEqual(v._szSatelliteCreditHtml({ hasSatellite: true, satelliteYear: '2004',
    satelliteLicense: 'Public domain', satelliteAttribution: 'long', satelliteCredit: 'Blue Marble, NASA <b>' }),
    'Blue Marble, NASA &lt;b&gt;');
  assert.strictEqual(v._szSatelliteCreditHtml({ satelliteCredit: 'x' }), '');
  // map-config values are data: escaped, and only a CC 4.0 URL becomes a link.
  const bad = v._szSatelliteCreditHtml({ hasSatellite: true, satelliteYear: '<img src=x onerror=alert(1)>',
    satelliteLicense: '<b>L</b>', satelliteLicenseUrl: 'javascript:alert(1)', satelliteAttribution: 'a' });
  assert.ok(!bad.includes('<img') && !bad.includes('<b>') && !bad.includes('javascript:'));
  assert.match(bad, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const init = fs.readFileSync(`${REPO}/resources/viewer/src/index/120-map-init-and-style.js`, 'utf8');
  assert.match(init, /var satCredit = _szSatelliteCreditHtml\(config\);/);
  assert.match(init, /map\.addSource\('satellite', \{\s*type: 'raster',\s*tiles: \[[^\]]*\],\s*attribution: satCredit,/);
});

await ok('viewer version matches streetzim/__about__.py', () => {
  const about = fs.readFileSync(`${REPO}/streetzim/__about__.py`, 'utf8');
  const m = /__version__\s*=\s*"([^"]+)"/.exec(about);
  assert.ok(m);
  assert.strictEqual(loadView({}).SZ_VIEWER_VERSION, m[1]);
});

function runFatal(window) {
  const document = fakeDocument();
  new Function('window', 'document', 'location', 'navigator', FATAL_SRC)(
    window, document, { href: 'zim://x/C/index.html', reload() {} }, { userAgent: 'OldWebView' });
  return document;
}

await ok('a browser without Fetch gets the full-page explanation', () => {
  const window = { Promise, maplibregl: {} };
  const doc = runFatal(window);
  assert.deepStrictEqual(window.__szUnsupported, ['Fetch API']);
  const page = doc.getElementById('sz-fatal');
  assert.ok(page, 'page shown');
  assert.match(page.text(), /cannot show the map/);
  assert.match(page.text(), /missing: Fetch API/);
  assert.match(page.text(), /OldWebView/);
});

await ok('missing MapLibre is reported; a full browser sees nothing', () => {
  const w1 = { fetch() {}, Promise };
  runFatal(w1);
  assert.match(w1.__szUnsupported.join(), /MapLibre/);
  const w2 = { fetch() {}, Promise, maplibregl: {} };
  const doc = runFatal(w2);
  assert.strictEqual(w2.__szUnsupported, undefined);
  assert.strictEqual(doc.getElementById('sz-fatal'), null);
});

await ok('the main script stays out when the browser is unsupported', () => {
  assert.match(HTML, /if \(window\.__szUnsupported\) return;/);
  assert.match(HTML, /if \(!window\.__szUnsupported\) fetchConfig\(1\)/);
  // 025 runs before the main script does.
  assert.ok(HTML.indexOf('window.__szUnsupported = missing') < HTML.indexOf('maplibregl.addProtocol'));
});

// ---- Find chip rail: which chips this ZIM can serve (240-on-map-find-ui.js)

const CHIP_AVAIL_SRC = slice('// BEGIN chip-availability', '// END chip-availability');
const RESOLVE_SRC = slice('async function _findResolveChipDef', 'async function loadChipOnMap');
// env.manifest: what category-index/manifest.json serves (200), or
// env.fetch: a fetch stub. env.document: a fake DOM for the rail.
function loadChips(env = {}) {
  const fetch = env.fetch || ((u) => Promise.resolve({ ok: true, status: 200,
    json: () => Promise.resolve(env.manifest) }));
  const fn = new Function('baseUrl', 'fetch', 'document', '_showFindToast',
    CHIP_AVAIL_SRC + RESOLVE_SRC + '\nreturn { _findChipHas, _findChipsPlan, _findResolveChipDef,' +
    ' _findFetchCatManifest, _findChipsReconcile, _findChipsApply, _findChipsRecheck,' +
    ' _findChipUnavailable, cached: () => _findCatManifest };');
  const toasts = env.toasts || [];
  return fn('http://z/C/', fetch, env.document || railDocument([]).document,
    (t) => toasts.push(t));
}
// fetch stub answering the manifest URL from a script of responses:
// a number is an HTTP status (200 serves `manifest`), 'net' throws.
function scriptedFetch(script, manifest) {
  const calls = [];
  const fetch = (u) => {
    calls.push(u);
    const step = script.length > 1 ? script.shift() : script[0];
    if (step === 'net') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({ ok: step === 200, status: step,
                             json: () => Promise.resolve(manifest) });
  };
  return { fetch, calls };
}
// A rail of chip buttons, enough DOM for _findChipsApply.
function railDocument(ids) {
  const input = { id: 'search-input', focus() { doc.activeElement = input; } };
  const btns = ids.map((id) => {
    // kbd: focused from the keyboard (matches :focus-visible).
    const b = { hidden: false, dataset: { chip: id }, cls: new Set(), kbd: false,
                classList: { contains: (c) => b.cls.has(c) },
                matches: (q) => q === ':focus-visible' && b.kbd,
                focus(kbd = true) { doc.activeElement = b; b.kbd = kbd; },
                blur() { if (doc.activeElement === b) doc.activeElement = null; } };
    return b;
  });
  const rail = { hidden: false, querySelectorAll: () => btns };
  const doc = { activeElement: null,
                getElementById: (id) => (id === 'search-input' ? input : id === 'find-chips' ? rail : null) };
  return { document: doc, rail, btns, input };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const RAIL = ['food', 'bars', 'shops', 'health', 'museums', 'landmarks',
              'libraries', 'parks', 'fuel', 'hotels'];
const chipEntry = (count) => ({ label: 'x', count, bytes: 10 });
const shown = (plan) => RAIL.filter((id) => plan.show[id]);

await ok('chips: no chip data in the manifest hides the whole rail', () => {
  const { _findChipsPlan } = loadChips();
  // Built without --split-find-chips: a manifest with categories, no chips.
  for (const m of [{ total: 5, categories: { poi: 3 } }, { chips: {} }, {}]) {
    const plan = _findChipsPlan(m, RAIL);
    assert.strictEqual(plan.rail, false, JSON.stringify(m));
    assert.deepStrictEqual(shown(plan), []);
  }
});

await ok('chips: an unreadable manifest keeps every chip', () => {
  const { _findChipsPlan } = loadChips();
  for (const m of [null, { _szUnknown: true }]) {
    const plan = _findChipsPlan(m, RAIL);
    assert.strictEqual(plan.rail, true);
    assert.deepStrictEqual(shown(plan), RAIL);
  }
});

await ok('chips: count-0 chips are hidden (tilemaker Parks / Gas)', () => {
  const { _findChipsPlan } = loadChips();
  const chips = Object.fromEntries(RAIL.map((id) => [id, chipEntry(7)]));
  chips.parks = chipEntry(0);
  chips.fuel = chipEntry(0);
  const plan = _findChipsPlan({ chips }, RAIL);
  assert.strictEqual(plan.rail, true);
  assert.deepStrictEqual(shown(plan), RAIL.filter((id) => id !== 'parks' && id !== 'fuel'));
  // Every listed chip empty: nothing to show, rail hidden.
  const empty = Object.fromEntries(RAIL.map((id) => [id, chipEntry(0)]));
  assert.strictEqual(_findChipsPlan({ chips: empty }, RAIL).rail, false);
  // An entry without a count (older manifests) counts as present.
  assert.ok(_findChipsPlan({ chips: { bars: { label: 'Bars' } } }, RAIL).show.bars);
});

await ok('chips: Food & Drink stands for a pre-merge restaurants/cafes pair', () => {
  const { _findChipsPlan } = loadChips();
  const plan = _findChipsPlan({ chips: { restaurants: chipEntry(3), cafes: chipEntry(0) } }, RAIL);
  assert.deepStrictEqual(shown(plan), ['food']);
  assert.deepStrictEqual(shown(_findChipsPlan({ chips: { cafes: chipEntry(0) } }, RAIL)), []);
  // A chip set the rail does not know at all: better all than none.
  assert.deepStrictEqual(shown(_findChipsPlan({ chips: { zzz: chipEntry(4) } }, RAIL)), RAIL);
});

await ok('chips: a tap resolves to nothing when the ZIM cannot serve it', async () => {
  const noChips = loadChips({ manifest: { total: 1, categories: { poi: 1 } } });
  assert.strictEqual(await noChips._findResolveChipDef({ id: 'food', label: 'Food & Drink' }), null);
  const tm = loadChips({ manifest: { chips: { parks: chipEntry(0), bars: chipEntry(2),
                                  restaurants: chipEntry(1), cafes: chipEntry(0) } } });
  assert.strictEqual(await tm._findResolveChipDef({ id: 'parks', label: 'Parks' }), null);
  assert.deepStrictEqual((await tm._findResolveChipDef({ id: 'bars', label: 'Bars' })).sources, ['bars']);
  assert.deepStrictEqual((await tm._findResolveChipDef({ id: 'food', label: 'Food' })).sources,
    ['restaurants']);
  // Manifest unreadable (a 503 here): try the chip's own file.
  const unk = loadChips({ fetch: scriptedFetch([503]).fetch });
  assert.deepStrictEqual((await unk._findResolveChipDef({ id: 'bars', label: 'Bars' })).sources, ['bars']);
});

await ok('chips: hidden chips and rail are really hidden, and taps always say something', () => {
  // `display: inline-flex` on the chip outranks the UA [hidden] rule.
  assert.match(HTML, /#find-chips\[hidden\], #find-chips \.find-chip\[hidden\] \{ display: none; \}/);
  assert.match(HTML, /No category search in this map/);
  // Legacy-layout chip that loaded nothing, and a failed fetch, both toast.
  const legacy = slice("console.warn('[streetzim] chip fetch failed:'", 'var bounds = map.getBounds();');
  assert.match(legacy, /_showFindToast\(szT\('find\.could_not_load', 'Couldn\\u2019t load \{chip\}'/);
  assert.match(legacy, /if \(!Array\.isArray\(data\) \|\| !data\.length\) \{\s*_showFindToast\(opts\.requireInBounds\s*\? szT\('find\.none_in_area'/);
});

await ok('manifest: only 404 / 410 mean "no chip data"; the answer is cached', async () => {
  for (const status of [404, 410]) {
    const f = scriptedFetch([status]);
    const c = loadChips({ fetch: f.fetch });
    assert.deepStrictEqual(await c._findFetchCatManifest(), {}, String(status));
    assert.deepStrictEqual(c.cached(), {});
    await c._findFetchCatManifest();
    assert.strictEqual(f.calls.length, 1, 'cached, not fetched again');
    assert.strictEqual(c._findChipsPlan(await c._findFetchCatManifest(), RAIL).rail, false);
  }
  const f = scriptedFetch([200], { chips: { bars: chipEntry(2) } });
  const c = loadChips({ fetch: f.fetch });
  assert.deepStrictEqual(await c._findFetchCatManifest(), { chips: { bars: chipEntry(2) } });
  assert.strictEqual(f.calls[0], 'http://z/C/category-index/manifest.json');
});

await ok('manifest: 5xx and network errors are unknown, not cached, and retried', async () => {
  for (const first of [500, 503, 502, 'net']) {
    const f = scriptedFetch([first, 200], { chips: { bars: chipEntry(2) } });
    const c = loadChips({ fetch: f.fetch });
    const m1 = await c._findFetchCatManifest();
    assert.deepStrictEqual(m1, { _szUnknown: true }, String(first));
    assert.strictEqual(c.cached(), null);
    // The rail stays whole on an unknown answer.
    assert.deepStrictEqual(shown(c._findChipsPlan(m1, RAIL)), RAIL);
    const m2 = await c._findFetchCatManifest();
    assert.deepStrictEqual(m2, { chips: { bars: chipEntry(2) } });
    assert.strictEqual(f.calls.length, 2);
    await c._findFetchCatManifest();
    assert.strictEqual(f.calls.length, 2, 'the real manifest is cached');
  }
});

await ok('reconcile: runs again once a later fetch reads the real manifest', async () => {
  const d = railDocument(RAIL);
  const f = scriptedFetch([503, 200], { chips: { bars: chipEntry(3), parks: chipEntry(0) } });
  const c = loadChips({ fetch: f.fetch, document: d.document });
  await c._findChipsReconcile(d.rail);
  assert.ok(d.btns.every((b) => !b.hidden) && !d.rail.hidden, '503: full rail kept');
  await c._findFetchCatManifest();          // e.g. a chip tap, later
  await flush();
  assert.deepStrictEqual(d.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip), ['bars']);
  // No chips key at all, after an unknown first answer: rail goes.
  const d2 = railDocument(RAIL);
  const c2 = loadChips({ fetch: scriptedFetch(['net', 200], { total: 3 }).fetch, document: d2.document });
  await c2._findChipsReconcile(d2.rail);
  assert.strictEqual(d2.rail.hidden, false);
  await c2._findFetchCatManifest();
  assert.strictEqual(d2.rail.hidden, true);
});

await ok('reconcile: leaves an active or loading chip alone', () => {
  const d = railDocument(RAIL);
  const c = loadChips({ document: d.document });
  d.btns[7].dataset.szLoading = '1';       // parks, tap still resolving
  d.btns[8].cls.add('on');                 // fuel, active
  c._findChipsApply(d.rail, { chips: { bars: chipEntry(1), parks: chipEntry(0), fuel: chipEntry(0) } });
  assert.deepStrictEqual(d.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip),
    ['bars', 'parks', 'fuel']);
  // Even with no chip data the rail stays while a chip is busy.
  const d2 = railDocument(RAIL);
  const c2 = loadChips({ document: d2.document });
  d2.btns[0].dataset.szLoading = '1';
  c2._findChipsApply(d2.rail, {});
  assert.strictEqual(d2.rail.hidden, false);
  assert.deepStrictEqual(d2.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip), ['food']);
});

await ok('reconcile: focus moves off a chip before it is hidden', () => {
  const d = railDocument(RAIL);
  const c = loadChips({ document: d.document });
  d.btns[7].focus();                       // parks, count 0
  c._findChipsApply(d.rail, { chips: { bars: chipEntry(1), parks: chipEntry(0), hotels: chipEntry(2) } });
  assert.strictEqual(d.document.activeElement, d.btns[9], 'next visible chip (hotels)');
  const d2 = railDocument(RAIL);
  const c2 = loadChips({ document: d2.document });
  d2.btns[9].focus();                      // hotels; wraps to the first visible
  c2._findChipsApply(d2.rail, { chips: { bars: chipEntry(1), hotels: chipEntry(0) } });
  assert.strictEqual(d2.document.activeElement, d2.btns[1]);
  const d3 = railDocument(RAIL);
  const c3 = loadChips({ document: d3.document });
  d3.btns[2].focus();                      // whole rail goes: the search box
  c3._findChipsApply(d3.rail, { total: 1 });
  assert.strictEqual(d3.rail.hidden, true);
  assert.strictEqual(d3.document.activeElement, d3.input);
  // After a tap (no :focus-visible) focus is dropped, never sent to the
  // search box — that would pop the soft keyboard on Android.
  const d5 = railDocument(RAIL);
  const c5 = loadChips({ document: d5.document });
  d5.btns[7].focus(false);
  c5._findChipsApply(d5.rail, { chips: { bars: chipEntry(1), parks: chipEntry(0) } });
  assert.strictEqual(d5.document.activeElement, null);
  // Focus elsewhere is not touched.
  const d4 = railDocument(RAIL);
  const c4 = loadChips({ document: d4.document });
  d4.btns[1].focus();
  c4._findChipsApply(d4.rail, { chips: { bars: chipEntry(1) } });
  assert.strictEqual(d4.document.activeElement, d4.btns[1]);
});

await ok('reconcile: the rail goes whenever no chip is left visible', () => {
  const d = railDocument(['bars', 'parks']);
  const c = loadChips({ document: d.document });
  // An unrecognised chip set keeps all; one recognised chip at 0 hides all.
  c._findChipsApply(d.rail, { chips: { parks: chipEntry(0) } });
  assert.strictEqual(d.rail.hidden, true);
  assert.ok(d.btns.every((b) => b.hidden));
});

await ok('unresolved tap: chip hidden, rail hidden when it was the last, tap focus dropped', () => {
  const d = railDocument(['bars', 'parks', 'fuel']);
  const toasts = [];
  const c = loadChips({ document: d.document, toasts,
    manifest: { chips: { bars: chipEntry(1), parks: chipEntry(0), fuel: chipEntry(0) } } });
  return c._findFetchCatManifest().then(() => {
    d.btns[1].focus(false);                 // tapped Parks
    c._findChipUnavailable({ id: 'parks', label: 'Parks' });
    assert.deepStrictEqual(d.btns.map((b) => b.hidden), [false, true, false]);
    assert.strictEqual(d.rail.hidden, false);
    assert.strictEqual(d.document.activeElement, null, 'blurred, not the search box');
    assert.deepStrictEqual(toasts, ['No parks in this map']);
    // Bars and Gas go too (Gas by keyboard): the rail goes, focus to the input.
    d.btns[0].hidden = true;
    d.btns[2].focus(true);
    c._findChipUnavailable({ id: 'fuel', label: 'Gas' });
    assert.strictEqual(d.rail.hidden, true);
    assert.strictEqual(d.document.activeElement, d.input);
  });
});

await ok('unresolved tap on a ZIM with no chip data hides the rail', async () => {
  const d = railDocument(RAIL);
  const toasts = [];
  const c = loadChips({ document: d.document, toasts, manifest: { total: 3 } });
  await c._findFetchCatManifest();
  c._findChipUnavailable({ id: 'food', label: 'Food & Drink' });
  assert.strictEqual(d.rail.hidden, true);
  assert.deepStrictEqual(toasts, ['No category search in this map']);
});

// A fetch whose answers the test releases one at a time.
function deferredFetch(manifest) {
  const pending = [];
  const fetch = () => new Promise((res, rej) => pending.push({ res, rej }));
  const answer = (status) => {
    const p = pending.shift();
    if (status === 'net') p.rej(new TypeError('Failed to fetch'));
    else p.res({ ok: status === 200, status, json: () => Promise.resolve(manifest) });
    return flush();
  };
  return { fetch, pending, answer };
}

await ok('manifest: concurrent callers share one fetch', async () => {
  const f = deferredFetch({ chips: { bars: chipEntry(1) } });
  const d = railDocument(RAIL);
  const c = loadChips({ fetch: f.fetch, document: d.document });
  const r = c._findChipsReconcile(d.rail);
  const tap = c._findFetchCatManifest();
  assert.strictEqual(f.pending.length, 1, 'one request in flight');
  await f.answer(200);
  await r;
  assert.deepStrictEqual(await tap, { chips: { bars: chipEntry(1) } });
  assert.deepStrictEqual(d.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip), ['bars']);
});

await ok('reconcile answers first (503), the tap\'s later fetch second (200)', async () => {
  const f = deferredFetch({ chips: { bars: chipEntry(1), parks: chipEntry(0) } });
  const d = railDocument(RAIL);
  const c = loadChips({ fetch: f.fetch, document: d.document });
  const r = c._findChipsReconcile(d.rail);
  await f.answer(503);
  await r;
  assert.ok(d.btns.every((b) => !b.hidden), 'full rail after the 503');
  d.btns[7].dataset.szLoading = '1';       // Parks tapped: its fetch goes out
  const tap = c._findFetchCatManifest();
  assert.strictEqual(f.pending.length, 1);
  await f.answer(200);
  await tap;
  // Reconciled — except the busy Parks chip, which the tap's done() rechecks.
  assert.deepStrictEqual(d.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip), ['bars', 'parks']);
  delete d.btns[7].dataset.szLoading;
  c._findChipsRecheck();
  assert.deepStrictEqual(d.btns.filter((b) => !b.hidden).map((b) => b.dataset.chip), ['bars']);
});

// initFindChips' act(): data-sz-loading while the tap runs, cleared after.
const INIT_CHIPS_SRC = slice('function initFindChips(map)', 'function _findChipPaintActive');
function runInitChips(loadChipOnMap) {
  const btns = [];
  const el = (tag) => {
    const e = { tag, children: [], dataset: {}, on: {}, setAttribute() {},
      appendChild(c) { e.children.push(c); if (tag === 'div') btns.push(c); return c; },
      addEventListener(t, f) { e.on[t] = f; } };
    return e;
  };
  const rail = el('div');
  const document = { createElement: el,
    getElementById: (id) => (id === 'find-chips' ? rail : null) };
  const calls = { recheck: 0, toasts: [] };
  new Function('document', 'EXPLORE_CHIPS', 'loadChipOnMap', '_findChipsReconcile',
    '_findChipsRecheck', '_findChipPaintActive', '_showFindToast', 'console',
    'var _szChipSynth = 0; function _chipRestorePlaceholder() {} function _findChipRepaint() {}\n' + INIT_CHIPS_SRC +
    '\ninitFindChips({});')(document, [{ id: 'bars', label: 'Bars', emoji: 'b' }],
    loadChipOnMap, () => {}, () => { calls.recheck++; }, () => {},
    (t) => calls.toasts.push(t), { warn() {} });
  return { btn: btns[0], calls };
}

await ok('act(): a chip is marked loading while its tap runs', async () => {
  let release;
  const run = runInitChips(() => new Promise((r) => { release = r; }));
  run.btn.on.click();
  assert.strictEqual(run.btn.dataset.szLoading, '1');
  release();
  await flush();
  assert.strictEqual(run.btn.dataset.szLoading, undefined);
  assert.strictEqual(run.calls.recheck, 1, 'plan re-applied after the tap');
  // A failed load clears it too, and says so.
  let fail;
  const run2 = runInitChips(() => new Promise((_r, j) => { fail = j; }));
  run2.btn.on.click();
  assert.strictEqual(run2.btn.dataset.szLoading, '1');
  fail(new Error('boom'));
  await flush();
  assert.strictEqual(run2.btn.dataset.szLoading, undefined);
  assert.strictEqual(run2.calls.recheck, 1);
  assert.match(run2.calls.toasts[0], /Couldn.t load bars/);
});

// _findFetchChipData's sub_chunks fan-out (legacy name-hash buckets).
const CHIP_DATA_SRC = slice('var _FIND_CHIP_CACHE_MAX', '// Helper for the "no results" toast');
function loadChipData(manifest, bucketStatus) {
  const calls = [];
  const fetch = (u) => {
    calls.push(u);
    const st = bucketStatus(u);
    if (st === 'net') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve({ ok: st === 200, status: st, json: () => Promise.resolve([{ n: u }]) });
  };
  const fn = new Function('baseUrl', 'fetch', 'navigator', '_findFetchCatManifest', '_findChipCache',
    CHIP_DATA_SRC + '\nreturn _findFetchChipData;');
  return { get: fn('http://z/C/', fetch, {}, () => Promise.resolve(manifest), new Map()), calls };
}

await ok('chip buckets: all failing rejects ("Couldn\'t load"), some failing still shows the rest', async () => {
  const m = { chips: { shops: { count: 4, sub_chunks: ['0', '1', '2'] } } };
  const all = loadChipData(m, (u) => (/-1\.json$/.test(u) ? 'net' : 503));
  await assert.rejects(all.get('shops'), /all 3 buckets failed/);
  assert.strictEqual(all.calls.length, 3);
  const some = loadChipData(m, (u) => (/-1\.json$/.test(u) ? 500 : 200));
  const recs = await some.get('shops');
  assert.deepStrictEqual(recs.map((r) => r.n.replace('http://z/C/category-index/', '')),
    ['chip-shops-0.json', 'chip-shops-2.json']);
  // ... but is not kept: the next tap asks again. A whole one is kept.
  await some.get('shops');
  assert.strictEqual(some.calls.length, 6);
  const whole = loadChipData(m, () => 200);
  await whole.get('shops');
  await whole.get('shops');
  assert.strictEqual(whole.calls.length, 3);
  // An empty bucket that loaded fine is not a failure.
  const empty = loadChipData({ chips: { shops: { count: 0, sub_chunks: ['0'] } } }, () => 200);
  assert.strictEqual((await empty.get('shops')).length, 1);
});

await ok('toast: announced politely, wraps as a box', () => {
  const t = slice('function _showFindToast', '// Generation counter');
  assert.match(t, /setAttribute\('role', 'status'\)/);
  assert.match(t, /setAttribute\('aria-live', 'polite'\)/);
  assert.match(t, /border-radius:18px/);
});

// ---- Files that live beside the /drive/ PWA, never in a ZIM (020, 100)

const STAMP_SRC = slice('var SZ_ON_DRIVE_PWA', '</script>');
const BRIDGE_SRC = slice('(function loadWikiTitleBridge()', '// Resolve the in-ZIM article path');
function runPageLoad(pathname, protocol = 'http:') {
  const fetched = [];
  const fetch = (u) => { fetched.push(u); return new Promise(() => {}); };
  const stamp = { style: {}, textContent: '…', addEventListener() {} };
  const document = { getElementById: (id) => (id === 'viewer-build-stamp' ? stamp : null),
                     body: { classList: { add() {} } } };
  const window = { location: { pathname, protocol, search: '' } };
  new Function('window', 'document', 'fetch', 'baseUrl',
    STAMP_SRC + '\n' + BRIDGE_SRC)(window, document, fetch, 'http://h' + pathname.replace(/[^/]*$/, ''));
  return { fetched, stamp };
}

await ok('kiwix-serve: no build-info.js or wiki-qid-titles.json requests', () => {
  for (const path of ['/content/monaco/index.html', '/viewer#monaco/index.html',
                      '/C/index.html', '/drive/index.html']) {
    const { fetched, stamp } = runPageLoad(path);
    assert.deepStrictEqual(fetched, [], path);
    assert.strictEqual(stamp.style.display, 'none', path);
  }
});

await ok('the /drive/ PWA still loads its stamp and Q-ID bridge', () => {
  for (const path of ['/drive/viewer/', '/drive/viewer/index.html']) {
    const { fetched, stamp } = runPageLoad(path, 'https:');
    assert.strictEqual(fetched.length, 2, path);
    assert.match(fetched[0], /^\/drive\/build-info\.js\?t=/);
    assert.strictEqual(fetched[1], 'http://h/drive/viewer/../wiki-qid-titles.json');
    assert.notStrictEqual(stamp.style.display, 'none');
  }
});

// ---- Search result distance (300-search.js) ------------------------------
const PROX_SRC = slice('// BEGIN proximity-label', '// END proximity-label');
const proxLabel = new Function(PROX_SRC + '\nreturn _szProximityLabel;')();

await ok('search distance: lower-case unit symbols, in the scale bar\'s units', () => {
  const cases = [
    [0.2, undefined, 'nearby'], [1.2, 'imperial', '1 mi'], [12, 'imperial', '10 mi'],
    [123, 'imperial', '120 mi'], [1234, 'imperial', '1200 mi'],
    [0.2, 'metric', 'nearby'], [1.2, 'metric', '2 km'], [12, 'metric', '20 km'],
    [123, 'metric', '200 km'], [1234, 'metric', '2000 km'],
  ];
  for (const [miles, unit, want] of cases) assert.strictEqual(proxLabel(miles, unit), want, `${miles} ${unit}`);
  assert.strictEqual(proxLabel(NaN, 'metric'), '');
  for (const [miles, unit] of cases) assert.match(proxLabel(miles, unit), /^(nearby|\d+ (mi|km))$/);
});

await ok('search results: the subline is printed as written ("1 mi", not "1 Mi")', () => {
  // The whole line used to be text-transform: capitalize ("1 Mi", "Nearby").
  const css = slice('.search-result-type {', '.search-no-results');
  assert.doesNotMatch(css, /text-transform/);
  assert.match(HTML, /proximityLabel = _szProximityLabel\(dist \* 69, map\._streetzimUnit\);/);
});

// ---- Polar maps (122-polar.js) ------------------------------------------
const POLAR_SRC = slice('// BEGIN polar', '// END polar');
function loadPolar() {
  return new Function('document', POLAR_SRC + `
    return { szUsePolar, szToMap, szToTrue, szMapScale, szCoordText, _szPolarFix, _szPolarGraticule,
             _szAddGraticule, SzPolarScale, _SZ_POLAR, on: () => _szPolar };`)({
    createElement: () => ({ style: {}, className: '', textContent: '' }),
  });
}
// (lon, lat) -> map position, from streetzim/polar.py (itself held to PROJ).
const POLAR_PTS = [
  [[166.6687, -77.8484], [2.744684984, -11.504475533]],
  [[0, -60], [0, 28.665451514]],
  [[90, -71], [18.709752387, 0]],
  [[-63.5, -64.8], [-22.359530827, 11.078369656]],
  [[-120, -85.5], [-3.805622713, -2.196638979]],
];
function fakeGeo(fix) {
  return {
    getCurrentPosition(ok) { ok(fix); },
    watchPosition(ok) { ok(fix); return 7; },
  };
}

await ok('polar: the same positions as the build, there and back', () => {
  const P = loadPolar();
  P.szUsePolar({ projection: 'antarctic-polar' }, null);
  for (const [real, map] of POLAR_PTS) {
    const m = P.szToMap(real[0], real[1]);
    assert.ok(Math.abs(m[0] - map[0]) < 1e-8 && Math.abs(m[1] - map[1]) < 1e-8, JSON.stringify([real, m]));
    const t = P.szToTrue(map[0], map[1]);
    assert.ok(Math.abs(t[0] - real[0]) < 1e-6 && Math.abs(t[1] - real[1]) < 1e-7, JSON.stringify([map, t]));
  }
  assert.deepStrictEqual(P.szToTrue(0, 0), [0, -90]);
  assert.strictEqual(P.szCoordText(-11.504475533, 2.744684984, 4), '-77.8484, 166.6687');
});

await ok('polar: every other map is left alone', () => {
  const P = loadPolar();
  const geo = fakeGeo({ coords: { latitude: 50.45, longitude: 30.52 }, timestamp: 1 });
  const get = geo.getCurrentPosition;
  for (const config of [null, {}, { projection: 'mercator' }]) {
    P.szUsePolar(config, geo);
    assert.strictEqual(P.on(), false);
    assert.deepStrictEqual(P.szToMap(30.52, 50.45), [30.52, 50.45]);
    assert.deepStrictEqual(P.szToTrue(30.52, 50.45), [30.52, 50.45]);
    assert.strictEqual(P.szMapScale(50, 30, 51, 31), 1);
    assert.strictEqual(P.szCoordText(50.45, 30.52, 2), '50.45, 30.52');
    assert.strictEqual(geo.getCurrentPosition, get);
    const style = { sources: {}, layers: [] };
    P._szAddGraticule(style);
    assert.deepStrictEqual(style, { sources: {}, layers: [] });
  }
});

await ok('polar: a GPS fix becomes a map position, its heading turned with it', () => {
  const P = loadPolar();
  const real = { coords: { latitude: -77.8484, longitude: 166.6687, accuracy: 20, heading: 10, speed: 3,
                           altitude: 30, altitudeAccuracy: 5 }, timestamp: 42 };
  const geo = fakeGeo(real);
  P.szUsePolar({ projection: 'antarctic-polar' }, geo);
  const seen = [];
  geo.getCurrentPosition((p) => seen.push(p), () => seen.push('err'));
  assert.strictEqual(geo.watchPosition((p) => seen.push(p), () => seen.push('err')), 7);
  assert.strictEqual(seen.length, 2);
  for (const p of seen) {
    assert.ok(Math.abs(p.coords.longitude - 2.744684984) < 1e-8);
    assert.ok(Math.abs(p.coords.latitude - -11.504475533) < 1e-8);
    assert.ok(Math.abs(p.coords.heading - 176.6687) < 1e-9);     // 10 + the longitude
    assert.strictEqual(p.coords.speed, 3);
    assert.strictEqual(p.timestamp, 42);
    // 20 real metres, in the map's metres there
    assert.ok(Math.abs(p.coords.accuracy * P.szMapScale(-11.5045, 2.7447, -11.5045, 2.7447) - 20) < 1e-3);
  }
  // wrapped once, however often the config is applied
  const wrapped = geo.getCurrentPosition;
  P.szUsePolar({ projection: 'antarctic-polar' }, geo);
  assert.strictEqual(geo.getCurrentPosition, wrapped);
  // a heading the device does not have stays that way
  assert.strictEqual(P._szPolarFix({ coords: { latitude: -80, longitude: -100, heading: null } }).coords.heading, null);
  assert.ok(Math.abs(P._szPolarFix({ coords: { latitude: -80, longitude: -100, heading: 30 } }).coords.heading - 290) < 1e-9);
});

await ok('polar: a position that is not on the map is an error, not a wrong place', () => {
  const P = loadPolar();
  for (const fix of [{ coords: { latitude: 50.45, longitude: 30.52 } }, { coords: { latitude: NaN, longitude: 0 } }, {}]) {
    const geo = fakeGeo(fix);
    P.szUsePolar({ projection: 'antarctic-polar' }, geo);
    const seen = [];
    geo.getCurrentPosition((p) => seen.push(p), (e) => seen.push(e.code));
    geo.watchPosition((p) => seen.push(p), (e) => seen.push(e.code));
    assert.deepStrictEqual(seen, [2, 2]);
    geo.getCurrentPosition((p) => seen.push(p));       // no error callback: nothing, and no throw
    assert.deepStrictEqual(seen, [2, 2]);
  }
});

await ok('polar: distances measured on the map become real ones', () => {
  const P = loadPolar();
  P.szUsePolar({ projection: 'antarctic-polar' }, null);
  // true to scale at 71 S; map distances are too long nearer the pole and
  // along the 0 E axis at the edge, too short along the 90 E axis there.
  const at = (lon, lat) => { const m = P.szToMap(lon, lat); return P.szMapScale(m[1], m[0], m[1], m[0]); };
  assert.ok(Math.abs(at(90, -71) - 1) < 1e-9);
  assert.ok(Math.abs(at(0, -90) - 1.02799) < 1e-4);
  assert.ok(Math.abs(at(90, -60) - 0.95919) < 1e-4);
  assert.ok(Math.abs(at(0, -60) - 1.09317) < 1e-4);
  // against the real thing: one degree of latitude near McMurdo is 111.6 km
  const a = P.szToMap(166.6687, -77.5), b = P.szToMap(166.6687, -78.5), R = 6371000, rad = Math.PI / 180;
  const h = Math.sin((b[1] - a[1]) * rad / 2) ** 2
    + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin((b[0] - a[0]) * rad / 2) ** 2;
  const metres = 2 * R * Math.asin(Math.sqrt(h)) * P.szMapScale(a[1], a[0], b[1], b[0]);
  assert.ok(Math.abs(metres - 111620) < 400, String(metres));
});

await ok('polar: meridians and parallels, named, and a scale bar in real units', () => {
  const P = loadPolar();
  P.szUsePolar({ projection: 'antarctic-polar' }, null);
  const g = P._szPolarGraticule();
  const lines = g.features.filter((f) => f.geometry.type === 'LineString');
  const labels = g.features.filter((f) => f.geometry.type === 'Point').map((f) => f.properties.label);
  assert.strictEqual(lines.length, 24 + 6);
  for (const want of ['0°', '180°', '90°E', '90°W', '30°E', '150°W', '85°S', '65°S']) assert.ok(labels.includes(want), want);
  assert.ok(!labels.includes('60°S') && !labels.includes('180°W') && !labels.includes('180°E'));
  // the four quarter meridians meet at the pole
  assert.strictEqual(lines.filter((f) => f.geometry.coordinates[0][0] === 0 && f.geometry.coordinates[0][1] === 0).length, 4);
  for (const f of g.features) {
    for (const c of f.geometry.type === 'Point' ? [f.geometry.coordinates] : f.geometry.coordinates) {
      assert.ok(Math.abs(c[0]) < 31 && Math.abs(c[1]) < 31);
    }
  }
  const style = { sources: {}, layers: [] };
  P._szAddGraticule(style);
  assert.deepStrictEqual(style.layers.map((l) => l.id), ['polar-graticule', 'polar-graticule-label']);

  // 100 px across the pole at a zoom where they are 1000 map metres
  const handlers = {};
  const ll = (lng) => ({ lng, lat: 0, distanceTo: (o) => Math.abs(o.lng - lng) * 111194.9266 });
  let across = 1000;
  const map = { on: (e, f) => { handlers[e] = f; }, off() {}, getContainer: () => ({ clientHeight: 600 }),
                unproject: ([x]) => ll((x - 50) * across / 100 / 111194.9266) };
  const bar = new P.SzPolarScale('metric');
  const el = bar.onAdd(map);
  assert.strictEqual(el.textContent, '1 km');           // 1028 real metres across: a 1 km bar
  assert.ok(Math.abs(parseFloat(el.style.width) - 100 / 1.02799) < 0.05, el.style.width);
  bar.setUnit('imperial');
  assert.strictEqual(el.textContent, '2000 ft');
  bar.setUnit('metric');
  across = 250;                                              // zoomed in: 257 real metres across
  handlers.move();
  assert.strictEqual(el.textContent, '200\u00a0m');
  assert.ok(Math.abs(parseFloat(el.style.width) - 100 * 200 / 256.9975) < 0.05, el.style.width);
});

await ok('polar: the Find page has the same core, and its GPS origin and distances go through it', () => {
  const PLACES = fs.readFileSync(`${REPO}/resources/viewer/places.html`, 'utf8');
  const core = (src) => {
    const a = src.indexOf('// BEGIN shared-polar'), b = src.indexOf('// END shared-polar', a);
    assert.ok(a >= 0 && b > a);
    return src.slice(a, b);
  };
  assert.strictEqual(core(PLACES), core(HTML));
  const hav = PLACES.slice(PLACES.indexOf('function haversine('), PLACES.indexOf('\n}\n', PLACES.indexOf('function haversine(')) + 3);
  const F = new Function(core(PLACES) + hav + `
    return { haversine, text: szCoordText, polar(on) { _szPolar = on; } };`)();
  const flat = F.haversine(-11.6, 2.7, -11.4, 2.7);
  F.polar(true);
  assert.ok(Math.abs(F.haversine(-11.6, 2.7, -11.4, 2.7) / flat - 1.03732) < 1e-3);
  assert.strictEqual(F.text(-11.504475533, 2.744684984, 3), '-77.848, 166.669');
  assert.match(PLACES, /_szPolar = !!cfg && cfg\.projection === 'antarctic-polar';/);
  assert.match(PLACES, /if \(_szPolar\) at = at\[1\] <= _SZ_POLAR\.NORTH_LIMIT \? szToMap\(at\[0\], at\[1\]\) : null;\s*if \(!at\) \{ failed\(/);
  assert.match(PLACES, /state\.origin = \{ lat: at\[1\], lon: at\[0\] \};/);
  assert.match(PLACES, /coords: szLtr\(szCoordText\(lat, lon, 3\)\)/);
});

await ok('polar: the viewer asks the polar part wherever the real world shows', () => {
  assert.match(HTML, /szUsePolar\(config, navigator\.geolocation\)/);
  assert.match(HTML, /_szPolar \? new SzPolarScale\(scaleUnit\)/);
  assert.match(HTML, /"data": _szPolar \? \{ type: 'FeatureCollection', features: \[\] \} : _szLowzoomLakes\(\)/);
  assert.match(HTML, /_szAddGraticule\(style\);\s*_szAddClipMask\(style, config\);/);
  assert.match(HTML, /szLtr\(szCoordText\(r\.a, r\.o, 5\)\)/);
  assert.match(HTML, /return szLtr\(szCoordText\(lat, lon, 4\)\);/);
  assert.match(HTML, /Math\.sqrt\(a\)\)\) \* szMapScale\(lat1, lon1, lat2, lon2\);/);
});

// ---- Recent places (300-search.js) ---------------------------------------
const RECENT_SRC = slice('// BEGIN recent-places', '// END recent-places');
const recent = new Function('_szViewKey', 'SZ_VIEW_PREFIX',
  RECENT_SRC + '\nreturn { _szRecentKey, _szRecentRead, _szRecentAdd, _szRecentClear, _szRecentSlim, SZ_RECENT_MAX };')(
  v0._szViewKey, 'streetzim.view.');
const HOTEL = { n: 'Hôtel de Paris', nn: 'Hôtel de Paris', t: 'poi', s: 'hotel', cat: 'hotel', l: 'Monaco',
  a: 43.7392, o: 7.4272, ws: 'https://example.org', p: '+377 00 00 00', ln: { de: 'Hotel de Paris' } };

await ok('recent places: kept per map, beside its saved view', () => {
  const k = recent._szRecentKey(CONFIG);
  assert.strictEqual(k, 'streetzim.recent.' + v0._szViewKey(CONFIG).slice('streetzim.view.'.length));
  assert.notStrictEqual(k, recent._szRecentKey({ ...CONFIG, name: 'Nice' }));
  assert.notStrictEqual(k, v0._szViewKey(CONFIG));
});

await ok('recent places: newest first, a place once, at most SZ_RECENT_MAX', () => {
  const st = memStorage(), k = recent._szRecentKey(CONFIG);
  assert.deepStrictEqual(recent._szRecentRead(st, k), []);
  assert.strictEqual(recent._szRecentAdd(st, k, HOTEL), true);
  assert.strictEqual(recent._szRecentAdd(st, k, { n: 'Café A', t: 'poi', a: 43.74, o: 7.42 }), true);
  assert.deepStrictEqual(recent._szRecentRead(st, k).map((r) => r.n), ['Café A', 'Hôtel de Paris']);
  // picked again: moved to the top, not listed twice, and with every field
  recent._szRecentAdd(st, k, { ...HOTEL });
  const got = recent._szRecentRead(st, k);
  assert.deepStrictEqual(got.map((r) => r.n), ['Hôtel de Paris', 'Café A']);
  assert.deepStrictEqual(got[0], HOTEL);
  // the same name somewhere else is another place
  recent._szRecentAdd(st, k, { ...HOTEL, a: 43.8 });
  assert.strictEqual(recent._szRecentRead(st, k).length, 3);
  for (let i = 0; i < 30; i++) recent._szRecentAdd(st, k, { n: 'P' + i, t: 'poi', a: 43.7, o: 7.4 + i / 1000 });
  const all = recent._szRecentRead(st, k);
  assert.strictEqual(all.length, recent.SZ_RECENT_MAX);
  assert.strictEqual(all[0].n, 'P29');
  assert.strictEqual(JSON.parse(st.m.get(k)).length, recent.SZ_RECENT_MAX);
  // another map's list is its own
  assert.deepStrictEqual(recent._szRecentRead(st, recent._szRecentKey({ ...CONFIG, name: 'Nice' })), []);
  recent._szRecentClear(st, k);
  assert.deepStrictEqual(recent._szRecentRead(st, k), []);
});

await ok('recent places: only a named point is kept, and a large record is cut down', () => {
  const st = memStorage(), k = recent._szRecentKey(CONFIG);
  for (const bad of [null, 'x', {}, { n: 'x' }, { n: '', a: 1, o: 1 }, { n: 'x', a: 91, o: 1 },
    { n: 'x', a: 1, o: 181 }, { n: 'x', a: NaN, o: 1 }, { n: 'x'.repeat(301), a: 1, o: 1 }]) {
    assert.strictEqual(recent._szRecentAdd(st, k, bad), false, JSON.stringify(bad));
  }
  assert.strictEqual(st.m.size, 0);
  // coordinates written as text are read as numbers
  assert.deepStrictEqual(recent._szRecentSlim({ n: 'x', a: '43.5', o: '7.5' }), { n: 'x', a: 43.5, o: 7.5 });
  // a corner keeps its two streets; a function or a huge field is dropped
  const corner = { n: 'A & B', t: 'street', a: 43.7, o: 7.4, corner: [{ n: 'A', a: 43.7, o: 7.4 }, { n: 'B', a: 43.7, o: 7.4 }] };
  assert.deepStrictEqual(recent._szRecentSlim(corner), corner);
  const fat = recent._szRecentSlim({ ...HOTEL, big: 'y'.repeat(5000), geom: new Array(2000).fill(1), f() {} });
  assert.deepStrictEqual(fat, HOTEL);
  const many = { ...HOTEL };
  for (let i = 0; i < 20; i++) many['x' + i] = 'z'.repeat(290);
  assert.deepStrictEqual(recent._szRecentSlim(many),
    { n: HOTEL.n, t: 'poi', a: HOTEL.a, o: HOTEL.o, nn: HOTEL.nn, s: 'hotel', cat: 'hotel', l: 'Monaco' });
});

await ok('recent places: no storage, a full one or garbage in it is no list, not an error', () => {
  const k = recent._szRecentKey(CONFIG);
  assert.strictEqual(recent._szRecentAdd(null, k, HOTEL), false);
  assert.deepStrictEqual(recent._szRecentRead(null, k), []);
  recent._szRecentClear(null, k);
  assert.strictEqual(recent._szRecentAdd(memStorage(), null, HOTEL), false);
  assert.strictEqual(recent._szRecentAdd(memStorage({ throwOnSet: true }), k, HOTEL), false);
  for (const junk of ['{', '"x"', '{"a":1}', '[1,null,"x",{"n":"x"}]']) {
    const st = memStorage();
    st.m.set(k, junk);
    assert.deepStrictEqual(recent._szRecentRead(st, k), [], junk);
  }
  const st = memStorage();
  st.m.set(k, JSON.stringify([{ n: 'ok', a: 1, o: 2 }, { n: 'bad', a: 'x', o: 2 }]));
  assert.deepStrictEqual(recent._szRecentRead(st, k).map((r) => r.n), ['ok']);
});

await ok('recent places: recorded where a place is picked, listed under the empty box', () => {
  // a search result, a Find result's sheet, the Find page's "Map"
  assert.match(HTML, /if \(item\) _szRecentAdd\(_szStorage\(\), _szRecentStoreKey, item\);\n    if \(item && item\.corner\)/);
  assert.match(HTML, /function _showPlaceDetail\(map, r, idx\) \{\n[^\n]*\n  _szRecentAdd\(_szStorage\(\), _szRecentStoreKey, r\);/);
  assert.match(HTML, /if \(label\) _szRecentAdd\(_szStorage\(\), _szRecentStoreKey, \{ n: label, t: 'poi', a: pinLat, o: pinLon \}\);/);
  assert.match(HTML, /_szRecentStoreKey = _szRecentKey\(config\);/);
  // shown for an empty box only, and never over an open list
  const show = slice('  function showRecents() {', '  function dropRecents() {');
  assert.match(show, /if \(input\.value\.trim\(\)\) return;/);
  assert.match(show, /if \(resultsEl\.style\.display === 'block'\) return;/);
  assert.match(show, /resultsEl\.setAttribute\('data-sz-recent', '1'\);/);
  // a search's results are not marked as the recent list
  assert.match(slice('  function renderResults(matches, failed) {', '  var searchSeq = 0;'), /resultsEl\.removeAttribute\('data-sz-recent'\);/);
});

// ---- the in-ZIM Wikipedia button (100-wiki-bridge-and-viewport.js) ----
// A record's `w` gets a button only when its article was bundled, which
// wiki-geo-index.json lists; before, any `w` did, and most opened a
// missing page in a non-English country's map.
function wikiPath(index, qidTitles) {
  return new Function('WIKI_GEO_INDEX', 'WIKI_GEO_QID', 'WIKI_QID_TITLES',
    slice('// BEGIN wiki-article-path', '// END wiki-article-path') +
    '\nreturn { _wikiArticlePath, _wikiTagTitle };')(
    index, index && Object.fromEntries(Object.entries(index).map(([t, g]) => [g[3], t])),
    qidTitles || null);
}

await ok('a Wikipedia button only for a bundled article', () => {
  const index = { 'Utrecht': [52.09, 5.12, 'admin', 'Q803', ''],
                  'Aalten_(dorp)': [51.92, 6.58, 'place', 'Q2', ''] };
  const W = wikiPath(index, { Q9: 'Not Bundled' });
  assert.strictEqual(W._wikiArticlePath('Q803', 'en:Utrecht'), 'Utrecht');
  assert.strictEqual(W._wikiArticlePath(null, 'EN:Utrecht'), 'Utrecht');
  assert.strictEqual(W._wikiArticlePath(null, 'nl:Aalten (dorp)'), 'Aalten_(dorp)');
  // A Dutch title English Wikipedia does not have: no page, no button.
  assert.strictEqual(W._wikiArticlePath('Q7', 'nl:Utrecht (stad)'), null);
  assert.strictEqual(W._wikiArticlePath('Q803', null), 'Utrecht');     // by Q-ID
  assert.strictEqual(W._wikiArticlePath('Q9', null), null);            // bridge, not bundled
  assert.strictEqual(W._wikiArticlePath(null, 'constructor'), null);
  // No index (not loaded yet, or a ZIM without articles): no button.
  assert.strictEqual(wikiPath(null)._wikiArticlePath('Q803', 'en:Utrecht'), null);
});

await ok('the tag-to-title rule is the build\'s (cloud/wiki_articles._strip_lang)', () => {
  const W = wikiPath({});
  const tags = ['en:Golden Gate Bridge', 'NL:Utrecht (stad)', 'Foo: a bar', 'Mission: Impossible',
                'nds-nl:Foo', 'a:b', 'Ål:Bø', '12:x', 'Q1:x', 'Expo Park/USC station'];
  const py = process.env.PYTHON || (fs.existsSync(`${REPO}/venv-linux/bin/python3`)
    ? `${REPO}/venv-linux/bin/python3` : 'python3');
  let want;
  try {
    want = JSON.parse(execFileSync(py, ['-c',
      'import json,sys; from cloud.wiki_articles import _underscore; ' +
      'print(json.dumps([_underscore(t) for t in json.loads(sys.argv[1])]))',
      JSON.stringify(tags)], { cwd: REPO, encoding: 'utf8' }));
  } catch (e) {
    console.log('      (no python with the repo importable; checking the known answers)');
    want = ['Golden_Gate_Bridge', 'Utrecht_(stad)', '_a_bar', 'Mission:_Impossible',
            'nds-nl:Foo', 'a:b', 'Bø', '12:x', 'Q1:x', 'Expo_Park/USC_station'];
  }
  assert.deepStrictEqual(tags.map(W._wikiTagTitle), want);
});

await ok('the compass shows only while the map is rotated or tilted', () => {
  const V = loadView();
  const btn = { style: { display: '' } };
  const on = {};
  const cam = { bearing: 0, pitch: 0 };
  const map = {
    getContainer: () => ({ querySelector: (q) => (q === '.maplibregl-ctrl-compass' ? btn : null) }),
    getBearing: () => cam.bearing, getPitch: () => cam.pitch,
    on: (t, f) => { (on[t] = on[t] || []).push(f); },
  };
  V.initCompassVisibility(map);
  const fire = (t) => (on[t] || []).forEach((f) => f());
  assert.strictEqual(btn.style.display, 'none', 'north-up and flat: hidden');
  cam.bearing = 30; fire('rotate');
  assert.strictEqual(btn.style.display, '', 'rotating: shown at once');
  // Crossing north mid-gesture keeps it (no jump), until the map stops.
  cam.bearing = 0.2; fire('rotate');
  assert.strictEqual(btn.style.display, '', 'level mid-gesture: still shown');
  cam.bearing = -10; fire('rotate');
  cam.bearing = 359.8; fire('rotate'); fire('moveend');
  assert.strictEqual(btn.style.display, 'none', 'stopped at north (359.8 deg): hidden');
  cam.pitch = 45; fire('pitch');
  assert.strictEqual(btn.style.display, '', 'tilted: shown');
  fire('moveend');
  assert.strictEqual(btn.style.display, '', 'stopped tilted: stays');
  cam.pitch = 0; fire('pitch'); fire('moveend');
  assert.strictEqual(btn.style.display, 'none');
  // A saved rotated view at load shows it.
  const btn2 = { style: { display: '' } };
  V.initCompassVisibility({ getContainer: () => ({ querySelector: () => btn2 }),
    getBearing: () => 90, getPitch: () => 0, on() {} });
  assert.strictEqual(btn2.style.display, '');
  // A control set without a compass: nothing to do, no error.
  V.initCompassVisibility({ getContainer: () => ({ querySelector: () => null }) });
});

// ---- The online-preview banner (010-styles.html, 020-body-markup.html) ---
// On a phone it wrapped over the map-name box, the scale bar, About and the
// locate button, its Download under "Change map". The overlays now stand on
// it; ops/tmp/overlap-check.mjs (PREVIEW_SITE) measures the result.

const BANNER_SRC = (() => {
  const part = slice('<div id="preview-banner" hidden>', '<div id="controls">');
  return part.slice(part.indexOf('<script>') + '<script>'.length, part.lastIndexOf('</script>'));
})();
function runBanner({ pathname = '/drive/viewer/', status = null, asked = [], timers = [] } = {}) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { id, textContent: '', href: '', on: {},
    addEventListener(t, f) { this.on[t] = f; } });
  const banner = el('preview-banner');
  banner.hidden = true;
  Object.defineProperty(banner, 'offsetHeight', { get() { return this.hidden ? 0 : 86; } });
  const props = {}, observers = [], winOn = {}, lang = { v: 'en' };
  function ResizeObserver(cb) { this.observe = (t) => observers.push({ cb, t }); }
  function MessageChannel() {
    const port1 = { onmessage: null };
    this.port1 = port1;
    this.port2 = { postMessage(d) { Promise.resolve().then(() => port1.onmessage && port1.onmessage({ data: d })); } };
  }
  const document = {
    getElementById: (id) => (id.startsWith('preview-banner') ? el(id) : null),
    documentElement: { style: { setProperty(k, v) { props[k] = v; } } },
    visibilityState: 'visible', addEventListener() {},
  };
  const window = { addEventListener(t, f) { (winOn[t] = winOn[t] || []).push(f); } };
  const controller = { postMessage(msg, ports) { asked.push(msg.type); if (msg.type === 'status') ports[0].postMessage(status); } };
  const navigator = { serviceWorker: { controller, ready: Promise.resolve({ active: null }), addEventListener() {} } };
  // A table that marks its language, to see what is written in which.
  const T = (key, fb, vars) => (lang.v === 'en' ? '' : '[' + lang.v + '] ') +
    fb.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? vars[k] : m));
  new Function('document', 'window', 'navigator', 'location', 'ResizeObserver', 'MessageChannel',
    'szT', 'szFixed', 'szLtr', 'setInterval', 'clearInterval', BANNER_SRC)(
    document, window, navigator, { pathname }, ResizeObserver, MessageChannel,
    T, (n, d) => n.toFixed(d), (x) => x, (f, ms) => { timers.push([f, ms]); return timers.length; }, () => {});
  const resized = () => observers.forEach((o) => o.cb([{ target: o.t }]));
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  return { els, banner, props, observers, winOn, lang, resized, settle };
}
const STREAMED = { ok: true, source: 'url', url: 'https://archive.org/download/x/osm_en_switzerland.zim',
                   name: 'osm_en_switzerland.zim', sizeBytes: 1.2e9, stats: { bytes: 12.3 * 1048576 } };

await ok('preview banner: --sz-banner-h is its height and a gap while it shows, 0 once dismissed', async () => {
  const b = runBanner({ status: STREAMED });
  assert.ok(b.observers.some((o) => o.t === b.banner), 'observes the banner');
  b.resized();
  assert.strictEqual(b.props['--sz-banner-h'], '0px', 'hidden until the worker says it streams');
  await b.settle();
  assert.strictEqual(b.banner.hidden, false);
  b.resized();
  assert.strictEqual(b.props['--sz-banner-h'], '94px', '86 px tall + 8');
  b.els['preview-banner-close'].on.click();
  b.resized();
  assert.strictEqual(b.props['--sz-banner-h'], '0px', 'dismissed: the overlays come back down');
});

await ok('preview banner: published off /drive/ too, for a banner forced on (overlap-check)', () => {
  const b = runBanner({ pathname: '/content/osm-monaco-ci/index.html' });
  b.banner.hidden = false;
  b.resized();
  assert.strictEqual(b.props['--sz-banner-h'], '94px');
});

// The file of a map opened without saving it is held by the worker alone.
await ok('a map opened for this session only keeps its worker awake, without the banner', async () => {
  for (const [status, awake] of [[{ ok: true, source: 'file', session: true, name: 'big.zim' }, true],
                                 [{ ok: true, source: 'file', name: 'saved.zim' }, false], [STREAMED, true]]) {
    const asked = [], timers = [];
    const b = runBanner({ status, asked, timers });
    await b.settle();
    assert.strictEqual(b.banner.hidden, status !== STREAMED);
    assert.strictEqual(timers.length, awake ? 1 : 0, JSON.stringify(status));
    if (!awake) continue;
    assert.ok(timers[0][1] < 10000, 'before WebKit ends an idle worker');
    timers[0][0]();
    assert.deepStrictEqual(asked, ['status', 'ping']);
  }
});

await ok('preview banner: the byte counter follows the UI language with the rest', async () => {
  const b = runBanner({ status: STREAMED });
  await b.settle();
  const bytes = b.els['preview-banner-bytes'];
  assert.strictEqual(bytes.textContent, ' · 12.3 MB streamed so far');
  b.lang.v = 'de';
  for (const f of b.winOn['sz-ui-language']) f();
  assert.strictEqual(bytes.textContent, ' · [de] 12.3 MB streamed so far');
  assert.strictEqual(b.els['preview-banner-download'].textContent, '[de] Download (1.1 GB)');
});

await ok('preview banner: an upstream note is a row of its own, not in the line a phone cuts', () => {
  const part = slice('<div id="preview-banner" hidden>', '<script>');
  const copy = part.slice(part.indexOf('<span>'), part.indexOf('<a class="dl"'));
  assert.ok(copy.includes('id="preview-banner-bytes"') && !copy.includes('id="preview-banner-note"'));
  assert.ok(part.indexOf('id="preview-banner-note"') > part.indexOf('id="preview-banner-close"'));
  const rule = HTML.slice(HTML.indexOf('\n  #preview-banner-note:not(:empty) {'));
  assert.match(rule.slice(0, rule.indexOf('}')), /flex-basis: 100%;/);
});

await ok('preview banner: the bottom overlays stand on it, and it on the attribution', () => {
  // bottom: calc(max(F, --sz-attrib-h + O) [+ --sz-banner-h] + --safe-bottom)
  const RE = /bottom: calc\(max\((\d+)px, var\(--sz-attrib-h, 0px\) \+ (\d+)px\)( \+ var\(--sz-banner-h, 0px\))? \+ var\(--safe-bottom, 0px\)\);/;
  const place = (sel) => {
    const i = HTML.indexOf('\n  ' + sel + ' {');
    assert.ok(i >= 0, sel);
    const m = RE.exec(HTML.slice(i, HTML.indexOf('}', i)));
    assert.ok(m, sel + ': bottom formula');
    return { F: +m[1], O: +m[2], lifted: !!m[3] };
  };
  const banner = place('#preview-banner');
  assert.strictEqual(banner.lifted, false);
  // MapLibre's attribution sits 10 px off the bottom, --sz-attrib-h tall
  // (24 px folded to its (i)): 4 px above it ...
  assert.ok(banner.O >= 14 && banner.F >= 24 + 14, JSON.stringify(banner));
  // ... and no higher than the locate button's own place, which follows
  // the attribution's 10 px margins, so lifting that by --sz-banner-h
  // clears it.
  assert.ok(banner.O <= 20 && banner.F <= 24 + 20, JSON.stringify(banner));
  // The others rise by its height from places no lower than its own (the
  // scale bar inside its corner by MapLibre's 10 px margin).
  for (const [sel, margin] of [['#info', 0], ['#attr-btn', 0], ['.maplibregl-ctrl-bottom-left', 10]]) {
    const p = place(sel);
    assert.ok(p.lifted, sel + ' rises by --sz-banner-h');
    assert.ok(p.F + margin >= banner.F && p.O + margin >= banner.O, sel + ' ' + JSON.stringify(p));
  }
  const locate = HTML.slice(HTML.indexOf('\n  .maplibregl-ctrl-bottom-right .maplibregl-ctrl-group {'));
  assert.match(locate.slice(0, locate.indexOf('}')),
    /margin-bottom: calc\(min\(var\(--bottom-inset, 0px\), 64px\) \+ var\(--sz-banner-h, 0px\) \+ var\(--safe-bottom, 0px\)\);/);
});

await ok('preview banner: on a landscape phone it keeps left of About, which stays put', () => {
  // Every landscape rule for these, in source order (the later one wins).
  const LAND = '@media (max-height: 500px) and (min-width: 481px) {';
  const blocks = HTML.split(LAND).slice(1).map((b) => b.slice(0, b.indexOf('\n  }')));
  assert.strictEqual(blocks.length, 2, 'the banner/locate block and the About one');
  const css = blocks.join('\n');
  // 10 (its left) + its width + 8 + About's width + 64 (About's right) = 100vw
  assert.match(css, /#preview-banner \{\s*left: 10px; transform: none;\s*max-width: min\(560px, calc\(100vw - 82px - var\(--sz-attr-w, 71px\)\)\);/);
  for (const sel of ['#attr-btn', '.maplibregl-ctrl-bottom-right .maplibregl-ctrl-group']) {
    const i = css.indexOf(sel + ' {');
    assert.ok(i >= 0, sel);
    const rule = css.slice(i, css.indexOf('}', i));
    assert.ok(rule.includes('var(--safe-bottom, 0px)') && !rule.includes('--sz-banner-h'), sel + ': not lifted');
  }
  // ... and comes after the base rule it overrides (same specificity).
  assert.ok(HTML.lastIndexOf(LAND) > HTML.indexOf('\n  #attr-btn {'), 'About override after #attr-btn');
  assert.ok(HTML.indexOf(LAND) > HTML.indexOf('\n  .maplibregl-ctrl-bottom-right .maplibregl-ctrl-group {'));
  assert.ok(HTML.indexOf(LAND) > HTML.indexOf('\n  #preview-banner {'));
});

// Popups and the cursor (popup-focus, 120-map-init-and-style.js).
await ok('a popup takes the cursor only as it opens, and not from a box being typed in', () => {
  const doc = { activeElement: null };
  // As MapLibre's Popup: the focus goes to its first button on addTo and on
  // every setDOMContent, while options.focusAfterOpen (default true) says so.
  class Popup {
    constructor(o) { this.options = Object.assign({ focusAfterOpen: true }, o); this.button = { tagName: 'BUTTON' }; }
    _focusFirstElement() { if (this.options.focusAfterOpen && this.open) doc.activeElement = this.button; }
    addTo() { this.open = true; this._focusFirstElement(); return this; }
    setDOMContent() { this._focusFirstElement(); return this; }
  }
  const ml = { Popup };
  new Function('document', 'ml', slice('// BEGIN popup-focus', '// END popup-focus') + '\n_szQuietPopups(ml); _szQuietPopups(ml);')(doc, ml);
  const box = { tagName: 'INPUT' };
  let p = new Popup({}).addTo();
  assert.strictEqual(doc.activeElement, p.button);          // nothing typed in: it takes the focus as it opens
  doc.activeElement = box;                                  // the search box tapped
  p.setDOMContent();                                        // the place's details arrive
  assert.strictEqual(doc.activeElement, box);               // the box keeps the cursor
  doc.activeElement = box;
  p = new Popup({}).addTo();                                // opened while typing in a box
  assert.strictEqual(doc.activeElement, box);
  p.setDOMContent();
  assert.strictEqual(doc.activeElement, box);
  // a marker's popup opened again (addTo again): it takes the focus again
  doc.activeElement = null;
  p = new Popup({}).addTo(); doc.activeElement = null; p.open = false;
  p.addTo();
  assert.strictEqual(doc.activeElement, p.button);
  doc.activeElement = box; p.open = false; p.addTo();       // reopened while typing: not
  assert.strictEqual(doc.activeElement, box);
  // a popup made not to take the focus never does
  doc.activeElement = null; p = new Popup({ focusAfterOpen: false }).addTo(); p.open = false; p.addTo();
  assert.strictEqual(doc.activeElement, null);
  // wrapped once, however often it is called
  let calls = 0; const orig = Popup.prototype._focusFirstElement;
  Popup.prototype._focusFirstElement = function () { calls++; return orig.call(this); };
  doc.activeElement = null; new Popup({}).addTo();
  assert.strictEqual(calls, 1);
});

await ok('safe area: a page under the phone\'s and Kiwix\'s bars keeps clear of them, one already pushed down does not', () => {
  const src = slice('// BEGIN safe-area', '// END safe-area');
  const run = ({ inner = [440, 956], env = [0, 0], ua = 'iPhone', bars = true, protocol = 'zim:' }) => {
    const css = {}, on = {}, later = [];
    const window = { innerWidth: inner[0], innerHeight: inner[1], addEventListener: (t, f) => { (on[t] = on[t] || []).push(f); },
                     webkit: bars ? { messageHandlers: { scrollHandler: {} } } : undefined };
    const state = { env };
    const document = { readyState: 'complete', documentElement: { style: { setProperty: (k, v) => { css[k] = v; }, removeProperty: (k) => { delete css[k]; } } },
      body: { appendChild() {} }, createElement: () => ({ style: {}, remove() {}, getBoundingClientRect: () => ({ top: state.env[0], height: state.env[1] }) }) };
    new Function('window', 'document', 'navigator', 'screen', 'location', 'setTimeout', src)(
      window, document, { userAgent: ua, platform: '', maxTouchPoints: 5 }, { width: 440, height: 956 }, { protocol }, (f) => later.push(f));
    const got = () => [css['--top-inset'], css['--safe-bottom']].join(' ');
    return { got, window, state, fire: (t) => on[t].forEach((f) => f()), later: () => later.splice(0).forEach((f) => f()) };
  };
  assert.strictEqual(run({ env: [106, 78] }).got(), '106px 78px');                       // back from an article
  assert.strictEqual(run({ env: [149, 78], inner: [440, 772] }).got(), '0px 0px');       // Kiwix pushed the page down
  assert.strictEqual(run({}).got(), '106px 78px');                                       // iOS says nothing: estimated
  assert.strictEqual(run({ bars: false }).got(), '62px 34px');                           // an app without those buttons
  assert.strictEqual(run({ inner: [440, 772] }).got(), '0px 0px');
  assert.strictEqual(run({ env: [0, 21], inner: [956, 440] }).got(), '0px 21px');        // on its side
  assert.strictEqual(run({ env: [50, 21], inner: [956, 370] }).got(), '0px 0px');
  assert.strictEqual(run({ env: [59, 34], protocol: 'https:' }).got(), ' ');             // the web app: CSS's own
  assert.strictEqual(run({ env: [28, 24], ua: 'Android' }).got(), ' ');
  // the bars change after the page is back, with no resize
  const p = run({ inner: [440, 772] });
  p.fire('pageshow'); p.window.innerHeight = 956; p.state.env = [106, 78]; p.later();
  assert.strictEqual(p.got(), '106px 78px');
});

await ok('Directions: the whole box fits on the screen, on any shape of screen', () => {
  const { room, init } = new Function(HTML.slice(HTML.indexOf('var SZ_MERC_LAT'), HTML.indexOf('// A result near the box edge'))
    + '\nreturn { room: _szRoomyBounds, init: initRoomyBounds };')();
  const my = (l) => Math.log(Math.tan(Math.PI / 4 + l * Math.PI / 360)) * 180 / Math.PI;
  const kyiv = [[30.3, 50.35], [30.7, 50.55]];
  for (const [w, h] of [[440, 807], [956, 370], [1280, 800]]) {
    const r = room(kyiv, w, h);
    const rw = r[1][0] - r[0][0], rh = my(r[1][1]) - my(r[0][1]);
    assert.ok(Math.abs(rw / rh - w / h) < 1e-6, 'the shape of the screen');
    assert.ok(rw >= 0.4 * 1.99 && rh >= (my(50.55) - my(50.35)) * 1.99, `${w}x${h}`);
  }
  const wide = [[-170, -60], [170, 70]];
  assert.strictEqual(room(wide, 800, 400), wide);              // no wider than the world
  assert.strictEqual(room(kyiv, 0, 0), kyiv);
  // opened, turned on its side, closed
  const set = [], on = {}, size = { clientWidth: 440, clientHeight: 807 };
  const map = { getContainer: () => size, setMaxBounds: (b) => set.push(b), getMaxBounds: () => set[set.length - 1], on: (t, f) => { on[t] = f; } };
  init(map, { bounds: [30.3, 50.35, 30.7, 50.55] });
  on.resize(); assert.strictEqual(set.length, 0);
  map._szRoomy(true); map._szRoomy(true);
  assert.deepStrictEqual(set, [room(kyiv, 440, 807)]);
  size.clientWidth = 956; size.clientHeight = 370; on.resize();
  assert.deepStrictEqual(set[1], room(kyiv, 956, 370));
  map._szRoomy(false);
  assert.deepStrictEqual(set[2], kyiv);
  assert.deepStrictEqual(map._szBox(), kyiv);
});

await ok('map buttons: below what covers the corner, zoom first when room is short', () => {
  const place = new Function(slice('// BEGIN map-buttons', '// END map-buttons') + '\nreturn _szMapButtonsPlace;')();
  // zoom ends 142 px down, Home 241, the layers 382; the locate button at 640
  const at = (covers, floor = 640) => place(covers, floor, 142, 241, 382);
  assert.deepStrictEqual(at([0, 0]), { shift: 0, home: true, layers: true });          // nothing over them
  assert.deepStrictEqual(at([132, 0]), { shift: 132, home: true, layers: true });      // Directions folded
  assert.deepStrictEqual(at([0, 109]), { shift: 109, home: true, layers: true });      // navigating
  assert.deepStrictEqual(at([300, 0]), { shift: 300, home: true, layers: false });
  assert.deepStrictEqual(at([460, 0]), { shift: 460, home: false, layers: false });    // unfolded, tall
  assert.deepStrictEqual(at([560, 0]), { shift: 0, home: true, layers: true });        // no room even for zoom
});

await ok('popups: one place at a time, whatever opened it', () => {
  const log = [];
  class Popup {
    constructor(name) { this.name = name; this.options = {}; }
    addTo() { log.push('+' + this.name); return this; }
    remove() { log.push('-' + this.name); }
  }
  const api = new Function('document', 'ml', slice('// BEGIN popup-focus', '// END popup-focus')
    + '\n_szQuietPopups(ml); return { _szPopup, _szClosePopup };')({ activeElement: null }, { Popup });
  const a = new Popup('label'), b = new Popup('pin');
  a.addTo(); b.addTo();
  assert.deepStrictEqual(log, ['+label', '-label', '+pin']);
  b.addTo();                                                // the same one again: not closed by itself
  assert.deepStrictEqual(log.slice(3), ['+pin']);
  const before = api._szPopup.count;
  api._szClosePopup(); api._szClosePopup();                 // Directions, twice
  assert.deepStrictEqual(log.slice(4), ['-pin']);
  assert.ok(api._szPopup.count > before);                   // a pin's popup waiting for its flight knows
});

// One panel at a time (sz-cards, 145-cards.js).
await ok('panels: the one opened shows, the one under it waits, closing brings it back', () => {
  const under = new Set();                                    // <body>'s classes: whose pins are hidden
  const api = new Function('document', slice('// BEGIN sz-cards', '// END sz-cards')
    + '\nreturn { szCardDefine, szCardOpen, szCardClosed, szCardHidden };')(
    { body: { classList: { add: (c) => under.add(c), remove: (c) => under.delete(c) } } });
  const pinsHidden = () => [...under].sort().join(',');
  const mkEl = () => { const c = new Set(); return { classList: { add: (x) => c.add(x), remove: (x) => c.delete(x) }, hidden: () => c.has('sz-card-hidden') }; };
  const els = { wiki: mkEl(), routing: mkEl(), find: mkEl() };
  const log = [];
  for (const n of Object.keys(els)) {
    api.szCardDefine(n, { el: () => els[n], suspend: () => log.push(n + '-'), resume: () => log.push(n + '+') });
  }
  const shown = () => Object.keys(els).filter((n) => !els[n].hidden()).join(',');
  api.szCardOpen('wiki');
  assert.strictEqual(shown(), 'wiki,routing,find');          // closed panels carry no class
  api.szCardOpen('routing');                                  // Directions to here, from Nearby
  assert.strictEqual(els.wiki.hidden(), true);
  assert.strictEqual(els.routing.hidden(), false);
  assert.strictEqual(api.szCardHidden('wiki'), true);
  assert.strictEqual(api.szCardHidden('routing'), false);
  assert.deepStrictEqual(log, ['wiki-']);                    // a new panel: no resume of its own
  api.szCardOpen('find');                                     // a chip: Directions waits too
  assert.strictEqual(els.routing.hidden(), true);
  assert.strictEqual(pinsHidden(), 'sz-under-routing,sz-under-wiki');
  assert.deepStrictEqual(log, ['wiki-', 'routing-']);
  api.szCardClosed('find');                                   // Find closed: Directions back
  assert.strictEqual(els.routing.hidden(), false);
  assert.strictEqual(els.wiki.hidden(), true);
  assert.deepStrictEqual(log.slice(2), ['routing+']);
  assert.strictEqual(pinsHidden(), 'sz-under-wiki');          // Find's are not: it is closed
  api.szCardOpen('wiki');                                     // the Wiki toggle: Nearby on top again
  assert.strictEqual(els.wiki.hidden(), false);
  assert.strictEqual(els.routing.hidden(), true);
  assert.deepStrictEqual(log.slice(3), ['routing-', 'wiki+']);
  api.szCardOpen('wiki');                                     // asked again on top: nothing changes
  assert.deepStrictEqual(log.slice(5), []);
  api.szCardClosed('routing');                                // closed while under: Nearby stays, no class left
  assert.strictEqual(els.routing.hidden(), false);
  assert.strictEqual(api.szCardHidden('routing'), false);
  assert.strictEqual(els.wiki.hidden(), false);
  assert.deepStrictEqual(log.slice(5), []);
  assert.strictEqual(pinsHidden(), '');
  api.szCardClosed('wiki');                                   // the last one: nothing to bring back
  assert.strictEqual(api.szCardHidden('wiki'), false);
  api.szCardClosed('wiki');                                   // closing twice is harmless
  api.szCardOpen('nobody');                                   // a name never defined does no harm
  api.szCardClosed('nobody');
});

await ok('a Find strip under another panel leaves the keys to that panel', () => {
  const src = /\nfunction _findResultsKeydown\(e\) \{[\s\S]*?\n\}/.exec(HTML)[0];
  for (const hidden of [false, true]) {
    const done = [];
    const run = new Function('document', `
      var _findResultsState = { strip: {}, items: [1, 2, 3], active: 1, map: {} };
      function szCardHidden() { return ${hidden}; }
      function szUiRtl() { return false; } function szDir() { return 'ltr'; }
      function _scrollCarouselTo(i) { done.push('scroll' + i); } function _setActiveResult() { done.push('fly'); }
      function _hidePlaceDetail() { done.push('hideDetail'); } function _closeFindResults() { done.push('clear'); }
      function _showPlaceDetail() { done.push('detail'); } function _placeDetailOpen() { return false; }
      var done = arguments[1];
      ${src}
      return _findResultsKeydown;`);
    const kd = run({ activeElement: null }, done);
    for (const key of ['Enter', 'Escape', 'ArrowRight']) {
      let prevented = false;
      try { kd({ key, target: { tagName: 'BUTTON' }, preventDefault() { prevented = true; }, stopPropagation() {} }); } catch (e) {}
      if (hidden) assert.strictEqual(prevented, false, key);
    }
    if (hidden) assert.deepStrictEqual(done, []);
    else assert.ok(done.length > 0, 'shown: the keys act on the results');
  }
});

console.log(`\n${pass} passed`);
