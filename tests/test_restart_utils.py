import sys

from restart_utils import build_restart_exec_args, quote_argv_for_platform


def test_build_restart_exec_args_preserves_original_python_invocation(monkeypatch):
    monkeypatch.setattr(
        sys,
        "orig_argv",
        ["/venv/bin/python", "-m", "comfyui.main", "--listen", "0.0.0.0"],
        raising=False,
    )
    monkeypatch.setattr(sys, "executable", "/venv/bin/python")
    monkeypatch.setattr(sys, "argv", ["main.py", "--listen", "0.0.0.0"])

    executable, argv = build_restart_exec_args()

    assert executable == "/venv/bin/python"
    assert argv == ["/venv/bin/python", "-m", "comfyui.main", "--listen", "0.0.0.0"]


def test_build_restart_exec_args_uses_venv_python_over_base_launcher(monkeypatch):
    # Windows venv launcher: orig_argv[0] is the base interpreter it re-executed.
    monkeypatch.setattr(
        sys,
        "orig_argv",
        [r"C:\Python312\python.exe", "main.py", "--listen"],
        raising=False,
    )
    monkeypatch.setattr(sys, "executable", r"C:\venv\Scripts\python.exe")
    monkeypatch.setattr(sys, "argv", ["main.py", "--listen"])

    executable, argv = build_restart_exec_args()

    assert executable == r"C:\venv\Scripts\python.exe"
    assert argv == [r"C:\venv\Scripts\python.exe", "main.py", "--listen"]


def test_build_restart_exec_args_falls_back_to_sys_argv_when_orig_argv_missing(monkeypatch):
    monkeypatch.delattr(sys, "orig_argv", raising=False)
    monkeypatch.setattr(sys, "executable", "/venv/bin/python")
    monkeypatch.setattr(sys, "argv", ["main.py", "--cpu"])

    executable, argv = build_restart_exec_args()

    assert executable == "/venv/bin/python"
    assert argv == ["/venv/bin/python", "main.py", "--cpu"]


def test_build_restart_exec_args_quotes_paths_with_spaces_on_windows(monkeypatch):
    # Portable ComfyUI unpacked under a folder with a space, launched by run_cpu.bat.
    python = r"C:\AI Stuff\ComfyUI_windows_portable\python_embeded\python.exe"
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(
        sys,
        "orig_argv",
        [r"..\python_embeded\python.exe", "-s", r"..\ComfyUI\main.py", "--cpu", "--windows-standalone-build"],
        raising=False,
    )
    monkeypatch.setattr(sys, "executable", python)

    executable, argv = build_restart_exec_args()

    assert executable == python
    assert argv == [f'"{python}"', "-s", r"..\ComfyUI\main.py", "--cpu", "--windows-standalone-build"]


def test_quote_argv_for_platform_round_trips_through_windows_parsing():
    args = [
        r"C:\AI Stuff\python.exe",
        r"C:\Users\John Smith\ComfyUI\main.py",
        "--output-directory",
        "C:\\out dir\\",
        'say "hi"',
        "",
    ]

    quoted = quote_argv_for_platform(args, platform="win32")

    # os.execv joins with plain spaces; the result must parse back to the same list.
    assert _parse_windows_command_line(" ".join(quoted)) == args


def test_quote_argv_for_platform_leaves_posix_arguments_alone():
    args = ["/opt/AI Stuff/bin/python", "main.py"]

    assert quote_argv_for_platform(args, platform="linux") == args


def _parse_windows_command_line(command_line):
    """The MSVC C runtime's argv parsing rules, for checking the quoting."""
    args, current, in_quotes, has_arg, i = [], [], False, False, 0
    while i < len(command_line):
        ch = command_line[i]
        if ch == "\\":
            run = 0
            while i < len(command_line) and command_line[i] == "\\":
                run += 1
                i += 1
            if i < len(command_line) and command_line[i] == '"':
                current.append("\\" * (run // 2))
                if run % 2:
                    current.append('"')
                    i += 1
            else:
                current.append("\\" * run)
            has_arg = True
            continue
        if ch == '"':
            in_quotes = not in_quotes
            has_arg = True
        elif ch in " \t" and not in_quotes:
            if has_arg:
                args.append("".join(current))
                current, has_arg = [], False
        else:
            current.append(ch)
            has_arg = True
        i += 1
    if has_arg:
        args.append("".join(current))
    return args
