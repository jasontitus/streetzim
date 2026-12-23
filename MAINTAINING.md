# Maintaining StreetZim

For whoever picks this up next. [README.md](README.md) covers building a ZIM;
this file covers how the repository is organised, how to change it safely,
how production releases are made, and what is known to be wrong.
We propose that openZIM adopt StreetZim as its maps scraper;
[docs/adoption-plan.md](docs/adoption-plan.md) tracks that work and
[docs/zimfarm.md](docs/zimfarm.md) covers running on Zimfarm.
[docs/openzim-integration.md](docs/openzim-integration.md) compares
StreetZim with openzim/maps and sets out what porting its features there
would involve. [docs/openzim-review-response.md](docs/openzim-review-response.md)
is our first, superseded response to the 2026-09 openZIM review.
[The build review](docs/build-review.md) records memory and reliability fixes,
adversarial checks, reproducible measurements and remaining scaling limits.

## 1. What is core and what is operations

The repository mixes three kinds of code. Only the first is needed to build a
ZIM.

**Core: builds a ZIM from OSM data.** Portable, tested, run by CI.

- `create_osm_zim.py`: the builder's CLI (`build_parser()`, and `main()`
  calling one function per build phase). The steps it
  runs live in the `streetzim/` package: `common.py` (the phase-timing `print`,
  `PHASE_TIMER`, repo paths, URLs, `download_file`, `parse_bbox`), `tiles.py`
  (tilemaker, MBTiles readers, fonts, MapLibre), `satellite.py`, `terrain.py`,
  `addresses.py` (PBF addresses, Overture merges, wiki tags),
  `search_extract.py`, `routing/build.py` (graph extraction + chunking) and
  `zim_writer.py` (`create_zim`), plus modules added since: `cpus.py` (the
  `--cpus` budget), `area.py` (boxes across the antimeridian), `mbtiles.py`,
  `download.py`, `overture.py`, `overture_taxonomy.py` (generated),
  `tile_alias.py`, `viewer_assets.py`, `glyph_fallback.py` (Noto glyphs for
  scripts Open Sans lacks), `satellite_sources.py`, `paths.py`, `cli.py` (the
  `streetzim` command), `zim_metadata.py` and `scraperlib.py` (openZIM
  metadata rules), `progress.py` (Zimfarm progress file) and
  `source_report.py`, and `workers.py` (`WorkerPool`, the processes of every
  parallel step: `multiprocessing.Pool` waits for ever when a worker is
  killed). `create_osm_zim.py` re-exports every top-level name
  that used to be defined in it except the MapLibre download helpers
  (`MAPLIBRE_CDN`, `MAPLIBRE_VERSION`, `download_maplibre`), retired when
  MapLibre was vendored, and the unused `stitch_satellite_image`, so `import create_osm_zim` callers keep working. At
  import time it also needs `cloud/viewer_slots.py` and
  `cloud/search_shards.py`; later it lazily imports `cloud/{manifest_writer,
  wiki_articles, chip_shards, chip_rules, wikidata_titles}.py`,
  `wikidata_cache.py`, and `streetzim.routing` (graph formats, spatial cells,
  reference routers). `tests/szrg_*.py` are aliases of those modules, kept so
  old imports work.
- `resources/viewer/`: the viewer baked into every ZIM. `resources/tilemaker/`: the tile profile.
- `cloud/validate_zim.py`: the release gate. `cloud/repackage_zim.py` / `cloud/patch_viewer_inplace.py` (libzim): rewrite published ZIMs. (The accelerator variant, `swap_viewer_rust.py`, is in `ops/cloud/`.)
- **The ZIM writer is libzim** (python-libzim), which is the default. `zimcheck`
  and `kiwix-serve` are the reference checker and reader. CI uses only these.

**Optional accelerators.** Only the continent-scale production builds use
them; see §3. `streetzim/pack.py` (`--zim-builder manifest`) provides the
Python manifest writer; `--zim-builder rust` packs the same manifest with a
built Rust `streetzim-pack` and fails when there is none
([docs/zim-builder-rust.md](docs/zim-builder-rust.md)). With `--xapian none`
these ZIMs have no Xapian title index, so Kiwix offers title-prefix
suggestions only. It uses the installed Python dependencies
and requires no sibling zimru checkout. `--xapian builder` still uses the separate
external xapianbuilder indexer. See [the packer guide](docs/zim-builder-python.md)
for controls, memory limits and native validation.

