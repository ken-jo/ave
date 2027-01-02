//! One writer per attached profile. A sealed generation remains private until
//! the admitted caller rechecks its policy and source revision and commits.
//! Copying, inserting and sealing grow with the index, so a thread does them.
//! The request loop only starts a step and asks for its end: it stays free for
//! saves, and it alone may publish, clear or discard.
use super::{
    Database, Handle, SearchIndexPin, sqlite3_limit, sqlite3_open_v2, sqlite3_progress_handler, uri,
};
use ave_windows_effects::{SearchStage, valid_session_id};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    ffi::c_int,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const MAX_CONTENT: usize = 128 * 1024 * 1024;
const MAX_ROWS: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    session_id: String,
    content: String,
    timestamp: String,
    session_kind: String,
    routine_id: Option<String>,
    project_root: Option<String>,
    title: Option<String>,
    #[serde(default)]
    unavailable: bool,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Mutation {
    Put(Row),
    Remove(Remove),
}

impl Mutation {
    fn id(&self) -> &str {
        match self {
            Self::Put(row) => &row.session_id,
            Self::Remove(delete) => &delete.remove,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Remove {
    remove: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Check,
    Discard,
    Clear {
        stamp: String,
    },
    Matches {
        row: Row,
    },
    Begin {
        token: String,
        rebuild: bool,
    },
    Rows {
        token: String,
        sequence: u32,
        rows: Vec<Mutation>,
    },
    Part {
        token: String,
        sequence: u32,
        content: String,
    },
    Seal {
        token: String,
        sequence: u32,
        count: usize,
    },
    Wait {
        token: String,
    },
    Commit {
        token: String,
    },
    Abort {
        token: String,
    },
}

fn open(path: &Path, write: bool) -> Option<Database> {
    let name = uri(path, write)?;
    let mut db = Database(null_mut());
    // URI | PRIVATECACHE | NOFOLLOW. Creation belongs to the NT directory owner.
    let mode = 0x01040040 | if write { 2 } else { 1 };
    if unsafe { sqlite3_open_v2(name.as_ptr(), &mut db.0, mode, null()) } != 0 {
        return None;
    }
    unsafe {
        sqlite3_limit(db.0, 0, 129 * 1024 * 1024);
    }
    db.exec("PRAGMA trusted_schema=OFF")?;
    db.exec("PRAGMA temp_store=MEMORY")?;
    Some(db)
}

impl Database {
    fn exec(&self, sql: &str) -> Option<()> {
        self.rows(sql, &[], |_| Some(()))
    }
    fn scalar(&self, sql: &str) -> Option<String> {
        let mut result = None;
        self.rows(sql, &[], |r| {
            result = Some(r.text(0)?.to_owned());
            Some(())
        })?;
        result
    }
}

fn check(home: &Path, path: &[u16]) -> Option<&'static str> {
    let pin = SearchIndexPin::acquire(path)?;
    let db = open(&home.join("search/index.db"), false)?;
    db.exec("SELECT sessionId,sourceRow FROM session_search_gaps LIMIT 0")?;
    db.exec("SELECT sessionId,content,timestamp,sessionKind,routineId,projectRoot,title FROM sessions_fts LIMIT 0")?;
    let count = db.scalar("SELECT EXISTS(SELECT 1 FROM sessions_fts)")?;
    pin.valid()
        .then_some(if count == "1" { "present" } else { "empty" })
}

// A large transcript is projected as a gap. Repeated appends often leave
// this exact row unchanged. Check both tables on the pinned generation.
pub(crate) enum Comparison {
    Same(String),
    Changed,
}

fn matches(home: &Path, path: &[u16], row: &Row, stop: &AtomicBool) -> Option<Comparison> {
    if !valid_session_id(&row.session_id) {
        return None;
    }
    let pin = SearchIndexPin::acquire(path)?;
    let db = open(&home.join("search/index.db"), false)?;
    // Looking one row up reads through the table. This only saves an update, so
    // it never takes long: an answer that is late counts as a changed row.
    let deadline = ProbeDeadline {
        end: Instant::now() + Duration::from_secs(1),
        stop,
    };
    unsafe {
        sqlite3_progress_handler(db.0, 1000, late, (&raw const deadline).cast_mut().cast());
    }
    let mut count = 0;
    let mut same = false;
    let found = db.rows("SELECT f.content,f.timestamp,f.sessionKind,f.routineId,f.projectRoot,f.title,
      CASE WHEN g.sourceRow IS NULL THEN 'absent' WHEN g.sourceRow=f.rowid THEN 'gap' ELSE 'stale' END
      FROM sessions_fts f LEFT JOIN session_search_gaps g ON f.sessionId=g.sessionId WHERE f.sessionId=?",
      &[&row.session_id],|r|{
        count+=1;
        same=r.text(0)?==row.content && r.text(1)?==row.timestamp && r.text(2)?==row.session_kind
          && r.text(3)?==row.routine_id.as_deref().unwrap_or("") && r.text(4)?==row.project_root.as_deref().unwrap_or("")
          && r.text(5)?==row.title.as_deref().unwrap_or("") && r.text(6)?==if row.unavailable{"gap"}else{"absent"};
        Some(())
      });
    if stop.load(Ordering::Relaxed) || (found.is_none() && Instant::now() < deadline.end) {
        return None;
    }
    pin.valid().then_some(())?;
    Some(if found.is_some() && count == 1 && same {
        Comparison::Same(pin.generation()?)
    } else {
        Comparison::Changed
    })
}

// SAFETY: a connection belongs to exactly one batch. The batch moves between
// the request loop and its step thread and is never used by both at once.
unsafe impl Send for Database {}

struct ProbeDeadline<'a> {
    end: Instant,
    stop: &'a AtomicBool,
}

unsafe extern "C" fn late(ptr: Handle) -> c_int {
    // The deadline outlives the only statement that runs under it.
    let clock = unsafe { &*ptr.cast::<ProbeDeadline>() };
    (clock.stop.load(Ordering::Relaxed) || Instant::now() >= clock.end) as c_int
}

unsafe extern "C" fn stopped(flag: Handle) -> c_int {
    // The batch keeps the flag alive until after its connection is closed.
    unsafe { &*flag.cast::<AtomicBool>() }.load(Ordering::Relaxed) as c_int
}

struct Batch {
    // Drop SQLite before removing the private stage on an abandoned request.
    db: Option<Database>,
    stage: SearchStage,
    token: String,
    sequence: u32,
    rebuild: bool,
    seen: HashSet<String>,
    part: String,
    stop: Arc<AtomicBool>,
}

impl Batch {
    fn start(home: &Path, token: String, rebuild: bool, stop: Arc<AtomicBool>) -> Option<Self> {
        let path: Vec<u16> = home.as_os_str().encode_wide().collect();
        let stage = SearchStage::begin(&path, rebuild, &|| !stop.load(Ordering::Relaxed))?;
        let db = open(&home.join("search").join(stage.name()), true)?;
        unsafe {
            sqlite3_progress_handler(db.0, 1000, stopped, Arc::as_ptr(&stop).cast_mut().cast());
        }
        // No separate persistent journals for a private generation. A failure
        // always abandons the entire stage, never the published database.
        db.exec("PRAGMA locking_mode=EXCLUSIVE")?;
        // Only the private stage is writable. SearchStage::seal flushes the
        // completed database on its pinned NT handle before asking for commit.
        db.exec("PRAGMA synchronous=OFF")?;
        if db.scalar("PRAGMA journal_mode=OFF")? != "off" {
            return None;
        }
        db.exec("BEGIN EXCLUSIVE")?;
        if rebuild {
            db.create_tables()?;
        }
        Some(Self {
            db: Some(db),
            stage,
            token,
            sequence: 0,
            rebuild,
            seen: HashSet::new(),
            part: String::new(),
            stop,
        })
    }

