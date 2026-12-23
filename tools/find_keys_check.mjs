// The result strip, the place sheet and the search box from the keyboard,
// in a real browser: what the unit tests' stand-ins for the page cannot show
// (focus, Tab, scrolling, what the camera has in view).
//
//   ZIM_ORIGIN=http://127.0.0.1:8902/content/<book> CHROME_PATH=... \
//     node tools/find_keys_check.mjs
//
// The ZIM needs a "food" chip with a dozen or more places (CI's Monaco).
// Prints "FIND KEYS OK" when every check passed; exits 1 otherwise.
import puppeteer from 'puppeteer-core';

const origin = process.env.ZIM_ORIGIN;
if (!origin) { console.error('ZIM_ORIGIN is required'); process.exit(2); }
const QUERY = process.env.QUERY || 'Monaco';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let bad = 0;
const check = (name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (!good) bad++;
  console.log(`${good ? 'ok  ' : 'FAIL'} ${name}${good ? '' : `: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`}`);
};

const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--disable-dev-shm-usage'], headless: 'new', timeout: 120000 });
const pageErrors = [];
try {
  const p = await browser.newPage();
  p.on('pageerror', e => pageErrors.push(e.message));
  await p.setViewport({ width: 1000, height: 800 });
  // Failing ('fail') or held (a promise) answers, by a piece of the URL.
  const rules = new Map();
  const hold = (piece) => { let go; rules.set(piece, new Promise(r => { go = r; })); return () => { rules.delete(piece); go(); }; };
  await p.setRequestInterception(true);
  p.on('request', async (r) => {
    for (const [piece, what] of rules) {
      if (!r.url().includes(piece)) continue;
      if (what === 'fail') { r.respond({ status: 503, body: '' }).catch(() => {}); return; }
      await what;                                         // held until then
    }
    r.continue().catch(() => {});
  });
  await p.goto(origin + '/index.html', { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__szMap && window.__szMap.loaded()
    && document.getElementById('search-input').hasAttribute('data-sz-search')
    && document.querySelector('.find-chip'), { timeout: 120000 });

  const chip = async (id) => {
    await p.click(`.find-chip[data-chip="${id}"]`);
    await p.waitForFunction((id) => _findResultsState.activeChip && _findResultsState.activeChip.id === id
      && _findResultsState.strip, { timeout: 30000 }, id);
    await sleep(700);
  };
  const press = async (key, n = 1) => { for (let i = 0; i < n; i++) { await p.keyboard.press(key); await sleep(700); } };
  const names = () => p.evaluate(() => _findResultsState.items.map(r => r.n));
  const sheet = () => p.evaluate(() => { const s = document.querySelector('#place-detail h2'); return s && s.textContent; });
  const shown = (name) => p.evaluate(n => szFirstName(n) || szT('common.unnamed', '(unnamed)'), name);
  const inView = () => p.evaluate(() => {
    const rect = _findVisibleRect(_findResultsState.map);
    return _findResultsState.items.filter(r => _findRecordVisible(_findResultsState.map, rect, r)).length;
  });

  // The chip keeps focus after a click; the arrows take it along.
  await chip('food');
  const food = await names();
  if (food.length < 12) throw new Error('only ' + food.length + ' places under the food chip');
  await press('ArrowRight', 2);
  await press('Enter');
  check('chip, arrows, Enter opens the current card', await sheet(), await shown(food[2]));
  await press('Escape');
  await press('ArrowRight', 3);
  await press('Enter');
  check('sheet closed, arrows, Enter opens the new current card', await sheet(), await shown(food[5]));

  // Tab goes round the sheet, wherever in it the reader clicked.
  const inSheet = () => p.evaluate(() => document.getElementById('place-detail').contains(document.activeElement));
  await p.click('#place-detail h2');
  await p.keyboard.down('Shift'); await p.keyboard.press('Tab'); await p.keyboard.up('Shift');
  check('Shift+Tab after a click on the text stays in the sheet', await inSheet(), true);
  const n = await p.evaluate(() => document.querySelectorAll('#place-detail button, #place-detail a[href]').length);
  let stayed = true;
  for (let i = 0; i <= n; i++) { await p.keyboard.press('Tab'); stayed = stayed && await inSheet(); }
  check('Tab goes round the sheet', stayed, true);
  await p.mouse.click(500, 60);                                    // the backdrop
  await sleep(500);
  check('closed by its backdrop, focus is back on the card', await p.evaluate(() =>
    [document.getElementById('place-detail'), Array.prototype.indexOf.call(_findResultsState.track.children, document.activeElement)]), [null, 5]);

  // Moved by hand after that, the centred card is the current one again.
  await press('ArrowRight');
  const track = await p.$('#find-results-strip-track');
  const box = await track.boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.wheel({ deltaX: 1500 });
  await sleep(1200);
  check('the strip wheeled along: the centred card is the current one', await p.evaluate(() =>
    [_findResultsState.active === _findCenteredCardIdx(), _findResultsState.active > 6]), [true, true]);
  // A pin's card is made current by a tap on the pin, whatever has focus.
  await press('ArrowLeft');
  await p.evaluate(() => { _setActiveResult(_findResultsState.map, 2, false); _scrollCarouselTo(2); });   // a pin's click handler
  await sleep(700);
  check('a tapped pin\'s card stays the current one', await p.evaluate(() => _findResultsState.active), 2);

  // Backwards, Tab comes into a card by its last link: that card is current.
  await p.evaluate(() => { _findResultsState.track.children[4].focus(); });
  await sleep(700);
  await p.keyboard.down('Shift'); await p.keyboard.press('Tab'); await p.keyboard.up('Shift');
  await sleep(700);
  check('Shift+Tab into a card makes it current', await p.evaluate(() => [_findResultsState.active,
    _findResultsState.track.children[3].contains(document.activeElement)]), [3, true]);
  // The last card, which a wide screen cannot centre, too.
  await p.evaluate(() => { _findResultsState.track.lastElementChild.focus(); });
  await sleep(900);
  await press('Enter');
  check('Enter opens the last card when it has focus', await sheet(), await shown(food[food.length - 1]));
  await press('Escape');

  // About over the results: its keys are its own.
  await p.evaluate(() => document.getElementById('attr-btn').click());
  await sleep(300);
  const before = await p.evaluate(() => _findResultsState.active);
  await p.evaluate(() => document.getElementById('attr-close').focus());
  await press('ArrowLeft');
  check('the arrows in About leave focus and the cards alone', await p.evaluate(() =>
    [document.activeElement.id, _findResultsState.active]), ['attr-close', before]);
  await press('Escape');

  // The search box is not given focus back (a phone's keyboard, the recents).
  await p.focus('#search-input');
  await p.evaluate(() => _findResultsState.track.children[_findResultsState.active].click());   // as a swipe up does
  await sleep(500);
  await p.keyboard.press('Escape');
  await sleep(500);
  check('a closed sheet does not go back to the search box', await p.evaluate(() => document.activeElement.id), '');
  await press('Escape');

  // Narrowing results the reader has moved away from brings them into view.
  await chip('food');
  const sub = await p.evaluate(() => {
    const count = {};
    for (const r of _findResultsState.allItems) if (r.s) count[r.s] = (count[r.s] || 0) + 1;
    const label = Object.keys(count).filter(s => count[s] >= 2).sort((a, b) => count[b] - count[a])[1];
    _findResultsState.map.jumpTo({ center: [_findResultsState.items[0].o + 0.4, _findResultsState.items[0].a], zoom: 17 });
    return label;
  });
  await sleep(300);
  await p.evaluate((s) => _applySubFilter(_findResultsState.map, s), sub);
  await sleep(1800);
  check('a sub-filter does not leave its results out of view', (await inView()) > 0, true);
  // Also while the camera is flying to a card out of the way.
  await p.evaluate(async (s) => {
    const m = _findResultsState.map;
    _applySubFilter(m, null);
    await new Promise(r => setTimeout(r, 1200));
    _findResultsState.fromView = true;                    // as found in the view
    m.flyTo({ center: [_findResultsState.items[0].o + 0.4, _findResultsState.items[0].a], zoom: 15, duration: 500 });
    await new Promise(r => setTimeout(r, 60));
    _applySubFilter(m, s);
  }, sub);
  await sleep(1800);
  check('nor when tapped during a flight', (await inView()) > 0, true);
  // "Search this area" is still offered after narrowing in a view moved since.
  check('"Search this area" survives a sub-filter', await p.evaluate(async (s) => {
    const m = _findResultsState.map, wait = ms => new Promise(r => setTimeout(r, ms));
    _applySubFilter(m, null);
    await wait(1200);
    _findResultsState.fromView = true;
    const r = _findResultsState.items.find(x => x.s === s);
    m.jumpTo({ center: [r.o, r.a], zoom: m.getZoom() + 1.5 });
    await wait(500);
    const was = !!document.getElementById('find-search-area-btn');
    _applySubFilter(m, s);
    await wait(1200);
    return [was, _findResultsState.fromView, !!document.getElementById('find-search-area-btn')];
  }, sub), [true, true, true]);
  // ... and leaves the camera alone while some show.
  const same = await p.evaluate(async () => {
    const m = _findResultsState.map, at = () => [m.getCenter().lng.toFixed(5), m.getCenter().lat.toFixed(5), m.getZoom().toFixed(2)].join();
    _findResultsState.fromView = true;
    const was = at();
    _applySubFilter(m, null);
    await new Promise(r => setTimeout(r, 900));
    return at() === was;
  });
  check('a sub-filter with results in view leaves the camera', same, true);

  // A chip still loading does not come up over what was gone on to.
  const placeholder = () => p.evaluate(() => document.getElementById('search-input').placeholder);
  const plain = await placeholder();
  let release = hold('category-index/');
  await p.click('.find-chip[data-chip="shops"]');
  await sleep(200);
  await p.evaluate((s) => _applySubFilter(_findResultsState.map, s), sub);
  check('a sub-filter ends "Loading shops"', await placeholder(), plain);
  release();
  await sleep(1500);
  check('and the shops do not replace it', await p.evaluate(() => _findResultsState.activeChip.id), 'food');
  await press('Escape');
  await p.evaluate(() => _findChipCache.clear());
  release = hold('category-index/');
  await p.click('.find-chip[data-chip="shops"]');
  await sleep(200);
  await p.type('#search-input', QUERY);
  check('while the box is used it is a combobox with its list open', await p.waitForFunction(() =>
    document.querySelector('.search-result[data-idx]') && document.getElementById('search-input').getAttribute('aria-expanded') === 'true',
  { timeout: 20000 }).then(() => true, () => false), true);
  await press('ArrowDown');
  check('the arrows say which row is chosen', await p.evaluate(() => {
    const row = document.getElementById(document.getElementById('search-input').getAttribute('aria-activedescendant'));
    return row && [row.getAttribute('role'), row.getAttribute('aria-selected'), row.getAttribute('data-idx')];
  }), ['option', 'true', '0']);
  await p.keyboard.press('Enter');
  await sleep(300);
  release();
  await sleep(1800);
  check('a search result picked: the chip\'s results do not come up over it', await p.evaluate(() => !!_findResultsState.strip), false);

  // The recent places: a list of rows beside the heading, not around it.
  await p.evaluate(() => { document.getElementById('search-clear').click(); document.getElementById('search-input').blur(); });
  await p.focus('#search-input');
  await sleep(200);
  check('the recent places\' Clear button is not in the listbox', await p.evaluate(() => {
    const clear = document.querySelector('.search-recent-clear'), row = document.querySelector('.search-result[data-idx]');
    return [!!clear && !clear.closest('[role="listbox"]'), !!row && (row.closest('[role="listbox"]') || {}).id
      === document.getElementById('search-input').getAttribute('aria-controls')];
  }), [true, true]);

  // An index that does not answer is said to, and asked again by Enter.
  await p.evaluate(() => { document.getElementById('search-input').blur(); });
  await p.reload({ waitUntil: 'load' });
  await p.waitForSelector('#search-input[data-sz-search="ready"]', { timeout: 60000 });
  rules.set('search-data/', 'fail');
  await p.type('#search-input', QUERY);
  check('an index that does not answer: "Search unavailable"', await p.waitForSelector('.search-no-results', { timeout: 20000 })
    .then(e => e.evaluate(x => x.textContent)), await p.evaluate(() => szT('search.unavailable', 'Search unavailable')));
  rules.clear();
  await p.keyboard.press('Enter');
  check('Enter asks it again', await p.waitForSelector('.search-result[data-idx]', { timeout: 20000 }).then(() => true, () => false), true);
  await p.evaluate(() => document.getElementById('search-input').blur());
  await p.evaluate(() => { document.getElementById('search-results').style.display = 'none'; });   // as a tap on the map does
  await p.focus('#search-input');
  await p.keyboard.press('Enter');
  check('Enter shows a list put away again', await p.waitForSelector('.search-result[data-idx]', { visible: true, timeout: 20000 })
    .then(() => true, () => false), true);

  // Words typed before the index is there are searched for when it is, on a
  // phone too, where Enter puts the keyboard away.
  await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  release = hold('search-data/manifest.json');
  await p.reload({ waitUntil: 'load' });
  await p.type('#search-input', QUERY);
  await p.keyboard.press('Enter');
  check('Enter puts a phone\'s keyboard away', await p.evaluate(() => document.activeElement === document.body), true);
  await sleep(500);
  release();
  check('words typed before the index arrived are searched', await p.waitForSelector('.search-result[data-idx]', { timeout: 20000 })
    .then(() => true, () => false), true);

  // Locate, somewhere else on Earth.
  await browser.defaultBrowserContext().overridePermissions(new URL(origin).origin, ['geolocation']);
  await p.setGeolocation({ latitude: -33.86, longitude: 151.2 });
  await p.waitForSelector('.maplibregl-ctrl-geolocate:not([disabled])', { timeout: 20000 });
  await p.click('.maplibregl-ctrl-geolocate');
  check('a position off the map is said to be', await p.waitForFunction(() =>
    document.body.innerText.includes(szT('search.sign_elsewhere', 'Not on this map')), { timeout: 8000 }).then(() => true, () => false), true);
} catch (e) {
  bad++;
  console.log('FAIL ' + (e.stack || e));
} finally {
  await browser.close();
}
check('no page errors', pageErrors, []);
if (bad) { console.log(`FIND KEYS: ${bad} failed`); process.exit(1); }
console.log('FIND KEYS OK');
