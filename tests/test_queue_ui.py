"""Exercise the actual queue UI against synthetic jobs, without a live backend."""

from pathlib import Path
from urllib.parse import urlsplit

import pytest

pw = pytest.importorskip('playwright.sync_api')
UI = Path(__file__).resolve().parents[1] / 'ui'


def test_clear_list_confirms_a_snapshot_and_keeps_failed_deletes():
    jobs = {}
    requests = []

    def add(key, status='ready'):
        jobs[key] = dict(id=key, page_title=key, url='https://media.example/video',
                         status=status, created_at=len(jobs) + 1, downloadable=status == 'ready',
                         filename=key + '.mp4' if status == 'ready' else None)

    def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname != 'queue.test':
            return route.abort()
        if url.path == '/api/jobs':
            return route.fulfill(json={'jobs': list(jobs.values()), 'can_dismiss': True})
        if url.path.startswith('/api/jobs/'):
            key = url.path.split('/')[3]
            requests.append((route.request.method, url.path))
            if key == 'locked' and route.request.method == 'DELETE':
                return route.fulfill(status=409, json={'error': 'locked'})
            jobs.pop(key)
            return route.fulfill(json={'ok': True})
        file = (UI / (url.path.lstrip('/') or 'index.html')).resolve()
        if file.is_relative_to(UI) and file.is_file():
            return route.fulfill(path=file)
        return route.abort()

    for key in ('visible', 'hidden', 'locked'):
        add(key)
    add('active', 'running')
    add('pending', 'pending')
    add('failed', 'error')
    with pw.sync_playwright() as playwright:
        if not Path(playwright.chromium.executable_path).exists():
            pytest.skip('local Chromium unavailable')
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page()
        page.route('**/*', serve)
        page.add_init_script("localStorage.setItem('clipDirectAutoDownload', 'false')")
        page.goto('http://queue.test/')
        choice = page.locator('#deleteFile')
        page.locator('[data-id="visible"] .delete').click()
        pw.expect(choice).to_be_checked()
        choice.uncheck()
        page.locator('#removeDialog [data-close]').click()
        assert not requests

        page.locator('#query').fill('visible')
        page.locator('#clearList').click()
        pw.expect(choice).to_be_checked()
        pw.expect(page.locator('#removeName')).to_have_text('4 entries · 3 server files')
        pw.expect(page.locator('#removeScope')).to_contain_text('Hidden entries')
        add('active')  # finishes after confirmation opens
        add('new')
        jobs['new']['page_title'] = 'visible later'
        page.evaluate("window.dispatchEvent(new Event('online'))")
        pw.expect(page.locator('[data-id="new"]')).to_have_count(1)
        page.locator('#confirmRemove').click()
        pw.expect(page.locator('#actionError')).to_contain_text('1 of 4')
        assert sorted(requests) == [
            ('DELETE', '/api/jobs/hidden'), ('DELETE', '/api/jobs/locked'),
            ('DELETE', '/api/jobs/visible'), ('POST', '/api/jobs/failed/dismiss'),
        ]
        assert set(jobs) == {'active', 'new', 'locked', 'pending'}

        requests.clear()
        pw.expect(page.locator('#jobs article')).to_have_count(4)
        page.locator('#clearList').click()
        choice.uncheck()
        page.locator('#confirmRemove').click()
        pw.expect(page.locator('#jobs article')).to_have_count(1)
        pw.expect(page.locator('#clearList')).to_be_disabled()
        assert len(requests) == 3 and all(path.endswith('/dismiss') for _, path in requests)
        assert set(jobs) == {'pending'}
        browser.close()


def test_download_tab_updates_when_idle_and_keeps_a_draft():
    html = (UI / 'index.html').read_text(encoding='utf-8')

    def serve(route):
        url = urlsplit(route.request.url)
        if url.hostname != 'queue.test':
            return route.abort()
        if url.path == '/api/jobs':
            return route.fulfill(json={'jobs': [], 'can_dismiss': True})
        if url.path in ('/', '/index.html'):
            return route.fulfill(body=html, content_type='text/html')
        file = (UI / url.path.lstrip('/')).resolve()
        if file.is_relative_to(UI) and file.is_file():
            return route.fulfill(path=file)
        return route.abort()

    with pw.sync_playwright() as playwright:
        if not Path(playwright.chromium.executable_path).exists():
            pytest.skip('local Chromium unavailable')
        browser = playwright.chromium.launch(headless=True)
        page = browser.new_page()
        page.route('**/*', serve)
        page.goto('http://queue.test/')
        pw.expect(page.locator('#newJob')).to_be_enabled()
        old = page.locator('#uiVersion').inner_text()
        assert old and old != '99.0.0'
        html = html.replace(f'?v={old}', '?v=99.0.0')
        page.locator('#newJob').click()
        page.locator('#url').fill('https://video.example/draft')
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        pw.expect(page.locator('#url')).to_have_value('https://video.example/draft')
        page.locator('#url').clear()
        page.keyboard.press('Escape')
        page.locator('#refresh').click()
        pw.expect(page.locator('#uiVersion')).to_have_text('99.0.0')
        pw.expect(page.locator('#clearList')).to_be_visible()
        browser.close()
