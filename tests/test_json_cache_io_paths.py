"""Pins the two relative-path spellings the sidecar stores share.

The lenient normalizer (hidden items, favorites, file state, input aliases)
repairs a path; the strict one (workflow hidden marks) rejects any
path that is not already canonical. They deliberately differ on empty and "."
segments.
"""

import pytest

import json_cache_io as io
import mobile_workflow_hidden


@pytest.mark.parametrize("value,expected", [
    ("a/b", "a/b"),
    ("/a/b/", "a/b"),
    ("a\\b", "a/b"),
    ("a//b", "a/b"),
    ("a/./b", "a/b"),
    ("./a", "a"),
    ("..", None),
    ("a/../b", None),
    ("", None),
    (".", None),
    ("/", None),
    (None, None),
    (3, None),
])
def test_lenient_normalizer_repairs_and_rejects_traversal(value, expected):
    assert io.normalize_rel_path(value) == expected


@pytest.mark.parametrize("value,expected", [
    ("a/b", "a/b"),
    ("/a/b/", "a/b"),
    ("a\\b", "a/b"),
    ("a//b", None),
    ("a/./b", None),
    ("./a", None),
    ("..", None),
    ("a/../b", None),
    ("", None),
    (".", None),
    ("/", None),
    (None, None),
    (3, None),
])
def test_strict_normalizer_rejects_non_canonical_paths(value, expected):
    assert io.normalize_rel_path_strict(value) == expected


def test_read_json_dict_treats_every_unusable_file_as_missing(tmp_path):
    good = tmp_path / "good.json"
    good.write_text('{"a": 1}', encoding="utf-8")
    assert io.read_json_dict(str(good)) == {"a": 1}
    assert io.read_json_dict(str(tmp_path / "missing.json")) is None
    bad = tmp_path / "bad.json"
    bad.write_text("{nope", encoding="utf-8")
    assert io.read_json_dict(str(bad)) is None
    listy = tmp_path / "list.json"
    listy.write_text("[1]", encoding="utf-8")
    assert io.read_json_dict(str(listy)) is None
    binary = tmp_path / "bin.json"
    binary.write_bytes(b"\xff\xfe\x00")
    assert io.read_json_dict(str(binary)) is None
