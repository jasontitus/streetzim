"""Malformed OSM IDs must not poison otherwise valid SPARQL batches."""
import re
import urllib.error

import pytest

import wikidata_cache as wc


@pytest.fixture(autouse=True)
def waits(monkeypatch):
    """The pauses refetch_units makes, without making them."""
    made = []
    monkeypatch.setattr(wc.time, "sleep", made.append)
    monkeypatch.setattr(wc, "_units_waited", 0.0)
    monkeypatch.setattr(wc, "units_left_out", set())
    return made


def test_malformed_osm_id_does_not_drop_neighboring_valid_facts(monkeypatch):
    valid = [f"Q{number}" for number in range(100, 140)]
    malformed = "Q17287873;Q17287878"  # Observed in the Netherlands PBF.
    requested = []

    def endpoint(query, **kwargs):
        values = query.split("VALUES ?item {", 1)[1].split("}", 1)[0]
        if malformed in values:
            raise urllib.error.HTTPError("https://example.test", 400, "Bad query", {}, None)
        qids = re.findall(r"wd:(Q[1-9][0-9]*)", values)
        requested.extend(qids)
        return [{"item": {"value": f"http://www.wikidata.org/entity/{qid}"},
                 "itemLabel": {"value": f"Label {qid}"}} for qid in qids]

    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    results = wc.fetch_wikidata_batch(valid[:20] + [malformed] + valid[20:])
    assert set(results) == set(valid)
    assert requested == valid
    assert all(entry["label"] == f"Label {qid}" for qid, entry in results.items())


@pytest.mark.parametrize("qid", ["Q0", "Q01", "Q1;Q2", "Q1\n", "Q١", "Q1 } #", "Q10000000000", "", None, 42])
def test_invalid_ids_never_reach_sparql(monkeypatch, qid):
    def forbidden(*args, **kwargs):
        pytest.fail("invalid IDs reached the endpoint")
    monkeypatch.setattr(wc, "_run_sparql", forbidden)
    assert wc.fetch_wikidata_batch([qid]) == {}


def test_build_filters_cached_extraction_without_mutating_source(monkeypatch, tmp_path, capsys):
    features = {"Q31": {"name": "Belgium"}, "Q1;Q2": {"name": "Ambiguous"},
                "Q32": {"name": "Luxembourg"}}
    wc.save_cache(tmp_path, {"Q31": {"qid": "Q31", "label": "Belgium"}}, features)
    monkeypatch.setattr(wc, "extract_qids_from_pbf", lambda *a, **k: features)
    requested = []

    def properties(qids, **kwargs):
        requested.extend(qids)
        return {qid: {"qid": qid, "label": "Luxembourg"} for qid in qids}

    monkeypatch.setattr(wc, "fetch_wikidata_batch", properties)
    assert wc.build_cache(pbf_path="fixture.pbf", cache_dir=tmp_path, skip_extracts=True) == tmp_path
    assert requested == ["Q32"]
    assert set(wc.load_cache(tmp_path)) == {"Q31", "Q32"}
    assert "Q1;Q2" in features
    assert "malformed" in capsys.readouterr().out.lower()


# ---- areas and elevations in one unit ---------------------------------------

def _row(qid, **values):
    return {"item": {"value": f"http://www.wikidata.org/entity/{qid}"},
            **{k: {"value": v} for k, v in values.items()}}


def test_areas_and_elevations_are_read_in_si_units(monkeypatch):
    """wdt: is a bare number: 340 (hectares) became 340 km², 14505 (feet)
    14505 m. The normalized value (psn:) is in m² and m; only the best-ranked
    statements, as wdt: gives. (Query text and conversion only: this does not
    ask Wikidata.)"""
    queries = []

    def endpoint(query, **kwargs):
        queries.append(" ".join(query.split()))
        return [_row("Q1", area="3400000", elev="4421.124"), _row("Q2", area="21220", elev="-413")]

    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    got = wc.fetch_wikidata_batch(["Q1", "Q2"])
    for prop, var in (("P2046", "area"), ("P2044", "elev")):
        assert (f"OPTIONAL {{ ?item p:{prop} ?{var}St . ?{var}St a wikibase:BestRank ; "
                f"psn:{prop}/wikibase:quantityAmount ?{var} . }}") in queries[0]
        assert f"wdt:{prop}" not in queries[0]
    assert (got["Q1"]["area_km2"], got["Q1"]["elevation_m"]) == (3.4, 4421)
    assert (got["Q2"]["area_km2"], got["Q2"]["elevation_m"]) == (0.02, -413)


