"""Job API regressions. Use browser-fetch jobs so the tests never start a downloader."""

import asyncio
import os
from pathlib import Path

import pytest
from aiohttp.test_utils import TestClient, TestServer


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
