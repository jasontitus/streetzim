
// Last view, Home button and About panel.
//
// Last view: the camera (centre, zoom, and bearing/pitch when not 0) is kept
// in localStorage per map and reopened on the next visit -- unless the URL
// names a view or a place itself (#map=, #dest=, #origin=, #pin=,
// #find=results): a deep link always wins, and a `#map=zoom/lat/lon` view
// is where the map opens (not map-config's, flown from). The same move also
// writes its view into the URL as `#map=` (history.replaceState: no history
// entry, no hashchange), so the address is a link to what is on screen: a
// bookmark, a reload or a reader around the viewer gets it back, as with
// openstreetmap.org (docs/in-zim-apps.md). Only a move the reader made
// (drag, pinch, wheel, keys, the zoom buttons; see initViewMemory) is
// saved; opening, deep links, Home, search and route framing are not, so merely opening the map never pins a view. The saved
// view also records map-config's centre and zoom and is dropped when they
// change: a rebuild that moves the opening view (repackage_zim.py
// --map-center, e.g. hawaii's mid-Pacific fix) keeps the name and bounds,
// and must not be masked by a view saved on the old build. The key is the map's name and
// bounds from map-config.json, not the page path: the /drive/ PWA serves
// every ZIM at the same /drive/viewer/, and a Kiwix book's path changes
// with each new release of the same region, whose saved view still fits.
// Storage can be missing or throw (Kiwix iOS's zim: scheme, private
// windows, a full quota, a sandboxed frame), so every access is guarded
// and the viewer behaves as before without it. Nothing is saved while
// driving mode moves the camera; the view it restores on exit is.
//
// Home returns to the opening view map-config.json ships (centre + zoom;
// see docs/todo-opening-view.md for why that is not a fit to the bounds).
// The light/dark switch (135) sits in Home's control group, below it.
// tests/viewer_ui_js.test.mjs runs this block against stubbed globals.
// BEGIN view-home-about

// The viewer's own release; tests/viewer_ui_js.test.mjs keeps it equal to
// streetzim/__about__.py. A ZIM's map-config.json names the release that
// built it (`generator`); the viewer is patched in later, so both are shown.
// SZ_VIEWER_BUILD tells two viewers of one release apart: tools/build_viewer.py
// writes the viewer's fingerprint into it (a hash of the files a viewer swap
// puts in a map), so a map's About says which viewer it carries (empty in
// the parts).
var SZ_VIEWER_VERSION = '1.0.0';
var SZ_VIEWER_BUILD = '';
var SZ_VIEW_PREFIX = 'streetzim.view.';

function _szStorage() {
  try {
    var s = window.localStorage;
    if (!s) return null;
    s.setItem('streetzim.probe', '1');
    s.removeItem('streetzim.probe');
    return s;
  } catch (e) { return null; }
}

