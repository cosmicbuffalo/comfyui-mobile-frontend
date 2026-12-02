"""Who may see and change what in the file browser.

The visibility rules behind the file routes: the viewer-scoped listing and
folder rows, the ownership gates for writes, deletes and marks. Pure policy:
no request handling lives here.
"""

import os
import time

import file_utils as _file_utils
import mobile_auth as _mobile_auth
import mobile_file_state as _mobile_file_state
import mobile_input_aliases as _mobile_input_aliases
from file_utils import entry_matches_name_or_path, list_files
from mobile_metadata import get_cached_prompt_text
from mobile_viewer_scope import (
    combined_hidden_view as _combined_hidden_view,
    hidden_file_paths,
    is_admin as _is_admin,
    viewer_file_state_path as _viewer_file_state_path,
)


def may_modify(path: str, viewer=None) -> bool:
    """Whether this viewer may write to a path.

    A directory is writable when everything under it is: a delete or a move
    that would take someone else's file with it is refused whole rather than
    half-applied.
    """
    if not _mobile_auth.is_enabled():
        return True
    if not os.path.isdir(path):
        return _mobile_auth.can_modify_file(path, user=viewer)
    for root, dirs, files in os.walk(path):
        # Folders are owned too: a subfolder someone else holds blocks it.
        for name in [None, *dirs, *files]:
            if not _mobile_auth.can_modify_file(root if name is None else os.path.join(root, name), user=viewer):
                return False
    return True


def drop_hidden_from_listing(allowed, viewer=None):
    """Remove files hidden from this viewer from an allowed-set.

    The outputs branch of the listing gets this for free from `filter_files`.
    The inputs/temp branch builds its own set instead -- deliberately, because
    the shared upload pool has to stay visible there and ownership-gating it
    would empty every LoadImage picker -- and so never asked about hidden at
    all. Worse, that branch reads a falsy badge as "no ownership objection" and
    admits the file, and a falsy badge is exactly what a hidden file answers.
    Hidden inputs and temps were therefore listed to every viewer who was not
    isolated.

    Asking here covers every branch at once, and asks only about visibility, so
    the shared-pool rule above is untouched. Viewers who may manage hidden
    content see everything, as they do everywhere else.
    """
    if not allowed or _mobile_auth.can_manage_hidden(viewer):
        return set(allowed)
    return set(allowed) - set(hidden_file_paths(list(allowed), viewer))


def tree_rel(path: str, base_dir: str) -> str:
    return _file_utils._rel_fwd(path, os.path.abspath(base_dir))


def may_mark(path: str, viewer=None) -> bool:
    """Whether this viewer may favorite, reject or hide a path.

    Marks are a declutter toggle rather than access control, so reading is the
    bar: you may mark anything you can see, and nothing you cannot. The read
    check can hash file contents, so callers run this off the event loop.
    """
    return not (_mobile_auth.is_enabled() and os.path.isfile(path)
                and not _mobile_auth.can_read_file(path, user=viewer))


def visible_states(state, base_dir, viewer):
    """Drop marked files this viewer may no longer read.

    A viewer's own store keeps marks on files that were readable when marked
    (another account's published output, say). Once the owner unpublishes,
    listing the mark would keep naming a file the viewer cannot open.
    """
    def readable(rel):
        full = os.path.join(base_dir, rel)
        return not os.path.isfile(full) or _mobile_auth.can_read_file(full, user=viewer)
    return {name: [rel for rel in paths if readable(rel)] for name, paths in state.items()}


def delete_verdict(target_path: str, viewer=None):
    """How a delete of `target_path` should be answered: real, virtual, denied.

    None means go ahead and remove the bytes. "virtual" means the viewer may
    not remove them but may hide the file from themselves. "denied" is a 403.

    Deciding this hashes file contents for a large video, so callers run it off
    the event loop.

    The ordering matters. A virtual delete is "hide this from me", which is only
    meaningful for a file the viewer can see; offering it for one they cannot
    read made the 200/403 split an existence oracle, answering "virtual" for a
    file that exists in another account's tree and "denied" for one that does
    not. That enumerated filenames across the whole server a probe at a time,
    and persisted a tombstone row for each. Asking whether they may read it
    first collapses both answers to 403.
    """
    if may_modify(target_path, viewer):
        return None
    if not _mobile_auth.can_read_file(target_path, user=viewer):
        return "denied"
    if os.path.isfile(target_path) and _mobile_auth.virtual_delete_file(
            target_path, user=viewer):
        return "virtual"
    return "denied"


