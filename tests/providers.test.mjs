import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { temp, fixture, startServer, eventually } from "./helpers.mjs";

test("multiple providers: switch vendor, validate per-model capabilities, run and archive via provider adapter", async () => {
  const dir = await temp();
  const files = await fixture(dir);
  let app;
  let videoCreated = 0;
  let contentAuth = false;
  let imageCreated = 0;
  const mock = http.createServer(async (req, res) => {
    const url = req.url || "";
    if (req.method === "POST" && url === "/v1/videos") {
      videoCreated++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "video-1", status: "queued", progress: 0 }));
    } else if (req.method === "GET" && url === "/v1/videos/video-1") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "video-1", status: "completed", progress: 100 }));
    } else if (req.method === "GET" && url === "/v1/videos/video-1/content") {
      // OpenAI 的成片需要带 API Key 下载
      contentAuth = !!req.headers.authorization;
      res.setHeader("Content-Type", "video/mp4");
      res.end(await fs.readFile(files.video));
    } else if (req.method === "POST" && url === "/v1/images/generations") {
      imageCreated++;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: [{ b64_json: (await fs.readFile(files.image)).toString("base64") }],
        }),
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${mock.address().port}/v1`;
  const env = {
    OPENAI_API_KEY: "dummy-openai",
    OPENAI_BASE_URL: base,
    CINE_TEST_ALLOW_PRIVATE: "1",
  };
  try {
    app = await startServer(dir, env);
    // 默认厂商仍是 Agnes，且设置里列出了多个厂商
    let settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.provider, "agnes");
    assert.ok(settings.providers.length >= 8);
    assert.equal(settings.providers.find((p) => p.id === "openai").configured, true);
    assert.equal(settings.providers.find((p) => p.id === "kling").configured, false);

    // 切换到 OpenAI：模型列表与能力随之变化
    assert.equal((await app.request("/api/settings", { provider: "openai" })).status, 200);
    settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.provider, "openai");
    const models = await (await app.request("/api/models")).json();
    assert.equal(models.provider, "openai");
    assert.ok(models.models.includes("sora-2"));
    assert.equal(models.capabilities["sora-2"].modes.includes("reference"), false);
    assert.deepEqual(models.imageModels, ["gpt-image-1"]);

    // 模型与厂商不匹配必须明确报错
    const mismatch = await app.request("/api/videos", {
      provider: "openai",
      model: "agnes-video-2.5",
      prompt: "x",
      seconds: "8",
      size: "720P",
      aspect_ratio: "9:16",
    });
    assert.equal(mismatch.status, 400);
    assert.match((await mismatch.json()).error, /不支持模型/);

    // OpenAI 不支持 reference（参考素材）模式
    const badMode = await app.request("/api/videos", {
      provider: "openai",
      model: "sora-2",
      prompt: "x",
      seconds: "8",
      size: "720P",
      aspect_ratio: "9:16",
      mode: "reference",
      images: ["https://example.com/a.png"],
    });
    assert.equal(badMode.status, 400);
    assert.match((await badMode.json()).error, /不支持/);

    // 视频生成：提交 → 轮询 → 带鉴权下载 → 入库
    const created = await app.request("/api/videos", {
      provider: "openai",
      model: "sora-2",
      prompt: "a cat",
      seconds: "8",
      size: "720P",
      aspect_ratio: "9:16",
      mode: "text",
    });
    assert.equal(created.status, 202);
    const job = await created.json();
    const ready = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + job.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.equal(videoCreated, 1);
    assert.equal(contentAuth, true, "video content download must carry provider auth");
    assert.ok(ready.result.localUrl.startsWith("/videos/"));

    // 图片生成：OpenAI 返回 b64_json，同样走后台任务
    const img = await app.request("/api/images", {
      provider: "openai",
      model: "gpt-image-1",
      prompt: "a cat",
      size: "1024x1024",
    });
    assert.equal(img.status, 202);
    const imgJob = await img.json();
    const imgReady = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + imgJob.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.equal(imageCreated, 1);
    assert.ok(imgReady.result.localUrl.startsWith("/images/"));

    // 切回 Agnes，模型列表恢复
    assert.equal((await app.request("/api/settings", { provider: "agnes" })).status, 200);
    const back = await (await app.request("/api/models")).json();
    assert.equal(back.provider, "agnes");
    assert.ok(back.models.includes("agnes-video-2.5"));
  } finally {
    await app?.close();
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("provider validation rejects unknown vendors and mismatched image models", async () => {
  const { validateVideo, validateImage, PROVIDERS } = await import("../server/providers.js");
  assert.throws(
    () => validateVideo({ provider: "nope", model: "x", prompt: "x" }),
    /未知的厂商/,
  );
  assert.throws(
    () => validateVideo({ provider: "kling", model: "kling-v2-1", prompt: "x", seconds: "7" }),
    /时长须为/,
  );
  assert.throws(
    () => validateImage({ provider: "kling", model: "kling-v2-1", prompt: "x" }),
    /暂未接入图片生成/,
  );
  assert.equal(
    validateVideo({ provider: "luma", model: "ray-2", prompt: "x", seconds: "5", aspect_ratio: "9:16" }).provider,
    "luma",
  );
  // 每个厂商都至少声明了一个模型与默认 Base URL
  for (const meta of Object.values(PROVIDERS)) {
    assert.ok(meta.label);
    if (meta.custom) {
      // 自定义配置没有内置模型 / 默认地址：由用户在设置里填写并添加模型。
      assert.ok(meta.protocols.includes("openai"));
      assert.ok(meta.protocols.includes("dashscope"));
      continue;
    }
    assert.ok(meta.defaultBaseUrl.startsWith("https://"));
    assert.ok(Object.keys(meta.models).length > 0);
  }
});

test("Seedance 2.x and Wan 2.x: capabilities, request mapping and polling", async () => {
  const { ProviderRegistry, PROVIDERS, validateVideo } = await import(
    "../server/providers.js"
  );

  // 能力表：Seedance 2.6 已预置，Wan 2.7 t2v/i2v 分开
  assert.equal(PROVIDERS.ark.defaultModel, "doubao-seedance-2-5-260628");
  assert.ok(PROVIDERS.ark.models["doubao-seedance-2-6-261215"]);
  assert.ok(PROVIDERS.ark.models["doubao-seedance-2-6-flash-261215"]);
  assert.deepEqual(PROVIDERS.ark.models["doubao-seedance-2-5-260628"].modes, [
    "text",
    "keyframe",
    "reference",
  ]);
  assert.equal(PROVIDERS.ark.models["doubao-seedance-2-5-260628"].seconds.includes("30"), true);
  assert.ok(PROVIDERS.wan.models["wan2.7-t2v"]);
  assert.ok(PROVIDERS.wan.models["wan2.7-i2v-2026-04-25"]);
  assert.deepEqual(PROVIDERS.wan.models["wan2.7-t2v"].modes, ["text"]);
  assert.deepEqual(PROVIDERS.wan.models["wan2.7-i2v-2026-04-25"].modes, ["keyframe"]);

  // 校验：Seedance 30 秒全模态参考；Wan 的 t2v/i2v 模式不能混用
  const seedRef = validateVideo({
    provider: "ark",
    model: "doubao-seedance-2-6-261215",
    prompt: "<Picture 1> 参考 <Audio 1> 和 <Video 1>",
    seconds: "30",
    size: "1080P",
    aspect_ratio: "16:9",
    mode: "reference",
    images: ["https://example.com/a.png"],
    audios: ["https://example.com/a.mp3"],
    videos: [{ url: "https://example.com/a.mp4" }],
  });
  assert.equal(seedRef.seconds, "30");
  assert.throws(
    () =>
      validateVideo({
        provider: "wan",
        model: "wan2.7-t2v",
        prompt: "x",
        seconds: "5",
        size: "720P",
        aspect_ratio: "16:9",
        mode: "keyframe",
        first_frame: "https://example.com/a.png",
      }),
    /不支持/,
  );
  const wanImg = validateVideo({
    provider: "wan",
    model: "wan2.7-i2v-2026-04-25",
    prompt: "x",
    seconds: "5",
    size: "720P",
    aspect_ratio: "16:9",
    mode: "keyframe",
    first_frame: "https://example.com/a.png",
  });
  assert.equal(wanImg.mode, "keyframe");

  let lastBody;
  let lastUrl;
  let lastHeaders;
  const mock = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    lastUrl = req.url;
    lastHeaders = req.headers;
    const json = (value) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (req.method === "POST" && req.url === "/contents/generations/tasks") {
      lastBody = JSON.parse(raw || "{}");
      json({ id: "ark-task-1" });
    } else if (
      req.method === "GET" &&
      req.url === "/contents/generations/tasks/ark-task-1"
    ) {
      json({
        status: "succeeded",
        content: { video_url: "https://example.com/ark.mp4" },
      });
    } else if (
      req.method === "POST" &&
      req.url === "/api/v1/services/aigc/video-generation/video-synthesis"
    ) {
      lastBody = JSON.parse(raw || "{}");
      json({ output: { task_id: "wan-task-1", task_status: "PENDING" } });
    } else if (req.method === "GET" && req.url === "/api/v1/tasks/wan-task-1") {
      json({
        output: {
          task_id: "wan-task-1",
          task_status: "SUCCEEDED",
          video_url: "https://example.com/wan.mp4",
        },
      });
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${mock.address().port}`;

  const envKeys = [
    "ARK_API_KEY",
    "ARK_BASE_URL",
    "ARK_MODEL",
    "WAN_API_KEY",
    "WAN_BASE_URL",
    "WAN_MODEL",
    "DASHSCOPE_API_KEY",
    "DASHSCOPE_BASE_URL",
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  try {
    process.env.ARK_API_KEY = "dummy-ark";
    process.env.ARK_BASE_URL = origin;
    process.env.WAN_API_KEY = "dummy-wan";
    process.env.WAN_BASE_URL = origin + "/api/v1";

    const media = {
      find: () => undefined,
      localPath: (url) => url,
      ingest: async (url) => ({
        kind: "image",
        localUrl: url,
        bytes: 1024,
        width: 512,
        height: 512,
        duration: 5,
        fps: "30/1",
      }),
      download: async (url, { kind }) => ({
        kind,
        localUrl: url,
        bytes: 1024,
        width: 512,
        height: 512,
        duration: 5,
        fps: "30/1",
      }),
      reference: async (url) => url,
    };
    const registry = new ProviderRegistry({
      getConfig: () => ({}),
      media,
      allowPrivate: true,
    });

    // Seedance 2.6 全模态参考：提示词标签转换、参考素材 role、ratio/duration 自适应
    const prepared = await registry.prepare({
      provider: "ark",
      model: "doubao-seedance-2-6-261215",
      mode: "reference",
      prompt: "<Picture 1> 参考 <Audio 1> 和 <Video 1>",
      seconds: "30",
      size: "1080P",
      aspect_ratio: "16:9",
      images: [`${origin}/a.png`],
      audios: [`${origin}/a.mp3`],
      videos: [{ url: `${origin}/a.mp4` }],
    });
    const created = await registry.createVideo(prepared, undefined, "ark");
    assert.equal(created.video_id, "ark-task-1");
    assert.equal(lastUrl, "/contents/generations/tasks");
    assert.equal(lastHeaders.authorization, "Bearer dummy-ark");
    assert.equal(lastBody.model, "doubao-seedance-2-6-261215");
    assert.equal(lastBody.resolution, "1080p");
    assert.equal(lastBody.ratio, "adaptive");
    assert.equal(lastBody.duration, -1);
    assert.equal(lastBody.generate_audio, true);
    assert.equal(lastBody.watermark, false);
    assert.equal(lastBody.omni_reference_task_type, "auto");
    assert.match(lastBody.content[0].text, /图片 1/);
    assert.match(lastBody.content[0].text, /音频 1/);
    assert.match(lastBody.content[0].text, /视频 1/);
    assert.doesNotMatch(lastBody.content[0].text, /<Picture 1>/);
    assert.deepEqual(
      lastBody.content.slice(1).map((c) => c.role),
      ["reference_image", "reference_video", "reference_audio"],
    );

    // Seedance 2.x 首帧：ratio 必须为 adaptive
    const preparedKf = await registry.prepare({
      provider: "ark",
      model: "doubao-seedance-2-6-261215",
      mode: "keyframe",
      prompt: "x",
      seconds: "5",
      size: "720P",
      aspect_ratio: "9:16",
      first_frame: `${origin}/a.png`,
    });
    await registry.createVideo(preparedKf, undefined, "ark");
    assert.equal(lastBody.ratio, "adaptive");
    assert.equal(lastBody.duration, 5);
    assert.deepEqual(
      lastBody.content.slice(1).map((c) => c.role),
      ["first_frame"],
    );
    const arkQuery = await registry.query(
      "ark-task-1",
      "doubao-seedance-2-6-261215",
      undefined,
      "ark",
    );
    assert.equal(arkQuery.status, "completed");
    assert.equal(arkQuery.url, "https://example.com/ark.mp4");

    // Wan 2.7 文生视频：resolution/ratio/duration 放 parameters
    const preparedWan = await registry.prepare({
      provider: "wan",
      model: "wan2.7-t2v",
      mode: "text",
      prompt: "x",
      seconds: "5",
      size: "720P",
      aspect_ratio: "9:16",
    });
    const wanCreated = await registry.createVideo(preparedWan, undefined, "wan");
    assert.equal(wanCreated.video_id, "wan-task-1");
    assert.equal(
      lastUrl,
      "/api/v1/services/aigc/video-generation/video-synthesis",
    );
    assert.equal(lastHeaders.authorization, "Bearer dummy-wan");
    assert.equal(lastHeaders["x-dashscope-async"], "enable");
    assert.equal(lastBody.model, "wan2.7-t2v");
    assert.equal(lastBody.input.prompt, "x");
    assert.equal(lastBody.parameters.ratio, "9:16");
    assert.equal(lastBody.parameters.resolution, "720P");
    assert.equal(lastBody.parameters.duration, 5);

    // Wan 2.7 图生视频：首尾帧放 input.media，不传 ratio
    const preparedWanImg = await registry.prepare({
      provider: "wan",
      model: "wan2.7-i2v-2026-04-25",
      mode: "keyframe",
      prompt: "x",
      seconds: "5",
      size: "1080P",
      aspect_ratio: "16:9",
      first_frame: `${origin}/a.png`,
      last_frame: `${origin}/b.png`,
    });
    await registry.createVideo(preparedWanImg, undefined, "wan");
    assert.equal(lastBody.model, "wan2.7-i2v-2026-04-25");
    assert.deepEqual(
      lastBody.input.media.map((m) => m.type),
      ["first_frame", "last_frame"],
    );
    assert.equal(lastBody.parameters.resolution, "1080P");
    assert.equal(lastBody.parameters.ratio, undefined);
    const wanQuery = await registry.query(
      "wan-task-1",
      "wan2.7-t2v",
      undefined,
      "wan",
    );
    assert.equal(wanQuery.status, "completed");
    assert.equal(wanQuery.url, "https://example.com/wan.mp4");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
  }
});

