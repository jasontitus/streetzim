  // --- Driving mode ---
  // Project GPS onto the route polyline, show next-turn distance + ETA,
  // keep camera pitched/zoomed and oriented to the direction of travel.

  // Metres between two map positions, measured as the build measures the
  // roads: between the real places, which on a polar map (122) are others.
  function haversineMeters(lat1, lon1, lat2, lon2) {
    var p = szToTrue(lon1, lat1), q = szToTrue(lon2, lat2);
    lon1 = p[0]; lat1 = p[1]; lon2 = q[0]; lat2 = q[1];
    var R = 6371000;
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLon = (lon2 - lon1) * toRad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function bearingDeg(lat1, lon1, lat2, lon2) {
    var toRad = Math.PI / 180, toDeg = 180 / Math.PI;
    var y = Math.sin((lon2 - lon1) * toRad) * Math.cos(lat2 * toRad);
    var x = Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
            Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lon2 - lon1) * toRad);
    return (Math.atan2(y, x) * toDeg + 360) % 360;
  }

  // Which way a link road goes, from the road classes around it
  // (class_access ordinals, docs/formats.md: motorway 1, trunk 3, primary
  // 5, secondary 7, tertiary 9, residential 11, …, track 15; lower is
  // bigger). Only a link with a motorway or trunk on one side is an exit
  // or an on-ramp: 'on' when it joins the bigger road (onto a motorway,
  // from a trunk road too), 'exit' when it leaves one for a road of the
  // same size or smaller (an interchange, a slip road off a trunk road);
  // with no class after it (the route ends on the link) one that leaves a
  // motorway is an exit. '' for a slip road in town (primary_link between
  // primaries, a tertiary_link): the HUD gives it the ordinary turn cue,
  // which is what a driver expects there. fromCls: the road before the
  // link, toCls: the first road after it that is not a link.
  function szLinkKind(fromCls, toCls) {
    var a = fromCls & 0x1F, b = toCls & 0x1F;
    var big = function(c) { return c === 1 || c === 3; };   // motorway, trunk
    if (!big(a) && !big(b)) return '';
    if (!a) return 'on';
    if (!b) return 'exit';
    return b < a ? 'on' : 'exit';
  }

  // The HUD line for the link road entered at nextTurn ("take exit toward
  // A8", "take ramp onto E75"), or '' when it is no exit or on-ramp
  // (szLinkKind): the caller then shows the ordinary turn cue. turns: the
  // route's turns (augmentRouteForDriving); name: the road's name, or ''.
  function szLinkCue(nextTurn, turns, name) {
    var afterCls = 0;
    for (var t = 0; t < turns.length; t++) {
      var tt = turns[t];
      if (tt.distM <= nextTurn.distM) continue;
      if (!(tt.flags & 2)) { afterCls = tt.toCls || 0; break; }
    }
    var kind = szLinkKind(nextTurn.fromCls || 0, afterCls);
    if (kind === 'exit') {
      return name ? szT('drive.exit_ramp_onto', 'take exit toward {road}', { road: name })
                  : szT('drive.exit_ramp', 'take exit');
    }
    if (kind === 'on') {
      return name ? szT('drive.on_ramp_onto', 'take ramp onto {road}', { road: name })
                  : szT('drive.on_ramp', 'take ramp');
    }
    return '';
  }

  // Augment a route with data the HUD needs:
  //   cumM[i]  — distance from start to coords[i] (meters)
  //   turns[]  — { distM, coordIdx (never the last coord), nameIdx, flags, fromFlags, toCls, fromCls }
  //              for each road-name-or-flags change. flags = road you're
  //              entering, fromFlags = road you're leaving (bit 0 roundabout,
  //              bit 1 link); toCls / fromCls their road classes (where the
  //              road entered starts, where the one left ends). delta: how
  //              far the way bends at the junction, degrees, right positive.
  //              Of a roundabout's turns: spin, which way round the route
  //              goes (1 clockwise, -1 the other way, 0 not known), and
  //              through, the bend from the road before it to the one after.
  function augmentRouteForDriving(route) {
    var coords = route.coords;
    var cumM = new Float64Array(coords.length);
    cumM[0] = 0;
    for (var i = 1; i < coords.length; i++) {
      cumM[i] = cumM[i - 1] + haversineMeters(
        coords[i - 1][1], coords[i - 1][0],
        coords[i][1],     coords[i][0]
      );
    }
    // The bend at coords[i], -180..180: from the segment that ends there to
    // the one that starts there (points on the same spot passed over), 0
    // without either.
    function bendAt(i) {
      var a = i, b = i;
      while (a > 0 && cumM[i] - cumM[a] < 0.05) a--;
      while (b < coords.length - 1 && cumM[b] - cumM[i] < 0.05) b++;
      if (cumM[a] === cumM[i] || cumM[b] === cumM[i]) return 0;
      var into = bearingDeg(coords[a][1], coords[a][0], coords[i][1], coords[i][0]);
      var out = bearingDeg(coords[i][1], coords[i][0], coords[b][1], coords[b][0]);
      return ((out - into + 540) % 360) - 180;
    }
    // Map road boundaries (by metric distance) to coord indices.
    // roads[].distM is the length of each named stretch, a sum of edge
    // lengths rounded to 0.1 m, so it can come out a little under or over
    // cumM: the boundary is the coord nearest to where the road before it
    // began plus its length (from there, so the rounding does not add up).
    var turns = [];
    var running = 0;
    var roads = route.roads || [];
    var last = Math.max(coords.length - 2, 0);
    var ci = 0;
    for (var r = 0; r < roads.length - 1; r++) {
      running += roads[r].distM;
      var from = ci, at = cumM[ci] + roads[r].distM;
      while (ci < coords.length - 1 && cumM[ci] < at) ci++;
      if (ci > from && at - cumM[ci - 1] < cumM[ci] - at) ci--;
      ci = Math.min(ci, last);
      turns.push({
        distM: running,
        coordIdx: ci,
        delta: bendAt(ci),
        nameIdx: roads[r + 1].nameIdx,
        flags: roads[r + 1].flags || 0,
        fromFlags: roads[r].flags || 0,
        toCls: roads[r + 1].cls0 || 0,
        fromCls: roads[r].cls1 || 0
      });
    }
    // Each roundabout, from the turn onto it to the turn off it: the way
    // round it is where the route bends between the two. One passed in a
    // single segment does not say; the route's others do (traffic keeps to
    // one side), if there are any.
    var round = [], all = 0;
    function endRound(from, to, own) {
      var sum = 0;
      for (var i = from + 1; i < to; i++) {
        if (cumM[i] - cumM[i - 1] >= 0.05) sum += bendAt(i);
      }
      if (Math.abs(sum) < 10) sum = 0;
      all += sum;
      own.forEach(function(t) {
        t.spin = sum > 0 ? 1 : sum < 0 ? -1 : 0;
        t.through = (((bendAt(from) + sum + bendAt(to) + 540) % 360) + 360) % 360 - 180;
        round.push(t);
      });
    }
    var began = roads.length && (roads[0].flags & 1) ? 0 : -1, own = [];
    turns.forEach(function(t) {
      if (began < 0 && !(t.flags & 1)) return;
      if (began < 0) began = t.coordIdx;
      own.push(t);
      if (t.flags & 1) return;
      endRound(began, t.coordIdx, own);
      began = -1; own = [];
    });
    if (began >= 0) endRound(began, coords.length - 1, own);
    round.forEach(function(t) { if (!t.spin) t.spin = all > 0 ? 1 : all < 0 ? -1 : 0; });
    return {
      coords: coords,
      distance: route.distance,
      time: route.time,
      roads: roads,
      cumM: cumM,
      turns: turns
    };
  }

  // Project a point onto the route polyline; return { distAlong, segIdx, bearing }.
  function projectOnRoute(route, lat, lon) {
    var coords = route.coords;
    var cumM = route.cumM;
    var best = { d2: Infinity, segIdx: 0, t: 0 };
    // Equirectangular flat-earth projection around the query point is accurate
    // enough at street-scale (hundreds of meters) and orders of magnitude
    // faster than haversine for each candidate segment.
    var toRad = Math.PI / 180;
    var cosLat = Math.cos(lat * toRad);
    // The short way round: a route over the antimeridian steps from 180 to -180.
    function xy(ll, ref) {
      return [(ll[0] - ref - 360 * Math.round((ll[0] - ref) / 360)) * cosLat, (ll[1] - lat)];
    }
    for (var i = 0; i < coords.length - 1; i++) {
      var a = xy(coords[i], lon);
      var b = xy(coords[i + 1], coords[i][0]);
      b[0] += a[0];
      var px = -a[0], py = -a[1];     // vector from a to query (origin)
      var vx = b[0] - a[0], vy = b[1] - a[1];
      var len2 = vx * vx + vy * vy;
      var t = len2 > 0 ? (px * vx + py * vy) / len2 : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      // Closest point on segment, expressed in the local frame where the
      // query point sits at the origin — so its distance to the query is
      // just sqrt(cx^2 + cy^2).
      var cx = a[0] + t * vx, cy = a[1] + t * vy;
      var d2 = cx * cx + cy * cy;
      if (d2 < best.d2) { best.d2 = d2; best.segIdx = i; best.t = t; }
    }
    var si = best.segIdx;
    var distAlong = cumM[si] + best.t * (cumM[si + 1] - cumM[si]);
    var tangent = bearingDeg(
      coords[si][1], coords[si][0],
      coords[si + 1][1], coords[si + 1][0]
    );
    // d2 is in normalized degree units (x scaled by cosLat), so one unit ≈
    // one degree of latitude. ~111.32 km per degree converts to meters.
    var offMeters = Math.sqrt(best.d2) * 111320;
    return { distAlong: distAlong, segIdx: si, t: best.t, bearing: tangent, offMeters: offMeters };
  }

  function formatDistanceLocalized(meters, unit) {
    if (unit === 'imperial') {
      var feet = meters * 3.28084;
      if (feet < 1000) return szLtr(Math.round(feet / 10) * 10 + ' ft');
      var miles = meters / 1609.344;
      if (miles < 10) return szLtr(szFixed(miles, 1) + ' mi');
      return szLtr(Math.round(miles) + ' mi');
    }
    if (meters < 1000) return szLtr(Math.round(meters / 10) * 10 + ' m');
    if (meters < 10000) return szLtr(szFixed(meters / 1000, 1) + ' km');
    return szLtr(Math.round(meters / 1000) + ' km');
  }

  function formatEtaClock(seconds) {
    if (!isFinite(seconds) || seconds < 0) return '—';
    var d = new Date(Date.now() + seconds * 1000);
    var h = d.getHours(), m = d.getMinutes();
    var suffix = '';
    try {
      // The device's clock format in English (as before), the UI
      // language's otherwise ("14:05", not "2:05 PM", in German).
      var fmt = new Intl.DateTimeFormat(SZ_I18N ? SZ_NUM_LANG : undefined, { hour: 'numeric', minute: '2-digit' });
      return fmt.format(d);
    } catch (e) {
      var mm = (m < 10 ? '0' : '') + m;
      return h + ':' + mm + suffix;
    }
  }

  // Pick a turn arrow glyph from the bend at the turn: the bearing just
  // after it less the one just before it (not the bearing where the reader
  // is now: the road may bend on the way there).
  function turnGlyph(deltaDeg) {
    // Normalize to [-180, 180]
    var d = ((deltaDeg + 540) % 360) - 180;
    if (d > 135 || d < -135) return '↺';  // U-turn
    if (d > 30)  return '↷';              // right
    if (d < -30) return '↶';              // left
    if (d > 15)  return '↗';              // slight right
    if (d < -15) return '↖';              // slight left
    return '↑';                           // straight
  }

  // The arrow for an exit or an on-ramp: it leaves at a few degrees, which
  // for an ordinary turn is straight on. Nearly none: no side is shown.
  function rampGlyph(deltaDeg) {
    var g = turnGlyph(deltaDeg);
    if (g !== '↑' || Math.abs(deltaDeg) < 3) return g;
    return deltaDeg > 0 ? '↗' : '↖';
  }

  var driveMode = (function() {
    var hudEl = document.getElementById('drive-hud');
    var distEl = document.getElementById('drive-dist');
    var streetEl = document.getElementById('drive-street');
    var arrowEl = document.getElementById('drive-arrow');
    var exitBtn = document.getElementById('drive-exit');
    var fullscreenBtn = document.getElementById('drive-fullscreen');
    var remainEl = document.getElementById('drive-remaining');
    var etaEl = document.getElementById('drive-eta');
    var statusEl = document.getElementById('drive-status');

    // Elements we hide while driving to reclaim map pixels. Resolved
    // once — some (controls, search-container) are always present; the
    // routing panel is always present too but in a different display
    // state depending on whether the user opened it.
    var controlsEl = document.getElementById('controls');
    var searchEl = document.getElementById('search-container');
    // panel (routing-panel) is already in this function's closure.

    var state = {
      active: false,
      mode: 'drive',
      route: null,
      savedCam: null,
      savedUI: null,       // { panel, controls, search } — prior display values
      watchId: null,
      fallbackTimer: null,
      lastBearing: null,
      offRouteSince: 0,
      offRouteSaid: false, // the "Off route" banner is up: read out once
      reroutes: 0,         // counts the re-routes asked for: the newest one's result counts
      rerouteFrom: null,   // { lat, lon, at } of that one
      lastTick: 0,
      userMarker: null,    // maplibregl.Marker rendering the blue "you are here" dot
      gotFirstFix: false,
      lastLat: null,       // most recent GPS fix — fed to re-route button
      lastLon: null,
      reroutePending: false,
      // True once the driver pinches / tilts / scrolls the map. Locks
      // the follow-camera's zoom + pitch to whatever the driver chose,
      // so we don't snap back on every position tick. Reset via the
      // HUD "recenter" button or on drive-mode exit.
      userPerspective: false,
      wakeLock: null       // Screen Wake Lock sentinel while navigating
    };

    // Screen Wake Lock: a phone that locks mid-navigation stops the GPS
    // watch and the turn prompts (docs/mobile-browser-review.md §B5). The
    // OS releases the lock whenever the page is hidden, so it is asked
    // for again on return. Browsers without the API just do nothing.
    function acquireWakeLock() {
      if (!navigator.wakeLock || !navigator.wakeLock.request) return;
      if (state.wakeLock || document.visibilityState !== 'visible') return;
      navigator.wakeLock.request('screen').then(function(lock) {
        // Exited while the request was pending, or a second request
        // resolved after the first (enter → exit → enter): drop this one.
        if (!state.active || state.wakeLock) {
          try { lock.release().catch(function() {}); } catch (e) {}
          return;
        }
        state.wakeLock = lock;
        lock.addEventListener('release', function() {
          if (state.wakeLock === lock) state.wakeLock = null;
        });
      }).catch(function(err) { dbg('wake lock refused', describeError(err)); });
    }
    function releaseWakeLock() {
      var lock = state.wakeLock;
      state.wakeLock = null;
      if (lock) { try { lock.release().catch(function() {}); } catch (e) {} }
    }
    document.addEventListener('visibilitychange', function() {
      if (state.active && document.visibilityState === 'visible') acquireWakeLock();
    });

    // Fullscreen behavior depends on context:
    //   • Desktop / Android Chrome: real Fullscreen API hides browser
    //     chrome AND our HUD.
    //   • iOS Safari (non-standalone): pseudo-fullscreen scrolls the URL
    //     bar away AND hides our HUD.
    //   • Standalone PWA: there's no browser chrome to chase — tapping
    //     the button just hides our HUD so the driver gets more map.
    //     A floating restore button brings it back.
    var htmlEl = document.documentElement;
    var GLYPH_ENTER = '⛶';  // ⛶ corners-box
    var GLYPH_EXIT = '✕';   // ✕

    function realFullscreenActive() {
      return !!(document.fullscreenElement || document.webkitFullscreenElement);
    }
    function pseudoFullscreenActive() {
      return htmlEl.classList.contains('drive-fullscreen-pseudo');
    }
    function fullscreenActive() {
      return realFullscreenActive() || pseudoFullscreenActive();
    }

    function enterRealFullscreen() {
      var el = htmlEl;
      var fn = el.requestFullscreen || el.webkitRequestFullscreen;
      if (!fn) return false;
      try {
        var p = fn.call(el);
        // Some browsers (notably iOS Safari) expose requestFullscreen
        // but reject the promise. Fall back to pseudo mode then — and
        // re-sync the glyph, since fullscreenchange won't fire on the
        // rejected path.
        if (p && typeof p.then === 'function') {
          p.catch(function() {
            enterPseudoFullscreen();
            syncFullscreenGlyph();
          });
        }
        return true;
      } catch (e) { return false; }
    }
    function enterPseudoFullscreen() {
      htmlEl.classList.add('drive-fullscreen-pseudo');
      // iOS Safari only collapses its URL bar once the document is
      // actually scrollable AND we scroll. The CSS above makes the body
      // 1px taller; we wait two animation frames for that to commit,
      // then nudge the scroll position and re-size the map to fill the
      // now-larger visible area.
      requestAnimationFrame(function() {
        requestAnimationFrame(function() {
          window.scrollTo(0, 1);
          map.resize();
          // Some iOS builds re-expand the URL bar on the first paint —
          // a second nudge ~300 ms later sticks the collapse.
          setTimeout(function() { window.scrollTo(0, 1); map.resize(); }, 300);
        });
      });
    }
    function exitRealFullscreen() {
      var fn = document.exitFullscreen || document.webkitExitFullscreen;
      if (fn) { try { fn.call(document); } catch (e) {} }
    }
    function exitPseudoFullscreen() {
      htmlEl.classList.remove('drive-fullscreen-pseudo');
      window.scrollTo(0, 0);
      map.resize();
    }

    function syncFullscreenGlyph() {
      var on = fullscreenActive();
      htmlEl.classList.toggle('drive-fullscreen-active', on);
      fullscreenBtn.textContent = on ? GLYPH_EXIT : GLYPH_ENTER;
      fullscreenBtn.title = on ? szT('drive.fullscreen_exit', 'Exit fullscreen') : szT('drive.fullscreen_enter', 'Enter fullscreen');
    }
    // Keep the glyph in sync when the user exits via the ESC key / system
    // gesture rather than our button.
    document.addEventListener('fullscreenchange', syncFullscreenGlyph);
    document.addEventListener('webkitfullscreenchange', syncFullscreenGlyph);
    syncFullscreenGlyph();  // initial paint

    // iOS can't do anything useful with this button:
    //   • iOS Safari has tied URL-bar collapse to touch-scroll gestures
    //     since iOS 13 — window.scrollTo(0,1) is a no-op, and
    //     documentElement.requestFullscreen() either rejects or silently
    //     fails depending on the iOS version.
    //   • iOS PWA / WKWebView (Kiwix iOS) has no browser chrome AND no
    //     working Fullscreen API.
    // Kiwix Desktop (Qt WebEngine), Android, and desktop browsers all do
    // support the real Fullscreen API — show the button there.
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    if (isIOS) {
      fullscreenBtn.style.display = 'none';
    }

    fullscreenBtn.addEventListener('click', function(e) {
      e.stopPropagation();
      if (fullscreenActive()) {
        if (realFullscreenActive()) exitRealFullscreen();
        if (pseudoFullscreenActive()) exitPseudoFullscreen();
      } else {
        if (!enterRealFullscreen()) enterPseudoFullscreen();
      }
      syncFullscreenGlyph();
    });

    exitBtn.addEventListener('click', leaveDriveMode);

    // Recenter button — only shows after the driver has touched the
    // camera manually; tapping it snaps back to the mode preset and
    // resumes auto-follow of zoom + pitch.
    var recenterBtn = document.getElementById('drive-recenter');
    recenterBtn.addEventListener('click', function() {
      state.userPerspective = false;
      recenterBtn.style.display = 'none';
      if (state.lastLat != null && state.lastLon != null) {
        var p = MODE_PRESETS[state.mode] || MODE_PRESETS.drive;
        map.easeTo({
          center: [state.lastLon, state.lastLat],
          zoom: p.zoom, pitch: p.pitch,
          duration: 500, easing: function(t) { return t; }
        });
      }
    });

    // Detect driver-initiated camera changes. MapLibre fires zoom/pitch
    // with `originalEvent` set when the change came from a user gesture
    // (touch, wheel). Programmatic easeTo does not set it, so this
    // cleanly separates "driver pinched" from "follow-cam updated".
    function onUserCameraGesture(e) {
      if (!state.active || !e || !e.originalEvent) return;
      if (state.userPerspective) return;
      state.userPerspective = true;
      recenterBtn.style.display = '';
    }
    map.on('zoom', onUserCameraGesture);
    map.on('pitch', onUserCameraGesture);

    var statusTextEl = document.getElementById('drive-status-text');
    var rerouteBtn = document.getElementById('drive-reroute-btn');

    // Read out as it changes, but not the distance off the route counting up
    // with every fix (opts.quiet).
    function setStatus(msg, opts) {
      opts = opts || {};
      if (statusTextEl) statusTextEl.setAttribute('aria-live', opts.quiet ? 'off' : 'polite');
      if (!msg) {
        statusEl.classList.remove('visible');
        if (statusTextEl) statusTextEl.textContent = '';
        if (rerouteBtn) rerouteBtn.style.display = 'none';
        return;
      }
      if (statusTextEl) statusTextEl.textContent = msg;
      if (rerouteBtn) {
        rerouteBtn.style.display = opts.showReroute ? 'inline-block' : 'none';
        rerouteBtn.disabled = !canReroute();
        rerouteBtn.textContent = rerouteBtn.disabled ? szT('drive.rerouting', 'Re-routing…') : szT('drive.reroute', 'Re-route');
      }
      statusEl.classList.add('visible');
    }

    // Not twice from the same place at once; but a route from here can take a
    // minute on the main thread, and the driver is elsewhere by then.
    var REROUTE_AGAIN_MS = 8000, REROUTE_AGAIN_M = 150;
    function canReroute() {
      var from = state.reroutePending && state.rerouteFrom;
      return !from || Date.now() - from.at >= REROUTE_AGAIN_MS
        || haversine(from.lat, from.lon, state.lastLat, state.lastLon) >= REROUTE_AGAIN_M;
    }
    function sayRerouting() {
      setStatus(szT('drive.rerouting_from_here', 'Re-routing from current location…'), { showReroute: true });
    }

    rerouteBtn.addEventListener('click', function() {
      if (!canReroute()) return;
      if (state.lastLat == null || state.lastLon == null) {
        setStatus(szT('drive.waiting_gps', 'Waiting for GPS fix…'));
        return;
      }
      if (destNode === -1) {
        setStatus(szT('drive.no_destination', 'No destination set'));
        return;
      }
      var mine = ++state.reroutes;
      state.reroutePending = true;
      state.rerouteFrom = { lat: state.lastLat, lon: state.lastLon, at: Date.now() };
      stopRoute();           // the one from the place before
      sayRerouting();
      setTimeout(function() {  // the button again, should no fix come
        if (state.reroutePending && mine === state.reroutes) sayRerouting();
      }, REROUTE_AGAIN_MS);
      // Pending until the route from here is known: the snap and the search
      // take seconds. The banner used to be cleared, and the button freed, at
      // once, and a failure was said only in the hidden panel.
      whenRouteSettled(function(outcome, text) {
        if (!state.reroutePending || mine !== state.reroutes) return;  // navigation ended, or asked again
        state.reroutePending = false;
        state.offRouteSince = 0;
        // The old line is still there to follow, and the button to try again.
        if (outcome === 'failed' || outcome === 'no-route') setStatus(text, { showReroute: true });
        else setStatus('');
      });
      // setOriginFromLatLon triggers computeAndDrawRoute, which updates
      // lastRoute + calls driveMode.setRoute on success. One tick of
      // yield so the "Re-routing…" status paints before the search runs.
      setTimeout(function() {
        if (!state.reroutePending || mine !== state.reroutes) return;
        // The start field is not being edited: the panel is hidden.
        window.__streetzim_originBeingEdited = false;
        setOriginFromLatLon(state.lastLat, state.lastLon, SZ_HERE);
      }, 0);
    });

    function onPosition(pos) {
      if (!state.active || !state.route) return;
      var lat = pos.coords.latitude, lon = pos.coords.longitude;
      state.lastLat = lat;
      state.lastLon = lon;
      // Mirror the fix into the session-wide cache so the search-pin
      // popup and any post-drive routing keeps one-tap directions.
      window.__streetzimLastLoc = { lat: lat, lon: lon, ts: Date.now() };
      // Place / update the "you are here" dot before doing any route
      // projection — the user wants to see themselves immediately, even
      // if the projection math below throws or the route is weird.
      if (state.userMarker) {
        state.userMarker.setLngLat([lon, lat]);
        if (!state.gotFirstFix) {
          state.userMarker.addTo(map);
          state.gotFirstFix = true;
        }
      }
      var proj = projectOnRoute(state.route, lat, lon);
      var totalDist = state.route.distance;
      var remaining = Math.max(0, totalDist - proj.distAlong);
      // Remaining time at the route's own pace when it was planned for
      // this mode; a car route walked or cycled (older ZIMs) uses the
      // mode's flat pace instead.
      var preset = MODE_PRESETS[state.mode] || MODE_PRESETS.drive;
      var avgSpeed;
      var plannedForMode = (state.route.travel || 'drive') === state.mode;
      if (preset.speed != null && !plannedForMode) {
        avgSpeed = preset.speed;
      } else {
        avgSpeed = state.route.time > 0 ? state.route.distance / state.route.time : 0;
      }
      var remainingTime = avgSpeed > 0 ? remaining / avgSpeed : 0;

      // Find next turn ahead of us
      var nextTurn = null;
      for (var i = 0; i < state.route.turns.length; i++) {
        if (state.route.turns[i].distM > proj.distAlong + 2) {
          nextTurn = state.route.turns[i];
          break;
        }
      }

      var unit = map._streetzimUnit || 'imperial';
      if (nextTurn) {
        var d = nextTurn.distM - proj.distAlong;
        distEl.textContent = formatDistanceLocalized(d, unit);
        // Prefer the name of the immediate next road; if it's unnamed,
        // scan forward through later turns until we find a named one.
        // Better to say "onto Bryant St" (even if we pass an unnamed sliver
        // first) than just "next road".
        var name = '';
        if (graph && graph.getName) {
          // Cut at a ";" for display (runtime szFirstName).
          name = szFirstName(graph.getName(nextTurn.nameIdx) || '');
          if (!name) {
            for (var t = 0; t < state.route.turns.length; t++) {
              var tt = state.route.turns[t];
              if (tt.distM <= proj.distAlong + 2) continue;
              var nm = szFirstName(graph.getName(tt.nameIdx));
              if (nm) { name = nm; break; }
            }
          }
        }
        // Maneuver cue from SZRG-v4 class_access flags (v2/v3 ZIMs set
        // flags=0, falling through to the geometric arrow below).
        var nextFlags = nextTurn.flags || 0;
        var prevFlags = nextTurn.fromFlags || 0;
        var enteringRound = (nextFlags & 1) && !(prevFlags & 1);
        var exitingRound  = !(nextFlags & 1) && (prevFlags & 1);
        var enteringLink  = (nextFlags & 2) && !(prevFlags & 2);
        var linkCue = '';
        if (enteringRound) {
          // Hunt forward for the first named non-roundabout road — that's
          // the actual destination the driver cares about.
          var exitName = '';
          for (var t = 0; t < state.route.turns.length; t++) {
            var tt = state.route.turns[t];
            if (tt.distM <= nextTurn.distM) continue;
            if (tt.flags & 1) continue;
            var nm = szFirstName(graph.getName(tt.nameIdx));
            if (nm) { exitName = nm; break; }
          }
          streetEl.textContent = exitName
            ? szT('drive.roundabout_onto', 'take roundabout onto {road}', { road: exitName })
            : szT('drive.roundabout', 'take roundabout');
          arrowEl.textContent = nextTurn.spin ? (nextTurn.spin > 0 ? '↻' : '↺') : turnGlyph(nextTurn.through);
        } else if (exitingRound) {
          streetEl.textContent = name ? szT('drive.exit_onto', 'exit onto {road}', { road: name })
                                      : szT('drive.exit_roundabout', 'exit roundabout');
          // Off to the outside: the left where traffic goes round clockwise.
          arrowEl.textContent = nextTurn.spin ? (nextTurn.spin > 0 ? '↰' : '↱') : turnGlyph(nextTurn.delta);
        } else if (enteringLink && (linkCue = szLinkCue(nextTurn, state.route.turns, name))) {
          // An exit or an on-ramp (a motorway or trunk on one side of the
          // link); a slip road in town takes the ordinary cue below.
          streetEl.textContent = linkCue;
          arrowEl.textContent = rampGlyph(nextTurn.delta);
        } else {
          streetEl.textContent = name ? szT('drive.onto', 'onto {road}', { road: name })
                                      : szT('drive.next_turn', 'next turn');
          arrowEl.textContent = turnGlyph(nextTurn.delta);
        }
      } else {
        // No more turns — you're on the final leg
        distEl.textContent = formatDistanceLocalized(remaining, unit);
        streetEl.textContent = remaining < 30 ? szT('drive.arriving', 'Arriving at destination')
                                              : szT('drive.continue', 'Continue to destination');
        arrowEl.textContent = remaining < 30 ? '◎' : '↑';
      }

      remainEl.textContent = formatDistanceLocalized(remaining, unit) +
                             ' · ' + formatTime(remainingTime);
      etaEl.textContent = formatEtaClock(remainingTime);

      // Off-route detection — more than offM metres off for offMs
      // (60 m / 6 s driving; see MODE_PRESETS).
      if (state.reroutePending) {
        // "Re-routing…" until the new route is known (rerouteBtn).
        if (rerouteBtn.disabled && canReroute()) sayRerouting();
      } else if (proj.offMeters > preset.offM) {
        if (!state.offRouteSince) state.offRouteSince = Date.now();
        if (Date.now() - state.offRouteSince > preset.offMs) {
          // One value with its unit, in the reader's units, so "120 m" stays
          // in that order in a right-to-left table (formatDistanceLocalized
          // returns an szLtr run).
          setStatus(szT('drive.off_route', 'Off route ({dist})', { dist: formatDistanceLocalized(proj.offMeters, unit) }),
                    { showReroute: true, quiet: state.offRouteSaid });
          state.offRouteSaid = true;
        }
      } else {
        state.offRouteSaid = false;
        state.offRouteSince = 0;
        setStatus('');
      }

      // Camera: follow user, orient to heading (prefer GPS heading when moving,
      // fall back to route tangent).
      var speed = pos.coords.speed;  // m/s, may be null
      var heading = pos.coords.heading;  // degrees, may be null or NaN
      var bearing;
      if (typeof heading === 'number' && !isNaN(heading) && speed != null && speed > 1) {
        bearing = heading;
      } else {
        bearing = proj.bearing;
      }
      // Smooth minor jitter
      if (state.lastBearing != null) {
        var delta = ((bearing - state.lastBearing + 540) % 360) - 180;
        if (Math.abs(delta) < 2) bearing = state.lastBearing;
      }
      state.lastBearing = bearing;

      var p = MODE_PRESETS[state.mode] || MODE_PRESETS.drive;
      // Follow the user — always update center + bearing. Leave zoom &
      // pitch alone once the driver has manually pinched or tilted, so
      // their chosen perspective sticks until they tap "recenter" (◎)
      // in the HUD. Auto-overriding every GPS fix made pinch-to-zoom
      // effectively useless while driving.
      var ease = {
        center: [lon, lat],
        bearing: bearing,
        duration: 600,
        easing: function(t) { return t; }
      };
      if (!state.userPerspective) {
        ease.zoom = p.zoom;
        ease.pitch = p.pitch;
      }
      map.easeTo(ease);
    }

    function onPositionError(err) {
      setStatus(szT('drive.location_unavailable', 'Location unavailable: {error}',
                    { error: err && err.message ? err.message : szT('drive.error', 'error') }));
    }

    var api = {
      get active() { return state.active; },
      setRoute: function(r) { state.route = r; state.lastBearing = null; },
      // Returns whether navigation is on. The routing panel says why not: the
      // HUD, with its own status line, is not shown then.
      enter: function(mode) {
        if (state.active) return true;
        if (!lastRoute) return false;
        if (!navigator.geolocation) {
          setRoutingStatus(szT('drive.no_geolocation', 'Geolocation not supported in this browser'), 'failed');
          return false;
        }
        state.mode = MODE_PRESETS[mode] ? mode : 'drive';
        state.active = true;
        state.route = lastRoute;
        acquireWakeLock();
        state.savedCam = {
          center: map.getCenter(),
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch()
        };
        // Hide the routing panel + top-right control cluster + search
        // box so the driver sees as much map as possible. Save prior
        // inline-display so exit() restores whatever was there.
        state.savedUI = {
          panel:    panel.style.display,
          controls: controlsEl ? controlsEl.style.display : '',
          search:   searchEl ? searchEl.style.display : ''
        };
        panel.style.display = 'none';
        if (controlsEl) controlsEl.style.display = 'none';
        if (searchEl)   searchEl.style.display = 'none';
        // Fresh session starts with auto-follow on and recenter hidden.
        state.userPerspective = false;
        recenterBtn.style.display = 'none';

        hudEl.classList.add('visible');
        hudEl.setAttribute('aria-hidden', 'false');
        distEl.textContent = '—';
        streetEl.textContent = szT('drive.getting_location', 'Getting location…');
        arrowEl.textContent = '↑';
        remainEl.textContent = '—';
        etaEl.textContent = '—';
        setStatus('');

        // Create the user-location dot. Added to the map only after the
        // first GPS fix arrives (in onPosition) — adding a marker with
        // no lngLat would plant it at [0,0].
        state.gotFirstFix = false;
        var dotEl = document.createElement('div');
        dotEl.className = 'drive-user-dot';
        state.userMarker = new maplibregl.Marker({ element: dotEl });
        // Immediate camera shift so the user sees the perspective change
        // before the first fix arrives.
        var p = MODE_PRESETS[state.mode];
        map.easeTo({ pitch: p.pitch, zoom: p.zoom, duration: 600 });
        try {
          state.watchId = navigator.geolocation.watchPosition(
            onPosition,
            onPositionError,
            { enableHighAccuracy: true, timeout: 15000, maximumAge: 2000 }
          );
        } catch (e) {
          // Full teardown via exit(): restores the hidden panel /
          // controls / search box and the saved camera. Before this
          // only the HUD was hidden, leaving the page with no UI and
          // no way back short of a reload.
          api.exit();
          setRoutingStatus(szT('drive.tracking_failed', 'Could not start location tracking'), 'failed');
        }
        return state.active;
      },
      exit: function() {
        if (!state.active) return;
        state.active = false;
        state.reroutePending = false;
        releaseWakeLock();
        if (state.watchId != null) {
          try { navigator.geolocation.clearWatch(state.watchId); } catch (e) {}
          state.watchId = null;
        }
        if (state.userMarker) {
          try { state.userMarker.remove(); } catch (e) {}
          state.userMarker = null;
          state.gotFirstFix = false;
        }
        hudEl.classList.remove('visible');
        hudEl.setAttribute('aria-hidden', 'true');
        if (realFullscreenActive()) exitRealFullscreen();
        if (pseudoFullscreenActive()) exitPseudoFullscreen();
        syncFullscreenGlyph();
        if (state.savedUI) {
          panel.style.display    = state.savedUI.panel;
          if (controlsEl) controlsEl.style.display = state.savedUI.controls;
          if (searchEl)   searchEl.style.display   = state.savedUI.search;
          state.savedUI = null;
        }
        if (state.savedCam) {
          map.easeTo({
            center: state.savedCam.center,
            zoom: state.savedCam.zoom,
            bearing: state.savedCam.bearing,
            pitch: state.savedCam.pitch,
            duration: 800
          });
          state.savedCam = null;
        }
        state.route = null;
        state.lastBearing = null;
        state.offRouteSince = 0;
        state.offRouteSaid = false;
        state.userPerspective = false;
        recenterBtn.style.display = 'none';
      }
    };
    return api;
  })();

  // Start navigation on the drawn route, with the go row showing it: the
  // mode's own button is "Exit", the others go. Returns whether it started.
  function startDriveMode(mode) {
    leaveField('origin');    // a phone may leave the cursor there
    leaveField('dest');
    try {
      if (!driveMode.enter(mode)) return false;
    } catch (e) {
      // Not half in it, with the panel hidden and no way back.
      try { driveMode.exit(); } catch (e2) {}
      resetGoButtons();
      throw e;
    }
    Object.keys(modeBtns).forEach(function(m) {
      if (m === mode) {
        modeBtns[m].classList.add('active-mode');
        modeBtns[m].textContent = szT('drive.exit_button', 'Exit');
      } else {
        modeBtns[m].classList.add('hidden-mode');
      }
    });
    return true;
  }

  // Back to the panel. A re-route that found none kept the old line, to
  // follow: beside the panel's boxes it is another route than theirs.
  function leaveDriveMode() {
    driveMode.exit();
    resetGoButtons();
    if (!routeIsCurrent()) dropRoute();
  }

  Object.keys(modeBtns).forEach(function(mode) {
    modeBtns[mode].addEventListener('click', function() {
      if (driveMode.active) {
        leaveDriveMode();
        return;
      }
      if (!lastRoute) return;
      if (!routeIsCurrent()) {
        // The line on the map is for other ends than the boxes': plan theirs,
        // unless that is under way.
        if (!routeComputing && !originSnapping && !destSnapping && originNode !== -1 && destNode !== -1) {
          computeAndDrawRoute();
        }
        return;
      }
      startDriveMode(mode);
    });
  });