def _allowed_files(full_paths, source, viewer, include_shared, badge):
    """The subset of these files this viewer may see in a listing.

    One rule for the listing's files and for every folder's count, size and
    dates, so a folder row can never describe a file the listing inside it
    would drop. Badges only narrow a list to the viewer's own outputs.
    """
    if not full_paths:
        return set()
    viewer_is_admin = _is_admin(viewer)
    if viewer_is_admin:
        allowed = set(full_paths)
    else:
        allowed = set(_mobile_auth.filter_asset_files(full_paths, source, user=viewer))

    allowed = drop_hidden_from_listing(allowed, viewer)

    # A soft delete is gone from THIS viewer's filesystem: a non-owner's delete
    # lands there rather than on disk, and honoring it is what makes it real.
    allowed -= set(_mobile_auth.virtually_deleted_paths(list(allowed), user=viewer))

    # Sharing not opted into: drop everything that is not the viewer's own.
    # Admins always see all — they are operating, not browsing.
    if not include_shared and source == 'output' and not viewer_is_admin:
        for full_path in list(allowed):
            file_badge = badge(full_path)
            if not file_badge or not file_badge.get('owned'):
                allowed.discard(full_path)
    return allowed


# A viewer's own count/size/dates for one folder, memoized like
# file_utils.folder_stats and for as long: the folder's st_mtime_ns invalidates
# an entry, every write route here drops them all, and the TTL backstops what
# neither sees (a file landing deeper down, a publish or unpublish made in the
# auth node's own pages). A cold pass asks about every file once, which is what
# listing them costs anyway; a warm one is a stat per folder.
VIEWER_FOLDER_STATS = {}


_VIEWER_FOLDER_STATS_TTL_SECONDS = _file_utils._FOLDER_STATS_TTL_SECONDS


_VIEWER_FOLDER_STATS_MAX = 8192


class _FolderStats:
    __slots__ = ('count', 'size', 'created', 'modified', 'image_count', 'video_count')

    def __init__(self, count=0, size=0, created=0, modified=0):
        self.count = count
        self.image_count = 0
        self.video_count = 0
        self.size = size
        self.created = created
        self.modified = modified


def _viewer_folder_stats(base_dir, dir_path, source, viewer, *, include_shared=True,
                         show_hidden=False, hidden_paths=(), badge=None, _key=None):
    """(count, size, newest dates) over the files under `dir_path` this viewer
    may see, plus whether the folder holds any file at all.

    Built bottom-up: a folder's numbers are its own files' plus each subfolder's
    memoized numbers, so sizing a whole tree is one pass over it however many of
    its folders get asked about (the move picker asks about every one), and a
    repeat listing is a stat per folder. Synchronous; runs off the event loop.
    """
    if badge is None:
        badges = {}

        def badge(full_path):
            if full_path not in badges:
                badges[full_path] = _mobile_auth.badge_for_file(full_path, user=viewer)
            return badges[full_path]
    if _key is None:
        roles = tuple(sorted(str(r).casefold() for r in ((viewer or {}).get('roles') or [])))
        _key = ((viewer or {}).get('id'), roles, source, bool(include_shared),
                bool(show_hidden), _file_utils._normalize_hidden_paths(hidden_paths))
    try:
        dir_mtime = os.stat(dir_path).st_mtime_ns
    except OSError:
        return _FolderStats()
    now = time.monotonic()
    key = (dir_path, _key)
    cached = VIEWER_FOLDER_STATS.get(key)
    if cached is not None and cached[0] == dir_mtime and now < cached[1]:
        return cached[2]

    hidden = _key[-1]
    stats = _FolderStats()
    candidates = {}
    try:
        entries = list(os.scandir(dir_path))
    except OSError:
        entries = []
    for entry in entries:
        concealed = not show_hidden and (
            entry.name.startswith('.')
            or (hidden and _file_utils._is_manually_hidden_rel_path(
                tree_rel(entry.path, base_dir), hidden)))
        try:
            is_dir = entry.is_dir(follow_symlinks=False)
        except OSError:
            continue
        if is_dir:
            child = _viewer_folder_stats(
                base_dir, entry.path, source, viewer, include_shared=include_shared,
                show_hidden=show_hidden, hidden_paths=hidden_paths, badge=badge, _key=_key)
            if not concealed:
                stats.count += child.count
                stats.image_count += child.image_count
                stats.video_count += child.video_count
                stats.size += child.size
                stats.created = max(stats.created, child.created)
                stats.modified = max(stats.modified, child.modified)
            continue
        if concealed:
            continue
        try:
            candidates[entry.path] = entry.stat()
        except OSError:
            continue
    for full_path in _allowed_files(list(candidates), source, viewer, include_shared, badge):
        file_stat = candidates[full_path]
        created_ms, modified_ms = _file_utils._stat_dates_ms(file_stat)
        stats.count += 1
        kind = _file_utils.file_type(full_path)
        stats.image_count += kind == 'image'
        stats.video_count += kind == 'video'
        stats.size += file_stat.st_size
        stats.created = max(stats.created, created_ms)
        stats.modified = max(stats.modified, modified_ms)

    if len(VIEWER_FOLDER_STATS) >= _VIEWER_FOLDER_STATS_MAX:
        VIEWER_FOLDER_STATS.clear()
    VIEWER_FOLDER_STATS[key] = (dir_mtime, now + _VIEWER_FOLDER_STATS_TTL_SECONDS, stats)
    return stats


