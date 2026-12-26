// The routing panel's pickers with a moved end (an end the router moved
// off a road cut off from the rest: endMoved / startMoved). Runs the
// pickers' source (550-routing-pickers.js up to the typeahead, plus
// clearRoute from 500) with nearestNode / findRoute stubbed as promises
// the test resolves in its own order.
//
//   node tests/viewer_routing_pickers_js.test.mjs
import assert from 'node:assert';
import fs from 'node:fs';

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
// The UI-string runtime (szT, szFixed, …) as globals, as index.html has it:
// the code under test calls it (docs/i18n.md). Indirect eval: global scope.
(0, eval)(fs.readFileSync(`${REPO}/resources/viewer/i18n/runtime.js`, 'utf8'));
const PICK_SRC = fs.readFileSync(`${REPO}/resources/viewer/src/index/550-routing-pickers.js`, 'utf8');
const PICK = PICK_SRC.slice(0, PICK_SRC.indexOf('  // Typeahead: wire each input'));
const PANEL = fs.readFileSync(`${REPO}/resources/viewer/src/index/500-routing-panel.js`, 'utf8');
const CLEAR = (() => {
  const at = PANEL.indexOf('  function clearRoute()');
  let depth = 0;
  for (let i = PANEL.indexOf('{', at); i < PANEL.length; i++) {
    if (PANEL[i] === '{') depth++;
    else if (PANEL[i] === '}' && --depth === 0) return PANEL.slice(at, i + 1);
  }
  throw new Error('clearRoute not found');
})();
// SZ_HERE / szIsHere / szHereLabel: top level of 500, before initRouting.
const HERE = PANEL.slice(PANEL.indexOf('// BEGIN sz-here'), PANEL.indexOf('// END sz-here'));
assert(PICK.includes('function computeAndDrawRoute') && CLEAR.includes('destPick = null'));
assert(HERE.includes('function szIsHere'));

// Great-circle metres, as the viewer's haversine (520-routing-graph-load-and-snap.js).
function hav(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2
          + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const km = (m) => (m / 1000).toFixed(1) + ' km';

function make(opts = {}) {
  const el = () => ({ textContent: '', value: '', style: {}, addEventListener() {},
    classList: { add() {}, remove() {}, contains() { return false; } },
    getBoundingClientRect() { return { height: 10 }; } });
  const env = { snaps: [], routes: [], hav };
  const body = `
  var window = { innerHeight: ${opts.vh || 0} }; var graph = ${opts.noGraph ? 'null' : '{}'}; var loadGraphInflight = false; function loadGraph() {}
  var statusEl = el(), originInput = el(), destInput = el(), resultEl = el(), clearBtn = el(), goRow = el(),
      panel = el(), distEl = el(), timeEl = el(), originResultsEl = el(), destResultsEl = el();
  var panelClasses = new Set();
  panel.classList = { add(c) { panelClasses.add(c); }, remove(c) { panelClasses.delete(c); },
                      contains(c) { return panelClasses.has(c); } };
  panel.getBoundingClientRect = function() { return { height: ${opts.panelH || 10} }; };
  var document = { activeElement: null, documentElement: { clientHeight: 0 } };
  originInput.tagName = destInput.tagName = 'INPUT';
  panel.contains = function(x) { return x === originInput || x === destInput; };
  var minBtn = null; var travelMode = 'drive'; var navPlanSeq = 0; var routingModes = ['drive', 'walk', 'bike'];
  var originNode = -1, destNode = -1, originCoordE7 = null, destCoordE7 = null, originMarker = null,
      destMarker = null, lastRoute = null, routeDrawn = false;
  var travelBtns = {}; var driveMode = { active: false, exit() {}, setRoute() {} };
  var __routeDebugLabel, __routeDebugPops;
  function setRoutingStatus(t, st) { statusEl.textContent = t; statusEl.state = st || ''; }
  var expandHint = '';
  function syncTravelButtons() {} function resetGoButtons() {} function setExpandHint(t) { expandHint = t || ''; }
  var cardHidden = false; function szCardHidden() { return cardHidden; }
  function stopRouteProgressIndicator() {} function startRouteProgressIndicator() {} function cancelInFlightRoute() {}
  function dismissOriginSuggestions() {} function dismissDestSuggestions() {}
  function coordLabel(a, b) { return a + ',' + b; } function makeMarkerEl() { return {}; }
  function haversine(a, b, c, d) { return ${opts.realDistance ? 'env.hav(a, b, c, d)' : '1000'}; }
  function unwrapLngs(c) { return c; } function drawRoute() {}
  function formatDistance(m) { return ${opts.realDistance ? "(m / 1000).toFixed(1) + ' km'" : "''"}; }
  function formatTime() { return ''; } function renderRoads() {}
  function augmentRouteForDriving(r) { return Object.assign({}, r); }
  var maplibregl = { Marker: function() { var m = { ll: null, setLngLat(x) { m.ll = x; return m; },
                       addTo() { return m; }, remove() {} }; return m; },
                     LngLatBounds: function() { return { extend() { return this; } }; } };
  var map = { getMaxBounds() { return null; }, fitBounds() {}, getLayer() { return false; },
              getSource() { return false; }, removeLayer() {}, removeSource() {}, resize() {} };
  function nearestNode(lat, lon, which) { return new Promise(function(res, rej) {
    env.snaps.push({ which: which, lat: lat, lon: lon, res: res, rej: rej }); }); }
  function findRoute(o, d, travel, picks) { return new Promise(function(res, rej) {
    env.routes.push({ o: o, d: d, travel: travel, picks: picks, res: res, rej: rej }); }); }
  ${HERE}
  ${PICK}
  ${CLEAR}
  env.SZ_HERE = SZ_HERE;
  env.api = { setOriginFromLatLon, setDestFromLatLon, setTravelMode, clearRoute, win: window, originInput, destInput,
    focus(x) { document.activeElement = x; },
    hideCard(h) { cardHidden = h; }, showAgain() { cardHidden = false; if (foldWhenShown) foldIfTall(); },
    graphLoading() { loadGraphInflight = true; },
    graphLoaded() { graph = {}; loadGraphInflight = false; },
    get state() { return { originNode, destNode, originMoved, destMoved, status: statusEl.textContent,
      statusState: statusEl.state, minimized: panelClasses.has('minimized'), hint: expandHint,
      fold() { panelClasses.add('minimized'); },
      oIn: originInput.value, dIn: destInput.value, oMarker: originMarker && originMarker.ll,
      dMarker: destMarker && destMarker.ll }; } };`;
  new Function('env', 'el', body)(env, el);
  return env;
}
const SZ_HERE_OF = (e) => e.SZ_HERE;
const settle = async () => { for (let k = 0; k < 5; k++) await new Promise(r => setTimeout(r, 15)); };
async function snap(e, which, node, lat, lon) {
  const s = e.snaps.shift();
  assert.strictEqual(s && s.which, which);
  s.res({ node, lat: lat ?? s.lat, lon: lon ?? s.lon });
  await settle();
}
async function route(e, extra) {
  const r = e.routes.shift();
  r.res(extra === null ? null : Object.assign({ coords: [[0, 0], [1, 1]], distance: 1, time: 1, roads: [] }, extra));
  await settle();
  return r;
}
const MOVED_D = 'Destination moved to the nearest reachable road';
const MOVED_O = 'Start moved to the nearest reachable road';
// Origin 10 at (1,1), destination 20 at (2,2), the route moves the destination to 21 at (2.1,2.1).
async function movedDest(originLabel) {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, originLabel || 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, { endMoved: { node: 21, lat: 2.1, lon: 2.1 } });
  assert.strictEqual(a.state.status, MOVED_D);
  assert.deepStrictEqual([a.state.destNode, a.state.dMarker], [21, [2.1, 2.1]]);
  return e;
}

let pass = 0;
async function ok(name, fn) {
  try { await fn(); console.log('ok   ', name); pass++; }
  catch (err) { console.error('FAIL ', name, '\n      ', err.stack || err.message); process.exitCode = 1; }
}
console.log = ((log) => (...a) => { if (!String(a[0]).startsWith('[streetzim]')) log(...a); })(console.log);

