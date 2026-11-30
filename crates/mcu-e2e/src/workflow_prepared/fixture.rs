//! The disposable checkout: a tracked project, controlled version probes, the real native
//! TypeScript compiler inside its dependency tree and a shell step for each package command.
//! The legacy lane gives it custom package entries. The native lane gives it the standard
//! entries and stand-ins for the two scripts those entries name.
use super::{Lane, Suite, TSCONFIG, macho};
use anyhow::{Context, Result, ensure};
use std::{
    env, fs,
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
    process::Command,
};

const TART: &str = r#"#!/bin/sh
if [ "$1" != list ]; then echo forbidden-vm-operation >&2; exit 99; fi
printf '[{"Name":"mcu-macos-27","State":"stopped"}]\n'
"#;
// Only the build compiles and publishes products. Both lanes share this ending.
macro_rules! build {
    () => {
        r#"app='build/macOS Computer Use Worker.app'
mkdir -p "$app/Contents/Resources" dist
xcrun swiftc fixture.swift -o "$app/fixture"
printf '{"fixture":true}' > "$app/Contents/Resources/rust-build-manifest.json"
printf original-output > dist/prepared-fixture-runtime
sum=$(/usr/bin/openssl dgst -sha256 -r dist/prepared-fixture-runtime)
printf '{"version":1,"runtime":"rust","products":[{"path":"dist/prepared-fixture-runtime","sha256":"%s"}]}' "${sum%% *}" > build/e2e-support-manifest.json
"#
    };
}
// Every package command records itself.
const STEP: &str = concat!(
    r#"#!/bin/sh
set -eu
printf '%s\n' "$1" >> checks.jsonl
[ "$1" = build ] || exit 0
"#,
    build!()
);
// The native lane: the standard entries name these two scripts, so the checkout carries
// stand-ins that record the check each command stands for.
pub(super) const NATIVE_PACKAGE: &str = r#"{"name":"prepared-workflow-fixture","scripts":{"check:source":"./scripts/mcu-dev check-source","check:rust":"./scripts/mcu-cargo fmt --all -- --check && ./scripts/mcu-cargo clippy --workspace --all-targets --locked -- -D warnings","build":"./scripts/mcu-dev build","check:catalog":"./scripts/mcu-dev check-catalog"}}"#;
const DRIVER: &str = concat!(
    r#"#!/bin/sh
set -eu
case "$*" in
check-source) name=check ;;
build) name=build ;;
check-catalog) name=catalog-check ;;
*) echo "unexpected driver command: $*" >&2; exit 64 ;;
esac
printf '%s\n' "$name" >> checks.jsonl
[ "$name" = build ] || exit 0
"#,
    build!()
);
const CARGO: &str = r#"#!/bin/sh
set -eu
case "$*" in
"fmt --all -- --check") name=fmt ;;
"clippy --workspace --all-targets --locked -- -D warnings") name=clippy ;;
*) echo "unexpected cargo command: $*" >&2; exit 64 ;;
esac
printf 'rust-check:%s\n' "$name" >> checks.jsonl
"#;
pub(super) const PACKAGE: &str = r#"{"name":"prepared-workflow-fixture","scripts":{"check":"/bin/sh fixture.sh check","check:source":"/bin/sh fixture.sh check","check:catalog":"/bin/sh fixture.sh catalog-check","check:rust":"/bin/sh fixture.sh rust-check","build":"/bin/sh fixture.sh build"}}"#;
fn copy_tree(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&source, &target)?;
        } else if kind.is_symlink() {
            symlink(fs::read_link(&source)?, &target)?;
        } else {
            fs::copy(&source, &target)?;
        }
    }
    Ok(())
}

impl Suite {
    pub(super) fn fixture(&mut self) -> Result<()> {
        if self.lane == Lane::Legacy {
            self.bun = env::split_paths(&env::var_os("PATH").unwrap_or_default())
                .map(|directory| directory.join("bun"))
                .find(|candidate| candidate.is_file())
                .context("bun is not on PATH; the legacy lane's coordinator requires it")?;
        } else {
            let reachable = self.javascript();
            ensure!(
                reachable.is_empty(),
                "a JavaScript tool is reachable on the native lane: {reachable:?}"
            );
            self.pass("javascript:none-on-path");
        }
        let architecture = match env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            other => other,
        };
        let compiler = self.project.join(format!(
            "node_modules/@typescript/typescript-darwin-{architecture}/lib"
        ));
        ensure!(
            macho(&compiler.join("tsc")).unwrap_or(false),
            "missing native TypeScript compiler in {}",
            compiler.display()
        );
        let root = self.root.clone();
        for directory in ["bin", "node_modules/.bin", "eval", "scripts"] {
            fs::create_dir_all(root.join(directory))?;
        }
        let probe = |name: &str| format!("#!/bin/sh\necho fixture-{name}-v1\n");
        for (name, body) in [
            ("tart", TART.to_owned()),
            ("rustc", probe("rustc")),
            ("cargo", probe("cargo")),
        ] {
            let path = root.join("bin").join(name);
            fs::write(&path, body)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
        }
        copy_tree(&compiler, &root.join("node_modules/native-typescript/lib"))?;
        symlink(
            "../native-typescript/lib/tsc",
            root.join("node_modules/.bin/tsc"),
        )?;
        symlink("missing-tool", root.join("node_modules/stale-tool"))?;
        let commands = match self.lane {
            Lane::Legacy => vec![("package.json", PACKAGE), ("fixture.sh", STEP)],
            Lane::Native => vec![
                ("package.json", NATIVE_PACKAGE),
                ("scripts/mcu-dev", DRIVER),
                ("scripts/mcu-cargo", CARGO),
            ],
        };
        for (path, contents) in [
            ("node_modules/input.txt", "dependency-v1"),
            ("eval/probe.ts", "const ready: boolean = true;\n"),
            ("eval/tsconfig.json", TSCONFIG),
            ("fixture.swift", "print(\"prepared fixture\")\n"),
            (
                ".gitignore",
                "node_modules/\nbuild/\ndist/\nchecks.jsonl\n*.receipt.json\n",
            ),
        ]
        .into_iter()
        .chain(commands)
        {
            fs::write(root.join(path), contents)?;
        }
        if self.lane == Lane::Native {
            for script in ["scripts/mcu-dev", "scripts/mcu-cargo"] {
                fs::set_permissions(root.join(script), fs::Permissions::from_mode(0o755))?;
            }
            // The receipt binds the Biome executable too. Any compiled Mach-O stands for it
            // here: its identity is under test, and no fixture step runs it.
            let biome = root.join("node_modules/.bin/biome");
            fs::copy("/usr/bin/true", &biome)?;
            fs::set_permissions(&biome, fs::Permissions::from_mode(0o755))?;
        }
        let commit = [
            "-c",
            "user.name=MCU E2E",
            "-c",
            "user.email=mcu@example.invalid",
            "commit",
            "-m",
            "fixture",
        ];
        for args in [&["init", "-b", "main"][..], &["add", "."], &commit] {
            let run = self.spawn(Command::new("git").args(args))?;
            ensure!(run.exit == 0, "git {args:?}: {}", run.output);
        }
        Ok(())
    }
}
