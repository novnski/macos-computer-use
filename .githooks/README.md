# Repository hooks

Enable the tracked hooks once per clone:

```sh
git config core.hooksPath .githooks
```

The pre-commit hook checks only staged blobs and blocks authored files over 5,000 estimated tokens
(`bytes / 4`). Standard lockfiles, Git-detected binaries and the explicit codegen outputs listed in
`crates/mcu-staged-size/src/lib.rs` are excluded. Its failure output gives file-type-specific
instructions for splitting oversized files.

Run the same check manually with `./scripts/mcu-dev check-staged-size`.
