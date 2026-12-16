const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

test('NetMirror current playback flow', async (t) => {
    const fetchOriginal = global.fetch;
    const requestOriginal = axios.request;
    axios.request = async options => {
        const response = await global.fetch(options.url, { headers: options.headers, signal: options.signal });
        return { status: response.status, data: await response.text() };
    };
    const tmdbPath = require.resolve('../utils/tmdb');
    const tmdb = require(tmdbPath);
    const baseOriginal = process.env.NETMIRROR_API_BASE;
    require.cache[tmdbPath].exports = { ...tmdb, getDetails: async () => ({ title: 'Test title' }) };
    delete process.env.NETMIRROR_API_BASE;
    const load = () => {
        delete require.cache[require.resolve('../providers/netmirror')];
        return require('../providers/netmirror').getNetmirrorStreams;
    };
    t.after(() => {
        global.fetch = fetchOriginal;
        axios.request = requestOriginal;
        require.cache[tmdbPath].exports = tmdb;
        if (baseOriginal === undefined) delete process.env.NETMIRROR_API_BASE;
        else process.env.NETMIRROR_API_BASE = baseOriginal;
    });

    await t.test('obtains page token, preserves episode selection, and caches successful streams', async () => {
        const calls = [];
        global.fetch = async (input) => {
            const url = new URL(input);
            calls.push(url);
            assert.equal(url.origin, 'https://net78.cc');
            if (url.pathname.startsWith('/watch-tmdb/')) {
                assert.equal(url.searchParams.get('se'), '2');
                assert.equal(url.searchParams.get('ep'), '6');
                return new Response('<div data-et="test&amp;token"></div>');
            }
            if (!url.searchParams.has('et')) return Response.json({ ok: false, needToken: true });
            assert.equal(url.searchParams.get('et'), 'test&token');
            assert.equal(url.searchParams.get('se'), '2');
            assert.equal(url.searchParams.get('ep'), '6');
            return Response.json({ ok: true, streams: [{ resolution: 1080, url: 'https://cdn.example/episode.mp4' }] });
        };
        const get = load();
        const result = await get('1399', 'tv', 2, 6);
        assert.equal(result.length, 1);
        assert.equal(result[0].headers.Referer, 'https://videodownloader.site/');
        assert.equal(calls.length, 3);
        await get('1399', 'tv', 2, 6);
        assert.equal(calls.length, 3);
    });

    await t.test('retries after an empty result instead of caching it for 25 minutes', async () => {
        let directCalls = 0;
        global.fetch = async (input) => {
            const url = new URL(input);
            if (url.pathname.includes('/api/embed-tmdb/')) {
                directCalls++;
                return Response.json({ ok: false, noSource: true });
            }
            if (url.pathname === '/checknewtv.php') return Response.json({ token_hash: Buffer.from('https://api.example').toString('base64') });
            return Response.json({ searchResult: [] });
        };
        const get = load();
        assert.deepEqual(await get('1562642'), []);
        assert.deepEqual(await get('1562642'), []);
        assert.equal(directCalls, 2);
    });

    await t.test('HLS mode skips MP4 lookup and shares discovery across platforms', async () => {
        let discoveryCalls = 0;
        global.fetch = async (input, options) => {
            const url = new URL(input);
            assert.notEqual(url.hostname, 'net78.cc', 'HLS audio must not call the MP4-only path');
            if (url.pathname === '/checknewtv.php') {
                discoveryCalls++;
                return Response.json({ token_hash: Buffer.from('https://api.example').toString('base64') });
            }
            if (url.pathname.endsWith('search.php')) return Response.json({ searchResult: [{ id: 'movie-id', t: 'Test title' }] });
            if (url.pathname.endsWith('post.php')) return Response.json({ main_id: 'movie-id', type: 'm' });
            return Response.json({ status: 'ok', video_link: `https://cdn.example/${options.headers.Ott}/master.m3u8`, referer: 'https://net89.cc' });
        };
        const result = await load()('969681', 'movie', null, null, { hlsOnly: true });
        assert.ok(result.length > 0);
        assert.ok(result.every(source => source.url.endsWith('.m3u8')));
        assert.ok(discoveryCalls <= 4, 'platforms must share a single discovery batch');
    });

    await t.test('plain Page Not Found from a rotated API retries the verified NewTV host', async () => {
        const diagnostics = [];
        global.fetch = async (input, options) => {
            const url = new URL(input);
            if (url.pathname === '/checknewtv.php') return Response.json({ token_hash: Buffer.from('https://rotated.example').toString('base64') });
            if (url.hostname === 'rotated.example') return new Response('Page Not Found', { status: 404 });
            assert.equal(url.origin, 'https://tv.imgcdn.kim');
            if (url.pathname.endsWith('search.php')) return Response.json({ searchResult: [{ id: 'id', t: 'Test title' }] });
            if (url.pathname.endsWith('post.php')) return Response.json({ main_id: 'id', type: 'm' });
            return Response.json({ video_link: `https://cdn.example/${options.headers.Ott}.m3u8` });
        };
        const result = await load()('969681', 'movie', null, null, { hlsOnly: true, diagnostics });
        assert.ok(result.length);
        assert.ok(diagnostics.some(item => item.retryHost === 'tv.imgcdn.kim'));
        assert.ok(diagnostics.every(item => !('token' in item)));
    });
});
