"""Extension helpers without a DOM, run under Node against the real modules."""

import json
import os
import pathlib
import shutil
import subprocess

import pytest

LIB = pathlib.Path(__file__).resolve().parent.parent / 'extension' / 'lib'

pytestmark = pytest.mark.skipif(not shutil.which('node'), reason='node not installed')


def _node(script: str, **modules: str) -> dict:
    """Run an ES-module snippet; `__NAME__` placeholders become file URLs of lib modules."""
    for name, filename in modules.items():
        script = script.replace(f'__{name}__', json.dumps((LIB / filename).as_uri()))
    proc = subprocess.run(
        ['node', '--input-type=module', '-e', script],
        capture_output=True, text=True, timeout=60, cwd=os.fspath(LIB),
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout.strip().splitlines()[-1])


def test_open_downloads_only_reuses_a_dashboard_on_the_configured_server():
    result = _node('''
import { openClipDirectUi } from __UI__;
const base = 'http://localhost:809/';
const log = [];
const tabs = [
  {id: 1, url: 'http://localhost:8090/'},
  {id: 2, url: base + 'api/jobs/123/file'},
  {id: 3, url: base + 'index.html?lang=de'},
];
globalThis.chrome = {tabs: {
  query: async () => tabs,
  update: async id => log.push(id),
  create: async opts => log.push(opts.url),
}};
await openClipDirectUi(base);
tabs.pop();
await openClipDirectUi(base);
tabs.push({id: 4, url: base + '#downloads'});
await openClipDirectUi(base);
console.log(JSON.stringify({log}));
''', UI='open-ui.js')
    assert result['log'] == [3, 'http://localhost:809/', 4]


def test_embed_alias_requires_a_real_stream_even_with_query_parameters():
    result = _node('''
import { needsSniffedStreamForPage, isDirectMediaStreamUrl, classifyMediaUrl } from __SNIFFER__;
const base = 'https://player.example/e/abc123xyz789';
const player = base + '/?token=demo&expiry=1&file=preview.m3u8';
console.log(JSON.stringify({
  embed: [base, player].map(needsSniffedStreamForPage),
  reject: [isDirectMediaStreamUrl(player), classifyMediaUrl(player)],
  regular: ['https://youtube.com/watch?v=example', 'https://vimeo.com/123456',
            base + '/movie.mp4', base + '/master.m3u8'].map(needsSniffedStreamForPage),
  media: [base + '/movie.mp4', base + '/master.m3u8'].map(url => isDirectMediaStreamUrl(url)),
}));
''', SNIFFER='media-sniffer.js')
    assert result == {
        'embed': [True, True], 'reject': [False, None],
        'regular': [False] * 4, 'media': [True, True],
    }


def test_media_response_types_keep_extensionless_hls_and_exclude_chunks():
    result = _node('''
import { classifyMediaUrl, mediaKindFromResponse, usableStreams, preferBestStream } from __SNIFFER__;
import { buildStreamJobPayload } from __JOBS__;
const media = 'https://cdn.example/';
const page = 'https://player.example/e/abc123xyz789';
const response = (path, contentType, type = 'xmlhttprequest') => {
  const url = media + path;
  return { url, contentType, type, kind: mediaKindFromResponse(url, contentType, type) };
};
const manifest = 'application/vnd.apple.mpegurl; charset=utf-8';
const list = usableStreams([
  response('video', 'video/mp4', 'media'), response('playlist', manifest),
  response('part.ts', manifest), response('chunk.m4s', 'video/mp4', 'media'),
  response('part', 'video/mp4'), response('api.php', manifest), response('ad', 'text/html'),
  { url: 'blob:https://player.example/abc.m3u8' },
]);
const picked = preferBestStream(list);
const body = buildStreamJobPayload({ clipEncodeMode: 'exact' }, picked, page,
    [{start: '1:02', end: '1:20'}], false);
console.log(JSON.stringify({
  kinds: ['list.m3u', 'master.m3u8?id=123', 'index.mpd'].map(path => classifyMediaUrl(media + path)),
  kept: list.map(s => s.kind), url: body.url, page: body.page_url, mode: body.clip_encode_mode,
  ffmpeg: JSON.parse(body.ytdl_options_overrides).external_downloader.m3u8,
}));
''', SNIFFER='media-sniffer.js', JOBS='jobs-client.js')
    assert result == {
        'kinds': ['hls', 'hls', 'dash'], 'kept': ['file', 'hls'],
        'url': 'https://cdn.example/playlist', 'page': 'https://player.example/e/abc123xyz789',
        'mode': 'exact', 'ffmpeg': 'ffmpeg',
    }


