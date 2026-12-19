use std::io::{self, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let Some(first) = std::env::args_os().nth(1) else {
        return ExitCode::from(2);
    };
    let text = first.to_string_lossy();
    let mut stdout = io::stdout().lock();
    if writeln!(stdout, "{text}").is_err() {
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
