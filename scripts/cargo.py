#!/usr/bin/env python3
"""Project-scoped Cargo admission/cache policy. Python stdlib supplies POSIX flock.

No global Cargo shim; no managed targets; no automatic target deletion.
See docs/features/rust-build-cache.md for the failure contract and verification.
"""
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

GIB = 1024 ** 3
ROOT = Path(__file__).resolve().parent.parent
LIMIT = 24 * GIB
RESERVE = 4 * GIB
FREE = 50 * GIB
CACHE_LIMIT = 8 * GIB


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def storage(path):
    """Count sparse files conservatively; never follow a target/cache symlink."""
    if path.is_symlink():
        raise ValueError(f"Refusing symlink storage: {path}")
    total = 0
    if not path.exists():
        return 0
    def unreadable(error):
        # A compiler can remove an enumerated temporary directory before scandir.
        # Its bytes are gone; preserve fatal handling of roots and all other errors.
        if (isinstance(error, FileNotFoundError) and error.filename
                and Path(error.filename) != path
                and Path(error.filename).is_relative_to(path)):
            return
        raise error

    for directory, dirs, files in os.walk(path, followlinks=False, onerror=unreadable):
        for name in dirs + files:
            item = Path(directory) / name
            try:
                st = item.lstat()
            except FileNotFoundError:
                continue  # Cargo may atomically replace outputs during a sample.
            if not item.is_symlink():
                total += max(st.st_size, st.st_blocks * 512)
    return total


def plain(command, **kwargs):
    return subprocess.run(command, check=True, capture_output=True, text=True,
                          timeout=120, **kwargs)


