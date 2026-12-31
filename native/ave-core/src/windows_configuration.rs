//! One outstanding configuration rename per private connection. The worker
//! owns the verified handles through the grant. It cannot commit on its own.
mod upload;
use ave_windows_effects::{
    commit_configuration, recover_configuration_marker, replace_configuration,
    replace_session_stream,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, ErrorKind::InvalidData};
use std::sync::mpsc::{self, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Prepare {
        transaction: String,
        deadline_ms: u64,
        message: String,
    },
    TranscriptPart {
        transaction: String,
        deadline_ms: u64,
        message: String,
    },
    SealTranscript {
        transaction: String,
        deadline_ms: u64,
    },
    SettleJournal {
        transaction: String,
        deadline_ms: u64,
        message: String,
    },
    Recover {
        transaction: String,
        deadline_ms: u64,
        message: String,
    },
    Migrate {
        transaction: String,
        deadline_ms: u64,
        message: String,
    },
    Grant {
        transaction: String,
        deadline_ms: u64,
    },
    Cancel {
        transaction: String,
        deadline_ms: u64,
    },
}

struct Pending {
    transaction: String,
    grant: SyncSender<()>,
    worker: JoinHandle<u8>,
    upload: Option<upload::Upload>,
}

impl Pending {
    fn finish(self, authorize: bool) -> io::Result<u8> {
        drop(self.upload);
        if authorize {
            // A rendezvous never queues an approval for later delivery.
            let _ = self.grant.send(());
        }
        drop(self.grant);
        // A panic or a lost response leaves the result unknown, never negative.
        self.worker.join().map_err(|_| InvalidData.into())
    }
}

#[derive(Default)]
pub(crate) struct Configuration {
    pending: Option<Pending>,
}

impl Configuration {
    pub(crate) fn cancel(&mut self) -> io::Result<()> {
        if let Some(pending) = self.pending.take() {
            pending.finish(false)?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn request(&mut self, root: &str, text: &str) -> io::Result<Value> {
        self.admitted_request(root, text, true)
    }

    pub(crate) fn admitted_request(
        &mut self,
        root: &str,
        text: &str,
        admitted: bool,
    ) -> io::Result<Value> {
        let request: Request = super::protocol::object(text)?;
        let (id, ms) = match &request {
            Request::Prepare {
                transaction,
                deadline_ms,
                ..
            }
            | Request::TranscriptPart {
                transaction,
                deadline_ms,
                ..
            }
            | Request::SealTranscript {
                transaction,
                deadline_ms,
            }
            | Request::SettleJournal {
                transaction,
                deadline_ms,
                ..
            }
            | Request::Grant {
                transaction,
                deadline_ms,
            }
            | Request::Cancel {
                transaction,
                deadline_ms,
            }
            | Request::Recover {
                transaction,
                deadline_ms,
                ..
            }
            | Request::Migrate {
                transaction,
                deadline_ms,
                ..
            } => (transaction, *deadline_ms),
        };
        if id.len() != 32 || !lower_hex(id) || !(1..=0x7fff_ffff).contains(&ms) {
            return Err(InvalidData.into());
        }
        let transaction = id.clone();
        let reply = |status: &str| json!({"transaction": transaction, "status":status});
        if !admitted {
            self.cancel()?;
            return Ok(reply("refused"));
        }
        let result = |code: u8| match code {
            b'C' | b'B' | b'A' | b'F' | b'X' => Ok(reply(&(code as char).to_string())),
            _ => Err(io::Error::from(InvalidData)),
        };
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.worker.is_finished())
        {
            self.cancel()?;
        }
        match request {
            Request::SettleJournal { message, .. } if self.pending.is_none() => {
                Ok(reply(if crate::journal::settle(root, &message) {
                    "retired"
                } else {
                    "retained"
                }))
            }
            Request::TranscriptPart { message, .. } => {
                if let Some(upload) = self
                    .pending
                    .as_mut()
                    .filter(|p| p.transaction == transaction)
                    .and_then(|p| p.upload.as_mut())
                {
                    if upload.push(message) {
                        return Ok(reply("uploading"));
                    }
                    self.cancel()?;
                }
                Ok(reply("refused"))
            }
            Request::SealTranscript { .. } => {
                if let Some(upload) = self
                    .pending
                    .as_mut()
                    .filter(|p| p.transaction == transaction)
                    .and_then(|p| p.upload.take())
                {
                    if upload.seal() {
                        return Ok(reply("ready"));
                    }
                    self.cancel()?;
                }
                Ok(reply("refused"))
            }
            Request::Recover { message, .. } if self.pending.is_none() => {
                match recover_configuration_marker(root, &message) {
                    Some(output) => {
                        Ok(json!({"transaction":transaction,"status":"recovered","output":output}))
                    }
                    None => Ok(reply("refused")),
                }
            }
            Request::Migrate { message, .. } if self.pending.is_none() => {
                match commit_configuration(root, &message) {
                    Some(output) => {
                        Ok(json!({"transaction":transaction,"status":"migrated","output":output}))
                    }
                    None => Ok(reply("refused")),
                }
            }
            Request::Prepare { message, .. } if self.pending.is_none() => {
                if message.starts_with("permissions-v1\n") && !valid_permissions_document(&message)
                {
                    return Ok(reply("refused"));
                }
                if message.starts_with("session-v1\n") && !valid_transcript(&message) {
                    return Ok(reply("refused"));
                }
                if message.starts_with("journal-v1\n") && !crate::journal::valid(&message) {
                    return Ok(reply("refused"));
                }
                let journal = message.starts_with("journal-stream-v1\n");
                let streaming = journal || message.starts_with("session-stream-v1\n");
                if streaming && message.len() > 2048 {
                    return Ok(reply("refused"));
                }
                let until = Instant::now() + Duration::from_millis(ms);
                let (sender, input) = mpsc::sync_channel(0);
                let (grant, decision) = mpsc::sync_channel(0);
                let (ready, verified) = mpsc::sync_channel(0);
                let home = root.to_owned();
                let worker =
                    thread::Builder::new()
                        .name("configuration".into())
                        .spawn(move || {
                            let authorize = || {
                                ready.send(()).is_ok()
                                    && decision
                                        .recv_timeout(
                                            until.saturating_duration_since(Instant::now()),
                                        )
                                        .is_ok()
                                    && Instant::now() < until
                            };
                            if streaming {
                                replace_session_stream(
                                    &home,
                                    &message,
                                    upload::chunks(input, until, journal),
                                    authorize,
                                )
                            } else {
                                replace_configuration(&home, &message, authorize)
                            }
                        })?;
                let mut pending = Pending {
                    transaction: transaction.clone(),
                    grant,
                    worker,
                    upload: None,
                };
                if streaming {
                    pending.upload = Some(upload::Upload {
                        sender,
                        ready: verified,
                        next: 0,
                    });
                    self.pending = Some(pending);
                    return Ok(reply("uploading"));
                }
                if verified.recv().is_err() {
                    return result(pending.finish(false)?);
                }
                self.pending = Some(pending);
                Ok(reply("ready"))
            }
            Request::Grant { .. } | Request::Cancel { .. }
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|p| p.transaction == transaction) =>
            {
                let authorize = matches!(request, Request::Grant { .. });
                if authorize && self.pending.as_ref().is_some_and(|p| p.upload.is_some()) {
                    self.cancel()?;
                    return Ok(reply("refused"));
                }
                let code = self.pending.take().ok_or(InvalidData)?.finish(authorize)?;
                if authorize {
                    result(code)
                } else {
                    Ok(reply("cancelled"))
                }
            }
            _ => Ok(reply("refused")),
        }
    }
}