// Distance units. One setting for the whole viewer: the scale bar (click
// it to switch), search distances, Find cards and "Nearby", the place
// sheet, the routing panel and places.html, which reads it from
// localStorage ('streetzim.units'). A saved choice wins; otherwise the
// reader's locale decides: imperial for US English or a US, Liberian or
// Myanmar region, metric for everyone else (en-GB too, for simplicity).
var SZ_UNITS_KEY = 'streetzim.units';
function szLocaleUnit(nav) {
  var langs = [];
  try {
    if (nav && nav.languages && nav.languages.length) langs = Array.prototype.slice.call(nav.languages);
    else if (nav && nav.language) langs = [nav.language];
  } catch (e) {}
  var tag = String(langs[0] || '');
  var region = (/^[a-z]{2,3}(?:-[a-z]{4})?-([a-z]{2})\b/i.exec(tag) || [])[1];
  region = region ? region.toUpperCase() : '';
  return region === 'US' || region === 'LR' || region === 'MM' ? 'imperial' : 'metric';
}
function szReadUnit(storage, nav) {
  try {
    var u = storage && storage.getItem(SZ_UNITS_KEY);
    if (u === 'metric' || u === 'imperial') return u;
  } catch (e) {}
  return szLocaleUnit(nav === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : nav);
}
function szWriteUnit(storage, unit) {
  try { if (storage) storage.setItem(SZ_UNITS_KEY, unit); } catch (e) {}
}
function szUnit() {
  var m = window.__szMap;
  return (m && m._streetzimUnit) || szReadUnit(_szStorage());
}
// 850 m / 1.4 km / 12 km, or 500 ft / 1.4 mi / 12 mi. Unit symbols lower case.
// An isolated left-to-right run in a right-to-left UI (szLtr).
function szFormatDistance(meters, unit) {
  if (meters == null || !isFinite(meters)) return '';
  if (unit === 'imperial') {
    var feet = meters * 3.28084;
    if (feet < 1000) return szLtr(Math.round(feet) + ' ft');
    var miles = meters / 1609.344;
    return szLtr((miles < 10 ? szFixed(miles, 1) : Math.round(miles)) + ' mi');
  }
  if (meters < 1000) return szLtr(Math.round(meters) + ' m');
  return szLtr(szFixed(meters / 1000, meters < 10000 ? 1 : 0) + ' km');
}

// A whole number of minutes as text: "25 min", "2 hr", "2 hr 5 min"
// (always "2 hr 0 min" with showZero, the routing panel's form).
function szDuration(min, showZero) {
  if (min < 60) return szT('time.min', '{m} min', { m: min });
  var h = Math.floor(min / 60), rest = min % 60;
  if (rest === 0 && !showZero) return szT('time.hr', '{h} hr', { h: h });
  return szT('time.hr_min', '{h} hr {m} min', { h: h, m: rest });
}

function _szViewKey(config) {
  var b = config && config.bounds;
  var id = (config && config.name) || '';
  if (b && b.length === 4) {
    id += '|' + b.map(function(v) { return Math.round(v * 1000) / 1000; }).join(',');
  }
  if (!id) id = location.pathname;
  return SZ_VIEW_PREFIX + id;
}

