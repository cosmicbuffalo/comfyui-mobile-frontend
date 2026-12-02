"""Queue metadata is capped per account and follows its history item out.

The store used to be one pool of 500 entries trimmed by recency across every
account, so any account's runs evicted the others' labels and diffs; an
administrator's Run that the server never accepted was stored with no owner;
and nothing ever removed an entry, so a deleted run's label sat in the pool
until it was pushed out.
"""
import json
import os
import shutil
import threading
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_queue_metadata as qm
import mobile_routes_system as routes

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures", "stores-3.4.4")


def _fill(cache, owner, count, start=0):
    store = qm.load_cache(cache)
    for index in range(start, start + count):
        store["prompts"][f"{owner}-{index}"] = {
            "promptId": f"{owner}-{index}", "createdAt": index, "updatedAt": index,
            "workflowLabel": f"{owner} {index}",
            **({"ownerId": owner} if owner != "none" else {}),
        }
    qm.save_cache(cache, store)


def test_one_accounts_runs_never_evict_anothers(tmp_path):
    cache = str(tmp_path / "queue_metadata.json")
    _fill(cache, "alice", 10)
    for index in range(qm.MAX_ENTRIES + 5):
        qm.upsert_prompt_metadata(cache, f"bob-new-{index}", {"workflowLabel": "b"},
                                  owner_id="bob")
    prompts = qm.get_prompt_metadata(cache)
    assert sum(1 for p in prompts.values() if p.get("ownerId") == "alice") == 10
    bobs = [key for key, p in prompts.items() if p.get("ownerId") == "bob"]
    assert len(bobs) == qm.MAX_ENTRIES
    assert "bob-new-0" not in prompts, "an account's own oldest entries go first"


def test_a_single_user_store_keeps_its_newest_500(tmp_path):
    cache = str(tmp_path / "queue_metadata.json")
    _fill(cache, "none", qm.MAX_ENTRIES)
    qm.upsert_prompt_metadata(cache, "fresh", {"workflowLabel": "x"})
    prompts = qm.get_prompt_metadata(cache)
    assert len(prompts) == qm.MAX_ENTRIES
    assert "fresh" in prompts and "none-0" not in prompts


def test_an_existing_shared_pool_keeps_every_entry_on_its_first_write(tmp_path):
    """A store written by the old global trim already holds at most 500 across
    all accounts; the first write after upgrading must not drop any of them."""
    cache = str(tmp_path / "queue_metadata.json")
    _fill(cache, "alice", 200)
    _fill(cache, "bob", 250)
    _fill(cache, "none", 50)
    qm.upsert_prompt_metadata(cache, "alice-new", {"workflowLabel": "x"}, owner_id="alice")
    prompts = qm.get_prompt_metadata(cache)
    assert len(prompts) == 501


def test_the_released_store_reads_unchanged(tmp_path):
    cache = tmp_path / "queue_metadata_cache.json"
    shutil.copy(os.path.join(FIXTURES, "queue_metadata_cache.json"), cache)
    before = json.loads(cache.read_text())["prompts"]
    qm.upsert_prompt_metadata(str(cache), "p-later", {"workflowLabel": "x"}, owner_id="u1")
    after = qm.get_prompt_metadata(str(cache))
    for key, entry in before.items():
        assert after[key] == entry


# --- routes ------------------------------------------------------------------

class _Queue:
    def __init__(self, history, pending=()):
        self.history = history
        self.queue = list(pending)
        self.currently_running = {}
        self.mutex = threading.RLock()
        self.deleted = []

    def get_history(self, prompt_id=None, max_items=None, offset=-1, map_function=None):
        if prompt_id not in self.history:
            return {}
        entry = self.history[prompt_id]
        return {prompt_id: map_function(entry) if map_function else entry}

    def get_current_queue_volatile(self):
        return list(self.currently_running.values()), list(self.queue)

    def delete_history_item(self, id_to_delete):
        self.deleted.append(id_to_delete)
        self.history.pop(id_to_delete, None)

    def wipe_history(self):
        self.history.clear()


def _owner_of(prompt_tuple):
    if isinstance(prompt_tuple, (list, tuple)) and len(prompt_tuple) > 3:
        extra = prompt_tuple[3]
        if isinstance(extra, dict):
            return extra.get("owner")
    return None


@pytest.fixture
def server_state(tmp_path, monkeypatch):
    import server

    cache = str(tmp_path / "queue_metadata.json")
    monkeypatch.setattr(routes, "QUEUE_METADATA_CACHE_PATH", cache)
    monkeypatch.setattr(routes, "_attribution_cache", {})
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "prompt_owner", _owner_of)
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "boss", "roles": ["admin"]})
    monkeypatch.setattr(routes, "web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(
            status=status, body=json.dumps(body).encode())))
    queue = _Queue({
        "done": {"prompt": (1, "done", {}, {"owner": "boss"}), "outputs": {}},
        "old": {"prompt": (2, "old", {}, {}), "outputs": {}},
    }, pending=[(3, "waiting", {}, {"owner": "boss"})])
    monkeypatch.setattr(server.PromptServer, "instance",
                        SimpleNamespace(prompt_queue=queue), raising=False)
    return SimpleNamespace(cache=cache, queue=queue)


