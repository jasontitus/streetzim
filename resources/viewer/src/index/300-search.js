// --- Search functionality ---
// Uses chunked index: search-data/manifest.json lists available prefix chunks,
// and search-data/{prefix}.json files are loaded on demand. This keeps RAM
// bounded even for world-scale datasets (millions of features).
var searchMarker = null;

// BEGIN proximity-label
// The distance after a search result ("Casino  grocery · Jardin Exotique ·
// 1 mi"), in the units the scale bar shows (map._streetzimUnit, switched by
// clicking the scale). Unit symbols are lower case -- mi, km -- and the
// line is no longer text-transform: capitalize (010), which printed "1 Mi".
function _szProximityLabel(miles, unit) {
  if (!(miles >= 0)) return '';
  if (unit === 'metric') {
    var km = miles * 1.609344;
    if (km < 0.8) return szT('search.nearby', 'nearby');
    if (km < 8) return szLtr(Math.round(km) + ' km');
    if (km < 80) return szLtr(Math.round(km / 5) * 5 + ' km');
    if (km < 800) return szLtr(Math.round(km / 10) * 10 + ' km');
    return szLtr(Math.round(km / 100) * 100 + ' km');
  }
  if (miles < 0.5) return szT('search.nearby', 'nearby');
  if (miles < 5) return szLtr(Math.round(miles) + ' mi');
  if (miles < 50) return szLtr(Math.round(miles / 5) * 5 + ' mi');
  if (miles < 500) return szLtr(Math.round(miles / 10) * 10 + ' mi');
  return szLtr(Math.round(miles / 100) * 100 + ' mi');
}
// END proximity-label

// BEGIN admin-search
// Administrative areas (records with t: 'admin', docs/search-records.md):
// countries, states, counties, cities, wards, from OSM boundary relations.
// They answer to their other names (`alt`) and to their name with their type
// ("Alexandria city", "City of Alexandria"), rank above a POI or place of the
// same name by admin_level, and a pick fits the area's box (`bb`).
// Pure functions, so tests/viewer_search_js.test.mjs runs them as they ship.
var SZ_ADMIN_CONNECTORS = { of: 1, de: 1, du: 1, des: 1, del: 1, di: 1, la: 1, le: 1, the: 1 };
var SZ_ADMIN_LEVEL_BONUS = { 2: 200, 3: 150, 4: 120, 5: 100, 6: 80, 7: 60, 8: 40, 9: 15, 10: 10 };
var SZ_ADMIN_ZOOM = { 2: 5, 3: 6, 4: 7, 5: 8, 6: 10, 7: 11, 8: 12, 9: 13, 10: 14 };
var SZ_TYPE_BONUS = { admin: 25, place: 20, airport: 15, peak: 10, park: 10, water: 5, poi: 5, building: 3, street: 0 };
// Cities and counties carry far more public relevance than a same-named
// neighbourhood or hamlet, but they're often FAR from the user's current
// view (San Diego when typing "san" in SF) and would otherwise be crushed by
// the proximity multiplier. A sizable subtype bonus lifts them above local
// non-place hits even at 1x prox.
var SZ_PLACE_SUB_BONUS = { city: 200, county: 80, region: 60, town: 30,
                           suburb: 10, village: 8, neighbourhood: 4 };

// A record's names in other languages (`ln`, {lang: name}: "Genf",
// "Ginevra" for Geneva) as [name, [langs]] pairs, each name once with every
// language that spells it so (Lucerne: "Lucerna" es, it, rm), in the
// record's order. "" stands for `nn` and adds no name of its own.
function _szLnPairs(rec) {
  var out = [], seen = [];
  var ln = rec && rec.ln;
  if (!ln || typeof ln !== 'object') return out;
  for (var k in ln) {
    if (!Object.prototype.hasOwnProperty.call(ln, k) || typeof ln[k] !== 'string' || !ln[k]) continue;
    var at = seen.indexOf(ln[k]);
    if (at < 0) { seen.push(ln[k]); out.push([ln[k], [k]]); }
    else out[at][1].push(k);
  }
  return out;
}
function _szLnNames(rec) {
  var p = _szLnPairs(rec), out = [];
  for (var i = 0; i < p.length; i++) out.push(p[i][0]);
  return out;
}

// A record's names (cloud/search_shards.record_names): its name, its name
// in its own script `nn` ("北京大学" beside "Peking University"), an
// admin area's other names, and its names in other languages `ln`.
function _szRecordNames(rec) {
  var names = _szOwnNames(rec);
  var ln = _szLnNames(rec);
  for (var i = 0; i < ln.length; i++) if (names.indexOf(ln[i]) < 0) names.push(ln[i]);
  return names;
}
function _szOwnNames(rec) {
  var names = [rec.n];
  if (typeof rec.nn === 'string' && rec.nn) names.push(rec.nn);
  // A build in another language: the English / Latin name too.
  if (typeof rec.nl === 'string' && rec.nl) names.push(rec.nl);
  return Array.isArray(rec.alt) ? names.concat(rec.alt) : names;
}

// The name a result shows first, and the one beside it: in a map shown in
// another language `lang` (SZ_LANG2), the record's name in it when it has
// one ("Genf"; "" stands for its own-script name `nn`), beside its
// own-script name ("Genève"), or its name when that is the same
// ("Genève · Geneva" in French); otherwise its name and own-script name,
// as always. The pin, its popup and the routing fields show the first.
function _szShownNames(rec, lang) {
  var mine = lang && rec && rec.ln && typeof rec.ln === 'object'
    && Object.prototype.hasOwnProperty.call(rec.ln, lang) && typeof rec.ln[lang] === 'string'
    ? (rec.ln[lang] || (typeof rec.nn === 'string' ? rec.nn : '')) : '';
  if (mine) {
    var nat = (typeof rec.nn === 'string' && rec.nn) ? rec.nn : '';
    var other = nat && nat !== mine ? nat : String(rec.n || '');
    return [mine, other !== mine ? other : ''];
  }
  return [String(rec.n || ''), (typeof rec.nn === 'string' && rec.nn) ? rec.nn : ''];
}

// The languages a visitor reads here, for ranking only: the map's second
// language (SZ_LANG2, a merged language-pack map), the UI's (SZ_UI_LANG),
// the one the UI was asked in before any fallback (SZ_UI_ASKED: rm, shown
// in German), and the device's (navigator.languages, base codes: a French
// phone on an English map). A name in another language (`ln`) still finds
// its place, but does not count as typing the place's own name
// (_szTextScore). Display stays SZ_LANG2's, the UI map-config's.
function _szVisitorLangs() {
  var out = [];
  function add(l) {
    if (typeof l !== 'string' || !l) return;
    l = l.toLowerCase().split('-')[0];
    if (l && out.indexOf(l) < 0) out.push(l);
  }
  if (typeof SZ_LANG2 === 'string') add(SZ_LANG2);
  if (typeof SZ_UI_LANG === 'string') add(SZ_UI_LANG);
  if (typeof SZ_UI_ASKED === 'string') add(SZ_UI_ASKED);
  try {
    var nav = typeof navigator !== 'undefined' ? navigator : null;
    var list = nav && nav.languages && nav.languages.length ? nav.languages : (nav && nav.language ? [nav.language] : []);
    for (var i = 0; i < list.length; i++) add(list[i]);
  } catch (e) {}
  return out;
}

// The normalized texts a record answers to: its names; for an admin area
// also "<name> <type>" and "<type> of <name>". The list's `lang` gives
// each form's languages when it comes from `ln` only (null for the
// record's own names). Kept on the record (not enumerable): a search
// re-scores the cached chunks' records at every keystroke.
function _szSearchForms(rec, norm) {
  var c = rec.__szf;
  if (c && c.norm === norm) return c.forms;
  var out = [], langs = [];
  var label = rec.t === 'admin' && rec.s ? norm(String(rec.s)) : '';
  function add(name, lang) {
    var h = norm(String(name || ''));
    if (!h) return;
    if (lang && out.indexOf(h) >= 0) return;   // also an own name: that one counts
    out.push(h); langs.push(lang);
    if (label) {
      out.push(h + ' ' + label); langs.push(lang);
      out.push(label + ' of ' + h); langs.push(lang);
    }
  }
  if (rec.t !== 'admin') {
    add(rec.n, null);
    if (typeof rec.nn === 'string' && rec.nn) add(rec.nn, null);
    if (typeof rec.nl === 'string' && rec.nl) add(rec.nl, null);
  } else {
    var own = _szOwnNames(rec);
    for (var i = 0; i < own.length; i++) add(own[i], null);
  }
  var lnp = _szLnPairs(rec);
  for (var j = 0; j < lnp.length; j++) add(lnp[j][0], lnp[j][1]);
  out.lang = langs;
  try {
    Object.defineProperty(rec, '__szf', { value: { norm: norm, forms: out },
                                          enumerable: false, configurable: true, writable: true });
  } catch (e) {}
  return out;
}

// Score of the query words against one form, or -1: every word must
// appear (+11 at a word start, +1 inside one). An admin area may skip the
// connector words, but must match at least one other word.
function _szWordsScore(name, words, admin) {
  var textScore = 0, real = 0;
  for (var w = 0; w < words.length; w++) {
    var pos = name.indexOf(words[w]);
    if (pos === -1) {
      if (admin && SZ_ADMIN_CONNECTORS[words[w]]) continue;
      return -1;
    }
    if (!(admin && SZ_ADMIN_CONNECTORS[words[w]])) real++;
    if (pos === 0 || name[pos - 1] === ' ') textScore += 10;
    textScore += 1;
  }
  return (admin && !real) ? -1 : textScore;
}

// The streaming filter: could the record match? Other records: the name
// contains the whole query (as before). An admin area: _szTextScore's own
// rule on any of its forms, so the filter never drops what it would rank.
function _szFormsContain(rec, qNorm, norm) {
  if (!qNorm) return true;
  if (rec.t !== 'admin') {
    var plainForms = _szSearchForms(rec, norm);
    for (var pf = 0; pf < plainForms.length; pf++) {
      if (plainForms[pf].indexOf(qNorm) >= 0) return true;
    }
    return false;
  }
  var words = qNorm.split(/\s+/).filter(function(w) { return w; });
  var forms = _szSearchForms(rec, norm);
  for (var i = 0; i < forms.length; i++) if (_szWordsScore(forms[i], words, true) >= 0) return true;
  return false;
}

// Text score before proximity, or -1 when the record does not match: every
// query word must appear in the name (an admin area may skip "of", "de", ...).
// A name in other languages only, none of them the visitor's (`ln`;
// visitor: _szVisitorLangs), gets no bonus for an exact match: "Glion" is
// the village Glion before Ilanz (Romansh Glion), "Vieille Ville" a
// neighbourhood of that name before an Altstadt, while "Genf" still finds
// Geneva and a French visitor's "Coire" Chur.
function _szForeign(langs, mine) {
  if (!langs) return false;
  for (var i = 0; i < langs.length; i++) if (mine.indexOf(langs[i]) >= 0) return false;
  return true;
}
function _szTextScore(item, q, words, norm, visitor) {
  var forms = _szSearchForms(item, norm);
  var langs = forms.lang || [];
  var mine = visitor || _szVisitorLangs();
  var admin = item.t === 'admin';
  var best = -1;
  for (var f = 0; f < forms.length; f++) {
    var name = forms[f];
    var textScore = _szWordsScore(name, words, admin);
    if (textScore < 0) continue;
    if (name === q && !_szForeign(langs[f], mine)) textScore += 50;
    if (name.indexOf(q) === 0) textScore += 25;
    if (textScore > best) best = textScore;
  }
  if (best < 0) return -1;
  best += SZ_TYPE_BONUS[item.t] || 0;
  if (item.t === 'place' && item.s) best += SZ_PLACE_SUB_BONUS[item.s] || 0;
  if (admin) best += SZ_ADMIN_LEVEL_BONUS[item.al] || 0;
  return best;
}

// BEGIN sign-match
// The sign reader (305-ocr-search.js) searches for what a photo's text
// lines say. OCR drops or confuses letters (a Vietnamese tone-stacked
// vowel, an underdot, "Ƙ" read as "K"), so a record matches when one of
// its names is within a few edits of part of a line, not when a line
// contains it exactly. Letters that only differ by code point (Arabic and
// Persian yeh and kaf, Ukrainian і and Russian и) or by a hook are folded alike first, and Arabic-Indic
// and Persian digits read as 0-9, on both sides: a sign's ٦ (or the 6 the
// OCR read for it) matches a record's ٦ or 6 ("جامعة ٦ اكتوبر").
var SZ_SIGN_VARIANTS = { 'ي': 'ی', 'ى': 'ی', 'ك': 'ک', 'ڪ': 'ک', 'ہ': 'ه', 'ە': 'ه',
                         'ۀ': 'ه', 'ɓ': 'b', 'ɗ': 'd', 'ƙ': 'k', 'ƴ': 'y', 'ı': 'i',
                         'ə': 'e', 'ŋ': 'n', 'ɛ': 'e', 'ɔ': 'o',
                         // Ukrainian and Belarusian letters as Russian ones: a Cyrillic
                         // reader reads "Красилівська" as "КРАСИЛИВСЬКА"
                         'і': 'и', 'є': 'е', 'ґ': 'г', 'ў': 'у' };
(function () {
  for (var d = 0; d < 10; d++) {
    SZ_SIGN_VARIANTS[String.fromCharCode(0x0660 + d)] = String(d);
    SZ_SIGN_VARIANTS[String.fromCharCode(0x06F0 + d)] = String(d);
  }
})();
var SZ_SIGN_MIN = 0.75;   // similarity a name needs (one wrong letter in four)
// Street types abbreviated with a hyphen on Ukrainian and Russian signs
// ("Київ, пр-т Академіка Глушкова, 1"), as the abbreviations without one the
// matcher and 305-ocr-search.js's SZ_SIGN_TYPES know: split at the hyphen
// they were two words, "пр" and "т", and the line no address.
var SZ_SIGN_ABBR = [[/(^|[^\p{L}])пр-к?т(?![\p{L}])/giu, '$1просп'], [/(^|[^\p{L}])б-р(?![\p{L}])/giu, '$1бульв'],
                    [/(^|[^\p{L}])пр-з?д(?![\p{L}])/giu, '$1проезд']];
