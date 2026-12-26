// BEGIN sz-here
// "Current location" as a routing end is a state, not a label: the end is
// the device's GPS fix. Callers pass SZ_HERE as the label; the panel shows
// szHereLabel() (the words, in the map's language once it is translated)
// and remembers the state, so nothing compares displayed text. The English
// 'Current location' from a caller that predates this (a host page, an
// older bookmarklet) still means the same.
var SZ_HERE = '\u2316here';
function szIsHere(label) { return label === SZ_HERE || label === 'Current location'; }
function szHereLabel() { return szT('routing.current_location', 'Current location'); }
// END sz-here

// --- Routing with A* pathfinding ---
function initRouting(map, config) {
  if (!config.hasRouting) return;

  // The old "Route" button in the right rail was dropped in favor of a
  // single "Find" entry-point — routing is now triggered from the search
  // pin's "Directions" popup or places.html's "Directions" CTA via the
  // streetzimRouting.open() hook. We tolerate the button being absent so
  // legacy layouts (and host containers that inject their own entrypoint)
  // still work.
  var toggleBtn = document.getElementById('route-toggle');
  var panel = document.getElementById('routing-panel');
  var closeBtn = document.getElementById('routing-close');
  var originInput = document.getElementById('routing-origin-input');
  var destInput = document.getElementById('routing-dest-input');
  var originResultsEl = document.getElementById('routing-origin-results');
  var destResultsEl = document.getElementById('routing-dest-results');
  var gpsBtn = document.getElementById('routing-gps-btn');
  var statusEl = document.getElementById('routing-status');
  // Read out as it changes: routing's failures and prompts show nowhere else.
  if (statusEl.setAttribute) statusEl.setAttribute('aria-live', 'polite');
  // The status line and what it means, as #routing-status[data-state], for
  // gates that must not read the (translated) text: loading, prompt,
  // failed, no-route, done (a route was drawn; the text may be empty), or
  // '' (nothing going on: cleared, or an input focused).
  function setRoutingStatus(text, state) {
    statusEl.textContent = text;
    if (statusEl.setAttribute) statusEl.setAttribute('data-state', state || '');
  }
  var resultEl = document.getElementById('routing-result');
  var distEl = document.getElementById('route-distance');
  var timeEl = document.getElementById('route-time');
  var roadsEl = document.getElementById('route-roads');
  var clearBtn = document.getElementById('routing-clear');
  var goRow = document.getElementById('routing-go-row');
  var modeBtns = {
    drive: document.getElementById('routing-drive'),
    walk:  document.getElementById('routing-walk'),
    bike:  document.getElementById('routing-bike')
  };
  var MODE_LABELS = { drive: szT('routing.mode_drive', 'Drive'), walk: szT('routing.mode_walk', 'Walk'),
                      bike: szT('routing.mode_bike', 'Bike') };
  // Per-mode presets — camera feels right for the modality. `speed`
  // (m/s: walk≈3.1 mph, bike≈10 mph) re-estimates the remaining time
  // only when the route was planned for another mode (older ZIMs plan
  // car routes only); a route planned for the mode uses its own pace.
  // Off-route: a walker moves slowly, so the trigger waits longer before
  // calling them off route (GPS on foot wanders; sidewalks sit metres off
  // the centreline), and at walking pace 50 m is already far.
  var MODE_PRESETS = {
    drive: { pitch: 60, zoom: 17,   speed: null, offM: 60, offMs: 6000 },
    walk:  { pitch: 45, zoom: 18,   speed: 1.4,  offM: 50, offMs: 12000 },
    bike:  { pitch: 55, zoom: 17.5, speed: 4.5,  offM: 60, offMs: 8000 }
  };

  // Travel mode, chosen before routing: the snap and the router both
  // use it (routing-worker.js edgeCostWB). Only the modes the ZIM's graph
  // carries are offered (map-config routingModes); older ZIMs route cars
  // only, keep the picker hidden, and their Walk / Bike buttons start
  // navigation on the car route with a walking / cycling pace, as before.
  var routingModes = ['drive'];
  (config.routingModes || []).forEach(function(m) {
    if ((m === 'walk' || m === 'bike') && routingModes.indexOf(m) < 0) routingModes.push(m);
  });
  var multiModal = routingModes.length > 1;
  var travelMode = 'drive';
  try {
    var savedTravel = localStorage.getItem('streetzim.travelMode');
    if (routingModes.indexOf(savedTravel) >= 0) travelMode = savedTravel;
  } catch (e) {}
  var travelRow = document.getElementById('routing-travel-row');
  var travelBtns = {
    drive: document.getElementById('travel-drive'),
    walk:  document.getElementById('travel-walk'),
    bike:  document.getElementById('travel-bike')
  };
  function syncTravelButtons() {
    Object.keys(travelBtns).forEach(function(m) {
      var b = travelBtns[m];
      if (!b) return;
      b.style.display = routingModes.indexOf(m) >= 0 ? '' : 'none';
      b.classList.toggle('on', m === travelMode);
      b.setAttribute('aria-checked', m === travelMode ? 'true' : 'false');
      b.tabIndex = m === travelMode ? 0 : -1;
    });
  }
  if (travelRow) {
    travelRow.style.display = multiModal ? '' : 'none';
    syncTravelButtons();
    // Radio-group keys: arrows move the choice (and focus) along the row.
    travelRow.addEventListener('keydown', function(e) {
      // Right to left, the row runs from the right (szArrowStep).
      var step = szArrowStep(e.key);
      if (!step) return;
      e.preventDefault();
      var i = routingModes.indexOf(travelMode);
      var next = routingModes[(i + step + routingModes.length) % routingModes.length];
      setTravelMode(next);
      if (travelBtns[next]) travelBtns[next].focus();
    });
  }
  // Bumped whenever a planned navigation start must not happen any more
  // (route cleared, mode or endpoints changed): see switchDriveMode.
  var navPlanSeq = 0;

  var expandHintEl = document.getElementById('routing-expand-hint');
  var EXPAND_HINT = expandHintEl ? expandHintEl.textContent : '';
  function setExpandHint(text) {
    if (expandHintEl) expandHintEl.textContent = text || EXPAND_HINT;
  }

  function resetGoButtons() {
    Object.keys(modeBtns).forEach(function(m) {
      modeBtns[m].classList.remove('active-mode', 'hidden-mode');
      modeBtns[m].textContent = MODE_LABELS[m];
      // The route was planned for one mode: offer navigation in that
      // mode only.
      modeBtns[m].removeAttribute('aria-label');
      if (multiModal) {
        if (m === travelMode) {
          modeBtns[m].textContent = szT('routing.start', 'Start');
          modeBtns[m].setAttribute('aria-label', m === 'walk' ? szT('routing.start_walking', 'Start walking navigation')
            : m === 'bike' ? szT('routing.start_cycling', 'Start cycling navigation')
            : szT('routing.start_driving', 'Start driving navigation'));
        } else {
          modeBtns[m].classList.add('hidden-mode');
        }
      }
    });
    var top = document.getElementById('routing-start-top');
    var mb = modeBtns[multiModal ? travelMode : 'drive'];
    if (top && mb) top.setAttribute('aria-label', mb.getAttribute('aria-label') || szT('routing.start_driving', 'Start driving navigation'));
  }

  if (toggleBtn) toggleBtn.style.display = 'block';

  var active = false;
  var graph = null;       // {nodes: Float64Array, adj: Array, geom: Array}
  var originNode = -1;
  var destNode = -1;
  var originCoordE7 = null;
  var destCoordE7 = null;
  var originMarker = null;
  var destMarker = null;
  var routeDrawn = false;
  var lastRoute = null;   // last computed {coords, distance, time, roads} — used by driving mode

  // #search-container and #routing-panel are both absolutely positioned at
  // top: calc(10px + var(--top-inset)) and overlap by 262x79 px at 390 px
  // wide. The panel is z-index 3 and the search box 2, so desktop Chrome
  // hit-tests to the panel and everything looks fine -- but in Kiwix's iOS
  // WKWebView the search box takes the taps, so the origin field is dead and
  // the panel's x is unreachable. Reported from a shipped mexico ZIM.
  // The overlap gate never saw it: the panel is display:none on load, so the
  // detector measured it as absent on all eleven regions that passed.
  // So the box is hidden while the panel is open (#search-container
  // .streetzim-hidden, !important so a stray inline display can't beat it).
  var searchBoxEl = document.getElementById('search-container');

  function activate() {
    active = true;
    if (map._szRoomy) map._szRoomy(true);     // a route may be wider than the screen shows of the map's box
    _cancelChipLoad();    // its results would open over the panel
    window.__streetzim_originBeingEdited = false;   // nothing is typed in a panel just opened
    if (toggleBtn) toggleBtn.classList.add('active-control');
    panel.style.display = 'block';
    if (searchBoxEl) searchBoxEl.classList.add('streetzim-hidden');
    szCardOpen('routing');
    map.getCanvas().style.cursor = 'crosshair';
    loadGraph();
  }

  // The panel asked for: opened, or on top again from under another one.
  function showPanel() {
    _szClosePopup();      // the place they were asked from
    if (!active) { activate(); return; }
    _cancelChipLoad();
    szCardOpen('routing');
  }

  // Toggle routing mode — only wired if the legacy Route button is in
  // the DOM. Otherwise activation happens via streetzimRouting.open().
  if (toggleBtn) {
    toggleBtn.addEventListener('click', function() {
      if (active) deactivate(); else activate();
    });
  }

  closeBtn.addEventListener('click', deactivate);

  // Minimize: collapse the panel to just its header stripe so the
  // map + route are visible underneath. On phones this is essential
  // — the directions panel otherwise covers the whole screen and
  // you can't see the line you're about to drive. Tap the header
  // (or the "▢" glyph) to expand again.
  var minBtn = document.getElementById('routing-minimize');
  var heading = panel.querySelector('h4');
  function toggleMinimized(e) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    panel.classList.toggle('minimized');
    var folded = panel.classList.contains('minimized');
    minBtn.title = folded ? szT('routing.unfold_title', 'Unfold (show directions)')
                          : szT('routing.fold_title', 'Fold down (show map)');
    // Tell MapLibre the available canvas size changed so any fit
    // bounds / camera calc uses the new dims. Route line + markers
    // are NOT touched — they stay on the map through the fold cycle.
    try { map.resize(); } catch (err) {}
  }
  if (minBtn) minBtn.addEventListener('click', toggleMinimized);
  // Start in the header: the go row's own button for the mode the route
  // was planned for (one mode: Drive), so both start the same way.
  var startTop = document.getElementById('routing-start-top');
  if (startTop) {
    startTop.setAttribute('aria-label', szT('routing.start_driving', 'Start driving navigation'));
    startTop.addEventListener('click', function(e) {
      e.preventDefault(); e.stopPropagation();     // not the folded header's unfold
      var b = modeBtns[multiModal ? travelMode : 'drive'];
      if (b) b.click();
    });
  }
  // Clicking anywhere on the header while minimized expands. When
  // not minimized the h4 is plain text so we only hook the handler
  // through the class-conditional cursor:pointer rule above.
  heading.addEventListener('click', function(e) {
    // Any click on the folded header expands. The minimize chevron
    // has its own click handler that calls toggleMinimized AND
    // stopPropagation, so it won't double-fire here. The close
    // button is display:none while folded (CSS), so it can't be the
    // origin of a bubbled click in this branch. Used to require
    // e.target === heading; that excluded the new "tap to expand"
    // hint span.
    if (panel.classList.contains('minimized')) {
      toggleMinimized();
    }
  });

  function deactivate() {
    active = false;
    if (map._szRoomy) map._szRoomy(false);
    if (toggleBtn) toggleBtn.classList.remove('active-control');
    // Before the panel is hidden: this ends navigation, which puts the panel
    // back as it was when navigation started (shown).
    clearRoute();
    panel.style.display = 'none';
    panel.classList.remove('minimized');
    if (searchBoxEl) searchBoxEl.classList.remove('streetzim-hidden');
    map.getCanvas().style.cursor = '';
    szCardClosed('routing');
  }
  // Under another panel, the search box comes back (the panel took its
  // place) and a map tap is no route end.
  szCardDefine('routing', {
    el: function() { return panel; },
    suspend: function() {
      if (searchBoxEl) searchBoxEl.classList.remove('streetzim-hidden');
      map.getCanvas().style.cursor = '';
    },
    resume: function() {
      if (searchBoxEl) searchBoxEl.classList.add('streetzim-hidden');
      map.getCanvas().style.cursor = 'crosshair';
      if (foldWhenShown) foldIfTall();     // a route came in while it was under
    }
  });

  clearBtn.addEventListener('click', function() {
    clearRoute();
    setRoutingStatus('');
  });

  function clearRoute() {
    // Invalidate any route still computing: its result must neither be
    // drawn after the user cleared, nor satisfy enterDriveMode's
    // lastRoute poll with the OLD endpoints.
    routeSeq++;
    // Snaps still in flight must not bring the cleared route back, nor a
    // planned navigation start fire on a later route.
    originSnapSeq++;
    destSnapSeq++;
    navPlanSeq++;
    // Nor a location lookup still running (gpsBtn, directionsTo).
    originChoice++;
    endProblem = null;
    originSnapping = destSnapping = false;
    routeComputing = routeInterrupted = false;
    originInput._szTyped = destInput._szTyped = false;
    window.__streetzim_originBeingEdited = false;
    if (typeof cancelInFlightRoute === 'function') cancelInFlightRoute();
    stopRouteProgressIndicator();
    originNode = -1;
    destNode = -1;
    originPick = null;
    destPick = null;
    originMoved = false;
    destMoved = false;
    originSnap = null;
    destSnap = null;
    originCoordE7 = null;
    destCoordE7 = null;
    originInput.value = '';
    originInput._szHere = false;
    destInput.value = '';
    setRoutingStatus('');   // and its data-state: a cleared panel is not "failed"
    dismissOriginSuggestions();
    dismissDestSuggestions();
    clearBtn.style.display = 'none';
    resetGoButtons();
    if (driveMode.active) driveMode.exit();
    dropRoute();
    if (originMarker) { originMarker.remove(); originMarker = null; }
    if (destMarker) { destMarker.remove(); destMarker = null; }
    routeSettled('superseded');
  }

