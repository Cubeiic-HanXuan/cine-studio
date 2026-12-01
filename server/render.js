import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { subtitleFrames } from "./subtitles.js";
import { probe } from "./media.js";
const processes = new Set();
process.once("exit", () => {
  for (const child of processes) child.kill("SIGKILL");
});
const bad = (message) => Object.assign(new Error(message), { status: 400 });

export function validateTimeline(raw, media) {
  if (
    !raw ||
    !Array.isArray(raw.clips) ||
    !raw.clips.length ||
    raw.clips.length > 200
  )
    throw bad("请添加 1–200 个视频片段");
  const width = Number(raw.width || 720),
    height = Number(raw.height || 1280),
    fps = Number(raw.fps || 25);
  if (
    ![
      [720, 1280],
      [1280, 720],
      [1080, 1920],
      [1920, 1080],
      [720, 720],
    ].some(([w, h]) => w === width && h === height) ||
    ![24, 25, 30].includes(fps)
  )
    throw bad("导出规格无效");
  let duration = 0;
  const clips = raw.clips.map((c) => {
    const asset = media.get(c.assetId);
    if (asset.kind !== "video") throw bad("视频轨只能使用视频素材");
    const start = Number(c.sourceIn || 0),
      end = Number(c.sourceOut ?? asset.duration);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end <= start ||
      end > asset.duration + 0.05
    )
      throw bad(`「${asset.name}」裁剪范围无效`);
    duration += end - start;
    return {
      assetId: asset.id,
      sourceIn: start,
      sourceOut: end,
      takeId: c.takeId || null,
    };
  });
  if (duration > 3600) throw bad("单次导出总时长不能超过 60 分钟");
  const audioTracks = (raw.audioTracks || []).map((a) => {
    const asset = media.get(a.assetId);
    const start = Number(a.start || 0),
      volume = Number(a.volume ?? 1);
    if (
      asset.kind !== "audio" ||
      !Number.isFinite(start) ||
      start < 0 ||
      start >= duration ||
      !Number.isFinite(volume) ||
      volume < 0 ||
      volume > 2
    )
      throw bad("音轨类型、起始时间或音量无效");
    return { assetId: asset.id, start, volume };
  });
  if (audioTracks.length > 16) throw bad("最多 16 条音轨");
  const subtitles = (raw.subtitles || [])
    .map((c) => {
      const start = Number(c.start),
        end = Number(c.end),
        text = String(c.text || "").trim();
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end <= start ||
        end > duration + 0.05 ||
        !text ||
        text.length > 500
      )
        throw bad("字幕需包含有效时间范围和 1–500 字符文本");
      return { start, end, text };
    })
    .sort((a, b) => a.start - b.start);
  if (subtitles.length > 2000) throw bad("字幕条数过多");
  return {
    schemaVersion: 1,
    id: String(raw.id || crypto.randomUUID()),
    name: String(raw.name || "我的成片").slice(0, 100),
    projectId: raw.projectId || null,
    width,
    height,
    fps,
    duration,
    clips,
    audioTracks,
    subtitles,
    originalAudio: raw.originalAudio !== false,
    burnSubtitles: raw.burnSubtitles !== false,
  };
}
function timestamp(seconds, ass = false) {
  const factor = ass ? 100 : 1000;
  const ticks = Math.round(seconds * factor);
  const h = Math.floor(ticks / (3600 * factor)),
    m = Math.floor(ticks / (60 * factor)) % 60,
    s = Math.floor(ticks / factor) % 60;
  return `${String(h).padStart(ass ? 1 : 2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${ass ? "." : ","}${String(ticks % factor).padStart(ass ? 2 : 3, "0")}`;
}
export function toSrt(cues) {
  return cues
    .map(
      (c, i) =>
        `${i + 1}\n${timestamp(c.start)} --> ${timestamp(c.end)}\n${c.text.replace(/\r/g, "")}\n`,
    )
    .join("\n");
}
export async function runFFmpeg(args, cwd, frames) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.FFMPEG_PATH || "ffmpeg",
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-threads",
        "2",
        ...args,
      ],
      { cwd, stdio: ["ignore", "ignore", "pipe", ...(frames ? ["pipe"] : [])] },
    );
    processes.add(child);
    let error = "";
    if (frames) {
      child.stdio[3].on("error", () => {});
      (async () => {
        for await (const frame of frames) {
          if (child.stdio[3].destroyed) break;
          if (!child.stdio[3].write(frame)) await once(child.stdio[3], "drain");
        }
        if (!child.stdio[3].destroyed) child.stdio[3].end();
      })().catch((e) => {
        error = e.message;
        child.kill("SIGTERM");
      });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 45 * 60 * 1000);
    child.stderr.on("data", (b) => {
      error = (error + b.toString()).slice(-4000);
    });
    child.on("error", (e) => {
      processes.delete(child);
      clearTimeout(timer);
      reject(
        new Error(
          e.code === "ENOENT" ? "未安装 FFmpeg，请安装后重试" : e.message,
        ),
      );
    });
    child.on("close", (code, signal) => {
      processes.delete(child);
      clearTimeout(timer);
      code === 0
        ? resolve()
        : reject(
            new Error(
              `渲染失败${signal ? "（超时或被终止）" : ""}：${error.slice(-1200)}`,
            ),
          );
    });
  });
}
export function createRenderer(media) {
  return async (input, progress = () => {}) => {
    const t = validateTimeline(input, media);
    const dir = await fs.mkdtemp(path.join(media.tempDir, "render-"));
    try {
      for (let i = 0; i < t.clips.length; i++) {
        const clip = t.clips[i],
          asset = media.get(clip.assetId),
          d = clip.sourceOut - clip.sourceIn;
        const args = ["-ss", String(clip.sourceIn), "-i", asset.filePath];
        if (!asset.hasAudio)
          args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
        args.push(
          "-map",
          "0:v:0",
          "-map",
          asset.hasAudio ? "0:a:0" : "1:a:0",
          "-t",
          String(d),
          "-vf",
          `scale=${t.width}:${t.height}:force_original_aspect_ratio=decrease,pad=${t.width}:${t.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${t.fps},format=yuv420p`,
          "-af",
          `aresample=48000:async=1:first_pts=0,apad,volume=${t.originalAudio ? 1 : 0}`,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "20",
          "-threads",
          "2",
          "-c:a",
          "aac",
          "-ar",
          "48000",
          "-ac",
          "2",
          `clip-${i}.mp4`,
        );
        await runFFmpeg(args, dir);
        progress(Math.round(5 + (55 * (i + 1)) / t.clips.length));
      }
      await fs.writeFile(
        path.join(dir, "concat.txt"),
        t.clips.map((_, i) => `file clip-${i}.mp4`).join("\n"),
      );
      await runFFmpeg(
        [
          "-f",
          "concat",
          "-safe",
          "1",
          "-i",
          "concat.txt",
          "-c",
          "copy",
          "joined.mp4",
        ],
        dir,
      );
      const args = ["-i", "joined.mp4"];
      for (const track of t.audioTracks)
        args.push("-i", media.get(track.assetId).filePath);
      const burn = t.burnSubtitles && t.subtitles.length;
      if (burn)
        args.push(
          "-f",
          "image2pipe",
          "-framerate",
          String(t.fps),
          "-i",
          "pipe:3",
        );
      const filters = [];
      if (t.audioTracks.length) {
        filters.push(
          ...t.audioTracks.map(
            (track, i) =>
              `[${i + 1}:a]aresample=48000,asetpts=PTS-STARTPTS,adelay=${Math.round(track.start * 1000)}:all=1,volume=${track.volume}[a${i}]`,
          ),
        );
        filters.push(
          `[0:a]${t.audioTracks.map((_, i) => `[a${i}]`).join("")}amix=inputs=${t.audioTracks.length + 1}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:latency=1[mix]`,
        );
      }
      if (burn)
        filters.push(
          `[0:v][${t.audioTracks.length + 1}:v]overlay=eof_action=pass:format=auto,format=yuv420p[vout]`,
        );
      if (filters.length) args.push("-filter_complex", filters.join(";"));
      args.push(
        "-map",
        burn ? "[vout]" : "0:v:0",
        "-map",
        t.audioTracks.length ? "[mix]" : "0:a:0",
      );
      if (burn)
        args.push(
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "20",
          "-threads",
          "2",
        );
      else args.push("-c:v", "copy");
      args.push(
        "-c:a",
        "aac",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-t",
        String(t.duration),
        "-movflags",
        "+faststart",
        "final.mp4",
      );
      progress(70);
      await runFFmpeg(args, dir, burn ? subtitleFrames(t) : undefined);
      const info = await probe(path.join(dir, "final.mp4"));
      if (Math.abs(info.duration - t.duration) > Math.max(0.15, 2 / t.fps))
        throw new Error("成片时长校验失败");
      const result = await media.ingest(path.join(dir, "final.mp4"), {
        kind: "video",
        name: t.name + ".mp4",
        metadata: {
          source: "render",
          timelineId: t.id,
          projectId: t.projectId,
          timeline: t,
        },
      });
      const srt = path.join(media.assetDir, result.id + ".srt");
      await fs.writeFile(srt, toSrt(t.subtitles));
      result.subtitleUrl = "/assets/" + result.id + ".srt";
      media.store.put("assets", result.id, result);
      progress(100);
      return result;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}
export function createSpeech(media, getConfig) {
  return async (payload) => {
    const cfg = getConfig();
    if (!cfg.speechKey || !/^[a-z0-9-]+$/.test(cfg.speechRegion || ""))
      throw Object.assign(
        new Error("请在制作台配置 Azure Speech 区域与密钥，或直接上传配音"),
        { definitelyRejected: true },
      );
    const escape = (x) =>
      x
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
    const text = String(payload.text || "").trim(),
      voice = payload.voice || "zh-CN-XiaoxiaoNeural";
    if (!text || text.length > 3000 || !/^[A-Za-z0-9-]{3,100}$/.test(voice))
      throw Object.assign(bad("配音文本须为 1–3000 字符，音色名称须有效"), {
        definitelyRejected: true,
      });
    const response = await fetch(
      `https://${cfg.speechRegion}.tts.speech.microsoft.com/cognitiveservices/v1`,
      {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": cfg.speechKey,
          "Content-Type": "application/ssml+xml",
          "X-Microsoft-OutputFormat": "riff-24khz-16bit-mono-pcm",
          "User-Agent": "CineStudio",
        },
        body: `<speak version="1.0" xml:lang="zh-CN"><voice name="${voice}">${escape(text)}</voice></speak>`,
        redirect: "error",
        signal: AbortSignal.timeout(120000),
      },
    );
    if (!response.ok)
      throw Object.assign(new Error(`语音服务响应 HTTP ${response.status}`), {
        definitelyRejected:
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408,
      });
    const file = path.join(media.tempDir, crypto.randomUUID() + ".wav");
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) throw new Error("配音文件超出限制");
        chunks.push(chunk);
      }
      await fs.writeFile(file, Buffer.concat(chunks));
      return await media.ingest(file, {
        kind: "audio",
        name: text.slice(0, 40),
        metadata: {
          text,
          voice,
          characterId: payload.characterId || null,
          source: "speech",
        },
      });
    } finally {
      await fs.rm(file, { force: true });
    }
  };
}
