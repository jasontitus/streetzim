  // Queue a pick when the graph isn't loaded yet. Previously these setters
  // silently `return`ed on `!graph`, which is why tapping the routing-panel
  // GPS button or picking a typeahead result before graph load finished
  // left the UI stuck at "Getting location…" with no visible progress.
  // Loads the graph if needed, then re-fires the pick with the original
  // label. Pass a 'which' of 'origin' or 'dest' so the retry dispatches
  // to the correct setter.
  function queueGraphPick(which, lat, lon, label, seq) {
    if (graph) return false;
    // Show the picked label in the input IMMEDIATELY so the user can
    // see what they chose — graph load can take 3-5 s, and an empty
    // input plus "loading routing data…" status reads as "the click
    // did nothing." The retry below will then snap to the nearest
    // node and overwrite the marker once the graph is up.
    showEnd(which);
    setRoutingStatus(szT('routing.loading_data', 'Loading routing data…'), 'loading');
    loadGraph();
    var tries = 0;
    var retry = setInterval(function() {
      tries++;
      if (seq !== (which === 'origin' ? originSnapSeq : destSnapSeq)) {
        clearInterval(retry);
      } else if (graph) {
        clearInterval(retry);
        // The same pick again, not a newer one.
        if (which === 'dest') snapDest(lat, lon, label);
        else snapOrigin(lat, lon, label);
      } else if (!loadGraphInflight || tries > 6000) {
        // The load settled without producing a graph (fetch/parse
        // failed) — or a 10-minute hard cap. Used to give up after a
        // fixed 30 s, which was shorter than a cold country-scale
        // index load over Kiwix on iOS, so the pick was dropped even
        // though the graph arrived a few seconds later.
        clearInterval(retry);
        unsetEnd(which);
        endWithoutRoute('failed', szT('routing.load_failed', 'Could not load routing data'));
      }
    }, 100);
    return true;
  }

  // Set origin from any source (map click, typeahead, GPS). `label` is what
  // to show in the input; if omitted, a lat/lon coord label is used.
  var originSnapSeq = 0;
  var destSnapSeq = 0;
  // The points as picked (before snapping), with their labels as given: a
  // travel-mode change snaps them again for the new mode, which may use
  // different vertices.
  var originPick = null;
  var destPick = null;
  // The router moved this end off the point picked (a road cut off from
  // the rest): the marker sits on the new road until the end is picked again.
  // originSnap / destSnap keep the pick and its own snap ({node, coordE7, pick})
  // as long as the end is set: when the other end changes, a moved end goes
  // back to it and the new route decides afresh whether to move it.
  var originMoved = false;
  var destMoved = false;
  var originSnap = null;
  var destSnap = null;
  // An end picked and still being snapped (or waiting for the graph, to be):
  // its node is the one before it, or -1 when it is snapped again for another
  // travel mode.
  var originSnapping = false;
  var destSnapping = false;
  // Counts the choices of a start: a pick, a map tap, typing in its field, a
  // request for the device's position, Clear. Not a snap of the same point
  // again (setTravelMode, queueGraphPick). A location lookup takes seconds;
  // its fix is used only when nothing newer was chosen (originFromDevice).
  var originChoice = 0;
  var originLookup = 0;      // the choice a running lookup is for
  var heldFix = null;        // { lat, lon, choice }: see holdFix
  // Why there is no route for the ends as picked: { state, text, end }, the
  // status line and the end at fault (none for a route not found, or data not
  // loaded). Said again, in place of "Enter ...", when the other end lands or
  // a field is left, until that end (with none at fault, either) is chosen
  // again.
  var endProblem = null;
  function clearProblem(which) {
    if (endProblem && (!endProblem.end || endProblem.end === which)) endProblem = null;
  }
  function unmoveDest() {
    if (!destMoved || !destSnap) return;
    destNode = destSnap.node;
    destCoordE7 = destSnap.coordE7;
    destMoved = false;
  }
  // Markers where the ends now are: an end put back on its own snap
  // (unmove*) moves its marker back once the route is known (not before,
  // so a route that moves it again does not make the marker jump).
  function placeEndMarkers() {
    if (destMarker && destCoordE7) destMarker.setLngLat([destCoordE7[1] / 1e7, destCoordE7[0] / 1e7]);
    if (originMarker && originCoordE7) originMarker.setLngLat([originCoordE7[1] / 1e7, originCoordE7[0] / 1e7]);
  }
  function unmoveOrigin() {
    if (!originMoved || !originSnap) return;
    originNode = originSnap.node;
    originCoordE7 = originSnap.coordE7;
    originMoved = false;
  }

  function snappingText() {
    return travelMode === 'drive' ? szT('routing.snapping_road', 'Finding nearest road...')
                                  : szT('routing.snapping_path', 'Finding nearest path...');
  }

  // The pick an end is set to (or being snapped to), null when it is not set.
  function pickOf(which) {
    return which === 'origin' ? (originSnapping ? originPick : originSnap && originSnap.pick)
                              : (destSnapping ? destPick : destSnap && destSnap.pick);
  }
  // The end's field says what the end is again: the picked place, not what
  // was typed since and not picked.
  function showEnd(which) {
    var pick = pickOf(which), input = which === 'origin' ? originInput : destInput;
    if (!pick) return;
    var here = szIsHere(pick.label);
    input.value = here ? szHereLabel() : (pick.label || coordLabel(pick.lat, pick.lon));
    input._szHere = here;
    input._szTyped = false;
    if (which === 'origin' && document.activeElement !== input) window.__streetzim_originBeingEdited = false;
  }
  // A field is left (or the panel, for navigation): it says what its end is,
  // so that the boxes, the route and its Start agree. Only without an end set
  // does what was typed stay there.
  function leaveField(which) {
    var input = which === 'origin' ? originInput : destInput, pick = pickOf(which);
    if (!input.value.trim()) input._szTyped = false;
    if (!pick) return;
    showEnd(which);
    // Its snap for another travel mode was stopped by typing.
    if (which === 'origin') {
      if (originNode === -1 && !originSnapping) snapOrigin(pick.lat, pick.lon, pick.label);
    } else if (destNode === -1 && !destSnapping) snapDest(pick.lat, pick.lon, pick.label);
  }

  // Give up the snap under way for an end (its field is open): it is what it
  // was before that pick, or, when only snapped again, still that pick.
  function stopSnap(which) {
    if (which === 'origin') {
      originSnapSeq++;
      if (!originSnapping) return;
      originSnapping = false;
      originPick = pickOf('origin');
    } else {
      destSnapSeq++;
      if (!destSnapping) return;
      destSnapping = false;
      destPick = pickOf('dest');
    }
    navPlanSeq++;
    if (originSnapping || destSnapping || routeComputing) return;
    setRoutingStatus('');
    routeSettled('superseded');
  }

  // An end is no longer set, and its field no longer names a place (what is
  // being typed there stays).
  function unsetEnd(which) {
    var input = which === 'origin' ? originInput : destInput;
    if (which === 'origin') {
      originSnapping = false;
      originNode = -1; originCoordE7 = originSnap = originPick = null; originMoved = false;
      if (originMarker) { originMarker.remove(); originMarker = null; }
    } else {
      destSnapping = false;
      destNode = -1; destCoordE7 = destSnap = destPick = null; destMoved = false;
      if (destMarker) { destMarker.remove(); destMarker = null; }
    }
    if (!input._szTyped) { input.value = ''; input._szHere = false; }
  }

  // Stop the route being computed, if any; nothing takes its place yet.
  function stopRoute() {
    routeSeq++;
    routeComputing = routeInterrupted = false;
    if (typeof cancelInFlightRoute === 'function') cancelInFlightRoute();
    stopRouteProgressIndicator();
  }

  // The status line when nothing writes it: what is under way, what the drawn
  // route has to say, why there is none, or the end still missing.
  function askForEnd() {
    if (routeComputing) return;
    if (originSnapping || destSnapping) {
      setRoutingStatus(graph ? snappingText() : szT('routing.loading_data', 'Loading routing data…'), 'loading');
    } else if (routeIsCurrent()) {
      setRoutingStatus(lastRoute.note || '', 'done');
    } else if (endProblem) {
      setRoutingStatus(endProblem.text, endProblem.state);
    } else if (originNode === -1 && destNode === -1) {
      return;
    } else if (originNode === -1 && originLookup && originLookup === originChoice) {
      setRoutingStatus(szT('drive.getting_location', 'Getting location…'), 'loading');
    } else if (originNode === -1) {
      setRoutingStatus(szT('routing.enter_origin', 'Enter start location'), 'prompt');
    } else if (destNode === -1) {
      setRoutingStatus(szT('routing.enter_dest', 'Enter destination'), 'prompt');
    }
  }

  // The device's position came while the start field is open: it waits there,
  // and is the start when the field is left with nothing typed in it.
  function holdFix(lat, lon) { heldFix = { lat: lat, lon: lon, choice: originChoice }; }

  // The end could not be snapped. It is unset, with the route drawn before:
  // its old node and "Start" belong to the point picked before this one.
  // While navigating (Re-route) all of that stays, to follow on.
  function snapFailed(which) {
    var why = szT('routing.no_nearby_road', 'Could not find a nearby road');
    if (driveMode.active) {
      if (which === 'origin') { originSnapping = false; originPick = pickOf('origin'); }
      else { destSnapping = false; destPick = pickOf('dest'); }
    } else {
      stopRoute();
      unsetEnd(which);
    }
    endWithoutRoute('failed', why, which);
  }

  async function setOriginFromLatLon(lat, lon, label) {
    // Race guard: a location lookup (or a host's) can answer after the user
    // has clicked into the origin field and started typing. Taking it then
    // would clobber their input AND auto-fire a route from the current
    // location before they even finished picking their actual origin. GPS
    // auto-fills (the only callers that pass SZ_HERE) wait while the input is
    // open, and are dropped once something is typed there; the ones the user
    // asks for by a button clear the flag.
    if (szIsHere(label) && window.__streetzim_originBeingEdited) {
      if (!originInput._szTyped) holdFix(lat, lon);
      return;
    }
    clearProblem('origin');
    originChoice++;
    originInput._szTyped = false;
    dismissOriginSuggestions();
    return snapOrigin(lat, lon, label);
  }

  async function snapOrigin(lat, lon, label) {
    var here = szIsHere(label);
    var snapSeq = ++originSnapSeq;
    var pick = originPick = { lat: lat, lon: lon, label: label };
    originSnapping = true;
    navPlanSeq++;
    if (queueGraphPick('origin', lat, lon, label, snapSeq)) return;
    setRoutingStatus(snappingText(), 'loading');
    var snapped;
    try {
      snapped = await nearestNode(lat, lon, 'origin');
    } catch (err) {
      console.error('[streetzim] origin snap failed:', err);
      if (snapSeq === originSnapSeq) snapFailed('origin');
      return;
    }
    if (snapSeq !== originSnapSeq) return;
    if (here && window.__streetzim_originBeingEdited) {
      // The field was opened meanwhile: as in setOriginFromLatLon. Not over
      // a newer position, when this is the old one for another travel mode.
      stopSnap('origin');
      if (!heldFix || heldFix.choice !== originChoice) holdFix(lat, lon);
      return;
    }
    originSnapping = false;
    originNode = snapped.node;
    originMoved = false;
    var oLat = snapped.lat;
    var oLon = snapped.lon;
    originCoordE7 = [Math.round(oLat * 1e7), Math.round(oLon * 1e7)];
    if (!here) pick.label = label || coordLabel(oLat, oLon);
    originSnap = { node: originNode, coordE7: originCoordE7, pick: pick };
    if (!originInput._szTyped) showEnd('origin');   // else typed in since this choice
    if (originMarker) originMarker.remove();
    originMarker = new maplibregl.Marker({ element: makeMarkerEl('routing-marker-origin'), anchor: 'center' })
      .setLngLat([oLon, oLat]).addTo(map);
    if (destNode !== -1) {
      unmoveDest();
      computeAndDrawRoute();
    } else {
      askForEnd();
      if (!destSnapping) routeSettled('cancelled');
    }
  }

  async function setDestFromLatLon(lat, lon, label) {
    clearProblem('dest');
    destInput._szTyped = false;
    dismissDestSuggestions();
    return snapDest(lat, lon, label);
  }

  async function snapDest(lat, lon, label) {
    var snapSeq = ++destSnapSeq;
    var pick = destPick = { lat: lat, lon: lon, label: label };
    destSnapping = true;
    navPlanSeq++;
    if (queueGraphPick('dest', lat, lon, label, snapSeq)) return;
    setRoutingStatus(snappingText(), 'loading');
    var snapped;
    try {
      snapped = await nearestNode(lat, lon, 'dest');
    } catch (err) {
      console.error('[streetzim] destination snap failed:', err);
      if (snapSeq === destSnapSeq) snapFailed('dest');
      return;
    }
    if (snapSeq !== destSnapSeq) return;
    destSnapping = false;
    destNode = snapped.node;
    destMoved = false;
    var dLat = snapped.lat;
    var dLon = snapped.lon;
    destCoordE7 = [Math.round(dLat * 1e7), Math.round(dLon * 1e7)];
    pick.label = label || coordLabel(dLat, dLon);
    destSnap = { node: destNode, coordE7: destCoordE7, pick: pick };
    if (!destInput._szTyped) showEnd('dest');
    if (destMarker) destMarker.remove();
    destMarker = new maplibregl.Marker({ element: makeMarkerEl('routing-marker-dest'), anchor: 'center' })
      .setLngLat([dLon, dLat]).addTo(map);
    if (originNode !== -1) {
      unmoveOrigin();
      computeAndDrawRoute();
    } else {
      askForEnd();
      if (!originSnapping) routeSettled('cancelled');
    }
  }

  // Track the latest route-compute call so earlier (slower) calls can't
  // overwrite results from a newer destination change.
  var routeSeq = 0;
  // A route is being computed; and one was stopped by opening a field, to be
  // computed again when the field is left without a new pick.
  var routeComputing = false;
  var routeInterrupted = false;

  // One caller waiting for the route it asked for (Re-route, enterDriveMode,
  // switchDriveMode): told once, 'done', 'no-route', 'failed', 'cancelled'
  // (nothing is being planned any more) or 'superseded', with the status
  // text of the second and third.
  var onRouteSettled = null;
  function whenRouteSettled(fn) {
    routeSettled('superseded');
    onRouteSettled = fn;
  }
  function routeSettled(outcome, text) {
    var fn = onRouteSettled;
    onRouteSettled = null;
    // Its failure is not the route's: the caller here goes on.
    try { if (fn) fn(outcome, text); } catch (e) { console.error('[streetzim]', e); }
  }

  // Whether the drawn route is the one between the ends now set, so that
  // "Start" leads where the boxes say. Not while a newer pick is snapped or
  // routed, nor after a route that was stopped.
  function routeIsCurrent() {
    return !!lastRoute && !routeComputing && !originSnapping && !destSnapping
      && lastRoute.startNode === originNode && lastRoute.endNode === destNode;
  }

  // Take the drawn route, its summary and its "Start" away.
  function dropRoute() {
    lastRoute = null;
    resultEl.style.display = 'none';
    setExpandHint();
    goRow.classList.remove('visible');
    panel.classList.remove('has-route');
    removeRouteLine();
  }

  // The ends set have no route. The one drawn before goes: its Start led to
  // the destination before this one. While navigating (Re-route) it stays:
  // it is all there is to follow.
  // `end`: the one at fault, if it is one.
  function endWithoutRoute(state, text, end) {
    routeComputing = false;
    placeEndMarkers();
    if (!driveMode.active) dropRoute();
    endProblem = { state: state, text: text, end: end };
    setRoutingStatus(text, state);
    clearBtn.style.display = 'block';
    routeSettled(state, text);
  }

  function removeRouteLine() {
    if (!routeDrawn) return;
    if (map.getLayer('route-line')) map.removeLayer('route-line');
    if (map.getLayer('route-outline')) map.removeLayer('route-outline');
    if (map.getSource('route')) map.removeSource('route');
    routeDrawn = false;
  }

  // Switch the travel mode: snap both picked points again for the new
  // mode and route once both are in (whichever snap lands second
  // routes). Navigation in progress ends — its route was for the old mode.
  // `remember` false: a host-driven change (enterDriveMode) that must not
  // replace the user's own saved choice.
  // Fold a panel that would cover most of a phone's screen (and the
  // route under it). Not while a box in the panel is being typed in:
  // folding hides it, the cursor with it, and the typing goes nowhere.
  var foldWhenShown = false;
  function foldIfTall() {
    foldWhenShown = false;
    try {
      var panelH = panel.getBoundingClientRect().height;
      var vh = window.innerHeight || document.documentElement.clientHeight;
      var typing = document.activeElement && panel.contains(document.activeElement)
        && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
      if (vh > 0 && panelH / vh > 0.5 && !typing
          && !panel.classList.contains('minimized')) {
        panel.classList.add('minimized');
        if (minBtn) {
          minBtn.title = szT('routing.unfold_title', 'Unfold (show directions)');
        }
        try { map.resize(); } catch (e) {}
      }
    } catch (e) {}
  }

  function setTravelMode(m, remember) {
    if (routingModes.indexOf(m) < 0 || m === travelMode) return false;
    travelMode = m;
    navPlanSeq++;
    endProblem = null;                  // the other mode may well have a road there
    if (remember !== false) {
      try { localStorage.setItem('streetzim.travelMode', m); } catch (e) {}
    }
    syncTravelButtons();
    if (driveMode.active) driveMode.exit();
    resetGoButtons();
    var o = originPick, d = destPick;
    if (o) originNode = -1;
    if (d) destNode = -1;
    if (o || d) {
      stopRoute();
      dropRoute();
    }
    // By the label each was picked with: its field may hold other typing.
    if (o) snapOrigin(o.lat, o.lon, o.label);
    if (d) snapDest(d.lat, d.lon, d.label);
    return true;
  }
  Object.keys(travelBtns).forEach(function(m) {
    if (!travelBtns[m]) return;
    travelBtns[m].addEventListener('click', function() { setTravelMode(m); });
  });

  // A route that starts or ends this far from the point picked says so: the
  // nearest road can be kilometres away (past a clipped map's border, tens
  // of km), and the marker alone does not say how far it is.
  var ROUTE_END_FAR_M = 2000;
  // How far (m) the route's start and end are from the points picked when
  // it was asked for (`picks`: a newer pick may be snapping while it
  // lands); 0 for an end nearer than ROUTE_END_FAR_M.
  function routeEnds(picks) {
    function off(pick, e7) {
      if (!pick || !e7) return 0;
      var m = haversine(pick.lat, pick.lon, e7[0] / 1e7, e7[1] / 1e7);
      return m >= ROUTE_END_FAR_M ? m : 0;
    }
    return { o: off(picks.origin, originCoordE7), d: off(picks.dest, destCoordE7) };
  }
  // The status line's note about far ends ('' for none), and its short form
  // for the folded panel's header (phones fold the panel over a route).
  function routeEndsNote(ends, short) {
    var o = ends.o, d = ends.d;
    if (o && d) {
      return short ? szT('routing.far_both_short', 'starts {start}, ends {end} away',
                         { start: formatDistance(o), end: formatDistance(d) })
        : szT('routing.far_both', 'The route starts {start} from the start point and ends {end} from the destination',
              { start: formatDistance(o), end: formatDistance(d) });
    }
    if (d) {
      return short ? szT('routing.far_dest_short', 'ends {dist} away', { dist: formatDistance(d) })
        : szT('routing.far_dest', 'The route ends {dist} from the destination', { dist: formatDistance(d) });
    }
    if (o) {
      return short ? szT('routing.far_origin_short', 'starts {dist} away', { dist: formatDistance(o) })
        : szT('routing.far_origin', 'The route starts {dist} from the start point', { dist: formatDistance(o) });
    }
    return '';
  }

  function computeAndDrawRoute() {
    resultEl.style.display = 'none';
    var seq = ++routeSeq;
    routeComputing = true;
    routeInterrupted = false;
    endProblem = null;
    var routeTravel = travelMode;
    // Of the nodes routed between: a newer pick may be snapping.
    var picks = { origin: originSnap && originSnap.pick, dest: destSnap && destSnap.pick };
    // Start the progress indicator immediately. It moves whether or not the
    // A* loop has yielded — closes the "is it stuck?" gap that drove the
    // user to give up on long routes.
    __routeDebugLabel = 'Calculating route';
    __routeDebugPops = 0;
    startRouteProgressIndicator();
    setTimeout(function() {
      // A stale callback (newer route already kicked off via a second
      // setOrigin/setDest in the same tick) must NOT call
      // stopRouteProgressIndicator — that would clear the spinner the
      // newer call just installed. Only the live callback owns the
      // indicator. Same logic everywhere else seq is rechecked below.
      if (seq !== routeSeq) return;
      planRoute().catch(function(err) {
        // No engine could plan it, or it could not be drawn.
        console.error('[streetzim] findRoute failed:', err);
        if (seq !== routeSeq) return;
        stopRouteProgressIndicator();
        endWithoutRoute('failed', szT('routing.failed', 'Routing failed'));
      });
    }, 10);

    async function planRoute() {
      var point = function(p) { return p && { lat: p.lat, lon: p.lon }; };
      var result = await findRoute(originNode, destNode, routeTravel,
                                   { origin: point(picks.origin), dest: point(picks.dest) });
      if (seq !== routeSeq) return;  // newer route owns the spinner now
      stopRouteProgressIndicator();
      if (result && result._cancelled) {
        // Cancelled by the user (field focus) with no newer route yet:
        // leave the map as it was. Used to fall into the "No route
        // found" branch and erase the drawn route. The markers still go
        // where the ends now are (an end put back on its own snap).
        routeComputing = false;
        placeEndMarkers();
        routeSettled('cancelled');
        return;
      }
      if (result) {
        // Sanity check: any coord obviously off the map? Logs first
        // offender — helps diagnose "crazy lines" bugs after the fact.
        var bounds = map.getMaxBounds && map.getMaxBounds();
        var bad = null;
        for (var ci = 0; ci < result.coords.length; ci++) {
          var c = result.coords[ci];
          if (!isFinite(c[0]) || !isFinite(c[1])) { bad = { ci: ci, c: c, reason: 'NaN' }; break; }
        }
        if (bad) console.warn('[streetzim] route coord:', bad);
        console.log('[streetzim] route', {
          coords: result.coords.length,
          km: (result.distance / 1000).toFixed(1),
          first: result.coords[0],
          mid: result.coords[Math.floor(result.coords.length / 2)],
          last: result.coords[result.coords.length - 1],
        });
        // An end the router had to move out of a sealed pocket (a road
        // stub cut off by the map's edge): put its marker where the route
        // really starts / ends.
        if (result.endMoved && typeof result.endMoved.lat === 'number') {
          destNode = result.endMoved.node;
          destMoved = true;
          destCoordE7 = [Math.round(result.endMoved.lat * 1e7), Math.round(result.endMoved.lon * 1e7)];
        }
        if (result.startMoved && typeof result.startMoved.lat === 'number') {
          originNode = result.startMoved.node;
          originMoved = true;
          originCoordE7 = [Math.round(result.startMoved.lat * 1e7), Math.round(result.startMoved.lon * 1e7)];
        }
        placeEndMarkers();
        drawRoute(unwrapLngs(result.coords));
        distEl.textContent = formatDistance(result.distance);
        timeEl.textContent = formatTime(result.time);
        // The folded header carries the summary, so comparing modes on
        // a phone needs no unfold, and a far end's note in short.
        var ends = routeEnds(picks);
        var endsShort = routeEndsNote(ends, true);
        setExpandHint('— ' + formatTime(result.time) + ' · ' + formatDistance(result.distance)
                      + (endsShort ? ' · ' + endsShort : ''));
        renderRoads(result.roads);
        resultEl.style.display = 'block';
        clearBtn.style.display = 'block';
        goRow.classList.add('visible');
        panel.classList.add('has-route');
        resetGoButtons();
        lastRoute = augmentRouteForDriving(result);
        lastRoute.travel = routeTravel;
        lastRoute.startNode = originNode;     // see routeIsCurrent
        lastRoute.endNode = destNode;
        routeComputing = false;
        // Expose for the smoke harness: the user's standing rule is
        // "highway-only for the sketch is fine but it still needs to
        // get me from where I start to where I am going." Smoke
        // checks the first/last coords of the drawn route against
        // the requested origin/destination.
        try { window.__streetzim_lastRoute = lastRoute; } catch (e) {}
        if (driveMode.active) driveMode.setRoute(lastRoute);
        // Say so when an end is far from its pick (the note gives the
        // distance) or the router had to move it (it was on a road cut off
        // from the rest, e.g. by the map's edge).
        lastRoute.note = routeEndsNote(ends, false) || (originMoved && destMoved
          ? szT('routing.both_moved', 'Start and destination moved to the nearest reachable roads')
          : destMoved ? szT('routing.dest_moved', 'Destination moved to the nearest reachable road')
          : originMoved ? szT('routing.origin_moved', 'Start moved to the nearest reachable road') : '');
        setRoutingStatus(lastRoute.note, 'done');
        // In drive mode, the next GPS fix re-centers at the user's
        // location; fitBounds would yank the camera out to the whole
        // route and blow up the follow-cam.
        var fitTo = null;
        if (!driveMode.active) {
          var shown = unwrapLngs(result.coords);
          var bounds = shown.reduce(function(b, c) { return b.extend(c); },
            new maplibregl.LngLatBounds(shown[0], shown[0]));
          fitTo = bounds;
        }
        // Auto-minimize when the routing panel would otherwise cover
        // most of the route — common on phones where the panel can
        // be 80%+ of viewport height. Threshold: panel takes more
        // than half the viewport height. The user can tap the
        // header stripe to expand again.
        // Under another panel it has no height to measure: decided when
        // it shows again (the routing card's resume, 500).
        if (szCardHidden('routing')) foldWhenShown = true;
        else foldIfTall();
        if (fitTo) map.fitBounds(fitTo, { padding: routePadding(), duration: 1000 });   // the panel as folded
        routeSettled('done');
      } else {
        endWithoutRoute('no-route', routeTravel === 'walk' ? szT('routing.no_walking_route', 'No walking route found')
                        : routeTravel === 'bike' ? szT('routing.no_cycling_route', 'No cycling route found')
                        : szT('routing.no_route', 'No route found'));
      }
    }
  }

  // Around a framed route: clear of the panel, across the top (a phone) or at
  // the side, and of the layer buttons.
  function routePadding() {
    var pad = { top: 60, bottom: 60, left: 60, right: 60 };
    try {
      var m = map.getContainer().getBoundingClientRect(), r = panel.getBoundingClientRect();
      if (r.height && r.width > m.width * 0.6) {
        pad.top = Math.min(r.bottom - m.top + 30, m.height * 0.5);
        pad.left = 30;
      } else if (r.height && r.right - m.left < m.width * 0.45) {
        pad.left = r.right - m.left + 25;
      }
      var c = document.getElementById('controls').getBoundingClientRect();
      if (c.height > c.width) pad.right = m.right - c.left + 18;          // a column
      else if (c.height) pad.top = Math.min(c.bottom - m.top + 30, m.height * 0.5);   // a row (a phone on its side)
    } catch (e) {}
    return pad;
  }

  // Typeahead: wire each input to map._queryPlaces and render a dropdown.
  // `target` is 'origin' or 'dest' — determines which handler runs on pick.
  function attachTypeahead(inputEl, resultsEl, target) {
    var timer;
    var seq = 0;
    var activeIdx = -1;
    var lastMatches = [];
    // A lookup for the field's text that outlives a blur (iOS Done while a
    // 20-40 s chunk loads): its answer waits here, shown on refocus with the
    // text it is for (leaveField may have put the end's label over that).
    // An edit, Escape, a pick or Clear drop it.
    var parked = null;  // { q, matches } (matches null while it runs)

    function dismiss() {
      clearTimeout(timer);
      seq++;
      activeIdx = -1;
      lastMatches = [];
      parked = null;
      showList(false);
    }

    // A combobox and its list, as the map's search box is (300). Set here:
    // the markup has only the two inputs and the two lists.
    inputEl.setAttribute('role', 'combobox');
    inputEl.setAttribute('aria-autocomplete', 'list');
    inputEl.setAttribute('aria-controls', resultsEl.id);
    inputEl.setAttribute('aria-expanded', 'false');
    resultsEl.setAttribute('role', 'listbox');
    resultsEl.setAttribute('aria-label', szT('find.results', 'Results'));
    function showList(on) {
      resultsEl.style.display = on ? 'block' : 'none';
      inputEl.setAttribute('aria-expanded', on ? 'true' : 'false');
      inputEl.removeAttribute('aria-activedescendant');
    }

    function fieldQuery() {
      // Without the bidi isolates a right-to-left UI wraps a picked point's
      // coordinates in (coordLabel, szLtr), should the reader edit them.
      return inputEl.value.replace(/[\u200e\u200f\u2066-\u2069]/g, '').trim();
    }

    function focused() {
      return document.activeElement === inputEl;
    }

    function pickMatch(m) {
      dismiss();
      var lat = m.item.a;
      var lon = m.item.o;
      // The name the row shows (in the map's second language, _szShownNames).
      var label = szFirstName(_szShownNames(m.item, SZ_LANG2)[0]);
      if (target === 'origin') setOriginFromLatLon(lat, lon, label);
      else setDestFromLatLon(lat, lon, label);
      inputEl.blur();
    }

    function renderDropdown(matches) {
      while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);
      lastMatches = matches;
      activeIdx = -1;
      if (!matches.length) {
        // Said, not left to a list that never opens. `failed`: part of the
        // index did not arrive, so this is not the map's answer.
        renderNote(matches.failed ? szT('search.unavailable', 'Search unavailable')
                                  : szT('search.no_results', 'No results found'));
        return;
      }
      for (var i = 0; i < matches.length; i++) {
        (function(m) {
          var row = document.createElement('div');
          row.className = 'routing-result-row';
          row.id = resultsEl.id + '-' + i;
          row.setAttribute('role', 'option');
          row.setAttribute('aria-selected', 'false');

          var textCol = document.createElement('div');
          textCol.className = 'routing-result-text';

          var nameSpan = document.createElement('div');
          nameSpan.className = 'routing-result-name';
          nameSpan.textContent = szFirstName(_szShownNames(m.item, SZ_LANG2)[0]);
          textCol.appendChild(nameSpan);

          // Secondary line: location (e.g. "Sacramento, California") + type,
          // so ambiguous names like "Main St" reveal which city's they're in.
          var subParts = [];
          if (m.item.l) subParts.push(m.item.l);
          var typeLabel = m.item.t === 'addr' ? szT('routing.type_address', 'address')
                          : m.item.t === 'street' ? szT('routing.type_street', 'street')
                          : m.item.t ? szPlaceType(m.item.t) : m.item.t;
          if (typeLabel) subParts.push(typeLabel);
          if (subParts.length) {
            var sub = document.createElement('div');
            sub.className = 'routing-result-sub';
            sub.textContent = subParts.join(' · ');
            textCol.appendChild(sub);
          }

          row.appendChild(textCol);
          if (m.dist) {
            var meta = document.createElement('span');
            meta.className = 'routing-result-meta';
            meta.textContent = m.dist;
            row.appendChild(meta);
          }
          // mousedown firing pickMatch on touch was the
          // "scrolling the dropdown selects an item" bug — touch
          // devices dispatch mousedown at touchstart, before the
          // OS knows whether it's a tap or a scroll. Split:
          //   - mousedown: only preventDefault to keep focus on
          //     the input (so the blur handler doesn't hide the
          //     dropdown out from under the click).
          //   - click:     actually pick. Click is suppressed by
          //     the browser when a scroll gesture moves past its
          //     slop threshold, which is exactly what we want.
          row.addEventListener('mousedown', function(e) { e.preventDefault(); });
          (function(match) {
            row.addEventListener('click', function(e) {
              e.preventDefault();
              pickMatch(match);
            });
          })(m);
          resultsEl.appendChild(row);
        })(matches[i]);
      }
      showList(true);
    }

    // Large chunks (e.g. `sh.json` at 15 MB on Japan) take 20-40s to
    // fetch+parse over Kiwix's SW on iOS. Without feedback the input
    // feels hung — show a spinner row so the user knows the fetch is
    // in flight. Tracked with a sequence id so a stale response from
    // an earlier keystroke doesn't overwrite the dropdown.
    function renderLoading() { renderNote(szT('search.searching', 'Searching…')); }
    // A row that says something and cannot be picked.
    function renderNote(text) {
      while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);
      var row = document.createElement('div');
      row.className = 'routing-result-row routing-result-loading';
      row.style.pointerEvents = 'none';
      row.style.opacity = '0.7';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-disabled', 'true');
      row.textContent = text;
      resultsEl.appendChild(row);
      showList(true);
    }
    inputEl.addEventListener('input', function() {
      dismiss();
      var q = fieldQuery();
      if (q.length < 2) return;
      if (!map._queryPlaces) return;
      var mySeq = seq;
      timer = setTimeout(function() {
        parked = { q: q, matches: null };
        if (focused()) renderLoading();
        map._queryPlaces(q).then(function(matches) {
          if (mySeq !== seq) return;
          if (focused()) { parked = null; renderDropdown(matches); }
          else parked = { q: q, matches: matches };
        }, function(err) {
          console.warn('[streetzim] routing search failed:', err);
          if (mySeq !== seq) return;
          dismiss();
          if (focused()) renderNote(szT('search.unavailable', 'Search unavailable'));
        });
      }, 150);
    });

    inputEl.addEventListener('focus', function() {
      if (!parked) return;
      if (parked.q !== fieldQuery()) {
        inputEl.value = parked.q;
        inputEl._szTyped = true;
      }
      if (parked.matches) { var m = parked.matches; parked = null; renderDropdown(m); }
      else renderLoading();
    });

    inputEl.addEventListener('keydown', function(e) {
      var rows = resultsEl.style.display === 'none' ? [] :
        resultsEl.querySelectorAll('.routing-result-row:not(.routing-result-loading)');
      if (e.key === 'ArrowDown' && rows.length) {
        e.preventDefault();
        activeIdx = Math.min(activeIdx + 1, rows.length - 1);
        updateActive(rows);
      } else if (e.key === 'ArrowUp' && rows.length) {
        e.preventDefault();
        activeIdx = Math.max(activeIdx - 1, 0);
        updateActive(rows);
      } else if (e.key === 'Enter') {
        if (activeIdx >= 0 && lastMatches[activeIdx]) {
          e.preventDefault();
          pickMatch(lastMatches[activeIdx]);
        }
      } else if (e.key === 'Escape') {
        dismiss();
      }
    });

    function updateActive(rows) {
      for (var i = 0; i < rows.length; i++) {
        rows[i].classList.toggle('active', i === activeIdx);
        rows[i].setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
      }
      if (activeIdx >= 0) {
        inputEl.setAttribute('aria-activedescendant', rows[activeIdx].id);
        rows[activeIdx].scrollIntoView({ block: 'nearest' });
      }
    }

    // Hide on blur, but let a running lookup finish for the next focus.
    inputEl.addEventListener('blur', function() {
      if (!parked) { dismiss(); return; }
      activeIdx = -1;
      showList(false);
    });
    return dismiss;
  }

  var dismissOriginSuggestions = attachTypeahead(originInput, originResultsEl, 'origin');
  var dismissDestSuggestions = attachTypeahead(destInput, destResultsEl, 'dest');

  // Focus behaviour: select existing text so the next keystroke
  // overwrites it cleanly, AND clear the synthetic "Current location"
  // label so the user doesn't have to hand-delete it. setTimeout(0)
  // works around iOS Safari's habit of un-selecting on the focus
  // event tick. Hooks both focus AND click — clicking on an
  // already-focused input still re-selects, which matches Google
  // Maps' behaviour.
  function autoSelectOnFocus(input) {
    // First focus on the input (transitioning from elsewhere) selects
    // all so the next keystroke replaces — and clears the synthetic
    // "Current location" label specifically. Subsequent clicks while
    // already focused let the user position the caret normally; we
    // don't re-select on every click.
    input.addEventListener('focus', function() {
      setTimeout(function() {
        if (document.activeElement !== input) return;    // left already
        if (input._szHere && input.value === szHereLabel()) {
          input._szHere = false;
          input.value = '';
        } else {
          try { input.select(); } catch (e) {}
        }
      }, 0);
    });
  }
  autoSelectOnFocus(originInput);
  autoSelectOnFocus(destInput);

  // Race guard: the start may be on its way from the device ("Directions to
  // here"). If the user opens the field to choose their own, the fix would
  // clobber what they type (and the auto-fired route would be from the
  // current location instead of their pick). The flag is up while the field
  // is open, and after it while it holds typing that was not picked.
  function markOriginEditing() {
    window.__streetzim_originBeingEdited = true;
  }
  originInput.addEventListener('focus', markOriginEditing);
  // Typing is a newer choice than a pick still being snapped: that must not
  // land over it. Nor go on to a route, had it landed since the field was
  // opened.
  originInput.addEventListener('input', function() {
    markOriginEditing();
    originInput._szTyped = true;
    originChoice++;
    stopSnap('origin');
    if (routeComputing) cancelOnFieldFocus();
  });
  destInput.addEventListener('input', function() {
    destInput._szTyped = true;
    stopSnap('dest');
    if (routeComputing) cancelOnFieldFocus();
  });
  // Blur also fires when the window loses the focus (another app, another
  // tab); the cursor is then still in the field, which is not left.
  destInput.addEventListener('blur', function() {
    if (document.activeElement !== destInput) leaveField('dest');
  });
  originInput.addEventListener('blur', function() {
    if (document.activeElement === originInput) return;
    var fix = heldFix;
    heldFix = null;
    if (fix && fix.choice === originChoice) snapOrigin(fix.lat, fix.lon, SZ_HERE);
    leaveField('origin');
    if (!originInput._szTyped) window.__streetzim_originBeingEdited = false;
  });
  // When the user clicks into either input, cancel any route still
  // computing. They're clearly about to change one of
  // the endpoints, so the in-flight result is moot. Fixes the
  // "Directions to here auto-fires a route from current location
  // and grinds while I try to type San Diego" complaint.
  function cancelOnFieldFocus() {
    cancelInFlightRoute();
    if (routeComputing) {
      routeSeq++;
      routeComputing = false;
      routeInterrupted = true;
      placeEndMarkers();
      routeSettled('cancelled');
    }
    setRoutingStatus('');
    stopRouteProgressIndicator();
  }
  // They left without a new pick after all: compute it now, or the panel
  // stays with two ends, no route and no word of it. Else the status line,
  // cleared when the field was opened, says again where things are. A tick
  // later, when the cursor may be in the other field.
  function resumeOnFieldBlur() {
    setTimeout(function() {
      if (document.activeElement === originInput || document.activeElement === destInput) return;
      if (originNode !== -1 && destNode !== -1 && !originSnapping && !destSnapping && !routeComputing
          && (routeInterrupted || (!routeIsCurrent() && !endProblem))) computeAndDrawRoute();
      else if (!statusEl.textContent) askForEnd();
    }, 0);
  }
  [originInput, destInput].forEach(function(input) {
    input.addEventListener('focus', cancelOnFieldFocus);
    input.addEventListener('blur', resumeOnFieldBlur);
  });

  // The start from the device: a fix of the last ten minutes, else a lookup.
  // Its answer comes seconds later, and is dropped once another start was
  // chosen or the panel was closed. Asked for by a tap, so it also replaces
  // typing left in the field before it.
  function originFromDevice(precise) {
    if (originInput._szTyped) originInput.value = '';
    leaveField('origin');
    window.__streetzim_originBeingEdited = false;
    clearProblem('origin');
    var cached = window.__streetzimLastLoc;
    if (cached && (Date.now() - cached.ts) < 10 * 60 * 1000) {
      setOriginFromLatLon(cached.lat, cached.lon, SZ_HERE);
      return;
    }
    if (!navigator.geolocation) {
      noDevicePosition(szT('routing.no_geolocation', 'Geolocation not available'));
      return;
    }
    var choice = originLookup = ++originChoice;
    setRoutingStatus(szT('drive.getting_location', 'Getting location…'), 'loading');
    navigator.geolocation.getCurrentPosition(
      function(pos) {
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        window.__streetzimLastLoc = { lat: lat, lon: lon, ts: Date.now() };
        if (choice !== originChoice || !active) return;
        originLookup = 0;
        setOriginFromLatLon(lat, lon, SZ_HERE);
      },
      function() {
        if (choice !== originChoice || !active) return;
        noDevicePosition(szT('routing.location_denied', 'Location denied or unavailable'));
      },
      precise ? { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
              : { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
    );
  }

  // The device gives no position. Without a start that is why there is no
  // route. With one it is a remark: what is planned from there goes on, and
  // the reason why nothing is stands.
  function noDevicePosition(why) {
    originLookup = 0;
    if (!pickOf('origin')) endProblem = { state: 'failed', text: why, end: 'origin' };
    else if (endProblem || originSnapping || destSnapping || routeComputing) { askForEnd(); return; }
    setRoutingStatus(why, routeIsCurrent() ? 'done' : 'failed');
  }

  // "Directions to here", for every popup, sheet and card that has it
  // (streetzimRouting.directionsTo): the panel, the destination, and the
  // start from the device.
  function directionsTo(lat, lon, name) {
    showPanel();
    // The worker fetches the destination's cell while the start is looked up.
    prewarmRoutingCells([{ lat: lat, lon: lon }]);
    setDestFromLatLon(lat, lon, name);
    originFromDevice(false);
  }

  // Current location button (origin only). Uses the standard Geolocation API.
  // Falls back gracefully if not available or permission denied.
  // Just fills the origin — does NOT recenter the map. The user picked their
  // destination on purpose; yanking the camera back to "you are here" hides
  // what they were looking at. If a destination is also set,
  // computeAndDrawRoute will fitBounds the route once both ends are pinned.
  gpsBtn.addEventListener('click', function() {
    originInput.blur();                 // iOS leaves the cursor there: the next map tap is the destination
    originFromDevice(true);
  });

  // Map click — fallback picker. Fills origin if empty, else updates
  // destination (preserving the origin so users can iterate on the target
  // without wiping the route). Clear button resets both. Disabled while
  // drive mode is active — a stray tap on the map while navigating
  // would otherwise silently reroute to wherever the finger landed.
  // A tap made from the start field is for the start, whatever that is now:
  // whether the cursor is there is looked up as the tap begins, since the
  // field has lost it by the click.
  var tapForStart = false;
  ['touchstart', 'mousedown'].forEach(function(type) {
    document.addEventListener(type, function() {
      tapForStart = document.activeElement === originInput;
    }, { capture: true, passive: true });
  });
  map.on('click', function(e) {
    if (!active || !graph || szCardHidden('routing')) return;
    if (driveMode && driveMode.active) return;
    var lat = e.lngLat.lat;
    var lon = e.lngLat.lng;
    // A start being snapped is a start: the second of two quick taps is the
    // destination.
    if (tapForStart || (originNode === -1 && !originSnapping)) {
      setOriginFromLatLon(lat, lon);
      originInput.blur();        // a phone may leave the cursor there
    } else {
      setDestFromLatLon(lat, lon);
    }
  });

