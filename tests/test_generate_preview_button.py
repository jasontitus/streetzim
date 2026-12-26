"""Live download cards get a Preview button only when the online preview
is switched on — i.e. when web/drive/preview-config.js names the range
proxy the /drive/ picker streams archive.org ZIMs through
(docs/online-preview.md). Without the proxy the button would open a page
that can only report "not configured".
"""
import importlib.util
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("gen", ROOT / "web" / "generate.py")
gen = importlib.util.module_from_spec(spec)
sys.modules["gen"] = gen
spec.loader.exec_module(gen)

REGION = {"id": "washington-dc", "title": "Washington, D.C.",
          "zim_file": "osm-washington-dc-2026-09-08.zim",
          "description": "The capital.", "tier": "local"}


def test_proxy_url_is_read_from_the_picker_config(tmp_path):
    cfg = tmp_path / "preview-config.js"
    cfg.write_text("// comment\nwindow.STREETZIM_PREVIEW_PROXY = 'https://p.example.workers.dev/';\n")
    assert gen.preview_proxy_url(cfg) == "https://p.example.workers.dev/"
    cfg.write_text('window.STREETZIM_PREVIEW_PROXY = "";\n')
    assert gen.preview_proxy_url(cfg) == ""
    assert gen.preview_proxy_url(tmp_path / "missing.js") == ""


def test_committed_config_parses():
    # Whatever value is committed, the parser must understand the file.
    assert isinstance(gen.preview_proxy_url(), str)


def test_card_without_preview_has_no_button():
    html = gen.render_live_card(REGION, "216 MB")
    assert 'data-track="preview"' not in html
    assert "/drive/?zim=" not in html


def test_preview_button_opens_the_picker_on_the_download_url():
    html = gen.render_live_card(REGION, "216 MB", preview=True)
    assert ('href="/drive/?zim=https://archive.org/download/'
            'streetzim-washington-dc/osm-washington-dc-2026-09-08.zim"') in html
    assert 'data-track="preview"' in html
    # Download stays the primary action; Preview sits right after it.
    assert html.index('data-track="download"') < html.index('data-track="preview"')
    assert html.index('data-track="preview"') < html.index('data-track="details"')


def test_preview_url_escapes_odd_filenames():
    region = {**REGION, "zim_file": "osm-a&b 2026.zim"}
    html = gen.render_live_card(region, "1 MB", preview=True)
    assert "/drive/?zim=https://archive.org/download/streetzim-washington-dc/osm-a%26b%202026.zim" in html


def test_the_build_index_is_written_under_a_temporary_name_of_its_own(tmp_path):
    """ops/langpack/publish_site.sh's site_index.py writes the same index:
    never a fixed temporary name."""
    rd = tmp_path / "recipes"
    (rd / "greece").mkdir(parents=True)
    (rd / "greece" / "region.json").write_text(json.dumps({"id": "greece", "title": "Greece", "menu": [{"lang": "de"}]}))
    (rd / "index.json.tmp").mkdir()                       # a fixed name taken
    assert gen.write_build_index({"greece": True}, str(rd)) == ["greece"]
    assert [r["id"] for r in json.loads((rd / "index.json").read_text())["regions"]] == ["greece"]
    assert (rd / "index.json").stat().st_mode & 0o777 == 0o644               # served: readable by all


def test_the_build_index_marks_photo_search(tmp_path):
    """photo ({id: bool}) becomes each listed region's "photo_search"; a region
    not in it gets no key (the builder page shows no mark)."""
    import json
    rd = tmp_path / "recipes"
    for rid in ("greece", "kyiv", "france"):
        (rd / rid).mkdir(parents=True)
        (rd / rid / "region.json").write_text(json.dumps({"id": rid, "title": rid, "menu": [{"lang": "de"}]}))
    gen.write_build_index({"greece": True, "kyiv": True, "france": True}, str(rd), photo={"kyiv": True, "greece": False})
    got = {r["id"]: r.get("photo_search") for r in json.loads((rd / "index.json").read_text())["regions"]}
    assert got == {"greece": False, "kyiv": True, "france": None}


def _site(tmp_path, monkeypatch, listed):
    """web/ and preview-proxy/ of a test site, both listing `listed`."""
    web = tmp_path / "web"
    files = [web / "drive" / "preview-items.js", tmp_path / "preview-proxy" / "items.js"]
    for f, head in zip(files, ("window.STREETZIM_PREVIEW_ITEMS", "export const ITEMS")):
        f.parent.mkdir(parents=True)
        f.write_text(f"// {head}\n{head} = [\n" + "".join(f"  'streetzim-{i}',\n" for i in listed) + "];\n// end\n")
    monkeypatch.setattr(gen, "SCRIPT_DIR", str(web))
    return files


def _live(rid, uploader):
    return {"live": True, "region": {"id": rid}, "meta": {"uploader": uploader} if uploader else {}}


def test_a_map_that_goes_live_is_added_to_the_preview_lists_when_its_uploader_is_ours(tmp_path, monkeypatch, capsys):
    """Anyone can make a streetzim-<region> item before the project does, and
    a listed item's pages open on the site's origin."""
    files = _site(tmp_path, monkeypatch, ["greece", "kyiv"])
    maps = [_live("greece", "owner@example.org"), _live("malta", "owner@example.org"),
            _live("vietnam", "someone@example.net"), _live("sudan", None), {"live": False, "region": {"id": "peru"}}]
    assert gen.update_preview_items(maps) == {"streetzim-greece", "streetzim-kyiv", "streetzim-malta"}
    out = capsys.readouterr().out
    assert "['streetzim-sudan', 'streetzim-vietnam']" in out and "wrangler deploy" in out
    assert "example.org" not in out and "example.net" not in out
    for f in files:
        text = f.read_text()
        assert text.count("'streetzim-") == 3 and "  'streetzim-malta',\n" in text and text.endswith("];\n// end\n")
    assert gen.preview_items() == {"streetzim-greece", "streetzim-kyiv", "streetzim-malta"}


