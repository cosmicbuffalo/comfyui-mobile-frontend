"""Queue-metadata scoping on multiuser servers.

The cache is keyed by opaque prompt ids with no per-entry owner, so the
routes must attribute each id through ComfyUI history/queue before serving
or mutating it. Standalone servers keep the old behavior.
"""
import copy
import json
import threading
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_queue_metadata as qm
import mobile_routes_system as routes


def _owner_of(prompt_tuple):
    if isinstance(prompt_tuple, (list, tuple)) and len(prompt_tuple) > 3:
        extra = prompt_tuple[3]
        if isinstance(extra, dict):
            return extra.get("owner")
    return None


class _FakeQueue:
    """The PromptQueue surface the owner lookup reads, with stock semantics.

    `get_current_queue` deep-copies every pending prompt under the queue
    mutex in ComfyUI; it is counted so a test can prove it is never used.
    """

    def __init__(self, history, pending=()):
        self.history = history
        self.queue = list(pending)
        self.currently_running = {}
        self.deep_copies = 0
        self.volatile_reads = 0

    def get_history(self, prompt_id=None, max_items=None, offset=-1,
                    map_function=None):
        if prompt_id not in self.history:
            return {}
        entry = self.history[prompt_id]
        return {prompt_id: map_function(entry) if map_function
                else copy.deepcopy(entry)}

    def get_current_queue(self):
        self.deep_copies += 1
        return list(self.currently_running.values()), copy.deepcopy(self.queue)

    def get_current_queue_volatile(self):
        self.volatile_reads += 1
        return list(self.currently_running.values()), list(self.queue)


@pytest.fixture
def scoped(tmp_path, monkeypatch):
    import server

    cache = str(tmp_path / "queue_metadata.json")
    monkeypatch.setattr(routes, "QUEUE_METADATA_CACHE_PATH", cache)
    # The attribution memo outlives a request on purpose; not a test though.
    monkeypatch.setattr(routes, "_attribution_cache", {})
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "prompt_owner", _owner_of)
    viewer = {"id": "v1", "roles": ["public"]}
    monkeypatch.setattr(mobile_auth, "current_user", lambda: viewer)
    monkeypatch.setattr(
        routes, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))
    history = {
        "mine": {"prompt": (1, "mine", {}, {"owner": "v1"}),
                 "outputs": {}},
        "theirs": {"prompt": (2, "theirs", {}, {"owner": "v2"}),
                   "outputs": {}},
    }
    queue = _FakeQueue(history)
    monkeypatch.setattr(server.PromptServer, "instance",
                        SimpleNamespace(prompt_queue=queue), raising=False)
    qm.upsert_prompt_metadata(cache, "mine", {"workflowLabel": "mine"})
    qm.upsert_prompt_metadata(cache, "theirs", {"workflowLabel": "theirs"})
    return cache, viewer


def _query(**kwargs):
    params = dict(kwargs)

    class Query(dict):
        def getall(self, key, default=None):
            value = self.get(key, default)
            if isinstance(value, list):
                return value
            return default if value is None else [value]

    return SimpleNamespace(query=Query(params))


@pytest.mark.asyncio
async def test_get_serves_only_the_viewer_own_prompts(scoped):
    response = await routes.api_queue_metadata_get(_query())
    assert response.status == 200
    prompts = json.loads(response.body)["prompts"]
    assert set(prompts) == {"mine"}


@pytest.mark.asyncio
async def test_get_denies_unattributable_ids(scoped):
    response = await routes.api_queue_metadata_get(_query(ids="ghost"))
    assert response.status == 200
    assert json.loads(response.body)["prompts"] == {}


@pytest.mark.asyncio
async def test_post_to_foreign_prompt_is_forbidden(scoped):
    async def body():
        return {"promptId": "theirs", "workflowLabel": "defaced"}

    response = await routes.api_queue_metadata_post(SimpleNamespace(json=body))
    assert response.status == 403


@pytest.mark.asyncio
async def test_post_to_own_prompt_still_works(scoped):
    async def body():
        return {"promptId": "mine", "workflowLabel": "renamed"}

    response = await routes.api_queue_metadata_post(SimpleNamespace(json=body))
    assert response.status == 200
    assert json.loads(response.body)["prompt"]["workflowLabel"] == "renamed"