def test_automatic_video_choice_ignores_the_order_of_hls_tracks_and_rejects_audio_only():
    result = _node('''
import { playlistRole, preferBestStream, companionAudio } from __SNIFFER__;
const stream = name => ({ url: 'https://cdn.example/show/' + name, kind: 'hls' });
const audio = stream('index-a1.m3u8?t=audio');
const video = stream('index-v1.m3u8?t=video');
const master = stream('master.m3u8?ref=index-a1.m3u8');
const both = stream('index-v1-a1.m3u8');
const other = stream('another/index-a1.m3u8');
const duplicate = stream('index-a2.m3u8');
const choices = [[audio, video, master], [video, master, audio], [audio, both, video], [audio, video]];
console.log(JSON.stringify({
  roles: [audio, video, master, both].map(playlistRole),
  chosen: choices.map(list => playlistRole(preferBestStream(list))),
  noVideo: preferBestStream([audio, stream('audio.m3u'), {url: 'https://cdn.example/sound.aac'}]),
  paired: companionAudio(video, [other, audio, video])?.url,
  unsafe: [companionAudio(video, [other]), companionAudio(video, [audio, duplicate]),
           companionAudio(both, [audio]), companionAudio(video, [{url: 'https://elsewhere.example/show/index-a1.m3u8'}])],
}));
''', SNIFFER='media-sniffer.js')
    assert result == {
        'roles': ['audio', 'video', 'master', 'combined'],
        'chosen': ['master', 'master', 'combined', 'video'],
        'noVideo': None, 'paired': 'https://cdn.example/show/index-a1.m3u8?t=audio',
        'unsafe': [None] * 4,
    }


def test_audio_only_master_cannot_be_sent_as_video_but_explicit_audio_is_allowed():
    result = _node(r'''
import { downloadHlsWindows } from __FETCH__;
const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\ntrack.m3u8';
const media = '#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\npart.ts\n#EXT-X-ENDLIST';
let hits = 0;
globalThis.fetch = async (url) => {
  hits++;
  return new Response(url.endsWith('master.m3u8') ? master : url.endsWith('.ts') ? 'sound' : media);
};
const url = 'https://cdn.example/master.m3u8';
const rejection = await downloadHlsWindows(url, []).then(() => false, err => /No video/.test(err.message));
const videoHits = hits;
const audio = await downloadHlsWindows(url, [], undefined, undefined, {audioOnly: true});
console.log(JSON.stringify({rejection, videoHits, data: await audio.blob.text()}));
''', FETCH='hls-browser-fetch.js')
    assert result == {'rejection': True, 'videoHits': 1, 'data': 'sound'}


def test_manual_source_belongs_to_one_tab_and_is_cleared_on_navigation():
    result = _node('''
globalThis.chrome = { storage: { session: { get: async () => ({}), set: async () => {} } } };
const { TabSessionStore } = await import(__SESSION__);
const store = new TabSessionStore();
await store.ready;
const url = 'https://cdn.example/low.m3u8';
for (const tab of [2, 3]) store.addStream(tab, { url, kind: 'hls' });
store.selectStream(2, url);
store.addStream(2, { url, kind: 'hls', ts: 15 });
for (let i=0; i<35; i++) store.addStream(2, { url: url + '?id=' + i, kind: 'hls' });
const chosen = id => store.streams(id).filter(s => s.selected).map(s => s.url);
const before = [chosen(2), chosen(3)];
const missing = store.selectStream(2, 'https://cdn.example/missing.mp4');
store.clearTab(2);
store.rememberHlsSegment(3, 'https://cdn.example/1.ts');
store.clearStreams(3);
console.log(JSON.stringify({ before, missing, after: chosen(2), last: store.lastHlsSegmentUrl(3) || null }));
''', SESSION='tab-session.js')
    assert result == {
        'before': [['https://cdn.example/low.m3u8'], []],
        'missing': False, 'after': [], 'last': None,
    }


