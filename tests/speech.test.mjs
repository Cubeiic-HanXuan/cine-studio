import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Store } from "../server/database.js";
import { MediaStore } from "../server/media.js";
import { createSpeech } from "../server/render.js";
import { temp, fixture } from "./helpers.mjs";

test("speech adapter escapes text, keeps key server-side and validates returned audio", async () => {
  const dir = await temp();
  let store;
  const original = globalThis.fetch;
  try {
    const files = await fixture(dir);
    store = new Store(path.join(dir, "data"));
    const media = new MediaStore({
      store,
      dataDir: path.join(dir, "data"),
      videoDir: () => path.join(dir, "videos"),
      imageDir: () => path.join(dir, "images"),
    });
    let request;
    globalThis.fetch = async (url, options) => {
      request = { url, options };
      return new Response(await fs.readFile(files.audio), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    };
    const generate = createSpeech(media, () => ({
      speechKey: "private-test-key",
      speechRegion: "eastus",
    }));
    const asset = await generate({
      text: "你好 <voice> & test",
      voice: "zh-CN-XiaoxiaoNeural",
      characterId: "c1",
    });
    assert.equal(asset.kind, "audio");
    assert(asset.duration > 0);
    assert.match(request.options.body, /&lt;voice&gt; &amp; test/);
    assert.equal(
      request.options.headers["Ocp-Apim-Subscription-Key"],
      "private-test-key",
    );
    assert(!JSON.stringify(asset).includes("private-test-key"));
    await assert.rejects(
      generate({ text: "test", voice: 'malicious" voice=' }),
      /音色名称/,
    );
  } finally {
    globalThis.fetch = original;
    store?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
