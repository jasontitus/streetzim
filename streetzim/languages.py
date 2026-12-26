"""Languages a StreetZim can be built in (create_osm_zim --language).

A build in language ``xx`` labels the map with OSM's ``name:xx`` (falling
back to the place's own name), names search results the same way, bundles
``xx`` Wikipedia articles and ``xx`` Wikidata descriptions, and records the
language in the ZIM metadata. The viewer's own buttons and messages are
English for now.

Codes: ISO 639-1 (what OSM's ``name:xx`` and Wikipedia's ``xx.wikipedia.org``
use) -> ISO 639-3 (the ZIM ``Language`` metadata, openZIM's rule).
"""
from __future__ import annotations

import os
import re

ISO639_3 = {
    "en": "eng", "fr": "fra", "de": "deu", "es": "spa", "it": "ita",
    "pt": "por", "nl": "nld", "ru": "rus", "uk": "ukr", "pl": "pol",
    "cs": "ces", "sk": "slk", "sv": "swe", "no": "nor", "nb": "nob",
    "da": "dan", "fi": "fin", "is": "isl", "et": "est", "lv": "lav",
    "lt": "lit", "hu": "hun", "ro": "ron", "bg": "bul", "el": "ell",
    "tr": "tur", "hr": "hrv", "sr": "srp", "sl": "slv", "ca": "cat",
    "eu": "eus", "gl": "glg", "ga": "gle", "cy": "cym",
    "zh": "zho", "ja": "jpn", "ko": "kor", "vi": "vie", "th": "tha",
    "id": "ind", "ms": "msa", "tl": "tgl", "hi": "hin", "bn": "ben",
    "ur": "urd", "ta": "tam", "te": "tel", "mr": "mar", "ne": "nep",
    "ar": "ara", "fa": "fas", "he": "heb", "sw": "swa", "am": "amh",
    # Switzerland's fourth national language (its tiles carry name:rm;
    # a Romansh language-pack ZIM needs the metadata code).
    "rm": "roh",
}

# Other regions' own languages that a short-row map's tiles and search
# records carry (default_tile_languages): codes --tile-languages accepts and
# ZIM metadata can name (iso639_3), but no --language build is made in them
# (check, the CLI's --language choices and offliner-definition.json:
# ISO639_3 only). The contract: check() = ISO639_3; iso639_3() and
# tile_languages() = ISO639_3 | REGION_ISO639_3 (docs/language-ready.md).
REGION_ISO639_3 = {
    "sq": "sqi", "mk": "mkd", "bs": "bos", "cnr": "cnr", "lb": "ltz",
    "fy": "fry", "sc": "srd", "az": "aze", "ku": "kur", "glk": "glk",
    "mzn": "mzn", "mn": "mon", "za": "zha", "tt": "tat", "ce": "che",
    "ht": "hat", "jam": "jam", "pap": "pap", "qu": "que", "gn": "grn",
    "ay": "aym", "haw": "haw", "esu": "esu", "zgh": "zgh", "kab": "kab",
    "ty": "tah", "rar": "rar",
}

