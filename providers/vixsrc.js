const axios = require('axios');

const BASE_URL = 'https://vixsrc.to';
const VIXSRC_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150 Safari/537.36',
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': BASE_URL,
    'Origin': BASE_URL
};

function logRequestFailure(stage, error) {
    const status = error.response?.status;
    const reason = status ? `HTTP ${status}` : (error.code || 'request failed');
    console.warn(`[Vixsrc] ${stage}: ${reason}`);
}

// Step 1: GET /api/movie/{id} or /api/tv/{id}/{s}/{e} → { src: "/embed/..." }
async function fetchApi(url) {
    try {
        const response = await axios.get(url, { headers: VIXSRC_HEADERS, timeout: 10000 });
        if (response.status !== 200 || !response.data) return null;
        return response.data;
    } catch (error) {
        logRequestFailure('Metadata request', error);
        return null;
    }
}

// Step 2: GET BASE_URL + sublink.src → HTML embed page
async function fetchEmbedPage(suburl) {
    try {
        const response = await axios.get(BASE_URL + suburl, {
            headers: { ...VIXSRC_HEADERS, Accept: 'text/html,application/xhtml+xml,*/*' },
            timeout: 10000,
            responseType: 'text'
        });
        if (response.status !== 200) return null;
        return response.data;
    } catch (error) {
        logRequestFailure('Embed page request', error);
        return null;
    }
}

// Step 3: Extract token, expires, playlist URL from embed HTML
function extractTokenData(html) {
    const token = html.match(/token["']\s*:\s*["']([^"']+)/)?.[1];
    const expires = html.match(/expires["']\s*:\s*["']([^"']+)/)?.[1];
    let playlist = html.match(/url\s*:\s*["']([^"']+)/)?.[1];
    // Preserve the active server's advertised query (for example cf=1).
    // The embed's masterPlaylist URL alone omits this server selection.
    const advertised = html.match(/window\.streams\s*=\s*(\[[^\n]+?\]);/)?.[1];
    if (advertised) {
        try {
            const servers = JSON.parse(advertised);
            playlist = (servers.find(server => server.active) || servers[0])?.url || playlist;
        } catch { /* Older embeds only expose masterPlaylist.url. */ }
    }
    const asn = html.match(/["']asn["']\s*:\s*["']([^"']*)/)?.[1];

    if (!token || !expires || !playlist) return null;

    // Reject expired tokens (with 60s grace period)
    if (parseInt(expires, 10) * 1000 - 60_000 < Date.now()) {
        console.log('[Vixsrc] Token is expired');
        return null;
    }

    return { token, expires, playlist, asn };
}

// Step 4: Append token params to master URL
function buildMasterUrl(tokenData) {
    const { token, expires, playlist, asn } = tokenData;
    const url = new URL(playlist);
    url.searchParams.set('token', token);
    url.searchParams.set('expires', expires);
    if (asn) url.searchParams.set('asn', asn);
    // h=1 requests a capability the embed may not grant. The normal player
    // omits it unless enabled; forcing it causes a 403 even for valid tokens.
    return url.href;
}

// Step 5: Fetch the master HLS playlist
async function fetchPlaylist(masterUrl, pageApiUrl) {
    try {
        const response = await axios.get(masterUrl, {
            headers: { ...VIXSRC_HEADERS, Referer: pageApiUrl },
            timeout: 10000,
            responseType: 'text'
        });
        if (response.status !== 200) return null;
        return response.data;
    } catch (error) {
        logRequestFailure('HLS playlist request', error);
        return null;
    }
}

// Step 6: Parse HLS manifest for quality variants, audio tracks, subtitles
function parsePlaylist(content, masterUrl, pageApiUrl) {
    const sources = [];
    const subtitles = [];
    const audioTracks = [];

    const lines = content.split('\n');

    // Audio tracks
    for (const line of lines) {
        if (!line.startsWith('#EXT-X-MEDIA:TYPE=AUDIO')) continue;
        const language = line.match(/LANGUAGE="([^"]+)"/)?.[1] ?? 'unknown';
        const label = line.match(/NAME="([^"]+)"/)?.[1] ?? 'Audio';
        audioTracks.push({ language, label });
    }

    // Subtitles
    for (const line of lines) {
        if (!line.startsWith('#EXT-X-MEDIA:TYPE=SUBTITLES')) continue;
        const url = line.match(/URI="([^"]+)"/)?.[1];
        if (!url) continue;
        const label = line.match(/NAME="([^"]+)"/)?.[1] ?? 'unknown';
        subtitles.push({ url, label, format: 'vtt' });
    }

    // Quality variants — find the highest resolution
    const variantRegex = /#EXT-X-STREAM-INF:[^\n]*RESOLUTION=\d+x(\d+)[^\n]*\n([^\n]+)/g;
    let match;
    let bestResolution = 0;
    while ((match = variantRegex.exec(content)) !== null) {
        const res = parseInt(match[1], 10);
        if (res > bestResolution) bestResolution = res;
    }

    if (bestResolution === 0) return { sources: [], subtitles: [] };

    sources.push({
        name: `Vixsrc - ${bestResolution}p`,
        title: `Vixsrc - ${bestResolution}p`,
        url: masterUrl,
        quality: `${bestResolution}p`,
        provider: 'Vixsrc',
        headers: {
            'Referer': pageApiUrl,
            'User-Agent': VIXSRC_HEADERS['User-Agent']
        }
    });

    return { sources, subtitles };
}

async function getVixsrcStreams(tmdbId, mediaType = 'movie', seasonNum = null, episodeNum = null) {
    console.log(`[Vixsrc] Fetching streams for TMDB ID: ${tmdbId}, Type: ${mediaType}`);

    // Build API URL
    let apiUrl;
    if (mediaType === 'movie') {
        apiUrl = `${BASE_URL}/api/movie/${tmdbId}`;
    } else {
        apiUrl = `${BASE_URL}/api/tv/${tmdbId}/${seasonNum}/${episodeNum}`;
    }

    console.log(`[Vixsrc] Step 1 - Calling API: ${apiUrl}`);
    const apiData = await fetchApi(apiUrl);
    if (!apiData || !apiData.src) {
        console.log('[Vixsrc] No src returned from API');
        return [];
    }
    console.log('[Vixsrc] Step 2 - Fetching embed page');

    const html = await fetchEmbedPage(apiData.src);
    if (!html) {
        console.log('[Vixsrc] Failed to fetch embed page');
        return [];
    }
    console.log(`[Vixsrc] Embed HTML length: ${html.length} characters`);

    const tokenData = extractTokenData(html);
    if (!tokenData) {
        console.log('[Vixsrc] Could not extract token/expires/playlist from embed HTML');
        return [];
    }

    const masterUrl = buildMasterUrl(tokenData);
    console.log('[Vixsrc] Step 3 - Fetching HLS master playlist');

    const embedUrl = new URL(apiData.src, BASE_URL).href;
    const playlistContent = await fetchPlaylist(masterUrl, embedUrl);
    if (!playlistContent) {
        console.log('[Vixsrc] Failed to fetch HLS playlist');
        return [];
    }

    const { sources, subtitles } = parsePlaylist(playlistContent, masterUrl, embedUrl);

    if (sources.length === 0) {
        console.log('[Vixsrc] No streams found in HLS playlist');
        return [];
    }

    console.log(`[Vixsrc] Successfully extracted ${sources.length} stream(s). Subtitles: ${subtitles.length}`);
    return sources;
}

module.exports = { getVixsrcStreams };
