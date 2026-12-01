"use strict";
window.CineJobs = {
  async submit(url, body) {
    const canonical = JSON.stringify(body);
    const hashBytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(url + canonical),
    );
    const key =
      "cine.submit." +
      Array.from(new Uint8Array(hashBytes), (v) =>
        v.toString(16).padStart(2, "0"),
      ).join("");
    const id = localStorage.getItem(key) || crypto.randomUUID();
    // 如果 POST 响应丢失，重复操作继续使用同一幂等键。
    localStorage.setItem(key, id);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": id },
      body: canonical,
    });
    const data = await response.json();
    if (!response.ok) {
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408
      )
        localStorage.removeItem(key);
      throw new Error(data.error || "提交失败");
    }
    localStorage.removeItem(key);
    return data;
  },
  async wait(id, onUpdate) {
    while (true) {
      try {
        const res = await fetch("/api/jobs/" + encodeURIComponent(id));
        const job = await res.json();
        if (!res.ok) throw new Error(job.error || "后台任务查询失败");
        if (onUpdate) onUpdate(job);
        if (job.status === "ready") return job;
        if (
          [
            "failed",
            "cancelled",
            "submission_unknown",
            "needs_review",
          ].includes(job.status)
        )
          throw Object.assign(new Error(job.error || "任务需要人工处理"), {
            terminal: true,
          });
      } catch (e) {
        if (e.terminal) throw e;
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
  },
  async image(request, context = {}) {
    const task = await this.submit("/api/images", { ...request, context });
    const job = await this.wait(task.jobId);
    return { data: [{ url: job.result.localUrl }], job };
  },
};
