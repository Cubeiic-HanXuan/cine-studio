import { chromium } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { temp, fixture, startServer, eventually, exec } from "./helpers.mjs";
const dir = await temp();
let app, browser;
try {
  const files = await fixture(dir);
  app = await startServer(dir);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(app.base);
  await page.waitForFunction(() => window.CineProduction && window.CineStore);
  // 多厂商：设置页能列出厂商，切换厂商会联动默认模型与 Base URL
  await page.locator("#settingsBtn").click();
  await page.waitForFunction(
    () => document.querySelectorAll("#providerSelect option").length > 0,
  );
  assert.ok((await page.locator("#providerSelect option").count()) >= 8);
  await page.locator("#providerSelect").selectOption("openai");
  assert.equal(await page.locator("#baseUrl").inputValue(), "https://api.openai.com/v1");
  assert.deepEqual(await page.locator("#modelSelect option").allInnerTexts(), [
    "sora-2",
    "sora-2-pro",
  ]);
  await page.locator("#providerSelect").selectOption("ark");
  assert.ok(
    (await page.locator("#modelSelect option").allInnerTexts()).includes(
      "doubao-seedance-2-6-261215",
    ),
  );
  assert.equal(
    await page.locator("#modelSelect").inputValue(),
    "doubao-seedance-2-5-260628",
  );
  await page.locator("#providerSelect").selectOption("wan");
  assert.deepEqual(await page.locator("#modelSelect option").allInnerTexts(), [
    "wan2.7-t2v",
    "wan2.7-i2v-2026-04-25",
  ]);

  // 自定义配置：可选接口协议，且未内置图片模型的厂商也能声明图片模型
  await page.locator("#providerSelect").selectOption("custom");
  await page.locator("#protocolRow").waitFor({ state: "visible" });
  assert.deepEqual(
    await page
      .locator("#protocolSelect option")
      .evaluateAll((els) => els.map((e) => e.value)),
    ["openai", "dashscope"],
  );
  await page.locator("#addCustomModelBtn").click();
  await page.locator("#customModelForm").waitFor({ state: "visible" });
  assert.equal(
    await page.locator('#cmKind option[value="image"]').isDisabled(),
    false,
  );
  await page.locator("#cmKind").selectOption("image");
  assert.equal(await page.locator("#cmImageNote").isVisible(), true);
  await page.locator("#cmCancelBtn").click();

  // 自定义模型：在设置里声明能力 → 出现在模型下拉 → 编辑 → 删除后回退默认
  await page.locator("#providerSelect").selectOption("openai");
  await page.locator("#addCustomModelBtn").click();
  await page.locator("#customModelForm").waitFor({ state: "visible" });
  await page.locator("#cmId").fill("browser-custom-video");
  await page.locator("#cmLabel").fill("Browser Custom");
  await page.locator("#cmSizes").fill("720P, 1080P");
  await page.locator("#cmSeconds").fill("5-6");
  // OpenAI 适配器不支持 reference 模式，复选框应被禁用（避免静默降级）
  assert.equal(await page.locator("#cmModeReference").isDisabled(), true);
  await page.locator("#cmMaxImages").fill("2");
  await page.locator("#cmPrice").fill("0.3");
  await page.locator("#cmSaveBtn").click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("#modelSelect option")].some(
      (o) => o.value === "browser-custom-video",
    ),
  );
  assert.equal(await page.locator("#modelSelect").inputValue(), "browser-custom-video");
  assert.ok(
    (await page.locator("#customModelList").innerText()).includes("Browser Custom"),
  );
  await page.locator("#saveSettingsBtn").click();
  await page.locator("#settingsModal").waitFor({ state: "hidden" });
  await eventually(async () => {
    const s = await (await app.request("/api/settings")).json();
    return s.provider === "openai" && s.model === "browser-custom-video";
  }, 10000);
  let customModels = await (await app.request("/api/models")).json();
  assert.deepEqual(
    customModels.capabilities["browser-custom-video"].seconds,
    ["5", "6"],
  );
  assert.equal(customModels.capabilities["browser-custom-video"].maxImages, 2);
  assert.equal(customModels.capabilities["browser-custom-video"].priceCents["720P"], 30);

  await page.locator("#settingsBtn").click();
  await page.waitForFunction(
    () => document.querySelector("#providerSelect")?.value === "openai",
  );
  await page
    .locator("#customModelList")
    .getByRole("button", { name: "编辑自定义模型 browser-custom-video" })
    .click();
  assert.equal(await page.locator("#cmId").isDisabled(), true);
  await page.locator("#cmSeconds").fill("5-7");
  await page.locator("#cmSaveBtn").click();
  await eventually(async () => {
    const m = await (await app.request("/api/models")).json();
    return m.capabilities["browser-custom-video"]?.seconds?.join(",") === "5,6,7";
  }, 10000);
  await page
    .locator("#customModelList")
    .getByRole("button", { name: "删除自定义模型 browser-custom-video" })
    .click();
  await page.locator(".dialog-mask .btn--danger").click();
  await eventually(async () => {
    const s = await (await app.request("/api/settings")).json();
    return s.model === "sora-2" && s.provider === "openai";
  }, 10000);
  // 删除后的设置刷新还有一次 loadModels 在途；等列表真的移除再切厂商，
  // 否则迟到的 loadSettings 响应会把下拉改回 openai。
  await page.waitForFunction(
    () =>
      !document
        .querySelector("#customModelList")
        ?.innerText.includes("browser-custom-video"),
  );
  await page.locator("#providerSelect").selectOption("agnes");
  await page.locator("#saveSettingsBtn").click();
  await page.locator("#settingsModal").waitFor({ state: "hidden" });
  await eventually(async () => {
    const s = await (await app.request("/api/settings")).json();
    return s.provider === "agnes";
  }, 10000);

  // 顶栏快捷新增自定义模型：沿用当前模型能力并立即切换
  await page.locator("#modelBtn").click();
  await page.waitForTimeout(500);
  await page.locator(".model-menu__custom input").fill("quick-custom-video");
  await page.locator(".model-menu__custom .tool-btn").click();
  await eventually(async () => {
    const s = await (await app.request("/api/settings")).json();
    return s.model === "quick-custom-video";
  }, 10000);
  await page.waitForFunction(
    () => document.querySelector("#modelName")?.textContent === "quick-custom-video",
  );
  const quickModels = await (await app.request("/api/models")).json();
  assert.deepEqual(
    quickModels.capabilities["quick-custom-video"].seconds,
    quickModels.capabilities["agnes-video-2.5"].seconds,
  );
  await fetch(app.base + "/api/settings/custom-models/agnes/quick-custom-video", {
    method: "DELETE",
  });
  await page.reload();
  await page.waitForFunction(() => window.CineProduction && window.CineStore);
  await page.waitForFunction(
    () => document.querySelector("#modelName")?.textContent === "agnes-video-2.5",
  );

  await page.locator('[data-view="production"]').click();
  await page.getByRole("heading", { name: "让镜头成为作品" }).waitFor();
  assert.equal(await page.locator("#singleView").isVisible(), false);
  await page.getByRole("button", { name: "素材库", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "上传视频 / 音频 / 图片" }).click();
  await (await chooser).setFiles(files.video);
  await page
    .getByRole("heading", { name: "fixture.mp4", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "加入剪辑", exact: true }).click();
  await page
    .getByRole("button", { name: "01  fixture.mp4", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "添加字幕", exact: true }).click();
  await page.getByRole("textbox", { name: "字幕文字" }).fill("你好 CineStudio");
  await page.getByRole("spinbutton", { name: "字幕结束秒" }).fill("1.0");
  await page.getByRole("spinbutton", { name: "字幕结束秒" }).blur();
  await page.getByRole("button", { name: "保存修改", exact: true }).click();
  await page.getByRole("button", { name: "保存工程", exact: true }).waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(dir, "editor.png"), fullPage: true });
  await page.getByRole("button", { name: "导出成片", exact: true }).click();
  const renderedJob = await eventually(async () => {
    const { jobs } = await (await app.request("/api/jobs")).json();
    return jobs.find((j) => j.kind === "render" && j.status === "ready");
  }, 30000);
  await page.getByRole("button", { name: "刷新任务", exact: true }).click();
  await page.locator(".production-result").waitFor();
  await page.locator('[data-view="storyboard"]').click();
  await page.locator("#sbAddShot").click();
  await page.locator(".shot-scene").fill("测试场景");
  await page.locator(".shot-scene").blur();
  await page.evaluate(() => CineStore.flush());
  const state = await (await app.request("/api/state")).json();
  assert.equal(state.projects[0].shots[0].scene, "测试场景");
  await page.reload();
  await page.waitForFunction(() => window.CineProduction);
  await page.locator('[data-view="storyboard"]').click();
  assert.equal(await page.locator(".shot-scene").inputValue(), "测试场景");

  // 分镜画布：新建镜头 / 检查器 / 镜头语言进 prompt / 预演 / 导出 / 坐标持久化
  await page.locator('[data-view="board"]').click();
  await page.locator("#boardView").waitFor();
  const boardTop = await page.locator("#boardView").evaluate((el) => el.getBoundingClientRect().top);
  // 工具栏必须保持单行，不能因为宽度不够把按钮挤到第二行
  const barBox = await page.locator(".board__bar").evaluate((el) => {
    const r = el.getBoundingClientRect();
    const tops = [...el.querySelectorAll(".board__bar-group")].map((g) =>
      Math.round(g.getBoundingClientRect().top - r.top),
    );
    return { height: r.height, spread: Math.max(...tops) - Math.min(...tops) };
  });
  assert.ok(barBox.height < 64, "toolbar height " + barBox.height);
  assert.ok(barBox.spread <= 2, "toolbar wrapped, group top spread " + barBox.spread);
  // 与顶部 tab 栏之间要有和其它视图一致的间距
  const tabGap = await page.evaluate(() => {
    const nav = document.querySelector(".views").getBoundingClientRect();
    const board = document.getElementById("boardView").getBoundingClientRect();
    return Math.round(board.top - nav.bottom);
  });
  assert.ok(tabGap >= 14 && tabGap <= 18, "tab gap " + tabGap);
  assert.equal(await page.locator(".bnode").count(), 1);
  // 未选中镜头时检查器必须完全收起，把宽度让给画布
  assert.equal(await page.locator("#boardInspector").isHidden(), true);
  const stageFull = await page
    .locator(".board__stage")
    .evaluate((el) => el.getBoundingClientRect().width);
  await page.locator(".bnode").first().click();
  await page.locator("#boardInspector .insp").waitFor();
  const stageNarrow = await page
    .locator(".board__stage")
    .evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(stageFull - stageNarrow > 200, "inspector should only take space when open");
  // 使用说明与快捷键收进右上角「?」浮层
  await page.locator("#boardHelpBtn").click();
  await page.locator("#boardHelpPop").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#boardHelpPop").isHidden(), true);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  assert.equal(await page.locator("#boardInspector").isHidden(), true);
  // 画布最大化：隐藏顶栏/工具栏/胶片条，画布铺满窗口，Esc 退出
  await page.locator("#boardMaxBtn").click();
  await page.waitForTimeout(250);
  assert.equal(
    await page.evaluate(() => document.body.classList.contains("is-board-max")),
    true,
  );
  assert.ok(await page.locator(".board__bar").isHidden());
  assert.ok(await page.locator(".topbar").isHidden());
  const maxBox = await page.locator("#boardView").boundingBox();
  const innerH = await page.evaluate(() => window.innerHeight);
  assert.ok(Math.abs(maxBox.height - innerH) < 3, "maximized board height " + maxBox.height);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(250);
  assert.equal(
    await page.evaluate(() => document.body.classList.contains("is-board-max")),
    false,
  );
  assert.ok(await page.locator(".board__bar").isVisible());
  await page.locator("#boardAddShot").click();
  await page.locator("#boardAddShot").click();
  assert.equal(await page.locator(".bnode").count(), 3);
  // 顺序箭头：每个镜头与下一镜之间一条，按镜号自动生成；没有手动连线入口
  assert.equal(await page.locator("#boardEdges path.bedge").count(), 2);
  assert.equal(await page.locator(".bnode__handle").count(), 0);
  assert.equal(await page.locator("#boardLinkBtn").count(), 0);
  await page.locator("#boardFlow").uncheck();
  assert.equal(await page.locator("#boardEdges path.bedge").count(), 0);
  await page.locator("#boardFlow").check();
  assert.equal(await page.locator("#boardEdges path.bedge").count(), 2);
  await page.locator("#boardInspector .insp__textarea").first().fill("雨夜街头，女主撑伞回头");
  const camSelects = page.locator("#boardInspector .insp__grid select");
  await camSelects.nth(0).selectOption("特写");
  await camSelects.nth(2).selectOption("环绕");
  const boardPrompt = await page.locator(".insp__prompt-text").innerText();
  assert.match(boardPrompt, /特写/);
  assert.match(boardPrompt, /环绕主体/);
  await page.evaluate(() => CineStore.flush());
  let boardState = await (await app.request("/api/state")).json();
  const boardShot = boardState.projects[0].shots.at(-1);
  assert.equal(boardShot.shotSize, "特写");
  assert.equal(boardShot.cameraMove, "环绕");
  assert.ok(boardShot.canvas && Number.isFinite(boardShot.canvas.x));
  // 性能守门：常驻表面不能用 backdrop-filter，也不能有一直跑的无限动画；
  // 缩略图不能给每个镜头挂 <video>（有解码器就有 GPU 占用）。
  const perf = await page.evaluate(() => {
    const infinite = document
      .getAnimations()
      .filter((a) => a.playState === "running" && a.effect?.getTiming?.().iterations === Infinity).length;
    const backdrop = [...document.querySelectorAll("*")]
      .filter((el) => {
        const f = getComputedStyle(el).backdropFilter;
        return f && f !== "none";
      }).length;
    return { infinite, backdrop };
  });
  assert.equal(perf.infinite, 0);
  assert.ok(perf.backdrop <= 2, "backdrop-filter surfaces: " + perf.backdrop);
  // 保存提示必须是浮动层，不能把画布顶下去（曾因 sticky 横幅导致页面上下抖动）
  assert.equal(
    await page.locator(".sync-banner").evaluate((el) => getComputedStyle(el).position),
    "fixed",
  );
  assert.equal(
    await page.locator("#boardView").evaluate((el) => el.getBoundingClientRect().top),
    boardTop,
  );
  await page.locator("#boardZoomFit").click();
  await page.locator("#boardAnimatic").click();
  await page.locator(".animatic").waitFor();
  await page.locator(".animatic__close").click();
  const boardCsv = page.waitForEvent("download");
  await page.locator("#boardCsv").click();
  assert.match((await boardCsv).suggestedFilename(), /分镜表\.csv$/);
  const boardCanvasBefore = boardShot.canvas;
  await page.reload();
  await page.waitForFunction(() => window.CineBoard);
  await page.locator('[data-view="board"]').click();
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".bnode").count(), 3);
  boardState = await (await app.request("/api/state")).json();
  assert.deepEqual(boardState.projects[0].shots.at(-1).canvas, boardCanvasBefore);
  await page.screenshot({ path: path.join(dir, "board.png"), fullPage: false });

  // 没有差异的保存曾经锁死 running[c]：之后所有保存都卡在「正在保存…」且不落库。
  // 先做一次无 diff 的写入，再改一条真实数据，必须能保存且横幅收起。
  await page.evaluate(() => CineStore.set("projects", CineStore.get("projects")));
  await page.waitForTimeout(900);
  await page.evaluate(() => {
    const p = CineStore.get("projects");
    p[0].name = "noop-save-guard";
    CineStore.set("projects", p);
  });
  await page.waitForFunction(() => !CineStore.hasPending(), null, { timeout: 5000 });
  const afterNoop = await (await app.request("/api/state")).json();
  assert.ok(
    afterNoop.projects.some((p) => p.name === "noop-save-guard"),
    "save after no-diff write must reach server",
  );
  assert.equal(
    await page.locator(".sync-banner").evaluate((el) => el.hidden),
    true,
  );

  await page.locator('[data-view="production"]').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(800);
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
    "mobile overflow",
  );
  await page.screenshot({ path: path.join(dir, "mobile.png"), fullPage: true });
  await page.locator('[data-view="board"]').click();
  await page.waitForTimeout(300);
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
    "mobile board overflow",
  );
  await page.screenshot({ path: path.join(dir, "board-mobile.png"), fullPage: false });
  assert.equal(errors.length, 0, errors.join("\n"));
  // Same-browser tabs must not silently overwrite one another, and lost POST responses must dedupe.
  const other = await page.context().newPage();
  await other.goto(app.base);
  await other.waitForFunction(() => window.CineStore && window.CineProduction);
  await page.evaluate(() => {
    const p = CineStore.get("projects");
    p[0].name = "new from first";
    CineStore.set("projects", p);
    return CineStore.flush();
  });
  const conflict = await other.evaluate(async () => {
    const p = CineStore.get("projects");
    p[0].name = "stale from second";
    CineStore.set("projects", p);
    try {
      await CineStore.flush();
      return false;
    } catch {
      return true;
    }
  });
  assert.equal(conflict, true);
  assert.equal(
    (await (await app.request("/api/state")).json()).projects[0].name,
    "new from first",
  );
  await other.close({ runBeforeUnload: false });
  const deduped = await page.evaluate(async () => {
    const original = window.fetch;
    const ids = [];
    let n = 0;
    window.fetch = async (_url, opts) => {
      ids.push(opts.headers["Idempotency-Key"]);
      if (n++ === 0) throw new Error("simulated lost response");
      return new Response(JSON.stringify({ jobId: "fake" }), { status: 202 });
    };
    try {
      try {
        await CineJobs.submit("/audit", { prompt: "same" });
      } catch {}
      await CineJobs.submit("/audit", { prompt: "same" });
      return ids[0] === ids[1];
    } finally {
      window.fetch = original;
    }
  });
  assert.equal(deduped, true);
  const out = path.join(process.cwd(), "doc/reports/2026-12-01-implementation");
  await fs.mkdir(out, { recursive: true });
  await exec("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-ss",
    "0.5",
    "-i",
    path.join(dir, "videos", renderedJob.result.localUrl.split("/").pop()),
    "-frames:v",
    "1",
    path.join(out, "render-caption-frame.png"),
  ]);
  await fs.copyFile(
    path.join(dir, "editor.png"),
    path.join(out, "editor-desktop.png"),
  );
  await fs.copyFile(
    path.join(dir, "mobile.png"),
    path.join(out, "editor-mobile.png"),
  );
  await fs.copyFile(path.join(dir, "board.png"), path.join(out, "board-desktop.png"));
  await fs.copyFile(path.join(dir, "board-mobile.png"), path.join(out, "board-mobile.png"));
  console.log(
    JSON.stringify(
      {
        browser: "chromium",
        checks: [
          "startup",
          "view switching",
          "provider list + per-provider defaults",
          "custom model settings + top-bar quick add",
          "asset upload",
          "timeline editing",
          "subtitle editing",
          "optimistic save",
          "real background render",
          "project persistence after reload",
          "storyboard canvas (nodes, inspector, camera prompt, animatic, CSV, positions)",
          "inspector auto-collapse + help popover",
          "tab gap + canvas maximize",
          "save after no-diff write",
          "mobile layout",
          "two-tab conflict",
          "lost-response idempotency",
        ],
        pageErrors: errors,
        screenshots: out,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await app?.close();
  await fs.rm(dir, { recursive: true, force: true });
}