    fn seal(&mut self, count: usize) -> Option<()> {
        if !self.part.is_empty() || count != self.seen.len() || (count == 0 && !self.rebuild) {
            return None;
        }
        let db = self.db.take()?;
        if self.rebuild && db.scalar("SELECT count(*) FROM sessions_fts")? != count.to_string() {
            return None;
        }
        db.exec("COMMIT")?;
        drop(db);
        self.stage.seal()
    }
}

impl Database {
    fn create_tables(&self) -> Option<()> {
        self.exec("CREATE VIRTUAL TABLE sessions_fts USING fts5(sessionId UNINDEXED,content,timestamp UNINDEXED,sessionKind UNINDEXED,routineId UNINDEXED,projectRoot UNINDEXED,title UNINDEXED,tokenize='trigram')")?;
        self.exec("CREATE TABLE session_search_gaps (sessionId TEXT PRIMARY KEY, sourceRow INTEGER NOT NULL)")
    }

    // sessionId is UNINDEXED. Resolve at most one old row per requested id in
    // a single scan of the private generation. Ambiguity abandons the stage.
    fn old_rows(&self, ids: &[&str]) -> Option<HashMap<String, i64>> {
        if ids.len() > MAX_ROWS {
            return None;
        }
        let params = vec!["?"; ids.len()].join(",");
        let sql = format!("SELECT sessionId,rowid FROM sessions_fts WHERE sessionId IN ({params})");
        let mut found = HashMap::new();
        self.rows(&sql, ids, |r| {
            let id = r.text(0)?;
            let rowid = r.text(1)?.parse().ok()?;
            if found.len() >= ids.len() || found.insert(id.to_owned(), rowid).is_some() {
                return None;
            }
            Some(())
        })?;
        Some(found)
    }

