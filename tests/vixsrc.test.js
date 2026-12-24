const { test } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { getVixsrcStreams } = require('../providers/vixsrc');

test('VixSrc follows advertised server without forcing the denied FHD flag', async (t) => {
    const original = axios.get;
    t.after(() => { axios.get = original; });
    let playlistUrl;
    const expires = String(Math.floor(Date.now() / 1000) + 3600);
    axios.get = async (url, options) => {
        if (url.includes('/api/tv/')) {
            assert.equal(url, 'https://vixsrc.to/api/tv/1399/2/6');
            return { status: 200, data: { src: '/embed/123?lang=en' } };
        }
        if (url.includes('/embed/')) return { status: 200, data: `
            window.streams = [{"active":true,"url":"https://vixsrc.to/playlist/123?cf=1"}];
            window.masterPlaylist = { params: {'token': 'abc+/=', 'expires': '${expires}', 'asn': ''}, url: 'https://vixsrc.to/playlist/123' };
            window.canPlayFHD = false;
        ` };
        playlistUrl = new URL(url);
        assert.equal(playlistUrl.searchParams.has('h'), false);
        assert.equal(playlistUrl.searchParams.get('cf'), '1');
        assert.equal(playlistUrl.searchParams.get('token'), 'abc+/=');
        assert.equal(options.headers.Referer, 'https://vixsrc.to/embed/123?lang=en');
        return { status: 200, data: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\nvideo.m3u8' };
    };
    const sources = await getVixsrcStreams('1399', 'tv', 2, 6);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].quality, '720p');
    assert.equal(sources[0].url, playlistUrl.href);
    assert.equal(sources[0].headers.Referer, 'https://vixsrc.to/embed/123?lang=en');
});