OLD = {"qid": "Q1", "label": "Park", "area_km2": 340, "elevation_m": 14505, "extract": "A park.",
       "wikipedia_title": "Park", "osm_name": "Parc", "lat": 1.0, "lon": 2.0}


def _features(monkeypatch, *qids):
    monkeypatch.setattr(wc, "extract_qids_from_pbf", lambda pbf, cache_dir=None: {q: {} for q in qids})


def test_facts_cached_without_their_unit_are_fetched_again_once(monkeypatch, tmp_path):
    """340 (hectares) as km², 14505 (feet) as m: only those two are asked for
    again, and only of the entries that have one; the rest of the entry stays."""
    wc.save_cache(tmp_path, {"Q1": dict(OLD), "Q2": {**OLD, "qid": "Q2"}, "Q3": {"qid": "Q3", "label": "Bar"},
                             "Q9": {**OLD, "qid": "Q9"}})                    # another region's
    _features(monkeypatch, "Q1", "Q2", "Q3")
    asked = []

    def endpoint(query, **kw):
        asked.append(re.findall(r"wd:(Q[0-9]+)", query))
        return [_row("Q1", area="3400000", elev="4421.124"), _row("Q1", area="1"), _row("Q2")]
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    wc.build_cache(pbf_path="x", cache_dir=tmp_path)
    assert asked == [["Q1", "Q2"]]
    got = wc.load_cache(tmp_path)
    assert got["Q1"] == {**OLD, "area_km2": 3.4, "elevation_m": 4421, "si_units": True}
    assert got["Q2"] == {**{k: v for k, v in {**OLD, "qid": "Q2"}.items()
                           if k not in ("area_km2", "elevation_m")}, "si_units": True}
    assert got["Q9"]["area_km2"] == 340
    zim = wc.load_cache_for_zim(tmp_path, qids=["Q1", "Q2"])
    assert (zim["Q1"]["a"], zim["Q1"]["e"], zim["Q1"]["x"]) == (3.4, 4421, "A park.")
    wc.build_cache(pbf_path="x", cache_dir=tmp_path)
    assert len(asked) == 1


def test_an_offline_build_keeps_its_cache_and_shows_no_unknown_unit(monkeypatch, tmp_path, waits):
    """A wrong number that looks right is worse than none; the cache keeps it,
    so that the next build asks again."""
    entries = {f"Q{n}": {**OLD, "qid": f"Q{n}"} for n in range(1000, 1999)}
    wc.save_cache(tmp_path, entries)
    _features(monkeypatch, *entries)
    tries = []

    def offline(query, **kw):
        tries.append(1)
        raise wc.TransientError("URLError: no route to host")
    monkeypatch.setattr(wc, "_run_sparql", offline)
    wc.build_cache(pbf_path="x", cache_dir=tmp_path)
    assert (len(tries), waits) == (2, [30.0])    # once more, not once per batch
    assert wc.load_cache(tmp_path) == entries
    zim = wc.load_cache_for_zim(tmp_path, qids=["Q1000"])
    assert zim == {"Q1000": {"l": "Park", "x": "A park."}}


def test_a_cache_that_cannot_be_written_still_serves_the_build(monkeypatch, tmp_path, capsys):
    """... with the numbers it fetched, though they cannot be kept."""
    monkeypatch.setattr(wc, "_unsaved_units", {})
    wc.save_cache(tmp_path, {"Q1": dict(OLD)})
    _features(monkeypatch, "Q1")
    monkeypatch.setattr(wc, "_run_sparql", lambda q, **kw: [_row("Q1", area="3400000")])

    def refuse(*a, **k):
        raise PermissionError(13, "Permission denied")
    monkeypatch.setattr(wc, "save_cache", refuse)
    assert wc.build_cache(pbf_path="x", cache_dir=tmp_path) == tmp_path
    assert "cannot save" in capsys.readouterr().out
    assert wc.load_cache_for_zim(tmp_path, qids=["Q1"]) == {"Q1": {"l": "Park", "a": 3.4, "x": "A park."}}
    assert wc.load_cache(tmp_path) == {"Q1": OLD}


