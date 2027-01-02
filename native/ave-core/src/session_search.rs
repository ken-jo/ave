//! Search a single immutable SQLite snapshot. Only the attached profile can
//! supply the root. The caller supplies text and scope, never a filename or SQL.
use ave_windows_effects::SearchIndexPin;
#[path = "session_index.rs"]
mod index;
pub(crate) use index::IndexWriter;
use serde::{Deserialize, Serialize};
use std::{
    ffi::{CString, c_char, c_int, c_void},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};

const MAX_ANSWER: usize = 6 * 1024 * 1024;
const LIMIT: usize = 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    query: String,
    kind: String,
    project_root: Option<String>,
    include_unscoped: bool,
    routine_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IndexPage {
    after_row_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hit<'a> {
    session_id: &'a str,
    title: &'a str,
    timestamp: &'a str,
    session_kind: &'a str,
    matched_message: Snippet<'a>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Snippet<'a> {
    Text(&'a str),
    // JS slices by UTF-16 unit. A cut can split a surrogate pair.
    Units(Vec<u16>),
}

type Handle = *mut c_void;
#[link(name = "winsqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(
        filename: *const c_char,
        db: *mut Handle,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close(db: Handle) -> c_int;
    fn sqlite3_limit(db: Handle, id: c_int, limit: c_int) -> c_int;
    fn sqlite3_progress_handler(
        db: Handle,
        steps: c_int,
        callback: unsafe extern "C" fn(Handle) -> c_int,
        data: Handle,
    );
    fn sqlite3_prepare_v2(
        db: Handle,
        sql: *const c_char,
        bytes: c_int,
        statement: *mut Handle,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_finalize(statement: Handle) -> c_int;
    fn sqlite3_bind_text(
        statement: Handle,
        index: c_int,
        value: *const c_char,
        bytes: c_int,
        destructor: Handle,
    ) -> c_int;
    fn sqlite3_step(statement: Handle) -> c_int;
    fn sqlite3_column_text(statement: Handle, index: c_int) -> *const u8;
    fn sqlite3_column_bytes(statement: Handle, index: c_int) -> c_int;
}

struct Database(Handle);
impl Drop for Database {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                sqlite3_close(self.0);
            }
        }
    }
}

struct Statement(Handle);
impl Drop for Statement {
    fn drop(&mut self) {
        unsafe {
            sqlite3_finalize(self.0);
        }
    }
}

impl Statement {
    fn text(&self, index: c_int) -> Option<&str> {
        // The statement is positioned at a row. No step or finalization can
        // occur during the visitor; these columns are always requested as text.
        let data = unsafe { sqlite3_column_text(self.0, index) };
        if data.is_null() {
            return None;
        }
        let size = usize::try_from(unsafe { sqlite3_column_bytes(self.0, index) }).ok()?;
        std::str::from_utf8(unsafe { std::slice::from_raw_parts(data, size) }).ok()
    }
}

impl Database {
    fn rows(
        &self,
        sql: &str,
        params: &[&str],
        mut row: impl FnMut(&Statement) -> Option<()>,
    ) -> Option<()> {
        let sql = CString::new(sql).ok()?;
        let mut raw = null_mut();
        if unsafe { sqlite3_prepare_v2(self.0, sql.as_ptr(), -1, &mut raw, null_mut()) } != 0
            || raw.is_null()
        {
            return None;
        }
        let stmt = Statement(raw);
        for (index, value) in params.iter().enumerate() {
            // SQLITE_STATIC is safe: all parameters remain borrowed through
            // the finalization of this local prepared statement.
            let length = c_int::try_from(value.len()).ok()?;
            if unsafe {
                sqlite3_bind_text(
                    raw,
                    (index + 1) as c_int,
                    value.as_ptr().cast(),
                    length,
                    null_mut(),
                )
            } != 0
            {
                return None;
            }
        }
        loop {
            match unsafe { sqlite3_step(raw) } {
                100 => row(&stmt)?,
                101 => return Some(()),
                _ => return None,
            }
        }
    }
}

unsafe extern "C" fn expired(clock: Handle) -> c_int {
    // The connection closes before the stack-local deadline is dropped.
    (Instant::now() >= unsafe { *clock.cast::<Instant>() }) as c_int
}