def main():
    if git("rev-parse", "--show-toplevel").decode().strip() != str(ROOT):
        raise ValueError("Cargo wrapper must live in the Git worktree root/scripts")
    common = Path(os.fsdecode(git("rev-parse", "--git-common-dir")).strip())
    common = (ROOT / common).resolve()
    identity = hashlib.sha256(os.fsencode(common)).hexdigest()[:16]
    cache = Path.home() / "Library/Caches/macos-computer-use/rust" / identity
    for path in (cache, *cache.parents):
        if path.is_symlink():
            raise ValueError(f"Refusing symlink cache ancestor: {path}")
    args = sys.argv[1:]
    if not args or args == ["--help"]:
        print("python3 scripts/cargo.py build|check|clippy|fmt|metadata [Cargo args]\n"
              "python3 scripts/cargo.py --status|--gc\n"
              "Private targets, 8 GiB action cache, 24 GiB aggregate cap, 4 GiB reservation, "
              "50 GiB free floor. See docs/features/rust-build-cache.md")
        return 0
    status = args == ["--status"]
    gc = args == ["--gc"]
    command = args[0]
    if not status and not gc and command not in ("build", "check", "clippy", "fmt", "metadata"):
        raise ValueError("Use build/check/clippy/fmt/metadata; run fixtures and E2Es in a VM")
    mode = os.environ.get("MCU_BUILD_CACHE", "auto")
    if mode not in ("auto", "0", "1"):
        raise ValueError("MCU_BUILD_CACHE must be auto, 0, or 1")
    wait = float(os.environ.get("MCU_BUILD_WAIT_SECONDS", "900"))
    if not math.isfinite(wait) or not 0 <= wait <= 3600:
        raise ValueError("MCU_BUILD_WAIT_SECONDS must be finite and between 0 and 3600")
    reserve_gib = float(os.environ.get("MCU_BUILD_RESERVE_GIB", "4"))
    if not math.isfinite(reserve_gib) or not 0.25 <= reserve_gib <= 16:
        raise ValueError("MCU_BUILD_RESERVE_GIB must be finite and between 0.25 and 16")
    reservation = int(reserve_gib * GIB)
    # Do not allow a target override to invalidate packaging or aggregate accounting.
    for name in ("CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR", "CARGO_BUILD_BUILD_DIR"):
        if os.environ.get(name):
            raise ValueError(f"Unset {name}; mutable outputs must stay in this checkout target/")
    for arg in args:
        if arg == "--":
            break
        if any(arg == flag or arg.startswith(flag + "=") for flag in
               ("--target-dir", "--build-dir", "--config", "--manifest-path", "--out-dir", "--artifact-dir")):
            raise ValueError(f"Path/config override is outside the build budget: {arg}")
    cargo = shutil.which("cargo") or str(Path.home() / ".cargo/bin/cargo")
    binary = shutil.which("mbx") or str(Path.home() / ".local/bin/mbx")
    available = Path(binary).is_file()
    if mode == "1" and not available:
        raise ValueError("mbx 1.26.0 is required but unavailable; see the Rust cache guide")
    env = dict(os.environ)
    # Ignore inherited mbx policy and wrappers; this integration has one explicit owner.
    for name in list(env):
        if name.startswith("MBX_") or name in ("RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"):
            del env[name]
    env.update({
        "CARGO_TARGET_DIR": str(ROOT / "target"),
        "CARGO_BUILD_BUILD_DIR": str(ROOT / "target"),
        "MBX_CACHE_DIR": str(cache), "MBX_INCREMENTAL": "true",
        "MBX_SHARE_WORKSPACE_ROOT": "false", "MBX_SHARE_OUT_DIR": "false",
        "MBX_TARGET_VIEWS": "0", "MBX_RESTORE_HARDLINK": "0",
        "MBX_LEARNED_INCREMENTAL": "0", "MBX_SEED_INCREMENTAL": "0",
        "MBX_LINKER": "system", "MBX_SAVINGS": "plain", "MBX_GC_MAX_SIZE": "8GiB",
        "MBX_GC_AUTO": "false", "MBX_REMOTE_URL": "", "MBX_DISPLAY": "plain",
        "MBX_TARGET_MAX_AGE": "none", "MBX_TARGET_MAX_SIZE": "none",
        "MBX_GC_INCREMENTAL_MAX_AGE": "none", "MBX_GC_INCREMENTAL_MAX_SIZE": "none",
        "MBX_GC_MAX_TOTAL_SIZE": "none", "MBX_GC_MIN_FREE_SIZE": "none",
    })

    def snapshot():
        rows = []
        for field in git("worktree", "list", "--porcelain", "-z").split(b"\0"):
            if not field.startswith(b"worktree "):
                continue
            checkout = Path(os.fsdecode(field[9:]))
            for relative in ("target", "build/swift-cache"):
                path = checkout / relative
                rows.append({"path": str(path), "bytes": storage(path)})
        rows.append({"path": str(cache), "bytes": storage(cache)})
        floor = min(FREE, shutil.disk_usage(ROOT).total // 10,
                    shutil.disk_usage(Path.home()).total // 10)
        return {"paths": rows, "totalBytes": sum(x["bytes"] for x in rows),
                "freeBytes": min(shutil.disk_usage(ROOT).free,
                                 shutil.disk_usage(cache if cache.exists() else Path.home()).free),
                "limitBytes": LIMIT, "reservationBytes": reservation,
                "freeFloorBytes": floor, "cacheLimitBytes": CACHE_LIMIT}

    if status:
        print(json.dumps(snapshot(), indent=2))
        return 0
    # Never unlink this inode. Kernel releases flock after the last inheriting child exits.
    lock_path = common / "mcu-build.lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        started = time.monotonic()
        notice = started
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                now = time.monotonic()
                if now - started >= wait:
                    print("Build queue timed out; current owner was left alone", file=sys.stderr)
                    return 75
                if now >= notice:
                    lock.seek(0)
                    print(f"Build queued behind {lock.read().strip()}; waiting up to {wait:g}s", flush=True)
                    notice = now + 15
                time.sleep(min(0.2, max(0.001, wait - (now - started))))
        lock.seek(0)
        lock.truncate()
        lock.write(json.dumps({"pid": os.getpid(), "root": str(ROOT), "args": args}))
        lock.flush()
        def cache_stats():
            data = json.loads(plain([binary, "cache", "stats", "--json"], env=env).stdout)
            if Path(data["store"]).resolve() != cache / "actions" or type(data.get("total_bytes")) is not int:
                raise ValueError("Unexpected mbx store or size accounting")
            return data

        def collect():
            if not available:
                if storage(cache) > CACHE_LIMIT:
                    raise ValueError("Oversized cache requires mbx 1.26.0 for safe collection")
                return
            version = plain([binary, "--version"], env=env).stdout.strip()
            if version != "mbx 1.26.0":
                raise ValueError(f"Unverified cache version: {version}; use MCU_BUILD_CACHE=0")
            if cache_stats()["total_bytes"] > CACHE_LIMIT or gc:
                result = plain([binary, "gc", "--max-size", "8GiB", "--json"], env=env)
                (common / "mcu-cache-last-gc.json").write_text(result.stdout)
                if cache_stats()["total_bytes"] > CACHE_LIMIT:
                    raise ValueError("Cache remains oversized after collection; build not admitted")

        # Fallback must remain usable when diagnosing a broken cache executable.
        if mode != "0" or gc:
            collect()
        before = snapshot()
        if gc:
            print(json.dumps(before, indent=2))
            return 0
        if before["totalBytes"] + reservation > LIMIT or before["freeBytes"] < before["freeFloorBytes"] + reservation:
            print("Build storage admission refused; inspect scripts/cargo.py --status; "
                  "no targets deleted", file=sys.stderr)
            return 75
        use_cache = available and mode != "0" and command in ("build", "check", "clippy")
        if not use_cache and command in ("build", "check", "clippy"):
            print("Using plain Cargo; shared compiler cache disabled or unavailable", flush=True)
        executable = binary if use_cache else cargo
        # Hold the repository lock through every compiler descendant even if this parent dies.
        child = subprocess.Popen([executable, *args], cwd=ROOT, env=env,
                                 start_new_session=True, pass_fds=(lock.fileno(),))
        interrupted = []

        def stop(signum, _frame=None):
            interrupted.append(signum)
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

        signal.signal(signal.SIGINT, stop)
        signal.signal(signal.SIGTERM, stop)
        violation = None
        stop_time = None
        next_sample = 0
        try:
            while child.poll() is None:
                if time.monotonic() >= next_sample:
                    current = snapshot()
                    if current["totalBytes"] > LIMIT or current["freeBytes"] < current["freeFloorBytes"]:
                        violation = "Build stopped at storage ceiling/free-space floor"
                        stop(signal.SIGTERM)
                    next_sample = time.monotonic() + 2
                if interrupted:
                    stop_time = stop_time or time.monotonic()
                    if time.monotonic() - stop_time > 5:
                        try:
                            os.killpg(child.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                try:
                    child.wait(timeout=0.1)
                except subprocess.TimeoutExpired:
                    pass
        finally:
            if child.poll() is None:
                stop(signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        exit_code = child.wait()
        if mode != "0":
            try:
                collect()
            except (ValueError, OSError, subprocess.SubprocessError) as error:
                if exit_code == 0 and not interrupted:
                    raise
                print(f"Post-build cache collection failed: {error}", file=sys.stderr)
        after = snapshot()
        if after["totalBytes"] > LIMIT or after["freeBytes"] < after["freeFloorBytes"]:
            violation = "Build ended above storage ceiling/free-space floor"
        report = {"root": str(ROOT), "args": args, "cache": use_cache,
                  "wallMs": round((time.monotonic() - started) * 1000),
                  "exit": exit_code, "violation": violation, "before": before, "after": after}
        (common / "mcu-build-last.json").write_text(json.dumps(report, indent=2) + "\n")
        if violation:
            print(violation, file=sys.stderr)
            return 75
        return 128 + interrupted[0] if interrupted else (exit_code if exit_code >= 0 else 128 - exit_code)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError, KeyError) as error:
        print(f"Cargo workflow: {error}", file=sys.stderr)
        sys.exit(2)
