//! Decide whether durable JSONL has superseded an interrupted turn. Never
//! normalize or rewrite rows: renderer recovery and provider history use their
//! existing byte stream and deterministic interruption IDs.
use serde::Deserialize;
use serde_json::Value;
use std::io::{BufRead, BufReader, Read};

fn record(bytes: &[u8]) -> Option<Option<String>> {
    let row: Value = serde_json::from_slice(bytes).ok()?;
    if row.get("v")?.as_u64()? != 1 || !row.get("startedAt")?.as_f64()?.is_finite() {
        return None;
    }
    let Some(partial) = row.get("partial") else {
        return Some(None);
    };
    let id = partial.get("messageId")?.as_str()?;
    let text = partial.get("content")?.as_str()?;
    let thought = match partial.get("thought") {
        Some(value) => value.as_str()?,
        None => "",
    };
    if id.is_empty()
        || id.encode_utf16().count() > 256
        || !partial.get("updatedAt")?.as_f64()?.is_finite()
    {
        return None;
    }
    // JS trim also treats BOM as whitespace and excludes U+0085.
    let blank = |s: &str| {
        s.chars()
            .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
    };
    Some((!blank(text) || !blank(thought)).then(|| id.to_owned()))
}

pub(crate) fn valid_bytes(bytes: &[u8]) -> bool {
    bytes.len() <= 32 * 1024 * 1024 && record(bytes).is_some()
}

pub(crate) fn valid(message: &str) -> bool {
    message.starts_with("journal-v1\n")
        && message
            .splitn(10, '\n')
            .nth(9)
            .is_some_and(|body| body.len() <= 1024 * 1024 && valid_bytes(body.as_bytes()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    message_id: Option<String>,
    interrupted: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row<'a> {
    kind: Option<String>,
    role: Option<String>,
    #[serde(borrow)]
    meta: Option<&'a serde_json::value::RawValue>,
    tool_calls: Option<Vec<serde::de::IgnoredAny>>,
}

fn absorbed(journal: &[u8], transcript: impl Read) -> bool {
    let Some(partial) = record(journal) else {
        return false;
    };
    // The transcript, unlike an individual JSONL row, has no 32 MiB cap.
    // Never retire based on a truncated prefix, short read or partial line.
    const MAX_ROW: u64 = 32 * 1024 * 1024;
    let mut reader = BufReader::with_capacity(64 * 1024, transcript);
    let mut line = Vec::new();
    let mut found = partial.is_none();
    let mut complete = false;
    loop {
        line.clear();
        match reader
            .by_ref()
            .take(MAX_ROW + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(0) => break,
            Ok(_) if line.last() == Some(&b'\n') => (),
            _ => return false,
        }
        // A serde struct may otherwise also deserialize from a positional array.
        match line.trim_ascii_start().first() {
            None => continue,
            Some(b'{') => (),
            _ => return false,
        }
        let Ok(row) = serde_json::from_slice::<Row>(&line) else {
            return false;
        };
        let meta = match row.meta {
            Some(raw) if raw.get().starts_with('{') => {
                let Ok(value) = serde_json::from_str::<Meta>(raw.get()) else {
                    return false;
                };
                Some(value)
            }
            Some(_) => return false,
            None => None,
        };
        if row.kind.as_deref() == Some("schedule-run") {
            continue;
        }
        let assistant = row.role.as_deref() == Some("assistant");
        if assistant
            && partial.is_some()
            && meta.as_ref().and_then(|m| m.message_id.as_ref()) == partial.as_ref()
        {
            found = true;
        }
        // Keep unresolved tool tails: recovery still owes the missing results
        // or an interruption marker even if there is no streaming partial.
        complete = row.role.as_deref() == Some("user")
            || (assistant
                && (meta.is_some_and(|m| m.interrupted == Some(true))
                    || row.tool_calls.is_none_or(|calls| calls.is_empty())));
    }
    found && complete
}

struct Bounded<'a, F> {
    source: &'a mut dyn Read,
    live: F,
}

impl<F: Fn() -> bool> Read for Bounded<'_, F> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if !(self.live)() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.source.read(buffer)
    }
}

