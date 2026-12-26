#!/bin/bash
# ops split, stage 1: this file lives in ops/ and a symlink at its old path
# runs it; the paths below assume that path (and so do pgrep and the locks).
# Started directly (ops/..., or from inside ops/), it re-runs by the old path.
if [ ! -L "$0" ] && _ops_real="$(readlink -f "$0" 2>/dev/null)"; then
  case "$_ops_real" in
    */ops/*) _ops_old="${_ops_real%/ops/*}/${_ops_real##*/ops/}"
             if [ -L "$_ops_old" ]; then exec bash "$_ops_old" "$@"; fi ;;
  esac
fi
unset _ops_real _ops_old
# KIWIX SEARCH GATE (2026-10-02): cloud/validate_zim.py now fails, at error
# severity, a ZIM whose Kiwix suggestions or full-text hits do not open
# (kiwix_search_links). Every --xapian=builder ZIM built from 2026-05-08 to
# 2026-10-02 is one: its Xapian documents point at s/<n>, which was never
# written. An in-place viewer patch of such a ZIM can never pass this script's
# validate gate; it needs a full rewrite that mends it:
#   cloud/swap_viewer_rust.py SRC DST --rebuild-search --rebuild-xapian --tmp DIR
# (plus whatever this script passes; docs/search-prefix-locality.md "Kiwix's
# own search"). This script's behaviour is unchanged on purpose: it does not
# add those flags (they rewrite the search data and take a big tmp dir).
# STREETZIM_KIWIX_SEARCH_WARN=1 downgrades the check to a warning, only for a
# deliberate re-gate of an unmended ZIM. ops/docs/viewer-rollout.md.
# Roll the current resources/viewer into every live region, SMALLEST FIRST,
# then re-upload. What this ships: the low-zoom lake layer (f78011a) and the
# chip fallback distance fix (fb85341).
#
# Why in-place patch, not repackage: the viewer sits in fixed uncompressed
# slots (cloud/viewer_slots.py), so patch_viewer_inplace.py is a seek+write
# +checksum -- 2.6 s on a 1.2 GB ZIM vs hours for a repack. It does NOT
# shrink the upload: archive.org has no partial update, so the whole file
# still ships. Upload is the entire cost of this rollout.
#
# The work list is a DATA FILE (rollout-viewer.tsv), not a here-doc in this
# script: bash reads a running script incrementally, so editing this file
# mid-run corrupts the run. Regenerate/reorder the TSV instead; this script
# re-reads it before every region.
#
# Columns: id <TAB> zim <TAB> search-term <TAB> bytes
#
# Per region: patch -> validate -> markers -> gates -> upload.
# A region that fails any step is recorded and SKIPPED; the run continues.
# The patch is in place, so a failed gate leaves a patched-but-unshipped
# local file -- that is fine, the next run re-patches it (idempotent: the
# slot is overwritten wholesale, never appended).
set -uo pipefail
cd /storage/streetzim
export TMPDIR=/storage/streetzim/tmp
export LD_LIBRARY_PATH=/storage/streetzim/.browser-libs/ex/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}
export CHROME_PATH="${CHROME_PATH:-/home/ot/.cache/ms-playwright/chromium-1217/chrome-linux64/chrome}"
PY=/storage/streetzim/venv-linux/bin/python3
NODE=/storage/streetzim/.browser-libs/node-v20.18.1-linux-x64/bin/node
KS=$(readlink -f /storage/streetzim/tools/kiwix-tools_*/kiwix-serve)
LOG=/storage/streetzim/rollout-viewer.log
TSV=/storage/streetzim/rollout-viewer.tsv
DONE=/storage/streetzim/rollout-viewer-status.tsv
LOCK=/storage/streetzim/.retrofit-upload.lock
OV=9611; KW=9612

log(){ echo "[$(TZ=America/Los_Angeles date '+%Y-%m-%d %H:%M:%S %Z')] $*" | tee -a "$LOG"; }
# A row names the viewer it is about (its code, SZ_VIEWER_BUILD): a region
# shipped by an earlier rollout still needs this one.
row(){ printf "%s\t%s\t%s\t%s\t%s\n" "$1" "$2" "$3" "$(date -Iseconds)" "$VIEWER" >> "$DONE"; }
[ -f "$DONE" ] || printf "id\tstatus\tzim\tfinished\tviewer\n" > "$DONE"

