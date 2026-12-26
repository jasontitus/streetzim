// The archive.org range proxy (preview-proxy/) against a stand-in archive.org:
// what tests/test_preview_proxy.mjs, which asks the real one, cannot provoke.
//
//   node tests/preview_proxy_js.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import { test } from 'node:test';
import { handleRequest } from '../preview-proxy/ia-range-proxy.js';
import { ITEMS } from '../preview-proxy/items.js';
import { nodeAdapter } from '../preview-proxy/node-adapter.mjs';

const PATH = '/streetzim-washington-dc/osm-washington-dc-2026-09-08.zim';
const realFetch = globalThis.fetch;
// Runs fn with archive.org answered by `upstream(url, init)`.
async function withArchive(upstream, fn) {
  globalThis.fetch = async (url, init) => (String(url).startsWith('https://archive.org/') ? upstream(url, init) : realFetch(url, init));
  try { return await fn(); } finally { globalThis.fetch = realFetch; }
}
// A body that never ends by itself: `state.cancelled` says it was dropped.
function endless(state, first = new Uint8Array(1000)) {
  return new ReadableStream({ start(c) { c.enqueue(first); }, cancel() { state.cancelled = true; } });
}

test('a 200 to a range is neither passed on nor cacheable', async () => {
  const state = {};
  const headers = { 'Content-Length': '9000000000', 'Content-Type': 'application/octet-stream' };
  await withArchive(() => new Response(endless(state), { status: 200, headers }), async () => {
    const res = await handleRequest(new Request('https://p.test' + PATH + '?bytes=0-79'));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
    assert.ok((await res.text()).length < 200);
    assert.equal(state.cancelled, true);
  });
  // The size, asked for by HEAD, is a 200 as it should be; so is a 206.
  await withArchive((url, init) => (init.method === 'HEAD' ? new Response(null, { status: 200, headers })
    : new Response('Z'.repeat(80), { status: 206, headers: { 'Content-Range': 'bytes 0-79/9000000000' } })), async () => {
    const head = await handleRequest(new Request('https://p.test' + PATH, { method: 'HEAD' }));
    assert.deepEqual([head.status, head.headers.get('Content-Length')], [200, '9000000000']);
    const part = await handleRequest(new Request('https://p.test' + PATH, { headers: { Range: 'bytes=0-79' } }));
    assert.equal(part.status, 206);
    assert.match(part.headers.get('Cache-Control'), /^public/);
  });
});

test('only StreetZim\'s own items, by name: a streetzim-* item anyone made is refused unread', async () => {
  const asked = [];
  const status = async (item, opts) => (await handleRequest(new Request(`https://p.test/${item}/osm-x-2026-09-08.zim?bytes=0-79`), opts)).status;
  await withArchive((url) => { asked.push(url); return new Response('Z'.repeat(80), { status: 206 }); }, async () => {
    for (const item of ['streetzim-evil', 'streetzim-greece2', 'streetzim-evil-lang', 'streetzim-', 'constructor']) {
      assert.equal(await status(item), 403, item);
    }
    assert.deepEqual(asked, []);
    // A map's item and its language packs'.
    for (const item of ['streetzim-greece', 'streetzim-greece-lang']) assert.equal(await status(item), 206, item);
    // Named by the operator, for a test of new items.
    assert.equal(await status('streetzim-langtest-greece', { extraItems: 'streetzim-a, streetzim-langtest-greece' }), 206);
    assert.equal(await status('streetzim-evil', { extraItems: 'streetzim-langtest-greece' }), 403);
  });
});

test('the picker and the proxy have the same list of maps', () => {
  const window = {};
  new Function('window', fs.readFileSync(new URL('../web/drive/preview-items.js', import.meta.url), 'utf8'))(window);
  assert.deepEqual(window.STREETZIM_PREVIEW_ITEMS, ITEMS);
  assert.ok(ITEMS.length > 80 && ITEMS.every((item) => /^streetzim-[a-z0-9-]+$/.test(item)));
});

