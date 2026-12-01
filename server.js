// CineStudio — 本地服务
// 作用：
//   1. 托管前端页面
//   2. 保管 API Key（绝不下发给浏览器），代发创建 / 查询请求
//   3. 把用户上传的图片 / 音频 / 视频转存到可公开访问的图床，拿到 Agnes 所需的公开 URL
//
// 运行：npm install && npm start  →  http://localhost:8787

import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { installPlatform } from "./server/platform.js";
import { resolvePublic } from "./server/network.js";
import { CAPABILITIES } from "./server/providers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8787;
const DATA_DIR = process.env.CINE_DATA_DIR || path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
// 角色词条的一次性导入源
const BIBLE_FILE = path.join(__dirname, "tools", "shot-bible.json");
// 参考图本地落盘目录（图床 URL 会过期，二进制存这里才能永久保留）
const ASSETS_DIR = path.join(DATA_DIR, "assets");

const DEFAULT_BASE_URL = "https://api.agnes-ai.cn/v1";
const DEFAULT_MODEL = "agnes-video-2.5";
// 图片生成默认模型（文档：https://www.agnes-ai.cn/zh-Hans/docs/agnes-image-20-flash）
const DEFAULT_IMAGE_MODEL = "agnes-image-2.5-flash";

// ---------------------------------------------------------------------------
// 配置读写（API Key 只保存在服务器本地，不进入前端代码）
// ---------------------------------------------------------------------------
function readConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    if (fs.existsSync(CONFIG_FILE))
      throw new Error("配置文件损坏，请恢复备份，原文件未改动");
    return {};
  }
}

function writeConfig(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, CONFIG_FILE);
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

function getApiKey() {
  return process.env.AGNES_API_KEY || readConfig().apiKey || "";
}

function getBaseUrl() {
  return process.env.AGNES_BASE_URL || readConfig().baseUrl || DEFAULT_BASE_URL;
}

// 模型可动态切换：环境变量 > data/config.json 的 model 字段 > 默认值
function getModel() {
  return process.env.AGNES_MODEL || readConfig().model || DEFAULT_MODEL;
}

// 查询接口不在 /v1 下：https://api.agnes-ai.cn/agnesapi
function getQueryOrigin() {
  return getBaseUrl().replace(/\/v1\/?$/, "");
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
const app = express();
if (process.env.CINE_TRUST_PROXY === "loopback")
  app.set("trust proxy", "loopback");
app.use(express.json({ limit: "4mb" }));
const platform = installPlatform(app, {
  dataDir: DATA_DIR,
  root: __dirname,
  port: PORT,
  getConfig: () => ({
    ...readConfig(),
    apiKey: getApiKey(),
    baseUrl: getBaseUrl(),
    model: getModel(),
    speechKey: process.env.AZURE_SPEECH_KEY || readConfig().speechKey,
    speechRegion: process.env.AZURE_SPEECH_REGION || readConfig().speechRegion,
  }),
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
  const key = getApiKey();
  res.json({
    configured: !!key,
    apiKeyMasked: maskKey(key),
    baseUrl: getBaseUrl(),
    model: getModel(),
    defaultModel: DEFAULT_MODEL,
    videoDir: getVideoDir(),
  });
});

app.post("/api/settings", async (req, res, next) => {
  try {
    const cfg = readConfig();
    if (typeof req.body.apiKey === "string" && req.body.apiKey.trim()) {
      cfg.apiKey = req.body.apiKey.trim();
    }
    if (typeof req.body.baseUrl === "string" && req.body.baseUrl.trim()) {
      if (
        process.env.NODE_ENV !== "test" &&
        new URL(req.body.baseUrl).protocol !== "https:"
      )
        throw Object.assign(new Error("生成服务连接必须使用 HTTPS"), {
          status: 400,
        });
      await resolvePublic(req.body.baseUrl, {
        allowPrivate:
          process.env.NODE_ENV === "test" &&
          process.env.CINE_TEST_ALLOW_PRIVATE === "1",
      });
      cfg.baseUrl = req.body.baseUrl.replace(/\/+$/, "");
    }
    if (typeof req.body.model === "string") {
      const m = req.body.model.trim();
      if (m) cfg.model = m;
      else delete cfg.model; // 留空恢复默认模型
    }
    if (typeof req.body.videoDir === "string") {
      const d = req.body.videoDir.trim();
      if (d) {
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
      } else delete cfg.videoDir; // 留空恢复默认
    }
    writeConfig(cfg);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post("/api/settings/clear", (_req, res) => {
  const cfg = readConfig();
  delete cfg.apiKey;
  writeConfig(cfg);
  res.json({ ok: true });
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

// 模型切换仅列出已有能力适配器，避免把不兼容模型当成可直接替换的字符串。
app.get("/api/models", (_req, res) =>
  res.json({ models: Object.keys(CAPABILITIES), source: "validated-adapters" }),
);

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
