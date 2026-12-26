// StreetZim Drive — service worker.
//
// Role: turn the Firebase-hosted /drive/ PWA into a fully offline viewer
// backed by whichever .zim file the user picks. Responsibilities:
//   1. Precache the viewer shell (HTML + MapLibre JS/CSS) on install.
//   2. Intercept fetches from /drive/viewer/* and serve them either from
//      the shell cache (known static assets) or from the user's local
//      ZIM via ZimReader.
//   3. Keep the ZIM Blob — or, for the online preview, the URL it is
//      streamed from by range requests — in IndexedDB so it survives SW
//      termination and re-launches.
//
// After install + ZIM pick, the app works with zero network requests.

importScripts('./fzstd.js', './zim-reader.js');

// Cache generation. scripts/sync-drive-viewer.sh (the firebase predeploy
// hook) rewrites the stamp on every deploy from the shell asset hashes
// (or from cloud/deploy_pwa.sh's git stamp via STAMP_OVERRIDE), so a
// changed viewer always produces a new precache and the old one is
// dropped on activate. Keep the 'streetzim-drive-shell-' prefix — the
// activate handler only deletes caches carrying it.
const SHELL_CACHE = 'streetzim-drive-shell-b3ddba0666';

// One name per file: the names a page also goes by (viewer/index.html,
// viewer/places.html) are looked up under these (shellKey).
const SHELL_URLS = [
  './',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './preview-config.js',
  './preview-items.js',
  './viewer/',
  // The clean URL the viewer navigates to (Firebase cleanUrls +
  // trailingSlash), not places.html, which redirects to it.
  './viewer/places/',
  './viewer/routing-worker.js',
  './viewer/maplibre-gl.js',
  './viewer/maplibre-gl.css',
  // MapLibre 5, for engines MapLibre 6 cannot run in: precached too, or
  // such an engine offline after a deploy (which clears the old shell
  // cache) would fall through to MapLibre 6 and get no map.
  './viewer/maplibre-gl-legacy.js'
];

// The viewer's page and scripts are made for each other: they are cached
// from one deploy, or not at all (storeShell, shellResponse).
const VIEWER_URLS = SHELL_URLS.filter((url) => url.startsWith('./viewer/'));

const SHELL_PREFIX = 'streetzim-drive-shell-';

// Files in /drive/viewer/ that are always part of the shell, never
// the ZIM. Everything else under /drive/viewer/ is ZIM content.
// Firebase Hosting's `cleanUrls: true` redirects `places.html` →
// `places` (no extension), so we list both — otherwise the SW
// intercepts the redirected URL and tries to serve `places` from
// the ZIM, which 404s as "Not in ZIM: places".
const VIEWER_SHELL_NAMES = new Set([
  '',
  'index', 'index.html',
  'places', 'places.html',
  'maplibre-gl.js', 'maplibre-gl.css',
  // MapLibre 5 for engines MapLibre 6 cannot run in (the viewer's loader
  // asks for it there); maps built before 2026-11 do not carry it.
  'maplibre-gl-legacy.js',
  // Routing worker source — served from Firebase for the PWA shell and
  // embedded directly in rebuilt ZIMs for native Kiwix.
  'routing-worker.js',
]);

// The Noto Sans script fonts the viewer's style names in its font-faces
// (part 130 SZ_SCRIPT_FONTS). Shell files too: maps built before 2026-11
// lack them, and the site's copies draw those maps' Indian-script labels.
const SCRIPT_FONT = /^NotoSans[A-Za-z]+-Regular\.otf$/;

// ---------- IndexedDB helpers (no dependency) ----------

const DB_NAME = 'streetzim-drive';
const DB_VERSION = 1;
const DB_STORE = 'zim';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function inStore(mode, action) {
  const db = await openDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, mode);
      let result;
      try { result = action(tx.objectStore(DB_STORE)); }
      catch (error) { tx.abort(); reject(error); return; }
      tx.oncomplete = () => {
        try { resolve(result()); } catch (error) { reject(error); }
      };
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

const revisionOf = (req) => req.result ? req.result.value : null;
const readRevision = () => inStore('readonly', (store) => {
  const req = store.get('revision');
  return () => revisionOf(req);
});

const readCurrent = () => inStore('readonly', (store) => {
  const current = store.get('current'), revision = store.get('revision');
  return () => ({ rec: current.result || null, revision: revisionOf(revision) });
});

function writeSelection(record, expectedRevision) {
  const revision = String(crypto.getRandomValues(new Uint32Array(4)));
  return inStore('readwrite', (store) => {
    const current = store.get('revision');
    let superseded = false;
    current.onsuccess = () => {
      superseded = expectedRevision !== undefined && revisionOf(current) !== expectedRevision;
      if (superseded) return;
      store.put({ id: 'revision', value: revision });
      if (record) store.put(record);
      else store.delete('current');
    };
    return () => {
      if (superseded) throw new Error('Map selection was superseded');
      return revision;
    };
  });
}

// ---------- ZIM reader (lazy singleton) ----------

let selection = null;  // Promise<{rec, reader, session?, error?}>
let selectionVersion = 0;
let commits = Promise.resolve();

function commitSelection(version, action) {
  const next = commits.then(() => {
    if (version !== null && version !== selectionVersion) throw new Error('Map selection was superseded');
    return action();
  });
  commits = next.catch(() => {});
  return next;
}

// A record holds either a File/Blob picked on /drive/ or the URL of a
// ZIM to stream through HTTP range requests (the online preview of the
// archive.org-hosted regions — docs/online-preview.md). Both end up as
// the same ZimReader; only the byte source differs.
// A File opened "this session only": the reader reads slices straight out
// of the File, so nothing is copied. iPhone Safari will not store an 11 GB
// ZIM in IndexedDB at any price, but it will happily read one off disk --
// the copy exists for persistence across reloads, not for reading.
// Lost when the worker is terminated; the picker says so.
async function openReader(rec) {
  let source = rec.blob;
  if (rec.url) {
    source = new self.StreetZimHttpSource(rec.url);
    await source.open();
  }
  const r = new self.StreetZimReader(source);
  await r.open();
  return r;
}

