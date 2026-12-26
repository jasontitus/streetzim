
var _findChipCache = new Map();    // chipId -> Promise<Array<record>>
// Geo-sharded chips: bounded LRU of shard fetches instead of whole chips.
var _chipShardCache = CHIP_SHARDS.makeCache(CHIP_SHARDS.budgetBytes());
// The most results a chip tap shows (the nearest the map centre), to keep
// the pins and the carousel responsive. A var so a check can lower it on
// a small map (tools/search_area_check.mjs).
var FIND_RESULTS_MAX = 300;
window.addEventListener('pagehide', function() { _chipShardCache.clear(); });

// BEGIN chip-availability
// Which rail chips THIS ZIM can serve, read from category-index/manifest.json.
// Chip files are only written by --split-find-chips, and every build that
// writes them also lists them under the manifest's `chips` key, so:
//   - manifest unknown (network error, or an HTTP error other than 404 /
//     410, e.g. a 503 from the /drive/ service worker) -> keep every chip,
//     try on tap, and reconcile again once a later fetch reads it;
//   - manifest has no `chips` (or no category index at all) -> no chip
//     data: hide the whole rail. It used to show all ten chips, and a tap
//     fetched chip-<id>.json, got a 404 and showed nothing;
//   - a chip whose manifest count is 0 (Parks / Gas on a tilemaker
//     build) -> hide it; the tap had nothing to show.
// Restaurants + Cafés became one "Food & Drink" chip on 2026-09-16, but
// ZIMs built before that ship the old pair and no chip-food.json, so the
// food button stands for either.
var _FIND_CHIP_ALT = { food: ['food', 'restaurants', 'cafes'] };
function _findChipHas(chips, id) {
  var c = chips && chips[id];
  if (!c) return false;
  return !(typeof c.count === 'number' && c.count <= 0);
}
// manifest: the parsed manifest; { _szUnknown: true } when it could not be
// read. ids: the rail's chip ids. -> { rail: bool, show: { id: bool } }
function _findChipsPlan(manifest, ids) {
  var show = {}, i;
  if (!manifest || manifest._szUnknown) {
    for (i = 0; i < ids.length; i++) show[ids[i]] = true;
    return { rail: true, show: show };
  }
  var chips = manifest.chips;
  var known = chips ? Object.keys(chips) : [];
  var shown = 0, recognised = 0;
  for (i = 0; i < ids.length; i++) {
    var alts = _FIND_CHIP_ALT[ids[i]] || [ids[i]];
    var ok = false;
    for (var a = 0; a < alts.length; a++) {
      if (chips && chips[alts[a]]) recognised++;
      if (_findChipHas(chips, alts[a])) ok = true;
    }
    show[ids[i]] = ok;
    if (ok) shown++;
  }
  if (known.length && !recognised) {
    // Unrecognised chip set (ids drifted from chip_rules.py): better all
    // than none — a tap then says what is missing.
    for (i = 0; i < ids.length; i++) show[ids[i]] = true;
    return { rail: true, show: show };
  }
  return { rail: shown > 0, show: show };
}

var _findCatManifest = null;
var _findCatManifestP = null;      // the one in-flight manifest fetch
var _findChipsRail = null;         // the rail, once initFindChips built it
var _findChipsStale = false;       // reconciled against an unknown manifest

// Resolves the manifest. Only 404 / 410 mean "this ZIM has no category
// index" ({}, cached). Any other failure — a network error, a 5xx (the
// /drive/ service worker answers 503 while a streamed ZIM stalls), bad
// JSON — resolves to { _szUnknown: true } and is NOT cached, so a later
// call tries again. Caching {} for a 503 hid the rail for the session.
function _findFetchCatManifest() {
  if (_findCatManifest) return Promise.resolve(_findCatManifest);
  // Callers arriving while a fetch is in flight share it (the rail's
  // reconcile and an early chip tap used to request it twice).
  if (_findCatManifestP) return _findCatManifestP;
  var p = fetch(baseUrl + 'category-index/manifest.json')
    .then(function(r) {
      if (r.ok) return r.json();
      if (r.status === 404 || r.status === 410) return {};
      throw new Error('category manifest HTTP ' + r.status);
    })
    .then(function(m) {
      _findCatManifest = (m && typeof m === 'object') ? m : {};
      if (_findChipsStale && _findChipsRail) {
        _findChipsStale = false;
        _findChipsApply(_findChipsRail, _findCatManifest);
      }
      return _findCatManifest;
    })
    .catch(function() { return { _szUnknown: true }; })
    .then(function(m) { _findCatManifestP = null; return m; });
  _findCatManifestP = p;
  return p;
}

// After a tap settles: re-apply the plan, so a chip the late reconcile
// skipped while it was busy is checked again.
function _findChipsRecheck() {
  if (_findCatManifest && _findChipsRail) _findChipsApply(_findChipsRail, _findCatManifest);
}

