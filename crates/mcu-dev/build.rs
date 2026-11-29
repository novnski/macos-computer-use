fn main() {
    let source = "src/process_snapshot.c";
    println!("cargo:rerun-if-changed={source}");
    cc::Build::new()
        .file(source)
        .compile("mcu_process_snapshot");
}