    fn apply_rows(
        &self,
        rows: Vec<Mutation>,
        rebuild: bool,
        seen: &mut HashSet<String>,
        part: &mut String,
    ) -> Option<()> {
        let mut ids = Vec::new();
        for change in &rows {
            let id = change.id();
            if !valid_session_id(id) || !seen.insert(id.to_owned()) {
                return None;
            }
            if !rebuild && rows.len() > 1 {
                ids.push(id);
            }
        }
        let old = if ids.is_empty() {
            None
        } else {
            Some(self.old_rows(&ids)?)
        };
        // Deleting all matches up front would change SQLite's next rowid
        // whenever a later change deletes the current maximum.
        for change in rows {
            let id = change.id();
            if !rebuild {
                if let Some(old) = &old {
                    if let Some(rowid) = old.get(id) {
                        self.rows(
                            "DELETE FROM sessions_fts WHERE rowid=? AND sessionId=?",
                            &[&rowid.to_string(), id],
                            |_| Some(()),
                        )?;
                    }
                } else {
                    self.rows("DELETE FROM sessions_fts WHERE sessionId=?", &[id], |_| {
                        Some(())
                    })?;
                }
                self.rows(
                    "DELETE FROM session_search_gaps WHERE sessionId=?",
                    &[id],
                    |_| Some(()),
                )?;
            }
            match change {
                Mutation::Put(row) => self.put(row, part)?,
                Mutation::Remove(_) if rebuild || !part.is_empty() => return None,
                Mutation::Remove(_) => (),
            }
        }
        Some(())
    }

    fn put(&self, row: Row, part: &mut String) -> Option<()> {
        if !matches!(row.session_kind.as_str(), "main" | "routine" | "subagent")
            || row.content.len() + part.len() > MAX_CONTENT
            || (row.unavailable && (!row.content.is_empty() || !part.is_empty()))
        {
            return None;
        }
        let content = if part.is_empty() {
            row.content
        } else {
            part.push_str(&row.content);
            std::mem::take(part)
        };
        self.rows("INSERT INTO sessions_fts(sessionId,content,timestamp,sessionKind,routineId,projectRoot,title) VALUES(?,?,?,?,?,?,?)",
            &[&row.session_id,&content,&row.timestamp,&row.session_kind,row.routine_id.as_deref().unwrap_or(""),row.project_root.as_deref().unwrap_or(""),row.title.as_deref().unwrap_or("")],|_|Some(()))?;
        if row.unavailable {
            self.rows("INSERT INTO session_search_gaps(sessionId,sourceRow) VALUES(?,last_insert_rowid())",&[&row.session_id],|_|Some(()))?;
        }
        Some(())
    }
}

struct Step {
    token: String,
    stop: Arc<AtomicBool>,
    done: Receiver<()>,
    thread: JoinHandle<Option<Batch>>,
}

#[derive(Default)]
pub(crate) struct IndexWriter {
    // The shared pipe can wait for input and this thread simultaneously.
    // A standalone stdio client retains its ordinary single-call behavior.
    defer_comparisons: bool,
    comparison: Option<(Arc<AtomicBool>, JoinHandle<Option<Comparison>>)>,
    active: Option<Batch>,
    step: Option<Step>,
    // Told to stop, but still inside one uninterruptible call.
    ending: Option<Step>,
    published: bool,
    compared_generation: Option<String>,
    #[cfg(test)]
    delay: Duration,
}

impl Drop for IndexWriter {
    fn drop(&mut self) {
        self.retire();
        // No thread of this client may outlive its profile reservation.
        if let Some(step) = self.ending.take() {
            let _ = step.thread.join();
        }
    }
}

impl IndexWriter {
    pub(crate) fn enable_deferred_comparisons(&mut self) {
        self.defer_comparisons = true;
    }

