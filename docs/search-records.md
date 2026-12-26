# Search records and category files (data contract)

The search box, the Find page and the category chips all read the same
compact JSON records. This page is the contract for anyone who produces or
consumes them, including a port into openzim/maps
([openzim-integration.md](openzim-integration.md)). The binary routing
formats are in [formats.md](formats.md).

## Record

One JSON object per feature. Short keys, because a continent has tens of
millions of records.

| key | type | meaning |
|---|---|---|
| `n` | string | display name (`name:latin` when the tile has it, else `name`) |
| `t` | string | type, see below |
| `s` | string | subtype: the tile's `class` or `subclass` (for example `restaurant`, `cafe`, `primary`); `subclass` when `class` is only the raw OSM key tilemaker writes for values it has no class for (`amenity`, `tourism`, …; see `feature_subtype` in `streetzim/search_extract.py`); may be `""` |
| `a` | number | latitude, rounded to 5 decimal places (about 1 m; `SEARCH_COORD_DP` changes it) |
| `o` | number | longitude, likewise |
| `l` | string | location label: the nearest OSM place at extraction time (for example "Monte-Carlo"); records without one get "City, Region" from GeoNames via `reverse_geocoder` when the ZIM is written; may be `""` |

Optional keys (absent when empty):

| key | meaning |
|---|---|
| `nn` | OSM's own `name` when `n` is another (usually English) name: `"北京大学"` beside `n` `"Peking University"`. From the tiles' `name` (OpenFreeMap) or `name_int` (StreetZim's tilemaker, written when OSM's `name` differs from `name:latin`); the first of a `;` list; left out when it has under 2 characters, equals `n` once folded, or one contains the other (`n` as whole words: "Milano" is kept beside "Milan") |
| `nl` | a build in another language (`--language`): the English / Latin name when it differs from `n` and `nn` (`n` is then OSM's `name:<language>`, else the place's own name) |
| `ln` | names in other languages, `{lang: name}`, on a language-ready map (map-config `tileLanguages`): `{"de": "Genf", "it": "Ginevra", "ru": "Женева"}` for Geneva. [Below](#names-in-other-languages-ln) |
| `w` | Wikipedia title from the OSM `wikipedia` tag, for example `en:Lincoln_Memorial` |
| `wsrc` | `"wd"` when `w` was backfilled from the Wikidata Q-ID instead |
| `q` | Wikidata Q-ID |
| `ws`, `p`, `soc`, `brand`, `wd` | website, phone, socials, brand name, brand Q-ID (Overture places) |
| `cat` | Overture's normalized category |
| `source` | `"overture"` for places added from Overture rather than OSM |
| `al` | admin_level, 2-10 (`admin` records) |
| `bb` | `[west, south, east, north]`, 5 dp: the area's bounding box (`admin` records whose polygon the extract has) |
| `alt` | other names: `name`/`name:en` (whichever is not `n`), `official_name`, `alt_name`, `short_name`, `loc_name`; at most 6 (`admin` records) |
| `osm` | the OSM object, `r<id>` or `w<id>` (`admin` records) |

`w`, `wsrc` and `q` come from the OSM object tagged `wikipedia` /
`wikidata` whose own `name` is the place's name (`n` of an English build),
ignoring case, at the same point on a ~11 m grid (a merged street: the
first piece that has one); else whose `name` is its own-script name
(`nn`), where every piece of a merged street that has such an object
must link the same article; else, likewise, an object whose name equals
either once folded (accents off; the first of a `;` list), as for `n`
"Poznan" and OSM's `name` "Poznań"; else, by those names, an object of
the record's own sort (a place for a place, a peak, water, a road or
rail line for a street, a railway station for a station, nothing for
a bus stop, an information board or an address,
anything else but stops, stations and boards for the rest) in one of
the 8 grid cells around its point, when every such object found there
and in the 16 cells beyond links the same article (`feature_wiki` in
`streetzim/zim_writer.py`). A tile's point is within a metre of the OSM
node, but on either side of a cell edge: Zurich's record is in the cell
north of its node's. In the record's own cell the sort is not asked, as
before the cells around were. An administrative area's are its relation's own
(below). Records written by `_add_search_in_memory` (small builds and
tests) get no `w`/`q` except an administrative area's.

Readers must ignore keys they don't know.

