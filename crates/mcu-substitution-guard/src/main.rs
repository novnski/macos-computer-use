fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(mcu_substitution_guard::run_guard_stdio() as u8)
}
