import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// Local workstation uses a single scheduler. Refuse two processes sharing a data directory.
export function acquireWorkspaceLock(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "studio.lock");
  const owner = {
    pid: process.pid,
    nonce: crypto.randomUUID(),
    startedAt: Date.now(),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(owner), {
        flag: "wx",
        mode: 0o600,
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const current = JSON.parse(fs.readFileSync(file, "utf8"));
          if (current.nonce === owner.nonce) fs.unlinkSync(file);
        } catch {}
      };
      process.once("exit", release);
      return release;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let previous;
      try {
        previous = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        throw new Error(
          "工作区锁文件无效；确认没有运行中的服务后，将 studio.lock 移至备份目录。",
        );
      }
      let alive = true;
      try {
        process.kill(previous.pid, 0);
      } catch (err) {
        if (err.code === "ESRCH") alive = false;
      }
      if (alive)
        throw new Error(
          "该数据目录已有 CineStudio 进程运行，不能启动第二个任务调度器。",
        );
      fs.unlinkSync(file);
    }
  }
  throw new Error("无法取得工作区锁");
}
