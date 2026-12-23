#!/usr/bin/env bash
# Download the shapefiles resources/tilemaker/config-openmaptiles.json reads:
#   coastline/water_polygons.shp            OSM water polygons (ocean), ~900 MB zip
#   landcover/ne_10m_urban_areas/…          Natural Earth 10m (public domain)
#   landcover/ne_10m_antarctic_ice_shelves_polys/…
#   landcover/ne_10m_glaciated_areas/…
#
# tilemaker opens them relative to the directory it runs in, so run this in
# the directory you build from (the production wrappers cd to the repo root):
#
#   scripts/fetch-shapefiles.sh            # into the current directory
#   scripts/fetch-shapefiles.sh /some/dir  # into /some/dir
#
# It lives here, next to the config it serves, so an installed wheel carries
# it (`streetzim` runs it when --shapefiles lacks the files);
# scripts/fetch-shapefiles.sh runs this copy.
#
# Existing files are kept; delete coastline/ or landcover/ to refresh.
# Without these, tilemaker only prints "Unable to open …" and the ZIM has
# no ocean (create_osm_zim.py warns about it).
set -euo pipefail

DEST="${1:-.}"
mkdir -p "$DEST"
cd "$DEST"

WATER_URL="${WATER_URL:-https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip}"
NE_BASE="${NE_BASE:-https://naciscdn.org/naturalearth/10m}"

fetch() {  # url out
  curl -fL --retry 4 --retry-delay 5 --connect-timeout 30 \
       --speed-limit 10000 --speed-time 120 -o "$2.part" "$1"
  mv "$2.part" "$2"
}

NE="cultural/ne_10m_urban_areas
physical/ne_10m_antarctic_ice_shelves_polys
physical/ne_10m_glaciated_areas"

complete() {  # path without .shp
  [ -s "$1.shp" ] && [ -s "$1.shx" ] && [ -s "$1.dbf" ]
}

all_complete() {
  complete coastline/water_polygons || return 1
  for spec in $NE; do
    complete "landcover/${spec#*/}/${spec#*/}" || return 1
  done
}

# Move a layer's files into place, the .shp last: it is what a build looks
# for, so it is only there once its index and attributes are.
publish() {  # staged folder, layer, destination folder
  mkdir -p "$3"
  for f in "$1/$2".*; do
    case "$f" in *.shp) ;; *) mv -f "$f" "$3/" ;; esac
  done
  mv -f "$1/$2.shp" "$3/"
}

if ! all_complete; then
  # One fetch at a time: a second one waits here, then finds the files.
  mkdir -p coastline
  if command -v flock >/dev/null; then
    exec 9>coastline/.fetch.lock
    locked=1
    if ! flock -n 9 2>/dev/null; then
      echo "waiting for another fetch into $PWD"
      # Some network file systems have no locks.
      flock 9 || { locked=0; echo "cannot lock $PWD/coastline: going on without; run one fetch at a time"; }
    fi
    [ "$locked" = 0 ] || rm -rf coastline/.fetch.tmp.*     # left by one that was killed
  fi
  # Beside the destination, not in /tmp: often a small tmpfs, and a move
  # within one file system cannot be seen half done.
  tmp="$(mktemp -d "$PWD/coastline/.fetch.tmp.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
fi

if ! complete coastline/water_polygons; then
  echo "coastline: $WATER_URL"
  fetch "$WATER_URL" "$tmp/water.zip"
  unzip -q "$tmp/water.zip" -d "$tmp/water"
  rm -f "$tmp/water.zip"
  publish "$tmp/water/water-polygons-split-4326" water_polygons coastline
else
  echo "coastline: present"
fi

for spec in $NE; do
  name="${spec#*/}"
  if complete "landcover/$name/$name"; then
    echo "landcover/$name: present"
    continue
  fi
  echo "landcover/$name: $NE_BASE/$spec.zip"
  fetch "$NE_BASE/$spec.zip" "$tmp/$name.zip"
  unzip -q "$tmp/$name.zip" -d "$tmp/$name"
  publish "$tmp/$name" "$name" "landcover/$name"
done

ls -1 coastline/water_polygons.shp landcover/*/*.shp
