import json
import threading
import os
from pathlib import Path
import stat

import folder_paths
import pytest

import mobile_app_push
import mobile_common
import mobile_feedback_follows
import mobile_progress_ws
import mobile_push_prefs
import mobile_telemetry
import mobile_web_push


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setattr(folder_paths, "get_user_directory", lambda: str(tmp_path))
    monkeypatch.setattr(mobile_common, "CACHE_DIR", str(tmp_path / "cache"))
    return tmp_path


def write(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents)


def test_no_secret_store_resolves_under_default(home):
    paths = [
        mobile_push_prefs._prefs_path(), mobile_push_prefs._owner_prefs_path(42),
        mobile_web_push._vapid_path(), mobile_web_push._subscriptions_path(),
        mobile_app_push._targets_path(), mobile_progress_ws._relay_state_path(),
        mobile_feedback_follows._follows_path(), mobile_telemetry._identity_path(),
    ]
    assert not [p for p in paths if home / "default" in Path(p).resolve().parents]
    assert all(home / "__mobile" in Path(p).resolve().parents for p in paths)


def test_first_push_read_preserves_the_key_and_moves_all_stores(home, monkeypatch):
    old = home / "default" / "mobile"
    files = {
        "push/vapid.json": json.dumps({"private_pem": "existing-key"}),
        "push/subscriptions.json": '{"browser": {}}',
        "push/app_targets.json": '[{"pairing_code": "existing"}]',
        "push/preferences.json": '{}',
        "push/preferences.u_42.json": '{"notifyOnError": false}',
        "push/live_activity_relay_state.json": '{"version": 1}',
        "feedback_follows.json": '{"default": [{"number": 7, "reply_token": "saved"}]}',
        "telemetry.json": '{"install_id": "existing"}',
    }
    for name, contents in files.items():
        write(old / name, contents)
    write(old / "preferences.json", "unrelated")
    monkeypatch.setattr(mobile_web_push, "_vapid", None)
    monkeypatch.setattr(mobile_web_push, "_build_vapid", lambda pem: pem)
    assert mobile_web_push._load_or_create_vapid() == "existing-key"
    for name, contents in files.items():
        assert not (old / name).exists()
        assert (home / "__mobile" / name).read_text() == contents
    assert (old / "preferences.json").read_text() == "unrelated"


def restart():
    import mobile_private_store

    mobile_private_store._root = None
    mobile_private_store.initialize()


def test_fresh_install_and_later_writes_are_private(home, monkeypatch):
    root = home / "__mobile"
    restart()
    assert not (home / "default").exists()
    monkeypatch.setattr(mobile_feedback_follows, "_follows", None)
    mobile_feedback_follows.add_follow("default", 7, "t", "saved", True)
    monkeypatch.setattr(mobile_push_prefs, "_stores", {})
    mobile_push_prefs.set_prefs({"notifyOnError": True})
    for path in [root, *root.rglob("*")]:
        assert stat.S_IMODE(path.stat().st_mode) == (0o700 if path.is_dir() else 0o600)


def test_partial_migration_private_wins_and_cache_is_last(home):
    old = home / "default" / "mobile"
    root = home / "__mobile"
    write(old / "push/vapid.json", "duplicate")
    write(root / "push/vapid.json", "private")
    write(root / "feedback_follows.json", "already moved")
    write(old / "telemetry.json", "not yet moved")
    write(old / "push/live_activity_relay_state.json", "recent")
    write(home / "cache/live_activity_relay_state.json", "obsolete")
    restart()
    assert (root / "push/vapid.json").read_text() == "private"
    assert (root / "feedback_follows.json").read_text() == "already moved"
    assert (root / "telemetry.json").read_text() == "not yet moved"
    assert (root / "push/live_activity_relay_state.json").read_text() == "recent"
    assert not any(old.iterdir())
    assert (home / "cache/live_activity_relay_state.json").read_text() == "obsolete"
    for path in [root, *root.rglob("*")]:
        assert stat.S_IMODE(path.stat().st_mode) == (0o700 if path.is_dir() else 0o600)


@pytest.mark.parametrize("linked", ["push", "push/vapid.json"])
def test_linked_old_files_are_imported_and_only_the_link_is_removed(home, tmp_path_factory, linked):
    elsewhere = tmp_path_factory.mktemp("elsewhere")
    real = elsewhere / "vapid.json"
    real.write_text("existing-key")
    link = home / "default" / "mobile" / linked
    link.parent.mkdir(parents=True)
    link.symlink_to(elsewhere if linked == "push" else real)
    restart()
    assert (home / "__mobile/push/vapid.json").read_text() == "existing-key"
    assert not link.is_symlink()
    assert real.read_text() == "existing-key"


