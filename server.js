// CineStudio — Node 媒体引擎（默认由 go-admin Go 控制面以 worker 模式启动）
// 作用：
//   1. 供应商适配、上传下载、FFmpeg、任务调度与领域数据持久化
//   2. 保管运行时 API Key（绝不下发给浏览器），代发创建 / 查询请求
//   3. 把用户上传的图片 / 音频 / 视频转存到可公开访问的图床，拿到供应商所需的公开 URL
//
// worker 模式：CINE_WORKER_MODE=1，配置由 Go 控制面注入，不读写明文 config.json。
// 独立运行（旧入口）：pnpm start:legacy → http://localhost:8787

import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { installPlatform } from "./server/platform.js";
import { resolvePublic } from "./server/network.js";
import {
  PROVIDERS,
  providerSettings,
  activeProviderId,
  capabilitiesFor,
  imageModelsFor,
  customModelsFor,
  normalizeCustomModel,
  supportedModesFor,
} from "./server/providers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.CINE_DATA_DIR || path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
// 角色词条的一次性导入源
const BIBLE_FILE = path.join(__dirname, "tools", "shot-bible.json");
// 参考图本地落盘目录（图床 URL 会过期，二进制存这里才能永久保留）
const ASSETS_DIR = path.join(DATA_DIR, "assets");
// go-admin 控制面模式：Node 只作为回环媒体引擎运行，配置由 Go 加密落库并通过
// 内部接口注入；不再读写明文 config.json。
const WORKER_MODE = process.env.CINE_WORKER_MODE === "1";
const WORKER_TOKEN = process.env.CINE_WORKER_TOKEN || "";
const CONTROL_URL = (process.env.CINE_CONTROL_URL || "").replace(/\/+$/, "");
let runtimeConfig = {};

// 图片生成默认模型（文档：https://www.agnes-ai.cn/zh-Hans/docs/agnes-image-20-flash）

// ---------------------------------------------------------------------------
// 配置读写（API Key 只保存在服务器本地，不进入前端代码）
// ---------------------------------------------------------------------------
function readConfig() {
  if (WORKER_MODE) return structuredClone(runtimeConfig);
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    if (fs.existsSync(CONFIG_FILE))
      throw new Error("配置文件损坏，请恢复备份，原文件未改动");
    return {};
  }
}

async function writeConfig(cfg) {
  if (WORKER_MODE) {
    if (!CONTROL_URL || !WORKER_TOKEN)
      throw new Error("worker 未配置控制面地址或访问 token");
    const res = await fetch(CONTROL_URL + "/internal/worker/config", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Cine-Worker-Token": WORKER_TOKEN,
      },
      body: JSON.stringify(cfg),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(data.error || `配置持久化失败 HTTP ${res.status}`);
    runtimeConfig = structuredClone(cfg);
    return;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, CONFIG_FILE);
}

async function loadWorkerConfig() {
  if (!WORKER_TOKEN || !CONTROL_URL)
    throw new Error("worker 模式需要 CINE_WORKER_TOKEN 与 CINE_CONTROL_URL");
  let lastErr = null;
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const res = await fetch(CONTROL_URL + "/internal/worker/config", {
        headers: { "X-Cine-Worker-Token": WORKER_TOKEN },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        lastErr = new Error(`控制面配置读取失败 HTTP ${res.status}`);
      } else {
        const cfg = await res.json();
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg))
          throw new Error("控制面返回的配置格式无效");
        runtimeConfig = cfg;
        return;
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    "无法从 go-admin 控制面加载配置：" + (lastErr?.message || "未知错误"),
  );
}

// ---------------------------------------------------------------------------
// 角色库（characters.json）
//   分镜里靠角色名自动识别 → 取该角色的定妆照作参考图 → prompt 注入 <Picture N>。
//   跨剧本共用一份：同一部 80 集短剧里，陈默从头到尾都得是同一张脸。
// ---------------------------------------------------------------------------
const DEFAULT_MAX_REFS = 4; // 每个镜头最多带几张角色参考图（Agnes 前 5 张免费，flash 硬上限 5）