@pytest.mark.asyncio
async def test_remap_of_foreign_prompt_is_forbidden(scoped):
    async def body():
        return {"oldPromptId": "theirs", "newPromptId": "mine2"}

    response = await routes.api_queue_metadata_remap(SimpleNamespace(json=body))
    assert response.status == 403


@pytest.mark.asyncio
async def test_remap_onto_a_foreign_prompt_is_forbidden(scoped):
    """A remap writes its destination, so the destination needs the check too.

    Authorizing only the id being moved *from* let a viewer drop their own
    metadata onto someone else's prompt, overwriting the entry that prompt's
    real owner would read back.
    """
    cache, _ = scoped

    async def body():
        return {"oldPromptId": "mine", "newPromptId": "theirs"}

    response = await routes.api_queue_metadata_remap(SimpleNamespace(json=body))
    assert response.status == 403
    prompts = qm.get_prompt_metadata(cache)
    assert prompts["theirs"]["workflowLabel"] == "theirs"  # untouched
    assert "mine" in prompts  # and the source was not consumed


@pytest.mark.asyncio
async def test_remap_between_your_own_prompts_still_works(scoped, monkeypatch):
    """The real caller: a lost job is re-queued and its metadata follows."""
    import server

    inst = server.PromptServer.instance
    inst.prompt_queue.history["mine2"] = {
        "prompt": (3, "mine2", {}, {"owner": "v1"}), "outputs": {}}

    async def body():
        return {"oldPromptId": "mine", "newPromptId": "mine2"}

    response = await routes.api_queue_metadata_remap(SimpleNamespace(json=body))
    assert response.status == 200
    assert json.loads(response.body)["prompt"]["promptId"] == "mine2"


@pytest.mark.asyncio
async def test_admins_keep_full_access(scoped, monkeypatch):
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "boss", "roles": ["admin"]})
    response = await routes.api_queue_metadata_get(_query())
    assert response.status == 200
    assert set(json.loads(response.body)["prompts"]) == {"mine", "theirs"}


# --- queue-item attribution ------------------------------------------------

OUTPUT_HISTORY = {
    "pub": {
        "prompt": (1, "pub", {}, {"owner": "v1"}),
        "outputs": {"7": {"images": [
            {"filename": "p.png", "subfolder": "", "type": "output"}]}},
    },
}


@pytest.fixture
def attributed(tmp_path, monkeypatch):
    import server

    cache = str(tmp_path / "queue_metadata.json")
    monkeypatch.setattr(routes, "QUEUE_METADATA_CACHE_PATH", cache)
    monkeypatch.setattr(routes, "_attribution_cache", {})
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "prompt_owner", _owner_of)
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "boss", "roles": ["admin"]})
    monkeypatch.setattr(
        routes, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))
    history = {k: dict(v) for k, v in OUTPUT_HISTORY.items()}
    queue = _FakeQueue(history)
    monkeypatch.setattr(server.PromptServer, "instance",
                        SimpleNamespace(prompt_queue=queue), raising=False)
    qm.upsert_prompt_metadata(cache, "pub", {"workflowLabel": "pub"})
    return cache


def _badges(mapping):
    def fake(path, user=None):
        return dict(mapping.get(path, {"globe": False, "avatarUserId": None}))
    return fake


@pytest.mark.asyncio
async def test_attribution_reports_owner_and_publish_persona(
        attributed, tmp_path, monkeypatch):
    import folder_paths

    out_dir = tmp_path / "output"
    out_dir.mkdir()
    (out_dir / "p.png").write_bytes(b"png")
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    monkeypatch.setattr(mobile_auth, "badge_for_file", _badges({
        str(out_dir / "p.png"): {"globe": True, "avatarUserId": "persona"}}))
    response = await routes.api_queue_metadata_get(_query(ids="pub"))
    assert response.status == 200
    attribution = json.loads(response.body)["attribution"]
    assert attribution["pub"] == {"ownerId": "v1", "publishedAsUserId": "persona"}


@pytest.mark.asyncio
async def test_attribution_has_no_persona_when_unpublished(
        attributed, tmp_path, monkeypatch):
    import folder_paths

    out_dir = tmp_path / "output"
    out_dir.mkdir()
    (out_dir / "p.png").write_bytes(b"png")
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    monkeypatch.setattr(mobile_auth, "badge_for_file", _badges({}))
    response = await routes.api_queue_metadata_get(_query(ids="pub"))
    attribution = json.loads(response.body)["attribution"]
    assert attribution["pub"] == {"ownerId": "v1", "publishedAsUserId": None}