await ok('a new start routes to the destination\'s own snap, with the picks', async () => {
  const e = await movedDest(); const a = e.api;
  a.setOriginFromLatLon(3, 3, 'O2'); await snap(e, 'origin', 30);
  assert.strictEqual(e.snaps.length, 0);            // no second snap of the destination
  assert.strictEqual(e.routes.length, 1);
  const r = e.routes[0];
  assert.deepStrictEqual([r.o, r.d], [30, 20]);
  assert.deepStrictEqual(r.picks.dest, { lat: 2, lon: 2 });
  assert.deepStrictEqual(a.state.dMarker, [2.1, 2.1]);   // no jump before the route is known
  await route(e, { endMoved: { node: 21, lat: 2.1, lon: 2.1 } });
  assert.strictEqual(a.state.status, MOVED_D);
  assert.deepStrictEqual(a.state.dMarker, [2.1, 2.1]);
});
await ok('a new start that reaches the destination\'s snap puts its marker back', async () => {
  const e = await movedDest(); const a = e.api;
  a.setOriginFromLatLon(3, 3, 'O2'); await snap(e, 'origin', 30);
  await route(e, {});
  assert.strictEqual(a.state.status, '');
  assert.deepStrictEqual([a.state.destNode, a.state.destMoved, a.state.dMarker], [20, false, [2, 2]]);
});
await ok('no route after a new start: marker back on the destination\'s snap', async () => {
  const e = await movedDest(); const a = e.api;
  a.setOriginFromLatLon(3, 3, 'O2'); await snap(e, 'origin', 30);
  await route(e, null);
  assert.strictEqual(a.state.status, 'No route found');
  assert.strictEqual(a.state.statusState, 'no-route');   // what the gates read
  assert.deepStrictEqual([a.state.destNode, a.state.dMarker], [20, [2, 2]]);
});
await ok('a moved GPS start while the start field is being edited: a new destination still routes', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'Current location'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, { startMoved: { node: 11, lat: 1.1, lon: 1.1 } });
  assert.strictEqual(a.state.status, MOVED_O);
  a.win.__streetzim_originBeingEdited = true;
  a.originInput.value = 'San D';                      // half typed
  a.setDestFromLatLon(4, 4, 'D2'); await snap(e, 'dest', 40);
  assert.strictEqual(e.routes.length, 1);
  assert.deepStrictEqual([e.routes[0].o, e.routes[0].d], [10, 40]);
  assert.strictEqual(a.state.oIn, 'San D');           // the typing is left alone
  assert.strictEqual(a.win.__streetzim_originBeingEdited, true);
});
await ok('both ends moved: the message says so, a travel-mode change clears it', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, { startMoved: { node: 11, lat: 1.1, lon: 1.1 }, endMoved: { node: 21, lat: 2.1, lon: 2.1 } });
  assert.strictEqual(a.state.status, 'Start and destination moved to the nearest reachable roads');
  a.setTravelMode('walk');
  const [so, sd] = e.snaps.splice(0);
  sd.res({ node: 200, lat: 2, lon: 2 }); await settle();
  so.res({ node: 100, lat: 1, lon: 1 }); await settle();
  assert.strictEqual(e.routes.length, 1);
  assert.deepStrictEqual([e.routes[0].o, e.routes[0].d], [100, 200]);
  await route(e, {});
  assert.deepStrictEqual([a.state.status, a.state.originMoved, a.state.destMoved], ['', false, false]);
});
await ok('the moved note stays on later routes while the marker is moved', async () => {
  const e = await movedDest(); const a = e.api;
  a.setOriginFromLatLon(3, 3, 'O2'); await snap(e, 'origin', 30);
  await route(e, { endMoved: { node: 21, lat: 2.1, lon: 2.1 } });
  assert.strictEqual(a.state.status, MOVED_D);
});
await ok('a new destination pick is not "moved" unless its route moves it', async () => {
  const e = await movedDest(); const a = e.api;
  a.setDestFromLatLon(5, 5, 'D3'); await snap(e, 'dest', 50);
  assert.deepStrictEqual([e.routes[0].o, e.routes[0].d], [10, 50]);
  await route(e, {});
  assert.deepStrictEqual([a.state.status, a.state.destMoved, a.state.dMarker], ['', false, [5, 5]]);
});
await ok('a moved start goes back to its snap when a new destination is picked', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, { startMoved: { node: 11, lat: 1.1, lon: 1.1 } });
  assert.strictEqual(a.state.status, MOVED_O);
  a.setDestFromLatLon(4, 4, 'D2'); await snap(e, 'dest', 40);
  assert.deepStrictEqual([e.routes[0].o, e.routes[0].d], [10, 40]);
  await route(e, {});
  assert.deepStrictEqual([a.state.status, a.state.originMoved, a.state.oMarker], ['', false, [1, 1]]);
});
await ok('a failed route after a new start: markers where the ends now are', async () => {
  const e = await movedDest(); const a = e.api;
  a.setOriginFromLatLon(3, 3, 'O2'); await snap(e, 'origin', 30);
  e.routes.shift().rej(new Error('boom')); await settle();
  assert.strictEqual(a.state.status, 'Routing failed');
  assert.strictEqual(a.state.statusState, 'failed');
  assert.deepStrictEqual([a.state.destNode, a.state.dMarker], [20, [2, 2]]);
});
await ok('data-state: done after a clean route, reset by clear (no stale failure)', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, null);
  assert.strictEqual(a.state.statusState, 'no-route');
  a.clearRoute();
  assert.deepStrictEqual([a.state.status, a.state.statusState], ['', '']);
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, {});
  assert.deepStrictEqual([a.state.status, a.state.statusState], ['', 'done']);
});
await ok('clear forgets moved ends', async () => {
  const e = await movedDest(); const a = e.api;
  a.clearRoute();
  assert.deepStrictEqual([a.state.originMoved, a.state.destMoved, a.state.destNode], [false, false, -1]);
});
await ok('a GPS start (SZ_HERE) shows the words and stays the GPS fix across a travel-mode change', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, SZ_HERE_OF(e)); await snap(e, 'origin', 10);
  assert.strictEqual(a.state.oIn, 'Current location');
  assert.strictEqual(a.originInput._szHere, true);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  await route(e, {});
  a.setTravelMode('walk');
  await snap(e, 'origin', 10);
  assert.strictEqual(a.state.oIn, 'Current location');
  assert.strictEqual(a.originInput._szHere, true);   // still the device position
});
await ok('the GPS state is a flag, not the text: a place named like it is a place', async () => {
  const e = make(); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'Main St'); await snap(e, 'origin', 10);
  assert.strictEqual(a.originInput._szHere, false);
  a.win.__streetzim_originBeingEdited = true;
  a.setOriginFromLatLon(5, 5, SZ_HERE_OF(e));          // a GPS auto-fill while typing: skipped
  assert.strictEqual(e.snaps.length, 0);
  a.win.__streetzim_originBeingEdited = false;
  a.setOriginFromLatLon(5, 5, 'Current location');     // the legacy English token still means GPS
  await snap(e, 'origin', 50);
  assert.strictEqual(a.originInput._szHere, true);
  a.clearRoute();
  assert.strictEqual(a.originInput._szHere, false);
});
await ok('in German the GPS start reads "Aktueller Standort" and is still the GPS fix after a mode change', async () => {
  globalThis.SZ_I18N = { 'routing.current_location': 'Aktueller Standort' };
  try {
    const e = make(); const a = e.api;
    a.setOriginFromLatLon(1, 1, SZ_HERE_OF(e)); await snap(e, 'origin', 10);
    assert.strictEqual(a.state.oIn, 'Aktueller Standort');
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
    await route(e, {});
    a.setTravelMode('walk');
    await snap(e, 'origin', 10);
    // Re-planned from the flag: the German words are not the English token.
    assert.strictEqual(a.originInput._szHere, true);
    assert.strictEqual(a.state.oIn, 'Aktueller Standort');
  } finally {
    globalThis.SZ_I18N = null;
  }
});
await ok('a GPS start picked while the graph loads is flagged too (queued pick)', async () => {
  const e = make({ noGraph: true }); const a = e.api;
  a.setOriginFromLatLon(1, 1, SZ_HERE_OF(e));
  assert.strictEqual(a.state.oIn, 'Current location');
  assert.strictEqual(a.originInput._szHere, true);
  await new Promise((r) => setTimeout(r, 150));      // the retry gives up (no load in flight)
});
await ok('the failure states are translated (pseudo-locale brackets them)', async () => {
  globalThis.SZ_I18N_PSEUDO = true;
  try {
    let e = make(); let a = e.api;
    a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
    await route(e, null);
    assert.deepStrictEqual([a.state.status, a.state.statusState], ['[No route found]', 'no-route']);
    e = make(); a = e.api;
    a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
    e.routes.shift().rej(new Error('boom')); await settle();
    assert.deepStrictEqual([a.state.status, a.state.statusState], ['[Routing failed]', 'failed']);
    e = make(); a = e.api;
    a.setTravelMode('walk');
    a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
    await route(e, null);
    assert.strictEqual(a.state.status, '[No walking route found]');
  } finally {
    globalThis.SZ_I18N_PSEUDO = false;
  }
});
// Far ends (routeEndsNote): an end 2 km or more from the point picked says how far.
async function farRoute(oSnap, dSnap, extra) {
  const e = make({ realDistance: true }); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10, ...oSnap);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20, ...dSnap);
  await route(e, extra || {});
  return a.state;
}
await ok('a destination far from every road: the note gives the distance', async () => {
  const st = await farRoute([1, 1], [2, 2.1]);
  assert.strictEqual(st.status, `The route ends ${km(hav(2, 2, 2, 2.1))} from the destination`);
  assert.strictEqual(st.statusState, 'done');
});
await ok('a start far from its pick: the note says the start', async () => {
  const st = await farRoute([1.05, 1], [2, 2]);
  assert.strictEqual(st.status, `The route starts ${km(hav(1, 1, 1.05, 1))} from the start point`);
});
await ok('both ends far: one note with both distances, in order', async () => {
  const st = await farRoute([1.05, 1], [2, 2.1]);
  assert.strictEqual(st.status, `The route starts ${km(hav(1, 1, 1.05, 1))} from the start point`
    + ` and ends ${km(hav(2, 2, 2, 2.1))} from the destination`);
});
await ok('ends under 2 km from their picks: no note', async () => {
  const st = await farRoute([1.012, 1], [2, 2.017]);        // about 1.3 and 1.9 km
  assert.ok(hav(2, 2, 2, 2.017) > 1800 && hav(2, 2, 2, 2.017) < 2000);
  assert.strictEqual(st.status, '');
});
await ok('a destination the router moved far: the note gives the final distance', async () => {
  const st = await farRoute([1, 1], [2, 2.001], { endMoved: { node: 21, lat: 2.1, lon: 2.1 } });
  assert.strictEqual(st.status, `The route ends ${km(hav(2, 2, 2.1, 2.1))} from the destination`);
  assert.strictEqual(st.destMoved, true);
});
await ok('a destination the router moved a little: the moved note, not a distance', async () => {
  const st = await farRoute([1, 1], [2, 2], { endMoved: { node: 21, lat: 2.005, lon: 2 } });
  assert.strictEqual(st.status, MOVED_D);
});
await ok('a destination 3 km from its pick gets the note', async () => {
  const st = await farRoute([1, 1], [2, 2.027]);          // about 3.0 km
  assert.ok(hav(2, 2, 2, 2.027) > 2900 && hav(2, 2, 2, 2.027) < 3100);
  assert.strictEqual(st.status, `The route ends ${km(hav(2, 2, 2, 2.027))} from the destination`);
});
await ok('folded (a phone), the header carries the far-end note in short', async () => {
  // The panel folds over the route whatever the note; the folded header
  // is what shows, so the note goes there too. Folded before (an earlier
  // route, or the reader) or folded now: the same.
  for (const before of [false, true]) {
    const e = make({ realDistance: true, vh: 100, panelH: 80 }); const a = e.api;
    if (before) a.state.fold();
    a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10, 1, 1);
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20, 2, 2.1);
    await route(e, {});
    assert.strictEqual(a.state.minimized, true);
    assert.ok(a.state.hint.endsWith(` · ends ${km(hav(2, 2, 2, 2.1))} away`), a.state.hint);
  }
  const e = make({ realDistance: true }); const a = e.api;     // near ends: no note
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10, 1, 1);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20, 2, 2.001);
  await route(e, {});
  assert.ok(!a.state.hint.includes('away'), a.state.hint);
});
await ok('a phone\'s panel does not fold away from a box being typed in', async () => {
  // Folding hides the boxes; a box with the cursor would lose it and the
  // typing with it. Not in a box (a suggestion picked takes the cursor out): folds.
  for (const [inBox, folds] of [['originInput', false], ['destInput', false], [null, true]]) {
    const e = make({ vh: 100, panelH: 80 }); const a = e.api;
    a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
    a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
    if (inBox) a.focus(a[inBox]);
    await route(e, {});
    assert.strictEqual(a.state.minimized, folds, String(inBox));
  }
});
await ok('a route that lands while Directions is under another panel folds it when it shows again', async () => {
  const e = make({ vh: 100, panelH: 80 }); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20);
  a.hideCard(true);                                   // Nearby opened while the route computes
  await route(e, {});
  assert.strictEqual(a.state.minimized, false);       // nothing measured under the other panel
  a.showAgain();                                      // Nearby closed: Directions back, folded
  assert.strictEqual(a.state.minimized, true);
});
await ok('the short note names the start, or both ends', async () => {
  let st = await farRoute([1.05, 1], [2, 2]);
  assert.ok(st.hint.endsWith(` · starts ${km(hav(1, 1, 1.05, 1))} away`), st.hint);
  st = await farRoute([1.05, 1], [2, 2.1]);
  assert.ok(st.hint.endsWith(` · starts ${km(hav(1, 1, 1.05, 1))}, ends ${km(hav(2, 2, 2, 2.1))} away`), st.hint);
});
await ok('a route that lands while a newer pick snaps is described by its own picks', async () => {
  const e = make({ realDistance: true }); const a = e.api;
  a.setOriginFromLatLon(1, 1, 'O'); await snap(e, 'origin', 10, 1, 1);
  a.setDestFromLatLon(2, 2, 'D'); await snap(e, 'dest', 20, 2, 2);
  a.setDestFromLatLon(3, 3, 'D2');                          // its snap is still pending
  await route(e, {});                                       // the route to D lands first
  assert.strictEqual(a.state.status, '');
});
await ok('clear invalidates both picks waiting for a cold graph', async () => {
  const e = make({ noGraph: true }); const a = e.api;
  a.graphLoading();
  a.setOriginFromLatLon(1, 1, 'Old origin');
  a.setDestFromLatLon(2, 2, 'Old destination');
  a.clearRoute();
  a.graphLoaded();
  await new Promise((r) => setTimeout(r, 125));
  assert.deepStrictEqual(e.snaps, []);
  assert.deepStrictEqual([a.state.oIn, a.state.dIn, a.state.status], ['', '', '']);
});
await ok('only the latest pick per endpoint snaps when the graph becomes ready', async () => {
  const e = make({ noGraph: true }); const a = e.api;
  a.graphLoading();
  a.setDestFromLatLon(1, 1, 'Old');
  a.setDestFromLatLon(2, 2, 'Latest');
  a.graphLoaded();
  await new Promise((r) => setTimeout(r, 125));
  assert.deepStrictEqual(e.snaps.map((s) => s.lat), [2]);
  await snap(e, 'dest', 20);
  assert.strictEqual(a.state.dIn, 'Latest');
});
// ---- the whole of 500-610 (initRouting) on stubbed browser globals: the
// panel's markup as fake elements, MapLibre, the Geolocation API, fetch and
// Worker. With `real` off nearestNode / findRoute are promises the test
// resolves; on, the engine runs on the small spatial graph below. Page
// timers are unref'd: the ten-minute caps must not hold the process.
const PARTS = `${REPO}/resources/viewer/src/index`;
const part = (n) => fs.readFileSync(`${PARTS}/${n}`, 'utf8');
const APP = ['500-routing-panel.js', '510-routing-graph-formats.js', '520-routing-graph-load-and-snap.js',
  '530-routing-astar.js', '540-routing-worker-bridge.js', '550-routing-pickers.js', '600-driving-mode.js',
  '610-driving-hud-hooks.js'].map(part).join('\n').replace(/<\/script>[\s\S]*$/, '')
  .replace(/\n}\s*$/, `
  env.peek = () => ({ graph, originNode, destNode, lastRoute, travelMode, routingModes, active });
  env.fn = { destPocketMain, findRouteMainThread, findRoute, nearestNode, cancelInFlightRoute, initRoutingWorker, loadGraphGeoms };
  if (env.stub) {
    graph = { getName: () => '', isSpatial: true };
    nearestNode = (lat, lon, which) => new Promise((res, rej) => env.snaps.push({ which, lat, lon, rej,
      res: (node) => res({ node, lat, lon }) }));
    findRoute = (o, d, travel) => new Promise((res, rej) => env.routes.push({ o, d, travel, res, rej }));
  }
}`);
const quiet = { log() {}, warn() {}, error() {} };
const later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; };
const every = (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return t; };
function boot(o = {}) {
  const els = {};
  const docOn = {};
  const document = { activeElement: null, visibilityState: 'visible',
    addEventListener(t, f) { (docOn[t] = docOn[t] || []).push(f); } };
  function mk(id, tag) {
    const L = {}, cls = new Set();
    const e = { id, tag, tagName: (tag || (/input/.test(id) ? 'input' : 'div')).toUpperCase(), value: '', title: '', textContent: '',
      style: { removeProperty() {}, setProperty() {} }, children: [], attrs: {}, cls,
      classList: { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)),
        contains: (c) => cls.has(c), toggle: (c, on) => { if (on === undefined ? !cls.has(c) : on) cls.add(c); else cls.delete(c); } },
      addEventListener(t, f) { (L[t] = L[t] || []).push(f); },
      fire(t, ev = {}) {
        Object.assign(ev, { target: e, preventDefault() {}, stopPropagation() {} });
        (L[t] || []).slice().forEach((f) => f(ev));
      },
      click() { e.fire('click'); },
      focus() { document.activeElement = e; e.fire('focus'); },
      blur() { if (document.activeElement === e) document.activeElement = null; e.fire('blur'); },
      select() {}, scrollIntoView() {}, contains(x) { return x === e || e.children.includes(x); },
      setAttribute(k, v) { e.attrs[k] = String(v); }, getAttribute(k) { return e.attrs[k] ?? null; },
      removeAttribute(k) { delete e.attrs[k]; }, hasAttribute(k) { return k in e.attrs; },
      appendChild(c) { e.children.push(c); return c; }, removeChild(c) { e.children.splice(e.children.indexOf(c), 1); },
      get firstChild() { return e.children[0] || null; },
      querySelector() { return mk('h4'); }, querySelectorAll() { return e.children; },
      getBoundingClientRect() { return { height: 10 }; } };
    return e;
  }
  Object.assign(document, { documentElement: mk('html'), body: mk('body'),
    getElementById: (id) => (els[id] = els[id] || mk(id)), createElement: (t) => mk('', t) });
  const on = {}, layers = new Set(), sources = {};
  const map = { on(t, l, f) { (on[t] = on[t] || []).push(f || l); }, fire(t, e) { (on[t] || []).forEach((f) => f(e)); },
    getCanvas: () => ({ style: {} }), resize() {}, getMaxBounds: () => null, getStyle: () => ({ layers: [] }),
    getLayer: (i) => layers.has(i), removeLayer: (i) => layers.delete(i), addLayer: (l) => layers.add(l.id),
    getSource: (i) => sources[i], removeSource: (i) => { delete sources[i]; },
    addSource: (i, d) => { sources[i] = { d, setData(x) { this.d = x; } }; },
    fitBounds(b) { if (!b.sw) throw new TypeError('fitBounds: empty bounds'); }, easeTo() {}, getCenter: () => [0, 0],
    getZoom: () => 1, getBearing: () => 0, getPitch: () => 0, _queryPlaces: o.query };
  const geo = { gets: [], watch: null, getCurrentPosition(res, rej) { geo.gets.push({ res, rej }); },
    watchPosition(f) { geo.watch = f; return 1; }, clearWatch() { geo.watch = null; } };
  const maplibregl = {
    Marker: function() { return { setLngLat() { return this; }, addTo() { return this; }, remove() {} }; },
    LngLatBounds: function(a) { this.sw = a; this.extend = (c) => { this.sw = this.sw || c; return this; }; } };
  const window = { innerHeight: 800, innerWidth: 400 };
  const env = { els, map, geo, window, document, layers, snaps: [], routes: [], chipCancels: 0, popupCloses: 0, stub: !o.real };
  new Function('env', 'document', 'window', 'map', 'maplibregl', 'navigator', 'location', 'localStorage', 'fetch',
    'config', 'baseUrl', 'Worker', 'console', 'setTimeout', 'setInterval',
    part('145-cards.js') + `
    function _cancelChipLoad() { env.chipCancels++; }
    function _szClosePopup() { env.popupCloses++; }
    var SZ_LANG2 = null; function _szShownNames(r) { return [r.n]; } function szUnit() { return 'metric'; }
    function szFormatDistance(m) { return m + ' m'; } function szDuration(m) { return m + ' min'; }
    function szCoordText(a, b) { return a + ', ' + b; } function szToTrue(lon, lat) { return [lon, lat]; } function dbg() {} function describeError(e) { return '' + e; }
    ` + APP + '\ninitRouting(map, config);')(
    env, document, window, map, maplibregl, { geolocation: o.nogeo ? undefined : geo }, { search: '', href: 'http://x/' },
    { getItem: () => null, setItem() {}, removeItem() {} }, o.fetch || (() => Promise.reject(new Error('offline'))),
    { hasRouting: true, ...o.config }, '', o.Worker, quiet, later, every);
  env.api = window.streetzimRouting;
  env.status = () => els['routing-status'].textContent;
  env.go = () => els['routing-go-row'].cls.has('visible');
  // Both ends snapped and the route between them drawn.
  env.drawn = async () => {
    env.api.open();
    env.api.setOrigin(0, 0, 'A'); env.snaps.shift().res(1); await tick();
    env.api.setDest(0, 1, 'B'); env.snaps.shift().res(2); await tick();
    env.routes.shift().res(LINE()); await tick();
    assert.ok(env.go() && env.layers.has('route-line'));
  };
  // A tap on the map, as the browser gives it: the press, then the field
  // left (`stays`: a phone may leave the cursor in it), then the click.
  env.tap = (at, stays) => {
    for (const t of ['touchstart', 'mousedown']) (docOn[t] || []).forEach((f) => f({}));
    if (!stays && document.activeElement) document.activeElement.blur();
    map.fire('click', { lngLat: { lat: at, lng: at } });
  };
  env.fix = (lat, lon) => ({ coords: { latitude: lat, longitude: lon } });
  return env;
}
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const LINE = () => ({ coords: [[0, 0], [1, 0]], distance: 100, time: 10, roads: [] });
const INVALID = 'Location denied or unavailable';

