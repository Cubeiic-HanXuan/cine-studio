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
  console.log(
    JSON.stringify(
      {
        browser: "chromium",
        checks: [
          "startup",
          "view switching",
          "asset upload",
          "timeline editing",
          "subtitle editing",
          "optimistic save",
          "real background render",
          "project persistence after reload",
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
