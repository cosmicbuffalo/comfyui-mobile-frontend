"""Server stores as 3.4.4 wrote them, read by this version.

The fixtures were produced by running the 3.4.4 modules themselves
(`set_state`, `upsert_prompt_metadata`, `set_prefs`), so these pin the
on-disk formats an upgrading server actually holds.
"""
import json
import os
import shutil

import mobile_app_prefs as prefs
import mobile_file_state as file_state
import mobile_queue_metadata as queue_metadata

FIXTURES = os.path.join(os.path.dirname(__file__), "fixtures", "stores-3.4.4")
# The media the 3.4.4 marks were made on, recreated byte for byte. Their mtimes
# differ from the recorded ones, the way a restored or copied tree's would.
MEDIA = {"sub/a.png": b"sub/a.png" * 10, "sub/b.png": b"sub/b.png" * 10, "c.png": b"c.png" * 10}


def _tree(tmp_path):
    base = tmp_path / "output"
    for rel, body in MEDIA.items():
        (base / rel).parent.mkdir(parents=True, exist_ok=True)
        (base / rel).write_bytes(body)
    store = tmp_path / "file_state.json"
    shutil.copy(os.path.join(FIXTURES, "file_state.json"), store)
    return str(store), str(base)


def test_file_marks_keep_every_state(tmp_path):
    store, base = _tree(tmp_path)

    assert file_state.get_all(store, "output", base) == {
        "favorite": ["sub/a.png"],
        "reject": ["sub/b.png"],
        "hidden": ["c.png", "sub"],
        "unhidden": [],
    }
    verified, hidden_set = file_state.get_hidden_listing_view(store, "output", base)
    assert sorted(verified) == ["c.png", "sub"]


def test_file_marks_take_new_writes_without_losing_old_ones(tmp_path):
    store, base = _tree(tmp_path)

    file_state.set_state(store, "output", "unhidden", base, "c.png", True)

    assert file_state.get_all(store, "output", base) == {
        "favorite": ["sub/a.png"],
        "reject": ["sub/b.png"],
        "hidden": ["sub"],
        "unhidden": ["c.png"],
    }


def test_queue_metadata_keeps_owned_and_unowned_entries(tmp_path):
    cache = tmp_path / "queue_metadata_cache.json"
    shutil.copy(os.path.join(FIXTURES, "queue_metadata_cache.json"), cache)

    prompts = queue_metadata.get_prompt_metadata(str(cache))

    assert prompts["p-own"]["ownerId"] == "u1"
    assert prompts["p-own"]["workflowSource"] == {"type": "user", "filename": "a.json"}
    assert "ownerId" not in prompts["p-none"]


def test_preferences_keep_their_values_and_gain_new_defaults(tmp_path, monkeypatch):
    path = tmp_path / "mobile" / "preferences.json"
    path.parent.mkdir(parents=True)
    shutil.copy(os.path.join(FIXTURES, "preferences.json"), path)
    monkeypatch.setattr(prefs, "_prefs_path", lambda: str(path))
    monkeypatch.setattr(prefs, "_mobile_dir", lambda: str(path.parent))
    monkeypatch.setattr(prefs, "_prefs", None)

    loaded = prefs.get_prefs()

    assert loaded["autocompleteEnabled"] is True
    assert json.loads(path.read_text()) == json.load(open(os.path.join(FIXTURES, "preferences.json")))
