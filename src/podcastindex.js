'use strict';
// Podcast Index (podcastindex.org): open, independent podcast directory - the second source of 'Discover' and of the recommendations next to
// the Apple directory (setting dirSource in main.js). Every request is signed with the API key of CastSpace: the headers X-Auth-Key,
// X-Auth-Date (Unix time) and Authorization = SHA-1 of key + secret + time. The key comes from src/pikey.json, which the build writes from
// the repository secrets PODCASTINDEX_API_KEY / PODCASTINDEX_API_SECRET (the file is not in the repository), or from the environment variables of
// the same names (development). Without a key the source is not available.
// Used endpoints: /search/byterm (podcast name and publisher), /podcasts/trending (podcasts with the most new listening, filtered by
// language and category). The results get the internal format of the Apple results (see mapITunes in main.js); the categories of Podcast
// Index are mapped to the genre ids of the Apple categories.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const API = 'https://api.podcastindex.org/api/1.0';
// Apple top-level categories (genre id -> name); a Podcast Index category matches if it equals the name or one of its parts
// ('Society & Culture' -> 'Society', 'Culture')
const GENRES = { 1301: 'Arts', 1321: 'Business', 1303: 'Comedy', 1304: 'Education', 1483: 'Fiction', 1511: 'Government', 1487: 'History',
  1512: 'Health & Fitness', 1305: 'Kids & Family', 1502: 'Leisure', 1310: 'Music', 1489: 'News', 1314: 'Religion & Spirituality', 1533: 'Science',
  1324: 'Society & Culture', 1545: 'Sports', 1318: 'Technology', 1488: 'True Crime', 1309: 'TV & Film' };
const BY_NAME = new Map();
for (const [id, name] of Object.entries(GENRES)) {
  BY_NAME.set(name.toLowerCase(), Number(id));
  for (const part of name.split(' & ')) BY_NAME.set(part.toLowerCase(), Number(id));
}
// Language of the podcasts of a country (for the trending list, which Podcast Index filters by language, not by country; main.js also
// uses it to pick the Apple storefronts of a language for the charts of all countries)
const LANG_OF = { de: 'de', at: 'de', ch: 'de', us: 'en', gb: 'en', ie: 'en', ca: 'en', au: 'en', nz: 'en', in: 'en', za: 'en', sg: 'en', ph: 'en',
  fr: 'fr', be: 'fr', lu: 'fr', it: 'it', es: 'es', mx: 'es', ar: 'es', cl: 'es', co: 'es', pt: 'pt', br: 'pt', nl: 'nl', dk: 'da', se: 'sv', no: 'no',
  fi: 'fi', pl: 'pl', cz: 'cs', hu: 'hu', gr: 'el', tr: 'tr', ro: 'ro', jp: 'ja', kr: 'ko', il: 'he', ae: 'ar', id: 'id' };

function readKey() {
  try { const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'pikey.json'), 'utf8')); if (j.key && j.secret) return j; } catch { /* no file */ }
  const env = process.env, key = env.PODCASTINDEX_API_KEY || env.PODCASTINDEX_KEY, secret = env.PODCASTINDEX_API_SECRET || env.PODCASTINDEX_SECRET;
  if (key && secret) return { key, secret };
  return null;
}

// ctx = { fetch(url, opts), userAgent }
function create(ctx) {
  const cred = readKey();
  const cache = new Map(); // url -> { t, v } (one hour)
  async function get(endpoint, params) {
    if (!cred) throw new Error('Podcast Index not available');
    const url = API + endpoint + '?' + new URLSearchParams(params).toString();
    const hit = cache.get(url);
    if (hit && Date.now() - hit.t < 3600e3) return hit.v;
    const date = String(Math.floor(Date.now() / 1000));
    const auth = crypto.createHash('sha1').update(cred.key + cred.secret + date).digest('hex');
    const res = await ctx.fetch(url, { headers: { 'User-Agent': ctx.userAgent, 'X-Auth-Key': cred.key, 'X-Auth-Date': date, Authorization: auth } });
    if (!res.ok) throw new Error('Podcast Index: HTTP ' + res.status);
    const v = await res.json();
    if (cache.size > 200) cache.clear();
    cache.set(url, { t: Date.now(), v });
    return v;
  }
  // Podcast Index feed -> internal format (id with the prefix 'pi:'; itunesId for recognising the same podcast in the Apple results)
  const map = (f) => ({
    id: 'pi:' + f.id, title: String(f.title || '').trim(), author: String(f.author || f.ownerName || '').trim(), image: f.artwork || f.image || null,
    feedUrl: f.url, genreIds: [...new Set(Object.values(f.categories || {}).map((c) => BY_NAME.get(String(c).toLowerCase())).filter(Boolean))],
    episodes: f.episodeCount || 0, released: ((f.newestItemPublishTime || f.newestItemPubdate || f.lastUpdateTime || 0) * 1000) || 0,
    itunesId: f.itunesId || null, source: 'pi',
  });
  const usable = (f) => f && /^https?:\/\//i.test(f.url || '') && !f.dead;
  return {
    available: () => !!cred,
    // Search in podcast names and publishers (Podcast Index cannot search descriptions or episode titles)
    async search(term) {
      const j = await get('/search/byterm', { q: term, max: 200 });
      return (j.feeds || []).filter(usable).map(map);
    },
    // Trending podcasts of the language of a country, optionally of one Apple category (genre id). country 'all' = worldwide, then
    // optionally only the language 'lang' (with its regional variants, e.g. de, de-de, de-at, de-ch - feeds give both forms)
    async trending(country, genre, lang) {
      const params = { max: 200 };
      if (country !== 'all') { const l = LANG_OF[country] || 'en'; params.lang = `${l},${l}-${country}`; }
      else if (lang) params.lang = [lang, ...Object.keys(LANG_OF).filter((c) => LANG_OF[c] === lang).map((c) => `${lang}-${c}`)].join(',');
      if (genre && GENRES[genre]) params.cat = GENRES[genre].split(' & ').join(',');
      const j = await get('/podcasts/trending', params);
      return (j.feeds || []).filter(usable).map(map);
    },
  };
}

module.exports = { create, LANG_OF };
