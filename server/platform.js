import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import multer from "multer";
import { Store, COLLECTIONS, entityKey } from "./database.js";
import { acquireWorkspaceLock } from "./lock.js";
import { MediaStore, publicAsset, probe } from "./media.js";
import {
  ProviderRegistry,
  PROVIDERS,
  validateVideo,
  validateImage,
  providerSettings,
  activeProviderId,
  capabilitiesFor,
  imageModelsFor,
} from "./providers.js";
import { JobManager, taskView } from "./jobs.js";
import { accessGuard, safeFetch, resolvePublic } from "./network.js";
import {
  createRenderer,
  createSpeech,
  validateTimeline,
  toSrt,
} from "./render.js";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
const exec = promisify(execFile);
const asyncRoute = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res, next))
    .catch(next);
const error = (message, status = 400) =>
  Object.assign(new Error(message), { status });

export function installPlatform(
  app,
  {
    dataDir,
    root,
    port,
    getConfig,
    getStoredConfig,
    writeConfig,
    getVideoDir,
    getImageDir,
    publish,
  },
) {
  const host = process.env.HOST || "127.0.0.1";
  const allowPrivate =
    process.env.NODE_ENV === "test" &&
    process.env.CINE_TEST_ALLOW_PRIVATE === "1";
  const token = process.env.CINE_ACCESS_TOKEN || "";
  acquireWorkspaceLock(dataDir);
  const store = new Store(dataDir);
  const media = new MediaStore({
    store,
    dataDir,
    videoDir: getVideoDir,
    imageDir: getImageDir,
    allowPrivate,
    publish,
  });
  const provider = new ProviderRegistry({ getConfig, media, allowPrivate });
  // 请求未显式带 provider 时，按服务端当前选中的厂商处理
  const resolveProvider = (body) => {
    const id = body?.provider || activeProviderId(getConfig());
    if (!PROVIDERS[id]) throw error("未知的厂商配置");
    return id;
  };
  const requireProviderKey = (providerId) => {
    const meta = PROVIDERS[providerId];
    if (!meta) throw error("未知的厂商配置");
    const settings = providerSettings(getConfig(), providerId);
    if (!settings.apiKey) throw error(`请先配置 ${meta.label} 的 API Key`, 401);
    if (meta.auth === "kling-jwt" && !settings.secretKey)
      throw error("请先配置可灵的 Secret Key", 401);
    return settings;
  };
  const jobs = new JobManager({
    store,
    provider,
    media,
    getConfig,
    render: createRenderer(media),
    speech: createSpeech(media, getConfig),
    interval: process.env.NODE_ENV === "test" ? 100 : 1000,
  });
  const sessions = new Map(),
    attempts = new Map();
  app.use((req, _res, next) => {
    const cookie = /(?:^|;\s*)cine_session=([a-f0-9]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    )?.[1];
    req.sessionAuthenticated = cookie && sessions.get(cookie) > Date.now();
    next();
  });
  app.use(accessGuard({ host, port, token }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    );
    next();
  });
  app.get("/api/session", (req, res) =>
    res.json({
      required: !!token,
      authenticated: !token || !!req.sessionAuthenticated,
    }),
  );
  app.post("/api/session", (req, res) => {
    const address = req.socket.remoteAddress,
      now = Date.now();
    const entry = attempts.get(address) || { count: 0, until: now + 60000 };
    if (entry.until < now) {
      entry.count = 0;
      entry.until = now + 60000;
    }
    entry.count++;
    attempts.set(address, entry);
    if (entry.count > 10)
      return res.status(429).json({ error: "登录尝试过多，请一分钟后重试" });
    const supplied = crypto
      .createHash("sha256")
      .update(String(req.body?.token || ""))
      .digest();
    const expected = crypto.createHash("sha256").update(token).digest();
    if (token && !crypto.timingSafeEqual(supplied, expected))
      return res.status(401).json({ error: "访问口令不正确" });
    const id = crypto.randomBytes(32).toString("hex");
    sessions.set(id, now + 12 * 3600000);
    for (const [key, expiry] of sessions)
      if (expiry < now) sessions.delete(key);
    res.setHeader(
      "Set-Cookie",
      `cine_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.secure ? "; Secure" : ""}`,
    );
    res.json({ ok: true });
  });
  app.get("/api/state", (_req, res) => res.json(store.state()));
  app.post("/api/state", (_req, res) =>
    res
      .status(409)
      .json({
        error: "旧版整表写入已停用，请刷新页面使用增量同步。原数据不会被覆盖。",
        code: "CLIENT_UPGRADE_REQUIRED",
      }),
  );
  app.get("/api/state/:collection", (req, res) => {
    if (!COLLECTIONS.includes(req.params.collection))
      return res.status(404).json({ error: "未知集合" });
    const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 100)),
      offset = Math.max(0, Number(req.query.offset) || 0);
    res.json({
      items: store.list(req.params.collection, { limit, offset }),
      nextOffset: offset + limit,
    });
  });
  app.post(
    "/api/state/:collection",
    asyncRoute(async (req, res) => {
      const collection = req.params.collection;
      if (!COLLECTIONS.includes(collection)) throw error("未知集合");
      const operations = req.body?.operations;
      if (
        !Array.isArray(operations) ||
        !operations.length ||
        operations.length > 50
      )
        throw error("一次提交需要 1–50 个变更");
      const results = store.transaction(() =>
        operations.map((op) => {
          if (
            typeof op.id !== "string" ||
            !op.id ||
            !Number.isInteger(op.version) ||
            op.version < 0
          )
            throw error("变更缺少 ID 或版本");
          if (op.delete)
            return {
              id: op.id,
              ...store.remove(collection, op.id, op.version),
            };
          if (entityKey(collection, op.value) !== op.id)
            throw error("记录 ID 不匹配");
          if (
            collection === "projects" &&
            (!Array.isArray(op.value.shots) || op.value.shots.length > 10000)
          )
            throw error("项目镜头结构无效");
          store.meta("legacyImported", true);
          return {
            id: op.id,
            ...store.put(collection, op.id, op.value, op.version),
          };
        }),
      );
      res.json({ ok: true, results });
    }),
  );
  app.get("/api/history/:collection/:id", (req, res) => {
    if (!COLLECTIONS.includes(req.params.collection))
      return res.status(400).json({ error: "未知集合" });
    res.json({
      revisions: store.history(req.params.collection, req.params.id),
    });
  });
  app.get("/api/trash", (_req, res) =>
    res.json({
      items: ["projects", "library", "images"].flatMap((collection) =>
        store
          .list(collection, { deleted: true })
          .map((r) => ({ ...r, collection })),
      ),
    }),
  );
  app.post("/api/trash/restore", (req, res, next) => {
    try {
      const { collection, id, version } = req.body || {};
      if (!["projects", "library", "images"].includes(collection))
        throw error("不能恢复此类数据");
      const row = store.get(collection, id, true);
      if (!row?.deleted) throw error("回收站记录不存在", 404);
      const result = store.put(collection, id, row.value, version, false);
      res.json({ ok: true, ...result });
    } catch (e) {
      next(e);
    }
  });
  app.post("/api/backups", (_req, res, next) => {
    try {
      const file = store.backup();
      res.json({
        ok: true,
        file: path.basename(file),
        note: "数据库备份已写入 data/backups；媒体需另行备份。",
      });
    } catch (e) {
      next(e);
    }
  });
  app.get("/api/project-package/:id", (req, res, next) => {
    try {
      const row = store.get("projects", req.params.id);
      if (!row) throw error("项目不存在", 404);
      const data = {
        schemaVersion: 1,
        project: row.value,
        characters: store.list("characters").map((r) => r.value),
        jobs: store.jobs().filter((j) => j.context?.projectId === row.value.id),
        assets: store
          .list("assets")
          .map((r) => publicAsset(r.value))
          .filter((a) => a.metadata?.projectId === row.value.id),
        mediaIncluded: false,
      };
      res.attachment("cine-project.json").json(data);
    } catch (e) {
      next(e);
    }
  });
  function contextFor(body) {
    const c = body.context || {};
    if (!c.projectId) return { source: "single" };
    const p = store.get("projects", c.projectId)?.value;
    const shot = p?.shots?.find((s) => s.id === c.shotId);
    if (!p || !shot) throw error("请先保存项目与镜头，再生成");
    return {
      projectId: p.id,
      projectName: p.name,
      shotId: shot.id,
      shotNo: p.shots.indexOf(shot) + 1,
      scene: shot.scene || "",
      source: "storyboard",
    };
  }
  app.get("/api/capabilities", (_req, res) => {
    const id = activeProviderId(getConfig());
    res.json({
      provider: id,
      models: capabilitiesFor(id, getConfig()),
      providers: PROVIDERS,
      checkedAt: "2026-12-01",
    });
  });
  app.post(
    "/api/videos",
    asyncRoute(async (req, res) => {
      const providerId = resolveProvider(req.body);
      const settings = requireProviderKey(providerId);
      const payload = validateVideo(req.body, {
        model: settings.model,
        provider: providerId,
        capabilities: capabilitiesFor(providerId, getConfig()),
      });
      const job = jobs.create("video", payload, {
        idempotencyKey:
          req.headers["idempotency-key"] || req.body.idempotencyKey,
        context: contextFor(req.body),
        budgetCents: req.body.budgetCents,
      });
      res.status(202).json(taskView(job));
      jobs.tick();
    }),
  );
  app.get(
    "/api/status",
    asyncRoute(async (req, res) => {
      const job = store.job(String(req.query.video_id || ""));
      if (!job)
        throw error(
          "任务未登记，请从后台任务恢复记录或核对原供应商任务 ID",
          404,
        );
      res.json(taskView(job));
    }),
  );
  app.post(
    "/api/images",
    asyncRoute(async (req, res) => {
      const providerId = resolveProvider(req.body);
      const settings = requireProviderKey(providerId);
      const payload = validateImage(req.body, {
        model: settings.imageModel,
        provider: providerId,
        imageModels: imageModelsFor(providerId, getConfig()),
        protocol: settings.protocol,
      });
      const job = jobs.create("image", payload, {
        idempotencyKey:
          req.headers["idempotency-key"] || req.body.idempotencyKey,
        context: req.body.context?.projectId
          ? contextFor(req.body)
          : req.body.context?.characterId
            ? { characterId: String(req.body.context.characterId) }
            : { source: "images" },
      });
      res.status(202).json(taskView(job));
      jobs.tick();
    }),
  );
  app.post(
    "/api/batches",
    asyncRoute(async (req, res) => {
      if (!Array.isArray(req.body.items)) throw error("缺少镜头列表");
      const items = req.body.items.map((i) => {
        const providerId = resolveProvider(i.request);
        const settings = requireProviderKey(providerId);
        return {
          payload: validateVideo(i.request, {
            model: settings.model,
            provider: providerId,
            capabilities: capabilitiesFor(providerId, getConfig()),
          }),
          context: contextFor(i),
        };
      });
      const batch = jobs.batch(items, {
        idempotencyKey:
          req.headers["idempotency-key"] || req.body.idempotencyKey,
        budgetCents: req.body.budgetCents,
      });
      res.status(202).json(batch);
      jobs.tick();
    }),
  );
  app.get("/api/jobs", (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    const values = store
      .jobs()
      .filter(
        (j) =>
          (!req.query.projectId ||
            j.context?.projectId === req.query.projectId) &&
          (!req.query.kind || j.kind === req.query.kind) &&
          (!req.query.status || j.status === req.query.status),
      );
    const offset = Math.max(0, Number(req.query.offset) || 0);
    res.json({
      jobs: values.slice(offset, offset + limit),
      total: values.length,
    });
  });
  app.get("/api/jobs/:id", (req, res) => {
    const j = store.job(req.params.id);
    j ? res.json(j) : res.status(404).json({ error: "任务不存在" });
  });
  app.post("/api/jobs/:id/:action", (req, res, next) => {
    try {
      res.json(jobs.control(req.params.id, req.params.action, req.body));
      jobs.tick();
    } catch (e) {
      next(e);
    }
  });
  app.get("/api/takes/:shotId", (req, res) =>
    res.json({
      takes: store
        .jobs()
        .filter(
          (j) => j.context?.shotId === req.params.shotId && j.kind === "video",
        )
        .map((j) => ({ ...taskView(j), result: j.result, status: j.status })),
    }),
  );

  const upload = multer({
    dest: media.tempDir,
    limits: { fileSize: 256 * 1024 * 1024, files: 1, fields: 4 },
  });
  const uploaded = asyncRoute(async (req, res) => {
    if (!req.file) throw error("未收到文件");
    try {
      const asset = await media.ingest(req.file.path, {
        name: req.file.originalname,
      });
      let url = asset.localUrl,
        publishError = null,
        expiresAt = null;
      if (req.path === "/api/upload") {
        try {
          url = await media.reference(asset.localUrl);
          expiresAt = media.get(asset.id).expiresAt;
        } catch (e) {
          publishError = e.message;
        }
      }
      res.json({
        ...publicAsset(asset),
        assetId: asset.id,
        url,
        localUrl: asset.localUrl,
        expiresAt,
        publishError,
        name: req.file.originalname,
        type: req.file.mimetype,
        size: asset.bytes,
      });
    } finally {
      await fsp.rm(req.file.path, { force: true });
    }
  });
  app.post("/api/upload", upload.single("file"), uploaded);
  app.post("/api/assets/upload", upload.single("file"), uploaded);
  app.get("/api/assets", (req, res) => {
    let values = store
      .list("assets")
      .map((r) => publicAsset(r.value))
      .reverse();
    if (req.query.kind)
      values = values.filter((a) => a.kind === req.query.kind);
    if (req.query.q)
      values = values.filter((a) =>
        a.name.toLowerCase().includes(String(req.query.q).toLowerCase()),
      );
    const offset = Math.max(0, Number(req.query.offset) || 0),
      limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
    res.json({
      assets: values.slice(offset, offset + limit),
      total: values.length,
    });
  });
  app.post(
    "/api/assets/scan",
    asyncRoute(async (_req, res) => {
      const known = new Set(
        store
          .list("assets")
          .flatMap((r) =>
            [r.value.localUrl, r.value.metadata?.legacyUrl].filter(Boolean),
          ),
      );
      let added = 0;
      const errors = [];
      for (const [prefix, dir] of Object.entries(media.roots())) {
        if (!fs.existsSync(dir)) continue;
        const files = await fsp.readdir(dir, {
          withFileTypes: true,
          recursive: true,
        });
        for (const f of files) {
          if (
            !f.isFile() ||
            !/\.(mp4|webm|mov|m4v|mkv|png|jpe?g|webp|gif|mp3|wav|m4a|ogg|flac)$/i.test(
              f.name,
            )
          )
            continue;
          const file = path.join(f.parentPath || f.path || dir, f.name),
            rel = path.relative(dir, file),
            url = prefix + rel.split(path.sep).join("/");
          if (known.has(url)) continue;
          try {
            const asset = await media.ingest(media.localPath(url), {
              name: f.name,
              metadata: { legacyUrl: url },
            });
            known.add(asset.localUrl);
            known.add(url);
            added++;
          } catch (e) {
            errors.push({ file: f.name, error: e.message });
          }
        }
      }
      res.json({ added, errors });
    }),
  );
  app.post(
    "/api/assets/:id/publish",
    asyncRoute(async (req, res) => {
      const asset = media.get(req.params.id);
      res.json({
        url: await media.reference(asset.localUrl),
        asset: publicAsset(media.get(asset.id)),
      });
    }),
  );
  app.post(
    "/api/characters/ref",
    asyncRoute(async (req, res) => {
      const asset = media.find(req.body.url)
        ? media.get(media.find(req.body.url).id)
        : await media.download(req.body.url, {
            kind: "image",
            name: "角色参考图",
          });
      let url = asset.localUrl,
        hosted = false;
      try {
        url = await media.reference(asset.localUrl);
        hosted = true;
      } catch {}
      res.json({
        url,
        localUrl: asset.localUrl,
        assetId: asset.id,
        expiresAt: media.get(asset.id).expiresAt || null,
        hosted,
      });
    }),
  );
  app.post(
    "/api/images/archive",
    asyncRoute(async (req, res) => {
      const asset = media.find(req.body.url)
        ? media.get(media.find(req.body.url).id)
        : await media.download(req.body.url, {
            kind: "image",
            name: "生成图片",
          });
      res.json({
        ok: true,
        localUrl: asset.localUrl,
        file: path.basename(asset.filePath),
        assetId: asset.id,
      });
    }),
  );
  app.post(
    "/api/archive",
    asyncRoute(async (req, res) => {
      if (
        !Array.isArray(req.body.records) ||
        !req.body.records.length ||
        req.body.records.length > 200
      )
        throw error("请选择 1–200 条视频");
      const saved = [],
        errors = [];
      for (const r of req.body.records) {
        try {
          const known = media.find(r.assetId || r.localUrl || r.url);
          const asset = known
            ? media.get(known.id)
            : await media.download(r.url, {
                kind: "video",
                name: r.scene || r.prompt || "视频",
                metadata: {
                  projectName: r.group || "",
                  shotNo:
                    Number.isInteger(Number(r.shotNo)) && Number(r.shotNo) > 0
                      ? Number(r.shotNo)
                      : null,
                },
              });
          saved.push({
            videoId: r.videoId || r.id,
            url: r.url,
            localUrl: asset.localUrl,
            file: asset.localUrl.slice("/videos/".length),
            bytes: asset.bytes,
            assetId: asset.id,
          });
        } catch (e) {
          errors.push({ videoId: r.videoId || r.id, error: e.message });
        }
      }
      res.json({
        ok: errors.length === 0,
        saved,
        errors,
        skipped: errors.length,
        total: req.body.records.length,
        dir: getVideoDir(),
      });
    }),
  );
  app.get(
    "/api/download",
    asyncRoute(async (req, res) => {
      const url = String(req.query.url || "");
      const known = media.find(url);
      if (known) return res.download(media.get(known.id).filePath);
      const upstream = await safeFetch(url, { allowPrivate });
      if (!upstream.ok || !upstream.body) throw error("远程下载失败", 502);
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Content-Disposition", 'attachment; filename="cine-media"');
      await pipeline(Readable.fromWeb(upstream.body), res);
    }),
  );
  app.get("/api/library", (_req, res) => {
    const records = store
      .list("assets")
      .map((r) => r.value)
      .filter((a) => a.kind === "video")
      .map((a) => ({
        id: a.id,
        videoId: a.metadata?.jobId || "",
        assetId: a.id,
        group:
          a.metadata?.projectName ||
          (a.metadata?.source === "render" ? "成片导出" : "本地素材"),
        shotNo: a.metadata?.shotNo || null,
        scene: a.name,
        prompt: "",
        url: a.sourceUrl || a.localUrl,
        localUrl: a.localUrl,
        localFile: a.localUrl.slice(8),
        seconds: a.duration,
        createdAt: a.createdAt,
        bytes: a.bytes,
        fromDisk: true,
      }));
    res.json({ records });
  });
  app.get("/api/production/settings", (_req, res) => {
    const cfg = getConfig();
    res.json({
      concurrency: cfg.concurrency || 2,
      dailyBudgetCents: cfg.dailyBudgetCents || 0,
      speechConfigured: !!cfg.speechKey,
      speechRegion: cfg.speechRegion || "",
      speechVoice: cfg.speechVoice || "zh-CN-XiaoxiaoNeural",
      publicAssetBase: cfg.publicAssetBase || "",
      localOnly: host === "127.0.0.1",
      authenticatedMode: !!token,
    });
  });
  app.post(
    "/api/production/settings",
    asyncRoute(async (req, res) => {
      const cfg = getStoredConfig(),
        b = req.body || {};
      if (b.concurrency !== undefined) {
        if (
          !Number.isInteger(b.concurrency) ||
          b.concurrency < 1 ||
          b.concurrency > 8
        )
          throw error("并发数须为 1–8");
        cfg.concurrency = b.concurrency;
      }
      if (b.dailyBudgetCents !== undefined) {
        if (!Number.isInteger(b.dailyBudgetCents) || b.dailyBudgetCents < 0)
          throw error("预算须为非负整数分");
        cfg.dailyBudgetCents = b.dailyBudgetCents;
      }
      if (b.speechRegion !== undefined) {
        if (b.speechRegion && !/^[a-z0-9-]{1,50}$/.test(b.speechRegion))
          throw error("语音区域无效");
        cfg.speechRegion = b.speechRegion;
      }
      if (b.speechKey) cfg.speechKey = String(b.speechKey).trim();
      if (b.clearSpeechKey) delete cfg.speechKey;
      if (b.speechVoice !== undefined) {
        if (!/^[A-Za-z0-9-]{3,100}$/.test(b.speechVoice))
          throw error("音色名称无效");
        cfg.speechVoice = b.speechVoice;
      }
      if (b.publicAssetBase !== undefined) {
        if (b.publicAssetBase) await resolvePublic(b.publicAssetBase);
        cfg.publicAssetBase = String(b.publicAssetBase).replace(/\/+$/, "");
      }
      await writeConfig(cfg);
      res.json({ ok: true });
    }),
  );
  app.get(
    "/api/health",
    asyncRoute(async (_req, res) => {
      const checks = await Promise.all(
        ["ffmpeg", "ffprobe"].map(async (name) => {
          try {
            const { stdout } = await exec(
              process.env[name.toUpperCase() + "_PATH"] || name,
              ["-version"],
              { timeout: 5000, maxBuffer: 200000 },
            );
            return { name, available: true, version: stdout.split("\n")[0] };
          } catch {
            return { name, available: false };
          }
        }),
      );
      res.json({ ok: true, database: "sqlite", checks, node: process.version });
    }),
  );
  app.get("/api/timelines", (_req, res) =>
    res.json({ timelines: store.list("timelines") }),
  );
  app.put("/api/timelines/:id", (req, res, next) => {
    try {
      if (!Number.isInteger(req.body.version) || req.body.version < 0)
        throw error("缺少工程版本");
      const timeline = validateTimeline(
        { ...req.body.timeline, id: req.params.id },
        media,
      );
      res.json(
        store.put("timelines", req.params.id, timeline, req.body.version),
      );
    } catch (e) {
      next(e);
    }
  });
  app.post("/api/renders", (req, res, next) => {
    try {
      const timeline = validateTimeline(req.body.timeline, media);
      const job = jobs.create("render", timeline, {
        idempotencyKey: req.headers["idempotency-key"],
        context: { projectId: timeline.projectId },
      });
      res.status(202).json(job);
      jobs.tick();
    } catch (e) {
      next(e);
    }
  });
  app.post("/api/subtitles/export", (req, res, next) => {
    try {
      const timeline = validateTimeline(req.body.timeline, media);
      res
        .attachment("captions.srt")
        .type("text/plain")
        .send(toSrt(timeline.subtitles));
    } catch (e) {
      next(e);
    }
  });
  app.post("/api/speech", (req, res, next) => {
    try {
      const cfg = getConfig();
      if (!cfg.speechKey) throw error("请先配置 Azure Speech，或上传已有配音");
      const text = String(req.body.text || "").trim();
      if (!text || text.length > 3000) throw error("配音文本须为 1–3000 字符");
      const job = jobs.create(
        "speech",
        {
          text,
          voice: req.body.voice || cfg.speechVoice || "zh-CN-XiaoxiaoNeural",
          characterId: req.body.characterId || null,
        },
        { idempotencyKey: req.headers["idempotency-key"] },
      );
      res.status(202).json(job);
      jobs.tick();
    } catch (e) {
      next(e);
    }
  });
  app.post(
    "/api/imports/storyboard",
    upload.single("file"),
    asyncRoute(async (req, res) => {
      if (!req.file) throw error("未收到剧本文件");
      const output = await fsp.mkdtemp(path.join(media.tempDir, "import-"));
      try {
        if (!/\.docx$/i.test(req.file.originalname))
          throw error("在线解析支持当前分镜表格式的 DOCX，JSON 请用分镜导入");
        await exec(
          process.env.PYTHON_PATH || "python3",
          [
            path.join(root, "tools/gen-shots.py"),
            "--input",
            req.file.path,
            "--output",
            output,
          ],
          { timeout: 30000, maxBuffer: 1000000 },
        );
        const files = (await fsp.readdir(output)).filter((f) =>
          /^EP\d+\.json$/.test(f),
        );
        if (!files.length)
          throw error("未识别到镜头，请使用包含“第N集 · 标题”和镜头表的文档");
        const projects = await Promise.all(
          files
            .sort()
            .map(async (file) =>
              JSON.parse(await fsp.readFile(path.join(output, file), "utf8")),
            ),
        );
        res.json({ projects, reviewRequired: true });
      } finally {
        await fsp.rm(req.file.path, { force: true });
        await fsp.rm(output, { recursive: true, force: true });
      }
    }),
  );
  jobs.adoptLegacy();
  jobs.start();
  return { store, media, jobs, host, provider };
}
