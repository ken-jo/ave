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
    pub binary: bool,
}

impl Upload {
    // The leading NUL and transaction have already been consumed. The
    // receiver can close before the seal (a stale target, invalid row, etc.).
    // Finish draining only this transaction. Its seal will then be refused.
    pub fn receive(&mut self, input: &mut impl std::io::Read) -> std::io::Result<()> {
        let mut header = [0; 8];
        input.read_exact(&mut header)?;
        let index = u32::from_le_bytes(header[..4].try_into().unwrap()) as usize;
        let length = u32::from_le_bytes(header[4..].try_into().unwrap()) as usize;
        if !self.binary || index != self.next || !(1..=CHUNK).contains(&length) {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let mut data = vec![0; length];
        input.read_exact(&mut data)?;
        self.next += 1;
        let _ = self.sender.send(Some(data));
        Ok(())
    }

    pub fn push(&mut self, message: String) -> bool {
        if self.binary {
            return false;
        }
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

pub(super) enum Document {
    Transcript,
    Journal,
    Metadata,
}

pub(super) fn chunks(
    input: Receiver<Option<Vec<u8>>>,
    until: Instant,
    document: Document,
) -> impl Iterator<Item = Vec<u8>> {
    let mut rows = Rows::default();
    std::iter::from_fn(move || {
        match input.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(Some(bytes)) if matches!(document, Document::Transcript) => {
                Some(if rows.consume(&bytes) {
                    bytes
                } else {
                    Vec::new()
                })
            }
            Ok(Some(bytes)) if rows.tail.len() + bytes.len() <= ROW => {
                rows.tail.extend_from_slice(&bytes);
                Some(bytes)
            }
            Ok(None)
                if match document {
                    Document::Transcript => rows.tail.is_empty(),
                    Document::Journal => crate::journal::valid_bytes(&rows.tail),
                    Document::Metadata => {
                        std::str::from_utf8(&rows.tail).is_ok_and(super::valid_object)
                    }
                } =>
            {
                None
            }
            _ => Some(Vec::new()),
        }
    })
    .fuse()
}

// A result and its metadata share a grant. Accept only an explicit upload
// terminator, including for an empty result. Preserve arbitrary UTF-8 output
// (including NULs), which is not a transcript or a line-delimited stream.
pub(super) fn artifact(
    home: &str,
    header: &str,
    input: Receiver<Option<Vec<u8>>>,
    until: Instant,
    grant: impl FnOnce() -> bool,
) -> Option<u8> {
    let mut fields = header.split('\n').skip(11);
    let size = fields.next()?.parse::<usize>().ok()?;
    let hash = fields.next()?;
    if size > 5_000_000 {
        return None;
    }
    let mut bytes = Vec::with_capacity(size + 1024);
    while let Some(chunk) = input
        .recv_timeout(until.saturating_duration_since(Instant::now()))
        .ok()?
    {
        if bytes.len() + chunk.len() > size + CHUNK {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    let (content, metadata) = bytes.split_at_checked(size)?;
    std::str::from_utf8(content).ok()?;
    let info: serde_json::Value = serde_json::from_slice(metadata).ok()?;
    let id = info.get("toolUseId")?.as_str()?;
    let truncated = info.get("truncated")?;
    if info.get("sha256")?.as_str()? != hash
        || !info.get("createdAt")?.is_string()
        || !truncated.get("trimmedAt")?.is_string()
        || !["originalLines", "originalTokens", "originalBytes"]
            .iter()
            .all(|k| truncated[*k].is_number())
    {
        return None;
    }
    Some(ave_windows_effects::publish_tool_result(
        home, header, id, content, metadata, grant,
    ))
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
            let mut stream = chunks(
                rx,
                Instant::now() + Duration::from_secs(1),
                Document::Transcript,
            );
            assert_eq!(stream.next().unwrap(), bytes);
            assert_eq!(stream.next(), Some(Vec::new()));
        }
    }

    #[test]
    fn metadata_needs_a_sealed_utf8_object_even_across_chunk_boundaries() {
        for (data, seal, valid) in [
            ("{\n \"title\":\"한글\"}".as_bytes(), true, true),
            (b"{}".as_slice(), false, false),
            (b"{}\n{}\n", true, false),
            (b"[]", true, false),
            (b"{bad}", true, false),
            (b"{\"title\":\"\xff\"}", true, false),
        ] {
            let (tx, rx) = mpsc::channel();
            for byte in data {
                tx.send(Some(vec![*byte])).unwrap();
            }
            if seal {
                tx.send(None).unwrap();
            }
            drop(tx);
            let mut stream = chunks(
                rx,
                Instant::now() + Duration::from_secs(1),
                Document::Metadata,
            );
            assert_eq!(
                stream
                    .by_ref()
                    .take(data.len())
                    .flatten()
                    .collect::<Vec<_>>(),
                data
            );
            assert_eq!(stream.next(), if valid { None } else { Some(Vec::new()) });
        }
    }

    #[test]
    fn binary_parts_are_bounded_sequenced_and_cannot_mix_with_json() {
        let (sender, rx) = mpsc::sync_channel(2);
        let mut upload = Upload {
            sender,
            ready: mpsc::channel().1,
            next: 0,
            binary: true,
        };
        let packet = |n: u32, len: u32| [n.to_le_bytes(), len.to_le_bytes(), *b"{}\n\0"].concat();
        for invalid in [
            packet(1, 4),
            packet(0, 0),
            packet(0, CHUNK as u32 + 1),
            packet(0, 5),
        ] {
            assert!(upload.receive(&mut invalid.as_slice()).is_err());
        }
        assert!(!upload.push("0\n{}".into()));
        assert!(rx.try_recv().is_err());
        upload.receive(&mut packet(0, 4).as_slice()).unwrap();
        assert_eq!(rx.recv().unwrap().unwrap(), b"{}\n\0");
        assert!(upload.receive(&mut packet(0, 4).as_slice()).is_err());
        drop(rx);
        upload.receive(&mut packet(1, 4).as_slice()).unwrap();
        assert!(!upload.seal());
    }

    #[test]
    fn never_accepts_a_duplicate_or_out_of_order_part() {
        let (sender, rx) = mpsc::sync_channel(1);
        let mut upload = Upload {
            sender,
            ready: mpsc::channel().1,
            next: 0,
            binary: false,
        };
        assert!(!upload.push("1\n{}".into()));
        assert!(upload.push("0\n{}\n".into()));
        assert!(!upload.push("0\n{}".into()));
        assert_eq!(rx.recv().unwrap().unwrap(), b"{}\n");
    }
}
