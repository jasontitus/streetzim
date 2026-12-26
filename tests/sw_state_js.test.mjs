import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (path) => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function drive() {
  const events = {};
  let revision = 0;
  const state = { record: null, revision: null };
  const self = {
    addEventListener(type, handler) { events[type] = handler; },
    clients: { async matchAll() { return []; } },
    StreetZimReader: class {
      constructor(source) { this.file = source; this.info = { name: this.file.name }; }
      async open() { await this.file.opening?.promise; if (this.file.error) throw this.file.error; }
      static normalizePath(path) { return path; }
      async findEntry() { return { mime: 'text/plain' }; }
      async rawBlobSpan() { return null; }
      async readEntry() {
        this.file.readStarted?.resolve();
        await this.file.reading?.promise;
        return { mime: 'text/plain', data: new TextEncoder().encode(this.file.name) };
      }
    },
  };
  new Function('self', 'state', 'importScripts', 'crypto', read('web/drive/sw.js') + `
    inStore = async (mode, action) => {
      if (mode === 'readwrite' && state.writeError) throw state.writeError;
      const store = {
        get(id) {
          const request = { result: id === 'current' ? state.record : state.revision };
          queueMicrotask(() => request.onsuccess?.());
          return request;
        },
        put(rec) { if (rec.id === 'current') state.record = rec; else state.revision = rec; },
        delete() { state.record = null; }
      };
      const result = action(store);
      await Promise.resolve();
      return result();
    };
    state.entry = () => serveFromZim('data.json', new Request('https://example.test/data.json'));
  `)(self, state, () => {}, { getRandomValues: (buf) => { buf[0] = ++revision; return buf; } });
  state.ask = (data) => new Promise((resolve, reject) => {
    events.message({ data, waitUntil(p) { p.catch(reject); }, ports: [{ postMessage: resolve }] });
  });
  state.set = (file, session = false) => state.ask({ type: 'set-zim', blob: file, name: file.name, session });
  return state;
}

test('a new map never joins an entry read still in flight from the previous map', async () => {
  const sw = drive();
  const a = { name: 'A', readStarted: deferred(), reading: deferred() };
  await sw.set(a);
  const oldRead = sw.entry();
  await a.readStarted.promise;
  await sw.set({ name: 'B' });
  const newRead = sw.entry();
  // Let B get through findEntry and the raw-span probe before releasing A.
  await new Promise(setImmediate);
  a.reading.resolve();
  assert.equal(await (await oldRead).text(), 'A');
  assert.equal(await (await newRead).text(), 'B');
});

test('clear received during a replacement is the last selection mutation', async () => {
  const sw = drive();
  const opening = deferred();
  const first = sw.set({ name: 'A', opening });
  const clear = sw.ask({ type: 'clear-zim' });
  opening.resolve();
  assert.match((await first).error, /superseded/);
  assert.equal((await clear).ok, true);
  assert.equal((await sw.ask({ type: 'status' })).present, false);
});

test('status uses one selection across a page-side IndexedDB commit and reload', async () => {
  const sw = drive();
  await sw.set({ name: 'A' });
  sw.record = { blob: { name: 'B' }, name: 'B' };
  sw.revision = { value: 'page-pick' };
  const before = await sw.ask({ type: 'status' });
  assert.equal(before.name, before.info.name);
  await sw.ask({ type: 'reload-zim' });
  assert.equal((await sw.ask({ type: 'status' })).name, 'B');
});

test('a late file reload cannot discard a newer session-only map', async () => {
  const sw = drive();
  sw.record = { blob: { name: 'file' }, name: 'file', pickId: 'file-pick' };
  sw.revision = { value: 'file-pick' };
  assert.ok((await sw.set({ name: 'session' }, true)).ok);
  assert.match((await sw.ask({ type: 'reload-zim', pickId: 'file-pick' })).error, /superseded/);
  const status = await sw.ask({ type: 'status' });
  assert.deepEqual([status.loaded, status.name, status.session], [true, 'session', true]);
});

test('an older validating worker pick cannot overwrite a newer page commit', async () => {
  const sw = drive();
  const opening = deferred();
  const first = sw.set({ name: 'old', opening });
  await new Promise(setImmediate);
  sw.record = { blob: { name: 'file' }, name: 'file', pickId: 'file-pick' };
  sw.revision = { value: 'file-pick' };
  assert.ok((await sw.ask({ type: 'reload-zim', pickId: 'file-pick' })).ok);
  opening.resolve();
  assert.match((await first).error, /superseded/);
  assert.equal((await sw.ask({ type: 'status' })).name, 'file');
});