// Any valid ZIM opens (Wikipedia, an old build); only one with a
// map-config.json is a map the viewer can show. Refusing here, before a
// record is stored, beats a "ZIM loaded" card whose Open viewer bounces
// straight back.
async function requireMap(r, what) {
  const cfg = await r.findEntry('map-config.json');
  if (!cfg) throw new Error((what || 'this ZIM') + ' is not a StreetZim map (no map-config.json)');
}

function getSelection(current) {
  if (selection) return selection;
  const pending = (async () => {
    let rec = null, revision = null;
    try {
      ({ rec, revision } = await (current || readCurrent()));
      if (!rec || !(rec.blob || rec.url)) return { rec: null, reader: null, revision };
      return { rec, reader: await openReader(rec), revision };
    } catch (error) {
      // Retry the next open, while keeping this reply's record and error
      // together. A newer commit may already have replaced this snapshot.
      if (selection === pending) selection = null;
      return { rec, reader: null, revision, error };
    }
  })();
  selection = pending;
  return pending;
}

async function statusSelection() {
  const pending = getSelection();
  const snapshot = await pending;
  // Recover if the picker committed a file but closed before notifying
  // the worker. Content reads can still share the in-memory reader.
  if (!snapshot.error) {
    const revision = await readRevision().catch(() => snapshot.revision);
    if (selection !== pending) return getSelection();
    if (revision !== snapshot.revision) {
      selection = null;
      return getSelection();
    }
  }
  return snapshot;
}

async function getReader() {
  const { reader, error } = await getSelection();
  if (error) throw error;
  if (reader && reader.file && reader.file.sourceChanged) throw reader.file.sourceChanged;
  return reader;
}

// ---------- Lifecycle ----------

// Wrap a fetched response in a fresh Response object before caching.
// Firebase's `cleanUrls: true` means `/drive/viewer/places.html` → 301
// `/drive/viewer/places`. A plain fetch(url, redirect:'follow') returns a
// Response whose `.redirected === true`. iOS Safari refuses to use any
// such response for a *navigation* ("Response served by service worker
// has redirections"), so we rebuild the Response from the body + status
// + headers — the manual constructor has no redirect chain, which iOS
// accepts. We keep `redirect: 'follow'` so the body is still the final
// clean-URL content.
async function cleanBody(response) {
  const body = await response.blob();
  const init = { status: response.status, statusText: response.statusText, headers: response.headers };
  return () => new Response(body, init);      // a put uses its Response up
}

// The path a shell file is cached under: one, whichever of its names was
// asked for, and without the query (?debug=1, ?bust=<ts>), so no file is
// stored twice.
function shellKey(url) {
  const path = new URL(url, location.href).pathname;
  return path.replace(/\/index(?:\.html)?\/?$/, '/').replace(/\/places(?:\.html)?$/, '/places/');
}

// This generation's cache, then the earlier ones, newest first (the Cache
// API lists them in the order they were made). The earlier ones are gone
// after activate, except for files this one could not get.
async function shellCaches() {
  const older = (await caches.keys()).filter((n) => n.startsWith(SHELL_PREFIX) && n !== SHELL_CACHE);
  return [SHELL_CACHE, ...older.reverse()];
}

// The cached copy of a shell file and the cache it came from, or null.
// `only`: look in that cache alone.
async function shellMatch(url, only) {
  for (const name of only ? [only] : await shellCaches()) {
    const res = await (await caches.open(name)).match(shellKey(url));
    if (res) return { res, name };
  }
  return null;
}

// Which of these caches is the first to hold all of the viewer's files; -1:
// none does.
async function wholeViewer(stores) {
  for (let i = 0; i < stores.length; i++) {
    const hits = await Promise.all(VIEWER_URLS.map((url) => stores[i].match(url)));
    if (hits.every(Boolean)) return i;
  }
  return -1;
}

// Store what an install fetched ({ url, fresh }, without `fresh` where that
// failed). `stores`: the new generation's cache, then the earlier ones,
// newest first. With the storage full the earlier ones give way: first the
// second names older workers stored pages under, then the old copy of
// whatever is stored anew. Never the old copy of something still to be
// stored: Chromium frees a deleted entry's room only once nothing holds it,
// so the new one may not fit even then, and nothing could be put back.
const SHELL_TWINS = ['./index.html', './viewer/index.html', './viewer/places.html'];
async function storeShell(stores, files) {
  const [cache, ...older] = stores;
  const drop = (from, urls) => Promise.all(from.map((c) => Promise.all(urls.map((url) => c.delete(url).catch(() => {})))));
  const stored = [];
  let full = false;
  const put = async (f) => {
    try { await cache.put(f.url, f.fresh()); return true; }
    catch (err) {
      console.warn('[sw] not stored', f.url, err);
      if (full) return false;
      full = true;
      await drop(older, [...SHELL_TWINS, ...stored]);
      return put(f);
    }
  };
  const keep = async (urls) => {
    stored.push(...urls);
    if (full) await drop(older, urls);
  };
  const viewer = files.filter((f) => VIEWER_URLS.includes(f.url));
  for (const f of files) {
    if (f.fresh && !viewer.includes(f) && await put(f)) await keep([f.url]);
  }
  // The viewer's files: all of them, or none where some cache has them all.
  const whole = await wholeViewer(stores);
  let ok = viewer.every((f) => f.fresh);
  for (const f of viewer) {
    if (!ok && whole >= 0) break;
    if (!f.fresh || !(await put(f))) ok = false;
  }
  if (ok) await keep(VIEWER_URLS);
  else if (whole > 0) await drop(stores.slice(0, whole), VIEWER_URLS);
}

