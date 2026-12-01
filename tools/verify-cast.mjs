/**
 * 对 doc/storyboard/EP*.json 里全部镜头跑一遍角色识别与 <Picture N> 注入，
 * 逐条断言正确性并打印统计。691 条 prompt 靠肉眼是看不出问题的，
 * 子串误伤、标签跳号、结构被破坏这三类错误只有全量跑一遍才暴露得出来。
 *
 * 用法：node tools/verify-cast.mjs
 */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------
// 最小 DOM 桩：characters.js 是浏览器脚本，这里只为了取出它导出的纯函数。
// 所有 getElementById 返回 null，加载末尾的 renderCharacters() 会自己提前 return。
// ---------------------------------------------------------------------------
function stubEl() {
  return {
    style: {}, dataset: {}, value: "", type: "", accept: "", multiple: false, rows: 0,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild: (c) => c, append() {}, addEventListener() {}, removeEventListener() {},
    setAttribute() {}, removeAttribute() {}, remove() {}, focus() {}, select() {},
    querySelector: () => null, querySelectorAll: () => [],
    innerHTML: "", textContent: "", title: "", placeholder: "", autocomplete: "",
  };
}

function loadCineCast() {
  const src = fs.readFileSync(path.join(ROOT, "public", "characters.js"), "utf8");
  const body = stubEl();
  const sandbox = {
    console,
    window: { CineCharacters: { characters: [], maxRefsPerShot: 4 } },
    document: {
      body,
      createElement: stubEl,
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: () => Promise.reject(new Error("no network in verify")),
  };
  vm.runInNewContext(src, sandbox, { filename: "characters.js" });
  if (!sandbox.window.CineCast) throw new Error("characters.js 没有导出 CineCast");
  return sandbox.window.CineCast;
}

// ---------------------------------------------------------------------------
// 测试数据：拿 shot-bible 的 25 个角色建一份「每人都有定妆照」的角色库
// ---------------------------------------------------------------------------
function buildCharacters() {
  const bible = JSON.parse(fs.readFileSync(path.join(ROOT, "tools", "shot-bible.json"), "utf8"));
  return Object.entries(bible.characters).map(([name, spec], i) => ({
    id: "c_" + i,
    name,
    aliases: [],
    desc: spec.base || "",
    refs: [{ id: "r_" + i, url: `https://example.test/${i}.png`, localUrl: null, name, primary: true }],
    order: i,
  }));
}

// 独立于被测代码的人设块解析，用来交叉验证 detectCastNames
function parseCastBlock(desc) {
  const m = /^人设\n([\s\S]*?)(\n\n|$)/.exec(desc || "");
  if (!m) return null;
  const names = [];
  for (const line of m[1].split("\n")) {
    const mm = /^([^：:\n]{1,8})[：:]/.exec(line.trim());
    if (mm) names.push(mm[1].trim());
  }
  return names;
}

const countOf = (s, re) => (s.match(re) || []).length;

// ---------------------------------------------------------------------------
// 跑测试
// ---------------------------------------------------------------------------
const CineCast = loadCineCast();
const chars = buildCharacters();
const CAP = 4;

const files = fs
  .readdirSync(path.join(ROOT, "doc", "storyboard"))
  .filter((f) => /^EP\d+\.json$/.test(f))
  .sort();

const failures = [];
const pickDist = new Map();
let totalShots = 0;
let noCast = 0;
let capped = 0;
let taggedShots = 0;

for (const file of files) {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "doc", "storyboard", file), "utf8"));
  data.shots.forEach((shot, si) => {
    totalShots++;
    const where = `${file}#${si + 1}`;
    const desc = shot.description || "";
    const fail = (msg) => failures.push(`${where}: ${msg}`);

    // --- 1. 识别结果应与独立解析的人设块完全一致 ---
    const names = CineCast.detectCastNames(desc, chars);
    const expected = parseCastBlock(desc);
    if (expected === null) {
      if (names.length) fail(`无人设块却识别出 ${names.length} 个角色：${names.join("、")}`);
      noCast++;
    } else if (names.join("|") !== expected.join("|")) {
      fail(`识别结果不匹配\n    实际: ${names.join("、")}\n    预期: ${expected.join("、")}`);
    }

    // --- 2. picks 的下标必须是连续的 1..N（<Picture N> 就是 images[] 的下标）---
    const picks = CineCast.pickRefs(shot, chars, CAP);
    pickDist.set(picks.length, (pickDist.get(picks.length) || 0) + 1);
    if (picks.length) taggedShots++;
    if ((expected ? expected.length : 0) > CAP) capped++;
    picks.forEach((p, i) => {
      if (p.index !== i + 1) fail(`picks 下标不连续：第 ${i} 项 index=${p.index}`);
    });
    if (picks.length > CAP) fail(`picks 超出上限：${picks.length} > ${CAP}`);

    const out = CineCast.injectCast(desc, picks);

    // --- 3. 结构完整性：剥掉所有标签后必须与原文逐字节相同 ---
    // 这条最硬 —— 它证明注入只「加标签」，没有改动、吞掉或重排任何原文。
    const stripped = out.replace(/=?<Picture \d+>/g, "");
    if (stripped !== desc) {
      const at = [...desc].findIndex((ch, i) => ch !== stripped[i]);
      fail(`注入破坏了原文（首个差异 @${at}）\n    原文: ${JSON.stringify(desc.slice(Math.max(0, at - 20), at + 30))}\n    还原: ${JSON.stringify(stripped.slice(Math.max(0, at - 20), at + 30))}`);
    }

    // --- 4. 行数不变 ---
    if (countOf(out, /^分镜 \d+，/gm) !== countOf(desc, /^分镜 \d+，/gm)) {
      fail("画面内容的子分镜行数变了");
    }

    // --- 5. 每个标签都必须紧跟在对应角色的名字后面（防子串误伤）---
    const tagRe = /(=?)<Picture (\d+)>/g;
    let m;
    while ((m = tagRe.exec(out))) {
      const n = Number(m[2]);
      if (n < 1 || n > picks.length) {
        fail(`标签 <Picture ${n}> 越界（本镜只有 ${picks.length} 张图）`);
        continue;
      }
      const before = out.slice(0, m.index);
      const labels = picks[n - 1].labels;
      if (!labels.some((l) => before.endsWith(l))) {
        fail(`<Picture ${n}> 前面不是「${labels.join("/")}」，而是 ${JSON.stringify(before.slice(-12))}`);
      }
    }

    // --- 6. 无重复标签 ---
    if (/<Picture \d+>\s*=?<Picture \d+>/.test(out)) fail("出现了连续重复的标签");

    // --- 7. 每个 pick 都应在人设块里拿到标签 ---
    const headBlock = /^人设\n([\s\S]*?)(\n\n|$)/.exec(out);
    if (picks.length && headBlock) {
      picks.forEach((p) => {
        if (!headBlock[1].includes(`<Picture ${p.index}>`)) {
          fail(`${p.character.name} 的 <Picture ${p.index}> 没有注入到人设块`);
        }
      });
    }
  });
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------
console.log(`\n扫描 ${files.length} 个剧集文件，共 ${totalShots} 条镜头（上限 ${CAP} 张/镜）\n`);
console.log(`  可用参考图的镜头  ${taggedShots} / ${totalShots}`);
console.log(`  纯空镜（无人设）  ${noCast}`);
console.log(`  触发上限被截断    ${capped}`);
console.log(`  每镜参考图数分布  ${JSON.stringify(Object.fromEntries([...pickDist.entries()].sort((a, b) => a[0] - b[0])))}\n`);

if (failures.length) {
  console.log(`✗ ${failures.length} 条断言失败：\n`);
  failures.slice(0, 25).forEach((f) => console.log("  " + f));
  if (failures.length > 25) console.log(`\n  …还有 ${failures.length - 25} 条`);
  process.exit(1);
}
console.log("✓ 全部断言通过\n");