test('a failed replacement retains the session and reload retires its metadata', async () => {
  const sw = drive();
  await sw.set({ name: 'A' }, true);
  sw.writeError = new Error('quota');
  assert.equal((await sw.set({ name: 'B' })).ok, false);
  const status = await sw.ask({ type: 'status' });
  assert.deepEqual([status.loaded, status.present, status.session, status.name], [true, true, true, 'A']);
  sw.record = { blob: { name: 'C' }, name: 'C' };
  await sw.ask({ type: 'reload-zim' });
  sw.record = null;
  await sw.ask({ type: 'reload-zim' });
  assert.equal((await sw.ask({ type: 'status' })).present, false);
});

test('a failed durable delete cannot publish a contradictory session selection', async () => {
  const sw = drive();
  await sw.set({ name: 'A' });
  sw.writeError = new Error('delete failed');
  assert.equal((await sw.set({ name: 'B' }, true)).ok, false);
  const status = await sw.ask({ type: 'status' });
  assert.deepEqual([status.name, status.info.name, status.session], ['A', 'A', false]);
});

test('an unreadable saved map remains removable and can reopen on retry', async () => {
  const sw = drive();
  const file = { name: 'A', error: new Error('temporary') };
  sw.record = { blob: file, name: file.name };
  const bad = await sw.ask({ type: 'status' });
  assert.deepEqual([bad.present, bad.loaded, bad.openError], [true, false, 'temporary']);
  delete file.error;
  assert.equal((await sw.ask({ type: 'status' })).loaded, true);
});

test('a retired source stays removable and cannot serve a cached entry', async () => {
  const sw = drive();
  const file = { name: 'A' };
  assert.ok((await sw.set(file)).ok);
  assert.equal((await sw.entry()).status, 200);
  file.sourceChanged = Object.assign(new Error('remote ZIM changed'), { status: 409 });
  const status = await sw.ask({ type: 'status' });
  assert.deepEqual([status.present, status.loaded, status.openError], [true, false, 'remote ZIM changed']);
  const response = await sw.entry();
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('X-Streetzim-Upstream'), '409');
});

test('peek names the selected map without opening it', async () => {
  const sw = drive();
  assert.deepEqual(await sw.ask({ type: 'peek' }), { ok: true, present: false, source: null, name: null, url: null, session: false, revision: null });
  // Opening this one would never end; the saved record alone answers.
  sw.record = { blob: { name: 'saved.zim', opening: deferred() }, name: 'saved.zim' };
  const pending = sw.ask({ type: 'status' });
  await new Promise(setImmediate);
  assert.deepEqual(await sw.ask({ type: 'peek' }), { ok: true, present: true, source: 'file', name: 'saved.zim', url: null, session: false, revision: null });
  sw.record.blob.opening.resolve();
  assert.equal((await pending).loaded, true);
  sw.record = { url: 'https://example.test/s.zim', name: 's.zim' };
  const streamed = await sw.ask({ type: 'peek' });
  assert.deepEqual([streamed.source, streamed.url], ['url', 'https://example.test/s.zim']);
  assert.ok((await sw.set({ name: 'open.zim' }, true)).ok);
  const { revision, ...open } = await sw.ask({ type: 'peek' });
  assert.deepEqual(open, { ok: true, present: true, source: 'file', name: 'open.zim', url: null, session: true });
  assert.ok(revision);
});

test('a map is put in place of the one that was asked about, not of a later one', async () => {
  const sw = drive();
  await sw.set({ name: 'asked.zim' });
  const { revision } = await sw.ask({ type: 'peek' });
  await sw.set({ name: 'later.zim' });
  const put = (rev) => sw.ask({ type: 'set-zim', blob: { name: 'new.zim' }, name: 'new.zim', session: true, revision: rev });
  assert.match((await put(revision)).error, /superseded/);
  assert.equal((await sw.ask({ type: 'peek' })).name, 'later.zim');
  assert.equal(sw.record.name, 'later.zim');
  assert.ok((await put((await sw.ask({ type: 'peek' })).revision)).ok);
  assert.equal(sw.record, null);
});

