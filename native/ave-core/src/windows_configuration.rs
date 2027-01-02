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
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, SyncSender},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use upload::Document;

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
    PrepareUpload {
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

type Outcome = (u8, Option<String>);

struct Pending {
    transaction: String,
    grant: SyncSender<()>,
    worker: JoinHandle<Outcome>,
    upload: Option<upload::Upload>,
}

impl Pending {
    fn finish(self, authorize: bool) -> io::Result<Outcome> {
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

// Comparing a journal reads the whole transcript. The handle it holds would
// refuse a save, so the next writer stops the comparison first.
struct Settlement {
    transaction: String,
    stop: Arc<AtomicBool>,
    worker: JoinHandle<bool>,
}

impl Settlement {
    fn start(
        transaction: &str,
        settle: impl FnOnce(&dyn Fn() -> bool) -> bool + Send + 'static,
        until: Instant,
    ) -> io::Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let worker = thread::Builder::new()
            .name("journal".into())
            .spawn(move || settle(&|| !flag.load(Ordering::Relaxed) && Instant::now() < until))?;
        Ok(Self {
            transaction: transaction.to_owned(),
            stop,
            worker,
        })
    }

    fn end(self) -> bool {
        self.stop.store(true, Ordering::Relaxed);
        self.worker.join().unwrap_or(false)
    }
}

#[derive(Default)]
pub(crate) struct Configuration {
    pending: Option<Pending>,
    settlement: Option<Settlement>,
}

impl Drop for Configuration {
    fn drop(&mut self) {
        let _ = self.cancel();
    }
}

impl Configuration {
    pub(crate) fn receive_part(&mut self, input: &mut impl std::io::Read) -> io::Result<()> {
        let mut id = [0; 32];
        input.read_exact(&mut id)?;
        self.pending
            .as_mut()
            .filter(|p| p.transaction.as_bytes() == id)
            .and_then(|p| p.upload.as_mut())
            .ok_or(InvalidData)?
            .receive(input)
    }

    pub(crate) fn cancel(&mut self) -> io::Result<()> {
        self.settlement.take().map(Settlement::end);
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
        let binary = matches!(&request, Request::PrepareUpload { .. });
        let (id, ms) = match &request {
            Request::Prepare {
                transaction,
                deadline_ms,
                ..
            }
            | Request::PrepareUpload {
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
        let result = |(code, receipt): Outcome| match code {
            b'C' if receipt.is_some() => {
                Ok(json!({"transaction":transaction, "status":"C", "output":receipt}))
            }
            b'C' | b'B' | b'A' | b'F' | b'X' => Ok(reply(&(code as char).to_string())),
            _ => Err(io::Error::from(InvalidData)),
        };
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.upload.is_none() && p.worker.is_finished())
        {
            self.cancel()?;
        }
        // The same settlement asks for its answer. Anything else ends it.
        if !matches!(&request, Request::SettleJournal { .. })
            || self
                .settlement
                .as_ref()
                .is_some_and(|s| s.transaction != transaction)
        {
            self.settlement.take().map(Settlement::end);
        }
        match request {
            Request::SettleJournal { message, .. } if self.pending.is_none() => {
                if self.settlement.is_none() {
                    let home = root.to_owned();
                    self.settlement = Some(Settlement::start(
                        &transaction,
                        move |live| crate::journal::settle(&home, &message, live),
                        Instant::now() + Duration::from_millis(ms),
                    )?);
                }
                let answer = Instant::now() + Duration::from_millis(10);
                while self
                    .settlement
                    .as_ref()
                    .is_some_and(|s| !s.worker.is_finished())
                {
                    if Instant::now() >= answer {
                        return Ok(reply("settling"));
                    }
                    thread::sleep(Duration::from_millis(1));
                }
                let retired = self.settlement.take().is_some_and(Settlement::end);
                Ok(reply(if retired { "retired" } else { "retained" }))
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
            Request::Prepare { message, .. } | Request::PrepareUpload { message, .. }
                if self.pending.is_none() =>
            {
                if message.starts_with("active-v1\n") && !valid_active_document(&message) {
                    return Ok(reply("refused"));
                }
                if message.starts_with("permissions-v1\n") && !valid_object_document(&message, 7) {
                    return Ok(reply("refused"));
                }
                if (message.starts_with("session-v1\n") && !valid_transcript(&message, 9))
                    || (message.starts_with("snapshot-v1\n") && !valid_transcript(&message, 12))
                {
                    return Ok(reply("refused"));
                }
                if message.starts_with("metadata-v1\n") && !valid_object_document(&message, 9) {
                    return Ok(reply("refused"));
                }
                if message.starts_with("journal-v1\n") && !crate::journal::valid(&message) {
                    return Ok(reply("refused"));
                }
                let append = message.starts_with("append-v1\n");
                if append && !valid_append(&message) {
                    return Ok(reply("refused"));
                }
                let artifact = message.starts_with("tool-result-v1\n");
                if artifact && !binary {
                    return Ok(reply("refused"));
                }
                let append_stream = message.starts_with("append-stream-v1\n");
                let document = if message.starts_with("journal-stream-v1\n") {
                    Some(Document::Journal)
                } else if message.starts_with("metadata-stream-v1\n") {
                    Some(Document::Metadata)
                } else if append_stream
                    || message.starts_with("session-stream-v1\n")
                    || message.starts_with("snapshot-stream-v1\n")
                {
                    Some(Document::Transcript)
                } else {
                    None
                };
                let streaming = artifact || document.is_some();
                if binary && !streaming {
                    return Ok(reply("refused"));
                }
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
                            if artifact {
                                return (
                                    upload::artifact(&home, &message, input, until, authorize)
                                        .unwrap_or(b'X'),
                                    None,
                                );
                            }
                            if message.starts_with("archive-v1\n") {
                                return match ave_windows_effects::archive_session(
                                    &home, &message, until, authorize,
                                ) {
                                    Some(receipt) => (b'C', Some(receipt.to_owned())),
                                    None => (b'X', None),
                                };
                            }
                            if append || append_stream {
                                let output = if let Some(kind) = document {
                                    ave_windows_effects::append_session_stream(
                                        &home,
                                        &message,
                                        upload::chunks(input, until, kind),
                                        authorize,
                                    )
                                } else {
                                    ave_windows_effects::append_session(&home, &message, authorize)
                                };
                                return match output {
                                    Some(receipt) => (b'C', Some(receipt)),
                                    None => (b'X', None),
                                };
                            }
                            let code = if let Some(kind) = document {
                                replace_session_stream(
                                    &home,
                                    &message,
                                    upload::chunks(input, until, kind),
                                    authorize,
                                )
                            } else {
                                replace_configuration(&home, &message, authorize)
                            };
                            (code, None)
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
                        binary,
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
fn valid_object(body: &str) -> bool {
    super::protocol::object::<&serde_json::value::RawValue>(body).is_ok()
}

fn valid_object_document(message: &str, fields: usize) -> bool {
    let Some(body) = message.splitn(fields, '\n').nth(fields - 1) else {
        return false;
    };
    body.len() <= 1024 * 1024 && valid_object(body)
}

fn valid_active_document(message: &str) -> bool {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Active {
        main_active_mode: String,
        main_active_session_id: Value,
        updated_at: String,
    }
    let Some(body) = message.splitn(8, '\n').nth(7) else {
        return false;
    };
    if body.len() > 1024 * 1024 {
        return false;
    }
    let Ok(state) = super::protocol::object::<Active>(body) else {
        return false;
    };
    !state.updated_at.contains('\0')
        && match state.main_active_mode.as_str() {
            "fresh" => state.main_active_session_id.is_null(),
            "resume" => {
                state.main_active_session_id.is_null()
                    || state
                        .main_active_session_id
                        .as_str()
                        .is_some_and(ave_windows_effects::valid_session_id)
            }
            _ => false,
        }
}

fn valid_append(message: &str) -> bool {
    let Some(body) = message.splitn(10, '\n').nth(9) else {
        return false;
    };
    body.len() <= 1024 * 1024
        && body.ends_with('\n')
        && body
            .split_terminator('\n')
            .all(|row| super::protocol::object::<&serde_json::value::RawValue>(row).is_ok())
}

fn valid_transcript(message: &str, fields: usize) -> bool {
    let Some(body) = message.splitn(fields, '\n').nth(fields - 1) else {
        return false;
    };
    body.len() <= 1024 * 1024
        && body.ends_with('\n')
        && (body == "\n"
            || body
                .split_terminator('\n')
                .all(|row| super::protocol::object::<&serde_json::value::RawValue>(row).is_ok()))
}

pub(crate) fn lower_hex(text: &str) -> bool {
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
        let worker =
            thread::spawn(move || (if decision.recv().is_ok() { b'C' } else { b'X' }, None));
        Configuration {
            pending: Some(Pending {
                transaction: "a".repeat(32),
                grant,
                worker,
                upload: None,
            }),
            settlement: None,
        }
    }

    fn command(operation: &str, digit: &str) -> String {
        json!({"operation":operation,"deadlineMs":500,"transaction":digit.repeat(32)}).to_string()
    }

    #[test]
    fn active_session_requires_a_single_safe_state() {
        let valid = |mode, id| {
            let body = json!({"mainActiveMode":mode,"mainActiveSessionId":id,"updatedAt":"now"});
            valid_active_document(&format!("active-v1\ns\nr\nd\n\n1\nh\n{body}"))
        };
        let session = json!("5a660e57-0000-4000-8000-000000000001");
        assert!(valid("fresh", Value::Null));
        assert!(valid("resume", Value::Null));
        assert!(valid("resume", session.clone()));
        assert!(!valid("fresh", session));
        assert!(!valid("unknown", Value::Null));
        assert!(!valid("resume", json!("../outside")));
        assert!(!valid("resume", json!(false)));
        assert!(!valid_active_document("active-v1\ns\nr\nd\n\n1\nh\n{}"));
    }

    #[test]
    fn appends_require_complete_nonempty_object_rows() {
        let valid = |body| valid_append(&format!("append-v1\ns\nr\nd\ni\nt\n0\n3\nh\n{body}"));
        assert!(valid("{}\n{}\n"));
        for body in ["", "\n", "{}", "[]\n", "{}\n\n", "{}\nfalse\n"] {
            assert!(!valid(body));
        }
    }

    #[test]
    fn session_rows_are_bounded_objects_with_complete_lines() {
        for (header, fields) in [
            ("session-v1\ns\nr\nd\ni\n\n1\nh\n", 9),
            ("snapshot-v1\ns\nr\nd\ni\np\nc\n1\n\n1\nh\n", 12),
        ] {
            let valid = |body: &str| valid_transcript(&format!("{header}{body}"), fields);
            for body in ["\n", "{}\n", "{\"text\":\"\\n\"}\n{}\n"] {
                assert!(valid(body));
            }
            for body in ["", "{}", "[]\n", "{}\n\n", "{\n}\n", "{}\nnull\n"] {
                assert!(!valid(body));
            }
        }
    }

    #[test]
    fn metadata_and_permissions_frames_require_one_bounded_object() {
        for (header, fields) in [
            ("permissions-v1\ns\nr\n\n1\nh\n", 7),
            ("metadata-v1\ns\nr\nd\ni\n\n1\nh\n", 9),
        ] {
            let valid = |body: &str| valid_object_document(&format!("{header}{body}"), fields);
            assert!(valid("{\n  \"rules\": []\n}\n"));
            assert!(valid(r#"{"title":"한글"}"#));
            for body in ["", "[]", "null", "{", "{}{}", "{\"a\":}", "{}\n{}\n"] {
                assert!(!valid(body));
            }
            assert!(valid(&format!("{{}}{}", " ".repeat(1024 * 1024 - 2))));
            assert!(!valid(&format!("{{}}{}", " ".repeat(1024 * 1024))));
        }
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

    #[test]
    fn a_long_journal_comparison_never_holds_up_the_next_request() {
        let id = "a".repeat(32);
        let started = Instant::now();
        let mut configuration = Configuration {
            pending: None,
            settlement: Some(
                Settlement::start(
                    &id,
                    |live| {
                        while live() {
                            thread::sleep(Duration::from_millis(1));
                        }
                        true
                    },
                    started + Duration::from_secs(60),
                )
                .unwrap(),
            ),
        };
        let mut ask = |operation: &str, id: &str, more: &str| {
            let text = format!(
                r#"{{"operation":"{operation}","transaction":"{id}","deadlineMs":60000{more}}}"#
            );
            configuration.request("", &text).unwrap()["status"].clone()
        };
        assert_eq!(ask("settleJournal", &id, r#","message":"""#), "settling");
        assert_eq!(ask("cancel", &"b".repeat(32), ""), "refused");
        // A new comparison may take several 10 ms poll intervals to run.
        // The cancelled worker would return "retired" if reused.
        loop {
            let status = ask("settleJournal", &id, r#","message":"""#);
            if status != "settling" {
                assert_eq!(status, "retained");
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(5));
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