@pytest.mark.asyncio
async def test_attribution_omitted_standalone(attributed, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    response = await routes.api_queue_metadata_get(_query(ids="pub"))
    assert response.status == 200
    assert "attribution" not in json.loads(response.body)


@pytest.mark.asyncio
async def test_attribution_is_scoped_like_the_metadata_it_rides_with(scoped):
    """A non-admin is attributed only what they may already see.

    The decided queue contract is that a non-admin never sees a foreign queue
    item — the auth node's queue/history filters drop them — so there is no
    foreign card to mark here. Answering "who owns this id?" for an id the
    viewer cannot otherwise see would only turn a leaked prompt id into an
    identity, so attribution follows the metadata scoping instead of widening
    past it.
    """
    response = await routes.api_queue_metadata_get(
        _query(prompt_id=["mine", "theirs"]))
    assert response.status == 200
    body = json.loads(response.body)
    assert set(body["prompts"]) == {"mine"}
    assert body["attribution"] == {
        "mine": {"ownerId": "v1", "publishedAsUserId": None},
    }


@pytest.mark.asyncio
async def test_admins_are_attributed_every_prompt_they_can_see(scoped, monkeypatch):
    """Admins are who the mark is for: they do see foreign queue items."""
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "boss", "roles": ["admin"]})
    response = await routes.api_queue_metadata_get(_query())
    body = json.loads(response.body)
    assert set(body["prompts"]) == {"mine", "theirs"}
    assert body["attribution"] == {
        "mine": {"ownerId": "v1", "publishedAsUserId": None},
        "theirs": {"ownerId": "v2", "publishedAsUserId": None},
    }


@pytest.mark.asyncio
async def test_unknown_ids_are_not_attributed(scoped):
    response = await routes.api_queue_metadata_get(_query(prompt_id=["ghost"]))
    body = json.loads(response.body)
    assert body["prompts"] == {}
    # No entry at all, rather than an entry owned by nobody: an id the store
    # does not hold is not something to answer questions about.
    assert body["attribution"] == {}


@pytest.mark.asyncio
async def test_attribution_is_memoized_per_prompt(
        attributed, tmp_path, monkeypatch):
    """One badge computation per prompt id, not one per poll.

    badge_for_file content-hashes the output file, and the panel refetches on
    every queue change — ownership and publish personas are written once, so
    the second request must be answered from the memo.
    """
    import folder_paths

    out_dir = tmp_path / "output"
    out_dir.mkdir()
    (out_dir / "p.png").write_bytes(b"png")
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    calls = []

    def counting_badge(path, user=None):
        calls.append(path)
        return {"globe": True, "avatarUserId": "persona"}

    monkeypatch.setattr(mobile_auth, "badge_for_file", counting_badge)
    first = await routes.api_queue_metadata_get(_query(ids="pub"))
    second = await routes.api_queue_metadata_get(_query(ids="pub"))
    assert json.loads(first.body)["attribution"] == \
        json.loads(second.body)["attribution"]
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_a_publish_after_the_first_attribution_shows_once_the_entry_ages_out(
        attributed, tmp_path, monkeypatch):
    """Publishing happens in the auth node, which tells this module nothing,
    so a memoized entry lives a short while rather than until a clear."""
    import folder_paths

    out_dir = tmp_path / "output"
    out_dir.mkdir()
    (out_dir / "p.png").write_bytes(b"png")
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    now = [1000.0]
    monkeypatch.setattr(routes, "_clock", lambda: now[0])
    badge = {"globe": False}
    monkeypatch.setattr(mobile_auth, "badge_for_file",
                        lambda path, user=None: dict(badge))
    first = json.loads((await routes.api_queue_metadata_get(_query(ids="pub"))).body)
    assert first["attribution"]["pub"]["publishedAsUserId"] is None
    badge.update(globe=True, avatarUserId="persona")
    now[0] += routes._ATTRIBUTION_TTL_SECONDS + 1
    later = json.loads((await routes.api_queue_metadata_get(_query(ids="pub"))).body)
    assert later["attribution"]["pub"]["publishedAsUserId"] == "persona"


