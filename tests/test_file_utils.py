import os
import tempfile
import pytest
import file_utils
from file_utils import entry_matches_name_or_path, is_within_dir, link_or_copy, list_files, safe_join


class TestLinkOrCopy:
    def test_hard_links_when_same_filesystem(self, tmp_path):
        src = tmp_path / "out" / "image.png"
        src.parent.mkdir()
        src.write_bytes(b"image-bytes")
        dst = tmp_path / "input" / "image.png"

        result = link_or_copy(str(src), str(dst))

        assert result == "link"
        assert dst.read_bytes() == b"image-bytes"
        # Same inode → no extra disk use, and link count went up.
        assert os.path.samefile(str(src), str(dst))
        assert src.stat().st_nlink == 2

    def test_falls_back_to_copy_when_link_fails(self, tmp_path, monkeypatch):
        src = tmp_path / "out" / "video.mp4"
        src.parent.mkdir()
        src.write_bytes(b"video-bytes")
        dst = tmp_path / "input" / "video.mp4"

        # Simulate cross-device / link-less filesystem.
        def boom(*_a, **_k):
            raise OSError(18, "Invalid cross-device link")
        monkeypatch.setattr("file_utils.os.link", boom)

        result = link_or_copy(str(src), str(dst))

        assert result == "copy"
        assert dst.read_bytes() == b"video-bytes"
        # Independent copy → distinct inode.
        assert not os.path.samefile(str(src), str(dst))

    def test_overwrites_existing_destination(self, tmp_path):
        src = tmp_path / "out" / "image.png"
        src.parent.mkdir()
        src.write_bytes(b"new")
        dst = tmp_path / "input" / "image.png"
        dst.parent.mkdir()
        dst.write_bytes(b"stale")

        result = link_or_copy(str(src), str(dst))

        assert result == "link"
        assert dst.read_bytes() == b"new"
        assert os.path.samefile(str(src), str(dst))

    def test_same_path_is_a_noop(self, tmp_path):
        # Input dir configured to equal output dir: src and dst are literally
        # the same file. The old remove-first implementation deleted it.
        f = tmp_path / "image.png"
        f.write_bytes(b"only-copy")

        result = link_or_copy(str(f), str(f))

        assert result == "link"
        assert f.read_bytes() == b"only-copy"

    def test_existing_hard_link_is_a_noop(self, tmp_path):
        src = tmp_path / "out" / "image.png"
        src.parent.mkdir()
        src.write_bytes(b"image-bytes")
        dst = tmp_path / "input" / "image.png"
        dst.parent.mkdir()
        os.link(str(src), str(dst))

        result = link_or_copy(str(src), str(dst))

        assert result == "link"
        assert os.path.samefile(str(src), str(dst))
        assert src.stat().st_nlink == 2

    def test_double_failure_preserves_existing_destination(self, tmp_path, monkeypatch):
        src = tmp_path / "out" / "image.png"
        src.parent.mkdir()
        src.write_bytes(b"new")
        dst = tmp_path / "input" / "image.png"
        dst.parent.mkdir()
        dst.write_bytes(b"precious-old-input")

        def boom(*_a, **_k):
            raise OSError(28, "No space left on device")
        monkeypatch.setattr("file_utils.os.link", boom)
        monkeypatch.setattr("file_utils.shutil.copy2", boom)

        with pytest.raises(OSError):
            link_or_copy(str(src), str(dst))

        # Old input untouched, no temp litter left behind.
        assert dst.read_bytes() == b"precious-old-input"
        assert sorted(p.name for p in dst.parent.iterdir()) == ["image.png"]

    def test_symlink_destination_replaced_with_real_link(self, tmp_path):
        src = tmp_path / "out" / "image.png"
        src.parent.mkdir()
        src.write_bytes(b"image-bytes")
        dst = tmp_path / "input" / "image.png"
        dst.parent.mkdir()
        os.symlink(str(src), str(dst))

        result = link_or_copy(str(src), str(dst))

        assert result == "link"
        assert not os.path.islink(str(dst))
        assert os.path.samefile(str(src), str(dst))


class TestIsWithinDir:
    def test_path_inside_is_allowed(self, tmp_path):
        base = str(tmp_path)
        assert is_within_dir(base, os.path.join(base, "a", "b.png"))

    def test_base_itself_is_allowed(self, tmp_path):
        base = str(tmp_path)
        assert is_within_dir(base, base)

    def test_sibling_prefix_is_rejected(self, tmp_path):
        # "<base>_secret" shares a name prefix but is NOT inside base.
        base = str(tmp_path / "output")
        (tmp_path / "output").mkdir()
        sibling = str(tmp_path / "output_secret" / "x.png")
        assert not is_within_dir(base, sibling)

    def test_parent_traversal_is_rejected(self, tmp_path):
        base = str(tmp_path / "output")
        (tmp_path / "output").mkdir()
        assert not is_within_dir(base, os.path.join(base, "..", "etc", "passwd"))