// Every install ends with all the shell files at hand, each the newest that
// could be had (the viewer's as one): what cannot be fetched or stored stays
// in the earlier generation's cache, where shellMatch finds it and activate
// leaves it. So
// an update met on a bad connection or a full disk costs nothing offline,
// and need not fail, which would download all of this again at every
// navigation.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const stores = await Promise.all((await shellCaches()).map((n) => caches.open(n)));
    const files = await Promise.all(SHELL_URLS.map(async (url) => {
      try {
        // HTML/manifest: bypass the HTTP cache outright (a prior deploy
        // can leave a stale copy in Safari's disk cache). Scripts and
        // styles: revalidate — a 304 lets the ~1 MB MapLibre bundle come
        // from the HTTP cache instead of being downloaded again on every
        // deploy, which mattered on cellular.
        const res = await fetch(url, { cache: /\.(js|css)$/.test(url) ? 'no-cache' : 'reload' });
        if (!res || !res.ok) throw new Error('status ' + (res && res.status));
        return { url, fresh: await cleanBody(res) };
      } catch (err) {
        console.warn('[sw] skip', url, err);
        return { url };
      }
    }));
    await storeShell(stores, files);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // caches.keys() is origin-wide, not scope-wide — only touch our
    // own generations so another worker on this origin keeps its data.
    // Of the earlier ones only the files no newer one has are left.
    const have = new Set();
    for (const name of await shellCaches()) {
      const cache = await caches.open(name);
      const kept = new Set();
      for (const url of SHELL_URLS) {
        const key = shellKey(url);
        if (!have.has(key) && await cache.match(key)) { have.add(key); kept.add(key); }
      }
      if (name === SHELL_CACHE) continue;
      if (!kept.size) { await caches.delete(name); continue; }
      for (const req of await cache.keys()) {
        if (!kept.has(new URL(req.url).pathname)) await cache.delete(req);
      }
    }
    await self.clients.claim();
  })());
});

// ---------- Messages from the page ----------

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  event.waitUntil((async () => {
    let reply = { ok: true };
    try {
      if (msg.type === 'set-zim') {
        const version = ++selectionVersion;
        await commits;
        // The page's answer from `peek`, when it asked before removing that
        // map: one saved since, in another tab, was not asked about.
        const expectedRevision = msg.revision !== undefined ? msg.revision : await readRevision();
        // Validate BEFORE persisting. Writing first meant a non-ZIM
        // (or truncated) file stuck as `current`: every request then
        // 500'd and the picker hid the Remove button because status
        // reported "not loaded", so the user couldn't clear it.
        // `url` streams the ZIM by range requests instead of reading a
        // local Blob; `sourceUrl` is the human-facing origin of those
        // bytes (the archive.org download link) when `url` is a proxy.
        let rec;
        if (msg.url) {
          if (!/^https?:\/\//i.test(String(msg.url))) {
            throw new Error('set-zim: url must be http(s)');
          }
          rec = { id: 'current', url: String(msg.url),
                  sourceUrl: String(msg.sourceUrl || msg.url),
                  name: msg.name || 'zim', addedAt: Date.now() };
        } else {
          rec = { id: 'current', blob: msg.blob,
                  name: msg.name || 'zim', addedAt: Date.now() };
        }
        const r = await openReader(rec);
        await requireMap(r, rec.name);
        const sessionOnly = !!msg.session && !msg.url;
        await commitSelection(version, async () => {
          // A session selection replaces the saved map only after its
          // deletion commits. A failed mutation leaves the old selection.
          const revision = await writeSelection(sessionOnly ? null : rec, expectedRevision);
          selection = Promise.resolve({ rec, reader: r, session: sessionOnly, revision });
        });
        reply.info = r.info;
        reply.source = rec.url ? 'url' : 'file';
        reply.session = sessionOnly;
      } else if (msg.type === 'check-zim') {
        // Validate a File without persisting it. The picker then writes
        // the record itself: a window has no event time limit, whereas
        // Chromium ends a service-worker message event after five
        // minutes — which copying a multi-GB file on a phone exceeds.
        const revision = await readRevision();
        const r = new self.StreetZimReader(msg.blob);
        await r.open();
        await requireMap(r, msg.name);
        reply.info = r.info;
        reply.revision = revision;
      } else if (msg.type === 'reload-zim') {
        // The page put a new `current` record in IndexedDB.
        let pending;
        await commitSelection(null, async () => {
          const current = await readCurrent();
          if (msg.pickId && (!current.rec || current.rec.pickId !== msg.pickId ||
              current.revision !== msg.pickId)) throw new Error('Map selection was superseded');
          selection = null;
          pending = getSelection(current);
        });
        const { rec, reader, error } = await pending;
        if (error) throw error;
        if (selection !== pending) {
          throw new Error('Map selection was superseded');
        }
        if (!reader) throw new Error('no ZIM record to open');
        reply.info = reader.info;
        reply.source = rec.url ? 'url' : 'file';
      } else if (msg.type === 'ping') {
        // The viewer's preview banner every few seconds: bytes moved so
        // far from the memoised reader, no IndexedDB round trip, and
        // enough activity to keep the worker from being idle-killed.
        const r = selection ? (await selection).reader : null;
        reply.loaded = !!r;
        reply.stats = (r && r.file && r.file.stats) ? r.file.stats : null;
        reply.cache = r ? r.cacheStats : null;
        reply.sw = Object.assign({}, swStats);
      } else if (msg.type === 'peek') {
        // What is selected, without opening it: the picker asks before a
        // link replaces a saved map, and `status` would first reconnect a
        // streamed one, up to a minute when its server does not answer. A
        // session-only map has no record, only the worker's selection.
        let { rec, revision } = await readCurrent();
        let session = false;
        if (!rec && selection) ({ rec, session } = await selection);
        reply.present = !!rec;
        reply.source = rec ? (rec.url ? 'url' : 'file') : null;
        reply.name = (rec && rec.name) || null;
        reply.url = rec && rec.url ? (rec.sourceUrl || rec.url) : null;
        reply.session = !!session;
        reply.revision = revision;
      } else if (msg.type === 'clear-zim') {
        const version = ++selectionVersion;
        await commitSelection(version, async () => {
          const revision = await writeSelection(null);
          selection = Promise.resolve({ rec: null, reader: null, revision });
        });
      } else if (msg.type === 'status') {
        const { rec, reader, session, error } = await statusSelection();
        const openError = error || (reader && reader.file && reader.file.sourceChanged);
        const r = openError ? null : reader;
        reply.info = r ? r.info : null;
        // Why the record could not be opened (QuotaExceededError,
        // NotReadableError, HTTP 404 from archive.org…) so the picker
        // can say so instead of guessing.
        reply.openError = openError ? String(openError.message || openError) : null;
        reply.loaded = !!r;
        // `present` ≠ `loaded`: a persisted File handle can stop being
        // readable later (file moved / edited on disk). The picker uses
        // this to keep the Remove button available so the user can
        // clear a record that no longer opens.
        reply.present = !!rec;
        reply.name = (rec && rec.name) || null;
        reply.session = !!session;
        reply.source = rec ? (rec.url ? 'url' : 'file') : null;
        reply.url = rec && rec.url ? (rec.sourceUrl || rec.url) : null;
        reply.sizeBytes = r ? r.size : null;
        reply.stats = (r && r.file && r.file.stats) ? r.file.stats : null;
        reply.cache = r ? r.cacheStats : null;
        reply.sw = Object.assign({}, swStats);
      } else {
        reply = { ok: false, error: 'unknown message type' };
      }
    } catch (err) {
      reply = { ok: false, error: String(err && err.message || err) };
    }
    if (event.ports && event.ports[0]) event.ports[0].postMessage(reply);
  })());
});