test("custom models: CRUD, merged capabilities, override, clone and delete fallback", async () => {
  const dir = await temp();
  const files = await fixture(dir);
  let lastVideoBody = null;
  let videoCreated = 0;
  const mock = http.createServer(async (req, res) => {
    const url = req.url || "";
    if (req.method === "POST" && url === "/v1/videos") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      lastVideoBody = JSON.parse(raw || "{}");
      videoCreated++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "custom-video-1", status: "queued", progress: 0 }));
    } else if (req.method === "GET" && url === "/v1/videos/custom-video-1") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "custom-video-1", status: "completed", progress: 100 }));
    } else if (req.method === "GET" && url === "/v1/videos/custom-video-1/content") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(await fs.readFile(files.video));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${mock.address().port}/v1`;
  const app = await startServer(dir, {
    OPENAI_API_KEY: "dummy-openai",
    OPENAI_BASE_URL: base,
    CINE_TEST_ALLOW_PRIVATE: "1",
  });
  const post = async (url, body) => {
    const res = await app.request(url, body);
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const del = async (url) => {
    const res = await fetch(app.base + url, { method: "DELETE" });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  try {
    const added = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "my-custom-video",
      label: "我的自定义视频",
      kind: "video",
      modes: ["text", "keyframe"],
      sizes: ["720P", "1080P"],
      seconds: ["5", "7"],
      aspectRatios: ["16:9", "9:16"],
      maxImages: 0,
      maxAudios: 0,
      maxVideos: 0,
      supportsSeed: false,
      requiresFirstFrame: true,
      priceCents: { "720P": 25, "1080P": 50 },
    });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    assert.equal(added.data.customModels[0].id, "my-custom-video");
    assert.deepEqual(added.data.customModels[0].seconds, ["5", "7"]);

    let settings = await (await app.request("/api/settings")).json();
    let openai = settings.providers.find((p) => p.id === "openai");
    assert.ok(openai.models.includes("my-custom-video"));
    assert.equal(openai.capabilities["my-custom-video"].requiresFirstFrame, true);
    assert.ok(openai.builtinModels.includes("sora-2"));
    assert.equal(openai.customModels.length, 1);

    // 非法声明：ID、空分辨率、参考模式无素材上限、时长越界、未知模式
    const badBodies = [
      { id: "bad id", modes: ["text"], sizes: ["720P"], seconds: ["5"] },
      { id: "no-sizes", modes: ["text"], sizes: [], seconds: ["5"] },
      {
        id: "no-limits",
        modes: ["reference"],
        sizes: ["720P"],
        seconds: ["5"],
        maxImages: 0,
        maxAudios: 0,
        maxVideos: 0,
      },
      { id: "bad-seconds", modes: ["text"], sizes: ["720P"], seconds: ["0"] },
      { id: "bad-mode", modes: ["video"], sizes: ["720P"], seconds: ["5"] },
    ];
    for (const body of badBodies) {
      const r = await post("/api/settings/custom-models", { provider: "openai", ...body });
      assert.equal(r.status, 400, `expected 400 for ${body.id}: ${JSON.stringify(r.data)}`);
    }
    // 适配器不支持的模式不能声明（否则请求时会被静默忽略）
    const unsupportedModeR = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "ref-on-openai",
      modes: ["reference"],
      sizes: ["720P"],
      seconds: ["5"],
      maxImages: 5,
    });
    assert.equal(unsupportedModeR.status, 400);
    assert.match(unsupportedModeR.data.error, /适配器不支持/);

    // 切到 openai 并选用自定义模型；能力表驱动校验
    assert.equal(
      (await post("/api/settings", { provider: "openai", model: "my-custom-video" })).status,
      200,
    );
    let models = await (await app.request("/api/models")).json();
    assert.equal(models.provider, "openai");
    assert.ok(models.models.includes("my-custom-video"));
    assert.deepEqual(models.capabilities["my-custom-video"].modes, ["text", "keyframe"]);
    assert.equal(models.capabilities["my-custom-video"].seconds.join(","), "5,7");

    // 自定义模型没有声明的模式会被拒绝
    const refR = await post("/api/videos", {
      provider: "openai",
      model: "my-custom-video",
      prompt: "x",
      mode: "reference",
      seconds: "5",
      size: "720P",
      aspect_ratio: "16:9",
      images: ["https://example.com/a.png"],
    });
    assert.equal(refR.status, 400);
    assert.match(refR.data.error, /不支持/);

    // 生成走 OpenAI 适配器，但模型 ID 是自定义的
    const res = await app.request("/api/videos", {
      provider: "openai",
      model: "my-custom-video",
      prompt: "自定义模型测试",
      mode: "text",
      seconds: "7",
      size: "1080P",
      aspect_ratio: "9:16",
    });
    assert.equal(res.status, 202);
    const job = await res.json();
    const ready = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + job.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.equal(videoCreated, 1);
    assert.equal(lastVideoBody.model, "my-custom-video");
    assert.equal(lastVideoBody.seconds, "7");
    assert.equal(lastVideoBody.size, "1024x1792");
    assert.ok(ready.result.localUrl.startsWith("/videos/"));

    // 覆盖同名内置模型的能力；删除后恢复内置能力
    const override = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "sora-2",
      label: "Sora 2（受限）",
      modes: ["text"],
      sizes: ["720P"],
      seconds: ["4"],
      aspectRatios: ["16:9"],
      maxImages: 0,
      maxAudios: 0,
      maxVideos: 0,
    });
    assert.equal(override.status, 200, JSON.stringify(override.data));
    models = await (await app.request("/api/models")).json();
    assert.deepEqual(models.capabilities["sora-2"].seconds, ["4"]);
    assert.match(models.capabilities["sora-2"].label, /受限/);
    settings = await (await app.request("/api/settings")).json();
    openai = settings.providers.find((p) => p.id === "openai");
    assert.ok(openai.customModels.some((m) => m.id === "sora-2"));
    const soraBad = await post("/api/videos", {
      provider: "openai",
      model: "sora-2",
      prompt: "x",
      mode: "text",
      seconds: "8",
      size: "720P",
      aspect_ratio: "16:9",
    });
    assert.equal(soraBad.status, 400);
    // 选中被覆盖的内置模型，删除覆盖后仍应是合法的 sora-2（回退到内置能力）
    assert.equal(
      (await post("/api/settings", { provider: "openai", model: "sora-2" })).status,
      200,
    );
    assert.equal((await del("/api/settings/custom-models/openai/sora-2")).status, 200);
    settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.model, "sora-2");
    models = await (await app.request("/api/models")).json();
    assert.ok(models.capabilities["sora-2"].seconds.includes("8"));

    // 顶栏快捷新增：cloneFrom 已有模型能力 → 同时设为当前默认模型
    const cloned = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "sora-clone",
      cloneFrom: "sora-2",
      use: true,
    });
    assert.equal(cloned.status, 200, JSON.stringify(cloned.data));
    settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.provider, "openai");
    assert.equal(settings.model, "sora-clone");
    models = await (await app.request("/api/models")).json();
    assert.deepEqual(
      models.capabilities["sora-clone"].seconds,
      models.capabilities["sora-2"].seconds,
    );
    const unknownClone = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "nope-clone",
      cloneFrom: "does-not-exist",
    });
    assert.equal(unknownClone.status, 400);

    // 删除当前选中的自定义模型 → 回退到该厂商默认模型
    assert.equal((await del("/api/settings/custom-models/openai/sora-clone")).status, 200);
    settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.model, "sora-2");
    models = await (await app.request("/api/models")).json();
    assert.equal(models.models.includes("sora-clone"), false);

    // 自定义图片模型：仅需 ID/名称，合并进 imageModels；不支持图片的厂商拒绝
    const imageAdded = await post("/api/settings/custom-models", {
      provider: "openai",
      id: "my-image-model",
      label: "我的图片模型",
      kind: "image",
    });
    assert.equal(imageAdded.status, 200, JSON.stringify(imageAdded.data));
    models = await (await app.request("/api/models")).json();
    assert.ok(models.imageModels.includes("my-image-model"));
    assert.equal(
      (await post("/api/settings", { provider: "openai", imageModel: "my-image-model" })).status,
      200,
    );
    const wrongKind = await post("/api/settings/custom-models", {
      provider: "kling",
      id: "image-on-kling",
      kind: "image",
    });
    assert.equal(wrongKind.status, 400);
  } finally {
    await app.close();
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Ant MaaS provider: DashScope video protocol, media mapping and presets", async () => {
  const { ProviderRegistry, PROVIDERS, validateVideo } = await import(
    "../server/providers.js"
  );
  assert.equal(PROVIDERS.antmaas.defaultBaseUrl, "https://maas-api.antdigital.com/api/v1");
  assert.equal(PROVIDERS.antmaas.defaultModel, "happywan");
  assert.ok(PROVIDERS.antmaas.models.happywan);
  assert.ok(PROVIDERS.antmaas.models.happywan.seconds.includes("45"));
  assert.deepEqual(PROVIDERS.antmaas.models["happyhorse-1.1-t2v"].modes, ["text"]);
  assert.equal(PROVIDERS.antmaas.models["happyhorse-1.1-i2v"].requiresFirstFrame, true);

  const allowed = validateVideo({
    provider: "antmaas",
    model: "happywan",
    prompt: "x",
    mode: "text",
    seconds: "45",
    size: "720P",
    aspect_ratio: "16:9",
  });
  assert.equal(allowed.seconds, "45");
  assert.throws(
    () =>
      validateVideo({
        provider: "antmaas",
        model: "happywan",
        prompt: "x",
        mode: "text",
        seconds: "46",
        size: "720P",
        aspect_ratio: "16:9",
      }),
    /时长须为/,
  );
  assert.throws(
    () =>
      validateVideo({
        provider: "antmaas",
        model: "happyhorse-1.1-t2v",
        prompt: "x",
        mode: "keyframe",
        seconds: "5",
        size: "720P",
        aspect_ratio: "16:9",
        first_frame: "https://example.com/a.png",
      }),
    /不支持/,
  );
  assert.throws(
    () =>
      validateVideo({
        provider: "antmaas",
        model: "happyhorse-1.1-r2v",
        prompt: "x",
        mode: "reference",
        seconds: "5",
        size: "720P",
        aspect_ratio: "16:9",
        images: Array.from({ length: 10 }, (_, i) => `https://example.com/${i}.png`),
      }),
    /images 最多 9 个/,
  );

  let lastBody;
  let lastUrl;
  let lastHeaders;
  const mock = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    lastUrl = req.url;
    lastHeaders = req.headers;
    const json = (value) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (
      req.method === "POST" &&
      req.url === "/api/v1/services/aigc/video-generation/video-synthesis"
    ) {
      lastBody = JSON.parse(raw || "{}");
      json({ output: { task_id: "ant-task-1", task_status: "PENDING" } });
    } else if (req.method === "GET" && req.url === "/api/v1/tasks/ant-task-1") {
      json({
        output: {
          task_id: "ant-task-1",
          task_status: "SUCCEEDED",
          video_url: "https://example.com/ant.mp4",
        },
      });
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${mock.address().port}`;

  const envKeys = ["ANTMAAS_API_KEY", "ANTMAAS_BASE_URL", "ANTMAAS_MODEL"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  try {
    process.env.ANTMAAS_API_KEY = "dummy-ant";
    process.env.ANTMAAS_BASE_URL = origin + "/api/v1";
    const media = {
      find: () => undefined,
      localPath: (url) => url,
      ingest: async (url) => ({
        kind: "image",
        localUrl: url,
        bytes: 1024,
        width: 512,
        height: 512,
        duration: 5,
        fps: "30/1",
      }),
      download: async (url, { kind }) => ({
        kind,
        localUrl: url,
        bytes: 1024,
        width: 512,
        height: 512,
        duration: 5,
        fps: "30/1",
      }),
      reference: async (url) => url,
    };
    const registry = new ProviderRegistry({
      getConfig: () => ({}),
      media,
      allowPrivate: true,
    });

    // 文生视频：DashScope 协议、X-DashScope-Async、reference_task_type=auto
    const textPayload = validateVideo({
      provider: "antmaas",
      model: "happywan",
      prompt: "一只猫",
      mode: "text",
      seconds: "10",
      size: "720P",
      aspect_ratio: "16:9",
    });
    const prepared = await registry.prepare(textPayload);
    const created = await registry.createVideo(prepared, undefined, "antmaas");
    assert.equal(created.video_id, "ant-task-1");
    assert.equal(lastUrl, "/api/v1/services/aigc/video-generation/video-synthesis");
    assert.equal(lastHeaders.authorization, "Bearer dummy-ant");
    assert.equal(lastHeaders["x-dashscope-async"], "enable");
    assert.equal(lastBody.model, "happywan");
    assert.equal(lastBody.input.prompt, "一只猫");
    assert.equal(lastBody.parameters.reference_task_type, "auto");
    assert.equal(lastBody.parameters.resolution, "720P");
    assert.equal(lastBody.parameters.ratio, "16:9");
    assert.equal(lastBody.parameters.duration, 10);
    assert.equal(lastBody.input.media, undefined);

    // 非 HappyWan 的 Ant 模型不发送它专属的 reference_task_type 字段
    const wan3Payload = validateVideo({
      provider: "antmaas",
      model: "wan2.7-t2v",
      prompt: "x",
      mode: "text",
      seconds: "5",
      size: "720P",
      aspect_ratio: "16:9",
    });
    await registry.createVideo(await registry.prepare(wan3Payload), undefined, "antmaas");
    assert.equal(lastBody.model, "wan2.7-t2v");
    assert.equal(lastBody.parameters.reference_task_type, undefined);

    // 参考素材：媒体分类 + 提示词标签转成 DashScope 的「图 N / 音频 N / 视频 N」
    const refPayload = validateVideo({
      provider: "antmaas",
      model: "happywan",
      prompt: "<Picture 1> 跟着 <Video 1>，配 <Audio 1>",
      mode: "reference",
      seconds: "10",
      size: "720P",
      aspect_ratio: "16:9",
      images: [`${origin}/a.png`],
      audios: [`${origin}/a.mp3`],
      videos: [{ url: `${origin}/a.mp4` }],
    });
    const preparedRef = await registry.prepare(refPayload);
    await registry.createVideo(preparedRef, undefined, "antmaas");
    assert.equal(lastBody.input.prompt, "图 1 跟着 视频 1，配 音频 1");
    assert.deepEqual(
      lastBody.input.media.map((m) => m.type),
      ["reference_image", "reference_video", "reference_audio"],
    );
    assert.equal(lastBody.parameters.ratio, "16:9");

    // 首尾帧：进 input.media，不传 ratio（画幅随首帧）
    const framePayload = validateVideo({
      provider: "antmaas",
      model: "happywan",
      prompt: "x",
      mode: "keyframe",
      seconds: "5",
      size: "1080P",
      aspect_ratio: "16:9",
      first_frame: `${origin}/a.png`,
      last_frame: `${origin}/b.png`,
    });
    const preparedFrame = await registry.prepare(framePayload);
    await registry.createVideo(preparedFrame, undefined, "antmaas");
    assert.deepEqual(
      lastBody.input.media.map((m) => m.type),
      ["first_frame", "last_frame"],
    );
    assert.equal(lastBody.parameters.ratio, undefined);
    assert.equal(lastBody.parameters.duration, 5);

    const done = await registry.query("ant-task-1", "happywan", undefined, "antmaas");
    assert.equal(done.status, "completed");
    assert.equal(done.url, "https://example.com/ant.mp4");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
  }
});

test("AntMaaS image models: OpenAI-compatible generation, custom image models and DashScope fallback", async () => {
  const dir = await temp();
  const files = await fixture(dir);
  const imageBytes = await fs.readFile(files.image);
  let lastImage;
  let nativeImageBody;
  let origin = "";
  const mock = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url || "";
    if (req.method === "POST" && url === "/v1/images/generations") {
      lastImage = {
        authorization: req.headers.authorization,
        body: JSON.parse(raw || "{}"),
      };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ url: origin + "/generated.png" }] }));
    } else if (req.method === "GET" && url === "/generated.png") {
      res.setHeader("Content-Type", "image/png");
      res.end(imageBytes);
    } else if (
      req.method === "POST" &&
      url === "/api/v1/services/aigc/multimodal-generation/generation"
    ) {
      nativeImageBody = JSON.parse(raw || "{}");
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          output: { choices: [{ message: { content: [{ image: origin + "/generated.png" }] } }] },
        }),
      );
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${mock.address().port}`;
  let app;
  try {
    app = await startServer(dir, {
      ANTMAAS_API_KEY: "dummy-ant",
      ANTMAAS_BASE_URL: origin + "/api/v1",
      CINE_TEST_ALLOW_PRIVATE: "1",
    });
    assert.equal((await app.request("/api/settings", { provider: "antmaas" })).status, 200);
    let models = await (await app.request("/api/models")).json();
    assert.equal(models.provider, "antmaas");
    assert.ok(models.imageModels.includes("qwen-image-2.0"));
    assert.ok(models.imageModels.includes("z-image-turbo"));
    assert.equal(models.imageModel, "qwen-image-2.0");

    // 蚂蚁数科的图片接口是 OpenAI 兼容的 /v1/images/generations；
    // 视频默认 Base URL 的 /api/v1 要换成 /v1，不能直接拼。
    const first = await app.request("/api/images", {
      provider: "antmaas",
      model: "qwen-image-2.0",
      prompt: "一只猫",
      size: "1024x1024",
    });
    assert.equal(first.status, 202);
    const firstJob = await first.json();
    const firstReady = await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + firstJob.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.ok(firstReady.result.localUrl.startsWith("/images/"));
    assert.equal(lastImage.authorization, "Bearer dummy-ant");
    assert.equal(lastImage.body.model, "qwen-image-2.0");
    assert.equal(lastImage.body.prompt, "一只猫");
    assert.equal(lastImage.body.size, "1024x1024");
    assert.equal(lastImage.body.n, 1);
    assert.equal(lastImage.body.response_format, "url");

    // 蚂蚁数科也可以声明自定义图片模型，并设为该厂商的默认图片模型。
    const added = await app.request("/api/settings/custom-models", {
      provider: "antmaas",
      id: "my-ant-image",
      label: "我的蚂蚁图片模型",
      kind: "image",
    });
    assert.equal(added.status, 200, JSON.stringify(await added.json()));
    assert.equal(
      (
        await app.request("/api/settings", {
          provider: "antmaas",
          imageModel: "my-ant-image",
        })
      ).status,
      200,
    );
    models = await (await app.request("/api/models")).json();
    assert.ok(models.imageModels.includes("my-ant-image"));
    assert.equal(models.imageModel, "my-ant-image");
    const custom = await app.request("/api/images", {
      provider: "antmaas",
      prompt: "一张海报",
      size: "1024x1024",
    });
    assert.equal(custom.status, 202);
    const customJob = await custom.json();
    await eventually(async () => {
      const j = await (await app.request("/api/jobs/" + customJob.jobId)).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.equal(lastImage.body.model, "my-ant-image");

    // z-image-turbo 只提供 DashScope 多模态协议，适配器会回退到原生接口。
    const { ProviderRegistry, validateImage, normalizeCustomModel } = await import(
      "../server/providers.js"
    );
    const registry = new ProviderRegistry({
      getConfig: () => ({
        providers: { antmaas: { apiKey: "dummy-ant", baseUrl: origin + "/api/v1" } },
      }),
      media: {
        find: () => undefined,
        localPath: (url) => url,
        ingest: async (url) => ({ kind: "image", localUrl: url, bytes: 1024, width: 512, height: 512 }),
        download: async (url, { kind }) => ({
          kind,
          localUrl: url,
          bytes: 1024,
          width: 512,
          height: 512,
        }),
        reference: async (url) => url,
      },
      allowPrivate: true,
    });
    const nativePayload = await registry.prepare(
      validateImage({
        provider: "antmaas",
        model: "z-image-turbo",
        prompt: "x",
        size: "1024x1024",
      }),
    );
    const native = await registry.createImage(nativePayload, undefined, "antmaas");
    assert.equal(native.data[0].url, origin + "/generated.png");
    assert.equal(nativeImageBody.model, "z-image-turbo");
    assert.equal(nativeImageBody.input.messages[0].content[0].text, "x");
    assert.equal(nativeImageBody.parameters.size, "1024*1024");
    assert.equal(
      normalizeCustomModel("antmaas", { id: "another-image", kind: "image" }).kind,
      "image",
    );
  } finally {
    await app?.close();
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("custom provider: configurable protocol, base URL and custom video/image models", async () => {
  const dir = await temp();
  const files = await fixture(dir);
  const imageBytes = await fs.readFile(files.image);
  const videoBytes = await fs.readFile(files.video);
  const seen = [];
  let origin = "";
  const sendJson = (res, data) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  };
  const mock = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = req.url || "";
    let body = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {}
    }
    seen.push({
      method: req.method,
      url,
      auth: req.headers.authorization || "",
      dashscopeAsync: req.headers["x-dashscope-async"] || "",
      body,
    });

    // OpenAI 兼容协议
    if (req.method === "POST" && url === "/v1/videos") {
      sendJson(res, { id: "custom-video-1", status: "queued" });
    } else if (req.method === "GET" && url === "/v1/videos/custom-video-1") {
      sendJson(res, { status: "completed" });
    } else if (
      req.method === "GET" &&
      url === "/v1/videos/custom-video-1/content"
    ) {
      res.setHeader("Content-Type", "video/mp4");
      res.end(videoBytes);
    } else if (req.method === "POST" && url === "/v1/images/generations") {
      sendJson(res, { data: [{ b64_json: imageBytes.toString("base64") }] });
    }
    // DashScope 兼容协议：视频与多模态图片
    else if (
      req.method === "POST" &&
      url === "/api/v1/services/aigc/video-generation/video-synthesis"
    ) {
      sendJson(res, { output: { task_id: "custom-dash-1" } });
    } else if (req.method === "GET" && url === "/api/v1/tasks/custom-dash-1") {
      sendJson(res, {
        output: { task_status: "SUCCEEDED", video_url: origin + "/dash-result.mp4" },
      });
    } else if (
      req.method === "POST" &&
      url === "/api/v1/services/aigc/multimodal-generation/generation"
    ) {
      sendJson(res, {
        output: {
          choices: [
            { message: { content: [{ image: origin + "/dash-result.png" }] } },
          ],
        },
      });
    } else if (req.method === "GET" && url === "/dash-result.mp4") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(videoBytes);
    } else if (req.method === "GET" && url === "/dash-result.png") {
      res.setHeader("Content-Type", "image/png");
      res.end(imageBytes);
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${mock.address().port}`;
  let app;
  try {
    app = await startServer(dir, { CINE_TEST_ALLOW_PRIVATE: "1" });
    let settings = await (await app.request("/api/settings")).json();
    let custom = settings.providers.find((p) => p.id === "custom");
    assert.ok(custom, "custom provider must be listed");
    assert.equal(custom.custom, true);
    assert.equal(custom.protocol, "openai");
    assert.deepEqual(custom.supportedModes, ["text", "keyframe"]);
    assert.deepEqual(custom.imageModels, []);

    // 选「自定义配置」：填 Base URL / API Key 并选定 OpenAI 兼容协议
    let r = await app.request("/api/settings", {
      provider: "custom",
      protocol: "openai",
      baseUrl: origin + "/v1",
      apiKey: "dummy-custom",
    });
    assert.equal(r.status, 200);
    settings = await (await app.request("/api/settings")).json();
    assert.equal(settings.provider, "custom");
    custom = settings.providers.find((p) => p.id === "custom");
    assert.equal(custom.configured, true);

    const customVideo = {
      provider: "custom",
      id: "custom-video",
      label: "Custom Video",
      kind: "video",
      modes: ["text"],
      sizes: ["720P"],
      seconds: ["8"],
      aspectRatios: ["16:9"],
      maxImages: 0,
      maxAudios: 0,
      maxVideos: 0,
      supportsSeed: false,
      requiresFirstFrame: false,
    };
    r = await app.request("/api/settings/custom-models", customVideo);
    assert.equal(r.status, 200);
    r = await app.request("/api/settings/custom-models", {
      provider: "custom",
      id: "custom-ref",
      kind: "video",
      modes: ["reference"],
      sizes: ["720P"],
      seconds: ["5"],
      aspectRatios: ["16:9"],
      maxImages: 1,
    });
    // OpenAI 兼容协议不支持 reference，自定义模型也不能声明
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /不支持/);

    r = await app.request("/api/settings", {
      provider: "custom",
      model: "custom-video",
    });
    assert.equal(r.status, 200);
    r = await app.request("/api/settings/custom-models", {
      provider: "custom",
      id: "custom-image",
      label: "Custom Image",
      kind: "image",
    });
    assert.equal(r.status, 200);
    r = await app.request("/api/settings", {
      provider: "custom",
      imageModel: "custom-image",
    });
    assert.equal(r.status, 200);

    let models = await (await app.request("/api/models")).json();
    assert.equal(models.provider, "custom");
    assert.ok(models.models.includes("custom-video"));
    assert.deepEqual(models.imageModels, ["custom-image"]);
    assert.equal(models.imageModel, "custom-image");

    // OpenAI 兼容图片：走 /images/generations，原样携带自定义模型与 Key
    r = await app.request("/api/images", {
      provider: "custom",
      model: "custom-image",
      prompt: "a poster",
      size: "1024x1024",
    });
    assert.equal(r.status, 202);
    const openaiImageJob = await r.json();
    await eventually(async () => {
      const j = await (
        await app.request("/api/jobs/" + openaiImageJob.jobId)
      ).json();
      return j.status === "ready" && j;
    }, 20000);
    const openaiImageReq = seen.findLast(
      (s) => s.method === "POST" && s.url === "/v1/images/generations",
    );
    assert.ok(openaiImageReq);
    assert.equal(openaiImageReq.auth, "Bearer dummy-custom");
    assert.equal(openaiImageReq.body.model, "custom-image");
    assert.equal(openaiImageReq.body.prompt, "a poster");
    assert.equal(openaiImageReq.body.size, "1024x1024");

    r = await app.request("/api/images", {
      provider: "custom",
      model: "custom-image",
      prompt: "x",
      images: ["https://example.com/a.png"],
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /参考图/);

    // OpenAI 兼容视频：Sora 风格 /videos，成片下载须带自定义配置的 Key
    r = await app.request("/api/videos", {
      provider: "custom",
      model: "custom-video",
      prompt: "a cat",
      seconds: "8",
      size: "720P",
      aspect_ratio: "16:9",
      mode: "text",
    });
    assert.equal(r.status, 202);
    const openaiVideoJob = await r.json();
    const openaiReady = await eventually(async () => {
      const j = await (
        await app.request("/api/jobs/" + openaiVideoJob.jobId)
      ).json();
      return j.status === "ready" && j;
    }, 20000);
    assert.ok(openaiReady.result.localUrl.startsWith("/videos/"));
    const openaiVideoReq = seen.findLast(
      (s) => s.method === "POST" && s.url === "/v1/videos",
    );
    assert.equal(openaiVideoReq.body.model, "custom-video");
    assert.equal(openaiVideoReq.body.prompt, "a cat");
    assert.equal(openaiVideoReq.body.size, "1280x720");
    assert.equal(openaiVideoReq.body.seconds, "8");
    const contentReq = seen.find(
      (s) =>
        s.method === "GET" && s.url === "/v1/videos/custom-video-1/content",
    );
    assert.equal(contentReq.auth, "Bearer dummy-custom");

    // 改成 DashScope 兼容协议：可声明 reference，适配器随之切换
    r = await app.request("/api/settings", {
      provider: "custom",
      protocol: "dashscope",
      baseUrl: origin + "/api/v1",
    });
    assert.equal(r.status, 200);
    settings = await (await app.request("/api/settings")).json();
    custom = settings.providers.find((p) => p.id === "custom");
    assert.equal(custom.protocol, "dashscope");
    assert.deepEqual(custom.supportedModes, ["text", "keyframe", "reference"]);

    r = await app.request("/api/settings/custom-models", {
      provider: "custom",
      id: "custom-ref",
      kind: "video",
      modes: ["reference"],
      sizes: ["720P"],
      seconds: ["5"],
      aspectRatios: ["16:9"],
      maxImages: 1,
    });
    assert.equal(r.status, 200);

    // DashScope 视频：同一份自定义模型配置改走 DashScope 视频协议
    r = await app.request("/api/videos", {
      provider: "custom",
      model: "custom-video",
      prompt: "dash cat",
      seconds: "8",
      size: "720P",
      aspect_ratio: "16:9",
      mode: "text",
    });
    assert.equal(r.status, 202);
    const dashVideoJob = await r.json();
    await eventually(async () => {
      const j = await (
        await app.request("/api/jobs/" + dashVideoJob.jobId)
      ).json();
      return j.status === "ready" && j;
    }, 20000);
    const dashVideoReq = seen.findLast(
      (s) =>
        s.method === "POST" &&
        s.url === "/api/v1/services/aigc/video-generation/video-synthesis",
    );
    assert.equal(dashVideoReq.dashscopeAsync, "enable");
    assert.equal(dashVideoReq.auth, "Bearer dummy-custom");
    assert.equal(dashVideoReq.body.model, "custom-video");
    assert.equal(dashVideoReq.body.input.prompt, "dash cat");
    assert.equal(dashVideoReq.body.parameters.resolution, "720P");
    assert.equal(dashVideoReq.body.parameters.duration, 8);

    // DashScope 多模态图片：同一个自定义图片模型按协议切换接口
    r = await app.request("/api/images", {
      provider: "custom",
      model: "custom-image",
      prompt: "dash poster",
      size: "1024x1024",
    });
    assert.equal(r.status, 202);
    const dashImageJob = await r.json();
    await eventually(async () => {
      const j = await (
        await app.request("/api/jobs/" + dashImageJob.jobId)
      ).json();
      return j.status === "ready" && j;
    }, 20000);
    const dashImageReq = seen.findLast(
      (s) =>
        s.method === "POST" &&
        s.url === "/api/v1/services/aigc/multimodal-generation/generation",
    );
    assert.equal(dashImageReq.body.model, "custom-image");
    assert.equal(dashImageReq.body.input.messages[0].content[0].text, "dash poster");
    assert.equal(dashImageReq.body.parameters.size, "1024*1024");

    // 改回 OpenAI 协议前，必须先处理只声明了 reference 模式的模型
    r = await app.request("/api/settings", {
      provider: "custom",
      protocol: "openai",
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /不支持/);
  } finally {
    await app?.close();
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