class TestSafeJoin:
    def test_returns_abspath_when_inside(self, tmp_path):
        base = str(tmp_path)
        result = safe_join(base, "sub", "file.png")
        assert result == os.path.abspath(os.path.join(base, "sub", "file.png"))

    def test_returns_none_on_traversal(self, tmp_path):
        base = str(tmp_path / "output")
        (tmp_path / "output").mkdir()
        assert safe_join(base, "../secret.png") is None

    def test_empty_rel_resolves_to_base(self, tmp_path):
        base = str(tmp_path)
        assert safe_join(base, "") == os.path.abspath(base)


@pytest.fixture
def tree(tmp_path):
    """Create a test directory tree:

    tmp_path/
        photo.png
        clip.mp4
        notes.txt          (unknown type, should be excluded)
        .hidden_file.png
        subdir/
            nested.jpg
        .hidden_dir/
            secret.png
            deep/
                deeper.png
    """
    (tmp_path / "photo.png").write_bytes(b"fake-png")
    (tmp_path / "clip.mp4").write_bytes(b"fake-mp4")
    (tmp_path / "notes.txt").write_bytes(b"text")
    (tmp_path / ".hidden_file.png").write_bytes(b"hidden")

    subdir = tmp_path / "subdir"
    subdir.mkdir()
    (subdir / "nested.jpg").write_bytes(b"nested")

    hidden_dir = tmp_path / ".hidden_dir"
    hidden_dir.mkdir()
    (hidden_dir / "secret.png").write_bytes(b"secret")
    deep = hidden_dir / "deep"
    deep.mkdir()
    (deep / "deeper.png").write_bytes(b"deeper")

    return tmp_path