// ---------- Fetch interception ----------

// "bytes=start-end" (end optional) against a `total`-byte body →
// {start, end} inclusive, 416 for a start past the end, or null when the
// header is absent/invalid and the whole body should be sent.
// RFC 7233 §2.1: an explicit last-byte-pos < first-byte-pos makes the
// whole Range header syntactically invalid → ignore it (full 200). The
// open-ended form "bytes=N-" has no last-byte-pos, so that rule cannot
// apply to it; a start past the end is a genuine 416 in both forms.
function parseRange(range, total) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
  if (!m) return null;
  const start = parseInt(m[1], 10);
  if (isNaN(start)) return null;
  const last = m[2] ? parseInt(m[2], 10) : total - 1;
  if (m[2] && last < start) return null;
  if (start >= total) return 416;
  return { start, end: Math.min(last, total - 1) };
}

function notSatisfiable(total) {
  return new Response(null, {
    status: 416,
    statusText: 'Range Not Satisfiable',
    headers: { 'Content-Range': 'bytes */' + total }
  });
}

function rangeResponse(data, range, mime) {
  const r = parseRange(range, data.byteLength);
  if (r === null) return null;
  if (r === 416) return notSatisfiable(data.byteLength);
  const start = r.start, end = r.end;
  const slice = data.subarray(start, end + 1);
  return new Response(slice, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': mime,
      'Content-Length': String(slice.byteLength),
      'Content-Range': 'bytes ' + start + '-' + (start + slice.byteLength - 1) + '/' + data.byteLength,
      'Accept-Ranges': 'bytes'
    }
  });
}

function okResponse(data, mime) {
  return new Response(data, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(data.byteLength),
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes'
    }
  });
}

function notFound(path) {
  return new Response('Not in ZIM: ' + path, {
    status: 404,
    headers: { 'Content-Type': 'text/plain' }
  });
}

function noZim() {
  return new Response('No ZIM loaded', {
    status: 503,
    headers: { 'Content-Type': 'text/plain' }
  });
}

// The viewer probes for both the v10+ spatial layout and the v8/v9
// monolithic layout, expecting one to be absent. Returning 404 for
// the missing variant is *correct* but the browser surfaces it as
// "Failed to load resource" in the console even though the JS
// handles the .ok=false path. Map known-optional probes to
// 204 No Content + X-Streetzim-Absent header — quiet, and the JS
// already treats !ok || empty body as "fall back".
const OPTIONAL_PROBE_PATHS = new Set([
  'routing-data/graph-cells-index.bin',
  'routing-data/graph.bin',
  'routing-data/graph-chunk-manifest.json',
  'routing-data/graph-geoms.bin',
  'routing-data/graph-geoms-chunk-manifest.json',
]);

