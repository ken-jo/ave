import Database from "better-sqlite3";

// better-sqlite3 picks its native addon from `process.platform` the first time a database is opened, then keeps it.
// Host tests fake `process.platform` to exercise other platforms' branches (the Linux runtime-root lock opens a
// database), and a faked platform would select a prebuilt addon this host cannot load. Open one here, on the real
// platform, before any test file runs.
new Database(":memory:").close();
