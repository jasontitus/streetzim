// The /drive/ picker's flows in Chromium, against a synthetic ZIM served
// by scripts/serve-web-local.py (docs/mobile-browser-review.md §A4, §A5,
// §B5):
//   - a local pick is validated, checked against the storage estimate,
//     written to IndexedDB from the page, opened by the worker, and the
//     page moves on to the viewer;
//   - a pick bigger than the free quota opens without a durable copy, but
//     never removes a saved map without asking;
//   - ?zim= does not auto-stream under Data Saver, but Stream still does;
//   - ?zim= never replaces a map picked from the device by itself: the same
//     file is opened (also with another viewer's code or a browser's "(1)"
//     in its name), another waits for Stream (a streamed map is replaced);
//   - a saved stream whose server does not answer: its name and Remove are
//     there at once;
//   - ?zim= of a streetzim-* item that is not one of the project's is refused;
//   - an installed (standalone) launch forwards to the viewer when a ZIM
//     is loaded, and ?picker=1 keeps the picker;
//   - the viewer's "could not open" bounce reason is shown once.
//
//   node tests/test_picker.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { buildZim, pattern } from './lib/synthetic_zim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SITE_PORT || 8792);

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  try {
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, 'chrome-linux', 'chrome');
      if (/^chromium-\d+$/.test(d) && fs.existsSync(p)) return p;
    }
  } catch (e) {}
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}
function waitForPort(port, ms = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    (function tick() {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(); });
      s.once('error', () => { s.destroy(); Date.now() - t0 > ms ? reject(new Error('port ' + port)) : setTimeout(tick, 150); });
    })();
  });
}