fn uri(path: &Path, writable: bool) -> Option<CString> {
    let mut encoded = String::from("file:/");
    for byte in path.to_str()?.replace('\\', "/").bytes() {
        if byte.is_ascii_alphanumeric() || b"/:._-".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write;
            write!(encoded, "%{byte:02X}").ok()?;
        }
    }
    encoded.push_str(if writable {
        "?mode=rw"
    } else {
        "?mode=ro&immutable=1"
    });
    CString::new(encoded).ok()
}

fn run(path: &Path, read: impl FnOnce(&Database) -> Option<String>) -> Option<String> {
    let name = uri(path, false)?;
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut db = Database(null_mut());
    // READONLY | URI | PRIVATECACHE | NOFOLLOW. No recovery or extension loading.
    if unsafe { sqlite3_open_v2(name.as_ptr(), &mut db.0, 0x01040041, null()) } != 0 {
        return None;
    }
    unsafe {
        // Session history pages begin at 128 MiB. An indexed row may contain
        // the entire smaller transcript plus the scope and FTS row header.
        sqlite3_limit(db.0, 0, 129 * 1024 * 1024);
        sqlite3_progress_handler(
            db.0,
            1000,
            expired,
            std::ptr::addr_of!(deadline).cast_mut().cast(),
        );
    }
    for sql in [
        "PRAGMA query_only=ON",
        "PRAGMA trusted_schema=OFF",
        "PRAGMA temp_store=MEMORY",
    ] {
        db.rows(sql, &[], |_| Some(()))?;
    }
    let result = read(&db)?;
    (Instant::now() < deadline).then_some(result)
}

fn append(out: &mut String, item: impl Serialize) -> Option<()> {
    let item = serde_json::to_string(&item).ok()?;
    if out.len() + item.len() + 3 > MAX_ANSWER {
        return None;
    }
    if !out.ends_with('[') {
        out.push(',');
    }
    out.push_str(&item);
    Some(())
}

fn excerpt(text: &str, needle: &str, width: usize) -> Vec<u16> {
    if text.is_ascii() {
        // A two-character hit in ASCII is also two bytes. Avoid allocating a
        // lowercase copy of a potentially very large transcript.
        let found = text
            .as_bytes()
            .windows(needle.len())
            .position(|v| v.eq_ignore_ascii_case(needle.as_bytes()));
        let Some(offset) = found else {
            return text.encode_utf16().take(200).collect();
        };
        return excerpt_at(text, offset, width);
    }
    let folded = text.to_lowercase();
    let Some(found) = folded.find(needle) else {
        return text.encode_utf16().take(200).collect();
    };
    let offset = folded[..found].encode_utf16().count();
    excerpt_at(text, offset, width)
}

fn excerpt_at(text: &str, offset: usize, width: usize) -> Vec<u16> {
    let start = offset.saturating_sub(100);
    let mut snippet = Vec::with_capacity(206);
    if start != 0 {
        snippet.push('…' as u16);
    }
    let mut rest = text.encode_utf16().skip(start);
    snippet.extend(rest.by_ref().take(offset + width + 100 - start));
    if rest.next().is_some() {
        snippet.push('…' as u16);
    }
    snippet
}

