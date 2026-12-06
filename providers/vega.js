/**
 * Vega bridge provider.
 * vega-providers (search-based scrapers) ko TMDB-ID API ke andar chalata hai:
 *   TMDB id -> title/year (TMDB) -> Vega provider me search -> best match -> getMeta -> getStream
 *
 * Vega ke built bundles (dist/<provider>/*.js) runtime pe GitHub se load hote hain,
 * isliye vega-providers repo update karte hi yahan bhi update ho jata hai.
 *
 * ENV (optional):
 *   VEGA_PROVIDERS       comma list, default: hdhub4u,vega
 *   VEGA_DIST_BASE       default: https://raw.githubusercontent.com/adityaarya93506-wqxylo/vega-providers/main/dist
 *   VEGA_TIMEOUT_MS      per provider timeout, default 30000
 *   VEGA_MAX_LINKS       max download/quality links resolved per provider, default 3
 */
const axios = require('axios');
const cheerio = require('cheerio');
const { getDetails } = require('../utils/tmdb');
const { findBestMatchWithRetry, buildRetryTitleVariants } = require('../utils/titleMatch');

const DIST_BASE = (process.env.VEGA_DIST_BASE ||
  'https://raw.githubusercontent.com/adityaarya93506-wqxylo/vega-providers/main/dist').replace(/\/$/, '');
const PROVIDERS = (process.env.VEGA_PROVIDERS || 'hdhub4u,vega')
  .split(',').map(s => s.trim()).filter(Boolean);
const TIMEOUT_MS = Number(process.env.VEGA_TIMEOUT_MS) || 30000;
const MAX_LINKS = Number(process.env.VEGA_MAX_LINKS) || 3;
const BUNDLE_TTL_MS = 6 * 60 * 60 * 1000;

const commonHeaders = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9'
};

// Vega app jaisa in-memory kvStore
const kvMem = new Map();
const kvStore = {
  get: async (k) => (kvMem.has(k) ? kvMem.get(k) : null),
  set: async (k, v) => { kvMem.set(k, v); },
  delete: async (k) => { kvMem.delete(k); }
};

const providerContext = { axios, cheerio, Aes: null, commonHeaders, kvStore };

const bundleCache = new Map(); // key -> { mod, ts }