// Does the URL fragment choose the view or a place? Then it wins.
function _szHashSetsView(hash) {
  return /(?:^#|[#&?])(?:map|bounds|dest|origin|pin)=|find=results/.test(hash || '');
}

// A longitude in [-180, 180], as links and saved views carry it: the camera
// of a map across the antimeridian can be past 180.
function _szWrapLon(lon) {
  return lon >= -180 && lon <= 180 ? lon : (((lon + 180) % 360) + 360) % 360 - 180;
}

// Is the point in the map's box? The box of an area across the antimeridian
// is unwrapped (Alaska: 172 to 230, docs/formats.md), so the longitude is
// tried a turn further too. True for a map without a box.
function _szInBox(config, lat, lon) {
  var b = config && config.bounds;
  if (!b || b.length !== 4) return true;
  if (lat < b[1] - 0.01 || lat > b[3] + 0.01) return false;
  return [lon, lon + 360, lon - 360].some(function(x) { return x >= b[0] - 0.01 && x <= b[2] + 0.01; });
}

// The view `#map=zoom/lat/lon` names (applyHash, 120, reads the same), or
// null: none, out of range, or beside `bounds=`, which wins there. With
// `config`, also null for a view outside this map's box or below its
// minZoom, as for a saved view: /drive/ serves every map at one path, so the
// URL can still name the map open before.
function _szHashView(hash, config) {
  hash = hash || '';
  if (/(?:^#|[#&?])bounds=/.test(hash)) return null;
  var m = hash.match(/(?:^#|[#&?])map=(\d+\.?\d*)\/(-?\d+\.?\d*)\/(-?\d+\.?\d*)/);
  if (!m) return null;
  var z = parseFloat(m[1]), lat = parseFloat(m[2]), lon = parseFloat(m[3]);
  if (!_szNum(z, 0, 24) || !_szNum(lat, -90, 90) || !_szNum(lon, -540, 540)) return null;
  if (config && (z < (config.minZoom || 0) || !_szInBox(config, lat, lon))) return null;
  return { center: [_szWrapLon(lon), lat], zoom: z, bearing: 0, pitch: 0 };
}

// The fragment with `map=` set to the camera, first; bounds= goes (it would
// win over map=), the rest (pin=, dest=, label=, ...) stays.
function _szViewHash(hash, cam) {
  var r = function(x, d) { var k = Math.pow(10, d); return Math.round(x * k) / k; };
  var rest = String(hash || '').replace(/^#/, '').split('&').filter(function(part) {
    return part && !/^(?:map|bounds)=/.test(part);
  });
  return '#' + ['map=' + r(cam.zoom, 2) + '/' + r(cam.lat, 5) + '/' + r(_szWrapLon(cam.lng), 5)].concat(rest).join('&');
}

function _szStampView(cam) {
  try {
    var h = window.history;
    if (!h || typeof h.replaceState !== 'function') return;
    var frag = _szViewHash(location.hash, cam);
    if (frag !== location.hash) h.replaceState(h.state, '', location.pathname + (location.search || '') + frag);
  } catch (e) {}
}

function _szNum(v, lo, hi) {
  return typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
}

// A stored view, checked: garbage, an old format or a view outside this
// map's bounds (a ZIM whose extent shrank) is ignored, not obeyed.
function _szReadView(config, storage) {
  if (!storage) return null;
  var v = null;
  try { v = JSON.parse(storage.getItem(_szViewKey(config)) || 'null'); } catch (e) { return null; }
  if (!v || !v.c || v.c.length !== 2) return null;
  if (v.h !== _szHomeFingerprint(config)) return null;   // opening view changed
  var lon = v.c[0], lat = v.c[1];
  if (!_szNum(lon, -540, 540) || !_szNum(lat, -90, 90)) return null;
  var minZ = (config && config.minZoom) || 0;
  if (!_szNum(v.z, minZ, 22)) return null;
  if (!_szInBox(config, lat, lon)) return null;
  return {
    center: [_szWrapLon(lon), lat],
    zoom: v.z,
    bearing: _szNum(v.b, -360, 360) ? v.b : 0,
    pitch: _szNum(v.p, 0, 85) ? v.p : 0
  };
}

// map-config's opening view, as saved alongside a view.
function _szHomeFingerprint(config) {
  var c = (config && config.center) || [];
  return [c[0], c[1], config && config.zoom].join(',');
}

function _szWriteView(config, storage, cam) {
  if (!storage || !cam) return false;
  function r(x, n) { var f = Math.pow(10, n); return Math.round(x * f) / f; }
  var v = { c: [r(_szWrapLon(cam.lng), 5), r(cam.lat, 5)], z: r(cam.zoom, 2), h: _szHomeFingerprint(config) };
  if (Math.abs(cam.bearing || 0) >= 0.5) v.b = r(cam.bearing, 1);
  if ((cam.pitch || 0) >= 0.5) v.p = r(cam.pitch, 1);
  try { storage.setItem(_szViewKey(config), JSON.stringify(v)); return true; }
  catch (e) { return false; }
}

// The camera the map opens with: the view the URL names (with the saved
// view's bearing and pitch when it is that view: the URL carries neither);
// map-config.json's when the URL names a place or a box instead (applyHash
// frames it), or a view off this map; else the saved view.
function _szOpeningCamera(config, hash, storage) {
  var home = { center: config.center, zoom: config.zoom, bearing: 0, pitch: 0 };
  var saved = _szReadView(config, storage);
  if (!_szHashSetsView(hash)) return saved || home;
  var view = _szHashView(hash, config);
  if (!view) return home;
  if (saved && Math.abs(saved.center[0] - view.center[0]) < 6e-6 &&
      Math.abs(saved.center[1] - view.center[1]) < 6e-6 && Math.abs(saved.zoom - view.zoom) < 0.006) {
    view.bearing = saved.bearing;
    view.pitch = saved.pitch;
  }
  return view;
}

// How far the reader can pan: exactly the built box (map-config.json's
// "bounds", which is also what tilemaker clipped every layer to). MapLibre
// keeps the whole viewport inside maxBounds, zooming in when it must, so no
// part of the screen can show the area outside the box, where there is no
// data at all -- not even the sea, whose polygons are clipped too. The
// viewer used to add 0.01 degrees on every side, and that strip was drawn as
// bare background: the sea stopped in a straight line at the edge of every
// coastal region (Monaco's east and south edges). Longitudes past 180
// (areas across the antimeridian) are passed through; MapLibre wraps them.
// A box as wide as the world (world ZIMs: -180,-85,180,85) gets none:
// MapLibre 5.23 throws in _calcMatrices on a 360-degree maxBounds ("Error
// loading map"), and there is no edge to hide anyway. Latitudes are kept
// inside Web Mercator's +-85.0511.
var SZ_MERC_LAT = 85.0511;
function _szMaxBounds(config) {
  var b = config && config.bounds;
  if (!b || b.length !== 4) return undefined;
  for (var i = 0; i < 4; i++) if (typeof b[i] !== 'number' || !isFinite(b[i])) return undefined;
  if (!(b[0] < b[2] && b[1] < b[3])) return undefined;
  if (b[2] - b[0] >= 359.9) return undefined;
  var s = Math.max(b[1], -SZ_MERC_LAT), n = Math.min(b[3], SZ_MERC_LAT);
  if (!(s < n)) return undefined;
  return [[b[0], s], [b[2], n]];
}

// While Directions is open the box is wider: the whole of it fits on the
// screen, whatever their shapes, with room to move it out from under the
// panel and the buttons. Kept inside the box
// itself, a tall phone shows a slice of an area wider than tall, and a route
// across town could be neither framed nor zoomed out to. Past the box's edge
// the map is bare. `box`: _szMaxBounds's; w, h: the canvas in px. Returns a
// box of the same kind, or `box` itself where it would be the whole world.
function _szRoomyBounds(box, w, h) {
  if (!box || !(w > 0 && h > 0)) return box;
  function my(lat) { return Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI; }
  function lat(y) { return Math.atan(Math.exp(y * Math.PI / 180)) * 360 / Math.PI - 90; }
  var x0 = box[0][0], x1 = box[1][0], y0 = my(box[0][1]), y1 = my(box[1][1]);
  var per = 2 * Math.max((x1 - x0) / w, (y1 - y0) / h);       // degrees a pixel, the box in half the screen
  var dx = per * w / 2, dy = per * h / 2, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  if (dx * 2 >= 359) return box;
  return [[cx - dx, lat(Math.max(-180, cy - dy))], [cx + dx, lat(Math.min(180, cy + dy))]];
}
// map._szRoomy(true / false): Directions opened / closed. map._szBox(): the
// box as it should be now, for who let it go for a while (305).
function initRoomyBounds(map, config) {
  var box = _szMaxBounds(config), roomy = false;
  if (!box) return;
  map._szBox = function() {
    var c = map.getContainer();
    return roomy ? _szRoomyBounds(box, c.clientWidth, c.clientHeight) : box;
  };
  map._szRoomy = function(on) {
    if (roomy === !!on) return;
    roomy = !!on;
    map.setMaxBounds(map._szBox());
  };
  map.on('resize', function() { if (roomy && map.getMaxBounds()) map.setMaxBounds(map._szBox()); });
}

// A result near the box edge cannot be flown to the middle of the free map:
// maxBounds stops the camera at the edge, so flyTo's offset is lost and the
// pin can end up under the find strip, the place sheet or the search box
// (at the north edge MapLibre 5.23 even puts it above the screen). Moving
// the camera cannot help; zooming in can, because the pin's distance in
// pixels from the box edge doubles with each zoom level.
//
// y: the pin's y after the move; h: canvas height; top/bottom: px covered
// by chrome; yNorth/ySouth: the box's north and south edges projected at
// the same zoom (they may be off screen). Returns the zoom at which, centred
// on the pin with no offset, it clears the chrome by `margin` px, or null
// when it is clear already (or cannot be cleared).
function _szClearZoom(y, h, top, bottom, zoom, maxZoom, yNorth, ySouth, margin) {
  margin = margin || 40;
  if (y > top + margin / 2 && y < h - bottom - margin / 2) return null;
  var dTop = y - yNorth, dBottom = ySouth - y;   // px from each edge
  var d = Math.min(dTop, dBottom);
  var want = dBottom <= dTop ? bottom + margin : top + margin;
  if (d * 2 >= h) return zoom;                   // not at an edge: just recentre
  if (!(d > 1)) return null;
  var z = Math.min(maxZoom, zoom + Math.max(0, Math.log(want / d) / Math.LN2));
  return z;
}

// How much of the canvas the chrome covers: the search box at the top, and
// at the bottom whichever sheet is open (find strip, place details, the
// wiki panel when it is a bottom sheet).
function _szCoveredEdges(map) {
  var c = map.getCanvas().getBoundingClientRect(), top = 0, bottom = 0;
  function rect(id) {
    var el = document.getElementById(id);
    // Not offsetParent: it is null for the position:fixed sheets.
    if (!el || !el.getClientRects().length) return null;
    var r = el.getBoundingClientRect();
    return r.height > 0 ? r : null;
  }
  var sc = rect('search-container');
  if (sc) top = Math.max(0, sc.bottom - c.top);
  ['find-results-strip', 'place-detail', 'wiki-panel'].forEach(function(id) {
    var r = rect(id);
    if (r && r.top > c.top + c.height * 0.3) bottom = Math.max(bottom, c.bottom - r.top);
  });
  return { top: top, bottom: bottom };
}

// flyTo; then, if maxBounds left the target under the chrome, ease in on it.
// The ease waits for the event to be over and is dropped when another
// camera move has started: a flight cut short by the next one (a second
// pin tapped mid-flight) ends inside that one's start, and an easeTo begun
// there left MapLibre 5 a second frame callback that threw "_onEaseFrame
// is not a function" once the ease was done (Alaska, landscape, slow CPU).
function _szFlyToClear(map, opts) {
  var mb = map.getMaxBounds && map.getMaxBounds();
  if (!mb) { map.flyTo(opts); return; }
  // End a flight still going first (flyTo would, inside the call), so the
  // listener below hears this flight's end, not that one's; and listen
  // before flying: a flyTo with duration 0 ends inside the call.
  map.stop();
  map.once('moveend', function() { setTimeout(easeIn, 0); });
  function easeIn() {
    if (map.isMoving && map.isMoving()) return;
    try {
      var c = maplibregl.LngLat.convert(opts.center);
      var h = map.getCanvas().clientHeight, e = _szCoveredEdges(map);
      var z = _szClearZoom(map.project(c).y, h, e.top, e.bottom, map.getZoom(),
                           map.getMaxZoom(), map.project([c.lng, mb.getNorth()]).y,
                           map.project([c.lng, mb.getSouth()]).y);
      if (z !== null) map.easeTo({ center: c, zoom: z, duration: 300 });
    } catch (err) {}
  }
  map.flyTo(opts);
}
window.__szFlyToClear = _szFlyToClear;   // for tests and probes

function _szDriving() {
  var hud = document.getElementById('drive-hud');
  return !!(hud && hud.classList && hud.classList.contains('visible'));
}

function initViewMemory(map, config) {
  var storage = _szStorage();   // none: the URL still gets the view
  var timer = null;
  // Whose move is it? MapLibre marks most gesture moves with originalEvent,
  // but not all: a plain mouse-wheel notch and the snap back to north after
  // a small rotate come without one. So the reader's own input on the map
  // (press, release, wheel, key) counts too while it is recent. A camera
  // call from code (flyTo, Home's easeTo, deep links, route fitting) is
  // caught at the call, so it is never saved, even when it cuts into a drag.
  var byUser = false;   // the move in progress is the reader's
  var prog = false;     // a camera call from code is running
  var held = false;     // a pointer or finger is down on the map
  var userAt = 0;       // time of the reader's last input on the map
  var ending = false;   // inside a reader move's moveend, from which
                        // MapLibre may snap to north as part of that move
  function recent() { return held || Date.now() - userAt < 350; }
  function save() {
    clearTimeout(timer);
    timer = null;
    if (_szDriving()) return;
    var c = map.getCenter();
    var cam = { lng: c.lng, lat: c.lat, zoom: map.getZoom(),
                bearing: map.getBearing(), pitch: map.getPitch() };
    _szWriteView(config, storage, cam);
    _szStampView(cam);
  }
  var el = map.getCanvasContainer && map.getCanvasContainer();
  if (el && el.addEventListener) {
    var press = function(e) {
      userAt = Date.now();
      if (e.type !== 'wheel' && e.type !== 'keydown') held = true;
    };
    ['pointerdown', 'mousedown', 'touchstart', 'wheel', 'keydown'].forEach(function(t) {
      el.addEventListener(t, press, { capture: true, passive: true });
    });
    var release = function() { if (held) { held = false; userAt = Date.now(); } };
    ['pointerup', 'mouseup', 'touchend', 'touchcancel', 'pointercancel'].forEach(function(t) {
      window.addEventListener(t, release, true);
    });
  }
  ['easeTo', 'flyTo', 'jumpTo'].forEach(function(name) {
    var orig = map[name];
    if (typeof orig !== 'function') return;
    map[name] = function(opts, eventData) {
      if (!(eventData && eventData.originalEvent) && !ending) {
        // Keep the reader's last view (a pending save) before code moves on.
        if (timer) save();
        prog = true;
        byUser = false;
      }
      var r = orig.apply(this, arguments);
      // A call that did not move (or already finished) leaves no moveend
      // to clear the flag with.
      if (prog && typeof map.isMoving === 'function' && !map.isMoving()) prog = false;
      return r;
    };
  });
  map.on('movestart', function(e) {
    clearTimeout(timer);
    timer = null;
    if (e && e.originalEvent) prog = false;   // the reader took over
    byUser = !prog && !!((e && e.originalEvent) || recent());
  });
  map.on('moveend', function(e) {
    var user = !prog && (byUser || !!(e && e.originalEvent) || recent());
    prog = false;
    byUser = false;
    clearTimeout(timer);
    timer = null;
    if (!user) return;
    ending = true;
    setTimeout(function() { ending = false; }, 0);
    // Read the camera once it has settled (after any snap to north).
    timer = setTimeout(save, 400);
  });
  // A reader closed within the debounce still keeps where it was.
  window.addEventListener('pagehide', function() { if (timer) save(); });
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'hidden' && timer) save();
  });
}

function initHomeButton(map, config) {
  var ctrl = {
    onAdd: function() {
      var div = document.createElement('div');
      div.className = 'maplibregl-ctrl maplibregl-ctrl-group sz-home-group';
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sz-home-btn';
      btn.title = szT('controls.home', 'Show the whole map');
      btn.setAttribute('aria-label', szT('controls.home', 'Show the whole map'));
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' +
        '<path d="M12 3 2 12h3v8h6v-6h2v6h6v-8h3z"/></svg>';
      btn.addEventListener('click', function() {
        // Driving mode's follow camera owns the view until EXIT.
        if (_szDriving()) return;
        map.easeTo({ center: config.center, zoom: config.zoom, bearing: 0, pitch: 0, duration: 800 });
      });
      div.appendChild(btn);
      // The light/dark switch shares this group (135): one more square,
      // no extra group margin in the top-right column.
      if (typeof szThemeButton === 'function') div.appendChild(szThemeButton());
      return div;
    },
    onRemove: function() {}
  };
  map.addControl(ctrl, 'top-right');
}

// "July 2026" ("Juli 2026") from "2026-07-14" / "2026/07"; anything else as given.
function _szMonth(d) {
  var m = /^(\d{4})[-/](\d{1,2})/.exec(String(d || ''));
  if (!m) return d ? String(d) : '';
  var i = parseInt(m[2], 10) - 1;
  return i >= 0 && i < 12 ? szMonthYear(parseInt(m[1], 10), i) : String(d);
}

// Text for the About panel. Newer ZIMs carry title/description/
// generator in map-config.json (streetzim/zim_writer.py _add_map_config);
// older ones only name and buildDate, and every field is optional.
// The satellite imagery's credit (EOX requires it wherever the imagery is
// shown) and licence. map-config.json names them since the source became a
// choice (streetzim/satellite_sources.py); a ZIM from before carries the
// 2021 mosaic, CC BY-NC-SA 4.0. null without a satellite layer.
function _szSatellite(config) {
  if (!config || !config.hasSatellite) return null;
  if (!config.satelliteAttribution) {
    // The credit EOX asks for, word for word: not translated.
    return { attribution: 'Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH' +
             ' (Contains modified Copernicus Sentinel data 2021)',
             license: 'CC BY-NC-SA 4.0', licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
             nonCommercial: true };
  }
  return { attribution: String(config.satelliteAttribution),
           license: String(config.satelliteLicense || ''),
           licenseUrl: String(config.satelliteLicenseUrl || ''),
           year: String(config.satelliteYear || ''),
           nonCommercial: !!config.satelliteNonCommercial };
}

function _szEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// The short credit on the map itself while the imagery is shown (the full
// one is in About): links are fixed EOX addresses, and the licence link only
// a Creative Commons 4.0 URL; everything taken from map-config is escaped.
// Imagery that is not EOX's names its own short credit (satelliteCredit),
// shown as it is.
function _szSatelliteCreditHtml(config) {
  var sat = _szSatellite(config);
  if (!sat) return '';
  if (config.satelliteCredit) return _szEsc(config.satelliteCredit);
  var year = sat.year || (config.satelliteAttribution ? '' : '2021');
  var lic = _szEsc(sat.license);
  if (/^https:\/\/creativecommons\.org\/licenses\/[a-z-]+\/4\.0\/$/.test(sat.licenseUrl)) {
    lic = '<a href="' + sat.licenseUrl + '" target="_blank" rel="noopener">' + lic + '</a>';
  }
  return '&copy; <a href="https://cloudless.eox.at" target="_blank" rel="noopener">EOxCloudless</a>' +
    (year ? ' ' + _szEsc(year) : '') +
    ' by <a href="https://eox.at" target="_blank" rel="noopener">EOX</a> &middot; ' + lic +
    (sat.nonCommercial ? ' (' + _szEsc(szT('about.non_commercial_short', 'non-commercial')) + ')' : '');
}

function _szAboutText(config) {
  config = config || {};
  var meta = [];
  // buildDate is when the ZIM was built, not the OSM data's timestamp.
  var when = _szMonth(config.buildDate);
  if (when && config.generator) {
    meta.push(szT('about.built_when_with', 'Built {when} with {generator}', { when: when, generator: config.generator }));
  } else if (when) {
    meta.push(szT('about.built_when', 'Built {when}', { when: when }));
  } else if (config.generator) {
    meta.push(szT('about.built_with', 'Built with {generator}', { generator: config.generator }));
  }
  meta.push(szT('about.viewer_version', 'viewer: streetzim {version}',
    { version: SZ_VIEWER_VERSION + (SZ_VIEWER_BUILD ? ' (' + SZ_VIEWER_BUILD + ')' : '') }));
  var sat = _szSatellite(config);
  return {
    title: config.title || config.name || szT('about.default_title', 'Offline OpenStreetMap'),
    desc: config.description || '',
    meta: meta.join(' · '),
    // A ZIM with non-commercial imagery says so first thing in About.
    notice: sat && sat.nonCommercial ?
      szT('about.sat_restricted', 'Restricted: the satellite imagery is licensed {license} and may be used for non-commercial purposes only; the rest of this map is openly licensed.',
          { license: sat.license }) : '',
    satCredit: sat ? sat.attribution : '',
    satLicense: sat ? sat.license + (sat.nonCommercial ? ', ' + szT('about.non_commercial_only', 'non-commercial use only') : '') +
      (sat.licenseUrl ? ' \u2014 ' + sat.licenseUrl.replace(/^https?:\/\//, '') : '') : ''
  };
}

function initAbout(config) {
  var t = _szAboutText(config);
  var set = function(id, text) {
    var el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set('about-title', t.title);
  set('about-desc', t.desc);
  set('about-meta', t.meta);
  set('about-notice', t.notice);
  var notice = document.getElementById('about-notice');
  if (notice) notice.style.display = t.notice ? '' : 'none';
  if (t.satCredit) {
    set('attr-satellite-by', t.satCredit);
    set('attr-satellite-license', t.satLicense);
  }
  // Focus moves into the dialog on open, Tab stays inside it, and focus
  // returns to the button however it closes (it is aria-modal); Escape
  // closes it without reaching the other Escape handlers (find results,
  // routing pickers) underneath.
  var overlay = document.getElementById('attr-overlay');
  var dialog = document.getElementById('attr-dialog');
  var btn = document.getElementById('attr-btn');
  var closeBtn = document.getElementById('attr-close');
  if (!overlay) return;
  var isOpen = function() { return overlay.style.display === 'block'; };
  var refocus = function() { if (btn && btn.focus) btn.focus(); };
  if (btn) btn.addEventListener('click', function() {
    // After 120's listener has shown the overlay.
    setTimeout(function() { if (closeBtn && closeBtn.focus && isOpen()) closeBtn.focus(); }, 0);
  });
  if (closeBtn) closeBtn.addEventListener('click', refocus);
  overlay.addEventListener('click', function(e) { if (e.target === overlay) refocus(); });
  document.addEventListener('keydown', function(e) {
    if (!isOpen()) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      overlay.style.display = 'none';
      refocus();
    } else if (e.key === 'Tab' && dialog && dialog.querySelectorAll) {
      var f = Array.prototype.filter.call(
        dialog.querySelectorAll('button, a[href], [tabindex]:not([tabindex="-1"])'),
        function(x) { return x.offsetParent !== null; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1], at = document.activeElement;
      var inside = dialog.contains && dialog.contains(at);
      if (e.shiftKey && (at === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !inside)) { e.preventDefault(); first.focus(); }
    }
  }, true);
}

// The compass ("reset north") is shown only while the map is rotated or
// tilted. North-up and flat it does nothing when tapped, and readers took
// the small triangle for a broken button. It comes back with a two-finger
// rotate, a tilt, or driving mode's heading-up view, where it is useful.
// It appears as soon as the map turns, but hides only once the map stops:
// hiding mid-gesture made the Home and theme buttons below it jump each
// time a rotation crossed north, and pulled the compass out from under a
// mouse dragging it (MapLibre rotates around the button's own rectangle).
function initCompassVisibility(map) {
  var btn = map.getContainer().querySelector('.maplibregl-ctrl-compass');
  if (!btn) return;
  function level() {
    var b = ((map.getBearing() % 360) + 360) % 360;        // 0..360
    return Math.min(b, 360 - b) < 0.5 && map.getPitch() < 1;
  }
  function show() { if (!level()) btn.style.display = ''; }
  function settle() { btn.style.display = level() ? 'none' : ''; }
  map.on('rotate', show);
  map.on('pitch', show);
  map.on('moveend', settle);
  map.on('load', settle);
  settle();
}
// END view-home-about