// A graph of two cells: 0 and 1 in the first, 2 in the second. Streets
// 0-1, and one-way 1->2: node 2 leads nowhere, its one way in lies in the
// other cell.
// Cells of 0.1 degree along the equator, west to east: for each its nodes,
// [lat, lon, ...the nodes its edges lead to]. `v3` off: the first format,
// with the coordinates in the index.
function graphFiles(cells, v3 = true) {
  const blob = (...ints) => {
    const v = new DataView(new ArrayBuffer(ints.length * 4));
    ints.forEach((x, i) => v.setUint32(i * 4, x >>> 0, i > 0));
    return v.buffer;
  };
  const all = cells.flat(), files = {}, meta = [];
  let base = 0;
  cells.forEach((nodes, id) => {
    const adj = [0], edges = [], at = nodes.flatMap((n) => n.slice(0, 2));
    for (const n of nodes) {
      for (const to of n.slice(2)) edges.push(to, (50 << 24) | 1000, 0xFFFFFFFF, 0, 11);
      adj.push(edges.length / 5);
    }
    meta.push(0, id, ...(v3 ? [base] : []), nodes.length, edges.length / 5, 0);
    files[`routing-data/graph-cell-0000${id}.bin`] = blob(0x535A5243, v3 ? 2 : 1, id, nodes.length, edges.length / 5, 0, 0,
      ...(v3 ? at : nodes.map((n, i) => base + i)), ...adj, ...edges, 0);
    base += nodes.length;
  });
  files['routing-data/graph-cells-index.bin'] = blob(0x535A4349, v3 ? 3 : 1, all.length, all.reduce((n, x) => n + x.length - 2, 0),
    0, 0, cells.length, 10, ...(v3 ? [] : all.flatMap((n) => n.slice(0, 2))), ...meta, 0);
  return files;
}
const GRAPH = graphFiles([[[500000, 500000, 1], [500000, 900000, 0, 2]], [[500000, 1100000]]]);
function graphFetch(files = GRAPH) {
  const f = async (url) => {
    f.n[url] = (f.n[url] || 0) + 1;
    if (f.down.has(url)) throw new Error('network');
    const b = files[url];
    return { ok: !!b, status: b ? 200 : 404, headers: { get: () => null }, arrayBuffer: async () => b.slice(0) };
  };
  f.n = {}; f.down = new Set();
  return f;
}
async function bootReal(o = {}) {
  const fetch = graphFetch();
  const e = boot({ real: true, fetch, ...o });
  e.api.open();
  for (let i = 0; i < 50 && !e.api.graphReady; i++) await tick(10);
  assert.ok(e.api.graphReady);
  await tick();
  return Object.assign(e, { fetch: o.fetch || fetch });
}

