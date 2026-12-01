import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { Store } from "../server/database.js";
import { MediaStore, probe } from "../server/media.js";
import { createRenderer, validateTimeline, toSrt } from "../server/render.js";
import { temp, fixture, exec } from "./helpers.mjs";

test("real FFmpeg trims, concatenates, mixes audio, burns subtitles and produces validated delivery", async () => {
  const dir = await temp();
  const store = new Store(path.join(dir, "data"));
  const media = new MediaStore({
    store,
    dataDir: path.join(dir, "data"),
    videoDir: () => path.join(dir, "videos"),
    imageDir: () => path.join(dir, "images"),
  });
  try {
    const files = await fixture(dir);
    const video = await media.ingest(files.video, {
      kind: "video",
      name: "video",
    });
    const audio = await media.ingest(files.audio, {
      kind: "audio",
      name: "voice",
    });
    const silent = path.join(dir, "silent.mp4");
    await exec("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      files.video,
      "-an",
      "-c:v",
      "copy",
      silent,
    ]);
    const silentAsset = await media.ingest(silent, { kind: "video" });
    const timeline = {
      name: "测试成片",
      width: 720,
      height: 720,
      fps: 25,
      clips: [
        { assetId: video.id, sourceIn: 0.2, sourceOut: 1 },
        { assetId: silentAsset.id, sourceIn: 0, sourceOut: 0.8 },
      ],
      audioTracks: [{ assetId: audio.id, start: 0.2, volume: 0.2 }],
      subtitles: [{ start: 0.1, end: 1.4, text: "测试字幕 Test" }],
      originalAudio: true,
      burnSubtitles: true,
    };
    assert.throws(
      () =>
        validateTimeline(
          {
            ...timeline,
            clips: [{ assetId: video.id, sourceIn: 2, sourceOut: 3 }],
          },
          media,
        ),
      /裁剪/,
    );
    const result = await createRenderer(media)(timeline);
    const info = await probe(result.filePath);
    assert.equal(info.width, 720);
    assert.equal(info.height, 720);
    assert(info.hasAudio);
    assert(Math.abs(info.duration - 1.6) < 0.15);
    assert(result.subtitleUrl);
    assert.match(toSrt(timeline.subtitles), /00:00:00,100 --> 00:00:01,400/);
    const invalid = path.join(dir, "fake.mp4");
    await fs.writeFile(invalid, "not video");
    await assert.rejects(media.ingest(invalid), /不支持/);
  } finally {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