impl Search {
    fn execute(&self, db: &Database) -> Option<String> {
        let mut scope = String::new();
        let mut params = Vec::new();
        if self.kind != "all" {
            scope.push_str("sessionKind = ? AND ");
            params.push(self.kind.as_str());
        }
        if let Some(routine) = self.routine_id.as_deref() {
            scope.push_str("routineId = ? AND ");
            params.push(routine);
        }
        if let Some(project) = self.project_root.as_deref() {
            scope.push_str(if self.include_unscoped {
                "(projectRoot = ? OR projectRoot = '') AND "
            } else {
                "projectRoot = ? AND "
            });
            params.push(project);
        }
        let scope_len = params.len();
        let like = self.query.chars().count() == 2;
        let pattern = if like {
            format!(
                "%{}%",
                self.query
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            )
        } else {
            format!("\"{}\"", self.query.replace('"', "\"\""))
        };
        params.push(&pattern);
        let (field, predicate) = if like {
            ("content", "content LIKE ? ESCAPE '\\'")
        } else {
            (
                "snippet(sessions_fts, 1, '', '', '…', 20)",
                "sessions_fts MATCH ?",
            )
        };
        let sql = format!(
            "SELECT sessionId,title,timestamp,sessionKind,{field} FROM sessions_fts WHERE {scope}{predicate} LIMIT {LIMIT}"
        );
        let mut count = 0;
        let mut out = String::from("{\"hits\":[");
        let needle = self.query.to_lowercase();
        let width = self.query.encode_utf16().count();
        db.rows(&sql, &params, |row| {
            let body = row.text(4)?;
            count += 1;
            append(
                &mut out,
                Hit {
                    session_id: row.text(0)?,
                    title: row.text(1)?,
                    timestamp: row.text(2)?,
                    session_kind: row.text(3)?,
                    matched_message: if like {
                        Snippet::Units(excerpt(body, &needle, width))
                    } else {
                        Snippet::Text(body)
                    },
                },
            )
        })?;
        out.push_str("],\"gaps\":[");
        if count < LIMIT {
            let sql = format!("SELECT g.sessionId FROM session_search_gaps g CROSS JOIN sessions_fts f
                WHERE f.rowid = g.sourceRow AND f.sessionId = g.sessionId AND f.content = '' AND {scope}1");
            db.rows(&sql, &params[..scope_len], |row| {
                append(&mut out, row.text(0)?)
            })?;
        }
        out.push_str("]}");
        (out.len() <= MAX_ANSWER).then_some(out)
    }
}

// Only the admitted host can enumerate this profile. Keep the cursor exact
// across JavaScript and SQLite and release the snapshot between pages.
fn index_page(db: &Database, page: IndexPage) -> Option<String> {
    let after = page.after_row_id.parse::<i64>().ok()?;
    if after < 0 || after.to_string() != page.after_row_id {
        return None;
    }
    let start = if after == 0 {
        i64::MIN
    } else if let Some(next) = after.checked_add(1) {
        next
    } else {
        return Some("[]".to_owned());
    };
    let mut out = String::from("[");
    db.rows(
        "SELECT rowid,sessionId FROM sessions_fts WHERE rowid>=CAST(? AS INTEGER) ORDER BY rowid LIMIT 128",
        &[&start.to_string()],
        |row| {
            let id = row.text(1)?;
            if !ave_windows_effects::valid_session_id(id) {
                return None;
            }
            append(&mut out, [row.text(0)?, id])
        },
    )?;
    out.push(']');
    Some(out)
}

fn admitted(home: &Path, request: &str) -> Option<String> {
    if request.len() > 64 * 1024 {
        return None;
    }
    let units: Vec<u16> = home.as_os_str().encode_wide().collect();
    // Directory ranking is independent of the optional full-text index.
    // This channel is already bound to the owning profile, never a caller path.
    if request == r#"{"catalog":"sessions-v1"}"# {
        let Some(mut rows) = ave_windows_effects::session_catalog(&units) else {
            // Reserve null for older cores that do not recognize this request.
            return Some("false".to_owned());
        };
        // Keep ties together so the host's locale still determines their order.
        let total = rows.len();
        rows.sort_unstable_by(|a, b| b.2.cmp(&a.2));
        if total > 128 {
            let cutoff = rows[127].2;
            rows.truncate(rows.partition_point(|row| row.2 >= cutoff));
        }
        let answer = serde_json::to_string(&(total, rows)).ok()?;
        return (answer.len() <= MAX_ANSWER).then_some(answer);
    }
    let pin = SearchIndexPin::acquire(&units)?;
    let path = home.join("search").join("index.db");
    let out = if let Ok(search) = serde_json::from_str::<Search>(request) {
        if !matches!(
            search.kind.as_str(),
            "main" | "routine" | "subagent" | "all"
        ) || search.query.chars().count() < 2
            || search.query.contains('\0')
        {
            return None;
        }
        run(&path, |db| search.execute(db))?
    } else {
        let page = serde_json::from_str::<IndexPage>(request).ok()?;
        let generation = pin.generation()?;
        let rows = run(&path, |db| index_page(db, page))?;
        if generation != pin.generation()? {
            return None;
        }
        let stamp = serde_json::to_string(&generation).ok()?;
        format!(r#"{{"generation":{stamp},"rows":{rows}}}"#)
    };
    pin.valid().then_some(out)
}

pub(crate) fn query(home: &Path, request: &str) -> Option<String> {
    // A missing or untrusted index is an unanswered search, not a failed
    // transport. Never retry on another backend.
    Some(admitted(home, request).unwrap_or_else(|| "null".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn read_only_uri_cannot_be_redirected_by_profile_name() {
        let path = Path::new(r"D:\a #한%2f\b\search\index.db");
        assert_eq!(
            uri(path, false).unwrap().to_str().unwrap(),
            "file:/D:/a%20%23%ED%95%9C%252f/b/search/index.db?mode=ro&immutable=1"
        );
    }

    #[test]
    fn preserves_utf16_boundaries_and_ascii_case() {
        let text = format!("🙂{}AB{}", "x".repeat(99), "y".repeat(101));
        let units = excerpt(&text, "ab", 2);
        assert_eq!(&units[..2], &['…' as u16, 0xde42]);
        assert_eq!(units.len(), 204);
        assert_eq!(excerpt("ABC", "bc", 2), vec![65, 66, 67]);
    }

    #[test]
    fn index_inventory_uses_bounded_exact_row_ids_and_refuses_invalid_entries() {
        let mut db = Database(null_mut());
        assert_eq!(
            unsafe { sqlite3_open_v2(c":memory:".as_ptr(), &mut db.0, 6, null()) },
            0
        );
        db.rows(
            "CREATE VIRTUAL TABLE sessions_fts USING fts5(sessionId UNINDEXED,content)",
            &[],
            |_| Some(()),
        )
        .unwrap();
        db.rows(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<129)
             INSERT INTO sessions_fts(rowid,sessionId,content)
             SELECT i+9007199254740992,printf('aaaaaaaa-1111-4222-8333-%012d',i),'private' FROM n",
            &[],
            |_| Some(()),
        )
        .unwrap();
        let page = |after: &str| {
            index_page(
                &db,
                IndexPage {
                    after_row_id: after.to_owned(),
                },
            )
        };
        let first: Value = serde_json::from_str(&page("0").unwrap()).unwrap();
        assert_eq!(first.as_array().unwrap().len(), 128);
        assert_eq!(first[0][0], "9007199254740993");
        let second = page(first[127][0].as_str().unwrap()).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&second).unwrap(),
            json!([["9007199254741121", "aaaaaaaa-1111-4222-8333-000000000129"]])
        );
        for invalid in ["-1", "00", "9223372036854775808", "1 OR 1"] {
            assert!(page(invalid).is_none());
        }
        db.rows(
            "INSERT INTO sessions_fts VALUES ('../bad','private')",
            &[],
            |_| Some(()),
        )
        .unwrap();
        assert!(page("9007199254741121").is_none());
    }

