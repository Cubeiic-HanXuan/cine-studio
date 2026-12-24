import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { exec, port, temp } from "./helpers.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendDir = path.join(repoRoot, "backend");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let binaryPromise;
async function goBinary() {
  if (process.env.CINE_GO_BIN) return process.env.CINE_GO_BIN;
  if (!binaryPromise) {
    binaryPromise = (async () => {
      const bin = path.join(backendDir, "bin", "cine-backend-integration");
      await fs.mkdir(path.dirname(bin), { recursive: true });
      await exec("go", ["build", "-o", bin, "."], {
        cwd: backendDir,
        env: (() => {
          const env = { ...process.env };
          delete env.GOROOT;
          env.GOTOOLCHAIN = process.env.CINE_GO_TOOLCHAIN || "auto";
          return env;
        })(),
        timeout: 300000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return bin;
    })();
  }
  return binaryPromise;
}

function cleanEnv(dir) {
  const keep = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "CINE_NODE_PATH",
    "LANG",
    "LC_ALL",
  ];
  const env = {};
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key];
  return {
    ...env,
    HOST: "127.0.0.1",
    NODE_ENV: "test",
    CINE_TEST_ALLOW_PRIVATE: "1",
    CINE_DATA_DIR: path.join(dir, "data"),
    VIDEO_DIR: path.join(dir, "videos"),
    IMAGE_DIR: path.join(dir, "images"),
    CINE_WORKER_URL: "",
    CINE_WORKER_TOKEN: "",
    CINE_ACCESS_TOKEN: "",
    CINE_ADMIN_PASSWORD: "",
    CINE_ADMIN_USER: "",
    CINE_AUTH_MODE: "auto",
  };
}

async function startGateway(dir, overrides = {}) {
  const bin = await goBinary();
  const publicPort = await port();
  const workerPort = await port();
  const base = `http://127.0.0.1:${publicPort}`;
  const workerBase = `http://127.0.0.1:${workerPort}`;
  let log = "";
  const child = spawn(
    bin,
    [
      "-root",
      repoRoot,
      "-data-dir",
      path.join(dir, "data"),
      "-port",
      String(publicPort),
      "-worker-port",
      String(workerPort),
    ],
    {
      cwd: repoRoot,
      env: { ...cleanEnv(dir), ...overrides },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  let spawnError = null;
  child.once("error", (error) => (spawnError = error));
  const deadline = Date.now() + 30000;
  while (!log.includes("CineStudio go-admin")) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) {
      throw new Error("Go gateway exited before ready:\n" + log);
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("Timed out waiting for Go gateway:\n" + log);
    }
    await sleep(50);
  }

  let closed = false;
  async function close() {
    if (closed || child.exitCode !== null) return;
    closed = true;
    const done = once(child, "exit");
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    await done;
    clearTimeout(timer);
  }

  async function request(relative, { method = "GET", body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(base + relative, init);
  }

  return {
    base,
    workerBase,
    child,
    request,
    log: () => log,
    close,
  };
}

async function json(response) {
  return response.json().catch(() => ({}));
}

async function expectStatus(response, status) {
  if (response.status !== status) {
    const text = await response.text().catch(() => "");
    assert.equal(response.status, status, text.slice(0, 2000));
  }
}

function sessionCookie(response) {
  const raw = response.headers.get("set-cookie") || "";
  return raw.split(";")[0];
}

async function readFiles(dir) {
  const files = [];
  async function walk(current) {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(full);
    }
  }
  await walk(dir);
  return files;
}

async function assertNoPlaintextOnDisk(dir, secret) {
  const needle = Buffer.from(secret);
  for (const file of await readFiles(dir)) {
    const content = await fs.readFile(file);
    assert.equal(
      content.includes(needle),
      false,
      `plaintext secret found in ${path.relative(repoRoot, file)}`,
    );
  }
}

