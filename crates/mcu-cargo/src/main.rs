include!("lib.rs");

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args == [std::ffi::OsStr::new("--identity")] {
        println!("{}", option_env!("MCU_CARGO_INPUTS").unwrap_or("unbound"));
        return;
    }
    if args.first().is_some_and(|v| v == "--for-inputs") {
        if args.get(1).and_then(|s| s.to_str()) != option_env!("MCU_CARGO_INPUTS") {
            std::process::exit(78);
        }
        let Some(root) = args.get(2) else {
            std::process::exit(2);
        };
        std::process::exit(dispatch(std::path::Path::new(root), &args[3..]));
    }
    eprintln!("Use scripts/mcu-cargo");
    std::process::exit(2);
}