// The shell half of web/drive/sw.js over a Cache API in memory. `net(path)`
// answers a fetch: a body string, or anything it throws or returns as a
// promise. Timers run only through `elapse`. `room`: how many more entries
// the storage takes; a deleted one gives room back only when `freed` says so
// (Chromium does it late, when something still holds the entry).
const SITE = 'https://example.test';
const SHELL = /const SHELL_CACHE = '([^']+)'/.exec(read('web/drive/sw.js'))[1];
// `headers`: path → those of its cached copy.
function shell(net, cachesNow = {}, headers = {}) {
  const events = {}, timers = [], stores = new Map();
  const sw = { stores, room: Infinity, freed: true, skipped: false, waits: [] };
  const key = (r) => new URL(typeof r === 'string' ? r : r.url, SITE + '/drive/sw.js').pathname;
  const cacheOf = (name) => ({
    async match(r) { const b = stores.get(name)?.get(key(r)); return b === undefined ? undefined : new Response(b, { headers: headers[key(r)] }); },
    async put(r, res) {
      const body = await res.text();
      if (sw.room < 1) throw new DOMException('no room', 'QuotaExceededError');
      sw.room--;
      stores.get(name).set(key(r), body);
    },
    async delete(r) { const was = stores.get(name).delete(key(r)); if (was && sw.freed) sw.room++; return was; },
    async keys() { return [...stores.get(name).keys()].map((k) => ({ url: SITE + k })); },
  });
  for (const [name, files] of Object.entries(cachesNow)) stores.set(name, new Map(Object.entries(files)));
  const caches = {
    async open(name) { if (!stores.has(name)) stores.set(name, new Map()); return cacheOf(name); },
    async has(name) { return stores.has(name); },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
    async match(r) { for (const n of stores.keys()) { const hit = await cacheOf(n).match(r); if (hit) return hit; } return undefined; },
  };
  const self = {
    addEventListener(type, handler) { events[type] = handler; },
    async skipWaiting() { sw.skipped = true; },
    clients: { async claim() {}, async matchAll() { return []; } },
  };
  const fetch = async (r) => { const b = await net(key(r)); return b instanceof Response ? b : new Response(b); };
  const quiet = { ...console, warn() {} };
  new Function('self', 'importScripts', 'caches', 'fetch', 'location', 'setTimeout', 'clearTimeout', 'console', read('web/drive/sw.js'))(
    self, () => {}, caches, fetch, { origin: SITE, href: SITE + '/drive/sw.js' },
    (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, (id) => { if (id) timers[id - 1] = null; }, quiet);
  const fire = (type) => { let p; events[type]({ waitUntil(x) { p = x; } }); return p; };
  sw.install = () => fire('install');
  sw.activate = () => fire('activate');
  // `page`: the client asking; with `navigate`, the client the answer makes
  // (`from`: the one it leaves, which some engines name).
  sw.get = (path, method = 'GET', page = '', navigate = false, from = '') => {
    let answer;
    const request = { url: SITE + path, method, mode: navigate ? 'navigate' : 'no-cors', headers: new Headers() };
    events.fetch({ request, clientId: navigate ? from : page, resultingClientId: navigate ? page : '', respondWith(p) { answer = Promise.resolve(p); }, waitUntil(p) { sw.waits.push(p); } });
    return answer;
  };
  sw.elapse = (ms) => { timers.forEach((t, i) => { if (t && t.ms <= ms) { timers[i] = null; t.fn(); } }); };
  sw.offline = async (path) => { const r = sw.get(path); return (await r).status === 200 ? (await r).text() : null; };
  return sw;
}
const within = (ms, p) => Promise.race([p, new Promise((r, j) => { setTimeout(j, ms, new Error('no answer')); })]);
const OLD = 'streetzim-drive-shell-old';
const shellFiles = (body) => Object.fromEntries(['', 'index.html', 'viewer/', 'viewer/index.html', 'viewer/places/',
  'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'preview-config.js',
  'viewer/routing-worker.js', 'viewer/maplibre-gl.js', 'viewer/maplibre-gl.css', 'viewer/maplibre-gl-legacy.js']
  .map((f) => ['/drive/' + f, body]));

const NAMES = ['', 'viewer/', 'viewer/index.html', 'viewer/places/', 'viewer/places.html', 'viewer/places',
  'viewer/routing-worker.js', 'viewer/maplibre-gl.js', 'viewer/maplibre-gl.css', 'viewer/maplibre-gl-legacy.js'].map((f) => '/drive/' + f);

test('an update that cannot fetch some shell files keeps the old copies of them, and only them', async () => {
  let up = true;
  const sw = shell((path) => { if (!up || /icon|config/.test(path)) throw new TypeError('network'); return 'new'; }, { [OLD]: shellFiles('old') });
  await sw.install();
  await sw.activate();
  assert.deepEqual([...sw.stores.get(OLD).keys()].sort(), ['/drive/icon-192.png', '/drive/icon-512.png', '/drive/preview-config.js']);
  up = false;
  assert.equal(await sw.offline('/drive/icon-192.png'), 'old');
  assert.equal(await sw.offline('/drive/viewer/index.html'), 'new');
});

const VIEWER = NAMES.filter((path) => path.startsWith('/drive/viewer/'));
const viewerOffline = async (sw) => [...new Set(await Promise.all(VIEWER.map((path) => sw.offline(path))))];

test('the viewer is cached from one deploy: one file lost keeps the old ones, all of them', async () => {
  for (const lost of [/viewer\/$/, /maplibre-gl\.js/, /maplibre-gl\.css/, /routing-worker/]) {
    // `half`: a later install, killed half way, left some of its own.
    for (const between of [{}, { 'streetzim-drive-shell-half': { '/drive/viewer/': 'half', '/drive/viewer/maplibre-gl.css': 'half' } },
                           { [SHELL]: { '/drive/viewer/': 'half' } }]) {
      let up = true, failing = lost;
      const sw = shell((path) => { if (!up || (failing && failing.test(path))) throw new TypeError('network'); return 'new'; },
        { [OLD]: shellFiles('old'), ...between });
      await sw.install();
      await sw.activate();
      failing = null;                                    // an ordinary visit must not mix them either
      for (const path of ['/drive/viewer/', '/drive/viewer/routing-worker.js']) assert.equal(await (await sw.get(path)).text(), 'new');
      await Promise.all(sw.waits);
      up = false;
      assert.deepEqual(await viewerOffline(sw), ['old'], `without ${lost}`);
      assert.equal(await sw.offline('/drive/'), 'new');
      up = true;                                         // the next install that gets them all
      await sw.install();
      await sw.activate();
      up = false;
      assert.deepEqual(await viewerOffline(sw), ['new']);
      assert.deepEqual([...sw.stores.keys()], [SHELL]);
    }
  }
});

test('with the storage full an update installs, loses nothing, and downloads nothing again', async () => {
  for (const [room, freed] of [[0, true], [0, false], [3, true], [3, false], [1, true], [5, false], [9, true], [9, false], [12, false]]) {
    const fits = room === 12 || (room === 9 && freed);
    let up = true;
    const asked = [];
    const sw = shell((path) => { if (!up) throw new TypeError('offline'); asked.push(path); return 'new'; }, { [OLD]: shellFiles('old') });
    Object.assign(sw, { room, freed });
    await sw.install();
    assert.equal(sw.skipped, true, 'the newer worker takes over');
    assert.equal(new Set(asked).size, asked.length, 'each file once');
    assert.ok(!asked.some((p) => /index\.html|places\.html/.test(p)), 'not under a second name');
    for (const activated of [false, true]) {
      if (activated) { up = true; await sw.activate(); }
      up = false;
      for (const path of NAMES) assert.match(String(await sw.offline(path)), /^(new|old)$/, `${path} with room ${room}, ${freed}`);
    }
    assert.deepEqual(await viewerOffline(sw), [fits ? 'new' : 'old'], `the viewer with room ${room}, ${freed}`);
    // One file at a time is enough for the rest, where a deleted one's room comes back.
    if (freed && room) assert.equal(await sw.offline('/drive/preview-config.js'), 'new');
    if (fits) assert.deepEqual([...sw.stores.keys()], [SHELL]);
  }
});

test('the newest generation answers first, then the others from the newest back', async () => {
  const older = 'streetzim-drive-shell-older';
  let up = true;
  const sw = shell((path) => { if (!up || /icon/.test(path)) throw new TypeError('network'); return 'new'; },
    { [older]: shellFiles('older'), [OLD]: { '/drive/icon-192.png': 'old' } });
  for (const activated of [false, true]) {
    up = true;
    if (activated) await sw.activate(); else await sw.install();
    up = false;
    assert.deepEqual([await sw.offline('/drive/'), await sw.offline('/drive/icon-192.png'),
                      await sw.offline('/drive/icon-512.png')], ['new', 'old', 'older']);
  }
  assert.equal(sw.stores.get(older).has('/drive/icon-192.png'), false);
});

test('what an install killed half way left behind is completed, or cleared with its generation', async () => {
  let up = false;
  const sw = shell(() => { if (!up) throw new TypeError('network'); return 'new'; }, { [OLD]: shellFiles('old'), [SHELL]: { '/drive/': 'half' } });
  await sw.install();                                   // the same generation again, with nothing to be had
  await sw.activate();
  assert.equal(await sw.offline('/drive/'), 'half', 'its own copy stays');
  assert.equal(await sw.offline('/drive/viewer/'), 'old');
  let reach = true;
  const full = shell(() => { if (!reach) throw new TypeError('offline'); return 'new'; }, { [OLD]: shellFiles('old'), [SHELL]: { '/drive/': 'half' } });
  Object.assign(full, { room: 0, freed: false });
  await full.install();
  assert.equal(full.skipped, true, 'nor does it keep a later install from finishing');
  await full.activate();
  reach = false;
  for (const path of NAMES) assert.match(String(await full.offline(path)), /^(new|old|half)$/, path);
  const next = shell(() => 'new', { [OLD]: shellFiles('old'), 'streetzim-drive-shell-half': { '/drive/': 'half' } });
  await next.install();
  await next.activate();
  assert.deepEqual([...next.stores.keys()], [SHELL]);
});

test('a page from the cache gets its scripts from there too, though the network is back', async () => {
  for (const how of ['overdue', 'offline']) {
    const html = deferred();
    const sw = shell((path) => {
      if (path !== '/drive/viewer/') return 'v2';
      if (how === 'offline') throw new TypeError('offline');
      return html.promise;
    }, { [SHELL]: shellFiles('v1') });
    const page = sw.get('/drive/viewer/', 'GET', 'page', true);
    sw.elapse(5000);
    assert.equal(await (await page).text(), 'v1');
    const script = sw.get('/drive/viewer/maplibre-gl.js', 'GET', 'page');
    assert.equal(await (await script).text(), 'v1');
    assert.equal(await (await sw.get('/drive/viewer/routing-worker.js', 'GET', 'page')).text(), 'v1');
    assert.equal(await (await sw.get('/drive/viewer/NotoSansThai-Regular.otf', 'GET', 'page')).text(), 'v2', 'what the cache lacks');
    assert.equal(await (await sw.get('/drive/viewer/maplibre-gl.css', 'GET', 'other page')).text(), 'v2');
    // Leaving it is not asking for one of its scripts: network first.
    if (how === 'overdue') assert.equal(await (await sw.get('/drive/viewer/places/', 'GET', 'next', true, 'page')).text(), 'v2');
    html.resolve('v2');
    await Promise.all(sw.waits);
  }
  // Only from the cache its HTML came from: a file that one lacks is asked
  // of the network, before any other cache, with the usual deadline.
  let hung = false;
  const files = shellFiles('v1');
  delete files['/drive/viewer/maplibre-gl.css'];
  const mixed = () => shell((path) => {
    if (path === '/drive/viewer/') throw new TypeError('offline');
    return hung ? new Promise(() => {}) : 'v2';
  }, { [OLD]: { '/drive/viewer/maplibre-gl.css': 'v0' }, [SHELL]: files });
  const one = mixed();
  await one.get('/drive/viewer/', 'GET', 'page', true);
  assert.equal(await (await one.get('/drive/viewer/maplibre-gl.css', 'GET', 'page')).text(), 'v2');
  hung = true;
  const two = mixed();
  await two.get('/drive/viewer/', 'GET', 'page', true);
  const late = two.get('/drive/viewer/maplibre-gl.css', 'GET', 'page');
  await new Promise((r) => setTimeout(r, 20));
  two.elapse(5000);
  assert.equal(await (await within(3000, late)).text(), 'v0');
  const sw = shell(() => 'v2', { [SHELL]: shellFiles('v1') });
  await sw.get('/drive/viewer/', 'GET', 'page', true);
  assert.equal(await (await sw.get('/drive/viewer/maplibre-gl.js', 'GET', 'page')).text(), 'v2', 'a page from the network');
});

test('the picker opens from the cache on a network that hangs: every script it waits for is stored', async () => {
  const scripts = [...read('web/drive/index.html').matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.includes('/drive/preview-items.js'));
  let hung = false;
  const sw = shell(() => (hung ? new Promise(() => {}) : 'new'), { [OLD]: shellFiles('old') });
  await sw.install();
  await sw.activate();
  hung = true;
  for (const path of scripts) {
    const answer = sw.get(path, 'GET', 'page');
    await new Promise((r) => setTimeout(r, 20));
    sw.elapse(5000);
    assert.equal((await within(1000, answer)).status, 200, path);
  }
});

test('a page of a newer deploy waits for its own scripts; one of the same deploy need not', async () => {
  const tagged = (body) => new Response(body, { headers: { ETag: `"${body}"` } });
  const slow = deferred();
  let down = false;
  const sw = shell((path) => {
    if (path === '/drive/viewer/') return tagged('v2');
    if (down) throw new TypeError('offline');
    return slow.promise;
  }, { [SHELL]: shellFiles('v1') }, { '/drive/viewer/': { ETag: '"v1"' } });
  assert.equal(await (await sw.get('/drive/viewer/', 'GET', 'new', true)).text(), 'v2');
  const script = sw.get('/drive/viewer/maplibre-gl.js', 'GET', 'new');
  await new Promise((r) => setTimeout(r, 20));
  sw.elapse(5000);
  const stalled = sw.get('/drive/viewer/maplibre-gl.css', 'GET', 'new');
  await new Promise((r) => setTimeout(r, 20));
  slow.resolve('v2');
  assert.equal(await (await within(3000, script)).text(), 'v2');
  assert.equal(await (await within(3000, stalled)).text(), 'v2');
  down = true;
  assert.equal(await (await sw.get('/drive/viewer/maplibre-gl.js', 'GET', 'new')).text(), 'v1', 'better than none');
  const redirect = () => Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' });
  const [same, hung] = ['v1', 'v2'].map((now) => shell((path) => (path === '/drive/viewer/' ? tagged(now)
    : path === '/drive/viewer/index.html' ? redirect() : new Promise(() => {})),
  { [SHELL]: shellFiles('v1') }, { '/drive/viewer/': { ETag: '"v1"' } }));
  // Also by way of a redirect, as from the Find page back to the map; and a
  // newer page whose script hangs gets the cache's in the end.
  for (const [sw2, how, ms] of [[same, 'direct', 5000], [same, 'redirect', 5000], [hung, 'direct', 30000]]) {
    if (how === 'redirect') await sw2.get('/drive/viewer/index.html', 'GET', how, true);
    await sw2.get('/drive/viewer/', 'GET', how, true);
    const late = sw2.get('/drive/viewer/maplibre-gl.js', 'GET', how);
    await new Promise((r) => setTimeout(r, 20));
    sw2.elapse(ms);
    assert.equal(await (await within(3000, late)).text(), 'v1', `${how} ${ms}`);
  }
});

test('an offline viewer of new and old files is made whole by the next visit', async () => {
  const files = shellFiles('old');
  delete files['/drive/viewer/maplibre-gl-legacy.js'];   // from before that file: no whole viewer to keep
  let up = true, failing = /maplibre-gl\.js/;
  const sw = shell((path) => { if (!up || (failing && failing.test(path))) throw new TypeError('network'); return 'new'; }, { [OLD]: files });
  await sw.install();
  await sw.activate();
  failing = null;
  for (const path of VIEWER) await (await sw.get(path)).text();
  await Promise.all(sw.waits);
  up = false;
  assert.deepEqual(await viewerOffline(sw), ['new']);
});

test('an install that got no viewer file leaves the old ones alone, though not all are there', async () => {
  for (const arrives of ['/drive/viewer/', '/drive/viewer/maplibre-gl.js']) {
    const files = shellFiles('old');
    delete files['/drive/viewer/maplibre-gl-legacy.js'];
    let net = () => false;
    const sw = shell((path) => { if (!net(path)) throw new TypeError('network'); return 'new'; }, { [OLD]: files });
    await sw.install();
    await sw.activate();
    net = (path) => path === arrives;                    // a visit cut short
    await (await sw.get(arrives)).text();
    await Promise.all(sw.waits);
    net = () => false;
    assert.deepEqual((await viewerOffline(sw)).filter(Boolean), ['old'], arrives);
  }
});

test('an update installs without a file the old cache did not have either', async () => {
  const files = shellFiles('old');
  delete files['/drive/viewer/maplibre-gl-legacy.js'];
  const sw = shell((path) => { if (/legacy/.test(path)) throw new TypeError('network'); return 'new'; }, { [OLD]: files });
  await sw.install();
  assert.equal(sw.skipped, true);
});

test('a first install stays best-effort', async () => {
  for (const before of [{}, { [OLD]: { '/drive/': 'old' } }]) {        // none, or one that never worked offline
    let up = false;
    const sw = shell((path) => { if (!up && /maplibre/.test(path)) throw new TypeError('network'); return 'new'; }, before);
    await sw.install();
    assert.equal(sw.skipped, true);
    assert.equal(sw.stores.get(SHELL).get('/drive/viewer/'), 'new');
    up = true;                                           // a visit fetches what no cache has
    await sw.get('/drive/viewer/maplibre-gl.js');
    await Promise.all(sw.waits);
    assert.equal(sw.stores.get(SHELL).get('/drive/viewer/maplibre-gl.js'), 'new');
  }
});

test('the cached shell answers when the network does not in time; the late answer is stored, but for the viewer', async () => {
  for (const [path, then] of [['/drive/viewer/?debug=1', 'cached'], ['/drive/?picker=1', 'fresh']]) {
    const slow = deferred();
    const sw = shell(() => slow.promise, { [SHELL]: shellFiles('cached') });
    const answer = sw.get(path);
    let got = null;
    answer.then((r) => { got = r; });
    sw.elapse(3000);
    await new Promise(setImmediate);
    assert.equal(got, null, 'still inside the deadline');
    sw.elapse(6000);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(got, 'nothing shown after 6 s with a cached copy at hand');
    assert.equal(await got.text(), 'cached');
    slow.resolve('fresh');
    await Promise.all(sw.waits);
    assert.equal(sw.stores.get(SHELL).get(path.split('?')[0]), then);
  }
  // Its scripts, asked for next, wait a second, not five; any answer from
  // the network ends that.
  const again = deferred();
  const sw2 = shell((path) => (path.endsWith('.css') ? 'fresh' : again.promise), { [SHELL]: shellFiles('cached') });
  sw2.get('/drive/viewer/');
  sw2.elapse(6000);
  const script = sw2.get('/drive/viewer/maplibre-gl.js');
  sw2.elapse(1500);
  assert.equal(await (await script).text(), 'cached');
  await sw2.get('/drive/viewer/maplibre-gl.css');
  let early = false;
  sw2.get('/drive/viewer/maplibre-gl.js').then(() => { early = true; });
  sw2.elapse(3000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(early, false);
  // The deploy stamp has no copy: a hung request ends as offline does.
  const sw = shell(() => new Promise(() => {}));
  const stamp = sw.get('/drive/build-info.js?t=1');
  sw.elapse(6000);
  assert.match(await (await stamp).text(), /offline/);
});

test('the network answer wins within the deadline, and without a cached copy it is waited for', async () => {
  let slow = deferred();
  const sw = shell(() => slow.promise, { [SHELL]: shellFiles('cached') });
  let answer = sw.get('/drive/viewer/');
  sw.elapse(3000);
  slow.resolve('fresh');
  assert.equal(await (await answer).text(), 'fresh');
  slow = deferred();
  answer = sw.get('/drive/viewer/places/');
  sw.stores.get(SHELL).delete('/drive/viewer/places/');
  sw.elapse(6000);
  await new Promise(setImmediate);
  slow.resolve('fresh places');
  assert.equal(await (await answer).text(), 'fresh places');
});

test('offline: the cached shell at once, else 404; a HEAD is never stored', async () => {
  let up = false;
  const sw = shell(() => { if (!up) throw new TypeError('offline'); return ''; }, { [SHELL]: shellFiles('cached') });
  assert.equal(await (await sw.get('/drive/viewer/')).text(), 'cached');
  assert.equal((await sw.get('/drive/viewer/NotoSansThai-Regular.otf')).status, 404);
  assert.equal((await sw.get('/drive/viewer/', 'HEAD')).status, 404, 'a HEAD is not answered with the cached body');
  up = true;
  for (const path of ['/drive/', '/drive/viewer/']) {
    assert.equal((await sw.get(path, 'HEAD')).status, 200);
    await Promise.all(sw.waits);
    assert.equal(sw.stores.get(SHELL).get(path), 'cached');
  }
});

function builder() {
  const events = {};
  const self = {
    addEventListener(type, handler) { events[type] = handler; },
    location: { origin: 'https://example.test' }, registration: { scope: 'https://example.test/build/' },
  };
  new Function('self', 'setInterval', 'clearInterval', read('web/build/sw.js'))(self, () => 1, () => {});
  return {
    register(size) {
      const messages = [];
      const port = { postMessage(message) { messages.push(message); } };
      events.message({ data: { type: 'register', id: 'id', filename: 'map.zim', size }, ports: [port] });
      return { messages, send(data) { port.onmessage({ data }); } };
    },
    start() {
      let response;
      events.fetch({ request: new Request('https://example.test/build/__dl/id'), respondWith(r) { response = r; } });
      return response;
    },
  };
}

test('a cancelled download ignores a chunk already queued on its message port', async () => {
  const sw = builder();
  const stream = sw.register(2);
  await sw.start().body.cancel();
  stream.send({ type: 'chunk', chunk: Uint8Array.of(1) });
  stream.send({ type: 'end' });
  assert.deepEqual(stream.messages.map((m) => m.type).filter((t) => t !== 'pulled'), ['registered', 'started', 'cancelled']);
  assert.equal(sw.start().status, 404);
});

test('a short stream fails instead of reporting drained', async () => {
  const sw = builder();
  const stream = sw.register(2);
  const response = sw.start();
  stream.send({ type: 'chunk', chunk: Uint8Array.of(1) });
  stream.send({ type: 'end' });
  await assert.rejects(response.arrayBuffer(), /length/);
  assert.ok(stream.messages.some((m) => m.type === 'cancelled'));
  assert.ok(!stream.messages.some((m) => m.type === 'drained'));
});

test('a complete stream reports drained once even when end is replayed', async () => {
  const sw = builder();
  const stream = sw.register(2);
  const response = sw.start();
  stream.send({ type: 'chunk', chunk: Uint8Array.of(1, 2) });
  stream.send({ type: 'end' });
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2));
  stream.send({ type: 'end' });
  assert.equal(stream.messages.filter((m) => m.type === 'drained').length, 1);
});

