import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Store } from "../server/database.js";
import { temp } from "./helpers.mjs";

test("legacy migration preserves source, backs up, and refuses stale or corrupt data", async () => {
  const dir = await temp();
  let store;
  try {
    const raw = {
      tasks: [],
      projects: [
        { id: "p1", name: "项目", shots: [{ id: "s1", _src: { rawSec: 2 } }] },
      ],
      images: [],
      library: [],
    };
    await fs.writeFile(path.join(dir, "store.json"), JSON.stringify(raw));
    store = new Store(dir);
    assert.deepEqual(store.get("projects", "p1").value, raw.projects[0]);
    assert.equal((await fs.readdir(path.join(dir, "backups"))).length, 1);
    store.put("projects", "p1", { ...raw.projects[0], name: "新版" }, 1);
    assert.throws(
      () => store.put("projects", "p1", raw.projects[0], 1),
      (e) => e.status === 409,
    );
    assert.equal(store.get("projects", "p1").value.name, "新版");
    assert.throws(() =>
      store.transaction(() => {
        store.put("projects", "p2", { id: "p2" }, 0);
        throw new Error("rollback");
      }),
    );
    assert.equal(store.get("projects", "p2"), null);
    store.remove("projects", "p1", 2);
    assert.equal(store.get("projects", "p1"), null);
    assert.equal(store.list("projects", { deleted: true }).length, 1);
    store.put("projects", "p1", raw.projects[0], 3);
    assert.equal(store.history("projects", "p1").length, 4);
    const backup = store.backup();
    assert((await fs.stat(backup)).size > 0);
    store.close();
    store = null;
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(dir, "store.json"), "utf8")),
      raw,
    );
    const bad = path.join(dir, "bad");
    await fs.mkdir(bad);
    await fs.writeFile(path.join(bad, "store.json"), "{invalid");
    assert.throws(() => new Store(bad), /迁移停止/);
    assert.equal(
      await fs.readFile(path.join(bad, "store.json"), "utf8"),
      "{invalid",
    );
  } finally {
    store?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