class TestNonRecursiveListing:
    def test_lists_3d_outputs_as_models(self, tmp_path):
        for name in ("mesh.glb", "cloud.ply", "scene.spz"):
            (tmp_path / name).write_bytes(b"model")
        results = list_files(str(tmp_path), str(tmp_path))
        assert {entry["name"] for entry in results} == {"mesh.glb", "cloud.ply", "scene.spz"}
        assert all(entry["type"] == "model" for entry in results)

    def test_lists_files_and_dirs(self, tree):
        results = list_files(str(tree), str(tree))
        names = [r["name"] for r in results]
        assert "subdir" in names
        assert "photo.png" in names
        assert "clip.mp4" in names

    def test_excludes_unknown_types(self, tree):
        results = list_files(str(tree), str(tree))
        names = [r["name"] for r in results]
        assert "notes.txt" not in names

    def test_dirs_sorted_first(self, tree):
        results = list_files(str(tree), str(tree))
        types = [r["type"] for r in results]
        dir_indices = [i for i, t in enumerate(types) if t == "dir"]
        file_indices = [i for i, t in enumerate(types) if t != "dir"]
        if dir_indices and file_indices:
            assert max(dir_indices) < min(file_indices)

    def test_hides_dotfiles_by_default(self, tree):
        results = list_files(str(tree), str(tree))
        names = [r["name"] for r in results]
        assert ".hidden_file.png" not in names
        assert ".hidden_dir" not in names

    def test_shows_dotfiles_when_show_hidden(self, tree):
        results = list_files(str(tree), str(tree), show_hidden=True)
        names = [r["name"] for r in results]
        assert ".hidden_file.png" in names
        assert ".hidden_dir" in names

    def test_dir_entry_has_count(self, tree):
        results = list_files(str(tree), str(tree))
        subdir_entry = next(r for r in results if r["name"] == "subdir")
        assert subdir_entry["type"] == "dir"
        assert subdir_entry["count"] == 1  # nested.jpg

    @pytest.mark.parametrize('show_hidden', [False, True])
    def test_recursive_type_counts_share_listing_classification_and_cache(self, tree, show_hidden):
        subdir = tree / 'subdir'
        for rel in ('deep/clip.MP4', 'deep/model.glb', 'deep/notes.txt',
                    '.secret/photo.webp', '.secret/clip.mov', 'hidden.png'):
            path = subdir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'x')
        hidden = {'subdir/hidden.png', 'subdir/deep/clip.MP4'}
        for _ in range(2):
            rows = list_files(str(tree), str(tree), show_hidden=show_hidden, hidden_paths=hidden)
            row = next(r for r in rows if r['name'] == 'subdir')
            assert (row['imageCount'], row['videoCount']) == ((3, 2) if show_hidden else (1, 0))
            assert row['count'] == (7 if show_hidden else 3)
            descendants = list_files(str(tree), str(subdir), recursive=True,
                                     show_hidden=show_hidden, hidden_paths=hidden)
            for kind, field in (('image', 'imageCount'), ('video', 'videoCount')):
                assert row[field] == sum(f['type'] == kind for f in descendants)
            assert any(f['type'] == 'model' for f in descendants)

    def test_dir_count_excludes_hidden_files(self, tree):
        """Hidden dir file count should not include files in hidden subdirs."""
        # Add a hidden subdir inside subdir
        hidden_sub = os.path.join(str(tree), "subdir", ".secret_sub")
        os.makedirs(hidden_sub)
        with open(os.path.join(hidden_sub, "hidden_nested.png"), "w") as f:
            f.write("data")

        results = list_files(str(tree), str(tree))
        subdir_entry = next(r for r in results if r["name"] == "subdir")
        # Should only count nested.jpg, not hidden_nested.png
        assert subdir_entry["count"] == 1

    def test_dir_count_excludes_manually_hidden_files(self, tree):
        results = list_files(
            str(tree),
            str(tree),
            hidden_paths={"subdir/nested.jpg"},
        )
        subdir_entry = next(r for r in results if r["name"] == "subdir")
        assert subdir_entry["count"] == 0

    def test_dir_count_excludes_manually_hidden_descendant_folder(self, tree):
        nested_dir = tree / "subdir" / "nested"
        nested_dir.mkdir()
        (nested_dir / "kept_out.png").write_bytes(b"hidden")

        results = list_files(
            str(tree),
            str(tree),
            hidden_paths={"subdir/nested"},
        )
        subdir_entry = next(r for r in results if r["name"] == "subdir")
        assert subdir_entry["count"] == 1

    def test_dir_count_includes_hidden_when_show_hidden(self, tree):
        results = list_files(str(tree), str(tree), show_hidden=True)
        hidden_dir_entry = next(r for r in results if r["name"] == ".hidden_dir")
        # secret.png + deeper.png
        assert hidden_dir_entry["count"] == 2

    def test_search_filters_by_name(self, tree):
        results = list_files(str(tree), str(tree), search="photo")
        names = [r["name"] for r in results]
        assert names == ["photo.png"]

    def test_search_is_case_insensitive(self, tree):
        results = list_files(str(tree), str(tree), search="CLIP")
        names = [r["name"] for r in results]
        assert "clip.mp4" in names

    def test_file_entry_has_expected_keys(self, tree):
        results = list_files(str(tree), str(tree))
        file_entry = next(r for r in results if r["name"] == "photo.png")
        assert "name" in file_entry
        assert "path" in file_entry
        assert "type" in file_entry
        assert "size" in file_entry
        assert "date" in file_entry
        assert "createdDate" in file_entry
        assert "modifiedDate" in file_entry
        assert "cacheToken" in file_entry
        assert file_entry["type"] == "image"
        assert file_entry["size"] > 0
        assert file_entry["createdDate"] <= file_entry["modifiedDate"]

    def test_reused_path_gets_a_new_cache_token(self, tmp_path):
        original = tmp_path / "reused.png"
        original.write_bytes(b"old-image")
        original_stat = original.stat()
        before = next(
            r for r in list_files(str(tmp_path), str(tmp_path))
            if r["name"] == "reused.png"
        )

        # This mirrors the reported case: move yesterday's file elsewhere and
        # let a new generation reuse its old path. Preserve mtime and byte size
        # to prove the token is stronger than the visible listing timestamp.
        original.rename(tmp_path / "moved-old.png")
        original.write_bytes(b"new-image")
        os.utime(
            original,
            ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns),
        )
        after = next(
            r for r in list_files(str(tmp_path), str(tmp_path))
            if r["name"] == "reused.png"
        )

        assert after["size"] == before["size"]
        assert after["date"] == before["date"]
        assert after["cacheToken"] != before["cacheToken"]

    def test_rename_leaves_both_stat_dates_alone(self, tmp_path):
        # An on-disk rename touches ctime but not mtime. Neither date should
        # move: in-app renames get their "modified" bump from the durable
        # activity layer in mobile_file_state, not from stat.
        original = tmp_path / "original.png"
        original.write_bytes(b"image")
        before = next(r for r in list_files(str(tmp_path), str(tmp_path)) if r["name"] == "original.png")

        renamed = tmp_path / "renamed.png"
        original.rename(renamed)
        after = next(r for r in list_files(str(tmp_path), str(tmp_path)) if r["name"] == "renamed.png")

        assert after["createdDate"] == before["createdDate"]
        assert after["modifiedDate"] == before["modifiedDate"]

    def test_metadata_only_changes_do_not_advance_modified(self, tmp_path):
        # Hard-linking an output into input/ and chmod both bump ctime. A
        # backup restore does it to every file at once, which would otherwise
        # flatten the entire default listing order into one timestamp.
        image = tmp_path / "photo.png"
        image.write_bytes(b"image")
        before = next(r for r in list_files(str(tmp_path), str(tmp_path)) if r["name"] == "photo.png")

        os.link(str(image), str(tmp_path / "linked.png"))
        os.chmod(str(image), 0o600)
        after = next(r for r in list_files(str(tmp_path), str(tmp_path)) if r["name"] == "photo.png")

        assert after["modifiedDate"] == before["modifiedDate"]
        assert after["createdDate"] == before["createdDate"]


