"""`json_errors` answers an exception escaping a handler as a JSON 500."""
from types import SimpleNamespace

import pytest

from mobile_common import json_errors
from mobile_file_state import DamagedStore


@pytest.fixture(autouse=True)
def stub_web(monkeypatch):
    monkeypatch.setattr("mobile_common.web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=body)))


@pytest.mark.asyncio
async def test_a_raised_error_becomes_a_500_and_its_text_only_reaches_the_log(caplog):
    @json_errors
    async def handler(request):
        open("/no/such/folder/file.png")

    response = await handler(None)
    assert response.status == 500
    assert response.body == {"error": "internal_error"}
    assert "/no/such/folder/file.png" in caplog.text


@pytest.mark.asyncio
async def test_a_damaged_store_keeps_its_message():
    @json_errors
    async def handler(request):
        raise DamagedStore("/some/folder/file_state.json")

    response = await handler(None)
    assert response.status == 500
    assert "file_state.json" in response.body["error"]
    assert "/some/folder" not in response.body["error"]


@pytest.mark.asyncio
async def test_a_returned_response_passes_through_and_the_name_is_kept():
    @json_errors
    async def api_thing(request):
        return request

    assert await api_thing("answer") == "answer"
    assert api_thing.__name__ == "api_thing"