await ok('the start field opened and left alone does not block the location button', async () => {
  const e = boot(); e.api.open();
  const f = e.els['routing-origin-input'];
  f.focus(); f.blur();
  e.els['routing-gps-btn'].click();
  e.geo.gets[0].res(e.fix(1, 1)); await tick();
  assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat]), [['origin', 1]]);
  // Nor, typed in and the panel closed, the next "Directions to here".
  const g = boot(); g.api.open();
  g.els['routing-origin-input'].focus(); g.els['routing-origin-input'].fire('input'); g.api.close();
  g.window.__streetzimLastLoc = { lat: 3, lon: 3, ts: Date.now() };
  g.api.open(); g.api.setOrigin(3, 3, g.window.SZ_HERE || '\u2316here');
  assert.deepStrictEqual(g.snaps.map((s) => s.which), ['origin']);
});
await ok('no route to the new destination: the old one, and its Start, go', async () => {
  for (const how of ['no route', 'engine failed', 'no road near']) {
    const e = boot(); await e.drawn();
    e.api.setDest(5, 5, 'C');
    if (how === 'no road near') e.snaps.shift().rej(new Error('none'));
    else {
      e.snaps.shift().res(3); await tick();
      if (how === 'no route') e.routes.shift().res(null); else e.routes.shift().rej(new Error('boom'));
    }
    await tick();
    assert.deepStrictEqual([e.go(), e.layers.has('route-line'), e.api.hasRoute], [false, false, false], how);
    e.els['routing-drive'].click();
    assert.strictEqual(e.api.driveActive, false, how);
  }
});
// A route from steps [metres east, metres north] near the equator, roads as
// [flags, steps, class]; the arrow the HUD shows once the reader is `at`
// metres along it.
function stepsRoute(roads) {
  const m = 6371000 * Math.PI / 180;
  let x = 0, y = 0;
  const coords = [[0, 0]];
  const out = roads.map(([flags, steps, cls = 11], i) => {
    let distM = 0;
    for (const [e, n] of steps) {
      x += e; y += n; coords.push([x / m, y / m]);
      distM += Math.round(Math.hypot(e, n) * 10) / 10;
    }
    return { nameIdx: i, flags, cls0: cls, cls1: cls, distM };
  });
  return { coords, distance: out.reduce((t, r) => t + r.distM, 0), time: 60, roads: out };
}
async function hudArrows(roads, ats) {
  const e = boot(), route = stepsRoute(roads), m = 6371000 * Math.PI / 180;
  e.api.open();
  e.api.setOrigin(0, 0, 'A'); e.snaps.shift().res(1); await tick();
  e.api.setDest(0, 1, 'B'); e.snaps.shift().res(2); await tick();
  e.routes.shift().res(route); await tick();
  e.els['routing-drive'].click();
  assert.strictEqual(e.api.driveActive, true);
  return ats.map((at) => {
    let i = 1, left = at;
    const len = (k) => Math.hypot(route.coords[k][0] - route.coords[k - 1][0], route.coords[k][1] - route.coords[k - 1][1]) * m;
    while (left > len(i)) left -= len(i++);
    const f = left / len(i), [a, b] = [route.coords[i - 1], route.coords[i]];
    e.geo.watch({ coords: { latitude: a[1] + f * (b[1] - a[1]), longitude: a[0] + f * (b[0] - a[0]), speed: null, heading: null } });
    return e.els['drive-arrow'].textContent;
  });
}
await ok('the turn arrow is the turn at the junction, wherever the road bends before it', async () => {
  // East, a left bend on the same street, then right at the junction.
  const bend = [[0, [[200, 0], [0, 200]]], [0, [[150, 0], [0, 50]]]];
  assert.deepStrictEqual(await hudArrows(bend, [20, 150, 250, 390]), ['↷', '↷', '↷', '↷']);
  // A right bend, then left; a right bend, then straight on.
  assert.deepStrictEqual(await hudArrows([[0, [[200, 0], [0, -200]]], [0, [[150, 0]]]], [20, 390]), ['↶', '↶']);
  assert.deepStrictEqual(await hudArrows([[0, [[200, 0], [0, -200]]], [0, [[0, -150]]]], [20, 390]), ['↑', '↑']);
  // A point given twice at the junction does not turn the arrow north.
  assert.deepStrictEqual(await hudArrows([[0, [[200, 0], [0, 0]]], [0, [[0, 0], [0, -150]]]], [20]), ['↷']);
});
await ok('a route across the antimeridian is followed on both sides of it', async () => {
  // Taveuni: east over 180, positions in -180..180 as the graph has them,
  // the road a little north and south of its line.
  const hud = part('600-driving-mode.js');
  const fn = (name) => new RegExp('\\n  function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}').exec(hud)[0];
  const api = new Function('const szToTrue = (lon, lat) => [lon, lat];' + ['haversineMeters', 'bearingDeg', 'augmentRouteForDriving', 'projectOnRoute'].map(fn).join('') +
    '\nreturn { augment: augmentRouteForDriving, project: projectOnRoute };')();
  const coords = [];
  for (let i = -20; i <= 20; i++) coords.push([i < 0 ? 180 + i / 1000 : -180 + i / 1000, -16.8 + (i % 2) / 5000]);
  coords[20][0] = -179.9999;
  const r = api.augment({ coords, distance: 4300, time: 60, roads: [] });
  for (const i of [3, 10, 19, 20, 25, 38]) {
    const [a, b] = [coords[i], coords[i + 1]];
    const lon = a[0] * b[0] < 0 ? 179.99955 : (a[0] + b[0]) / 2;
    const p = api.project(r, (a[1] + b[1]) / 4 - 16.8 / 2, lon);       // a fix some metres beside the road
    const want = (r.cumM[i] + r.cumM[i + 1]) / 2;
    assert.ok(Math.abs(p.distAlong - want) < 60 && p.offMeters < 12, `${i}: ${p.distAlong} for ${want}, ${p.offMeters} m off`);
  }
});
// Steps mirrored: the same road where traffic keeps to the other side.
const mirrored = (roads) => roads.map(([f, steps, c]) => [f, steps.map(([e, n]) => [e, -n]), c]);
await ok('the arrow for an exit or an on-ramp points to its side', async () => {
  // East on a motorway, off it at 6 degrees to the right (or left).
  const exit = [[0, [[500, 0]], 1], [2, [[100, -10.5], [60, -60]], 2], [0, [[0, -100]], 7]];
  assert.deepStrictEqual(await hudArrows(exit, [100]), ['↗']);
  assert.deepStrictEqual(await hudArrows(mirrored(exit), [100]), ['↖']);
  // The on-ramp of a diamond interchange, a left turn off the street.
  const on = [[0, [[300, 0]], 7], [2, [[0, 150]], 2], [0, [[-200, 100]], 1]];
  assert.deepStrictEqual(await hudArrows(on, [100]), ['↶']);
  assert.deepStrictEqual(await hudArrows(mirrored(on), [100]), ['↷']);
  // Straight ahead as far as the map says: no side is made up.
  assert.deepStrictEqual(await hudArrows([[0, [[500, 0]], 1], [2, [[100, 1]], 2], [0, [[0, -100]], 7]], [100]), ['↑']);
});
await ok('a roundabout is shown the way the route goes round it', async () => {
  // East to a roundabout, round it counter-clockwise (traffic on the right)
  // past the south side, and off to the east again.
  const ring = [[0, [[200, 0]]], [1, [[10, -15], [15, -5], [15, 5], [10, 15]]], [0, [[200, 0]]]];
  assert.deepStrictEqual(await hudArrows(ring, [100, 230]), ['↺', '↱']);
  assert.deepStrictEqual(await hudArrows(mirrored(ring), [100, 230]), ['↻', '↰']);
  // First exit, one segment on the ring: the way through, not a guess ...
  const quick = [[0, [[200, 0]]], [1, [[10, -10]]], [0, [[0, -200]]]];
  assert.deepStrictEqual(await hudArrows(quick, [100]), ['↷']);
  // ... unless another roundabout of the route tells the side.
  const both = [...quick, [1, [[-15, -10], [-5, -15], [5, -15], [15, -10]]], [0, [[0, -200]]]];
  assert.deepStrictEqual(await hudArrows(both, [100, 300]), ['↺', '↺']);
  // The way starts, or ends, on the ring.
  assert.deepStrictEqual(await hudArrows([[1, [[10, -15], [15, -5], [15, 5]]], [0, [[200, 0]]]], [5]), ['↱']);
  assert.deepStrictEqual(await hudArrows(ring.slice(0, 2), [100]), ['↺']);
});
await ok('Start does not lead along the old route while a new destination is routed', async () => {
  const e = boot(); await e.drawn();
  e.api.setDest(5, 5, 'C');
  e.els['routing-drive'].click();
  assert.strictEqual(e.api.driveActive, false);
  e.snaps.shift().res(3); await tick();
  e.els['routing-drive'].click();
  assert.strictEqual(e.api.driveActive, false);
  e.routes.shift().res(LINE()); await tick();
  e.els['routing-drive'].click();
  assert.strictEqual(e.api.driveActive, true);
});
await ok('a route stopped by opening a field is planned again when the field is left', async () => {
  const e = boot(); e.api.open();
  e.api.setOrigin(0, 0, 'A'); e.snaps.shift().res(1); await tick();
  e.api.setDest(0, 1, 'B'); e.snaps.shift().res(2); await tick();
  assert.strictEqual(e.routes.length, 1);
  e.els['routing-dest-input'].focus(); await tick();
  e.els['routing-dest-input'].blur(); await tick();
  assert.strictEqual(e.routes.length, 2);
});
await ok('Directions asked for stops a category still loading, whose results would cover the panel', async () => {
  for (const [how, ask] of Object.entries({ open: (e) => e.api.open(), directionsTo: (e) => e.api.directionsTo(2, 2, 'D') })) {
    const e = boot();
    assert.strictEqual(e.chipCancels, 0, how);
    ask(e);
    assert.strictEqual(e.chipCancels, 1, how + ', the panel closed');
    ask(e);
    assert.strictEqual(e.chipCancels, 2, how + ', the panel open already');
    assert.strictEqual(e.popupCloses, 2, how + ': the popup it was asked from');
    assert.strictEqual(e.api.panelActive, true);
  }
});
await ok('directionsTo: a late fix does not replace a start chosen since', async () => {
  const chosen = {
    'map tap': (e) => e.map.fire('click', { lngLat: { lat: 7, lng: 7 } }),
    pick: (e) => { e.api.setOrigin(7, 7, 'Mine'); },
    typing: (e) => { const f = e.els['routing-origin-input']; f.focus(); f.value = 'x'; f.fire('input'); f.blur(); },
    clear: (e) => e.api.clear(), close: (e) => e.api.close(),
  };
  for (const [how, choose] of Object.entries(chosen)) {
    const e = boot(); e.api.directionsTo(2, 2, 'D');
    assert.strictEqual(e.api.panelActive, true);
    assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat]), [['dest', 2]], how);
    choose(e);
    const n = e.snaps.length;
    e.geo.gets[0].res(e.fix(1, 1)); await tick();
    assert.ok(!e.snaps.slice(n).some((s) => s.which === 'origin'), how);
  }
  assert.ok(boot().api.version >= 7);
});
await ok('directionsTo: a fresh fix at once, a late one after a mode change', async () => {
  const e = boot(); e.window.__streetzimLastLoc = { lat: 3, lon: 4, ts: Date.now() };
  e.api.directionsTo(2, 2, 'D');
  assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat, s.lon]), [['dest', 2, 2], ['origin', 3, 4]]);
  assert.deepStrictEqual([e.geo.gets.length, e.els['routing-dest-input'].value], [0, '']);
  // The destination snapped again for walking is not a newer choice of start.
  const w = boot({ config: { routingModes: ['walk'] } }); w.api.directionsTo(2, 2, 'D');
  w.api.setTravelMode('walk'); w.snaps.length = 0;
  w.geo.gets[0].res(w.fix(1, 1)); await tick();
  assert.deepStrictEqual(w.snaps.map((s) => [s.which, s.lat]), [['origin', 1]]);
  // Refused: said, unless another start was chosen meanwhile.
  const r = boot(); r.api.directionsTo(2, 2, 'D'); r.geo.gets[0].rej(new Error('denied'));
  assert.strictEqual(r.status(), INVALID);
});
await ok('the second of two quick taps on the map is the destination', async () => {
  const e = boot(); e.api.open();
  e.map.fire('click', { lngLat: { lat: 1, lng: 1 } }); e.map.fire('click', { lngLat: { lat: 9, lng: 9 } });
  assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat]), [['origin', 1], ['dest', 9]]);
});
await ok('"Current location" comes back when its field is left as it was', async () => {
  const e = boot(); e.window.__streetzimLastLoc = { lat: 1, lon: 1, ts: Date.now() }; e.api.open();
  e.els['routing-gps-btn'].click(); e.snaps.shift().res(1); await tick();
  const f = e.els['routing-origin-input'], said = f.value;
  assert.ok(said);
  f.focus(); await tick();
  assert.strictEqual(f.value, '');
  f.blur(); await tick();
  assert.deepStrictEqual([f.value, e.peek().originNode], [said, 1]);
});
await ok('closing the panel while navigating closes it', async () => {
  const e = boot(); await e.drawn();
  e.els['routing-drive'].click(); assert.strictEqual(e.api.driveActive, true);
  e.api.close();
  assert.deepStrictEqual([e.els['routing-panel'].style.display, e.api.panelActive, e.api.driveActive], ['none', false, false]);
});
await ok('Re-route says so until the new route is in, and says when there is none', async () => {
  const e = boot(); await e.drawn();
  const text = () => e.els['drive-status-text'].textContent;
  e.els['routing-drive'].click(); e.geo.watch(e.fix(0.5, 0.2));
  e.els['drive-reroute-btn'].click(); await tick();
  assert.match(text(), /Re-routing/);
  e.geo.watch(e.fix(0.5, 0.2));                             // a fix meanwhile
  e.els['drive-reroute-btn'].click(); await tick();         // and a second, impatient tap
  assert.match(text(), /Re-routing/);
  assert.strictEqual(e.snaps.length, 1);
  e.snaps.shift().res(5); await tick(); e.routes.shift().res(null); await tick();
  assert.deepStrictEqual([text(), e.api.driveActive, e.layers.has('route-line')], ['No route found', true, true]);
  // Tried again, and found.
  e.els['drive-reroute-btn'].click(); await tick();
  e.snaps.shift().res(5); await tick(); e.routes.shift().res(LINE()); await tick();
  assert.strictEqual(text(), '');
});
await ok('enterDriveMode rejects at once when it cannot start, and resolves when it did', async () => {
  const run = async (o, steps) => {
    const e = boot(o); const p = e.api.enterDriveMode('drive', 0, 0, 0, 1).then(() => 'started', (x) => x.message);
    await tick(); await steps(e);
    return [await Promise.race([p, tick(500).then(() => 'still waiting')]), e.api.driveActive];
  };
  const both = async (e) => { e.snaps.shift().res(1); e.snaps.shift().res(2); await tick(); };
  assert.deepStrictEqual(await run({}, async (e) => { await both(e); e.routes.shift().res(LINE()); }), ['started', true]);
  assert.deepStrictEqual(await run({}, async (e) => { await both(e); e.routes.shift().res(null); }), ['no route: No route found', false]);
  assert.deepStrictEqual(await run({}, async (e) => { e.snaps.shift().rej(new Error('x')); }),
    ['no route: Could not find a nearby road', false]);
  assert.deepStrictEqual(await run({ nogeo: true }, async (e) => { await both(e); e.routes.shift().res(LINE()); }),
    ['navigation did not start: no geolocation', false]);
  assert.deepStrictEqual(await run({ real: true }, async () => {}), ['routing data unavailable', false]);
});
await ok('the fields say when nothing matches and when the search failed', async () => {
  const ROW = [{ item: { n: 'Kyoto', a: 1, o: 2 } }];
  for (const [answer, says] of [[() => Promise.resolve([]), 'No results found'],
      [() => Promise.resolve(Object.assign([], { failed: 1 })), 'Search unavailable'],
      [() => Promise.reject(new Error('net')), 'Search unavailable'], [() => Promise.resolve(ROW), 'Kyoto']]) {
    const e = boot({ query: answer }); e.api.open();
    const f = e.els['routing-dest-input'], list = e.els['routing-dest-results'];
    f.focus(); f.value = 'kyoto'; f.fire('input'); await tick(200);
    const text = (x) => x.textContent + x.children.map(text).join('');
    assert.deepStrictEqual([list.style.display, list.children.length, text(list)], ['block', 1, says]);
    assert.deepStrictEqual([f.attrs.role, f.attrs['aria-expanded'], list.attrs.role, list.children[0].attrs.role],
      ['combobox', 'true', 'listbox', 'option']);
    f.fire('keydown', { key: 'Enter' });
    assert.deepStrictEqual(e.snaps, []);                    // a note is not a place
    if (says === 'Kyoto') {
      f.fire('keydown', { key: 'ArrowDown' });
      assert.deepStrictEqual([f.attrs['aria-activedescendant'], list.children[0].attrs['aria-selected']],
        [list.children[0].id, 'true']);
      f.fire('keydown', { key: 'Enter' });
      assert.deepStrictEqual(e.snaps.map((s) => s.which), ['dest']);
    }
  }
});
await ok('main thread: a cell that failed to load is fetched again', async () => {
  const e = await bootReal();
  const cell = 'routing-data/graph-cell-00001.bin';
  e.fetch.down.add(cell);
  e.api.setDest(0.05, 0.11, 'D'); await tick(60);
  assert.strictEqual(e.status(), 'Could not find a nearby road');
  e.fetch.down.clear();
  e.api.setDest(0.05, 0.11, 'D'); await tick(60);
  assert.deepStrictEqual([e.status(), e.peek().destNode], ['Enter start location', 2]);
});
await ok('main thread: a way in from the next cell keeps a destination open', async () => {
  const e = await bootReal();
  assert.strictEqual(await e.fn.destPocketMain(0, 2, { cancelled: () => false }), null);
  assert.deepStrictEqual((await e.fn.findRouteMainThread(0, 2)).coords.map((c) => c[0]), [0.05, 0.09, 0.11]);
});
await ok('main thread: a route from a place to itself can be drawn and navigated', async () => {
  const e = await bootReal();
  assert.deepStrictEqual((await e.fn.findRouteMainThread(1, 1)).coords, [[0.09, 0.05], [0.09, 0.05]]);
  e.api.setOrigin(0.05, 0.09, 'A'); await tick(60); e.api.setDest(0.05, 0.09, 'A'); await tick(80);
  assert.deepStrictEqual([e.status(), e.go()], ['', true]);
  e.els['routing-drive'].click(); e.geo.watch(e.fix(0.05, 0.09));
  assert.strictEqual(e.api.driveActive, true);
});
await ok('main thread: opening a field, or a newer route, stops the search', async () => {
  const e = await bootReal();
  // Slow cells: the search is waiting for one when it is stopped.
  const run = e.fn.findRouteMainThread(0, 2);
  e.fn.cancelInFlightRoute();
  assert.deepStrictEqual(await run, { _cancelled: true });
  const [old, newer] = await Promise.all([e.fn.findRouteMainThread(0, 2), e.fn.findRouteMainThread(0, 1)]);
  assert.deepStrictEqual([old, newer.coords.length], [{ _cancelled: true }, 2]);
});
await ok('a re-route asked for just before navigation ends does not start after it', async () => {
  const e = boot(); await e.drawn(); e.els['routing-drive'].click(); e.geo.watch(e.fix(0.5, 0.2));
  e.els['drive-reroute-btn'].click(); e.els['drive-exit'].click(); await tick(5);
  assert.deepStrictEqual([e.snaps.length, e.go(), e.api.driveActive], [0, true, false]);
});
// The single-file graph of a plain `create_osm_zim.py --routing` build (SZRG
// v4): one street, node 0 to node 1 and back.
const MONO = (() => {
  const ints = [0, 4, 2, 2, 0, 0, 1, 1, 500000, 500000, 500000, 900000, 0, 1, 2,
    1, (50 << 24) | 44000, 0xFFFFFFFF, 0, 11, 0, (50 << 24) | 44000, 0xFFFFFFFF, 0, 11, 0, 0, 1];
  const v = new DataView(new ArrayBuffer(ints.length * 4 + 4));
  ints.forEach((x, i) => v.setUint32(i * 4, x >>> 0, true));
  v.setUint32(0, 0x535A5247);
  v.setUint8(ints.length * 4, 65);
  return { 'routing-data/graph.bin': v.buffer };
})();
await ok('a map with the single-file graph offers cars only, with a worker too', async () => {
  // A walk asked for before the graph is there is planned as a drive.
  const fetch = graphFetch(MONO);
  const e = boot({ real: true, fetch, Worker: class {}, config: { routingModes: ['walk', 'bike'] } });
  assert.strictEqual(e.api.setTravelMode('walk'), true);
  e.api.open();
  for (let i = 0; i < 50 && !e.api.graphReady; i++) await tick(10);
  assert.ok(e.api.graphReady);
  assert.deepStrictEqual(e.api.travelModes, ['drive']);
  assert.strictEqual(e.peek().travelMode, 'drive');
  e.api.setOrigin(0.05, 0.05, 'A'); await tick();
  e.api.setDest(0.05, 0.09, 'B'); await tick();
  assert.strictEqual(e.api.hasRoute, true, e.status());
  // Nothing to choose from, so no buttons for it.
  assert.strictEqual(e.api.setTravelMode('bike'), false);
});
await ok('without a worker only cars are offered, and a walk asked for is a drive', async () => {
  const e = await bootReal({ config: { routingModes: ['walk', 'bike'] } });
  assert.deepStrictEqual(e.api.travelModes, ['drive']);
  assert.strictEqual(e.els['routing-travel-row'].style.display, 'none');
  assert.strictEqual(e.api.setTravelMode('walk'), false);
  e.api.setOrigin(0.05, 0.05, 'O'); await tick(60); e.api.setDest(0.05, 0.09, 'D'); await tick(80);
  assert.deepStrictEqual([e.status(), e.go()], ['', true]);
});
await ok('a worker script that did not arrive is asked for again, a missing one is not', async () => {
  const script = 'routing-worker.js';
  const busy = (f, down) => {
    if (down === 'lost') f.down.add(script);
    if (down !== 503) return f;
    return Object.assign(async (u) => ({ ...await f(u), ...(u === script ? { ok: false, status: 503 } : {}) }), f);
  };
  for (const down of ['lost', 503, false]) {
    const fetch = busy(graphFetch(), down);
    const e = await bootReal({ Worker: class {}, fetch, config: { routingModes: ['walk'] } });
    const n = fetch.n[script];
    await e.fn.nearestNode(0.05, 0.05, 'origin');
    assert.strictEqual(fetch.n[script], down ? n + 1 : 1);
    // Walking is on offer as long as the worker may still come.
    assert.deepStrictEqual(e.api.travelModes, down ? ['drive', 'walk'] : ['drive']);
  }
});