class TestFolderContentDates:
    """A folder's dates describe its contents, not its own inode.

    The directory's own mtime answers the wrong question: it moves when a
    direct child is renamed or removed, and it does NOT move when a file lands
    deeper in the subtree, so it reads both too new and too old.
    """

    def _folder(self, base, name="library"):
        return next(
            r for r in list_files(str(base), str(base))
            if r["name"] == name
        )

    def _stamp(self, path, when_ms):
        seconds = when_ms / 1000
        os.utime(str(path), (seconds, seconds))

    def test_dates_come_from_the_newest_visible_descendant(self, tmp_path):
        folder = tmp_path / "library"
        folder.mkdir()
        old = folder / "old.png"
        old.write_bytes(b"old")
        new = folder / "new.png"
        new.write_bytes(b"new")
        self._stamp(old, 1_600_000_000_000)
        self._stamp(new, 1_700_000_000_000)

        entry = self._folder(tmp_path)

        assert entry["createdDate"] == 1_700_000_000_000
        assert entry["modifiedDate"] == 1_700_000_000_000
        assert entry["date"] == 1_700_000_000_000

    def test_a_deep_write_dates_the_folder_even_though_its_mtime_did_not_move(
        self, tmp_path,
    ):
        """The reported bug: a file added inside an existing subfolder never
        touches the top folder's mtime, so it used to keep an older date."""
        folder = tmp_path / "library"
        nested = folder / "session"
        nested.mkdir(parents=True)
        (nested / "render.png").write_bytes(b"render")
        self._stamp(nested / "render.png", 1_700_000_000_000)
        # Pin every directory in the chain far in the past: adding the file
        # bumped their mtimes, and only the file's own date should count.
        self._stamp(nested, 1_500_000_000_000)
        self._stamp(folder, 1_500_000_000_000)

        entry = self._folder(tmp_path)

        assert entry["createdDate"] == 1_700_000_000_000
        assert entry["modifiedDate"] == 1_700_000_000_000

    def test_a_stale_child_does_not_drag_the_folder_back(self, tmp_path):
        """Newest wins — one ancient file must not sink a busy folder."""
        folder = tmp_path / "library"
        folder.mkdir()
        for name, when in (("ancient.png", 1_400_000_000_000),
                           ("today.png", 1_700_000_000_000)):
            target = folder / name
            target.write_bytes(b"bytes")
            self._stamp(target, when)

        entry = self._folder(tmp_path)

        assert entry["createdDate"] == 1_700_000_000_000

    def test_hidden_files_do_not_supply_folder_dates(self, tmp_path):
        """The date must agree with the count: a folder never advertises a
        timestamp belonging to a file the listing refuses to show."""
        folder = tmp_path / "library"
        folder.mkdir()
        visible = folder / "visible.png"
        visible.write_bytes(b"visible")
        self._stamp(visible, 1_600_000_000_000)
        hidden = folder / ".hidden.png"
        hidden.write_bytes(b"hidden")
        self._stamp(hidden, 1_700_000_000_000)

        entry = self._folder(tmp_path)

        assert entry["count"] == 1
        assert entry["createdDate"] == 1_600_000_000_000

        shown = next(
            r for r in list_files(str(tmp_path), str(tmp_path), show_hidden=True)
            if r["name"] == "library"
        )
        assert shown["count"] == 2
        assert shown["createdDate"] == 1_700_000_000_000

    def test_manually_hidden_files_do_not_supply_folder_dates(self, tmp_path):
        folder = tmp_path / "library"
        folder.mkdir()
        visible = folder / "visible.png"
        visible.write_bytes(b"visible")
        self._stamp(visible, 1_600_000_000_000)
        marked = folder / "marked.png"
        marked.write_bytes(b"marked")
        self._stamp(marked, 1_700_000_000_000)

        entry = next(
            r for r in list_files(
                str(tmp_path), str(tmp_path), hidden_paths=["library/marked.png"],
            )
            if r["name"] == "library"
        )

        assert entry["count"] == 1
        assert entry["createdDate"] == 1_600_000_000_000

    def test_empty_folder_falls_back_to_its_own_stat(self, tmp_path):
        """With no contents there is no content date; the inode is all we have,
        and a folder must not sort as if it came from 1970."""
        folder = tmp_path / "library"
        folder.mkdir()
        self._stamp(folder, 1_700_000_000_000)

        entry = self._folder(tmp_path)

        assert entry["count"] == 0
        assert entry["createdDate"] == 1_700_000_000_000
        assert entry["modifiedDate"] == 1_700_000_000_000
        assert entry["date"] == 1_700_000_000_000

    def test_folder_with_only_unlistable_files_falls_back_to_its_own_stat(
        self, tmp_path,
    ):
        """`count` ignores nothing but hidden files, so a folder of .txt files
        still reports a count — but the grid lists no media from it. The dates
        follow the same walk as the count, which keeps the two consistent."""
        folder = tmp_path / "library"
        folder.mkdir()
        notes = folder / "notes.txt"
        notes.write_bytes(b"text")
        self._stamp(notes, 1_700_000_000_000)

        entry = self._folder(tmp_path)

        assert entry["createdDate"] == 1_700_000_000_000