def test_an_unreachable_link_is_retried_without_a_new_key(home, tmp_path_factory, monkeypatch):
    real = tmp_path_factory.mktemp("drive") / "vapid.json"
    link = home / "default/mobile/push/vapid.json"
    link.parent.mkdir(parents=True)
    link.symlink_to(real)
    monkeypatch.setattr(mobile_web_push, "_vapid", None)
    restart()
    with pytest.raises(OSError):
        mobile_web_push._load_or_create_vapid()
    real.write_text("existing-key")
    restart()
    assert (home / "__mobile/push/vapid.json").read_text() == "existing-key"
    assert not link.is_symlink()


@pytest.mark.parametrize("linked", ["mobile", "mobile/push"])
def test_a_link_to_the_private_folder_loses_nothing(home, linked):
    private = home / "__mobile" / "push" / "vapid.json"
    write(private, "existing-key")
    link = home / "default" / linked
    link.parent.mkdir(parents=True)
    link.symlink_to(home / "__mobile" / ("push" if linked.endswith("push") else ""))
    restart()
    assert private.read_text() == "existing-key"


@pytest.mark.parametrize("record", ["[", "{}", "[1]"])
def test_a_damaged_record_checks_the_old_folder_again(home, record):
    write(home / "__mobile/.migration.json", record)
    write(home / "__mobile/feedback_follows.json", "private")
    write(home / "default/mobile/feedback_follows.json", "old")
    write(home / "default/mobile/push/vapid.json", "existing-key")
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"
    assert (home / "__mobile/feedback_follows.json").read_text() == "private"
    assert json.loads((home / "__mobile/.migration.json").read_text()) == []


def test_interrupted_writes_leave_no_readable_copy(home):
    old = home / "default" / "mobile"
    for name in (".feedback_follows.ab12.json", ".telemetry.ab12.json", "push/.vapid.ab12.json"):
        write(old / name, "secret")
    write(old / "file_state.json", "unrelated")
    restart()
    assert [p.name for p in old.rglob("*") if p.is_file()] == ["file_state.json"]


def test_another_process_moving_the_file_first_is_not_a_failure(home, monkeypatch):
    import mobile_private_store

    old = home / "default/mobile/push/vapid.json"
    write(old, "existing-key")
    copy = mobile_private_store._copy

    def moved_first(source, target):
        copy(source, target)
        source.unlink()
        copy(source, target)

    monkeypatch.setattr(mobile_private_store, "_copy", moved_first)
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


def test_an_unreadable_follows_file_is_not_overwritten(home, monkeypatch):
    path = home / "__mobile/feedback_follows.json"
    write(path, '{"other": [{"number": 7, "reply_token": "saved"}]}')
    monkeypatch.setattr(mobile_feedback_follows, "_follows", None)

    def unreadable(*_args, **_kwargs):
        raise PermissionError("no access")

    monkeypatch.setattr(mobile_feedback_follows, "open", unreadable, raising=False)
    with pytest.raises(OSError):
        mobile_feedback_follows.add_follow("default", 5, "new", "token", True)
    assert "saved" in path.read_text()


def test_a_failed_push_does_not_log_the_subscription_address(monkeypatch, capsys):
    def fail(**_kwargs):
        raise ConnectionError("Max retries exceeded with url: /private-address")

    monkeypatch.setattr(mobile_web_push, "webpush", fail, raising=False)
    monkeypatch.setattr(mobile_web_push, "WebPushException", RuntimeError, raising=False)
    assert mobile_web_push._send_one({}, "{}", None) == "error"
    assert "private-address" not in capsys.readouterr().out


def test_a_damaged_relay_frame_is_dropped(home, monkeypatch):
    write(home / "__mobile/push/live_activity_relay_state.json", json.dumps({
        "version": mobile_progress_ws._RELAY_STATE_VERSION,
        "keyframes": [{"delivery": "keyframe", "_owner": []}, {"delivery": "keyframe", "_owner": "u1"}],
    }))
    monkeypatch.setattr(mobile_progress_ws, "_relay_keyframes", type(mobile_progress_ws._relay_keyframes)())
    mobile_progress_ws._restore_relay_state()
    assert [payload["_owner"] for payload, _ in mobile_progress_ws._relay_keyframes] == ["u1"]


