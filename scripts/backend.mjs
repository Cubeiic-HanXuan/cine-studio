#!/usr/bin/env node
// Convenience launcher for the go-admin based backend.
//   node scripts/backend.mjs start   -> build and run (spawns the Node media worker)
//   node scripts/backend.mjs build   -> backend/bin/cine-backend
//   node scripts/backend.mjs test    -> go test + Go/worker integration tests
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backendDir = path.join(repoRoot, "backend");
const go = process.env.GO_BIN || "go";
const command = process.argv[2] || "start";

// A pinned GOROOT (common with Homebrew/IDE shell setups) disables Go's
// automatic toolchain switching and makes `go` refuse a newer go.mod. Remove it
// for our child processes and let Go download the toolchain declared in
// backend/go.mod. CINE_GO_TOOLCHAIN can override this if needed.
function goEnv() {
  const env = { ...process.env };
  delete env.GOROOT;
  env.GOTOOLCHAIN = process.env.CINE_GO_TOOLCHAIN || "auto";
  return env;
}

function runSync(args, options = {}) {
  const result = spawnSync(go, args, {
    cwd: backendDir,
    env: goEnv(),
    stdio: "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (command === "start") {
  const bin = path.join(backendDir, "bin", "cine-backend-dev");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  runSync(["build", "-o", bin, "."]);
  const child = spawn(bin, [], {
    cwd: backendDir,
    env: { ...process.env, CINE_ROOT: repoRoot },
    stdio: "inherit",
  });
  const forward = (signal) => {
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill(signal);
      } catch {}
    }
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  child.on("error", (error) => {
    console.error("无法启动 go-admin 后端:", error.message);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    process.exit(code ?? 1);
  });
} else if (command === "build") {
  runSync(["build", "-o", path.join(backendDir, "bin", "cine-backend"), "."]);
} else if (command === "test") {
  runSync(["test", "./..."]);
  let bin = process.env.CINE_GO_BIN;
  if (!bin) {
    bin = path.join(backendDir, "bin", "cine-backend-test");
    runSync(["build", "-o", bin, "."]);
  }
  const result = spawnSync(process.execPath, ["--test", "tests/backend.integration.mjs"], {
    cwd: repoRoot,
    env: { ...process.env, CINE_GO_BIN: bin },
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
} else {
  console.error("用法: node scripts/backend.mjs <start|build|test>");
  process.exit(2);
}
