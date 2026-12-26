// --- Place popup on feature click ---
// A tapped label with a Wikidata ID (on a ZIM with Wikidata) gets the
// Wikidata popup; any other named place gets its name, type and
// "Directions to here", filled in from its search record when one is found.
// Before, a place without a Wikidata ID (most shops, restaurants and
// services) did nothing, and on a ZIM without Wikidata nothing was tappable.
function initWikidataPopups(map, config) {
  var hasWikidata = !!config.hasWikidata;

  // Cache for loaded Wikidata chunks: prefix -> {Q123: {...}, ...}
  var wdCache = {};
  var wdLoading = {};         // prefix -> the promise of one being fetched
  var currentPopup = null;

  // Layers to query for clickable features (order = priority)
  var clickLayers = [
    'place-city', 'place-town', 'place-village', 'place-hamlet',
    'place-suburb', 'place-country', 'place-state',
    'poi-label', 'park-label', 'water-label',
    'aerodrome-label', 'mountain-peak'
  ];

  // Fallback: query all layers with wikidata attribute
  var allQueryLayers = null;

  function getQueryLayers() {
    if (allQueryLayers) return allQueryLayers;
    // Find which of our target layers actually exist in the style
    var styleLayers = map.getStyle().layers.map(function(l) { return l.id; });
    allQueryLayers = clickLayers.filter(function(id) {
      return styleLayers.indexOf(id) >= 0;
    });
    // If none matched, query all layers
    if (allQueryLayers.length === 0) allQueryLayers = null;
    return allQueryLayers;
  }

  function fetchWdChunk(prefix) {
    if (wdCache[prefix]) return Promise.resolve(wdCache[prefix]);
    // Chunks are up to 45 MB: two taps, or a tap and the sheet, share a download.
    if (wdLoading[prefix]) return wdLoading[prefix];
    var url = baseUrl + 'wikidata/' + prefix + '.json';
    function attempt(n) {
      return fetch(url)
        .then(function(r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function(data) {
          wdCache[prefix] = data;
          return data;
        })
        .catch(function(err) {
          if (n < 3) {
            return new Promise(function(resolve) {
              setTimeout(function() { resolve(attempt(n + 1)); }, 300 * n);
            });
          }
          return null;
        });
    }
    return wdLoading[prefix] = attempt(1).then(function(data) {
      delete wdLoading[prefix];               // a failure (null) is asked for again
      return data;
    });
  }

  function getWdPrefix(qid) {
    var num = qid.substring(1); // strip 'Q'
    return num.length >= 2 ? num.substring(0, 2) : num + '0';
  }

  function formatNumber(n) {
    return szCompactNum(n);
  }

  // One loader and one cache for the page: the place sheet (210) and the Wiki
  // panel (410) use them too.
  map._wdCache = wdCache;
  map._fetchWdChunk = fetchWdChunk;
  map._getWdPrefix = getWdPrefix;

  function buildPopupHTML(name, wd) {
    var h = '<div style="font-family:-apple-system,system-ui,sans-serif;max-width:280px;font-size:13px;">';
    h += '<div style="font-size:16px;font-weight:600;margin-bottom:4px;">' + escapeHtml(name) + '</div>';

    if (wd.d) {
      h += '<div style="color:var(--szd-fg-2, #555);font-size:12px;margin-bottom:6px;font-style:italic;">' + escapeHtml(wd.d) + '</div>';
    }

    // Info grid
    var facts = [];
    if (wd.p) facts.push([szT('wd.population', 'Population'), formatNumber(wd.p)]);
    if (wd.a) facts.push([szT('wd.area', 'Area'), szLtr(szLocaleNum(wd.a) + ' km\u00B2')]);
    if (wd.e) facts.push([szT('wd.elevation', 'Elevation'), szLtr(szLocaleNum(wd.e) + ' m')]);
    if (wd.c) facts.push([szT('wd.country', 'Country'), wd.c]);
    if (wd.cap) facts.push([szT('wd.capital', 'Capital'), wd.cap]);
    if (wd.tz) facts.push([szT('wd.timezone', 'Timezone'), wd.tz]);

    if (facts.length > 0) {
      h += '<table style="border-collapse:collapse;width:100%;margin-bottom:6px;">';
      facts.forEach(function(f) {
        h += '<tr><td style="color:var(--szd-fg-3, #888);font-size:11px;padding:1px 8px 1px 0;white-space:nowrap;">' +
             escapeHtml(f[0]) + '</td><td style="font-size:12px;padding:1px 0;">' + escapeHtml(String(f[1])) + '</td></tr>';
      });
      h += '</table>';
    }

    if (wd.x) {
      h += '<div style="color:var(--szd-fg-2, #444);font-size:12px;line-height:1.4;border-top:1px solid var(--szd-line, #eee);padding-top:6px;">' +
           escapeHtml(wd.x) + '</div>';
    }

    if (wd.i) {
      h += '<div style="color:var(--szd-fg-3, #999);font-size:10px;margin-top:4px;">' + escapeHtml(wd.i) + '</div>';
    }

    h += '</div>';
    return h;
  }

  function escapeHtml(s) {
    var d = document.createElement('div');
    d.appendChild(document.createTextNode(s));
    return d.innerHTML;
  }

  // Build the "Directions" button used inside wiki/feature popups.
  // The other places with this button (a search pin's popup, 300
  // _szPlacePopupDOM; the place sheet, 210; the Find cards, 240) call the
  // same streetzimRouting.directionsTo, which decides where the route starts.
  function buildDirectionsButton(lat, lon, name) {
    var btn = document.createElement('button');
    btn.className = 'pin-directions';
    btn.textContent = szT('popup.directions_to_here', 'Directions to here');
    btn.style.marginTop = '8px';
    btn.addEventListener('click', function(ev) {
      if (!canRoute()) return;
      // Close the parent popup BEFORE opening directions — otherwise
      // it lingers above the route asking the user to choose
      // "Directions to here" again. Walk to the maplibregl-popup
      // ancestor and trigger its close button (preserves whatever
      // teardown maplibre wires up internally). Backup: blanket
      // close via map._closeWikidataPopup + clearAllFindMarkerPopups.
      try {
        var popEl = ev && ev.target && ev.target.closest
          ? ev.target.closest('.maplibregl-popup') : null;
        if (popEl) {
          var closer = popEl.querySelector('.maplibregl-popup-close-button');
          if (closer) closer.click();
        }
        if (typeof map._closeWikidataPopup === 'function') {
          map._closeWikidataPopup();
        }
        if (typeof _findResultsState !== 'undefined'
            && _findResultsState.markers) {
          for (var __i = 0; __i < _findResultsState.markers.length; __i++) {
            var __mm = _findResultsState.markers[__i];
            if (!__mm) continue;
            try {
              var __pp = __mm.getPopup();
              if (__pp && __pp.isOpen()) __mm.togglePopup();
            } catch (e2) {}
          }
        }
      } catch (e3) {}
      window.streetzimRouting.directionsTo(lat, lon, name || undefined);
    });
    return btn;
  }

  function canRoute() {
    return !!window.streetzimRouting && typeof window.streetzimRouting.directionsTo === 'function';
  }

  // Build a popup DOM (rather than HTML string) so we can append an
  // event-bound Directions button; buildPopupHTML has the facts.
  // `links`: the place's bundled articles, preferred first
  // (_wikiArticleLinks); the first gets the button, any others a line of
  // language links under it.
  function buildWikiPopupDOM(name, wd, lngLat, links) {
    var box = document.createElement('div');
    box.className = 'pin-popup wiki-popup';
    if (wd) {
      box.innerHTML = buildPopupHTML(name, wd);
    } else {
      var h = document.createElement('div');
      h.style.cssText = 'font-family:-apple-system,system-ui,sans-serif;font-size:14px;font-weight:600;';
      h.textContent = name;
      box.appendChild(h);
    }
    // Full bundled-article link — opens the in-ZIM wiki-article/<Title> page
    // (served by the drive SW) when this place has one.
    appendArticleLinks(box, links, null);
    if (canRoute()) {
      box.appendChild(buildDirectionsButton(lngLat.lat, lngLat.lng, name));
    }
    return box;
  }

  // Expose for the wiki sidebar (so its panel-spawned popups can use
  // the same Directions button without duplicating the routing-bridge
  // glue).
  map._buildDirectionsButton = buildDirectionsButton;
  map._buildWikiPopupDOM = buildWikiPopupDOM;

  // The article button (and, with Wikipedia packs, the "Also in" line) for
  // `links`, appended to `box`, or put before `before` when given.
  function appendArticleLinks(box, links, before) {
    var link = links && links[0];
    if (!link) return;
    var ab = document.createElement('button');
    ab.className = 'wiki-article-btn';
    // With packs, an article in another language than the map's names it.
    ab.textContent = _wikiReadLabel(link);
    ab.style.cssText = 'display:block;width:100%;margin-top:8px;padding:7px 10px;border:0;border-radius:6px;background:#2a4a7a;color:#fff;font-size:13px;font-weight:600;cursor:pointer;';
    if (WIKI_PACKS.length) ab.setAttribute('data-wiki-lang', link.lang);
    ab.addEventListener('click', function(e) {
      e.stopPropagation();
      openWikiArticle(link.title, link.prefix);
    });
    box.insertBefore(ab, before || null);
    var also = _wikiAlsoIn(links);
    if (also) box.insertBefore(also, before || null);
  }

  // Expose a closer so the find-result marker click handler can
  // dismiss the Wikidata feature popup (otherwise the two popup
  // systems accumulate when the user alternates between feature
  // clicks and find-result-marker clicks).
  map._closeWikidataPopup = function() {
    if (currentPopup) { currentPopup.remove(); currentPopup = null; }
  };

  // A tap opens one popup for the place under the finger. The rules, in
  // order: a tap on a marker (search pin, Find result) belongs to that
  // marker's own popup; while the routing panel is open a tap picks a route
  // point; the place is the named label under the tap, else the nearest one
  // within TAP_SLOP pixels (a fingertip on a POI's icon or name often misses
  // both, and the point itself sits in the gap between them); the popup
  // waits DOUBLE_TAP_MS so a double-tap zoom can cancel it; and only the
  // latest tap's popup may open or fill in (a slow Wikidata chunk used to
  // open a second popup after a later tap).
  var TAP_SLOP = 10;
  // Double-taps zoom; they must not open (or press) a popup. A tap within
  // DOUBLE_TAP_WINDOW ms and DOUBLE_TAP_DIST px of the previous one is the
  // second tap of a double-tap: it opens nothing, and the first tap's
  // popup, pending or open, is dropped. This does not depend on when the
  // zoom starts (on a slow phone that came more than 500 ms after the tap).
  // A popup waits DOUBLE_TAP_MS, MapLibre's own limit for the gap between
  // the taps of a double-tap zoom, so the second tap of any double-tap
  // comes before the popup exists (at 250-300 ms it could land on the
  // popup and press "Directions"). It is placed POPUP_GAP px away from the
  // point the finger touched (not the place's point: a tap on a POI icon
  // lands above that, where the popup's tip would be), so a late second tap
  // cannot land on it either; and a zoom within ZOOM_AFTER_TAP_MS of the tap
  // that opened it still closes it.
  var DOUBLE_TAP_MS = 500;
  var DOUBLE_TAP_WINDOW = 600;
  var DOUBLE_TAP_DIST = 30;
  var ZOOM_AFTER_TAP_MS = 1000;
  // MapLibre picks the popup's side (above, below, left or right of the
  // point) so it stays on screen; whichever it picks, the popup keeps
  // POPUP_GAP px clear of the finger. A fixed 'bottom' anchor pushed
  // popups half off the screen for taps near either edge.
  var POPUP_GAP = 40;
  var POPUP_OFFSET = {
    'top': [0, POPUP_GAP], 'top-left': [0, POPUP_GAP], 'top-right': [0, POPUP_GAP],
    'bottom': [0, -POPUP_GAP], 'bottom-left': [0, -POPUP_GAP], 'bottom-right': [0, -POPUP_GAP],
    'left': [POPUP_GAP, 0], 'right': [-POPUP_GAP, 0],
  };
  var tapSeq = 0;
  var tapTimer = null;
  var lastTap = null;         // {at, x, y, seq}
  var popupSeq = 0;           // the tap that opened currentPopup
  function cancelPendingTap() {
    if (tapTimer) { clearTimeout(tapTimer); tapTimer = null; }
  }
  function onZoomGesture() {
    if (!lastTap || Date.now() - lastTap.at > ZOOM_AFTER_TAP_MS) return;
    cancelPendingTap();
    tapSeq++;                 // a Wikidata chunk still loading must not fill it in
    if (currentPopup && popupSeq === lastTap.seq) {
      currentPopup.remove(); currentPopup = null;
    }
  }
  map.on('zoomstart', onZoomGesture);
  map.on('dblclick', onZoomGesture);

  function named(f) {
    var p = f.properties || {};
    return !!szDisplayLabelOf(p);
  }
  function tappedFeature(pt) {
    var queryOpts = {};
    var layers = getQueryLayers();
    if (layers) queryOpts.layers = layers;
    var under = map.queryRenderedFeatures(pt, queryOpts).filter(named);
    if (under.length) return under[0];
    var near = map.queryRenderedFeatures(
      [[pt.x - TAP_SLOP, pt.y - TAP_SLOP], [pt.x + TAP_SLOP, pt.y + TAP_SLOP]],
      queryOpts).filter(named);
    var best = null, bestD = Infinity;
    for (var i = 0; i < near.length; i++) {
      var g = near[i].geometry, d = TAP_SLOP * 2;   // lines, areas: behind points
      if (g && g.type === 'Point' && g.coordinates) {
        var q = map.project(g.coordinates);
        d = Math.sqrt((q.x - pt.x) * (q.x - pt.x) + (q.y - pt.y) * (q.y - pt.y));
      }
      if (d < bestD) { bestD = d; best = near[i]; }
    }
    return best;
  }

  map.on('click', function(e) {
    var target = e.originalEvent && e.originalEvent.target;
    var now = Date.now();
    var second = !!lastTap && now - lastTap.at < DOUBLE_TAP_WINDOW
      && Math.abs(e.point.x - lastTap.x) < DOUBLE_TAP_DIST
      && Math.abs(e.point.y - lastTap.y) < DOUBLE_TAP_DIST;
    var seq = ++tapSeq;
    cancelPendingTap();
    lastTap = second ? null : { at: now, x: e.point.x, y: e.point.y, seq: seq };
    // A marker's tap opens the marker's own popup; it is not the first tap
    // of a double-tap, so the next map tap must still open a popup.
    if (target && target.closest && target.closest('.maplibregl-marker')) { lastTap = null; return; }
    if (currentPopup) { currentPopup.remove(); currentPopup = null; }
    // Close find-result marker popups too — same reason as above.
    if (typeof _findResultsState !== 'undefined'
        && _findResultsState.markers) {
      for (var __k = 0; __k < _findResultsState.markers.length; __k++) {
        var __mm = _findResultsState.markers[__k];
        if (!__mm) continue;
        try {
          var __p = __mm.getPopup();
          if (__p && __p.isOpen()) __mm.togglePopup();
        } catch (e3) {}
      }
    }
    if (second) return;       // a double-tap zoom: no popup for either tap
    if (window.streetzimRouting && window.streetzimRouting.panelActive) return;
    var feat = tappedFeature(e.point);
    if (!feat) return;
    tapTimer = setTimeout(function() {
      tapTimer = null;
      if (seq !== tapSeq) return;
      var qid = feat.properties.wikidata;
      if (hasWikidata && qid && /^Q\d+$/.test(qid)) wikiPopup(e, feat, qid, seq);
      else placeLabelPopup(e, feat, seq);
    }, DOUBLE_TAP_MS);
  });

  // Other content for an open popup. It does not take the focus from where it
  // is since (part 120, popup-focus); but a focus that is in the popup goes
  // with the old content, and to the new one's first button, not to the page.
  function refillPopup(popup, content) {
    var el = popup.getElement && popup.getElement();
    var inside = !!el && el.contains(document.activeElement);
    if (popup.options) popup.options.focusAfterOpen = inside;
    popup.setDOMContent(content);
    if (popup.options) popup.options.focusAfterOpen = false;
  }

  // Where the tapped place is: its label's point; for a line or an area, the
  // point tapped. A tap on a city's name at a low zoom is kilometres off.
  function placePoint(e, feat) {
    var g = feat.geometry;
    return g && g.type === 'Point' && g.coordinates
      ? { lng: g.coordinates[0], lat: g.coordinates[1] } : e.lngLat;
  }

  // The name, the article links and Directions at once; the facts when their
  // chunk is in (seconds, the first time: nothing at all showed until then,
  // and the tap looked lost).
  function wikiPopup(e, feat, qid, seq) {
    var name = szDisplayLabelOf(feat.properties) || feat.properties.label || qid;
    var prefix = getWdPrefix(qid);
    function dom(chunk) {
      // In the map's language where its Wikipedia pack has the place (100).
      var wd = _wikiLocalFacts((chunk && chunk[qid]) ? chunk[qid] : null, qid);
      return buildWikiPopupDOM(name, wd, placePoint(e, feat), _wikiArticleLinks(qid, null));
    }
    var popup = new maplibregl.Popup({ maxWidth: '320px', offset: POPUP_OFFSET })
      .setLngLat(e.lngLat)
      .setDOMContent(dom(wdCache[prefix]));
    currentPopup = popup;
    popupSeq = seq;
    _szPopupGap(map, popup);
    popup.addTo(map);
    if (wdCache[prefix]) return;
    fetchWdChunk(prefix).then(function(chunk) {
      if (!chunk || !chunk[qid] || seq !== tapSeq || currentPopup !== popup || !popup.isOpen()) return;
      refillPopup(popup, dom(chunk));
    });
  }

  // A named place without a Wikidata popup: name, type and Directions at
  // once; on a ZIM with Overture data, then the search record's details
  // (website, phone, ...), the same popup a search result opens. Records
  // in a ZIM without Overture carry none of those, so the lookup is skipped.
  function placeLabelPopup(e, feat, seq) {
    var props = feat.properties;
    // Shown bilingual on a merged map; looked up by the local name, which
    // the search records carry.
    var name = szLabelOf(props);
    var shown = szDisplayLabelOf(props);
    var at = placePoint(e, feat), lat = at.lat, lon = at.lng;
    var kind = props.subclass || props.class || '';
    // A map without Wikidata can still have Wikipedia articles, its own or
    // a pack's: those for the label's Q-ID go above "Directions to here".
    var qid = (WIKI_PACKS.length || config.hasWikiArticles) && typeof props.wikidata === 'string'
      && /^Q\d+$/.test(props.wikidata) ? props.wikidata : null;
    function placeDOM(enrich) {
      var box = _szPlacePopupDOM(lat, lon, shown, enrich);
      if (qid) appendArticleLinks(box, _wikiArticleLinks(qid, null), box.querySelector('.pin-directions'));
      return box;
    }
    var popup = new maplibregl.Popup({ maxWidth: '320px', offset: POPUP_OFFSET })
      .setLngLat(e.lngLat)
      .setDOMContent(placeDOM({ cat: kind }));
    currentPopup = popup;
    popupSeq = seq;
    _szPopupGap(map, popup);
    popup.addTo(map);
    if (!config.hasOvertureAddresses
        || typeof window.__streetzimLookupPlace !== 'function') return;
    window.__streetzimLookupPlace(name, lat, lon).then(function(r) {
      if (!r || seq !== tapSeq || currentPopup !== popup || !popup.isOpen()) return;
      refillPopup(popup, placeDOM({
        // Overture's category, else the tile's ("copyshop"), which is
        // finer than the record's type ("shop").
        cat: r.cat || kind || r.s, subtype: r.s, ws: r.ws, p: r.p,
        soc: r.soc, brand: r.brand, wd: r.wd,
      }));
    });
  }

  // Change cursor on hover over clickable features
  map.on('mousemove', function(e) {
    // The routing panel's crosshair stays: a tap there picks a route point.
    if (window.streetzimRouting && window.streetzimRouting.panelActive) return;
    var queryOpts = {};
    var layers = getQueryLayers();
    if (layers) queryOpts.layers = layers;
    var features = map.queryRenderedFeatures(e.point, queryOpts);
    var tappable = features && features.some(function(f) {
      var p = f.properties || {};
      return !!(p.wikidata || p.name || p['name:latin']);
    });
    map.getCanvas().style.cursor = tappable ? 'pointer' : '';
  });
}

