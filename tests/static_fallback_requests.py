"""Run by test_static_fallback_server in its own interpreter, where aiohttp is
the real package: prints what each path is answered with."""
import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from unittest import mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

# ComfyUI's own modules are not importable outside a ComfyUI process.
for name in ('server', 'folder_paths'):
    sys.modules.setdefault(name, mock.MagicMock())

import mobile_static

mobile_static._mobile_telemetry = None


async def main(paths):
    app = web.Application()
    app.router.add_get('/mobile/{tail:.*}', mobile_static.serve_index)
    answers = {}
    async with TestClient(TestServer(app)) as client:
        for path in paths:
            response = await client.get(path, allow_redirects=False)
            answers[path] = [response.status, response.headers.get('Location')]
    print(json.dumps(answers))


asyncio.run(main(sys.argv[1:]))