**Operations: the author's hosting.** Works only on the production host and
with the author's accounts. It lives in [`ops/`](ops/README.md), with a
symlink at each old path the host runs, so the host is unaffected; `web/`,
`preview-proxy/` and the files the host edits in place are still at their
old paths ([`ops/in-place.txt`](ops/in-place.txt)) and move with the second
stage, a separate repository. `tools/check_boundary.py` (CI) keeps the
builder from depending on any of it.

- Build host layout: everything runs from `/storage/streetzim` (a checkout
  with `world-data/`, caches, `venv-linux/`, `wiki-src/`). Most wrappers `cd`
  there and call each other by absolute path.
- archive.org items `streetzim-<id>` (collection `opensource_media`), the
  Firebase project `streetzim` (`web/`, `.firebaserc`), a Cloudflare Worker
  (`preview-proxy/`), and an older GCS bucket and GCP VMs (`cloud/*vm*`,
  `cloud/upload-caches.sh`).

**One-offs.** Dated scripts, queue lists (`*.list`, `viewer-refresh.tsv`),
`ops/tmp/`, `ops/STATUS-*.md`. They record what was done. Most can be retired; see
[ops/docs/scripts.md](ops/docs/scripts.md) for the full inventory and plan.

## 2. Day-to-day development

Three requirement files:
- `requirements.txt`: what the builder and the `streetzim` command import;
  the Docker image installs only this;
- `requirements-dev.txt`: that plus pytest, ruff and pyright (CI's
  versions);
- `requirements-ops.txt`: that plus `internetarchive` (the `ia` command),
  for the build host's publishing scripts ([ops/README.md](ops/README.md)).

```bash
pip install -r requirements-dev.txt
ruff check .                       # bug-catching lint families (ruff.toml)
python tools/pyright_gate.py       # type check: strict modules clean, no new findings
python tools/offliner_definition.py --check   # Zimfarm definition matches the flags
python -m pytest tests -q          # ~2 min; tests needing big local ZIMs or tools skip themselves
for t in tests/chip_rules_js.test.mjs tests/chip_shards_js.test.mjs \
         tests/search_shards_js.test.mjs tests/zim_reader_js.test.mjs \
         tests/test_zim_http_source.mjs tests/viewer_style_js.test.mjs \
         tests/viewer_ui_js.test.mjs tests/viewer_find_js.test.mjs \
         tests/sw_state_js.test.mjs tests/preview_proxy_js.test.mjs \
         tests/build_page_js.test.mjs tests/viewer_ocr_js.test.mjs; do node "$t"; done
```

