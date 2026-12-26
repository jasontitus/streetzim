#!/usr/bin/env python3
"""
Tests for the Overture Maps conflation path in `create_osm_zim.py`.

Covers three layers:

  1. `_normalize_street` — the string-folding helper every pass-2
     attribute key runs through. Idempotent, case-insensitive,
     Unicode-tolerant, applies the US street-suffix abbreviation
     table.
  2. `_STREET_ABBREV` — canary assertions on the abbreviation table
     itself so a typo doesn't silently break all pass-2 matches.
  3. `merge_overture_addresses` — end-to-end: build a minimal
     Overture parquet + a minimal OSM-feed JSONL, run the merge,
     assert on the pass-1 / pass-2 / appended outcomes.

Run with:
    pytest tests/test_overture.py
or directly:
    python3 -m pytest tests/test_overture.py -q

Requires duckdb (already in requirements.txt) and nothing else —
no real Overture parquet, no S3 access, no network.
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import sys

import pytest

# Load `create_osm_zim.py` as a module so we can import private
# helpers (`_normalize_street`, `_STREET_ABBREV`) without having to
# turn the file into a package. Uses importlib so the filename's
# `.py` suffix is irrelevant.
_REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
_SPEC = importlib.util.spec_from_file_location(
    "create_osm_zim", _REPO_ROOT / "create_osm_zim.py"
)
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules["create_osm_zim"] = _MOD
_SPEC.loader.exec_module(_MOD)

_normalize_street = _MOD._normalize_street
_STREET_ABBREV = _MOD._STREET_ABBREV
merge_overture_addresses = _MOD.merge_overture_addresses
merge_overture_places = _MOD.merge_overture_places


# ---------------------------------------------------------------------------
# _normalize_street
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("inp,expected", [
    # Empty / falsy input.
    ("", ""),
    (None, ""),

    # Basic suffix expansion.
    ("Ramona St", "ramona street"),
    ("Ramona Street", "ramona street"),
    ("Ramona St.", "ramona street"),
    ("ramona st", "ramona street"),

    # Alternate abbreviations for the same canonical.
    ("1600 Amphitheatre Pkwy", "1600 amphitheatre parkway"),
    ("1st Ave", "1st avenue"),
    ("1st Av", "1st avenue"),
    ("Main Blvd", "main boulevard"),
    ("Main Bl", "main boulevard"),

    # Directional prefixes.
    ("N Main St", "north main street"),
    ("SW 1st Ct", "southwest 1st court"),

    # Pre-normalized input is idempotent.
    ("north main street", "north main street"),
    ("ramona street", "ramona street"),

    # Punctuation variants collapse to spaces — `[a-z0-9]+` splits on
    # apostrophes and hyphens, which means "O'Reilly" becomes two
    # tokens. That's fine for pass-2 matching as long as BOTH sides
    # (Overture + OSM) get normalized the same way.
    ("Jean-Paul Ct.", "jean paul court"),
    ("O'Reilly Ave", "o reilly avenue"),

    # Unicode diacritics fold to ASCII.
    ("Café Lane", "cafe lane"),
    ("Niño Cir", "nino circle"),

    # ALL CAPS from OpenAddresses lowers correctly.
    ("RAMONA ST", "ramona street"),
])
def test_normalize_street(inp, expected):
    assert _normalize_street(inp) == expected


def test_normalize_street_is_idempotent():
    # Real-world identity: if we normalize, then normalize again, the
    # result shouldn't drift. This is what makes the pass-2 attr key
    # stable across repeated merges.
    samples = ["Ramona St", "1600 Amphitheatre Pkwy",
               "NE Martin Luther King Jr Blvd", "Café Lane",
               "1st Av"]
    for s in samples:
        once = _normalize_street(s)
        twice = _normalize_street(once)
        assert once == twice, f"drift on {s!r}: {once!r} → {twice!r}"


# ---------------------------------------------------------------------------
# _STREET_ABBREV — canary table
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("abbrev,canonical", [
    ("st",   "street"),
    ("str",  "street"),
    ("ave",  "avenue"),
    ("av",   "avenue"),
    ("blvd", "boulevard"),
    ("bl",   "boulevard"),
    ("rd",   "road"),
    ("dr",   "drive"),
    ("ln",   "lane"),
    ("ct",   "court"),
    ("pl",   "place"),
    ("hwy",  "highway"),
    ("pkwy", "parkway"),
    ("cir",  "circle"),
    ("ter",  "terrace"),
    ("ctr",  "center"),
    ("sq",   "square"),
    ("mt",   "mount"),
    ("ft",   "fort"),
    # Directional abbreviations.
    ("n",    "north"),
    ("s",    "south"),
    ("e",    "east"),
    ("w",    "west"),
    ("ne",   "northeast"),
    ("nw",   "northwest"),
    ("se",   "southeast"),
    ("sw",   "southwest"),
])
def test_street_abbrev_table_covers_known_shortforms(abbrev, canonical):
    assert _STREET_ABBREV[abbrev] == canonical


def test_street_abbrev_table_has_no_shadowed_canonicals():
    # Guard against a typo that makes an abbreviation expand to
    # another abbreviation instead of the canonical long form.
    canonicals = set(_STREET_ABBREV.values())
    shortforms = set(_STREET_ABBREV.keys())
    collisions = canonicals & shortforms
    assert not collisions, (
        "_STREET_ABBREV maps to a key that's also a shortform: "
        + f"{collisions}")


# ---------------------------------------------------------------------------
# merge_overture_addresses — end-to-end with a synthetic parquet.
# ---------------------------------------------------------------------------

@pytest.fixture
def duckdb_available():
    try:
        import duckdb  # noqa: F401
    except ImportError:
        pytest.skip("duckdb not installed; skipping end-to-end merge tests")
    return True


def _write_parquet(path: str, rows: list[dict]) -> None:
    """
    Build an Overture-shaped parquet from a list of plain dicts. We
    use DuckDB so the schema matches what `merge_overture_addresses`
    expects down to the nested `sources` list and the WKT point
    geometry; pyarrow schemas would drift from that shape too easily.
    """
    import duckdb
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    con.execute("""
        CREATE TABLE addr (
            number VARCHAR,
            street VARCHAR,
            postcode VARCHAR,
            address_levels STRUCT(value VARCHAR)[],
            sources STRUCT(dataset VARCHAR, record_id VARCHAR)[],
            wkt VARCHAR
        )
    """)
    for r in rows:
        levels_literal = (
            "[" + ", ".join(
                f"{{'value': '{lvl}'}}" for lvl in r.get("levels", [])
            ) + "]"
        )
        sources_literal = (
            "[" + ", ".join(
                f"{{'dataset': '{s[0]}', 'record_id': '{s[1]}'}}"
                for s in r.get("sources", [])
            ) + "]"
        )
        wkt = f"POINT ({r['lon']} {r['lat']})"
        con.execute(
            f"INSERT INTO addr VALUES ("
            f"  '{r['number']}', '{r['street']}', '{r.get('postcode', '')}', "
            f"  {levels_literal}, {sources_literal}, '{wkt}'"
            f")"
        )
    con.execute(f"COPY addr TO '{path}' (FORMAT PARQUET)")
    con.close()


def _write_jsonl(path: str, rows: list[dict]) -> None:
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, separators=(",", ":"), ensure_ascii=False) + "\n")


def test_merge_overture_adds_new_address_when_osm_has_none(
    duckdb_available, tmp_path
):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1600", "street": "Amphitheatre Pkwy",
        "lat": 37.422, "lon": -122.084,
        "levels": ["CA", "Mountain View"],
        "sources": [("Esri", "c-42")],     # NOT an OSM source
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])           # empty OSM side

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 1

    # Last line is the appended Overture record.
    appended = [json.loads(l) for l in open(jsonl) if l.strip()]
    assert len(appended) == 1
    rec = appended[0]
    assert rec["type"] == "addr"
    assert rec["subtype"] == "overture"     # provenance marker
    assert rec["name"].startswith("1600 Amphitheatre Pkwy")
    assert "Mountain View" in rec["name"]   # city suffix
    assert rec["lat"] == pytest.approx(37.422, abs=1e-5)
    assert rec["lon"] == pytest.approx(-122.084, abs=1e-5)


def test_merge_overture_skips_when_sources_link_to_osm(
    duckdb_available, tmp_path
):
    # Pass-1 dedupe: any row with an OSM source entry is dropped
    # regardless of coord/attr match state.
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1600", "street": "Amphitheatre Pkwy",
        "lat": 37.422, "lon": -122.084,
        "levels": [],
        "sources": [("OpenStreetMap", "n12345")],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 0, "OSM-sourced rows must be skipped in pass 1"


def test_merge_overture_skips_when_coord_matches_existing_osm(
    duckdb_available, tmp_path
):
    # Pass-2 dedupe: same ~1 m coord as an OSM addr record → skip.
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1600", "street": "Amphitheatre Pkwy",
        "lat": 37.42200, "lon": -122.08400,  # 5-decimal == same grid cell
        "levels": [], "sources": [("Esri", "c-42")],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "1600 Amphitheatre Pkwy, Mountain View",
        "type": "addr",
        "lat": 37.42200, "lon": -122.08400,
    }])

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 0


def test_merge_overture_skips_when_attr_matches_existing_osm(
    duckdb_available, tmp_path
):
    # Pass-2 dedupe: matching (number, normalized_street) even at a
    # DIFFERENT coordinate (OpenAddresses points off by 30 m from the
    # OSM geocode, common on rural roads).
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1029", "street": "RAMONA ST",           # uppercase
        "lat": 37.44200, "lon": -122.16100,                # displaced 30 m
        "levels": [], "sources": [("Esri", "c-99")],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "1029 Ramona Street, Palo Alto",           # expanded suffix
        "type": "addr",
        "lat": 37.44170, "lon": -122.16080,
    }])

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 0, (
        "normalized-street attr key must collapse 'RAMONA ST' and "
        + "'Ramona Street' so pass-2 catches the dup")


def test_merge_overture_keeps_far_cross_city_attr_match(
    duckdb_available, tmp_path
):
    # The cityless fallback is distance-limited. Same number+street far
    # away must not be treated as a duplicate, which was the original
    # 1029 Ramona cross-city data loss.
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1029", "street": "RAMONA ST",
        "lat": 37.44200, "lon": -122.16100,
        "levels": [], "sources": [("Esri", "c-99")],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "1029 Ramona Street, Ramona",
        "type": "addr",
        "lat": 33.04100, "lon": -116.86800,
    }])

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 1


@pytest.mark.parametrize(("osm_street", "osm_city", "new_street", "new_city"), [
    ("人民路", "上海市", "中国路", "上海市"),
    ("人民路", "上海市", "人民路", "北京市"),
    ("中央通り", "東京", "大通り", "東京"),
    ("Ленина", "Москва", "Мира", "Москва"),
    ("ガス", "東京", "カス", "東京"),
    ("Май", "Москва", "Маи", "Москва"),
])
def test_distinct_non_latin_addresses_survive_conflation(
    duckdb_available, tmp_path, osm_street, osm_city, new_street, new_city
):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1", "street": new_street,
        "lat": 31.3, "lon": 121.5,
        "levels": ["region", new_city], "sources": [],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": f"1 {osm_street}, {osm_city}", "type": "addr",
        "lat": 31.23, "lon": 121.47,
    }])
    result = merge_overture_addresses(str(parquet), str(jsonl))
    assert result["added"] == 1
    assert len(jsonl.read_text().splitlines()) == 2


@pytest.mark.parametrize(("name", "expected"), [
    ("  ÁVÉ. des Écoles ", "avenue des ecoles"),
    ("N. MAIN ST.", "north main street"),
    ("人民路，上海市", "人民路 上海市"),
    ("中央通り_東京", "中央通り 東京"),
    ("ЛЕНИНА, МОСКВА", "ленина москва"),
    ("ガス", "ガス"),
    ("Май", "май"),
    ("เมือง", "เมือง"),
])
def test_normalize_street_preserves_scripts_and_latin_matching(name, expected):
    from streetzim.addresses import _normalize_street
    assert _normalize_street(name) == expected
    assert _normalize_street(expected) == expected


@pytest.mark.parametrize(("name", "expected"), [
    ("№5 St", "no5 street"),
    ("℡ Plaza", "tel plaza"),
    ("𝐌𝐚𝐢𝐧 St", "main street"),
    ("Ⅻ Rue", "xii rue"),
    # Unaffected: no compatibility capitals.
    ("Straße", "straße"),
    ("Łódź Ave", "łodz avenue"),
    ("İstiklal Cd", "istiklal cd"),
])
def test_normalize_street_folds_compatibility_capitals_idempotently(name, expected):
    from streetzim.addresses import _normalize_street
    assert _normalize_street(name) == expected
    assert _normalize_street(expected) == expected


@pytest.mark.parametrize("escaped", [False, True])
def test_address_conflation_accepts_spaced_and_escaped_json(
    duckdb_available, tmp_path, escaped
):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1", "street": "Main St", "lat": 1.0, "lon": 2.0,
        "levels": [], "sources": [],
    }])
    jsonl = tmp_path / "feed.jsonl"
    line = json.dumps({"name": "1 Main St", "type": "addr", "lat": 1.0, "lon": 2.0})
    if escaped:
        line = line.replace('"type"', '"t\\u0079pe"').replace('"addr"', '"a\\u0064dr"')
    jsonl.write_text(line + "\n")
    result = merge_overture_addresses(str(parquet), str(jsonl))
    assert result["added"] == 0, "JSON serialization must not alter address identity"
    assert jsonl.read_text() == line + "\n"


def test_merge_overture_rejects_orphan_rows_missing_number_or_street(
    duckdb_available, tmp_path
):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [
        {"number": "",    "street": "A St", "lat": 1.0, "lon": 2.0,
         "levels": [], "sources": []},
        {"number": "100", "street": "",     "lat": 1.0, "lon": 2.0,
         "levels": [], "sources": []},
    ])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 0


def test_merge_overture_respects_bbox_filter(duckdb_available, tmp_path):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [
        {"number": "1", "street": "In St",
         "lat": 37.42, "lon": -122.08,                     # inside
         "levels": [], "sources": []},
        {"number": "2", "street": "Out Ave",
         "lat": 40.00, "lon": -74.00,                      # far outside
         "levels": [], "sources": []},
    ])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])

    # bbox order matches the rest of the codebase: (minlon, minlat, maxlon, maxlat)
    bbox = (-122.5, 37.3, -121.9, 37.5)
    result = merge_overture_addresses(str(parquet), str(jsonl), bbox=bbox)
    added = result["added"] if isinstance(result, dict) else result
    assert added == 1
    appended = [json.loads(l) for l in open(jsonl) if l.strip()]
    assert appended[0]["name"].startswith("1 In St")


def test_merge_overture_handles_empty_parquet(duckdb_available, tmp_path):
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 0


def _write_places_parquet(path: str, rows: list[dict],
                          shape: str = "categories") -> None:
    """Build an Overture-places-shaped parquet from plain dicts.

    Matches the columns `merge_overture_places` selects via DuckDB:
    `names.primary`, the category, `phones[]`, `websites[]`,
    `socials[]`, `brand.names.primary` + `brand.wikidata`, `sources[]`,
    and a WKT point for the geometry.

    `shape` is the release's category layout: "categories" (up to
    2026-08-19.0: `categories.primary` = row["category"]), "taxonomy"
    (2026-09-23.0 on: `taxonomy.primary` = row["taxonomy"], no
    `categories` column) or "both" (2026-08-19.0 carries both).
    """
    import duckdb
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    # `primary` is a DuckDB reserved keyword — quote the field name
    # both at CREATE TABLE time and in INSERT struct literals below
    # so the schema matches what Overture's real parquet exposes
    # (names.primary, categories.primary, brand.names.primary).
    con.execute("""
        CREATE TABLE places (
            names STRUCT("primary" VARCHAR),
            categories STRUCT("primary" VARCHAR),
            taxonomy STRUCT("primary" VARCHAR, hierarchy VARCHAR[],
                            alternates VARCHAR[]),
            basic_category VARCHAR,
            phones VARCHAR[],
            websites VARCHAR[],
            socials VARCHAR[],
            brand STRUCT(
                names STRUCT("primary" VARCHAR),
                wikidata VARCHAR
            ),
            sources STRUCT(dataset VARCHAR, record_id VARCHAR)[],
            wkt VARCHAR
        )
    """)
    def _lit_list(values: list[str]) -> str:
        return "[" + ", ".join(
            "'" + v.replace("'", "''") + "'" for v in values
        ) + "]"
    for r in rows:
        name = (r.get("name") or "").replace("'", "''")
        cat = (r.get("category") or "").replace("'", "''")
        tax = r.get("taxonomy")
        tax_lit = ("NULL" if tax is None else
                   f"{{\"primary\": '{tax}', 'hierarchy': ['x', '{tax}'], "
                   f"'alternates': []}}")
        brand_name = (r.get("brand") or "").replace("'", "''")
        brand_wd = (r.get("brand_wd") or "").replace("'", "''")
        sources_lit = (
            "[" + ", ".join(
                f"{{'dataset': '{s[0]}', 'record_id': '{s[1]}'}}"
                for s in r.get("sources", [])
            ) + "]"
        )
        wkt = f"POINT ({r['lon']} {r['lat']})"
        con.execute(
            "INSERT INTO places VALUES ("
            f"  {{\"primary\": '{name}'}}, "
            f"  {{\"primary\": '{cat}'}}, {tax_lit}, 'basic', "
            f"  {_lit_list(r.get('phones', []))}, "
            f"  {_lit_list(r.get('websites', []))}, "
            f"  {_lit_list(r.get('socials', []))}, "
            f"  {{'names': {{\"primary\": '{brand_name}'}}, "
            f"   'wikidata': '{brand_wd}'}}, "
            f"  {sources_lit}, '{wkt}'"
            f")"
        )
    drop = {"categories": "EXCLUDE (taxonomy, basic_category)",
            "taxonomy": "EXCLUDE (categories)", "both": ""}[shape]
    con.execute(f"COPY (SELECT * {drop} FROM places) TO '{path}' (FORMAT PARQUET)")
    con.close()


# ---------------------------------------------------------------------------
# merge_overture_places — POI enrichment + add-new.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(("osm_name", "enriched", "added"), [
    ("薬局", 0, 1),
    ("コンビニ", 1, 0),
])
def test_place_conflation_preserves_non_latin_name_identity(
    duckdb_available, tmp_path, osm_name, enriched, added
):
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "コンビニ", "category": "convenience_store", "lat": 35.7, "lon": 139.75,
        "websites": ["https://example.com/store"],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": osm_name, "type": "poi", "subtype": "amenity", "lat": 35.7, "lon": 139.75,
    }])
    result = merge_overture_places(str(parquet), str(jsonl))
    assert (result["enriched"], result["added"]) == (enriched, added)
    rows = [json.loads(line) for line in jsonl.read_text().splitlines()]
    if added:
        assert rows[0]["subtype"] == "amenity" and "ws" not in rows[0]
        assert rows[1]["source"] == "overture"
    else:
        assert rows[0]["subtype"] == "convenience_store"
        assert rows[0]["ws"] == "https://example.com/store"


@pytest.mark.parametrize("escaped", [False, True])
def test_place_enrichment_accepts_spaced_and_escaped_json(
    duckdb_available, tmp_path, escaped
):
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Local Cafe", "category": "cafe", "lat": 1.0, "lon": 2.0,
        "websites": ["https://example.com/cafe"],
    }])
    jsonl = tmp_path / "feed.jsonl"
    line = json.dumps({"name": "Local Cafe", "type": "poi", "subtype": "amenity",
                       "lat": 1.0, "lon": 2.0})
    if escaped:
        line = line.replace('"type"', '"t\\u0079pe"').replace('"poi"', '"p\\u006fi"')
    jsonl.write_text(line + "\n")
    result = merge_overture_places(str(parquet), str(jsonl))
    assert (result["enriched"], result["added"]) == (1, 0)
    rows = [json.loads(line) for line in jsonl.read_text().splitlines()]
    assert len(rows) == 1 and rows[0]["ws"] == "https://example.com/cafe"
    assert rows[0]["subtype"] == "cafe"


def test_merge_overture_places_enriches_existing_poi(
    duckdb_available, tmp_path
):
    # OSM has the HP Garage as a POI but with OMT's noisy `tourism`
    # subtype. Overture knows the same place at the same coord with
    # `museum` category + website + phone. Pass-1 enrichment:
    # rewrite the subtype to the clean category, add the fields, do
    # NOT duplicate the record.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "HP Garage",
        "category": "museum",
        "lat": 37.44453, "lon": -122.15269,
        "websites": ["https://www.hpgarage.com"],
        "phones": ["+16508574400"],
        "socials": [
            "https://www.facebook.com/hpgarage",
            "https://www.instagram.com/hpgarage",
        ],
        "brand": "HP", "brand_wd": "Q82525",
        "sources": [("meta", "a-1")],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "HP Garage",
        "type": "poi",
        "subtype": "tourism",   # OMT's noisy bucket
        "lat": 37.44453,
        "lon": -122.15269,
    }])

    out = merge_overture_places(str(parquet), str(jsonl))
    assert out["enriched"] == 1
    assert out["added"] == 0

    rows = [json.loads(l) for l in open(jsonl) if l.strip()]
    assert len(rows) == 1, "enrich must not duplicate the record"
    rec = rows[0]
    assert rec["subtype"] == "museum", (
        "generic OMT bucket must be replaced by Overture's clean category")
    assert rec["cat"] == "museum"
    assert rec["ws"] == "https://www.hpgarage.com"
    assert rec["p"] == "+16508574400"
    assert rec["soc"] == [
        "https://www.facebook.com/hpgarage",
        "https://www.instagram.com/hpgarage",
    ]
    assert rec["brand"] == "HP"
    assert rec["wd"] == "Q82525"
    # Explicit: `w` (Wikipedia tag key, used by OSM-sourced POIs
    # elsewhere in the record) MUST NOT be overwritten by Overture's
    # website. Regression guard against the 2026-04 collision that
    # broke mcpzim's Wikipedia lookup.
    assert "w" not in rec or rec["w"].startswith(("en:", "fr:", "de:", "es:")), (
        "Overture website must not be written to the Wikipedia-tag `w` slot")


def test_merge_overture_places_keeps_specific_subtype_over_category(
    duckdb_available, tmp_path
):
    # When OSM already has a SPECIFIC subtype (not a generic bucket),
    # Overture's category enrichment should NOT overwrite it. Only the
    # six noisy buckets (tourism/amenity/shop/attraction/leisure/etc.)
    # get rewritten.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Joe's Pizzeria",
        "category": "pizza_restaurant",
        "lat": 37.50, "lon": -122.20,
        "websites": ["https://joes.example"],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "Joe's Pizzeria",
        "type": "poi",
        "subtype": "restaurant",        # already specific; don't replace
        "lat": 37.50, "lon": -122.20,
    }])
    merge_overture_places(str(parquet), str(jsonl))
    rec = [json.loads(l) for l in open(jsonl) if l.strip()][0]
    assert rec["subtype"] == "restaurant", (
        "specific OSM subtype must survive Overture enrichment")
    assert rec["cat"] == "pizza_restaurant", (
        "Overture's category still lands in `cat` for display/filtering")


@pytest.mark.parametrize(("source", "props", "subtype_after"), [
    # tilemaker's profile has no class for amenity=restaurant and writes
    # the key; the record keeps the key in osm_key, so Overture still
    # refines it, as when its subtype was "amenity" itself.
    ("tilemaker", {"class": "amenity", "subclass": "restaurant"},
     "italian_restaurant"),
    ("tilemaker", {"class": "tourism", "subclass": "museum"},
     "italian_restaurant"),
    # sport was never a refinable bucket, raw or not.
    ("tilemaker", {"class": "sport", "subclass": "tennis"}, "tennis"),
    # A real OpenMapTiles class from the tilemaker profile.
    ("tilemaker", {"class": "shop", "subclass": "bakery"},
     "italian_restaurant"),
    # OpenFreeMap (Planetiler) has the specific class: unchanged.
    ("openfreemap", {"class": "restaurant", "subclass": "restaurant"},
     "restaurant"),
    ("openfreemap", {"class": "shop", "subclass": "books"},
     "italian_restaurant"),
])
def test_merge_overture_places_refines_by_tile_source(
    duckdb_available, tmp_path, source, props, subtype_after
):
    from streetzim.search_extract import search_record
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Da Mario", "category": "italian_restaurant",
        "lat": 43.73, "lon": 7.42,
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [search_record("Da Mario", "poi", props, 43.73, 7.42)])
    merge_overture_places(str(parquet), str(jsonl))
    rows = [json.loads(l) for l in open(jsonl) if l.strip()]
    assert len(rows) == 1, "enriched in place, not added"
    rec = rows[0]
    assert rec["subtype"] == subtype_after, source
    assert rec["cat"] == "italian_restaurant"


def test_merge_overture_places_twice_is_a_no_op_for_raw_key_records(
    duckdb_available, tmp_path
):
    # The first merge refines a tilemaker amenity=restaurant and drops
    # osm_key; a second merge (another Overture category for the same
    # place) must not refine it again, as when its subtype was "amenity".
    from streetzim.search_extract import search_record
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [search_record(
        "Da Mario", "poi", {"class": "amenity", "subclass": "restaurant"},
        43.73, 7.42)])
    first = tmp_path / "ov1.parquet"
    _write_places_parquet(str(first), [{
        "name": "Da Mario", "category": "italian_restaurant",
        "lat": 43.73, "lon": 7.42}])
    merge_overture_places(str(first), str(jsonl))
    once = open(jsonl, encoding="utf-8").read()
    rec = json.loads(once)
    assert rec["subtype"] == "italian_restaurant"
    assert "osm_key" not in rec
    second = tmp_path / "ov2.parquet"
    _write_places_parquet(str(second), [{
        "name": "Da Mario", "category": "pizza_restaurant",
        "lat": 43.73, "lon": 7.42}])
    merge_overture_places(str(second), str(jsonl))
    assert open(jsonl, encoding="utf-8").read() == once


def test_overture_may_refine():
    from streetzim.addresses import _overture_may_refine
    assert _overture_may_refine({"subtype": "amenity"})
    assert _overture_may_refine({"subtype": ""})
    assert _overture_may_refine({"subtype": "restaurant", "osm_key": "amenity"})
    assert _overture_may_refine({"subtype": "garden", "osm_key": "leisure"})
    assert not _overture_may_refine({"subtype": "restaurant"})
    assert not _overture_may_refine({"subtype": "tennis", "osm_key": "sport"})
    assert not _overture_may_refine({"subtype": "gate", "osm_key": "barrier"})


def test_merge_overture_places_adds_new_poi(duckdb_available, tmp_path):
    # Overture knows about a place OSM doesn't — e.g. a new restaurant
    # in the middle of nowhere. Pass-2 creates a fresh POI record
    # tagged `source="overture"` so downstream consumers can see
    # provenance.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Mystery Ramen House",
        "category": "ramen_restaurant",
        "lat": 37.77, "lon": -122.42,
        "websites": ["https://mystery.example"],
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    out = merge_overture_places(str(parquet), str(jsonl))
    assert out["added"] == 1
    assert out["enriched"] == 0
    rec = [json.loads(l) for l in open(jsonl) if l.strip()][0]
    assert rec["source"] == "overture"
    assert rec["subtype"] == "ramen_restaurant"
    assert rec["cat"] == "ramen_restaurant"
    assert rec["ws"] == "https://mystery.example"
    assert "w" not in rec, "Overture website must use `ws`, not `w`"


def test_merge_overture_places_skips_unnamed(duckdb_available, tmp_path):
    # Overture rows without a primary name are useless for our
    # chip-driven search UI — drop them silently.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "",
        "category": "restaurant",
        "lat": 37.5, "lon": -122.5,
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    out = merge_overture_places(str(parquet), str(jsonl))
    assert out["added"] == 0
    assert out["enriched"] == 0


def test_merge_overture_places_skips_uncategorized_new_poi(
    duckdb_available, tmp_path
):
    # A new Overture row with no `category.primary` is noise — we
    # wouldn't know which chip to put it under. Skip.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Unknown Thing",
        "category": "",
        "lat": 37.5, "lon": -122.5,
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    out = merge_overture_places(str(parquet), str(jsonl))
    assert out["added"] == 0


def test_merge_overture_places_drops_empty_enrichment_fields(
    duckdb_available, tmp_path
):
    # When Overture doesn't know a website / phone / socials for a
    # row, those keys MUST NOT land on the record (empty strings or
    # empty arrays would bloat every search-data chunk).
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Plain POI",
        "category": "cafe",
        "lat": 37.5, "lon": -122.5,
        # all enrichment fields intentionally absent
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    merge_overture_places(str(parquet), str(jsonl))
    rec = [json.loads(l) for l in open(jsonl) if l.strip()][0]
    # `cat` is always present when category is known.
    assert rec.get("cat") == "cafe"
    for empty_key in ("ws", "p", "soc", "brand", "wd"):
        assert empty_key not in rec, (
            f"empty enrichment field '{empty_key}' leaked onto record")


def test_merge_overture_places_preserves_non_poi_rows(
    duckdb_available, tmp_path
):
    # Regression guard: addresses + non-POI records (cities,
    # airports, streets) must survive the merge byte-identical —
    # they're filtered by `type != 'poi'` and passed through.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "New Cafe",
        "category": "cafe",
        "lat": 37.5, "lon": -122.5,
    }])
    jsonl = tmp_path / "feed.jsonl"
    survivors = [
        {"name": "123 Castro St", "type": "addr", "lat": 37.4, "lon": -122.1},
        {"name": "Palo Alto", "type": "place", "subtype": "city",
         "lat": 37.44, "lon": -122.15},
        {"name": "Castro St", "type": "street", "lat": 37.4, "lon": -122.1},
    ]
    _write_jsonl(str(jsonl), survivors)
    merge_overture_places(str(parquet), str(jsonl))
    rows = [json.loads(l) for l in open(jsonl) if l.strip()]
    # Survivors come first, added POI last.
    for i, expected in enumerate(survivors):
        actual = rows[i]
        assert actual["name"] == expected["name"]
        assert actual["type"] == expected["type"]
    assert rows[-1]["source"] == "overture"


def test_merge_overture_places_does_not_overwrite_existing_enrichment(
    duckdb_available, tmp_path
):
    # If OSM already carried `wd` (wikidata Q-ID) from the wiki
    # cross-ref pass, Overture's brand.wikidata must NOT clobber it —
    # OSM's wiki is entity-level, Overture's is brand-level (often
    # different Q-IDs).
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Stanford Museum",
        "category": "museum",
        "lat": 37.43, "lon": -122.17,
        "brand_wd": "Q99999",  # Overture's brand Q-ID (random)
    }])
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "Stanford Museum",
        "type": "poi",
        "subtype": "museum",
        "wd": "Q5035378",                   # OSM's entity Q-ID
        "lat": 37.43, "lon": -122.17,
    }])
    merge_overture_places(str(parquet), str(jsonl))
    rec = [json.loads(l) for l in open(jsonl) if l.strip()][0]
    assert rec["wd"] == "Q5035378", (
        "OSM entity Q-ID must win over Overture brand Q-ID")


def test_merge_overture_preserves_existing_feed_rows(duckdb_available, tmp_path):
    # Regression guard: we append to the JSONL — never rewrite. OSM
    # records must survive every merge pass byte-for-byte.
    parquet = tmp_path / "ov.parquet"
    _write_parquet(str(parquet), [{
        "number": "1600", "street": "Amphitheatre Pkwy",
        "lat": 37.422, "lon": -122.084,
        "levels": ["CA", "Mountain View"], "sources": [],
    }])
    jsonl = tmp_path / "feed.jsonl"
    original = [
        {"name": "500 Castro St, Mountain View", "type": "addr",
         "lat": 37.396, "lon": -122.079},
        {"name": "Computer History Museum", "type": "poi", "subtype": "museum",
         "lat": 37.414, "lon": -122.077},
    ]
    _write_jsonl(str(jsonl), original)
    before = pathlib.Path(jsonl).read_text(encoding="utf-8")

    result = merge_overture_addresses(str(parquet), str(jsonl))
    added = result["added"] if isinstance(result, dict) else result
    assert added == 1

    after = pathlib.Path(jsonl).read_text(encoding="utf-8")
    # Original lines must still appear verbatim as the file prefix.
    assert after.startswith(before), "merge must not rewrite existing rows"


# ---------------------------------------------------------------------------
# Category schema change: `categories` (to 2026-08-19.0) → `taxonomy`
# (2026-09-23.0 on). streetzim/overture.py maps taxonomy back to the old
# names the chips and the generic-bucket refinement use.
# ---------------------------------------------------------------------------

from streetzim.overture import (  # noqa: E402
    overture_category,
    overture_release,
)
from streetzim.overture_taxonomy import (  # noqa: E402
    LEGACY_NAMES,
    TAXONOMY_TO_LEGACY,
)


def test_overture_category_prefers_categories_then_maps_taxonomy():
    assert overture_category({"primary": "dentist"}, {"primary": "dental_clinic"}) == "dentist"
    assert overture_category(None, {"primary": "dental_clinic"}) == "dentist"
    assert overture_category({"primary": None}, {"primary": "auto_dealer"}) == "car_dealer"
    # Same name in both vocabularies.
    assert overture_category(None, {"primary": "museum"}) == "museum"
    # Newer than the table: nearest ancestor with an old name (mapped or
    # unchanged), else the leaf itself.
    assert overture_category(None, {"primary": "sport_league", "hierarchy": [
        "sports_and_recreation", "sport_league"]}) == "active_life"
    assert overture_category(None, {"primary": "counseling", "hierarchy": [
        "health_care", "outpatient_care_facility", "behavioral_or_mental_health_clinic",
        "counseling"]}) == "counseling_and_mental_health"
    assert overture_category(None, {"primary": "brand_new", "hierarchy": [
        "not_a_category", "brand_new"]}) == "brand_new"
    assert overture_category(None, {"primary": "brand_new"}) == "brand_new"
    assert overture_category(None, None) == ""
    assert overture_category(None, {"primary": None, "hierarchy": None}) == ""


def test_taxonomy_table_is_sorted_and_one_step():
    assert list(TAXONOMY_TO_LEGACY) == sorted(TAXONOMY_TO_LEGACY)
    # A mapped name is never itself a taxonomy key: one lookup is final.
    assert not set(TAXONOMY_TO_LEGACY.values()) & set(TAXONOMY_TO_LEGACY)
    assert all(k != v for k, v in TAXONOMY_TO_LEGACY.items())
    # Every mapped name is an old name.
    assert set(TAXONOMY_TO_LEGACY.values()) <= LEGACY_NAMES
    assert len(TAXONOMY_TO_LEGACY) == 607 and len(LEGACY_NAMES) == 1984
    # Renames that land in chips (cloud/chip_rules.py) or the generic
    # buckets merge_overture_places refines.
    for new, old in [("dental_clinic", "dentist"), ("lodging", "accommodation"),
                     ("historic_site", "landmark_and_historical_building"),
                     ("shopping_mall", "shopping_center"), ("atm", "atms")]:
        assert TAXONOMY_TO_LEGACY[new] == old


def test_a_doctors_office_is_called_doctors():
    """Not "diagnostic_services", its old Overture name."""
    from cloud.chip_rules import CHIP_RULES
    health = next(r for r in CHIP_RULES if r.id == "health")
    for tax in ({"primary": "doctors_office"},
                {"primary": "a_new_leaf", "hierarchy": ["health_care", "doctors_office", "a_new_leaf"]}):
        assert overture_category(None, tax) == "doctors"
    assert "doctors" in health.subtypes
    assert overture_category({"primary": "diagnostic_services"}, None) == "diagnostic_services"


def test_new_taxonomy_leaf_lands_in_its_old_chip():
    # 2026-09-23.1 split `hospital` into general_hospital etc.: the leaf has
    # no old name, its parent does, and the Health chip keeps the place.
    from cloud.chip_rules import CHIP_RULES, record_matches_chip
    cat = overture_category(None, {"primary": "general_hospital", "hierarchy": [
        "health_care", "hospital", "general_hospital"]})
    assert cat == "hospital"
    rec = {"t": "poi", "s": cat, "n": "Centre Hospitalier Princesse Grace"}
    assert [c.id for c in CHIP_RULES if record_matches_chip(rec, c)] == ["health"]


@pytest.mark.parametrize("shape", ["categories", "taxonomy", "both"])
def test_merge_overture_places_each_category_shape(duckdb_available, tmp_path, shape):
    # One fixture per release layout; every layout yields the old names.
    parquet = tmp_path / "ov.parquet"
    rows = [
        {"name": "HP Garage", "category": "museum", "taxonomy": "museum",
         "lat": 37.44453, "lon": -122.15269},
        {"name": "Smile Dental", "category": "dentist", "taxonomy": "dental_clinic",
         "lat": 37.40, "lon": -122.10},
        {"name": "Grand Hotel", "category": "accommodation", "taxonomy": "lodging",
         "lat": 37.41, "lon": -122.11},
        {"name": "Nameless Cat", "category": "", "taxonomy": None,
         "lat": 37.42, "lon": -122.12},
    ]
    _write_places_parquet(str(parquet), rows, shape=shape)
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [{
        "name": "HP Garage", "type": "poi", "subtype": "tourism",
        "lat": 37.44453, "lon": -122.15269,
    }])
    out = merge_overture_places(str(parquet), str(jsonl))
    assert (out["enriched"], out["added"]) == (1, 2)
    recs = {r["name"]: r for r in (json.loads(l) for l in open(jsonl) if l.strip())}
    assert recs["HP Garage"]["subtype"] == recs["HP Garage"]["cat"] == "museum"
    assert recs["Smile Dental"]["subtype"] == recs["Smile Dental"]["cat"] == "dentist"
    assert recs["Grand Hotel"]["cat"] == "accommodation"
    assert "Nameless Cat" not in recs, "uncategorized add-new rows are skipped"


def test_merge_overture_places_both_columns_prefers_categories(duckdb_available, tmp_path):
    # 2026-08-19.0 carries both; `categories` decides, so builds on that
    # release are unchanged.
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [{
        "name": "Odd One", "category": "museum", "taxonomy": "dental_clinic",
        "lat": 37.5, "lon": -122.2}], shape="both")
    jsonl = tmp_path / "feed.jsonl"
    _write_jsonl(str(jsonl), [])
    merge_overture_places(str(parquet), str(jsonl))
    assert json.loads(open(jsonl).readline())["cat"] == "museum"


def test_overture_release_from_metadata_or_name(duckdb_available, tmp_path):
    import duckdb
    tagged = tmp_path / "anything.parquet"
    duckdb.connect().execute(
        f"COPY (SELECT 1 a) TO '{tagged}' (FORMAT PARQUET, "
        "KV_METADATA {overture_release: '2026-09-23.1'})")
    assert overture_release(str(tagged)) == "2026-09-23.1"
    named = tmp_path / "places-monaco-2026-08-19.0.parquet"
    duckdb.connect().execute(f"COPY (SELECT 1 a) TO '{named}' (FORMAT PARQUET)")
    assert overture_release(str(named)) == "2026-08-19.0"
    assert overture_release(str(tmp_path / "missing.parquet")) is None
    assert overture_release(None) is None


def test_overture_credits_record_release():
    from streetzim.zim_writer import _add_overture_credits

    class Creator:
        def __init__(self):
            self.items = []

        def add_item(self, item):
            self.items.append(item)

    def item(path, title, mime, data):
        return json.loads(data)

    def credits(release):
        c = Creator()
        _add_overture_credits(c, item, overture_sources=["meta"],
                              overture_themes=["addresses", "places"],
                              overture_release=release)
        return c.items[0]

    doc = credits({"addresses": "2026-09-23.1", "places": "2026-09-23.1"})
    assert doc["release"] == "2026-09-23.1"
    doc = credits({"addresses": "2026-08-19.0", "places": "2026-09-23.1"})
    assert "release" not in doc
    assert doc["releases"] == {"addresses": "2026-08-19.0", "places": "2026-09-23.1"}
    doc = credits({"addresses": None, "places": None})
    assert "release" not in doc and "releases" not in doc


# ---------------------------------------------------------------------------
# osm_key: tilemaker's raw-key class survives extraction for this merge.
# ---------------------------------------------------------------------------

# Tile 14/8529/5973 covers Monaco; MVT coordinates are 0..4096 in tile space.
_OSM_KEY_TILE = (14, 8529, 5973)
_OSM_KEY_POIS = [
    # tilemaker: no OpenMapTiles class for amenity=restaurant.
    {"name": "Da Mario", "class": "amenity", "subclass": "restaurant"},
    # OpenFreeMap / Planetiler: the class is already specific.
    {"name": "Chez Paul", "class": "restaurant", "subclass": "restaurant"},
]


def _osm_key_tile():
    import gzip
    mvt = pytest.importorskip("mapbox_vector_tile")
    return gzip.compress(mvt.encode([{"name": "poi", "features": [
        {"geometry": f"POINT({1000 + 1000 * i} 2000)", "properties": p}
        for i, p in enumerate(_OSM_KEY_POIS)]}]))


def _extract_streaming(tmp_path) -> list[dict]:
    """extract_searchable_features(mbtiles_path=...), as builds call it
    (the _process_tile_partition workers), in a subprocess because spawn
    workers need an importable __main__."""
    import sqlite3
    import subprocess
    import textwrap
    mbtiles = tmp_path / "t.mbtiles"
    con = sqlite3.connect(mbtiles)
    con.execute("CREATE TABLE metadata (name TEXT, value TEXT)")
    con.execute("CREATE TABLE tiles (zoom_level INT, tile_column INT, "
                "tile_row INT, tile_data BLOB)")
    z, x, y = _OSM_KEY_TILE
    con.execute("INSERT INTO tiles VALUES (?, ?, ?, ?)",
                (z, x, (1 << z) - 1 - y, _osm_key_tile()))
    con.commit()
    con.close()
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    script = tmp_path / "run.py"
    script.write_text(textwrap.dedent(f"""
        import sys
        sys.path.insert(0, {str(_REPO_ROOT)!r})
        from streetzim.search_extract import extract_searchable_features
        if __name__ == "__main__":
            print("PATH=" + extract_searchable_features(
                mbtiles_path={str(mbtiles)!r}, output_dir={str(out_dir)!r}))
    """))
    res = subprocess.run([sys.executable, str(script)], capture_output=True,
                         text=True, timeout=300)
    assert res.returncode == 0, res.stderr[-2000:]
    path = [l for l in res.stdout.splitlines() if l.startswith("PATH=")][0][5:]
    return [json.loads(l) for l in open(path, encoding="utf-8")]


def test_streaming_extraction_writes_osm_key_and_overture_refines(
    duckdb_available, tmp_path
):
    recs = {r["name"]: r for r in _extract_streaming(tmp_path)}
    assert recs["Da Mario"]["subtype"] == "restaurant"
    assert recs["Da Mario"]["osm_key"] == "amenity"
    assert "osm_key" not in recs["Chez Paul"]

    jsonl = tmp_path / "feed.jsonl"
    # Written as extraction writes it (compact: the merge pre-filters on
    # '"type":"poi"').
    jsonl.write_text("".join(json.dumps(r, separators=(",", ":")) + "\n"
                             for r in recs.values()))
    parquet = tmp_path / "ov.parquet"
    _write_places_parquet(str(parquet), [
        {"name": r["name"], "category": "italian_restaurant",
         "lat": r["lat"], "lon": r["lon"]} for r in recs.values()])
    merge_overture_places(str(parquet), str(jsonl))
    after_rows = [json.loads(l) for l in open(jsonl, encoding="utf-8")]
    assert len(after_rows) == 2, "both must be enriched in place, not added"
    after = {r["name"]: r for r in after_rows}
    # The tilemaker record is refined, as when its subtype was "amenity";
    # the OpenFreeMap one keeps its specific class.
    assert after["Da Mario"]["subtype"] == "italian_restaurant"
    assert after["Chez Paul"]["subtype"] == "restaurant"
    assert "osm_key" not in after["Da Mario"]


def test_type_prefilter_keeps_non_ascii_lines_on_the_fast_path(
    duckdb_available, tmp_path, monkeypatch
):
    """search_extract writes the feed with ensure_ascii, so every non-ASCII
    name arrives as \\u escapes. Such lines of other types must not go
    through json.loads (a continent's worth in non-Latin regions), and the
    merges must still find escaped addresses and POIs."""
    from streetzim import addresses
    street = {"name": "Straße 中央通り", "type": "street", "lat": 35.7, "lon": 139.75}
    addr = {"name": "1 Straße", "type": "addr", "lat": 1.0, "lon": 2.0,
            "street": "Straße", "housenumber": "1"}
    poi = {"name": "コンビニ", "type": "poi", "subtype": "amenity",
           "lat": 35.7, "lon": 139.75}
    lines = [json.dumps(r, separators=(",", ":")) for r in (street, addr, poi)]
    assert all("\\u" in line for line in lines)
    jsonl = tmp_path / "feed.jsonl"
    jsonl.write_text("".join(line + "\n" for line in lines))

    parsed = []
    real_loads = json.loads

    def loads(s, *a, **kw):
        parsed.append(s)
        return real_loads(s, *a, **kw)

    monkeypatch.setattr(addresses.json, "loads", loads)
    places = tmp_path / "places.parquet"
    _write_places_parquet(str(places), [{
        "name": "コンビニ", "category": "convenience_store", "lat": 35.7, "lon": 139.75,
        "websites": ["https://example.com/store"],
    }])
    result = merge_overture_places(str(places), str(jsonl))
    assert (result["enriched"], result["added"]) == (1, 0)
    addrs = tmp_path / "addr.parquet"
    _write_parquet(str(addrs), [{
        "number": "1", "street": "Straße", "lat": 1.0, "lon": 2.0,
        "levels": [], "sources": [],
    }])
    assert merge_overture_addresses(str(addrs), str(jsonl))["added"] == 0
    assert parsed, "the address and POI lines are parsed"
    assert not any(s.strip() == lines[0] for s in parsed if isinstance(s, str))
    out = jsonl.read_text().splitlines()
    assert out[:2] == lines[:2], "lines that are not enriched keep their bytes"
    assert real_loads(out[2])["ws"] == "https://example.com/store"


@pytest.mark.parametrize("record", [
    {"name": "x", "type": "addr"},
    {"name": "中央", "type": "addr"},
    {"name": "Café", "type": "poi"},
    {"name": "\x01", "type": "poi"},
])
def test_type_prefilter_never_misses_a_record(record):
    from streetzim.addresses import _may_be_type
    wanted = f'"{record["type"]}"'
    for ascii_only in (True, False):
        for seps in ((",", ":"), (", ", ": ")):
            line = json.dumps(record, ensure_ascii=ascii_only, separators=seps)
            assert _may_be_type(line, wanted)
            # Escaped ASCII (not written by json.dumps) still goes to the parser.
            assert _may_be_type(line.replace('"type"', '"t\\u0079pe"').replace(
                wanted, wanted.replace(wanted[1], "\\u%04x" % ord(wanted[1]), 1)), wanted)
    other = json.dumps({"name": "Straße 中央 ガス", "type": "street"})
    assert not _may_be_type(other, wanted)


# ---------------------------------------------------------------------------
# _sample_overture_themes_in_cache — which Overture credits a build that
# reuses its search features (--skip-address-extract) still owes.
# ---------------------------------------------------------------------------

_OSM = [{"type": "addr", "name": "1 Rue A", "lat": 1.0, "lon": 1.0},
        {"type": "poi", "name": "Cafe", "subtype": "cafe", "lat": 1.0, "lon": 1.0}]
_ADDRESS = {"type": "addr", "subtype": "overture", "name": "2 Rue A", "lat": 1.0, "lon": 1.0}
_PLACE = {"type": "poi", "source": "overture", "name": "Bar", "lat": 1.0, "lon": 1.0}


@pytest.mark.parametrize("rows,themes", [
    (_OSM, []),
    (_OSM + [_ADDRESS], ["addresses"]),
    (_OSM + [_PLACE], ["places"]),
    (_OSM + [_PLACE, _ADDRESS], ["addresses", "places"]),
])
def test_cached_features_name_their_overture_themes(tmp_path, rows, themes):
    from streetzim.addresses import _sample_overture_themes_in_cache
    jsonl = tmp_path / "features.jsonl"
    _write_jsonl(str(jsonl), rows)
    assert _sample_overture_themes_in_cache(str(jsonl)) == themes


def test_the_address_merge_writes_the_marker_the_sample_looks_for(duckdb_available, tmp_path):
    from streetzim.addresses import _sample_overture_themes_in_cache
    parquet, jsonl = tmp_path / "ov.parquet", tmp_path / "feed.jsonl"
    _write_parquet(str(parquet), [{"number": "1600", "street": "Amphitheatre Pkwy", "lat": 37.422,
                                   "lon": -122.084, "levels": ["CA"], "sources": [("Esri", "c-42")]}])
    _write_jsonl(str(jsonl), [])
    merge_overture_addresses(str(parquet), str(jsonl))
    assert _sample_overture_themes_in_cache(str(jsonl)) == ["addresses"]


def _rows(n, row):
    return "".join(json.dumps({**row, "name": f"{i} {row['name']}"}, separators=(",", ":")) + "\n" for i in range(n))


@pytest.mark.parametrize("streets,megabytes", [(20_000, 0), (6_000, 40)])
def test_the_overture_rows_are_found_wherever_they_are(tmp_path, streets, megabytes):
    """The merge appends its addresses after the extract's own records and
    before the administrative areas: a sample of the head, the middle and
    the tail did not reach them."""
    from streetzim.addresses import _sample_overture_themes_in_cache
    jsonl = tmp_path / "features.jsonl"
    street = {"name": "Rue A" + "a" * 60, "type": "street", "lat": 1.0, "lon": 1.0}
    area = {"name": "Commune" + "b" * 60, "type": "admin", "lat": 1.0, "lon": 1.0}
    with open(jsonl, "w", encoding="utf-8") as f:
        head = _rows(streets, street)
        for _ in range(1 + megabytes * 1_000_000 // len(head)):
            f.write(head)
        f.write(_rows(3, _ADDRESS))
        f.write(_rows(7_000, area))
    assert _sample_overture_themes_in_cache(str(jsonl)) == ["addresses"]
    with open(jsonl, "a", encoding="utf-8") as f:
        f.write(json.dumps(_PLACE))                    # spaced JSON, no newline at the end
    assert _sample_overture_themes_in_cache(str(jsonl)) == ["addresses", "places"]


@pytest.mark.parametrize("row", [
    {"type": "poi", "name": 'A "subtype":"overture" "source":"overture"', "subtype": "cafe"},
    {"type": "poi", "name": "Overture", "subtype": "overture"},          # not an address
    {"type": "addr", "name": "1 Rue A", "source": "overture_like"},
])
def test_other_records_credit_nothing(tmp_path, row):
    from streetzim.addresses import _sample_overture_themes_in_cache
    jsonl = tmp_path / "features.jsonl"
    _write_jsonl(str(jsonl), [row])
    assert _sample_overture_themes_in_cache(str(jsonl)) == []
    jsonl.write_text("")
    assert _sample_overture_themes_in_cache(str(jsonl)) == []