# Per region (cloud/region-languages.tsv), its row's languages that tiles do
# not carry as labels yet (no ISO639_3 / REGION_ISO639_3 entry, so
# tile_languages() refuses them): its tiles leave them out
# (region_label_languages) and the map still records them (regionLanguages;
# search names places in them, from OSM's name:xx; their Wikipedia packs).
# Listed per region and checked against the table
# (tests/test_region_languages.py), so a typo in a row (pa for Papiamento's
# pap) is not taken for a language: any other code a row names that tiles
# cannot label stops its tiles (ops/region-ml-tiles.py).
UNLABELLED_REGION_LANGUAGES = {
    "africa": frozenset({"ha", "om", "yo", "ln", "ff", "ig", "zu", "mg", "so", "xh", "af", "sn", "ny", "bm", "rw", "st", "rn", "ti", "mos", "sg", "ss", "zdj", "crs"}),
    "africa-light": frozenset({"ha", "om", "yo", "ln", "ff", "ig", "zu", "mg", "so", "xh", "af", "sn", "ny", "bm", "rw", "st", "rn", "ti", "mos", "sg", "ss", "zdj", "crs"}),
    "belarus": frozenset({"be"}),
    "cabo-verde": frozenset({"kea"}),
    "cambodia-laos": frozenset({"km", "lo"}),
    "caucasus": frozenset({"ka", "hy", "av", "dar", "kbd", "os", "kum", "lez", "inh", "krc"}),
    "central-africa": frozenset({"ln", "kg", "bem", "lua", "umb", "sg", "ff", "kmb", "ny"}),
    "central-asia": frozenset({"uz", "ps", "kk", "tg", "ky", "tk", "ka", "hy"}),
    "east-africa": frozenset({"om", "so", "rw", "rn", "lg", "ki", "ti", "suk", "luy", "kln", "luo", "kam", "sid", "din"}),
    "faroe-islands": frozenset({"fo"}),
    "greenland": frozenset({"kl"}),
    "guianas": frozenset({"srn"}),
    "himalayas": frozenset({"ks", "mai", "bo", "phr", "doi", "bho", "dz"}),
    "horn-of-africa": frozenset({"om", "so", "ti", "sid", "din", "aa", "wal"}),
    "india-central": frozenset({"hne", "bhb"}),
    "india-central-light": frozenset({"hne", "bhb"}),
    "india-east": frozenset({"or", "mai", "bho", "mag", "sat"}),
    "india-east-light": frozenset({"or", "mai", "bho", "mag", "sat"}),
    "india-northeast": frozenset({"as", "mni", "brx", "kha", "grt", "trp", "lus"}),
    "india-northeast-light": frozenset({"as", "mni", "brx", "kha", "grt", "trp", "lus"}),
    "india-northwest": frozenset({"pa", "ks", "bhb", "doi"}),
    "india-northwest-light": frozenset({"pa", "ks", "bhb", "doi"}),
    "india-south": frozenset({"kn", "ml"}),
    "india-south-light": frozenset({"kn", "ml"}),
    "india-west": frozenset({"gu", "bhb"}),
    "india-west-light": frozenset({"gu", "bhb"}),
    "indian-subcontinent": frozenset({"pa", "gu", "kn", "bho", "sd", "or", "ml", "mai", "ps", "skr", "as", "si", "dv", "dz"}),
    "indonesia": frozenset({"jv", "su", "mad", "tet"}),
    "madagascar-islands": frozenset({"mg"}),
    "malta": frozenset({"mt"}),
    "mariana-islands": frozenset({"ch"}),
    "myanmar": frozenset({"my"}),
    "new-zealand": frozenset({"mi"}),
    "northern-canada": frozenset({"iu"}),
    "pacific-islands": frozenset({"tpi", "fj", "hif", "bi", "gil", "mh", "tvl", "na"}),
    "philippines": frozenset({"ceb", "ilo", "hil"}),
    "southeast-asia": frozenset({"jv", "my", "su", "ceb", "km", "tts", "ilo", "hil", "mad", "lo", "tet"}),
    "southern-africa": frozenset({"zu", "xh", "af", "ny", "sn", "st", "nso", "tn", "vmw", "bem", "ts", "ss", "seh", "nd", "nr", "ve"}),
    "sri-lanka-maldives": frozenset({"si", "dv"}),
    "west-africa": frozenset({"pcm", "ha", "yo", "ig", "ff", "ak", "bm", "wo", "dyu", "mos", "ee", "kr"}),
    "west-polynesia": frozenset({"sm", "to"}),
}