/// The transcript has no size limit, so the caller can end the comparison.
/// An unfinished one retires nothing.
pub(crate) fn settle(root: &str, message: &str, live: impl Fn() -> bool) -> bool {
    ave_windows_effects::settle_journal(root, message, |journal, source| {
        absorbed(journal, Bounded { source, live })
    })
}

#[cfg(test)]
mod tests {
    use super::{valid, valid_bytes};
    use std::io::Read;

    fn absorbed(journal: &[u8], transcript: &[u8]) -> bool {
        super::absorbed(journal, transcript)
    }

    const EMPTY: &[u8] = br#"{"v":1,"startedAt":1}"#;
    const PARTIAL: &[u8] = br#"{"v":1,"startedAt":1,"partial":{"messageId":"a","content":"","thought":"thinking","updatedAt":2}}"#;
    const SAVED: &[u8] = b"{\"role\":\"assistant\",\"meta\":{\"messageId\":\"a\"}}\n";

    #[test]
    fn scans_all_rows_beyond_the_snapshot_limit() {
        let mut row = b"{\"role\":\"user\"}".to_vec();
        row.resize(16 * 1024, b' ');
        row.push(b'\n');
        let source = std::io::Cursor::new(row.repeat(2048));
        assert!(super::absorbed(PARTIAL, source.chain(SAVED)));
    }

    #[test]
    fn retires_only_committed_assistant_or_empty_journal() {
        assert!(absorbed(PARTIAL, SAVED));
        assert!(absorbed(EMPTY, b"{\"role\":\"user\"}\n"));
        assert!(!absorbed(
            PARTIAL,
            b"{\"role\":\"user\",\"meta\":{\"messageId\":\"a\"}}\n"
        ));
        assert!(!absorbed(PARTIAL, b"{\"role\":\"assistant\"}\n"));
        assert!(!absorbed(
            EMPTY,
            b"{\"role\":\"assistant\",\"toolCalls\":[{}]}\n"
        ));
        assert!(!absorbed(EMPTY, b"{\"role\":\"tool_result\"}\n"));
    }

    #[test]
    fn streaming_snapshot_accepts_long_utf8_but_rejects_truncation() {
        let text = "한글".repeat(180_000);
        let body = format!(
            r#"{{"v":1,"startedAt":1,"partial":{{"messageId":"a","content":"{text}","updatedAt":2}}}}"#
        );
        assert!(body.len() > 1024 * 1024);
        assert!(valid_bytes(body.as_bytes()));
        assert!(!valid_bytes(&body.as_bytes()[..body.len() - 1]));
        assert!(!valid(&format!("journal-v1\ns\nr\nd\ni\n\n\n1\nh\n{body}")));
    }

    #[test]
    fn malformed_or_partial_evidence_never_retires() {
        assert!(!absorbed(b"{}", SAVED));
        assert!(!absorbed(
            PARTIAL,
            b"[null,\"assistant\",{\"messageId\":\"a\"},null]\n"
        ));
        assert!(!absorbed(
            PARTIAL,
            b"{\"role\":\"assistant\",\"meta\":[\"a\",true]}\n"
        ));
        assert!(!absorbed(PARTIAL, &SAVED[..SAVED.len() - 1]));
        assert!(!absorbed(PARTIAL, &[SAVED, b"broken\n"].concat()));
        let frame = |body| format!("journal-v1\ns\nr\nd\ni\n\n\n1\nh\n{body}");
        assert!(valid(&frame(r#"{"v":1,"startedAt":42}"#)));
        assert!(!valid(&frame(r#"{"v":1,"startedAt":42,"partial":null}"#)));
        assert!(!valid(&frame(r#"{"v":2,"startedAt":42}"#)));
    }
}
