import crypto from "node:crypto";
import { resolvePublic, safeFetch } from "./network.js";

// ---------------------------------------------------------------------------
// 厂商与模型清单
//   - 每个厂商有默认 Base URL、默认模型、鉴权方式；
//   - models 里声明该模型支持的分辨率/时长/画幅/模式/参考素材上限/价格；
//   - 校验、预算估算、前端下拉、服务端适配器都从这一份清单读取。
// 注意：除 Agnes 外，其它厂商的字段映射按各家公开文档实现，但没有在真实
// Key 上长期回归；设置页会标注「实验性适配」。
// ---------------------------------------------------------------------------

export const RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"];
const ALL_SECONDS = ["4", "5", "6", "7", "8", "9", "10", "11", "12"];
const SEEDANCE_SECONDS = Array.from({ length: 27 }, (_, i) => String(i + 4)); // 4–30 秒
const WAN_SECONDS = Array.from({ length: 14 }, (_, i) => String(i + 2)); // 2–15 秒
const rangeSeconds = (from, to) =>
  Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
const HAPPYWAN_SECONDS = rangeSeconds(2, 45);
const WAN3_SECONDS = rangeSeconds(2, 30);
const HAPPYHORSE_SECONDS = rangeSeconds(3, 15);

export const PROVIDERS = {
  agnes: {
    id: "agnes",
    label: "Agnes AI",
    short: "Agnes",
    defaultBaseUrl: "https://api.agnes-ai.cn/v1",
    defaultModel: "agnes-video-2.5",
    defaultImageModel: "agnes-image-2.5-flash",
    auth: "bearer",
    docs: "https://agnes-ai.cn",
    verified: true,
    models: {
      "agnes-video-2.5": {
        label: "Agnes Video 2.5",
        sizes: ["720P", "1080P", "1K", "2K"],
        seconds: ALL_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        maxImages: 8,
        maxAudios: 3,
        maxVideos: 1,
        priceCents: { "720P": 15, "1080P": 25, "1K": 25, "2K": 35 },
        supportsSeed: true,
      },
      "agnes-video-2.5-flash": {
        label: "Agnes Video 2.5 Flash",
        sizes: ["720P"],
        seconds: ALL_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        maxImages: 5,
        maxAudios: 3,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
    },
    imageModels: ["agnes-image-2.5-flash", "agnes-image-2.1-flash"],
  },

  openai: {
    id: "openai",
    label: "OpenAI Sora",
    short: "Sora",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "sora-2",
    defaultImageModel: "gpt-image-1",
    auth: "bearer",
    docs: "https://platform.openai.com/docs/guides/video-generation",
    verified: false,
    note: "Sora 的成片需要带 API Key 下载；时长/画幅以官方支持为准。",
    models: {
      "sora-2": {
        label: "Sora 2",
        sizes: ["720P", "1080P"],
        seconds: ["4", "8", "12"],
        aspectRatios: ["16:9", "9:16"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "sora-2-pro": {
        label: "Sora 2 Pro",
        sizes: ["720P", "1080P"],
        seconds: ["4", "8", "12"],
        aspectRatios: ["16:9", "9:16"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: ["gpt-image-1"],
  },

  kling: {
    id: "kling",
    label: "可灵 Kling",
    short: "Kling",
    defaultBaseUrl: "https://api-beijing.klingai.com",
    defaultModel: "kling-v2-1",
    auth: "kling-jwt",
    docs: "https://app.klingai.com/cn/dev/document-api",
    verified: false,
    note: "需要 Access Key + Secret Key，服务端用 HS256 现签 JWT。",
    models: {
      "kling-v2-1": {
        label: "Kling 2.1",
        sizes: ["720P", "1080P"],
        seconds: ["5", "10"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "kling-v1-6": {
        label: "Kling 1.6",
        sizes: ["720P", "1080P"],
        seconds: ["5", "10"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  runway: {
    id: "runway",
    label: "Runway",
    short: "Runway",
    defaultBaseUrl: "https://api.dev.runwayml.com/v1",
    defaultModel: "gen4_turbo",
    auth: "bearer",
    docs: "https://docs.dev.runwayml.com",
    verified: false,
    models: {
      gen4_turbo: {
        label: "Gen-4 Turbo",
        sizes: ["720P", "1080P"],
        seconds: ["5", "10"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  minimax: {
    id: "minimax",
    label: "MiniMax 海螺",
    short: "Hailuo",
    defaultBaseUrl: "https://api.minimax.io/v1",
    defaultModel: "MiniMax-Hailuo-02",
    auth: "bearer",
    docs: "https://platform.minimax.io/docs/api-reference/video-generation",
    verified: false,
    note: "文生默认 16:9；带首帧时按首帧画幅生成。",
    models: {
      "MiniMax-Hailuo-02": {
        label: "Hailuo 02",
        sizes: ["720P", "1080P"],
        seconds: ["6", "10"],
        aspectRatios: ["16:9"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "video-01": {
        label: "Hailuo video-01",
        sizes: ["720P"],
        seconds: ["6"],
        aspectRatios: ["16:9"],
        modes: ["text", "keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  luma: {
    id: "luma",
    label: "Luma Dream Machine",
    short: "Luma",
    defaultBaseUrl: "https://api.lumalabs.ai/dream-machine/v1",
    defaultModel: "ray-2",
    auth: "bearer",
    docs: "https://docs.lumalabs.ai/docs/video-generation",
    verified: false,
    models: {
      "ray-2": {
        label: "Ray 2",
        sizes: ["720P", "1080P"],
        seconds: ["5", "9"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "ray-flash-2": {
        label: "Ray 2 Flash",
        sizes: ["720P", "1080P"],
        seconds: ["5", "9"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  vidu: {
    id: "vidu",
    label: "Vidu 生数",
    short: "Vidu",
    defaultBaseUrl: "https://api.vidu.cn/ent/v2",
    defaultModel: "viduq1",
    auth: "bearer",
    docs: "https://platform.vidu.cn/docs",
    verified: false,
    models: {
      viduq1: {
        label: "Vidu Q1",
        sizes: ["720P", "1080P"],
        seconds: ["4", "8"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
      "vidu2.0": {
        label: "Vidu 2.0",
        sizes: ["720P", "1080P"],
        seconds: ["4", "8"],
        aspectRatios: ["16:9", "9:16", "1:1"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
    },
    imageModels: [],
  },

  google: {
    id: "google",
    label: "Google Veo",
    short: "Veo",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "veo-3.1-generate-preview",
    auth: "google-key",
    docs: "https://ai.google.dev/gemini-api/docs/veo",
    verified: false,
    note: "使用 Gemini API Key（x-goog-api-key）；成片下载同样需要鉴权。",
    models: {
      "veo-3.1-generate-preview": {
        label: "Veo 3.1",
        sizes: ["720P", "1080P"],
        seconds: ["4", "6", "8"],
        aspectRatios: ["16:9", "9:16"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "veo-3.1-fast-generate-preview": {
        label: "Veo 3.1 Fast",
        sizes: ["720P", "1080P"],
        seconds: ["4", "6", "8"],
        aspectRatios: ["16:9", "9:16"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  ark: {
    id: "ark",
    label: "火山方舟 · 即梦 Seedance",
    short: "Seedance",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seedance-2-5-260628",
    auth: "bearer",
    docs: "https://www.volcengine.com/docs/82379/1520757",
    verified: false,
    note:
      "需要先在方舟控制台开通模型；Seedance 2.6 已发布但方舟 API 尚未开放（截至 2026-12-17），建议先用 2.5。",
    models: {
      "doubao-seedance-2-5-260628": {
        label: "Seedance 2.5",
        sizes: ["720P", "1080P"],
        seconds: SEEDANCE_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        requiresFirstFrame: true,
        maxImages: 30,
        maxAudios: 10,
        maxVideos: 10,
        priceCents: null,
      },
      "doubao-seedance-2-5-flash-261115": {
        label: "Seedance 2.5 Flash",
        sizes: ["720P"],
        seconds: SEEDANCE_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        requiresFirstFrame: true,
        maxImages: 10,
        maxAudios: 5,
        maxVideos: 5,
        priceCents: null,
      },
      "doubao-seedance-2-6-261215": {
        label: "Seedance 2.6",
        sizes: ["720P", "1080P"],
        seconds: SEEDANCE_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        requiresFirstFrame: true,
        maxImages: 30,
        maxAudios: 10,
        maxVideos: 10,
        priceCents: null,
      },
      "doubao-seedance-2-6-flash-261215": {
        label: "Seedance 2.6 Flash",
        sizes: ["720P", "1080P"],
        seconds: SEEDANCE_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        requiresFirstFrame: true,
        maxImages: 10,
        maxAudios: 5,
        maxVideos: 5,
        priceCents: null,
      },
      "doubao-seedance-1-0-pro-250528": {
        label: "Seedance 1.0 Pro",
        sizes: ["720P", "1080P"],
        seconds: ["5", "10"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "doubao-seedance-1-0-lite-t2v-250428": {
        label: "Seedance 1.0 Lite",
        sizes: ["720P", "1080P"],
        seconds: ["5", "10"],
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        modes: ["text", "keyframe"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [],
  },

  wan: {
    id: "wan",
    label: "阿里云百炼 · 通义万相",
    short: "Wan",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/api/v1",
    defaultModel: "wan2.7-t2v",
    auth: "bearer",
    docs: "https://help.aliyun.com/zh/model-studio/wan-api-reference/",
    verified: false,
    note:
      "使用百炼（DashScope）API Key；文生视频与图生视频是不同模型，请按模式切换。也可把 Base URL 换成业务空间专属域名。",
    models: {
      "wan2.7-t2v": {
        label: "Wan 2.7 文生视频",
        sizes: ["720P", "1080P"],
        seconds: WAN_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        modes: ["text"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
      "wan2.7-i2v-2026-04-25": {
        label: "Wan 2.7 图生视频",
        sizes: ["720P", "1080P"],
        seconds: WAN_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        modes: ["keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
    },
    imageModels: [],
  },

  antmaas: {
    id: "antmaas",
    label: "蚂蚁数科 · 大模型服务平台",
    short: "蚂蚁数科 MaaS",
    defaultBaseUrl: "https://maas-api.antdigital.com/api/v1",
    defaultModel: "happywan",
    auth: "bearer",
    docs: "https://maas.antdigital.com/models",
    verified: false,
    note:
      "使用蚂蚁数科 MaaS 的 API Key。视频接口为 DashScope 兼容协议（Base URL 填到 /api/v1 为止），预置 HappyWan / HappyHorse / Wan 等模型；图片模型使用平台的 OpenAI 兼容图片接口（自动改用 /v1），预置 qwen-image / wan-image / MiniMax 等模型。其它模型可在「自定义模型」中添加。",
    models: {
      happywan: {
        label: "HappyWan",
        sizes: ["480P", "720P", "1080P"],
        seconds: HAPPYWAN_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        maxImages: 50,
        maxAudios: 10,
        maxVideos: 10,
        priceCents: null,
      },
      "happywan-prime": {
        label: "HappyWan Prime",
        sizes: ["480P", "720P", "1080P", "4K"],
        seconds: HAPPYWAN_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        maxImages: 50,
        maxAudios: 10,
        maxVideos: 10,
        priceCents: null,
      },
      "wan3.0-video": {
        label: "Wan 3.0 视频",
        sizes: ["480P", "720P", "1080P"],
        seconds: WAN3_SECONDS,
        aspectRatios: RATIOS,
        modes: ["text", "keyframe", "reference"],
        maxImages: 10,
        maxAudios: 5,
        maxVideos: 5,
        priceCents: null,
      },
      "wan2.7-t2v": {
        label: "Wan 2.7 文生视频",
        sizes: ["720P", "1080P"],
        seconds: WAN_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        modes: ["text"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
      "wan2.7-i2v": {
        label: "Wan 2.7 图生视频",
        sizes: ["720P", "1080P"],
        seconds: WAN_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        modes: ["keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
        supportsSeed: true,
      },
      "wan2.7-r2v": {
        label: "Wan 2.7 参考生视频",
        sizes: ["720P", "1080P"],
        seconds: WAN_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
        modes: ["reference"],
        maxImages: 5,
        maxAudios: 5,
        maxVideos: 5,
        priceCents: null,
        supportsSeed: true,
      },
      "happyhorse-1.1-t2v": {
        label: "HappyHorse 1.1 文生视频",
        sizes: ["720P", "1080P"],
        seconds: HAPPYHORSE_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3"],
        modes: ["text"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "happyhorse-1.1-i2v": {
        label: "HappyHorse 1.1 图生视频",
        sizes: ["720P", "1080P"],
        seconds: HAPPYHORSE_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3"],
        modes: ["keyframe"],
        requiresFirstFrame: true,
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
      "happyhorse-1.1-r2v": {
        label: "HappyHorse 1.1 参考生视频",
        sizes: ["720P", "1080P"],
        seconds: HAPPYHORSE_SECONDS,
        aspectRatios: ["16:9", "9:16", "1:1", "4:3"],
        modes: ["reference"],
        maxImages: 9,
        maxAudios: 0,
        maxVideos: 0,
        priceCents: null,
      },
    },
    imageModels: [
      "qwen-image-3.0-pro",
      "qwen-image-3.0",
      "qwen-image-2.0-pro",
      "qwen-image-2.0",
      "qwen-image-max",
      "qwen-image-plus",
      "wan2.7-image",
      "wan2.6-t2i",
      "minimax-h3-image",
      "minimax-h3-image-highspeed",
      "ming-image-0.1-design",
      "ming-image-0.1-design-layer",
      "z-image-turbo",
    ],
    defaultImageModel: "qwen-image-2.0",
  },

  // 自定义厂商：协议复用内置适配器，Base URL / API Key / 模型由用户自己提供。
  custom: {
    id: "custom",
    label: "自定义配置",
    short: "自定义",
    defaultBaseUrl: "",
    defaultModel: "",
    defaultImageModel: "",
    auth: "bearer",
    docs: "",
    verified: false,
    custom: true,
    defaultProtocol: "openai",
    protocols: ["openai", "dashscope"],
    note:
      "连接兼容 OpenAI（Sora / gpt-image 风格）或 DashScope（通义万相 / 蚂蚁数科同款）的平台。选择接口协议并填写 Base URL、API Key，再到下方「自定义模型」里添加模型 ID 并声明能力。",
    models: {},
    imageModels: [],
  },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS);

// 每个适配器实际能表达哪些生成模式（内置模型的并集；wan 的通用 DashScope 适配器
// 现在也支持参考素材，即使内置的 Wan 2.7 模型没有 reference）。自定义模型只能声明
// 适配器能表达的模式，避免"配置里支持了、发请求时却被静默忽略"。
const MODE_SUPPORT_OVERRIDES = {
  wan: ["text", "keyframe", "reference"],
};
for (const [id, meta] of Object.entries(PROVIDERS)) {
  meta.supportedModes =
    MODE_SUPPORT_OVERRIDES[id] ||
    [...new Set(Object.values(meta.models).flatMap((m) => m.modes))];
}

// 兼容旧代码：默认厂商的模型能力表
export const CAPABILITIES = PROVIDERS.agnes.models;

// 某个厂商的自定义模型声明（数组，同名时覆盖内置能力）
export function customModelsFor(cfg = {}, providerId = "agnes") {
  const list = cfg?.customModels?.[providerId];
  return Array.isArray(list) ? list : [];
}

// 内置能力表 + 用户自定义模型（同名后者优先）。所有校验/前端展示都走这一份。
export function capabilitiesFor(providerId = "agnes", cfg = null) {
  const out = { ...(PROVIDERS[providerId]?.models || {}) };
  if (cfg)
    for (const model of customModelsFor(cfg, providerId))
      if (model && model.id && model.kind !== "image") out[model.id] = model;
  return out;
}

export function imageModelsFor(providerId = "agnes", cfg = null) {
  const out = [...(PROVIDERS[providerId]?.imageModels || [])];
  if (cfg)
    for (const model of customModelsFor(cfg, providerId))
      if (model?.kind === "image" && !out.includes(model.id)) out.push(model.id);
  return out;
}

// 解析某个厂商的最终配置：环境变量 > providers[id] > 旧版顶层字段 > 默认值
export function providerSettings(cfg = {}, id = "agnes") {
  const meta = PROVIDERS[id];
  if (!meta)
    return { apiKey: "", baseUrl: "", model: "", secretKey: "", imageModel: "", protocol: "" };
  const stored = cfg.providers?.[id] || {};
  const legacy = id === "agnes" ? cfg : {};
  const envKey = process.env[id.toUpperCase() + "_API_KEY"];
  const envBase = process.env[id.toUpperCase() + "_BASE_URL"];
  const envModel = process.env[id.toUpperCase() + "_MODEL"];
  const envImageModel = process.env[id.toUpperCase() + "_IMAGE_MODEL"];
  const envSecret = process.env[id.toUpperCase() + "_SECRET_KEY"];
  const envProtocol = meta.custom ? process.env[id.toUpperCase() + "_PROTOCOL"] : "";
  // 百炼常用 DASHSCOPE_* 变量；同时保留通用的 WAN_* 变量
  const aliasKey = id === "wan" ? process.env.DASHSCOPE_API_KEY : "";
  const aliasBase = id === "wan" ? process.env.DASHSCOPE_BASE_URL : "";
  const agnesKey = id === "agnes" ? process.env.AGNES_API_KEY : "";
  const agnesBase = id === "agnes" ? process.env.AGNES_BASE_URL : "";
  const agnesModel = id === "agnes" ? process.env.AGNES_MODEL : "";
  const agnesImage = id === "agnes" ? process.env.AGNES_IMAGE_MODEL : "";
  return {
    apiKey:
      (id === "kling" ? process.env.KLING_ACCESS_KEY : "") ||
      envKey ||
      agnesKey ||
      aliasKey ||
      stored.apiKey ||
      legacy.apiKey ||
      "",
    secretKey: envSecret || (id === "kling" ? process.env.KLING_SECRET_KEY : "") || stored.secretKey || "",
    baseUrl:
      envBase || agnesBase || aliasBase || stored.baseUrl || legacy.baseUrl || meta.defaultBaseUrl || "",
    model: envModel || agnesModel || stored.model || legacy.model || meta.defaultModel || "",
    imageModel:
      envImageModel ||
      agnesImage ||
      stored.imageModel ||
      legacy.imageModel ||
      meta.defaultImageModel ||
      "",
    protocol: meta.custom
      ? envProtocol || stored.protocol || meta.defaultProtocol || "openai"
      : "",
  };
}

// 某些厂商（自定义配置）的实际协议记录在配置里：可声明的生成模式随协议变化，
// 避免把 OpenAI 协议不支持的 reference 模式交给适配器后静默丢弃。
export function supportedModesFor(providerId = "agnes", cfg = null) {
  const meta = PROVIDERS[providerId];
  if (!meta) return [];
  if (meta.custom) {
    const protocol =
      providerSettings(cfg || {}, providerId).protocol ||
      meta.defaultProtocol ||
      "openai";
    return protocol === "dashscope"
      ? ["text", "keyframe", "reference"]
      : ["text", "keyframe"];
  }
  return meta.supportedModes || ["text"];
}

export function activeProviderId(cfg = {}) {
  const id = process.env.CINE_PROVIDER || cfg.provider || "agnes";
  return PROVIDERS[id] ? id : "agnes";
}

const invalid = (message) => Object.assign(new Error(message), { status: 400 });

function pickProvider(input, defaults) {
  const d = typeof defaults === "string" ? { model: defaults } : defaults || {};
  const providerId = input.provider || d.provider || "agnes";
  const meta = PROVIDERS[providerId];
  if (!meta) throw invalid(`未知的厂商配置：${providerId}`);
  return { meta, providerId, defaults: d };
}

// 自定义模型是一份「用户声明的能力表」：这里只做结构/范围校验，不探测上游。
// 同名内置模型会被覆盖（内置能力表仍需保留给删除自定义后回退）。
const CUSTOM_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;
const CUSTOM_MODEL_MODES = ["text", "keyframe", "reference"];

export function normalizeCustomModel(providerId, input = {}, cfg = null) {
  const meta = PROVIDERS[providerId];
  if (!meta) throw invalid(`未知的厂商配置：${providerId}`);
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw invalid("自定义模型参数无效");
  const id = String(input.id || "").trim();
  if (!CUSTOM_MODEL_ID.test(id))
    throw invalid("模型 ID 须为 1–80 位，以字母或数字开头，只能包含字母、数字和 . _ : / @ + -");
  const label = String(input.label || id).trim().slice(0, 60) || id;

  if (input.kind === "image") {
    if (!(meta.imageModels || []).length && !meta.custom)
      throw invalid(`${meta.label} 的适配器暂未接入图片生成，不能添加图片模型`);
    return { id, kind: "image", label };
  }

  const modes = [
    ...new Set(
      (Array.isArray(input.modes) ? input.modes : ["text"])
        .map((m) => String(m).trim())
        .filter(Boolean),
    ),
  ];
  if (!modes.length) throw invalid("请至少选择一种生成模式");
  const badMode = modes.find((m) => !CUSTOM_MODEL_MODES.includes(m));
  if (badMode) throw invalid(`不支持的生成模式：${badMode}`);
  const supportedModes = supportedModesFor(providerId, cfg);
  const unsupportedMode = modes.find((m) => !supportedModes.includes(m));
  if (unsupportedMode)
    throw invalid(
      `${meta.label} 的适配器不支持「${unsupportedMode}」模式（支持：${supportedModes.join(" / ")}）`,
    );

  const sizes = [
    ...new Set(
      (Array.isArray(input.sizes) ? input.sizes : [])
        .map((s) => String(s).trim())
        .filter(Boolean),
    ),
  ];
  if (!sizes.length) throw invalid("请至少填写一个分辨率，例如 720P");
  if (sizes.length > 12) throw invalid("分辨率最多 12 个");
  const badSize = sizes.find((s) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,15}$/.test(s));
  if (badSize) throw invalid(`分辨率格式无效：${badSize}`);

  const seconds = [
    ...new Set(
      (Array.isArray(input.seconds) ? input.seconds : []).map((s) => Number(s)),
    ),
  ];
  if (!seconds.length) throw invalid("请至少填写一个时长（秒）");
  if (seconds.length > 500) throw invalid("时长选项过多");
  if (seconds.some((s) => !Number.isInteger(s) || s < 1 || s > 600))
    throw invalid("时长须为 1–600 的整数（秒）");
  seconds.sort((a, b) => a - b);

  const ratios = [
    ...new Set(
      (Array.isArray(input.aspectRatios) && input.aspectRatios.length
        ? input.aspectRatios
        : RATIOS
      ).map((r) => String(r)),
    ),
  ];
  const badRatio = ratios.find((r) => !RATIOS.includes(r));
  if (badRatio)
    throw invalid(`不支持的画幅：${badRatio}（可用：${RATIOS.join(" / ")}）`);

  const limits = {};
  for (const field of ["maxImages", "maxAudios", "maxVideos"]) {
    const n = input[field] === undefined ? 0 : Number(input[field]);
    if (!Number.isInteger(n) || n < 0 || n > 200)
      throw invalid(`参考素材上限须为 0–200 的整数（${field}）`);
    limits[field] = n;
  }
  if (
    modes.includes("reference") &&
    limits.maxImages + limits.maxAudios + limits.maxVideos === 0
  )
    throw invalid("参考模式需要至少允许一种参考素材（图片/音频/视频上限不能都为 0）");

  let priceCents = null;
  if (
    input.priceCents &&
    typeof input.priceCents === "object" &&
    !Array.isArray(input.priceCents)
  ) {
    const rate = {};
    for (const [size, value] of Object.entries(input.priceCents)) {
      if (!sizes.includes(size)) continue;
      const cents = Number(value);
      if (!Number.isFinite(cents) || cents < 0) throw invalid("参考单价须为非负数");
      rate[size] = Math.round(cents);
    }
    if (Object.keys(rate).length) priceCents = rate;
  }

  return {
    id,
    kind: "video",
    label,
    modes,
    sizes,
    seconds: seconds.map(String),
    aspectRatios: ratios,
    ...limits,
    supportsSeed: !!input.supportsSeed,
    requiresFirstFrame: !!input.requiresFirstFrame,
    priceCents,
  };
}

export function validateVideo(input, defaults = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw invalid("无效生成请求");
  const { meta, providerId, defaults: d } = pickProvider(input, defaults);
  const model = input.model || d.model || meta.defaultModel;
  const capsMap =
    d.capabilities && typeof d.capabilities === "object"
      ? d.capabilities
      : meta.models;
  const caps = capsMap[model];
  if (!caps)
    throw invalid(
      `${meta.label} 不支持模型「${model}」，可用：${Object.keys(capsMap).join(" / ")}`,
    );
  const mode = input.mode || "text";
  if (!caps.modes.includes(mode))
    throw invalid(
      `${meta.label} 的 ${model} 不支持「${mode}」模式（支持：${caps.modes.join(" / ")}）`,
    );
  const seconds = String(input.seconds || (caps.seconds.includes("5") ? "5" : caps.seconds[0]));
  if (!caps.seconds.includes(seconds))
    throw invalid(`${model} 时长须为 ${caps.seconds.join(" / ")} 秒`);
  const size = input.size || caps.sizes[0];
  if (!caps.sizes.includes(size))
    throw invalid(`${model} 支持分辨率 ${caps.sizes.join(" / ")}`);
  const aspect_ratio = input.aspect_ratio || caps.aspectRatios[0];
  if (!caps.aspectRatios.includes(aspect_ratio))
    throw invalid(`${model} 支持画幅 ${caps.aspectRatios.join(" / ")}`);

  const body = {
    provider: providerId,
    model,
    prompt: String(input.prompt || "").trim(),
    mode,
    seconds,
    size,
    aspect_ratio,
    n: 1,
  };
  if (!body.prompt || body.prompt.length > 30000)
    throw invalid("画面描述不能为空或超过 30000 字符");

  for (const field of ["first_frame", "last_frame"])
    if (input[field]) body[field] = input[field];
  for (const field of ["images", "audios", "videos"]) {
    if (input[field] !== undefined && !Array.isArray(input[field]))
      throw invalid(`${field} 必须是数组`);
    if (input[field]?.length) body[field] = input[field];
  }
  if (body.mode === "text" && (body.first_frame || body.last_frame || body.images || body.audios || body.videos))
    throw invalid("文生模式不能携带参考素材");
  if (body.mode === "keyframe") {
    if (!body.first_frame && !body.last_frame)
      throw invalid("关键帧模式需要首帧或尾帧");
    if (body.images || body.audios || body.videos)
      throw invalid("关键帧模式不能同时携带参考列表");
    if (caps.requiresFirstFrame && !body.first_frame)
      throw invalid(`${meta.label} 的关键帧模式需要首帧图`);
  }
  if (body.mode === "reference" && (!body.images && !body.audios && !body.videos))
    throw invalid("参考模式需要素材列表");

  for (const [field, cap] of [
    ["images", caps.maxImages || 0],
    ["audios", caps.maxAudios || 0],
    ["videos", caps.maxVideos || 0],
  ])
    if ((body[field]?.length || 0) > cap) throw invalid(`${field} 最多 ${cap} 个`);

  for (const video of body.videos || [])
    if (
      !video ||
      typeof video.url !== "string" ||
      (video.start_seconds !== undefined &&
        (!Number.isFinite(video.start_seconds) || video.start_seconds < 0))
    )
      throw invalid("参考视频参数无效");

  if (input.seed !== undefined) {
    if (!Number.isSafeInteger(input.seed)) throw invalid("随机种子须为整数");
    if (caps.supportsSeed) body.seed = input.seed;
  }
  if (input.n !== undefined && input.n !== 1) throw invalid("每次任务只支持一个输出");
  return body;
}

export function validateImage(input, defaults = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw invalid("无效图片请求");
  const d = typeof defaults === "string" ? { model: defaults } : defaults || {};
  const providerId = input.provider || d.provider || "agnes";
  const meta = PROVIDERS[providerId];
  if (!meta) throw invalid(`未知的厂商配置：${providerId}`);
  const imageModels = Array.isArray(d.imageModels)
    ? d.imageModels
    : meta.imageModels || [];
  if (!imageModels.length)
    throw invalid(
      meta.custom
        ? "自定义配置尚未添加图片模型，请在设置 → 自定义模型里添加图片模型"
        : `${meta.label} 暂未接入图片生成，请切换到 Agnes、OpenAI 或蚂蚁数科 MaaS`,
    );
  const model = input.model || d.model || meta.defaultImageModel;
  if (!imageModels.includes(model))
    throw invalid(`${meta.label} 不支持图片模型「${model}」`);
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
  if (images.length && providerId === "openai")
    throw invalid("OpenAI 图片暂不支持参考图（图生图），请切换到 Agnes");
  if (images.length && meta.custom && (d.protocol || "openai") !== "dashscope")
    throw invalid(
      "自定义配置的 OpenAI 兼容协议不支持参考图（图生图）；如需图生图请把接口协议改为 DashScope 兼容",
    );
  return { provider: providerId, model, prompt, size, images };
}

export function estimateVideo(body, cfg = null) {
  const caps = cfg
    ? capabilitiesFor(body.provider || "agnes", cfg)[body.model]
    : PROVIDERS[body.provider || "agnes"]?.models?.[body.model];
  const rate = caps?.priceCents?.[body.size];
  return rate === undefined || body.videos?.length
    ? null
    : rate * Number(body.seconds) + Math.max(0, (body.images?.length || 0) - 5) * 3;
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

// ---------------------------------------------------------------------------
// 适配器
// ---------------------------------------------------------------------------
const trimBase = (v) => String(v || "").replace(/\/+$/, "");

class BaseAdapter {
  constructor({ id, getConfig, media, allowPrivate = false }) {
    Object.assign(this, { id, getConfig, media, allowPrivate });
    this.meta = PROVIDERS[id];
  }
  config() {
    return providerSettings(this.getConfig(), this.id);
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
        (known.bytes >= 15 * 1024 * 1024 || known.duration < 2 || known.duration > 12)
      )
        throw invalid("参考音频须小于 15 MB，时长为 2–12 秒");
      if (
        known &&
        kind === "video" &&
        (known.bytes >= 50 * 1024 * 1024 || known.duration < 2 || known.duration > 12)
      )
        throw invalid("参考视频须小于 50 MB，时长为 2–12 秒");
      if (known) checked.push(known);
      if (known && kind === "video") {
        const [num, den] = String(known.fps || "0/1").split("/").map(Number);
        if (num / den < 24 || num / den > 60) throw invalid("参考视频帧率须为 24–60 FPS");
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
          body[field].map((u) => convert(u, field === "images" ? "image" : "audio")),
        );
    if (body.videos)
      body.videos = await Promise.all(
        body.videos.map(async (v) => ({ ...v, url: await convert(v.url, "video") })),
      );
    if (
      checked.filter((a) => a.kind === "image").reduce((n, a) => n + a.bytes, 0) >=
      50 * 1024 * 1024
    )
      throw invalid("参考图片总大小须小于 50 MB");
    if (checked.filter((a) => a.kind === "audio").reduce((n, a) => n + a.duration, 0) > 12)
      throw invalid("参考音频总时长不得超过 12 秒");
    return body;
  }
  authHeaders() {
    const cfg = this.config();
    if (!cfg.apiKey)
      throw Object.assign(new Error(`请在设置中配置 ${this.meta.label} 的 API Key`), {
        status: 401,
        definitelyRejected: true,
      });
    return { Authorization: `Bearer ${cfg.apiKey}` };
  }
  async call(url, { method = "GET", body, headers = {}, timeout = 60000, raw = false } = {}) {
    if (!this.allowPrivate && new URL(url).protocol !== "https:")
      throw Object.assign(new Error("生成服务连接必须使用 HTTPS"), {
        status: 400,
        definitelyRejected: true,
      });
    await resolvePublic(url, { allowPrivate: this.allowPrivate });
    const response = await safeFetch(url, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
      redirects: 0,
      timeout,
      maxBytes: 48 * 1024 * 1024,
      allowPrivate: this.allowPrivate,
    });
    if (raw) return response;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw Object.assign(
        new Error(
          data?.error?.message ||
            data?.message ||
            data?.msg ||
            data?.error?.code ||
            `生成服务响应 HTTP ${response.status}`,
        ),
        {
          status: response.status,
          definitelyRejected:
            response.status >= 400 && response.status < 500 && response.status !== 408,
          retryAfter: Number(response.headers.get("retry-after")) || 0,
        },
      );
    }
    if (!data || typeof data !== "object")
      throw new Error("生成服务返回了无效响应，受理结果待确认");
    return data;
  }
  async fetchBinary(url, { maxBytes = 32 * 1024 * 1024, headers = {} } = {}) {
    const res = await safeFetch(url, {
      headers,
      allowPrivate: this.allowPrivate,
      maxBytes,
      redirects: 2,
    });
    if (!res.ok) throw new Error(`参考素材下载失败（HTTP ${res.status}）`);
    return Buffer.from(await res.arrayBuffer());
  }
  async createVideo() {
    throw invalid(`${this.meta.label} 暂不支持视频生成`);
  }
  async query() {
    throw invalid(`${this.meta.label} 暂不支持任务查询`);
  }
  async createImage() {
    throw invalid(`${this.meta.label} 暂未接入图片生成`);
  }
  outputHeaders() {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Agnes（原有实现）
// ---------------------------------------------------------------------------
class AgnesAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "agnes" });
  }
  createVideo(body, baseUrl) {
    return this.call(trimBase(baseUrl || this.config().baseUrl) + "/videos", {
      method: "POST",
      headers: this.authHeaders(),
      body,
      timeout: 90000,
    });
  }
  query(upstreamId, model, baseUrl) {
    const base = trimBase(baseUrl || this.config().baseUrl).replace(/\/v1$/, "");
    return this.call(
      base + "/agnesapi?" + new URLSearchParams({ video_id: upstreamId, model_name: model }),
      { headers: this.authHeaders() },
    );
  }
  createImage(body, baseUrl) {
    const { images, ...rest } = body;
    return this.call(trimBase(baseUrl || this.config().baseUrl) + "/images/generations", {
      method: "POST",
      headers: this.authHeaders(),
      body: {
        ...rest,
        extra_body: { response_format: "url", ...(images?.length ? { image: images } : {}) },
      },
      timeout: 300000,
    });
  }
}

// ---------------------------------------------------------------------------
// OpenAI Sora / gpt-image-1
// ---------------------------------------------------------------------------
class OpenAIAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "openai" });
  }
  size(payload) {
    const portrait = payload.aspect_ratio === "9:16";
    if (payload.size === "1080P") return portrait ? "1024x1792" : "1792x1024";
    return portrait ? "720x1280" : "1280x720";
  }
  async createVideo(payload) {
    const cfg = this.config();
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      size: this.size(payload),
      seconds: String(payload.seconds),
    };
    if (payload.first_frame) body.input_reference = { image_url: payload.first_frame };
    const data = await this.call(trimBase(cfg.baseUrl) + "/videos", {
      method: "POST",
      headers: this.authHeaders(),
      body,
      timeout: 120000,
    });
    return { video_id: data.id };
  }
  async query(upstreamId, model) {
    const cfg = this.config();
    const data = await this.call(trimBase(cfg.baseUrl) + "/videos/" + encodeURIComponent(upstreamId), {
      headers: this.authHeaders(),
    });
    const status = String(data.status || "").toLowerCase();
    if (["completed", "succeeded", "success", "done"].includes(status))
      return {
        status: "completed",
        progress: 99,
        url: trimBase(cfg.baseUrl) + "/videos/" + encodeURIComponent(upstreamId) + "/content",
      };
    if (["failed", "error", "cancelled", "canceled"].includes(status))
      return {
        status: "failed",
        progress: 0,
        error: data.error?.message || "OpenAI 视频任务失败",
      };
    return { status: "in_progress", progress: Number(data.progress) || 0 };
  }
  outputHeaders(job) {
    if (job?.provider !== "openai") return {};
    const key = providerSettings(this.getConfig(), "openai").apiKey;
    return key ? { Authorization: `Bearer ${key}` } : {};
  }
  async createImage(body) {
    const cfg = this.config();
    const map = {
      "1024x1024": "1024x1024",
      "1024x768": "1536x1024",
      "768x1024": "1024x1536",
    };
    const data = await this.call(trimBase(cfg.baseUrl) + "/images/generations", {
      method: "POST",
      headers: this.authHeaders(),
      body: {
        model: body.model,
        prompt: body.prompt,
        size: map[body.size] || "1024x1024",
        n: 1,
      },
      timeout: 300000,
    });
    return { data: data.data || [] };
  }
}

// ---------------------------------------------------------------------------
// 可灵 Kling（Access Key + Secret Key 现签 JWT）
// ---------------------------------------------------------------------------
function klingToken(cfg) {
  if (!cfg.apiKey || !cfg.secretKey)
    throw Object.assign(new Error("可灵需要 Access Key 和 Secret Key"), {
      status: 401,
      definitelyRejected: true,
    });
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = enc({ alg: "HS256", typ: "JWT" });
  const body = enc({ iss: cfg.apiKey, exp: now + 1800, nbf: now - 5 });
  const sig = crypto.createHmac("sha256", cfg.secretKey).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

class KlingAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "kling" });
  }
  headers() {
    return { Authorization: `Bearer ${klingToken(this.config())}` };
  }
  endpoint(mode) {
    return mode === "keyframe" ? "/v1/videos/image2video" : "/v1/videos/text2video";
  }
  async createVideo(payload) {
    const cfg = this.config();
    const body = {
      model_name: payload.model,
      prompt: payload.prompt,
      duration: String(payload.seconds),
      aspect_ratio: payload.aspect_ratio,
      mode: payload.size === "1080P" ? "pro" : "std",
    };
    if (payload.first_frame) body.image = payload.first_frame;
    if (payload.last_frame) body.image_tail = payload.last_frame;
    const data = await this.call(trimBase(cfg.baseUrl) + this.endpoint(payload.mode), {
      method: "POST",
      headers: this.headers(),
      body,
      timeout: 120000,
    });
    const id = data?.data?.task_id || data?.task_id;
    if (!id) throw new Error("可灵未返回任务 ID");
    return { video_id: String(id) };
  }
  async query(upstreamId, model, baseUrl, platform, mode) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) +
        "/v1/videos/" +
        (mode === "keyframe" ? "image2video" : "text2video") +
        "/" +
        encodeURIComponent(upstreamId),
      { headers: this.headers() },
    );
    const status = String(data?.data?.task_status || "").toLowerCase();
    const url = data?.data?.task_result?.videos?.[0]?.url;
    if (status === "succeed") return { status: "completed", progress: 99, url };
    if (["failed", "error"].includes(status))
      return { status: "failed", error: data?.data?.task_status_msg || "可灵任务失败" };
    return { status: "in_progress", progress: status === "processing" ? 50 : 10 };
  }
}

// ---------------------------------------------------------------------------
// Runway
// ---------------------------------------------------------------------------
const RUNWAY_RATIO = {
  "16:9": { 720: "1280:720", 1080: "1920:1080" },
  "9:16": { 720: "720:1280", 1080: "1080:1920" },
  "1:1": { 720: "960:960", 1080: "1080:1080" },
  "4:3": { 720: "1104:832", 1080: "1440:1080" },
  "3:4": { 720: "832:1104", 1080: "1080:1440" },
  "21:9": { 720: "1584:672", 1080: "1920:816" },
};

class RunwayAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "runway" });
  }
  headers() {
    return { ...this.authHeaders(), "X-Runway-Version": "2024-11-06" };
  }
  ratio(payload) {
    const tier = payload.size === "1080P" ? 1080 : 720;
    return RUNWAY_RATIO[payload.aspect_ratio]?.[tier] || "1280:720";
  }
  async createVideo(payload) {
    const cfg = this.config();
    const base = trimBase(cfg.baseUrl);
    const path = payload.first_frame ? "/image_to_video" : "/text_to_video";
    const body = {
      model: payload.model,
      promptText: payload.prompt,
      ratio: this.ratio(payload),
      duration: Number(payload.seconds),
    };
    if (payload.first_frame) body.promptImage = payload.first_frame;
    const data = await this.call(base + path, {
      method: "POST",
      headers: this.headers(),
      body,
      timeout: 120000,
    });
    if (!data.id) throw new Error("Runway 未返回任务 ID");
    return { video_id: String(data.id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/tasks/" + encodeURIComponent(upstreamId),
      { headers: this.headers() },
    );
    const status = String(data.status || "").toUpperCase();
    if (status === "SUCCEEDED") {
      const url = Array.isArray(data.output) ? data.output[0] : data.output;
      return { status: "completed", progress: 99, url };
    }
    if (["FAILED", "CANCELLED"].includes(status))
      return { status: status === "FAILED" ? "failed" : "failed", error: data.failure || "Runway 任务失败" };
    return { status: "in_progress", progress: status === "RUNNING" ? 50 : 10 };
  }
}

// ---------------------------------------------------------------------------
// MiniMax 海螺
// ---------------------------------------------------------------------------
class MinimaxAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "minimax" });
  }
  headers() {
    return this.authHeaders();
  }
  async createVideo(payload) {
    const cfg = this.config();
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      duration: Number(payload.seconds),
      resolution: payload.size === "1080P" ? "1080P" : "720P",
      prompt_optimizer: false,
    };
    if (payload.first_frame) body.first_frame_image = payload.first_frame;
    if (payload.last_frame) body.last_frame_image = payload.last_frame;
    const data = await this.call(trimBase(cfg.baseUrl) + "/video_generation", {
      method: "POST",
      headers: this.headers(),
      body,
      timeout: 120000,
    });
    const id = data.task_id;
    if (!id) throw new Error(data?.base_resp?.status_msg || "MiniMax 未返回任务 ID");
    return { video_id: String(id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const base = trimBase(baseUrl || cfg.baseUrl);
    const data = await this.call(
      base + "/query/video_generation?" + new URLSearchParams({ task_id: upstreamId }),
      { headers: this.headers() },
    );
    const status = String(data.status || "").toLowerCase();
    if (["success", "succeeded", "completed"].includes(status)) {
      if (!data.file_id) return { status: "in_progress", progress: 95 };
      const file = await this.call(
        base + "/files/retrieve?" + new URLSearchParams({ file_id: data.file_id }),
        { headers: this.headers() },
      );
      return { status: "completed", progress: 99, url: file?.file?.download_url };
    }
    if (["fail", "failed"].includes(status))
      return { status: "failed", error: data?.base_resp?.status_msg || "MiniMax 任务失败" };
    return { status: "in_progress", progress: status === "processing" ? 50 : 10 };
  }
}

// ---------------------------------------------------------------------------
// Luma
// ---------------------------------------------------------------------------
class LumaAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "luma" });
  }
  async createVideo(payload) {
    const cfg = this.config();
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      aspect_ratio: payload.aspect_ratio,
      resolution: payload.size === "1080P" ? "1080p" : "720p",
      duration: payload.seconds + "s",
    };
    if (payload.first_frame || payload.last_frame) {
      body.keyframes = {};
      if (payload.first_frame) body.keyframes.frame0 = { type: "image", url: payload.first_frame };
      if (payload.last_frame) body.keyframes.frame1 = { type: "image", url: payload.last_frame };
    }
    const data = await this.call(trimBase(cfg.baseUrl) + "/generations", {
      method: "POST",
      headers: { ...this.authHeaders(), Accept: "application/json" },
      body,
      timeout: 120000,
    });
    if (!data.id) throw new Error("Luma 未返回任务 ID");
    return { video_id: String(data.id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/generations/" + encodeURIComponent(upstreamId),
      { headers: this.authHeaders() },
    );
    const state = String(data.state || "").toLowerCase();
    if (state === "completed")
      return { status: "completed", progress: 99, url: data?.assets?.video };
    if (state === "failed")
      return { status: "failed", error: data?.failure_reason || "Luma 任务失败" };
    return { status: "in_progress", progress: state === "dreaming" ? 50 : 10 };
  }
}

// ---------------------------------------------------------------------------
// Vidu
// ---------------------------------------------------------------------------
class ViduAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "vidu" });
  }
  async createVideo(payload) {
    const cfg = this.config();
    const base = trimBase(cfg.baseUrl);
    const keyframe = payload.mode === "keyframe";
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      duration: Number(payload.seconds),
      resolution: payload.size === "1080P" ? "1080p" : "720p",
      aspect_ratio: payload.aspect_ratio,
    };
    if (payload.seed !== undefined) body.seed = payload.seed;
    if (keyframe) {
      body.images = [payload.first_frame, payload.last_frame].filter(Boolean);
    }
    const data = await this.call(base + (keyframe ? "/img2video" : "/text2video"), {
      method: "POST",
      headers: this.authHeaders(),
      body,
      timeout: 120000,
    });
    if (!data.task_id) throw new Error("Vidu 未返回任务 ID");
    return { video_id: String(data.task_id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/tasks/" + encodeURIComponent(upstreamId) + "/creations",
      { headers: this.authHeaders() },
    );
    const state = String(data.state || "").toLowerCase();
    const url = data?.creations?.[0]?.url;
    if (["success", "succeeded", "completed"].includes(state))
      return { status: "completed", progress: 99, url };
    if (["failed", "error"].includes(state))
      return { status: "failed", error: data?.err_code || "Vidu 任务失败" };
    return { status: "in_progress", progress: 40 };
  }
}

// ---------------------------------------------------------------------------
// Google Veo（Gemini API）
// ---------------------------------------------------------------------------
class GoogleAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "google" });
  }
  headers() {
    const cfg = this.config();
    if (!cfg.apiKey)
      throw Object.assign(new Error("请在设置中配置 Google Gemini API Key"), {
        status: 401,
        definitelyRejected: true,
      });
    return { "x-goog-api-key": cfg.apiKey };
  }
  async createVideo(payload) {
    const cfg = this.config();
    const instance = { prompt: payload.prompt };
    if (payload.first_frame) {
      const bytes = await this.fetchBinary(payload.first_frame, {
        maxBytes: 20 * 1024 * 1024,
      });
      instance.image = {
        bytesBase64Encoded: bytes.toString("base64"),
        mimeType: "image/png",
      };
    }
    const body = {
      instances: [instance],
      parameters: {
        aspectRatio: payload.aspect_ratio,
        durationSeconds: Number(payload.seconds),
        resolution: payload.size === "1080P" ? "1080p" : "720p",
      },
    };
    const data = await this.call(
      trimBase(cfg.baseUrl) + `/models/${encodeURIComponent(payload.model)}:predictLongRunning`,
      { method: "POST", headers: this.headers(), body, timeout: 120000 },
    );
    if (!data.name) throw new Error("Veo 未返回 operation 名称");
    return { video_id: data.name };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/" + upstreamId.replace(/^\/+/, ""),
      { headers: this.headers() },
    );
    if (data.done) {
      if (data.error) return { status: "failed", error: data.error.message || "Veo 任务失败" };
      const uri =
        data?.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ||
        data?.response?.generatedVideos?.[0]?.video?.uri ||
        data?.response?.videos?.[0]?.uri;
      return { status: "completed", progress: 99, url: uri };
    }
    const progress = Number(data?.metadata?.progressPercent) || 40;
    return { status: "in_progress", progress };
  }
  outputHeaders(job) {
    if (job?.provider !== "google") return {};
    const key = providerSettings(this.getConfig(), "google").apiKey;
    return key ? { "x-goog-api-key": key } : {};
  }
}

// ---------------------------------------------------------------------------
// 火山方舟 · Seedance
// ---------------------------------------------------------------------------
const ARK_TOKEN = /<(Picture|Audio|Video)\s*(\d+)>/gi;
const ARK_TOKEN_LABELS = { Picture: "图片", Audio: "音频", Video: "视频" };

class ArkAdapter extends BaseAdapter {
  constructor(opts) {
    super({ ...opts, id: "ark" });
  }
  isV2(model) {
    return /seedance-2/i.test(String(model || ""));
  }
  supportsOmniTaskType(model) {
    return /seedance-2-[56]/i.test(String(model || ""));
  }
  prompt(payload) {
    if (!this.isV2(payload.model)) return payload.prompt;
    return String(payload.prompt || "").replace(ARK_TOKEN, (_, kind, n) => {
      const key = kind[0].toUpperCase() + kind.slice(1).toLowerCase();
      return `${ARK_TOKEN_LABELS[key]} ${n}`;
    });
  }
  flags(payload) {
    return [
      ` --resolution ${payload.size === "1080P" ? "1080p" : "720p"}`,
      ` --ratio ${payload.aspect_ratio}`,
      ` --duration ${payload.seconds}`,
    ].join("");
  }
  async createVideo(payload) {
    const cfg = this.config();
    const v2 = this.isV2(payload.model);
    const content = [{ type: "text", text: this.prompt(payload) }];
    if (payload.mode === "reference") {
      for (const url of payload.images || [])
        content.push({
          type: "image_url",
          image_url: { url },
          role: "reference_image",
        });
      for (const video of payload.videos || [])
        content.push({
          type: "video_url",
          video_url: { url: video.url },
          role: "reference_video",
        });
      for (const url of payload.audios || [])
        content.push({
          type: "audio_url",
          audio_url: { url },
          role: "reference_audio",
        });
    } else {
      if (payload.first_frame) {
        content.push({
          type: "image_url",
          image_url: { url: payload.first_frame },
          role: "first_frame",
        });
      }
      if (payload.last_frame) {
        content.push({
          type: "image_url",
          image_url: { url: payload.last_frame },
          role: "last_frame",
        });
      }
    }
    const body = { model: payload.model, content };
    if (v2) {
      const hasRefVideo =
        payload.mode === "reference" && (payload.videos?.length || 0) > 0;
      body.resolution = String(payload.size || "720P").toLowerCase();
      body.ratio =
        payload.mode === "keyframe" || hasRefVideo
          ? "adaptive"
          : payload.aspect_ratio;
      body.duration = hasRefVideo ? -1 : Number(payload.seconds);
      body.generate_audio = true;
      body.watermark = false;
      if (payload.seed !== undefined) body.seed = payload.seed;
      if (
        payload.mode === "reference" &&
        this.supportsOmniTaskType(payload.model)
      )
        body.omni_reference_task_type = "auto";
    } else {
      // 1.x 仍使用官方兼容的文本参数后缀
      body.content[0].text += this.flags(payload);
    }
    const data = await this.call(trimBase(cfg.baseUrl) + "/contents/generations/tasks", {
      method: "POST",
      headers: this.authHeaders(),
      body,
      timeout: 120000,
    });
    const id = data.id || data.task_id;
    if (!id) throw new Error("方舟未返回任务 ID");
    return { video_id: String(id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/contents/generations/tasks/" + encodeURIComponent(upstreamId),
      { headers: this.authHeaders() },
    );
    const status = String(data.status || "").toLowerCase();
    if (["succeeded", "success", "completed"].includes(status))
      return { status: "completed", progress: 99, url: data?.content?.video_url };
    if (["failed", "cancelled", "canceled"].includes(status))
      return { status: "failed", error: data?.error?.message || "方舟任务失败" };
    return { status: "in_progress", progress: status === "running" ? 50 : 10 };
  }
}

// ---------------------------------------------------------------------------
// DashScope 兼容视频协议：阿里云百炼 Wan 与蚂蚁数科 MaaS 共用
//   POST {base}/services/aigc/video-generation/video-synthesis
//   GET  {base}/tasks/{task_id}
// 模式不再从模型名里的 -i2v 猜测，而是由已经过能力表校验的 payload.mode 决定。
// ---------------------------------------------------------------------------
const DASHSCOPE_TOKEN = /<(Picture|Audio|Video)\s*(\d+)>/gi;
const DASHSCOPE_TOKEN_LABELS = { Picture: "图", Audio: "音频", Video: "视频" };
const DASHSCOPE_WAN_LABELS = { Picture: "图片", Audio: "音频", Video: "视频" };

class DashScopeAdapter extends BaseAdapter {
  prompt(payload) {
    if (payload.mode !== "reference") return payload.prompt;
    const labels = this.id === "wan" ? DASHSCOPE_WAN_LABELS : DASHSCOPE_TOKEN_LABELS;
    return String(payload.prompt || "").replace(
      DASHSCOPE_TOKEN,
      (_, kind, n) => `${labels[kind[0].toUpperCase() + kind.slice(1).toLowerCase()]} ${n}`,
    );
  }
  videoBody(payload) {
    const parameters = {
      resolution: payload.size,
      duration: Number(payload.seconds),
    };
    if (this.id === "wan") {
      parameters.prompt_extend = false;
      parameters.watermark = false;
    } else if (this.id === "antmaas" && /^happywan/i.test(payload.model)) {
      // HappyWan 文档要求文生/图生任务必须为 auto；参考任务也由 auto 自动路由。
      // 其它 Ant 模型（按模型名区分 t2v/i2v/r2v、或按 media 自动路由）不需要这个字段。
      parameters.reference_task_type = "auto";
    }
    if (payload.mode === "text" || payload.mode === "reference")
      parameters.ratio = payload.aspect_ratio;
    if (payload.seed !== undefined) parameters.seed = payload.seed;

    const input = { prompt: this.prompt(payload) };
    if (payload.mode === "keyframe") {
      const media = [];
      if (payload.first_frame)
        media.push({ type: "first_frame", url: payload.first_frame });
      if (payload.last_frame)
        media.push({ type: "last_frame", url: payload.last_frame });
      if (!media.length) throw invalid("关键帧模式需要首帧或尾帧图片");
      input.media = media;
    } else if (payload.mode === "reference") {
      input.media = [
        ...(payload.images || []).map((url) => ({
          type: "reference_image",
          url,
        })),
        ...(payload.videos || []).map((video) => ({
          type: "reference_video",
          url: video.url,
        })),
        ...(payload.audios || []).map((url) => ({
          type: "reference_audio",
          url,
        })),
      ];
    }
    return { model: payload.model, input, parameters };
  }
  async createVideo(payload) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(cfg.baseUrl) + "/services/aigc/video-generation/video-synthesis",
      {
        method: "POST",
        headers: { ...this.authHeaders(), "X-DashScope-Async": "enable" },
        body: this.videoBody(payload),
        timeout: 120000,
      },
    );
    const id = data?.output?.task_id || data?.task_id;
    if (!id)
      throw new Error(data?.message || data?.code || `${this.meta.label} 未返回任务 ID`);
    return { video_id: String(id) };
  }
  async query(upstreamId, model, baseUrl) {
    const cfg = this.config();
    const data = await this.call(
      trimBase(baseUrl || cfg.baseUrl) + "/tasks/" + encodeURIComponent(upstreamId),
      { headers: this.authHeaders() },
    );
    const out = data?.output || {};
    const status = String(out.task_status || data?.task_status || "").toUpperCase();
    if (status === "SUCCEEDED")
      return { status: "completed", progress: 99, url: out.video_url || out.url };
    if (["FAILED", "CANCELED", "UNKNOWN"].includes(status))
      return {
        status: "failed",
        error: out.message || data?.message || `${this.meta.label} 任务失败`,
      };
    return { status: "in_progress", progress: status === "RUNNING" ? 50 : 10 };
  }
  // DashScope 多模态图像生成（同步）。部分厂商的图片模型只暴露该协议，
  // 另一些模型同时提供 OpenAI 兼容的 /images/generations，由子类决定走哪条。
  async createImage(payload) {
    const cfg = this.config();
    const content = [
      ...(payload.images || []).map((url) => ({ image: url })),
      { text: payload.prompt },
    ];
    const data = await this.call(
      trimBase(cfg.baseUrl) + "/services/aigc/multimodal-generation/generation",
      {
        method: "POST",
        headers: this.authHeaders(),
        body: {
          model: payload.model,
          input: { messages: [{ role: "user", content }] },
          parameters: {
            size: String(payload.size || "1024x1024").replace("x", "*"),
            n: 1,
          },
        },
        timeout: 600000,
      },
    );
    const items = data?.output?.choices?.[0]?.message?.content || [];
    const url = items.find((item) => item && typeof item.image === "string")?.image;
    if (!url) throw new Error(`${this.meta.label} 未返回图片结果`);
    return { data: [{ url }] };
  }
}

class WanAdapter extends DashScopeAdapter {
  constructor(opts) {
    super({ ...opts, id: "wan" });
  }
}

class AntMaaSAdapter extends DashScopeAdapter {
  constructor(opts) {
    super({ ...opts, id: "antmaas" });
  }
  // 蚂蚁数科 MaaS 的图片模型多数提供 OpenAI 兼容的 /v1/images/generations；
  // 视频接口的默认 Base URL 以 /api/v1 结尾，图片接口需要换成 /v1。
  imageBase(baseUrl) {
    const base = trimBase(baseUrl || this.config().baseUrl);
    return /\/api\/v1$/.test(base) ? base.slice(0, -"/api/v1".length) + "/v1" : base;
  }
  async createImage(payload) {
    // z-image-turbo 在模型目录里只声明了 DashScope 多模态协议。
    if (payload.model === "z-image-turbo") return super.createImage(payload);
    const cfg = this.config();
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      size: payload.size || "1024x1024",
      n: 1,
      response_format: "url",
    };
    if (payload.images?.length)
      body.image = payload.images.length === 1 ? payload.images[0] : payload.images;
    const data = await this.call(this.imageBase(cfg.baseUrl) + "/images/generations", {
      method: "POST",
      headers: this.authHeaders(),
      body,
      timeout: 600000,
    });
    if (Array.isArray(data?.data) && data.data.length) return data;
    // 个别模型/网关可能直接回 DashScope 多模态结构，同样归一成 data[].url。
    const items = data?.output?.choices?.[0]?.message?.content || [];
    const url = items.find((item) => item && typeof item.image === "string")?.image;
    if (url) return { data: [{ url }] };
    throw new Error(`${this.meta.label} 未返回图片结果`);
  }
}

// 自定义配置：按配置里选定的协议复用 OpenAI / DashScope 适配器，
// 但读写的是 custom 厂商自己的 Base URL / API Key / 模型配置。
class CustomOpenAIAdapter extends OpenAIAdapter {
  constructor(opts) {
    super(opts);
    this.id = "custom";
    this.meta = PROVIDERS.custom;
  }
  outputHeaders(job) {
    if (job?.provider !== "custom") return {};
    const key = providerSettings(this.getConfig(), "custom").apiKey;
    return key ? { Authorization: `Bearer ${key}` } : {};
  }
}

class CustomDashScopeAdapter extends DashScopeAdapter {
  constructor(opts) {
    super({ ...opts, id: "custom" });
  }
}

const ADAPTERS = {
  agnes: AgnesAdapter,
  openai: OpenAIAdapter,
  kling: KlingAdapter,
  runway: RunwayAdapter,
  minimax: MinimaxAdapter,
  luma: LumaAdapter,
  vidu: ViduAdapter,
  google: GoogleAdapter,
  ark: ArkAdapter,
  wan: WanAdapter,
  antmaas: AntMaaSAdapter,
};

export class ProviderRegistry {
  constructor({ getConfig, media, allowPrivate = false }) {
    this.getConfig = getConfig;
    this.media = media;
    this.allowPrivate = allowPrivate;
    this.options = { getConfig, media, allowPrivate };
    this.instances = {};
    for (const id of PROVIDER_IDS) {
      // custom 没有固定协议：adapter() 会按配置里的 protocol 选择下面两个实例。
      if (id === "custom") continue;
      this.instances[id] = new ADAPTERS[id](this.options);
    }
    this.customAdapters = {
      openai: new CustomOpenAIAdapter(this.options),
      dashscope: new CustomDashScopeAdapter(this.options),
    };
  }
  adapter(providerId) {
    const id = providerId || "agnes";
    if (id === "custom") {
      const protocol =
        providerSettings(this.getConfig(), "custom").protocol || "openai";
      return this.customAdapters[protocol === "dashscope" ? "dashscope" : "openai"];
    }
    const adapter = this.instances[id];
    if (!adapter)
      throw Object.assign(new Error(`未知的厂商配置：${providerId}`), { status: 400 });
    return adapter;
  }
  prepare(payload) {
    return this.adapter(payload.provider).prepare(payload);
  }
  createVideo(payload, baseUrl, providerId) {
    return this.adapter(providerId || payload.provider).createVideo(payload, baseUrl);
  }
  query(upstreamId, model, baseUrl, providerId, mode) {
    return this.adapter(providerId).query(upstreamId, model, baseUrl, providerId, mode);
  }
  createImage(payload, baseUrl, providerId) {
    return this.adapter(providerId || payload.provider).createImage(payload, baseUrl);
  }
  outputHeaders(job) {
    return this.adapter(job.provider || "agnes").outputHeaders(job);
  }
}
