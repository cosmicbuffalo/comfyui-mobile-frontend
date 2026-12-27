"""Private mobile state, outside ComfyUI's served user directories."""
import contextlib
import errno
import json
import logging
import os
from pathlib import Path
import shutil
import stat
import tempfile
import threading

import folder_paths
import mobile_common
from json_cache_io import atomic_write_json

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None
try:
    import msvcrt
except ImportError:
    msvcrt = None

logger = logging.getLogger(__name__)

RELAY_STATE_FILE = "live_activity_relay_state.json"
_lock = threading.Lock()
_root = None
_blocked = set()


def _mode(path):
    try:
        return path.lstat().st_mode
    except FileNotFoundError:
        return 0


def _restrict(path, mode):
    # Some mounts have no permissions to set; the location is what keeps
    # ComfyUI from serving these files.
    try:
        path.chmod(mode)
    except OSError as exc:
        logger.warning("Cannot restrict mobile store %s (%s)", path.name, type(exc).__name__)


def _is_link(path):
    """A symlink or a Windows junction. /userdata can make neither, so one in
    the old folder is the operator's."""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    junction = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", None)
    return stat.S_ISLNK(info.st_mode) or (
        junction is not None and getattr(info, "st_reparse_tag", 0) == junction)


def _sync_directory(path):
    try:
        handle = os.open(path, os.O_RDONLY)
    except OSError:
        return  # Windows cannot open a directory.
    try:
        os.fsync(handle)
    except OSError as exc:
        if exc.errno not in (errno.EINVAL, errno.ENOTSUP, errno.EBADF, errno.EACCES, errno.EPERM):
            raise
    finally:
        os.close(handle)


def _directory(path):
    if not _mode(path):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        _sync_directory(path.parent)
    mode = _mode(path)
    if _is_link(path) or not stat.S_ISDIR(mode):
        raise NotADirectoryError(path)
    if stat.S_IMODE(mode) != 0o700:
        _restrict(path, 0o700)


def _secure_files(directory):
    for path in directory.iterdir():
        try:
            mode = _mode(path)
            if stat.S_ISDIR(mode):
                _directory(path)
                _secure_files(path)
            elif stat.S_ISREG(mode):
                if stat.S_IMODE(mode) != 0o600:
                    _restrict(path, 0o600)
            else:
                raise OSError("Unexpected private store type")
        except OSError as exc:
            logger.warning("Cannot secure mobile store %s (%s)", path.name, type(exc).__name__)
            _blocked.add(path)


@contextlib.contextmanager
def _startup_lock(root):
    """One ComfyUI at a time moves a user folder's files. Released by the
    system if the process dies."""
    with open(root / ".migration.lock", "a+b") as handle:
        try:
            if fcntl is not None:
                fcntl.flock(handle, fcntl.LOCK_EX)
            elif msvcrt is not None:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        except OSError as exc:
            logger.warning("Cannot lock the mobile store (%s)", type(exc).__name__)
        yield


def _copy(source, target):
    """Publish a complete private copy, unless one is already there."""
    with source.open("rb") as src:
        tmp = tempfile.NamedTemporaryFile(dir=target.parent, delete=False)
        try:
            with tmp:
                shutil.copyfileobj(src, tmp)
                tmp.flush()
                os.fsync(tmp.fileno())
            try:
                os.link(tmp.name, target)  # Unlike a rename, never replaces.
            except FileExistsError:
                pass
            except OSError:
                # No hard links here, so the lock is what keeps others out.
                if not _mode(target):
                    os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _remove(path):
    try:
        if stat.S_ISDIR(_mode(path)) and not _is_link(path):
            if not any(path.iterdir()):
                path.rmdir()
        else:
            path.unlink(missing_ok=True)
    except FileNotFoundError:
        pass
    except OSError as exc:
        logger.warning("Cannot remove the old mobile %s (%s), will retry", path.name, type(exc).__name__)


def _read_record(marker):
    """The paths still to be moved, or None to consider every old file."""
    if marker in _blocked:
        raise OSError("Unsafe migration record")
    if not _mode(marker):
        return None
    try:
        names = json.loads(marker.read_text(encoding="utf-8"))
    except ValueError:
        names = None
    if isinstance(names, list) and all(isinstance(name, str) for name in names):
        return {marker.parent / name for name in names}
    # Start over: files already moved win, so nothing is overwritten.
    logger.warning("Mobile migration record is damaged, checking the old folder again")
    return None