// Wikipedia articles open by a full-page navigation from the map. A Home
// Screen web app on iOS has no browser chrome, so an article opened there
// was a dead end. ZIMs built since 2026-09 carry their own "Back to map"
// bar (cloud/wiki_articles.py); for older ones the PWA adds the same bar
// here, and in both cases the link becomes the absolute viewer URL —
// `../index.html` would be answered by Firebase with a redirect, which
// iOS refuses for a navigation served through a service worker.
// The bar's words in the map's language (map-config "language"), one
// entry per viewer UI table (resources/viewer/i18n/<lang>.json;
// tests/sw_back_bar_js.test.mjs keeps them in step). English, and a
// language without an entry, keep the words the build writes.
const BACK_TO_MAP = {
  af: 'Terug na die kaart',
  am: 'ወደ ካርታው ተመለስ',
  ar: 'العودة إلى الخريطة',
  as: 'মানচিত্ৰলৈ উভতি যাওক',
  av: 'Картаялде тӀадбуссине',
  az: 'Xəritəyə qayıt',
  bg: 'Назад към картата',
  bi: 'Gobak long map',
  bn: 'মানচিত্রে ফিরুন',
  bs: 'Nazad na mapu',
  ca: 'Torna al mapa',
  ce: 'Карте юхадерза',
  cs: 'Zpět na mapu',
  cy: 'Yn ôl i’r map',
  da: 'Tilbage til kortet',
  de: 'Zurück zur Karte',
  din: 'Dhuk në map',
  el: 'Επιστροφή στον χάρτη',
  es: 'Volver al mapa',
  et: 'Tagasi kaardile',
  eu: 'Itzuli mapara',
  fa: 'بازگشت به نقشه',
  ff: 'Rutto e kartal',
  fi: 'Takaisin karttaan',
  fj: 'Lesu ki na mape',
  fr: 'Retour à la carte',
  fy: 'Werom nei de kaart',
  ga: 'Ar ais chuig an léarscáil',
  gl: 'Volver ao mapa',
  glk: 'نقشه ره واگردستن',
  gu: 'નકશા પર પાછા જાઓ',
  ha: 'Koma taswira',
  haw: 'Hoʻi i ka palapala ʻāina',
  he: 'חזרה למפה',
  hi: 'मानचित्र पर लौटें',
  hif: 'Naksa pe waapas jao',
  hr: 'Natrag na kartu',
  ht: 'Tounen sou kat la',
  hu: 'Vissza a térképhez',
  hy: 'Վերադառնալ քարտեզին',
  id: 'Kembali ke peta',
  ig: 'Laghachi na maapụ',
  is: 'Aftur á kortið',
  it: 'Torna alla mappa',
  ja: '地図に戻る',
  jam: 'Go bak a di map',
  jv: 'Bali menyang peta',
  ka: 'რუკაზე დაბრუნება',
  kab: 'Uɣal ɣer tkarḍa',
  kg: 'Vutuka ku kalati',
  kn: 'ನಕ್ಷೆಗೆ ಹಿಂತಿರುಗಿ',
  ko: '지도로 돌아가기',
  ku: 'Vegere nexşeyê',
  lb: 'Zréck op d’Kaart',
  ln: 'Zonga na kárte',
  lt: 'Atgal į žemėlapį',
  lv: 'Atpakaļ uz karti',
  mk: 'Назад кон мапата',
  ml: 'മാപ്പിലേക്ക് മടങ്ങുക',
  mr: 'नकाशावर परत जा',
  ms: 'Kembali ke peta',
  mt: 'Lura għall-mappa',
  my: 'မြေပုံသို့ ပြန်သွားရန်',
  mzn: 'نقشه ره برگردستن',
  ne: 'नक्सामा फर्कनुहोस्',
  nl: 'Terug naar de kaart',
  no: 'Tilbake til kartet',
  ny: 'Bwererani ku mapu',
  om: 'Gara kaartaatti deebi\'i',
  or: 'ମାନଚିତ୍ରକୁ ଫେରନ୍ତୁ',
  pa: 'ਨਕਸ਼ੇ ਉੱਤੇ ਵਾਪਸ ਜਾਓ',
  pap: 'Bolbe na e mapa',
  pcm: 'Go bak to di map',
  pl: 'Wróć do mapy',
  pt: 'Voltar ao mapa',
  rm: 'Enavos a la charta',
  ro: 'Înapoi la hartă',
  ru: 'Назад к карте',
  sc: 'Torra a sa mapa',
  sg: 'Kîri na kârâte',
  sk: 'Späť na mapu',
  sl: 'Nazaj na zemljevid',
  sn: 'Dzokera kumepu',
  so: 'Ku noqo khariidadda',
  sq: 'Kthehu te harta',
  sr: 'Назад на мапу',
  su: 'Balik deui ka peta',
  sv: 'Tillbaka till kartan',
  sw: 'Rudi kwenye ramani',
  ta: 'வரைபடத்துக்குத் திரும்பு',
  te: 'మ్యాప్‌కు తిరిగి వెళ్లు',
  th: 'กลับไปที่แผนที่',
  ti: 'ናብ ካርታ ተመለስ',
  tl: 'Bumalik sa mapa',
  tpi: 'Go bek long map',
  tr: 'Haritaya dön',
  ty: 'Hoʻi i te hōhoʻa fenua',
  uk: 'Назад до карти',
  ur: 'نقشے پر واپس جائیں',
  vi: 'Quay lại bản đồ',
  xh: 'Buyela kwimaphu',
  yo: 'Padà sí máàpù',
  zgh: 'ⴰⵖⵓⵍ ⵖⵔ ⵜⴽⴰⵔⴹⴰ',
  zh: '返回地图',
  zu: 'Buyela emephini',
};
// Right-to-left: the words in their own direction, the arrow pointing
// back toward the line's start, which is on the right.
const BACK_TO_MAP_RTL = { ar: 1, fa: 1, he: 1, glk: 1, mzn: 1, ur: 1 };
// A language without words of its own takes another its readers read, as
// the viewer does (runtime.js SZ_UI_FALLBACK): Swiss German, German.
const BACK_TO_MAP_FALLBACK = { gsw: 'de' };
const BACK_TO_MAP_EN = '&#8592; Back to map';
function backToMapText(lang) {
  const l = typeof lang === 'string' ? lang.toLowerCase() : '';
  let b = BACK_TO_MAP[l] ? l : l.split('-')[0];
  if (!BACK_TO_MAP[b] && BACK_TO_MAP_FALLBACK[b]) b = BACK_TO_MAP_FALLBACK[b];
  const t = BACK_TO_MAP[b];
  if (!t) return BACK_TO_MAP_EN;
  return BACK_TO_MAP_RTL[b] ? '<span dir="rtl">&#8594; ' + t + '</span>' : '&#8592; ' + t;
}
function backBarHtml(lang) {
  return '<nav class="sz-back"><a href="/drive/viewer/" ' +
    'onclick="if(history.length>1){history.back();return false}">' +
    backToMapText(lang) + '</a></nav>';
}
const BACK_BAR_CSS =
  '<link rel="icon" href="data:,">' +   // no /favicon.ico probe (404 noise)
  '<style>.sz-back{position:sticky;top:0;z-index:1;background:#fff;' +
  'margin:-1em -1em .5em;padding:calc(.3em + env(safe-area-inset-top,0px)) 1em .3em;' +
  'border-bottom:1px solid #eee}.sz-back a{display:inline-flex;align-items:center;' +
  'min-height:44px;color:#2563eb;font-weight:600;text-decoration:none}</style>';

