"""The asset fallback's redirect as a browser receives it: through a real
aiohttp server, since the Location header is rewritten on the way out. The
suite stubs aiohttp, so the server runs in its own interpreter."""
import json
import os
import subprocess
import sys

import pytest

HOSTILE = [
    '/mobile//host.example/x.js',
    '/mobile/%09/host.example/x.js',
    '/mobile/%0d/host.example/x.js',
    '/mobile/%0a/host.example/x.js',
    '/mobile/%20/host.example/x.js',
    '/mobile/%5C/host.example/x.js',
    '/mobile/%5C%5Chost.example/x.js',
    '/mobile/%2F%2Fhost.example/x.js',
    '/mobile/%09%2F%09/host.example/x.js',
]
KEPT = {
    '/mobile/lib/x.js?v=2': '/lib/x.js?v=2',
    '/mobile/sp%20ace.js': '/sp%20ace.js',
    '/mobile/a%3Fb.js': '/a%3Fb.js',
    '/mobile/a%23b.js': '/a%23b.js',
}


@pytest.fixture(scope='module')
def answers():
    if subprocess.run([sys.executable, '-c', 'import aiohttp.test_utils'], capture_output=True).returncode:
        pytest.skip('aiohttp is not installed')
    script = os.path.join(os.path.dirname(__file__), 'static_fallback_requests.py')
    run = subprocess.run([sys.executable, script, *HOSTILE, *KEPT], capture_output=True, text=True, check=True)
    return json.loads(run.stdout.strip().splitlines()[-1])


@pytest.mark.parametrize('path', HOSTILE)
def test_the_redirect_never_names_another_host(path, answers):
    status, location = answers[path]
    if status == 307:
        assert location.startswith('/') and not location.startswith(('//', '/\\'))
    else:
        assert status == 404 and location is None


@pytest.mark.parametrize('path', KEPT)
def test_the_redirect_keeps_the_file_name_encoded(path, answers):
    assert answers[path] == [307, KEPT[path]]