class TestRecursiveListing:
    def test_recursive_includes_nested_files(self, tree):
        results = list_files(str(tree), str(tree), recursive=True)
        names = [r["name"] for r in results]
        assert "photo.png" in names
        assert "nested.jpg" in names

    def test_recursive_does_not_include_dirs(self, tree):
        results = list_files(str(tree), str(tree), recursive=True)
        types = set(r["type"] for r in results)
        assert "dir" not in types

    def test_recursive_excludes_hidden_dirs(self, tree):
        """Files inside hidden directories should NOT appear when show_hidden=False."""
        results = list_files(str(tree), str(tree), recursive=True)
        names = [r["name"] for r in results]
        assert "secret.png" not in names
        assert "deeper.png" not in names

    def test_recursive_excludes_hidden_files(self, tree):
        results = list_files(str(tree), str(tree), recursive=True)
        names = [r["name"] for r in results]
        assert ".hidden_file.png" not in names

    def test_recursive_includes_hidden_dirs_when_show_hidden(self, tree):
        results = list_files(str(tree), str(tree), recursive=True, show_hidden=True)
        names = [r["name"] for r in results]
        assert "secret.png" in names
        assert "deeper.png" in names
        assert ".hidden_file.png" in names

    def test_recursive_sets_folder_field(self, tree):
        results = list_files(str(tree), str(tree), recursive=True)
        nested = next(r for r in results if r["name"] == "nested.jpg")
        assert nested["folder"] == "subdir"

    def test_recursive_root_files_have_empty_folder(self, tree):
        results = list_files(str(tree), str(tree), recursive=True)
        root_file = next(r for r in results if r["name"] == "photo.png")
        assert root_file["folder"] == ""


class TestEntrySearch:
    def test_matches_folder_path_segment(self):
        entry = {"name": "image.png", "path": "sample scene/session/image.png"}
        assert entry_matches_name_or_path(entry, "sample scene")

    def test_scopes_folder_path_to_current_search_root(self):
        entry = {"name": "image.png", "path": "sample scene/session/image.png"}
        assert not entry_matches_name_or_path(entry, "sample scene", scope_path="sample scene")
        assert entry_matches_name_or_path(entry, "session", scope_path="sample scene")


class TestDateFiltering:
    def test_start_date_filter(self, tree):
        # Set photo.png to a known time
        photo = os.path.join(str(tree), "photo.png")
        os.utime(photo, (1000, 1000))  # mtime = 1000s = 1000000ms

        # Filter for files after 2000000ms — photo should be excluded
        results = list_files(str(tree), str(tree), start_date="2000000")
        names = [r["name"] for r in results if r["type"] != "dir"]
        assert "photo.png" not in names

    def test_end_date_filter(self, tree):
        # Set clip.mp4 far in the future
        clip = os.path.join(str(tree), "clip.mp4")
        os.utime(clip, (9999999999, 9999999999))

        # Filter for files before a reasonable time — clip should be excluded
        results = list_files(str(tree), str(tree), end_date="1000000")
        names = [r["name"] for r in results if r["type"] != "dir"]
        assert "clip.mp4" not in names


def test_dirs_only_is_sorted_and_uses_forward_slashes(tree):
    results = list_files(str(tree), str(tree), dirs_only=True, show_hidden=True)
    assert results, "expected directory entries"
    assert all(r["type"] == "dir" for r in results)
    paths = [r["path"] for r in results]
    # Contract: the listing is sorted (the dirs_only early-return honors it too).
    assert paths == sorted(paths, key=str.lower)
    # Paths are forward-slash, even for nested dirs (e.g. ".hidden_dir/deep").
    assert all("\\" not in p for p in paths)
    assert any("/" in p for p in paths)


def test_dirs_only_applies_search_filter(tree):
    results = list_files(str(tree), str(tree), dirs_only=True, show_hidden=True, search="deep")
    names = [r["name"] for r in results]
    assert names == ["deep"]


def test_content_disposition_names_the_original_file():
    # The URL path ends in "playable", so without this the browser saves the
    # video as playable.mp4 instead of the name the user knows it by.
    assert file_utils.content_disposition('clip_00042_.mp4') == (
        'inline; filename="clip_00042_.mp4"'
    )


def test_content_disposition_takes_the_basename_only():
    assert file_utils.content_disposition('videos/2026-08-06/clip.mp4') == (
        'inline; filename="clip.mp4"'
    )