def test_planted_files_are_removed_and_never_imported_even_if_private_was_deleted(home):
    old = home / "default/mobile"
    write(old / "telemetry.json", "original")
    restart()
    (home / "__mobile/telemetry.json").unlink()
    for name in ("push/vapid.json", "push/preferences.u_42.json", "feedback_follows.json", "telemetry.json"):
        write(old / name, "planted")
    write(home / "cache/live_activity_relay_state.json", "planted")
    restart()
    assert not any(old.iterdir())
    assert not list((home / "__mobile").glob("[!.]*.json"))
    assert not any((home / "__mobile/push").iterdir())


def test_failed_key_move_blocks_regeneration_and_retries_without_stopping_other_files(home, monkeypatch, caplog):
    import mobile_private_store

    old = home / "default/mobile"
    key = old / "push/vapid.json"
    write(key, "private-key")
    write(old / "push/subscriptions.json", "subscriptions")
    write(old / "feedback_follows.json", "follows")
    copy = mobile_private_store._copy

    def fail_one(source, target):
        if source == key:
            raise OSError("private-key")
        copy(source, target)

    with monkeypatch.context() as patch:
        patch.setattr(mobile_private_store, "_copy", fail_one)
        patch.setattr(mobile_web_push, "_vapid", None)
        restart()
        with pytest.raises(OSError):
            mobile_web_push._load_or_create_vapid()
    assert "vapid.json" in caplog.text and "private-key" not in caplog.text
    assert key.read_text() == "private-key"
    assert (home / "__mobile/push/subscriptions.json").read_text() == "subscriptions"
    assert (home / "__mobile/feedback_follows.json").read_text() == "follows"
    write(old / "telemetry.json", "planted")
    restart()
    assert not (home / "__mobile/telemetry.json").exists()
    assert not any(old.iterdir())
    assert (home / "__mobile/push/vapid.json").read_text() == "private-key"


def test_crash_after_publishing_a_file_resumes_without_overwriting_it(home, monkeypatch):
    import mobile_private_store

    old = home / "default/mobile"
    write(old / "feedback_follows.json", "original")
    write(old / "push/vapid.json", "key")
    copy = mobile_private_store._copy

    def interrupted(source, target):
        copy(source, target)
        raise SystemExit

    with monkeypatch.context() as patch:
        patch.setattr(mobile_private_store, "_copy", interrupted)
        with pytest.raises(SystemExit):
            restart()
    assert (old / "feedback_follows.json").exists()
    assert (home / "__mobile/feedback_follows.json").read_text() == "original"
    write(old / "feedback_follows.json", "stale")
    restart()
    assert (home / "__mobile/feedback_follows.json").read_text() == "original"
    assert (home / "__mobile/push/vapid.json").read_text() == "key"
    assert not any(old.iterdir())


