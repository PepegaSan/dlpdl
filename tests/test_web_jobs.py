"""Job API regressions using browser uploads and loopback-only media."""

import asyncio
import json
import os
import tomllib
from pathlib import Path
from urllib.request import urlopen

import pytest
from aiohttp.test_utils import TestClient, TestServer
from conftest import needs_ffmpeg, probe

from backend import __version__


def test_project_extension_and_dashboard_share_the_release():
    root = Path(__file__).resolve().parents[1]
    version = tomllib.loads((root / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
    manifest = json.loads((root / 'extension/manifest.json').read_text(encoding='utf-8'))
    assert manifest['version'] == version == __version__
    html = (root / 'ui/index.html').read_text(encoding='utf-8')
    assert f'src="/app.js?v={version}"' in html
    assert f'href="/style.css?v={version}"' in html


@pytest.fixture(scope='module')
def web_api(tmp_path_factory):
    # Importing main immediately creates a runner and purges orphaned files.
    root = tmp_path_factory.mktemp('web-api')
    with pytest.MonkeyPatch.context() as env:
        env.setenv('DOWNLOAD_DIR', str(root / 'downloads'))
        env.setenv('TEMP_DIR', str(root / 'temp'))
        env.setenv('CLIP_DIRECT_TOKEN', '')
        from backend import main

    return main


@pytest.fixture
def api(web_api, tmp_path, monkeypatch):
    # Isolate requests without starting a reaper thread for every test.
    monkeypatch.setattr(web_api.runner, '_jobs', {})
    monkeypatch.setattr(web_api.runner, 'download_dir', str(tmp_path))
    return web_api


def run_api(api, check):
    async def run():
        async with TestClient(TestServer(api.create_app())) as client:
            await check(client)

    asyncio.run(run())


def payload(**options):
    return {'url': 'https://media.example/clip.m3u8', 'browser_fetch': True, **options}


async def create(client, **options):
    response = await client.post('/api/jobs', json=payload(**options))
    assert response.status == 200
    return (await response.json())['id']


def finish(api, job_id, path):
    # Simulate the final worker update; all API requests use the real runner.
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b'finished clip')
    api.runner._update(job_id, status='ready', filename=path.name, filepath=str(path), progress=1.0)


@pytest.mark.parametrize('target', ['browser', 'nas'])
def test_ready_job_can_be_downloaded_then_dismissed_without_deleting_file(api, tmp_path, target):
    async def check(client):
        job_id = await create(client, save_target=target, folder='clips', page_title='Demo',
                              clip_start='00:01.25', clip_end='00:04')
        folder = 'clips' if target == 'nas' else ''
        assert api.runner._jobs[job_id].spec.folder == folder
        path = tmp_path / folder / 'output.mp4'
        finish(api, job_id, path)
        url = f'/api/jobs/{job_id}'
        listing = await (await client.get('/api/jobs')).json()
        assert listing['can_dismiss'] is True
        assert listing['version'] == __version__
        job, = listing['jobs']
        assert job['save_target'] == target
        assert job['page_title'] == 'Demo'
        assert (job['clip_start'], job['clip_end']) == (1.25, 4)
        assert job['downloadable'] is True
        async with client.get(url + '/file') as response:
            assert response.status == 200
            assert await response.read() == b'finished clip'
        assert (await client.post(url + '/dismiss', json={})).status == 200
        assert (await client.get(url)).status == 404
        assert (await client.post(url + '/dismiss', json={})).status == 404
        assert path.read_bytes() == b'finished clip'

    run_api(api, check)


@pytest.mark.parametrize('status', ['pending', 'running'])
def test_dismiss_refuses_active_jobs_without_cancelling(api, status):
    async def check(client):
        job_id = await create(client)
        api.runner._update(job_id, status=status)
        url = f'/api/jobs/{job_id}'
        assert (await client.post(url + '/dismiss', json={})).status == 409
        assert (await (await client.get(url)).json())['status'] == status
        assert (await client.post(url + '/cancel', json={})).status == 200
        assert (await client.post(url + '/dismiss', json={})).status == 200

    run_api(api, check)


def test_delete_io_error_keeps_file_and_job_for_retry(api, tmp_path, monkeypatch):
    path = tmp_path / 'busy.mp4'
    remove = os.remove

    def busy_file(name, **kwargs):
        if Path(name) == path:
            raise PermissionError('file in use')
        return remove(name, **kwargs)

    async def check(client):
        job_id = await create(client)
        url = f'/api/jobs/{job_id}'
        finish(api, job_id, path)
        with monkeypatch.context() as patch:
            patch.setattr(os, 'remove', busy_file)
            response = await client.delete(url)
            assert response.status == 409
            assert (await response.json())['error']
        assert path.is_file()
        assert (await (await client.get(url)).json())['downloadable'] is True
        assert (await client.delete(url)).status == 200
        assert not path.exists()
        assert (await client.get(url)).status == 404

    run_api(api, check)


def test_missing_nas_output_never_falls_back_to_unrelated_root_file(api, tmp_path):
    async def check(client):
        job_id = await create(client, save_target='nas', folder='clips')
        url = f'/api/jobs/{job_id}'
        missing = tmp_path / 'clips' / 'same.mp4'
        finish(api, job_id, missing)
        missing.unlink()
        unrelated = tmp_path / missing.name
        unrelated.write_bytes(b'other clip')
        assert (await (await client.get(url)).json())['downloadable'] is False
        assert (await client.get(url + '/file')).status == 404
        assert (await client.delete(url)).status == 200
        assert unrelated.read_bytes() == b'other clip'

    run_api(api, check)


@pytest.mark.parametrize('invalid', [
    {'clip_start': -1},
    {'clip_end': True},
    {'clip_start': float('nan')},
    {'clip_end': float('inf')},
    {'clip_start': '9' * 400 + 'h'},
    {'clip_start': '00:' + '9' * 400},
    {'clip_start': '00:02', 'clip_end': 2},
    {'clips': [{'start': 0, 'end': 5}, {'start': 7, 'end': 6}]},
    {'clips': [{'start': float('nan'), 'end': 5}]},
    {'url': 123},
    {'url': 'file:///tmp/clip.mp4'},
    {'url': 'http:///no-host'},
    {'url': 'https://[broken'},
    {'url': 'https://media.example:0/video'},
    {'url': 'https://media.example:99999/video'},
])
def test_invalid_times_and_urls_are_rejected_without_creating_jobs(api, invalid):
    async def check(client):
        response = await client.post('/api/jobs', json=payload(**invalid))
        assert response.status == 400
        assert (await response.json())['error']
        assert (await (await client.get('/api/jobs')).json())['jobs'] == []

    run_api(api, check)


async def wait_for_result(client, url):
    async with asyncio.timeout(30):
        while True:
            job = await (await client.get(url)).json()
            if job['status'] == 'ready' or job['has_diagnose']:
                return job
            await asyncio.sleep(0.05)


@needs_ffmpeg
@pytest.mark.parametrize('tracks,requested,expected', [
    (['audio'], 'video', None),
    (['audio', 'audio'], 'video', None),
    (['video', 'audio'], 'video', None),
    (['audio'], 'audio', {'audio'}),
    (['video'], 'video', {'video', 'audio'}),
])
def test_browser_ingest_checks_video_and_keeps_intentional_audio(
    api, tmp_path, hls_server, tracks, requested, expected,
):
    # Real AAC-only TS from the separate audio rendition. No hint in the job URL.
    def window(track):
        folder = 'separate_audio/stream_1' if track == 'audio' else 'ts'
        data = bytearray()
        for i in range(2):
            with urlopen(f'{hls_server}/plain/{folder}/seg_{i:03}.ts', timeout=5) as response:
                data.extend(response.read())
        return data

    chunks = [window(track) for track in tracks]
    original = tmp_path / 'Demo.mp4'
    original.write_bytes(b'existing file')

    async def check(client):
        job_id = await create(
            client, page_title='Demo', download_type=requested, clip_encode_mode='exact',
            post_render=True, merge_clips=len(tracks) > 1,
            clips=[{'start': i * 4 + 1, 'end': i * 4 + 3} for i in range(len(tracks))],
        )
        url = f'/api/jobs/{job_id}'
        parts = ';'.join(f'{4 * i}:{len(chunk)}' for i, chunk in enumerate(chunks))
        response = await client.post(url + '/ingest', params={'parts': parts, 'timeline_start': '0'},
                                     data=b''.join(chunks))
        assert response.status == 202
        job = await wait_for_result(client, url)
        assert job['download_type'] == requested
        if expected is None:
            assert job['status'] == 'error' and not job['downloadable']
            assert 'Videospur' in job['error'] and 'Master-Playlist' in job['error']
            if tracks == ['video', 'audio']:
                assert 'Teil 2' in job['error']
            assert (await client.get(url + '/file')).status == 404
        else:
            assert job['status'] == 'ready' and job['downloadable'], job
            assert probe(str(tmp_path / job['filename']))[1] == expected
        assert original.read_bytes() == b'existing file'

    run_api(api, check)


@needs_ffmpeg
def test_browser_merge_with_hour_boundary_and_aligned_second_part(api, tmp_path, hls_server):
    def segments(count):
        chunks = []
        for i in range(count):
            with urlopen(f'{hls_server}/plain/ts/seg_{i:03}.ts', timeout=5) as response:
                chunks.append(response.read())
        return b''.join(chunks)

    a, b = segments(2), segments(1)

    async def check(client):
        job_id = await create(
            client, merge_clips=True, clip_encode_mode='exact', post_render=True,
            clips=[{'start': '59:59', 'end': '1:00:02'}, {'start': '1:05:24', 'end': '1:05:26'}],
        )
        url = f'/api/jobs/{job_id}'
        response = await client.post(url + '/ingest', data=a + b, params={
            'parts': f'3598:{len(a)};3924:{len(b)}', 'timeline_start': '3598',
        })
        assert response.status == 202
        job = await wait_for_result(client, url)
        assert job['status'] == 'ready', job
        assert job['clip_ranges'] == [[3599, 3602], [3924, 3926]]
        duration, kinds = probe(str(tmp_path / job['filename']))
        assert kinds == {'video', 'audio'} and abs(duration - 5) < 0.3

    run_api(api, check)


@needs_ffmpeg
def test_server_hls_audio_rendition_is_not_a_video_by_default(api, hls_server):
    async def check(client):
        job_id = await create(
            client, url=hls_server + '/plain/separate_audio/stream_1/media.m3u8',
            browser_fetch=False, clip_start=1, clip_end=5,
        )
        job = await wait_for_result(client, f'/api/jobs/{job_id}')
        assert job['download_type'] == 'video'
        assert job['status'] == 'error' and not job['downloadable'], job
        assert 'Videospur' in job['error'], job

    run_api(api, check)