# Language packs only (tools/langpack/, streetzim/wiki_pack.py): the other
# two-letter codes of cloud/region-languages.tsv, whose Wikipedia packs need
# an ISO 639-3 code in their metadata. Not tile or build languages: only
# pack_iso639_3() reads this table, so check(), iso639_3() and
# tile_languages() keep the contract above.
PACK_ISO639_3 = {
    "aa": "aar", "af": "afr", "ak": "aka", "as": "asm", "av": "ava", "bi": "bis", "bm": "bam",
    "bo": "bod", "dv": "div", "dz": "dzo", "ee": "ewe", "ff": "ful", "fj": "fij", "gu": "guj",
    "ha": "hau", "hy": "hye", "ig": "ibo", "jv": "jav", "ka": "kat", "kg": "kon", "ki": "kik",
    "kk": "kaz", "km": "khm", "kn": "kan", "kr": "kau", "ks": "kas", "ky": "kir", "lg": "lug",
    "ln": "lin", "lo": "lao", "mg": "mlg", "mh": "mah", "ml": "mal", "mt": "mlt", "my": "mya",
    "na": "nau", "nd": "nde", "nr": "nbl", "ny": "nya", "om": "orm", "or": "ori", "os": "oss",
    "pa": "pan", "ps": "pus", "rn": "run", "rw": "kin", "sd": "snd", "sg": "sag", "si": "sin",
    "sn": "sna", "so": "som", "ss": "ssw", "st": "sot", "su": "sun", "tg": "tgk", "ti": "tir",
    "tk": "tuk", "tn": "tsn", "ts": "tso", "uz": "uzb", "ve": "ven", "wo": "wol", "xh": "xho",
    "yo": "yor", "zu": "zul",
    "be": "bel", "ch": "cha", "fo": "fao", "iu": "iku", "kl": "kal", "mi": "mri", "sm": "smo", "to": "ton",
}

# ISO 639-2/B (bibliographic) codes that are not also the language's ISO
# 639-3 code: two_letter() reads them too.
ISO639_2B = {"alb": "sq", "arm": "hy", "baq": "eu", "bur": "my", "chi": "zh", "cze": "cs",
             "dut": "nl", "fre": "fr", "geo": "ka", "ger": "de", "gre": "el", "ice": "is",
             "mac": "mk", "may": "ms", "per": "fa", "rum": "ro", "slo": "sk", "tib": "bo",
             "wel": "cy"}
# Three-letter codes these tables know a two-letter code for (deu -> de).
_TWO_LETTER = {three: two
               for table in (ISO639_3, REGION_ISO639_3, PACK_ISO639_3)
               for two, three in table.items() if len(two) == 2}
_TWO_LETTER.update(ISO639_2B)


def two_letter(code: str) -> str:
    """``code`` as its ISO 639-1 code where the tables here know one (deu,
    ger -> de); any other code as it is (haw, gsw have none)."""
    return _TWO_LETTER.get(code, code) if len(code) == 3 else code


# Right-to-left scripts: the viewer's layout is left-to-right; labels and
# search results still render correctly (MapLibre's RTL plugin). Gilaki
# and Mazandarani (Iran's tiles) are written in Arabic script too. The second
# row has no tiles, only Wikipedia packs: their articles are laid out right
# to left (cloud/wiki_articles.py).
RTL = frozenset({"ar", "fa", "he", "ur", "glk", "mzn",
                 "ps", "sd", "ug", "ks", "dv", "ckb", "skr"})


# Wikipedia editions whose code is not the language's code: Bhojpuri is
# bh.wikipedia.org (dumps: bhwiki; Wikidata site bhwiki; bho.wikipedia.org
# only redirects to the incubator).
WIKI_CODE = {"nb": "no", "bho": "bh"}
# Kiwix names a Wikipedia ZIM by another code than the edition's:
# Norwegian Bokmål is no.wikipedia.org (dumps: nowiki), but its ZIM is
# wikipedia_nb_*.zim (cloud/region-languages.tsv says "no"); Bhojpuri's is
# wikipedia_bho_*.zim (Source bh.wikipedia.org).
KIWIX_ZIM_CODE = {"no": "nb", "nb": "nb", "bho": "bho"}


def wiki_code(lang: str) -> str:
    """The Wikipedia edition of ``lang``: xx.wikipedia.org, site xxwiki."""
    return WIKI_CODE.get(lang, lang)


def kiwix_zim_code(lang: str) -> str:
    """The code in a Kiwix Wikipedia ZIM's file name (wikipedia_<code>_...)."""
    return KIWIX_ZIM_CODE.get(lang, wiki_code(lang))


# ISO 639-3 codes a Kiwix Wikipedia ZIM in the language may declare.
ZIM_LANGUAGE_ALIASES = {"nb": {"nob", "nor"}, "no": {"nob", "nor"}, "ms": {"msa", "zsm"},
                        "fa": {"fas", "pes"}, "zh": {"zho", "chi"}}