    pub(crate) fn comparison(&self) -> Option<&JoinHandle<Option<Comparison>>> {
        self.comparison.as_ref().map(|(_, thread)| thread)
    }

    fn record(&mut self, comparison: Option<Comparison>) -> &'static str {
        self.published = false;
        self.compared_generation = None;
        match comparison {
            Some(Comparison::Same(generation)) => {
                self.published = true;
                self.compared_generation = Some(generation);
                "same"
            }
            Some(Comparison::Changed) => "changed",
            None => "refused",
        }
    }

    pub(crate) fn finish_comparison(&mut self) -> &'static str {
        let result = self
            .comparison
            .take()
            .and_then(|(_, thread)| thread.join().ok().flatten());
        self.record(result)
    }

    // Do not keep a file lock while waiting for another client command.
    // Instead pin the generation for each use of a positive comparison.
    fn pin_comparison<'a>(&self, path: &'a [u16]) -> Option<Option<SearchIndexPin<'a>>> {
        let Some(generation) = &self.compared_generation else {
            return Some(None);
        };
        let pin = SearchIndexPin::acquire(path)?;
        (pin.generation()?.as_str() == generation).then_some(Some(pin))
    }

    // A replaced index invalidates just this result, not the client's other calls.
    pub(crate) fn checked_reply<'a>(
        &mut self,
        path: &'a [u16],
    ) -> (&'static str, Option<SearchIndexPin<'a>>) {
        let reply = self.finish_comparison();
        match self.pin_comparison(path) {
            Some(pin) => (reply, pin),
            None => (self.record(None), None),
        }
    }

    fn retire(&mut self) {
        if let Some((stop, thread)) = self.comparison.take() {
            stop.store(true, Ordering::Relaxed);
            let _ = thread.join();
        }
        self.active = None;
        self.published = false;
        self.compared_generation = None;
        if let Some(step) = self.step.take() {
            step.stop.store(true, Ordering::Relaxed);
            self.ending = Some(step);
        }
    }

    fn run(
        &mut self,
        token: String,
        stop: Arc<AtomicBool>,
        work: impl FnOnce() -> Option<Batch> + Send + 'static,
    ) -> Option<&'static str> {
        // If spawning fails, the unstarted closure is dropped here. Join the
        // retired writer then too, before the profile reservation can end.
        struct Previous(Option<Step>);
        impl Drop for Previous {
            fn drop(&mut self) {
                if let Some(step) = self.0.take() {
                    let _ = step.thread.join();
                }
            }
        }
        let previous = Previous(self.ending.take());
        let (finished, done) = mpsc::channel();
        #[cfg(test)]
        let delay = self.delay;
        let thread = thread::Builder::new()
            .name("session-index".into())
            .spawn(move || {
                drop(previous);
                #[cfg(test)]
                thread::sleep(delay);
                let batch = work();
                let _ = finished.send(());
                batch
            })
            .ok()?;
        self.step = Some(Step {
            token,
            stop,
            done,
            thread,
        });
        // Most steps are short. Answer them without another round trip.
        self.wait(Duration::from_millis(10))
    }

    fn wait(&mut self, limit: Duration) -> Option<&'static str> {
        if self.step.as_ref()?.done.recv_timeout(limit) == Err(RecvTimeoutError::Timeout) {
            return Some("pending");
        }
        self.active = Some(self.step.take()?.thread.join().ok()??);
        Some("ok")
    }

    pub(crate) fn handle(
        &mut self,
        home: &Path,
        request: &str,
        live: impl Fn() -> bool,
    ) -> &'static str {
        if self.comparison.is_none()
            && request.len() <= 3 * 1024 * 1024
            && live()
            && let Ok(command) = serde_json::from_str(request)
            && let Some(response) = self.process(home, command, &live)
        {
            return response;
        }
        // No prefix, previously sealed stage or old clear receipt survives
        // an invalid frame, sequence error, failed row, or authority loss.
        self.retire();
        "refused"
    }

    fn process(
        &mut self,
        home: &Path,
        command: Command,
        live: &impl Fn() -> bool,
    ) -> Option<&'static str> {
        match command {
            Command::Check
            | Command::Matches { .. }
            | Command::Clear { .. }
            | Command::Discard
            | Command::Begin { .. } => {
                if self.active.is_some() || self.step.is_some() {
                    return None;
                }
                let path: Vec<u16> = home.as_os_str().encode_wide().collect();
                if !matches!(command, Command::Clear { .. }) {
                    self.compared_generation = None;
                }
                let published = std::mem::take(&mut self.published);
                match command {
                    Command::Clear { stamp } => {
                        published.then_some(())?;
                        let _pin = self.pin_comparison(&path)?;
                        self.compared_generation = None;
                        SearchStage::clear_marker(&path, &stamp, live)?;
                    }
                    Command::Matches { row } => {
                        if self.defer_comparisons {
                            let home = home.to_owned();
                            let stop = Arc::new(AtomicBool::new(false));
                            let flag = stop.clone();
                            let thread = thread::Builder::new()
                                .name("session-compare".into())
                                .spawn(move || matches(&home, &path, &row, &flag))
                                .ok()?;
                            self.comparison = Some((stop, thread));
                            return Some("deferred");
                        }
                        return Some(self.record(matches(
                            home,
                            &path,
                            &row,
                            &AtomicBool::new(false),
                        )));
                    }
                    Command::Check => return Some(check(home, &path).unwrap_or("repair")),
                    Command::Discard => {
                        SearchStage::discard(&path, live)?;
                        self.published = true;
                    }
                    Command::Begin { token, rebuild } => {
                        if token.len() != 32 || !token.bytes().all(|v| v.is_ascii_hexdigit()) {
                            return None;
                        }
                        let stop = Arc::new(AtomicBool::new(false));
                        let (home, id, flag) = (home.to_owned(), token.clone(), stop.clone());
                        return self
                            .run(token, stop, move || Batch::start(&home, id, rebuild, flag));
                    }
                    _ => unreachable!(),
                }
            }
            Command::Wait { token } => {
                if self.step.as_ref()?.token != token {
                    return None;
                }
                return self.wait(Duration::ZERO);
            }
            Command::Abort { ref token }
                if self.step.as_ref().is_some_and(|s| s.token == *token) =>
            {
                self.retire();
            }
            Command::Commit { ref token } | Command::Abort { ref token } => {
                if self.active.as_ref()?.token != *token {
                    return None;
                }
                let batch = self.active.take()?;
                if matches!(command, Command::Commit { .. }) {
                    if batch.db.is_some() {
                        return None;
                    }
                    batch.stage.publish(live)?;
                    self.published = true;
                }
            }
            Command::Part {
                ref token,
                sequence,
                ..
            }
            | Command::Rows {
                ref token,
                sequence,
                ..
            }
            | Command::Seal {
                ref token,
                sequence,
                ..
            } => {
                if self.active.as_ref()?.token != *token {
                    return None;
                }
                let mut batch = self.active.take()?;
                if sequence != batch.sequence || batch.db.is_none() {
                    return None;
                }
                batch.sequence = batch.sequence.checked_add(1)?;
                match command {
                    Command::Part { content, .. } => {
                        if content.is_empty() || batch.part.len() + content.len() > MAX_CONTENT {
                            return None;
                        }
                        batch.part.push_str(&content);
                    }
                    Command::Rows { rows, .. } => {
                        if rows.is_empty() || rows.len() > MAX_ROWS {
                            return None;
                        }
                        return self.run(batch.token.clone(), batch.stop.clone(), move || {
                            batch.db.as_ref()?.apply_rows(
                                rows,
                                batch.rebuild,
                                &mut batch.seen,
                                &mut batch.part,
                            )?;
                            Some(batch)
                        });
                    }
                    Command::Seal { count, .. } => {
                        return self.run(batch.token.clone(), batch.stop.clone(), move || {
                            batch.seal(count)?;
                            Some(batch)
                        });
                    }
                    _ => unreachable!(),
                }
                self.active = Some(batch);
            }
        }
        Some("ok")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_index() -> Database {
        let mut db = Database(null_mut());
        assert_eq!(
            unsafe { sqlite3_open_v2(c":memory:".as_ptr(), &mut db.0, 6, null()) },
            0
        );
        db.create_tables().unwrap();
        db
    }

    fn id(n: usize) -> String {
        format!("00000000-0000-0000-0000-{n:012}")
    }

    fn put(n: usize, unavailable: bool) -> Mutation {
        Mutation::Put(Row {
            session_id: id(n),
            content: if unavailable {
                String::new()
            } else {
                format!("text{n}")
            },
            timestamp: "1".into(),
            session_kind: "main".into(),
            routine_id: None,
            project_root: None,
            title: None,
            unavailable,
        })
    }

    fn remove(n: usize) -> Mutation {
        Mutation::Remove(Remove { remove: id(n) })
    }

    #[test]
    fn incremental_changes_keep_single_row_order_and_gap_links() {
        let run = |single: bool| {
            let db = memory_index();
            db.apply_rows(
                vec![put(1, false), put(2, false), put(3, true), put(4, true)],
                true,
                &mut HashSet::new(),
                &mut String::new(),
            )
            .unwrap();
            let mut seen = HashSet::new();
            let mut part = String::from("prefix-");
            let changes = vec![
                put(3, false),
                remove(4),
                put(2, true),
                put(5, true),
                remove(6),
            ];
            if single {
                for row in changes {
                    db.apply_rows(vec![row], false, &mut seen, &mut part)
                        .unwrap();
                }
            } else {
                db.apply_rows(changes, false, &mut seen, &mut part).unwrap();
            }
            assert!(part.is_empty());
            assert_eq!(
                db.scalar("SELECT count(*) FROM session_search_gaps")
                    .unwrap(),
                "2"
            );
            db.scalar(
                "SELECT group_concat(record) FROM (
                SELECT f.rowid || ':' || substr(f.sessionId,-1) || ':' || f.content || ':' ||
                    coalesce(g.sourceRow,'') AS record
                FROM sessions_fts f LEFT JOIN session_search_gaps g ON g.sessionId=f.sessionId
                ORDER BY f.rowid)",
            )
            .unwrap()
        };
        let expected = run(true);
        assert_eq!(expected, "1:1:text1:,5:3:prefix-text3:,6:2::6,7:5::7");
        assert_eq!(run(false), expected);
    }

    #[test]
    fn duplicate_changes_and_ambiguous_old_rows_are_refused() {
        let db = memory_index();
        let apply = |changes, seen: &mut HashSet<String>| {
            db.apply_rows(changes, false, seen, &mut String::new())
        };
        assert!(apply(vec![remove(1), put(1, false)], &mut HashSet::new()).is_none());
        let mut seen = HashSet::new();
        apply(vec![put(1, false)], &mut seen).unwrap();
        assert!(apply(vec![remove(2), remove(1)], &mut seen).is_none());
        db.exec("INSERT INTO sessions_fts SELECT * FROM sessions_fts LIMIT 1")
            .unwrap();
        assert!(apply(vec![put(3, true), remove(1)], &mut HashSet::new()).is_none());
        assert_eq!(db.scalar("SELECT count(*) FROM sessions_fts").unwrap(), "2");
    }

    #[test]
    fn full_command_can_remove_a_whole_index() {
        let db = memory_index();
        db.apply_rows(
            (1..=MAX_ROWS).map(|n| put(n, n % 2 == 0)).collect(),
            true,
            &mut HashSet::new(),
            &mut String::new(),
        )
        .unwrap();
        db.apply_rows(
            (1..=MAX_ROWS).map(remove).collect(),
            false,
            &mut HashSet::new(),
            &mut String::new(),
        )
        .unwrap();
        for table in ["sessions_fts", "session_search_gaps"] {
            assert_eq!(
                db.scalar(&format!("SELECT count(*) FROM {table}")).unwrap(),
                "0"
            );
        }
    }

    #[test]
    fn malformed_or_unauthorized_commands_retire_prior_publication_receipts() {
        for (request, live) in [
            ("not json", true),
            (r#"{"op":"commit","token":"bad"}"#, true),
            (r#"{"op":"check"}"#, false),
            (r#"{"op":"discard","path":"another"}"#, true),
        ] {
            let mut writer = IndexWriter::default();
            writer.published = true;
            assert_eq!(
                writer.handle(Path::new("unused"), request, || live),
                "refused"
            );
            assert!(!writer.published);
        }
    }

    #[test]
    fn only_shared_clients_defer_the_comparison_and_revoke_the_old_receipt() {
        let request = serde_json::json!({
            "op": "matches",
            "row": { "sessionId": id(1), "content": "text1", "timestamp": "1", "sessionKind": "main" }
        })
        .to_string();
        let home = Path::new("unused");
        let mut writer = IndexWriter::default();
        // An unpinnable index refuses the probe in either transport.
        assert_eq!(writer.handle(home, &request, || true), "refused");
        assert!(writer.comparison().is_none());
        writer.enable_deferred_comparisons();
        writer.published = true;
        assert_eq!(writer.handle(home, &request, || true), "deferred");
        assert!(!writer.published);
        assert!(writer.comparison().is_some());
        assert_eq!(writer.finish_comparison(), "refused");
        assert!(writer.comparison().is_none());
        assert!(!writer.published);
    }

    #[test]
    fn only_a_matching_worker_can_issue_a_single_clear_receipt() {
        let mut writer = IndexWriter::default();
        writer.enable_deferred_comparisons();
        for (result, reply) in [
            (Some(Comparison::Same("original".into())), "same"),
            (Some(Comparison::Changed), "changed"),
            (None, "refused"),
        ] {
            writer.comparison = Some((Arc::default(), thread::spawn(move || result)));
            assert_eq!(writer.finish_comparison(), reply);
            assert_eq!(writer.published, reply == "same");
            assert_eq!(writer.pin_comparison(&[]).is_none(), reply == "same");
            assert!(writer.comparison().is_none());
            assert_eq!(writer.finish_comparison(), "refused");
            assert!(!writer.published);
        }
    }

    #[test]
    fn a_conflicting_command_or_disconnect_cancels_and_joins_the_comparison() {
        for disconnect in [false, true] {
            let mut writer = IndexWriter::default();
            writer.enable_deferred_comparisons();
            let stop = Arc::new(AtomicBool::new(false));
            let flag = stop.clone();
            let worker = thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !flag.load(Ordering::Relaxed) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(1));
                }
                // Even an answer racing cancellation must be discarded.
                Some(Comparison::Same("cancelled".into()))
            });
            writer.comparison = Some((stop.clone(), worker));
            if disconnect {
                drop(writer);
            } else {
                assert_eq!(
                    writer.handle(Path::new("unused"), r#"{"op":"check"}"#, || true),
                    "refused"
                );
                assert!(writer.comparison().is_none());
                assert!(!writer.published);
                assert_eq!(writer.finish_comparison(), "refused");
                assert!(!writer.published);
            }
            // Both the writer and its worker must have released the flag.
            assert!(Arc::try_unwrap(stop).unwrap().into_inner());
        }
    }

    #[test]
    fn a_slow_step_never_holds_the_loop_that_serves_saves() {
        let home = Path::new("unused");
        let token = "a".repeat(32);
        let request = |op: &str| format!(r#"{{"op":"{op}","token":"{token}"}}"#);
        let begin = format!(r#"{{"op":"begin","token":"{token}","rebuild":true}}"#);
        let mut writer = IndexWriter::default();
        writer.delay = Duration::from_millis(1500);
        let started = Instant::now();
        assert_eq!(writer.handle(home, &begin, || true), "pending");
        assert_eq!(writer.handle(home, &request("wait"), || true), "pending");
        // The caller gives this step up. Another can follow at once.
        assert_eq!(writer.handle(home, &request("abort"), || true), "ok");
        assert_eq!(writer.handle(home, &begin, || true), "pending");
        assert!(started.elapsed() < Duration::from_millis(1000));
        // The unusable home is refused, and only after the first thread ended.
        let answer = loop {
            match writer.handle(home, &request("wait"), || true) {
                "pending" => thread::sleep(Duration::from_millis(20)),
                answer => break answer,
            }
        };
        assert_eq!(answer, "refused");
        assert!(started.elapsed() >= Duration::from_millis(3000));
    }
}
