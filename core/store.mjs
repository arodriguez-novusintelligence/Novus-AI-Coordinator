import { DatabaseSync } from "node:sqlite";
import { isAbsolute, dirname } from "node:path";
import { statSync, openSync, closeSync, constants } from "node:fs";
import { check, CoordinatorError } from "./policy.mjs";

export function openStore(path) {
  if (path !== ":memory:") {
    check(typeof path === "string" && isAbsolute(path));
    const folder = statSync(dirname(path));
    check(folder.uid === process.getuid() && (folder.mode & 0o077) === 0);
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(fd);
    const file = statSync(path);
    check(
      file.isFile() &&
        file.uid === process.getuid() &&
        (file.mode & 0o077) === 0,
    );
  }
  const db = new DatabaseSync(path);
  if (db.prepare("PRAGMA user_version").get().user_version > 1) {
    db.close();
    throw new CoordinatorError("SCHEMA_VERSION");
  }
  db.exec(`
 PRAGMA busy_timeout=3000;
 PRAGMA journal_mode=WAL;
 PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS jobs(
 job_id TEXT PRIMARY KEY,project TEXT,task_id TEXT,actor TEXT,policy TEXT,status TEXT,
 engine TEXT,complexity TEXT,approval TEXT,attempts INTEGER DEFAULT 0,created INTEGER,
 lease TEXT,expires INTEGER,reason TEXT,pr TEXT, UNIQUE(project,task_id,policy));
 CREATE TABLE IF NOT EXISTS requests(scope TEXT PRIMARY KEY,payload TEXT,job_id TEXT);
 CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY,job_id TEXT,at INTEGER,actor TEXT,event TEXT);
 CREATE TABLE IF NOT EXISTS calls(lease TEXT PRIMARY KEY,job_id TEXT,project TEXT,started INTEGER,
 settled INTEGER DEFAULT 0,duration_ms INTEGER,tokens INTEGER,cost_micros INTEGER,source TEXT,reserved_tokens INTEGER,reserved_cost INTEGER);
 CREATE INDEX IF NOT EXISTS by_window ON calls(project,started);
 CREATE INDEX IF NOT EXISTS by_job ON audit(job_id);
 CREATE TABLE IF NOT EXISTS releases(scope TEXT PRIMARY KEY,actor TEXT,expires INTEGER,state TEXT);
 CREATE TABLE IF NOT EXISTS release_log(seq INTEGER PRIMARY KEY,scope TEXT,at INTEGER,actor TEXT,event TEXT);
 `);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (
      !db
        .prepare("PRAGMA table_info(calls)")
        .all()
        .some((c) => c.name === "settled")
    ) {
      db.exec("ALTER TABLE calls ADD COLUMN settled INTEGER DEFAULT 0");
      db.exec(`UPDATE calls SET settled=1 WHERE duration_ms IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM jobs WHERE jobs.lease=calls.lease AND reason='outcome_unknown')`);
    }
    db.exec("PRAGMA user_version=1; COMMIT");
  } catch {
    db.close();
    throw new CoordinatorError("SCHEMA_VERSION");
  }
  return {
    db,
    get: (sql, ...values) => db.prepare(sql).get(...values),
    all: (sql, ...values) => db.prepare(sql).all(...values),
    run: (sql, ...values) => db.prepare(sql).run(...values),
    tx(fn, write = true) {
      try {
        db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
        const value = fn();
        db.exec("COMMIT");
        return value;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* BEGIN no adquirió el bloqueo */
        }
        if (error instanceof CoordinatorError) throw error;
        throw new CoordinatorError("INTERNAL");
      }
    },
  };
}
