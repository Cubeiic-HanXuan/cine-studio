import { resolvePublic, safeFetch } from "./network.js";

export const CAPABILITIES = {
  "agnes-video-2.5": {
    sizes: ["720P", "1080P", "1K", "2K"],
    maxImages: 8,
    maxAudios: 3,
    maxVideos: 1,
    priceCents: { "720P": 15, "1080P": 25, "1K": 25, "2K": 35 },
  },
  "agnes-video-2.5-flash": {
    sizes: ["720P"],
    maxImages: 5,
    maxAudios: 3,
    maxVideos: 0,
    priceCents: null,
  },
};
export const RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const invalid = (message) => Object.assign(new Error(message), { status: 400 });
export function validateVideo(input, defaultModel = "agnes-video-2.5") {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw invalid("无效生成请求");
  const body = {
    model: input.model || defaultModel,
    prompt: String(input.prompt || "").trim(),
    mode: input.mode || "text",
    seconds: String(input.seconds || 5),
    size: input.size || "720P",
    aspect_ratio: input.aspect_ratio || "16:9",
    n: 1,
  };
  const caps = CAPABILITIES[body.model];
  if (!caps)
    throw invalid(
      "该模型尚无经过验证的适配器，请选择 Agnes Video 2.5 或 Flash",
    );
  if (!body.prompt || body.prompt.length > 30000)
    throw invalid("画面描述不能为空或超过 30000 字符");
  if (!/^(?:[4-9]|1[0-2])$/.test(body.seconds))
    throw invalid("视频时长须为 4–12 秒整数");
  if (!caps.sizes.includes(body.size))
    throw invalid(
      `当前模型支持 ${caps.sizes.join(" / ")}，旧规格 960P 请改为 1080P`,
    );
  if (!RATIOS.includes(body.aspect_ratio)) throw invalid("不支持的画幅");
  if (input.seed !== undefined) {
    if (!Number.isSafeInteger(input.seed)) throw invalid("随机种子须为整数");
    body.seed = input.seed;
  }
  if (input.n !== undefined && input.n !== 1)
    throw invalid("每次任务只支持一个输出");
  for (const field of ["first_frame", "last_frame"])
    if (input[field]) body[field] = input[field];
  for (const field of ["images", "audios", "videos"]) {
    if (input[field] !== undefined && !Array.isArray(input[field]))
      throw invalid(`${field} 必须是数组`);
    if (input[field]?.length) body[field] = input[field];
  }
  const frames = body.first_frame || body.last_frame;
  const refs =
    body.images?.length || body.audios?.length || body.videos?.length;
  if (body.mode === "text" && (frames || refs))
    throw invalid("文生模式不能携带参考素材");
  if (body.mode === "keyframe" && (!frames || refs))
    throw invalid("关键帧模式需要首帧或尾帧，不能同时携带参考列表");
  if (body.mode === "reference" && (!refs || frames))
    throw invalid("参考模式需要素材列表，不能同时携带首尾帧");
  if (!["text", "keyframe", "reference"].includes(body.mode))
    throw invalid("无效生成模式");
  for (const [field, cap] of [
    ["images", caps.maxImages],
    ["audios", caps.maxAudios],
    ["videos", caps.maxVideos],
  ])
    if ((body[field]?.length || 0) > cap)
      throw invalid(`${field} 最多 ${cap} 个`);
  for (const video of body.videos || [])
    if (
      !video ||
      typeof video.url !== "string" ||
      (video.start_seconds !== undefined &&
        (!Number.isFinite(video.start_seconds) || video.start_seconds < 0))
    )
      throw invalid("参考视频参数无效");
  return body;
}
export function validateImage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw invalid("无效图片请求");
  const prompt = String(input.prompt || "").trim();
  if (!prompt || prompt.length > 30000) throw invalid("图片描述不能为空或过长");
  const size = input.size || "1024x1024";
  if (!/^\d{3,4}x\d{3,4}$/.test(size)) throw invalid("图片尺寸格式无效");
  const [width, height] = size.split("x").map(Number);
  if (width < 256 || height < 256 || width > 4096 || height > 4096)
    throw invalid("图片尺寸须在 256–4096 像素范围");
  const images = input.images || [];
  if (!Array.isArray(images) || images.length > 5)
    throw invalid("参考图最多 5 张");
  if (!/^agnes-image-[\w.-]+$/.test(input.model || "agnes-image-2.5-flash"))
    throw invalid("不支持的图片模型");
  return {
    model: input.model || "agnes-image-2.5-flash",
    prompt,
    size,
    images,
  };
}
export function estimateVideo(body) {
  const rate = CAPABILITIES[body.model]?.priceCents?.[body.size];
  return rate === undefined || body.videos?.length
    ? null
    : rate * Number(body.seconds) +
        Math.max(0, (body.images?.length || 0) - 5) * 3;
}
export function extractUrl(data) {
  return (
    data?.metadata?.url ||
    data?.metadata?.video_url ||
    data?.url ||
    data?.video_url ||
    data?.output?.url ||
    data?.result?.url ||
    data?.data?.url ||
    null
  );
}

