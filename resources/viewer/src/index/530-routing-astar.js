  // A* pathfinding (binary graph).
  // Returns a Promise — findRoute must ensure the SZGM geom companion is
  // available before reconstructing path coords for v5 split ZIMs. For
  // v4 inline the Promise resolves synchronously on its first tick.
  // Main-thread fallback for when the routing worker is unavailable:
  // cars only, and it does not apply turn restrictions (routing-worker.js
  // does; this path exists for old ZIMs and broken workers).
  //
  // Spatial-graph A*. Mirrors the monolithic findRoute() but fetches
  // edges / geoms per node via the SpatialGraph façade — cells load
  // asynchronously as the frontier crosses them. Return shape matches
  // the monolithic version so the caller in computeAndDrawRoute sees a
  // uniform result regardless of layout.
  // findRouteSpatial — full-graph A* on the spatial graph. Sparse-state
  // implementation lives in findRouteSpatialFiltered (with
  // highwayOnly=false this is the same algorithm); delegating here
  // keeps the call sites for short-route fallback and the
  // findRouteSpatialTwoPass legs working on the same code path.
  // The dense typed-array version that lived here OOM'd on long
  // routes (Tokyo→Oita, Tehran→Baghdad) — see the sparse-state
  // comment on findRouteSpatialFiltered.
  // `run` is one route's state, as ctx in the worker: `bailed` is set when
  // the latest pass hit its pop budget (as opposed to exhausting the open
  // set), and cancelled() is true once a newer route, or the user, has
  // stopped this one. A cancelled pass returns null with `bailed` false, so
  // no further pass starts.
  async function findRouteSpatial(startNode, endNode, run) {
    return findRouteSpatialFiltered(startNode, endNode, false, run);
  }

  // Highway-tier ordinals (motorway, motorway_link, trunk, trunk_link,
  // primary, primary_link). Bit-encoded into class_access bits 0..4 by
  // CLASS_ORDINAL in extract_routing_graph (streetzim/routing/build.py).
  // Edges in this set are the cross-country backbone — A* on just these
  // is ~10× cheaper for long routes.
  function isHighwayClass(classAccess) {
    var ord = classAccess & 0x1F;
    return ord >= 1 && ord <= 6;
  }
  // class_access bit 9: no motor vehicles (footway / steps / private).
  // Never expanded by the driving profile — see routing-worker.js.
  var NO_MOTOR_BIT = 0x200;
  // Ordinals 16..20 (path/footway/cycleway/pedestrian/steps) are never
  // drivable either; ZIMs built before bit 9 existed still carry them
  // in the car graph, so the ordinal is checked alongside the bit.
  function isNoMotor(classAccess) {
    if (classAccess & NO_MOTOR_BIT) return true;
    var ord = classAccess & 0x1F;
    return ord >= 16 && ord <= 20;
  }

  // ?debug=1 overlay — shows pops/cells/heap during routing so we can
  // tell whether a long route is bottlenecked on cell cache, visited-
  // node Maps, or something else. No-op when the flag isn't set.
  // Per-page-load only — used to be sticky via localStorage but that
  // surprised users who'd left the URL flag on once and couldn't get
  // rid of it. The cleanup below also wipes any old sticky key.
  var DEBUG_ROUTING = (function() {
    try { localStorage.removeItem('streetzim_debug'); } catch (e) {}
    try {
      return new URLSearchParams(location.search).get('debug') === '1';
    } catch (e) { return false; }
  })();
  var __routeDebugEl = null;
  var __routeDebugStart = 0;
  var __routeDebugLabel = 'idle';
  var __routeDebugPops = 0;
  // Always-on tick paints idle stats every 2s when ?debug=1 is set,
  // even when no route is in flight. That way the overlay is a
  // continuous "is debug on?" indicator and lets you watch heap
  // creep, cell-cache fill, etc. while you're just panning.
  function __debugPaint() {
    if (!DEBUG_ROUTING || !__routeDebugEl) return;
    var lines = [__routeDebugLabel];
    if (__routeDebugStart) {
      lines.push('elapsed: ' +
        ((performance.now() - __routeDebugStart) / 1000).toFixed(1) + 's');
    }
    if (__routeDebugPops) {
      lines.push('pops: ' + __routeDebugPops);
    }
    var cellMB = 0;
    if (typeof graph !== 'undefined' && graph && graph._cells) {
      // Sum payload buffers. Typed arrays are views over these buffers.
      graph._cells.forEach(function(cell) {
        if (!cell) return;
        cellMB += cell.byteLength || 0;
      });
      cellMB = cellMB / (1024 * 1024);
      lines.push('cells: ' + graph._cells.size + ' = ' + cellMB.toFixed(0)
        + ' / ' + ((graph._maxResidentBytes || 0) / 1024 / 1024).toFixed(0)
        + ' MB budget');
    } else {
      lines.push('graph: not loaded');
    }
    // Estimated heap. Each Map entry in V8 is ~80 bytes (key + value
    // boxed in HashMap). 4 maps grown together ⇒ ~320 bytes/visited.
    // prevEdge stores 6-element JS arrays, each ~120 bytes → +120 byte.
    // 440 bytes/visited is a reasonable upper bound.
    var visitMB = (__routeDebugPops * 440) / (1024 * 1024);
    if (__routeDebugPops > 0) {
      lines.push('est. visited Maps: ' + visitMB.toFixed(0) + ' MB');
    }
    if (performance && performance.memory) {
      var mb = performance.memory.usedJSHeapSize / (1024 * 1024);
      var lim = performance.memory.jsHeapSizeLimit / (1024 * 1024);
      lines.push('JS heap: ' + mb.toFixed(0) + ' / ' + lim.toFixed(0) + ' MB');
    } else {
      // Best-effort total: cells + visited-state. Underestimates
      // (no MapLibre tile cache, no DOM, no place-search index).
      // Doubling gets closer to a reasonable upper bound on iOS
      // where Safari typically discards a tab around 1500 MB.
      var est = cellMB + visitMB;
      lines.push('est. heap (no Safari): ~' + (est * 2).toFixed(0) +
        ' MB (' + cellMB.toFixed(0) + ' cells + ' +
        visitMB.toFixed(0) + ' visit, ×2 overhead)');
    }
    __routeDebugEl.textContent = lines.join('\n');
  }
  if (DEBUG_ROUTING) {
    // Painter starts as soon as the body parses. The overlay div may
    // not exist yet if this script runs before the body — guard it.
    var __startDebug = function() {
      __routeDebugEl = document.getElementById('route-debug');
      if (!__routeDebugEl) return;
      __routeDebugEl.style.display = 'block';
      __routeDebugLabel = 'idle';
      __debugPaint();
      setInterval(__debugPaint, 2000);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', __startDebug);
    } else {
      __startDebug();
    }
  }
  function debugInit() {
    if (!DEBUG_ROUTING) return;
    __routeDebugEl = __routeDebugEl || document.getElementById('route-debug');
    if (__routeDebugEl) __routeDebugEl.style.display = 'block';
    __routeDebugStart = performance.now();
    __routeDebugLabel = 'route start';
    __routeDebugPops = 0;
    __debugPaint();
  }
  function debugStats(label, pops) {
    __routeDebugLabel = label;
    __routeDebugPops = pops;
    // The continuous spinner/timer below picks up label+pops on its
    // own — no need to write the status text twice. We only paint
    // the on-screen ?debug=1 overlay here.
    if (DEBUG_ROUTING) __debugPaint();
  }

  // Continuous "still calculating" indicator. Without this, the
  // status panel updated only when the spatial A* paged in enough
  // edges to trigger a new debugStats() call — for 4-5 seconds at
  // the start of a Toronto→Montreal route the user saw "Calculating
  // route..." with no animation and no elapsed-time clock, and
  // assumed it had hung. Now the panel ticks every 100 ms with a
  // braille-spinner frame, the running pops/cells count, the
  // elapsed seconds. The timer is started by
  // computeAndDrawRoute and cleared once the result lands or
  // fails.
  var __routeStatusTimer = null;
  var __routeStatusStart = 0;
  // Route progress UI v2: clean stage label + slim animated bar
  // instead of the busy spinner/ETA/pops/cells string. The ETA
  // heuristic was wrong post-worker (a 1100 km route now finishes in
  // ~13 s but the heuristic still announced 55 s), so we drop the
  // number and let the bar carry "still working" semantics.
  // Stage transitions come from the worker's route-progress
  // messages (see _routingWorkerOnMessage). On main-thread fallback
  // we just show the indeterminate bar without label transitions.
  function startRouteProgressIndicator() {
    if (__routeStatusTimer) clearInterval(__routeStatusTimer);
    __routeStatusStart = performance.now();
    var s = document.getElementById('routing-status');
    if (s) {
      s.textContent = szT('routing.loading_map_data', 'Loading map data…');
      s.setAttribute('data-state', 'loading');
    }
    var prog = document.getElementById('routing-progress');
    if (prog) {
      prog.classList.remove('determinate');
      prog.classList.add('visible');
      prog.style.removeProperty('--progress');
    }
    // Stage labels advance based on elapsed time as a simple
    // heuristic — most of the time is cell load + A* pops, in that
    // order. The indeterminate bar carries the "still working"
    // signal so we don't have to lie about percent complete.
    var phase = 0;  // 0=loading, 1=searching, 2=drawing
    __routeStatusTimer = setInterval(function() {
      var elapsed = (performance.now() - __routeStatusStart) / 1000;
      if (!s) return;
      var newPhase = phase;
      if (elapsed > 2.5 && phase < 1) newPhase = 1;
      // We never auto-advance to phase 2 — that transition is driven
      // by the actual route-done message in computeAndDrawRoute,
      // which immediately calls stopRouteProgressIndicator anyway.
      if (newPhase !== phase) {
        phase = newPhase;
        s.textContent = phase === 1
          ? szT('routing.finding_route', 'Finding fastest route…')
          : szT('routing.loading_map_data', 'Loading map data…');
      }
    }, 250);
  }
  function stopRouteProgressIndicator() {
    if (__routeStatusTimer) {
      clearInterval(__routeStatusTimer);
      __routeStatusTimer = null;
    }
    var prog = document.getElementById('routing-progress');
    if (prog) prog.classList.remove('visible');
  }

  // Two-pass routing: full-graph for first/last mile, highway-tier for
  // the long middle. Orchestrates three legs and stitches the result.
  // Falls back to single-pass full A* if either endpoint can't reach
  // a highway-adjacent node within `maxBfs`. See cloud/route_cli.py
  // for the same algorithm in Python (used as the differential test).
  async function findRouteSpatialTwoPass(startNode, endNode, run) {
    var hwSrc = await findNearestHighwayNode(startNode, 5000);
    var hwDst = await findNearestHighwayNode(endNode, 5000);
    if (hwSrc === null || hwDst === null) {
      return null;  // caller should fall back to full A*
    }

    var legA = (startNode === hwSrc)
      ? null
      : await findRouteSpatialFiltered(startNode, hwSrc, /*highwayOnly=*/false, run);
    if (legA === null && startNode !== hwSrc) return null;
    // Compact cells between phases. Phase A only needs the cells
    // around the start; Phase B will use mid-country cells. Holding
    // both is what blew Tokyo→Oita on iOS Safari.
    if (graph && typeof graph.compact === 'function') graph.compact(4);

    var legB = (hwSrc === hwDst)
      ? null
      : await findRouteSpatialFiltered(hwSrc, hwDst, /*highwayOnly=*/true, run);
    if (legB === null && hwSrc !== hwDst) return null;
    if (graph && typeof graph.compact === 'function') graph.compact(4);

    var legC = (hwDst === endNode)
      ? null
      : await findRouteSpatialFiltered(hwDst, endNode, /*highwayOnly=*/false, run);
    if (legC === null && hwDst !== endNode) return null;

    return concatenateLegs([legA, legB, legC]);
  }

  // A route segment from its edge: the maneuver flags driving mode reads
  // (bit 0 roundabout, bit 1 link road) and the road class (class_access bits
  // 0..4, docs/formats.md), by which it tells an exit from an on-ramp
  // (600 szLinkKind). A graph without class_access gives 0: no cue.
  // The worker has the same two (routing-worker.js); 540 uses these.
  function szRouteSegment(nameIdx, distM, classAccess) {
    var cls = classAccess & 0x1F;
    var isRound = ((classAccess >>> 8) & 1) !== 0;
    var isLink = cls === 2 || cls === 4 || cls === 6 || cls === 8 || cls === 10;
    return { nameIdx: nameIdx, distM: distM, flags: (isRound ? 1 : 0) | (isLink ? 2 : 0), cls: cls };
  }
  // Segments (collected end to start) to roads: consecutive segments with
  // the same name and flags are one road; cls0 / cls1 its class where it
  // starts / ends.
  function szRoadsFromSegments(segRev) {
    var roads = [];
    for (var si = segRev.length - 1; si >= 0; si--) {
      var s = segRev[si];
      var last = roads.length ? roads[roads.length - 1] : null;
      if (last && last.nameIdx === s.nameIdx && last.flags === s.flags) {
        last.distM += s.distM;
        last.cls1 = s.cls;
      } else {
        roads.push({ nameIdx: s.nameIdx, distM: s.distM, flags: s.flags, cls0: s.cls, cls1: s.cls });
      }
    }
    return roads;
  }

  function concatenateLegs(legs) {
    var coords = [];
    var roads = [];
    var distance = 0;
    var time = 0;
    for (var i = 0; i < legs.length; i++) {
      var leg = legs[i];
      if (!leg) continue;
      // Drop the first coord of continuation legs to avoid duplicate
      // join nodes (the join node ends one leg and starts the next).
      var startIdx = (coords.length > 0) ? 1 : 0;
      for (var k = startIdx; k < leg.coords.length; k++) coords.push(leg.coords[k]);
      for (var r = 0; r < leg.roads.length; r++) {
        // The road at the join is one road, as in the worker: the turn list
        // must not announce "continue on X" onto the road it is already on.
        var road = leg.roads[r];
        var last = roads.length ? roads[roads.length - 1] : null;
        if (last && last.nameIdx === road.nameIdx && last.flags === road.flags) {
          last.distM += road.distM;
          last.cls1 = road.cls1;
        } else {
          roads.push(road);
        }
      }
      distance += leg.distance;
      time += leg.time;
    }
    return { coords: coords, distance: distance, time: time, roads: roads };
  }

  async function findNearestHighwayNode(seedNode, maxPops) {
    // Outgoing-edge BFS from `seedNode`. Returns the first node whose
    // outgoing-edge set contains a highway-tier edge — i.e. is a
    // highway "entry/exit" node. Bounded so a stranded seed doesn't
    // walk the full graph. Most populated places sit within a few
    // hops of motorway/primary; 5,000 pops covers ~10 km of urban
    // grid in the worst case.
    // Sparse Set instead of Uint8Array(numNodes) — BFS visits at most
    // maxPops nodes, so a Set holds maxPops entries (~few hundred KB)
    // vs 18 MB for the typed-array bitmap on Japan.
    var visited = new Set();
    visited.add(seedNode);
    var queue = [seedNode];
    var head = 0;  // index-based dequeue: shift() is O(n) per pop
    var pops = 0;
    while (head < queue.length && pops < maxPops) {
      var current = queue[head++];
      pops++;
      var edges = await graph.edgesOfNode(current);
      for (var k = 0; k < edges.length; k++) {
        // A highway edge a car can drive (not no-motor, not a speed-0
        // against-one-way record), or leg B could not leave the node.
        if (isHighwayClass(edges[k][4]) && !isNoMotor(edges[k][4])
            && (edges[k][1] >>> 24) !== 0) {
          return current;
        }
      }
      for (var k = 0; k < edges.length; k++) {
        if (isNoMotor(edges[k][4])) continue;
        var target = edges[k][0];
        if (!visited.has(target)) {
          visited.add(target);
          queue.push(target);
        }
      }
    }
    return null;
  }

  // A* on the spatial graph with optional highway-tier edge filter.
  // Identical to findRouteSpatial when highwayOnly=false; with the
  // filter, only edges whose class_access ordinal is in 1..6 are
  // expanded — drops ~95% of edges in metro grids and keeps the
  // backbone for cross-country.
  //
  // Sparse-state implementation: g/prev/prevEdge/closed are Maps/Sets
  // that only allocate for visited nodes, not all numNodes. The dense
  // typed-array version blew the iOS heap on Tokyo→Oita (Japan has
  // 18M nodes ⇒ 234 MB just for g+prev+closed before any cell loaded).
  // For routes that visit ~100k–1M nodes, the Maps are 5-50 MB total.
  // Two-stage wrapper: try optimal (admissible heuristic) with a
  // tight pop budget first; on bail, retry with a greedy weight.
  // Easy routes get a guaranteed-optimal answer; hard routes still
  // get a suboptimal-but-found answer instead of crashing the page.
  async function findRouteSpatialFiltered(startNode, endNode, highwayOnly, run) {
    // Skip the optimal pass for very long highway legs. Toronto→Vancouver
    // (3360 km crow-fly) measured 134 s on highway-only optimal making
    // ~150 pops/sec before bailing at 50 k pops, then phase 2 (greedy)
    // found the route in 12 s. The optimal phase brought no useful
    // partial work — its frontier never reached the dst's hemisphere.
    // Threshold of 1500 km picked empirically: at 920 km (Tokyo→Oita)
    // optimal still bails fast (~1 s) and isn't pure waste; at 3360 km
    // it costs us 2 minutes of wall time. Crow distance scales much
    // faster than the optimal bail rate, so a hard skip is safer than
    // tuning the pop limit.
    var startCoords = await graph.nodeCoordsE7(startNode);
    var endCoords = await graph.nodeCoordsE7(endNode);
    var crowKm = haversine(
      startCoords[0] / 1e7,
      startCoords[1] / 1e7,
      endCoords[0] / 1e7,
      endCoords[1] / 1e7
    ) / 1000;
    // Skip the admissible pass beyond 200 km on the full graph and the
    // weighted pass beyond 800 km (matches the worker — see
    // routing-worker.js OPTIMAL_MAX_CROW_KM for the rationale).
    var skipOptimal = (highwayOnly && crowKm > 1500)
                   || (!highwayOnly && crowKm > 200);
    var skipWeighted = !highwayOnly && crowKm > 800;
    if (!skipOptimal) {
      var optimal = await findRouteSpatialAStar(
        startNode, endNode, highwayOnly,
        /*greedy*/ 1.0,
        /*popLimit*/ highwayOnly ? 50000 : 200000, run);
      if (optimal) return optimal;
      // Exhausted the open set without bailing: the destination is
      // unreachable and a weighted re-run can't change that (same rule
      // as the worker).
      if (!run.bailed) return null;
    }
    if (!highwayOnly) {
      // Same chain as the worker (routing-worker.js
      // findRouteSpatialFiltered): closed-pocket check, then weighted
      // A* ×1.25 (what the old 80 km/h heuristic effectively was, and
      // what converges on 200–500 km pairs), then greedy ×1.875. The
      // Map-based state here keeps the old budgets: 200k / 200k / 400k.
      if (await destPocketMain(startNode, endNode, run)) {
        run.bailed = false;
        debugStats('destination pocket closed — unreachable', 0);
        return null;
      }
      if (!skipWeighted) {
        var weighted = await findRouteSpatialAStar(
          startNode, endNode, highwayOnly, /*greedy*/ 1.25, /*popLimit*/ 200000, run);
        if (weighted) return weighted;
        if (!run.bailed) return null;
      }
    }
    // Both bounded passes bailed (or the optimal pass was skipped) —
    // greedy. Routes here can be 10-20% suboptimal but the page
    // survives and the user gets directions in seconds.
    return findRouteSpatialAStar(
      startNode, endNode, highwayOnly,
      /*greedy*/ highwayOnly ? 2.0 : 1.875,
      /*popLimit*/ highwayOnly ? 100000 : 400000, run);
  }

  // The nodes a car can reach from `node` (a Set), when they are few and
  // `other` is not one of them; else null, also for a cancelled run.
  async function smallReach(node, other, run) {
    var LIMIT = 20000;                 // the worker's DEST_COMPONENT_LIMIT
    var seen = new Set([node]);
    var queue = [node], head = 0;
    while (head < queue.length) {
      // The page draws, and a newer route can stop this one.
      if ((head & 1023) === 1023) await new Promise(function(r) { setTimeout(r, 0); });
      if (seen.size >= LIMIT || run.cancelled()) return null;
      var cur = queue[head++];
      if (cur === other) return null;
      var edges = await graph.edgesOfNode(cur);
      for (var i = 0; i < edges.length; i++) {
        var e = edges[i];
        if (isNoMotor(e[4]) || (e[1] >>> 24) === 0) continue;
        if (!seen.has(e[0])) { seen.add(e[0]); queue.push(e[0]); }
      }
    }
    return seen;
  }

  // The same check as routing-worker.js destComponentClosed, for cars:
  // the pocket (a Set) the destination is in when nothing leads into it,
  // else null. A small forward reach without the origin is "closed" only when
  // no drivable edge enters it from outside (scanning the cells the pocket
  // touches and their neighbours) — a one-way sink or parking loop has a
  // tiny forward component but is enterable and must still route.
  async function destPocketMain(startNode, endNode, run) {
    var seen = await smallReach(endNode, startNode, run);
    if (!seen) return null;
    var cids = new Set();
    seen.forEach(function(n) {
      var cid = graph._index.cellForNode(n);
      if (cid >= 0) cids.add(cid);
    });
    // An edge lives in its source node's cell, so an entrance from across a
    // cell boundary is in a neighbouring cell: scan those too.
    var idx = graph._index;
    if (idx.cellScale > 0) {
      Array.from(cids).forEach(function(c) {
        for (var dy = -1; dy <= 1; dy++) {
          for (var dx = -1; dx <= 1; dx++) {
            var la = idx.cellLatIdx[c] + dy, lo = idx.cellLonIdx[c] + dx;
            var nid = idx.cellForCoords(Math.round((la + 0.5) * 1e7 / idx.cellScale),
                                        Math.round((lo + 0.5) * 1e7 / idx.cellScale));
            if (nid >= 0) cids.add(nid);
          }
        }
      });
    }
    var cidList = Array.from(cids);
    for (var ci = 0; ci < cidList.length; ci++) {
      var cell = await graph._ensureCell(cidList[ci]);
      var pEdges = cell.edges, pAdj = cell.cellAdj;
      var v2 = !!cell.nodesScaled;
      for (var pl = 0; pl < cell.nodeCount; pl++) {
        var src = v2 ? cell.baseNode + pl : cell.cellNodesGlobal[pl];
        if (seen.has(src)) continue;
        var pEnd = pAdj[pl + 1];
        for (var pe = pAdj[pl]; pe < pEnd; pe++) {
          if (!seen.has(pEdges[pe * 5])) continue;
          if (isNoMotor(pEdges[pe * 5 + 4]) || (pEdges[pe * 5 + 1] >>> 24) === 0) continue;
          return null;   // an entrance from outside the pocket
        }
      }
    }
    return seen;
  }

  // As routing-worker.js resnapPast: the picked point (`query`) snapped again
  // outside `pocket`, and outside every further pocket a new snap lands in
  // (`pocketOf`), when that vertex is about as close as the old one: a tap on
  // a ferry-only island stays "no route". Else null.
  async function resnapPast(query, mode, pocket, oldNode, pocketOf) {
    var old = await graph.nodeCoordsE7(oldNode);
    var oldM = haversine(query.lat, query.lon, old[0] / 1e7, old[1] / 1e7);
    for (var tries = 0; tries < 3; tries++) {
      var alt = await graph.snapNearestNode(Math.round(query.lat * 1e7), Math.round(query.lon * 1e7), mode, pocket);
      if (!alt || haversine(query.lat, query.lon, alt.lat, alt.lon) > oldM * 1.5 + 500) return null;
      var next = await pocketOf(alt.node);
      if (!next) return alt;
      next.forEach(function(n) { pocket.add(n); });
    }
    return null;
  }

  // As routing-worker.js findRoute: a route; when there is none because an
  // end was snapped into a sealed pocket (a road stub the extract cut off),
  // that end is snapped again outside it (`picks`: the points picked), and
  // the route says where it now starts or ends (startMoved / endMoved).
  // `search(startNode, endNode)` is one whole search.
  async function findRoutePastPockets(startNode, endNode, picks, run, search) {
    var r = await search(startNode, endNode);
    if (r || run.cancelled()) return r;
    var movedEnd = null;
    if (picks.dest) {
      var pocket = await destPocketMain(startNode, endNode, run);
      movedEnd = pocket && await resnapPast(picks.dest, 'dest', pocket, endNode,
        function(n) { return destPocketMain(startNode, n, run); });
      if (movedEnd && !run.cancelled()) {
        endNode = movedEnd.node;
        run.noTwoPass = true;
        r = await search(startNode, endNode);
        if (r) { r.endMoved = movedEnd; return r; }
      }
    }
    if (picks.origin && !run.cancelled()) {
      var reach = await smallReach(startNode, endNode, run);
      var movedStart = reach && await resnapPast(picks.origin, 'origin', reach, startNode,
        function(n) { return smallReach(n, endNode, run); });
      if (movedStart && !run.cancelled()) {
        run.noTwoPass = true;
        r = await search(movedStart.node, endNode);
        if (r) {
          r.startMoved = movedStart;
          if (movedEnd) r.endMoved = movedEnd;
        }
      }
    }
    return r;
  }

  async function findRouteSpatialAStar(startNode, endNode, highwayOnly,
                                        GREEDY_WEIGHT, POP_LIMIT, run) {
    run.bailed = false;
    if (run.cancelled()) return null;
    var endCoords = await graph.nodeCoordsE7(endNode);
    var endLat = endCoords[0] / 1e7;
    var endLon = endCoords[1] / 1e7;

    var g = new Map();         // node -> g-score (seconds)
    var prev = new Map();      // node -> predecessor node
    var prevEdge = new Map();  // node -> [src, tgt, speedDist, geomLocal, name, cls]
    var closed = new Set();
    g.set(startNode, 0);

    var open = new MinHeap();
    var startCoords = await graph.nodeCoordsE7(startNode);
    var h0 = haversine(
      startCoords[0] / 1e7,
      startCoords[1] / 1e7,
      endLat, endLon
    ) / HEURISTIC_MPS;
    open.push([h0, startNode]);
    var pops = 0;
    var weightTag = (GREEDY_WEIGHT > 1.0) ? ' greedy×' + GREEDY_WEIGHT : ' optimal';
    var label = (highwayOnly ? 'A* highway-only' : 'A* full') + weightTag;

    // Time-budget yielding decouples reporting (every 2k pops, so the
    // debug overlay updates predictably) from yielding (every 50 ms
    // wall-clock, so the event loop gets a turn for MapLibre repaints
    // / cancel handling). Replaces the count-based yield that paid
    // setTimeout-clamp overhead on every tick regardless of how slow
    // each pop ran. cf. project_routing_perf_canada.md.
    var lastReportPops = 0;
    var lastYield = performance.now();

    while (open.size() > 0) {
      var item = open.pop();
      var current = item[1];
      pops++;
      if (pops - lastReportPops >= 2000) {
        debugStats(label, pops);
        lastReportPops = pops;
      }
      if (performance.now() - lastYield > 50) {
        await new Promise(function(r) { setTimeout(r, 0); });
        // The page has had its turn: it may have stopped this route (a
        // field was opened) or asked for a newer one.
        if (run.cancelled()) return null;
        lastYield = performance.now();
      }
      if (pops > POP_LIMIT) {
        debugStats(label + ' BAIL (pop limit ' + POP_LIMIT + ')', pops);
        run.bailed = true;
        return null;  // caller decides next step
      }
      if (current === endNode) break;
      if (closed.has(current)) continue;
      closed.add(current);
      var nodeEdges = await graph.edgesOfNode(current);
      var curG = g.get(current);
      for (var k = 0; k < nodeEdges.length; k++) {
        var e = nodeEdges[k];
        if (isNoMotor(e[4])) continue;
        if (highwayOnly && !isHighwayClass(e[4])) continue;
        var target = e[0];
        var speedDist = e[1];
        if (closed.has(target)) continue;
        var distM = (speedDist & 0xFFFFFF) / 10;
        var speed = speedDist >>> 24;
        if (speed === 0) continue;
        var cost = distM / (speed / 3.6);
        var newG = curG + cost;
        var oldG = g.has(target) ? g.get(target) : Infinity;
        if (newG < oldG) {
          g.set(target, newG);
          prev.set(target, current);
          prevEdge.set(target, [current, target, speedDist, e[2], e[3], e[4]]);
          var targetCoords = await graph.nodeCoordsE7(target);
          var tLat = targetCoords[0] / 1e7;
          var tLon = targetCoords[1] / 1e7;
          var h = haversine(tLat, tLon, endLat, endLon) / HEURISTIC_MPS * GREEDY_WEIGHT;
          open.push([newG + h, target]);
        }
      }
    }
    debugStats(label + ' done', pops);

    if (!g.has(endNode)) return null;

    // Path reconstruction.
    var path = [];
    var totalDist = 0;
    var totalTime = g.get(endNode);
    var n = endNode;
    var segRev = [];
    while (n !== startNode) {
      var pe = prevEdge.get(n);
      var sourceNode = pe[0];
      var speedDist = pe[2];
      var geomLocal = pe[3];
      var nameIdx = pe[4];
      var classAccess = pe[5];
      var distM = (speedDist & 0xFFFFFF) / 10;
      totalDist += distM;
      segRev.push(szRouteSegment(nameIdx, distM, classAccess));

      var fromCoords = await graph.nodeCoordsE7(sourceNode);
      var toCoords = await graph.nodeCoordsE7(n);
      var fromLat = fromCoords[0] / 1e7;
      var fromLon = fromCoords[1] / 1e7;
      var toLat = toCoords[0] / 1e7;
      var toLon = toCoords[1] / 1e7;
      var segment = [[fromLon, fromLat]];
      if (geomLocal !== graph.NO_GEOM) {
        var pts = await graph.decodeGeomForEdge(sourceNode, geomLocal);
        if (pts) for (var j = 0; j < pts.length; j++) segment.push(pts[j]);
      }
      segment.push([toLon, toLat]);
      path.push(segment);

      n = prev.get(n);
    }
    // Segments were collected end→start; unshift-ing each one was
    // O(n²) on long routes (tens of thousands of segments).
    path.reverse();

    var roads = szRoadsFromSegments(segRev);

    var coords = [];
    for (var sp = 0; sp < path.length; sp++) {
      var startI = (sp === 0) ? 0 : 1;
      for (var kk = startI; kk < path[sp].length; kk++) {
        coords.push(path[sp][kk]);
      }
    }
    return { coords: coords, distance: totalDist, time: totalTime, roads: roads };
  }

