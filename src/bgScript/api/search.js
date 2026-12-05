import fetch from 'node-fetch';
import { getCached, setCached } from './cache';

// Vivino's explore page loads its results from this JSON endpoint. It returns
// the same matches, in the same order, as the ~2.5 MB explore page, in a few
// hundred KB and without a redirect. No authentication required.
// By default it only lists wines that are buyable on Vivino;
// include_non_buyable_wines=true returns every match (unbuyable ones still
// get a median price from the price API).
const SEARCH_URL = 'https://www.vivino.com/api/explore/explore';

const SEARCH_PARAMS = {
  country_code: 'us',
  currency_code: 'USD',
  include_non_buyable_wines: 'true',
  min_rating: 0,
  price_range_min: 0,
  price_range_max: 10000,
  order_by: 'relevance',
  order: 'desc',
  per_page: 12,
};

// All vintages of one wine. Used when search finds the right wine but not
// the right year: Vivino's search ranks by name, not by vintage.
const WINE_VINTAGES_URL = 'https://api.vivino.com/v/9.0.0/wines/{id}/vintages';
const VINTAGES_PARAMS = {
  app_caller_origin: 'default',
  country_code: 'us',
  language: 'en',
};

// The price API returns median market prices. Also works without auth.
const PRICE_URL = 'https://api.vivino.com/v/9.0.0/vintages/_prices';

const MAX_RESULTS = 5;

// The full name plus up to 4 shorter retries.
const MAX_SEARCH_ATTEMPTS = 5;
// How many trailing words (before the vintage) a retry may drop.
const MAX_WORDS_DROPPED = 2;
// Never shorten a search below this many words (producer + one more).
const MIN_SEARCH_WORDS = 2;

const YEAR_RE = /^(19|20)\d{2}$/;

// Results for the same wine are reused for an hour.
const CACHE_TTL_MS = 60 * 60 * 1000;

const PRICE_PARAMS = {
  app_caller_origin: 'default',
  country: 'us',
  country_code: 'us',
  language: 'en',
  app_version: '2026.21.0',
  os_version: '26.5',
  app_phone: 'iPhone17,1',
  app_platform: 'iphone',
  state: 'Florida',
};

function buildQueryString(params) {
  return Object.entries(params)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v))
    .join('&');
}

async function fetchSearchResults(term) {
  const url = SEARCH_URL + '?' + buildQueryString(
    Object.assign({}, SEARCH_PARAMS, { search_term: term })
  );
  const response = await fetch(url, { headers: { Accept: 'application/json' } });

  if (!response.ok) {
    throw new Error('Vivino search returned ' + response.status);
  }

  const data = await response.json();
  if (!data || !data.explore_vintage) {
    throw new Error('Unexpected response from Vivino search');
  }
  return data.explore_vintage;
}

// Turn a Vivino vintage (from search or the wine-vintages endpoint) into the
// shape the sidebar uses. Only search matches carry a best (cheapest) price.
function toWine(vintage, match) {
  var stats = vintage.statistics || {};
  var ratingsAverage = stats.ratings_average != null ? stats.ratings_average : null;
  var ratingsCount = stats.ratings_count != null ? stats.ratings_count : 0;

  var imageObj = vintage.image || {};
  var variations = imageObj.variations || {};
  // Prefer bottle_medium (clean white background), fall back to label
  var imageUrl = variations.bottle_medium || variations.bottle_small || imageObj.location || '';
  // Ensure protocol
  if (imageUrl && imageUrl.indexOf('//') === 0) imageUrl = 'https:' + imageUrl;

  var wine = vintage.wine || {};
  // vintage.seo_name includes the year (e.g. "opus-one-opus-one-2016")
  // wine.seo_name is the generic label — prefer the vintage-specific one
  var seoName = vintage.seo_name || wine.seo_name || '';
  var wineUrl = seoName
    ? 'https://www.vivino.com/wines/' + seoName
    : '';

  var bestPrice = null;
  if (match && match.price && match.price.amount != null) {
    bestPrice = parseFloat(match.price.amount).toFixed(2);
  }

  var name = vintage.name || wine.name || '';
  var year = vintage.year != null ? String(vintage.year) : yearOf(name);

  return {
    id: String(vintage.id),
    wineId: wine.id != null ? String(wine.id) : null,
    year: year,
    name: name,
    ratingsAverage: ratingsAverage,
    ratingsCount: ratingsCount,
    imageUrl: imageUrl,
    wineUrl: wineUrl,
    bestPrice: bestPrice,
  };
}

function parseMatches(results) {
  if (!results || !Array.isArray(results.matches)) return [];

  var wines = [];
  for (var i = 0; i < results.matches.length; i++) {
    var match = results.matches[i];
    if (match.vintage && match.vintage.id) wines.push(toWine(match.vintage, match));
  }
  return wines;
}

// Every vintage Vivino has for one wine, e.g. all 80+ years of Tignanello.
async function fetchWineVintages(wineId) {
  var url = WINE_VINTAGES_URL.replace('{id}', encodeURIComponent(wineId)) +
    '?' + buildQueryString(VINTAGES_PARAMS);
  var response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) return [];
  var data = await response.json();
  return Array.isArray(data) ? data : (data.vintages || []);
}