export class AgnesProvider {
  constructor({ getConfig, media, allowPrivate = false }) {
    Object.assign(this, { getConfig, media, allowPrivate });
  }
  async prepare(payload) {
    const body = structuredClone(payload);
    const checked = [];
    const convert = async (url, kind) => {
      if (typeof url !== "string" || url.length > 8192)
        throw invalid("参考素材地址无效");
      let known = this.media.find(url);
      if (!known && url.startsWith("/"))
        known = await this.media.ingest(this.media.localPath(url), {
          kind,
          name: "历史参考素材",
        });
      if (!known && /^https?:\/\//.test(url))
        known = await this.media.download(url, { kind, name: "参考素材" });
      if (known && kind && known.kind !== kind)
        throw invalid("参考素材类型不匹配");
      if (
        known &&
        kind === "image" &&
        (known.bytes >= 15 * 1024 * 1024 ||
          known.width < 256 ||
          known.height < 256 ||
          known.width > 5760 ||
          known.height > 5760)
      )
        throw invalid("参考图须小于 15 MB，宽高须在 256–5760 像素");
      if (
        known &&
        kind === "audio" &&
        (known.bytes >= 15 * 1024 * 1024 ||
          known.duration < 2 ||
          known.duration > 12)
      )
        throw invalid("参考音频须小于 15 MB，时长为 2–12 秒");
      if (
        known &&
        kind === "video" &&
        (known.bytes >= 50 * 1024 * 1024 ||
          known.duration < 2 ||
          known.duration > 12)
      )
        throw invalid("参考视频须小于 50 MB，时长为 2–12 秒");
      if (known) checked.push(known);
      if (known && kind === "video") {
        const [num, den] = String(known.fps || "0/1")
          .split("/")
          .map(Number);
        if (num / den < 24 || num / den > 60)
          throw invalid("参考视频帧率须为 24–60 FPS");
      }
      const published = await this.media.reference(known?.localUrl || url);
      await resolvePublic(published, { allowPrivate: this.allowPrivate });
      return published;
    };
    for (const field of ["first_frame", "last_frame"])
      if (body[field]) body[field] = await convert(body[field], "image");
    for (const field of ["images", "audios"])
      if (body[field])
        body[field] = await Promise.all(
          body[field].map((u) =>
            convert(u, field === "images" ? "image" : "audio"),
          ),
        );
    if (body.videos)
      body.videos = await Promise.all(
        body.videos.map(async (v) => ({
          ...v,
          url: await convert(v.url, "video"),
        })),
      );
    if (
      checked
        .filter((a) => a.kind === "image")
        .reduce((n, a) => n + a.bytes, 0) >=
      50 * 1024 * 1024
    )
      throw invalid("参考图片总大小须小于 50 MB");
    if (
      checked
        .filter((a) => a.kind === "audio")
        .reduce((n, a) => n + a.duration, 0) > 12
    )
      throw invalid("参考音频总时长不得超过 12 秒");
    return body;
  }
  async request(endpoint, { body, timeout = 30000, baseUrl } = {}) {
    const cfg = this.getConfig();
    if (!cfg.apiKey)
      throw Object.assign(new Error("请在设置中配置 Agnes API Key"), {
        status: 401,
        definitelyRejected: true,
      });
    const base = baseUrl || cfg.baseUrl;
    if (!this.allowPrivate && new URL(base).protocol !== "https:")
      throw Object.assign(new Error("生成服务连接必须使用 HTTPS"), {
        status: 400,
        definitelyRejected: true,
      });
    await resolvePublic(base, { allowPrivate: this.allowPrivate });
    const response = await safeFetch(base + endpoint, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirects: 0,
      timeout,
      maxBytes: 48 * 1024 * 1024,
      allowPrivate: this.allowPrivate,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(
        new Error(
          data?.error?.message ||
            data?.message ||
            `生成服务响应 HTTP ${response.status}`,
        ),
        {
          status: response.status,
          definitelyRejected:
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 408,
          retryAfter: Number(response.headers.get("retry-after")) || 0,
        },
      );
    }
    if (!data || typeof data !== "object")
      throw new Error("生成服务返回了无效响应，受理结果待确认");
    return data;
  }
  createVideo(body, baseUrl) {
    return this.request("/videos", { body, timeout: 90000, baseUrl });
  }
  query(id, model, baseUrl) {
    const base = (baseUrl || this.getConfig().baseUrl).replace(/\/v1\/?$/, "");
    return this.request(
      "/agnesapi?" + new URLSearchParams({ video_id: id, model_name: model }),
      { baseUrl: base },
    );
  }
  createImage(body, baseUrl) {
    const { images, ...rest } = body;
    return this.request("/images/generations", {
      body: {
        ...rest,
        extra_body: {
          response_format: "url",
          ...(images?.length ? { image: images } : {}),
        },
      },
      timeout: 300000,
      baseUrl,
    });
  }
}