def test_referer_keeps_the_players_own_referer_for_same_domain_cdns():
    res = _node('''
import { httpHeadersForStream } from __HEADERS__;
const page = 'https://tube-site.com/video/123';
const referer = (url, observed) => httpHeadersForStream({ url, referer: observed }, page, page).Referer;
console.log(JSON.stringify({
  sameHost: referer('https://hoster.com/hls/v/abc/index.m3u8', 'https://hoster.com/e/abc'),
  apexToCdn: referer('https://cdn.hoster.com/hls/abc/index.m3u8', 'https://hoster.com/e/abc'),
  kvs: referer('https://cdn.tnmr.org/hls2/x/index.m3u8?t=1&s=2&e=3', 'https://cdn.tnmr.org/embed/x'),
}));
''', HEADERS='stream-headers.js')
    assert res['sameHost'] == 'https://hoster.com/e/abc'
    assert res['apexToCdn'] == 'https://hoster.com/e/abc'
    # KVS CDNs reject their own host as Referer: there the HTML page wins.
    assert res['kvs'] == 'https://tube-site.com/video/123'


def test_stream_list_keeps_the_playlist_when_fragments_flood_in():
    res = _node('''
globalThis.chrome = { storage: { session: { get: async () => ({}), set: async () => {} } } };
const { TabSessionStore } = await import(__SESSION__);
const store = new TabSessionStore();
store.addStream(7, { url: 'https://cdn.hoster.com/hls/abc/master.m3u8', kind: 'hls', ts: 1 });
for (let i = 1; i <= 40; i += 1) {
  store.addStream(7, { url: `https://cdn.hoster.com/hls/abc/seg-${i}.mp4`, kind: 'file', ts: 1 + i });
}
const list = store.streams(7);
console.log(JSON.stringify({
  n: list.length,
  playlists: list.filter((s) => s.kind === 'hls').length,
  newest: list[0].url,
}));
''', SESSION='tab-session.js')
    assert res['n'] == 30
    assert res['playlists'] == 1
    assert res['newest'].endswith('seg-40.mp4')


COOKIE_STUB = '''
// chrome.cookies.getAll with real matching rules: url → host/domain match, domain → suffix match,
// partitioned cookies only when the same partitionKey is asked for.
const COOKIES = [
  { name: 'sid', value: 'page-session', domain: 'tube-site.com' },
  { name: 'cf_clearance', value: 'cdn-ok', domain: '.hoster-cdn.net' },
  { name: 'embed_token', value: 'player', domain: 'hoster.com' },
  { name: 'player_part', value: 'chips', domain: 'cdn7.hoster-cdn.net', partitionKey: { topLevelSite: 'https://tube-site.com' } },
  { name: 'dood_sess', value: 'dood', domain: 'dood.video' },
  { name: 'cdata', value: 'cloud', domain: 'www.cloudatacdn.com' },
];
const matchesDomain = (host, domain) => {
  const d = domain.replace(/^\\./, '');
  return host === d || host.endsWith(`.${d}`);
};
globalThis.chrome = { cookies: { getAll: async (q) => COOKIES.filter((c) => {
  const partition = q.partitionKey?.topLevelSite || null;
  if ((c.partitionKey?.topLevelSite || null) !== partition) return false;
  if (q.url) return matchesDomain(new URL(q.url).hostname, c.domain);
  if (q.domain) return matchesDomain(c.domain.replace(/^\\./, ''), q.domain);
  return false;
}) } };
'''


def test_only_the_stream_hosts_cookies_are_sent():
    res = _node(COOKIE_STUB + '''
const { collectStreamCookies } = await import(__COOKIES__);
const page = 'https://tube-site.com/video/123';
console.log(JSON.stringify({
  cdn: await collectStreamCookies('https://cdn7.hoster-cdn.net/hls/abc/index.m3u8', page, page),
  cloud: await collectStreamCookies('https://cdn3.cloudatacdn.com/v/abc.mp4', page, page),
}));
''', COOKIES='browser-cookies.js')
    cdn = dict(part.split('=', 1) for part in res['cdn'].split('; '))
    assert set(cdn) == {'cf_clearance', 'player_part'}, res['cdn']
    # the known CDN root is included only for its own domain family
    assert res['cloud'] == 'cdata=cloud'


