import sys
import os

# Add the project root to sys.path so tests can import file_utils directly
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# The tests dir too, so helper modules beside the tests (auth_personas) import
# by name whether pytest is run from the repo root or from tests/.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


import pytest


@pytest.fixture
def persona(request, monkeypatch):
    """The auth node in one of `auth_personas.PERSONAS` states.

    Parameterise with `@pytest.mark.parametrize('persona', PERSONAS,
    indirect=True)` to run one assertion against every kind of viewer, which
    is the shape most of the access-control bugs in this integration needed to
    be caught.
    """
    import auth_personas

    return auth_personas.install(request.param, monkeypatch)


@pytest.fixture(autouse=True)
def _forget_resolved_auth_node():
    """Never let one test's auth node leak into the next.

    `mobile_auth._resolve()` memoises, so a persona installed by one test would
    otherwise answer for every test after it in the same process.
    """
    import mobile_auth

    mobile_auth.reset_cache()
    yield
    mobile_auth.reset_cache()