const WIKI_ARTICLE_PATH = /^(?:~w\/[^/]+\/)?wiki-article\//;
// `lang`: the map's language (mapLanguage), for the bar's words.
function withBackToMap(data, lang) {
  let html;
  try { html = new TextDecoder('utf-8').decode(data); } catch (e) { return data; }
  if (html.indexOf('class="sz-back"') >= 0) {
    // Any depth: a pack's article sits three levels below index.html
    // (~w/<xx>/wiki-article/), and a title with slashes deeper still. A
    // view stamped after the file name (#map=…) is kept.
    html = html.replace(/(<nav class="sz-back"><a href=")(?:\.\.\/)+index\.html(#[^"]*)?"/,
                        (m, open, frag) => open + '/drive/viewer/' + (frag || '') + '"');
    // The script that words the bar where there is no worker (Kiwix):
    // done below, and ZIM_PAGE_CSP would refuse it with a console error.
    html = html.replace(/(<\/nav>)<script src="(?:\.\.\/)+sz-back\.js"><\/script>/, '$1');
    // The build writes the words in English. The link's attributes are
    // quoted and its onclick holds a '>' (history.length>1).
    const words = backToMapText(lang);
    if (words !== BACK_TO_MAP_EN) {
      html = html.replace(/(<nav class="sz-back"><a (?:[^>"]|"[^"]*")*>)&#8592; Back to map(<\/a>)/,
                          (m, open, close) => open + words + close);
    }
  } else {
    html = html.replace(/<\/head>/i, BACK_BAR_CSS + '</head>')
               .replace(/<body\b[^>]*>/i, (m) => m + backBarHtml(lang));
  }
  return new TextEncoder().encode(html);
}

// The map's language, read once per opened ZIM from its map-config.json;
// '' when it has none or it cannot be read.
const mapLanguages = new WeakMap();
function mapLanguage(reader) {
  let p = mapLanguages.get(reader);
  if (!p) {
    p = reader.findEntry('map-config.json')
      .then((e) => (e ? reader.readEntry(e) : null))
      .then((got) => {
        if (!got) return '';
        const cfg = JSON.parse(new TextDecoder('utf-8').decode(got.data));
        return cfg && typeof cfg.language === 'string' ? cfg.language : '';
      })
      .catch(() => '');
    mapLanguages.set(reader, p);
  }
  return p;
}

// Entries at least this big that sit in a raw (uncompressed) cluster are
// streamed straight from the file or the network instead of being read
// into the worker's memory first. Which entries are raw is the builders'
// call: cloud/repackage_zim.py and cloud/swap_viewer_rust.py store
// routing-data/graph.bin and any routing item of 200 MB or more
// uncompressed, and zstd-compress the rest — a compressed cluster has to
// be decoded whole, so a 100 MB routing chunk still passes through
// memory (once, and it is not cached). Lowering that builder threshold
// to this one would let the streaming path carry every big routing item
// (docs/mobile-browser-review.md, "What remains").
const STREAM_MIN_BYTES = 4 * 1024 * 1024;

// Reads of the same path in flight at once share one read: the cells
// index is requested by the main thread and the worker together on
// older viewers.
const inflightEntryReads = new WeakMap();   // reader → (lookupPath → entry read)

// Counters the tests read through `status`/`ping` — the memory claims
// ("streamed, not buffered"; "one read for concurrent requests") are
// not observable from a page any other way.
const swStats = { streamed: 0, dedupedReads: 0, notices: 0, lastNotice: null };

// Tell open viewer pages that the streamed source is failing (archive.org
// 5xx, the proxy's daily quota, no network — or, `permanent`, a 4xx that
// no retry will fix), so the preview banner can say so instead of tiles
// silently not arriving. One notice per status per 30 s.
let lastUpstreamNotice = 0, lastUpstreamStatus = null;
function notifyUpstreamTrouble(err, event) {
  const status = (err && err.status) || 0;
  const now = Date.now();
  if (status === lastUpstreamStatus && now - lastUpstreamNotice < 30000) return;
  lastUpstreamNotice = now;
  lastUpstreamStatus = status;
  swStats.notices++;
  swStats.lastNotice = status + ' ' + String(err && err.message || err).slice(0, 120);
  const p = self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then((clients) => {
      for (const c of clients) {
        c.postMessage({ type: 'streetzim-upstream', status,
                        permanent: !!(err && err.permanent),
                        message: String(err && err.message || err) });
      }
    }).catch(() => {});
  // Keep the worker alive until the notice is out; without this a worker
  // with nothing else pending can be torn down first.
  if (event) { try { event.waitUntil(p); } catch (e) {} }
}

async function streamRaw(reader, span, mime, request, event) {
  const total = span.length;
  let start = 0, end = total - 1, status = 200;
  const r = parseRange(request.headers.get('range'), total);
  if (r === 416) return notSatisfiable(total);
  if (r) { start = r.start; end = r.end; status = 206; }
  const headers = {
    'Content-Type': mime,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache'
  };
  if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
  const src = reader.file;
  // A corrupt offset table, or a file truncated on disk after the pick:
  // Blob.slice would clamp silently and the declared Content-Length go
  // unmet; the buffered path throws for the same case.
  if (span.offset + span.length > src.size) {
    throw new Error('ZimReader: blob ' + span.offset + '+' + span.length + ' past the end of the file (' + src.size + ')');
  }
  if (src.remote) {
    // A verified 206 whose body has not been read: hand its native
    // stream on untouched, so the browser pipes it past the worker's
    // thread. A drop after the headers reaches the page as a failed
    // body read (which it retries); the next request the worker opens
    // against a dead origin raises the banner note.
    const res = await src.openRange(span.offset + start, span.offset + end);
    swStats.streamed++;
    return new Response(res.body, { status, headers });
  }
  // A Blob body streams from disk as the page reads it; nothing is
  // materialised in the worker.
  swStats.streamed++;
  return new Response(src.slice(span.offset + start, span.offset + end + 1), { status, headers });
}

// The ZIM's pages (articles, search pages) open on the site's own origin,
// and need no script: the policy keeps one in the ZIM from running as the
// site. The hash is the "Back to map" link's onclick (backBarHtml and
// cloud/wiki_articles.py), the only script let through; where a browser does
// not know 'unsafe-hashes' the link is a plain one. Scripts the viewer
// itself loads from a ZIM (the sign reader) are not pages and not covered.
const ZIM_PAGE_CSP = "script-src 'unsafe-hashes' 'sha256-2gn0NGQsJ93LhPHs9oO8vSE9rK3VdALqi8Q0YplYjI4='; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'";
function isPage(request, mime) {
  return request.mode === 'navigate' || /^[^;]*(?:html|xml)/i.test(mime || '');
}

async function serveFromZim(viewerPath, request, event) {
  const res = await zimResponse(viewerPath, request, event);
  if (isPage(request, res.headers.get('Content-Type'))) res.headers.set('Content-Security-Policy', ZIM_PAGE_CSP);
  return res;
}

async function zimResponse(viewerPath, request, event) {
  try {
    const reader = await getReader();
    if (!reader) return noZim();
    // Percent-decode so paths with special chars (e.g. wiki-article titles
    // like "AT%26T_Park" or "Foo_%28Bar%29") match the raw ZIM entry path.
    let lookupPath = viewerPath;
    try { lookupPath = decodeURIComponent(viewerPath); } catch (e) {}
    lookupPath = self.StreetZimReader.normalizePath(lookupPath);
    const entry = await reader.findEntry(lookupPath);
    if (!entry) {
      if (OPTIONAL_PROBE_PATHS.has(viewerPath)) {
        // Tried 204 No Content; Chromium fires both response(204) AND
        // requestfailed(net::ERR_ABORTED) for null-body 204s, which
        // makes Puppeteer (and devtools panel) flag it as a failure.
        // 200 OK + empty body + X-Streetzim-Absent header is quiet
        // and lets the JS detect "absent" via the header.
        return new Response('', {
          status: 200,
          statusText: 'OK',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': '0',
            'X-Streetzim-Absent': '1'
          }
        });
      }
      return notFound(viewerPath);
    }
    // The base's articles (wiki-article/<Title>) and a Wikipedia pack's
    // (~w/<xx>/wiki-article/<Title>, docs/language-matrix-prototype.md).
    const isArticle = WIKI_ARTICLE_PATH.test(lookupPath) && /^text\/html/i.test(entry.mime);
    if (!isArticle) {
      const span = await reader.rawBlobSpan(entry.cluster, entry.blob);
      if (span && span.length >= STREAM_MIN_BYTES) {
        // `await`, not a bare `return`: a promise returned from inside
        // the try block would skip the catch below, and an origin outage
        // while the range was being opened came back to the page as a
        // network failure instead of the 503 + notice it is meant to
        // get.
        return await streamRaw(reader, span, entry.mime, request, event);
      }
    }
    let reads = inflightEntryReads.get(reader);
    if (!reads) {
      reads = new Map();
      inflightEntryReads.set(reader, reads);
    }
    let read = reads.get(lookupPath);
    if (read) swStats.dedupedReads++;
    if (!read) {
      read = reader.readEntry(entry);
      reads.set(lookupPath, read);
      read.then(() => {}, () => {}).then(() => {
        reads.delete(lookupPath);
      });
    }
    const got = await read;
    if (isArticle) return okResponse(withBackToMap(got.data, await mapLanguage(reader)), got.mime);
    const range = request.headers.get('range');
    if (range) {
      const rr = rangeResponse(got.data, range, got.mime);
      if (rr) return rr;
    }
    return okResponse(got.data, got.mime);
  } catch (err) {
    console.error('[sw] ZIM lookup failed for', viewerPath, err);
    const message = String(err && err.message || err);
    if (err && err.upstream) {
      // The streamed source, not the ZIM, and it may come back (network,
      // 5xx, the proxy's 429): say so and ask for a retry.
      notifyUpstreamTrouble(err, event);
      return new Response('Upstream error: ' + message, {
        status: 503,
        headers: {
          'Content-Type': 'text/plain',
          'Retry-After': '30',
          'X-Streetzim-Upstream': String(err.status || 'network')
        }
      });
    }
    if (err && err.status) {
      // A 4xx from the origin (the file was renamed or removed, the
      // proxy refused the item): no retry will change it, so no
      // Retry-After, and the notice says to pick the map again.
      err.permanent = true;
      notifyUpstreamTrouble(err, event);
      return new Response('Upstream error: ' + message, {
        status: 502,
        headers: { 'Content-Type': 'text/plain', 'X-Streetzim-Upstream': String(err.status) }
      });
    }
    return new Response('ZIM error: ' + message, {
      status: 500,
      headers: { 'Content-Type': 'text/plain' }
    });
  }
}