async def _post(handler, payload):
    async def body():
        return payload
    response = await handler(SimpleNamespace(json=body))
    return response.status, json.loads(response.body)


@pytest.mark.asyncio
async def test_a_prompt_the_server_never_accepted_is_not_stored(server_state):
    status, body = await _post(routes.api_queue_metadata_post,
                               {"promptId": "never-sent", "workflowLabel": "x"})
    assert status == 404 and body["error"] == "unknown_prompt"
    assert qm.get_prompt_metadata(server_state.cache) == {}


@pytest.mark.asyncio
async def test_known_prompts_are_stored_with_their_owner(server_state):
    status, body = await _post(routes.api_queue_metadata_post,
                               {"promptId": "waiting", "workflowLabel": "x"})
    assert status == 200 and body["prompt"]["ownerId"] == "boss"


@pytest.mark.asyncio
async def test_a_remap_onto_an_unknown_prompt_is_refused(server_state):
    qm.upsert_prompt_metadata(server_state.cache, "done", {"workflowLabel": "x"},
                              owner_id="boss")
    status, body = await _post(routes.api_queue_metadata_remap,
                               {"oldPromptId": "done", "newPromptId": "never-sent"})
    assert status == 404 and body["error"] == "unknown_prompt"
    assert "done" in qm.get_prompt_metadata(server_state.cache)


@pytest.mark.asyncio
async def test_a_remap_takes_the_new_prompts_owner(server_state):
    server_state.queue.history["again"] = {
        "prompt": (4, "again", {}, {"owner": "boss"}), "outputs": {}}
    qm.upsert_prompt_metadata(server_state.cache, "old", {"workflowLabel": "x"})
    status, body = await _post(routes.api_queue_metadata_remap,
                               {"oldPromptId": "old", "newPromptId": "again"})
    assert status == 200 and body["prompt"]["ownerId"] == "boss"


@pytest.mark.asyncio
async def test_without_accounts_any_prompt_is_stored_as_before(server_state, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    status, _ = await _post(routes.api_queue_metadata_post,
                            {"promptId": "never-sent", "workflowLabel": "x"})
    assert status == 200
    assert "never-sent" in qm.get_prompt_metadata(server_state.cache)


# --- history deletes ---------------------------------------------------------

def test_deleting_history_items_drops_their_entries_in_one_write(server_state, monkeypatch):
    for pid in ("done", "old", "waiting"):
        qm.upsert_prompt_metadata(server_state.cache, pid, {"workflowLabel": pid})
    saves = []
    original = qm.save_cache
    monkeypatch.setattr(qm, "save_cache", lambda *a: saves.append(1) or original(*a))
    follower = qm.follow_history_deletes(server_state.queue, server_state.cache)
    assert qm.follow_history_deletes(server_state.queue, server_state.cache) is follower
    # Stock's POST /history deletes one id at a time.
    server_state.queue.delete_history_item("done")
    server_state.queue.delete_history_item("old")
    follower.flush()
    assert server_state.queue.deleted == ["done", "old"], "the real delete still runs"
    assert set(qm.get_prompt_metadata(server_state.cache)) == {"waiting"}
    assert len(saves) == 1


def test_a_history_wipe_keeps_only_the_jobs_still_queued(server_state):
    for pid in ("done", "old", "waiting"):
        qm.upsert_prompt_metadata(server_state.cache, pid, {"workflowLabel": pid})
    follower = qm.follow_history_deletes(server_state.queue, server_state.cache)
    server_state.queue.wipe_history()
    follower.flush()
    assert set(qm.get_prompt_metadata(server_state.cache)) == {"waiting"}


def test_a_job_that_finishes_before_the_flush_keeps_its_metadata(server_state):
    qm.upsert_prompt_metadata(server_state.cache, "waiting", {"workflowLabel": "x"})
    follower = qm.follow_history_deletes(server_state.queue, server_state.cache)
    server_state.queue.wipe_history()
    # It leaves the queue for history after the wipe, before the flush.
    server_state.queue.queue.clear()
    follower.flush()
    assert set(qm.get_prompt_metadata(server_state.cache)) == {"waiting"}


def test_the_drop_happens_off_the_calling_thread(server_state):
    qm.upsert_prompt_metadata(server_state.cache, "done", {"workflowLabel": "x"})
    follower = qm.follow_history_deletes(server_state.queue, server_state.cache)
    server_state.queue.delete_history_item("done")
    # Nothing written on the caller's thread (the event loop, in the server).
    assert "done" in qm.get_prompt_metadata(server_state.cache)
    timer = follower._timer
    assert timer is not None
    timer.join(2)
    assert qm.get_prompt_metadata(server_state.cache) == {}


def test_an_update_with_no_owner_keeps_the_stored_owner(tmp_path):
    import mobile_queue_metadata as qm

    path = str(tmp_path / "queue_metadata.json")
    qm.upsert_prompt_metadata(path, "p1", {"promptId": "p1"}, owner_id="v1")
    # The auth node could not name an owner this time.
    entry = qm.upsert_prompt_metadata(path, "p1", {"promptId": "p1"}, owner_id=None)
    assert entry["ownerId"] == "v1"
    assert qm.load_cache(path)["prompts"]["p1"]["ownerId"] == "v1"
