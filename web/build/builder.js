// The language builder page (/build/): pick a region and a map language,
// and the page downloads the region's map with Wikipedia in the chosen
// languages, or adds them to your copy of the map, and saves a new ZIM.
// assembler-worker.js does the work.
//
// Recipes (recipes/index.json, recipes/<region>/<L>.json; written by
// tools/langpack/make_site.py, published by ops/langpack/publish_site.sh)
// name their files on the range proxy as "{proxy}/<archive.org item>/<file>";
// the proxy is the one the /drive/ viewer streams through, set in one place:
// /drive/preview-config.js (window.STREETZIM_PREVIEW_PROXY).
//
// Analytics: GA4 (the site's Firebase project) gets packs_start, packs_end,
// build_start, build_progress (25/50/75%), build_end, build_probe and
// build_direct (a phone's direct download: region, language, size), so we
// learn what download speeds visitors really get: region, language, sizes,
// speeds and timings, never file names. Nothing is loaded or sent before the
// visitor's first click on the page; GA is loaded with the first report. Nothing is sent when the visitor
// ticks "Don't send speed reports" (remembered: localStorage.sz_no_reports),
// on localhost, from an automated browser, with ?notrack, or with
// localStorage.sz_dev set.
(function () {
  'use strict';
  const q = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);
  // Never inside another page (firebase.json also sends frame-ancestors
  // 'none' and X-Frame-Options: DENY; nothing embeds this page, and the
  // download iframe at __dl/ is answered by the service worker without
  // them): a framed copy could start downloads the visitor cannot see.
  // Nothing below runs. Cross-Origin-Opener-Policy: same-origin also cuts a
  // page that opened this one off from it.
  let framed = true;
  try { framed = window.top !== window.self; } catch (e) { /* cross-origin parent */ }
  if (framed) {
    const p = document.createElement('p'), a = document.createElement('a');
    a.href = location.href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open it on its own';
    p.append('This page does not run inside another page. ', a, '.');
    document.body.replaceChildren(p);
    return;
  }

  // ------------------------------------------------------------ analytics
  const devSession = (() => {
    try { if (localStorage.getItem('sz_dev')) return true; } catch (e) { /* no storage */ }
    return navigator.webdriver || q.has('notrack') || /^(localhost|127\.|\[::1\])/.test(location.hostname);
  })();
  const optedOut = () => { try { return !!localStorage.getItem('sz_no_reports'); } catch (e) { return false; } };
  const env = /--/.test(location.hostname) ? 'preview' : 'live';
  let analytics = null;                // Promise<logEvent | null>, made on the first report
  const loadAnalytics = () => Promise.all([
      import('https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/11.0.2/firebase-analytics.js'),
    ]).then(([app, an]) => {
      const a = an.getAnalytics(app.initializeApp({
        apiKey: 'AIzaSyAGolk6U9X4PgPEY4VIbPvIvLE4usE5c60',
        authDomain: 'streetzim.firebaseapp.com',
        projectId: 'streetzim',
        storageBucket: 'streetzim.firebasestorage.app',
        messagingSenderId: '1056177608946',
        appId: '1:1056177608946:web:c6abf5a817f346b317986b',
        measurementId: 'G-S46FWQ9EGY',
      }));
      return (name, params) => { try { an.logEvent(a, name, Object.assign({ env }, params)); } catch (e) { /* ignore */ } };
    }).catch(() => null);
  // Keyboard activation (a click event with detail 0) of a download control
  // within 1 s of the page being ready, shown (pageshow) or of this window
  // getting focus is ignored, with "Press again to start" said and shown:
  // such a key was more likely typed for another window (a page that opened
  // this one as a popup). Focus moving between controls does not count, so
  // a screen reader's default action (focus and click at once) works the
  // first time.
  let armedAt = Infinity;
  const rearm = () => { if (armedAt !== Infinity) armedAt = performance.now(); };
  addEventListener('focus', rearm);
  addEventListener('pageshow', rearm);
  const tooSoon = (ev) => {
    if (ev.detail !== 0 || performance.now() - (armedAt === Infinity ? performance.now() : armedAt) >= 1000) return false;
    setStatus('Press again to start.', true);
    announce('Press again to start.');
    return true;
  };
  let clicked = false;                 // nothing is reported before the first click
  document.addEventListener('click', () => { clicked = true; }, { capture: true, once: true });
  const track = (name, params) => {
    if (devSession || optedOut() || !clicked) return;
    if (!analytics) analytics = loadAnalytics();
    analytics.then((log) => { if (log && !optedOut()) log(name, params); });
  };
  $('trackNote').textContent = 'Speed reports: once you press Download, choose a map file or test your speed, this page sends Google Analytics the region, the language, file sizes, download speeds and timings, never file names or anything from your files. Google Analytics also records the page address and your browser type, and sets a cookie with a random ID. Nothing is sent before you click.';
  $('noReports').checked = devSession || optedOut();
  $('noReports').disabled = devSession;
  if (devSession) $('noReportsLabel').append(' (off for this session)');
  $('noReports').onchange = () => {
    try { if ($('noReports').checked) localStorage.setItem('sz_no_reports', '1'); else localStorage.removeItem('sz_no_reports'); } catch (e) { /* no storage */ }
  };

  // ------------------------------------------------------------ state
  let index = null, region = null, entry = null, baseFile = null, running = null;
  let hiddenSince = null, hiddenMs = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') hiddenSince = performance.now();
    else if (hiddenSince !== null) { hiddenMs += performance.now() - hiddenSince; hiddenSince = null; }
  });

  // #status changes several times a second; screen readers get #milestone,
  // a live region that changes only at milestones.
  const announce = (msg) => { $('milestone').textContent = msg; };
  let statusAt = 0;
  const setStatus = (text, force) => {
    const now = performance.now();
    if (!force && now - statusAt < 1000) return;
    statusAt = now; $('status').textContent = text;
  };

  // While packs download or a build runs: keep the screen on where the
  // browser allows it, and warn before the tab is closed.
  let wakeLock = null, wakePending = false;
  const busy = () => !!running || !!packAbort;
  async function holdScreen() {
    if (!busy() || !('wakeLock' in navigator) || document.visibilityState !== 'visible' ||
        wakePending || (wakeLock && !wakeLock.released)) return;
    wakePending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (busy() && document.visibilityState === 'visible') wakeLock = lock;
      else await lock.release();
    } catch (e) { /* refused, e.g. battery saver */ }
    finally { wakePending = false; }
  }
  function releaseScreen() { if (wakeLock && !busy()) { wakeLock.release().catch(() => {}); wakeLock = null; } }
  document.addEventListener('visibilitychange', () => { if (busy() && document.visibilityState === 'visible') holdScreen(); });
  window.addEventListener('beforeunload', (e) => { if (busy()) { e.preventDefault(); e.returnValue = ''; } });
  const fmtMB = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(0) + ' MB');
  const fmtMB1 = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB');
  // progress numbers: MB, one decimal under 10 MB, KB under 1 MB, GB over 1 GB
  const fmtB = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e7 ? (b / 1e6).toFixed(0) + ' MB'
    : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.round(b / 1e3) + ' KB');
  const fmtSpeed = (bps) => (bps > 0 ? ` · ${(bps / 1e6).toFixed(1)} MB/s` : '');
  const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  // Every string a build job shows, in one place (the page is localized
  // later from here).
  const T = {
    preparing: 'Preparing…',
    plan: (got, total) => `Loading the build plan… ${fmtB(got)}` + (total ? ` of ${fmtB(total)}` : ''),
    checking: (got, total, bps) => `Checking Wikipedia packs: ${fmtB(got)} of ${fmtB(total)}` + fmtSpeed(bps),
    connecting: (title) => `Connecting to the ${title} map…`,
    map: (got, total, bps, left) => `Downloading the map: ${fmtB(got)} of ${fmtB(total)}` + fmtSpeed(bps)
      + (left > 0 ? ` · about ${fmtDur(left)} left` : ''),
    copying: (done, total) => `Building from your copy: ${fmtB(done)} of ${fmtB(total)}`,
    finishing: (done, total) => `Finishing the file: ${fmtB(done)} of ${fmtB(total)}`,
    packs: (got, total, bps) => `Downloading Wikipedia: ${fmtB(got)} of ${fmtB(total)}` + fmtSpeed(bps),
    verifying: 'Verifying…',
    saving: (saved, total) => 'Saving…' + (saved > 0 ? ` ${fmtB(saved)} of ${fmtB(total)}` : ''),
    waiting: (s, got, total) => `Waiting for the connection… ${s < 120 ? Math.round(s) + ' s' : Math.round(s / 60) + ' min'} without data`
      + ` (it keeps trying for 30 min); ${fmtB(got)} of ${fmtB(total)} so far`,
    elapsed: (s) => `${fmtClock(s)} so far — keep this tab open`,
    // the busy button: what is going on, in a word, and how far
    button: (phase, frac) => ({ prepare: 'Preparing…', plan: 'Preparing…', check: 'Checking…', copy: 'Building…',
                                finishing: 'Finishing…', verify: 'Verifying…', saving: 'Saving…' }[phase] || 'Downloading…')
      + (frac > 0 ? ` ${Math.floor(frac * 100)}%` : ''),
    note: (text, note) => (note ? `${text} — ${note}` : text),
    phases: { plan: 'Loading the build plan.', check: 'Checking the Wikipedia packs.', map: 'Downloading the map.',
              packs: 'Downloading Wikipedia.', copy: 'Building the file from your copy.', finishing: 'Finishing the file.',
              verify: 'Verifying the file.',
              saving: 'Saving the file.' },
  };
  // The job panel: shown within the click's own task (before anything is
  // fetched), one progress bar for the whole job, the phase in words and
  // numbers, and a clock that moves every second while work goes on.
  const job = { on: false, t0: 0, phase: '', btn: null, btnText: '', tick: null };
  function jobStart(btn) {
    job.on = true; job.t0 = performance.now(); job.phase = '';
    if (job.btn && job.btn !== btn) jobButton(false);
    job.btn = btn; job.btnText = btn.textContent;
    jobButton(true);
    $('job').hidden = false;
    try { $('job').scrollIntoView({ block: 'nearest' }); } catch (e) { /* old browsers */ }
    jobFrac = 0; jobPending = null;
    jobShow('prepare', T.preparing, null);
    jobFlush();                                  // within the click, not a frame later
    clearInterval(job.tick);
    job.tick = setInterval(jobTick, 1000);
  }
  // The busy button keeps its focus (a disabled one would drop it to the
  // page): aria-disabled, and its click is ignored while a job runs.
  function jobButton(busy) {
    const b = job.btn;
    if (!b) return;
    b.classList.toggle('busy', busy);
    if (busy) { b.disabled = false; b.setAttribute('aria-disabled', 'true'); b.setAttribute('aria-busy', 'true'); b.textContent = T.preparing; }
    else { b.textContent = job.btnText; b.removeAttribute('aria-busy'); b.removeAttribute('aria-disabled'); }
  }
  // What the panel should show; written to the page at most once a frame
  // (progress can come thousands of times a second). The bar never goes
  // back, and neither does the phase.
  const PHASES = ['prepare', 'plan', 'check', 'map', 'copy', 'packs', 'finishing', 'verify', 'saving'];
  let jobPending = null, jobFrame = 0, jobFrac = 0;
  function jobShow(phase, line, frac) {
    if (!job.on) return;
    if (job.phase && PHASES.indexOf(phase) < PHASES.indexOf(job.phase)) phase = job.phase;
    if (phase !== job.phase && T.phases[phase]) announce(T.phases[phase]);   // milestones only, for screen readers
    job.phase = phase;
    if (frac != null && isFinite(frac)) jobFrac = Math.max(jobFrac, Math.min(1, frac));
    jobPending = { phase, line, frac: frac == null || !isFinite(frac) ? null : jobFrac };
    if (!jobFrame) jobFrame = requestAnimationFrame(jobFlush);
  }
  function jobFlush() {
    jobFrame = 0;
    const v = jobPending;
    if (!v || !job.on) return;
    jobPending = null;
    $('job').dataset.phase = v.phase;
    if ($('phase').textContent !== v.line) $('phase').textContent = v.line;
    const pr = $('prog');
    if (v.frac == null) pr.removeAttribute('value');
    else if (+pr.getAttribute('value') !== v.frac) pr.value = v.frac;
    if (job.btn) {
      const label = T.button(v.phase, v.frac || 0);
      if (job.btn.textContent !== label) job.btn.textContent = label;
    }
    jobTick();
  }
  function jobTick() { if (job.on) $('elapsed').textContent = T.elapsed((performance.now() - job.t0) / 1000); }
  function jobEnd(done) {
    job.on = false; clearInterval(job.tick);
    if (jobFrame) { cancelAnimationFrame(jobFrame); jobFrame = 0; }
    jobPending = null;
    jobButton(false);
    if (done) { $('prog').value = 1; $('phase').textContent = ''; $('elapsed').textContent = ''; }
    else $('job').hidden = true;
    checkReady();
  }
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  // "{proxy}/item/file" -> the configured range proxy; any other URL as is.
  // The build worker (build/build-config.js) when one is set, else the
  // preview's proxy (/drive/preview-config.js).
  const PROXY = String(window.STREETZIM_BUILD_PROXY || window.STREETZIM_PREVIEW_PROXY || '').replace(/\/+$/, '');
  const viaProxy = (u) => {
    if (typeof u !== 'string' || !u.startsWith('{proxy}')) return u;
    if (!PROXY) throw new Error('downloads are switched off on this site (no range proxy)');
    return PROXY + u.slice('{proxy}'.length);
  };

  // "Preview in browser": /drive/ streams a language version from the build
  // worker, the torrent's webseed URL, which it accepts only on
  // STREETZIM_MERGED_ORIGIN (/drive/preview-config.js) at exactly this path.
  const MERGED_ORIGIN = (() => {
    try {
      const o = new URL(String(window.STREETZIM_MERGED_ORIGIN || ''));
      return /^https?:$/.test(o.protocol) ? o.origin : '';
    } catch (e) { return ''; }
  })();
  const MERGED_PATH_RE = /^\/merged\/[a-z0-9-]+\/[a-z]{2,3}(?:-[a-z0-9]+)?\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]+\.zim$/;
  const mergedUrl = (url) => {
    if (!MERGED_ORIGIN || typeof url !== 'string') return null;
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    if (u.origin !== MERGED_ORIGIN || url !== u.origin + u.pathname || !MERGED_PATH_RE.test(u.pathname)) return null;
    return url;
  };
  const previewHref = (url) => (mergedUrl(url) ? '/drive/?zim=' + encodeURIComponent(url) : null);

  // On a phone or tablet, Download is the same file as one ordinary download
  // from the build worker (the entry's webseed URL): the browser's own
  // downloads keep going when the visitor switches apps or the screen goes
  // off, and can pick up where they stopped. A file built in the page stops
  // when the phone pauses the page (Firefox on Android stops the service
  // worker that streams it). ?inbrowser=1 builds in the page anyway;
  // ?direct=1 downloads directly on any device.
  const phone = () => /Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) || (isWebKit && navigator.maxTouchPoints > 1);
  const directUrl = (m) => (m && !q.has('inbrowser') && (q.get('direct') === '1' || phone()) ? mergedUrl(m.webseed) : null);

  async function getJSON(url, onBytes) {
    let r;
    try { r = await fetch(url, { cache: 'no-cache' }); } catch (e) { throw new Error('no connection (' + (e.message || e) + ')'); }
    if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
    // read in pieces to say how much has come (a recipe is 10-15 MB)
    if (onBytes && r.body && r.body.getReader) {
      const reader = r.body.getReader(), parts = [];
      let n = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); n += value.length; onBytes(n);
        }
      } catch (e) { throw new Error('no connection (' + (e.message || e) + ')'); }
      const all = new Uint8Array(n);
      let o = 0;
      for (const x of parts) { all.set(x, o); o += x.length; }
      try { return JSON.parse(new TextDecoder().decode(all)); } catch (e) { throw new Error('the file is damaged'); }
    }
    try { return await r.json(); } catch (e) { throw new Error('the file is damaged'); }
  }

  async function load() {
    // No recipes published yet (no index, or an empty one): say so; the
    // controls stay disabled.
    try { index = await getJSON('recipes/index.json'); } catch (e) { if (e.status !== 404) throw e; index = { regions: [] }; }
    if (!Array.isArray(index.regions) || !index.regions.length) {
      $('notice').textContent = 'No maps yet: none can be built in another language here so far. Come back later.';
      return;
    }
    for (const reg of index.regions) {
      try {
        if (reg.probe) reg.probe.url = viaProxy(reg.probe.url);
        if (reg.base && reg.base.url) reg.base.url = viaProxy(reg.base.url);
      } catch (e) { $('notice').textContent = e.message; reg.probe = null; delete reg.base.url; }
    }
    // ?photo=1: only the maps with search with a photo (index.json "photo_search")
    if (q.get('photo') === '1' && index.regions.some((r) => r.photo_search)) {
      index.regions = index.regions.filter((r) => r.photo_search);
    }
    index.regions.sort((a, b) => a.title.localeCompare(b.title));
    const sel = $('region');
    sel.innerHTML = '';
    for (const reg of index.regions) sel.add(new Option(reg.title, reg.id));
    const want = q.get('region');
    if (want && !index.regions.some((r) => r.id === want)) {
      $('notice').textContent = `No such region: “${want}”. Pick one from the list.`;
    } else if (want) sel.value = want;
    sel.onchange = () => { $('notice').textContent = ''; pickRegion(); };
    pickRegion();
    // ?go=1 (a download link): the language is chosen and the Download
    // button shown and highlighted, not focused (a page that opened ours
    // as a popup could otherwise catch a typing visitor's Enter); one click
    // starts it. Nothing starts without a click, so another site cannot
    // start a download by linking or redirecting here.
    if (q.get('go') === '1' && region && entry && region.menu.some((m) => m.lang === q.get('lang'))) {
      const u = new URL(location.href); u.searchParams.delete('go');
      history.replaceState(null, '', u);
      $('goHint').hidden = false;
      $('oneclick').classList.add('attention');
      $('oneclick').scrollIntoView({ block: 'center' });
    }
    armedAt = performance.now();
    // The connection check waits for a sign of a person on the page (a
    // pointer, a key, a touch, a wheel; not 'scroll', which the page's own
    // scrollIntoView fires): a page opened by a redirect from another site
    // fetches nothing by itself.
    const human = ['pointermove', 'pointerdown', 'keydown', 'touchstart', 'wheel'];
    const onHuman = () => { human.forEach((t) => removeEventListener(t, onHuman, true)); measureSpeed(false); };
    human.forEach((t) => addEventListener(t, onHuman, { capture: true, passive: true }));
  }

  // The language the visitor asked for, in the address or by choosing one
  // here. It stays when another region is chosen, also after a region that
  // does not have it.
  let chosenLang = q.get('lang');

  function pickRegion() {
    region = index.regions.find((r) => r.id === $('region').value);
    if (!region) { $('notice').textContent = 'No such region. Pick one from the list.'; return; }
    const b = region.base;
    $('baseInfo').innerHTML = '';
    const a = document.createElement('a');
    a.href = b.download; a.textContent = b.file; a.rel = 'noopener';
    $('baseInfo').append('Open your copy of ', a, ` (${fmtMB(b.size)}): only Wikipedia is downloaded, and the page checks that it is the right file.`);
    if (region.photo_search) $('baseInfo').append(' This map has search with a photo: the camera button in its search box reads a sign.');
    // A newer map is on the map page (index.json "newer", web/generate.py): these recipes are
    // for the one before it until ship_packs.sh publishes new ones; a copy of the newer one
    // is not this file.
    if (typeof region.newer === 'string' && region.newer)
      $('baseInfo').append(` This page still builds from that version; the newer ${region.newer} on the map page gets its languages soon.`);
    // The language list as a download page: one link per language. A link
    // opens ?region=&lang=&go=1, which starts at once; clicked here it
    // starts in place.
    $('dlHead').textContent = `${region.title}: every language`;
    const dl = $('downloads');
    dl.innerHTML = '';
    for (const m of region.menu) {
      const li = document.createElement('li');
      const a2 = document.createElement('a');
      a2.href = `?region=${encodeURIComponent(region.id)}&lang=${encodeURIComponent(m.lang)}&go=1`;
      a2.textContent = `${pickerName(m.lang, m.label)}: ${region.title}`;
      a2.onclick = (ev) => {
        if (running || tooSoon(ev)) { ev.preventDefault(); return; }    // one build at a time
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button) return;
        ev.preventDefault();
        chosenLang = $('lang').value = m.lang; pickLang();
        start();
      };
      const meta = document.createElement('span');
      meta.className = 'dim';
      const wiki = m.packs.map((p) => langName(p.lang, p.label.replace(/ Wikipedia$/, ''))).join(' + ');
      meta.textContent = `${m.label} · ${fmtMB(m.size)} · ${wiki} Wikipedia`;
      li.append(a2, meta);
      // The same file straight from the build worker, where a click here
      // builds it in the page (desktops; a tablet asking for the desktop site).
      const dUrl = mergedUrl(m.webseed);
      if (dUrl && !directUrl(m)) {
        const d = document.createElement('a');
        d.href = dUrl; d.textContent = 'Direct download'; d.className = 'direct';
        d.title = `${pickerName(m.lang, m.label)}: ${region.title}, downloaded by your browser from the build server (it can resume; not checked in this page)`;
        d.onclick = (ev) => {
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button) return;
          ev.preventDefault();
          if (running || tooSoon(ev)) return;
          chosenLang = $('lang').value = m.lang; pickLang();
          startDirect(dUrl, false);
        };
        li.append(d);
      }
      // The same file as a torrent (lang_torrents.py): byte for byte what
      // this page builds, downloaded by a torrent client from the build
      // worker and from anyone seeding it.
      if (typeof m.torrent === 'string' && /^recipes\/[a-z0-9-]+\/[a-z]{2,3}(-[a-z0-9]+)?\.torrent$/.test(m.torrent)) {
        const t = document.createElement('a');
        t.href = m.torrent; t.textContent = 'Torrent'; t.className = 'torrent';
        t.setAttribute('download', `${m.file_name || m.lang}.torrent`);
        t.title = `${pickerName(m.lang, m.label)}: ${region.title} as a torrent (the same file)`;
        li.append(t);
        // ... and the same file in the browser, streamed by /drive/ from the
        // torrent's webseed (the entry's "webseed"; from its segment index
        // for entries published before that field)
        const show = (href) => {
          const v = document.createElement('a');
          v.href = href; v.textContent = 'Preview in browser'; v.className = 'preview';
          v.target = '_blank'; v.rel = 'noopener';
          v.title = `${pickerName(m.lang, m.label)}: ${region.title}, streamed in this browser (nothing to download first)`;
          li.append(v);
        };
        const href = previewHref(m.webseed);
        if (href) show(href);
        else if (MERGED_ORIGIN && m.webseed === undefined) {
          const shown = region;
          getJSON(m.torrent.replace(/\.torrent$/, '.ws.json'))
            .then((ix) => {
              const h = previewHref(ix && ix.webseed);
              if (!h || region !== shown) return;
              m.webseed = ix.webseed; show(h);
              if (entry === m) showWay();        // Download can now be the direct one
            })
            .catch(() => {});
        }
      }
      dl.append(li);
    }
    const sel = $('lang');
    sel.innerHTML = '';
    for (const m of region.menu) sel.add(new Option(pickerName(m.lang, m.label), m.lang));
    const has = (l) => region.menu.some((m) => m.lang === l);
    const want = has(chosenLang) ? chosenLang : browserLangs().find(has);
    if (want) sel.value = want;
    sel.onchange = () => { chosenLang = sel.value; pickLang(); };
    pickLang();
  }

  // The browser's languages in the codes the maps are listed under:
  // Norwegian browsers say nb or nn, Filipino ones fil (CLDR_CODES in
  // tools/gen_geofabrik_languages.py).
  const LANG_ALIAS = { nb: 'no', nn: 'no', fil: 'tl', gsw: 'de' };
  function browserLangs() {
    const out = [];
    for (const l of navigator.languages || []) {
      const code = l.split('-')[0].toLowerCase();
      out.push(code);
      if (LANG_ALIAS[code]) out.push(LANG_ALIAS[code]);
    }
    return out;
  }

  function pickLang() {
    entry = region.menu.find((m) => m.lang === $('lang').value);
    try {                            // the address names what is shown (a reload or a shared link shows it again)
      const u = new URL(location.href);
      u.searchParams.set('region', region.id); u.searchParams.set('lang', entry.lang);
      if (u.href !== location.href) history.replaceState(null, '', u);
    } catch (e) { /* history unavailable */ }
    if (/^Could not load the recipe/.test($('notice').textContent)) $('notice').textContent = '';
    const ul = $('packs');
    ul.innerHTML = '';
    for (const p of entry.packs) {
      const li = document.createElement('li');
      li.textContent = `${langName(p.lang, p.label.replace(/ Wikipedia$/, ''))} Wikipedia: ${p.articles.toLocaleString()} articles`;
      ul.append(li);
    }
    const nothingNew = entry.packs.every((p) => p.in_base);
    const name = langName(entry.lang, entry.label);
    $('total').textContent = nothingNew
      ? `The same ${region.title} map with its map language set to ${name}.`
      : `The ${region.title} map in ${name}, with Wikipedia in:`;
    $('oneclick').textContent = `Download ${name} ${region.title} (${fmtMB(entry.size)})`;
    // the file's name says which viewer it carries (recipe2.py: <name>_<date>.v<code>), the
    // code the map's About shows: what was downloaded can be told apart before it is opened
    const fname = `${entry.file_name || entry.name}.zim`;
    const code = (/\.v([0-9a-f]{8})\.zim$/.exec(fname) || [])[1];
    $('fileName').textContent = fname;
    $('fileMeta').textContent = `${fmtMB(entry.size)}` + (code ? ` · map viewer ${code} (its About shows the same code)` : '');
    $('directWhy').hidden = true;
    showWay();
    showEstimate();
    $('haveBaseSummary').textContent = nothingNew
      ? `Already have the ${region.title} map? Use it, with nothing else to download`
      : `Already have the ${region.title} map? Use it and download only ${fmtMB(entry.download_bytes)}`;
    $('go').textContent = `Build ${name} ${region.title} from my copy`;
    // The recipe (10-15 MB) is fetched when it is needed (Build, or a copy
    // of the map to check), not on every change of language.
    checkBase();
  }

  // What Download does for this entry: the direct download, or a build here
  // (during a build in the page, whichever way it started, "keep this tab
  // open" shows).
  function showWay() {
    if (running) { $('keepOpen').hidden = false; $('directNote').hidden = true; return; }
    const direct = !!directUrl(entry);
    $('howBuilt').textContent = direct ? 'It downloads like any other file.'
      : 'Your browser builds the file as it downloads, checks every byte, and saves it like any other download.';
    $('keepOpen').hidden = direct; $('directNote').hidden = !direct;
    $('inBrowser').href = `?region=${encodeURIComponent(region.id)}&lang=${encodeURIComponent(entry.lang)}&inbrowser=1`;
  }

  $('baseFile').onchange = () => {
    baseFile = $('baseFile').files[0] || null;
    checkBase();
  };

  // ------------------------------------------------------------ base check
  // Before anything is downloaded or saved, the visitor's map file must be
  // the one the recipe was made from: same size, same ZIM UUID (header bytes
  // 8-24), and the SHA-256 of its first and last 16 MiB chunks as listed in
  // the recipe. The worker still checks every other chunk as it reads it.
  let baseOk = false, baseSeq = 0;
  const baseVerdicts = new Map();      // file+recipe base -> true | message
  async function verifyBase(file, b) {
    const wrong = `This isn't the right ${region.title} map file (a different version, or damaged). Download it again from the link above.`;
    if (file.size !== b.size) return wrong;
    const head = new Uint8Array(await file.slice(0, 24).arrayBuffer());
    if (head.length < 24 || head[0] !== 0x5a || head[1] !== 0x49 || head[2] !== 0x4d || head[3] !== 0x04) return wrong;
    if (b.uuid && hex(head.subarray(8, 24)) !== b.uuid.replace(/-/g, '').toLowerCase()) return wrong;
    const n = b.sha256.length;
    for (const k of n > 1 ? [0, n - 1] : [0]) {
      const a = k * b.chunk;
      const buf = new Uint8Array(await file.slice(a, Math.min(a + b.chunk, b.size)).arrayBuffer());
      // the viewer slots and the base's checksum are hashed zeroed (b.mask):
      // a copy one viewer patch older or newer is still the right file
      for (const [off, len] of b.mask || []) {
        const lo = Math.max(off, a), hi = Math.min(off + len, a + buf.length);
        if (lo < hi) buf.fill(0, lo - a, hi - a);
      }
      if (hex(await crypto.subtle.digest('SHA-256', buf)) !== b.sha256[k]) return wrong;
    }
    return true;
  }
  async function checkBase() {
    const seq = ++baseSeq;
    const out = $('baseCheck');
    baseOk = false; out.className = ''; out.textContent = '';
    checkReady();
    if (!baseFile || !entry || !region) return;
    const file = baseFile;
    let verdict;
    if (file.size !== region.base.size) verdict = await verifyBase(file, region.base);
    else {
      out.textContent = 'Checking the file…';
      let b = null;
      const want = entry, bytes = $('baseProgress');
      try { b = (await recipeFor(entry, (n) => { if (seq === baseSeq) bytes.textContent = T.plan(n, want.recipe_bytes); })).base; } catch (e) { verdict = `Could not load the recipe for ${langName(entry.lang, entry.label)} (${e.message || e}). Try again later.`; }
      if (b) {
        const key = [file.name, file.size, file.lastModified, b.file, b.size, b.uuid, b.sha256[0], b.sha256[b.sha256.length - 1]].join('|');
        try {
          if (!baseVerdicts.has(key)) baseVerdicts.set(key, await verifyBase(file, b));
          verdict = baseVerdicts.get(key);
        } catch (e) { verdict = `Could not read the file (${e.message || e}). Open it again.`; }
      }
    }
    if (seq !== baseSeq) return;     // a newer file or language took over
    $('baseProgress').textContent = '';
    if (verdict === true) { baseOk = true; out.className = 'ok'; out.textContent = '✓ right file'; }
    else { out.className = 'bad'; out.textContent = verdict; }
    checkReady();
    ensurePacks();
  }

  // ------------------------------------------------------------ packs
  // The language's packs (and its search pack) are not downloaded ahead
  // any more: the worker streams them during the build in verified 16 MiB
  // chunks, like the base, so no pack is ever held whole in memory. Before
  // Build is enabled the page checks that every pack is there and is the
  // one the recipe names: the first chunk the build needs from it is
  // downloaded and checked against the recipe's SHA-256 (fetcher.js: stall
  // timeout, resume, retries), so a missing or replaced pack stops the
  // visitor before any save target is opened or any byte is written. That
  // chunk is kept (one per pack) and moved to the worker at Build, so the
  // check downloads nothing twice.
  // Range requests come from fetcher.js (shared with the worker): 30 s stall
  // timeout, resume from the first missing byte, laggards asked again,
  // backoff retries.
  const { FetchError, newNet, pct, fetchRetrying } = self.SZFetch;
  const PART = 4 * 1048576;            // range request size for the pack checks
  const PARALLEL = 4;                  // pack range requests in flight
  const langName = (() => {
    let dn = null;
    try { dn = new Intl.DisplayNames(['en'], { type: 'language' }); } catch (e) { /* old browser */ }
    return (code, fallback) => { try { const n = dn && dn.of(code); if (n && n !== code) return n; } catch (e) { /* unknown code */ } return fallback || code; };
  })();
  // A language as the language picker and the download list show it: its
  // own name (the recipe's label, "Ελληνικά") and, when that differs, its
  // name in the visitor's language ("Griechisch" for a German browser,
  // "Greek" for an English one): a visitor finds their language whatever
  // language this page is in.
  const pickerName = (() => {
    let dn = null;
    try { dn = new Intl.DisplayNames([...(navigator.languages || []), 'en'], { type: 'language' }); } catch (e) { /* old browser */ }
    return (code, own) => {
      let mine = '';
      try { mine = (dn && dn.of(code)) || ''; } catch (e) { /* unknown code */ }
      if (!mine || mine === code) mine = langName(code, own);
      if (!own || own === code) return mine;
      return own.toLowerCase() === mine.toLowerCase() ? own : `${own} (${mine})`;
    };
  })();
  const packName = (id) => {
    if (id === 'search') return 'the search index';      // the entry's search pack (Kiwix's search)
    const m = entry && entry.packs.find((p) => p.lang === id);
    return langName(id, m ? m.label.replace(/ Wikipedia$/, '') : id) + ' Wikipedia';
  };
  let net = newNet();
  let packsOk = false, packSeq = 0, packAbort = null;

  // Chunk k of a pack: downloaded in PART-sized ranges, PARALLEL at a
  // time, and checked against the recipe; a chunk that does not match is
  // downloaded once more before giving up. A range that fails for good stops
  // the other ranges in flight.
  async function checkChunk(p, k, outer, onProgress) {
    const ac = new AbortController();
    const stop = () => ac.abort();
    outer.addEventListener('abort', stop, { once: true });
    try {
      const a0 = k * p.chunk, b0 = Math.min(a0 + p.chunk, p.size);
      const out = new Uint8Array(b0 - a0);
      let got = 0;
      const bump = (n) => { got += n; onProgress(got, null); };
      for (let pass = 0; ; pass++) {
        const parts = [];
        for (let a = a0; a < b0; a += PART) parts.push([a, Math.min(a + PART, b0)]);
        let next = 0;
        const lane = async () => {
          while (next < parts.length) {
            const [a, b] = parts[next++];
            await fetchRetrying(p.url, out, a0, a, b, p.size, ac.signal, net, bump, (note) => onProgress(got, note));
          }
        };
        await Promise.all(Array.from({ length: Math.min(PARALLEL, parts.length) }, () => lane().catch((e) => { ac.abort(); throw e; })));
        if (hex(await crypto.subtle.digest('SHA-256', out)) === p.sha256[k]) return out;
        if (pass >= 1) throw new FetchError('it arrived damaged twice (it does not match its checksum)', true);
        net.hash_retries++;
        got = 0; onProgress(got, 'a piece arrived damaged; downloading it again');
      }
    } finally { ac.abort(); outer.removeEventListener('abort', stop); }
  }
  // The first chunk of pack `id` that the recipe reads.
  const firstChunk = (rec, id) => {
    let k = Infinity;
    for (const s of rec.segments) if (s.src === 'pack' && s.pack === id) k = Math.min(k, Math.floor(s.off / rec.packs[id].chunk));
    return k === Infinity ? 0 : k;
  };
  // Checked chunks waiting for the build: [url, size, chunk, its SHA-256] -> bytes
  const packSeeds = new Map();
  const seedKey = (p, k) => [p.url, p.size, k, p.sha256[k]].join('|');
  // Resolves true once every pack of the language is there and matches the
  // recipe (the first chunk the build needs; false if one could not be had,
  // or a newer call took over). Without force it waits for a right base file
  // (the "build from my copy" path).
  async function ensurePacks(force, onAgg) {
    if (!force && running) return false;   // a build's own download is running; leave it
    const seq = ++packSeq;
    if (packAbort) packAbort.abort();
    packAbort = null; packsOk = false;
    releaseScreen();
    const out = $('packStatus');
    out.className = ''; out.textContent = '';
    $('packRetry').hidden = true;
    checkReady();
    if ((!baseOk && !force) || !entry) return false;
    let rec;
    try { rec = await recipeFor(entry); } catch (e) { return false; }   // #notice says why
    if (seq !== packSeq) return false;
    const ids = Object.keys(rec.packs);
    const keep = new Set(ids.map((id) => seedKey(rec.packs[id], firstChunk(rec, id))));
    for (const k of [...packSeeds.keys()]) if (!keep.has(k)) packSeeds.delete(k);   // only this language's chunks stay
    const t0 = performance.now();
    net = newNet();
    const evBase = { region: region.id, lang: entry.lang, packs: ids.join(','), download_mb: Math.round((entry.download_bytes || 0) / 1e6) };
    const ac = packAbort = new AbortController();
    if (ids.length) track('packs_start', evBase);
    // the chunks to check, in bytes: the progress says how far it is
    const chunkLen = (p, k) => Math.min(p.chunk, p.size - k * p.chunk);
    const todo = ids.filter((id) => !packSeeds.has(seedKey(rec.packs[id], firstChunk(rec, id))));
    if (todo.length) holdScreen();
    const total = todo.reduce((t, id) => t + chunkLen(rec.packs[id], firstChunk(rec, id)), 0);
    let before = 0, high = 0, note = null;
    // never back (a damaged chunk is downloaded again from 0); a retry's note stays 15 s
    const showAgg = (got, why) => {
      if (why) note = { text: why, at: performance.now() };
      high = Math.max(high, before + got);
      const bps = net.ms ? net.bytes / (net.ms / 1000) : 0;
      const n = note && performance.now() - note.at < 15000 ? note.text : null;
      if (onAgg) onAgg(high, total, bps, n);
      else out.textContent = T.note(T.checking(high, total, bps), n);
    };
    try {
      for (const id of todo) {
        const p = rec.packs[id], name = packName(id);
        const k = firstChunk(rec, id), key = seedKey(p, k);
        showAgg(0);
        const buf = await checkChunk(p, k, ac.signal, (got, why) => showAgg(got, why ? `${name}: ${why}` : null))
          .catch((e) => { e.pack = name; throw e; });
        before += chunkLen(p, k);
        if (seq !== packSeq) return false;     // the language changed meanwhile
        packSeeds.set(key, { k, buf });
      }
    } catch (e) {
      if (seq !== packSeq || e.name === 'AbortError') return false;
      packAbort = null;
      releaseScreen();
      out.className = 'bad';
      out.textContent = /HTTP 40[34]|HTTP 410/.test(e.message)
        ? `${e.pack} isn't available right now (${e.message}). Nothing was saved. Try again later.`
        : `Could not check ${e.pack || 'the language pack'}: ${e.message}. Nothing was saved. Try again.`;
      announce(out.textContent);
      $('packRetry').hidden = false;
      track('packs_end', Object.assign({}, evBase, netParams(), { outcome: /damaged/.test(e.message) ? 'hash_mismatch' : 'error', secs: Math.round((performance.now() - t0) / 1000) }));
      return false;
    }
    if (seq !== packSeq) return false;
    packAbort = null;
    releaseScreen();
    if (ids.length) track('packs_end', Object.assign({}, evBase, netParams(), { outcome: 'ok', secs: Math.round((performance.now() - t0) / 1000) }));
    packsOk = true;
    const wiki = ids.filter((id) => id !== 'search');
    if (onAgg) out.textContent = '';                 // a build under way: its panel says it
    else {
      out.className = 'ok';
      out.textContent = wiki.length ? `✓ ${wiki.map(packName).join(', ')}${ids.includes('search') ? ' and the search index' : ''} ready: ${fmtMB(entry.download_bytes || 0)} to download with the map` : '';
    }
    checkReady();
    return true;
  }
  $('packRetry').onclick = () => { if (running) return; if (baseOk) ensurePacks(); else build('net'); };

  function netParams() {
    return { net_mb: +(net.bytes / 1e6).toFixed(1), net_mbps_avg: net.ms ? +(net.bytes / 1e6 / (net.ms / 1000)).toFixed(2) : null,
             net_mbps_p10: pct(net.mbps, 0.1), ttfb_ms_p50: pct(net.ttfb, 0.5), retries: net.retries, resets: net.resets,
             slow_retries: net.slow_retries, hash_retries: net.hash_retries, requests: net.requests };
  }

  function checkReady() {
    for (const [id, ok] of [['go', baseOk && packsOk && region && entry], ['oneclick', region && entry]]) {
      const b = $(id);
      if (job.on && b === job.btn) b.disabled = false;           // busy: aria-disabled, keeps its focus
      else b.disabled = !ok || !!running;
    }
    for (const id of ['region', 'lang', 'baseFile']) $(id).disabled = !!running;
  }

  // The recipe of the chosen language; fetched once per language.
  const recipes = new Map();
  // onBytes(got): how much of the recipe has come (every caller waiting
  // for the same fetch hears it).
  const recipeListeners = new Map();
  function recipeFor(e, onBytes) {
    if (onBytes) {
      if (!recipeListeners.has(e.recipe)) recipeListeners.set(e.recipe, new Set());
      recipeListeners.get(e.recipe).add(onBytes);
    }
    if (!recipes.has(e.recipe)) {
      const p = getJSON(e.recipe, (n) => { for (const f of recipeListeners.get(e.recipe) || []) f(n); }).then((r) => {
        for (const pk of Object.values(r.packs || {})) pk.url = viaProxy(pk.url);
        return r;
      });
      p.catch(() => recipes.delete(e.recipe));     // a later try fetches it again
      p.finally(() => recipeListeners.delete(e.recipe)).catch(() => {});
      recipes.set(e.recipe, p);
    }
    return recipes.get(e.recipe);
  }

  // ------------------------------------------------------------ sinks
  // A streamed download that stopped once is not tried again in this tab.
  const swFailedBefore = () => { try { return !!sessionStorage.getItem('sz_sw_failed'); } catch (e) { return false; } };
  const swFailed = () => { try { sessionStorage.setItem('sz_sw_failed', '1'); } catch (e) { /* no storage */ } };
  const within = (p, ms) => Promise.race([p, new Promise((r, j) => setTimeout(() => j(new Error('timed out')), ms))]);

  const SW_VERSION = 6;                // the sw.js protocol this page speaks
  const controllerChange = (ms) => new Promise((r) => { navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }); setTimeout(r, ms); });
  // {v, busy} from a service worker; null if it does not answer (an old one).
  function swStatus(w) {
    return new Promise((r) => {
      if (!w) { r(null); return; }
      const ch = new MessageChannel();
      const t = setTimeout(() => r(null), 1000);
      ch.port1.onmessage = (e) => { clearTimeout(t); r(e.data); };
      w.postMessage({ type: 'status' }, [ch.port2]);
    });
  }
  // The service worker that streams downloads, or null when it cannot be had
  // (no support, a failed registration, private modes): then OPFS is used.
  // A newer sw.js waits until the running one has no download in progress.
  async function swController() {
    if (!('serviceWorker' in navigator)) return null;
    try {
      const reg = await within(navigator.serviceWorker.register('sw.js', { scope: './' }), 10000);
      await within(navigator.serviceWorker.ready, 10000);
      const inst = reg.installing;
      if (inst) await new Promise((r) => { inst.addEventListener('statechange', () => { if (inst.state !== 'installing') r(); }); setTimeout(r, 5000); });
      if (reg.waiting) {
        const st = await swStatus(reg.active);
        if (!st || !st.busy) { const changed = controllerChange(3000); reg.waiting.postMessage({ type: 'skipWaiting' }); await changed; }
      }
      if (!navigator.serviceWorker.controller) await controllerChange(3000);
      return navigator.serviceWorker.controller;
    } catch (e) {
      console.warn('service worker unavailable, saving through browser storage instead:', e);
      return null;
    }
  }

  // The best place to write to, in the design doc's order: File System
  // Access (Chrome, Edge on a desktop); a service-worker streamed download
  // (Firefox, Chrome on Android); browser storage (OPFS) and then a save
  // step (Safari and every iOS browser, which are WebKit, and wherever the
  // stream cannot be had).
  const isWebKit = /Apple/.test(navigator.vendor || '');
  // A device with little memory (navigator.deviceMemory <= 4 GB; phones and
  // tablets when the browser does not say; ?lowmem) downloads 2 chunks of
  // the map at a time instead of 4-6, and the service worker holds 16 MiB
  // of the download instead of 64 MiB.
  const lowMem = q.has('lowmem') || (navigator.deviceMemory ? navigator.deviceMemory <= 4
    : /iPhone|iPad|iPod|Android|Mobile/.test(navigator.userAgent) || (isWebKit && navigator.maxTouchPoints > 1));
  const MEM = lowMem ? { window: [2, 2], hwm: 16 * 1048576 } : { window: [4, 6], hwm: 64 * 1048576 };
  // A streamed download through the service worker. Resolves with the sink
  // once the browser has asked for the download ('started'), or null if it
  // did not within 10 s (a browser that blocks a download the visitor did
  // not click for; the page then offers a "Start download" button) or the
  // service worker cannot be had.
  async function streamSink(ctl, fileName, size) {
    const ch = new MessageChannel();
    const id = Math.random().toString(36).slice(2);
    let started;
    const isStarted = new Promise((r) => { started = r; });
    const ok = new Promise((r) => {
      ch.port1.onmessage = (e) => { if (e.data.type === 'registered') r(e.data.v); else if (e.data.type === 'started') started(true); };
    });
    ctl.postMessage({ type: 'register', id, filename: fileName, size, hwm: MEM.hwm }, [ch.port2]);
    const v = await within(ok, 5000).catch(() => null);
    if (v !== SW_VERSION) { ch.port1.onmessage = null; ch.port1.close(); return null; }
    const ifr = document.createElement('iframe');
    ifr.hidden = true; ifr.title = 'download'; ifr.src = '__dl/' + encodeURIComponent(id);
    document.body.append(ifr);
    if (!await within(isStarted, 10000).catch(() => false)) {
      ch.port1.postMessage({ type: 'error', reason: 'not started' });    // the service worker forgets it
      ch.port1.onmessage = null; ch.port1.close(); ifr.remove();
      return { blocked: true };
    }
    ch.port1.onmessage = null;
    // Messages to the service worker keep the browser from stopping it
    // while the download runs (Firefox stops idle ones after 30 s).
    const keepalive = setInterval(() => { const c = navigator.serviceWorker.controller; if (c) c.postMessage({ type: 'keepalive' }); }, 10000);
    return { sink: 'sw', port: ch.port1, transfer: [ch.port1], cleanup: (ok) => {
      clearInterval(keepalive);
      if (!ok) {
        try { ch.port1.postMessage({ type: 'error', reason: 'build stopped' }); } catch (e) { /* transferred */ }
      }
      setTimeout(() => ifr.remove(), ok ? 5000 : 0);
    } };
  }
  // Why browser storage cannot take `size` bytes, or null if it can.
  async function opfsRoomError(size) {
    if (!navigator.storage || !navigator.storage.getDirectory) return 'this browser cannot save a file this large. Chrome or Edge on a desktop works best';
    let room = null;
    try { const est = await navigator.storage.estimate(); if (est.quota) room = est.quota - (est.usage || 0); } catch (e) { /* unknown */ }
    if (room !== null && room < size) return `your browser lets this site store ${fmtMB(room)}, and the file needs ${fmtMB(size)}. Free up disk space, or use Chrome or Edge on a desktop`;
    return null;
  }
  const willUseOpfs = () => isWebKit || swFailedBefore() || !('serviceWorker' in navigator);
  async function opfsSink(fileName, size) {
    const err = await opfsRoomError(size);
    if (err) throw new Error(err);
    const storageName = 'job-' + hex(crypto.getRandomValues(new Uint8Array(16))) + '.zim';
    let unlock = () => {};
    if (navigator.locks) {
      // The lock covers the gaps before the worker opens its file and
      // after it closes it, while the file is still marked unfinished.
      await new Promise((resolve, reject) => {
        navigator.locks.request(opfsKey(storageName), () => new Promise((release) => {
          unlock = release;
          resolve();
        })).catch(reject);
      });
    }
    opfsState(storageName, { name: fileName, state: 'building' });
    return { sink: 'opfs', storageName, transfer: [], cleanup: async (ok) => {
      try {
        if (!ok) {
          try { await (await opfsDir(false)).removeEntry(storageName); }
          catch (e) { if (e.name !== 'NotFoundError') return; } // Leave metadata for a later cleanup.
          opfsState(storageName, null);
        }
      } finally { unlock(); }
    } };
  }
  // Where to write. picker: File System Access when the browser has it (the
  // "build from my copy" path, from a click); the one-click path does not
  // ask where to save. A blocked streamed download is offered again behind
  // a "Start download" button (a click is a user gesture); if it is blocked
  // again, browser storage is used.
  async function prepareSink(fileName, size, picker) {
    if (picker && window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({ suggestedName: fileName, types: [{ description: 'ZIM file', accept: { 'application/octet-stream': ['.zim'] } }] });
      return { sink: 'fsa', handle, transfer: [] };
    }
    const ctl = isWebKit || swFailedBefore() ? null : await swController();
    if (ctl) {
      let got = await streamSink(ctl, fileName, size);
      if (got && got.blocked) {
        setStatus('Your browser did not start the download by itself.', true);
        announce('Your browser did not start the download by itself. Press Start download.');
        got = await new Promise((resolve) => {
          const b = $('startDl');
          b.hidden = false; b.disabled = false; b.focus();
          b.onclick = async (ev) => { if (tooSoon(ev)) return; b.disabled = true; resolve(await streamSink(ctl, fileName, size)); };
        });
        $('startDl').hidden = true;
      }
      if (got && !got.blocked) return got;
    }
    return opfsSink(fileName, size);
  }

  // ------------------------------------------------------------ browser storage (OPFS)
  // A file built into browser storage (folder lab-build/) is offered with a
  // Save link. Its browser-private name is unique to this attempt and
  // its download name comes from the recipe. Older copies use the
  // download name on disk and keep their original localStorage entry.
  const OPFS_DIR = 'lab-build';
  const opfsDir = async (create) => (await navigator.storage.getDirectory()).getDirectoryHandle(OPFS_DIR, { create: !!create });
  const opfsKey = (name) => 'sz_lab_opfs:' + name;
  const oldOpfsStates = () => { try { return JSON.parse(localStorage.getItem('sz_lab_opfs')) || {}; } catch (e) { return {}; } };
  const opfsState = (name, entry) => {
    try {
      if (entry) localStorage.setItem(opfsKey(name), JSON.stringify(entry));
      else localStorage.removeItem(opfsKey(name));
    } catch (e) { /* no storage */ }
  };
  const readOpfsState = (name) => {
    try { return JSON.parse(localStorage.getItem(opfsKey(name))); } catch (e) { return null; }
  };
  async function offerSave(storageName, name, earlier) {
    const dir = await opfsDir();
    const f = await (await dir.getFileHandle(storageName)).getFile();
    if (earlier && running) return;
    const box = $('save');
    box.innerHTML = ''; box.hidden = false;
    const head = document.createElement('p');
    head.textContent = earlier ? `A file built earlier is still in this browser's storage: ${name} (${fmtMB(f.size)}).`
      : 'One more step: save the file to your device.';
    const a = document.createElement('a');
    a.id = 'saveLink'; a.className = 'button'; a.href = URL.createObjectURL(f); a.download = name;
    a.textContent = `Save ${name} (${fmtMB(f.size)})`;
    const del = document.createElement('button');
    del.id = 'dropCopy'; del.className = 'secondary'; del.textContent = "Delete the browser's copy";
    const note = document.createElement('p');
    note.className = 'dim'; note.hidden = true;
    note.textContent = `When your browser shows the download as finished, delete the browser's copy to free ${fmtMB(f.size)}.`;
    a.onclick = () => { note.hidden = false; $('after').hidden = false; announce('Saving the file. When the download has finished, delete the browser\'s copy.'); };
    del.onclick = async () => {
      del.disabled = true;
      try { await dir.removeEntry(storageName); } catch (e) { if (e.name !== 'NotFoundError') { del.disabled = false; note.hidden = false; note.textContent = 'Could not delete it yet (' + (e.message || e) + '). Try again in a moment.'; return; } }
      URL.revokeObjectURL(a.href);
      opfsState(storageName, null);
      if (box.contains(del)) {
        box.textContent = "The browser's copy is deleted.";
        tidyBrowserStorage();
      }
    };
    const row = document.createElement('p');
    row.append(a, ' ', del);
    box.append(head, row, note);
  }
  // On load: offer finished files again (Save / Delete), whether or not Save
  // was clicked — a cancelled download looks the same as a finished one, so
  // only the Delete button removes a finished file. Reclaim incomplete
  // attempts only when we can prove their owner is gone.
  async function tidyBrowserStorage() {
    if (!navigator.storage || !navigator.storage.getDirectory) return;
    let dir;
    try { dir = await opfsDir(false); } catch (e) { return; }    // nothing built here yet
    const legacy = oldOpfsStates();
    try {
      for await (const [name, h] of dir.entries()) {
        if (h.kind !== 'file') continue;
        if (legacy[name] === 'ready' || legacy[name] === 'saved') {
          if (!running) await offerSave(name, name, true).catch(() => {});
        } else if (/^job-[0-9a-f]{32}\.zim$/.test(name)) {
          const recover = async (canRemove) => {
            const entry = readOpfsState(name);
            if (entry && entry.state === 'ready') {
              if (!running) await offerSave(name, entry.name, true).catch(() => {});
            } else if (canRemove && entry && entry.state === 'building') {
              try { await dir.removeEntry(name); opfsState(name, null); } catch (e) { /* in use */ }
            }
          };
          if (navigator.locks) {
            await navigator.locks.request(opfsKey(name), { ifAvailable: true }, (lock) => lock ? recover(true) : undefined);
          } else await recover(false);
        } else if (!running) {
          // An unfinished build under an older builder's naming: those
          // builders deleted these at start-up and nothing else will. A file
          // another tab is still writing refuses removal.
          try { await dir.removeEntry(name); } catch (e) { /* in use */ }
        }
      }
    } catch (e) { /* no directory iteration in this browser */ }
  }

  // ------------------------------------------------------------ build
  // ------------------------------------------------------------ build
  // Two ways in (on a phone, one click is the direct download above). One
  // click (#oneclick, a download link, ?go=1): packs, then
  // the base map downloaded through the range proxy as it is needed, and the
  // file goes to the browser's downloads (no save dialog). "Build from my
  // copy" (#go): the visitor's own base file and, where the browser has
  // one, a save dialog. Both claim the running slot before their first
  // await, so a double click cannot start a second build.
  $('go').onclick = () => { if (!running && !$('go').disabled) build('file'); };
  $('oneclick').onclick = (ev) => { if (!running && !$('oneclick').disabled && !tooSoon(ev)) start(); };
  function start() { const url = directUrl(entry); if (url) startDirect(url, true); else build('net'); }

  // The browser's own download of the whole file from the build worker
  // (nothing runs in this page, so leaving it changes nothing), once the
  // worker says it can serve it: a HEAD, which it answers after its daily
  // meter, the version's index and the subrequest fit, without fetching the
  // map. Otherwise (over its budget, switched off, the version out of date,
  // no answer in 4 s) the page builds the file here (fallback; a desktop's
  // "Direct download" says why and stops). Taps while one is being checked,
  // and for 5 s after a download started, are ignored: a double tap must not
  // start two downloads of a few GB.
  let directBusy = false, directAt = -1e9;
  async function startDirect(url, fallback) {
    if (directBusy || performance.now() - directAt < 5000) return;
    directBusy = true;
    const m = entry;
    let why = null;
    try {
      const r = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined });
      if (!r.ok) why = `the build server answered ${r.status}`;
    } catch (e) { why = e && e.name === 'TimeoutError' ? 'the build server did not answer' : 'the build server could not be reached'; }
    directBusy = false;
    if (entry !== m || running) return;          // the visitor moved on
    if (why) {
      $('directWhy').hidden = false;
      $('directWhy').textContent = `The direct download is not available right now (${why}). ` +
        (fallback ? 'This page builds the file instead: keep it open and in front until it finishes.' : 'Use Download above, or try again later.');
      track('build_direct', { region: region.id, lang: m.lang, size_mb: Math.round(m.size / 1e6), ok: 0 });
      if (fallback) build('net');
      return;
    }
    directAt = performance.now();
    const a = document.createElement('a');
    a.href = url; a.rel = 'noopener';
    document.body.append(a); a.click(); a.remove();
    $('oneclick').classList.remove('attention'); $('goHint').hidden = true;
    $('save').hidden = true; $('directWhy').hidden = true;
    setStatus(`Downloading ${m.file_name || m.name}.zim (${fmtMB(m.size)}) in your browser: if it asks, accept the download, then look in its downloads. ` +
      'You can switch apps or turn the screen off; if the download stops, retry it there.', true);
    announce($('status').textContent);
    $('after').hidden = false;
    track('build_direct', { region: region.id, lang: m.lang, size_mb: Math.round(m.size / 1e6), ok: 1 });
  }

  // The base map's URL on the range proxy: index.json's base.url, else made
  // from base.download (https://archive.org/download/<item>/<file>) and the
  // proxy that serves the packs.
  function baseUrlFor(reg, recipe) {
    if (reg.base.url) return reg.base.url;
    const m = /^https:\/\/archive\.org\/download\/([^/]+)\/([^/?#]+)$/.exec(reg.base.download || '');
    const via = Object.values(recipe.packs).map((p) => p.url).concat(reg.probe ? [reg.probe.url] : []).find(Boolean);
    if (!m || !via) return null;
    return new URL(via).origin + '/' + m[1] + '/' + m[2];
  }
  const fmtDur = (s) => (s < 90 ? 'a minute' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);

  async function build(mode) {
    if (running) return;
    running = { starting: true, mode };
    showWay();
    $('oneclick').classList.remove('attention');
    // Visible at once, before anything is fetched: the button busy, the job panel.
    jobStart(mode === 'file' ? $('go') : $('oneclick'));
    setStatus('', true);
    const resources = { worker: null, sink: null, ok: false };
    let completed = false;
    try { completed = !!(await buildJob(mode, resources)); }
    catch (e) {                      // nothing may leave the page busy
      setStatus('Stopped: ' + (e && e.message || e), true);
      announce($('status').textContent);
    } finally {
      try {
        if (resources.worker) resources.worker.terminate();
        if (resources.sink && resources.sink.cleanup) await resources.sink.cleanup(resources.ok);
      } finally {
        running = null;
        releaseScreen();
        jobEnd(completed);
        showWay();
      }
    }
  }

  async function buildJob(mode, resources) {
    checkReady();                    // locks region, language and file too
    $('save').hidden = true; $('after').hidden = true;
    holdScreen();
    let recipe, fileName, sinkInfo = null, baseUrl = null;
    const notStarted = (msg) => {
      setStatus('Not started: ' + msg, true); announce($('status').textContent);
    };
    // The whole job's progress (one bar): from the network, what the recipe,
    // the pack checks and the build download, of all of it; from a copy, the
    // recipe and the file written.
    const planTotal = entry.recipe_bytes || 0;
    const netTotal = planTotal + (mode === 'net' ? region.base.size : 0) + (entry.download_bytes || 0);
    let planGot = 0, checkGot = 0;
    try {
      recipe = await recipeFor(entry, (n) => {
        planGot = n;
        jobShow('plan', T.plan(n, planTotal), mode === 'net' && planTotal ? n / netTotal : null);
      });
    } catch (e) { notStarted(`could not load the recipe for ${langName(entry.lang, entry.label)} (${e.message || e}). Try again later.`); return; }
    planGot = planGot || planTotal;
    fileName = `${recipe.file_name || recipe.name}.zim`;
    if (mode === 'file') {
      try { resources.sink = sinkInfo = await prepareSink(fileName, recipe.size, true); }
      catch (e) { notStarted(e.name === 'AbortError' ? 'no place to save the file was chosen.' : (e.message || e)); return; }
    } else {
      baseUrl = baseUrlFor(region, recipe);
      if (!baseUrl) { notStarted(`the ${region.title} map cannot be downloaded from here yet. Download the map file, then use "Already have the map?".`); return; }
      // Browser storage must have room before anything is downloaded.
      const room = willUseOpfs() ? await opfsRoomError(recipe.size) : null;
      if (room) { notStarted(room + '.'); return; }
      jobShow('check', T.checking(0, 0, 0), planGot / netTotal);
      if (!await ensurePacks(true, (got, total, bps, why) => {
        checkGot = got;
        jobShow('check', T.note(T.checking(got, total, bps), why), (planGot + got) / netTotal);
      })) {  // #packStatus says why
        setStatus('Not started: Wikipedia could not be downloaded (see above). Nothing was saved.', true);
        return;
      }
    }
    const packs = Object.keys(recipe.packs).join(',');
    const t0 = performance.now();
    hiddenMs = 0; hiddenSince = document.visibilityState === 'hidden' ? performance.now() : null;
    const base = { region: region.id, lang: entry.lang, packs, mode, size_mb: Math.round(recipe.size / 1e6),
                   download_mb: Math.round((mode === 'net' ? recipe.base.size : 0) / 1e6 + entry.download_bytes / 1e6),
                   sink: sinkInfo ? sinkInfo.sink : 'pending' };
    track('build_start', base);
    const worker = resources.worker = new Worker('assembler-worker.js?v=6');
    running = { worker, base, t0, sent: new Set(), mode };
    checkReady();
    if (mode === 'net') jobShow('map', T.connecting(region.title), (planGot + checkGot) / netTotal);
    else jobShow('copy', T.copying(0, recipe.size), 0);
    let note = null;
    let settled = false;
    const result = await new Promise((resolve) => {
      const finish = (result) => { settled = true; resolve(result); };
      worker.onmessage = async (e) => {
        const d = e.data;
        if (d.type === 'need-sink') {
          // The base's first chunk and UUID are checked: now open the download.
          try { sinkInfo = await prepareSink(fileName, recipe.size, false); }
          catch (err) { finish({ ok: false, outcome: 'no_sink', error: err.message || String(err) }); return; }
          if (settled) {
            if (sinkInfo.cleanup) await sinkInfo.cleanup(false);
            return;
          }
          resources.sink = sinkInfo;
          base.sink = sinkInfo.sink;
          try {
            worker.postMessage({ cmd: 'sink', sink: sinkInfo.sink, handle: sinkInfo.handle, port: sinkInfo.port,
                                 storageName: sinkInfo.storageName }, sinkInfo.transfer);
          } catch (err) { finish({ ok: false, outcome: 'error', error: err.message || String(err) }); }
        } else if (d.type === 'note') {
          note = { text: d.text, at: performance.now() };
        } else if (d.type === 'progress') {
          const { written, size, ms, closing } = d;
          window.__szProgress = d;                   // the last one, and the worker's phases, for the page's tests
          const plog = window.__szPhaseLog || (window.__szPhaseLog = []);
          if (plog[plog.length - 1] !== d.phase) plog.push(d.phase);
          // the phase the worker is in, in words and numbers; the bar: the whole job
          const got = d.base ? d.base.got : 0, bps = d.base ? d.base.bps : 0;
          const frac = mode === 'net' ? (planGot + checkGot + got) / netTotal : written / size;
          let phase, text;
          if (closing || d.phase === 'saving') { phase = 'saving'; text = T.saving(d.saved || 0, size); }
          else if (d.phase === 'verify') { phase = 'verify'; text = T.verifying; }
          else if (d.phase === 'finishing') { phase = 'finishing'; text = T.finishing(written, size); }
          else if (d.waiting) { phase = job.phase || 'map'; text = T.waiting(d.waiting / 1000, got, d.base ? d.base.size : size); }
          else if (d.phase === 'packs' && d.packs && d.packs.size) { phase = 'packs'; text = T.packs(d.packs.got, d.packs.size, bps); }
          else if (mode === 'net' && d.map && d.map.size) {
            // Speed over the last 30 s; time left from the average since the
            // first byte (the proxy's speed swings too much for the former).
            const avg = d.base.avg || bps;
            phase = 'map';
            text = d.map.got ? T.map(d.map.got, d.map.size, bps, avg > 0 && ms > 20000 ? (d.base.size - got) / avg : 0)
              : T.connecting(region.title);
          } else { phase = 'copy'; text = T.copying(written, size); }
          if (note && performance.now() - note.at < 15000 && !d.waiting) text += ` (${note.text})`;
          jobShow(phase, text, frac);
          for (const p of [25, 50, 75]) {
            if (written / size * 100 >= p && !running.sent.has(p)) {
              running.sent.add(p);
              announce(`Building: ${p}% done.`);
              track('build_progress', Object.assign({}, base, { pct: p, elapsed_s: Math.round(ms / 1000) }));
            }
          }
        } else if (d.type === 'done') finish(d.result);
      };
      worker.onerror = (e) => finish({ ok: false, outcome: 'error', error: 'worker: ' + e.message });
      // The worker streams the packs itself (recipe.packs[id].url). The
      // chunk each pack's check downloaded moves to it (no copy, in both
      // modes); a later build from the same page downloads it again.
      const seeds = {}, moved = [];
      for (const id of Object.keys(recipe.packs)) {
        const key = seedKey(recipe.packs[id], firstChunk(recipe, id)), sd = packSeeds.get(key);
        if (sd) { seeds[id] = sd; moved.push(sd.buf.buffer); packSeeds.delete(key); }
      }
      worker.postMessage({ cmd: 'run', proto: 7, recipe, baseFile: mode === 'file' ? baseFile : null, baseUrl, mem: MEM,
                           packBytes: entry.download_bytes, seeds,
                           sink: sinkInfo ? sinkInfo.sink : 'later', handle: sinkInfo && sinkInfo.handle,
                           port: sinkInfo && sinkInfo.port, storageName: sinkInfo && sinkInfo.storageName }, (sinkInfo ? sinkInfo.transfer : []).concat(moved));
    });
    worker.terminate();
    resources.worker = null;
    $('startDl').hidden = true;
    if (mode === 'net') { $('packStatus').textContent = ''; $('packStatus').className = ''; }
    resources.ok = result.ok;
    // Only a watchdog (not the visitor cancelling) moves this tab to OPFS.
    if (result.outcome === 'download_stopped' && result.watchdog) swFailed();
    if (hiddenSince !== null) { hiddenMs += performance.now() - hiddenSince; hiddenSince = performance.now(); }
    const rn = result.net || {};
    track('build_end', Object.assign({}, base, netParams(), {
      outcome: result.outcome, secs: Math.round((performance.now() - t0) / 1000), mbps_total: result.mbps_total,
      local_mbps: rn.local_mbps, base_mbps: rn.base_mbps, base_stream_mbps_avg: rn.base_stream_mbps_avg,
      base_stream_mbps_p10: rn.base_stream_mbps_p10, base_ttfb_ms_p50: rn.base_ttfb_p50,
      base_retries: rn.base_retries, base_slow_retries: rn.base_slow_retries, base_resets: rn.base_resets,
      hidden_s: Math.round(hiddenMs / 1000), hash_ok: result.ok ? 1 : 0 }));
    if (result.ok) {
      const secs = Math.round(result.ms / 1000);
      const tail = ` ${fmtMB(result.size)} in ${secs < 120 ? secs + ' s' : fmtDur(secs)}` +
        (rn.base_mbps ? ` (map downloaded at ${rn.base_mbps} MB/s)` : '') + `. MD5 (as md5sum prints it): ${result.file_md5}`;
      if (sinkInfo.sink === 'opfs') {
        opfsState(sinkInfo.storageName, { name: fileName, state: 'ready' });
        setStatus('Done and verified; one more step: save it.' + tail, true);
        announce('Done and verified. One more step: save the file.');
        await offerSave(sinkInfo.storageName, fileName, false);
      } else {                         // saved (or, streamed, being saved by the browser)
        setStatus((sinkInfo.sink === 'sw' ? 'Done and verified. Your browser has the whole file and is finishing the download; look in your downloads.'
          : 'Done and verified. The file is saved.') + tail, true);
        announce($('status').textContent.replace(/ MD5.*$/, ''));
        $('after').hidden = false;
      }
    } else {
      // The worker discarded what it wrote; File System Access leaves the
      // empty file the save dialog created, which goes too.
      if (sinkInfo && sinkInfo.sink === 'fsa') {
        try { const f = await sinkInfo.handle.getFile(); if (f.size === 0 && sinkInfo.handle.remove) await sinkInfo.handle.remove(); } catch (e) { /* keep it */ }
      }
      setStatus(result.outcome === 'download_stopped' ? 'Stopped. The download stopped — try again (Chrome or Edge on a desktop works best).'
        : result.outcome === 'base_download' ? `Stopped: could not download the ${region.title} map (${result.error}). ` +
          (sinkInfo ? 'The download was cancelled; ' : 'Nothing was saved; ') +
          (/nothing arrived/.test(result.error) ? 'try again when the connection is back.' : 'try again later.')
        : result.outcome === 'wrong_base' && mode === 'net' ? `Stopped: the ${region.title} map on the server is not the one this language was made for (${result.error}). Nothing was saved. Try again later.`
        : result.outcome === 'pack_download' ? `Stopped: could not download Wikipedia (${result.error}). ` +
          (sinkInfo ? 'The download was cancelled; ' : 'Nothing was saved; ') + 'try again later.'
        : result.outcome === 'no_sink' ? 'Not started: ' + result.error
        : 'Stopped: ' + result.error, true);
      announce($('status').textContent);
    }
    return result.ok;
  }


  window.addEventListener('pagehide', () => {
    if (!running || !running.base) return;
    track('build_end', Object.assign({}, running.base, netParams(), { outcome: 'abandoned',
      secs: Math.round((performance.now() - running.t0) / 1000) }));
  });

  // ------------------------------------------------------------ speed and estimate
  // A short check of the connection once someone is on the page (4 ranges of
  // 512 KiB in parallel from the region's probe file, as the build downloads
  // 4 at a time; nothing is reported), so the time a download takes can be
  // shown before the click. "Test my download speed" measures 4 x 2 MiB and
  // reports it. During a build the real speed replaces the estimate.
  let speedBps = null, speedState = 'none';
  async function measureSpeed(manual) {
    const p = region && region.probe;
    if (!p || document.visibilityState !== 'visible' && !manual) return null;
    const part = manual ? 2 * 1048576 : 512 * 1024;
    speedState = 'measuring'; showEstimate();
    const t = performance.now();
    const one = async () => {
      const start = Math.floor(Math.random() * Math.max(1, (p.size - part) / 65536)) * 65536;
      const t1 = performance.now();
      const r = await fetch(p.url, { headers: { Range: `bytes=${start}-${start + part - 1}` }, cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined });
      const ttfb = performance.now() - t1;
      // A server that ignores the range answers 200 with the whole map, and
      // four of those at once are gigabytes: look before reading.
      if (r.status !== 206) {
        if (r.body) r.body.cancel().catch(() => {});
        throw new Error('HTTP ' + r.status);
      }
      const n = (await r.arrayBuffer()).byteLength;
      if (n !== part) throw new Error(`${n} of ${part} bytes`);
      return { n, ttfb };
    };
    let res;
    try { res = await Promise.all([one(), one(), one(), one()]); } catch (e) { speedState = 'failed'; showEstimate(); return null; }
    const secs = (performance.now() - t) / 1000;
    speedBps = res.reduce((a, r) => a + r.n, 0) / secs;
    speedState = 'done'; showEstimate();
    return { mbps: +(speedBps / 1e6).toFixed(2), ttfb: Math.round(res.reduce((a, r) => a + r.ttfb, 0) / res.length) };
  }
  function showEstimate() {
    if (!entry) return;
    $('estimate').textContent = speedState === 'measuring' ? 'Checking your connection…'
      : speedState === 'done' ? `About ${fmtDur(entry.size / speedBps)} at your connection's speed now (${(speedBps / 1e6).toFixed(1)} MB/s).`
      : speedState === 'failed' ? "Could not check your connection's speed."
      : `About ${fmtDur(entry.size / 1e6)} at 1 MB/s, ${fmtDur(entry.size / 1e7)} at 10 MB/s.`;
  }
  $('probe').onclick = async () => {
    if (!region || !region.probe) return;
    $('probeOut').textContent = 'Testing…';
    const r = await measureSpeed(true);
    $('probeOut').textContent = r ? `About ${r.mbps} MB/s with 4 downloads at once (first byte after ${r.ttfb} ms).` : 'The test failed.';
    track('build_probe', { region: region.id, mbps: r && r.mbps, ttfb_ms: r && r.ttfb, ok: r ? 1 : 0 });
  };

  load().catch((e) => { $('notice').textContent = 'Could not load the list of maps (' + (e.message || e) + '). Try again later.'; });
  tidyBrowserStorage();
})();