// A shell file (the picker, the viewer, its scripts) — NETWORK-FIRST.
// Stale cached HTML/JS was the 2026-04-25 frustration: deploys were live
// on Firebase but users saw old bundles for an indefinite window because
// the SW served the cache. Network-first means: when online, you ALWAYS
// see the current deploy. The cache answers when the network fails — or
// has not begun to answer after SHELL_WAIT_MS: a phone on hotel Wi-Fi or
// one bar holds a connection open for minutes, and the app is meant to
// work without any. The late answer still goes into the cache.
//
// A page is a chain of such files (the HTML, then its scripts, then what
// they load; one page may lead to the next), each with a wait of its own;
// for a minute after one was overdue the others get SHELL_WAIT_AGAIN_MS,
// until any answer arrives.
const SHELL_WAIT_MS = 5000;
const SHELL_WAIT_AGAIN_MS = 1000;
const SHELL_WAIT_OWN_MS = 30000;        // for a page's own deploy's scripts (cachedPages)
let overdueAt = -Infinity;
// Resolves when a shell request that starts now has waited long enough;
// `stop` ends the clock.
function shellDeadline(own) {
  let timer;
  const wait = own ? SHELL_WAIT_OWN_MS
    : Date.now() - overdueAt < 60000 ? SHELL_WAIT_AGAIN_MS : SHELL_WAIT_MS;
  const passed = new Promise((resolve) => {
    timer = setTimeout(() => { overdueAt = Date.now(); resolve(); }, wait);
  });
  return { passed, stop() { clearTimeout(timer); } };
}

// Pages whose HTML came from a cache (client id → its name). Their scripts
// and styles come from that cache too, in so far as it has them: the
// connection may be back by then, and an old page should not run a newer
// deploy's scripts. This covers a page while it loads; the list is gone
// once this worker stops or a newer one takes over, and what the page asks
// for after that is network-first again. A reload is a new client.
// The reverse, name '': a page of another deploy than the cache's. Its
// scripts are waited for longer; the cache's are for when the network fails.
const cachedPages = new Map();
function pinPage(id, name) {
  if (!id) return;
  cachedPages.set(id, name);
  if (cachedPages.size > 50) cachedPages.delete(cachedPages.keys().next().value);
}