def _folder_verdict(badge, stats, source, viewer, include_shared):
    """Whether a non-admin viewer's listing names this folder.

    An assignment decides when there is one: a folder that is the viewer's own
    or published to them is listed even when empty, and another account's
    private one never is. A folder nobody is assigned is listed only when it
    holds something the viewer may see -- otherwise its name, and the count and
    bytes beside it, describe someone else's files.
    """
    if badge:
        if not badge.get('visible'):
            return False
        if (not include_shared and source == 'output'
                and not _is_admin(viewer) and not badge.get('owned')):
            return False
        return True
    return bool(stats.count)


def _folder_visible(target_path, source, base_dir, viewer, *, include_shared=True,
                    show_hidden=False, hidden_paths=()):
    """Whether this viewer may open a folder, by the same rule that lists it.

    Opening one the listing would not name answers like a missing folder:
    otherwise an empty 200 for a folder that exists beside a 404 for one that
    does not tells anyone who asks which names another account uses.
    """
    if (not _mobile_auth.is_enabled() or _is_admin(viewer)
            or os.path.realpath(target_path) == os.path.realpath(base_dir)):
        return True
    rel = tree_rel(target_path, base_dir)
    badge = None
    if source in ('output', 'input'):
        badge = _mobile_auth.folder_badges([rel], tree=source, user=viewer).get(rel)
    if badge:
        return _folder_verdict(badge, None, source, viewer, include_shared)
    stats = _viewer_folder_stats(base_dir, target_path, source, viewer,
                                 include_shared=include_shared, show_hidden=show_hidden,
                                 hidden_paths=hidden_paths)
    return _folder_verdict(None, stats, source, viewer, include_shared)


def may_name_asset(path, source, base_dir, viewer):
    """Whether a mutation may report this existing path to its caller."""
    if not _mobile_auth.is_enabled() or _is_admin(viewer):
        return True
    if viewer is None:
        return False
    if os.path.abspath(path) == os.path.abspath(base_dir):
        return True
    show_hidden = _mobile_auth.can_manage_hidden(viewer)
    if not show_hidden and hidden_file_paths([path], viewer):
        return False
    if os.path.isdir(path):
        return _folder_visible(path, source, base_dir, viewer, show_hidden=show_hidden)
    if source in ('input', 'temp'):
        return bool(_mobile_auth.filter_asset_files([path], source, user=viewer))
    return _mobile_auth.can_read_file(path, user=viewer)