async function nodeProxy(fn) {
  const server = http.createServer((req, res) => nodeAdapter(req, res, 'http://127.0.0.1'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${server.address().port}${PATH}?bytes=0-1999`); }
  finally { server.closeAllConnections(); server.close(); }
}
const part = (body) => new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-1999/5000', 'Content-Length': '2000' } });

test('upstream dying in the middle of a body cuts that answer short, not the server', async () => {
  const dying = () => new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(1000)); setTimeout(() => c.error(new Error('reset by archive.org')), 50); },
  });
  let crashed = null;
  const onCrash = (err) => { crashed = err; };
  process.on('uncaughtException', onCrash);
  try {
    await withArchive(() => part(dying()), () => nodeProxy(async (url) => {
      const res = await realFetch(url);
      assert.equal(res.status, 206);
      const cut = await Promise.race([res.arrayBuffer().then(() => 'whole', () => 'cut'),
                                      new Promise((r) => setTimeout(() => r('still open'), 3000))]);
      assert.equal(crashed, null);
      assert.equal(cut, 'cut');
    }));
  } finally { process.off('uncaughtException', onCrash); }
});

test('a client that leaves stops the upstream read', async () => {
  const state = {};
  await withArchive(() => part(endless(state)), () => nodeProxy(async (url) => {
    const ac = new AbortController();
    const res = await realFetch(url, { signal: ac.signal });
    await res.body.getReader().read();
    ac.abort();
    for (let i = 0; i < 40 && !state.cancelled; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(state.cancelled, true);
  }));
});

test('a client that left while upstream was answering: its body is dropped unread', async () => {
  for (const h2 of [false, true]) {
    const state = {};
    let asked, answer;
    const reached = new Promise((r) => { asked = r; });
    const held = new Promise((r) => { answer = r; });
    await withArchive(async () => { asked(); await held; return part(endless(state)); }, () => (h2 ? h2Proxy : nodeProxy)(async (url, open) => {
      let left;
      if (h2) {
        const s = open();
        await reached;
        s.close(http2.constants.NGHTTP2_CANCEL);
      } else {
        const ac = new AbortController();
        left = realFetch(url, { signal: ac.signal }).catch(() => {});
        await reached;
        ac.abort();
        await left;
      }
      await new Promise((r) => setTimeout(r, 100));       // the server hears of it
      answer();
      for (let i = 0; i < 40 && !state.cancelled; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(state.cancelled, true, h2 ? 'HTTP/2' : 'HTTP/1.1');
    }));
  }
});

// The same over HTTP/2 (without TLS): fn(path, open) with open() → a stream.
async function h2Proxy(fn) {
  const server = http2.createServer((req, res) => nodeAdapter(req, res, 'http://127.0.0.1'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
  try {
    await fn(PATH, () => {
      const s = client.request({ ':path': PATH + '?bytes=0-1999' });
      s.on('error', () => {});
      return s;
    });
  } finally { client.destroy(); server.close(); }
}

test('HTTP/2: upstream dying resets the stream, and a client leaving stops the read', async () => {
  const dying = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(1000)); setTimeout(() => c.error(new Error('reset by archive.org')), 50); },
  });
  // No length to check against: the reset is all that says it is not whole.
  await withArchive(() => new Response(dying, { status: 206, headers: { 'Content-Range': 'bytes 0-1999/5000' } }), () => h2Proxy(async (path, open) => {
    const s = open();
    s.resume();
    await new Promise((r) => { s.on('close', r); setTimeout(r, 3000).unref(); });
    assert.equal(s.rstCode, http2.constants.NGHTTP2_INTERNAL_ERROR);
  }));
  const state = {};
  await withArchive(() => part(endless(state)), () => h2Proxy(async (path, open) => {
    const s = open();
    await new Promise((r) => s.once('data', r));
    s.close(http2.constants.NGHTTP2_CANCEL);
    for (let i = 0; i < 40 && !state.cancelled; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(state.cancelled, true);
  }));
});
