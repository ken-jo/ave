//! One writer per attached profile. A sealed generation remains private until
//! the admitted caller rechecks its policy and source revision and commits.
use super::{Database, SearchIndexPin, sqlite3_limit, sqlite3_open_v2, uri};
use ave_windows_effects::{SearchStage, valid_session_id};
use serde::Deserialize;
use std::{
    collections::HashSet,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
};

const MAX_CONTENT: usize = 128 * 1024 * 1024;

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
fn matches(home: &Path, path: &[u16], row: &Row) -> Option<bool> {
    if !valid_session_id(&row.session_id) {
        return None;
    }
    let pin = SearchIndexPin::acquire(path)?;
    let db = open(&home.join("search/index.db"), false)?;
    let mut count = 0;
    let mut same = false;
    db.rows("SELECT f.content,f.timestamp,f.sessionKind,f.routineId,f.projectRoot,f.title,
      CASE WHEN g.sourceRow IS NULL THEN 'absent' WHEN g.sourceRow=f.rowid THEN 'gap' ELSE 'stale' END
      FROM sessions_fts f LEFT JOIN session_search_gaps g ON f.sessionId=g.sessionId WHERE f.sessionId=?",
      &[&row.session_id],|r|{
        count+=1;
        same=r.text(0)?==row.content && r.text(1)?==row.timestamp && r.text(2)?==row.session_kind
          && r.text(3)?==row.routine_id.as_deref().unwrap_or("") && r.text(4)?==row.project_root.as_deref().unwrap_or("")
          && r.text(5)?==row.title.as_deref().unwrap_or("") && r.text(6)?==if row.unavailable{"gap"}else{"absent"};
        Some(())
      })?;
    pin.valid().then_some(count == 1 && same)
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
}

impl Batch {
    fn start(home: &Path, path: &[u16], token: String, rebuild: bool) -> Option<Self> {
        if token.len() != 32 || !token.bytes().all(|v| v.is_ascii_hexdigit()) {
            return None;
        }
        let stage = SearchStage::begin(path, rebuild)?;
        let db = open(&home.join("search").join(stage.name()), true)?;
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
            db.exec("CREATE VIRTUAL TABLE sessions_fts USING fts5(sessionId UNINDEXED,content,timestamp UNINDEXED,sessionKind UNINDEXED,routineId UNINDEXED,projectRoot UNINDEXED,title UNINDEXED,tokenize='trigram')")?;
            db.exec("CREATE TABLE session_search_gaps (sessionId TEXT PRIMARY KEY, sourceRow INTEGER NOT NULL)")?;
        }
        Some(Self {
            db: Some(db),
            stage,
            token,
            sequence: 0,
            rebuild,
            seen: HashSet::new(),
            part: String::new(),
        })
    }

    fn apply(&mut self, change: Mutation) -> Option<()> {
        let db = self.db.as_ref()?;
        let id = match &change {
            Mutation::Put(row) => &row.session_id,
            Mutation::Remove(delete) => &delete.remove,
        };
        if !valid_session_id(id) || !self.seen.insert(id.clone()) {
            return None;
        }
        if !self.rebuild {
            db.rows("DELETE FROM sessions_fts WHERE sessionId=?", &[id], |_| {
                Some(())
            })?;
            db.rows(
                "DELETE FROM session_search_gaps WHERE sessionId=?",
                &[id],
                |_| Some(()),
            )?;
        }
        let Mutation::Put(row) = change else {
            return (!self.rebuild && self.part.is_empty()).then_some(());
        };
        if !matches!(row.session_kind.as_str(), "main" | "routine" | "subagent")
            || row.content.len() + self.part.len() > MAX_CONTENT
            || (row.unavailable && (!row.content.is_empty() || !self.part.is_empty()))
        {
            return None;
        }
        let content = if self.part.is_empty() {
            row.content
        } else {
            self.part.push_str(&row.content);
            std::mem::take(&mut self.part)
        };
        db.rows("INSERT INTO sessions_fts(sessionId,content,timestamp,sessionKind,routineId,projectRoot,title) VALUES(?,?,?,?,?,?,?)",
            &[&row.session_id,&content,&row.timestamp,&row.session_kind,row.routine_id.as_deref().unwrap_or(""),row.project_root.as_deref().unwrap_or(""),row.title.as_deref().unwrap_or("")],|_|Some(()))?;
        if row.unavailable {
            db.rows("INSERT INTO session_search_gaps(sessionId,sourceRow) VALUES(?,last_insert_rowid())",&[&row.session_id],|_|Some(()))?;
        }
        Some(())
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

#[derive(Default)]
pub(crate) struct IndexWriter {
    active: Option<Batch>,
    published: bool,
}

impl IndexWriter {
    pub(crate) fn handle(
        &mut self,
        home: &Path,
        request: &str,
        live: impl Fn() -> bool,
    ) -> &'static str {
        if request.len() <= 3 * 1024 * 1024
            && live()
            && let Ok(command) = serde_json::from_str(request)
            && let Some(response) = self.process(home, command, &live)
        {
            return response;
        }
        // No prefix, previously sealed stage or old clear receipt survives
        // an invalid frame, sequence error, failed row, or authority loss.
        *self = Self::default();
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
                if self.active.is_some() {
                    return None;
                }
                let path: Vec<u16> = home.as_os_str().encode_wide().collect();
                let published = std::mem::take(&mut self.published);
                match command {
                    Command::Clear { stamp } => {
                        published.then_some(())?;
                        SearchStage::clear_marker(&path, &stamp, live)?;
                    }
                    Command::Matches { row } => {
                        self.published = matches(home, &path, &row)?;
                        return Some(if self.published { "same" } else { "changed" });
                    }
                    Command::Check => return Some(check(home, &path).unwrap_or("repair")),
                    Command::Discard => {
                        SearchStage::discard(&path, live)?;
                        self.published = true;
                    }
                    Command::Begin { token, rebuild } => {
                        self.active = Some(Batch::start(home, &path, token, rebuild)?)
                    }
                    _ => unreachable!(),
                }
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
                        if rows.is_empty() || rows.len() > 512 {
                            return None;
                        }
                        for row in rows {
                            batch.apply(row)?;
                        }
                    }
                    Command::Seal { count, .. } => batch.seal(count)?,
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

    #[test]
    fn malformed_or_unauthorized_commands_retire_prior_publication_receipts() {
        for (request, live) in [
            ("not json", true),
            (r#"{"op":"commit","token":"bad"}"#, true),
            (r#"{"op":"check"}"#, false),
            (r#"{"op":"discard","path":"another"}"#, true),
        ] {
            let mut writer = IndexWriter {
                active: None,
                published: true,
            };
            assert_eq!(
                writer.handle(Path::new("unused"), request, || live),
                "refused"
            );
            assert!(!writer.published);
        }
    }
}
