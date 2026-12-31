//! Bounded transcript upload. Only an explicit end marker is EOF. A closed
//! channel, timeout or malformed row injects an invalid chunk, so a partial
//! upload cannot accidentally reach the grant even if its length matches.
use std::sync::mpsc::{Receiver, SyncSender};
use std::time::Instant;

const CHUNK: usize = 1024 * 1024;
// The large-session reader enforces the same bound on a single JSON line.
const ROW: usize = 32 * CHUNK;

pub(super) struct Upload {
    pub sender: SyncSender<Option<Vec<u8>>>,
    pub ready: Receiver<()>,
    pub next: usize,
}

impl Upload {
    pub fn push(&mut self, message: String) -> bool {
        let Some((index, data)) = message.split_once('\n') else {
            return false;
        };
        if index != self.next.to_string() || data.is_empty() || data.len() > CHUNK {
            return false;
        }
        self.next += 1;
        self.sender.send(Some(data.as_bytes().to_vec())).is_ok()
    }

    pub fn seal(self) -> bool {
        self.sender.send(None).is_ok() && self.ready.recv().is_ok()
    }
}

#[derive(Default)]
struct Rows {
    tail: Vec<u8>,
}

impl Rows {
    fn consume(&mut self, mut data: &[u8]) -> bool {
        while let Some(end) = data.iter().position(|&b| b == b'\n') {
            if self.tail.len() + end > ROW {
                return false;
            }
            let row = if self.tail.is_empty() {
                &data[..end]
            } else {
                self.tail.extend_from_slice(&data[..end]);
                &self.tail[..]
            };
            if row.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{')
                || serde_json::from_slice::<&serde_json::value::RawValue>(row).is_err()
            {
                return false;
            }
            self.tail.clear();
            data = &data[end + 1..];
        }
        if self.tail.len() + data.len() > ROW {
            return false;
        }
        self.tail.extend_from_slice(data);
        true
    }
}

pub(super) fn chunks(
    input: Receiver<Option<Vec<u8>>>,
    until: Instant,
    journal: bool,
) -> impl Iterator<Item = Vec<u8>> {
    let mut rows = Rows::default();
    std::iter::from_fn(move || {
        match input.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(Some(bytes)) if journal && rows.tail.len() + bytes.len() <= ROW => {
                rows.tail.extend_from_slice(&bytes);
                Some(bytes)
            }
            Ok(Some(bytes)) if !journal && rows.consume(&bytes) => Some(bytes),
            Ok(None) if journal && crate::journal::valid_bytes(&rows.tail) => None,
            Ok(None) if !journal && rows.tail.is_empty() => None,
            _ => Some(Vec::new()),
        }
    })
    .fuse()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn accepts_split_rows_and_rejects_incomplete_or_nonobject_rows() {
        let mut rows = Rows::default();
        assert!(rows.consume(b"{\"text\":"));
        assert!(rows.consume("\"원문\"}\n{}\n".as_bytes()));
        assert!(rows.tail.is_empty());
        for invalid in [b"[]\n".as_slice(), b"\n", b"{bad}\n", b"{}{}\n"] {
            assert!(!Rows::default().consume(invalid));
        }
        for (bytes, end) in [(b"{}\n".as_slice(), false), (b"{}", true)] {
            let (tx, rx) = mpsc::channel();
            tx.send(Some(bytes.to_vec())).unwrap();
            if end {
                tx.send(None).unwrap();
            }
            drop(tx);
            let mut stream = chunks(rx, Instant::now() + Duration::from_secs(1), false);
            assert_eq!(stream.next().unwrap(), bytes);
            assert_eq!(stream.next(), Some(Vec::new()));
        }
    }

    #[test]
    fn never_accepts_a_duplicate_or_out_of_order_part() {
        let (sender, rx) = mpsc::sync_channel(1);
        let mut upload = Upload {
            sender,
            ready: mpsc::channel().1,
            next: 0,
        };
        assert!(!upload.push("1\n{}".into()));
        assert!(upload.push("0\n{}\n".into()));
        assert!(!upload.push("0\n{}".into()));
        assert_eq!(rx.recv().unwrap().unwrap(), b"{}\n");
    }
}
