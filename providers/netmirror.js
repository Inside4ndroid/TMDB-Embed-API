const { getDetails } = require('../utils/tmdb');
const cheerio = require('cheerio');
const axios = require('axios');

// Use the same HTTP transport as the working providers. Native fetch has
// different proxy/DNS behavior on the hosting platform and failed discovery.
async function fetch(url, options = {}) {
    const response = await axios.request({
        url: String(url), method: 'GET', headers: options.headers,
        signal: options.signal, responseType: 'text', timeout: 20000,
        maxContentLength: 2 * 1024 * 1024, validateStatus: () => true,
    });
    return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        text: async () => response.data,
        json: async () => JSON.parse(response.data),
    };
}

const STREAM_CACHE_TTL = 25 * 60 * 1000;
const PLATFORM_ORDER = ['netflix', 'primevideo', 'hotstar', 'disney'];

const UA_POOL = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:124.0) Gecko/20100101 Firefox/124.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36'
];
const ACCEPT_LANG_POOL = [
    'en-US,en;q=0.9',
    'en-GB,en;q=0.9',
    'en-IN,en;q=0.9,hi;q=0.7',
    'en-US,en;q=0.8,es;q=0.5'
];
let uaIndex = 0;
let langIndex = 0;

function nextUA() { return UA_POOL[uaIndex++ % UA_POOL.length]; }
function nextLang() { return ACCEPT_LANG_POOL[langIndex++ % ACCEPT_LANG_POOL.length]; }

const streamCache = new Map();
const inflight = new Map();
let resolvedApiUrl = '';
let discoveryRequest;

const NEW_TV_DOMAINS = [
    'aHR0cHM6Ly9tb2JpbGVkZXRlY3RzLmNvbQ==',
    'aHR0cHM6Ly9tb2JpbGVkZXRlY3QuYXBw',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LmFydA==',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LmNj',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LmNsaWNr',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0Lmluaw==',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LmxpdmU=',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnBybw==',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnNob3A=',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnNpdGU=',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnNwYWNl',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnN0b3Jl',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0LnZpcA==',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0Lndpa2k=',
    'aHR0cHM6Ly9tb2JpZGV0ZWN0Lnh5eg=='
];

const PLATFORM_MAP = { netflix: { ott: 'nf' }, primevideo: { ott: 'pv' }, hotstar: { ott: 'hs' }, disney: { ott: 'hs' } };

function apiBase() {
    return (process.env.NETMIRROR_API_BASE || 'https://net78.cc').replace(/\/$/, '');
}

function streamReferer() {
    return process.env.NETMIRROR_STREAM_REFERER || 'https://videodownloader.site/';
}

function newTvHeaders(ott, extra = {}) {
    return {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'X-Requested-With': 'NetmirrorNewTV v1.0',
        'Accept': 'application/json, text/plain, */*',
        'Ott': ott,
        'User-Agent': nextUA(),
        'Accept-Language': nextLang(),
        ...extra
    };
}

async function resolveNewTvApi() {
    if (resolvedApiUrl) return resolvedApiUrl;
    if (process.env.NETMIRROR_NEWTV_API_BASE) return process.env.NETMIRROR_NEWTV_API_BASE.replace(/\/$/, '');
    if (discoveryRequest) return discoveryRequest;
    discoveryRequest = discoverNewTvApi().finally(() => { discoveryRequest = null; });
    return discoveryRequest;
}

async function discoverNewTvApi() {
    const custom = (process.env.NEWTV_DOMAINS || '')
        .split(',')
        .map((value) => value.trim().replace(/\/$/, ''))
        .filter(Boolean);
    const domains = [
        ...custom,
        ...NEW_TV_DOMAINS.map((value) => Buffer.from(value, 'base64').toString('utf8'))
    ];

    // Discovery hosts rotate. Probe a small batch concurrently so one dead
    // hostname does not stall every provider behind a ten-second timeout.
    for (let offset = 0; offset < domains.length; offset += 4) {
        try {
            resolvedApiUrl = await Promise.any(domains.slice(offset, offset + 4).map(async domain => {
                const response = await fetch(`${domain}/checknewtv.php`, {
                    headers: newTvHeaders('nf'), signal: AbortSignal.timeout(4000)
                });
                if (!response.ok) throw new Error(`Discovery HTTP ${response.status}`);
                const data = await response.json();
                if (!data.token_hash) throw new Error('Discovery response missing API');
                const api = new URL(Buffer.from(data.token_hash, 'base64').toString('utf8'));
                if (api.protocol !== 'https:' || api.username || api.password) throw new Error('Invalid discovery API');
                return api.href.replace(/\/$/, '');
            }));
            return resolvedApiUrl;
        } catch {
            // Try the next rotating discovery domain.
        }
    }
    throw new Error('NetMirror NewTV API discovery failed');
}