def test_a_refetch_leaves_alone_what_another_build_saved_meanwhile(monkeypatch, tmp_path):
    wc.save_cache(tmp_path, {"Q1": dict(OLD)})
    stale = wc.load_cache(tmp_path)

    def endpoint(query, **kw):
        wc.save_cache(tmp_path, {"Q1": {**OLD, "population": 7, "extract": "Longer."}})
        return [_row("Q1", area="3400000")]
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path)
    want = {k: v for k, v in OLD.items() if k != "elevation_m"} | {
        "area_km2": 3.4, "si_units": True, "population": 7, "extract": "Longer."}
    assert wc.load_cache(tmp_path)["Q1"] == want
    # A slower build's copy from before does not bring the old numbers back.
    wc.save_cache(tmp_path, stale)
    got = wc.load_cache(tmp_path)["Q1"]
    assert (got["area_km2"], got.get("elevation_m"), got["si_units"]) == (3.4, None, True)


def test_an_extract_another_build_was_answered_stays(tmp_path):
    pending = {"qid": "Q1", "label": "Bar", "wikipedia_title": "Bar"}
    for answer in ({"extract": "A bar."}, {"no_extract": True}):
        wc.save_cache(tmp_path, {"Q1": {**pending, **answer}})
        wc.save_cache(tmp_path, {"Q1": dict(pending)})
        assert wc.load_cache(tmp_path)["Q1"] == {**pending, **answer}


def test_a_build_saves_only_the_entries_it_fetched(monkeypatch, tmp_path):
    """One it only read may be out of date by the time it is done."""
    wc.save_cache(tmp_path, {"Q1": {"qid": "Q1", "label": "Bar"}})
    _features(monkeypatch, "Q1", "Q2")

    def endpoint(query, **kw):
        wc.save_cache(tmp_path, {"Q1": {"qid": "Q1", "label": "Bar", "population": 7}})
        return [_row("Q2", itemLabel="New")]
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    wc.build_cache(pbf_path="x", cache_dir=tmp_path, skip_extracts=True)
    got = wc.load_cache(tmp_path)
    assert (got["Q1"]["population"], got["Q2"]["label"]) == (7, "New")


def test_batches_that_always_fail_do_not_keep_the_rest_from_every_build(monkeypatch, tmp_path):
    entries = {f"Q{n}": {**OLD, "qid": f"Q{n}"} for n in range(100, 160)}
    wc.save_cache(tmp_path, entries)

    def endpoint(query, **kw):
        batch = re.findall(r"wd:(Q[0-9]+)", query)
        if int(batch[0][1:]) < 120:
            raise wc.TransientError("HTTP 504", 504)
        return [_row(q, area="2000000") for q in batch]
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    for _build in range(40):
        left = wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path, batch_size=10)
        if left == 20:
            break
    assert left == 20


def test_an_answer_without_rows_is_not_an_answer(monkeypatch, tmp_path):
    wc.save_cache(tmp_path, {"Q1": dict(OLD)})
    monkeypatch.setattr(wc, "_run_sparql", lambda q, **kw: [])
    assert wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path) == 1
    assert wc.load_cache(tmp_path) == {"Q1": OLD}


def test_an_entry_fetched_later_than_the_cached_one_counts(tmp_path):
    new = {**OLD, "qid": "Q1", "area_km2": 5.0, "si_units": True}
    wc.save_cache(tmp_path, {"Q1": {**new, "area_km2": 3.4}})
    wc.save_cache(tmp_path, {"Q1": new})
    assert wc.load_cache(tmp_path)["Q1"]["area_km2"] == 5.0


def test_an_interrupted_refetch_goes_on_where_it_stopped(monkeypatch, tmp_path):
    entries = {f"Q{n}": {**OLD, "qid": f"Q{n}"} for n in range(100, 130)}
    wc.save_cache(tmp_path, entries)
    asked = []

    def endpoint(query, **kw):
        batch = re.findall(r"wd:(Q[0-9]+)", query)
        asked.append(batch)
        if len(asked) == 3:
            raise KeyboardInterrupt
        return [_row(q, area="2000000") for q in batch]
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    with pytest.raises(KeyboardInterrupt):
        wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path, batch_size=10, save_every=0)
    assert wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path, batch_size=10) == 0
    assert asked[3:] == asked[2:3]
    assert {e["area_km2"] for e in wc.load_cache(tmp_path).values()} == {2.0}