async function main() {
  const entries = [
    { path: 'map-config.json', mime: 'application/json', cluster: 0,
      data: Buffer.from('{"name":"synthetic","center":[-77.03,38.9],"zoom":10,"minZoom":8,"maxZoom":14,"buildDate":"2026-09-18"}') },
    { path: 'small/a.bin', mime: 'application/octet-stream', data: pattern(3000, 1), cluster: 0 },
  ];
  const zim = buildZim(entries, [{ extended: false }]);
  // A perfectly valid ZIM that is not a map: must be refused before storing.
  const notMap = buildZim([{ path: 'A/index.html', mime: 'text/html', data: Buffer.from('<p>hi</p>'), cluster: 0 }], [{ extended: false }]);
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'szpick-'));
  fs.cpSync(path.join(ROOT, 'web', 'drive'), path.join(siteDir, 'drive'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'drive', 'preview-config.js'), 'window.STREETZIM_PREVIEW_PROXY = "";\n');
  const zimPath = path.join(siteDir, 'synthetic.zim');
  fs.writeFileSync(zimPath, zim);
  fs.writeFileSync(path.join(siteDir, 'other.zim'), zim);
  const notMapPath = path.join(siteDir, 'notmap.zim');
  fs.writeFileSync(notMapPath, notMap);
  // A server left behind by an earlier run would answer with stale files.
  await new Promise((resolve, reject) => {
    const probe = net.connect(PORT, '127.0.0.1');
    probe.once('connect', () => { probe.destroy(); reject(new Error('port ' + PORT + ' is already in use: stop that server or set SITE_PORT')); });
    probe.once('error', () => { probe.destroy(); resolve(); });
  });
  const site = spawn('python3', [path.join(ROOT, 'scripts/serve-web-local.py'), String(PORT), siteDir], { stdio: 'ignore' });
  const origin = 'http://127.0.0.1:' + PORT;
  let failures = 0;
  const check = (name, fn) => Promise.resolve().then(fn).then(
    () => console.log('  [PASS] ' + name),
    (e) => { failures++; console.log('  [FAIL] ' + name + ' — ' + (e && e.stack || e)); });
  const browser = await puppeteer.launch({
    headless: process.env.HEADFUL !== '1',
    executablePath: findChrome(),
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
    protocolTimeout: 300_000,
  });
  // Each scenario gets its own context: fresh worker, IndexedDB, storage.
  async function scenario(name, init, fn) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.on('pageerror', (err) => { failures++; console.log('  [FAIL] pageerror in ' + name + ': ' + err.message + ' @ ' + page.url()); });
    if (init) await page.evaluateOnNewDocument(init);
    await check(name, () => fn(page));
    await context.close();
  }
  const status = (page) => page.evaluate(() => ({
    title: document.getElementById('status-title').textContent,
    msg: document.getElementById('status').textContent,
    url: location.pathname + location.search,
  }));
  const ready = async (page, q) => {
    await page.goto(origin + '/drive/' + (q || ''), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15000 })
      .catch(async () => { await page.reload({ waitUntil: 'domcontentloaded' }); });
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15000 });
    await page.waitForFunction(() => !/Checking|Initializing|Starting up/.test(document.getElementById('status-title').textContent), { timeout: 20000 });
  };
  const ask = (page, msg) => page.evaluate((m) => new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    navigator.serviceWorker.controller.postMessage(m, [ch.port2]);
  }), msg);
  // The picker's own path on every mobile browser: no showOpenFilePicker
  // (the scenarios below delete it — headless Chromium's never settles),
  // so the hidden <input type=file> is armed; uploadFile then fires its
  // change event.
  const noFsAccess = 'delete window.showOpenFilePicker;';
  const pick = async (page, file) => {
    await page.evaluate(() => document.getElementById('pick-btn').click());
    await page.waitForFunction(() => typeof document.getElementById('file-fallback').onchange === 'function', { timeout: 10000 });
    await (await page.$('#file-fallback')).uploadFile(file || zimPath);
  };

  try {
    await waitForPort(PORT);
    console.log('picker at ' + origin + '/drive/');

    await scenario('local pick: validated, stored from the page, opened, on to the viewer', noFsAccess, async (page) => {
      await ready(page);
      assert.equal((await status(page)).title, 'No ZIM loaded');
      await pick(page);
      await page.waitForFunction(() => document.getElementById('status-title').textContent === 'ZIM loaded', { timeout: 60000 });
      const st = await status(page);
      assert.match(st.msg, /synthetic\.zim/);
      await page.waitForFunction(() => location.pathname === '/drive/viewer/', { timeout: 15000 });
      await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15000 });
      const r = await ask(page, { type: 'status' });
      assert.equal(r.source, 'file');
      assert.equal(r.name, 'synthetic.zim');
      assert.equal(r.loaded, true);
    });

    await scenario('a pick bigger than the free quota is opened for the session only', noFsAccess + `
      Object.defineProperty(navigator, 'storage', { value: {
        estimate: () => Promise.resolve({ quota: 4096, usage: 1024 }),
        persist: () => Promise.resolve(false),
      } });`, async (page) => {
      await ready(page);
      await pick(page);
      await page.waitForFunction(() => document.getElementById('status-title')?.textContent === 'Map open (not saved)', { timeout: 30000 });
      const st = await status(page);
      assert.match(st.msg, /opened directly from your device/);
      await page.waitForFunction(() => location.pathname === '/drive/viewer/', { timeout: 15000 });
      const r = await ask(page, { type: 'status' });
      assert.deepEqual([r.present, r.loaded, r.session], [true, true, true]);
    });

    await scenario('clear during file validation prevents a late page-side save', noFsAccess, async (page) => {
      await ready(page);
      await page.evaluate(() => {
        const post = ServiceWorker.prototype.postMessage;
        ServiceWorker.prototype.postMessage = function(msg, transfer) {
          if (msg.type !== 'check-zim') return post.call(this, msg, transfer);
          const channel = new MessageChannel();
          channel.port1.onmessage = (e) => {
            window.releaseCheck = () => transfer[0].postMessage(e.data);
          };
          post.call(this, msg, [channel.port2]);
        };
      });
      await pick(page);
      await page.waitForFunction(() => typeof window.releaseCheck === 'function');
      assert.ok((await ask(page, { type: 'clear-zim' })).ok);
      await page.evaluate(() => window.releaseCheck());
      await page.waitForFunction(() => /superseded/.test(document.getElementById('status')?.textContent || ''));
      assert.equal((await ask(page, { type: 'status' })).present, false);
      assert.equal(new URL(page.url()).pathname, '/drive/');
    });

    await scenario('?zim= under Data Saver waits for Stream; Stream then works',
      "Object.defineProperty(navigator, 'connection', { value: { saveData: true, effectiveType: '3g' } });",
      async (page) => {
      await ready(page, '?zim=' + encodeURIComponent(origin + '/synthetic.zim'));
      await page.waitForFunction(() => /Data Saver/.test(document.getElementById('status-title').textContent), { timeout: 20000 });
      await new Promise((r) => setTimeout(r, 1500));
      const st = await status(page);
      assert.equal(st.url.split('?')[0], '/drive/', 'must not have moved on');
      assert.equal(await page.$eval('#url-input', (i) => i.value), origin + '/synthetic.zim');
      let r = await ask(page, { type: 'status' });
      assert.equal(r.present, false, 'nothing streamed yet');
      await page.click('#url-form button[type=submit]');
      await page.waitForFunction(() => location.pathname === '/drive/viewer/', { timeout: 30000 });
      await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15000 });
      r = await ask(page, { type: 'status' });
      assert.equal(r.source, 'url');
    });

    const titled = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.getElementById('status-title')?.textContent || ''), { timeout: 30000 }, re.source)
      .catch(async (e) => { throw new Error(e.message + ' — ' + page.url() + ' ' + JSON.stringify(await status(page).catch(() => null))); });
    const inViewer = async (page) => {
      await page.waitForFunction(() => location.pathname === '/drive/viewer/', { timeout: 30000 });
      await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 15000 });
    };
    const link = (name) => '?zim=' + encodeURIComponent(origin + '/' + name);

    await scenario('a pick there is no room for asks before it removes the saved map', noFsAccess, async (page) => {
      const asked = [];
      let answer = false;
      page.on('dialog', (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });
      await ready(page);
      await pick(page);
      await inViewer(page);
      const room = (quota) => page.evaluate((q) => Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: () => Promise.resolve({ quota: q, usage: q - 1 }), persist: () => Promise.resolve(false) } }), quota);
      const other = path.join(siteDir, 'other.zim');
      // Declined: the saved map is still there, in a new worker too.
      await ready(page, '?picker=1');
      await room(zim.length);
      await pick(page, other);
      await titled(page, /^ZIM loaded$/);
      assert.equal(asked.length, 1);
      assert.match(asked[0], /^Remove your saved copy of synthetic\.zim\?[^]*other\.zim/);
      assert.doesNotMatch(asked[0], /To save the new map/);
      assert.equal(new URL(page.url()).pathname, '/drive/');
      let r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.session, r.loaded], ['synthetic.zim', false, true]);
      // It would fit without the saved one: says how to save it.
      await room(1e9);
      await pick(page, other);
      await page.waitForFunction(() => !document.getElementById('pick-btn').disabled);
      assert.match(asked[1], /To save the new map instead, press Cancel, then Remove/);
      // Agreed: opened for the session. The next needs no question.
      answer = true;
      await pick(page, other);
      await inViewer(page);
      r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.session], ['other.zim', true]);
      await ready(page, '?picker=1');
      await room(zim.length);
      await pick(page);
      await inViewer(page);
      assert.deepEqual([asked.length, (await ask(page, { type: 'status' })).name], [3, 'synthetic.zim']);
    });

    await scenario('a yes to removing one map does not remove another, saved in a second tab meanwhile', noFsAccess, async (page) => {
      await ready(page);
      await pick(page);
      await inViewer(page);
      await ready(page, '?picker=1');
      await page.evaluate((n) => Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: () => Promise.resolve({ quota: n, usage: n }), persist: () => Promise.resolve(false) } }), zim.length);
      const later = path.join(siteDir, 'later.zim'), other = path.join(siteDir, 'other.zim');
      fs.writeFileSync(later, zim);
      fs.writeFileSync(other, zim);
      const tab = await page.browserContext().newPage();
      await tab.evaluateOnNewDocument(noFsAccess);
      await ready(tab, '?picker=1');
      page.on('dialog', async (d) => {
        await pick(tab, later);
        await inViewer(tab);
        await page.bringToFront();                           // a tab behind draws no frames, and `titled` waits on them
        await d.accept();
      });
      await pick(page, other);
      await titled(page, /^Failed to open ZIM$|^Map open/);
      const r = await ask(tab, { type: 'peek' });
      assert.deepEqual([r.name, r.session], ['later.zim', false]);
      assert.match((await status(page)).msg, /another tab/);
      await tab.close();
    });

    await scenario('?zim= with a saved map: another file waits for Stream, the same one just opens', noFsAccess, async (page) => {
      await ready(page);
      await pick(page);
      await titled(page, /^ZIM loaded$/);
      await inViewer(page);
      await page.goto(origin + '/drive/' + link('other.zim'), { waitUntil: 'domcontentloaded' });
      await titled(page, /^Replace the map/);
      const st = await status(page);
      assert.match(st.msg, /other\.zim.*removes your saved copy of synthetic\.zim.*Open viewer/);
      assert.equal(await page.$eval('#status-card', (c) => c.getAttribute('aria-live')), 'polite', 'the question is read out');
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(await page.evaluate(() => location.pathname), '/drive/');
      let r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.source, r.loaded], ['synthetic.zim', 'file', true]);
      await page.goto(origin + '/drive/' + link('synthetic.zim'), { waitUntil: 'domcontentloaded' });
      await inViewer(page);
      r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.source, r.loaded], ['synthetic.zim', 'file', true], 'the saved copy, not a stream');
      await page.goto(origin + '/drive/' + link('other.zim'), { waitUntil: 'domcontentloaded' });
      await titled(page, /^Replace the map/);
      await page.click('#url-form button[type=submit]');
      await inViewer(page);
      r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.source], ['other.zim', 'url']);
      // A streamed map is only a URL: the next link replaces it unasked.
      await page.goto(origin + '/drive/' + link('synthetic.zim'), { waitUntil: 'domcontentloaded' });
      await inViewer(page);
      r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.source], ['synthetic.zim', 'url']);
    });

    await scenario('?zim= of an archive.org item that only looks like ours is refused', noFsAccess, async (page) => {
      const refused = async (zim) => {
        await page.goto(origin + '/drive/?zim=' + encodeURIComponent(zim), { waitUntil: 'domcontentloaded' });
        await titled(page, /^Can't stream that$/);
        return (await status(page)).msg;
      };
      for (const zim of ['https://archive.org/download/streetzim-evil/osm-evil-2026-01-01.zim', 'streetzim-evil']) {
        assert.match(await refused(zim), /streetzim-evil is not one of StreetZim's own maps/);
      }
      assert.equal((await ask(page, { type: 'status' })).present, false);
      // One of ours gets as far as the proxy, which this site has not got.
      assert.match(await refused('https://archive.org/download/streetzim-greece/osm-greece-2026-01-01.zim'), /not switched on/);
    });

    await scenario('?zim= of the same map with another viewer, or downloaded twice, opens the saved copy', noFsAccess, async (page) => {
      await ready(page);
      const saved = path.join(siteDir, 'osm-x-2026-10-26.v0a1b2c3d (1).zim');
      fs.writeFileSync(saved, zim);
      await pick(page, saved);
      await titled(page, /^ZIM loaded$/);
      await inViewer(page);
      for (const name of ['osm-x-2026-10-26.vdeadbeef.zim', 'osm-x-2026-10-26.zim']) {
        await page.goto(origin + '/drive/' + link(name), { waitUntil: 'domcontentloaded' });
        await inViewer(page);
        assert.equal((await ask(page, { type: 'status' })).source, 'file');
      }
      await page.goto(origin + '/drive/' + link('osm-x-2026-10-27.zim'), { waitUntil: 'domcontentloaded' });
      await titled(page, /^Replace the map/);
    });

    await scenario('a saved stream whose server is silent: named and removable at once', noFsAccess, async (page) => {
      let silent = false;
      const far = http.createServer((req, res) => {
        const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Range', 'Access-Control-Expose-Headers': 'Content-Range' };
        if (silent) return;
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        const b = Math.min(+m[2], zim.length - 1);
        res.writeHead(206, { ...cors, 'Content-Range': `bytes ${m[1]}-${b}/${zim.length}`, 'Content-Length': b - m[1] + 1 });
        res.end(zim.subarray(+m[1], b + 1));
      });
      await new Promise((r) => far.listen(0, '127.0.0.1', r));
      try {
        await ready(page, '?picker=1');
        const set = await ask(page, { type: 'set-zim', url: `http://127.0.0.1:${far.address().port}/far.zim`, name: 'far.zim' });
        assert.ok(set.ok, JSON.stringify(set));
        silent = true;
        const cdp = await page.createCDPSession();           // a new worker has to open it again
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        page.on('dialog', (d) => d.accept());
        await page.goto(origin + '/drive/?picker=1', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => /^Connecting/.test(document.getElementById('status-title').textContent) &&
          !document.getElementById('clear-btn').disabled, { timeout: 8000 })
          .catch(async () => { throw new Error('after 8 s: ' + JSON.stringify(await status(page))); });
        assert.match((await status(page)).msg, /far\.zim/);
        assert.equal(await page.$eval('#clear-btn', (b) => b.style.display), '');
        assert.equal(await page.$eval('#pick-btn', (b) => b.disabled), false);
        await page.click('#clear-btn');
        await titled(page, /^No ZIM loaded$/);
        far.closeAllConnections();                           // the first check ends now, and late
        far.close();
        await new Promise((r) => setTimeout(r, 12000));
        assert.equal((await status(page)).title, 'No ZIM loaded');
        assert.equal((await ask(page, { type: 'peek' })).present, false);
      } finally { far.closeAllConnections(); far.close(); }
    });

    await scenario('?zim= with a map open for the session, or a link that cannot be streamed, keeps it', noFsAccess + `
      Object.defineProperty(navigator, 'storage', { value: {
        estimate: () => Promise.resolve({ quota: 4096, usage: 1024 }), persist: () => Promise.resolve(false) } });`, async (page) => {
      await ready(page);
      await pick(page);
      await titled(page, /^Map open \(not saved\)$/);
      assert.match((await status(page)).msg, /switching to another app .* can close it/);
      await inViewer(page);
      await page.goto(origin + '/drive/' + link('other.zim'), { waitUntil: 'domcontentloaded' });
      await titled(page, /^Replace the map/);
      assert.match((await status(page)).msg, /have synthetic\.zim open from your device/);
      await page.goto(origin + '/drive/?zim=' + encodeURIComponent('https://elsewhere.test/a.zim'), { waitUntil: 'domcontentloaded' });
      await titled(page, /^Can't stream that$/);
      const r = await ask(page, { type: 'status' });
      assert.deepEqual([r.name, r.session, r.loaded], ['synthetic.zim', true, true]);
      assert.equal(await page.$eval('#open-btn', (b) => b.style.display), '');
    });

    await scenario('standalone launch forwards to a loaded map; ?picker=1 stays',
      "Object.defineProperty(navigator, 'standalone', { value: true });", async (page) => {
      await ready(page, '?picker=1');
      const set = await ask(page, { type: 'set-zim', url: origin + '/synthetic.zim', name: 'synthetic.zim' });
      assert.ok(set.ok, JSON.stringify(set));
      await page.goto(origin + '/drive/?picker=1', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.getElementById('status-title').textContent.indexOf('Streaming from') === 0, { timeout: 20000 });
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(await page.evaluate(() => location.pathname), '/drive/');
      await page.goto(origin + '/drive/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => location.pathname === '/drive/viewer/', { timeout: 20000 });
    });

    await scenario('a ZIM without map-config.json is refused before anything is stored', noFsAccess, async (page) => {
      await ready(page);
      await pick(page, notMapPath);
      await page.waitForFunction(() => document.getElementById('status-title').textContent === 'Failed to open ZIM', { timeout: 30000 })
        .catch(async (e) => { throw new Error(e.message + ' — ' + JSON.stringify(await status(page))); });
      const st = await status(page);
      assert.match(st.msg, /not a StreetZim map/);
      const r = await ask(page, { type: 'status' });
      assert.equal(r.present, false);
      const set = await ask(page, { type: 'set-zim', url: origin + '/notmap.zim', name: 'notmap.zim' });
      assert.equal(set.ok, false);
      assert.match(set.error, /not a StreetZim map/);
    });

    await scenario('standalone: a bounce reason suppresses the forward and hides Open viewer',
      "Object.defineProperty(navigator, 'standalone', { value: true });", async (page) => {
      await ready(page, '?picker=1');
      const set = await ask(page, { type: 'set-zim', url: origin + '/synthetic.zim', name: 'synthetic.zim' });
      assert.ok(set.ok, JSON.stringify(set));
      await page.evaluate(() => sessionStorage.setItem('streetzim_redirect_reason', 'zim-error'));
      await page.goto(origin + '/drive/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /could not be opened/.test(document.getElementById('status-title').textContent), { timeout: 20000 });
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(await page.evaluate(() => location.pathname), '/drive/');
      assert.equal(await page.$eval('#open-btn', (b) => b.style.display), 'none');
      assert.equal(await page.$eval('#clear-btn', (b) => b.style.display), '');
    });

    await scenario('the viewer\'s "could not open" bounce reason is shown once', null, async (page) => {
      await ready(page);
      await page.evaluate(() => sessionStorage.setItem('streetzim_redirect_reason', 'zim-error'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /could not be opened/.test(document.getElementById('status-title').textContent), { timeout: 20000 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.getElementById('status-title').textContent === 'No ZIM loaded', { timeout: 20000 });
      assert.equal(await page.evaluate(() => sessionStorage.getItem('streetzim_redirect_reason')), null);
    });
  } finally {
    await browser.close().catch(() => {});
    site.kill();
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
  console.log(failures ? '\n' + failures + ' FAILED' : '\nall passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
