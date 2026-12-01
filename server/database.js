import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const COLLECTIONS = ["tasks", "projects", "library", "images"];
export function entityKey(collection, value) {
  const id =
    collection === "library"
      ? value.videoId || value.localFile || value.url || value.id
      : value.id;
  if (typeof id !== "string" || !id || id.length > 8192)
    throw Object.assign(new Error("数据缺少有效 ID"), { status: 400 });
  return id;
}
export class ConflictError extends Error {
  constructor(current) {
    super("内容已在其他页面更新。请保留本地修改并重新加载后合并。");
    this.status = 409;
    this.current = current;
  }
}
export class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = dir;
    this.db = new DatabaseSync(path.join(dir, "studio.sqlite"));
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS entities(collection TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,version INTEGER NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,PRIMARY KEY(collection,id));
      CREATE TABLE IF NOT EXISTS revisions(collection TEXT,id TEXT,version INTEGER,value TEXT,deleted INTEGER,created INTEGER,PRIMARY KEY(collection,id,version));
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,status TEXT NOT NULL,idem TEXT UNIQUE NOT NULL,value TEXT NOT NULL,updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS job_status ON jobs(status,updated);`);
    this.migrate();
  }
  transaction(fn) {
    if (this.inTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }
  meta(key, value) {
    if (value !== undefined)
      this.db
        .prepare(
          "INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(key, JSON.stringify(value));
    const row = this.db.prepare("SELECT value FROM meta WHERE key=?").get(key);
    return row ? JSON.parse(row.value) : undefined;
  }
  migrate() {
    if (this.meta("schemaVersion")) return;
    const legacy = {};
    for (const name of ["store.json", "characters.json"]) {
      const file = path.join(this.dir, name);
      if (!fs.existsSync(file)) continue;
      try {
        legacy[name] = JSON.parse(fs.readFileSync(file, "utf8"));
        if (
          !legacy[name] ||
          typeof legacy[name] !== "object" ||
          Array.isArray(legacy[name])
        )
          throw new Error("格式错误");
        const keys = name === "store.json" ? COLLECTIONS : ["characters"];
        for (const key of keys)
          if (
            legacy[name][key] !== undefined &&
            !Array.isArray(legacy[name][key])
          )
            throw new Error(`${key} 不是数组`);
      } catch (e) {
        throw new Error(
          `迁移停止：${name} 损坏或格式无效，原文件未改动。请恢复备份。${e.message}`,
        );
      }
    }
    if (Object.keys(legacy).length) {
      const backup = path.join(
        this.dir,
        "backups",
        "before-sqlite-" + Date.now(),
      );
      fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
      for (const name of Object.keys(legacy))
        fs.copyFileSync(path.join(this.dir, name), path.join(backup, name));
    }
    this.transaction(() => {
      for (const collection of [...COLLECTIONS, "characters"]) {
        const list =
          collection === "characters"
            ? legacy["characters.json"]?.characters
            : legacy["store.json"]?.[collection];
        for (const raw of list || []) {
          if (!raw || typeof raw !== "object")
            throw new Error("迁移停止：集合中存在无效记录");
          const value = { ...raw, id: raw.id || crypto.randomUUID() };
          const key = entityKey(collection, value);
          // 历史镜头的不同候选可能使用同一个 id；视频库按媒体身份去重。
          if (this.get(collection, key))
            throw new Error(`迁移停止：${collection} 存在重复 ID ${key}`);
          this.put(collection, key, value, 0);
        }
      }
      this.meta(
        "maxRefsPerShot",
        legacy["characters.json"]?.maxRefsPerShot || 4,
      );
      this.meta("legacyImported", !!Object.keys(legacy).length);
      this.meta("schemaVersion", 1);
    });
  }
  get(collection, id, includeDeleted = false) {
    const row = this.db
      .prepare("SELECT * FROM entities WHERE collection=? AND id=?")
      .get(collection, id);
    if (!row || (row.deleted && !includeDeleted)) return null;
    return {
      value: JSON.parse(row.value),
      version: row.version,
      deleted: !!row.deleted,
      updated: row.updated,
    };
  }
  list(collection, { limit = 100000, offset = 0, deleted = false } = {}) {
    return this.db
      .prepare(
        "SELECT * FROM entities WHERE collection=? AND deleted=? ORDER BY updated,id LIMIT ? OFFSET ?",
      )
      .all(collection, Number(deleted), limit, offset)
      .map((row) => ({
        id: row.id,
        value: JSON.parse(row.value),
        version: row.version,
        updated: row.updated,
      }));
  }
  put(collection, id, value, expected, deleted = false) {
    if (!this.inTransaction)
      return this.transaction(() =>
        this.put(collection, id, value, expected, deleted),
      );
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Object.assign(new Error("无效记录"), { status: 400 });
    const current = this.get(collection, id, true);
    if (expected !== undefined && expected !== (current?.version || 0))
      throw new ConflictError(current);
    const version = (current?.version || 0) + 1;
    const text = JSON.stringify(value);
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO entities VALUES(?,?,?,?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value,version=excluded.version,deleted=excluded.deleted,updated=excluded.updated",
      )
      .run(collection, id, text, version, Number(deleted), now);
    this.db
      .prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?)")
      .run(collection, id, version, text, Number(deleted), now);
    this.db
      .prepare(
        "DELETE FROM revisions WHERE collection=? AND id=? AND version < ?",
      )
      .run(collection, id, version - 49);
    return { value, version, deleted, updated: now };
  }
  remove(collection, id, expected) {
    const current = this.get(collection, id);
    if (!current) throw Object.assign(new Error("记录不存在"), { status: 404 });
    return this.put(collection, id, current.value, expected, true);
  }
  history(collection, id) {
    return this.db
      .prepare(
        "SELECT version,value,deleted,created FROM revisions WHERE collection=? AND id=? ORDER BY version DESC",
      )
      .all(collection, id)
      .map((row) => ({
        ...row,
        value: JSON.parse(row.value),
        deleted: !!row.deleted,
      }));
  }
  state() {
    const state = {
      exists:
        this.meta("legacyImported") ||
        COLLECTIONS.some((c) => this.list(c).length),
      versions: {},
      schemaVersion: 1,
    };
    for (const c of COLLECTIONS) {
      const rows = this.list(c);
      state[c] = rows.map((row) => row.value);
      state.versions[c] = Object.fromEntries(
        rows.map((row) => [row.id, row.version]),
      );
    }
    return state;
  }
  estimatedSince(timestamp) {
    return this.db
      .prepare(
        "SELECT COALESCE(SUM(json_extract(value, '$.estimatedCents')), 0) AS total FROM jobs WHERE json_extract(value, '$.createdAt') >= ? AND status != 'cancelled'",
      )
      .get(timestamp).total;
  }
  jobs(limit = 10000) {
    return this.db
      .prepare("SELECT value FROM jobs ORDER BY updated DESC LIMIT ?")
      .all(limit)
      .map((r) => JSON.parse(r.value));
  }
  job(id) {
    const row = this.db
      .prepare("SELECT value FROM jobs WHERE id=? OR idem=?")
      .get(id, id);
    return row ? JSON.parse(row.value) : null;
  }
  saveJob(job) {
    job.updatedAt = Date.now();
    this.db
      .prepare(
        "INSERT INTO jobs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value,updated=excluded.updated",
      )
      .run(
        job.id,
        job.kind,
        job.status,
        job.idempotencyKey,
        JSON.stringify(job),
        job.updatedAt,
      );
    return job;
  }
  backup() {
    const dir = path.join(this.dir, "backups");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      `studio-${Date.now()}-${crypto.randomUUID().slice(0, 6)}.sqlite`,
    );
    this.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    return file;
  }
  close() {
    this.db.close();
  }
}