def zim_matches(lang: str, zim_language: str) -> bool:
    """Whether a ZIM's Language metadata ("fra", "eng,fra") includes
    ``lang``."""
    want = ZIM_LANGUAGE_ALIASES.get(lang, set()) | {pack_iso639_3(lang)}
    return bool(want & {x.strip() for x in zim_language.split(",") if x.strip()})


def iso639_3(lang: str) -> str:
    """The ISO 639-3 code of a build or region language (ISO639_3,
    REGION_ISO639_3)."""
    code = ISO639_3.get(lang) or REGION_ISO639_3.get(lang)
    if code is None:
        raise ValueError(
            f"unsupported language {lang!r}: one of "
            f"{', '.join(sorted(set(ISO639_3) | set(REGION_ISO639_3)))}")
    return code


def pack_iso639_3(lang: str) -> str:
    """The ISO 639-3 code of a Wikipedia pack's language: iso639_3(), else
    PACK_ISO639_3, else a three-letter code as it is (ceb, hil: ISO 639-3
    already). Language packs only; builds and tiles use iso639_3()."""
    try:
        return iso639_3(lang)
    except ValueError:
        if lang in PACK_ISO639_3:
            return PACK_ISO639_3[lang]
        if re.fullmatch(r"[a-z]{3}", lang):
            return lang
        raise


def check(lang: str | None) -> str:
    """The language code a build uses ("en" when none is given): one of
    ISO639_3."""
    lang = (lang or "en").strip().lower()
    if lang not in ISO639_3:
        raise ValueError(
            f"unsupported language {lang!r}: one of {', '.join(sorted(ISO639_3))}")
    return lang


# The name:xx languages a multilingual ("language-ready") map carries in its
# tiles besides English, which the tiles always carry as name:latin
# (docs/language-ready.md; chosen in docs/language-packs.md: no dialects,
# transliterations or mass-tagged imports).
MATRIX_TILE_LANGUAGES = ("ar", "de", "el", "es", "fa", "fr", "he", "hi", "id", "it", "ja",
                         "ko", "nl", "pl", "pt", "ru", "th", "tr", "uk", "vi", "zh")


# A map whose row in cloud/region-languages.tsv lists at most this many
# languages (English counted) carries all of them that tiles can label in its
# tiles besides the matrix (default_tile_languages), so its own national and
# minority languages label the map and name its search records (Romansh in
# Graubünden, Bengali in East India, Swahili in East Africa). Only Europe's
# row (38) is longer: its next build would carry 22 more languages in its
# tiles and search, and its tile step already runs for over 12 hours (user,
# 2026-11-05: every region but Europe; until then the cap was 7).
REGION_TILE_ROW_MAX = 32


def default_tile_languages(region_langs: list[str] | None) -> list[str]:
    """The name:xx languages a language-ready map's tiles carry by default:
    the matrix, plus the region's own languages when its row is short
    (REGION_TILE_ROW_MAX), sorted (tile_languages). A code the matrix
    lacks must be in ISO639_3 or REGION_ISO639_3
    (tests/test_region_languages.py checks the table)."""
    region = [x for x in (region_langs or []) if x != "en"]
    extra = ([x for x in region if x not in MATRIX_TILE_LANGUAGES]
             if len(list(region_langs or [])) <= REGION_TILE_ROW_MAX else [])
    return tile_languages(",".join(list(MATRIX_TILE_LANGUAGES) + extra))


def has_label_support(lang: str) -> bool:
    """Whether tiles can carry ``lang`` as a label language (tile_languages
    takes it): ISO639_3 or REGION_ISO639_3."""
    return lang in ISO639_3 or lang in REGION_ISO639_3


