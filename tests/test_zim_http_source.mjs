// StreetZimHttpSource — the Blob look-alike over HTTP Range requests that
// the online preview streams ZIMs through (web/drive/zim-reader.js).
//
//   node tests/test_zim_http_source.mjs [/path/to/some.zim]
//
// Serves a synthetic ZIM (raw 4-byte-offset cluster, raw 8-byte "extended"
// cluster, and a zstd cluster when Node has zstd) plus, when given, a real
// ZIM through scripts/serve-web-local.py, and checks that every entry read
// over HTTP is byte-identical to the Blob-backed reader, that raw clusters
// are read piecemeal, that requests coalesce, that a server which ignores
// Range is refused before it streams the whole file, and that a connection
// which goes silent (before or after the headers) is given up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_ZIM = process.argv[2] || process.env.ZIM_FILE || '';

// ---------- load the reader the way the service worker does ----------
function loadReader() {
  const ctx = { console, fetch, TextDecoder, DataView, Uint8Array, Map, Promise, setTimeout, clearTimeout, AbortController };
  ctx.self = ctx; ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/fzstd.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/zim-reader.js'), 'utf8'), ctx);
  return { Reader: ctx.StreetZimReader, HttpSource: ctx.StreetZimHttpSource };
}

import { buildZim, pattern } from './lib/synthetic_zim.mjs';

// ---------- servers ----------
function waitForPort(port, ms = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    (function tick() {
      fetch('http://127.0.0.1:' + port + '/', { method: 'HEAD' })
        .then(() => resolve())
        .catch(() => (Date.now() - t0 > ms ? reject(new Error('port ' + port + ' never came up')) : setTimeout(tick, 150)));
    })();
  });
}

