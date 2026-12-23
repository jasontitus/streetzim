// The /build/ page's own JavaScript (web/build/) and the library page's
// choice of language, without a browser: what is asked of a server that
// answers badly, and which language is shown. The whole page runs in
// tests/langpack/test_builder_page.py.
//
//   node tests/build_page_js.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (file) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
function slice(src, from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, from);
  return src.slice(a, b);
}

// fetch() of a server that answers every range with `status` and a body
// that never ends. Counts the bodies neither cancelled nor aborted.
function endlessServer(status, headers = {}) {
  const net = { asked: 0, open: 0 };
  net.fetch = async (url, init) => {
    net.asked++; net.open++;
    let open = true;
    const close = () => { if (open) { open = false; net.open--; } };
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(1000));
        init.signal?.addEventListener('abort', () => { close(); try { c.error(new DOMException('aborted', 'AbortError')); } catch (e) { /* cancelled */ } });
      },
      cancel: close,
    });
    return new Response(body, { status, headers });
  };
  return net;
}

test('a build leaves no download running behind an answer it cannot use', async () => {
  for (const [status, headers, error] of [
    [200, {}, /ignored the range/],
    [404, {}, /HTTP 404/],
    [206, { 'Content-Range': 'bytes 7-16/100' }, /unexpected Content-Range/],
  ]) {
    const net = endlessServer(status, headers);
    const self = {};
    new Function('self', 'fetch', read('web/build/fetcher.js'))(self, net.fetch);
    const stats = self.SZFetch.newNet();
    await assert.rejects(self.SZFetch.fetchRetrying('https://m.test/a.zim', new Uint8Array(10), 0, 0, 10, 100,
      new AbortController().signal, stats, () => {}, () => {}, { tries: 2, patienceMs: 0 }), error);
    assert.ok(net.asked >= 1);
    assert.equal(net.open, 0, `${status}: ${net.open} of ${net.asked} bodies left open`);
  }
});

test('the speed check does not read the whole map when a range is ignored', async () => {
  const net = endlessServer(200);
  const region = { probe: { url: 'https://m.test/a.zim', size: 5e9 } };
  const src = slice(read('web/build/builder.js'), '  async function measureSpeed(', '  function showEstimate(');
  const run = new Function('region', 'document', 'fetch', `
    let speedBps = null, speedState = 'none';
    function showEstimate() {}
    ${src}
    return async () => { const got = await measureSpeed(false); return [got, speedState]; };
  `)(region, { visibilityState: 'visible' }, net.fetch);
  const done = await Promise.race([run(), new Promise((r) => setTimeout(() => r('still reading'), 1500))]);
  assert.deepEqual(done, [null, 'failed']);
  await new Promise(setImmediate);
  assert.equal(net.open, 0);
});

// The language part of builder.js pickRegion over stand-in regions.
function languagePicker(search, languages) {
  const src = read('web/build/builder.js');
  const fill = slice(src, "    const sel = $('lang');\n", '  function pickLang() {');
  const sel = { options: [], add(o) { this.options.push(o); if (this.options.length === 1) this.value = o.value; },
                set innerHTML(v) { this.options = []; this.value = ''; } };
  return new Function('$', 'q', 'navigator', 'Option', `
    let region, chosenLang = q.get('lang');
    const pickerName = (l) => l;
    const sel0 = $('lang');
    function pickLang() {}
    function fill() {
    ${fill}
    return {
      show(langs) { region = { menu: langs.map((lang) => ({ lang })) }; fill(); return sel0.value; },
      choose(lang) { sel0.value = lang; sel0.onchange(); },
    };
  `)(() => sel, new URLSearchParams(search), { languages }, class { constructor(text, value) { this.value = value; } });
}

test('the language chosen on /build/ stays when the region changes', () => {
  const page = languagePicker('?region=a&lang=fr', ['en-US']);
  assert.equal(page.show(['de', 'fr', 'ja']), 'fr', 'the address');
  page.choose('de');
  assert.equal(page.show(['fr', 'ja', 'de']), 'de');
  assert.equal(page.show(['fr', 'ja']), 'fr', 'the first one when it has neither');
  assert.equal(page.show(['ja', 'de']), 'de', 'and back');
});

test('/build/ starts with the browser language in the codes the maps use', () => {
  for (const [languages, want] of [[['nb-NO', 'en'], 'no'], [['nn'], 'no'], [['fil-PH'], 'tl'], [['gsw-CH'], 'de'],
                                   [['haw-US', 'ja'], 'ja'], [['de-AT'], 'de'], [[], 'ha']]) {
    assert.equal(languagePicker('', languages).show(['ha', 'de', 'ja', 'no', 'tl']), want, languages.join());
  }
});

test('the library starts with the browser language, not one that shares its first two letters', () => {
  const src = read('web/library/index.html');
  const body = slice(src, '    var langs = languages(), h = readHash();', "    options($('f-lang')");
  const helper = src.includes('  var LANG_ALIAS') ? slice(src, '  var LANG_ALIAS', '  // One small file holds') : '';
  const pick = new Function('navigator', 'languages', 'readHash', helper + body + 'return want;');
  const start = (language, codes, hash = {}) => pick({ language }, () => codes.map((c) => [c, c]), () => hash);
  const codes = ['en', 'de', 'ha', 'fi', 'ka', 'no', 'tl', 'kab'];
  for (const [language, want] of [['haw-US', 'en'], ['fil-PH', 'tl'], ['kab', 'kab'], ['kam-KE', 'en'], ['nb-NO', 'no'],
                                  ['nn', 'no'], ['gsw', 'de'], ['de-DE', 'de'], ['FI', 'fi'], [undefined, 'en']]) {
    assert.equal(start(language, codes), want, String(language));
  }
  assert.equal(start('nb', ['en', 'nb', 'no']), 'nb', 'a code the catalog does use');
  assert.equal(start('de', codes, { lang: 'all' }), '');
  assert.equal(start('de', codes, { lang: 'ha' }), 'ha');
});