function _szSignAbbr(t) {
  for (var i = 0; i < SZ_SIGN_ABBR.length; i++) t = t.replace(SZ_SIGN_ABBR[i][0], SZ_SIGN_ABBR[i][1]);
  return t;
}

// A name or line as the matcher compares it: folded as the search folds,
// variants alike, letters, marks and digits only (no spaces: OCR splits
// and joins words freely).
function _szSignText(s, norm) {
  var t = _szSignAbbr(norm(String(s == null ? '' : s)));
  var out = '';
  for (var i = 0; i < t.length; i++) {
    var c = t[i];
    out += Object.prototype.hasOwnProperty.call(SZ_SIGN_VARIANTS, c) ? SZ_SIGN_VARIANTS[c] : c;
  }
  return out.replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

// A name or a line as whole words, folded and with the variants alike as
// _szSignText does, numbers apart from letters ("10號": 10, 號). The sign
// reader's labels compare words (305-ocr-search.js, _szSignKinds), never a
// part of a line that happens to spell another name ("طريق 105 702" holds
// "105 702", another building, once its spaces are gone).
function _szSignWords(s, norm) {
  var t = _szSignAbbr(norm(String(s == null ? '' : s))), out = '';
  for (var i = 0; i < t.length; i++) {
    var c = t[i];
    out += Object.prototype.hasOwnProperty.call(SZ_SIGN_VARIANTS, c) ? SZ_SIGN_VARIANTS[c] : c;
  }
  return out.replace(/(\p{Nd}+)/gu, ' $1 ').split(/[^\p{L}\p{M}\p{N}]+/u).filter(function (w) { return w; });
}

// Fewest edits turning `p` into some part of `t` (free start and end in t).
function _szEditsWithin(p, t) {
  var prev = new Array(t.length + 1).fill(0), cur = new Array(t.length + 1);
  for (var i = 1; i <= p.length; i++) {
    cur[0] = i;
    for (var j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (p[i - 1] === t[j - 1] ? 0 : 1));
    }
    var tmp = prev; prev = cur; cur = tmp;
  }
  var best = Infinity;
  for (var k = 0; k <= t.length; k++) if (prev[k] < best) best = prev[k];
  return best;
}

function _szBigrams(s) {
  var out = {};
  for (var i = 0; i + 1 < s.length; i++) out[s.substr(i, 2)] = 1;
  return out;
}

// Similarity (0..1) of one name to one line, both _szSignText'ed, with the
// line's bigrams: 1 less the edits that find the name in the line, per
// letter of the name -- 1 when the line holds it exactly.
function _szSignSimilarity(name, line, lineBigrams) {
  if (name.length < 2 || line.length < 2) return 0;
  // Cheap filter first: most records share no letter pair with the line.
  var shared = 0, pairs = name.length - 1;
  for (var i = 0; i + 1 < name.length; i++) if (lineBigrams[name.substr(i, 2)]) shared++;
  if (shared === 0 || (pairs >= 3 && shared / pairs < 0.3)) return 0;
  // Numbers are read exactly, whole, or not at all: "Road 717" and
  // "Road 7" are not "Road 719".
  var nums = name.match(/\p{Nd}+/gu);
  if (nums) {
    var lineNums = line.match(/\p{Nd}+/gu) || [];
    for (var n = 0; n < nums.length; n++) if (lineNums.indexOf(nums[n]) < 0) return 0;
  }
  var d = _szEditsWithin(name, line);
  // Short names must be read exactly: "Rue" is in every sign.
  if (name.length <= 3 && d > 0) return 0;
  return Math.max(0, 1 - d / name.length);
}

// A record's best match among the lines ([{raw, text, words, bigrams,
// weight}]), over every name it has (_szSearchForms): {sim, weight, cover,
// line} of the line where the match is best, or null. A match needs
// SZ_SIGN_MIN similarity; on a line of several words a name of five letters
// or fewer must be one of them ("Mace" is not in "Manama Central Market",
// though "mana-mace-ntral" holds it). Best is similarity times the line's
// weight (its prominence on the sign) times how much of the line the name
// covers: "Manama Central Market" before "Manama" for that sign. `line` is
// the line as read.
// Street types a Russian or Ukrainian sign leaves out or puts on a line of
// their own ("КРАСИЛИВСЬКА" under "вул."; "БАСОВСКАЯ" over "УЛИЦА"): a
// street's name is also looked for without one, four Cyrillic letters or more left,
// on a line it is most of (60%) once the line's numbers and types are set
// aside (`core`), and that names no other type (`types`): "МИРУ 125" and
// "ВУЛ. МИРУ" are Миру's, but "Тверской" of "Тверской бульвар" is not what
// "1-й ТВЕРСКОЙ-ЯМСК ПЕРЕУЛОК" or "ТВЕРСКОЙ ПЕР." says. (Only the search: the
// labels, whole words, say whether the sign names the type.) As the search
// folds them (й as и, ї as і: "проізд"); each type and abbreviation as one
// word by 305-ocr-search.js's SZ_SIGN_TYPES.
var SZ_SIGN_RU_TYPES = 'улица|вулиця|переулок|провулок|проспект|бульвар|площадь|площа|шоссе|шосе|набережная|набережна|проезд|проізд|тупик|спуск|узвіз|аллея|алея';
var SZ_SIGN_DROP_TYPE = new RegExp('(^|\\s)(' + SZ_SIGN_RU_TYPES + ')(?=\\s|$)', 'giu');
// A US street-name blade gives the name without its type ("EMERSON", often
// with the block's number: "EMERSON 1000"), or with it abbreviated
// ("EMERSON ST"): a street is also looked for without its last word when
// that is one of these (the map has "Emerson Street"), three Latin letters
// or more left.
var SZ_SIGN_EN_TYPES = 'street|avenue|road|drive|boulevard|lane|way|court|place|terrace|circle|parkway|highway|expressway';
var SZ_SIGN_EN_DROP = new RegExp('\\s(' + SZ_SIGN_EN_TYPES + ')$', 'iu');
var SZ_SIGN_LINE_TYPE = new RegExp('(^|[\\s.])(' + SZ_SIGN_RU_TYPES + '|ул|вул|пер|пров|просп|бульв|пл|наб)(?=[\\s.]|$)', 'giu');
// Whether line L is a US blade of the street `name` (folded, no spaces)
// whose type `gone` left out: its words the name's, then the type (as the
// blade abbreviates it: "ST", "AVE") or the block's number or both, and
// nothing else ("EMERSON 1000", "EMERSON ST", "EMERSON AVE 1000"). A word
// alone ("PHARMACY", "HIGH") or a line with other words ("SCHOOL XING") is
// no blade: a shop's word is not Pharmacy Lane.
function _szSignBlade(L, name, gone) {
  var ws = (L.words || []).slice(), num = false, type = null;
  while (ws.length && /^\d+$/.test(ws[ws.length - 1])) { ws.pop(); num = true; }
  if (ws.length > 1 && SZ_SIGN_EN_TYPE_OF[ws[ws.length - 1]]) type = SZ_SIGN_EN_TYPE_OF[ws.pop()];
  while (ws.length && /^\d+$/.test(ws[ws.length - 1])) { ws.pop(); num = true; }
  if (!ws.length || ws.join('') !== name) return false;
  return type ? gone.indexOf(type) >= 0 : num;
}
var SZ_SIGN_EN_TYPE_OF = { street: 'street', st: 'street', avenue: 'avenue', ave: 'avenue', av: 'avenue',
  road: 'road', rd: 'road', drive: 'drive', dr: 'drive', boulevard: 'boulevard', blvd: 'boulevard', lane: 'lane',
  ln: 'lane', way: 'way', court: 'court', ct: 'court', place: 'place', pl: 'place', terrace: 'terrace', ter: 'terrace',
  circle: 'circle', cir: 'circle', parkway: 'parkway', pkwy: 'parkway', highway: 'highway', hwy: 'highway',
  expressway: 'expressway', expy: 'expressway' };
function _szSignTypeOf(w) { w = String(w).toLowerCase(); return SZ_SIGN_TYPES[w] || w; }
// Two street blades on one post name its corner ("ADDISON 200" over
// "EMERSON 1000"): of the streets each line names whole (similarity 1), the
// two of different lines nearest each other, within SZ_SIGN_CORNER_KM, the
// first of them from the sign's bigger line. A street's records are its
// pieces, so its piece at the corner is among them. `cands`: [{rec, line,
// weight, sim, lat, lon}]; [rec, rec] or null.
// Where two streets meet: of their lines (`a`, `b`: [[[lon, lat], ...], ...],
// the map's own road shapes), the crossing nearest `near` ([lon, lat]);
// else, where they come within SZ_CROSS_KM of each other (a T junction, a
// gap in the shapes), the midpoint of their two nearest points; null when
// neither. The search's points of a street are a few along it, not where
// it meets another.
var SZ_CROSS_KM = 0.04;
function _szCrossing(a, b, near) {
  var k = Math.cos(near[1] * Math.PI / 180), best = null, bestD = Infinity;
  var dist2 = function (p, q) { var dx = (p[0] - q[0]) * k, dy = p[1] - q[1]; return dx * dx + dy * dy; };
  (a || []).forEach(function (la) {
    for (var i = 0; i + 1 < la.length; i++) {
      (b || []).forEach(function (lb) {
        for (var j = 0; j + 1 < lb.length; j++) {
          var p = la[i], r = [la[i + 1][0] - p[0], la[i + 1][1] - p[1]];
          var q = lb[j], s = [lb[j + 1][0] - q[0], lb[j + 1][1] - q[1]];
          var den = r[0] * s[1] - r[1] * s[0];
          if (!den) continue;
          var t = ((q[0] - p[0]) * s[1] - (q[1] - p[1]) * s[0]) / den;
          var u = ((q[0] - p[0]) * r[1] - (q[1] - p[1]) * r[0]) / den;
          if (t < 0 || t > 1 || u < 0 || u > 1) continue;
          var x = [p[0] + t * r[0], p[1] + t * r[1]], d = dist2(x, near);
          if (d < bestD) { bestD = d; best = x; }
        }
      });
    }
  });
  if (best) return best;
  var m = null, md = Infinity;
  (a || []).forEach(function (la) { la.forEach(function (p) {
    (b || []).forEach(function (lb) { lb.forEach(function (q) {
      var d = dist2(p, q);
      if (d < md) { md = d; m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; }
    }); });
  }); });
  return m && Math.sqrt(md) * 111.2 <= SZ_CROSS_KM ? m : null;
}
var SZ_SIGN_CORNER_KM = 0.3;
// A typed corner ("Addison & Emerson", "Main St and 1st"): its two parts,
// each three letters or more, or null. "&", "@" and "/" with or without
// spaces; "and", "at" between spaces.
function _szCornerQuery(q) {
  var m = /^(.+?)\s*[&@\/]\s*(.+)$/.exec(String(q || '').trim()) ||
          /^(.+?)\s+(?:and|at)\s+(.+)$/i.exec(String(q || '').trim());
  if (!m || /:\/\/|www\.|\.(com|org|net)\b/i.test(q)) return null;   // an address on the web
  var ok = function (s) { return (s.match(/\p{L}/gu) || []).length >= 3; };
  return ok(m[1]) && ok(m[2]) ? [m[1].trim(), m[2].trim()] : null;
}
// Whether a street's name begins with the typed part, word by word: its
// words the name's first ones, the last typed word the start of a name
// word or the abbreviation of its type ("emerson st" for "Emerson
// Street"). `part` and `name` folded (normalizeText).
function _szStreetStarts(name, part) {
  var nw = String(name).split(/\s+/).filter(Boolean), pw = String(part).split(/\s+/).filter(Boolean);
  if (!pw.length || pw.length > nw.length) return false;
  for (var i = 0; i < pw.length; i++) {
    var last = i === pw.length - 1;
    if (pw[i] === nw[i]) continue;
    if (last && (nw[i].indexOf(pw[i]) === 0 || SZ_SIGN_EN_TYPE_OF[pw[i]] === nw[i])) continue;
    return false;
  }
  return true;
}
// The corners of streets `as` and `bs` (records): for each piece of `as`,
// the nearest piece of `bs` within SZ_SIGN_CORNER_KM, one corner a place
// (corners within 0.5 km of one already kept are the same, the nearer pair
// kept), at the pair's midpoint: [{a, b, lat, lon, km}], nearest pairs first.
function _szCorners(as, bs) {
  var pt = function (r) { return [+r.a, +r.o]; };
  var km = function (p, q) {
    var dy = (p[0] - q[0]) * 111.2, dx = (p[1] - q[1]) * 111.2 * Math.cos(p[0] * Math.PI / 180);
    return Math.sqrt(dx * dx + dy * dy);
  };
  var pairs = [];
  (as || []).forEach(function (a) {
    var best = null, bk = SZ_SIGN_CORNER_KM;
    (bs || []).forEach(function (b) {
      if (a.n === b.n || (a.nn || a.n) === (b.nn || b.n) || !isFinite(+a.a) || !isFinite(+b.a)) return;
      var d = km(pt(a), pt(b));
      if (d <= bk) { bk = d; best = b; }
    });
    if (best) pairs.push({ a: a, b: best, lat: (+a.a + +best.a) / 2, lon: (+a.o + +best.o) / 2, km: bk });
  });
  pairs.sort(function (x, y) { return x.km - y.km; });
  var out = [];
  pairs.forEach(function (p) {
    if (!out.some(function (o) { return km([o.lat, o.lon], [p.lat, p.lon]) < 0.5; })) out.push(p);
  });
  return out;
}
// The streets among the records found, as _szSignCorner takes them: each
// with its match (`scores`: record -> _szSignScore's) and its point.
function _szSignCornerCands(found, scores) {
  return (found || []).filter(function (r) { return r.t === 'street'; }).map(function (r) {
    var sc = scores.get(r) || {};
    if (sc.ln && sc.own) sc = sc.own;   // its own name on the sign makes it a blade
    return { rec: r, line: sc.line, weight: sc.weight, sim: sc.sim, ln: !!sc.ln, lat: +r.a, lon: +r.o };
  });
}
function _szSignCorner(cands) {
  // A street matched by a name in another language only is no blade of a
  // corner: an Arabic and French sign of one street must not pair it with
  // a nearby street that has the French name.
  var c = (cands || []).filter(function (x) { return x && x.sim >= 1 && !x.ln && isFinite(x.lat) && isFinite(x.lon); });
  var best = null, bestKm = SZ_SIGN_CORNER_KM;
  var dist = function (a, b) {
    var dy = (a[0] - b[0]) * 111.2, dx = (a[1] - b[1]) * 111.2 * Math.cos(a[0] * Math.PI / 180);
    return Math.sqrt(dx * dx + dy * dy);
  };
  for (var i = 0; i < c.length; i++) {
    for (var j = i + 1; j < c.length; j++) {
      // two blades: not one line, nor one blade read twice ("EMERSON", "EMERSON 1000")
      var li = String(c[i].line || '').toLowerCase(), lj = String(c[j].line || '').toLowerCase();
      if (li === lj || li.indexOf(lj) >= 0 || lj.indexOf(li) >= 0 || c[i].rec.n === c[j].rec.n) continue;
      var km = dist([c[i].lat, c[i].lon], [c[j].lat, c[j].lon]);
      if (km <= bestKm) { bestKm = km; best = (c[j].weight || 1) > (c[i].weight || 1) ? [c[j], c[i]] : [c[i], c[j]]; }
    }
  }
  if (!best) return null;
  var pair = [best[0].rec, best[1].rec];
  // Where else these two names meet, among the records found: a street's
  // records are points up to a km apart, so pieces of the two within 1 km,
  // one place per km ("Broadway" and "El Camino Real" in four towns; "Main
  // St" and "1st Ave" in many). More than one: the sign does not say which.
  var at = [];
  c.forEach(function (a) {
    if (a.rec.n !== pair[0].n) return;
    c.forEach(function (b) {
      if (b.rec.n !== pair[1].n || dist([a.lat, a.lon], [b.lat, b.lon]) > 1) return;
      var mid = [(a.lat + b.lat) / 2, (a.lon + b.lon) / 2];
      if (!at.some(function (o) { return dist(o, mid) < 1; })) at.push(mid);
    });
  });
  pair.several = at.length > 1;
  return pair;
}
// A name that is a type and nothing more, one word (a record named "شارع",
// "طريق", "Street", "خیابان"; there are such) is no match for a line with
// other words: "شارع طهون" is a street of that name, not the one called
// شارع. A name with a number ("شارع 14") or of two words ("Avenue Road",
// "Court Street") is a name. As one word each, folded as _szSignText folds them.
var SZ_SIGN_BARE_TYPES = ['خیابان', 'کوچه', 'بلوار', 'میدان', 'بزرگراه', 'زقاق', 'درب', 'حارة', 'شارع',
                          'طريق', 'ممر', 'جادة', 'سكة', 'ساحة', 'دوار', 'רחוב', 'שדרות', 'דרך',
                          'قرية', 'مدينة', 'منطقة', 'حي', '大道', '大街', '马路', '馬路', '路口', '通り', '道路'];
