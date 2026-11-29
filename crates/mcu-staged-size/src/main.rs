// The commit hook compiles this entry point even if a workspace manifest is being edited.
#[path = "lib.rs"]
mod staged_size;

fn main() {
    std::process::exit(staged_size::run(std::path::Path::new(".")));
}
