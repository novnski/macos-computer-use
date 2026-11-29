#!/usr/bin/env python3
"""Compatibility entry point for existing commands and historical Rust checkouts."""
import os
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
launcher = root / "scripts/mcu-cargo"
if launcher.is_file():
    os.execv(launcher, [str(launcher), *sys.argv[1:]])

# A historical packager copies only this file into its detached worktree.
# The native driver is staged by the current build. Frozen Bun packagers
# create their detached worktree directly below the invoking build directory.
driver = root / "target/debug/mcu-predecessor-guard"
if not driver.is_file() and root.parent.name == "build" and root.name.startswith("previous-source-"):
    driver = root.parent.parent / "target/debug/mcu-dev"
if not driver.is_file():
    sys.exit("Missing native Cargo guard for selected checkout")
os.execv(driver, [str(driver), "cargo", "--source-checkout", str(root), "--", *sys.argv[1:]])