def test_failed_cleanup_retries_without_reimporting(home, monkeypatch, caplog):
    source = home / "default/mobile/telemetry.json"
    write(source, "identity")
    unlink = Path.unlink

    def fail_one(path, **kwargs):
        if path == source:
            raise PermissionError
        unlink(path, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", fail_one)
        restart()
    assert "telemetry.json" in caplog.text
    assert source.exists()
    private = Path(mobile_telemetry._identity_path())
    assert private.read_text() == "identity"
    private.unlink()
    restart()
    assert not source.exists()
    assert not private.exists()


def test_an_unreadable_key_is_not_replaced(home, monkeypatch):
    path = home / "__mobile" / "push" / "vapid.json"
    write(path, json.dumps({"private_pem": "saved"}))
    monkeypatch.setattr(mobile_web_push, "_vapid", None)

    def unreadable(_pem):
        raise PermissionError("no access")

    monkeypatch.setattr(mobile_web_push, "_build_vapid", unreadable)
    with pytest.raises(OSError):
        mobile_web_push._load_or_create_vapid()
    assert json.loads(path.read_text()) == {"private_pem": "saved"}


@pytest.mark.parametrize("linked", ["default", "default/mobile"])
def test_a_linked_user_folder_is_migrated(home, tmp_path_factory, linked):
    elsewhere = tmp_path_factory.mktemp("elsewhere")
    link = home / linked
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(elsewhere, target_is_directory=True)
    old = home / "default" / "mobile" / "push" / "vapid.json"
    write(old, "existing-key")
    restart()
    assert not old.exists()
    assert (home / "__mobile" / "push" / "vapid.json").read_text() == "existing-key"
    assert link.is_symlink()


def test_a_mount_without_permissions_still_works(home, monkeypatch):
    old = home / "default" / "mobile" / "push" / "vapid.json"
    write(old, "existing-key")
    (home / "__mobile").mkdir(mode=0o755)

    def refuse(*_args, **_kwargs):
        raise PermissionError("not supported")

    monkeypatch.setattr(Path, "chmod", refuse)
    restart()
    assert not old.exists()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


@pytest.mark.parametrize("linked", ["default", "default/mobile"])
def test_an_unmounted_user_folder_is_not_a_fresh_install(home, tmp_path_factory, monkeypatch, linked):
    drive = tmp_path_factory.mktemp("drive") / "user"
    link = home / linked
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(drive, target_is_directory=True)
    monkeypatch.setattr(mobile_web_push, "_vapid", None)
    restart()
    with pytest.raises(OSError):
        mobile_web_push._load_or_create_vapid()
    drive.mkdir()
    write(home / "default/mobile/push/vapid.json", "existing-key")
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


def test_a_drive_missing_after_the_move_changes_nothing(home, tmp_path_factory):
    drive = tmp_path_factory.mktemp("drive")
    (home / "default").symlink_to(drive, target_is_directory=True)
    write(drive / "mobile/push/vapid.json", "existing-key")
    restart()
    drive.rename(drive.with_name("unmounted"))
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


def test_a_junction_to_the_private_folder_loses_nothing(home, monkeypatch):
    # A Windows junction or a bind mount looks like an ordinary directory.
    import mobile_private_store

    private = home / "__mobile/push/vapid.json"
    write(private, "existing-key")
    old = home / "default/mobile"
    old.mkdir(parents=True)
    (old / "push").symlink_to(private.parent, target_is_directory=True)
    monkeypatch.setattr(mobile_private_store, "_is_link", lambda _path: False)
    restart()
    assert private.read_text() == "existing-key"


def test_publishing_never_replaces_what_another_process_wrote(home, monkeypatch):
    import mobile_private_store

    old, private = home / "default/mobile/feedback_follows.json", home / "__mobile/feedback_follows.json"
    write(old, "old list")
    fsync = mobile_private_store.os.fsync

    def written_meanwhile(handle):
        fsync(handle)
        if not private.exists():
            private.write_text("newer list")

    monkeypatch.setattr(mobile_private_store.os, "fsync", written_meanwhile)
    restart()
    assert private.read_text() == "newer list"
    assert not old.exists()
    assert not [p for p in private.parent.iterdir() if p.name.startswith("tmp")]


def test_a_filesystem_without_hard_links_still_migrates(home, monkeypatch):
    import mobile_private_store

    old = home / "default/mobile/push/vapid.json"
    write(old, "existing-key")

    def unsupported(*_args):
        raise PermissionError("not supported")

    monkeypatch.setattr(mobile_private_store.os, "link", unsupported)
    restart()
    assert not old.exists()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


def test_links_inside_a_linked_folder_are_left_alone(home, tmp_path_factory):
    drive, secrets = tmp_path_factory.mktemp("drive"), tmp_path_factory.mktemp("secrets")
    (secrets / "key").write_text("existing-key")
    (drive / "vapid.json").symlink_to(secrets / "key")
    (home / "default/mobile").mkdir(parents=True)
    (home / "default/mobile/push").symlink_to(drive, target_is_directory=True)
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"
    assert (drive / "vapid.json").is_symlink()


def test_a_link_that_cannot_be_removed_does_not_block_the_copy(home, tmp_path_factory, monkeypatch):
    drive = tmp_path_factory.mktemp("drive")
    (drive / "vapid.json").write_text("existing-key")
    (home / "default/mobile").mkdir(parents=True)
    link = home / "default/mobile/push"
    link.symlink_to(drive, target_is_directory=True)
    unlink = Path.unlink

    def refuse(self, *args, **kwargs):
        if self == link:
            raise PermissionError("read-only")
        return unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", refuse)
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


def test_a_broken_push_store_leaves_the_follows_usable(home):
    write(home / "__mobile/push", "not a directory")
    write(home / "default/mobile/feedback_follows.json", "follows")
    restart()
    assert Path(mobile_feedback_follows._follows_path()).read_text() == "follows"
    with pytest.raises(OSError):
        mobile_web_push._vapid_path()


@pytest.mark.parametrize("module,cache,load", [
    (mobile_web_push, "_vapid", mobile_web_push._load_or_create_vapid),
    (mobile_web_push, "_subscriptions", mobile_web_push._load_subscriptions),
    (mobile_app_push, "_targets", mobile_app_push._load_targets),
    (mobile_feedback_follows, "_follows", mobile_feedback_follows._load_locked),
    (mobile_telemetry, "_identity", mobile_telemetry._load_identity_locked),
    (mobile_push_prefs, "_stores", mobile_push_prefs.get_prefs),
])
def test_an_unreadable_store_is_an_error_not_an_empty_store(home, monkeypatch, module, cache, load):
    monkeypatch.setattr(module, cache, {} if cache == "_stores" else None)
    monkeypatch.setattr(mobile_app_push, "_targets_retry_at", 0.0)

    def unreadable(*_args, **_kwargs):
        raise PermissionError("no access")

    monkeypatch.setattr(module, "open", unreadable, raising=False)
    # Without access to the folder, even its files look missing.
    monkeypatch.setattr(module.os.path, "isfile", lambda _path: False)
    with pytest.raises(PermissionError):
        load()
    assert not getattr(module, cache)


def test_unreadable_preferences_skip_the_notification(monkeypatch):
    import asyncio
    import mobile_push

    def unreadable(_owner):
        raise PermissionError("no access")

    sent = []
    monkeypatch.setattr(mobile_push_prefs, "prefs_for_owner", unreadable)
    monkeypatch.setattr(mobile_web_push, "is_available", lambda: sent.append("web"))
    asyncio.run(mobile_push._handle_completion("p1", {"status": {"status_str": "success"}}))
    assert not sent


def test_deleting_an_account_sweeps_app_push_when_browser_push_fails(monkeypatch):
    import mobile_account_hooks

    def unreadable(_user):
        raise OSError("no access")

    swept = []
    monkeypatch.setattr(mobile_web_push, "remove_owned_subscriptions", unreadable)
    monkeypatch.setattr(mobile_app_push, "remove_owned_targets", swept.append)
    monkeypatch.setattr(mobile_push_prefs, "remove_user", swept.append)
    monkeypatch.setattr(mobile_feedback_follows, "remove_user", swept.append)
    mobile_account_hooks._sweep_deleted_account("u1")
    assert swept == ["u1"] * 3


def test_a_drive_unplugged_between_retries_keeps_the_key_pending(home, tmp_path_factory, monkeypatch):
    import mobile_private_store

    drive = tmp_path_factory.mktemp("drive") / "push"
    write(drive / "vapid.json", "existing-key")
    link = home / "default/mobile/push"
    link.parent.mkdir(parents=True)
    link.symlink_to(drive, target_is_directory=True)

    def fail(*_args):
        raise OSError("full")

    with monkeypatch.context() as patch:
        patch.setattr(mobile_private_store, "_copy", fail)
        restart()
    away = drive.with_name("away")
    drive.rename(away)
    restart()
    assert link.is_symlink()
    with pytest.raises(OSError):
        mobile_web_push._vapid_path()
    away.rename(drive)
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"


@pytest.mark.parametrize("dangling", [True, False])
def test_a_linked_private_file_never_costs_the_old_key(home, tmp_path_factory, dangling):
    elsewhere = tmp_path_factory.mktemp("elsewhere") / "other"
    if not dangling:
        elsewhere.write_text("something else")
    old = home / "default/mobile/push/vapid.json"
    write(old, "existing-key")
    private = home / "__mobile/push/vapid.json"
    private.parent.mkdir(parents=True)
    private.symlink_to(elsewhere)
    restart()
    assert old.read_text() == "existing-key"
    private.unlink()
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"
    assert not old.exists()


def test_a_second_startup_waits_for_the_first(home, monkeypatch):
    fcntl = pytest.importorskip("fcntl")
    write(home / "default/mobile/telemetry.json", "old")
    root = home / "__mobile"
    root.mkdir()
    with open(root / ".migration.lock", "a+b") as first:
        fcntl.flock(first, fcntl.LOCK_EX)
        second = threading.Thread(target=restart, daemon=True)
        second.start()
        second.join(0.2)
        assert second.is_alive() and not (root / "telemetry.json").exists()
        write(root / "telemetry.json", "newer")
    second.join(5)
    assert (root / "telemetry.json").read_text() == "newer"


def test_a_file_where_the_push_folder_belongs_is_not_imported(home):
    write(home / "default/mobile/push", "not a folder")
    restart()
    assert Path(mobile_web_push._vapid_path()).parent.is_dir()


def test_a_private_junction_is_refused(home, monkeypatch):
    import mobile_private_store

    write(home / "default/mobile/push/vapid.json", "existing-key")
    push = home / "__mobile/push"
    push.mkdir(parents=True)
    monkeypatch.setattr(mobile_private_store, "_is_link", lambda path: path == push)
    restart()
    assert not any(push.iterdir())
    assert (home / "default/mobile/push/vapid.json").read_text() == "existing-key"
    with pytest.raises(OSError):
        mobile_web_push._vapid_path()


def test_the_cache_never_beats_an_unreachable_push_folder(home, tmp_path_factory):
    drive = tmp_path_factory.mktemp("drive") / "push"
    link = home / "default/mobile/push"
    link.parent.mkdir(parents=True)
    link.symlink_to(drive, target_is_directory=True)
    write(home / "cache/live_activity_relay_state.json", "stale")
    restart()
    write(drive / "live_activity_relay_state.json", "recent")
    restart()
    assert (home / "__mobile/push/live_activity_relay_state.json").read_text() == "recent"


def test_an_unreachable_cache_blocks_only_the_relay_state(home, tmp_path_factory, monkeypatch):
    import mobile_common

    drive = tmp_path_factory.mktemp("drive") / "cache"
    cache = home / "linked-cache"
    cache.symlink_to(drive, target_is_directory=True)
    monkeypatch.setattr(mobile_common, "CACHE_DIR", str(cache))
    write(home / "default/mobile/push/vapid.json", "existing-key")
    restart()
    assert Path(mobile_web_push._vapid_path()).read_text() == "existing-key"
    write(drive / "live_activity_relay_state.json", "outbox")
    restart()
    assert (home / "__mobile/push/live_activity_relay_state.json").read_text() == "outbox"


@pytest.mark.parametrize("denied", ["default/mobile/push/vapid.json", "cache/live_activity_relay_state.json"])
def test_a_file_that_cannot_be_examined_blocks_only_itself(home, monkeypatch, denied):
    import mobile_private_store

    write(home / denied, "saved")
    write(home / "default/mobile/feedback_follows.json", "follows")
    mode = mobile_private_store._mode

    def refuse(path):
        if path == home / denied:
            raise PermissionError("no access")
        return mode(path)

    with monkeypatch.context() as patch:
        patch.setattr(mobile_private_store, "_mode", refuse)
        restart()
        assert Path(mobile_feedback_follows._follows_path()).read_text() == "follows"
    restart()
    assert (home / "__mobile/push" / Path(denied).name).read_text() == "saved"


def test_the_original_stays_until_the_folder_is_on_disk(home, monkeypatch):
    import errno
    import mobile_private_store

    old = home / "default/mobile/telemetry.json"
    write(old, "saved")
    fsync = os.fsync

    def failing(handle):
        if stat.S_ISDIR(os.fstat(handle).st_mode):
            raise OSError(errno.EIO, "disk error")
        fsync(handle)

    (home / "__mobile/push").mkdir(parents=True)
    with monkeypatch.context() as patch:
        patch.setattr(mobile_private_store.os, "fsync", failing)
        restart()
    assert old.read_text() == "saved"
    restart()
    assert not old.exists()
    assert (home / "__mobile/telemetry.json").read_text() == "saved"


def test_unreadable_app_targets_are_not_read_on_every_tick(home, monkeypatch):
    reads = []

    def unreadable(*_args, **_kwargs):
        reads.append(1)
        raise PermissionError("no access")

    monkeypatch.setattr(mobile_app_push, "_targets", None)
    monkeypatch.setattr(mobile_app_push, "_targets_retry_at", 0.0)
    monkeypatch.setattr(mobile_app_push, "open", unreadable, raising=False)
    for _ in range(3):
        with pytest.raises(OSError):
            mobile_app_push._load_targets()
    assert len(reads) == 1
    monkeypatch.setattr(mobile_app_push, "_targets_retry_at", 0.0)
    monkeypatch.delattr(mobile_app_push, "open")
    assert mobile_app_push._load_targets() == []