var _szSignBareSet = null;
// Whether the words (folded) are street types and numbers only.
function _szSignBareType(words, norm) {
  if (!_szSignBareSet || _szSignBareSet.norm !== norm) {
    _szSignBareSet = { norm: norm, set: {} };
    Object.keys(SZ_SIGN_TYPES).concat(SZ_SIGN_BARE_TYPES).forEach(function (w) {
      _szSignBareSet.set[_szSignText(w, norm)] = 1;
    });
  }
  var set = _szSignBareSet.set;
  return words.length > 0 && words.every(function (w) { return set[w] === 1 || /^\p{Nd}+$/u.test(w); });
}
function _szSignScore(rec, lines, norm) {
  var all = _szSearchForms(rec, norm), forms = all.slice(), own = forms.length, dropped = [], blade = {};
  // each form's own name (`from`: the form a type was dropped from), and
  // whether that is a name in another language only (`ln`)
  var from = [], viaLn = function (f) { var o = f < own ? f : from[f]; return !!(all.lang && all.lang[o]); };
  if (rec.t === 'street') forms.slice().forEach(function (f, fi) {
    var gone = [];
    var t = String(f).replace(SZ_SIGN_DROP_TYPE, function (m, sp, w) { gone.push(_szSignTypeOf(w)); return ' '; })
      .replace(/\s+/g, ' ').trim();
    if (t !== f && (t.match(/\p{Script=Cyrillic}/gu) || []).length >= 4 && forms.indexOf(t) < 0) { forms.push(t); dropped.push(gone); from[forms.length - 1] = fi; }
    var en = [];
    var u = String(f).replace(SZ_SIGN_EN_DROP, function (m, w) { en.push(SZ_SIGN_EN_TYPE_OF[String(w).toLowerCase()]); return ''; }).trim();
    if (u !== f && (u.match(/\p{Script=Latin}/gu) || []).length >= 3 && forms.indexOf(u) < 0) {
      forms.push(u); dropped.push(en); blade[forms.length - 1] = true; from[forms.length - 1] = fi;
    }
  });
  var best = null, bestValue = 0, hits = {}, ownBest = null, ownValue = 0;
  for (var f = 0; f < forms.length; f++) {
    var name = _szSignText(forms[f], function (x) { return x; });
    if (!/\p{L}/u.test(name)) continue;   // a name of digits only ("1000") is no sign's place
    var bare = _szSignBareType([name], norm);   // the whole name, folded: one type word
    for (var l = 0; l < lines.length; l++) {
      var L = lines[l];
      if (blade[f] && !_szSignBlade(L, name, dropped[f - own])) continue;
      if (bare && !_szSignBareType(_szSignWords(L.raw, norm), norm)) continue;
      if (name.length <= 5 && L.words && L.words.length > 1 && L.words.indexOf(name) < 0) continue;
      if (f >= own && !blade[f] && (name.length < 0.6 * (L.core != null ? L.core : L.text.length) ||
          (L.types || []).some(function (t) { return dropped[f - own].indexOf(t) < 0; }))) continue;
      var s = _szSignSimilarity(name, L.text, L.bigrams);
      if (s < SZ_SIGN_MIN) continue;
      var w = L.weight || 1, cover = Math.min(1, name.length / L.text.length);
      var value = s * w * (0.4 + 0.6 * cover);
      if (f < own) (hits[l] = hits[l] || []).push({ len: name.length, sim: s, scripts: _szSignScripts(name), name: name, ln: viaLn(f) });
      if (value > bestValue) { bestValue = value; best = { sim: s, weight: w, cover: cover, line: L.raw, ln: viaLn(f) }; }
      if (!viaLn(f) && value > ownValue) { ownValue = value; ownBest = { sim: s, weight: w, line: L.raw }; }
    }
  }
  // A sign that gives the name in two scripts on one line ("中国银行 BANK OF
  // CHINA", "豊平公園 Toyohira koen") names the record twice: the line is
  // that much more the record's. Its own names only, in scripts no other
  // counted name uses (two Latin spellings of one name are one name read).
  for (var k in hits) {
    var H = hits[k].sort(function (a, b) { return b.sim * b.len - a.sim * a.len; }), used = {}, len = 0, sim = 0, ln = true;
    H.forEach(function (h, i) {
      if (!h.scripts.length || h.scripts.some(function (x) { return used[x]; })) return;
      // a second name only as most (80%) of the line's letters in its script:
      // "Pharmacy" of a shop named صيدلية is not "Al Noor Pharmacy"
      if (i > 0 && h.len < 0.8 * _szSignScriptLetters(lines[k].text, h.scripts)) return;
      h.scripts.forEach(function (x) { used[x] = 1; });
      len += h.len; sim = sim || h.sim; ln = ln && h.ln;
    });
    var L2 = lines[k], w2 = L2.weight || 1, cover2 = Math.min(1, len / L2.text.length), value2 = sim * w2 * (0.4 + 0.6 * cover2);
    if (value2 > bestValue) { bestValue = value2; best = { sim: sim, weight: w2, cover: cover2, line: L2.raw, ln: ln }; }
  }
  // found by another language's name: its best match by a name of its own
  // too (`own`), for a corner (_szSignCornerCands)
  if (best && best.ln && ownBest) best.own = ownBest;
  return best;
}
// How many of a folded line's letters are in `scripts` (_szSignScripts).
function _szSignScriptLetters(text, scripts) {
  var n = 0;
  Array.from(text).forEach(function (c) { if (_szSignScripts(c).some(function (x) { return scripts.indexOf(x) >= 0; })) n++; });
  return n;
}
// The scripts of a folded name's letters, as the sign reader tells them
// apart (Han and kana are one: a Japanese name mixes them).
function _szSignScripts(name) {
  var out = [];
  [['Latn', /\p{Script=Latin}/u], ['Cyrl', /\p{Script=Cyrillic}/u], ['Arab', /\p{Script=Arabic}/u],
   ['Hebr', /\p{Script=Hebrew}/u], ['Grek', /\p{Script=Greek}/u], ['Hang', /\p{Script=Hangul}/u],
   ['Jpan', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u]].forEach(function (x) {
    if (x[1].test(name)) out.push(x[0]);
  });
  return out;
}

// A right-to-left line is also tried with its words the other way round:
// a recognizer may give them in visual order.
var SZ_SIGN_RTL_TEXT = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
// An old Chinese or Japanese signboard is written right to left ("店商福五"
// read for 五福商店, "公愛仁" for 仁愛公): a line of such characters alone,
// 2 to 12 of them, is also tried the other way round, as another reading
// (an `extra`: never in a line's place).
var SZ_SIGN_CJK_LINE = /^[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{2,12}$/u;
function _szSignLines(texts, norm, max) {
  var out = [], seen = {};
  function add(raw, weight) {
    var t = _szSignText(raw, norm);
    if (t.length < 2 || seen[t]) return;
    seen[t] = 1;
    var words = String(raw).split(/\s+/).map(function (x) { return _szSignText(x, norm); })
      .filter(function (x) { return x; });
    var types = [];
    var core = _szSignText(_szSignAbbr(norm(String(raw))).replace(SZ_SIGN_LINE_TYPE, function (m, sp, w) { types.push(_szSignTypeOf(w)); return ' '; })
      .replace(/\p{Nd}+/gu, ' '), function (x) { return x; }).length;
    out.push({ raw: String(raw), text: t, words: words, bigrams: _szBigrams(t), weight: weight, core: core, types: types });
  }
  // A line's other reading (`extra`: a Russian sign's line as read, before
  // its look-alike letters were made Cyrillic) does not take a line's place.
  var extras = [];
  for (var i = 0; i < texts.length; i++) {
    if (texts[i] && texts[i].extra) { extras.push(texts[i]); continue; }
    var raw = texts[i] && typeof texts[i] === 'object' ? texts[i].text : texts[i];
    var w = texts[i] && typeof texts[i] === 'object' && texts[i].weight > 0 ? Math.min(1, texts[i].weight) : 1;
    add(raw, w);
    var words = String(raw).trim().split(/\s+/);
    if (words.length > 1 && SZ_SIGN_RTL_TEXT.test(raw)) add(words.reverse().join(' '), w);
  }
  out.sort(function (a, b) { return b.weight - a.weight || b.text.length - a.text.length; });
  out = out.slice(0, max || 8);
  // the lines kept, of CJK characters alone, also the other way round
  out.forEach(function (L) {
    if (SZ_SIGN_CJK_LINE.test(L.raw.trim())) extras.push({ text: Array.from(L.raw.trim()).reverse().join(''), weight: L.weight, extra: true });
  });
  extras.forEach(function (x) { add(x.text, x.weight > 0 ? Math.min(1, x.weight) : 1); });
  return out;
}
// END sign-match

// Where a pick of an admin area goes: its box when it has a sane one, else
// its point at a zoom for its level.
function _szAdminCamera(item) {
  var bb = item && item.bb;
  if (Array.isArray(bb) && bb.length === 4) {
    var ok = true;
    for (var i = 0; i < 4; i++) if (typeof bb[i] !== 'number' || !isFinite(bb[i])) ok = false;
    if (ok && bb[0] <= bb[2] && bb[1] <= bb[3] && bb[1] >= -90 && bb[3] <= 90 &&
        bb[0] >= -180 && bb[2] <= 540) {
      return { bounds: [[bb[0], bb[1]], [bb[2], bb[3]]] };
    }
  }
  return { zoom: SZ_ADMIN_ZOOM[item && item.al] || 12 };
}

// The name|lat|lon keys of the administrative-area records among
// `entries`. An area is often placed at its label node, which is also a
// place record with the same name and point (Monaco the country and
// Monaco the place): the search keeps the area's record, with its box,
// and drops the place record with the same key, whichever comes first.
function _szAdminKeys(entries) {
  var keys = {};
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e && e.t === 'admin') keys[e.n + '|' + e.a + '|' + e.o] = true;
  }
  return keys;
}

