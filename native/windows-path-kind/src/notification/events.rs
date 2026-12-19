use std::io::Write;

/// Event statuses. Each event is one compressed JSON record on its own line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Removed,
    ForeignPreserved,
    VerifiedAbsent,
    ContractFailed,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Status::Removed => "removed",
            Status::ForeignPreserved => "foreign-preserved",
            Status::VerifiedAbsent => "verified-absent",
            Status::ContractFailed => "contract-failed",
        }
    }
}

pub const FAILURE_PREFIX: &str = "Ave current-user notification artifact cleanup failed: ";

pub struct Events<'a> {
    out: &'a mut dyn Write,
    err: &'a mut dyn Write,
}

impl<'a> Events<'a> {
    pub fn new(out: &'a mut dyn Write, err: &'a mut dyn Write) -> Self {
        Self { out, err }
    }

    pub fn emit(&mut self, status: Status, artifact: &str, detail: &str) {
        let line = record(status, artifact, detail);
        // A closed output stream cannot change the transaction result.
        let _ = self.out.write_all(line.as_bytes());
        let _ = self.out.flush();
    }

    /// Reports a failure that occurred before the transaction started.
    pub fn input_failure(&mut self, message: &str) -> u8 {
        self.emit(Status::ContractFailed, "notification-artifacts", message);
        self.failure(message);
        1
    }

    pub fn failure(&mut self, message: &str) {
        let _ = writeln!(self.err, "{FAILURE_PREFIX}{message}");
        let _ = self.err.flush();
    }
}

pub fn record(status: Status, artifact: &str, detail: &str) -> String {
    format!(
        "{{\"component\":\"ave-notification-cleanup\",\"status\":\"{}\",\"artifact\":{},\"detail\":{}}}\n",
        status.name(),
        json_string(artifact),
        json_string(detail),
    )
}

pub fn json_string(value: &str) -> String {
    let mut output = String::with_capacity(value.len() + 2);
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            '\u{8}' => output.push_str("\\b"),
            '\u{c}' => output.push_str("\\f"),
            control if (control as u32) < 0x20 || control == '\u{7f}' => {
                output.push_str(&format!("\\u{:04x}", control as u32));
            }
            other => output.push(other),
        }
    }
    output.push('"');
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_quotes_controls_and_keeps_unicode() {
        assert_eq!(json_string("a\"b\\c\n\u{1}\u{7f}é한"), "\"a\\\"b\\\\c\\n\\u0001\\u007fé한\"");
        assert_eq!(
            record(Status::Removed, "shortcut", "x"),
            "{\"component\":\"ave-notification-cleanup\",\"status\":\"removed\",\"artifact\":\"shortcut\",\"detail\":\"x\"}\n"
        );
    }

    #[test]
    fn writes_failure_with_existing_prefix() {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        Events::new(&mut out, &mut err).failure("boom");
        assert_eq!(String::from_utf8(err).unwrap(), format!("{FAILURE_PREFIX}boom\n"));
        assert!(out.is_empty());
    }
}
