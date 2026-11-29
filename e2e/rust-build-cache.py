#!/usr/bin/env python3
"""Real Git/Cargo/mbx/process E2E, guest-only. Failure inventory is in the cache guide.

Uses a read-only public toolchain share, no copied credentials or registry download.
All temporary targets/worktrees are owned here and removed after collecting evidence.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import tempfile
import time

if os.environ.get("MACOS_COMPUTER_USE_E2E_VM") != "1":
    raise RuntimeError("Rust cache E2E is guest-only")
PROJECT = Path(__file__).resolve().parent.parent
ARTIFACT = PROJECT / "artifacts/rust-build-cache"
ARTIFACT.mkdir(parents=True, exist_ok=True)
(ARTIFACT / "result.json").unlink(missing_ok=True)
shared = Path("/Volumes/My Shared Files")
env = dict(os.environ, PATH=f"{shared}/rust/bin:{shared}/mbx:" + os.environ["PATH"])
env["CARGO_HOME"] = str(ARTIFACT / "cargo-home")  # Empty: proves no registry credentials are needed.
env["MCU_BUILD_CACHE"] = "1"
# This complete standard-library-only graph is <10 MiB. Keep the real guest's
# free-space floor and aggregate cap; it does not need a GPUI workspace reservation.
env["MCU_BUILD_RESERVE_GIB"] = "0.25"
env["GIT_CONFIG_NOSYSTEM"] = "1"
env["GIT_CONFIG_GLOBAL"] = "/dev/null"
checks = []
logs = []
children = []


def run(args, cwd, expected=0, extra=None):
    index = len(logs)
    output = ARTIFACT / f"command-{index}.log"
    started = time.monotonic()
    result = subprocess.run(args, cwd=cwd, env=env | (extra or {}),
                            capture_output=True, text=True, timeout=120)
    output.write_text(result.stdout + result.stderr)
    logs.append({"args": list(map(str, args)), "cwd": str(cwd), "exit": result.returncode,
                 "wallMs": round((time.monotonic() - started) * 1000), "log": str(output)})
    assert result.returncode == expected, f"{args}: {result.returncode}, expected {expected}; {output}"
    return result


def cargo(root, *args, expected=0, extra=None):
    return run([str(PROJECT / "dist/mcu-dev"), "cargo", "--source-checkout", str(root), "--", *args], root, expected, extra)


def record(name, **details):
    checks.append({"name": name, "outcome": "passed", **details})


def wait_for(predicate, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("Timed out waiting for real build process")


def background(root, name, extra=None):
    output = ARTIFACT / f"{name}.log"
    with output.open("w") as handle:
        child = subprocess.Popen([str(PROJECT / "dist/mcu-dev"), "cargo", "--source-checkout", str(root), "--", "build", "--locked", "--offline"],
                                 cwd=root, env=env | (extra or {}), stdout=handle, stderr=handle)
    children.append(child)
    return child


temp = Path(tempfile.mkdtemp(prefix="mcu-cache-e2e-"))
cache = None
try:
    first, second, dep = temp / "first", temp / "second", temp / "dependency"
    first.mkdir()
    dep.mkdir()
    (dep / "src").mkdir()
    (dep / "Cargo.toml").write_text('[package]\nname="cache-dependency"\nversion="0.1.0"\nedition="2024"\n[workspace]\n')
    (dep / "src/lib.rs").write_text('pub fn value() -> &\'static str { "original" }\n')
    (first / "scripts").mkdir()
    (first / "src").mkdir()
    shutil.copy2(PROJECT / "scripts/cargo.py", first / "scripts/cargo.py")
    shutil.copy2(PROJECT / ".mbx.toml", first / ".mbx.toml")
    (first / "Cargo.toml").write_text('''[package]
name="cache-fixture"
version="0.1.0"
edition="2024"
[dependencies]
cache-dependency={path="../dependency"}
[profile.dev]
incremental=false
debug="line-tables-only"
''')
    (first / "src/main.rs").write_text('fn main() { println!("{}", cache_dependency::value()); }\n')
    # A real build script gives contention/cancellation an observable condition, no fixed sleep gate.
    (first / "build.rs").write_text('''fn main() {
        println!("cargo:rerun-if-env-changed=FIXTURE_WAIT");
        if let Ok(file) = std::env::var("FIXTURE_WAIT") {
            std::fs::write(format!("{file}.ready"), std::process::id().to_string()).unwrap();
            while !std::path::Path::new(&file).exists() {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
    }''')
    run(["git", "init", "-q"], first)
    run(["git", "add", "."], first)
    run(["git", "-c", "user.name=MCU Cache E2E", "-c", "user.email=fixture@invalid", "commit", "-qm", "fixture"], first)
    run(["cargo", "generate-lockfile", "--offline"], first)
    run(["git", "add", "Cargo.lock"], first)
    run(["git", "-c", "user.name=MCU Cache E2E", "-c", "user.email=fixture@invalid", "commit", "-qm", "lock"], first)
    run(["git", "worktree", "add", "--detach", str(second)], first)
    before = json.loads(cargo(first, "--status").stdout)
    cache = Path(before["paths"][-1]["path"])
    cargo(first, "build", "--locked", "--offline")
    cold = logs[-1]
    cargo(second, "build", "--locked", "--offline")
    warm = logs[-1]
    # mbx emits explicit restored counts; preserve the complete real-process output.
    warm_text = Path(warm["log"]).read_text()
    assert re.search(r"[1-9]\d* (?:hits?|restored)", warm_text.lower()), warm_text
    a = first / "target/debug/cache-fixture"
    b = second / "target/debug/cache-fixture"
    assert run([str(a)], first).stdout.strip() == "original"
    assert run([str(b)], second).stdout.strip() == "original"
    record("cross-worktree cache restoration", cold=cold, warm=warm,
           firstSha256=hashlib.sha256(a.read_bytes()).hexdigest(),
           secondSha256=hashlib.sha256(b.read_bytes()).hexdigest())
    (second / "src/main.rs").write_text('fn main() { println!("changed"); }\n')
    cargo(second, "build", "--locked", "--offline")
    assert run([str(b)], second).stdout.strip() == "changed"
    assert run([str(a)], first).stdout.strip() == "original"
    record("changed source and independent binary ownership")
    (second / "src/main.rs").write_text('this is invalid Rust\n')
    cargo(second, "build", "--locked", "--offline", expected=101)
    record("compiler exit 101 preserved without retry")
    run(["git", "restore", "src/main.rs"], second)
    for extra in ({"MCU_BUILD_WAIT_SECONDS": "nan"}, {"MCU_BUILD_RESERVE_GIB": "nan"},
                  {"MCU_BUILD_RESERVE_GIB": "0"}, {"CARGO_TARGET_DIR": str(temp / "escape")}):
        cargo(first, "check", expected=2, extra=extra)
    cargo(first, "check", "--target-dir", str(temp / "escape"), expected=2)
    record("invalid waiting and target overrides rejected")
    # A sparse logical file exercises the limit without consuming 33 GiB of physical SSD.
    oversized = first / "target/oversized-fixture"
    with oversized.open("wb") as handle:
        handle.truncate(33 * 1024 ** 3)
    cargo(second, "check", expected=75)
    oversized.unlink()
    record("aggregate worktree storage refuses sparse oversize")
    moved = first / "target-owned"
    (first / "target").rename(moved)
    (first / "target").symlink_to(moved, target_is_directory=True)
    cargo(first, "check", expected=2)
    (first / "target").unlink()
    moved.rename(first / "target")
    record("symlink target refused")
    sentinel = first / "target/do-not-delete"
    sentinel.write_text("owned evidence")
    cargo(first, "--gc")
    assert sentinel.read_text() == "owned evidence"
    record("cache collection preserves checkout outputs")
    release = temp / "release"
    owner = background(first, "owner", {"FIXTURE_WAIT": str(release)})
    wait_for(lambda: Path(str(release) + ".ready").exists())
    cargo(second, "check", expected=75, extra={"MCU_BUILD_WAIT_SECONDS": "0"})
    queued = background(second, "queued", {"MCU_BUILD_WAIT_SECONDS": "30"})
    wait_for(lambda: "queued behind" in (ARTIFACT / "queued.log").read_text())
    queued.terminate()
    assert queued.wait(timeout=10) != 0
    assert owner.poll() is None
    record("zero-timeout and queued cancellation preserve owner")
    successor = background(second, "successor", {"MCU_BUILD_WAIT_SECONDS": "30"})
    wait_for(lambda: "queued behind" in (ARTIFACT / "successor.log").read_text())
    release.touch()
    assert owner.wait(timeout=30) == 0
    assert successor.wait(timeout=30) == 0
    record("queued worktree starts after owner releases")
    # Cancel an admitted real compiler/build-script group and then rebuild successfully.
    release2 = temp / "release2"
    owner2 = background(first, "cancel-owner", {"FIXTURE_WAIT": str(release2)})
    wait_for(lambda: Path(str(release2) + ".ready").exists())
    owner2.terminate()
    assert owner2.wait(timeout=15) == 143
    stopped_pid = int(Path(str(release2) + ".ready").read_text())
    assert subprocess.run(["kill", "-0", str(stopped_pid)], capture_output=True).returncode != 0
    cargo(second, "build", "--locked", "--offline", extra={"MCU_BUILD_WAIT_SECONDS": "0"})
    record("admitted cancellation releases compiler group and lock")
    release3 = temp / "release3"
    owner3 = background(first, "killed-parent", {"FIXTURE_WAIT": str(release3)})
    wait_for(lambda: Path(str(release3) + ".ready").exists())
    owner3.kill()
    assert owner3.wait(timeout=10) == -signal.SIGKILL
    cargo(second, "check", expected=75, extra={"MCU_BUILD_WAIT_SECONDS": "0"})
    release3.touch()
    cargo(second, "check", "--locked", "--offline", extra={"MCU_BUILD_WAIT_SECONDS": "30"})
    record("SIGKILL parent leaves admission locked until compiler descendants exit")
    cargo(first, "check", "--locked", "--offline", extra={"MCU_BUILD_CACHE": "0"})
    record("explicit plain Cargo fallback remains guarded")
    after = json.loads(cargo(first, "--status").stdout)
    result = {"outcome": "passed", "checks": checks, "commands": logs, "before": before, "after": after}
    (ARTIFACT / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({"outcome": "passed", "checks": len(checks), "artifact": str(ARTIFACT)}))
finally:
    for child in children:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=15)
    # Only disposable paths whose exact ownership was established by this invocation.
    if cache is not None and cache.parent == Path.home() / "Library/Caches/macos-computer-use/rust":
        shutil.rmtree(cache, ignore_errors=True)
    shutil.rmtree(temp)
    # Export before the session's automatic shutdown; no targets/Cargo home cross to the host.
    if os.environ.get("MCU_VM_E2E_ARTIFACTS"):
        session = Path(os.environ["MCU_VM_E2E_ARTIFACTS"])
        assert shared / "out" in session.parents, "Artifact export must stay in the session share"
        destination = session / "rust-build-cache-artifacts"
        destination.mkdir(exist_ok=True)
        for source in ARTIFACT.iterdir():
            if source.is_file() and source.suffix in (".json", ".log"):
                shutil.copy2(source, destination / source.name)