async function fetchNetflix(tmdbId, type, title, season, episode) {
    try {
        const base = apiBase();
        let url = type === 'series'
            ? `${base}/api/embed-tmdb/${tmdbId}?type=tv&se=${season}&ep=${episode}`
            : `${base}/api/embed-tmdb/${tmdbId}`;
        const requestHeaders = {
                Accept: 'application/json, text/plain, */*',
                Referer: `${base}/`,
                'User-Agent': nextUA(),
                'Accept-Language': nextLang()
        };
        let response = await fetch(url, {
            headers: requestHeaders,
            signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) throw new Error(`Playback API returned HTTP ${response.status}`);
        let data = await response.json();
        if (data.needToken) {
            const watch = new URL(`${base}/watch-tmdb/${tmdbId}`);
            watch.searchParams.set('type', type === 'series' ? 'tv' : 'movie');
            if (type === 'series') {
                watch.searchParams.set('se', season);
                watch.searchParams.set('ep', episode);
            }
            const page = await fetch(watch, { headers: requestHeaders, signal: AbortSignal.timeout(20000) });
            if (!page.ok) throw new Error(`Watch page returned HTTP ${page.status}`);
            const $ = cheerio.load(await page.text());
            const token = $('[data-et]').first().attr('data-et');
            if (!token) throw new Error('Watch page did not issue a playback token');
            const playback = new URL(url);
            playback.searchParams.set('et', token);
            url = playback.href;
            response = await fetch(url, {
                headers: { ...requestHeaders, Referer: watch.href },
                signal: AbortSignal.timeout(20000)
            });
            if (!response.ok) throw new Error(`Token playback API returned HTTP ${response.status}`);
            data = await response.json();
            if (data.needToken) throw new Error('Playback token was rejected');
        }
        if (data.ok !== true) return [];
        const subtitles = (data.captions || []).flatMap((caption, index) => {
            if (!caption.url) return [];
            return [{
                id: `netflix-${index}-${caption.lang || 'en'}`,
                url: caption.url.startsWith('/') ? `${base}${caption.url}` : caption.url,
                lang: caption.lang || 'en',
                label: caption.name || 'English'
            }];
        });
        const headers = { Referer: streamReferer(), 'User-Agent': nextUA() };
        const streams = (data.streams || []).filter((stream) => stream.url).map((stream) => ({
            name: 'NetMirror | Netflix',
            title: `${title}\n${stream.resolution ? `${stream.resolution}p` : 'Auto'}`,
            url: stream.url,
            quality: stream.resolution ? `${stream.resolution}p` : 'Auto',
            provider: 'NetMirror',
            headers,
            ...(subtitles.length ? { subtitles } : {})
        }));
        if (streams.length || !data.mp4) return streams;
        return [{
            name: 'NetMirror | Netflix',
            title: `${title}\nAuto`,
            url: data.mp4,
            quality: 'Auto',
            provider: 'NetMirror',
            headers,
            ...(subtitles.length ? { subtitles } : {})
        }];
    } catch (error) {
        console.log(`[NetMirror] Netflix direct failed: ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`);
        return [];
    }
}

function parseNumber(value) {
    if (!value) return null;
    const parsed = parseInt(String(value).replace(/[^\d]/g, ''), 10);
    return Number.isFinite(parsed) ? parsed : null;
}

async function getEpisodes(api, showId, postData, config) {
    const result = [];
    const selectedSeason = Array.isArray(postData.season) ? postData.season.findIndex((item) => item.selected) : -1;
    const selectedSeasonId = selectedSeason >= 0 ? postData.season[selectedSeason].id : postData.nextPageSeason;
    const add = (episode, seasonNumber) => {
        result.push({
            id: episode.id,
            s: seasonNumber || parseNumber(episode.sNum),
            ep: parseNumber(episode.ep) || parseNumber(episode.epNum)
        });
    };

    for (const episode of postData.episodes || []) {
        if (episode) add(episode, selectedSeason >= 0 ? selectedSeason + 1 : null);
    }

    if (postData.nextPageShow === 1 && selectedSeasonId) {
        try {
            const response = await fetch(
                `${api}/newtv/episodes.php?id=${encodeURIComponent(selectedSeasonId)}&page=2`,
                { headers: newTvHeaders(config.ott), signal: AbortSignal.timeout(15000) }
            );
            const data = await response.json();
            for (const episode of data.episodes || []) {
                if (episode) add(episode, selectedSeason >= 0 ? selectedSeason + 1 : null);
            }
        } catch {
            // The first page is still useful when pagination is unavailable.
        }
    }

    return result;
}

async function fetchPlatform(platform, title, type, season, episode, diagnostics = []) {
    let stage = 'discovery';
    let api;
    try {
        const config = PLATFORM_MAP[platform];
        api = await resolveNewTvApi();
        const requestJson = async (path, extra = {}) => {
            const request = async () => {
                const response = await fetch(`${api}${path}`, {
                    headers: newTvHeaders(config.ott, extra), signal: AbortSignal.timeout(15000)
                });
                if (!response.ok) {
                    const error = new Error(`NewTV returned HTTP ${response.status}`);
                    error.response = { status: response.status };
                    throw error;
                }
                try { return await response.json(); }
                catch {
                    const error = new Error(`NewTV returned non-JSON at ${stage}`);
                    error.code = 'UPSTREAM_NOT_JSON';
                    error.response = { status: response.status };
                    throw error;
                }
            };
            try { return await request(); }
            catch (error) {
                // This API host is also advertised by the working discovery
                // service. A rotating host can serve a plain 404 on the server.
                const knownApi = 'https://tv.imgcdn.kim';
                if (api === knownApi || process.env.NETMIRROR_NEWTV_API_BASE
                    || (error.code !== 'UPSTREAM_NOT_JSON' && error.response?.status !== 404)) throw error;
                diagnostics.push({ platform, stage, retryHost: 'tv.imgcdn.kim' });
                api = knownApi;
                return request();
            }
        };
        stage = 'search';
        const searchData = await requestJson(`/newtv/search.php?s=${encodeURIComponent(title)}`);
        diagnostics.push({ platform, stage, host: new URL(api).host, matches: (searchData.searchResult || []).length });
        const first = (searchData.searchResult || [])[0];
        if (!first || !first.id) return [];

        stage = 'detail';
        const postData = await requestJson(`/newtv/post.php?id=${encodeURIComponent(first.id)}`, { Lastep: '', Usertoken: '' });

        let targetId = first.id;
        if (type === 'series') {
            const episodes = await getEpisodes(api, first.id, postData, config);
            const target = episodes.find((item) => item.s === season && item.ep === episode);
            if (!target) return [];
            targetId = target.id;
        } else if (postData.type === 't' || ((postData.episodes || []).filter(Boolean).length > 0)) {
            return [];
        } else {
            targetId = postData.main_id || first.id;
        }

        stage = 'player';
        const player = await requestJson(`/newtv/player.php?id=${encodeURIComponent(targetId)}`, { Usertoken: '' });
        diagnostics.push({ platform, stage, status: player.status, hasLink: Boolean(player.video_link) });
        if (player.status && player.status !== 'ok') {
            console.log(`[NetMirror] ${platform} player status: ${player.status} — accepting if link present`);
        }
        if (!player.video_link) return [];
        return [{
            name: `NetMirror | ${platform === 'primevideo' ? 'Prime Video' : platform.charAt(0).toUpperCase() + platform.slice(1)}`,
            title: `${title}\nAuto`,
            url: player.video_link,
            quality: 'Auto',
            provider: 'NetMirror',
            headers: {
                Referer: player.referer || api,
                'User-Agent': nextUA()
            }
        }];
    } catch (error) {
        diagnostics.push({ platform, stage, host: api ? new URL(api).host : undefined,
            error: error.code || error.cause?.code || error.name, http: error.response?.status });
        console.log(`[NetMirror] ${platform} failed: ${error.message}`);
        return [];
    }
}

function hdOnly(streams, forceHd) {
    if (!forceHd) return streams;
    const hd = streams.filter((stream) => {
        const match = (stream.quality || '').match(/(\d+)p/i);
        return !match || Number(match[1]) >= 720;
    });
    return hd.length ? hd : streams;
}

async function getNetmirrorStreams(tmdbId, mediaType = 'movie', seasonNum = null, episodeNum = null, options = {}) {
    console.log(`[NetMirror] Fetching streams for TMDB ID: ${tmdbId}, Type: ${mediaType}`);

    const type = mediaType === 'tv' ? 'series' : 'movie';
    const season = mediaType === 'tv' ? (seasonNum || null) : null;
    const episode = mediaType === 'tv' ? (episodeNum || null) : null;
    const diagnostics = options.diagnostics || [];

    try {
        const details = await getDetails(mediaType === 'tv' ? 'tv' : 'movie', tmdbId);
        const title = (details && (details.title || details.name)) || '';
        diagnostics.push({ stage: 'metadata', hasTitle: Boolean(title) });
        if (!title) {
            console.log(`[NetMirror] No TMDB title resolved for ${tmdbId}`);
            return [];
        }

        const key = `${tmdbId}:${type}:${season || 0}:${episode || 0}:${options.hlsOnly ? 'hls' : 'all'}`;
        const cached = streamCache.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            return hdOnly(cached.streams, true);
        }
        const running = inflight.get(key);
        if (running) return running;

        const request = (async () => {
            const direct = options.hlsOnly ? [] : await fetchNetflix(tmdbId, type, title, season, episode);
            const fallback = direct.length ? [] : await Promise.all(
                PLATFORM_ORDER
                    .filter((platform) => platform !== 'netflix' || direct.length === 0)
                    .map((platform) => fetchPlatform(platform, title, type, season, episode, diagnostics))
            );
            const streams = hdOnly([...direct, ...fallback.flat()], true);
            if (streams.length) streamCache.set(key, { streams, expiresAt: Date.now() + STREAM_CACHE_TTL });
            console.log(`[NetMirror] ${tmdbId} streams ready: ${streams.length}`);
            return streams;
        })().finally(() => inflight.delete(key));

        inflight.set(key, request);
        return request;
    } catch (err) {
        diagnostics.push({ stage: 'metadata', error: err.code || err.cause?.code || err.name });
        console.error(`[NetMirror] Error: ${err.message}`);
        return [];
    }
}

module.exports = { getNetmirrorStreams };