# Same marker set the europe queue gates on, minus the build-only checks.
markers(){ "$PY" - "$1" <<'PYEOF'
import sys
from libzim.reader import Archive
a = Archive(sys.argv[1])
idx = bytes(a.get_entry_by_path("index.html").get_item().content)
plc = bytes(a.get_entry_by_path("places.html").get_item().content)
checks = {
    "safe-area shim":  b"Kiwix iOS safe-area shim" in idx,
    "popup z-index 4": b".maplibregl-popup { z-index: 4; }" in idx,
    "chip touch-act":  b"touch-action: pan-x;" in idx,
    "popup gap":       b"_szPopupGap" in idx,
    "no diag panel":   b"sz-chip-diag" not in idx and b"sz-safearea-diag" not in idx,
    # What this rollout exists to deliver -- assert both, or a region can
    # ship a 400 MB upload that changed nothing.
    "lakes layer":     b"water-lowzoom" in idx and b"_SZ_LAKES" in idx,
    "chip nearest":    b"_ranked.sort" in idx,
    # The 2026-10-18 search-fix rollout: a tap on a city frames it with the
    # keyboard up (300-search.js _szFitAdminBox). Without it a run started
    # from an unmerged viewer would ship every region unchanged.
    "search fit":      b"_szFitAdminBox" in idx,
    # The 2026-10-21 core-language viewer: UI tables for every core language,
    # inlined compressed (runtime.js szTableFrom), right-to-left UI
    # (SZ_RTL_LANGS) and place labels by rank (_SZ_PLACE_SORT).
    "core ui tables":  b"function szTableFrom" in idx and b"function szTableFrom" in plc,
    "rtl ui":          b"SZ_RTL_LANGS" in idx and b"SZ_RTL_LANGS" in plc,
    "label priority":  b"_SZ_PLACE_SORT" in idx,
    # 2026-10-22: exits and on-ramps told apart by the road classes (600 szLinkKind)
    "ramp cues":       b"szLinkKind" in idx,
    "slot marker idx": b"SZVSLOT1:index.html" in idx,
    "slot marker plc": b"SZVSLOT1:places.html" in plc,
    "archive check":   a.check(),
}
for k, v in checks.items(): print(f"    {k:18s} {v}")
sys.exit(0 if all(checks.values()) else 1)
PYEOF
}

gate(){  # $1=zim $2=term
  local Z=$1 TERM=$2 B G="" VW q c up=0 i MH
  B=$(basename "$Z" .zim)
  if ss -ltn 2>/dev/null | grep -q ":$OV "; then log "  port $OV busy — NOT a geometry failure"; return 1; fi
  setsid nohup "$KS" --port "$OV" "$Z" > "$TMPDIR/rv-$B.log" 2>&1 < /dev/null &
  for i in $(seq 1 150); do sleep 2
    [ "$(curl -s -m 8 -o /dev/null -w '%{http_code}' "http://localhost:$OV/content/$B/index.html")" = 200 ] && { up=1; break; }
  done
  if [ "$up" != 1 ]; then
    log "  kiwix-serve never came up — NOT a geometry failure"
    for q in $(pgrep -x kiwix-serve); do c=$(tr '\0' ' ' < /proc/$q/cmdline); case "$c" in *"--port $OV"*) kill $q;; esac; done
    return 1
  fi
  for VW in 320 390 430; do
    ZIM_ORIGIN="http://localhost:$OV/content/$B" VW=$VW timeout 400 "$NODE" tmp/overlap-check.mjs > "$TMPDIR/rv-$B-$VW.txt" 2>&1
    grep -q "^NO OVERLAPS" "$TMPDIR/rv-$B-$VW.txt" || { G="$G overlap@$VW"; log "    overlaps @ ${VW}px"; }
  done
  SEARCH_TERM="$TERM" ZIM_ORIGIN="http://localhost:$OV/content/$B" \
    timeout 1800 "$NODE" tmp/device-matrix.mjs > "$TMPDIR/rv-$B-matrix.txt" 2>&1
  if grep -q "^all 7 devices passed" "$TMPDIR/rv-$B-matrix.txt"; then log "  device matrix: 7/7 PASS"
  else G="$G device-matrix"; log "  device matrix FAILED:"
       grep -E "^ +!" "$TMPDIR/rv-$B-matrix.txt" | sort -u | head -4 | while read -r l; do log "      $l"; done; fi
  # The only gate that fails a blank map: asserts style+source loaded and
  # real features drawn. A bad viewer patch shows up here first.
  MH=$(TAG="$B" ZIM_ORIGIN="http://localhost:$OV/content/$B" timeout 200 "$NODE" tmp/map-health.mjs 2>&1 | grep '^{' | tail -1)
  if echo "$MH" | "$PY" -c 'import sys,json
d=json.loads(sys.stdin.read() or "{}")
src=d.get("sourceLoaded") or {}
ok=d.get("styleLoaded") and src and all(v is True for v in src.values()) and (d.get("renderedFeatures") or 0)>=100 and not d.get("errors")
sys.exit(0 if ok else 1)' 2>/dev/null; then
    log "  render gate: OK ($(echo "$MH" | grep -oE '"renderedFeatures":[0-9]+'))"
  else G="$G render"; log "  render gate: FAIL $(echo "$MH" | head -c 200)"; fi
  for q in $(pgrep -x kiwix-serve); do c=$(tr '\0' ' ' < /proc/$q/cmdline); case "$c" in *"--port $OV"*) kill $q;; esac; done
  timeout 2400 bash cloud/kiwix_viewer_gate.sh "$Z" "$KW" "$TERM" >> "$LOG" 2>&1 \
    && log "  kiwix in-ZIM gate: OK" || { G="$G kiwix"; log "  kiwix in-ZIM gate: FAIL"; }
  [ -z "$G" ] && return 0
  log "  GATES FAILED:$G"; return 1
}