// Frame an area's box below the top chrome (`topChrome`: the bottom of the
// search box and chips, px). The padding always leaves the box room: with an
// iPhone's keyboard up the canvas is ~430 px tall, and a top padding taken to
// the bottom of the open results list (~400 px) made fitBounds refuse ("Map
// cannot fit within canvas") and leave the camera where it was, so a tap on
// Atlanta from New York only closed the list. If the box still cannot fit,
// fly to its centre at `zoom` instead.
function _szFitAdminBox(map, bounds, topChrome, zoom) {
  var h = map.getCanvas().clientHeight || 600;
  var bottom = 30;
  var top = Math.max(0, Math.min(topChrome + 20, h - bottom - 60));
  var opts = { duration: 1500, maxZoom: 16,
               padding: { top: top, bottom: bottom, left: 30, right: 30 } };
  var cam = null;
  try { cam = map.cameraForBounds(bounds, opts); } catch (e) {}
  if (cam) { map.fitBounds(bounds, opts); return; }
  map.flyTo({ center: [(bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2],
              zoom: zoom, duration: 1500 });
}
// END admin-search

// BEGIN recent-places
// The places a reader picked (a search result, a Find result's sheet, the
// Find page's "Map"), newest first: the list under the empty search box.
// Kept on the device, per map (the name and box _szViewKey goes by: /drive/
// serves every map at one path, and a Kiwix book's path changes with each
// release). Where the reader has no storage (Kiwix on iOS) nothing is kept
// and no list shows.
var SZ_RECENT_PREFIX = 'streetzim.recent.';
var SZ_RECENT_MAX = 12;
var _szRecentStoreKey = null;   // set once map-config.json has loaded

function _szRecentKey(config) {
  return SZ_RECENT_PREFIX + _szViewKey(config).slice(SZ_VIEW_PREFIX.length);
}

// A stored place is a search record: a name and a point at least.
function _szRecentValid(r) {
  return !!r && typeof r === 'object' && typeof r.n === 'string' && !!r.n && r.n.length <= 300
    && typeof r.a === 'number' && isFinite(r.a) && r.a >= -90 && r.a <= 90
    && typeof r.o === 'number' && isFinite(r.o) && r.o >= -180 && r.o <= 180;
}

// The record as stored: its plain fields and its small nested ones (the
// names in other languages, an area's box, a corner's two streets). A
// record that is still large keeps what a result row and its pin need.
function _szRecentSlim(item) {
  if (!item || typeof item !== 'object') return null;
  var out = {}, k, v;
  for (k in item) {
    if (!Object.prototype.hasOwnProperty.call(item, k)) continue;
    v = item[k];
    if (typeof v === 'string' ? v.length <= 300 : (typeof v === 'number' || typeof v === 'boolean')) out[k] = v;
    else if (v && typeof v === 'object') {
      try { if (JSON.stringify(v).length <= 1200) out[k] = v; } catch (e) {}
    }
  }
  out.a = +out.a; out.o = +out.o;
  if (!_szRecentValid(out)) return null;
  if (JSON.stringify(out).length > 3000) {
    out = { n: out.n, t: item.t, a: out.a, o: out.o };
    ['nn', 's', 'cat', 'l'].forEach(function(f) { if (typeof item[f] === 'string' && item[f].length <= 300) out[f] = item[f]; });
  }
  return out;
}

function _szRecentSame(x, y) {
  return x.n === y.n && Math.abs(x.a - y.a) < 1e-5 && Math.abs(x.o - y.o) < 1e-5;
}

// Garbage, an old format or a stray entry is skipped, not shown.
function _szRecentRead(storage, key) {
  if (!storage || !key) return [];
  var arr = null;
  try { arr = JSON.parse(storage.getItem(key) || 'null'); } catch (e) { return []; }
  if (!Array.isArray(arr)) return [];
  return arr.filter(_szRecentValid).slice(0, SZ_RECENT_MAX);
}

function _szRecentAdd(storage, key, item) {
  if (!storage || !key) return false;
  var rec = _szRecentSlim(item);
  if (!rec) return false;
  var arr = _szRecentRead(storage, key).filter(function(r) { return !_szRecentSame(r, rec); });
  arr.unshift(rec);
  try { storage.setItem(key, JSON.stringify(arr.slice(0, SZ_RECENT_MAX))); return true; }
  catch (e) { return false; }
}

function _szRecentClear(storage, key) {
  if (!storage || !key) return;
  try { storage.removeItem(key); } catch (e) {}
}
// END recent-places

// Drop a red marker at (lat, lon) with a "Directions to here" popup.
// Shared by the search-result picker and the #pin= deep-link path
// (Find-page "Map" button). Replaces any existing search marker.
// `map` is the module-scope map instance; callers ensure it's ready.
function placeSearchPin(map, lat, lon, name, enrich) {
  if (searchMarker) { searchMarker.remove(); searchMarker = null; }
  searchMarker = new maplibregl.Marker({ color: '#e74c3c' })
    .setLngLat([lon, lat])
    .addTo(map);
  // the place's name and contacts, and Directions where the map routes
  // (_szPlacePopupDOM leaves it out on a map built without routing)
  var box = _szPlacePopupDOM(lat, lon, name, enrich);
  var popup = new maplibregl.Popup({ offset: 28, closeButton: true,
                                     closeOnClick: false,
                                     maxWidth: '320px' })
    .setDOMContent(box);
  searchMarker.setPopup(popup);
  _szPopupGap(map, popup);
  // Auto-open once the camera settles — or right away when no camera
  // move is in flight (`#pin=` without `map=`), otherwise the popup
  // used to pop on whatever unrelated pan came next. A pending
  // listener from an earlier pin is detached so two rapid pins can't
  // toggle the newer popup open and then closed again.
  if (_searchPinOpenHandler) {
    try { map.off('moveend', _searchPinOpenHandler); } catch (e) {}
    _searchPinOpenHandler = null;
  }
  var thisMarker = searchMarker, opened = _szPopup.count;
  if (map.isMoving && map.isMoving()) {
    _searchPinOpenHandler = function() {
      _searchPinOpenHandler = null;
      // not over another place's popup, or directions, asked for meanwhile
      if (searchMarker === thisMarker && opened === _szPopup.count && !thisMarker.getPopup().isOpen()) {
        thisMarker.togglePopup();
      }
    };
    map.once('moveend', _searchPinOpenHandler);
  } else {
    thisMarker.togglePopup();
  }
  return searchMarker;
}
var _searchPinOpenHandler = null;

// The body of a place popup: name, brand, category, contact links and
// "Directions to here" (when the ZIM has routing). Used by search-result
// pins and by labels tapped on the map (initWikidataPopups).
function _szPlacePopupDOM(lat, lon, name, enrich) {
  enrich = enrich || {};
  name = szFirstName(name);   // shown cut at a ";" (130)
  var box = document.createElement('div');
  box.className = 'pin-popup';
  if (name) {
    var nm = document.createElement('div');
    nm.className = 'pin-name';
    nm.textContent = name;
    box.appendChild(nm);
  }
  // Brand subline — shows chain name ("Holiday Inn", "Starbucks") when
  // the place's own name doesn't already contain it.
  var brand = enrich.brand;
  if (brand && (!name || name.toLowerCase().indexOf(brand.toLowerCase()) === -1)) {
    var br = document.createElement('div');
    br.className = 'pin-brand';
    br.textContent = brand;
    box.appendChild(br);
  }
  // Category label from Overture's normalized taxonomy
  // (museum / hotel / vietnamese_restaurant / …).
  var cat = enrich.cat || enrich.subtype;
  if (cat) {
    var ct = document.createElement('div');
    ct.className = 'pin-cat';
    ct.textContent = szPlaceType(cat);
    box.appendChild(ct);
  }
  // Contact row — icon links for website, phone, socials.
  var contact = document.createElement('div');
  contact.className = 'pin-contact';
  var any = false;
  function addLink(href, glyph, title) {
    var a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.className = 'pin-link';
    a.textContent = glyph;
    a.title = title;
    contact.appendChild(a);
    any = true;
  }
  // Only http(s) links may come out of index data (a `javascript:`
  // website value would otherwise execute on tap): szHttpUrl (110).
  var wsHref = szHttpUrl(enrich.ws);
  if (wsHref) addLink(wsHref, '🌐', wsHref);
  if (enrich.p)  addLink('tel:' + String(enrich.p).replace(/\s+/g, ''), '📞', String(enrich.p));
  if (Array.isArray(enrich.soc)) {
    enrich.soc.forEach(function(s) {
      s = szHttpUrl(s);
      if (!s) return;
      var host = s.toLowerCase();
      var g = /facebook/.test(host) ? 'f' :
              /instagram/.test(host) ? 'IG' :
              /twitter|x\.com/.test(host) ? '𝕏' :
              /tiktok/.test(host) ? 'TT' : '•';
      addLink(s, g, s);
    });
  }
  if (any) box.appendChild(contact);
  if (!window.streetzimRouting ||
      typeof window.streetzimRouting.directionsTo !== 'function') {
    return box;
  }

  var btn = document.createElement('button');
  btn.className = 'pin-directions';
  btn.textContent = szT('popup.directions_to_here', 'Directions to here');
  btn.addEventListener('click', function(ev) {
    // Close the parent popup before firing the route — otherwise it
    // sits on top of the drawn route asking the user to choose
    // "Directions to here" again. A tapped label's popup has its own copy
    // of this closing (400-wikidata-popup.js, buildDirectionsButton).
    try {
      var popEl = ev && ev.target && ev.target.closest
        ? ev.target.closest('.maplibregl-popup') : null;
      if (popEl) {
        var closer = popEl.querySelector('.maplibregl-popup-close-button');
        if (closer) closer.click();
      }
      if (window.__streetzim_map
          && typeof window.__streetzim_map._closeWikidataPopup === 'function') {
        window.__streetzim_map._closeWikidataPopup();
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
  box.appendChild(btn);
  return box;
}

function initSearch(map) {
  var input = document.getElementById('search-input');
  var resultsEl = document.getElementById('search-results');
  var clearBtn = document.getElementById('search-clear');
  var activeIdx = -1;

  // The layer row (#controls) steps aside while the dropdown covers it: all
  // of it on a 568x320 landscape phone, a strip of it in portrait, and the
  // results are what the reader taps then (#25). Watched rather than set
  // where the dropdown opens: several places open it (typing, the sign
  // reader, the recent places), and routing hides the whole search box with the
  // dropdown still open in it. While the dropdown is open the body carries
  // .sz-search-open, which hides the "Search this area" pill (it would sit
  // on the results); when it closes the pill is placed again
  // (_placeSearchAreaPill: the chip rail moved back up).
  (function() {
    var row = document.getElementById('controls');
    if (!row || !resultsEl || typeof MutationObserver === 'undefined') return;
    function sync() {
      var hide = false;
      var open = resultsEl.style.display === 'block' && resultsEl.getClientRects().length > 0;
      if (open) {
        var a = resultsEl.getBoundingClientRect(), b = row.getBoundingClientRect();
        hide = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      }
      row.classList.toggle('sz-under-results', hide);
      var was = document.body.classList.contains('sz-search-open');
      document.body.classList.toggle('sz-search-open', open);
      input.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (was && !open && typeof _placeSearchAreaPill === 'function') _placeSearchAreaPill();
    }
    var watch = new MutationObserver(sync);
    watch.observe(resultsEl, { attributes: true, attributeFilter: ['style'], childList: true });
    var box = document.getElementById('search-container');
    if (box) watch.observe(box, { attributes: true, attributeFilter: ['class', 'style'] });
    window.addEventListener('resize', sync);
    if (window.visualViewport) window.visualViewport.addEventListener('resize', sync);
  })();

  var manifest = null;       // {total: N, chunks: {prefix: count, ...}}
  var chunkCache = {};       // prefix -> array of entries
  var chunkCacheBytes = {};  // prefix -> approximate bytes held
  var chunkCacheOrder = [];  // prefixes, least recently used first
  var chunkCacheTotal = 0;
  function touchChunk(prefix) {
    var i = chunkCacheOrder.indexOf(prefix);
    if (i >= 0) chunkCacheOrder.splice(i, 1);
    chunkCacheOrder.push(prefix);
  }
  // Parsed chunks stay referenced here after the streaming filter is done
  // with them, so this cache — not the filter — set the page's peak: 20
  // chunks of 15 MB JSON on Japan was ~300 MB of live objects, the range
  // that gets a WebView killed on a phone. Bound it by bytes instead
  // (the SW / kiwix-serve send Content-Length; else estimate from the
  // record count), smaller where the device reports ≤ 2 GB.
  var CHUNK_CACHE_BUDGET = ((navigator.deviceMemory && navigator.deviceMemory <= 2) ? 12 : 32) * 1024 * 1024;
  var pendingFetches = {};   // prefix -> Promise

  // Load manifest. With map-config.json's retries (120): one request the
  // reader dropped at start-up left search off until the page was reloaded.
  var wanted = '';   // asked for before there was an index to search
  var manifestAsked = fetchZimJson('search-data/manifest.json', 1)
    .then(function(data) {
      manifest = data;
      input.placeholder = szTn('search.placeholder_count', data.total,
        { one: 'Search {n} places...', other: 'Search {n} places...' }, { n: szLocaleNum(data.total) });
      // State for the smoke gates, which must not read the (translatable)
      // placeholder: ready / unavailable.
      input.setAttribute('data-sz-search', 'ready');
      if (wanted) doSearch(wanted);
    })
    .catch(function() {
      input.placeholder = szT('search.unavailable', 'Search unavailable');
      input.setAttribute('data-sz-search', 'unavailable');
      input.disabled = true;
    });

  // Fetch a chunk by prefix, with caching. null when it did not arrive
  // (not cached: the next search asks again), so that "No results" is said
  // only of a map that was read; [] when the map has no such chunk.
  function fetchChunk(prefix) {
    if (chunkCache[prefix]) { touchChunk(prefix); return Promise.resolve(chunkCache[prefix]); }
    if (pendingFetches[prefix]) return pendingFetches[prefix];

    var p = fetch(baseUrl + 'search-data/' + encodeURIComponent(prefix) + '.json')
      .then(function(r) {
        if (r.status === 404 || r.status === 410) return { data: [], bytes: 0 };
        if (!r.ok) throw new Error('HTTP ' + r.status);
        var len = parseInt(r.headers.get('Content-Length') || '0', 10) || 0;
        return r.json().then(function(data) { return { data: data, bytes: len }; });
      })
      .then(function(o) {
        var data = o.data;
        // Parsed JSON weighs a few times its text; ~160 B per record when
        // the length is unknown.
        var bytes = o.bytes ? o.bytes * 3 : (Array.isArray(data) ? data.length * 160 : 0);
        delete pendingFetches[prefix];
        // Always keep the newest chunk, even one over the whole budget: a
        // hot 15 MB chunk takes seconds to parse on a phone and the next
        // keystroke needs it again. Everything else goes, least recently
        // used first, until under budget. (Object.keys() would list
        // digit prefixes like "12" first whatever their age — hence the
        // explicit order.)
        chunkCacheTotal += bytes - (chunkCacheBytes[prefix] || 0);
        chunkCache[prefix] = data;
        chunkCacheBytes[prefix] = bytes;
        touchChunk(prefix);
        while (chunkCacheOrder.length > 1 && chunkCacheTotal > CHUNK_CACHE_BUDGET) {
          var k = chunkCacheOrder.shift();
          chunkCacheTotal -= chunkCacheBytes[k] || 0;
          delete chunkCache[k];
          delete chunkCacheBytes[k];
        }
        return data;
      })
      .catch(function(err) {
        delete pendingFetches[prefix];
        dbg('search chunk failed', prefix, describeError(err));
        return null;
      });
    pendingFetches[prefix] = p;
    return p;
  }

  // Lowercase + strip diacritics — so "cafe" matches "Café" and "sao" matches
  // "São" — exactly as the writer folded the index (SEARCH_SHARDS.fold below).
  function normalizeText(s) {
    return SEARCH_SHARDS.fold(s);
  }

// BEGIN search-shards
// Character-path + tier targeting for search-data leaves. Mirrors
// cloud/search_shards.py — if the two drift, a reader asks for leaves the
// writer never wrote. See docs/search-prefix-locality.md.
//
// Old layout: a hot prefix was fanned out by FNV hash, so a query had to
// fetch every leaf ("Caracas" on south-america: 736 files, 320 MB, 99 s).
// Here the manifest's char_split names the character paths that exist, and
// the leaf holding what was typed is computed directly.
var SEARCH_SHARDS = (function () {
  'use strict';
  var SEP = '~';
  var TERMINAL = '_e';          // "the word ends here" (never a character)
  var TIERS = ['c', 'p', 's'];  // place-like, POI, street; 'a' is gated below

  // The search fold: NFKD, drop every character whose canonical combining
  // class is not 0, lowercase -- exactly cloud/search_shards.py `norm`, which
  // wrote every published index. Names, queries and the prefix keys and
  // leaf paths computed from them all go through it. NOT /\p{M}/: that also
  // drops Indic vowel signs and Thai vowels (marks of class 0), so
  // "कोलकाता" became "कलकत" here and "कोलकाता" in the index, and the reader
  // asked for leaves the writer never wrote.
  // BEGIN combining-marks (generated by tools/gen_combining_marks.py; do not edit)
  // Unicode 16.0.0: every code point whose canonical combining class
  // is not 0, as [first, last] pairs -- what the writer's
  // unicodedata.combining() drops.
  var CCC_RANGES = [
    0x0300, 0x034E, 0x0350, 0x036F, 0x0483, 0x0487, 0x0591, 0x05BD, 0x05BF, 0x05BF, 0x05C1, 0x05C2,
    0x05C4, 0x05C5, 0x05C7, 0x05C7, 0x0610, 0x061A, 0x064B, 0x065F, 0x0670, 0x0670, 0x06D6, 0x06DC,
    0x06DF, 0x06E4, 0x06E7, 0x06E8, 0x06EA, 0x06ED, 0x0711, 0x0711, 0x0730, 0x074A, 0x07EB, 0x07F3,
    0x07FD, 0x07FD, 0x0816, 0x0819, 0x081B, 0x0823, 0x0825, 0x0827, 0x0829, 0x082D, 0x0859, 0x085B,
    0x0897, 0x089F, 0x08CA, 0x08E1, 0x08E3, 0x08FF, 0x093C, 0x093C, 0x094D, 0x094D, 0x0951, 0x0954,
    0x09BC, 0x09BC, 0x09CD, 0x09CD, 0x09FE, 0x09FE, 0x0A3C, 0x0A3C, 0x0A4D, 0x0A4D, 0x0ABC, 0x0ABC,
    0x0ACD, 0x0ACD, 0x0B3C, 0x0B3C, 0x0B4D, 0x0B4D, 0x0BCD, 0x0BCD, 0x0C3C, 0x0C3C, 0x0C4D, 0x0C4D,
    0x0C55, 0x0C56, 0x0CBC, 0x0CBC, 0x0CCD, 0x0CCD, 0x0D3B, 0x0D3C, 0x0D4D, 0x0D4D, 0x0DCA, 0x0DCA,
    0x0E38, 0x0E3A, 0x0E48, 0x0E4B, 0x0EB8, 0x0EBA, 0x0EC8, 0x0ECB, 0x0F18, 0x0F19, 0x0F35, 0x0F35,
    0x0F37, 0x0F37, 0x0F39, 0x0F39, 0x0F71, 0x0F72, 0x0F74, 0x0F74, 0x0F7A, 0x0F7D, 0x0F80, 0x0F80,
    0x0F82, 0x0F84, 0x0F86, 0x0F87, 0x0FC6, 0x0FC6, 0x1037, 0x1037, 0x1039, 0x103A, 0x108D, 0x108D,
    0x135D, 0x135F, 0x1714, 0x1715, 0x1734, 0x1734, 0x17D2, 0x17D2, 0x17DD, 0x17DD, 0x18A9, 0x18A9,
    0x1939, 0x193B, 0x1A17, 0x1A18, 0x1A60, 0x1A60, 0x1A75, 0x1A7C, 0x1A7F, 0x1A7F, 0x1AB0, 0x1ABD,
    0x1ABF, 0x1ACE, 0x1B34, 0x1B34, 0x1B44, 0x1B44, 0x1B6B, 0x1B73, 0x1BAA, 0x1BAB, 0x1BE6, 0x1BE6,
    0x1BF2, 0x1BF3, 0x1C37, 0x1C37, 0x1CD0, 0x1CD2, 0x1CD4, 0x1CE0, 0x1CE2, 0x1CE8, 0x1CED, 0x1CED,
    0x1CF4, 0x1CF4, 0x1CF8, 0x1CF9, 0x1DC0, 0x1DFF, 0x20D0, 0x20DC, 0x20E1, 0x20E1, 0x20E5, 0x20F0,
    0x2CEF, 0x2CF1, 0x2D7F, 0x2D7F, 0x2DE0, 0x2DFF, 0x302A, 0x302F, 0x3099, 0x309A, 0xA66F, 0xA66F,
    0xA674, 0xA67D, 0xA69E, 0xA69F, 0xA6F0, 0xA6F1, 0xA806, 0xA806, 0xA82C, 0xA82C, 0xA8C4, 0xA8C4,
    0xA8E0, 0xA8F1, 0xA92B, 0xA92D, 0xA953, 0xA953, 0xA9B3, 0xA9B3, 0xA9C0, 0xA9C0, 0xAAB0, 0xAAB0,
    0xAAB2, 0xAAB4, 0xAAB7, 0xAAB8, 0xAABE, 0xAABF, 0xAAC1, 0xAAC1, 0xAAF6, 0xAAF6, 0xABED, 0xABED,
    0xFB1E, 0xFB1E, 0xFE20, 0xFE2F, 0x101FD, 0x101FD, 0x102E0, 0x102E0, 0x10376, 0x1037A, 0x10A0D, 0x10A0D,
    0x10A0F, 0x10A0F, 0x10A38, 0x10A3A, 0x10A3F, 0x10A3F, 0x10AE5, 0x10AE6, 0x10D24, 0x10D27, 0x10D69, 0x10D6D,
    0x10EAB, 0x10EAC, 0x10EFD, 0x10EFF, 0x10F46, 0x10F50, 0x10F82, 0x10F85, 0x11046, 0x11046, 0x11070, 0x11070,
    0x1107F, 0x1107F, 0x110B9, 0x110BA, 0x11100, 0x11102, 0x11133, 0x11134, 0x11173, 0x11173, 0x111C0, 0x111C0,
    0x111CA, 0x111CA, 0x11235, 0x11236, 0x112E9, 0x112EA, 0x1133B, 0x1133C, 0x1134D, 0x1134D, 0x11366, 0x1136C,
    0x11370, 0x11374, 0x113CE, 0x113D0, 0x11442, 0x11442, 0x11446, 0x11446, 0x1145E, 0x1145E, 0x114C2, 0x114C3,
    0x115BF, 0x115C0, 0x1163F, 0x1163F, 0x116B6, 0x116B7, 0x1172B, 0x1172B, 0x11839, 0x1183A, 0x1193D, 0x1193E,
    0x11943, 0x11943, 0x119E0, 0x119E0, 0x11A34, 0x11A34, 0x11A47, 0x11A47, 0x11A99, 0x11A99, 0x11C3F, 0x11C3F,
    0x11D42, 0x11D42, 0x11D44, 0x11D45, 0x11D97, 0x11D97, 0x11F41, 0x11F42, 0x1612F, 0x1612F, 0x16AF0, 0x16AF4,
    0x16B30, 0x16B36, 0x16FF0, 0x16FF1, 0x1BC9E, 0x1BC9E, 0x1D165, 0x1D169, 0x1D16D, 0x1D172, 0x1D17B, 0x1D182,
    0x1D185, 0x1D18B, 0x1D1AA, 0x1D1AD, 0x1D242, 0x1D244, 0x1E000, 0x1E006, 0x1E008, 0x1E018, 0x1E01B, 0x1E021,
    0x1E023, 0x1E024, 0x1E026, 0x1E02A, 0x1E08F, 0x1E08F, 0x1E130, 0x1E136, 0x1E2AE, 0x1E2AE, 0x1E2EC, 0x1E2EF,
    0x1E4EC, 0x1E4EF, 0x1E5EE, 0x1E5EF, 0x1E8D0, 0x1E8D6, 0x1E944, 0x1E94A
  ];
  // END combining-marks
  var COMBINING = (function () {
    var cls = '';
    for (var i = 0; i < CCC_RANGES.length; i += 2) {
      cls += '\\u{' + CCC_RANGES[i].toString(16) + '}-\\u{' + CCC_RANGES[i + 1].toString(16) + '}';
    }
    try { return new RegExp('[' + cls + ']', 'gu'); } catch (_) { return null; }
  })();

  function fold(s) {
    var t = String(s == null ? '' : s);
    if (t.normalize && COMBINING) {
      try { t = t.normalize('NFKD').replace(COMBINING, ''); } catch (_) {}
    }
    return t.toLowerCase();
  }

  // The word rule: how the writer split a folded name into the words it
  // keyed and pathed (cloud/search_shards.py `words`), from the manifest's
  // "word_rule"; absent means rule 1, which every older ZIM was written with.
  //   1: a word is a run of letters and digits; any mark ends it, so
  //      "कोलकाता" was indexed as "क" "लक" "त" -- kept exactly so those
  //      ZIMs find what they hold.
  //   2: marks (\p{M}: Indic vowel signs, Thai vowels) continue a word but
  //      never start one. /[\p{L}\p{M}\p{N}]/u is the writer's
  //      isalnum()-or-category-M with "_" excluded, code point for code point
  //      (tests/search_word_rule_js.test.mjs).
  // Returns the words of 2+ characters, the ones the writer indexed; rule 2
  // counts code points as Python does.
  function wordRule(manifest) {
    return (manifest && manifest.word_rule === 2) ? 2 : 1;
  }
  function words(folded, manifest) {
    var t = String(folded == null ? '' : folded);
    if (wordRule(manifest) !== 2) {
      return t.split(/[^\p{L}\p{N}]+/u).filter(function (w) { return w.length >= 2; });
    }
    var parts = t.split(/[^\p{L}\p{M}\p{N}]+/u);
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var w = parts[i].replace(/^\p{M}+/u, '');
      if (Array.from(w).length >= 2) out.push(w);
    }
    return out;
  }

  function tokenFor(ch) {
    var code = ch.codePointAt(0);
    if (code >= 128) return 'u' + code.toString(16);
    var alnum = (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
    return (alnum || ch === '_') ? ch : '_';
  }

  // Tokens of the characters following the prefix, as the writer computed
  // them: a 'u<hex>' prefix consumed one code point, an ASCII one consumed
  // two. Code points, not UTF-16 units, or astral names desync.
  function pathTokens(prefix, word) {
    var chars = Array.from(word || '');
    var rest = chars.slice(prefix.indexOf('u') === 0 ? 1 : 2);
    var out = [];
    for (var i = 0; i < rest.length; i++) out.push(tokenFor(rest[i]));
    return out;
  }

  // The code point a typed token stands for ('u<hex>', or one ASCII
  // character); null for the terminal.
  function tokenCp(tok) {
    if (tok.length === 1) return tok.charCodeAt(0);
    if (tok.charAt(0) === 'u') {
      var n = parseInt(tok.slice(1), 16);
      return isNaN(n) ? null : n;
    }
    return null;
  }

  // A declared token covers a typed one when they are equal, or when it is
  // a range 'r<lo>.<hi>' (hex code points) holding the typed token's code
  // point: small siblings share one leaf (cloud/search_shards.py
  // GROUP_BYTES), listed under the manifest's char_ranges.
  // Exactly cloud/search_shards.py RANGE_RE (lowercase hex only, so
  // parseInt never reads a prefix of a malformed bound).
  var RANGE_RE = /^r([0-9a-f]+)\.([0-9a-f]+)$/;
  function tokenMatches(decl, typed) {
    if (decl === typed) return true;
    var m = RANGE_RE.exec(decl);
    if (!m) return false;
    var c = tokenCp(typed);
    if (c === null) return false;
    return parseInt(m[1], 16) <= c && c <= parseInt(m[2], 16);
  }

  // a, b: token arrays; a's tokens are declared ones when declaredFirst,
  // else b's are.
  function isPrefixOf(a, b, declaredFirst) {
    if (a.length > b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!(declaredFirst ? tokenMatches(a[i], b[i]) : tokenMatches(b[i], a[i]))) return false;
    }
    return true;
  }

  // Which declared paths cover what was typed. Both directions matter:
  // typing "car" must read every leaf under "r" (including the terminal
  // "r~_e"), and typing "cara" must still read the shallower leaf "r" when
  // that node was never split.
  function pathsFor(declared, typed) {
    var out = [];
    for (var i = 0; i < declared.length; i++) {
      var p = declared[i] ? declared[i].split(SEP) : [];
      if (isPrefixOf(p, typed, true) || isPrefixOf(typed, p, false)) out.push(declared[i]);
    }
    return out;
  }

  // Leaf names for one prefix, tier by tier, in fetch order. Returns null
  // when this ZIM has no character split for the prefix (caller keeps the
  // old whole-prefix behaviour), or [] when the typed characters exist in
  // no path at all — which means no records, not "fetch everything".
  // The declared paths of a character-split prefix: char_split, or
  // char_ranges when its plan groups siblings (an older viewer ignores that
  // key and reads the prefix whole -- slow, never wrong).
  function splitPaths(manifest, prefix) {
    if (!manifest) return null;
    return (manifest.char_split && manifest.char_split[prefix])
      || (manifest.char_ranges && manifest.char_ranges[prefix]) || null;
  }

  function leavesFor(manifest, prefix, word, query, resolve) {
    var cs = splitPaths(manifest, prefix);
    if (!cs || !cs.length) return null;
    var typed = pathTokens(prefix, word);
    if (!typed.length) return null;            // 1-2 chars: whole prefix
    var paths = pathsFor(cs, typed);
    if (!paths.length) return [];
    // Addresses are ~86% of a hot prefix and are only what the user wants
    // once they type a house number; the map viewer already discards them
    // for non-digit queries, after downloading them.
    var tiers = TIERS.slice();
    if (/\d/.test(query || '') && String(query || '').replace(/\W/g, '').length >= 4) {
      tiers.push('a');
    }
    var out = [];
    var seen = {};
    for (var t = 0; t < tiers.length; t++) {
      for (var i = 0; i < paths.length; i++) {
        var name = prefix + SEP + paths[i] + SEP + tiers[t];
        // Through expandPrefix, never a direct fetch: a later repackage
        // hash-splits an oversized leaf into name-0…name-f and copies
        // char_split through verbatim.
        var leaves = resolve(name);
        for (var j = 0; j < leaves.length; j++) {
          if (!seen[leaves[j]]) { seen[leaves[j]] = 1; out.push(leaves[j]); }
        }
      }
    }
    return out;
  }

  return {
    fold: fold,
    wordRule: wordRule,
    words: words,
    tokenFor: tokenFor,
    pathTokens: pathTokens,
    pathsFor: pathsFor,
    splitPaths: splitPaths,
    tokenMatches: tokenMatches,
    leavesFor: leavesFor,
    TERMINAL: TERMINAL,
    _test: { isPrefixOf: isPrefixOf }
  };
})();
// END search-shards

  // Stream-fetch + per-chunk filter for large prefix expansions.
  //
  // Hot prefixes like "sa" (the leading letters for "San Francisco",
  // "Sacramento", thousands of others) are recursive-split into 256
  // hash-bucketed sub-chunks (`sa-0-0` … `sa-f-f`) each ~1.5 MB on
  // disk. Naively `Promise.all(prefixes.map(fetchChunk))` would
  // download AND keep parsed all 256 (~1.5 GB of JS heap) — iOS
  // Safari OOMs and the page reloads. cf. user report on "san "
  // crashing the iPhone.
  //
  // This helper:
  //   • caps concurrent in-flight fetches at MAX_CONCURRENT (peak
  //     ~9 MB of parsed JSON live at any moment)
  //   • filters records on parse — only those whose normalized name
  //     contains the normalized query are retained, so the original
  //     chunk array goes straight to GC after extraction
  //   • caps the accumulated matches (very generous — we just want
  //     to bound runaway worst case)
  //
  // Build-side fix is queued: prefix-based recursive split (use the
  // next character of the most common word, not FNV hash) would let
  // "san" target a single sub-chunk instead of all 256.
  // `accept` (optional) replaces the name test: the sign reader's fuzzy one.
  // `isStale` (optional): true once nobody waits for the answer. The chunks
  // not asked for yet are then left alone ("sa" typed on to "sant" went on
  // reading "sa"'s, up to 256 of them, beside the new search's).
  // The matches carry `failed`, the number of chunks that did not arrive.
  function streamFilterChunks(prefixes, query, accept, addrs, isStale) {
    if (!prefixes || !prefixes.length) {
      var none = [];
      none.failed = 0;          // callers add it up
      return Promise.resolve(none);
    }
    var qNorm = normalizeText(query || '');
    // Skip address records unless the query contains a digit. Each
    // sa-X-Y chunk is ~94 % addresses (11.7k of 12.5k), so without
    // this filter the 20k MAX_RESULTS cap fills with addresses long
    // before we reach the chunk that holds the actual city of San
    // Diego (sa-d-b). For typeahead queries like "san" the user
    // wants cities/POIs/streets, not "1023 10th Avenue, San Diego" —
    // and once they type a street number ("1023 san jose ave") we
    // re-include addresses.
    var includeAddrs = addrs || /\d/.test(qNorm);
    var matches = [];
    matches.failed = 0;
    var MAX_CONCURRENT = 6;
    var MAX_RESULTS = 20000;  // soft cap; scorer slices top ~20 anyway
    var i = 0;
    return new Promise(function(resolve) {
      var inFlight = 0;
      var done = false;
      function pump() {
        if (done) return;
        if (isStale && isStale()) {
          done = true; return resolve(matches);
        }
        if (matches.length >= MAX_RESULTS && inFlight === 0) {
          done = true; return resolve(matches);
        }
        if (i >= prefixes.length && inFlight === 0) {
          done = true; return resolve(matches);
        }
        while (inFlight < MAX_CONCURRENT
               && i < prefixes.length
               && matches.length < MAX_RESULTS) {
          (function(prefix) {
            inFlight++;
            fetchChunk(prefix).then(function(chunk) {
              if (!chunk) matches.failed++;
              if (chunk && chunk.length && !(isStale && isStale())) {
                for (var j = 0; j < chunk.length; j++) {
                  var rec = chunk[j];
                  var name = rec && rec.n;
                  if (!name) continue;
                  if (!includeAddrs && rec.t === 'addr') continue;
                  if (accept ? !accept(rec) : (qNorm && !_szFormsContain(rec, qNorm, normalizeText))) continue;
                  matches.push(rec);
                  if (matches.length >= MAX_RESULTS) break;
                }
              }
              // chunk goes out of scope here — eligible for GC.
            }).catch(function() {
              // Swallow individual chunk failures; partial results
              // are better than no results.
              matches.failed++;
            }).then(function() {
              inFlight--;
              pump();
            });
          })(prefixes[i++]);
        }
      }
      pump();
    });
  }

  // Determine which chunk prefixes are needed for a query. With multi-word
  // indexing on the server side, entries live in chunks keyed by each of
  // their words' 2-char prefixes — so we fetch one chunk per query word to
  // hit substring matches like "cathedral" → "Washington National Cathedral".
  function getPrefixes(query, opts) {
    var q = normalizeText(query);
    // The words the writer keyed, split by the ZIM's word rule: >= 2 chars,
    // as the writer (`prefixes_for` skips shorter words) and places.html.
    // Keeping 1-char words made "a coffee" expand the whole "a_" prefix for
    // nothing.
    var words = SEARCH_SHARDS.words(q, manifest);

    function keyFor(word) {
      // Latin-leading words keep the 2-char ASCII-alnum prefix. Non-ASCII
      // first chars (CJK, Cyrillic, Arabic, Thai, …) bucket into
      // 'u' + lowercase hex of their codepoint. Must match the writer
      // ``prefix_key`` in cloud/search_shards.py and the Swift
      // ``Geocoder.normalizePrefix``.
      if (!word) return '__';
      var c0 = word[0];
      var c0code = c0.charCodeAt(0);
      // Non-ASCII → codepoint hex bucket. codePointAt handles surrogate
      // pairs correctly; no zero-padding so keys stay variable-length.
      if (c0code >= 128) {
        return 'u' + word.codePointAt(0).toString(16);
      }
      // ASCII path. First char: alnum or '_' kept, else '_'.
      function asciiNorm(ch) {
        var code = ch.charCodeAt(0);
        if (ch === '_') return '_';
        if (code >= 48 && code <= 57) return ch;    // 0-9
        if (code >= 97 && code <= 122) return ch;   // a-z
        return '_';
      }
      var k0 = asciiNorm(c0);
      var k1 = '_';
      if (word.length >= 2) {
        var c1 = word[1];
        // 2nd char non-ASCII → collapse to '_' so the bucket is keyed
        // by c0 alone; avoids splitting a single-leading-char search
        // across two chunks.
        k1 = (c1.charCodeAt(0) >= 128) ? '_' : asciiNorm(c1);
      }
      return k0 + k1;
    }

    // Hot-chunk sub-split: when a prefix in the old scheme exceeded the
    // size threshold during repackage, it was fanned out into N hashed
    // sub-chunks (e.g. ``av`` → ``av-0``…``av-f``). The manifest records
    // these in ``sub_chunks``. We can't predict which sub-bucket a
    // record lives in from the query alone, so we fetch ALL of them and
    // let the scorer filter. Manifest schema: sub_chunks = {prefix: [sub…]}.
    // If ``sub_chunks`` is absent, we're on a pre-split ZIM — look up
    // the plain prefix as before.
    var subChunks = (manifest && manifest.sub_chunks) || {};

    // Which names have hash children (`ca~r~c-0`…, or only grandchildren
    // `ca~r~c-0-3`… where every child was split again), computed once per
    // manifest instead of re-scanning every chunk key per candidate leaf.
    function _hashParents() {
      if (manifest.__hashParents) return manifest.__hashParents;
      var parents = {};
      for (var k in manifest.chunks) {
        for (var cut = k.lastIndexOf('-'); cut > 0; cut = k.lastIndexOf('-', cut - 1)) {
          parents[k.slice(0, cut)] = 1;
        }
      }
      for (var sk in subChunks) parents[sk] = 1;
      manifest.__hashParents = parents;
      return parents;
    }
    function expandPrefix(k, seen, out) {
      if (seen[k]) return;
      seen[k] = true;
      // Direct chunk hit — done.
      if (manifest.chunks[k] !== undefined) { out.push(k); return; }
      // Recursive fan-out. Canada has prefixes that were split TWICE
      // (e.g. "to" → "to-0".."to-f" → "to-0-0", "to-1-1", …) and
      // ``sub_chunks['to']`` was emitted as an empty list by an
      // earlier writer — the real first-level relationship was
      // dropped, but the second-level (``sub_chunks['to-0']``) is
      // present. So when we don't find ``k`` directly:
      //   1. Try its declared sub-chunks (one level).
      //   2. Otherwise scan ``sub_chunks`` for any entry whose key
      //      starts with ``k + '-'`` (covers the case where the
      //      parent's list was empty but children exist).
      //   3. Otherwise scan ``chunks`` for any leaf starting with
      //      ``k + '-'`` (final fallback for non-recursive splits).
      var direct = subChunks[k];
      if (direct && direct.length) {
        for (var j = 0; j < direct.length; j++) expandPrefix(direct[j], seen, out);
        return;
      }
      // Both separators: '-' for hash buckets, '~' for the character +
      // tier leaves (docs/search-prefix-locality.md). A prefix whose
      // sub_chunks list shipped empty — 143 of them on united-states —
      // is reachable ONLY through these scans, so a scan that knew just
      // '-' would return zero leaves on a character-split ZIM.
      var seps = ['-', '~'];
      var found = false;
      for (var s = 0; s < seps.length; s++) {
        var prefix = k + seps[s];
        for (var sk in subChunks) {
          if (sk.indexOf(prefix) === 0) { found = true; expandPrefix(sk, seen, out); }
        }
      }
      if (found) return;
      for (var s2 = 0; s2 < seps.length; s2++) {
        var cprefix = k + seps[s2];
        for (var ck in manifest.chunks) {
          if (ck.indexOf(cprefix) === 0 && !seen[ck]) {
            seen[ck] = true; out.push(ck);
          }
        }
      }
    }

    var seen = {};
    var prefixes = [];
    var targeted = false;

    // Resolve one leaf name through the same expansion (hash children,
    // empty sub_chunks lists, …) rather than fetching it blind.
    //
    // Fast path first: expandPrefix's miss branch scans sub_chunks and
    // chunks four times over, and a CJK prefix asks about ~950 candidate
    // leaves per keystroke — 1.06 s on korea-mongolia's 10,855 chunks, and
    // united-states has ten times as many.
    function resolveLeaf(name) {
      if (manifest.chunks[name] !== undefined) return [name];
      if (!_hashParents()[name]) return [];
      var s2 = {}, o2 = [];
      expandPrefix(name, s2, o2);
      return o2;
    }

    // On a character-split ZIM, read the leaf holding what was typed
    // instead of every leaf under the prefix (docs/search-prefix-locality.md).
    function addFor(word) {
      var key = keyFor(word);
      var leaves = (opts && opts.noTargeting) ? null
        : SEARCH_SHARDS.leavesFor(manifest, key, word, q, resolveLeaf);
      if (leaves === null) { expandPrefix(key, seen, prefixes); return; }
      targeted = true;   // [] means "no records for those characters"
      for (var j = 0; j < leaves.length; j++) {
        if (!seen[leaves[j]]) { seen[leaves[j]] = true; prefixes.push(leaves[j]); }
      }
    }

    if (!(opts && opts.wholeNameOnly)) {
      for (var i = 0; i < words.length; i++) addFor(words[i]);
    }
    // The whole name is indexed under its own first two characters, with
    // spaces folded — "45 Broadway" is findable by typing "45 b".
    addFor(q.replace(/\s/g, '_'));
    prefixes.targeted = targeted;
    // Single-char: fetch every chunk starting with that char (skip
    // hashed sub-chunks, whose name is {prefix}-{hex} — the parent
    // prefix has already been expanded above if it was 1-char).
    if (q.length < 2) {
      var c = q[0] || '';
      for (var kk in manifest.chunks) {
        if (kk[0] === c && !seen[kk]) { seen[kk] = true; prefixes.push(kk); }
      }
    }
    return prefixes;
  }

  // `textScoreOf` (optional) replaces _szTextScore: the sign reader's.
  function scoreResults(entries, query, textScoreOf) {
    var q = normalizeText(query);
    var words = q.split(/\s+/).filter(function(w) { return w; });
    var matches = [];
    var seenKeys = {};  // dedup across chunks (entry may be in multiple)

    // Get current map center and bounds for proximity scoring
    var center = map.getCenter();
    var clat = center.lat;
    var clng = center.lng;
    var bounds = map.getBounds();

    var adminKeys = _szAdminKeys(entries);   // an area beats a place at its point
    for (var i = 0; i < entries.length; i++) {
      var item = entries[i];
      // Dedup: same entry may appear in multiple word-keyed chunks.
      var dedupKey = item.n + '|' + item.a + '|' + item.o;
      if (seenKeys[dedupKey]) continue;
      if (item.t !== 'admin' && adminKeys[dedupKey]) continue;
      seenKeys[dedupKey] = true;

      var textScore = textScoreOf ? textScoreOf(item) : _szTextScore(item, q, words, normalizeText);
      if (textScore < 0) continue;

      // Proximity is the PRIMARY signal — multiply text score by proximity factor
      // This means a mediocre text match nearby always beats a perfect match far away
      var proximityLabel = '';
      var score = textScore; // fallback if no coordinates
      if (item.a !== undefined && item.o !== undefined) {
        var dlat = item.a - clat;
        // Scale longitude by cos(lat) so the degree-space distance is
        // isotropic; raw Δlng overstated E–W distances 2x at 60°N.
        // The short way round, for maps across the antimeridian.
        var dlng0 = item.o - clng;
        dlng0 -= 360 * Math.round(dlng0 / 360);
        var dlng = dlng0 * Math.cos(clat * Math.PI / 180);
        var dist = Math.sqrt(dlat * dlat + dlng * dlng);
        var viewSpan = Math.max(
          bounds.getNorth() - bounds.getSouth(),
          bounds.getEast() - bounds.getWest()
        );
        var ratio = dist / (viewSpan || 1);

        // Proximity multiplier: on-screen = 10x, few viewports = 5x, far = 1x
        var proxMultiplier = 1 + 9 * Math.exp(-ratio * 0.5);
        score = textScore * proxMultiplier;

        // Human-readable distance, in the scale bar's units.
        proximityLabel = _szProximityLabel(dist * 69, map._streetzimUnit);
      }

      matches.push({ item: item, score: score, dist: proximityLabel });
    }

    matches.sort(function(a, b) { return b.score - a.score; });
    return matches.slice(0, 15);
  }

  // Stash the rendered match set so selectResult can look up the full
  // record (including Overture enrichment fields) by index — cleaner
  // than mirroring every optional field as a data-attribute.
  var lastSearchMatches = [];

  // Read out for a screen reader: an empty list says nothing by itself.
  var liveEl = document.createElement('div');
  liveEl.setAttribute('role', 'status');
  liveEl.style.cssText = 'position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); white-space:nowrap;';
  if (resultsEl.parentNode) resultsEl.parentNode.insertBefore(liveEl, resultsEl);

  // The list as a listbox of rows; the recent places' heading and its button
  // may not be in one, so theirs is an element of its own (showRecents).
  function listIn(el) {
    var own = el === resultsEl;
    if (own) {
      resultsEl.setAttribute('role', 'listbox');
    } else {
      resultsEl.removeAttribute('role');
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', szT('places.recent_searches', 'Recent searches'));
    }
    input.setAttribute('aria-controls', el.id);
  }

  // `failed`: part of the index did not arrive, so an empty list is not the
  // map's answer.
  var listFailed = false;
  function renderResults(matches, failed) {
    activeIdx = -1;
    listFailed = !!(failed && !matches.length);
    listIn(resultsEl);
    input.removeAttribute('aria-activedescendant');
    lastSearchMatches = matches;
    resultsEl.removeAttribute('data-sz-recent');
    if (matches.length === 0) {
      resultsEl.innerHTML = '<div class="search-no-results" role="option" aria-disabled="true"></div>';
      resultsEl.firstChild.textContent = failed ? szT('search.unavailable', 'Search unavailable')
        : szT('search.no_results', 'No results found');
      liveEl.textContent = resultsEl.firstChild.textContent;
      resultsEl.style.display = 'block';
      return;
    }
    liveEl.textContent = '';
    var html = '';
    for (var j = 0; j < matches.length; j++) {
      var m = matches[j].item;
      // Display label: Overture's clean category (`cat`) when present,
      // otherwise fall back to the OMT subtype.
      var rawLabel = m.cat || m.s || m.t;
      var label = rawLabel ? szPlaceType(rawLabel) : '';
      var loc = m.l ? ' &middot; ' + escapeHtml(m.l) : '';
      var distLabel = matches[j].dist ? ' &middot; ' + escapeHtml(matches[j].dist) : '';
      // In the map's second language when the record has a name in it (`ln`).
      var shown = _szShownNames(m, SZ_LANG2);
      html += '<div class="search-result" role="option" aria-selected="false" id="search-result-' + j + '" data-idx="' + j +
        '" data-lat="' + m.a + '" data-lon="' + m.o + '" data-type="' + m.t +
        '" data-name="' + escapeHtml(m.n) + '">' +
        // Names shown cut at a ";" (130, szFirstName); data-name keeps
        // the record's value for the lookups.
        '<span class="search-result-name">' + escapeHtml(szFirstName(shown[0])) +
        (shown[1] ? ' <span class="search-result-native">' + escapeHtml(szFirstName(shown[1])) + '</span>' : '') +
        '</span>' +
        '<span class="search-result-type">' + escapeHtml(label) + loc + distLabel + '</span>' +
        // A photo's result says what it is (305-ocr-search.js, _szSignKinds).
        (matches[j].signBadge ? '<span class="search-result-sign" data-kind="' + escapeHtml(matches[j].signBadge.kind) +
          '">' + escapeHtml(matches[j].signBadge.text) + '</span>' : '') + '</div>';
    }
    resultsEl.innerHTML = html;
    resultsEl.style.display = 'block';
  }

  var searchSeq = 0;  // Sequence counter to discard stale results
  var debounceTimer;

  function dismissSearchResults() {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    searchSeq++;
    wanted = '';
    activeIdx = -1;
    input.removeAttribute('aria-activedescendant');
    resultsEl.style.display = 'none';
  }

  // The recent places, under the box while it is empty: the rows are
  // result rows (a tap is selectResult's, which also moves the place back
  // to the top), under a heading with "Clear". Marked data-sz-recent: they
  // are not the results of a search.
  function showRecents() {
    if (input.value.trim()) return;
    // not over a list that is open: a photo's results show with the box empty
    if (resultsEl.style.display === 'block') return;
    var recs = _szRecentRead(_szStorage(), _szRecentStoreKey);
    if (!recs.length) return;
    searchSeq++;
    renderResults(recs.map(function(r) { return { item: r, score: 0 }; }));
    var list = document.createElement('div');
    list.id = 'search-recent-list';
    while (resultsEl.firstChild) list.appendChild(resultsEl.firstChild);
    resultsEl.appendChild(list);
    listIn(list);
    var head = document.createElement('div');
    head.className = 'search-recent-head';
    var label = document.createElement('span');
    label.textContent = szT('places.recent_searches', 'Recent searches');
    var clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'search-recent-clear';
    clear.textContent = szT('common.clear', 'Clear');
    head.appendChild(label);
    head.appendChild(clear);
    resultsEl.insertBefore(head, resultsEl.firstChild);
    resultsEl.setAttribute('data-sz-recent', '1');
  }
  function dropRecents() {
    if (!resultsEl.hasAttribute('data-sz-recent')) return;
    resultsEl.removeAttribute('data-sz-recent');
    lastSearchMatches = [];
    while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);
  }

  function doSearch(query) {
    wanted = manifest ? '' : query;
    if (!manifest || query.length < 2) {
      resultsEl.style.display = 'none';
      return;
    }
    // "Addison & Emerson": where the two streets meet (_szCorners), the
    // nearest to the view first, beside what the words find
    var cq = _szCornerQuery(query);
    var seq = ++searchSeq;
    doSearchWords(query, seq, cq ? cornerRows(cq, seq) : null);
  }
  // The corner rows of a typed corner (_szCornerQuery's parts), up to 5, or
  // none: streets whose names start with each part, by the leaves those
  // words target.
  function cornerRows(cq, seq) {
    var streetsOf = function(part) {
      var p = normalizeText(part);
      // _szStreetStarts is the whole test, in place of the name containing
      // what was typed: "Main Blvd" is not in "Main Boulevard".
      return streamFilterChunks(getPrefixes(part), part, function(r) {
        return r.t === 'street' && [r.n, r.nn].some(function(n) { return n && _szStreetStarts(normalizeText(n), p); });
      }, false, function() { return seq !== searchSeq; });
    };
    return Promise.all([streetsOf(cq[0]), streetsOf(cq[1])]).then(function(ab) {
      if (seq !== searchSeq) return [];
      var c = map.getCenter(), k = Math.cos(c.lat * Math.PI / 180);
      var deg = function(x) { var dx = (x.lon - c.lng) * k, dy = x.lat - c.lat; return Math.sqrt(dx * dx + dy * dy); };
      return _szCorners(ab[0], ab[1]).sort(function(x, y) { return deg(x) - deg(y); }).slice(0, 5).map(function(x) {
        return { item: { n: (x.a.nn || x.a.n) + ' & ' + (x.b.nn || x.b.n), t: 'street', a: x.lat, o: x.lon, corner: [x.a, x.b] },
                 score: 0, dist: _szProximityLabel(deg(x) * 69, map._streetzimUnit) };
      });
    }, function() { return []; });
  }

  // `corners` (a promise of rows, or null): put before the words' results,
  // or after them when one of those is named exactly what was typed
  // ("Barnes & Noble" is a shop before it is two streets)
  function doSearchWords(query, seq, corners) {
    var stale = function() { return seq !== searchSeq; };
    var render = function(rows, failed) {
      if (!corners) { renderResults(rows, failed); return; }
      corners.then(function(cs) {
        if (seq !== searchSeq) return;
        var q = normalizeText(query);
        var named = rows.some(function(m) { return normalizeText(m.item.n || '') === q || normalizeText(m.item.nn || '') === q; });
        renderResults((named ? rows.concat(cs) : cs.concat(rows)).slice(0, 15), failed);
      });
    };
    var prefixes = getPrefixes(query);
    if (prefixes.length === 0) {
      renderResults([]);
      return;
    }

    // Show a "Searching…" row immediately. On Japan a prefix like `sh`
    // can land on a 15 MB JSON chunk which takes 20-40s to fetch+parse
    // over Kiwix's SW on iOS; without feedback the input feels hung.
    // Skip the placeholder if any needed chunk is already cached —
    // the response will be synchronous-enough that a flicker is worse
    // than no indicator.
    var anyMissing = false;
    for (var pi = 0; pi < prefixes.length; pi++) {
      if (!chunkCache[prefixes[pi]]) { anyMissing = true; break; }
    }
    if (anyMissing) {
      while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);
      listFailed = false;
      listIn(resultsEl);
      var loadingRow = document.createElement('div');
      loadingRow.className = 'search-result';
      loadingRow.setAttribute('role', 'option');
      loadingRow.setAttribute('aria-disabled', 'true');
      loadingRow.setAttribute('data-sz-pending', '1');  // not a result (gates)
      loadingRow.style.pointerEvents = 'none';
      loadingRow.style.opacity = '0.7';
      loadingRow.textContent = szT('search.searching', 'Searching…');
      resultsEl.appendChild(loadingRow);
      resultsEl.style.display = 'block';
    }

    // Stream-fetch with per-chunk filter — bounds peak heap on hot
    // prefixes (e.g. "sa" → 256 sub-chunks). See streamFilterChunks.
    streamFilterChunks(prefixes, query, null, false, stale).then(function(matches) {
      if (seq !== searchSeq) return;  // Stale query, discard
      var scored = scoreResults(matches, query);
      // Targeting reads the leaf for what was typed, so it misses matches
      // inside a word ("Caiçara" for "car" — measured ~2% of hits, nearly
      // all street names). When that would leave the user with almost
      // nothing, pay for the old whole-prefix scan instead.
      if (scored.length < 5 && prefixes.targeted) {
        streamFilterChunks(getPrefixes(query, { noTargeting: true }), query, null, false, stale)
          .then(function(more) {
            if (seq !== searchSeq) return;
            render(scoreResults(more, query), matches.failed + more.failed);
          })
          .catch(function() {
            // Show what targeting did find rather than leaving "Searching…".
            if (seq === searchSeq) render(scored, true);
          });
        return;
      }
      render(scored, matches.failed);
    }, function() {
      if (seq === searchSeq) render([], true);
    });
  }

  function escapeHtml(s) {
    // Quotes too — the result is also placed inside data-* attributes,
    // where an unescaped `"` in a place name broke out of the attribute.
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function selectResult(el) {
    _cancelChipLoad();
    var idx = parseInt(el.getAttribute('data-idx'), 10);
    var match = (isFinite(idx) && lastSearchMatches[idx]) || null;
    var item = match && match.item ? match.item : null;
    if (item) _szRecentAdd(_szStorage(), _szRecentStoreKey, item);
    if (item && item.corner) { map._szGoCorner(item.corner[0], item.corner[1]); return; }
    var lat = parseFloat(el.getAttribute('data-lat'));
    var lon = parseFloat(el.getAttribute('data-lon'));
    var type = el.getAttribute('data-type');
    // What the row showed first (its name in the map's second language).
    var name = (item && _szShownNames(item, SZ_LANG2)[0]) || el.getAttribute('data-name') || '';
    var zoom = {place: 14, airport: 14, peak: 15, park: 15, water: 14, poi: 17, street: 16}[type] || 15;
    var adminCam = (item && item.t === 'admin') ? _szAdminCamera(item) : null;
    if (adminCam && adminCam.zoom) zoom = adminCam.zoom;
    // Pull Overture enrichment fields when the result has them
    // (websites, phones, socials, brand, normalized category).
    var enrich = null;
    if (item) {
      enrich = {
        cat:   item.cat,
        subtype: item.s,
        // `ws` (website) not `w` — `w` is reserved for the Wikipedia
        // tag that OSM POIs carry in the same record; see commit
        // fa6208b's collision notes.
        ws:    item.ws,
        p:     item.p,
        soc:   item.soc,
        brand: item.brand,
        wd:    item.wd,
      };
    }
    // Close the list first: it sits inside #search-container, so measured
    // open, that box's bottom is the list's (~400 px down), not the chips'.
    dismissSearchResults();
    input.blur();
    // Start the camera move BEFORE dropping the pin: placeSearchPin
    // opens the popup immediately when no move is in flight, and
    // defers to moveend when one is — we want the latter here.
    // Bias the camera DOWN so the pin's popup clears the top chrome. The
    // popup opens above the pin, and with the pin centred it lands under the
    // search box + chip rail: a "basel" search put the chips and the
    // "Directions to here" CTA behind the search field on a 390px phone.
    // Positive offset moves the map content down, i.e. the pin sits below
    // centre. Zoom-independent pixels, same reasoning as the wiki detail
    // sheet at ~6222: a percentage-of-latitude-span shift flies kilometres
    // off target when zoomed out.
    var _topChrome = (function() {
      var sc = document.getElementById('search-container');
      var r = sc ? sc.getBoundingClientRect() : null;
      // chips sit inside #search-container; its bottom is the real edge
      return r && r.bottom ? Math.round(r.bottom) : 110;
    })();
    var _h = map.getCanvas().clientHeight || 600;
    // Just enough to clear the chrome and the popup's own height (~120px),
    // not more: 0.28*h put the pin 74% down an 844px viewport, which reads
    // as "the map jumped past my result". 0.18*h capped at chrome+60 lands
    // it around 60% with the popup clear of the search box.
    var _dy = Math.min(Math.round(_h * 0.18), _topChrome + 60);
    if (adminCam && adminCam.bounds) {
      // An area: show all of it, clear of the search box.
      _szFitAdminBox(map, adminCam.bounds, _topChrome, SZ_ADMIN_ZOOM[item.al] || 12);
    } else {
      _szFlyToClear(map, { center: [lon, lat], zoom: zoom, duration: 1500, offset: [0, _dy] });
    }
    placeSearchPin(map, lat, lon, name, enrich);
  }

  // Input handler with debounce
  input.addEventListener('input', function() {
    dismissSearchResults();
    dropRecents();
    var v = input.value.trim();
    clearBtn.style.display = v ? 'block' : 'none';
    if (!v) { showRecents(); return; }
    debounceTimer = setTimeout(function() { debounceTimer = null; doSearch(v); }, 200);
  });
  // An empty box in use shows the recent places (a tap as well as focus:
  // the box keeps focus after the list is put away).
  input.addEventListener('focus', showRecents);
  input.addEventListener('click', showRecents);

  // Keyboard navigation
  input.addEventListener('keydown', function(e) {
    var items = resultsEl.style.display === 'none' ? [] : resultsEl.querySelectorAll('.search-result[data-idx]');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = Math.min(activeIdx + 1, items.length - 1);
      updateActive(items);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = Math.max(activeIdx - 1, 0);
      updateActive(items);
    } else if (e.key === 'Enter' && activeIdx >= 0 && items[activeIdx]) {
      e.preventDefault();
      selectResult(items[activeIdx]);
    } else if (e.key === 'Enter' && !e.isComposing) {
      // No row chosen: search now rather than after the typing pause, again
      // where the index did not arrive or the list was put away, and put a
      // phone's keyboard away, off the results. Where there is no such
      // keyboard the box keeps focus, for the arrows.
      var v = input.value.trim();
      if (v && (debounceTimer || listFailed || resultsEl.style.display !== 'block')) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
        doSearch(v);
      }
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) input.blur();
    } else if (e.key === 'Escape') {
      dismissSearchResults();
      input.blur();
    }
  });

  function updateActive(items) {
    for (var i = 0; i < items.length; i++) {
      items[i].classList.toggle('active', i === activeIdx);
      items[i].setAttribute('aria-selected', i === activeIdx ? 'true' : 'false');
    }
    if (items[activeIdx]) {
      input.setAttribute('aria-activedescendant', items[activeIdx].id);
      items[activeIdx].scrollIntoView({ block: 'nearest' });
    }
  }

  // Prevent input blur when tapping/clicking results so the keyboard
  // doesn't dismiss before the selection registers.
  resultsEl.addEventListener('mousedown', function(e) { e.preventDefault(); });

  // Touch handling: previously this preventDefault'd touchstart to
  // suppress synthetic mouse events, which had the side effect of
  // BLOCKING SCROLL inside the dropdown — every touch was treated as
  // a selection, so trying to scroll the result list immediately
  // picked an item. Replaced with a touchmove-distance check: if the
  // finger moved more than the slop threshold between touchstart and
  // touchend, treat it as a scroll and don't select. Listeners are
  // passive so iOS can run the scroll on the compositor.
  var __touchStartY = null;
  var __touchScrolled = false;
  resultsEl.addEventListener('touchstart', function(e) {
    if (e.touches.length === 1) {
      __touchStartY = e.touches[0].clientY;
      __touchScrolled = false;
    }
  }, { passive: true });
  resultsEl.addEventListener('touchmove', function(e) {
    if (__touchStartY != null && e.touches.length === 1) {
      var dy = Math.abs(e.touches[0].clientY - __touchStartY);
      if (dy > 8) __touchScrolled = true; // 8 px slop
    }
  }, { passive: true });

  resultsEl.addEventListener('click', function(e) {
    // only a real tap: a scroll leaves no click to clear the flag, and a row
    // clicked by the page (the photo's answer, a Map marker) is meant
    if (__touchScrolled && e.isTrusted) {
      __touchScrolled = false;
      return;
    }
    if (e.target.closest('.search-recent-clear')) {
      _szRecentClear(_szStorage(), _szRecentStoreKey);
      dismissSearchResults();
      dropRecents();
      return;
    }
    var el = e.target.closest('.search-result');
    if (el && el.hasAttribute('data-idx')) selectResult(el);
  });

  clearBtn.addEventListener('click', function() {
    input.value = '';
    clearBtn.style.display = 'none';
    dismissSearchResults();
    if (searchMarker) { searchMarker.remove(); searchMarker = null; }
  });

  map.on('click', dismissSearchResults);

  // Expose map globally for DevTools diagnostics. Safe to leave in shipping
  // builds — it's just a property on window.
  try { window.__streetzim_map = map; } catch (e) {}

  // The search record for a place labelled on the map: the record with the
  // same name nearest (lat, lon), within 300 m. Tapped labels use it for
  // the details a search result shows (category, website, phone). Resolves
  // to null when the index has no such record.
  window.__streetzimLookupPlace = function(name, lat, lon) {
    if (!manifest || !name || name.length < 2) return Promise.resolve(null);
    // Only the leaves for the whole name (the writer always indexes it),
    // and no lookup when that is not a targeted read: a name like "De
    // Observant" read 176 leaves (97 MB of JSON) through its words.
    var prefixes = getPrefixes(name, { wholeNameOnly: true });
    if (!prefixes.length || (!prefixes.targeted && prefixes.length > 8)) {
      return Promise.resolve(null);
    }
    var want = normalizeText(name);
    return streamFilterChunks(prefixes, name).then(function(recs) {
      var best = null, bestD = 300;
      for (var i = 0; i < recs.length; i++) {
        var r = recs[i];
        if (!r || typeof r.a !== 'number' || typeof r.o !== 'number') continue;
        if (normalizeText(r.n || '') !== want
            && normalizeText(r.nn || '') !== want
            && normalizeText(r.nl || '') !== want) continue;
        var d = _haversineMetersStrip(lat, lon, r.a, r.o);
        if (d < bestD) { bestD = d; best = r; }
      }
      return best;
    }, function() { return null; });
  };

  // Stash the current viewport in sessionStorage so the Find page can
  // offer a "Limit to map area" filter when the user just zoomed in
  // somewhere. Debounced so a fast pan doesn't pound the storage. The
  // shape matches what places.html's bbox filter reads.
  var __vpDebounce = null;
  function __stashViewport() {
    try {
      var b = map.getBounds();
      var v = {
        n: b.getNorth(), s: b.getSouth(),
        e: b.getEast(),  w: b.getWest(),
        z: map.getZoom(),
        ts: Date.now(),
      };
      sessionStorage.setItem('streetzim_last_viewport', JSON.stringify(v));
    } catch (e) {}
  }
  map.on('moveend', function() {
    clearTimeout(__vpDebounce);
    __vpDebounce = setTimeout(__stashViewport, 200);
  });
  // Also stash once at load — covers the case where the user opens
  // the find page without ever moving the map.
  map.once('idle', __stashViewport);

  // The sign reader's search (305-ocr-search.js): the places one of whose
  // names is (nearly) on one of a photo's text lines. Reads the leaves for
  // each line word's first two letters -- a later OCR slip must not pick
  // another leaf -- and keeps the records _szSignScore finds similar
  // enough, ranked by similarity, type and proximity like a typed search.
  // Shows them in the results list; resolves to the matches, each with
  // `signLine`, the line of the photo it matched, and `signSim`, how
  // exactly. A line with no letters matches no record by itself (a bus
  // stop "107" is not the plate's building 107): its digits only fetch the
  // leaves. An address is kept only when `opts.admit(rec, words)` says it
  // is the sign's (305-ocr-search.js, _szSignMayBeAddress), never by a fuzzy
  // match. `opts.prune(records, words)` may take records out before the
  // list is cut to its first 15 (addresses that are not the sign's).
  // `opts.label(matches, records, words)`, run before they are shown and
  // only for the latest search, gives each its `signBadge` ({kind, text}),
  // the row's label; `records` is every record found. A label that answers
  // false (the photo was let go) leaves the list as it is.
  // A corner (two street records, `ra` and `rb`): the map goes there and its
  // pin says both names; once the tiles are in, the pin moves to where the
  // two roads' shapes cross (_szCrossing), from the pieces' midpoint.
  function roadLines(rec) {
    var names = [rec.n, rec.nn].filter(Boolean), out = [], feats = [];
    try { feats = map.querySourceFeatures('openmaptiles', { sourceLayer: 'transportation_name' }); } catch (e) {}
    feats.forEach(function(f) {
      var p = f.properties || {}, g = f.geometry;
      if (!g || [p.name, p['name:latin'], p.name_en, p['name:en']].every(function(n) { return names.indexOf(n) < 0; })) return;
      if (g.type === 'LineString') out.push(g.coordinates);
      else if (g.type === 'MultiLineString') Array.prototype.push.apply(out, g.coordinates);
    });
    return out;
  }
  map._szGoCorner = function(ra, rb) {
    var name = (ra.nn || ra.n) + ' & ' + (rb.nn || rb.n);
    var est = [(+ra.o + +rb.o) / 2, (+ra.a + +rb.a) / 2];
    dismissSearchResults();
    input.value = name;
    input.blur();
    _szFlyToClear(map, { center: est, zoom: 17, duration: 1500 });
    placeSearchPin(map, est[1], est[0], name, null);
    var mk = searchMarker;
    map.once('idle', function() {
      if (searchMarker !== mk || !mk) return;
      var x = _szCrossing(roadLines(ra), roadLines(rb), est);
      if (x) mk.setLngLat(x);   // the view stays: the reader may have moved it
    });
  };

  map._searchSign = function(texts, opts) {
    opts = opts || {};
    if (!manifest) return Promise.resolve([]);
    var lines = _szSignLines(texts || [], normalizeText, 12);
    if (!lines.length) { renderResults([]); return Promise.resolve([]); }
    var keys = [], seenKey = {};
    for (var i = 0; i < lines.length; i++) {
      var ws = SEARCH_SHARDS.words(normalizeText(lines[i].raw), manifest);
      ws.push(lines[i].text);
      for (var j = 0; j < ws.length; j++) {
        var k = Array.from(ws[j]).slice(0, 2).join('');
        if (Array.from(k).length < 2 || seenKey[k]) continue;
        seenKey[k] = 1;
        keys.push(k);
      }
    }
    var prefixes = [], seenLeaf = {};
    keys.slice(0, 16).forEach(function(k) {
      getPrefixes(k).forEach(function(p) {
        if (!seenLeaf[p]) { seenLeaf[p] = 1; prefixes.push(p); }
      });
    });
    var hasDigits = lines.some(function(l) { return /\d/.test(l.text); });
    var named = lines.filter(function(l) { return /\p{L}/u.test(l.text); });
    var words = function(s) { return _szSignWords(s, normalizeText); };
    var seq = ++searchSeq;
    var scores = new Map();
    function accept(rec) {
      if (rec.t === 'addr') {
        if (!(hasDigits && opts.admit && opts.admit(rec, words))) return false;
        scores.set(rec, { sim: 1, weight: 1, cover: 1, line: rec.n });
        return true;
      }
      var sc = _szSignScore(rec, named, normalizeText);
      if (!sc) return false;
      scores.set(rec, sc);
      return true;
    }
    return streamFilterChunks(prefixes, '', accept, hasDigits && !!opts.admit).then(function(found) {
      var failed = found.failed;
      if (typeof opts.prune === 'function') found = opts.prune(found, words);
      // two street blades: their corner first (_szSignCorner)
      var corner = _szSignCorner(_szSignCornerCands(found, scores));
      var scored = scoreResults(found, '', function(item) {
        var sc = scores.get(item) || { sim: 0, weight: 0, cover: 0 };
        if (corner && item === corner[0]) return 1e6;
        if (corner && item === corner[1]) return 1e6 - 1;
        // Similarity first, steeply: proximity multiplies by up to 10, and
        // an on-screen near miss (0.76) must not beat an exact name farther
        // away, while a close one (0.85) may. The sign's big text before
        // its small print (the town under a street name); the type breaks
        // ties. No admin-level bonus: a country named in small print is
        // not what the photo is of. A name covering its whole line before
        // one covering part of it (the city in "Manama Central Market").
        return 400 * Math.pow(sc.sim, 10) * sc.weight * (0.4 + 0.6 * sc.cover) +
          (SZ_TYPE_BONUS[item.t] || 0);
      });
      scored.forEach(function(m) {
        var sc = scores.get(m.item) || {};
        if (corner && (m.item === corner[0] || m.item === corner[1])) { m.signCorner = true; m.signCornerSeveral = !!corner.several; }
        m.signLine = sc.line || '';
        m.signSim = sc.sim || 0;
      });
      if (seq === searchSeq && (typeof opts.label !== 'function' || opts.label(scored, found, words) !== false)) {
        renderResults(scored, failed);
      }
      return scored;
    });
  };

  // Shared search API — used by routing panel's typeahead inputs so we
  // don't duplicate the manifest/chunk/scoring infrastructure. Returns
  // a Promise resolving to scored matches: [{item:{n,t,a,o,...}, score, dist}],
  // rejected when there are none because the index, or a part of it, did not
  // arrive ("no results" is an answer, that is not).
  map._queryPlaces = function(query) {
    if (!query || query.length < 2) return Promise.resolve([]);
    return manifestAsked.then(function() {
      if (!manifest) throw new Error('no search index');
      return queryPlaces(query);
    });
  };
  function queryPlaces(query) {
    var prefixes = getPrefixes(query);
    if (!prefixes.length) return Promise.resolve([]);
    // Stream + filter — same OOM-avoidance as the inline typeahead
    // above. Used by the routing-panel typeahead.
    return streamFilterChunks(prefixes, query).then(function(matches) {
      var scored = scoreResults(matches, query);
      var failed = matches.failed;
      function answer(rows) {
        if (!rows.length && failed) throw new Error('search index incomplete');
        return rows;
      }
      // Same few-results fallback as the main search box: targeting can
      // miss mid-word matches, and a typeahead that finds nothing is worse
      // than one that takes a moment longer.
      if (scored.length < 5 && prefixes.targeted) {
        return streamFilterChunks(getPrefixes(query, { noTargeting: true }), query)
          .then(function(more) { failed += more.failed; return scoreResults(more, query); })
          .then(answer);
      }
      return answer(scored);
    });
  }
}