test("go-admin gateway persists encrypted settings across restart", async () => {
  const dir = await temp();
  const secret = "sk-go-integration-secret-1234567890";
  let app = await startGateway(dir);
  try {
    const session = await json(await app.request("/api/session"));
    assert.equal(session.required, false);
    assert.equal(session.authenticated, true);
    assert.equal(session.mode, "local");

    let settingsResponse = await app.request("/api/settings");
    assert.equal(settingsResponse.status, 200);
    let settings = await json(settingsResponse);
    assert.equal(settings.configured, false);
    assert.equal(settings.providers.length, 11);

    const save = await app.request("/api/settings", {
      method: "POST",
      body: { provider: "agnes", apiKey: secret, model: "agnes-video-2.5" },
    });
    await expectStatus(save, 200);
    const saved = await app.request("/api/settings");
    settings = await json(saved);
    const agnes = settings.providers.find((provider) => provider.id === "agnes");
    assert.equal(agnes.configured, true);
    assert.ok(agnes.apiKeyMasked.endsWith("7890"));
    assert.equal(JSON.stringify(settings).includes(secret), false);

    const custom = await app.request("/api/settings/custom-models", {
      method: "POST",
      body: {
        provider: "agnes",
        id: "integration-custom-model",
        label: "Integration custom model",
        cloneFrom: "agnes-video-2.5",
        use: true,
      },
    });
    await expectStatus(custom, 200);

    // Direct worker access must be rejected; only the gateway holds the token.
    assert.equal((await fetch(app.workerBase + "/api/session")).status, 401);
    assert.equal(
      fsSync.existsSync(path.join(dir, "data", "config.json")),
      false,
      "worker mode must not write plaintext config.json",
    );
    await assertNoPlaintextOnDisk(path.join(dir, "data"), secret);

    await app.close();
    app = await startGateway(dir);
    const reloaded = await json(await app.request("/api/settings"));
    const agnesReloaded = reloaded.providers.find((provider) => provider.id === "agnes");
    assert.equal(agnesReloaded.configured, true);
    assert.ok(agnesReloaded.apiKeyMasked.endsWith("7890"));
    assert.ok(
      agnesReloaded.customModels.some((model) => model.id === "integration-custom-model"),
    );
    const models = await json(await app.request("/api/models"));
    assert.ok(models.models.includes("integration-custom-model"));
    assert.equal(agnesReloaded.model, "integration-custom-model");
  } finally {
    await app.close();
  }
});

test("legacy config.json is migrated to encrypted DB storage", async () => {
  const dir = await temp();
  const dataDir = path.join(dir, "data");
  const secret = "sk-legacy-integration-secret-987654321";
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(
    path.join(dataDir, "config.json"),
    JSON.stringify({
      provider: "agnes",
      apiKey: secret,
      model: "agnes-video-2.5",
    }),
    { mode: 0o600 },
  );
  const app = await startGateway(dir);
  try {
    const settings = await json(await app.request("/api/settings"));
    const agnes = settings.providers.find((provider) => provider.id === "agnes");
    assert.equal(agnes.configured, true);
    assert.ok(agnes.apiKeyMasked.endsWith("4321"));
    assert.equal(JSON.stringify(settings).includes(secret), false);
    assert.equal(fsSync.existsSync(path.join(dataDir, "config.json")), false);

    const backups = await fs.readdir(path.join(dataDir, "backups"));
    assert.equal(backups.length, 1);
    assert.ok(backups[0].startsWith("pre-go-admin-"));
    const encryptedBackup = await fs.readFile(
      path.join(dataDir, "backups", backups[0], "config.json.enc"),
    );
    assert.equal(encryptedBackup.includes(Buffer.from(secret)), false);
    await assertNoPlaintextOnDisk(dataDir, secret);
  } finally {
    await app.close();
  }
});