    #[test]
    fn queries_literal_like_and_trigram_with_the_same_gap_scope() {
        let mut db = Database(null_mut());
        // Only the test uses a writable, process-private in-memory database.
        assert_eq!(
            unsafe { sqlite3_open_v2(c":memory:".as_ptr(), &mut db.0, 6, null()) },
            0
        );
        for sql in [
            "CREATE VIRTUAL TABLE sessions_fts USING fts5(sessionId UNINDEXED, content, timestamp UNINDEXED, sessionKind UNINDEXED, routineId UNINDEXED, projectRoot UNINDEXED, title UNINDEXED, tokenize='trigram')",
            "CREATE TABLE session_search_gaps (sessionId TEXT PRIMARY KEY, sourceRow INTEGER NOT NULL)",
            "INSERT INTO sessions_fts VALUES ('a','%_가나다','1','main','','p',''),('b','가나다','2','routine','r','p',''),('c','','3','main','','p',''),('d','','4','main','','q','')",
            "INSERT INTO session_search_gaps VALUES ('c',3),('d',4)",
        ] {
            db.rows(sql, &[], |_| Some(())).unwrap();
        }
        for query in ["%_", "가나다"] {
            let request =
                json!({"query":query,"kind":"main","projectRoot":"p","includeUnscoped":false});
            let search: Search = serde_json::from_value(request).unwrap();
            let result: Value = serde_json::from_str(&search.execute(&db).unwrap()).unwrap();
            assert_eq!(result["gaps"], json!(["c"]));
            assert_eq!(result["hits"].as_array().unwrap().len(), 1);
            assert_eq!(result["hits"][0]["sessionId"], "a");
        }
    }
}
