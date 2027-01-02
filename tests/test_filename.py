"""Output names must stay distinct before the first worker creates a file."""

import os
from concurrent.futures import ThreadPoolExecutor

import pytest

from backend import filename


@pytest.fixture(autouse=True)
def isolate_reservations(monkeypatch):
    monkeypatch.setattr(filename, '_reserved', set())


def test_parallel_mixed_case_title_is_reserved_until_release(tmp_path):
    title = 'Separate renditions'
    with ThreadPoolExecutor(max_workers=4) as workers:
        names = list(workers.map(lambda _: filename.allocate_unique_stem(tmp_path, title), range(4)))
    assert set(names) == {title, title + '-2', title + '-3', title + '-4'}
    for name in names:
        filename.release_stem(tmp_path, name)
    assert filename.allocate_unique_stem(tmp_path, title) == title


def test_existing_names_and_reservations_follow_filesystem_case_rules(tmp_path):
    (tmp_path / 'DEMO.mp4').write_bytes(b'original')
    (tmp_path / 'demo-2.MP4').touch()
    insensitive = os.path.normcase('Demo') == os.path.normcase('DEMO')
    assert filename.allocate_unique_stem(tmp_path, 'Demo') == ('Demo-3' if insensitive else 'Demo')
    assert filename.allocate_unique_stem(tmp_path, 'DEMO') == ('DEMO-4' if insensitive else 'DEMO-2')
    assert (tmp_path / 'DEMO.mp4').read_bytes() == b'original'


def test_reservations_are_scoped_to_output_directory(tmp_path):
    for folder in ('A', 'B'):
        output = tmp_path / folder
        output.mkdir()
        assert filename.allocate_unique_stem(output, 'Demo') == 'Demo'
        assert filename.allocate_unique_stem(output, 'Demo') == 'Demo-2'