// Only the authenticated owner accepts document bytes. Keep the path helper
// independent of the JSON parser and never put document text in an error.
fn valid_permissions_document(message: &str) -> bool {
    let Some(body) = message.splitn(7, '\n').nth(6) else {
        return false;
    };
    body.len() <= 1024 * 1024
        && super::protocol::object::<&serde_json::value::RawValue>(body).is_ok()
}

fn valid_transcript(message: &str) -> bool {
    let Some(body) = message.splitn(9, '\n').nth(8) else {
        return false;
    };
    body.len() <= 1024 * 1024
        && body.ends_with('\n')
        && (body == "\n"
            || body
                .split_terminator('\n')
                .all(|row| super::protocol::object::<&serde_json::value::RawValue>(row).is_ok()))
}

fn lower_hex(text: &str) -> bool {
    text.bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn valid_root(root: &str) -> bool {
    (4..=32767 * 4).contains(&root.len()) && root.len().is_multiple_of(4) && lower_hex(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending() -> Configuration {
        let (grant, decision) = mpsc::sync_channel(0);
        let worker = thread::spawn(move || if decision.recv().is_ok() { b'C' } else { b'X' });
        Configuration {
            pending: Some(Pending {
                transaction: "a".repeat(32),
                grant,
                worker,
                upload: None,
            }),
        }
    }

    fn command(operation: &str, digit: &str) -> String {
        json!({"operation":operation,"deadlineMs":500,"transaction":digit.repeat(32)}).to_string()
    }

    #[test]
    fn session_rows_are_bounded_objects_with_complete_lines() {
        let valid =
            |body: &str| valid_transcript(&format!("session-v1\ns\nr\nd\ni\n\n1\nh\n{body}"));
        for body in ["\n", "{}\n", "{\"text\":\"\\n\"}\n{}\n"] {
            assert!(valid(body));
        }
        for body in ["", "{}", "[]\n", "{}\n\n", "{\n}\n", "{}\nnull\n"] {
            assert!(!valid(body));
        }
    }

    #[test]
    fn permissions_frame_requires_one_bounded_object() {
        let valid = |body: &str| {
            valid_permissions_document(&format!("permissions-v1\ns\nr\n\n1\nh\n{body}"))
        };
        assert!(valid("{\n  \"rules\": []\n}\n"));
        for body in ["", "[]", "null", "{", "{}{}", "{\"a\":}"] {
            assert!(!valid(body));
        }
        assert!(!valid(&format!("{{}}{}", " ".repeat(1024 * 1024))));
    }

    #[test]
    fn only_one_matching_grant_can_complete_a_write() {
        let mut state = pending();
        let root = "43003a005c006100";
        let grant = command("grant", "a");
        for attempt in [command("grant", "b"), command("cancel", "b")] {
            assert_eq!(state.request(root, &attempt).unwrap()["status"], "refused");
        }
        assert_eq!(state.request(root, &grant).unwrap()["status"], "C");
        assert_eq!(state.request(root, &grant).unwrap()["status"], "refused");
    }

    #[test]
    fn cancellation_and_shutdown_release_the_slot_without_approval() {
        let root = "43003a005c006100";
        for shutdown in [false, true] {
            let mut state = pending();
            if shutdown {
                state.cancel().unwrap();
            } else {
                assert_eq!(
                    state.request(root, &command("cancel", "a")).unwrap()["status"],
                    "cancelled"
                );
            }
            assert!(state.pending.is_none());
            assert_eq!(
                state.request(root, &command("grant", "a")).unwrap()["status"],
                "refused"
            );
        }
    }
}