def test_a_total_miss_is_not_memoized(scoped):
    """An id in neither queue nor history can be the running-to-history
    handoff race; memoizing that miss would pin the card unattributed until
    the next bounded clear."""
    result = routes._prompt_attribution("ghost", {})
    assert result == {"ownerId": None, "publishedAsUserId": None}
    assert "ghost" not in routes._attribution_cache


def test_the_memo_clears_instead_of_growing_without_bound(scoped, monkeypatch):
    monkeypatch.setattr(routes, "_ATTRIBUTION_CACHE_MAX", 2)
    routes._prompt_attribution("mine", {"mine": "v1"})
    routes._prompt_attribution("theirs", {"theirs": "v2"})
    # Keys carry the viewer alongside the prompt; with no viewer that half is
    # None, and every entry shares the one bucket.
    assert set(routes._attribution_cache) == {(None, "mine"), (None, "theirs")}
    import server
    server.PromptServer.instance.prompt_queue.history["third"] = {
        "prompt": (3, "third", {}, {"owner": "v1"}), "outputs": {}}
    routes._prompt_attribution("third", {"third": "v1"})
    assert set(routes._attribution_cache) == {(None, "third")}


def test_the_memo_does_not_serve_one_viewers_attribution_to_another(scoped):
    """The answer is computed with `user=viewer`, so it must be keyed by one.

    Only viewer-independent while badge_for_file's answer is; an auth node that
    starts answering per-viewer for hidden paths would otherwise hand one
    account's publish persona to another straight out of this memo.
    """
    routes._attribution_cache.clear()
    routes._prompt_attribution("mine", {"mine": "v1"}, viewer={"id": "v1"})
    routes._prompt_attribution("mine", {"mine": "v1"}, viewer={"id": "v2"})
    assert set(routes._attribution_cache) == {("v1", "mine"), ("v2", "mine")}


# --- owner lookup cost -------------------------------------------------------


@pytest.mark.asyncio
async def test_a_pending_prompt_is_attributed_without_deep_copying_the_queue(
        scoped):
    """POST fires on every enqueue, when the new id is still pending.

    The lookup used `get_current_queue`, which deep-copies every pending
    prompt while holding the queue mutex — stalling the worker and stock
    /queue and /prompt. The shallow `get_current_queue_volatile` read is
    enough to find an owner.
    """
    import server

    queue = server.PromptServer.instance.prompt_queue
    queue.queue.append((5, "pending", {}, {"owner": "v1"}))

    async def body():
        return {"promptId": "pending", "workflowLabel": "queued"}

    response = await routes.api_queue_metadata_post(SimpleNamespace(json=body))
    assert response.status == 200
    assert queue.deep_copies == 0
    assert queue.volatile_reads == 1


@pytest.mark.asyncio
async def test_the_no_ids_form_reads_the_queue_once_per_request(scoped):
    """Every stored id, none of them in history any more (restart, pruning):
    one shallow queue read for the whole request, not one walk per id."""
    import server

    cache, _ = scoped
    queue = server.PromptServer.instance.prompt_queue
    queue.history.clear()
    queue.queue.append((5, "pending", {}, {"owner": "v1"}))
    for i in range(80):
        qm.upsert_prompt_metadata(cache, f"gone{i}", {"workflowLabel": "x"})
    qm.upsert_prompt_metadata(cache, "pending", {"workflowLabel": "p"})

    response = await routes.api_queue_metadata_get(_query())
    assert set(json.loads(response.body)["prompts"]) == {"pending"}
    assert queue.deep_copies == 0
    assert queue.volatile_reads == 1


@pytest.mark.asyncio
async def test_the_enqueue_owner_check_runs_off_the_event_loop(
        scoped, monkeypatch):
    loop_thread = threading.current_thread()
    seen = []

    def owner_of(prompt_tuple):
        seen.append(threading.current_thread())
        return _owner_of(prompt_tuple)

    monkeypatch.setattr(mobile_auth, "prompt_owner", owner_of)

    async def post_body():
        return {"promptId": "mine", "workflowLabel": "renamed"}

    async def remap_body():
        return {"oldPromptId": "mine", "newPromptId": "theirs"}

    assert (await routes.api_queue_metadata_post(
        SimpleNamespace(json=post_body))).status == 200
    assert (await routes.api_queue_metadata_remap(
        SimpleNamespace(json=remap_body))).status == 403
    assert seen and loop_thread not in seen