function readCharacters() {
  return {
    characters: platform.store
      .list("characters")
      .map((r) => ({ ...r.value, _version: r.version })),
    maxRefsPerShot: clampMaxRefs(platform.store.meta("maxRefsPerShot")),
  };
}
function writeCharacters(data) {
  platform.store.transaction(() => {
    const ids = new Set(data.characters.map((c) => c.id));
    for (const old of platform.store.list("characters"))
      if (!ids.has(old.id))
        platform.store.remove("characters", old.id, old.version);
    for (const c of data.characters) {
      const { _version, ...value } = c;
      const old = platform.store.get("characters", c.id);
      if (old && JSON.stringify(old.value) === JSON.stringify(value)) continue;
      platform.store.put(
        "characters",
        c.id,
        value,
        _version ?? (old?.version || 0),
      );
    }
    platform.store.meta("maxRefsPerShot", data.maxRefsPerShot);
  });
}

function clampMaxRefs(n) {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(5, Math.max(1, v)) : DEFAULT_MAX_REFS;
}

// 参考图清洗：主图有且只有一张，没标就把第一张当主图
function normalizeRefs(input) {
  const refs = (Array.isArray(input) ? input : [])
    .filter(
      (r) => r && typeof r.url === "string" && /^(https?:\/\/|\/)/.test(r.url),
    )
    .map((r) => ({
      id: String(r.id || crypto.randomUUID().slice(0, 8)),
      url: r.url,
      localUrl:
        typeof r.localUrl === "string" && r.localUrl ? r.localUrl : null,
      assetId: typeof r.assetId === "string" ? r.assetId : null,
      expiresAt: Number(r.expiresAt) || null,
      name: typeof r.name === "string" ? r.name : "",
      primary: !!r.primary,
    }));
  let seen = false;
  for (const r of refs) {
    if (!r.primary) continue;
    if (seen) r.primary = false;
    else seen = true;
  }
  if (refs.length && !seen) refs[0].primary = true;
  return refs;
}

function normalizeCharacter(input, existing) {
  const now = Date.now();
  return {
    id: String(
      input.id || existing?.id || "c_" + crypto.randomUUID().slice(0, 8),
    ),
    _version: input._version ?? existing?._version ?? 0,
    variants: Array.isArray(input.variants)
      ? input.variants.slice(0, 30)
      : existing?.variants || [],
    voice:
      typeof input.voice === "string" ? input.voice : existing?.voice || "",
    name: String(input.name ?? existing?.name ?? "").trim(),
    aliases: Array.isArray(input.aliases)
      ? [...new Set(input.aliases.map((a) => String(a).trim()).filter(Boolean))]
      : existing?.aliases || [],
    desc: typeof input.desc === "string" ? input.desc : existing?.desc || "",
    refs:
      input.refs === undefined
        ? existing?.refs || []
        : normalizeRefs(input.refs),
    order: Number.isFinite(input.order) ? input.order : (existing?.order ?? 0),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
}

// 当前厂商的最终配置（环境变量 > 厂商配置 > 旧版顶层字段 > 默认值）
function activeSettings() {
  const cfg = readConfig();
  const id = activeProviderId(cfg);
  return { cfg, id, settings: providerSettings(cfg, id) };
}
function getApiKey() {
  return activeSettings().settings.apiKey;
}
function getBaseUrl() {
  return activeSettings().settings.baseUrl;
}
function getModel() {
  return activeSettings().settings.model;
}
// 所有厂商的最终配置，供平台层按任务所属厂商派发
function allProviderSettings(cfg = readConfig()) {
  const out = {};
  for (const id of Object.keys(PROVIDERS)) out[id] = providerSettings(cfg, id);
  return out;
}

function maskKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return key.slice(0, 4) + "••••••" + key.slice(-4);
}