def test_content_disposition_adds_utf8_form_for_non_ascii_names():
    value = file_utils.content_disposition('caffè piñata.mp4')
    assert value.startswith('inline; filename="caff_ pi_ata.mp4"')
    assert value.endswith("filename*=UTF-8''caff%C3%A8%20pi%C3%B1ata.mp4")


def test_content_disposition_strips_header_breaking_characters():
    value = file_utils.content_disposition('bad"name\r\nX-Evil: 1.mp4')
    assert '\r' not in value and '\n' not in value
    assert value.count('"') == 2


def test_content_disposition_falls_back_when_there_is_no_name():
    assert file_utils.content_disposition('') == 'inline'
    assert file_utils.content_disposition(None, 'attachment') == 'attachment'


def test_hidden_check_scales_with_path_depth_not_hidden_count():
    # This runs once per walked file and directory. A linear scan over the
    # hidden list turned a folder listing into an O(files x hidden) walk.
    from file_utils import _is_manually_hidden_rel_path

    many_hidden = frozenset("folder{}/nested".format(i) for i in range(2000))
    assert _is_manually_hidden_rel_path("a/b/c.png", many_hidden) is False
    assert _is_manually_hidden_rel_path("folder7/nested", many_hidden) is True
    assert _is_manually_hidden_rel_path("folder7/nested/deep/img.png", many_hidden) is True
    # A prefix that isn't a path boundary must not match.
    assert _is_manually_hidden_rel_path("folder7/nested-other/img.png", many_hidden) is False


def test_a_failed_reflink_leaves_nothing_behind(tmp_path, monkeypatch):
    # _reflink opens the destination for writing before it can know the
    # filesystem refuses the clone. An abandoned empty file there would make
    # os.link fail with EEXIST and push every caller onto a full copy.
    import file_utils as fu

    source = tmp_path / "src.png"
    source.write_bytes(b"payload")
    dest = tmp_path / "dst.png"

    def refuse(fd, request, arg):
        raise OSError("EOPNOTSUPP")

    import fcntl

    monkeypatch.setattr(fcntl, "ioctl", refuse)
    result = fu.link_or_copy(str(source), str(dest))

    assert result == "link"  # fell through to a hard link, not a copy
    assert dest.read_bytes() == b"payload"
    assert not any(p.name.endswith(".tmp") for p in tmp_path.iterdir())