# Refuse to ship uncommitted viewer code.
#
# This rollout reads resources/viewer/index.html straight off disk, so
# whatever is in the working tree goes into every ZIM it patches -- committed
# or not. On 2026-09-25 it patched and uploaded four regions with an
# opening-view change that existed only in the working tree and was reverted
# hours later. A dirty viewer here means the shipped artefact cannot be tied
# to a commit, so stop rather than guess.
for _f in resources/viewer/index.html web/drive/viewer/index.html; do
  if ! git diff --quiet -- "$_f" 2>/dev/null; then
    echo "FATAL: $_f has uncommitted changes; commit or stash before rolling out" >&2
    exit 1
  fi
done
if ! cmp -s resources/viewer/index.html web/drive/viewer/index.html; then
  echo "FATAL: the two viewer copies differ; they must be byte-identical" >&2
  exit 1
fi
VIEWER=$(grep -o "SZ_VIEWER_BUILD = '[0-9a-f]\{8\}'" resources/viewer/index.html | head -n 1 | grep -o "[0-9a-f]\{8\}")
if [ -z "$VIEWER" ]; then
  echo "FATAL: no viewer code (SZ_VIEWER_BUILD) in resources/viewer/index.html; build the viewer (tools/build_viewer.py)" >&2
  exit 1
fi
echo "  viewer $VIEWER at $(git rev-parse --short HEAD) ($(stat -c %s resources/viewer/index.html) B)"

echo $$ > /storage/streetzim/.rollout-viewer.pid

# ---- wait for the build queues -----------------------------------------
# Builds own the CPU; this rollout owns the uplink. Running both means the
# upload starves the build's tile writer and vice versa. Resolve by PID from
# the queues' own pidfiles -- never pgrep -f, which matches this script's own
# cmdline (feedback_process_scan_self_match).
log "=== waiting for build queues to finish"
while :; do
  busy=""
  for pf in .europe-countries.pid .africa-rest.pid; do
    [ -f "$pf" ] || continue
    p=$(cat "$pf" 2>/dev/null) || continue
    [ -n "$p" ] && kill -0 "$p" 2>/dev/null && busy="$busy $pf($p)"
  done
  [ -z "$busy" ] && break
  log "  waiting on:$busy"
  sleep 300
done
log "=== queues clear — starting rollout"

# Build the work list HERE, not days ago: regions that shipped while this
# script waited belong in it. A region that already carries the current
# viewer costs nothing -- the patch rewrites identical bytes and
# `ia upload --checksum` skips the transfer.
# Generate ONLY when there is no list. A list already on disk is an operator
# decision -- on 2026-09-25 the 51 pre-09-22 regions were trimmed out of it
# because they were moving to the rebuild queue, and regenerating on restart
# silently put all 65 back and started patching regions that were about to be
# rebuilt. Delete the TSV to force a fresh one.
if [ -s "$TSV" ] && grep -qvE '^(id|#)' "$TSV"; then
  log "  using the existing work list ($TSV); delete it to regenerate"
elif ! "$PY" tools/make_rollout_list.py "$TSV" >> "$LOG" 2>&1; then
  log "FATAL: could not build the work list"; exit 1
fi
log "  work list: $(($(wc -l < "$TSV") - 1)) rows"

