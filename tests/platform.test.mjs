import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { temp, fixture, startServer, eventually } from "./helpers.mjs";

test("entity API saves >2 MiB across projects, detects conflicts, guards origin and download boundary", async () => {
  const dir = await temp();
  let app;
  try {
    app = await startServer(dir);
    for (let i = 0; i < 4; i++) {
      const r = await app.request("/api/state/projects", {
        operations: [
          {
            id: "p" + i,
            version: 0,
            value: { id: "p" + i, shots: [], name: "x".repeat(600000) },
          },
        ],
      });
      assert.equal(r.status, 200);
    }
    const state = await (await app.request("/api/state")).json();
    assert.equal(state.projects.length, 4);
    assert(JSON.stringify(state).length > 2 * 1024 * 1024);
    const stale = await app.request("/api/state/projects", {
      operations: [{ id: "p0", version: 0, value: { id: "p0", shots: [] } }],
    });
    assert.equal(stale.status, 409);
    assert.equal(
      (await app.request("/api/state", { projects: [] })).status,
      409,
    );
    assert.equal(
      (
        await app.request("/api/state", undefined, {
          Origin: "https://evil.example",
        })
      ).status,
      403,
    );
    const archive = await (
      await app.request("/api/archive", {
        records: [{ url: "http://127.0.0.1/secret", shotNo: "../../" }],
      })
    ).json();
    assert.equal(archive.saved.length, 0);
    const created = await (
      await app.request("/api/characters", { name: "测试角色", refs: [] })
    ).json();
    const c = created.character;
    assert.equal(
      (await app.request("/api/characters", { ...c, desc: "new" })).status,
      200,
    );
    assert.equal(
      (await app.request("/api/characters", { ...c, desc: "stale" })).status,
      409,
    );
    const bible = await (
      await app.request("/api/characters/import-bible", {})
    ).json();
    assert(bible.added > 0);
    const allChars = await (await app.request("/api/characters")).json();
    assert(
      allChars.characters
        .find((c) => c.name === "陈默")
        .variants[0].name.includes("1–12"),
    );
    const health = await (await app.request("/api/health")).json();
    assert(health.checks.every((c) => c.available));
  } finally {
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("shared access requires session for state and media", async () => {
  const dir = await temp();
  let app;
  try {
    app = await startServer(dir, { CINE_ACCESS_TOKEN: "test-token" });
    assert.equal((await app.request("/api/state")).status, 401);
    assert.equal((await app.request("/videos/test.mp4")).status, 401);
    const login = await app.request("/api/session", { token: "test-token" });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (await app.request("/api/state", undefined, { Cookie: cookie })).status,
      200,
    );
  } finally {
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("background generation survives restart, transient poll failures, deduplicates submit and archives actual media", async () => {
  const dir = await temp();
  let app;
  const files = await fixture(dir);
  let creates = 0,
    polls = 0,
    complete = false;
  const mock = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/v1/videos") {
      creates++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ video_id: "provider-1", status: "queued" }));
    } else if (req.url.startsWith("/agnesapi")) {
      polls++;
      res.setHeader("Content-Type", "application/json");
      if (polls === 1) {
        res.writeHead(503);
        res.end("{}");
      } else
        res.end(
          JSON.stringify(
            complete
              ? {
                  status: "completed",
                  metadata: {
                    url: `http://127.0.0.1:${mock.address().port}/fixture.mp4`,
                  },
                }
              : { status: "in_progress", progress: 50 },
          ),
        );
    } else if (req.url === "/fixture.mp4") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(await fs.readFile(files.video));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const env = {
    AGNES_API_KEY: "dummy",
    AGNES_BASE_URL: `http://127.0.0.1:${mock.address().port}/v1`,
    CINE_TEST_ALLOW_PRIVATE: "1",
  };
  try {
    app = await startServer(dir, env);
    const body = {
      prompt: "test",
      seconds: "5",
      size: "720P",
      mode: "text",
      model: "agnes-video-2.5",
      aspect_ratio: "16:9",
    };
    const r = await app.request("/api/videos", body, {
      "Idempotency-Key": "same-request",
    });
    assert.equal(r.status, 202);
    const first = await r.json();
    const duplicate = await (
      await app.request("/api/videos", body, {
        "Idempotency-Key": "same-request",
      })
    ).json();
    assert.equal(first.jobId, duplicate.jobId);
    assert.equal(
      (
        await app.request(
          "/api/videos",
          { ...body, prompt: "different" },
          { "Idempotency-Key": "same-request" },
        )
      ).status,
      409,
    );
    await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + first.jobId)).json();
      return j.queryErrors === 1 && j.status === "running";
    });
    assert.equal(creates, 1);
    await app.close();
    complete = true;
    app = await startServer(dir, env);
    const ready = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + first.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert(ready.result.localUrl.startsWith("/videos/"));
    assert.equal(creates, 1);
    assert.equal((await app.request(ready.result.localUrl)).status, 200);
    const items = await (await app.request("/api/assets")).json();
    assert.equal(items.assets.length, 1);
  } finally {
    await app?.close();
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("DOCX parser previews existing 80 episodes without writing projects", async () => {
  const dir = await temp();
  let app;
  try {
    app = await startServer(dir);
    const form = new FormData();
    form.append(
      "file",
      new Blob([await fs.readFile("doc/屌丝的开挂人生.docx")]),
      "script.docx",
    );
    const response = await fetch(app.base + "/api/imports/storyboard", {
      method: "POST",
      body: form,
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.projects.length, 80);
    assert.equal(
      data.projects.reduce((n, p) => n + p.shots.length, 0),
      691,
    );
    assert(data.projects[0].shots[0]._src);
    const state = await (await app.request("/api/state")).json();
    assert.equal(state.projects.length, 0);
  } finally {
    await app?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("image requests complete in the background with durable local results", async () => {
  const dir = await temp();
  let app;
  const files = await fixture(dir);
  let creates = 0;
  const mock = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/v1/images/generations") {
      creates++;
      const request = JSON.parse(body);
      assert.equal(request.extra_body.response_format, "url");
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: [
            { b64_json: (await fs.readFile(files.image)).toString("base64") },
          ],
        }),
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  try {
    app = await startServer(dir, {
      AGNES_API_KEY: "dummy",
      AGNES_BASE_URL: `http://127.0.0.1:${mock.address().port}/v1`,
      CINE_TEST_ALLOW_PRIVATE: "1",
    });
    const r = await app.request(
      "/api/images",
      { prompt: "test portrait", size: "768x1024" },
      { "Idempotency-Key": "image-1" },
    );
    assert.equal(r.status, 202);
    const task = await r.json();
    const result = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + task.jobId)).json();
      return j.status === "ready" && j;
    });
    assert.equal(result.result.kind, "image");
    assert(result.result.localUrl.startsWith("/images/"));
    assert.equal(creates, 1);
  } finally {
    await app?.close();
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