// What the panel shows, and which nodes its ends have.
const O = 'routing-origin-input', D = 'routing-dest-input';
const shows = (e) => [e.els[O].value, e.els[D].value, e.peek().originNode, e.peek().destNode, e.status(), e.els['routing-status'].attrs['data-state']];
const typeIn = (e, id, text) => { const f = e.els[id]; f.focus(); f.value = text; f.fire('input'); return f; };
const NO_ROAD = 'Could not find a nearby road';
await ok('an end that has no road near it: its box is empty, and the status says why', async () => {
  for (const [set, which] of [['setOrigin', 0], ['setDest', 1]]) {
    const e = boot(); await e.drawn();
    e.api[set](5, 5, 'New'); e.snaps.shift().rej(new Error('cell HTTP 503')); await tick();
    const left = which ? ['A', '', 1, -1] : ['', 'B', -1, 2];
    assert.deepStrictEqual(shows(e), [...left, NO_ROAD, 'failed']);
    // Its field opened and left: still why there is no route.
    const f = e.els[which ? D : O]; f.focus(); f.blur(); await tick();
    assert.deepStrictEqual(shows(e), [...left, NO_ROAD, 'failed']);
    // The other end chosen again: this one still has no road.
    e.api[which ? 'setOrigin' : 'setDest'](6, 6, 'C'); e.snaps.shift().res(9); await tick();
    assert.deepStrictEqual(shows(e).slice(4), [NO_ROAD, 'failed']);
  }
  // The end that fails first, with the other still on its way.
  for (const first of ['setOrigin', 'setDest']) {
    const e = boot(); e.api.open();
    e.api[first](7, 7, 'X'); e.api[first === 'setOrigin' ? 'setDest' : 'setOrigin'](8, 8, 'Y');
    e.snaps.shift().rej(new Error('x')); await tick(); e.snaps.shift().res(7); await tick();
    assert.deepStrictEqual(shows(e), first === 'setOrigin' ? ['', 'Y', -1, 7, NO_ROAD, 'failed'] : ['Y', '', 7, -1, NO_ROAD, 'failed']);
  }
});
await ok('routing data that could not be loaded: the picks that waited for it leave their boxes', async () => {
  const e = boot({ real: true }); e.api.open();
  e.api.setOrigin(0.05, 0.05, 'A'); e.api.setDest(0.05, 0.09, 'B');
  assert.deepStrictEqual(shows(e).slice(0, 2), ['A', 'B']);
  await tick(250);
  assert.deepStrictEqual(shows(e), ['', '', -1, -1, 'Could not load routing data', 'failed']);
  // Loaded after all, for one of them: the reason is over with the next pick.
  const files = graphFetch(); files.down.add('routing-data/graph-cells-index.bin');
  const l = boot({ real: true, fetch: files }); l.api.open();
  l.api.setOrigin(0.05, 0.05, 'A'); await tick(250);
  assert.strictEqual(l.status(), 'Could not load routing data');
  files.down.clear(); l.api.setDest(0.05, 0.09, 'B'); await tick(250);
  assert.deepStrictEqual(shows(l), ['', 'B', -1, 1, 'Enter start location', 'prompt']);
});
await ok('no route found is still said when a field was opened and left', async () => {
  const e = boot(); await e.drawn();
  e.api.setDest(5, 5, 'C'); e.snaps.shift().res(3); await tick(); e.routes.shift().res(null); await tick();
  e.els[O].focus(); assert.strictEqual(e.status(), ''); e.els[O].blur(); await tick();
  assert.deepStrictEqual(shows(e), ['A', 'C', 1, 3, 'No route found', 'no-route']);
});
// A worker that answers init after a while with `how` ('error': it crashed).
globalThis.URL.createObjectURL = () => 'blob:x';
function fakeWorker(how, delay = 0) {
  const W = class {
    constructor() { this.L = {}; W.last = this; }
    addEventListener(t, f) { (this.L[t] = this.L[t] || []).push(f); }
    removeEventListener() {} terminate() {}
    say(t, ev) { (this.L[t] || []).slice().forEach((f) => f(ev)); }
    postMessage(m) {
      if (m.cmd === 'init') later(() => (how === 'error' ? this.say('error', { message: 'x' }) : this.say('message', { data: { type: how } })), delay);
    }
  };
  return W;
}
const withWorker = (files) => { const f = graphFetch(files); return Object.assign(async (u) => (u === 'routing-worker.js'
  ? { ok: true, status: 200, headers: { get: () => null }, text: async () => '' } : f(u)), { n: f.n, down: f.down }); };