processed=""
while :; do
  # Re-read the work list every iteration: the TSV can be reordered or
  # extended while this runs (that is the point of it being a data file).
  next=""
  while IFS=$'\t' read -r id zim term bytes; do
    [ -n "${id:-}" ] || continue
    case "$id" in "#"*|id) continue;; esac
    case " $processed " in *" $id "*) continue;; esac
    # upload-pending too: its patched file is on archive.org, waiting for the
    # listing; finish_pending_uploads.sh completes it. Redoing it here would
    # re-validate for hours and send the whole ZIM again.
    # Only with this viewer: a row of another, or of none (written before
    # 2026-12-26), does not count.
    if grep -qP "^\Q$id\E\t(uploaded|upload-pending)\t[^\t]*\t[^\t]*\t$VIEWER\$" "$DONE" 2>/dev/null; then
      log "=== $id  already shipped with viewer $VIEWER — skipped"
      processed="$processed $id"; continue
    fi
    next="$id	$zim	$term	$bytes"; break
  done < "$TSV"
  [ -z "$next" ] && break

  IFS=$'\t' read -r id zim term bytes <<< "$next"
  processed="$processed $id"
  T0=$(date +%s)
  GB=$(echo "$bytes" | awk '{printf "%.1f", $1/1e9}')
  log "=== $id  ($zim, ${GB} GB)"

  if [ ! -s "$zim" ]; then log "  MISSING locally — skipped"; row "$id" missing "$zim"; continue; fi

  # A base of language recipes published on /build/ is frozen: patching it in
  # place breaks those recipes and their torrents until ops/langpack/ship_packs.sh
  # regenerates them (user decision 2026-10-21). LANGPACK_RESHIP_AFTER_PATCH=1
  # lifts the freeze and runs ship_packs.sh for it after the upload.
  # Checked BEFORE patching: a file this run then could not upload must never
  # be patched. A checker that fails skips the region (not "frozen").
  pub=""
  if [ -f tools/langpack/published_base.py ]; then
    pub=$("$PY" tools/langpack/published_base.py "$zim" --web web); prc=$?
    if [ "$prc" = 3 ] && [ "${LANGPACK_RESHIP_AFTER_PATCH:-0}" != 1 ]; then
      log "  FROZEN: published base — language recipes ($(echo $pub)) use $zim; not patched (LANGPACK_RESHIP_AFTER_PATCH=1 to patch it and queue their re-ship)"
      row "$id" frozen-published "$zim"; continue
    elif [ "$prc" != 3 ] && [ "$prc" != 0 ]; then
      log "  the freeze check failed (published_base.py rc=$prc) — not patched, skipped"
      row "$id" freeze-check-failed "$zim"; continue
    fi
    [ "$prc" = 3 ] || pub=""
  fi

  if ! "$PY" cloud/patch_viewer_inplace.py "$zim" >> "$LOG" 2>&1; then
    log "  PATCH FAILED (no slots?) — skipped"; row "$id" patch-failed "$zim"; continue
  fi
  log "  patched"

  if ! TERRAIN_STRIPE_TOLERATE=10 timeout 10800 "$PY" cloud/validate_zim.py "$zim" >> "$LOG" 2>&1; then
    log "  validate: FAIL — not uploading"; row "$id" validate-failed "$zim"; continue
  fi
  log "  validate OK"

  if ! markers "$zim" >> "$LOG" 2>&1; then log "  MARKERS FAILED"; row "$id" marker-failed "$zim"; continue; fi
  log "  markers OK"

  if ! gate "$zim" "$term"; then row "$id" gate-failed "$zim"; continue; fi

  log "  uploading $zim as streetzim-$id"
  flock "$LOCK" env PROJECT_DIR=/storage/streetzim TERRAIN_STRIPE_TOLERATE=10 \
    bash cloud/upload_validated.sh "$id" "$zim" >> "$LOG" 2>&1
  RC=$?; MIN=$(( ($(date +%s)-T0)/60 ))
  case $RC in
    0) log "  SHIPPED $zim ($MIN min)"; row "$id" uploaded "$zim" ;;
    6) log "  uploaded, listing pending ($MIN min)"; row "$id" upload-pending "$zim" ;;
    7) log "  NOT UPLOADED rc=7 — frozen: published base (language recipes on /build/ use it; LANGPACK_RESHIP_AFTER_PATCH=1, then ops/langpack/reship_queue.sh)"; row "$id" frozen-published "$zim" ;;
    *) log "  UPLOAD FAILED rc=$RC"; row "$id" upload-failed "$zim" ;;
  esac
  # the language recipes and torrents of a patched base: queued (in
  # langpack-reship.tsv, by upload_validated.sh), not run here — ship_packs.sh
  # can take hours per region and would stall the rollout
  if [ -n "$pub" ] && { [ "$RC" = 0 ] || [ "$RC" = 6 ]; }; then
    log "  NOTE: language recipes ($(echo $pub)) of $zim queued for ops/langpack/reship_queue.sh (run it after this rollout)"
  fi
done

log "=== rollout of viewer $VIEWER complete ==="
# each region's last row with this viewer
awk -F'\t' -v v="$VIEWER" 'NR>1 && $5==v{s[$1]=$2} END{for(i in s) c[s[i]]++; for(k in c) printf "  %-16s %d\n", k, c[k]}' "$DONE" | tee -a "$LOG"