### `t` values

| `t` | from (OpenMapTiles layer) |
|---|---|
| `place` | `place` |
| `poi` | `poi` |
| `street` | `transportation_name` |
| `water` | `water_name`, `waterway` |
| `park` | `park` |
| `peak` | `mountain_peak` |
| `airport` | `aerodrome_label` |
| `building`, `area` | `building`, `landuse` (named features only; OpenFreeMap tiles carry no names in these) |
| `addr` | addresses from the OSM PBF (and Overture), not from tiles |
| `admin` | administrative areas: OSM boundary relations from the PBF, not from tiles ([below](#administrative-areas-t-admin)) |

Extraction: `extract_searchable_features` in `streetzim/search_extract.py`
(importable on its own; `tests/test_search_extract.py` has a fixture) reads the
z14 tiles of any OpenMapTiles MBTiles, which covers tilemaker output and
OpenFreeMap's Planetiler builds. Each feature becomes one point (the point
itself, a MultiPoint's mean, a line's middle vertex, or a polygon ring's
mean). Duplicates of (name, type, position to 4 dp) are dropped.

A street crossing several tiles is decoded once per tile. Just before the
ZIM is written, after any region cut, `merge_streets_in_file` merges pieces
that have the same name and the same location label and lie within 3 km of
each other. A merged street never spans more than 6 km. The survivor is the
piece nearest the middle, and it carries every piece's point in a private
`_pts` field, which is used for Wikipedia matching and never written to the
ZIM. The result is deterministic. `STREETZIM_MERGE_STREETS=0` turns it off.

Extraction output and search caches are not merged. In Monaco this takes
458 street records down to 319; every street name and every
Wikipedia-linked street is kept.

A build in another language (`create_osm_zim --language fr`) asks the
tiles for `name:fr` (`STREETZIM_TILE_LANGUAGES`, read by the tilemaker
profile) and extraction keeps it in `names`; just before the ZIM is
written, `localize_features_file` adds `display_name` / `display_native` /
`display_latin`, from which the record's `n`, `nn` and `nl` are written.
The feature's own `name` stays, because dedup, street merging and the
Wikipedia cross-references key on it. The map labels follow the same rule
(map-config `language`, `szLabelField` in the viewer).

Every name of a record is indexed and matched the same way
(`record_names` in `cloud/search_shards.py`, `_szRecordNames` in the
viewer): `n`, the native-script `nn`, `nl`, an admin area's `alt`, and
the names in other languages `ln`. Kiwix
pages are titled with both names ("Haidian · 海淀区"); libzim's title
index matches CJK text by n-gram, so Kiwix also finds them by any part
("淀区"). The map viewer matches by word prefix: "北京" finds 北京大学,
"大学" does not yet.

Extraction writes `<features>.schema` (`{"search_schema": 2}`) beside its
output. A `--search-cache` without it predates `nn`, and the build warns
that native-script names will be missing.

## Names in other languages (`ln`)

On a language-ready map ([language-ready.md](language-ready.md)), a
German visitor types "Genf" and finds Geneva, an Italian "Ginevra", a
Romansh "Cuira" (Chur). The record carries the place's names in the map's
search languages: its tile languages, then its region languages
(map-config `tileLanguages`, `regionLanguages`;
`streetzim.languages.search_languages`), never `en` (`n` is the English /
Latin name already).

- **Source:** OSM's `name:<lang>` as the tile profile writes it (the first
  of a `;` list; for `zh`, `name:zh-Hans` when there is one;
  `streetzim.languages.osm_names`), from the feature's own `names`
  (search features extracted with `STREETZIM_TILE_LANGUAGES`; an admin
  area's relation), else from the OSM object its wiki cross-ref matched
  (`extract_wiki_tags_pbf(languages=…)`, same match as `w`/`q` above), else
  from the names lookup: every OSM object with a `name:<lang>` in the
  languages, roads left out (`extract_name_tags_pbf`), matched the same
  way by name and ~11 m cell, where objects agree when they carry the
  same names (`names_link`); one key goes to the first object in osmium's
  export order (nodes, ways, areas), and roads and boundary relations are
  dropped before the export. That reaches villages, hamlets, peaks,
  streams, stations and POIs with no wiki tag (Switzerland: +5,509
  records, Ilanz → Glion). `STREETZIM_SEARCH_LN_NAMES=0` leaves the lookup
  out.
- **Which records:** `place`, `admin`, `airport`, `peak`, `park`, `water`
  and `poi` (`zim_writer.LN_TYPES`; `STREETZIM_SEARCH_LN_TYPES` overrides,
  an empty value meaning none); not addresses. Streets carry `ln` in the
  languages their signs are written in, not every search language (below).
  An admin area's
  names travel as `lnames` (not `names`, which a build in another language
  shows as the record's name); a salvage build (`--skip-address-extract`)
  keeps the admin rows, and so the `lnames`, of the build whose search
  cache it reuses. Admin records never take names from the names lookup.
- **Ranking (viewer):** a name only in other languages than the
  visitor's finds its place but gets no exact-match bonus: "Glion" is the
  village Glion before Ilanz (Romansh Glion), while "Genf" still finds
  Geneva and a French visitor's "Coire" Chur. The visitor reads the map's
  second language (`SZ_LANG2`), the UI's, the one the UI was asked in
  before any fallback (`SZ_UI_ASKED`: rm, shown in German) and the
  device's (`navigator.languages`); a spelling several languages share
  keeps them all (Lucerne's "Lucerna": es, it, rm). For ranking only:
  display follows `SZ_LANG2`, the UI map-config. The pin, its popup and
  the routing fields show the name the result row showed.
- **Near-duplicates:** the search pass merges same-name stops (bus,
  railway, aerialway, ferry terminal) and water features within 100 m
  (`zim_writer.near_duplicate_plan`, a pre-pass), after the Wikipedia and
  names matching (`feature_wiki_tier`: own cell, neighbouring cell,
  ambiguous, none): it keeps one member per article the members link
  (members linking different articles never merge), the one matched in
  its own cell before one from next door, one with names before one
  without, then the one nearest the cluster's mean; a member whose match
  was ambiguous links nothing and so vetoes nothing; one member per other
  set of names in other languages no kept member has, unless it is the
  only one and the kept members lack names, which then take it. Dropped
  members are skipped before the geo-index and the counts. Extraction
  leaves them. `STREETZIM_NEAR_DUP=0` turns it off. On Switzerland's
  production cache it merges 47,048 records and loses no article, Q-ID or
  name in another language.
- **Which names:** in the order of the languages; a name equal to `n`
  is left out (the viewer shows `n` then); one equal to `nn` is written as
  `""`, which stands for `nn`, so a French visitor sees "Genève" and a Greek
  one "Αθήνα" without the record repeating it (Greece: 7,984 `el`
  entries). At most 100 characters.
- **Languages:** the tile languages, plus the region languages when the
  map's `regionLanguages` row is not longer than `REGION_TILE_ROW_MAX`
  (32, the tiles' rule): every region but Europe, whose 38 add none. A
  region language with no labels in tiles (Kannada in South India) still
  names places here, from OSM's `name:xx`.
- **Index:** under every name, like `nn` (more prefix keys per record).
- **Viewer:** matched by any of them; a result on a map shown in a
  second language (`SZ_LANG2`, a merged language-pack ZIM) shows `ln[lang]`
  first (`""`: `nn`), beside `nn` (or `n` when that is the same): "Genf ·
  Genève". The Find page matches them too, and it, the Find cards and the
  place sheet show the first of them.
- **Streets:** a bilingual street sign ("شارع الفراعنة" over "RUE
  PHARAONS", Hebrew, Arabic and English in Israel) is often read best in
  its second language, and a photo search can only find the street under
  a name it has. A street record carries `ln` in its map's search
  languages that are also its region languages, and French where Arabic
  is one (Egypt's, the Maghreb's and the Levant's second sign language):
  `zim_writer.search_street_languages`; Egypt ar and fr, west-asia ar, fr,
  he and the rest of its region's, never the Russian names of Israeli
  streets; Japan or Ukraine no French. A street that already carries `ln`
  (`STREETZIM_SEARCH_LN_TYPES` with `street`) keeps it. Only the street's own tile names (search features extracted
  with `STREETZIM_TILE_LANGUAGES`), never the names lookup or another
  street of the same name; a name the record already has (`n`, `nn`, `nl`,
  folded) is left out, and so is one in which the pieces of a merged
  street (`merge_street_records`) give two names once folded
  (`_names_differ`; the street's `names` stay the survivor's, which a build
  in that language shows). In the photo search a street matches as a
  blade of a corner (`_szSignCorner`) by a name of its own only: its best
  match by one (`own`) when another language's name scored higher, so a
  two-blade Arabic and French corner sign stands, and an Arabic and French
  sign of one street does not pair it with a nearby street that has its
  French name. Measured in OSM: Egypt's streets have 129 distinct French names
  (its `n` is already `name:en`), north-africa's Arabic streets 30,465,
  west-asia's Hebrew streets 24,513 Arabic ones. A search cache without
  tile names (the world cache) gives streets none.
  `STREETZIM_SEARCH_STREET_LN=0` turns it off.
- **Off:** `STREETZIM_SEARCH_LN=0`, or any map that is not language-ready
  (no `tileLanguages`): no `ln`, byte for byte as before.
- **Caps:** `STREETZIM_SEARCH_LN_TYPES` (record types) and
  `STREETZIM_SEARCH_LN_LANGUAGES` (keeps only these languages; read by both
  the extraction and the writer) for a map near its search budget.
- **Size**, measured on the regions' real inputs (box, not outline):

  | | records | with `ln` | chunk bytes | tier-c chunks | place category | new 2-char keys |
  |---|---|---|---|---|---|---|
  | Switzerland (22 languages, with admin) | 2.3 M | 3,086 | +0.4% | +2.4% | +0.9% | +294 |
  | Switzerland, with the names lookup (≈, two runs combined) | 2.3 M | 8,595 | ≈+0.8% | ≈+3.1% | | ≈+356 |
  | Greece (21) | 1.07 M | 10,343 | +1.5% | +9.2% | +9.8% | +227 |
  | Poland (21) | 2.95 M | 26,268 | +1.7% | +9.0% | +4.9% | +289 |

  The new keys are mostly the first letters of CJK, Hangul and kana names
  (manifest ~18 B each: +4-5 KB per country), which a continent's places
  share; Europe's manifest (4.03 MB of `validate_zim.py`'s 4 MiB) is
  estimated at +30-50 KB. Cross-ref names cost 23-233 B per cross-ref in
  memory (Poland 14 MB); the extraction time is unchanged.
- **A search cache from the region's own multilingual tiles** (search
  features extracted with `STREETZIM_TILE_LANGUAGES` set to the tiles'
  `.langs`: every feature carries its own `names`) reaches about twice as
  many records again, lines and polygons included: Switzerland 14,889
  non-admin records with `ln` (rivers and streams 4,548, villages 1,260,
  peaks 765; Romansh on 671), against 7,842 with the names lookup and
  2,333 from wiki objects alone. It costs a full extraction (Switzerland
  2,911 s, mostly assigning location context), so it suits a single
  country; `build-region-fast.sh` takes it as `STREETZIM_SEARCH_CACHE`.
  `python tools/ml_search_cache.py <id>` makes one from
  `world-data/regions/<id>.ml.mbtiles` with the tiles' languages (its
  `.langs`) into `search_cache/ml-<date>/<id>/`; the runner takes it from a
  `STREETZIM_SEARCH_CACHE=…` line in `rebuild-par/env/<id>`. It is what gives
  streets their names in the region's sign languages (above): the world
  cache carries no tile names. Measured 2026-11-07: Egypt 146 s, Taiwan 503
  s, Ukraine 986 s; cities under a minute.
  Its features are the region tiles', not the world tiles': Switzerland's
  had 7.8% more POIs (a station's bays and stop positions, each a POI of
  the same name: "Luzern Bahnhof" 22 times), which the search pass's
  near-duplicate merge (above) brings back to the world-tile cache's
  (bus stops 82,846 -> about 54,000; world tiles 53,039).
- **Kiwix pages** (titles, Xapian) do not carry `ln` yet.

## Administrative areas (`t: "admin"`)

Countries, states, counties, cities, municipalities, wards: one record per
area, from `streetzim/admin_areas.py`, added after the addresses and from
the same OSM extract (added in 2026-09; older ZIMs have none).

- **Source.** `boundary=administrative` relations (and named closed ways)
  with an `admin_level` of 2-10 and a name, and named `boundary=place`
  relations whose `place` is city, town, village, borough or suburb
  (ranked as levels 8, 8, 9, 9 and 10; OSM maps the City of Washington as
  one, coterminous with the District), cut out with `osmium tags-filter`
  and assembled into polygons by pyosmium. Without the osmium CLI the step
  is skipped with a message, as the address extraction is. The OpenMapTiles
  `boundary` layer has lines with no names below countries and the `place`
  layer has no counties or districts, so the tiles cannot give this; the
  PBF can, and the build already has it on both tile paths (tilemaker,
  and `--mbtiles`/`--mbtiles-url` with `--pbf`/`--pbf-url`, which the
  routing graph and the addresses read too). The extract before any bbox
  cut is read, so an area the cut clips keeps its whole polygon. When the
  filtered boundaries are big (16 MB or more: a continent or the planet
  given with `--bbox`, as `cloud/build_region.sh` does), `osmium extract
  -s smart -S types=boundary,multipolygon` then keeps only the relations
  with a member (a boundary node, the label or admin_centre) within a
  margin of the box (the box's own size, at least 0.5° and at most 5°),
  completed, so Python never reads the world's boundaries. An area around
  the whole box with no member within that margin (a large country or
  state whose borders are all more than 5° away) is then missed; its
  region name falls back to GeoNames. A build
  from tiles alone (no PBF) has no admin areas, as it has no addresses.
  `--no-admin-areas` leaves them out.
- **Which.** An area whose representative point lies inside the build
  box, the rule every other record follows (and maps2zim's for GeoNames
  ADM points). An area that only touches the box is left out: the United
  States, Maryland and Virginia in a D.C. build.
- **Point** (`a`, `o`): the relation's `label` node, else its
  `admin_centre` node, when either lies inside the polygon; else the
  centroid of the largest outer ring when inside; else the middle of the
  polygon's widest span along that latitude.
- **Box** (`bb`): of the outer rings; one spanning more than 180° of
  longitude is taken the other way round (west in [-180, 180), east up to
  540: an area across the antimeridian). The viewer fits it when the area is
  picked; the Kiwix page's "View on map" links `bounds=w,s,e,n` (fitted by
  this viewer) beside a `map=z/lat/lon` computed for a 1024x768 view (for
  older viewers), and a pin on the point.
- **Type** (`s`): the relation's `border_type` when it is a known type
  word; else the admin_level convention of its country (US 6 = county,
  US 9 = ward, FR 8 = commune, DE 6 = district, LU 6 = canton, ...
  `COUNTRY_LABELS`); else its `place` tag (which describes the settlement
  more than the unit: Luxembourg's cantons carry place=county); else a
  generic label (2 country, 4 region, 8 municipality, 10 neighbourhood).
  The country comes from the area's own or an enclosing area's
  `ISO3166-*` tag, else from GeoNames.
- **Region** (`l`): enclosing areas are found in copies of the polygons
  simplified with Douglas-Peucker to 50 m (not thinned by vertex count,
  which put German villages on the Sauer inside Luxembourg), and an
  enclosing area must also hold the area's whole box (so a neighbour
  across a river that holds only its point is not its parent): the name
  of the deepest enclosing area of level 6 or
  less (a D.C. ward: "District of Columbia"; a state: its country), else
  the GeoNames region of the place below or nearest to the point; empty
  for a country.
- **`w`/`q`**: the relation's own `wikipedia` / `wikidata` tags (not the
  name-and-point match other records get, which would pick the place node
  at the area's admin_centre). They join the wiki cross-ref lookup keyed by
  the relation (`admin_areas.add_admin_wiki_refs`), so with
  `--resolve-wikidata-titles` they are resolved like any other tag (a
  non-English tag becomes the item's English article, `wsrc: "wd"`), and
  with `--bundle-wiki-articles` their articles are bundled.
- **Areas the extract clips.** A Geofabrik extract keeps its neighbours'
  relations but only the members inside its polygon, so the D.C. extract
  has Arlington County and Alexandria without a polygon. Such an area of
  admin_level 5 or more (a clipped country or state is never "in" the map)
  is kept when a point can be found without its geometry: its `label`
  node when the extract has it, or its `admin_centre` node when that lies
  in the box of the members the extract has, unless the node lies in
  another area of the same level that the extract has whole (a label
  mapped across a border river); else a GeoNames populated
  place of the same name (or place X in the second-level division
  "X County") within 40 km (levels 5-6), 25 km (7) or 12 km (8-10) of those
  members. A miss is better than a wrong pin, so for twin border towns
  (Bristol TN/VA, Texarkana, Delmar) a candidate is dropped when the area's
  tags name a country or state it is not in (`ISO3166-2`, `is_in:state`,
  `is_in:state_code`, `is_in:country_code`) or when it lies inside a
  polygon the extract has of the same or a lower admin_level (that is
  another area: Bristol TN for Bristol VA), and the area is left out when
  the candidates left are in more than one GeoNames region. An area placed
  by its node takes its region and country from the GeoNames places of
  its name near its members when they agree on one region, not from the
  place nearest the node (Oberbillig's label, on the Moselle, is nearest
  to Wasserbillig in Luxembourg). The GeoNames table is the one the
  `reverse_geocoder` dependency ships (places over 1,000 people, CC BY 4.0,
  credited in the viewer's About panel), so nothing is downloaded. These
  records have no `bb`.
- **Duplicates.** The same name with the same box (within 1%) at two
  levels is kept once, at the lower level (compared within one name only).
  Records already in a reused search cache (`osm` id) are not added again.
- **Search.** The record is written under the prefixes of its other names
  too (and `cloud/search_shards.py` plans its leaves from them), in tier
  `c`. The map's search box matches an admin record on any of its names,
  on "<name> <type>" and on "<type> of <name>" ("City of Alexandria"),
  in any word order, skipping "of"/"de"/"la"/... for these records only
  (but not every word: "of" alone matches nothing), the streaming filter
  applying the same rule, and ranks it with a
  type bonus of 25 plus an admin_level bonus (country 200, state 120,
  county 80, municipality 40, ward 15), so "Arlington" lists the county
  above a shop called Arlington. The Find page matches the same forms.
- **Kiwix.** Every admin record gets a page (`search/<slug>.html`, a front
  article, `<body data-type="admin">`), titled `Name (type)` unless the
  name already says the type ("Alexandria (city)", "Arlington County"),
  with its other names in the text for full-text search. Front-article
  redirects `search/<slug>~<k>.html` carry the other titles Kiwix should
  suggest: "<Type> of <Name>" first, for city, town, village, borough,
  municipality, commune, canton, province and state ("City of Alexandria"),
  then the other names, six at most; "names the type" is a whole-word test
  ("Georgetown" gets "Town of Georgetown"). Kiwix's title search wants every
  typed word in the title. A page whose region or point came from GeoNames
  carries its credit. A `--xapian=builder` build writes the same pages and
  redirects, and xapianbuilder indexes them as libzim would: the page in both
  indexes, each redirect title in the title index at its redirect
  (`zim_writer.XapianCorpus`). Before 2026-10-02 a builder build wrote no page
  and its documents pointed at `s/<n>`, which does not exist
  (docs/search-prefix-locality.md, "Kiwix's own search"). The Rust packer
  ignores the front-article flag (zimru lists every HTML entry and redirect
  itself), so a `--zim-builder=rust` ZIM's A-Z list and random article also
  take `places.html` and the Wikipedia articles; its suggestions come from
  the Xapian title index and are the same.
- **Cost** (measured 2026-09-30, same flags with and without, no routing):
  D.C. about 19 areas, +40 KB ZIM (+0.2%), +6 KB search-data; Luxembourg
  about 360 areas, +232 KB (+0.4%), +81 KB search-data; build times within
  noise. The step alone:

  | input | areas | time | peak RSS Python / osmium |
  |---|---|---|---|
  | D.C. (21 MB) | 19 | 5 s | 0.28 / 2.7 GB |
  | Luxembourg (56 MB) | 361 | 7 s | 0.29 / 2.7 GB |
  | Belgium (820 MB), whole country | 3,674 | 34 s | 0.32 / 2.2 GB |
  | Belgium, Brussels box, no cut | 68 | 30 s | 0.22 / 2.2 GB |
  | Belgium, Brussels box, cut forced | 68 | 30 s | 0.20 / 3.8 GB |
  | synthetic, 53,074 relations, 3.3 M nodes | 51,074 | 21 s | 0.51 / 0.1 GB |

  `osmium tags-filter` reads the input at about 35 MB/s (Belgium: 23 s),
  so a continent (Europe, ~30 GB) costs ~15 min and the planet (~80 GB)
  ~40 min, estimated, not measured; the cut afterwards is small, its ID
  sets take ~3.8 GB, and only relations near the box reach Python. The
  osmium peaks are below the builds' own (~3.7 GB for D.C.; the address
  extraction runs the same `tags-filter`).
- **Older readers.** A viewer from before this ignores `al`, `bb`, `alt`
  and `osm`, scores the record with no type bonus, shows its type and
  region, and flies to its point at zoom 15; `map=` in the Kiwix page takes
  it to the fitted view. This viewer on an older ZIM finds no `admin`
  records and behaves as before.

## `search-data/`

- `search-data/manifest.json`:
  ```json
  {"total": 1397, "word_rule": 2, "chunks": {"mo": 12, "ca~r~c": 3, …},
   "sub_chunks": {"de": ["de-0", "de-1"], "ca": ["ca~r~c", "ca~s~p"], …},
   "char_split": {"ca": ["r", "s"]},
   "char_ranges": {"u5927": ["r4e00.4e8b", "u5b66", "u5b66~r4e00.4e10"]}}
  ```
  `chunks` maps a leaf to its record count. `sub_chunks`, `char_split` and
  `char_ranges` appear only when big prefixes were split: `sub_chunks`
  lists every leaf of a split prefix, `char_split` / `char_ranges` its
  character paths (leaf `prefix~path~tier`). A prefix is under
  `char_ranges` when small sibling leaves share one whose last path token
  is a code-point range `r<lo>.<hi>` (hex, inclusive); readers that do not
  know ranges ignore that key and read the prefix through `sub_chunks`
  (docs/search-prefix-locality.md, "Grouped siblings"). `word_rule` says how names were
  cut into words for keys and paths; absent means 1 (every ZIM before
  2026-10), 2 means marks continue a word
  (docs/search-prefix-locality.md, "Word rule").
- `search-data/{prefix}.json` is an array of records.
- **Words**: `cloud/search_shards.py` `words(norm(name), rule)`. Rule 2: a
  maximal run of alphanumerics and marks (`Mn`/`Mc`/`Me`), not `_`, never
  starting with a mark; rule 1: a run of alphanumerics. A record is indexed
  under its name's first two characters and each word of ≥ 2 characters
  (`prefixes_for`), and under each of its other names (`nn`, `alt`) the
  same way.
- **Prefix rule**: `cloud/search_shards.py` `prefix_key`. Normalize the
  word (NFKD, strip characters of canonical combining class ≠ 0 — not every
  `\p{M}` mark: Indic vowel signs stay — lower-case, spaces become `_`;
  docs/search-prefix-locality.md, "Text folding").
  - If the first character is non-ASCII, the key is `u<hex>` of that
    character.
  - Otherwise the key is the first two characters, with anything that isn't
    alphanumeric mapped to `_`. A missing or non-ASCII second character also
    becomes `_`.
- **Splits**: hash splits `{prefix}-{0..f}`, and character/tier leaves
  `{prefix}~{chars}~{tier}`, where tier is `c` places (and admin areas),
  `p` POIs, `s` streets or `a` addresses. The viewer's `search-shards`
  block implements the reader.
  `tests/search_shards_js.test.mjs` checks it against the Python planner.

## `category-index/`

- `category-index/manifest.json`:
  `{"total": n, "categories": {"poi": n, …}, "category_shards"?: …, "chips"?: {…}}`
- `category-index/{t}.json` holds every record of one type. Builds with
  `--no-llm-bundle` (every `streetzim` and production build) omit
  `addr`, `poi` and `street`. A category over 8 MB is written as
  geographic shards `{t}-g{hex}.json` instead, listed under
  `category_shards` in the manifest.
- `category-index/chip-{id}.json` holds one Find chip. Chip ids, labels and
  matching rules come from `cloud/chip_rules.py`; `rules_as_json()`
  exports them. Large chips are geographic shards
  `chip-{id}-g{hex}.json`, described in the chip's manifest entry
  `{label, count, bytes, sub_chunks?, layout?, shards?}`
  (`cloud/chip_shards.py`, `docs/find-chip-shards.md`).