test('assembly rejects inconsistent plans before opening a sink and still accepts an exact plan', async () => {
  const { createHash, webcrypto } = await import('node:crypto');
  const { performance } = await import('node:perf_hooks');
  const base = Uint8Array.of(1, 2);
  const sha = createHash('sha256').update(base).digest('hex');
  const md5 = createHash('md5').update(base).digest('hex');
  const messages = [];
  let opened = false;
  const worker = new Function('importScripts', 'SZFetch', 'hashwasm', 'crypto', 'performance', 'postMessage',
    'let onmessage;\n' + read('web/build/assembler-worker.js') + '\nreturn onmessage;')(
    () => {}, { newNet: () => ({}), pct: () => null }, {
      async createMD5() {
        let bytes = Buffer.alloc(0);
        return {
          init() {},
          save() { return bytes; },
          load(state) { bytes = state; },
          update(data) { bytes = Buffer.concat([bytes, data]); },
          digest(format) {
            const result = createHash('md5').update(bytes).digest();
            return format === 'binary' ? result : result.toString(format);
          },
        };
      },
    }, webcrypto, performance, (msg) => messages.push(msg));
  const request = {
    cmd: 'run', proto: 7, sink: 'fsa', baseFile: new Blob([base]),
    handle: {
      async createWritable() {
        opened = true;
        return { async write() {}, async close() {}, async abort() {} };
      },
    },
    recipe: {
      format: 'streetzim-recipe/2', size: 18, md5,
      base: { size: 2, chunk: 2, sha256: [sha] }, packs: {},
      segments: [{ src: 'base', off: 0, len: 2 }, { src: 'md5' }],
    },
  };
  for (const [recipe, error] of [
    [{ ...request.recipe, size: 19 }, /size/],
    [{ ...request.recipe, segments: [{ src: 'base', off: 1, len: 2 }, { src: 'md5' }] }, /outside/],
    [{ ...request.recipe, base: { size: 2, chunk: Infinity, sha256: [] } }, /invalid source or chunk size/],
  ]) {
    await worker({ data: { ...request, recipe } });
    const { result } = messages.pop();
    assert.equal(result.ok, false);
    assert.match(result.error, error);
    assert.equal(opened, false);
  }
  await worker({ data: request });
  const { result } = messages.pop();
  assert.equal(result.ok, true);
  assert.equal(result.written, 18);
  assert.equal(opened, true);
});

test('a streaming preview rejects ranges from a changed remote ZIM until reopened', async () => {
  const self = {};
  let etag = '"version-a"';
  let total = 8;
  const fetchRange = async (_url, { headers }) => {
    const [start, end] = headers.Range.slice(6).split('-').map(Number);
    return new Response(new Uint8Array(end - start + 1), { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${total}`, ETag: etag,
    } });
  };
  new Function('self', 'fetch', read('web/drive/zim-reader.js'))(self, fetchRange);
  for (const change of [() => { etag = '"version-b"'; }, () => { total = 12; }]) {
    etag = '"version-a"'; total = 8;
    const source = new self.StreetZimHttpSource('https://example.test/map.zim', { blockSize: 4 });
    await source.open();
    change();
    await assert.rejects(source.openRange(4, 7), (e) => e.status === 409 && /changed/.test(e.message));
    await assert.rejects(source.slice(0, 2).arrayBuffer(), /changed/);
    const reopened = new self.StreetZimHttpSource('https://example.test/map.zim', { blockSize: 4 });
    await reopened.open();
    assert.equal((await reopened.slice(0, 2).arrayBuffer()).byteLength, 2);
  }
});
