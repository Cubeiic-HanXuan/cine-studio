import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { safeFetch } from "./network.js";
const exec = promisify(execFile);

export async function probe(file) {
  try {
    const { stdout } = await exec(
      process.env.FFPROBE_PATH || "ffprobe",
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-show_format",
        "-show_streams",
        "-of",
        "json",
        file,
      ],
      { timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
    );
    const data = JSON.parse(stdout);
    const video = data.streams?.find(
      (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
    );
    const audio = data.streams?.find((s) => s.codec_type === "audio");
    const image =
      /image|png|jpeg|webp|gif/.test(data.format?.format_name || "") && !audio;
    if (!video && !audio) throw new Error("缺少有效媒体轨道");
    const duration = Number(
      data.format?.duration || video?.duration || audio?.duration || 0,
    );
    if (
      !image &&
      (!Number.isFinite(duration) || duration <= 0 || duration > 86400)
    )
      throw new Error("媒体时长无效或超过 24 小时");
    if (
      video &&
      (video.width > 8192 ||
        video.height > 8192 ||
        !video.width ||
        !video.height)
    )
      throw new Error("图像尺寸无效或超过 8192 像素");
    return {
      kind: image ? "image" : video ? "video" : "audio",
      duration: image ? 0 : duration,
      width: video?.width || 0,
      height: video?.height || 0,
      hasAudio: !!audio,
      fps: video?.avg_frame_rate || null,
      format: data.format?.format_name || "",
      codec: video?.codec_name || audio?.codec_name,
    };
  } catch (e) {
    if (e.code === "ENOENT")
      throw new Error("未安装 ffprobe，请安装 FFmpeg 后重试");
    throw new Error(
      "媒体校验失败：" +
        (e.message.includes("Command failed")
          ? "文件无效、损坏或格式不受支持"
          : e.message),
    );
  }
}
export function containedPath(root, relative) {
  if (
    typeof relative !== "string" ||
    relative.includes("\0") ||
    path.isAbsolute(relative)
  )
    throw new Error("无效素材路径");
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (!target.startsWith(base + path.sep)) throw new Error("素材路径越界");
  if (fs.existsSync(target)) {
    const realBase = fs.realpathSync(base);
    if (!fs.realpathSync(target).startsWith(realBase + path.sep))
      throw new Error("素材符号链接越界");
  }
  return target;
}
async function checkMagic(file) {
  const fh = await fsp.open(file, "r");
  const bytes = Buffer.alloc(64);
  try {
    await fh.read(bytes, 0, 64, 0);
  } finally {
    await fh.close();
  }
  const hex = bytes.subarray(0, 8).toString("hex");
  const ascii = bytes.toString("latin1");
  if (!(
    hex.startsWith("89504e470d0a1a0a") ||
    hex.startsWith("ffd8ff") ||
    hex.startsWith("1a45dfa3") ||
    /^(GIF8|RIFF|ID3|OggS|fLaC)/.test(ascii) ||
    ascii.slice(4, 8) === "ftyp" ||
    (bytes[0] === 255 && (bytes[1] & 224) === 224)
  ))
    throw new Error(
      "不支持的媒体文件内容；请上传 PNG/JPEG/WebP/GIF、MP4/WebM/MOV 或常见音频",
    );
}
function extension(meta) {
  if (meta.kind === "image")
    return (
      { mjpeg: ".jpg", png: ".png", webp: ".webp", gif: ".gif" }[meta.codec] ||
      ".png"
    );
  if (meta.kind === "video")
    return /matroska|webm/.test(meta.format) ? ".webm" : ".mp4";
  return /mp3/.test(meta.format)
    ? ".mp3"
    : /wav/.test(meta.format)
      ? ".wav"
      : /ogg/.test(meta.format)
        ? ".ogg"
        : /flac/.test(meta.format)
          ? ".flac"
          : ".m4a";
}
export function publicAsset(asset) {
  const { filePath, ...safe } = asset;
  return safe;
}
export class MediaStore {
  constructor({
    store,
    dataDir,
    videoDir,
    imageDir,
    allowPrivate = false,
    publish,
  }) {
    Object.assign(this, {
      store,
      dataDir,
      videoDir,
      imageDir,
      allowPrivate,
      publish,
    });
    this.tempDir = path.join(dataDir, "tmp");
    this.assetDir = path.join(dataDir, "assets");
    fs.mkdirSync(this.tempDir, { recursive: true });
    fs.mkdirSync(this.assetDir, { recursive: true });
  }
  roots() {
    return {
      "/assets/": this.assetDir,
      "/images/": this.imageDir(),
      "/videos/": this.videoDir(),
    };
  }
  localPath(url) {
    const prefix = Object.keys(this.roots()).find(
      (p) => typeof url === "string" && url.startsWith(p),
    );
    if (!prefix || /[?#]/.test(url)) throw new Error("不是已知的本地素材");
    return containedPath(
      this.roots()[prefix],
      decodeURIComponent(url.slice(prefix.length)),
    );
  }
  get(id) {
    const asset = this.store.get("assets", id)?.value;
    if (!asset) throw Object.assign(new Error("素材不存在"), { status: 404 });
    const actual = this.localPath(asset.localUrl);
    if (!fs.existsSync(actual))
      throw Object.assign(new Error("素材文件已丢失，请恢复备份"), {
        status: 404,
      });
    return { ...asset, filePath: actual };
  }
  find(reference) {
    return this.store
      .list("assets")
      .map((r) => r.value)
      .find(
        (a) =>
          a.id === reference ||
          a.localUrl === reference ||
          a.publicUrl === reference ||
          a.sourceUrl === reference,
      );
  }
  async ingest(
    file,
    {
      kind,
      name = "素材",
      sourceUrl = null,
      id = crypto.randomUUID(),
      metadata = {},
    } = {},
  ) {
    await checkMagic(file);
    const meta = await probe(file);
    if (kind && meta.kind !== kind)
      throw new Error(`期待 ${kind}，文件实际为 ${meta.kind}`);
    const hash = crypto.createHash("sha256");
    for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
    const sha256 = hash.digest("hex");
    const dir =
      meta.kind === "video"
        ? this.videoDir()
        : meta.kind === "image"
          ? this.imageDir()
          : this.assetDir;
    await fsp.mkdir(dir, { recursive: true });
    const filename = id + extension(meta);
    const target = containedPath(dir, filename);
    if (path.resolve(file) !== target) {
      await fsp.copyFile(file, target + ".part");
      await fsp.rename(target + ".part", target);
    }
    const prefix =
      meta.kind === "video"
        ? "/videos/"
        : meta.kind === "image"
          ? "/images/"
          : "/assets/";
    const asset = {
      id,
      name: String(name).slice(0, 200),
      sourceUrl,
      filePath: target,
      localUrl: prefix + filename,
      bytes: fs.statSync(target).size,
      sha256,
      ...meta,
      metadata,
      createdAt: Date.now(),
    };
    this.store.put("assets", id, asset);
    return asset;
  }
  async download(url, options = {}) {
    const existing = this.find(url);
    if (existing) {
      try {
        const found = this.get(existing.id);
        if (options.kind && found.kind !== options.kind)
          throw new Error("素材类型不匹配");
        return found;
      } catch (e) {
        if (e.message === "素材类型不匹配") throw e;
      }
    }
    const temporary = path.join(this.tempDir, crypto.randomUUID() + ".part");
    try {
      const upstream = await safeFetch(url, {
        allowPrivate: this.allowPrivate,
        headers: options.headers || {},
        maxBytes:
          options.kind === "image" ? 32 * 1024 * 1024 : 512 * 1024 * 1024,
      });
      if (!upstream.ok || !upstream.body)
        throw new Error(`素材下载失败（HTTP ${upstream.status}）`);
      await pipeline(
        Readable.fromWeb(upstream.body),
        fs.createWriteStream(temporary, { flags: "wx" }),
      );
      return await this.ingest(temporary, { ...options, sourceUrl: url });
    } finally {
      await fsp.rm(temporary, { force: true });
    }
  }
  async reference(url) {
    let asset = this.find(url);
    if (!asset && typeof url === "string" && url.startsWith("/"))
      asset = await this.ingest(this.localPath(url), { name: "历史参考素材" });
    if (!asset) return url;
    asset = this.get(asset.id);
    if (asset.publicUrl && asset.expiresAt > Date.now() + 30 * 60 * 1000)
      return asset.publicUrl;
    if (!this.publish) throw new Error("素材尚未发布，无法供生成服务访问");
    const published = await this.publish(asset);
    const value = {
      ...asset,
      publicUrl: published.url,
      expiresAt: published.expiresAt,
    };
    this.store.put("assets", asset.id, value);
    return value.publicUrl;
  }
}
