import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractUrl, estimateVideo } from "./providers.js";
import { publicAsset } from "./media.js";

const TERMINAL = new Set([
  "ready",
  "failed",
  "cancelled",
  "submission_unknown",
  "needs_review",
]);
const publicStatus = (j) =>
  j.status === "ready"
    ? "completed"
    : ["submission_unknown", "needs_review"].includes(j.status)
      ? "error"
      : ["failed", "cancelled"].includes(j.status)
        ? "failed"
        : "in_progress";
export function taskView(job) {
  return {
    id: job.id,
    video_id: job.id,
    videoId: job.id,
    jobId: job.id,
    providerId: job.providerId || null,
    status: job.status === "queued" ? "queued" : publicStatus(job),
    jobStatus: job.status,
    progress: job.progress || 0,
    metadata: { url: job.result?.sourceUrl || job.result?.localUrl || null },
    url: job.result?.sourceUrl || job.result?.localUrl || null,
    localUrl: job.result?.localUrl || null,
    localFile:
      job.result?.localUrl?.replace(/^\/(videos|images|assets)\//, "") || null,
    assetId: job.result?.id || null,
    error: [
      "failed",
      "cancelled",
      "submission_unknown",
      "needs_review",
    ].includes(job.status)
      ? job.error
      : null,
    warning: job.error || null,
    model: job.payload?.model,
    createdAt: job.createdAt,
    request: job.payload,
    prompt: job.payload?.prompt || job.payload?.text,
    seconds: job.payload?.seconds,
    size: job.payload?.size,
    ratio: job.payload?.aspect_ratio,
    context: job.context,
  };
}
export class JobManager {
  constructor({
    store,
    provider,
    media,
    getConfig,
    render,
    speech,
    interval = 1000,
  }) {
    Object.assign(this, {
      store,
      provider,
      media,
      getConfig,
      render,
      speech,
      interval,
    });
    this.active = new Set();
    this.timer = null;
    this.closed = false;
    for (const job of store.jobs()) {
      if (job.status === "submitting") {
        job.status = "submission_unknown";
        job.error =
          "服务在提交过程中重启，受理结果待确认；请核对供应商记录后关联任务。";
      }
      if (job.status === "preparing") job.status = "queued";
      if (job.status === "rendering") job.status = "queued";
      if (job.status === "archiving") job.status = "archive_retry";
      store.saveJob(job);
    }
  }
  create(
    kind,
    payload,
    {
      idempotencyKey = crypto.randomUUID(),
      context = {},
      budgetCents,
      transactional = true,
    } = {},
  ) {
    if (typeof idempotencyKey !== "string" || idempotencyKey.length > 160)
      throw Object.assign(new Error("幂等键无效"), { status: 400 });
    const fingerprint = crypto
      .createHash("sha256")
      .update(JSON.stringify({ kind, payload, context }))
      .digest("hex");
    const perform = () => {
      const existing = this.store.job(idempotencyKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint)
          throw Object.assign(new Error("同一请求标识不能用于不同内容"), {
            status: 409,
          });
        return existing;
      }
      const estimatedCents =
        kind === "video" ? estimateVideo(payload, this.getConfig()) : null;
      if (
        budgetCents !== undefined &&
        budgetCents !== null &&
        (estimatedCents === null || estimatedCents > budgetCents)
      )
        throw Object.assign(new Error("本次估价未知或超过预算上限"), {
          status: 409,
        });
      const dailyBudget = Number(this.getConfig().dailyBudgetCents) || 0;
      if (dailyBudget) {
        if (
          estimatedCents === null &&
          ["video", "image", "speech"].includes(kind)
        )
          throw Object.assign(
            new Error(
              "当前任务无可核对估价，无法应用预算控制；请先配置价格或调整预算策略",
            ),
            { status: 409 },
          );
        const day = new Date().toISOString().slice(0, 10);
        const used = this.store.estimatedSince(
          Date.parse(day + "T00:00:00.000Z"),
        );
        if (used + (estimatedCents || 0) > dailyBudget)
          throw Object.assign(new Error("今日预计用量将超过设置的预算"), {
            status: 409,
          });
      }
      return this.store.saveJob({
        id: "job_" + crypto.randomUUID(),
        kind,
        status: "queued",
        payload,
        context,
        fingerprint,
        idempotencyKey,
        estimatedCents,
        costStatus: "estimated",
        provider: payload.provider || "agnes",
        providerBaseUrl:
          this.getConfig().providers?.[payload.provider || "agnes"]?.baseUrl ||
          this.getConfig().baseUrl,
        createdAt: Date.now(),
        nextRunAt: 0,
        attempts: 0,
        progress: 0,
      });
    };
    return transactional ? this.store.transaction(perform) : perform();
  }
  batch(items, { idempotencyKey, budgetCents } = {}) {
    if (!Array.isArray(items) || !items.length || items.length > 1000)
      throw Object.assign(new Error("批次需要 1–1000 个镜头"), { status: 400 });
    if (
      typeof idempotencyKey !== "string" ||
      !idempotencyKey ||
      idempotencyKey.length > 100
    )
      throw Object.assign(new Error("批次请求标识无效"), { status: 400 });
    return this.store.transaction(() => {
      const capConfig = this.getConfig();
      const quote = items.reduce((sum, i) => {
        const estimate = estimateVideo(i.payload, capConfig);
        return sum === null || estimate === null ? null : sum + estimate;
      }, 0);
      if (budgetCents != null && (quote === null || quote > budgetCents))
        throw Object.assign(new Error("批次预计费用未知或超过预算"), {
          status: 409,
        });
      const jobs = items.map((item, index) =>
        this.create("video", item.payload, {
          context: { ...item.context, batchId: idempotencyKey },
          idempotencyKey: idempotencyKey + ":" + index,
          transactional: false,
        }),
      );
      return {
        jobs: jobs.map(taskView),
        batchId: idempotencyKey,
        estimatedCents: quote,
      };
    });
  }
  start() {
    this.timer = setInterval(() => this.tick(), this.interval);
    this.timer.unref();
    this.tick();
  }
  stop() {
    this.closed = true;
    clearInterval(this.timer);
  }
  tick() {
    if (this.closed) return;
    const all = this.store.jobs();
    const cap = Math.max(
      1,
      Math.min(8, Number(this.getConfig().concurrency) || 2),
    );
    let inflight = all.filter(
      (j) =>
        [
          "preparing",
          "submitting",
          "running",
          "provider_succeeded",
          "archiving",
          "archive_retry",
        ].includes(j.status) && ["video", "image", "speech"].includes(j.kind),
    ).length;
    let rendering = all.some((j) => j.status === "rendering");
    for (const job of all.sort((a, b) => a.createdAt - b.createdAt)) {
      if (
        this.active.has(job.id) ||
        TERMINAL.has(job.status) ||
        job.paused ||
        job.nextRunAt > Date.now()
      )
        continue;
      if (job.status === "queued" && job.kind !== "render" && inflight >= cap)
        continue;
      if (job.kind === "render" && rendering) continue;
      if (job.status === "queued" && job.kind !== "render") inflight++;
      if (job.kind === "render") rendering = true;
      if (this.active.size >= 12) break;
      this.active.add(job.id);
      this.run(job)
        .catch((err) => {
          job.status = ["submitting", "submission_unknown"].includes(job.status)
            ? "submission_unknown"
            : "failed";
          job.error = err.message;
          this.store.saveJob(job);
        })
        .finally(() => this.active.delete(job.id));
    }
  }
  async run(job) {
    if (job.kind === "render") {
      job.status = "rendering";
      this.store.saveJob(job);
      const result = await this.render(job.payload, (progress) => {
        job.progress = progress;
        this.store.saveJob(job);
      });
      job.result = publicAsset(result);
      job.status = "ready";
      job.progress = 100;
      job.error = null;
      this.store.saveJob(job);
      return;
    }
    if (job.status === "queued") {
      job.status = "preparing";
      this.store.saveJob(job);
      // prepare 不会触发付费生成；失败可安全重新处理。
      let prepared;
      try {
        prepared =
          job.kind === "speech"
            ? job.payload
            : await this.provider.prepare(job.payload);
      } catch (e) {
        job.status = "failed";
        job.preparationFailed = true;
        job.error = e.message;
        this.store.saveJob(job);
        return;
      }
      job.preparedPayload = prepared;
      job.status = "submitting";
      job.attempts++;
      this.store.saveJob(job);
      try {
        if (job.kind === "speech") {
          const asset = await this.speech(prepared);
          job.result = publicAsset(asset);
          job.status = "ready";
          job.progress = 100;
          job.error = null;
          this.store.saveJob(job);
          return;
        }
        const data =
          job.kind === "image"
            ? await this.provider.createImage(prepared, job.providerBaseUrl, job.provider)
            : await this.provider.createVideo(prepared, job.providerBaseUrl, job.provider);
        if (job.kind === "video") {
          const id = data.video_id || data.id || data.task_id;
          if (!id) throw new Error("供应商未返回任务 ID，请核对受理结果");
          job.providerId = String(id);
          job.status = "running";
          job.nextRunAt = Date.now() + 1500;
        } else {
          const first = data.data?.[0];
          if (first?.b64_json) {
            if (first.b64_json.length > 45 * 1024 * 1024)
              throw new Error("图片响应过大");
            const file = path.join(
              this.media.tempDir,
              crypto.randomUUID() + ".png",
            );
            await fs.writeFile(file, Buffer.from(first.b64_json, "base64"));
            job.outputFile = file;
          } else if (first?.url) job.outputUrl = first.url;
          else throw new Error("供应商响应缺少图片输出，请核对受理结果");
          job.status = "provider_succeeded";
        }
        job.error = null;
        this.store.saveJob(job);
      } catch (e) {
        job.status = e.definitelyRejected ? "failed" : "submission_unknown";
        job.error =
          e.message +
          (job.status === "submission_unknown"
            ? "；未自动重提付费请求，请对账。"
            : "");
        this.store.saveJob(job);
        return;
      }
    }
    if (job.status === "running") {
      try {
        const data = await this.provider.query(
          job.providerId,
          job.payload.model,
          job.providerBaseUrl,
          job.provider,
          job.payload.mode,
        );
        const status = String(data.status || "").toLowerCase();
        const output = extractUrl(data);
        job.progress = Math.max(
          0,
          Math.min(99, Number(data.progress) || job.progress || 0),
        );
        job.queryErrors = 0;
        job.error = null;
        if (
          ["completed", "succeeded", "success", "done"].includes(status) &&
          output
        ) {
          job.outputUrl = output;
          job.status = "provider_succeeded";
        } else if (
          ["failed", "cancelled", "canceled", "error"].includes(status)
        ) {
          job.status = "failed";
          job.error =
            data.error?.message || String(data.error || "供应商任务失败");
        } else {
          job.nextRunAt = Date.now() + 4000;
          if (["completed", "succeeded"].includes(status))
            job.error = "供应商已完成，正在等待输出地址";
        }
      } catch (e) {
        job.queryErrors = (job.queryErrors || 0) + 1;
        job.nextRunAt =
          Date.now() +
          Math.max(
            (e.retryAfter || 0) * 1000,
            Math.min(60000, 2000 * 2 ** Math.min(job.queryErrors, 5)),
          );
        job.error = "进度查询暂不可用，后台将重试：" + e.message;
      }
      this.store.saveJob(job);
    }
    if (["provider_succeeded", "archive_retry"].includes(job.status)) {
      job.status = "archiving";
      this.store.saveJob(job);
      try {
        const options = {
          kind: job.kind,
          id: job.id,
          name:
            job.context.scene || job.payload.prompt?.slice(0, 80) || "生成素材",
          metadata: { jobId: job.id, ...job.context },
        };
        const asset = job.outputFile
          ? await this.media.ingest(job.outputFile, options)
          : await this.media.download(job.outputUrl, {
              ...options,
              // OpenAI / Veo 的成片地址需要带鉴权头下载
              headers: this.provider.outputHeaders?.(job) || {},
            });
        if (job.outputFile) {
          await fs.rm(job.outputFile, { force: true });
          delete job.outputFile;
        }
        job.result = publicAsset(asset);
        job.status = "ready";
        job.progress = 100;
        job.error = null;
      } catch (e) {
        job.status = "archive_retry";
        job.archiveErrors = (job.archiveErrors || 0) + 1;
        job.error = "生成已完成，素材入库待重试：" + e.message;
        job.nextRunAt =
          Date.now() +
          Math.min(900000, 5000 * 2 ** Math.min(job.archiveErrors, 8));
      }
      this.store.saveJob(job);
    }
  }
  control(id, action, data = {}) {
    const job = this.store.job(id);
    if (!job) throw Object.assign(new Error("任务不存在"), { status: 404 });
    if (this.active.has(id))
      throw Object.assign(new Error("任务正在执行，请稍后操作"), {
        status: 409,
      });
    if (action === "pause" || action === "resume") {
      if (job.status !== "queued")
        throw Object.assign(new Error("仅能暂停或恢复尚未提交的任务"), {
          status: 409,
        });
      job.paused = action === "pause";
    } else if (action === "cancel") {
      if (job.status !== "queued")
        throw Object.assign(
          new Error("仅能取消尚未提交的任务；上游任务未取消，也不会自动退款"),
          { status: 409 },
        );
      job.status = "cancelled";
      job.error = "已取消未提交任务";
    } else if (action === "reconcile") {
      if (job.kind === "video" && data.providerId) {
        if (!/^[\w.-]{1,250}$/.test(data.providerId))
          throw Object.assign(new Error("供应商任务 ID 格式无效"), {
            status: 400,
          });
        job.providerId = data.providerId;
        job.status = "running";
      } else if (job.outputUrl || job.outputFile) job.status = "archive_retry";
      else if (job.providerId) job.status = "running";
      else if (job.preparationFailed || job.kind === "render") {
        job.status = "queued";
        job.preparationFailed = false;
      } else
        throw Object.assign(
          new Error(
            "缺少可查询的上游任务 ID，不能安全重提。请先在供应商侧核对。",
          ),
          { status: 409 },
        );
      job.nextRunAt = 0;
      job.error = null;
    } else throw Object.assign(new Error("不支持的操作"), { status: 400 });
    return this.store.saveJob(job);
  }
  adoptLegacy() {
    const state = this.store.state();
    const add = (task, context) => {
      if (
        !task?.videoId ||
        this.store.job(task.videoId) ||
        this.store.jobs().some((j) => j.providerId === task.videoId)
      )
        return;
      if (!["queued", "in_progress", "error"].includes(task.status)) return;
      this.store.saveJob({
        id: task.videoId,
        idempotencyKey: "legacy:" + task.videoId,
        kind: "video",
        status: "running",
        providerId: task.videoId,
        payload: {
          ...(task.request || {}),
          prompt: task.prompt || "",
          model: task.model || "agnes-video-2.5",
        },
        context,
        provider: "agnes",
        providerBaseUrl: this.getConfig().baseUrl,
        createdAt: task.createdAt || Date.now(),
        nextRunAt: 0,
        progress: task.progress || 0,
        estimatedCents: null,
        costStatus: "unknown",
      });
    };
    state.tasks.forEach((t) => add(t, { source: "single" }));
    state.projects.forEach((p) =>
      p.shots?.forEach((s, i) =>
        add(s.task, {
          projectId: p.id,
          projectName: p.name,
          shotId: s.id,
          shotNo: i + 1,
          scene: s.scene,
        }),
      ),
    );
  }
}