await ok('enterDriveMode(walk) goes on as a drive when the worker turns out not to start', async () => {
  for (const how of ['error', 'init-error']) {
    const e = boot({ real: true, fetch: withWorker(), Worker: fakeWorker(how, 150), config: { routingModes: ['walk', 'bike'] } });
    const p = e.api.enterDriveMode('walk', 0.05, 0.05, 0.05, 0.09).then((x) => x.mode, (x) => x.message);
    assert.strictEqual(await Promise.race([p, tick(2000).then(() => 'still waiting')]), 'walk', how);
    assert.deepStrictEqual([e.api.driveActive, e.api.travelMode, e.api.travelModes], [true, 'drive', ['drive']], how);
    assert.deepStrictEqual(shows(e).slice(0, 4), ['Start', 'Destination', 0, 1], how);
  }
});
await ok('a worker that crashes takes walking away, but not under a walk being navigated', async () => {
  for (const walking of [false, true]) {
    const W = fakeWorker('ready');
    const e = boot({ Worker: W, fetch: withWorker(), config: { routingModes: ['walk'] } });
    assert.strictEqual(await e.fn.initRoutingWorker(), true);
    e.api.setTravelMode('walk'); await e.drawn();
    if (walking) e.els['routing-walk'].click();
    assert.strictEqual(e.api.driveActive, walking);
    W.last.say('error', { message: 'crash' }); await tick();
    assert.deepStrictEqual([e.api.travelMode, e.api.travelModes, e.api.driveActive, e.snaps.length],
      walking ? ['walk', ['drive', 'walk'], true, 0] : ['drive', ['drive'], false, 2]);
  }
});
await ok('enterDriveMode: another end chosen meanwhile, or a start that throws, rejects', async () => {
  const e = boot(); let p = e.api.enterDriveMode('drive', 0, 0, 0, 1).then(() => 'started', (x) => x.message);
  await tick(); e.snaps.shift().res(1); e.snaps.shift().res(2); await tick();
  e.api.setDest(9, 9, 'Mine');                              // still being snapped as the route lands
  e.routes.shift().res(LINE());
  assert.deepStrictEqual([await p, e.api.driveActive], ['no route: superseded', false]);
  const u = boot(); p = u.api.enterDriveMode('drive', 0, 0, 0, 1).then(() => 'started', (x) => x.message);
  await tick(); u.snaps.pop().res(2); await tick(); typeIn(u, O, 'Els');   // its start: typed over
  assert.strictEqual(await Promise.race([p, tick(300).then(() => 'still waiting')]), 'no route: superseded');
  const t = boot(); t.api.open(); t.map.easeTo = () => { throw new Error('no camera'); };
  p = t.api.enterDriveMode('drive', 0, 0, 0, 1).then(() => 'started', (x) => x.message);
  await tick(); t.snaps.shift().res(1); t.snaps.shift().res(2); await tick(); t.routes.shift().res(LINE());
  assert.strictEqual(await Promise.race([p, tick(300).then(() => 'still waiting')]), 'navigation did not start: no camera');
  // Not half in it: the panel is back, with the route and its Start.
  assert.deepStrictEqual([t.api.driveActive, t.els['routing-panel'].style.display, t.go()], [false, 'block', true]);
});
await ok('switchDriveMode: not on a route the ends have left; planned for the new mode, then started', async () => {
  const e = boot({ config: { routingModes: ['walk'] } }); await e.drawn();
  e.api.setDest(5, 5, 'C');
  assert.deepStrictEqual([e.api.switchDriveMode('drive'), e.api.driveActive], [false, false]);
  e.snaps.shift().res(3); await tick(); e.routes.shift().res(LINE()); await tick();
  assert.deepStrictEqual([e.api.switchDriveMode('walk'), e.api.driveActive], [true, false]);
  e.snaps.shift().res(1); e.snaps.shift().res(3); await tick(); e.routes.pop().res(LINE()); await tick();
  assert.deepStrictEqual([e.api.driveActive, e.api.lastEnteredMode], [true, 'walk']);
  // A start that throws then: the route that was found is not a failed one.
  const t = boot({ config: { routingModes: ['walk'] } }); await t.drawn();
  t.map.easeTo = () => { throw new Error('no camera'); };
  t.api.switchDriveMode('walk'); t.snaps.shift().res(1); t.snaps.shift().res(2); await tick();
  t.routes.shift().res(LINE()); await tick();
  assert.deepStrictEqual([t.status(), t.go(), t.api.driveActive], ['', true, false]);
});
await ok('Start does not lead along a route whose ends were changed and then not routed', async () => {
  const e = boot(); await e.drawn();
  e.api.setDest(5, 5, 'C'); e.snaps.shift().res(3); await tick();
  e.els[O].focus();                                         // stops the route to C
  e.els['routing-drive'].click();
  assert.strictEqual(e.api.driveActive, false);
});
await ok('typing in a field is newer than its pick still being snapped', async () => {
  const e = boot(); e.window.__streetzimLastLoc = { lat: 1, lon: 1, ts: Date.now() };
  e.api.directionsTo(2, 2, 'D'); e.snaps.shift().res(2); await tick();
  typeIn(e, O, 'San Di'); e.snaps.shift().res(1); await tick();
  assert.deepStrictEqual([...shows(e).slice(0, 4), e.routes.length], ['San Di', 'D', -1, 2, 0]);
  const d = boot(); await d.drawn();
  d.api.setDest(5, 5, 'C'); typeIn(d, D, 'Els'); d.snaps.shift().res(3); await tick();
  assert.deepStrictEqual([...shows(d).slice(0, 4), d.routes.length], ['A', 'Els', 1, 2, 0]);
  // Left without a pick: the end, the box and the route of before.
  d.els[D].value = ''; d.els[D].fire('input'); d.els[D].blur(); await tick();
  assert.deepStrictEqual([...shows(d), d.go()], ['A', 'B', 1, 2, '', 'done', true]);
  // Nor does a route begun since the field was opened run on under the typing.
  for (const id of [O, D]) {
    const r = boot(); r.api.open(); r.api.setOrigin(0, 0, 'A'); r.snaps.shift().res(1); await tick();
    r.api.setDest(0, 1, 'B'); r.els[id].focus(); r.snaps.shift().res(2); await tick();
    r.els[id].value = 'Els'; r.els[id].fire('input'); r.routes.shift().res(LINE()); await tick();
    assert.deepStrictEqual([r.go(), r.status()], [false, ''], id);
  }
  // The same for a pick that waits for the graph.
  let open; const gate = new Promise((r) => { open = r; }), files = graphFetch();
  const q = boot({ real: true, fetch: (u) => gate.then(() => files(u)) }); q.api.open();
  q.api.setOrigin(0.05, 0.05, 'A'); typeIn(q, O, 'San'); open(); await tick(250);
  assert.deepStrictEqual([q.api.graphReady, ...shows(q).slice(0, 4)], [true, 'San', '', -1, -1]);
});
await ok('the position found while the start field is open is the start once it is left, if nothing was typed', async () => {
  const run = async (inField, leave = (x) => x.els[O].blur()) => {
    const e = boot(); e.api.directionsTo(2, 2, 'D'); e.snaps.shift().res(2); await tick();
    e.els[O].focus(); await tick(); inField(e);
    e.geo.gets[0].res(e.fix(1, 1)); await tick();
    assert.deepStrictEqual(e.snaps, []);                    // not under the cursor
    leave(e); await tick();
    return e;
  };
  const e = await run(() => {});
  assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat]), [['origin', 1]]);
  e.snaps.shift().res(1); await tick();
  assert.deepStrictEqual(shows(e).slice(0, 4), ['Current location', 'D', 1, 2]);
  assert.strictEqual(e.routes.length, 1);
  // Left by a tap on the map: that is the start, not another destination.
  const m = await run(() => {}, (x) => { x.tap(7); x.tap(9); });
  assert.deepStrictEqual(m.snaps.map((s) => [s.which, s.lat]), [['origin', 1], ['origin', 7], ['dest', 9]]);
  for (const text of ['San Diego', '']) {                   // typed, and typed and deleted
    const t = await run((x) => { typeIn(x, O, 'San Diego'); x.els[O].value = text; x.els[O].fire('input'); });
    assert.deepStrictEqual([t.snaps, ...shows(t).slice(0, 5)], [[], text, 'D', -1, 2, 'Enter start location']);
  }
  // Typed and deleted after it came, or cleared: another choice than it.
  for (const how of ['typed', 'clear']) {
    const t = boot(); t.api.directionsTo(2, 2, 'D'); t.snaps.shift().res(2); await tick();
    t.els[O].focus(); await tick(); t.geo.gets[0].res(t.fix(1, 1)); await tick();
    if (how === 'clear') t.api.clear(); else { t.els[O].fire('input'); t.els[O].value = ''; }
    t.els[O].blur(); await tick();
    assert.deepStrictEqual(t.snaps, [], how);
  }
  // The field opened while the position is snapped: the same.
  const s = boot(); s.window.__streetzimLastLoc = { lat: 1, lon: 1, ts: Date.now() };
  s.api.directionsTo(2, 2, 'D'); s.snaps.shift().res(2); await tick();
  s.els[O].focus(); await tick(); s.snaps.shift().res(1); await tick();
  assert.deepStrictEqual([s.els[O].value, s.routes.length], ['', 0]);
  s.els[O].blur(); s.snaps.shift().res(1); await tick();
  assert.deepStrictEqual([...shows(s).slice(0, 4), s.routes.length], ['Current location', 'D', 1, 2, 1]);
  // And while the graph is still loading.
  let open; const gate = new Promise((r) => { open = r; }), files = graphFetch();
  const c = boot({ real: true, fetch: (u) => gate.then(() => files(u)) });
  c.window.__streetzimLastLoc = { lat: 0.05, lon: 0.05, ts: Date.now() };
  c.api.directionsTo(0.05, 0.09, 'D'); c.els[O].focus(); await tick();
  open(); await tick(250);
  assert.strictEqual(c.peek().originNode, -1);
  c.els[O].blur(); await tick(150);
  assert.deepStrictEqual([...shows(c).slice(0, 4), c.go()], ['Current location', 'D', 0, 1, true]);
});
await ok('a field typed in, emptied and left says its end again, and a stopped route is resumed', async () => {
  // Typed and left without a pick too: the boxes say what the route is for.
  for (const [id, label] of [[O, 'A'], [D, 'B']]) {
    for (const text of ['', 'x']) {
      const e = boot(); e.api.open();
      e.api.setOrigin(0, 0, 'A'); e.snaps.shift().res(1); await tick();
      e.api.setDest(0, 1, 'B'); e.snaps.shift().res(2); await tick();
      const f = typeIn(e, id, 'x'); f.value = text; f.fire('input'); f.blur(); await tick();
      assert.deepStrictEqual([f.value, e.routes.length], [label, 2], id);
    }
  }
  // Without an end set the text stays: a pick from the list may still come.
  const n = boot(); n.api.open(); typeIn(n, D, 'x').blur(); await tick();
  assert.deepStrictEqual(shows(n).slice(0, 2), ['', 'x']);
  // Another window in front is not the field left.
  for (const id of [O, D]) {
    const w = boot(); await w.drawn(); typeIn(w, id, 'x').fire('blur'); await tick();
    assert.strictEqual(w.els[id].value, 'x');
  }
});
await ok('beside a finished route the boxes name its ends, as Start leads there', async () => {
  for (const id of [O, D]) {
    const e = boot(); await e.drawn(); typeIn(e, id, 'Els').blur(); await tick();
    assert.deepStrictEqual([...shows(e), e.go()], ['A', 'B', 1, 2, '', 'done', true], id);
    // The cursor may still be in the field as Start is tapped (a phone).
    typeIn(e, id, 'Els'); e.els['routing-drive'].click();
    assert.deepStrictEqual([e.api.driveActive, ...shows(e).slice(0, 2)], [true, 'A', 'B'], id);
  }
});
await ok('a search still running when its field is left comes back with it, not over a newer choice', async () => {
  for (const [id, label, set, list] of [[O, 'A', 'setOrigin', 'routing-origin-results'], [D, 'B', 'setDest', 'routing-dest-results']]) {
    for (const how of ['left', 'chosen']) {
      const wait = [], e = boot({ query: () => new Promise((r) => wait.push(r)) }); await e.drawn();
      const f = typeIn(e, id, 'kyoto'); await tick(200); f.blur(); await tick();
      assert.strictEqual(f.value, label);
      if (how === 'chosen') { e.api[set](5, 5, 'C'); e.snaps.shift().res(3); await tick(); }
      wait[0]([{ item: { n: 'Kyoto', a: 1, o: 2 } }]); await tick();
      f.focus(); await tick();
      assert.deepStrictEqual([f.value, e.els[list].style.display === 'block'],
        how === 'left' ? ['kyoto', true] : ['C', false], id + how);
    }
  }
});
await ok('an end chosen replaces what was typed for it, in the field too', async () => {
  for (const [id, set, at] of [[O, 'setOrigin', 0], [D, 'setDest', 1]]) {
    const e = boot(); e.api.open(); typeIn(e, id, 'Els').blur(); await tick();
    assert.strictEqual(shows(e)[at], 'Els');
    e.api[set](5, 5, 'C'); e.snaps.shift().res(3); await tick();
    assert.strictEqual(shows(e)[at], 'C');
  }
});
await ok('a tap on the map from the start field sets the start, whenever the position came', async () => {
  for (const stays of [false, true]) {
    const e = boot(); await e.drawn(); e.els[O].focus();
    e.tap(7, stays); e.tap(9, stays);
    assert.deepStrictEqual(e.snaps.map((s) => [s.which, s.lat]), [['origin', 7], ['dest', 9]], String(stays));
  }
  // A position that came long ago, or none, and a tap from the other field.
  const now = Date.now;
  try {
    const e = boot(); e.api.directionsTo(2, 2, 'D'); e.snaps.shift().res(2); await tick();
    e.els[O].focus(); e.geo.gets[0].res(e.fix(1, 1)); await tick(); e.els[O].blur();
    e.snaps.shift().res(1); await tick();
    Date.now = () => now() + 100; e.tap(8);                 // just after, not from the field
    assert.deepStrictEqual(e.snaps.map((s) => s.which), ['dest']);
  } finally { Date.now = now; }
  const d = boot(); await d.drawn(); d.els[D].focus(); d.tap(7);
  assert.deepStrictEqual(d.snaps.map((s) => s.which), ['dest']);
});
await ok('typing while the ends are snapped for another mode: the end, or its new pick', async () => {
  for (const [id, label, which] of [[O, 'A', 'origin'], [D, 'B', 'dest']]) {
    const e = boot({ config: { routingModes: ['walk'] } }); await e.drawn();
    e.api.setTravelMode('walk'); typeIn(e, id, 'Els');
    e.snaps.forEach((s) => s.res(s.which === 'origin' ? 1 : 2)); await tick();
    assert.deepStrictEqual([e.els[id].value, e.routes.length], ['Els', 0], id);
    e.snaps.length = 0; e.els[id].blur(); await tick();
    assert.deepStrictEqual([e.els[id].value, e.snaps.map((s) => s.which)], [label, [which]], id);
    e.snaps.shift().res(5); await tick();
    assert.strictEqual(e.routes.length, 1, id);
  }
});
await ok('a worker that dies while a field is open leaves its typing, and the position held for it', async () => {
  const W = fakeWorker('ready');
  for (const [id, label] of [[O, 'A'], [D, 'B']]) {
    const e = boot({ Worker: W, fetch: withWorker(), config: { routingModes: ['walk'] } });
    await Promise.all([e.fn.initRoutingWorker(), tick()]); e.api.setTravelMode('walk'); await e.drawn();
    typeIn(e, id, 'Els'); W.last.say('error', { message: 'crash' });
    assert.deepStrictEqual([e.api.travelMode, e.snaps.length], ['drive', 2]);
    e.snaps.shift().res(1); e.snaps.shift().res(2); await tick();
    assert.deepStrictEqual([e.els[id].value, ...shows(e).slice(2, 4)], ['Els', 1, 2]);
    e.els[id].blur(); await tick();
    assert.strictEqual(e.els[id].value, label);
  }
  // The start is the old position, a newer one waits: that is the start.
  const h = boot({ config: { routingModes: ['walk'] } }); h.api.open();
  h.api.setOrigin(1, 1, 'Current location'); h.snaps.shift().res(1); await tick();
  h.api.directionsTo(2, 2, 'D'); h.snaps.shift().res(2); await tick();
  h.els[O].focus(); await tick(); h.geo.gets[0].res(h.fix(3, 3)); await tick();
  h.api.setTravelMode('walk'); h.snaps.forEach((s) => s.res(4)); await tick(); h.snaps.length = 0;
  h.els[O].blur();
  assert.deepStrictEqual(h.snaps.map((s) => [s.which, s.lat]), [['origin', 3]]);
});
await ok('"Finding nearest road" goes when nothing is looked for any more', async () => {
  // The device's position was snapped as its field was opened.
  const e = boot(); e.window.__streetzimLastLoc = { lat: 1, lon: 1, ts: Date.now() }; e.api.open();
  e.els['routing-gps-btn'].click(); e.window.__streetzim_originBeingEdited = true; e.document.activeElement = e.els[O];
  assert.strictEqual(e.status(), 'Finding nearest road...');
  e.snaps.shift().res(1); await tick();
  assert.strictEqual(e.status(), '');
  // A pick typed over.
  const d = boot(); d.api.open(); d.els[D].focus(); d.api.setDest(5, 5, 'C');
  d.els[D].value = 'x'; d.els[D].fire('input');
  assert.strictEqual(d.status(), '');
});
await ok('the reason why there is no route: not hidden by a refused position, not kept for another mode', async () => {
  const e = boot({ config: { routingModes: ['walk'] } }); await e.drawn();
  e.api.setDest(5, 5, 'C'); e.snaps.shift().rej(new Error('x')); await tick();
  e.els['routing-gps-btn'].click(); e.geo.gets[0].rej(new Error('denied'));
  assert.deepStrictEqual(shows(e), ['A', '', 1, -1, NO_ROAD, 'failed']);
  e.api.setTravelMode('walk'); e.snaps.shift().res(1); await tick();
  assert.deepStrictEqual(shows(e).slice(4), ['Enter destination', 'prompt']);
  // The start's own is over with another start, a refused one too.
  for (const refused of [false, true]) {
    const s = boot(); s.api.open();
    if (refused) { s.els['routing-gps-btn'].click(); s.geo.gets[0].rej(new Error('denied')); }
    else { s.api.setOrigin(5, 5, 'X'); s.snaps.shift().rej(new Error('x')); await tick(); }
    assert.deepStrictEqual(shows(s).slice(4), [refused ? INVALID : NO_ROAD, 'failed']);
    s.api.setOrigin(6, 6, 'Y'); s.snaps.shift().res(1); await tick();
    assert.deepStrictEqual(shows(s).slice(4), ['Enter destination', 'prompt']);
  }
  // Beside a route that stands, left from a re-route that failed: said.
  const r = boot(); await r.drawn(); r.els['routing-drive'].click(); r.geo.watch(r.fix(0.5, 0.2));
  r.els['drive-reroute-btn'].click(); await tick(); r.snaps.shift().rej(new Error('x')); await tick();
  r.els['routing-drive'].click(); r.window.__streetzimLastLoc = null;
  r.els['routing-gps-btn'].click(); r.geo.gets.pop().rej(new Error('denied'));
  assert.deepStrictEqual([r.go(), ...shows(r).slice(4)], [true, INVALID, 'done']);
});
await ok('after a re-route without a route, leaving navigation leaves the panel without the old one', async () => {
  const again = async (how, exit) => {
    const e = boot(); await e.drawn(); e.els['routing-drive'].click(); e.geo.watch(e.fix(0.5, 0.2));
    e.els['drive-reroute-btn'].click(); await tick(); await how(e); await tick();
    assert.deepStrictEqual([e.api.driveActive, e.layers.has('route-line')], [true, true]);
    if (exit) exit(e); else e.els['routing-drive'].click(); // now "Exit"
    e.els[O].focus(); e.els[O].blur(); await tick();        // and still said after a look at a field
    return [e.api.driveActive, e.go(), e.layers.has('route-line'), ...shows(e).slice(1)];
  };
  const none = async (e) => { e.snaps.shift().res(5); await tick(); e.routes.shift().res(null); };
  for (const exit of [null, (e) => e.api.exitDriveMode(), (e) => e.els['drive-exit'].click()]) {
    assert.deepStrictEqual(await again(none, exit), [false, false, false, 'B', 5, 2, 'No route found', 'no-route']);
  }
  // Another way to follow the same line is not leaving.
  assert.deepStrictEqual((await again(none, (e) => e.api.switchDriveMode('walk'))).slice(0, 3), [true, true, true]);
  // Not even snapped: the ends, and so the route, are the old ones.
  assert.deepStrictEqual((await again(async (e) => { e.snaps.shift().rej(new Error('x')); })).slice(0, 5), [false, true, true, 'B', 1]);
});