def test_tab_cookie_jar_is_scoped_to_the_stream_host_family():
    res = _node('''
globalThis.chrome = { storage: { session: { get: async () => ({}), set: async () => {} } } };
const { TabSessionStore } = await import(__SESSION__);
const store = new TabSessionStore();
store.rememberRequestCookies(7, 'sid=page', 'https://tube-site.com/video/123');
store.rememberRequestCookies(7, 'cf=a; tok=b', 'https://cdn7.hoster-cdn.net/hls/abc/seg1.ts');
store.rememberRequestCookies(7, 'root=c', 'https://hoster-cdn.net/ping');
console.log(JSON.stringify({
  cdn: store.cookieHeader(7, 'https://cdn7.hoster-cdn.net/hls/abc/index.m3u8'),
  other: store.cookieHeader(7, 'https://x9cdn.net/hls/abc/index.m3u8'),
}));
''', SESSION='tab-session.js')
    assert res['cdn'] == 'cf=a; tok=b; root=c'
    assert res['other'] == ''


def test_fast_server_is_used_only_when_enabled_and_answering():
    res = _node('''
const { pickServer } = await import(__SELECT__);
const calls = [];
const answer = (status) => async (url, init) => {
  calls.push({ url, token: init.headers['X-Clip-Direct-Token'] || '' });
  return { ok: status >= 200 && status < 300, status };
};
const hang = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), 50));
const base = { clipDirectBaseUrl: 'http://nas:8090', apiToken: 'secret', fastServerEnabled: true };
const pick = (patch, fetchImpl) => pickServer({ ...base, ...patch }, { fetchImpl, timeoutMs: 20 });
const up = await pick({ fastServerUrl: 'http://pc-up:8090' }, answer(200));
// same PC again within the cache window: no second probe, even though it would now fail
const cached = await pick({ fastServerUrl: 'http://pc-up:8090' }, answer(500));
const down = await pick({ fastServerUrl: 'http://pc-down:8090' }, hang);
const forbidden = await pick({ fastServerUrl: 'http://pc-401:8090' }, answer(401));
const off = await pick({ fastServerUrl: 'http://pc-off:8090', fastServerEnabled: false }, answer(200));
const same = await pick({ fastServerUrl: 'http://nas:8090/' }, answer(200));
console.log(JSON.stringify({
  up: [up.clipDirectBaseUrl, up.serverRole],
  down: [down.clipDirectBaseUrl, down.serverRole],
  forbidden: forbidden.serverRole,
  off: off.serverRole,
  same: same.serverRole,
  cached: cached.serverRole,
  probes: calls.map((c) => c.url),
  token: calls[0].token,
}));
''', SELECT='server-select.js')
    assert res['up'] == ['http://pc-up:8090/', 'fast']
    assert res['down'] == ['http://nas:8090/', 'main']
    assert res['forbidden'] == 'main'
    assert res['off'] == 'main'
    assert res['same'] == 'main'
    # second call for the same PC within the cache window reuses the first probe
    assert res['cached'] == 'fast'
    assert res['probes'] == ['http://pc-up:8090/api/jobs', 'http://pc-401:8090/api/jobs']
    assert res['token'] == 'secret'


def test_forbidden_segment_is_not_retried_and_stops_the_other_workers():
    res = _node('''
import { createServer } from 'node:http';
const { downloadHlsWindows } = await import(__FETCH__);
const hits = [];
let rejected = false;
const server = createServer((req, res) => {
  hits.push({ url: req.url, late: rejected });
  if (req.url === '/index.m3u8') {
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:4'];
    for (let i = 0; i < 12; i += 1) lines.push('#EXTINF:4,', `seg${i}.ts`);
    lines.push('#EXT-X-ENDLIST', '');
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    res.end(lines.join('\\n'));
  } else if (req.url === '/seg0.ts') {
    res.writeHead(403);
    res.end('forbidden');
  } else {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(Buffer.alloc(1880, 0x47));
    }, 300);
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
let error = '';
try {
  await downloadHlsWindows(`http://127.0.0.1:${server.address().port}/index.m3u8`, [{ start: 0, end: 48 }]);
} catch (err) {
  rejected = true;
  error = err.message;
}
await new Promise((r) => setTimeout(r, 1500));
const seg = hits.filter((h) => h.url !== '/index.m3u8');
console.log(JSON.stringify({
  error,
  forbiddenRequests: seg.filter((h) => h.url === '/seg0.ts').length,
  afterRejection: seg.filter((h) => h.late).length,
  total: seg.length,
}));
server.close();
''', FETCH='hls-browser-fetch.js')
    assert 'HTTP 403' in res['error']
    assert res['forbiddenRequests'] == 1
    assert res['afterRejection'] == 0
    # seg0 plus whatever the other two workers had in flight
    assert res['total'] <= 4
