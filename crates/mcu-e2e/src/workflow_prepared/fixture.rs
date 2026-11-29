//! The disposable checkout: a tracked project, controlled version probes, the real native
//! TypeScript compiler inside its dependency tree and a shell step for each package command.
use super::{Suite, TSCONFIG, macho};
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
// Every package command records itself. Only the build compiles and publishes products.
const STEP: &str = r#"#!/bin/sh
set -eu
printf '%s\n' "$1" >> checks.jsonl
[ "$1" = build ] || exit 0
app='build/macOS Computer Use Worker.app'
mkdir -p "$app/Contents/Resources" dist
xcrun swiftc fixture.swift -o "$app/fixture"
printf '{"fixture":true}' > "$app/Contents/Resources/rust-build-manifest.json"
printf original-output > dist/prepared-fixture-runtime
sum=$(/usr/bin/openssl dgst -sha256 -r dist/prepared-fixture-runtime)
printf '{"version":1,"runtime":"rust","products":[{"path":"dist/prepared-fixture-runtime","sha256":"%s"}]}' "${sum%% *}" > build/e2e-support-manifest.json
"#;
const PACKAGE: &str = r#"{"name":"prepared-workflow-fixture","scripts":{"check":"/bin/sh fixture.sh check","check:source":"/bin/sh fixture.sh check","check:catalog":"/bin/sh fixture.sh catalog-check","check:rust":"/bin/sh fixture.sh rust-check","build":"/bin/sh fixture.sh build"}}"#;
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
        self.bun = env::split_paths(&env::var_os("PATH").unwrap_or_default())
            .map(|directory| directory.join("bun"))
            .find(|candidate| candidate.is_file())
            .context("bun is not on PATH; the VM coordinator still requires it")?;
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
        for directory in ["bin", "node_modules/.bin", "eval"] {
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
        for (path, contents) in [
            ("node_modules/input.txt", "dependency-v1"),
            ("eval/probe.ts", "const ready: boolean = true;\n"),
            ("eval/tsconfig.json", TSCONFIG),
            ("fixture.swift", "print(\"prepared fixture\")\n"),
            ("package.json", PACKAGE),
            ("fixture.sh", STEP),
            (
                ".gitignore",
                "node_modules/\nbuild/\ndist/\nchecks.jsonl\n*.receipt.json\n",
            ),
        ] {
            fs::write(root.join(path), contents)?;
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