class _Migration:
    """Moves each old file once. An old file goes only when its private copy is
    known to be on disk; after that the old folder is cleaned up but never read
    again, because anyone can write there through /userdata."""

    def __init__(self, root):
        self.root = root
        self.push = root / "push"
        self.old = root.parent / "default" / "mobile"
        self.marker = root / ".migration.json"
        self.pending = _read_record(self.marker)
        self.failed = set()

    def wanted(self, target):
        return self.pending is None or target in self.pending or target.parent in self.pending

    def fail(self, target, exc):
        logger.warning("Mobile migration failed for %s (%s), will retry",
                       target.relative_to(self.root), type(exc).__name__)
        # A whole folder can fail when only some of its files are still due.
        paths = {target}
        if not self.wanted(target):
            paths = {path for path in self.pending if path.parent == target}
        self.failed |= paths
        _blocked.update(paths)

    def move_file(self, source, target, keep=False):
        if self.wanted(target):
            try:
                mode = _mode(source)
                if not mode or (stat.S_ISDIR(mode) and not _is_link(source)):
                    return  # We never stored a directory under these names.
                if target in _blocked:
                    raise OSError("Private store blocked")
                if not _mode(target):
                    if not source.is_file():
                        raise OSError("Unexpected store type")
                    _copy(source, target)
                if not stat.S_ISREG(_mode(target)):
                    raise OSError("Unexpected private store type")
                _sync_directory(target.parent)
            except FileNotFoundError as exc:
                # Without a working lock, another ComfyUI may have moved it first.
                if _mode(source) or not stat.S_ISREG(_mode(target)):
                    self.fail(target, exc)
                return
            except (OSError, RuntimeError) as exc:
                self.fail(target, exc)
                return
        if not keep:
            _remove(source)

    def move_push(self):
        source, target = self.old / "push", self.push
        due = self.pending is None or any(target in (path, path.parent) for path in self.pending)
        try:
            mode = _mode(source)
            linked = _is_link(source)
            if not mode or not (linked or stat.S_ISDIR(mode)):
                return
            if due:
                source.resolve(strict=True)  # An unmounted drive has nothing to say.
                if target in _blocked:
                    raise OSError("Private store blocked")
            # A junction or bind mount can make both names the same folder.
            same = source.is_dir() and target.is_dir() and source.samefile(target)
            children = [] if same or (linked and not due) else list(source.iterdir())
        except (OSError, RuntimeError) as exc:
            if due:
                self.fail(target, exc)
            return
        for child in children:
            # What a link leads to is the operator's: import it, leave it alone.
            self.move_file(child, target / child.name, keep=linked)
        if linked:
            if not any(target in (path, path.parent) for path in self.failed):
                _remove(source)
        elif not same:
            _remove(source)

    def old_folder_is_readable(self):
        try:
            for folder in (self.old.parent, self.old):
                if _is_link(folder):
                    folder.resolve(strict=True)
            if not self.old.is_dir():
                return False
            if self.old.samefile(self.root):
                logger.warning("The user folder's mobile directory links to the private one; remove that link")
                return False
            return True
        except (OSError, RuntimeError):
            # An unmounted drive is not a fresh install.
            if self.pending != set():
                raise
            return False

    def move_cached_relay_state(self):
        """A build without the push directory kept it in the extension's cache,
        which other user folders share and ComfyUI doesn't serve."""
        relay = self.push / RELAY_STATE_FILE
        if not self.wanted(relay) or self.push in _blocked or relay in _blocked:
            return
        cache = Path(mobile_common.CACHE_DIR)
        try:
            if _is_link(cache):
                cache.resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            self.fail(relay, exc)
            return
        self.move_file(cache / RELAY_STATE_FILE, relay, keep=True)

    def run(self):
        try:
            _directory(self.push)
        except OSError as exc:
            self.fail(self.push, exc)
            _blocked.add(self.push)
        if self.old_folder_is_readable():
            for name in ("feedback_follows.json", "telemetry.json"):
                self.move_file(self.old / name, self.root / name)
            self.move_push()
            # Left behind when a write was interrupted.
            for prefix in (".feedback_follows.", ".telemetry."):
                for leftover in self.old.glob(f"{prefix}*.json"):
                    _remove(leftover)
        self.move_cached_relay_state()
        if self.pending != self.failed:
            names = sorted(path.relative_to(self.root).as_posix() for path in self.failed)
            atomic_write_json(str(self.marker), names, prefix=".migration.")


def _migrate(root):
    _directory(root)
    with _startup_lock(root):
        _secure_files(root)
        _Migration(root).run()


def initialize():
    """Run before startup imports and on first access by a standalone caller."""
    global _root
    root = Path(folder_paths.get_user_directory()) / "__mobile"
    with _lock:
        if _root != root:
            _blocked.clear()
            try:
                _migrate(root)
            except (OSError, ValueError, RuntimeError) as exc:
                logger.warning("Mobile private storage initialization failed (%s), will retry", type(exc).__name__)
                _blocked.add(root)
            _root = root
        return str(root)


def store_path(name, directory=None):
    if Path(name).name != name:
        raise ValueError("Expected a private store filename")
    path = Path(directory or initialize()) / name
    # Never let a writer (especially key generation) supersede a failed move.
    if _root in _blocked or path.parent in _blocked or path in _blocked:
        raise OSError("Private store migration pending")
    return str(path)