def _filter_by_ownership(results, source, base_dir, viewer, include_shared, *,
                         show_hidden=False, hidden_paths=()):
    """Drop what this viewer may not see, and badge what is left.

    Files are filtered by the same rule that guards their bytes, so a listing
    can never name a file the viewer would be refused. Folders carry
    assignments of their own — the nearest assigned ancestor decides. A folder
    with no assignment is listed only when it holds something the viewer may
    see, and every folder's count, size and dates are the viewer's own: an
    ad-hoc subfolder of another account's runs would otherwise sit in the
    listing naming itself, with the count and bytes of files the viewer is
    refused.

    A no-op when the auth node is absent: `is_enabled()` is False and the
    listing behaves exactly as it did before.
    """
    if not _mobile_auth.is_enabled():
        return results

    viewer_is_admin = _is_admin(viewer)
    files = [r for r in results if r.get('type') != 'dir']
    by_path = {os.path.join(base_dir, r['path']): r for r in files}

    _badges = {}

    def _badge(full_path):
        # The ownership badge is reused when filtering to own outputs and
        # when adding the badge to the remaining rows.
        if full_path not in _badges:
            _badges[full_path] = _mobile_auth.badge_for_file(full_path, user=viewer)
        return _badges[full_path]

    allowed = _allowed_files(list(by_path), source, viewer, include_shared, _badge)
    for full_path, entry in by_path.items():
        if full_path not in allowed:
            continue
        badge = _badge(full_path)
        if badge:
            entry['ownership'] = badge

    dir_entries = [r for r in results if r.get('type') == 'dir']
    dropped_dirs = set()
    if dir_entries:
        dir_badges = {}
        if source in ('output', 'input'):
            dir_badges = _mobile_auth.folder_badges(
                [r['path'] for r in dir_entries], tree=source, user=viewer)
        for r in dir_entries:
            badge = dir_badges.get(r['path'])
            if viewer_is_admin:
                # Admins see every folder whole, as they see every file; the
                # unscoped numbers list_files computed are already theirs.
                if badge and not badge.get('visible'):
                    dropped_dirs.add(r['path'])
                    continue
            else:
                stats = None
                if not badge or 'count' in r:
                    stats = _viewer_folder_stats(
                        base_dir, os.path.join(base_dir, r['path']), source, viewer,
                        include_shared=include_shared, show_hidden=show_hidden,
                        hidden_paths=hidden_paths, badge=_badge)
                if not _folder_verdict(badge, stats, source, viewer, include_shared):
                    dropped_dirs.add(r['path'])
                    continue
                if 'count' in r:
                    r['count'] = stats.count
                    r['imageCount'] = stats.image_count
                    r['videoCount'] = stats.video_count
                    r['size'] = stats.size
                    if stats.modified or stats.created:
                        r['date'] = r['modifiedDate'] = stats.modified
                        r['createdDate'] = stats.created
                    else:
                        _inode_dates(r, os.path.join(base_dir, r['path']))
            if badge:
                r['ownership'] = {
                    'globe': badge.get('globe', False),
                    'owned': badge.get('owned', False),
                    'avatarUserId': badge.get('avatarUserId'),
                }

    return [
        r for r in results
        if (r.get('type') == 'dir' and r['path'] not in dropped_dirs)
        or (r.get('type') != 'dir'
            and os.path.join(base_dir, r['path']) in allowed)
    ]


def _inode_dates(entry, dir_path):
    """A folder with nothing visible in it dates by its own inode, as
    list_files does, rather than by files the viewer cannot see."""
    try:
        dir_stat = os.stat(dir_path)
    except OSError:
        return
    created_ms, modified_ms = _file_utils._stat_dates_ms(dir_stat)
    entry['date'] = int(dir_stat.st_mtime * 1000)
    entry['createdDate'] = created_ms
    entry['modifiedDate'] = modified_ms