CI (`.github/workflows/ci.yml`) runs all of that, with coverage, then builds
Monaco end to end, validates it (including `zimcheck`) and loads the in-ZIM
viewer in headless Chrome. The sign reader (`--ocr`) is checked there too:
every recognizer on signs in its script (`tools/ocr_scripts_check.mjs`),
and photos of signs on Monaco and on an Arabic map, Manama
(`tools/ocr_check.mjs`; [docs/ocr.md](docs/ocr.md#tests)). It also builds the wheel and checks it installed
outside the checkout. It runs weekly too, to catch upstream drift.
Coverage, the wheel and the (manual) PyPI workflow are in
[docs/packaging.md](docs/packaging.md). A file the build reads at run time
goes in `resources/` and in `RUNTIME_FILES` (`streetzim/paths.py`) and the
package data in `pyproject.toml`; `tests/test_packaging.py` checks the two
lists agree.

**Refactors.** A change meant to leave the output alone is checked with a
golden build: `tools/golden_builds.sh main WORKTREE <dir>` builds Monaco
from both and compares the ZIMs entry by entry
([docs/golden-builds.md](docs/golden-builds.md)).

**Python versions.** The builder runs on 3.12 (the production host) and 3.14
(the Docker image and openZIM's scrapers). On 3.14 `requirements.txt` also
installs zimscraperlib, and the `streetzim` command uses it
(`streetzim/scraperlib.py`); on 3.12 `streetzim/zim_metadata.py` applies its
own copy of the same metadata rules. CI runs the unit tests on both, and
`tests/test_scraperlib_parity.py` fails on 3.14 if the copy and zimscraperlib
disagree. Keep the builder itself 3.12-compatible until the production host
moves.

Rules that keep published ZIMs working:

- **Formats are frozen.** A change to any binary or JSON layout gets a new
  version number, a reader that still accepts the old one, and an update to
  [docs/formats.md](docs/formats.md). The `/drive/` PWA serves the *current*
  viewer to *every* ZIM a user opens, so readers can't drop old versions
  until no published ZIM needs them (the retirement table is in formats.md).
- **Viewer edits.** `index.html` is built from the parts in
  `resources/viewer/src/index/` (head, styles, markup, then one file per
  feature: search, find, wiki, the routing formats, A*, the worker bridge,
  driving mode…). Edit a part, then run `python tools/build_viewer.py`. CI
  fails if `index.html` and the parts differ. `places.html` and
  `routing-worker.js` are edited directly. `npm run lint:viewer` runs
  ESLint over all three (CI does too). MapLibre is vendored and the font
  glyphs are pinned by hash; bumping either is in
  [docs/viewer-supply-chain.md](docs/viewer-supply-chain.md). Then run
  `scripts/sync-drive-viewer.sh` to refresh the PWA copy in
  `web/drive/viewer/` (the tests compare the shared blocks). Published ZIMs
  get viewer updates by in-place slot patching (`docs/viewer-slots.md`,
  `ops/docs/viewer-rollout.md`). That can replace `index.html`, `places.html` and
  `routing-worker.js`, but **cannot add a new file to a ZIM**. So a viewer
  change must not depend on a new ZIM entry unless it degrades gracefully
  when the entry is missing. Keep each file inside its slot (1 MiB / 256 KiB /
  128 KiB).
- **Find chips.** `cloud/chip_rules.py` is the source of truth. The viewer
  keeps two inline copies, and `tests/chip_rules_js.test.mjs` fails if either
  drifts.
- **Search sharding.** `cloud/search_shards.py` and the viewer's
  `search-shards` block are covered the same way by
  `tests/search_shards_js.test.mjs`.
- **Routing changes.** Run the route-identity suite
  (`tests/run_identity_suite.sh`, `tests/test_route_identity.py`) against
  real ZIMs; see `docs/routing.md`.

### Environment variables

| variable | effect |
|---|---|
| `STREETZIM_REQUIRE_SHAPEFILES=1` | fail the build if the coastline / Natural Earth shapefiles are missing (otherwise a warning) |
| `STREETZIM_REQUIRE_WIKI=1` | fail the build when Wikipedia articles (`--bundle-wiki-articles`, online) or Wikidata titles (`--resolve-wikidata-titles`) could not be fetched because of rate limits, 5xx or network errors (otherwise a WARNING with the count; those are never cached as misses, so the next build fetches them) |
| `STREETZIM_WIKI_WAIT_BUDGET` | seconds each Wikimedia step may spend waiting on rate limits and retries (default 900); once spent that step stops requesting and counts the rest as unfetched. The budget is per step, not per run: the Wikidata title backfill (`--resolve-wikidata-titles`), the Wikidata SPARQL properties, the SPARQL name lookups (`--mbtiles` input only), the Wikipedia extracts and the Wikipedia articles each have their own |
| `STREETZIM_WIKI_GAP` | seconds from the end of each Wikimedia Action API response (Wikipedia articles and extracts, Wikidata titles) to the next request (default 0.1); a 429, maxlag or 5xx with `Retry-After` widens it and successes ease it back (`cloud/wikimedia_http.py`, `polite_pacer`) |
| `STREETZIM_WIKI_MAX_PER_MIN` | at most this many of those requests start per minute (default 120, under Wikimedia's 200 a minute for an unauthenticated client with a descriptive User-Agent; 0 lifts the cap). The cap assumes one Wikimedia client per worker IP: lower it when several builds share an IP. An answer that took over 1 s is always followed by 5 s |
| `STREETZIM_WIKI_RECHECK_MAX` | how many old empty article-cache markers (written before `.miss` files, possibly by a 429) one build re-checks (default 1000); the rest stay misses until a later build |
| `STREETZIM_WIKI_CONTACT` | optional: an operator address appended to the Wikipedia/Wikidata User-Agent (`cloud/wikimedia_http.py`); the default names the project's issue tracker |
| `STREETZIM_REQUIRE_ZIMCHECK=1` | `validate_zim.py` fails when `zimcheck` is not installed or cannot start (otherwise skipped); one that starts and crashes always fails |
| `STREETZIM_SKIP_ZIMCHECK=1` | skip zimcheck in the validator |
| `ZIMRU_ZIMCHECK` | optional: a faster drop-in `zimcheck` for very large ZIMs; the standard `zimcheck` is used otherwise |
| `STREETZIM_NODE_LOC_DIR` | fast scratch volume for the routing node-location store (default `/data`, falling back to the output directory) |
| `STREETZIM_PACK_BIN`, `XAPIANBUILDER_BIN` | optional accelerators only (see §1); `STREETZIM_PACK_BIN` is also where `--zim-builder rust` looks first for the Rust packer |
| `STREETZIM_KEEP_PACK_STAGE=1` | keep a failed manifest-pack attempt's stage (manifest, staged bodies, partial archive) for inspection; by default it is removed |
| `ZSTD_CLEVEL` | zstd level for the manifest writer only (default 22, which the production wrappers set); libzim ignores it and compresses at its fixed level 19 |
| `STREETZIM_MERGE_STREETS=0` | keep one search record per tile for streets instead of merging the pieces (docs/search-records.md). Merging is the default since merge #19, so regions built before it have more street records |
| `STREETZIM_ALLOW_FONT_ERRORS=1` | ship even if some font ranges failed to download (e.g. during a CDN outage); by default the build stops after 5 attempts per range. A range whose bytes do not match its pinned sha256 always stops the build ([docs/viewer-supply-chain.md](docs/viewer-supply-chain.md)) |
| `PYTHON` | interpreter the Node tests shell out to |

## 3. How production releases are made

On the build host, from `/storage/streetzim`. The details are in
`ops/README.md`, `ops/docs/scripts.md` and `ops/docs/new-region-setup.md`
(`ops/docs/remote-rebuild.md` and `ops/docs/rebuild-2026-09-plan.md` are
records of earlier rounds); this is the map.

1. **Inputs.** A planet PBF (`download-planet.sh`), regional extracts
   (`extract-region-pbfs.sh`), world vector tiles (`build-world-tiles.sh`,
   tilemaker in Docker), regional MBTiles and search JSONL, Overture parquets
   (`download_overture_data.py`), a local English Wikipedia ZIM, plus the
   terrain, satellite and Wikidata caches.
2. **Registry.** `cloud/regions.tsv` has one row per region (id, name, bbox,
   tier, smoke-test points). `cloud/region-variants.tsv` defines derived
   variants such as `switzerland-light` (no satellite, z13).
3. **Build one region.** `build-region-fast.sh <id> <bbox> <name>` is the
   canonical wrapper. It builds with in-build spatial routing cells,
   Wikipedia articles and Overture, and no LLM bundle. On this host it also
   turns on the two optional accelerators (§1) for speed. The same
   `create_osm_zim.py` command without `--zim-builder rust --xapian builder`
   produces an equivalent ZIM with plain libzim.
4. **Gate and ship.** The drivers run different gates.
   `ship-region.sh <id>` builds, then runs terrain coverage
   (`cloud/check_terrain_coverage.py`), `validate_zim.py`, live routing
   (`cloud/route_cli.py`, A*), search + the Find chip record count and the
   browser smoke (`cloud/pwa_smoke_test.mjs`), then uploads with
   `cloud/upload_validated.sh`, **the only upload path**.
   `build-refresh-queue.sh` runs the same gates over a queue of regions (the
   browser smoke soft by default). `cloud/rebuild_old_regions.sh`, the
   driver of a rebuild round, builds each region with `build-region-fast.sh`,
   then runs `validate_zim.py` (inline), marker checks and its own gates
   (the overlap check at 320, 390 and 430 px, the device matrix, which
   checks layout and chip taps only, a map render check and the Kiwix
   in-ZIM viewer gate `cloud/kiwix_viewer_gate.sh`, which runs a search)
   before `cloud/upload_validated.sh`. It does **not** run terrain
   coverage, live routing or the Find record count. For a hand build, run
   `ship-region.sh <id> --no-upload`: it builds and runs the first set of
   gates without uploading. The viewer-rollout scripts run the Kiwix gate
   too.
5. **Viewer-only updates** go out with `cloud/rollout_viewer_patch.sh`
   (in-place slot patch, gates, upload). There is no rebuild.
6. **Catalogue and torrents.** `web/generate.py` produces `streetzim.web.app`,
   and `cloud/deploy_pwa.sh` runs a gated Firebase deploy.
   `cloud/generate_all_torrents.py` builds the torrents.

Handover checklist for the accounts: archive.org (`ia` credentials; items
`streetzim-*`), Firebase project `streetzim`, the Cloudflare account that owns
the `streetzim-preview-proxy` worker, the GCP project `streetzim`, and this
GitHub repository.

## 4. Known debt

In rough priority order. The items marked **bug** were found during the
2026-09 maintainability review and are not yet fixed, because they touch
scripts that may be running on the production host (see
[ops/docs/scripts.md](ops/docs/scripts.md) for how to change those safely).

- **Script sprawl.** 42 live shell scripts (73 before Phase 1 retired 31
  dead ones; they are deleted, and commit `0792d0d` still has them); about
  23 are needed. Of the 42, 38 are now in `ops/` (plus two new helpers
  there, `check_stage1.sh` and `region-bbox.sh`), 2 move with `web/` in
  stage 2 (`cloud/deploy_pwa.sh`, `scripts/sync-drive-viewer.sh`), and 2
  are core (`scripts/fetch-shapefiles.sh`, `tests/run_identity_suite.sh`),
  joined since by `tools/golden_builds.sh`. The remaining phases are in
  ops/docs/scripts.md.
- **Shared gate code is copy-pasted, or `sed`-extracted at runtime from
  `retrofit-chips-queue.sh`** by six other scripts. It should become a sourced
  `scripts/lib/`; ops/docs/scripts.md gives the order that avoids breaking the
  extractors.
- **bug:** `build-refresh-queue.sh` and `ship-region.sh` upload without the
  `.retrofit-upload.lock` every other uploader takes. `build-refresh-queue.sh`
  also records `upload_validated.sh` exit 6 ("listing pending") as a failure.
- **bug:** `ship-region.sh` picks a random port in 8810–8889, which overlaps
  ports fixed elsewhere (8811, 8821, 8831/8832, …).
- **bug:** `ship-region.sh` does not understand variants
  (`ship-region.sh switzerland-light` exits looking for
  `regions/switzerland-light.osm.pbf`).
- **bug:** `tmp/upload-recorder.sh` watches `retrofit-chips-queue.log`, but the
  queue writes `retrofit-chips.log`.
- **trap:** `cloud/regions.tsv` still has `switzerland-nosat*` rows with no
  matching `region-variants.tsv` rows. A full registry run would build them as
  full satellite z14 ZIMs under "light" names.
- **Large units.** `create_osm_zim.py`'s `main()` and `create_zim` are now
  sequences of phase functions (`build_parser` plus `_openzim_options` ...
  `_print_summary` in `create_osm_zim.py`; the phases in
  `streetzim/zim_writer.py`), none of them over ~320 lines. The phases pass
  state as keyword arguments and tuple returns, so a new option usually
  means a parameter on the phase that reads it. The largest functions left
  are `extract_routing_graph` (`streetzim/routing/build.py`, ~670 lines) and
  the published-ZIM tools `repackage` (`cloud/repackage_zim.py`) and
  `swap_viewer_rust` (`ops/cloud/swap_viewer_rust.py`).
  `index.html` is edited as parts in `resources/viewer/src/index/`.
  `places.html` (2.5k) and `routing-worker.js` (1.7k) are unsplit.
- **Legacy format readers.** The builder writes only current formats
  (SZRG v4, SZCI v3 + SZRC v2); the v5 writer and the SZCI v2 upgrader are
  retired. The readers for SZRG v2/v3/v5, SZCI v1/v2 and SZRC v1 stay while
  published ZIMs carry them; formats.md lists every branch to delete and
  when.
- **`streetzim-meta.json` `routingGraph.version`** reports the intermediate
  SZRG version even when the ZIM ships SZCI v3 cells. `map-config.json` has no
  routing-format field.
- **Production leans on the optional accelerators.** `build-region-fast.sh`
  and `retrofit-chips-queue.sh` (via `cloud/swap_viewer_rust.py`) use
  them. Both have libzim equivalents: the default writer, and
  `cloud/repackage_zim.py` / `cloud/patch_viewer_inplace.py`. CI covers
  those equivalents. A maintainer without the accelerators can run the same
  wrappers without the two flags. Only the largest regions get slower.
- **Docs that point at files that don't exist:** `docs/mcpzim-contract.md`
  and `docs/STREETZIM_CONSUMPTION.md` are cited from `streetzim/routing/build.py`
  and `streetzim/zim_writer.py`.
- **Satellite licence.** The EOX 2021 layer is CC BY-NC-SA and ships in most
  published ZIMs; see the README's licence section. The 2016 layer is CC BY
  4.0 and is what `streetzim --satellite` uses (docs/zimfarm.md,
  "Satellite imagery").