class TestPlanMoves:
    """Batch moves resolve every final name up front.

    The two collision kinds are deliberately different: a name already taken in
    the destination is the user's call, while two files *inside the same batch*
    sharing a name can only ever be auto-suffixed — overwriting there would
    destroy a file the same operation was asked to move.
    """

    def _sources(self, tmp_path, *rels):
        specs = []
        for rel in rels:
            path = tmp_path / "src" / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(rel.encode())
            specs.append((rel, str(path)))
        return specs

    def test_same_batch_duplicate_names_auto_suffix_without_prompting(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/photo.png", "b/photo.png")

        plan, conflicts = file_utils.plan_moves(specs, str(dest))

        # Nothing to ask the user: the destination holds neither name.
        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo.png", "photo_1.png"]

    def test_same_batch_duplicates_never_destroy_the_first_moved_file(self, tmp_path):
        # The regression this guards: both files planned onto one basename, so
        # executing the plan moved the first in and then clobbered it.
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/photo.png", "b/photo.png", "c/photo.png")

        plan, _conflicts = file_utils.plan_moves(specs, str(dest))

        targets = [basename for _rel, _src, basename in plan]
        assert len(set(targets)) == len(targets)

    def test_keep_both_never_takes_a_name_another_source_in_the_batch_holds(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png", "b/photo_1.png")

        plan, conflicts = file_utils.plan_moves(
            specs, str(dest), {"a/photo.png": "rename"})

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo_1.png", "photo_1_1.png"]

    def test_existing_destination_file_is_reported_as_a_conflict(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png")

        plan, conflicts = file_utils.plan_moves(specs, str(dest))

        assert conflicts == [{"source": "a/photo.png", "name": "photo.png"}]
        assert plan  # planned, but the caller must not execute it

    def test_overwrite_resolution_keeps_the_original_name(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png")

        plan, conflicts = file_utils.plan_moves(
            specs, str(dest), {"a/photo.png": "overwrite"}
        )

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo.png"]

    def test_rename_resolution_suffixes_past_the_existing_file(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png")

        plan, conflicts = file_utils.plan_moves(
            specs, str(dest), {"a/photo.png": "rename"}
        )

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo_1.png"]

    def test_only_the_first_of_a_duplicate_pair_prompts_about_the_destination(self, tmp_path):
        # One question, not two: the second file was always going to be
        # suffixed regardless of how the destination clash is resolved.
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png", "b/photo.png")

        _plan, conflicts = file_utils.plan_moves(specs, str(dest))

        assert conflicts == [{"source": "a/photo.png", "name": "photo.png"}]

    def test_overwriting_a_destination_file_still_suffixes_the_batch_duplicate(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png", "b/photo.png")

        plan, conflicts = file_utils.plan_moves(
            specs, str(dest), {"a/photo.png": "overwrite"}
        )

        assert conflicts == []
        # The destination file is replaced as asked; the batch duplicate lands
        # beside it instead of on top of it.
        assert [basename for _rel, _src, basename in plan] == ["photo.png", "photo_1.png"]

    def test_names_differing_only_in_case_collide_on_a_case_insensitive_volume(
            self, tmp_path, monkeypatch):
        # Windows, or a default macOS volume: Photo.png and photo.png are one
        # file there, so planning both onto their own spelling moved the first
        # in and then overwrote it with the second.
        monkeypatch.setattr(file_utils, "name_key", lambda dest_dir, name: name.casefold())
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/Photo.png", "b/photo.png")

        plan, conflicts = file_utils.plan_moves(specs, str(dest))

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["Photo.png", "photo_1.png"]

    def test_a_suffixed_name_does_not_collide_with_a_case_variant_claim(
            self, tmp_path, monkeypatch):
        monkeypatch.setattr(file_utils, "name_key", lambda dest_dir, name: name.casefold())
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/x.png", "b/X_1.png", "c/X.png")

        plan, _conflicts = file_utils.plan_moves(specs, str(dest))

        targets = [basename.casefold() for _rel, _src, basename in plan]
        assert len(set(targets)) == len(targets)

    def test_the_name_key_uses_normcase_on_windows(self, monkeypatch):
        monkeypatch.setattr(file_utils.os, "name", "nt")
        monkeypatch.setattr(file_utils.os.path, "normcase", lambda s: s.lower())
        assert file_utils.name_key("/anywhere", "Photo.PNG") == "photo.png"

    def test_a_case_sensitive_volume_keeps_both_spellings(self, tmp_path):
        if os.name == "nt" or os.path.exists(str(tmp_path).upper()):
            pytest.skip("this volume folds case")
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/Photo.png", "b/photo.png")

        plan, _conflicts = file_utils.plan_moves(specs, str(dest))

        assert [basename for _rel, _src, basename in plan] == ["Photo.png", "photo.png"]

    def test_renaming_a_destination_clash_still_only_asks_once(self, tmp_path):
        # Batch collisions key on the ORIGINAL basenames. If they keyed on the
        # resolved ones, renaming the first file out of the way would make the
        # second look like a fresh destination clash and prompt a second time.
        dest = tmp_path / "dest"
        dest.mkdir()
        (dest / "photo.png").write_bytes(b"already here")
        specs = self._sources(tmp_path, "a/photo.png", "b/photo.png")

        plan, conflicts = file_utils.plan_moves(
            specs, str(dest), {"a/photo.png": "rename"}
        )

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo_1.png", "photo_2.png"]

    def test_moving_a_file_onto_its_own_path_is_not_a_conflict(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        existing = dest / "photo.png"
        existing.write_bytes(b"in place")

        plan, conflicts = file_utils.plan_moves(
            [("photo.png", str(existing))], str(dest)
        )

        assert conflicts == []
        assert [basename for _rel, _src, basename in plan] == ["photo.png"]

    def test_vanished_sources_are_dropped_from_the_plan(self, tmp_path):
        dest = tmp_path / "dest"
        dest.mkdir()
        specs = self._sources(tmp_path, "a/photo.png")
        specs.append(("a/gone.png", str(tmp_path / "src" / "a" / "gone.png")))

        plan, conflicts = file_utils.plan_moves(specs, str(dest))

        assert conflicts == []
        assert [rel for rel, _src, _basename in plan] == ["a/photo.png"]


class TestMovePath:
    def test_replacing_a_file_on_windows_is_one_rename_not_a_copy(self, tmp_path, monkeypatch):
        src, dst = tmp_path / "a.mp4", tmp_path / "b.mp4"
        src.write_bytes(b"new")
        dst.write_bytes(b"old")
        calls = []
        monkeypatch.setattr(file_utils.os, "name", "nt")
        monkeypatch.setattr(file_utils.os, "replace", lambda s, d: calls.append((s, d)))
        monkeypatch.setattr(file_utils.shutil, "move",
                            lambda *a: pytest.fail("copied instead of renamed"))

        file_utils.move_path(str(src), str(dst), replacing=True)

        assert calls == [(str(src), str(dst))]

    def test_a_move_across_volumes_on_windows_still_copies(self, tmp_path, monkeypatch):
        src, dst = tmp_path / "a.mp4", tmp_path / "b.mp4"
        src.write_bytes(b"new")
        moved = []

        def cross_volume(s, d):
            exc = OSError("not same device")
            exc.winerror = 17
            raise exc

        monkeypatch.setattr(file_utils.os, "name", "nt")
        monkeypatch.setattr(file_utils.os, "replace", cross_volume)
        monkeypatch.setattr(file_utils.shutil, "move", lambda s, d: moved.append((s, d)))

        file_utils.move_path(str(src), str(dst), replacing=True)

        assert moved == [(str(src), str(dst))]

    def test_a_locked_target_on_windows_is_an_error_not_a_copy(self, tmp_path, monkeypatch):
        src = tmp_path / "a.mp4"
        src.write_bytes(b"new")
        monkeypatch.setattr(file_utils.os, "name", "nt")
        monkeypatch.setattr(file_utils.os, "replace",
                            lambda s, d: (_ for _ in ()).throw(PermissionError("in use")))
        monkeypatch.setattr(file_utils.shutil, "move", lambda *a: pytest.fail("copied"))

        with pytest.raises(PermissionError):
            file_utils.move_path(str(src), str(tmp_path / "b.mp4"), replacing=True)

    def test_a_real_replace_moves_the_bytes(self, tmp_path):
        src, dst = tmp_path / "a.png", tmp_path / "b.png"
        src.write_bytes(b"new")
        dst.write_bytes(b"old")
        file_utils.move_path(str(src), str(dst), replacing=True)
        assert dst.read_bytes() == b"new"
        assert not src.exists()


class TestSymlinksLeavingTheRoot:
    def _tree(self, tmp_path):
        root = tmp_path / "root"
        (root / "inner").mkdir(parents=True)
        outside = tmp_path / "outside"
        outside.mkdir()
        (outside / "secret.png").write_bytes(b"secret")
        (root / "inner" / "ok.png").write_bytes(b"ok")
        (root / "kept.png").symlink_to(root / "inner" / "ok.png")
        (root / "escaped.png").symlink_to(outside / "secret.png")
        (root / "escaped_dir").symlink_to(outside, target_is_directory=True)
        (root / "inner" / "deep_escape.png").symlink_to(outside / "secret.png")
        return root

    @pytest.mark.parametrize("kwargs", [{}, {"recursive": True}, {"search": "png"}])
    def test_listing_skips_escaping_entries_and_keeps_inner_links(self, tmp_path, kwargs):
        root = self._tree(tmp_path)
        names = {r["name"] for r in list_files(str(root), str(root), **kwargs)}
        assert "kept.png" in names
        assert "escaped.png" not in names
        assert "escaped_dir" not in names
        assert "deep_escape.png" not in names

    def test_dirs_only_skips_escaping_folder(self, tmp_path):
        root = self._tree(tmp_path)
        names = {r["name"] for r in list_files(str(root), str(root), recursive=True, dirs_only=True)}
        assert "inner" in names
        assert "escaped_dir" not in names

    def test_folder_statistics_ignore_escaping_files(self, tmp_path):
        root = self._tree(tmp_path)
        count, size, *_ = file_utils._compute_folder_stats(str(root), str(root), False)
        # ok.png and the in-root link only
        assert count == 2
        assert size == 4


class TestJunctionsLeavingTheRoot:
    """A Windows junction is invisible to os.path.islink and gets walked into.

    Simulated here by a directory symlink that islink is made to deny, which is
    how a junction looks to os.walk, with isjunction answering for it.
    """

    def _tree(self, tmp_path, monkeypatch):
        root = tmp_path / "root"
        root.mkdir()
        outside = tmp_path / "outside"
        outside.mkdir()
        (outside / "secret.png").write_bytes(b"secret")
        (root / "ok.png").write_bytes(b"ok")
        junction = root / "junction_dir"
        junction.symlink_to(outside, target_is_directory=True)
        real_islink = os.path.islink
        monkeypatch.setattr(
            os.path, "islink", lambda p: False if os.path.basename(p) == "junction_dir" else real_islink(p)
        )
        monkeypatch.setattr(
            os.path, "isjunction", lambda p: os.path.basename(p) == "junction_dir", raising=False
        )
        return root

    def test_leaves_root_recognises_a_junction(self, tmp_path, monkeypatch):
        root = self._tree(tmp_path, monkeypatch)
        assert file_utils.leaves_root(str(root), str(root / "junction_dir"))

    @pytest.mark.parametrize("kwargs", [{}, {"recursive": True}, {"search": "png"}, {"recursive": True, "dirs_only": True}])
    def test_listing_does_not_enter_a_junction(self, tmp_path, monkeypatch, kwargs):
        root = self._tree(tmp_path, monkeypatch)
        entries = list_files(str(root), str(root), **kwargs)
        assert not any("junction_dir" in r["path"] or r["name"] == "secret.png" for r in entries)

    def test_folder_statistics_do_not_walk_a_junction(self, tmp_path, monkeypatch):
        root = self._tree(tmp_path, monkeypatch)
        count, size, *_ = file_utils._compute_folder_stats(str(root), str(root), False)
        assert (count, size) == (1, 2)