def _labels(names):
    """Fake auth-node account_label: answers only to admins, like the real one."""
    def fake(user_id, user=None):
        if not isinstance(user, dict) or "admin" not in user.get("roles", []):
            return None
        if user_id not in names:
            return None
        return {"id": user_id, "username": names[user_id][0], "isAdmin": names[user_id][1]}
    return fake


@pytest.mark.asyncio
async def test_admins_get_the_foreign_owners_name_and_role(scoped, monkeypatch):
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "v1", "roles": ["admin"]})
    monkeypatch.setattr(mobile_auth, "account_label",
                        _labels({"v1": ("me", True), "v2": ("mira", False)}))
    response = await routes.api_queue_metadata_get(_query())
    body = json.loads(response.body)
    # Your own card carries no name: you know who you are.
    assert body["attribution"]["mine"] == {"ownerId": "v1", "publishedAsUserId": None}
    assert body["attribution"]["theirs"] == {
        "ownerId": "v2", "publishedAsUserId": None,
        "ownerName": "mira", "ownerIsAdmin": False,
    }


@pytest.mark.asyncio
async def test_non_admins_never_get_a_name(scoped, monkeypatch):
    monkeypatch.setattr(mobile_auth, "account_label",
                        _labels({"v1": ("me", False), "v2": ("mira", False)}))
    response = await routes.api_queue_metadata_get(_query(prompt_id=["mine", "theirs"]))
    body = json.loads(response.body)
    assert body["attribution"] == {"mine": {"ownerId": "v1", "publishedAsUserId": None}}


@pytest.mark.asyncio
async def test_published_persona_is_named_too(attributed, tmp_path, monkeypatch):
    import folder_paths

    out_dir = tmp_path / "output"
    out_dir.mkdir()
    (out_dir / "p.png").write_bytes(b"png")
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    monkeypatch.setattr(mobile_auth, "badge_for_file", _badges({
        str(out_dir / "p.png"): {"globe": True, "avatarUserId": "persona"}}))
    monkeypatch.setattr(mobile_auth, "account_label",
                        _labels({"v1": ("mira", False), "persona": ("studio", True)}))
    response = await routes.api_queue_metadata_get(_query(ids="pub"))
    attribution = json.loads(response.body)["attribution"]
    assert attribution["pub"] == {
        "ownerId": "v1", "publishedAsUserId": "persona",
        "ownerName": "mira", "ownerIsAdmin": False, "publishedAsName": "studio",
    }


def test_account_label_shim_is_none_without_the_call(monkeypatch):
    monkeypatch.setattr(mobile_auth, "_resolve", lambda: SimpleNamespace(is_enabled=lambda: True))
    assert mobile_auth.account_label("v2", user={"id": "boss"}) is None
    monkeypatch.setattr(mobile_auth, "_resolve", lambda: SimpleNamespace(
        is_enabled=lambda: True,
        account_label=lambda uid, user=None: {"id": uid, "username": "mira", "isAdmin": 1}))
    assert mobile_auth.account_label("v2", user={"id": "boss"}) == {
        "id": "v2", "username": "mira", "isAdmin": True}
    monkeypatch.setattr(mobile_auth, "_resolve", lambda: SimpleNamespace(
        is_enabled=lambda: True,
        account_label=lambda uid, user=None: (_ for _ in ()).throw(RuntimeError("boom"))))
    assert mobile_auth.account_label("v2", user={"id": "boss"}) is None


@pytest.mark.asyncio
async def test_remap_uses_server_stamped_owner_after_restart(scoped):
    import server
    cache, _ = scoped
    async def post():
        return {'promptId': 'mine', 'ownerId': 'v2', 'workflowLabel': 'saved'}
    assert (await routes.api_queue_metadata_post(SimpleNamespace(json=post))).status == 200
    server.PromptServer.instance.prompt_queue.history.pop('mine')
    server.PromptServer.instance.prompt_queue.queue.append((5, 'new', {}, {'owner': 'v1'}))
    async def remap():
        return {'oldPromptId': 'mine', 'newPromptId': 'new'}
    response = await routes.api_queue_metadata_remap(SimpleNamespace(json=remap))
    assert response.status == 200
    assert qm.get_prompt_metadata(cache)['new']['ownerId'] == 'v1'