await ok('navigation left while a re-route snaps, then typing: the ends still get their route', async () => {
  const e = boot(); await e.drawn(); e.els['routing-drive'].click(); e.geo.watch(e.fix(0.5, 0.2));
  e.els['drive-reroute-btn'].click(); await tick();
  e.els['routing-drive'].click();                              // "Exit", before the snap answers
  const asked = e.routes.length;
  e.els[O].focus(); e.els[O].value = 'x'; e.els[O].fire('input'); e.els[O].blur(); await tick();
  assert.strictEqual(e.routes.length, asked + 1);
});
await ok('after the location button the cursor is not in the start field', async () => {
  const e = boot(); e.els[O].focus();
  e.els['routing-gps-btn'].click(); await tick();
  assert.notStrictEqual(e.document.activeElement, e.els[O]);
});

// ---- the worker's search and the main thread's give the same
// routing-worker.js, run here.
const realWorker = (fetch) => class {
  constructor() {
    const L = [], self = { postMessage: (data) => setTimeout(() => L.slice().forEach((f) => f({ data })), 0) };
    new Function('self', 'fetch', 'console', fs.readFileSync(`${REPO}/resources/viewer/routing-worker.js`, 'utf8'))(
      self, (u) => fetch(u.replace('http://x/', '')), quiet);
    this.addEventListener = (t, f) => { if (t === 'message') L.push(f); };
    this.removeEventListener = (t, f) => { L.splice(L.indexOf(f), 1); };
    this.postMessage = (data) => setTimeout(() => self.onmessage({ data }), 0);
    this.terminate = () => {};
  }
};
// Two-way roads, each a list of [lat, lon] (1e-7 degrees) joined to nothing else.
const roads = (...lines) => {
  let base = 0;
  return [lines.flatMap((line) => {
    const first = base; base += line.length;
    return line.map((at, i) => [...at, ...(i ? [first + i - 1] : []), ...(i < line.length - 1 ? [first + i + 1] : [])]);
  })];
};
const line = (n, lat, lon, dLat, dLon) => Array.from({ length: n }, (_, i) => [lat + i * dLat, lon + i * dLon]);
const ROAD = line(40, 500000, 100000, 0, 6000), END = 334000;   // its far end, node 39
const START = [0.05, 0.01];
const MOVED = 'Destination moved to the nearest reachable road', START_MOVED = 'Start moved to the nearest reachable road';
await ok('an end on a road cut off from the rest: with and without the worker the same end and the same route', async () => {
  const keep = setInterval(() => {}, 20);
  try {
    // [what, the graph, the tap, the node its route ends at (or its status)]
    const CASES = [
      ['a stub beside the road', roads(ROAD, line(40, 503000, END + 6000, 0, 6000)), [505000, END + 5000], 39],
      ['the road is ~300 m from the stub tapped', roads(ROAD, line(40, 503000, END + 35000, 0, 6000)), [503000, END + 35000], 39],
      ['~700 m: too far', roads(ROAD, line(40, 503000, END + 82000, 0, 6000)), [503000, END + 82000], 'No route found'],
      ['two stubs', roads(ROAD, line(40, 502000, END + 3000, 600, 0), line(40, 502000, END + 4500, 600, 0)), [501800, END + 3700], 39],
      ['a piece of a few metres, the road just beyond', roads(ROAD, line(10, 502000, END, 30, 0)), [502100, END], 39],
    ];
    for (const [what, cells, tap, end] of CASES) {
      for (const v3 of [true, false]) {
        const seen = [];
        for (const worker of [false, true]) {
          const files = graphFiles(cells, v3), fetch = withWorker(files);
          const e = await bootReal(worker ? { fetch, Worker: realWorker(fetch) } : { fetch: graphFetch(files) });
          const go = async (from, to) => {
            e.window.__streetzim_lastRoute = null;
            e.api.clear(); e.api.setOrigin(...from, 'A'); e.api.setDest(...to, 'B');
            for (let i = 0; i < 100 && !/done|no-route|failed/.test(e.els['routing-status'].attrs['data-state']); i++) await tick(10);
            const r = e.window.__streetzim_lastRoute;
            return [...shows(e), r && r.coords, r && r.distance];
          };
          const T = tap.map((x) => x / 1e7);
          seen.push([await go(START, T), await go(T, START)]);
        }
        const name = `${what}, format ${v3 ? 3 : 1}`;
        assert.deepStrictEqual(seen[0], seen[1], name);
        const [to, from] = seen[0];
        if (typeof end === 'string') assert.deepStrictEqual([to[4], from[4]], [end, end], name);
        else {
          assert.deepStrictEqual([to[2], to[3], from[2], from[3]], [0, end, end, 0], name);
          assert.deepStrictEqual(to[6][to[6].length - 1], [END / 1e7, 0.05], name);
          if (/stub/.test(what)) assert.deepStrictEqual([to[4], from[4]], [MOVED, START_MOVED], name);
        }
      }
    }
  } finally { clearInterval(keep); }
});
await ok('main thread: the search for another end stops with its route, and needs the point picked', async () => {
  const e = await bootReal({ fetch: graphFetch(graphFiles(roads(ROAD, line(40, 503000, END + 6000, 0, 6000)))) });
  const g = e.peek().graph, edges = g.edgesOfNode, pick = { dest: { lat: 0.0505, lon: (END + 5000) / 1e7 } };
  assert.strictEqual(await e.fn.findRouteMainThread(0, 40), null);
  assert.strictEqual((await e.fn.findRouteMainThread(0, 40, pick)).endMoved.node, 39);
  let after = -1;                                           // steps since it was stopped
  g.edgesOfNode = (n) => {
    if (after >= 0) after++;
    else if (n === 40) { after = 0; e.fn.cancelInFlightRoute(); }
    return edges.call(g, n);
  };
  assert.deepStrictEqual([await e.fn.findRouteMainThread(0, 40, pick), after], [{ _cancelled: true }, 0]);
  // A long stub is searched with pauses, for the page to draw and to stop it.
  const keep = setInterval(() => {}, 20);
  try {
    const l = await bootReal({ fetch: graphFetch(graphFiles(roads(ROAD, line(3000, 503000, END + 6000, 0, 100)))) });
    const reach = () => l.fn.destPocketMain(0, 40, { cancelled: () => false });
    assert.strictEqual((await reach()).size, 3000);         // and its cell is loaded
    let paused = false; setTimeout(() => { paused = true; }, 0);
    await reach(); assert.ok(paused);
  } finally { clearInterval(keep); }
});
await ok('a route is measured from the start it leaves from, not from a newer pick', async () => {
  const e = boot(); await e.drawn();
  e.api.setOrigin(50, 50, 'Far'); e.api.setDest(0, 1, 'C');
  e.snaps.pop().res(3); await tick(); e.routes.shift().res(LINE()); await tick();
  assert.strictEqual(e.status(), '');
});
await ok('typing that was not picked does not name a place', async () => {
  // Drive to Walk: the ends are snapped again under their own names.
  const e = boot({ config: { routingModes: ['walk'] } }); await e.drawn();
  typeIn(e, D, 'Other place').blur(); typeIn(e, O, 'Elsewhere').blur(); await tick();
  e.els['travel-walk'].click();
  assert.deepStrictEqual(e.snaps.map((s) => [s.lat, s.lon]), [[0, 0], [0, 1]]);
  e.snaps.shift().res(1); e.snaps.shift().res(2); await tick();
  assert.deepStrictEqual(shows(e).slice(0, 2), ['A', 'B']);
  // Start: the boxes say where the route leads.
  const s = boot(); await s.drawn(); typeIn(s, D, 'Other place').blur(); await tick();
  s.els['routing-drive'].click();
  assert.deepStrictEqual([s.api.driveActive, s.els[D].value], [true, 'B']);
  // A route that lands does the same.
  const r = boot(); await r.drawn(); typeIn(r, D, 'Other place').blur(); await tick();
  r.api.setOrigin(3, 3, 'C'); r.snaps.shift().res(5); await tick(); r.routes.shift().res(LINE()); await tick();
  assert.deepStrictEqual(shows(r).slice(0, 4), ['C', 'B', 5, 2]);
});
await ok('no position from the device: a start set before stays, and its route is not a failure', async () => {
  const e = boot(); await e.drawn();
  e.api.directionsTo(5, 5, 'D'); e.snaps.shift().res(5); await tick();
  e.routes.shift().res(LINE()); await tick();
  e.geo.gets[0].rej(new Error('denied'));
  assert.deepStrictEqual([...shows(e), e.go()], ['A', 'D', 1, 5, INVALID, 'done', true]);
  // Denied while that route is still planned: its progress stays.
  const p = boot(); await p.drawn(); p.api.directionsTo(5, 5, 'D');
  p.geo.gets[0].rej(new Error('denied'));
  assert.deepStrictEqual(shows(p).slice(4), ['Finding nearest road...', 'loading']);
  p.snaps.shift().res(5); await tick(); p.routes.shift().res(LINE()); await tick();
  assert.deepStrictEqual(shows(p).slice(4), ['', 'done']);
  // The location button replaces typing left in the field, also when refused.
  const b = boot(); await b.drawn(); typeIn(b, O, 'Els').blur(); await tick();
  b.els['routing-gps-btn'].click(); b.geo.gets[0].rej(new Error('denied'));
  assert.deepStrictEqual(shows(b).slice(0, 5), ['A', 'B', 1, 2, INVALID]);
  // No start at all, and the destination lands after the refusal: said still.
  const n = boot(); n.api.directionsTo(5, 5, 'D'); n.geo.gets[0].rej(new Error('denied'));
  n.snaps.shift().res(5); await tick();
  assert.deepStrictEqual(shows(n), ['', 'D', -1, 5, INVALID, 'failed']);
});
await ok('Re-route can be asked again from further on, or after a while; the newest one counts', async () => {
  const now = Date.now; let at = now();
  Date.now = () => at;
  try {
    const e = boot(); await e.drawn();
    const again = e.els['drive-reroute-btn'], text = () => e.els['drive-status-text'].textContent;
    e.els['routing-drive'].click(); e.geo.watch(e.fix(0.5, 0.2)); again.click(); await tick();
    assert.deepStrictEqual([e.snaps.length, again.disabled], [1, true]);
    e.geo.watch(e.fix(0.51, 0.2));                          // about 1 km on
    assert.strictEqual(again.disabled, false);
    again.click(); await tick();
    assert.deepStrictEqual([e.snaps.map((s) => s.lat), again.disabled], [[0.5, 0.51], true]);
    assert.match(text(), /Re-routing/);                     // the first one is over, not the second
    at += 9000; e.geo.watch(e.fix(0.51, 0.2));              // the same place, but it takes long
    assert.strictEqual(again.disabled, false);
    e.snaps[0].res(4); e.snaps[1].res(5); await tick();
    assert.deepStrictEqual(e.routes.map((r) => r.o), [5]);
    e.geo.watch(e.fix(0.52, 0.2)); again.click(); await tick();
    e.routes.shift().res(LINE()); await tick();             // from the place before
    assert.match(text(), /Re-routing/);
    e.snaps[2].res(6); await tick(); e.routes.shift().res(LINE()); await tick();
    assert.strictEqual(text(), '');
  } finally { Date.now = now; }
});
await ok('the distance off the route is read out once, not with every fix', async () => {
  const now = Date.now; let at = now();
  Date.now = () => at;
  try {
    const e = boot(); await e.drawn(); e.els['routing-drive'].click();
    const said = [], line = e.els['drive-status-text'];
    for (const lat of [0.5, 0.51, 0.52]) { e.geo.watch(e.fix(lat, 0.2)); at += 60000; said.push([line.textContent.slice(0, 9), line.attrs['aria-live']]); }
    e.geo.watch(e.fix(0, 0.2)); at += 60000;                // back on it, and off again
    for (const lat of [0.5, 0.51]) { e.geo.watch(e.fix(lat, 0.2)); at += 60000; }
    said.push(line.attrs['aria-live']);
    assert.deepStrictEqual(said, [['', 'polite'], ['Off route', 'polite'], ['Off route', 'off'], 'polite']);
  } finally { Date.now = now; }
});
await ok('main thread: a search with every cell in memory stops too', async () => {
  const keep = setInterval(() => {}, 20);
  try {
    const cells = roads(ROAD);
    const e = await bootReal({ fetch: graphFetch(graphFiles(cells, true)) }), g = e.peek().graph, edges = g.edgesOfNode;
    let pops = 0;
    g.edgesOfNode = (n) => { pops++; for (const t = performance.now(); performance.now() - t < 25;); return edges.call(g, n); };
    const run = e.fn.findRouteMainThread(0, 39);
    while (pops < 3) await tick();
    e.fn.cancelInFlightRoute();
    const at = pops;
    assert.deepStrictEqual(await run, { _cancelled: true });
    assert.ok(pops <= at + 1, `${pops - at} nodes more`);
  } finally { clearInterval(keep); }
});
await ok('a worker that crashed under a walk: the next route without it is a drive', async () => {
  const fetch = withWorker(), Real = realWorker(fetch);
  let crash;
  class W extends Real {
    constructor() {
      super();
      const add = this.addEventListener, on = [];
      this.addEventListener = (t, f) => { if (t === 'error') on.push(f); add(t, f); };
      crash = () => on.slice().forEach((f) => f({ message: 'crash' }));
    }
  }
  const e = await bootReal({ fetch, Worker: W, config: { routingModes: ['walk'] } });
  e.api.setTravelMode('walk');
  e.api.setOrigin(0.05, 0.05, 'O'); await tick(60); e.api.setDest(0.05, 0.09, 'D'); await tick(80);
  e.els['routing-walk'].click();
  assert.strictEqual(e.api.driveActive, true);
  crash(); await tick();
  assert.deepStrictEqual(e.api.travelModes, ['drive', 'walk']);
  e.els['drive-exit'].click();
  await e.fn.findRoute(0, 1, 'walk').catch(() => {});
  assert.deepStrictEqual([e.api.travelModes, e.api.travelMode], [['drive'], 'drive']);
});
await ok('a walk whose graph did not all arrive fails, and can be asked for again', async () => {
  const fetch = withWorker(), Real = realWorker(fetch);
  let lost = true;
  class W extends Real {
    constructor() {
      super();
      const post = this.postMessage, on = [], add = this.addEventListener;
      this.addEventListener = (t, f) => { if (t === 'message') on.push(f); add(t, f); };
      this.postMessage = (m) => (m.cmd === 'route' && lost
        ? setTimeout(() => on.slice().forEach((f) => f({ data: { type: 'route-done', id: m.id, ok: false, error: 'cell HTTP 503' } })), 0)
        : post(m));
    }
  }
  const e = await bootReal({ fetch, Worker: W, config: { routingModes: ['walk'] } });
  e.api.setTravelMode('walk');
  e.api.setOrigin(0.05, 0.05, 'O'); await tick(60); e.api.setDest(0.05, 0.09, 'D'); await tick(80);
  assert.deepStrictEqual([e.status(), e.api.travelMode, e.api.travelModes], ['Routing failed', 'walk', ['drive', 'walk']]);
  lost = false;
  e.api.setDest(0.05, 0.09, 'D'); await tick(80);
  assert.deepStrictEqual([e.status(), e.api.travelMode, e.go()], ['', 'walk', true]);
});
await ok('main thread: a route stopped goes no further, and frees the cells unless a newer one uses them', async () => {
  const keep = setInterval(() => {}, 20);                   // the page's timers hold no process
  try {
    const slow = async () => {
      const e = await bootReal(), g = e.peek().graph, edges = g.edgesOfNode, compact = g.compact;
      const did = { pops: [], freed: [] };
      g.edgesOfNode = async (n) => { did.pops.push(n); await tick(60); return edges.call(g, n); };
      g.compact = (n) => { did.freed.push(n); return compact.call(g, n); };
      return Object.assign(e, { did });
    };
    // Before its first node.
    const a = await slow(); let run = a.fn.findRouteMainThread(0, 2); a.fn.cancelInFlightRoute();
    assert.deepStrictEqual([await run, a.did], [{ _cancelled: true }, { pops: [], freed: [8] }]);
    // While it waits for a node's cell.
    const b = await slow(); run = b.fn.findRouteMainThread(0, 2); await tick(20); b.fn.cancelInFlightRoute();
    assert.deepStrictEqual([await run, b.did], [{ _cancelled: true }, { pops: [0], freed: [8] }]);
    // In the check whether the destination can be reached (from 1: 0 and 2).
    const c = await slow(); let stop = false;
    run = c.fn.destPocketMain(99, 1, { cancelled: () => stop }); stop = true;
    assert.deepStrictEqual([await run, c.did.pops], [null, [1]]);
    // For a newer one: its cells stay until it is done.
    const d = await slow(); const old = d.fn.findRouteMainThread(0, 2); await tick(20);
    const newer = d.fn.findRouteMainThread(0, 1);
    assert.deepStrictEqual([await old, d.did.freed], [{ _cancelled: true }, []]);
    assert.deepStrictEqual([(await newer).coords.length, d.did.freed], [2, [8]]);
  } finally { clearInterval(keep); }
});
await ok('the road shapes that did not arrive are asked for again by the next route', async () => {
  const e = await bootReal(), g = e.peek().graph;
  let got = 0;
  Object.assign(g, { version: 5, hasGeoms: () => got > 0, attachGeoms() { got++; } });
  const url = 'routing-data/graph-geoms.bin';
  await assert.rejects(e.fn.loadGraphGeoms()); await tick();
  const n = e.fetch.n[url];
  GRAPH[url] = new ArrayBuffer(8);
  try { await e.fn.loadGraphGeoms(); } finally { delete GRAPH[url]; }
  assert.deepStrictEqual([e.fetch.n[url] > n, got], [true, 1]);
});