async function fetchMedianPrices(vintageIds) {
  if (!vintageIds.length) return {};

  var params = Object.assign({}, PRICE_PARAMS, {
    vintage_ids: vintageIds.join(','),
  });

  var response = await fetch(PRICE_URL + '?' + buildQueryString(params));
  if (!response.ok) return {};

  var data = await response.json();
  var source = data.vintages || data;
  var priceMap = {};

  var keys = Object.keys(source);
  for (var j = 0; j < keys.length; j++) {
    var vid = keys[j];
    var info = source[vid];
    if (!info || typeof info !== 'object') continue;
    var median = (info.median && info.median.amount != null) ? parseFloat(info.median.amount).toFixed(2) : null;
    priceMap[vid] = median;
  }

  return priceMap;
}

// Lowercase, strip accents and punctuation: "Château d'Yquem" -> "chateau d yquem".
function normalize(str) {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// The searches to try, best first:
//   1. the full name as shown on Last Bottle
//   2. the name with one, then two, trailing words dropped (year kept)
//   3. the same again without the year
// Vivino ranks results that contain every query word (e.g. other producers'
// "Sonoma Coast Pinot Noir 2024") above the actual wine when Vivino stores
// part of the name in another field, such as the region. Dropping trailing
// words fixes that; dropping the year helps when Vivino lacks that vintage.
function buildSearchTerms(wineName) {
  var words = wineName.trim().split(/\s+/);
  var year = words.find(function(w) { return YEAR_RE.test(w); });
  var rest = words.filter(function(w) { return !YEAR_RE.test(w); });
  var minWords = Math.max(MIN_SEARCH_WORDS, rest.length - MAX_WORDS_DROPPED);

  var terms = [words.join(' ')];
  function add(termWords) {
    var term = termWords.join(' ');
    if (term && terms.indexOf(term) === -1) terms.push(term);
  }

  if (year) {
    for (var n = rest.length - 1; n >= minWords; n--) {
      add(rest.slice(0, n).concat(year));
    }
  }
  for (var m = rest.length; m >= minWords; m--) {
    add(rest.slice(0, m));
  }

  return terms.slice(0, MAX_SEARCH_ATTEMPTS);
}

function yearOf(str) {
  var m = String(str).match(/\b(19|20)\d{2}\b/);
  return m ? m[0] : null;
}

// Words that describe the kind of producer, the grape or the style rather
// than who the producer is. Ignoring them lets "Fratelli Degani" match
// Vivino's "Degani" and "Château Tertre Rôteboeuf" match "Tertre Rôteboeuf".
var NON_PRODUCER_WORDS = new Set([
  // business and family words
  'domaine', 'domaines', 'chateau', 'clos', 'mas', 'bodega', 'bodegas', 'vinedos',
  'tenuta', 'fattoria', 'podere', 'castello', 'azienda', 'agricola', 'cantina',
  'cantine', 'marchesi', 'fratelli', 'famille', 'family', 'maison', 'weingut',
  'winery', 'wine', 'wines', 'company', 'vineyard', 'vineyards', 'cellars',
  'cellar', 'estate', 'estates', 'fils', 'pere', 'freres', 'sons', 'champagne',
  // joining words
  'the', 'and', 'des', 'del', 'della', 'dei', 'les',
  // grapes, colours and styles
  'pinot', 'noir', 'cabernet', 'sauvignon', 'franc', 'chardonnay', 'merlot',
  'syrah', 'shiraz', 'zinfandel', 'grenache', 'riesling', 'malbec',
  'tempranillo', 'nebbiolo', 'sangiovese', 'blanc', 'blanco', 'bianco',
  'rouge', 'rosso', 'red', 'white', 'rose', 'rosado', 'brut', 'extra',
  'reserve', 'reserva', 'riserva', 'grand', 'cru', 'premier', 'vieilles',
  'vignes', 'old', 'vine', 'vines', 'proprietary', 'blend', 'late', 'harvest',
]);

// The first few words that identify the producer (and often the wine).
function keyWords(name) {
  return normalize(name)
    .split(' ')
    .filter(function(w) {
      return w.length >= 3 && !YEAR_RE.test(w) && !NON_PRODUCER_WORDS.has(w);
    })
    .slice(0, 3);
}

// Ignored words that are part of a producer's name rather than a label for
// the kind of business: "Clos des Papes" and "Château des Papes" are two
// producers, while "Famille Cordier" and "Domaine Cordier" are one.
var NAME_PREFIX_WORDS = new Set(['clos', 'chateau', 'mas', 'castello']);

// True when the names start differently in a way that means two producers:
// the Last Bottle name starts with an ignored word the result lacks, and the
// result starts with a word the Last Bottle name lacks. That's two producers
// when the result's first word is distinctive ("Clos des Papes" vs "Parc des
// Papes") or the Last Bottle word is part of the name ("Clos des Papes" vs
// "Château des Papes"). "Famille Cordier" vs "Domaine Cordier", "Fratelli
// Degani" vs "Degani" and "Tertre Rôteboeuf" vs "Château Tertre Roteboeuf"
// are each one producer.
function differentLeadWord(queryName, resultName) {
  var q = normalize(queryName).split(' ');
  var r = normalize(resultName).split(' ');
  if (!NON_PRODUCER_WORDS.has(q[0]) || r.indexOf(q[0]) !== -1 || q.indexOf(r[0]) !== -1) {
    return false;
  }
  return NAME_PREFIX_WORDS.has(q[0]) || !NON_PRODUCER_WORDS.has(r[0]);
}

// A Vivino result is from the right producer when the Last Bottle name's
// first key word is among the result's first key words. The reverse also
// counts, because the two sites order names differently ("Double Diamond
// (Schrader)" vs "Schrader Double Diamond"), but only when the names share
// at least two key words, so a region word alone doesn't match: "Couloir
// Sonoma Coast" must not match "Sonoma-Cutrer".
function matchesProducer(wine, queryKeys, queryName) {
  if (!queryKeys.length) return false;
  var resultKeys = keyWords(wine.name);
  if (!resultKeys.length) return false;
  if (differentLeadWord(queryName, wine.name)) return false;
  if (resultKeys.indexOf(queryKeys[0]) !== -1) return true;
  var shared = resultKeys.filter(function(w) { return queryKeys.indexOf(w) !== -1; }).length;
  return queryKeys.indexOf(resultKeys[0]) !== -1 && shared >= 2;
}

async function searchTerm(term) {
  return parseMatches(await fetchSearchResults(term));
}

function producerMatches(wines, key, wineName) {
  return wines.filter(function(w) { return matchesProducer(w, key, wineName); });
}

// Put the vintage from the Last Bottle name first. If search didn't return
// that year, look it up among all vintages of the top-ranked wine.
async function preferVintage(wines, year) {
  if (!year || !wines.length) return wines;

  var exact = wines.filter(function(w) { return w.year === year; });
  if (exact.length) {
    return exact.concat(wines.filter(function(w) { return w.year !== year; }));
  }

  if (!wines[0].wineId) return wines;
  try {
    var vintages = await fetchWineVintages(wines[0].wineId);
    var found = vintages.find(function(v) { return String(v.year) === year; });
    if (found) {
      console.log('[Vivino] Added ' + year + ' from the wine\'s vintage list');
      return [toWine(found, null)].concat(wines);
    }
  } catch (_) {
    // Fall through and show the other vintages.
  }
  return wines;
}

// Search the full name first; most wines match there. If it finds no wine
// from the right producer, run every shorter search at once and take the
// first one, in priority order, that does. Only that producer's wines are
// returned, with the Last Bottle vintage first. If nothing matches, fall
// back to the full-name results.
async function findWines(wineName) {
  var key = keyWords(wineName);
  var year = yearOf(wineName);
  var terms = buildSearchTerms(wineName);

  // A failed first search is a real error and is passed on to the caller.
  var firstResults = await searchTerm(terms[0]);
  var good = producerMatches(firstResults, key, wineName);
  if (good.length) {
    console.log('[Vivino] Matched producer with search "' + terms[0] + '"');
    return (await preferVintage(good, year)).slice(0, MAX_RESULTS);
  }
  console.log('[Vivino] No producer match for "' + terms[0] + '"');

  // A failed retry is not an error; it just doesn't count as a match.
  var retries = await Promise.all(terms.slice(1).map(function(term) {
    return searchTerm(term).catch(function() { return []; });
  }));
  for (var i = 0; i < retries.length; i++) {
    good = producerMatches(retries[i], key, wineName);
    if (good.length) {
      console.log('[Vivino] Matched producer with search "' + terms[i + 1] + '"');
      return (await preferVintage(good, year)).slice(0, MAX_RESULTS);
    }
    console.log('[Vivino] No producer match for "' + terms[i + 1] + '"');
  }

  return firstResults.slice(0, MAX_RESULTS);
}

export default async function search(wineName) {
  var cacheKey = normalize(wineName);
  var cached = await getCached(cacheKey, CACHE_TTL_MS);
  if (cached) {
    console.log('[Vivino] Using cached results for "' + wineName + '"');
    return cached;
  }

  var results = await lookUp(wineName);
  await setCached(cacheKey, results, CACHE_TTL_MS);
  return results;
}

async function lookUp(wineName) {
  var wines = await findWines(wineName);
  if (!wines.length) return [];

  var vintageIds = wines.map(function(w) { return w.id; });

  var medianMap = {};
  try {
    medianMap = await fetchMedianPrices(vintageIds);
  } catch (_) {
    medianMap = {};
  }

  return wines.map(function(wine) {
    return {
      id: wine.id,
      name: wine.name,
      ratingsAverage: wine.ratingsAverage,
      ratingsCount: wine.ratingsCount,
      imageUrl: wine.imageUrl,
      wineUrl: wine.wineUrl,
      pricing: {
        median: medianMap[wine.id] || null,
        best: wine.bestPrice,
      },
    };
  });
}