def scoped_listing(source, base_dir, target_path, subpath, viewer, *,
                    recursive=False, dirs_only=False, show_hidden=False,
                    include_shared=True, search='', prompt_search='',
                    combined_search='', start_date=None, end_date=None):
    """The listing this viewer may see under `target_path`, unpaged.

    None when the target itself is hidden from them, or is a folder their
    listing would not name. Synchronous and filesystem-heavy; callers run it in an executor with `viewer` resolved on
    the event loop.
    """
    restrict_hidden = not _mobile_auth.can_manage_hidden(viewer)
    if restrict_hidden and hidden_file_paths([target_path], viewer):
        return None
    # Manual hidden-state needs to be known before list_files walks
    # the tree so recursive folder counts exclude hidden descendants
    # in the same way the final listing does.
    # Only verified current hidden paths may be used to pre-filter
    # exact files. Directory inheritance remains path-based via
    # hidden_set, while a replaced file at an old hidden path is
    # retained for content-aware annotation below.
    # One load, one verification pass: the verified paths pre-filter
    # exact files while the directory paths carry inheritance, and
    # fetching them separately parsed the state file twice per
    # listing (it reaches 350KB+ on a well-used install).
    verified_hidden, hidden_set, global_marks, unhide_overrides = \
        _combined_hidden_view(source, base_dir, viewer)
    verified_hidden_set = set(verified_hidden)
    # A folder the listing would not name opens like a missing one.
    if not _folder_visible(target_path, source, base_dir, viewer,
                           include_shared=include_shared, show_hidden=show_hidden,
                           hidden_paths=verified_hidden_set):
        return None
    # `search` already filters by filename inside list_files. For the
    # combined `q` case we want the union (filename OR prompt match),
    # so don't pre-filter by filename here — apply both checks after.
    results = list_files(
        base_dir, target_path,
        recursive=recursive or bool(prompt_search) or bool(combined_search),
        show_hidden=show_hidden,
        search='' if combined_search else search,
        start_date=start_date,
        end_date=end_date,
        dirs_only=dirs_only,
        hidden_paths=verified_hidden_set
    )
    if restrict_hidden:
        forbidden = hidden_file_paths(
            [os.path.join(base_dir, r['path']) for r in results], viewer)
        results = [r for r in results
                   if os.path.join(base_dir, r['path']) not in forbidden]
    if source == 'input':
        # Alias files must remain at the input root so stock Load Image
        # accepts them, but they are implementation details and should
        # never be moved or deleted through the mobile file browser.
        results = [
            r for r in results
            if not (r.get('path') or '').startswith(_mobile_input_aliases.ALIAS_PREFIX)
        ]

    # Additional prompt search filter (requires reading image metadata).
    # Backed by an mtime-keyed in-memory cache so repeat searches don't
    # re-open every file. Matches the lowercased prompt JSON text as a
    # substring against the lowercased query.
    if prompt_search:
        results = [
            r for r in results
            if prompt_search in get_cached_prompt_text(os.path.join(base_dir, r['path']))
        ]

    # Combined search: filename OR prompt JSON match.
    if combined_search:
        def matches_combined(entry):
            if entry_matches_name_or_path(entry, combined_search, subpath):
                return True
            return combined_search in get_cached_prompt_text(
                os.path.join(base_dir, entry['path'])
            )
        results = [r for r in results if matches_combined(r)]

    # Dot-prefixed segments are always hidden, independent of any
    # manual state — annotate this first so it's visible even when
    # show_hidden=True (list_files already excludes dot-hidden
    # entries when show_hidden=False, so this only ever matters for
    # display in the show_hidden=True case).
    for r in results:
        rel = r.get('path', '')
        if rel and any(seg.startswith('.') for seg in rel.split('/')):
            r['hidden'] = True

    # Single content-hash-aware pass: sets favorite/rejected/
    # hiddenSelf/hidden flags, rediscovers entries whose file moved
    # externally, and applies hidden's folder inheritance via
    # hidden_set. Do not prune missing paths here: a listing is a
    # read, and folders can be transiently absent while external
    # tools move/mount/generate them.
    _mobile_file_state.annotate_listing(
        _viewer_file_state_path(viewer),
        source,
        base_dir,
        results,
        hidden_set,
    )
    # Global hidden state (the admin store) and the viewer's
    # overrides of it: a publisher-hidden file shows as hidden for
    # every viewer, but any viewer may unhide it FOR THEMSELVES —
    # their override beats both the global mark and folder
    # inheritance, though never a dot-prefix (structural) or their
    # own explicit hide (exclusivity prevents that coexisting).
    if global_marks or unhide_overrides:
        for r in results:
            rel = r.get('path', '')
            if not r.get('hidden') and rel in global_marks:
                r['hidden'] = True
            elif (r.get('hidden') and not r.get('hiddenSelf')
                    and rel in unhide_overrides
                    and not any(seg.startswith('.')
                                for seg in rel.split('/'))):
                r['hidden'] = False
    if not show_hidden:
        results = [r for r in results if not r.get('hidden')]

    # Ownership last: everything above it is presentation, this is the
    # access boundary. Without it the listing walks the tree off disk
    # and hands every account the whole thing — names, sizes and folder
    # structure — even though the bytes behind them are refused.
    results = _filter_by_ownership(results, source, base_dir, viewer,
                                   include_shared, show_hidden=show_hidden,
                                   hidden_paths=verified_hidden_set)

    return results