// 视频本地存储目录：默认项目内 videos/，可在「设置」里改，或用环境变量 VIDEO_DIR
function getVideoDir() {
  if (process.env.VIDEO_DIR) return path.resolve(process.env.VIDEO_DIR);
  const root = path.resolve(
    process.env.CINE_MEDIA_ROOT || path.join(__dirname, "videos"),
  );
  const selected = path.resolve(readConfig().videoDir || root);
  if (selected !== root && !selected.startsWith(root + path.sep))
    throw new Error(
      "视频目录超出批准的数据根目录，请设置 CINE_MEDIA_ROOT 或 VIDEO_DIR 后启动",
    );
  return selected;
}

// 图片本地存储目录：默认项目内 images/，可用环境变量 IMAGE_DIR 覆盖
function getImageDir() {
  return (
    process.env.IMAGE_DIR ||
    readConfig().imageDir ||
    path.join(__dirname, "images")
  );
}

// ---------------------------------------------------------------------------
// Express 应用
// ---------------------------------------------------------------------------
if (WORKER_MODE) await loadWorkerConfig();
const app = express();
if (WORKER_MODE) {
  app.use((req, res, next) => {
    const supplied = crypto
      .createHash("sha256")
      .update(String(req.headers["x-cine-worker-token"] || ""))
      .digest();
    const expected = crypto
      .createHash("sha256")
      .update(WORKER_TOKEN)
      .digest();
    if (!WORKER_TOKEN || !crypto.timingSafeEqual(supplied, expected))
      return res.status(401).json({ error: "worker access denied" });
    next();
  });
}
if (process.env.CINE_TRUST_PROXY === "loopback")
  app.set("trust proxy", "loopback");
app.use(express.json({ limit: "4mb" }));
const platform = installPlatform(app, {
  dataDir: DATA_DIR,
  root: __dirname,
  port: PORT,
  getConfig: () => {
    const cfg = readConfig();
    const id = activeProviderId(cfg);
    const providers = allProviderSettings(cfg);
    const active = providers[id];
    return {
      ...cfg,
      provider: id,
      providers,
      apiKey: active.apiKey,
      baseUrl: active.baseUrl,
      model: active.model,
      imageModel: active.imageModel,
      speechKey: process.env.AZURE_SPEECH_KEY || cfg.speechKey,
      speechRegion: process.env.AZURE_SPEECH_REGION || cfg.speechRegion,
    };
  },
  getStoredConfig: readConfig,
  writeConfig,
  getVideoDir,
  getImageDir,
  publish: async (asset) => {
    const base = readConfig().publicAssetBase;
    if (base)
      return {
        url: base + asset.localUrl,
        expiresAt: Date.now() + 86400 * 1000,
      };
    const buffer = fs.readFileSync(asset.filePath);
    const url = await pushToImageHosts({
      buffer,
      originalname: path.basename(asset.filePath),
      mimetype:
        asset.kind === "image"
          ? "image/" + (asset.codec === "mjpeg" ? "jpeg" : asset.codec)
          : "application/octet-stream",
    });
    // 公共临时托管只用于兼容；提交前重新发布可续期。
    return {
      url,
      expiresAt: Date.now() + (url.includes("litter") ? 70 : 2) * 3600000,
    };
  },
});
app.use(express.static(path.join(__dirname, "public")));

// 本地视频库：把存储目录以 /videos 暴露给浏览器播放/预览
app.use("/videos", (req, res, next) => {
  try {
    const url = "/videos" + req.path;
    if (fs.existsSync(platform.media.localPath(url)))
      return express.static(getVideoDir())(req, res, next);
    next();
  } catch {
    res.status(404).end();
  }
});

// 生成的图片落盘目录，以 /images 暴露给浏览器预览/下载
app.use("/images", (req, res, next) => {
  try {
    const url = "/images" + req.path;
    if (fs.existsSync(platform.media.localPath(url)))
      return express.static(getImageDir())(req, res, next);
    next();
  } catch {
    res.status(404).end();
  }
});

// 参考图本地库：上传时落盘到 data/assets/，以 /assets 暴露（图床过期也不丢）
app.use("/assets", (req, res, next) => {
  try {
    const url = "/assets" + req.path;
    if (
      !/\.(?:png|jpe?g|webp|gif|mp3|wav|m4a|ogg|flac|mp4|webm|srt)$/i.test(
        req.path,
      )
    )
      return res.status(404).end();
    if (fs.existsSync(platform.media.localPath(url)))
      return express.static(ASSETS_DIR)(req, res, next);
    next();
  } catch {
    res.status(404).end();
  }
});