def region_label_languages(region_langs: list[str] | None) -> tuple[list[str], list[str]]:
    """default_tile_languages for any region row: the matrix, plus the row's
    own languages when the whole row (English counted) lists at most
    REGION_TILE_ROW_MAX, but only those with label support. Returns the
    label languages and the row's languages left out for lack of it
    (recorded in regionLanguages, never labels: ka, hy). For a row whose
    languages all have it, the same list as default_tile_languages."""
    row = list(region_langs or [])
    extra = ([x for x in row if x != "en" and x not in MATRIX_TILE_LANGUAGES]
             if len(row) <= REGION_TILE_ROW_MAX else [])
    unlabelled = [x for x in extra if not has_label_support(x)]
    labelled = [x for x in extra if has_label_support(x)]
    return tile_languages(",".join(list(MATRIX_TILE_LANGUAGES) + labelled)), unlabelled


def first_name(value: object) -> str:
    """The first non-empty name of an OSM ";" list, trimmed: the tile
    profile's FirstName ("洛杉矶;洛杉磯" -> "洛杉矶")."""
    if not isinstance(value, str):
        return ""
    for part in value.split(";"):
        part = part.strip()
        if part:
            return part
    return ""


def osm_names(tags: dict, languages) -> dict[str, str]:
    """{lang: name} of OSM's name:<lang> tags for ``languages``, chosen as
    the tile profile writes name:<lang> (resources/tilemaker/
    process-openmaptiles.lua LangName): the first of a ";" list, and for zh
    name:zh-Hans (Simplified) when OSM has it. Languages without one are
    left out."""
    out: dict[str, str] = {}
    for lang in languages:
        v = first_name(tags.get("name:zh-Hans")) if lang == "zh" else ""
        v = v or first_name(tags.get(f"name:{lang}"))
        if v:
            out[lang] = v
    return out


def search_languages(tile_langs, region_langs) -> list[str]:
    """The languages a language-ready map's search records name places in
    (``ln``, docs/search-records.md): its tile languages, then its region's
    own languages that are not among them when its row is short
    (REGION_TILE_ROW_MAX, the tiles' rule: Europe's 38 add none). Empty
    without tile languages: a build that is not language-ready writes no
    ``ln``. English never: the record's ``n`` is already the English /
    Latin name."""
    if not tile_langs:
        return []
    region = list(region_langs or [])
    if len(region) > REGION_TILE_ROW_MAX:
        region = []
    out: list[str] = []
    for lang in list(tile_langs) + region:
        if lang != "en" and lang not in out:
            out.append(lang)
    # A cap for a map whose search data is near its budget (Europe's
    # manifest): STREETZIM_SEARCH_LN_LANGUAGES keeps only these, in this
    # order. Read here, so the extraction and the writer agree.
    only = os.environ.get("STREETZIM_SEARCH_LN_LANGUAGES")
    if only is not None:
        keep = set(_codes(only))
        out = [x for x in out if x in keep]
    return out


def _codes(text: str) -> list[str]:
    return [c for c in re.split(r"[\s,]+", text.strip().lower()) if c]


def tile_languages(text: str) -> list[str]:
    """The name:xx languages ``text`` ("de,fr", "fr de") asks tiles to carry,
    as STREETZIM_TILE_LANGUAGES and map-config ``tileLanguages`` hold them:
    codes a build can be made in, or a region language (REGION_ISO639_3),
    sorted, once each. English is refused (the
    tiles always carry it as name:latin), and so is an empty list."""
    langs = sorted(set(_codes(text)))
    if not langs:
        raise ValueError("no tile languages given")
    if "en" in langs:
        raise ValueError("en is not a tile language: the tiles always carry English "
                         "(name:latin)")
    for lang in langs:
        iso639_3(lang)
    return langs


_REGION_CODE = re.compile(r"[a-z]{2,3}")


def region_languages(text: str) -> list[str]:
    """A region's own languages (cloud/region-languages.tsv; map-config
    ``regionLanguages``): ISO 639 codes, largest first, once each. Any
    two- or three-letter code: a region's language need not be one a build
    can be made in (ht, ka). A three-letter code with a two-letter one
    becomes it (two_letter: deu -> de)."""
    langs: list[str] = []
    for code in _codes(text):
        if not _REGION_CODE.fullmatch(code):
            raise ValueError(f"region language {code!r} is not an ISO 639 code "
                             "(two or three letters)")
        code = two_letter(code)
        if code not in langs:
            langs.append(code)
    if not langs:
        raise ValueError("no region languages given")
    return langs
