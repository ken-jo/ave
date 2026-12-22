#![cfg(windows)]

#[allow(dead_code)]
mod notification;
#[path = "notification/production.rs"]
mod production;

use std::io::Write;
use std::process::ExitCode;

use notification::events::Events;

fn main() -> ExitCode {
    let (mut out, mut err) = (std::io::stdout().lock(), std::io::stderr().lock());
    let mut events = Events::new(&mut out, &mut err);
    let code = match notification::parse_inputs(std::env::args_os().skip(1)) {
        Ok(inputs) => {
            let mut platform = production::Production::default();
            notification::transaction::run_cleanup(&mut platform, &inputs, &mut events)
        }
        Err(message) => events.input_failure(&message),
    };
    drop(events);
    let _ = out.flush();
    ExitCode::from(code)
}
