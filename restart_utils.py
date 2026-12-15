import subprocess
import sys


def build_restart_exec_args() -> tuple[str, list[str]]:
    """Restart with the running interpreter, preserving the original launch arguments.

    sys.orig_argv[0] is not reused: a Windows venv launcher re-executes the base
    interpreter, so orig_argv[0] names the base Python while sys.executable is
    the venv one.
    """
    executable = sys.executable
    original_argv = getattr(sys, "orig_argv", None)
    if isinstance(original_argv, list) and original_argv and all(
        isinstance(arg, str) for arg in original_argv
    ):
        argv = [executable, *original_argv[1:]]
    else:
        argv = [executable, *sys.argv]

    return executable, quote_argv_for_platform(argv)


def quote_argv_for_platform(argv: list[str], platform: str | None = None) -> list[str]:
    """Quote each argument for os.execv on Windows.

    On Windows, os.execv joins argv with spaces and does no quoting, so the new
    process splits "C:\\AI Stuff\\python.exe" into two arguments and ComfyUI
    never comes back. Each argument is quoted the way the C runtime parses it
    back. The executable path passed separately to os.execv stays unquoted.
    """
    if (platform or sys.platform) != "win32":
        return list(argv)
    return [subprocess.list2cmdline([arg]) for arg in argv]
