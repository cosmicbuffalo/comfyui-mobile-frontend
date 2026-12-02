"""`json_errors` answers an exception escaping a handler as a JSON 500."""
from types import SimpleNamespace

import pytest

from mobile_common import json_errors


@pytest.fixture(autouse=True)
def stub_web(monkeypatch):
    monkeypatch.setattr("mobile_common.web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=body)))


@pytest.mark.asyncio
async def test_a_raised_error_becomes_a_500_with_its_message():
    @json_errors
    async def handler(request):
        raise ValueError("boom")

    response = await handler(None)
    assert response.status == 500
    assert response.body == {"error": "boom"}


@pytest.mark.asyncio
async def test_a_returned_response_passes_through_and_the_name_is_kept():
    @json_errors
    async def api_thing(request):
        return request

    assert await api_thing("answer") == "answer"
    assert api_thing.__name__ == "api_thing"
