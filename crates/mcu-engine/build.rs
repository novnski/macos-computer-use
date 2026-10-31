use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=native/exception_boundary.m");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo OUT_DIR"));
    let object = out.join("exception_boundary.o");
    let sdk = Command::new("xcrun")
        .args(["--sdk", "macosx", "--show-sdk-path"])
        .output()
        .expect("macOS SDK");
    assert!(sdk.status.success(), "cannot locate macOS SDK");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("unsupported macOS architecture"),
    };
    let compiled = Command::new("xcrun")
        .args([
            "clang",
            "-fobjc-arc",
            "-fblocks",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-mmacosx-version-min=14.2",
            "-arch",
            arch,
            "-isysroot",
            String::from_utf8_lossy(&sdk.stdout).trim(),
            "-c",
            "native/exception_boundary.m",
            "-o",
        ])
        .arg(&object)
        .status()
        .expect("Objective-C compiler");
    assert!(
        compiled.success(),
        "minimal Objective-C boundary did not compile"
    );
    let archive = out.join("libmcu_exception_boundary.a");
    assert!(
        Command::new("ar")
            .arg("crs")
            .arg(&archive)
            .arg(object)
            .status()
            .expect("archive tool")
            .success()
    );
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=mcu_exception_boundary");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=AppKit");
}