test("go-admin auth, RBAC, CSRF and audit logs protect business APIs", async () => {
  const dir = await temp();
  const accessToken = "go-admin-integration-access-token-0123456789";
  const adminPassword = "AdminPass123!";
  const app = await startGateway(dir, {
    CINE_ACCESS_TOKEN: accessToken,
    CINE_ADMIN_PASSWORD: adminPassword,
    CINE_ADMIN_USER: "admin",
  });
  try {
    assert.equal((await app.request("/api/state")).status, 401);
    let session = await json(await app.request("/api/session"));
    assert.equal(session.required, true);
    assert.equal(session.authenticated, false);

    const badLogin = await app.request("/api/session", {
      method: "POST",
      body: { token: "wrong-access-token" },
    });
    assert.equal(badLogin.status, 401);
    assert.ok((await json(badLogin)).error);

    const login = await app.request("/api/session", {
      method: "POST",
      body: { token: accessToken },
    });
    await expectStatus(login, 200);
    const loginBody = await json(login);
    assert.equal(loginBody.ok, true);
    assert.equal(typeof loginBody.token, "string");
    const adminCookie = sessionCookie(login);
    assert.match(adminCookie, /^cine_jwt=/);

    const cookieSession = await json(
      await app.request("/api/session", { headers: { Cookie: adminCookie } }),
    );
    assert.equal(cookieSession.authenticated, true);
    assert.equal(cookieSession.user.roleKey, "admin");
    assert.equal(
      (await app.request("/api/state", { headers: { Cookie: adminCookie } })).status,
      200,
    );
    assert.equal(
      (
        await app.request("/api/state", {
          headers: { Authorization: "Bearer " + loginBody.token },
        })
      ).status,
      200,
    );
    const csrf = await app.request("/api/state/projects", {
      method: "POST",
      headers: { Cookie: adminCookie, Origin: "http://evil.example" },
      body: { operations: [] },
    });
    assert.equal(csrf.status, 403);

    async function createUser(username, password, roleKey) {
      const response = await app.request("/api/v1/sys-user", {
        method: "POST",
        headers: { Cookie: adminCookie },
        body: { username, password, roleKey, nickName: username },
      });
      await expectStatus(response, 200);
      return json(response);
    }
    const editor = await createUser("editor1", "EditorPass123!", "editor");
    assert.equal(editor.code, 200);
    const viewer = await createUser("viewer1", "ViewerPass123!", "viewer");
    assert.equal(viewer.code, 200);
    const usersResponse = await app.request("/api/v1/sys-user?page=1&pageSize=50", {
      headers: { Cookie: adminCookie },
    });
    await expectStatus(usersResponse, 200);
    const users = await json(usersResponse);
    assert.ok(users.data.count >= 3);
    assert.ok(users.data.list.some((user) => user.username === "editor1" && user.roleKey === "editor"));
    assert.ok(users.data.list.some((user) => user.username === "viewer1" && user.roleKey === "viewer"));

    const adminLogin = await app.request("/api/v1/login", {
      method: "POST",
      body: { username: "admin", password: adminPassword },
    });
    await expectStatus(adminLogin, 200);
    const adminLoginBody = await json(adminLogin);
    assert.equal(adminLoginBody.code, 200);
    const adminPasswordCookie = sessionCookie(adminLogin);
    const info = await json(
      await app.request("/api/v1/getInfo", {
        headers: { Cookie: adminPasswordCookie },
      }),
    );
    assert.equal(info.code, 200);
    assert.equal(info.data.user.roleKey, "admin");
    assert.equal(info.data.user.admin, true);

    const editorLogin = await app.request("/api/session", {
      method: "POST",
      body: { username: "editor1", password: "EditorPass123!" },
    });
    await expectStatus(editorLogin, 200);
    const editorCookie = sessionCookie(editorLogin);
    assert.equal(
      (await app.request("/api/state", { headers: { Cookie: editorCookie } })).status,
      200,
    );
    const editorWrite = await app.request("/api/state/projects", {
      method: "POST",
      headers: { Cookie: editorCookie },
      body: {
        operations: [
          {
            id: "project-editor-1",
            version: 0,
            value: { id: "project-editor-1", name: "Editor project", shots: [] },
          },
        ],
      },
    });
    await expectStatus(editorWrite, 200);
    assert.equal(
      (
        await app.request("/api/settings", {
          method: "POST",
          headers: { Cookie: editorCookie },
          body: { provider: "agnes", apiKey: "should-not-be-written" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request("/api/v1/sys-user", {
          method: "POST",
          headers: { Cookie: editorCookie },
          body: { username: "nope", password: "NopePass123!", roleKey: "admin" },
        })
      ).status,
      403,
    );

    const viewerLogin = await app.request("/api/session", {
      method: "POST",
      body: { username: "viewer1", password: "ViewerPass123!" },
    });
    await expectStatus(viewerLogin, 200);
    const viewerCookie = sessionCookie(viewerLogin);
    assert.equal(
      (await app.request("/api/state", { headers: { Cookie: viewerCookie } })).status,
      200,
    );
    const viewerSettings = await app.request("/api/settings", {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(viewerSettings.status, 200);
    assert.equal(
      (
        await app.request("/api/state/projects", {
          method: "POST",
          headers: { Cookie: viewerCookie },
          body: { operations: [] },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await app.request("/api/backups", {
          method: "POST",
          headers: { Cookie: viewerCookie },
          body: {},
        })
      ).status,
      403,
    );

    const logsResponse = await app.request("/api/v1/sys-operation-log?limit=50", {
      headers: { Cookie: adminCookie },
    });
    assert.equal(logsResponse.status, 200);
    const logs = await json(logsResponse);
    assert.ok(
      logs.data.list.some(
        (entry) =>
          entry.method === "POST" &&
          entry.path === "/api/v1/sys-user" &&
          entry.statusCode === 200,
      ),
    );
    assert.equal(
      (
        await app.request("/api/v1/sys-user/" + info.data.user.userId, {
          method: "PUT",
          headers: { Cookie: adminCookie },
          body: { roleKey: "viewer" },
        })
      ).status,
      409,
      "last active admin must not be demoted",
    );
  } finally {
    await app.close();
  }
});

test("gateway proxies legacy local media URLs with auth, RBAC and range support", async () => {
  const dir = await temp();
  const accessToken = "go-admin-media-access-token-0123456789";
  const videoBytes = Buffer.from(
    "CINESTUDIO-LEGACY-VIDEO-" + "0123456789abcdef".repeat(64),
  );
  const imageBytes = Buffer.from("legacy-generated-image-bytes");
  const assetBytes = Buffer.from("legacy-reference-asset-bytes");
  await fs.mkdir(path.join(dir, "videos"), { recursive: true });
  await fs.mkdir(path.join(dir, "images"), { recursive: true });
  await fs.mkdir(path.join(dir, "data", "assets"), { recursive: true });
  await fs.writeFile(path.join(dir, "videos", "旧视频.mp4"), videoBytes);
  await fs.writeFile(path.join(dir, "images", "old-image.png"), imageBytes);
  await fs.writeFile(path.join(dir, "data", "assets", "ref.png"), assetBytes);

  const app = await startGateway(dir, {
    CINE_ACCESS_TOKEN: accessToken,
    CINE_ADMIN_PASSWORD: "AdminPass123!",
    CINE_ADMIN_USER: "admin",
  });
  try {
    const videoUrl = "/videos/" + encodeURIComponent("旧视频.mp4");
    const imageUrl = "/images/old-image.png";
    const assetUrl = "/assets/ref.png";

    // The filesystem is outside public/ and the worker is loopback-only, so
    // these URLs must be authenticated and proxied rather than statically 404.
    for (const url of [videoUrl, imageUrl, assetUrl]) {
      assert.equal((await app.request(url)).status, 401, url + " must require login");
    }

    const login = await app.request("/api/session", {
      method: "POST",
      body: { token: accessToken },
    });
    await expectStatus(login, 200);
    const adminCookie = sessionCookie(login);

    let response = await app.request(videoUrl, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /video\/mp4/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), videoBytes);

    response = await app.request(videoUrl, {
      headers: { Cookie: adminCookie, Range: "bytes=0-15" },
    });
    assert.equal(response.status, 206);
    assert.equal(
      response.headers.get("content-range"),
      `bytes 0-15/${videoBytes.length}`,
    );
    assert.deepEqual(
      Buffer.from(await response.arrayBuffer()),
      videoBytes.subarray(0, 16),
    );

    for (const [url, expected] of [
      [imageUrl, imageBytes],
      [assetUrl, assetBytes],
    ]) {
      response = await app.request(url, { headers: { Cookie: adminCookie } });
      assert.equal(response.status, 200, url);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected, url);
    }

    assert.equal(
      (
        await app.request("/videos/missing.mp4", {
          headers: { Cookie: adminCookie },
        })
      ).status,
      404,
    );

    // A viewer can still preview old media (GET/HEAD), but not write to it.
    const created = await app.request("/api/v1/sys-user", {
      method: "POST",
      headers: { Cookie: adminCookie },
      body: {
        username: "media-viewer",
        password: "ViewerPass123!",
        roleKey: "viewer",
      },
    });
    await expectStatus(created, 200);
    const viewerLogin = await app.request("/api/session", {
      method: "POST",
      body: { username: "media-viewer", password: "ViewerPass123!" },
    });
    await expectStatus(viewerLogin, 200);
    const viewerCookie = sessionCookie(viewerLogin);
    response = await app.request(videoUrl, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), videoBytes);
    assert.equal(
      (
        await app.request(videoUrl, {
          method: "POST",
          headers: { Cookie: viewerCookie },
          body: {},
        })
      ).status,
      403,
    );
  } finally {
    await app.close();
  }
});
