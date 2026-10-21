fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(mcu_engine::substitutions::run_guard_stdio() as u8)
}