// 上传由 platform.js 使用磁盘临时文件接收并校验。

// ---------------------------------------------------------------------------
// 上传转存：多个公共图床依次尝试，第一个成功即返回
//   优先 uguu.se（临时，当前约 3 小时）→ litterbox（catbox 临时存储子域，最长 72h）
//   → catbox.moe / 0x0.st（部分网络环境下可用，作兜底）
// ---------------------------------------------------------------------------
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// 中文字符文件名在部分图床会出问题，统一转为 ASCII 安全名
function safeName(name) {
  const clean = String(name || "file");
  const dot = clean.lastIndexOf(".");
  const base =
    (dot > 0 ? clean.slice(0, dot) : clean)
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 32) || "file";
  const ext =
    (dot > 0 ? clean.slice(dot + 1) : "")
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 8) || "bin";
  return `${base}.${ext}`;
}

function fileBlob(file) {
  return new Blob([file.buffer], {
    type: file.mimetype || "application/octet-stream",
  });
}

async function uploadToUguu(file) {
  const form = new FormData();
  form.append("files[]", fileBlob(file), safeName(file.originalname));
  const res = await fetch("https://uguu.se/upload", {
    method: "POST",
    headers: { "User-Agent": UA },
    body: form,
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  const data = await res.json().catch(() => ({}));
  const url = data?.files?.[0]?.url;
  if (!res.ok || !/^https?:\/\//.test(url || "")) {
    throw new Error(`uguu.se 上传失败: ${JSON.stringify(data).slice(0, 120)}`);
  }
  return url;
}

async function uploadToLitterbox(file) {
  const form = new FormData();
  form.append("reqtype", "fileupload");
  form.append("time", "72h");
  form.append("fileToUpload", fileBlob(file), safeName(file.originalname));
  const res = await fetch(
    "https://litterbox.catbox.moe/resources/internals/api.php",
    {
      method: "POST",
      headers: { "User-Agent": UA },
      body: form,
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    },
  );
  const text = (await res.text()).trim();
  if (!res.ok || !/^https?:\/\//.test(text)) {
    throw new Error(`litterbox 上传失败: ${text.slice(0, 120)}`);
  }
  return text;
}

async function uploadToCatbox(file) {
  const form = new FormData();
  form.append("reqtype", "fileupload");
  form.append("fileToUpload", fileBlob(file), safeName(file.originalname));
  const res = await fetch("https://catbox.moe/user/api.php", {
    method: "POST",
    headers: { "User-Agent": UA },
    body: form,
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  const text = (await res.text()).trim();
  if (!res.ok || !/^https?:\/\//.test(text)) {
    throw new Error(`catbox.moe 上传失败: ${text.slice(0, 120)}`);
  }
  return text;
}

async function uploadToZeroX(file) {
  const form = new FormData();
  form.append("file", fileBlob(file), safeName(file.originalname));
  const res = await fetch("https://0x0.st", {
    method: "POST",
    headers: { "User-Agent": UA },
    body: form,
    signal: AbortSignal.timeout(20000),
    redirect: "error",
  });
  const text = (await res.text()).trim();
  if (!res.ok || !/^https?:\/\//.test(text)) {
    throw new Error(`0x0.st 上传失败: ${text.slice(0, 120)}`);
  }
  return text;
}

// 依次尝试各图床，第一个成功即返回公开 URL；全失败则抛出最后一个错误
async function pushToImageHosts(file) {
  const providers = [
    uploadToUguu,
    uploadToLitterbox,
    uploadToCatbox,
    uploadToZeroX,
  ];
  let lastErr = null;
  for (const fn of providers) {
    try {
      return await fn(file);
    } catch (err) {
      lastErr = err;
      console.error("[upload]", err.message);
    }
  }
  throw lastErr || new Error("所有图床均不可用");
}

// ---------------------------------------------------------------------------
// 设置
// ---------------------------------------------------------------------------
app.get("/api/settings", (_req, res) => {
  const cfg = readConfig();
  const id = activeProviderId(cfg);
  const providers = Object.keys(PROVIDERS).map((pid) => {
    const meta = PROVIDERS[pid];
    const settings = providerSettings(cfg, pid);
    const capabilities = capabilitiesFor(pid, cfg);
    const imageModels = imageModelsFor(pid, cfg);
    return {
      id: pid,
      label: meta.label,
      short: meta.short || meta.label,
      auth: meta.auth,
      verified: !!meta.verified,
      note: meta.note || "",
      docs: meta.docs || "",
      needsSecret: meta.auth === "kling-jwt",
      configured:
        !!settings.apiKey && (meta.auth !== "kling-jwt" || !!settings.secretKey),
      apiKeyMasked: maskKey(settings.apiKey),
      secretKeyMasked: maskKey(settings.secretKey),
      baseUrl: settings.baseUrl,
      defaultBaseUrl: meta.defaultBaseUrl,
      model: settings.model,
      defaultModel: meta.defaultModel,
      imageModel: settings.imageModel,
      defaultImageModel: meta.defaultImageModel || "",
      models: Object.keys(capabilities),
      capabilities,
      customModels: customModelsFor(cfg, pid),
      builtinModels: Object.keys(meta.models),
      supportedModes: supportedModesFor(pid, cfg),
      imageModels,
      custom: !!meta.custom,
      protocol: settings.protocol || "",
      defaultProtocol: meta.defaultProtocol || "",
    };
  });
  const active = providers.find((p) => p.id === id) || providers[0];
  res.json({
    configured: active.configured,
    provider: id,
    providerLabel: PROVIDERS[id].label,
    apiKeyMasked: active.apiKeyMasked,
    secretKeyMasked: active.secretKeyMasked,
    baseUrl: active.baseUrl,
    model: active.model,
    imageModel: active.imageModel,
    defaultModel: active.defaultModel,
    videoDir: getVideoDir(),
    providers,
  });
});

app.post("/api/settings", async (req, res, next) => {
  try {
    const cfg = readConfig();
    const requested = req.body.provider;
    if (requested !== undefined && !PROVIDERS[requested])
      throw Object.assign(new Error("未知的厂商配置"), { status: 400 });
    const id = requested || activeProviderId(cfg);
    const meta = PROVIDERS[id];
    cfg.providers ||= {};
    const profile = (cfg.providers[id] ||= {});
    if (typeof req.body.apiKey === "string" && req.body.apiKey.trim()) {
      profile.apiKey = req.body.apiKey.trim();
    }
    if (typeof req.body.secretKey === "string") {
      const secret = req.body.secretKey.trim();
      if (secret) profile.secretKey = secret;
      else delete profile.secretKey;
    }
    if (meta.custom && typeof req.body.protocol === "string") {
      const protocol = req.body.protocol.trim();
      if (!protocol) delete profile.protocol;
      else if (!(meta.protocols || []).includes(protocol))
        throw Object.assign(
          new Error(`自定义配置不支持接口协议「${protocol}」`),
          { status: 400 },
        );
      else profile.protocol = protocol;
    }
    if (typeof req.body.baseUrl === "string" && req.body.baseUrl.trim()) {
      const url = req.body.baseUrl.trim();
      if (
        process.env.NODE_ENV !== "test" &&
        new URL(url).protocol !== "https:"
      )
        throw Object.assign(new Error("生成服务连接必须使用 HTTPS"), {
          status: 400,
        });
      // 厂商内置默认地址是常量，不做 DNS 预检（离线/内网环境下也能保存设置）；
      // 只有用户自定义的地址才验证可达性与 SSRF 边界。
      if (url.replace(/\/+$/, "") !== meta.defaultBaseUrl)
        await resolvePublic(url, {
          allowPrivate:
            process.env.NODE_ENV === "test" &&
            process.env.CINE_TEST_ALLOW_PRIVATE === "1",
        });
      profile.baseUrl = url.replace(/\/+$/, "");
    }
    if (meta.custom && !providerSettings(cfg, id).baseUrl)
      throw Object.assign(new Error("自定义配置需要填写 Base URL"), {
        status: 400,
      });
    const availableModels = capabilitiesFor(id, cfg);
    const availableImageModels = imageModelsFor(id, cfg);
    if (meta.custom) {
      const supported = supportedModesFor(id, cfg);
      const incompatible = customModelsFor(cfg, id).find(
        (m) =>
          m.kind !== "image" &&
          Array.isArray(m.modes) &&
          m.modes.some((mode) => !supported.includes(mode)),
      );
      if (incompatible)
        throw Object.assign(
          new Error(
            `当前接口协议不支持模型「${incompatible.id}」已声明的生成模式（支持：${supported.join(" / ")}），请先调整该模型`,
          ),
          { status: 400 },
        );
    }
    if (typeof req.body.model === "string") {
      const m = req.body.model.trim();
      if (!m) delete profile.model; // 留空恢复默认模型
      else {
        if (!availableModels[m])
          throw Object.assign(
            new Error(
              `${meta.label} 不支持模型「${m}」，可用：${Object.keys(availableModels).join(" / ")}`,
            ),
            { status: 400 },
          );
        profile.model = m;
      }
    }
    if (typeof req.body.imageModel === "string") {
      const m = req.body.imageModel.trim();
      if (!m) delete profile.imageModel;
      else if (!availableImageModels.includes(m))
        throw Object.assign(
          new Error(`${meta.label} 不支持图片模型「${m}」`),
          { status: 400 },
        );
      else profile.imageModel = m;
    }
    // 显式指定了 provider 即切换当前使用的厂商
    if (requested) cfg.provider = requested;
    if (typeof req.body.videoDir === "string") {
      const d = req.body.videoDir.trim();
      // 表单每次都会回传当前目录；与生效值一致时不做校验也不写入，
      // 否则在 VIDEO_DIR 指向批准根目录之外的环境里连改个 API Key 都会失败。
      if (d && path.resolve(d) !== getVideoDir()) {
        const root = path.resolve(
          process.env.CINE_MEDIA_ROOT || path.join(__dirname, "videos"),
        );
        const target = path.resolve(d);
        if (target !== root && !target.startsWith(root + path.sep))
          throw Object.assign(
            new Error("视频目录必须在批准的数据根目录内：" + root),
            { status: 400 },
          );
        cfg.videoDir = target;
      } else if (!d) delete cfg.videoDir; // 留空恢复默认
    }
    await writeConfig(cfg);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// 自定义模型：单个增删，避免用整表覆盖产生并发冲突。
// POST /api/settings/custom-models  body = { provider, ...模型定义 }
//   - 带 cloneFrom 时从已有模型（内置或自定义）复制能力，只换 ID/名称（顶栏快捷新增）
//   - 带 use: true 时同时把该模型设为该厂商的默认视频模型
app.post("/api/settings/custom-models", async (req, res, next) => {
  try {
    const cfg = readConfig();
    const body = req.body || {};
    const providerId = body.provider || activeProviderId(cfg);
    const meta = PROVIDERS[providerId];
    if (!meta)
      throw Object.assign(new Error("未知的厂商配置"), { status: 400 });
    let input = body;
    if (body.cloneFrom) {
      const source = capabilitiesFor(providerId, cfg)[String(body.cloneFrom)];
      if (!source)
        throw Object.assign(
          new Error(`来源模型「${body.cloneFrom}」不存在`),
          { status: 400 },
        );
      const { id: _id, kind: _kind, ...caps } = source;
      input = {
        ...caps,
        id: body.id,
        label: body.label || body.id,
        kind: "video",
      };
    }
    const model = normalizeCustomModel(providerId, input, cfg);
    if (body.use && model.kind === "image")
      throw Object.assign(new Error("图片模型不能设为默认视频模型"), {
        status: 400,
      });
    const list = customModelsFor(cfg, providerId).filter(
      (m) => m.id !== model.id,
    );
    list.push(model);
    cfg.customModels ||= {};
    cfg.customModels[providerId] = list;
    if (body.use) {
      cfg.provider = providerId;
      cfg.providers ||= {};
      cfg.providers[providerId] ||= {};
      cfg.providers[providerId].model = model.id;
    }
    await writeConfig(cfg);
    res.json({ ok: true, customModels: list });
  } catch (err) {
    next(err);
  }
});

app.delete("/api/settings/custom-models/:provider/:id", async (req, res, next) => {
  try {
    const cfg = readConfig();
    const providerId = req.params.provider;
    if (!PROVIDERS[providerId])
      throw Object.assign(new Error("未知的厂商配置"), { status: 400 });
    const list = customModelsFor(cfg, providerId);
    const nextList = list.filter((m) => m.id !== req.params.id);
    if (nextList.length === list.length)
      throw Object.assign(new Error("自定义模型不存在"), { status: 404 });
    if (nextList.length) cfg.customModels[providerId] = nextList;
    else {
      delete cfg.customModels[providerId];
      if (!Object.keys(cfg.customModels).length) delete cfg.customModels;
    }
    const profile = cfg.providers?.[providerId];
    // 覆盖内置模型时，删掉自定义声明后内置模型仍然有效，不要清掉已选中的默认模型。
    if (profile?.model === req.params.id && !PROVIDERS[providerId].models[req.params.id])
      delete profile.model;
    if (
      profile?.imageModel === req.params.id &&
      !(PROVIDERS[providerId].imageModels || []).includes(req.params.id)
    )
      delete profile.imageModel;
    await writeConfig(cfg);
    res.json({ ok: true, customModels: nextList });
  } catch (err) {
    next(err);
  }
});

app.post("/api/settings/clear", async (_req, res, next) => {
  try {
    const cfg = readConfig();
    const id = activeProviderId(cfg);
    if (cfg.providers?.[id]) {
      delete cfg.providers[id].apiKey;
      delete cfg.providers[id].secretKey;
    }
    if (id === "agnes") delete cfg.apiKey;
    await writeConfig(cfg);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// 角色库接口
//   POST 是「按 id 单条 upsert」而不是整表覆盖 —— 多开标签页时不会互相踩掉。
// ---------------------------------------------------------------------------
app.get("/api/characters", (_req, res) => {
  res.json(readCharacters());
});

app.post("/api/characters", (req, res) => {
  const input = req.body || {};
  if (!String(input.name || "").trim() && !input.id) {
    return res.status(400).json({ error: "角色名不能为空" });
  }
  const data = readCharacters();
  const i = data.characters.findIndex((c) => c.id === input.id);
  if (i >= 0 && !Number.isInteger(input._version))
    return res.status(409).json({ error: "缺少角色版本，请刷新角色库后修改" });
  const merged = normalizeCharacter(input, i >= 0 ? data.characters[i] : null);
  if (!merged.name) return res.status(400).json({ error: "角色名不能为空" });

  // 重名会让自动识别无法区分该用谁的定妆照，直接拒绝
  const clash = data.characters.some(
    (c) => c.id !== merged.id && c.name === merged.name,
  );
  if (clash)
    return res.status(409).json({ error: `已存在同名角色「${merged.name}」` });

  if (i >= 0) data.characters[i] = merged;
  else {
    merged.order = data.characters.length;
    data.characters.push(merged);
  }
  try {
    writeCharacters(data);
    res.json({
      ok: true,
      character: {
        ...merged,
        _version: platform.store.get("characters", merged.id).version,
      },
    });
  } catch (err) {
    console.error("[characters]", err.message);
    res.status(err.status || 500).json({ error: "保存失败：" + err.message });
  }
});

app.delete("/api/characters/:id", (req, res) => {
  const data = readCharacters();
  const before = data.characters.length;
  data.characters = data.characters.filter((c) => c.id !== req.params.id);
  if (data.characters.length === before) {
    return res.status(404).json({ error: "角色不存在" });
  }
  try {
    writeCharacters(data);
    res.json({ ok: true });
  } catch (err) {
    console.error("[characters delete]", err.message);
    res.status(500).json({ error: "删除失败：" + err.message });
  }
});

app.post("/api/characters/settings", (req, res) => {
  const data = readCharacters();
  data.maxRefsPerShot = clampMaxRefs(req.body?.maxRefsPerShot);
  try {
    writeCharacters(data);
    res.json({ ok: true, maxRefsPerShot: data.maxRefsPerShot });
  } catch (err) {
    res.status(err.status || 500).json({ error: "保存失败：" + err.message });
  }
});

// 从 tools/shot-bible.json 一次性导入角色词条（只带名字与外貌描述，定妆照另配）
app.post("/api/characters/import-bible", (_req, res) => {
  let bible;
  try {
    bible = JSON.parse(fs.readFileSync(BIBLE_FILE, "utf8"));
  } catch (err) {
    return res
      .status(404)
      .json({ error: "读不到 tools/shot-bible.json：" + err.message });
  }
  const entries = bible?.characters;
  if (!entries || typeof entries !== "object") {
    return res
      .status(400)
      .json({ error: "shot-bible.json 里没有 characters 字段" });
  }

  const data = readCharacters();
  const taken = new Set(data.characters.map((c) => c.name));
  let added = 0;
  let skipped = 0;
  for (const [name, spec] of Object.entries(entries)) {
    if (taken.has(name)) {
      skipped++;
      continue;
    }
    // base 是通用外貌；phases 按集数区间覆盖，这里只取 base 当定妆照的描述种子
    const desc = String(spec?.base || spec?.modern || "").trim();
    data.characters.push(
      normalizeCharacter(
        {
          name,
          desc,
          refs: [],
          variants: (Array.isArray(spec?.phases) ? spec.phases : []).map(
            ([from, to, text], index) => ({
              id: "phase_" + index,
              name: `第 ${from}–${to} 集`,
              desc: String(text),
              episodeFrom: from,
              episodeTo: to,
              refs: [],
            }),
          ),
          order: data.characters.length,
        },
        null,
      ),
    );
    taken.add(name);
    added++;
  }
  try {
    writeCharacters(data);
    res.json({ ok: true, added, skipped, total: data.characters.length });
  } catch (err) {
    console.error("[characters import]", err.message);
    res.status(500).json({ error: "导入失败：" + err.message });
  }
});

// 模型切换仅列出已有能力适配器的模型；前端按厂商分组展示
app.get("/api/models", (_req, res) => {
  const cfg = readConfig();
  const id = activeProviderId(cfg);
  const meta = PROVIDERS[id];
  const capabilities = capabilitiesFor(id, cfg);
  res.json({
    provider: id,
    providerLabel: meta.label,
    models: Object.keys(capabilities),
    imageModels: imageModelsFor(id, cfg),
    imageModel: providerSettings(cfg, id).imageModel,
    capabilities,
    providers: Object.keys(PROVIDERS).map((pid) => ({
      id: pid,
      label: PROVIDERS[pid].label,
      models: Object.keys(capabilitiesFor(pid, cfg)),
      imageModels: imageModelsFor(pid, cfg),
    })),
    source: "validated-adapters",
  });
});

app.use((err, _req, res, _next) => {
  if (res.headersSent) return res.end();
  const status =
    err.type === "entity.too.large"
      ? 413
      : err.code === "LIMIT_FILE_SIZE"
        ? 413
        : err.status || 500;
  res
    .status(status)
    .json({
      error:
        status === 413 ? "文件或变更过大，请减少单次上传内容" : err.message,
      code: status === 409 ? "VERSION_CONFLICT" : "REQUEST_FAILED",
    });
});
const listener = app.listen(PORT, platform.host, () => {
  const key = getApiKey();
  console.log("");
  console.log("  ✦ CineStudio 已启动");
  console.log(`  ✦ 打开 http://localhost:${PORT}`);
  console.log(
    key
      ? `  ✦ API Key 已配置 (${maskKey(key)})`
      : "  ✦ 尚未配置 API Key，首次使用请在页面右上角「设置」中填入",
  );
  console.log("");
});

for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    platform.jobs.stop();
    listener.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