async function loadBundle(provider, file) {
  const key = `${provider}/${file}`;
  const hit = bundleCache.get(key);
  if (hit && Date.now() - hit.ts < BUNDLE_TTL_MS) return hit.mod;
  let mod = null;
  try {
    const res = await axios.get(`${DIST_BASE}/${provider}/${file}.js`, {
      responseType: 'text', timeout: 15000, transformResponse: [d => d]
    });
    const module = { exports: {} };
    // Vega bundles CommonJS style hain: exports.getX = ...
    new Function('exports', 'module', 'require', 'console', res.data)(module.exports, module, require, console);
    mod = module.exports;
  } catch (e) {
    if (e.response && e.response.status === 404) mod = null; // is provider me ye file hai hi nahi (e.g. episodes.js)
    else console.warn(`[vega] bundle load failed ${key}: ${e.message}`);
  }
  bundleCache.set(key, { mod, ts: Date.now() });
  return mod;
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function yearOf(title) {
  const m = String(title || '').match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : undefined;
}

// Vega posts ke title lambe hote hain ("Name (Season 1) BluRay [Hindi] 1080p..."), match se pehle saaf karo
function cleanTitle(t) {
  let x = String(t || '').replace(/^\s*download\s+/i, '');
  const cut = x.search(/\s*[\(\[\{|\u2013\u2014]|\s+(S\d{1,2}\b|Season\b|Complete\b|BluRay\b|WEB-?DL\b|WEBRip\b|HDRip\b|HDTV\b|\d{3,4}p\b|4K\b|UHD\b|(19|20)\d{2}\b)/i);
  if (cut > 0) x = x.slice(0, cut);
  return x.trim() || String(t || '').trim();
}

// Post title se season nikalo: "Season 5", "S02", ya range "Season 1 - 5" (range me requested season aata ho to wahi)
function seasonOf(raw, wanted) {
  const t = String(raw || '');
  const range = t.match(/season\s*0*(\d+)\s*[-\u2013\u2014to]+\s*0*(\d+)/i);
  if (range) {
    const a = Number(range[1]), b = Number(range[2]);
    return wanted >= a && wanted <= b ? wanted : a;
  }
  const one = t.match(/season\s*0*(\d+)/i) || t.match(/\bS0*(\d{1,2})\b/);
  return one ? Number(one[1]) : undefined;
}

function qualityNum(s) {
  const m = String(s || '').match(/(\d{3,4})\s*p?/i);
  return m ? Number(m[1]) : 0;
}

function pickSeasonBlock(linkList, season) {
  const s = Number(season);
  const re = new RegExp(`(season|sezon|\\bs)\\s*0*${s}(?!\\d)`, 'i');
  const byTitle = linkList.filter(l => re.test(l.title || ''));
  if (byTitle.length) return byTitle;
  return []; // galat season dena se behtar hai kuch na dena
}

function episodeMatcher(episode) {
  const e = Number(episode);
  const re = new RegExp(`(^|[^\\d])(episode|ep|e)?\\s*0*${e}(?!\\d)`, 'i');
  return (t) => re.test(String(t || ''));
}

async function resolveLinks(mod, meta, mediaType, season, episode, signal) {
  const list = Array.isArray(meta.linkList) ? meta.linkList : [];
  const targets = []; // { link, type, quality }

  if (mediaType === 'movie') {
    for (const block of list) {
      if (Array.isArray(block.directLinks) && block.directLinks.length) {
        for (const d of block.directLinks) targets.push({ link: d.link, type: d.type || 'movie', quality: block.quality || d.quality });
      } else if (block.episodesLink) {
        targets.push({ link: block.episodesLink, type: 'movie', quality: block.quality });
      }
    }
  } else {
    const blocks = pickSeasonBlock(list, season);
    const match = episodeMatcher(episode);
    for (const block of blocks) {
      let eps = block.directLinks;
      if ((!eps || !eps.length) && block.episodesLink && mod.episodes && mod.episodes.getEpisodes) {
        try { eps = await mod.episodes.getEpisodes({ url: block.episodesLink, providerContext, signal }); } catch { eps = []; }
      }
      const ep = (eps || []).find(x => match(x.title));
      if (ep) targets.push({ link: ep.link, type: 'series', quality: block.quality || ep.quality });
    }
  }
  // sabse high quality pehle, aur limit
  targets.sort((a, b) => qualityNum(b.quality) - qualityNum(a.quality));
  return targets.slice(0, MAX_LINKS);
}

async function runProvider(name, details, mediaType, season, episode) {
  const [posts, metaMod, streamMod, episodesMod] = await Promise.all([
    loadBundle(name, 'posts'), loadBundle(name, 'meta'), loadBundle(name, 'stream'), loadBundle(name, 'episodes')
  ]);
  if (!posts || !posts.getSearchPosts || !metaMod || !metaMod.getMeta || !streamMod || !streamMod.getStream) {
    console.warn(`[vega] ${name}: required exports missing, skipping`);
    return [];
  }
  const signal = new AbortController().signal;

  const isMovie = mediaType === 'movie';
  const title = isMovie ? details.title : details.name;
  const originalTitle = isMovie ? details.original_title : details.original_name;
  const year = Number(String((isMovie ? details.release_date : details.first_air_date) || '').slice(0, 4)) || undefined;

  const search = async (q) => {
    const res = await posts.getSearchPosts({ searchQuery: q, page: 1, providerValue: name, signal, providerContext });
    return (res || []).map(p => ({ title: cleanTitle(p.title), rawTitle: p.title, year: yearOf(p.title), season: isMovie ? undefined : seasonOf(p.title, Number(season)), link: p.link, image: p.image }));
  };

  let variants = buildRetryTitleVariants({ title, originalTitle });
  if (!isMovie) variants = [`${title} season ${season}`, ...variants]; // kai sites me har season ka alag post hota hai
  const match = await findBestMatchWithRetry(
    { title, year, type: isMovie ? 'movie' : 'series', season: isMovie ? undefined : Number(season) },
    variants, search, { provider: `vega:${name}`, quiet: true }
  );
  if (!match.best) return [];

  const meta = await metaMod.getMeta({ link: match.best.link, providerContext, signal });
  if (!meta) return [];

  const mod = { episodes: episodesMod };
  const targets = await resolveLinks(mod, meta, mediaType, season, episode, signal);
  const out = [];
  for (const t of targets) {
    try {
      const streams = await streamMod.getStream({
        link: t.link, type: t.type, signal, providerContext, isDownload: false
      });
      for (const s of streams || []) {
        if (!s || typeof s.link !== 'string' || !/^https?:\/\//i.test(s.link) || s.drm) continue;
        const kind = String(s.type || '').toLowerCase();
        out.push({
          name: `Vega ${name} - ${s.server || 'server'}`,
          title: `${match.best.rawTitle || match.best.title}${t.quality ? ' [' + t.quality + ']' : ''}`,
          url: s.link,
          type: kind === 'm3u8' || kind === 'hls' ? 'hls' : (kind === 'mp4' || kind === 'mkv' ? 'mp4' : undefined),
          quality: s.quality || t.quality || undefined,
          headers: s.headers && typeof s.headers === 'object' ? s.headers : {},
          subtitles: s.subtitles,
          provider: 'vega'
        });
      }
    } catch (e) {
      console.warn(`[vega] ${name} getStream failed: ${e.message}`);
    }
  }
  return out;
}

async function getVegaStreams(tmdbId, mediaType = 'movie', season = null, episode = null) {
  const type = mediaType === 'movie' ? 'movie' : 'tv';
  let details;
  try {
    details = await getDetails(type, tmdbId);
  } catch (e) {
    console.warn(`[vega] TMDB details failed: ${e.message}`);
    return [];
  }
  if (!details) return [];

  const settled = await Promise.allSettled(
    PROVIDERS.map(p => withTimeout(runProvider(p, details, type, season || 1, episode || 1), TIMEOUT_MS, `vega:${p}`))
  );
  const all = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') all.push(...r.value);
    else console.warn(`[vega] ${PROVIDERS[i]} failed: ${r.reason && r.reason.message}`);
  });
  return all;
}

module.exports = { getVegaStreams };
