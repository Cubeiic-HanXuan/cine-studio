import fs from "node:fs";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";

const suppliedFont = process.env.CINE_SUBTITLE_FONT_PATH;
if (suppliedFont && fs.existsSync(suppliedFont))
  GlobalFonts.registerFromPath(suppliedFont, "CineSubtitle");

// Render plain text into transparent PNG frames; no libass or drawtext build is required.
// At most the current cue image is cached, keeping memory independent of episode duration.
export async function* subtitleFrames(timeline) {
  const { width, height, fps, subtitles, duration } = timeline;
  const canvas = createCanvas(width, height),
    ctx = canvas.getContext("2d");
  const size = Math.round(width * 0.045);
  ctx.font = `${size}px "CineSubtitle", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.lineJoin = "round";
  const maxWidth = width * 0.88,
    lineHeight = size * 1.4;
  let lastKey = null,
    buffer;
  for (let frame = 0; frame < Math.ceil(duration * fps); frame++) {
    const time = frame / fps;
    const active = subtitles.filter((c) => c.start <= time && c.end > time);
    const key = active.map((c) => c.text).join("\n");
    if (key !== lastKey) {
      ctx.clearRect(0, 0, width, height);
      const lines = [];
      for (const paragraph of key.split("\n")) {
        let line = "";
        for (const char of paragraph) {
          if (line && ctx.measureText(line + char).width > maxWidth) {
            lines.push(line);
            line = char;
          } else line += char;
        }
        if (line) lines.push(line);
      }
      const shown = lines.slice(-6);
      shown.forEach((line, index) => {
        const y = height * 0.91 - (shown.length - index - 1) * lineHeight;
        ctx.strokeStyle = "#101018";
        ctx.lineWidth = Math.max(3, size / 9);
        ctx.strokeText(line, width / 2, y);
        ctx.fillStyle = "#ffffff";
        ctx.fillText(line, width / 2, y);
      });
      buffer = canvas.toBuffer("image/png");
      lastKey = key;
    }
    yield buffer;
  }
}