async function keptViewerFile(key) {
  const stores = await Promise.all((await shellCaches()).map((n) => caches.open(n)));
  if (await stores[0].match(key) || await wholeViewer(stores) >= 0) return true;
  // Nothing of this generation yet: the old files, though not all, are of
  // one deploy.
  const ours = await Promise.all(VIEWER_URLS.map((url) => stores[0].match(url)));
  return !ours.some(Boolean) && !!(await shellMatch(key));
}

function shellResponse(event, missing) {
  const req = event.request;
  let hit = null;
  // GET only, here and below: a HEAD answer has no body to keep, and a
  // cached one would come with a body.
  const cached = async (only) => {
    if (req.method === 'GET') hit = await shellMatch(req.url, only).catch(() => null);
    return hit && hit.res;
  };
  // 'no-cache' (not 'no-store'): still revalidates with Firebase on
  // every load so a deploy is visible immediately, but a 304 lets
  // the ~1.5 MB of MapLibre JS/CSS come from the HTTP cache instead
  // of being re-downloaded on every launch.
  const net = fetch(req, { cache: 'no-cache' });
  // Keep the SW alive until the cache write lands, and never let a failed
  // put surface as an unhandled rejection. Registered now, not when the
  // answer arrives: by then the cached copy may have settled the event,
  // and an engine refuses waitUntil on a settled one. A viewer file is left
  // to the next install where this generation has it, or an earlier cache
  // has the whole viewer, or all there is: this one may be of another deploy
  // than its neighbours. Else the offline viewer is new files beside old ones
  // (an install that lost one, with no whole set to keep), and this repairs it.
  const stored = net.then(async (res) => {
    overdueAt = -Infinity;
    if (!res || !res.ok || req.method !== 'GET') return undefined;
    const key = shellKey(req.url), copy = res.clone();
    if (VIEWER_URLS.some((url) => shellKey(url) === key) && await keptViewerFile(key)) {
      // Or it is all kept for nobody. Not awaited: it settles only when
      // the page's half is cancelled too.
      if (copy.body) copy.body.cancel().catch(() => {});
      return undefined;
    }
    const fresh = await cleanBody(copy);
    return (await caches.open(SHELL_CACHE)).put(key, fresh());
  }).catch(() => {});
  try { event.waitUntil(stored); } catch (_) {}
  const from = req.mode === 'navigate' ? undefined : cachedPages.get(event.clientId);
  const orCached = (answer) => answer.catch(async () => (await cached()) || missing());
  const networkFirst = () => {
    const deadline = shellDeadline(from === '');
    const overdue = deadline.passed.then(() => cached()).then((res) => res || net);
    overdue.catch(() => {});
    return orCached(Promise.race([net, overdue])).finally(deadline.stop);
  };
  if (req.mode === 'navigate') {
    return networkFirst().then(async (res) => {
      if (hit && res === hit.res) pinPage(event.resultingClientId, hit.name);
      else if (res.type !== 'opaqueredirect') {   // /viewer/index.html → /viewer/: asked for next
        const kept = await shellMatch(req.url).catch(() => null);
        const tag = kept && kept.res.headers.get('ETag');
        if (!tag || tag !== res.headers.get('ETag')) pinPage(event.resultingClientId, '');
      }
      return res;
    });
  }
  return from ? cached(from).then((res) => res || networkFirst()) : networkFirst();
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // HEAD is answered like GET without the body, so a probe of a ZIM path
  // sees the entry's status and headers rather than the host's 404 page.
  if (req.method !== 'GET' && req.method !== 'HEAD') return;

  const url = new URL(req.url);

  // Only intercept within our own scope. Firebase assets outside /drive/
  // (e.g. analytics for web/index.html) fall through to the network.
  if (url.origin !== location.origin) return;
  if (!url.pathname.startsWith('/drive/')) return;

  // Viewer scope: /drive/viewer/*
  const viewerPrefix = '/drive/viewer/';
  if (url.pathname === viewerPrefix || url.pathname.startsWith(viewerPrefix)) {
    const rest = url.pathname.slice(viewerPrefix.length);
    const firstSegment = rest.split('/')[0] || '';
    // Firebase cleanUrls + trailingSlash:true canonicalizes
    // `places.html` to `places/` (with trailing slash). Treat that
    // as the same shell asset as the un-slashed name — strip a
    // single trailing slash before deciding shell vs ZIM data.
    const restNoSlash = rest.endsWith('/') ? rest.slice(0, -1) : rest;
    if ((VIEWER_SHELL_NAMES.has(firstSegment) || SCRIPT_FONT.test(firstSegment)) &&
        !restNoSlash.includes('/')) {
      event.respondWith(shellResponse(event, () => notFound(rest)));
      return;
    }
    // Data path — serve from ZIM.
    event.respondWith(req.method === 'HEAD'
      ? serveFromZim(rest, req, event).then((r) => {
          if (r.body) { try { r.body.cancel(); } catch (e) {} }
          return new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
        })
      : serveFromZim(rest, req, event));
    return;
  }

  // build-info.js must never be cached — it's the "am I on the fresh
  // deploy?" indicator. Network-first, no cache; no answer in time counts
  // as offline (a page is not "loaded" while this script is on its way).
  if (url.pathname === '/drive/build-info.js') {
    const deadline = shellDeadline();
    event.respondWith(Promise.race([
      fetch(req, { cache: 'no-store' }),
      deadline.passed.then(() => { throw new Error('no answer'); })
    ]).catch(() =>
      new Response('/* offline */', {
        status: 200,
        headers: { 'Content-Type': 'text/javascript' }
      })
    ).finally(deadline.stop));
    return;
  }

  // Picker page + shell, the same way.
  event.respondWith(shellResponse(event, () => notFound(url.pathname)));
});