// ---- the place popup (400-wikidata-popup.js)
function popups(o = {}) {
  const on = {}, open = [], cs = { cursor: 'crosshair' }, wait = [];
  const node = (tag) => ({ tag, style: {}, children: [], attrs: {}, on: {}, textContent: '', innerHTML: '',
    appendChild(c) { this.children.push(c); return c; }, insertBefore(c) { this.children.push(c); }, setAttribute() {},
    addEventListener(t, f) { this.on[t] = f; } });
  const map = { on(t, f) { (on[t] = on[t] || []).push(f); }, getStyle: () => ({ layers: [{ id: 'poi-label' }] }),
    feats: [], queryRenderedFeatures: () => map.feats, project: () => ({ x: 0, y: 0 }), getCanvas: () => ({ style: cs }) };
  const document = { createElement: node, createTextNode: (t) => ({ textContent: t }), activeElement: null };
  class Popup {
    constructor() { this.options = {}; this.took = []; }    // whether each content could take the focus
    setLngLat(at) { this.at = at; return this; } setDOMContent(d) { this.dom = d; this.took.push(this.options.focusAfterOpen); return this; }
    getElement() { return { contains: (x) => !!x && x.popup === this }; }
    addTo() { open.push(this); this.shown = true; return this; } isOpen() { return !!this.shown; } remove() { this.shown = false; }
  }
  const window = { streetzimRouting: o.routing };
  const f = { n: 0, wait };
  new Function('map', 'baseUrl', 'fetch', 'window', 'maplibregl', 'szDisplayLabelOf', '_wikiLocalFacts', '_wikiArticleLinks',
    '_wikiReadLabel', '_wikiAlsoIn', '_szPopupGap', 'WIKI_PACKS', 'document', 'openWikiArticle',
    part('400-wikidata-popup.js') + `\ninitWikidataPopups(map, ${JSON.stringify(o.config || { hasWikidata: true })});`)(
    map, '', () => { f.n++; return new Promise((r) => wait.push((d) => r({ ok: true, json: async () => d }))); }, window, { Popup },
    (p) => p.name, (x) => x, () => o.links || [], () => 'Read', () => null, () => {}, [],
    document, (...a) => o.opened.push(a));
  const tap = async (name, qid, x, geometry = { type: 'Point', coordinates: [0, 0] }) => {
    map.feats = [{ properties: { name, wikidata: qid }, geometry }];
    on.click[0]({ point: { x, y: 0 }, lngLat: { lat: 1, lng: 2 }, originalEvent: {} });
    await tick(540);
  };
  return { map, on, open, cs, f, tap, document, showing: () => open.filter((p) => p.shown) };
}
await ok('a tapped place answers before its facts are in; two taps share the download', async () => {
  const p = popups();
  await p.tap('A', 'Q123', 0);
  assert.strictEqual(p.showing().length, 1);
  const first = p.showing()[0], atOnce = first.dom;
  await p.tap('B', 'Q124', 200);
  assert.strictEqual(p.f.n, 1);
  assert.strictEqual(p.showing().length, 1);
  const second = p.showing()[0], before = second.dom;
  assert.notStrictEqual(second, first);
  p.f.wait[0]({ Q123: { d: 'a' }, Q124: { d: 'b' } }); await tick();
  assert.strictEqual(first.dom, atOnce);                    // the older tap's: left alone, and closed
  assert.notStrictEqual(second.dom, before);
  assert.deepStrictEqual(p.showing(), [second]);
});
await ok('facts that arrive take the focus only from the popup they replace', async () => {
  for (const inside of [true, false]) {
    const p = popups(); await p.tap('A', 'Q123', 0);
    const popup = p.showing()[0];
    p.document.activeElement = inside ? { popup } : { id: 'search' };
    p.f.wait[0]({ Q123: { d: 'a' } }); await tick();
    assert.strictEqual(popup.took.length, 2);
    assert.strictEqual(popup.took[1], inside);
    assert.strictEqual(popup.options.focusAfterOpen, false);
  }
});
await ok('the pointer over the map: the crosshair stays while the routing panel is open', () => {
  for (const [open, want] of [[true, 'crosshair'], [false, '']]) {
    const p = popups({ routing: { panelActive: open } });
    p.on.mousemove[0]({ point: { x: 0, y: 0 } });
    assert.strictEqual(p.cs.cursor, want);
  }
});
await ok('Directions in a popup goes through directionsTo', async () => {
  const asked = [];
  const p = popups({ routing: { panelActive: false, directionsTo: (...a) => asked.push(a) } });
  const btn = p.map._buildDirectionsButton(1, 2, 'A');
  btn.on.click({ target: {} });
  assert.deepStrictEqual(asked, [[1, 2, 'A']]);
});
await ok('Directions from a tapped place lead to the place, not to where the finger was', async () => {
  // The tap is at 1, 2. A lake's outline has no one point: there it counts.
  const line = { type: 'LineString', coordinates: [[0, 0], [5, 5]] };
  for (const [geometry, to] of [[{ type: 'Point', coordinates: [2.35, 1.05] }, [1.05, 2.35]], [line, [1, 2]]]) {
    for (const facts of [false, true]) {                   // before its facts are in, and with them
      const asked = [];
      const p = popups({ routing: { panelActive: false, directionsTo: (...a) => asked.push(a) } });
      await p.tap('A', 'Q123', 0, geometry);
      const popup = p.showing()[0];
      if (facts) { p.f.wait[0]({ Q123: { d: 'a' } }); await tick(); }
      assert.deepStrictEqual(popup.at, { lat: 1, lng: 2 });          // the popup stays by the finger
      popup.dom.children.at(-1).on.click({ target: {} });
      assert.deepStrictEqual(asked, [[...to, 'A']]);
    }
  }
});
await ok('a tapped place on a map with articles and no Wikidata links its article', async () => {
  // The popup of a search result (_szPlacePopupDOM) is part 200's: a stand-in.
  globalThis._szPlacePopupDOM = () => ({ children: [], querySelector: () => null,
    insertBefore(c) { this.children.push(c); } });
  globalThis.szLabelOf = (p) => p.name;
  try {
    for (const has of [true, false]) {
      const o = { config: { hasWikiArticles: has }, links: has ? [{ title: 'Vaduz', prefix: '' }] : [], opened: [] };
      const p = popups(o);
      await p.tap('Vaduz', 'Q1844', 0);
      const got = p.showing()[0].dom.children;
      assert.strictEqual(got.length, has ? 1 : 0);
      if (has) got[0].on.click({ stopPropagation() {} });
      assert.deepStrictEqual(o.opened, has ? [['Vaduz', '']] : []);
    }
  } finally { delete globalThis._szPlacePopupDOM; delete globalThis.szLabelOf; }
});
await ok('the cursor stays a crosshair while a tap picks a route point', async () => {
  const p = popups({ routing: { panelActive: true } });
  p.on.mousemove[0]({ point: { x: 0, y: 0 } });
  assert.strictEqual(p.cs.cursor, 'crosshair');
});
console.log(`${pass} passed`);