def test_each_incremental_save_writes_only_what_is_new(monkeypatch, tmp_path):
    saves = []
    real = wc.save_cache
    monkeypatch.setattr(wc, "save_cache", lambda d, entries, *a: (saves.append(list(entries)), real(d, entries, *a)))
    # Q15 has no answer; the counts asked for and stored differ.
    monkeypatch.setattr(wc, "_run_sparql", lambda q, **kw: [
        _row(qid, itemLabel=qid) for qid in re.findall(r"wd:(Q[0-9]+)", q) if qid != "Q15"])
    qids = [f"Q{n}" for n in range(10, 35)]
    got = wc.fetch_wikidata_batch(qids, batch_size=5, cache_dir=tmp_path, save_interval=10)
    assert saves == [[q for q in qids[:10] if q != "Q15"], qids[10:20]]
    assert set(got) == set(qids) - {"Q15"}
    assert set(wc.load_cache(tmp_path, qids=qids)) == set(qids[:20]) - {"Q15"}


def _units_cache(tmp_path, count):
    entries = {f"Q{n}": {**OLD, "qid": f"Q{n}"} for n in range(100, 100 + count)}
    wc.save_cache(tmp_path, entries)
    return lambda: wc.refetch_units(wc.load_cache(tmp_path), cache_dir=tmp_path, batch_size=10)


def _answers(query):
    return [_row(q, area="2000000") for q in re.findall(r"wd:(Q[0-9]+)", query)]


@pytest.mark.parametrize("error", [("HTTP 502", 502), ("timed out", None)])
@pytest.mark.parametrize("fails", [{1}, {3, 4}, {3, 4, 5, 6}])
def test_a_short_outage_leaves_nothing_out_of_the_map(monkeypatch, tmp_path, waits, fails, error):
    refetch, calls = _units_cache(tmp_path, 100), []

    def endpoint(query, **kw):
        calls.append(query)
        if len(calls) in fails:
            raise wc.TransientError(*error)
        return _answers(query)
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 0
    assert len(calls) == 10 + len(fails) and wc.units_left_out == set()
    assert len(waits) == (len(fails) - 1 or int(error[1] is None))


def test_a_long_outage_ends_the_wait_and_is_told_at_the_end(monkeypatch, tmp_path, waits):
    refetch, calls = _units_cache(tmp_path, 1000), []

    def endpoint(query, **kw):
        calls.append(query)
        if len(calls) > 1:
            raise wc.TransientError("HTTP 502", 502)
        return _answers(query)
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 990
    assert sum(waits) == wc.UNITS_PATIENCE and len(wc.units_left_out) == 990
    before = len(calls)
    assert refetch() == 990                         # the same build's second look does not wait again
    assert sum(waits) == wc.UNITS_PATIENCE and len(calls) == before + 2


def test_an_offline_build_makes_one_pause(monkeypatch, tmp_path, waits):
    refetch, calls = _units_cache(tmp_path, 1000), []

    def endpoint(query, **kw):
        calls.append(query)
        raise wc.TransientError("connection refused")
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 1000
    assert (len(calls), waits) == (2, [30.0])


@pytest.mark.parametrize("status", [400, 403])
def test_a_refusal_is_not_waited_out(monkeypatch, tmp_path, waits, status):
    """As get_json raises it: the HTTPError itself."""
    refetch, calls = _units_cache(tmp_path, 1000), []

    def endpoint(query, **kw):
        calls.append(query)
        raise urllib.error.HTTPError("https://example.test", status, "no", {}, None)
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 1000
    assert (len(calls), waits) == (2, [])


@pytest.mark.parametrize("count,down", [(5, 200), (20, 400)])
def test_a_small_map_waits_an_outage_out_too(monkeypatch, tmp_path, waits, count, down):
    refetch = _units_cache(tmp_path, count)

    def endpoint(query, **kw):
        if sum(waits) < down:
            raise wc.TransientError("HTTP 502", 502)
        return _answers(query)
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 0


def test_a_refused_client_stops_at_once(monkeypatch, tmp_path, waits):
    refetch, calls = _units_cache(tmp_path, 1000), []

    def endpoint(query, **kw):
        calls.append(query)
        raise wc.TransientError("HTTP 403", 403, stop=True)
    monkeypatch.setattr(wc, "_run_sparql", endpoint)
    assert refetch() == 1000
    assert (len(calls), waits) == (1, [])
