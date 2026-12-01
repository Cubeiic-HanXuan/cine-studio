import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
export const exec = promisify(execFile);
export async function temp() {
  return fs.mkdtemp(path.join(os.tmpdir(), "cine-test-"));
}
export async function fixture(dir) {
  const video = path.join(dir, "fixture.mp4"),
    image = path.join(dir, "fixture.png"),
    audio = path.join(dir, "fixture.wav");
  await exec("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "color=c=navy:s=320x240:r=25",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000",
    "-t",
    "1.2",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    video,
  ]);
  await exec("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    video,
    "-frames:v",
    "1",
    image,
  ]);
  await exec("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    video,
    "-vn",
    audio,
  ]);
  return { video, image, audio };
}
export async function port() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
export async function startServer(dir, env = {}) {
  const p = await port();
  let log = "";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      PORT: String(p),
      HOST: "127.0.0.1",
      CINE_DATA_DIR: path.join(dir, "data"),
      VIDEO_DIR: path.join(dir, "videos"),
      IMAGE_DIR: path.join(dir, "images"),
      NODE_ENV: "test",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (b) => (log += b));
  child.stderr.on("data", (b) => (log += b));
  const base = "http://127.0.0.1:" + p;
  let ready = false;
  for (let n = 0; n < 100; n++) {
    try {
      const r = await fetch(base + "/api/session");
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!ready) {
    child.kill("SIGKILL");
    throw new Error("Server failed: " + log);
  }
  return {
    base,
    child,
    log: () => log,
    async close() {
      if (child.exitCode !== null) return;
      const done = once(child, "exit");
      child.kill("SIGTERM");
      await done;
    },
    async request(url, body, headers = {}, method = "POST") {
      return fetch(
        base + url,
        body === undefined
          ? { headers }
          : {
              method,
              headers: { "Content-Type": "application/json", ...headers },
              body: JSON.stringify(body),
            },
      );
    },
  };
}
export async function eventually(fn, timeout = 15000) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out" + (last ? ": " + last.message : ""));
}