async function main() {
  const { Reader, HttpSource } = loadReader();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'szhttp-'));
  const haveZstd = typeof zlib.zstdCompressSync === 'function';

  // Cluster 0: raw, 4-byte offsets, 8 blobs of 256 KiB → 2 MiB. Reading one
  // blob must not pull the whole cluster.
  // Cluster 1: raw, 8-byte "extended" offsets, many small blobs.
  // Cluster 2: zstd (skipped when Node lacks zstd; the real ZIM covers it).
  const entries = [];
  for (let i = 0; i < 8; i++) entries.push({ path: `big/${i}.bin`, mime: 'application/octet-stream', data: pattern(256 * 1024, 100 + i), cluster: 0 });
  for (let i = 0; i < 40; i++) entries.push({ path: `small/${String(i).padStart(3, '0')}.bin`, mime: 'application/octet-stream', data: pattern(3000 + i * 97, 500 + i), cluster: 1 });
  const specs = [{ extended: false }, { extended: true }];
  if (haveZstd) {
    for (let i = 0; i < 12; i++) entries.push({ path: `tiles/${i}.pbf`, mime: 'application/x-protobuf', data: Buffer.from(`tile ${i} `.repeat(500 + i)), cluster: 2 });
    specs.push({ zstd: true });
  }
  entries.push({ path: 'map-config.json', mime: 'application/json', data: Buffer.from('{"name":"synthetic"}'), cluster: 1 });
  const zim = buildZim(entries, specs);
  const synthPath = path.join(tmp, 'synthetic.zim');
  fs.writeFileSync(synthPath, zim);
  if (REAL_ZIM) fs.symlinkSync(path.resolve(REAL_ZIM), path.join(tmp, path.basename(REAL_ZIM)));

  const PORT = 8781, PLAIN = 8782;
  const rangeSrv = spawn('python3', [path.join(ROOT, 'scripts/serve-web-local.py'), String(PORT), tmp], { stdio: 'ignore' });
  // python -m http.server answers Range with a 200 + whole body: the case
  // the source must refuse.
  const plainSrv = spawn('python3', ['-m', 'http.server', '--bind', '127.0.0.1', String(PLAIN)], { cwd: tmp, stdio: 'ignore' });
  let failures = 0;
  const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('  [PASS] ' + name), (e) => { failures++; console.log('  [FAIL] ' + name + ' — ' + (e && e.stack || e)); });
  try {
    await waitForPort(PORT); await waitForPort(PLAIN);

    await check('synthetic ZIM opens over HTTP and via Blob identically', async () => {
      const src = new HttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`, { blockSize: 128 * 1024 });
      await src.open();
      assert.equal(src.size, zim.length);
      const http = new Reader(src); await http.open();
      const local = new Reader(await fs.openAsBlob(synthPath)); await local.open();
      assert.deepEqual(http.header, local.header);
      assert.deepEqual(http.mimeList, local.mimeList);
      const cfg = await http.read('map-config.json');
      assert.equal(new TextDecoder().decode(cfg.data), '{"name":"synthetic"}');
      for (const e of entries) {
        const a = await http.read(e.path), b = await local.read(e.path);
        assert.ok(a && b, 'missing ' + e.path);
        assert.equal(a.mime, e.mime);
        assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)) && Buffer.from(a.data).equals(Buffer.from(e.data)), 'bytes differ for ' + e.path);
      }
      assert.equal(await http.read('nope/none.bin'), null);
    });

    await check('raw cluster blobs are read piecemeal, not whole-cluster', async () => {
      const src = new HttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`, { blockSize: 128 * 1024 });
      await src.open();
      const r = new Reader(src); await r.open();
      const before = src.stats.bytes;
      const one = await r.read('big/5.bin');
      assert.equal(one.data.byteLength, 256 * 1024);
      const cost = src.stats.bytes - before;
      // One 256 KiB blob + offset table + dirent/pointer blocks ≪ the 2 MiB cluster.
      assert.ok(cost < 700 * 1024, 'read of one blob cost ' + cost + ' bytes');
      assert.ok(cost >= 256 * 1024, 'read of one blob cost only ' + cost + ' bytes');
      // A second blob from the same cluster reuses the cached offset table.
      const b2 = src.stats.bytes;
      await r.read('big/6.bin');
      assert.ok(src.stats.bytes - b2 <= 256 * 1024 + 128 * 1024, 'second blob cost ' + (src.stats.bytes - b2));
      // Small blobs in the extended cluster come out of a handful of blocks.
      const b3 = src.stats.bytes, q3 = src.stats.requests;
      for (let i = 0; i < 40; i++) await r.read(`small/${String(i).padStart(3, '0')}.bin`);
      assert.ok(src.stats.requests - q3 <= 6, '40 small reads took ' + (src.stats.requests - q3) + ' requests');
      assert.ok(src.stats.bytes - b3 <= 6 * 128 * 1024, '40 small reads pulled ' + (src.stats.bytes - b3) + ' bytes');
    });

    await check('concurrent lookups coalesce block fetches', async () => {
      const src = new HttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`, { blockSize: 64 * 1024 });
      await src.open();
      const r = new Reader(src); await r.open();
      const q0 = src.stats.requests;
      const all = await Promise.all(entries.filter((e) => e.path.startsWith('small/')).map((e) => r.read(e.path)));
      assert.ok(all.every(Boolean));
      const blocks = Math.ceil(zim.length / (64 * 1024));
      assert.ok(src.stats.requests - q0 <= blocks, `${src.stats.requests - q0} requests for ${blocks} blocks`);
    });

    await check('reads spanning block boundaries and exact-range reads', async () => {
      const src = new HttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`, { blockSize: 4096 });
      await src.open();
      const whole = zim;
      for (const [off, len] of [[4090, 20], [0, 4096], [4095, 4097], [8000, 100000], [zim.length - 5, 5]]) {
        const got = Buffer.from(await src.slice(off, off + len).arrayBuffer());
        assert.ok(got.equals(whole.subarray(off, off + len)), `slice ${off}+${len}`);
      }
      await assert.rejects(() => src.slice(zim.length - 2, zim.length + 2).arrayBuffer(), /out-of-range/);
    });

    await check('a server that ignores Range is refused before streaming the file', async () => {
      const src = new HttpSource(`http://127.0.0.1:${PLAIN}/synthetic.zim`);
      await assert.rejects(() => src.open(), (e) => /ignores Range/.test(e.message) && e.upstream === true);
      assert.equal(src.size, 0);
      assert.equal(src.stats.requests, 3, 'asked again twice, no more');
    });

    // A server whose answer to each range is scripted: `script(n, res, body)`
    // gets the n-th request (from 1); returning true means it was handled.
    async function scripted(script, run) {
      const seen = { requests: 0, closed: 0 };
      const srv = http.createServer((req, res) => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
        const a = +m[1], b = Math.min(+m[2], zim.length - 1);
        const headers = { 'Content-Range': `bytes ${a}-${b}/${zim.length}`, 'Content-Length': b - a + 1 };
        res.on('close', () => { if (!res.writableFinished) seen.closed++; });
        if (script(++seen.requests, res, zim.subarray(a, b + 1), headers)) return;
        res.writeHead(206, headers);
        res.end(zim.subarray(a, b + 1));
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      try { await run(`http://127.0.0.1:${srv.address().port}/s.zim`, seen); }
      finally { srv.closeAllConnections(); srv.close(); }
    }
    const within = (ms, p, what) => {
      let timer;
      return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error(what + ' still waiting after ' + ms + ' ms')), ms); })])
        .finally(() => clearTimeout(timer));
    };
    const BS = 64 * 1024;

    await check('a 200 to one range is not read, and the range is asked for again', async () => {
      await scripted((n, res) => {
        if (n !== 2) return false;
        res.writeHead(200, { 'Content-Length': 1e9 });     // the whole file, never ending
        res.write(Buffer.alloc(1000));
        return true;
      }, async (url, seen) => {
        const src = new HttpSource(url, { blockSize: BS });
        await src.open();
        const got = await within(8000, src.slice(BS, BS + 10).arrayBuffer(), 'the read');
        assert.ok(Buffer.from(got).equals(zim.subarray(BS, BS + 10)));
        assert.equal(seen.requests, 3);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(seen.closed, 1, 'the body of the 200 was cancelled');
      });
    });

    await check('no answer in stallMs: the connection is dropped and asked again, for everyone waiting on it', async () => {
      await scripted((n) => n === 2, async (url, seen) => {  // the 2nd request is never answered
        const src = new HttpSource(url, { blockSize: BS, stallMs: 200 });
        await src.open();
        const first = src.slice(BS, BS + 10).arrayBuffer();
        await new Promise((r) => setTimeout(r, 100));
        const joined = src.slice(BS + 20, BS + 30).arrayBuffer();   // the same block, in flight
        const [a, b] = await within(8000, Promise.all([first, joined]), 'the reads');
        assert.ok(Buffer.from(a).equals(zim.subarray(BS, BS + 10)));
        assert.ok(Buffer.from(b).equals(zim.subarray(BS + 20, BS + 30)));
        assert.equal(seen.requests, 3, 'one retry shared by both');
        assert.equal(seen.closed, 1, 'the silent connection was closed');
      });
    });

    await check('a server that never answers is upstream trouble, after two waits', async () => {
      await scripted((n) => n > 1, async (url, seen) => {
        const src = new HttpSource(url, { blockSize: BS, stallMs: 200 });
        await src.open();
        await assert.rejects(within(8000, src.slice(BS, BS + 10).arrayBuffer(), 'the read'),
                             (e) => e.upstream === true && /no answer/.test(e.message));
        assert.equal(seen.requests, 3);
        assert.equal(src.inflight.size, 0);
      });
    });

    await check('a download that stops half way is given up; the next read of the block starts afresh', async () => {
      for (const exact of [false, true]) {
        await scripted((n, res, body, headers) => {
          if (n !== 2) return false;
          res.writeHead(206, headers);
          res.write(body.subarray(0, body.length >> 1));
          return true;
        }, async (url, seen) => {
          const src = new HttpSource(url, { blockSize: BS, stallMs: 200 });
          await src.open();
          await assert.rejects(within(8000, src.slice(BS, BS + 1000, { exact }).arrayBuffer(), 'the read'),
                               (e) => e.upstream === true && /stopped/.test(e.message));
          assert.equal(src.inflight.size, 0, 'a failed read is not kept');
          const got = await within(8000, src.slice(BS, BS + 1000, { exact }).arrayBuffer(), 'the second read');
          assert.ok(Buffer.from(got).equals(zim.subarray(BS, BS + 1000)));
          await new Promise((r) => setTimeout(r, 50));
          assert.equal(seen.closed, 1, 'the stalled connection was closed');
        });
      }
    });

    // One link for everything: `queue` holds what each response still has to
    // send, and `serve` decides whose bytes go next.
    async function sharedLink(bytesPerTick, inTurn, run) {
      const queue = [];
      const tick = setInterval(() => {
        let left = bytesPerTick;
        while (left > 0 && queue.length) {
          const q = queue.shift();
          if (!q.head) { q.res.writeHead(206, q.headers); q.head = true; }
          const part = q.body.subarray(0, left);
          q.res.write(part);
          q.body = q.body.subarray(part.length);
          left -= part.length;
          if (!q.body.length) q.res.end();
          else if (inTurn) queue.unshift(q);          // this one to its end first
          else { queue.push(q); break; }
        }
      }, 20);
      try {
        await scripted((n, res, body, headers) => {
          if (n === 1) return false;                  // open()
          queue.push({ res, body, headers, head: false });
          return true;
        }, run);
      } finally { clearInterval(tick); }
    }

    await check('fourteen reads over one slow link all arrive, however long the last waits its turn', async () => {
      for (const inTurn of [true, false]) {
        await sharedLink(16384, inTurn, async (url, seen) => {
          const src = new HttpSource(url, { blockSize: BS, stallMs: 300 });
          await src.open();
          const t0 = Date.now();
          const reads = Array.from({ length: 14 }, (_, i) => src.slice(i * 100000, i * 100000 + 100000, { exact: true }).arrayBuffer());
          const got = await within(15000, Promise.all(reads), 'the reads');
          assert.ok(Date.now() - t0 > 3 * 300, 'the link was not slow enough to prove anything');
          got.forEach((g, i) => assert.ok(Buffer.from(g).equals(zim.subarray(i * 100000, i * 100000 + 100000))));
          assert.equal(seen.requests, 15, 'nothing was asked for twice');
          assert.equal(seen.closed, 0);
        });
      }
    });

    await check('a dead connection among live ones is given up in the end', async () => {
      await scripted((n) => n === 2, async (url, seen) => {
        assert.ok(2 * new HttpSource(url).deadMs + 1000 <= 300000, 'both attempts within what browsers let an event run');
        const src = new HttpSource(url, { blockSize: BS, stallMs: 200, deadMs: 700 });
        await src.open();
        const t0 = Date.now();
        const dead = src.slice(BS, BS + 10).arrayBuffer().then((b) => [b, Date.now() - t0]);
        let done = false;
        dead.then(() => { done = true; }, () => { done = true; });
        while (!done && Date.now() - t0 < 6000) {      // its neighbours keep arriving
          await src.slice(0, 100, { exact: true }).arrayBuffer();
          await new Promise((r) => setTimeout(r, 40));
        }
        const [got, ms] = await within(100, dead, 'the read');
        assert.ok(Buffer.from(got).equals(zim.subarray(BS, BS + 10)));
        assert.ok(ms >= 700, `given up after ${ms} ms although the source was alive`);
        assert.equal(seen.closed, 1);
      });
    });

    await check('a big body handed on unread counts as traffic, for as long as it may take within limits', async () => {
      await scripted((n, res, body, headers) => {
        if (n !== 3) return false;
        setTimeout(() => { res.writeHead(206, headers); res.end(body); }, 500);
        return true;
      }, async (url, seen) => {
        const src = new HttpSource(url, { blockSize: BS, stallMs: 200 });
        await src.open();
        const big = await src.openRange(0, 100000 - 1);           // 1 s at 100 KB/s
        const got = await within(5000, src.slice(BS, BS + 10).arrayBuffer(), 'the read');
        assert.ok(Buffer.from(got).equals(zim.subarray(BS, BS + 10)));
        assert.equal(seen.requests, 3, 'the read was not given up while the big one could be on the link');
        await big.body.cancel();
      });
      // It is over long before the reckoned time, and then the network dies.
      const zeros = 100 * 1024 * 1024;
      await scripted((n, res) => {
        if (n === 1) { res.writeHead(206, { 'Content-Range': `bytes 0-${BS - 1}/${zeros}` }); res.end(zim.subarray(0, BS)); return true; }
        if (n === 2) { res.writeHead(206, { 'Content-Range': `bytes 0-${zeros - 1}/${zeros}` }); res.end('early'); }
        return true;
      }, async (url) => {
        const src = new HttpSource(url, { blockSize: BS, stallMs: 200 });
        await src.open();
        await (await src.openRange(0, zeros - 1)).text();
        const t0 = Date.now();
        await assert.rejects(within(5000, src.slice(BS, BS + 10).arrayBuffer(), 'the read'), /no answer/);
        assert.ok(Date.now() - t0 < 2500, 'a dead network was waited for as long as the body might have taken');
      });
    });

    await check('more bytes than asked for is an error, and the rest is not downloaded', async () => {
      // A fake: Node's own server and client refuse a body past its length.
      const self = {};
      let cancelled = false, pulls = 0;
      new Function('self', 'fetch', fs.readFileSync(path.join(ROOT, 'web/drive/zim-reader.js'), 'utf8'))(self, async () => new Response(
        new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(30000)); }, cancel() { cancelled = true; } }),
        { status: 206, headers: { 'Content-Range': 'bytes 0-65535/1000000' } }));
      const src = new self.StreetZimHttpSource('https://x.test/a.zim', { blockSize: BS });
      await assert.rejects(within(3000, src.open(), 'open'), (e) => /more than the 65536 bytes/.test(e.message) && e.upstream === true);
      assert.ok(cancelled && pulls < 10);
    });

    await check('a range answered 200 is asked for again past the browser cache, others are not', async () => {
      const self = {}, modes = [];
      new Function('self', 'fetch', fs.readFileSync(path.join(ROOT, 'web/drive/zim-reader.js'), 'utf8'))(self, async (url, init) => {
        modes.push(init.cache);
        return modes.length === 1 ? new Response('whole', { status: 200 }) : new Response(new Uint8Array(100), {
          status: 206, headers: { 'Content-Range': 'bytes 0-99/100' } });
      });
      const src = new self.StreetZimHttpSource('https://x.test/a.zim', { blockSize: 100 });
      await src.open();
      assert.deepEqual(modes, [undefined, 'reload']);
    });

    await check('slow is not stalled: a body longer than stallMs in all, with no long pause, arrives', async () => {
      await scripted((n, res, body, headers) => {
        if (n !== 2) return false;
        res.writeHead(206, headers);
        let i = 0;
        const step = Math.ceil(body.length / 8);
        const t = setInterval(() => {
          res.write(body.subarray(i, i + step));
          i += step;
          if (i >= body.length) { clearInterval(t); res.end(); }
        }, 100);
        return true;
      }, async (url, seen) => {
        const src = new HttpSource(url, { blockSize: BS, stallMs: 400 });
        await src.open();
        const got = await within(8000, src.slice(BS, 2 * BS).arrayBuffer(), 'the read');
        assert.ok(Buffer.from(got).equals(zim.subarray(BS, 2 * BS)));
        assert.equal(seen.requests, 2);
      });
    });

    await check('HEAD fallback when Content-Range is not readable', async () => {
      // Simulate a CORS server that hides Content-Range: wrap fetch.
      const ctx = { console, TextDecoder, DataView, Uint8Array, Map, Promise, setTimeout, clearTimeout, AbortController };
      ctx.fetch = async (url, init) => {
        const res = await fetch(url, init);
        if (init && init.method === 'HEAD') return res;
        const h = new Headers(res.headers); h.delete('content-range');
        return new Response(res.body, { status: res.status, headers: h });
      };
      ctx.self = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/fzstd.js'), 'utf8'), ctx);
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/zim-reader.js'), 'utf8'), ctx);
      const src = new ctx.StreetZimHttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`);
      await src.open();
      assert.equal(src.size, zim.length);
      const r = new ctx.StreetZimReader(src); await r.open();
      assert.ok(await r.read('big/0.bin'));
    });

    await check('a 503 with a long Retry-After (a quota or a switch) is not retried; a bare 503 is', async () => {
      // The build worker's meter answers 503 + Retry-After: 3600 (exposed to
      // the page); retrying would spend more of the shared daily quota.
      const mkCtx = (answer) => {
        const ctx = { console, TextDecoder, DataView, Uint8Array, Map, Promise, setTimeout, clearTimeout, AbortController };
        ctx.calls = 0;
        ctx.fetch = async (url, init) => { ctx.calls++; return answer(ctx.calls, url, init); };
        ctx.self = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
        vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/fzstd.js'), 'utf8'), ctx);
        vm.runInContext(fs.readFileSync(path.join(ROOT, 'web/drive/zim-reader.js'), 'utf8'), ctx);
        return ctx;
      };
      const quota = mkCtx(() => new Response('used up', { status: 503, headers: { 'Retry-After': '3600' } }));
      const src = new quota.StreetZimHttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`);
      await assert.rejects(() => src.open(), (e) => e.status === 503 && e.upstream === true);
      assert.equal(quota.calls, 1, 'one request, no retries');
      const blip = mkCtx((n, url, init) => n === 1
        ? new Response('busy', { status: 503, headers: { 'Retry-After': '30' } }) : fetch(url, init));
      const src2 = new blip.StreetZimHttpSource(`http://127.0.0.1:${PORT}/synthetic.zim`);
      await src2.open();
      assert.equal(src2.size, zim.length);
      assert.equal(blip.calls, 2, 'a short Retry-After is tried again');
    });

    if (REAL_ZIM) {
      await check('real ZIM: entries read over HTTP match the Blob reader', async () => {
        const name = path.basename(REAL_ZIM);
        const src = new HttpSource(`http://127.0.0.1:${PORT}/${name}`);
        await src.open();
        const http = new Reader(src); await http.open();
        const local = new Reader(await fs.openAsBlob(REAL_ZIM)); await local.open();
        assert.deepEqual(http.info, local.info);
        const paths = ['map-config.json', 'index.html', 'search-data/manifest.json', 'category-index/manifest.json'];
        const cfg = JSON.parse(new TextDecoder().decode((await local.read('map-config.json')).data));
        // A few tiles around the configured centre at the top zoom.
        const z = cfg.maxZoom || 14, n = 2 ** z;
        const x = Math.floor((cfg.center[0] + 180) / 360 * n);
        const lat = cfg.center[1] * Math.PI / 180;
        const y = Math.floor((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * n);
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) paths.push(`tiles/${z}/${x + dx}/${y + dy}.pbf`);
        let found = 0;
        const t0 = Date.now();
        for (const p of paths) {
          const a = await http.read(p), b = await local.read(p);
          assert.equal(!!a, !!b, 'presence differs for ' + p);
          if (!a) continue;
          found++;
          assert.ok(Buffer.from(a.data).equals(Buffer.from(b.data)), 'bytes differ for ' + p);
        }
        assert.ok(found >= 5, 'only ' + found + ' of the sample paths exist');
        console.log(`         ${found} entries, ${src.stats.requests} requests, ${(src.stats.bytes / 1048576).toFixed(1)} MB, ${Date.now() - t0} ms (local loopback)`);
      });
    }
  } finally {
    rangeSrv.kill(); plainSrv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
  console.log('all passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