// A tapped chip this ZIM cannot serve: hide it (and the rail when no chip
// is left) and say why.
function _findChipUnavailable(chipDef) {
  var m = _findCatManifest || {};
  var none = !m.chips || !Object.keys(m.chips).length;
  var rail = document.getElementById('find-chips');
  if (rail) {
    var btns = rail.querySelectorAll('.find-chip'), hide = [];
    for (var i = 0; i < btns.length; i++) {
      hide.push(btns[i].hidden || btns[i].dataset.chip === chipDef.id);
    }
    _findChipsSetHidden(rail, btns, hide, none || rail.hidden);
  }
  _showFindToast(none ? szT('find.no_category_search', 'No category search in this map')
                      : szT('find.none_in_map', 'No {chip} in this map', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
}

// Hide what the manifest says this ZIM cannot serve. A chip that is active
// or still resolving a tap is left alone (its own load reports the
// outcome), and focus never stays on an element that is being hidden.
function _findChipsApply(rail, m) {
  var btns = rail.querySelectorAll('.find-chip');
  var ids = [];
  for (var i = 0; i < btns.length; i++) ids.push(btns[i].dataset.chip);
  var plan = _findChipsPlan(m, ids);
  var hide = [], kept = false;
  for (var j = 0; j < btns.length; j++) {
    var b = btns[j];
    var busy = b.classList.contains('on') || !!(b.dataset && b.dataset.szLoading);
    var h = !plan.show[ids[j]] && !busy;
    if (!h && busy) kept = true;
    hide.push(h);
  }
  var railHidden = !plan.rail && !kept;
  _findChipsSetHidden(rail, btns, hide, railHidden);
}

// Apply hidden flags. The rail goes whenever no chip is left visible.
// Focus leaves anything about to vanish: after keyboard use
// (:focus-visible) to the next visible chip, else the search box; after a
// tap it is just dropped — focusing the search box would pop the soft
// keyboard on Android.
function _findChipsSetHidden(rail, btns, hide, railHidden) {
  var anyShown = false;
  for (var s = 0; s < btns.length; s++) if (!hide[s]) { anyShown = true; break; }
  if (!anyShown) railHidden = true;
  var act = document.activeElement;
  var target = null, drop = false;
  for (var i = 0; i < btns.length; i++) {
    if (btns[i] !== act) continue;
    if (!hide[i] && !railHidden) break;
    var keyboard = false;
    try { keyboard = !!(act.matches && act.matches(':focus-visible')); } catch (e) {}
    if (!keyboard) { drop = true; break; }
    for (var k = 1; k < btns.length && !railHidden; k++) {
      var n = (i + k) % btns.length;
      if (!hide[n]) { target = btns[n]; break; }
    }
    target = target || document.getElementById('search-input');
    break;
  }
  for (var j = 0; j < btns.length; j++) btns[j].hidden = !!hide[j];
  rail.hidden = !!railHidden;
  if (target && typeof target.focus === 'function') target.focus();
  else if (drop && typeof act.blur === 'function') act.blur();
}

// The rail is built before the category manifest is fetched, so reconcile
// once it arrives — and again when an unknown result is later replaced by
// a real manifest (_findFetchCatManifest).
function _findChipsReconcile(rail) {
  _findChipsRail = rail;
  return _findFetchCatManifest().then(function(m) {
    if (m && m._szUnknown) {
      // A concurrent fetch (a chip tap) may already have cached the real
      // manifest; otherwise the next one that does reconciles.
      if (!_findCatManifest) { _findChipsStale = true; return; }
      m = _findCatManifest;
    }
    _findChipsApply(rail, m);
  }).catch(function() { /* keep the full rail */ });
}
// END chip-availability

var _szChipSynth = 0;   // ts of the last tap-synthesised chip activation
// A MapLibre popup anchors ABOVE its marker, so on a phone it can open flush
// against — or overlapping — the search box + chip rail, even now that it
// paints above them (z-index 4). Nudge the camera by just the shortfall so
// the card keeps a small gap below the top chrome. Measured on iPhone: the
// card opened with its top edge and close X inside the chip row.
function _szPopupGap(map, popup) {
  if (!map || !popup || typeof popup.on !== 'function') return;
  popup.on('open', function () {
    var el = typeof popup.getElement === 'function' ? popup.getElement() : null;
    if (!el) return;
    // after layout, or getBoundingClientRect reads the pre-paint position
    requestAnimationFrame(function () {
      var sc = document.getElementById('search-container');
      var chromeBottom = (sc && getComputedStyle(sc).display !== 'none')
        ? sc.getBoundingClientRect().bottom : 0;
      var r = el.getBoundingClientRect();
      if (!r.height) return;
      var dy = (chromeBottom + 10) - r.top;   // 10 px of breathing room
      // panBy positive-y moves features UP, so negative pushes the card down.
      if (dy > 2) map.panBy([0, -dy], { duration: 250 });
    });
  });
}
function initFindChips(map) {
  var rail = document.getElementById('find-chips');
  if (!rail) return;
  // Build the chip buttons from EXPLORE_CHIPS (single source of
  // truth; mirrors chip_rules.py).
  for (var i = 0; i < EXPLORE_CHIPS.length; i++) {
    (function(c) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'find-chip';
      btn.dataset.chip = c.id;
      btn.setAttribute('aria-pressed', 'false');   // _findChipPaintActive
      var emoji = document.createElement('span');
      emoji.setAttribute('aria-hidden', 'true');
      emoji.textContent = c.emoji;
      var label = document.createElement('span');
      label.textContent = szChipLabel(c.id, c.label);
      btn.appendChild(emoji);
      btn.appendChild(label);
      // iOS cancels the click when a tap drifts (pointercancel), so the
      // action lives in a named function that BOTH the click listener and
      // the touch-tap fallback below can invoke. _szChipSynth suppresses
      // the double-fire when a real click arrives after a synthetic tap.
      var act = function() {
        btn.dataset.szLoading = '1';     // the reconcile leaves it alone
        var done = function() { delete btn.dataset.szLoading; _findChipsRecheck(); };
        loadChipOnMap(map, c).then(done, function(err) {
          done();
          // A chip tapped before the rail reconciles (or one whose file this
          // ZIM lacks) used to leave the search box reading
          // "Loading food & drink…" for ever, with only a console warning.
          console.warn('[streetzim] chip load failed:', err);
          _chipRestorePlaceholder();
          _findChipRepaint();
          _showFindToast(szT('find.could_not_load', 'Couldn\u2019t load {chip}', { chip: szChipInSentence(c.id, c.label) }));
        });
      };
      btn._szAct = act;
      btn.addEventListener('click', function() {
        if (Date.now() - _szChipSynth < 500) return;   // already run by tap
        act();
      });
      rail.appendChild(btn);
    })(EXPLORE_CHIPS[i]);
  }
  // Touch-tap fallback: a tap that drifts a few px is cancelled by iOS
  // before click fires. Track the start point and, on touchend, treat a
  // small, short gesture as a tap on whichever chip it began over.
  // Threshold is deliberately generous (10 px / 600 ms) -- a real swipe
  // moves far further, and scrollLeft reached 590 in the same trace, so
  // this does not eat scrolling.
  (function() {
    var sx = 0, sy = 0, st = 0, startBtn = null;
    rail.addEventListener('touchstart', function(e) {
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      sx = t.clientX; sy = t.clientY; st = Date.now();
      startBtn = e.target && e.target.closest ? e.target.closest('.find-chip') : null;
    }, { passive: true });
    rail.addEventListener('touchend', function(e) {
      var t = e.changedTouches && e.changedTouches[0];
      if (!t || !startBtn) { startBtn = null; return; }
      var moved = Math.abs(t.clientX - sx) + Math.abs(t.clientY - sy);
      var btn = startBtn; startBtn = null;
      if (moved > 10 || Date.now() - st > 600) return;   // a swipe, not a tap
      if (typeof btn._szAct === 'function') { _szChipSynth = Date.now(); btn._szAct(); }
    }, { passive: true });
  })();
  _findChipsReconcile(rail);
}

function _findChipPaintActive(chipId) {
  var rail = document.getElementById('find-chips');
  if (!rail) return;
  var btns = rail.querySelectorAll('.find-chip');
  for (var i = 0; i < btns.length; i++) {
    var on = btns[i].dataset.chip === chipId;
    btns[i].classList.toggle('on', on);
    btns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

// A chip that did not load, or had nothing to show, is no longer the lit
// one: the chip whose results are still open is, if any.
function _findChipRepaint() {
  var c = _findResultsState.activeChip;
  _findChipPaintActive(c ? c.id : null);
}

// Whole-chip arrays (pre-geo-shard ZIMs) run to 100 MB+ each; keeping
// every chip tapped in a session added up on a phone. Keep the last few.
var _FIND_CHIP_CACHE_MAX = (navigator.deviceMemory && navigator.deviceMemory <= 2) ? 1 : 3;
function _findFetchChipData(chipId) {
  if (_findChipCache.has(chipId)) {
    var hit = _findChipCache.get(chipId);
    _findChipCache.delete(chipId);        // refresh recency
    _findChipCache.set(chipId, hit);
    return hit;
  }
  var p = _findFetchCatManifest().then(function(m) {
    var meta = (m.chips && m.chips[chipId]) || {};
    var subs = Array.isArray(meta.sub_chunks) ? meta.sub_chunks : null;
    if (subs && subs.length) {
      // Fan-out fetch when the build sub-bucketed this chip
      // (cloud/repackage_zim.py --split-find-chips). Concatenate the
      // per-bucket arrays.
      // A failed bucket counts as empty so one bad bucket still shows the
      // rest — but if EVERY bucket failed, reject: resolving [] would read
      // as "No X in this map" instead of "Couldn't load X".
      var failed = 0;
      return Promise.all(subs.map(function(suffix) {
        return fetch(baseUrl + 'category-index/chip-' + chipId
                     + '-' + suffix + '.json')
          .then(function(r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
          })
          .then(function(a) { return Array.isArray(a) ? a : []; })
          .catch(function() { failed++; return []; });
      })).then(function(blobs) {
        if (failed === subs.length) {
          throw new Error('chip-' + chipId + ': all ' + failed + ' buckets failed');
        }
        // An incomplete list is shown but not kept: the next tap asks for
        // the missing buckets again.
        if (failed && _findChipCache.get(chipId) === p) _findChipCache.delete(chipId);
        var out = [];
        for (var i = 0; i < blobs.length; i++) {
          for (var j = 0; j < blobs[i].length; j++) out.push(blobs[i][j]);
        }
        return out;
      });
    }
    return fetch(baseUrl + 'category-index/chip-' + chipId + '.json')
      .then(function(r) {
        if (!r.ok) throw new Error('chip-' + chipId + ' HTTP ' + r.status);
        return r.json();
      });
  });
  _findChipCache.set(chipId, p);
  // A failed load must not occupy a slot.
  p.catch(function() { if (_findChipCache.get(chipId) === p) _findChipCache.delete(chipId); });
  while (_findChipCache.size > _FIND_CHIP_CACHE_MAX) {
    _findChipCache.delete(_findChipCache.keys().next().value);
  }
  return p;
}

// Helper for the "no results" toast — pulled out because both
// `loadChipOnMap` (when called via the Search-this-area pill with
// requireInBounds) and the old `_searchAreaApply` in-memory path
// want the same look.
// Layer id the hillshade should be inserted before: the first layer
// that is neither the background nor a raster (satellite) layer. The
// old positional `layers[1]` broke once the satellite layer had been
// inserted at index 0 — hillshade then landed BELOW `background` and
// was invisible whenever satellite was toggled back off.
function _hillshadeBeforeId(map) {
  var layers = (map.getStyle() && map.getStyle().layers) || [];
  for (var i = 0; i < layers.length; i++) {
    var l = layers[i];
    // Not under a --clip-poly build's context copies or the opaque fill
    // over them (130): the relief would be hidden inside the country.
    if (l.type !== 'background' && l.type !== 'raster' && l.type !== 'hillshade'
        && l.id.indexOf(_SZ_CLIP_CTX) !== 0 && l.id !== 'clip-inside') {
      return l.id;
    }
  }
  return undefined;
}

function _showFindToast(text, opts) {
  opts = opts || {};
  var d = document.createElement('div');
  d.setAttribute('role', 'status');
  d.setAttribute('aria-live', 'polite');
  d.style.cssText = (
    'position:fixed; left:50%; top:calc(14px + var(--top-inset, 0px)); transform:translateX(-50%);'
    + 'z-index:1600; padding:9px 18px;'
    // left:50% alone caps a shrink-to-fit box at half the screen, which
    // broke a one-line message into three on a phone.
    + 'width:max-content; max-width:calc(100vw - 32px); box-sizing:border-box;'
    + 'text-align:center;'
    + 'background:var(--szd-surface-a, rgba(255,255,255,0.95));'
    // A caller's colour is a neutral hint (#333); the default is the warning red.
    + 'color:' + (opts.color ? 'var(--szd-fg, ' + opts.color + ')' : 'var(--szd-warn, #a33)') + ';'
    // 18px, not a pill: a message that wraps at 320px stays a tidy box.
    + 'border:1px solid rgba(170,50,50,0.25); border-radius:18px;'
    + 'font:600 13px/1.2 -apple-system,system-ui,sans-serif;'
    + 'box-shadow:0 4px 14px rgba(0,0,0,0.18); pointer-events:none;'
  );
  d.textContent = text;
  document.body.appendChild(d);
  setTimeout(function() {
    if (d.parentNode) d.parentNode.removeChild(d);
  }, opts.ms || 1800);
}

// Generation counter: tap chip A (slow) then chip B (fast) used to
// leave A's "Loading …" placeholder stuck in the search box and let A's
// late result overwrite B's carousel.
var _chipLoadSeq = 0;
// The search box's ORIGINAL placeholder, captured once. Capturing it
// per call meant a second chip tap saw "Loading a…" as the value to
// restore, and left that text stuck after the first load was
// superseded.
var _chipOrigPlaceholder = null;
function _chipRestorePlaceholder() {
  var si = document.getElementById('search-input');
  if (si && _chipOrigPlaceholder != null && si.hasAttribute('data-sz-chip-loading')) {
    si.placeholder = _chipOrigPlaceholder;
    si.removeAttribute('data-sz-chip-loading');
  }
}

// The reader has gone on to something else (closed the results, picked a
// search result, a photo's places): a chip still loading must not open its
// strip, or fly the camera, over it.
function _cancelChipLoad() {
  _chipLoadSeq++;
  _chipRestorePlaceholder();
  _findChipRepaint();
}

// The strip's x, or Escape. clearFindResults alone is also how a render
// clears the results before its own, so it cancels nothing.
function _closeFindResults() {
  clearFindResults();
  _cancelChipLoad();
}

// Resolve a tapped chip against the chips THIS ZIM actually has. The rail is
// built from EXPLORE_CHIPS before the category manifest arrives —
// _findChipsReconcile() hides the absentees once it does — so on a slow
// source, notably a ZIM streamed over HTTP by the online preview, "Food &
// Drink" stays clickable for a second or two on a pre-2026-09-16 ZIM that
// ships chip-restaurants.json / chip-cafes.json and no chip-food.json.
// Tapping it then fetched a file that cannot exist and threw
// "chip-food HTTP 404" (seen on central-asia, 2026-09-18). Resolve first,
// across the merge in both directions, and bail quietly when the ZIM has
// nothing to show rather than requesting a 404.
// A manifest that lists no chips means the ZIM has no chip files at all
// (built without --split-find-chips), and a count-0 entry has nothing to
// show: both resolve to null too.
async function _findResolveChipDef(chipDef) {
  var m = await _findFetchCatManifest().catch(function() { return null; });
  if (!m || m._szUnknown) {   // unreadable manifest: try the file anyway
    return { id: chipDef.id, label: chipDef.label, sources: [chipDef.id] };
  }
  var chips = m.chips;
  if (!chips || !Object.keys(chips).length) return null;
  if (_findChipHas(chips, chipDef.id)) {
    return { id: chipDef.id, label: chipDef.label, sources: [chipDef.id] };
  }
  // Food & Drink merged Restaurants + Cafés on 2026-09-16, but a retrofit
  // reshards the chips a ZIM already has rather than re-deriving them from
  // chip_rules.py, so every region retrofitted this round still ships the
  // old pair. Present ONE chip either way: on those ZIMs "Food & Drink"
  // loads both files and merges them, so the catalog reads the same
  // whatever vintage the ZIM is.
  var alias = { food: ['restaurants', 'cafes'],
                restaurants: ['food'], cafes: ['food'] }[chipDef.id] || [];
  var have = [];
  for (var i = 0; i < alias.length; i++) {
    if (_findChipHas(chips, alias[i])) have.push(alias[i]);
  }
  if (!have.length) return null;
  return { id: chipDef.id, label: chipDef.label, sources: have };
}

async function loadChipOnMap(map, chipDef, opts) {
  opts = opts || {};
  // Numbered before the first wait: a tap or a close during it counts.
  var mySeq = ++_chipLoadSeq;
  var _resolved = await _findResolveChipDef(chipDef);
  if (mySeq !== _chipLoadSeq) return;
  if (!_resolved) {
    _chipRestorePlaceholder();   // an earlier chip's, which this tap ended
    _findChipUnavailable(chipDef);
    _findChipRepaint();
    return;
  }
  chipDef = _resolved;
  _findChipPaintActive(chipDef.id);
  // _findResultsState.activeChip, which "Search this area" and the
  // sub-filters go by, stays the chip whose results are on screen until
  // these are (renderFindResultsFromStash sets it, from the stash's
  // chipId): this one may yet fail or find nothing.
  // Show progress in the search input as a placeholder so the user
  // sees "loading" for the chip they tapped without a separate
  // status surface.
  var searchInput = document.getElementById('search-input');
  // Refresh the remembered placeholder whenever the current one is a
  // real one (not our own "Loading …"): the search manifest rewrites it
  // asynchronously ("Search N places…"), so capturing only once could
  // pin the boot-time text forever.
  // Whether the placeholder is ours is a flag, not its (translated) text.
  if (searchInput && !searchInput.hasAttribute('data-sz-chip-loading')) {
    _chipOrigPlaceholder = searchInput.placeholder || '';
  }
  if (searchInput) {
    searchInput.placeholder = szT('find.loading_chip', 'Loading {chip}…', { chip: szChipInSentence(chipDef.id, chipDef.label) });
    searchInput.setAttribute('data-sz-chip-loading', '');
  }
  var catManifest = await _findFetchCatManifest();
  if (mySeq !== _chipLoadSeq) return;
  var _sources = chipDef.sources || [chipDef.id];
  var items, expanded;
  var data = null;             // chip records for the shared downstream path
  var _mergedPath = false;     // true once a multi-source merge has filled `data`
  if (_sources.length > 1) {
    // Merged chip (Food & Drink over a pre-merge ZIM's restaurants+cafes).
    // Each source is queried through its own layout and the results are
    // concatenated, then the shared downstream code below filters to the
    // viewport and caps at 300. Note this is a merge of two k-nearest
    // queries, not one exact kNN over the union: where both sources are
    // dense, the true 300th-nearest can sit just past one source's cut.
    // Exact would mean one shard walk across both chips, which needs every
    // shard index mapped back to its origin chip inside fetchShard — more
    // ways to be silently wrong than this is worth.
    var _merged = [];
    var _mFailed = false, _mPartial = false;
    for (var _si = 0; _si < _sources.length; _si++) {
      var _sid = _sources[_si];
      var _sMeta = (catManifest.chips && catManifest.chips[_sid]) || null;
      try {
        if (CHIP_SHARDS.isGeo(_sMeta)) {
          var _vr = _findVisibleRect(map);
          var _vb = _findVisibleBox(map, _vr), _ctr = map.getCenter().wrap();
          var _r = await CHIP_SHARDS.load(_sMeta, {
            fetchShard: (function(sid) {
              return function(suffix) {
                return fetch(baseUrl + 'category-index/chip-' + sid + '-' + suffix + '.json')
                  .then(function(r) {
                    if (!r.ok) throw new Error('chip shard HTTP ' + r.status);
                    return r.json();
                  });
              };
            })(_sid),
            cache: _chipShardCache,
            cacheKey: _sid,
            point: { lat: _ctr.lat, lon: _ctr.lng },
            bbox: _vb,
            inBox: (function(vr) {
              return function(r) { return _findRecordVisible(map, vr, r); };
            })(_vr),
            k: FIND_RESULTS_MAX,
            isCancelled: function() { return mySeq !== _chipLoadSeq; },
            fallbackToNearest: !opts.requireInBounds
          });
          if (mySeq !== _chipLoadSeq) return;
          if (_r) {
            _merged = _merged.concat(_r.records);
            if (_r.partial) _mPartial = true;
            if (_r.failed) _mFailed = true;
          }
        } else {
          var _d = await _findFetchChipData(_sid);
          if (mySeq !== _chipLoadSeq) return;
          if (Array.isArray(_d)) _merged = _merged.concat(_d);
        }
      } catch (_e) {
        console.warn('[streetzim] chip source failed:', _sid, _e);
        _mFailed = true;
      }
    }
    if (mySeq !== _chipLoadSeq) return;
    _chipRestorePlaceholder();
    if (!_merged.length) {
      _showFindToast(_mFailed
        ? szT('find.could_not_load', 'Couldn\u2019t load {chip}', { chip: szChipInSentence(chipDef.id, chipDef.label) })
        : szT('find.none_in_map', 'No {chip} in this map', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
      _findChipRepaint();
      return;
    }
    if (_mPartial) {
      _showFindToast(szT('find.nearest_zoom_in', 'Showing the nearest \u2014 zoom in for more'),
                     { color: '#333', ms: 2600 });
    }
    data = _merged;
    _mergedPath = true;
  }
  var chipMeta = (catManifest.chips && catManifest.chips[chipDef.id]) || null;
  if (!_mergedPath && CHIP_SHARDS.isGeo(chipMeta)) {
    // Geographic shards: load only what the 300 nearest records around
    // the map centre need, scoped to what the reader can see.
    // Only records the reader can see count toward the 300 (the box
    // includes the part under the search box; picking the 300 nearest
    // first and dropping those afterwards left 46 on a landscape phone).
    var vrect = _findVisibleRect(map);
    var vb = _findVisibleBox(map, vrect);
    var ctr = map.getCenter().wrap();
    var res;
    try {
    res = await CHIP_SHARDS.load(chipMeta, {
      fetchShard: function(suffix) {
        return fetch(baseUrl + 'category-index/chip-' + chipDef.id + '-' + suffix + '.json')
          .then(function(r) {
            if (!r.ok) throw new Error('chip shard HTTP ' + r.status);
            return r.json();
          });
      },
      cache: _chipShardCache,
      cacheKey: chipDef.id,
      point: { lat: ctr.lat, lon: ctr.lng },
      bbox: vb,
      inBox: function(r) { return _findRecordVisible(map, vrect, r); },
      k: FIND_RESULTS_MAX,
      isCancelled: function() { return mySeq !== _chipLoadSeq; },
      fallbackToNearest: !opts.requireInBounds
    });
    } catch (err) {
      console.warn('[streetzim] chip shard load failed:', err);
      if (mySeq !== _chipLoadSeq) return;
      _chipRestorePlaceholder();
      _findChipRepaint();
      _showFindToast(szT('find.could_not_load', 'Couldn\u2019t load {chip}', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
      return;
    }
    if (!res || mySeq !== _chipLoadSeq) return;  // superseded while loading
    _chipRestorePlaceholder();
    if (!res.records.length) {
      if (res.failed) {
        _showFindToast(szT('find.could_not_load', 'Couldn\u2019t load {chip}', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
        _findChipRepaint();
      } else if (opts.requireInBounds) {
        _showFindToast(szT('find.none_in_area', 'No {chip} in this area', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
      } else {
        _showFindToast(szT('find.none_in_map', 'No {chip} in this map', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
        _findChipRepaint();
      }
      return;
    }
    items = res.records;
    expanded = res.fellBack;
    if (!expanded) {
      // The box query is wider than the screen on a rotated or tilted map,
      // and the chrome covers part of the box: keep what can be seen.
      var _vrect = _findVisibleRect(map);
      var _vis = items.filter(function(r) { return _findRecordVisible(map, _vrect, r); });
      if (_vis.length) items = _vis;
      else if (opts.requireInBounds) {
        _showFindToast(szT('find.none_in_area', 'No {chip} in this area', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
        return;
      } else expanded = true;
    }
    if (res.partial) {
      _showFindToast(szT('find.nearest_n_zoom_in', 'Showing the nearest {n} — zoom in for more', { n: items.length }),
        { color: '#333', ms: 2600 });
    }
  } else {
  try {
    // Already filled by the multi-source merge above — re-fetching here
    // would throw the merged records away and ask for chip-food.json,
    // which is the file this whole path exists to avoid.
    if (!_mergedPath) data = await _findFetchChipData(chipDef.id);
  } catch (err) {
    console.warn('[streetzim] chip fetch failed:', err);
    if (mySeq !== _chipLoadSeq) return;  // a newer chip owns the UI now
    _chipRestorePlaceholder();
    _findChipRepaint();
    _showFindToast(szT('find.could_not_load', 'Couldn\u2019t load {chip}', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
    return;
  }
  if (mySeq !== _chipLoadSeq) return;  // superseded while loading
  _chipRestorePlaceholder();
  // An empty chip used to render an empty carousel with no word said.
  if (!Array.isArray(data) || !data.length) {
    _showFindToast(opts.requireInBounds
      ? szT('find.none_in_area', 'No {chip} in this area', { chip: szChipInSentence(chipDef.id, chipDef.label) })
      : szT('find.none_in_map', 'No {chip} in this map', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
    _findChipRepaint();
    return;
  }

  // Filter to what the reader can see (_findVisibleRect). If that wipes
  // everything, fall back to the unfiltered set (matches places.html
  // behaviour — better to surface what's around than show "no results").
  var _rect = _findVisibleRect(map);
  var filtered = [];
  for (var i = 0; i < data.length; i++) {
    if (_findRecordVisible(map, _rect, data[i])) filtered.push(data[i]);
  }
  // Behaviour split:
  //   - Initial chip-rail tap: viewport often empty (user just opened
  //     the map; chip might have nothing in their immediate view).
  //     Auto-fall back to the full chip data so they SEE something.
  //   - Search-this-area pill: user explicitly asked for "search
  //     here". Empty viewport → toast + keep existing carousel.
  if (filtered.length === 0 && opts.requireInBounds) {
    _showFindToast(szT('find.none_in_area', 'No {chip} in this area', { chip: szChipInSentence(chipDef.id, chipDef.label) }));
    return;
  }
  items = filtered.length ? filtered : data;
  // Cap at 300 to keep the carousel + pin-rendering responsive, keeping
  // the 300 NEAREST the map centre. A plain slice took the first 300 in
  // file order: zoomed into Aleksotas (Kaunas) with no food in view, the
  // fallback returned 300 places strewn across the Baltics and fitBounds
  // flew the camera out to zoom 5.8 (baltics 2026-09-20, legacy layout).
  // The geo-shard path already falls back to nearest; this matches it.
  if (items.length > FIND_RESULTS_MAX) {
    var _c = map.getCenter().wrap();
    var _ranked = [];
    for (var ri = 0; ri < items.length; ri++) {
      var ir = items[ri];
      if (typeof ir.a !== 'number' || typeof ir.o !== 'number') continue;
      _ranked.push({ d: _haversineMetersStrip(_c.lat, _c.lng, ir.a, ir.o), r: ir });
    }
    _ranked.sort(function(x, y) { return x.d - y.d; });
    items = [];
    for (var rj = 0; rj < _ranked.length && rj < FIND_RESULTS_MAX; rj++) items.push(_ranked[rj].r);
  }
  expanded = !filtered.length;
  }  // end legacy (single-file / name-hash bucket) layout

  // Use the cached GPS as origin so the carousel cards' distance
  // labels are populated. Stale/missing → no distance shown.
  var origin = null;
  var loc = window.__streetzimLastLoc;
  if (loc && Date.now() - (loc.ts || 0) < 30 * 60 * 1000) {
    origin = { lat: loc.lat, lon: loc.lon, label: szHereLabel(), here: true };
  }
  var stash = {
    label: szChipLabel(chipDef.id, chipDef.label) + (expanded ? ' · ' + szT('find.expanded', 'expanded') : ''),
    origin: origin,
    items: items,
    // Tag the stash with the chip id so the render path (which
    // calls clearFindResults — wiping activeChip — at start)
    // can re-bind activeChip on the new state. Without this, the
    // first "Search this area" click had activeChip already null
    // and fell through to the old in-memory filter.
    chipId: chipDef.id,
    // Found in what the reader can see (not a fall-back to the nearest):
    // renderFindResultsFromStash then leaves the camera alone.
    fromView: !expanded,
  };
  renderFindResultsFromStash(map, stash);
}

// initExplore was the corner ⊕ Explore FAB that opened a chip
// menu. It duplicated the on-map chip rail (#find-chips) and shared
// its name with the Wikipedia "Explore" button (#wiki-toggle), per
// user 2026-05-10: "we have that same functionality in the
// chicklets under search AND in the 'Find' section. We need to
// fold it down to one. And we already have a wikipedia based
// 'Explore' as well."
//
// The chip rail wins (always visible, single tap, no click-to-
// reveal). This is now a no-op kept so the call site doesn't
// have to change.
function initExplore(_map) {}

// "Nearby" inside the detail panel. Source is the loaded result set
// itself, sorted by distance from `r`. Capped to 5 rows + a 1500 m
// radius so out-of-area entries don't drift in. Tapping a row swaps
// the detail panel to that place (no carousel flick required).
function _populateNearby(slot, map, r, selfIdx) {
  if (!_findResultsState.items || _findResultsState.items.length < 2) return;
  var items = _findResultsState.items;
  var ranked = [];
  for (var i = 0; i < items.length; i++) {
    if (i === selfIdx) continue;
    var o = items[i];
    if (typeof o.a !== 'number' || typeof o.o !== 'number') continue;
    var d = _haversineMetersStrip(r.a, r.o, o.a, o.o);
    if (d > 1500) continue;
    ranked.push({ idx: i, item: o, dist: d });
  }
  if (ranked.length === 0) return;
  ranked.sort(function(a, b) { return a.dist - b.dist; });
  ranked = ranked.slice(0, 5);

  var head = document.createElement('div');
  head.style.cssText = (
    'font-size:11px; color:var(--szd-fg-3, #888); text-transform:uppercase;'
    + 'letter-spacing:0.04em; margin:0 0 6px;'
  );
  head.textContent = szT('place.nearby_within', 'Nearby (within {dist})', { dist: szFormatDistance(1500, szUnit()) });
  slot.appendChild(head);
  var list = document.createElement('div');
  list.style.cssText = (
    'display:flex; flex-direction:column;'
    + 'border:1px solid var(--szd-line, #eee); border-radius:10px; overflow:hidden;'
  );
  for (var j = 0; j < ranked.length; j++) {
    list.appendChild(_nearbyRow(map, ranked[j], j === ranked.length - 1));
  }
  slot.appendChild(list);
}

function _nearbyRow(map, entry, isLast) {
  var row = document.createElement('button');
  row.type = 'button';
  row.style.cssText = (
    'display:flex; align-items:center; gap:10px; width:100%;'
    + 'padding:10px 12px; background:var(--szd-surface, #fff); cursor:pointer;'
    + 'border:none;' + (isLast ? '' : 'border-bottom:1px solid var(--szd-line, #f0f0f0);')
    + 'text-align:' + (SZ_UI_RTL ? 'right' : 'left') + '; font:inherit;'
  );
  row.addEventListener('mouseenter', function() {
    row.style.background = 'var(--szd-surface-hover, #f5f9ff)';
  });
  row.addEventListener('mouseleave', function() {
    row.style.background = 'var(--szd-surface, #fff)';
  });

  var col = document.createElement('div');
  col.style.cssText = 'flex:1 1 auto; min-width:0;';
  var name = document.createElement('div');
  name.style.cssText = (
    'font-weight:600; font-size:14px;'
    + 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap;'
  );
  name.textContent = szFirstName(_szShownNames(entry.item, SZ_LANG2)[0]) || szT('common.unnamed', '(unnamed)');
  col.appendChild(name);
  var meta = document.createElement('div');
  meta.style.cssText = (
    'color:var(--szd-fg-3, #777); font-size:12px;'
    + 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap;'
  );
  var kind = entry.item.cat || entry.item.s || entry.item.t;
  var metaParts = [];
  if (kind) metaParts.push(szPlaceType(kind));
  if (entry.item.brand) metaParts.push(entry.item.brand);
  meta.textContent = metaParts.join(' · ');
  col.appendChild(meta);
  row.appendChild(col);

  var dist = document.createElement('div');
  dist.style.cssText = (
    'flex:0 0 auto; color:var(--szd-link, #1a73e8); font-size:13px; font-weight:600;'
  );
  dist.textContent = _formatDistanceStrip(entry.dist);
  row.appendChild(dist);

  row.addEventListener('click', function() {
    // Swap the detail panel to the tapped neighbour. Re-using
    // _showPlaceDetail keeps a clean stack — _showPlaceDetail tears
    // down any prior panel before opening the new one.
    _setActiveResult(map, entry.idx, /*flyTo*/true);
    _showPlaceDetail(map, entry.item, entry.idx);
  });
  return row;
}

function _findResultCard(map, r, idx) {
  var card = document.createElement('div');
  card.className = 'find-result-card';
  card.dataset.idx = idx;
  card.style.cssText = (
    'flex:0 0 76vw; max-width:340px; min-width:240px;'
    + 'scroll-snap-align:center; scroll-snap-stop:always;'
    + 'background:var(--szd-surface, #fff); border:1px solid var(--szd-line, #ddd); border-radius:12px;'
    + 'padding:10px 12px; cursor:pointer; transition:border-color .15s, box-shadow .15s;'
    + 'display:flex; flex-direction:column; gap:4px;'
  );

  var name = document.createElement('div');
  name.style.cssText = (
    'font-weight:600; font-size:14px;'
    + 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap;'
  );
  name.textContent = szFirstName(_szShownNames(r, SZ_LANG2)[0]) || szT('common.unnamed', '(unnamed)');
  card.appendChild(name);

  var sub = document.createElement('div');
  sub.style.cssText = (
    'color:var(--szd-fg-3, #777); font-size:12px;'
    + 'overflow:hidden; text-overflow:ellipsis; white-space:nowrap;'
  );
  var subParts = [];
  var kind = r.cat || r.s || r.t;
  if (kind) subParts.push(szPlaceType(kind));
  if (_findResultsState.origin && r.a != null && r.o != null) {
    var dm = _haversineMetersStrip(
      _findResultsState.origin.lat, _findResultsState.origin.lon,
      r.a, r.o);
    subParts.push(_formatDistanceStrip(dm));
  }
  if (r.l) subParts.push(r.l);
  if (subParts.length) sub.textContent = subParts.join(' · ');
  card.appendChild(sub);

  // Quick action: Directions to here. Same URL-fragment protocol as
  // the wiki/feature popup so the routing flow opens identically.
  var actions = document.createElement('div');
  actions.style.cssText = 'margin-top:6px; display:flex; gap:6px;';
  var dir = document.createElement('a');
  dir.href = 'javascript:void(0)';
  dir.textContent = szT('place.directions', 'Directions');
  dir.style.cssText = (
    'flex:1; text-align:center; padding:7px 8px; border-radius:8px;'
    + 'text-decoration:none; font-weight:600; font-size:12px;'
    + 'background:#1a73e8; color:#fff; border:1px solid #1a73e8;'
  );
  dir.addEventListener('click', function(e) {
    e.stopPropagation();
    if (window.streetzimRouting && window.streetzimRouting.directionsTo) {
      window.streetzimRouting.directionsTo(r.a, r.o, szFirstName(_szShownNames(r, SZ_LANG2)[0]) || '');
    }
  });
  actions.appendChild(dir);
  // Tap-to-call + tap-to-website actions when the place has them.
  // Stop propagation so the card-level click handler doesn't also
  // re-centre the camera under the user's finger.
  function _miniBtn(emoji, label, title, href, target) {
    var a = document.createElement('a');
    a.href = href;
    a.title = title;
    a.setAttribute('aria-label', label);   // not its emoji, nor a URL read out
    if (target) { a.target = target; a.rel = 'noopener'; }
    a.textContent = emoji;
    a.style.cssText = (
      'flex:0 0 auto; display:inline-flex; align-items:center;'
      + 'justify-content:center; width:36px; padding:7px 0;'
      + 'border-radius:8px; text-decoration:none; font-size:14px;'
      + 'border:1px solid var(--szd-line, #ddd); background:var(--szd-surface, #fff); color:var(--szd-fg, #222);'
    );
    a.addEventListener('click', function(e) { e.stopPropagation(); });
    return a;
  }
  if (r.p) {
    actions.appendChild(_miniBtn('📞', szT('place.phone', 'Phone'), r.p,
      'tel:' + String(r.p).replace(/\s+/g, '')));
  }
  var site = szHttpUrl(r.ws);
  if (site) actions.appendChild(_miniBtn('🌐', szT('place.website', 'Website'), site, site, '_blank'));
  card.appendChild(actions);

  // Tap (not on a sub-button) does two things:
  //   1) re-fly the camera to this result (helpful when the map has
  //      drifted away from the active pin)
  //   2) open the bottom-sheet place detail panel with the full
  //      enrichment — Wikipedia extract async, phone/website spelled
  //      out, distance from origin, fact grid, etc.
  // Sub-buttons (Directions / 📞 / 🌐) stop propagation so they
  // don't also open the panel.
  card.addEventListener('click', function() {
    _setActiveResult(map, idx, /*flyTo*/true);
    _showPlaceDetail(map, r, idx);
  });
  // Reachable with Tab, which makes it the current card: Enter opens that one
  // (_findResultsKeydown).
  card.tabIndex = 0;
  card.setAttribute('role', 'group');
  name.id = 'find-card-name-' + idx;
  card.setAttribute('aria-labelledby', name.id);
  // Focus that a tap brings to a button is not the keyboard's: the button
  // does what it says and the camera stays.
  var tapped = false;
  card.addEventListener('mousedown', function(e) {
    tapped = !!(e.target.closest && e.target.closest('a[href], button'));
    setTimeout(function() { tapped = false; }, 0);
  });
  card.addEventListener('focusin', function() {   // or one of its buttons
    if (tapped) return;
    _findResultsState.keyCard = idx;
    _settleActiveCard();
  });
  return card;
}

function _findCenteredCardIdx() {
  var track = _findResultsState.track;
  if (!track || !track.children.length) return -1;
  var rect = track.getBoundingClientRect();
  var center = rect.left + rect.width / 2;
  var bestIdx = -1, bestDist = Infinity;
  for (var i = 0; i < track.children.length; i++) {
    var cardRect = track.children[i].getBoundingClientRect();
    var c = cardRect.left + cardRect.width / 2;
    var d = Math.abs(c - center);
    if (d < bestDist) { bestDist = d; bestIdx = i; }
  }
  return bestIdx;
}

// Once the strip has come to rest: the current card is the one the keyboard
// went to, else the centred one. Debounced so that a fast swipe, or an arrow
// key held down, doesn't fly to every card on the way.
function _settleActiveCard() {
  clearTimeout(_findResultsState.scrollDebounce);
  _findResultsState.scrollDebounce = setTimeout(function() {
    if (szCardHidden('find')) return;    // directions opened meanwhile: the camera is theirs
    var idx = _findResultsState.keyCard >= 0 ? _findResultsState.keyCard : _findCenteredCardIdx();
    if (idx >= 0 && idx !== _findResultsState.active) {
      _setActiveResult(_findResultsState.map, idx, /*flyTo*/true);
    }
  }, 120);
}

function _focusCard(idx) {
  var track = _findResultsState.track, card = track && track.children[idx];
  // preventScroll: scrolling a card into view can move the page with it
  // (_scrollCarouselTo).
  if (card) { try { card.focus({ preventScroll: true }); } catch (e) {} }
}

function _scrollCarouselTo(idx) {
  var track = _findResultsState.track;
  if (!track || idx < 0 || idx >= track.children.length) return;
  var card = track.children[idx];
  // Centre the card by scrolling the strip alone (scroll-snap settles it).
  // scrollIntoView would scroll every ancestor too, the page among them
  // (overflow:hidden does not stop a script), and on a phone that can push
  // the search bar off screen with no way back.
  var tr = track.getBoundingClientRect(), cr = card.getBoundingClientRect();
  var dx = (cr.left + cr.width / 2) - (tr.left + tr.width / 2);
  // A smooth scroll stops at the first card on the way (the cards say
  // scroll-snap-stop:always, for swipes), so only a neighbour is reached
  // that way. A card further off (a tapped pin's) is jumped to.
  var from = _findCenteredCardIdx();
  if (from >= 0 && Math.abs(idx - from) <= 1 && typeof track.scrollBy === 'function') {
    track.scrollBy({ left: dx, behavior: 'smooth' });
    return;
  }
  track.scrollLeft += dx;
}

function _setActiveResult(map, idx, flyTo) {
  if (idx < 0 || !_findResultsState.items
      || idx >= _findResultsState.items.length) return;
  var prev = _findResultsState.active;
  _findResultsState.active = idx;
  if (_findResultsState.keyCard !== idx) _findResultsState.keyCard = -1;   // a tapped pin's, say
  // Card highlight.
  var track = _findResultsState.track;
  if (track) {
    if (prev >= 0 && track.children[prev]) {
      track.children[prev].style.borderColor = 'var(--szd-line, #ddd)';
      track.children[prev].style.boxShadow = '';
    }
    var active = track.children[idx];
    if (active) {
      active.style.borderColor = '#e74c3c';
      active.style.boxShadow = '0 0 0 2px rgba(231,76,60,0.25)';
    }
  }
  // Marker highlight — recolor the active pin and revert the previous.
  // maplibregl.Marker stores the SVG inside `getElement()`; the fill is
  // on a `<path>` we can update.
  if (prev >= 0 && _findResultsState.markers[prev]) {
    _markerSetColor(_findResultsState.markers[prev], '#e74c3c');
  }
  if (_findResultsState.markers[idx]) {
    _markerSetColor(_findResultsState.markers[idx], '#1a73e8');
    // Bring the active marker to the top of the marker stack.
    // MapLibre puts each marker in its own absolutely-positioned div
    // that's a child of the markers layer; with the same z-index,
    // DOM order decides what stacks on top. Re-appending puts the
    // active pin last in the parent → painted last → no longer
    // hidden behind another marker the user just panned past.
    try {
      var el = _findResultsState.markers[idx].getElement();
      if (el && el.parentNode) {
        el.parentNode.appendChild(el);
      }
    } catch (e2) {}
    // Close any popups on OTHER markers — common case is the user
    // tapped marker A (popup A opens), then swiped the carousel to
    // card B. Without this, popup A lingers on the map.
    for (var k = 0; k < _findResultsState.markers.length; k++) {
      if (k === idx) continue;
      var other = _findResultsState.markers[k];
      if (!other) continue;
      try {
        var pop = other.getPopup();
        if (pop && pop.isOpen()) other.togglePopup();
      } catch (e3) {}
    }
    // Also dismiss the Wikidata feature popup if any. Same
    // cross-system rationale as the marker click handler in
    // renderFindResultsFromStash.
    if (_findResultsState.map
        && typeof _findResultsState.map._closeWikidataPopup === 'function') {
      try { _findResultsState.map._closeWikidataPopup(); } catch (e4) {}
    }
  }
  if (flyTo) {
    var r = _findResultsState.items[idx];
    _szFlyToClear(map, {
      center: [r.o, r.a],
      zoom: Math.max(map.getZoom(), 14),
      // Offset the camera up by the strip's height so the active
      // pin sits in the visible map area, not behind the carousel
      // (and zoom in when maxBounds holds it at the box edge, 140).
      offset: [0, -110],
      duration: 500,
    });
  }
}

function _markerSetColor(marker, color) {
  // MapLibre v5's default marker is an inline <svg> with the body
  // color spread across a few elements (a <g fill> wrapper plus a
  // few <path>s). Walk every fill-bearing node and recolor anything
  // that isn't the inner white highlight.
  try {
    var el = marker.getElement();
    var svg = el.querySelector('svg') || el;
    var nodes = svg.querySelectorAll('[fill]');
    for (var i = 0; i < nodes.length; i++) {
      var raw = (nodes[i].getAttribute('fill') || '').trim().toLowerCase();
      if (!raw || raw === 'none' || raw === 'transparent') continue;
      var noHash = raw.replace(/^#/, '');
      if (noHash === 'fff' || noHash === 'ffffff' || raw === 'white') continue;
      nodes[i].setAttribute('fill', color);
    }
  } catch (e) {}
}

function _haversineMetersStrip(lat1, lon1, lat2, lon2) {
  var R = 6371000;
  var toRad = Math.PI / 180;
  var dLat = (lat2 - lat1) * toRad;
  var dLon = (lon2 - lon1) * toRad;
  var a = Math.sin(dLat/2) * Math.sin(dLat/2)
        + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad)
        * Math.sin(dLon/2) * Math.sin(dLon/2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a))) * szMapScale(lat1, lon1, lat2, lon2);
}

function _formatDistanceStrip(m) {
  return szFormatDistance(m, szUnit());
}

function clearFindResults() {
  for (var i = 0; i < _findResultsState.markers.length; i++) {
    try { _findResultsState.markers[i].remove(); } catch (e) {}
  }
  _findResultsState.markers = [];
  if (_findResultsState.strip && _findResultsState.strip.parentNode) {
    _findResultsState.strip.parentNode.removeChild(_findResultsState.strip);
  }
  if (_findResultsState.strip) szCardClosed('find');
  _findResultsState.strip = null;
  _findResultsState.track = null;
  _findResultsState.items = null;
  _findResultsState.origin = null;
  _findResultsState.active = -1;
  _findResultsState.keyCard = -1;
  if (_findResultsState.scrollDebounce) {
    clearTimeout(_findResultsState.scrollDebounce);
    _findResultsState.scrollDebounce = null;
  }
  if (_findResultsState.map && _findResultsState.moveHandler) {
    try { _findResultsState.map.off('moveend', _findResultsState.moveHandler); }
    catch (e) {}
  }
  _findResultsState.moveHandler = null;
  _findResultsState.anchorCenter = null;
  _findResultsState.anchorZoom = null;
  if (_findResultsState.searchAreaBtn
      && _findResultsState.searchAreaBtn.parentNode) {
    _findResultsState.searchAreaBtn.parentNode.removeChild(
      _findResultsState.searchAreaBtn);
  }
  _findResultsState.searchAreaBtn = null;
  _hidePlaceDetail();
  // Clear any active chip in the on-map find rail.
  if (typeof _findChipPaintActive === 'function') {
    _findChipPaintActive(null);
  }
  _findResultsState.activeChip = null;
  if (_findResultsState.map) {
    try { _findResultsState.map.keyboard.enable(); } catch (e) {}
  }
  _findResultsState.map = null;
  document.removeEventListener('keydown', _findResultsKeydown);
}