def test_without_a_known_uploader_nothing_is_added(tmp_path, monkeypatch):
    files = _site(tmp_path, monkeypatch, ["greece"])
    before = [f.read_text() for f in files]
    assert gen.update_preview_items([_live("greece", None), _live("malta", None)]) == {"streetzim-greece"}
    assert [f.read_text() for f in files] == before


def test_a_map_that_is_not_listed_gets_no_preview(tmp_path, monkeypatch):
    _site(tmp_path, monkeypatch, ["greece"])
    monkeypatch.setattr(gen, "REGIONS", [{**REGION, "id": i} for i in ("greece", "malta")])
    monkeypatch.setattr(gen, "LIBRARY", {})
    monkeypatch.setattr(gen, "fetch_item_details", lambda item, **kw: {
        "files": [{"name": f"osm-{item[10:]}-2026-10-06.zim", "size": "5000000", "md5": "0" * 32}], "metadata": {}})
    maps = gen.collect_maps({"greece": {"item_size": 1}, "malta": {"item_size": 1}}, {}, True)
    assert {e["region"]["id"]: e["preview_ok"] for e in maps} == {"greece": True, "malta": False}
    assert gen.LIBRARY["greece"]["preview"] and gen.LIBRARY["malta"]["preview"] is None
    for e, want in zip(maps, (1, 0)):
        html = gen.render_lang_card(e, "de", preview=True)
        assert html.count('data-track="preview"') == want


def test_every_preview_button_of_the_committed_site_opens_a_listed_item():
    """The home page of each language: a map made in one language (German
    Switzerland) is on that language's page only."""
    pages = [ROOT / "web" / "index.html", *sorted((ROOT / "web").glob("*/index.html"))]
    shown = {m for p in pages for m in re.findall(
        r'href="/drive/\?zim=https://archive\.org/download/([^/"]+)/', p.read_text(encoding="utf-8"))}
    assert len(shown) > 80 and "streetzim-switzerland-de" in shown
    assert sorted(shown - gen.preview_items()) == []


def test_only_the_proxys_own_403_is_a_refusal():
    from http.server import BaseHTTPRequestHandler, HTTPServer
    import threading
    answers = {"streetzim-listed": (400, b"send a Range"), "streetzim-new": (403, b"only the ZIMs of StreetZim's own items"),
               "streetzim-blocked": (403, b"error code: 1010"), "streetzim-down": (500, b"StreetZim")}

    class Proxy(BaseHTTPRequestHandler):
        def do_GET(self):
            code, body = answers[self.path.split("/")[1]]
            self.send_response(code)
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass
    srv = HTTPServer(("127.0.0.1", 0), Proxy)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_port}"
    try:
        assert [i for i in answers if gen.proxy_refuses(i, url)] == ["streetzim-new"]
    finally:
        srv.shutdown()
        srv.server_close()
    assert gen.proxy_refuses("streetzim-new", url) is False                  # nobody answers


def test_a_map_the_deployed_proxy_refuses_gets_no_preview_yet(tmp_path, monkeypatch, capsys):
    _site(tmp_path, monkeypatch, ["greece", "malta"])
    monkeypatch.setattr(gen, "REGIONS", [{**REGION, "id": i} for i in ("greece", "malta")])
    monkeypatch.setattr(gen, "LIBRARY", {})
    monkeypatch.setattr(gen, "fetch_item_details", lambda item, **kw: {
        "files": [{"name": f"osm-{item[10:]}-2026-10-06.zim", "size": "5000000", "md5": "0" * 32}], "metadata": {}})
    monkeypatch.setattr(gen, "preview_proxy_url", lambda *a: "https://proxy.test")
    monkeypatch.setattr(gen, "proxy_refuses", lambda item, proxy: item == "streetzim-malta")
    for check, malta in ((True, False), (False, True)):
        monkeypatch.setattr(gen, "CHECK_PROXY", check)
        maps = gen.collect_maps({"greece": {"item_size": 1}, "malta": {"item_size": 1}}, {}, True)
        assert {e["region"]["id"]: e["preview_ok"] for e in maps} == {"greece": True, "malta": malta}
        assert bool(gen.LIBRARY["malta"]["preview"]) is malta
        assert ("wrangler deploy" in capsys.readouterr().out) is check


def test_the_changed_lists_are_committed_and_nothing_else(tmp_path, monkeypatch):
    import subprocess
    files = _site(tmp_path, monkeypatch, ["greece"])

    def git(*args):
        return subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True, text=True).stdout
    git("init", "-q")
    git("config", "user.name", "t")
    git("config", "user.email", "t@t")
    other = tmp_path / "web" / "index.html"
    other.write_text("a")
    git("add", "-A")
    git("commit", "-qm", "base")
    assert gen.commit_preview_items() is False                               # nothing to commit
    other.write_text("b")
    git("add", "web/index.html")
    gen.update_preview_items([_live("greece", "o@example.org"), _live("malta", "o@example.org")])
    assert gen.commit_preview_items() is True
    assert git("show", "--name-only", "--format=", "HEAD").split() == ["preview-proxy/items.js", "web/drive/preview-items.js"]
    assert git("status", "--porcelain").split() == ["M", "web/index.html"]
    git("checkout", "-q", "--detach")
    files[0].write_text("x")
    assert gen.commit_preview_items() is False
