// The commit hook compiles this entry point even if a workspace manifest is being edited.
#[path = "lib.rs"]
mod staged_size;

fn main() {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some("--for-inputs")
        && args.next().as_deref() != option_env!("MCU_STAGED_SIZE_INPUTS")
    {
        // The launcher rebuilds on exactly this code. Normal checks return 0, 1 or 2.
        std::process::exit(78);
    }
    std::process::exit(staged_size::run(std::path::Path::new(".")));
}
