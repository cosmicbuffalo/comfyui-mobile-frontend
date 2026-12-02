import asyncio
from types import SimpleNamespace

import pytest

from mobile_routes_workflows import buffer_userdata_create


@pytest.mark.asyncio
async def test_concurrent_create_only_requests_keep_the_winning_file(tmp_path):
    destination = tmp_path / "saved.json"

    class Request:
        method = "POST"
        query = {"overwrite": "false"}

        def __init__(self, route, body):
            self.match_info = SimpleNamespace(
                route=SimpleNamespace(resource=SimpleNamespace(canonical=route)))
            self.body = body
            self.buffered = False

        async def read(self):
            if not self.buffered:
                await asyncio.sleep(0)
                self.buffered = True
            return self.body

    async def stock_handler(request):
        # Stock checks existence, awaits request.read(), then writes the file
        # synchronously. A cached read returns directly.
        if destination.exists():
            return 409
        destination.write_bytes(await request.read())
        return 200

    bodies = (b'{"nodes": []}', b'{"nodes": [{"id": 1}]}')
    statuses = await asyncio.gather(
        *(buffer_userdata_create(Request(route, body), stock_handler)
          for route, body in zip(("/userdata/{file}", "/api/userdata/{file}"), bodies))
    )

    assert sorted(statuses) == [200, 409]
    assert destination.read_bytes() == bodies[statuses.index(200)]
