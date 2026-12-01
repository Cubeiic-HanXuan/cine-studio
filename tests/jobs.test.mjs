import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Store } from "../server/database.js";
import { JobManager } from "../server/jobs.js";
import { acquireWorkspaceLock } from "../server/lock.js";
import { temp } from "./helpers.mjs";

test("ambiguous submission is never blindly retried; archive retries reuse paid output; queued cancellation is bounded", async () => {
  const dir = await temp(),
    store = new Store(path.join(dir, "data"));
  let submits = 0,
    downloads = 0;
  const provider = {
    prepare: async (p) => p,
    createVideo: async () => {
      submits++;
      throw new Error("response lost");
    },
    query: async () => ({
      status: "completed",
      url: "https://example.com/output.mp4",
    }),
  };
  const media = {
    download: async () => {
      downloads++;
      if (downloads === 1) throw new Error("network");
      return {
        id: "asset",
        kind: "video",
        localUrl: "/videos/asset.mp4",
        duration: 5,
      };
    },
  };
  const getConfig = () => ({
    baseUrl: "https://example.com/v1",
    dailyBudgetCents: 200,
  });
  const worker = new JobManager({ store, provider, media, getConfig });
  try {
    const payload = {
      model: "agnes-video-2.5",
      size: "720P",
      seconds: "5",
      prompt: "test",
    };
    const job = worker.create("video", payload, {
      idempotencyKey: "one",
      context: { projectId: "A", shotId: "s1" },
    });
    await worker.run(job);
    assert.equal(job.status, "submission_unknown");
    assert.equal(submits, 1);
    worker.tick();
    assert.equal(submits, 1);
    assert.throws(() => worker.control(job.id, "reconcile"), /缺少/);
    const recovered = worker.control(job.id, "reconcile", {
      providerId: "provider-existing",
    });
    await worker.run(recovered);
    assert.equal(recovered.status, "archive_retry");
    assert.equal(submits, 1);
    await worker.run(recovered);
    assert.equal(recovered.status, "ready");
    assert.equal(downloads, 2);
    assert.equal(recovered.context.projectId, "A");
    const queued = worker.create("video", payload, { idempotencyKey: "two" });
    worker.control(queued.id, "pause");
    assert.equal(store.job(queued.id).paused, true);
    worker.control(queued.id, "cancel");
    assert.equal(store.job(queued.id).status, "cancelled");
    assert.throws(() => worker.control(job.id, "cancel"), /仅能取消/);
    assert.throws(
      () =>
        worker.create(
          "video",
          { ...payload, seconds: "12" },
          { idempotencyKey: "overbudget" },
        ),
      /预算/,
    );
    assert.equal(store.job("overbudget"), null);
  } finally {
    worker.stop();
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("interrupted paid submit is marked unknown; local data directory has only one owner", async () => {
  const dir = await temp();
  let release;
  try {
    release = acquireWorkspaceLock(dir);
    assert.throws(() => acquireWorkspaceLock(dir), /已有/);
    const store = new Store(dir);
    store.saveJob({
      id: "job_a",
      idempotencyKey: "a",
      kind: "image",
      status: "submitting",
      payload: {},
      createdAt: Date.now(),
    });
    const w = new JobManager({
      store,
      provider: {},
      media: {},
      getConfig: () => ({}),
    });
    assert.equal(store.job("job_a").status, "submission_unknown");
    w.stop();
    store.close();
    release();
    release = null;
  } finally {
    release?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
