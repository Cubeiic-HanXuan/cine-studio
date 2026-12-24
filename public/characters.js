/* ==========================================================================
   CineStudio — 角色库
   两部分职责：
     1. window.CineCast：供 storyboard.js 调用的纯函数（识别角色 / 选参考图 / 注入标签）
     2. 「角色库」视图：角色 CRUD + 定妆照生成与上传

   为什么要有这一层：分镜 prompt 里的「人设」块只是文字描述，纯文生视频下
   同一个角色每镜长相都不一样。给角色配一张定妆照，走 reference 模式把图连同
   <Picture N> 标签一起发出去，脸才能锁住。

   依赖 app.js 先加载（el / toast / uid / esc / openDialog）。
   必须排在 storyboard.js 之前（见 store.js 的加载顺序）。
   ========================================================================== */

"use strict";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
const PROJECTS_KEY_C = "agnes.studio.projects.v1";

// 定妆照：竖版对齐剧集的 9:16，用同步图片接口生成
const PORTRAIT_SIZE = "768x1024";
const PORTRAIT_MODEL = "agnes-image-2.5-flash";

// 定妆照提示词模板。留白背景 + 平光是为了让模型把注意力放在脸和服装上，
// 参考图带了环境光影反而会污染后续镜头的影调。
function portraitPrompt(desc) {
  return (
    (desc || "").trim().replace(/[。.]$/, "") +
    "。正面半身定妆照，中性表情，直视镜头，纯色中灰背景，柔和均匀的影棚布光，" +
    "真人实拍质感，高品质影视剧写实服化道，面部五官清晰，无文字、无水印、无字幕。"
  );
}

// 人设块：整段以「人设\n」开头，到第一个空行为止
const CAST_BLOCK_RE = /^人设\n([\s\S]*?)(\n\n|$)/;
// 人设行：「角色名：描述。」——已验证 691 条镜头里 2011 行全部命中
const CAST_LINE_RE = /^([^：:\n]{1,8})[：:]/;
const BODY_MARK = "\n画面内容\n";

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
let characters = (window.CineCharacters && window.CineCharacters.characters) || [];
let maxRefsPerShot = (window.CineCharacters && window.CineCharacters.maxRefsPerShot) || 4;
let charSearch = "";
const changeHandlers = [];

function notifyChange() {
  changeHandlers.forEach((fn) => {
    try { fn(); } catch (err) { console.warn("[characters]", err.message); }
  });
}

// ===========================================================================
// 纯函数区 —— 不碰 DOM，storyboard.js 与验证脚本都用这一份
// ===========================================================================

// 角色的主参考图：标了 primary 的优先，否则取第一张
function primaryRef(c) {
  if (!c || !Array.isArray(c.refs) || !c.refs.length) return null;
  return c.refs.find((r) => r.primary) || c.refs[0];
}

// 按名字或别名找角色
function findByLabel(list, label) {
  if (!label) return null;
  return (
    list.find((c) => c.name === label) ||
    list.find((c) => Array.isArray(c.aliases) && c.aliases.includes(label)) ||
    null
  );
}

// 角色的全部可识别标签（正名 + 别名）
function labelsOf(c) {
  return [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])].filter(Boolean);
}

/**
 * 从镜头描述里解析出场角色名，保持顺序。
 * 主路径走「人设」块 —— 那是 gen-shots.py 按首次出现顺序生成的权威名单，
 * 第一个通常就是本镜主角，正好可以当参考图的优先级。
 * 人设块缺失（纯空镜）时才回退到全文扫描。
 */
function detectCastNames(description, list) {
  const text = String(description || "");
  const m = CAST_BLOCK_RE.exec(text);
  if (m) {
    const names = [];
    for (const line of m[1].split("\n")) {
      const mm = CAST_LINE_RE.exec(line.trim());
      if (mm) names.push(mm[1].trim());
    }
    if (names.length) return names;
  }
  return scanNames(text, list || characters);
}

/**
 * 全文扫描回退。必须防子串误伤：长标签先占住区间，
 * 短标签再命中同一段文字时直接跳过（否则自建角色「默」会把「陈默」吃掉）。
 */
function scanNames(text, list) {
  const items = [];
  for (const c of list) {
    for (const label of labelsOf(c)) items.push({ label, name: c.name });
  }
  items.sort((a, b) => b.label.length - a.label.length);

  const taken = [];
  const firstAt = new Map();
  for (const { label, name } of items) {
    let from = 0;
    while (from <= text.length - label.length) {
      const i = text.indexOf(label, from);
      if (i < 0) break;
      const end = i + label.length;
      if (taken.some(([s, t]) => i < t && end > s)) { from = i + 1; continue; }
      taken.push([i, end]);
      if (!firstAt.has(name) || i < firstAt.get(name)) firstAt.set(name, i);
      from = end;
    }
  }
  return [...firstAt.entries()].sort((a, b) => a[1] - b[1]).map(([n]) => n);
}

/**
 * 镜头的最终角色名单。
 *   shot.cast 为数组 → 用户手动覆盖，按 id 取（[] 表示本镜明确不用参考图）
 *   shot.cast 为空   → 跟随自动识别
 * 返回 [{ label, character|null }]，label 是在文本里实际出现的那个名字。
 */
function resolveCast(shot, list) {
  const chars = list || characters;
  if (Array.isArray(shot.cast)) {
    return shot.cast
      .map((id) => {
        const c = chars.find((x) => x.id === id);
        return c ? { label: c.name, character: c } : null;
      })
      .filter(Boolean);
  }
  return detectCastNames(shot.description, chars).map((label) => ({
    label,
    character: findByLabel(chars, label),
  }));
}

/**
 * 选出本镜真正要发出去的参考图。
 * 只有「已建档 + 有定妆照」的角色才占 <Picture N> 槽位；
 * 超过上限时按人设块顺序取前 N，被截掉的角色仍保留纯文字人设。
 */
function pickRefs(shot, list, cap) {
  const limit = Math.max(1, Math.min(5, cap || maxRefsPerShot));
  const picks = [];
  for (const item of resolveCast(shot, list)) {
    if (!item.character) continue;
    const variantId = shot.castVariants?.[item.character.id];
    const variant = item.character.variants?.find(v => v.id === variantId);
    const ref = variant?.refs?.length ? primaryRef(variant) : primaryRef(item.character);
    if (!ref || !ref.url) continue;
    if (picks.some((p) => p.character.id === item.character.id)) continue; // 同角色只占一格
    picks.push({
      character: item.character,
      ref,
      label: item.label,
      labels: labelsOf(item.character),
      index: picks.length + 1, // <Picture N> 的 N 就是 images[] 的下标，必须连续
    });
    if (picks.length >= limit) break;
  }
  return picks;
}

// 人设块的一行：「陈默：…」→「陈默<Picture 1>：…」
function injectCastLine(line, picks) {
  for (const p of picks) {
    for (const label of p.labels) {
      if (line.startsWith(label + "<Picture")) return line; // 已带标签
      if (line.startsWith(label + "：") || line.startsWith(label + ":")) {
        return label + "<Picture " + p.index + ">" + line.slice(label.length);
      }
    }
  }
  return line;
}

/**
 * 画面内容里的一行（一个子分镜）：每个角色只在首次出现处加一次 =<Picture N>。
 * 不做全量替换 —— 一条 prompt 里「陈默」可能出现四五次，全加会把句子撑烂。
 * 两趟走：先在原串上定位并解决冲突，再从右往左插入，避免偏移串位。
 */
function injectBodyLine(line, picks) {
  if (!line.trim()) return line;
  const items = [];
  for (const p of picks) for (const label of p.labels) items.push({ label, p });
  items.sort((a, b) => b.label.length - a.label.length); // 长名优先，防子串误伤

  const taken = [];
  const inserts = [];
  const done = new Set();

  for (const { label, p } of items) {
    if (done.has(p.index)) continue;
    let from = 0;
    while (from <= line.length - label.length) {
      const i = line.indexOf(label, from);
      if (i < 0) break;
      const end = i + label.length;
      if (taken.some(([s, t]) => i < t && end > s)) { from = i + 1; continue; }
      taken.push([i, end]);
      done.add(p.index);
      // 原文里已经带了标签就只占位，不重复插
      if (!/^=?<Picture\s*\d+>/.test(line.slice(end))) {
        inserts.push({ at: end, text: "=<Picture " + p.index + ">" });
      }
      break;
    }
  }
  if (!inserts.length) return line;

  inserts.sort((a, b) => b.at - a.at);
  let out = line;
  for (const ins of inserts) out = out.slice(0, ins.at) + ins.text + out.slice(ins.at);
  return out;
}

/**
 * 把 <Picture N> 注入到镜头 prompt。非破坏性：只返回新串，不改 shot.description。
 * 格式沿用实测有效的那版：人设块里紧贴名字放在冒号前，正文里用「名字=<Picture N>」。
 */
function injectCast(description, picks) {
  let text = String(description || "");
  if (!picks || !picks.length) return text;

  // 1) 人设块
  const m = CAST_BLOCK_RE.exec(text);
  if (m) {
    const lines = m[1].split("\n").map((line) => injectCastLine(line, picks));
    text = "人设\n" + lines.join("\n") + m[2] + text.slice(m[0].length);
  }

  // 2) 画面内容块（人设块已处理完，这里只动 BODY_MARK 之后的部分）
  const at = text.indexOf(BODY_MARK);
  if (at >= 0) {
    const head = text.slice(0, at + BODY_MARK.length);
    const body = text
      .slice(at + BODY_MARK.length)
      .split("\n")
      .map((line) => injectBodyLine(line, picks))
      .join("\n");
    text = head + body;
  } else if (!m) {
    text = text.split("\n").map(line => injectBodyLine(line, picks)).join("\n");
  }
  return text;
}

// 对外接口
window.CineCast = {
  detectCastNames,
  resolveCast,
  pickRefs,
  injectCast,
  primaryRef,
  findByLabel,
  all: () => characters,
  cap: () => maxRefsPerShot,
  onChange: (fn) => changeHandlers.push(fn),
  // 分镜里对未建档的角色一键建档用
  create: (name, desc) => saveCharacter({ name, desc: desc || "", aliases: [], refs: [] }),
};

// ===========================================================================
// 视图区
// ===========================================================================
const charView = document.getElementById("charactersView");
const charList = document.getElementById("charList");
const charCount = document.getElementById("charCount");
const charSearchInput = document.getElementById("charSearch");
const charCapSelect = document.getElementById("charCap");

// 统计每个角色在所有剧本里出现的镜头数，帮你判断先给谁配定妆照
function usageStats() {
  const counts = new Map();
  let projects = [];
  try {
    projects = window.CineStore ? CineStore.get("projects") : JSON.parse(localStorage.getItem(PROJECTS_KEY_C) || "[]");
  } catch { projects = []; }
  if (!Array.isArray(projects)) return counts;

  for (const p of projects) {
    for (const s of Array.isArray(p.shots) ? p.shots : []) {
      for (const name of detectCastNames(s.description, characters)) {
        const c = findByLabel(characters, name);
        const key = c ? c.id : "?" + name;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
  }
  return counts;
}

function renderCharacters() {
  if (!charList) return;
  const stats = usageStats();
  const q = charSearch.trim();
  const shown = q
    ? characters.filter(
        (c) => c.name.includes(q) || (c.desc || "").includes(q) || (c.aliases || []).some((a) => a.includes(q))
      )
    : characters;

  const withRef = characters.filter((c) => primaryRef(c)).length;
  if (charCount) {
    charCount.textContent = characters.length
      ? `共 ${characters.length} 个角色 · ${withRef} 个已配定妆照`
      : "";
  }

  charList.innerHTML = "";
  if (!characters.length) {
    const empty = el("div", "empty");
    empty.innerHTML = `<div class="empty__film" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none"><circle cx="32" cy="24" r="10" stroke="currentColor" stroke-width="1.6"/><path d="M14 52c0-9.9 8.1-18 18-18s18 8.1 18 18" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </div>
      <p class="empty__title">还没有角色</p>
      <p class="empty__sub">点「从 shot-bible 导入」一次性建档，或手动新建</p>`;
    charList.appendChild(empty);
    return;
  }
  if (!shown.length) {
    const empty = el("div", "empty");
    empty.innerHTML = `<p class="empty__title">没有匹配的角色</p><p class="empty__sub">换个关键词试试</p>`;
    charList.appendChild(empty);
    return;
  }

  shown.forEach((c) => charList.appendChild(makeCharCard(c, stats.get(c.id) || 0)));
}

function makeCharCard(c, uses) {
  const card = el("div", "char-card");
  card.dataset.id = c.id;

  // ---- 左：参考图 ----
  const media = el("div", "char-card__media");
  renderCharRefs(c, media);

  // ---- 右：信息 ----
  const info = el("div", "char-card__info");

  const head = el("div", "char-card__head");
  const name = el("input", "shot-input char-card__name");
  name.type = "text";
  name.value = c.name;
  name.placeholder = "角色名";
  name.addEventListener("change", () => {
    const v = name.value.trim();
    if (!v || v === c.name) { name.value = c.name; return; }
    saveCharacter({ ...c, name: v });
  });

  const useTag = el("span", "char-card__uses");
  useTag.textContent = uses ? `${uses} 镜出场` : "未出场";
  useTag.title = "统计自所有已导入剧本的镜头描述";
  head.append(name, useTag);
  info.appendChild(head);

  const aliasRow = el("input", "shot-input char-card__alias");
  aliasRow.type = "text";
  aliasRow.value = (c.aliases || []).join("、");
  aliasRow.placeholder = "别名（顿号分隔，参与自动识别）";
  aliasRow.addEventListener("change", () => {
    const list = aliasRow.value.split(/[、,，]/).map((s) => s.trim()).filter(Boolean);
    saveCharacter({ ...c, aliases: list });
  });
  info.appendChild(aliasRow);

  const desc = el("textarea", "shot-textarea char-card__desc");
  desc.rows = 2;
  desc.value = c.desc || "";
  desc.placeholder = "外貌描述（用作生成定妆照的提示词种子）";
  desc.addEventListener("change", () => saveCharacter({ ...c, desc: desc.value }));
  info.appendChild(desc);

  // ---- 操作 ----
  const actions = el("div", "task__actions");

  const genBtn = el("button", "mini-btn");
  genBtn.type = "button";
  genBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="5" width="17" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="10" r="1.6" fill="currentColor"/><path d="M4.5 17l4.5-4.5 3.2 3.2 2.3-2.3 5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>生成定妆照`;
  genBtn.addEventListener("click", () => generatePortrait(c, genBtn));
  actions.appendChild(genBtn);

  const upBtn = el("button", "mini-btn");
  upBtn.type = "button";
  upBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>上传图片`;
  upBtn.addEventListener("click", () => pickCharRef(c));
  actions.appendChild(upBtn);

  const delBtn = el("button", "mini-btn mini-btn--danger");
  delBtn.type = "button";
  delBtn.textContent = "删除角色";
  delBtn.addEventListener("click", async () => {
    const ok = await openDialog({
      title: "删除角色",
      message: `确定删除「<b>${esc(c.name)}</b>」吗？其定妆照关联会一并移除，分镜里该角色将回退为纯文字人设。`,
      confirmText: "删除",
      danger: true,
    });
    if (ok) deleteCharacter(c);
  });
  actions.appendChild(delBtn);

  const variantsBtn = el("button", "mini-btn"); variantsBtn.type = "button"; variantsBtn.textContent = "造型阶段（" + (c.variants?.length || 0) + "）";
  variantsBtn.addEventListener("click", () => { if (window.CineProduction) CineProduction.editVariants(c); });
  actions.append(variantsBtn);
  info.appendChild(actions);
  card.append(media, info);
  return card;
}

function renderCharRefs(c, mediaEl) {
  if (!mediaEl) return;
  mediaEl.innerHTML = "";
  const list = el("div", "media-list");

  (c.refs || []).forEach((r) => {
    const t = el("div", "thumb thumb--image" + (r.uploading ? " is-uploading" : ""));
    const img = el("img");
    img.src = r.localUrl || r.url;
    img.alt = r.name || c.name;
    t.appendChild(img);

    if (r.primary) {
      const idx = el("span", "thumb__idx");
      idx.textContent = "主图";
      t.appendChild(idx);
    } else if (!r.uploading) {
      const set = el("button", "thumb__set");
      set.type = "button";
      set.textContent = "设为主图";
      set.title = "发给模型的就是主图";
      set.addEventListener("click", () => {
        saveCharacter({ ...c, refs: c.refs.map((x) => ({ ...x, primary: x.id === r.id })) });
      });
      t.appendChild(set);
    }

    if (r.uploading) {
      const s = el("div", "thumb__status");
      s.appendChild(el("span", "spinner"));
      t.appendChild(s);
    } else {
      const x = el("button", "thumb__x");
      x.type = "button";
      x.textContent = "✕";
      x.title = "移除";
      x.addEventListener("click", () => {
        saveCharacter({ ...c, refs: c.refs.filter((x2) => x2.id !== r.id) });
      });
      t.appendChild(x);
    }
    list.appendChild(t);
  });

  if (!(c.refs || []).length) {
    const hint = el("div", "char-noref");
    hint.textContent = "未配定妆照";
    hint.title = "没有定妆照的角色不会占用 <Picture N> 槽位，该镜头仍走纯文字人设";
    list.appendChild(hint);
  }
  mediaEl.appendChild(list);
}

// ---------------------------------------------------------------------------
// 角色 CRUD
// ---------------------------------------------------------------------------
async function saveCharacter(payload) {
  try {
    const res = await fetch("/api/characters", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast(data.error || "保存失败", "err", 5000); renderCharacters(); return null; }

    const i = characters.findIndex((c) => c.id === data.character.id);
    if (i >= 0) characters[i] = data.character;
    else characters.push(data.character);
    renderCharacters();
    notifyChange();
    return data.character;
  } catch (err) {
    toast("保存失败：" + err.message, "err");
    return null;
  }
}

async function deleteCharacter(c) {
  try {
    const res = await fetch("/api/characters/" + encodeURIComponent(c.id), { method: "DELETE" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      toast(data.error || "删除失败", "err");
      return;
    }
    characters = characters.filter((x) => x.id !== c.id);
    renderCharacters();
    notifyChange();
    toast("已删除角色「" + c.name + "」", "info", 2400);
  } catch (err) {
    toast("删除失败：" + err.message, "err");
  }
}

async function addCharacter() {
  const name = await openDialog({
    title: "新建角色",
    inputLabel: "角色名",
    inputPlaceholder: "与分镜「人设」块里的写法保持一致",
    confirmText: "创建",
    hasInput: true,
  });
  if (!name) return;
  const c = await saveCharacter({ name, desc: "", aliases: [], refs: [] });
  if (c) toast("已创建角色「" + c.name + "」，接着配张定妆照", "ok", 3200);
}

async function importBible() {
  const ok = await openDialog({
    title: "从 shot-bible 导入角色",
    message: "读取 <b>tools/shot-bible.json</b> 里的角色词条建档（只带名字与外貌描述，定妆照需另配）。已存在的同名角色会跳过。",
    confirmText: "导入",
  });
  if (!ok) return;
  try {
    const res = await fetch("/api/characters/import-bible", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast(data.error || "导入失败", "err", 5000); return; }
    await reloadCharacters();
    toast(`已导入 ${data.added} 个角色（跳过 ${data.skipped} 个同名）`, "ok", 4000);
  } catch (err) {
    toast("导入失败：" + err.message, "err");
  }
}

async function reloadCharacters() {
  try {
    const res = await fetch("/api/characters");
    const data = await res.json();
    characters = Array.isArray(data.characters) ? data.characters : [];
    maxRefsPerShot = data.maxRefsPerShot || 4;
    if (charCapSelect) charCapSelect.value = String(maxRefsPerShot);
    renderCharacters();
    notifyChange();
  } catch (err) {
    toast("角色库加载失败：" + err.message, "err");
  }
}

// ---------------------------------------------------------------------------
// 定妆照：上传
// ---------------------------------------------------------------------------
const charFileInput = document.createElement("input");
charFileInput.type = "file";
charFileInput.accept = "image/*";
charFileInput.multiple = true;
charFileInput.style.display = "none";
document.body.appendChild(charFileInput);
let charRefTarget = null;

charFileInput.addEventListener("change", async () => {
  const files = [...charFileInput.files];
  const target = charRefTarget;
  charRefTarget = null;
  charFileInput.value = "";
  if (!target || !files.length) return;
  for (const f of files) await uploadCharRef(target, f);
});

function pickCharRef(c) {
  charRefTarget = c;
  charFileInput.click();
}

async function uploadCharRef(c, file) {
  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "上传失败");
    const fresh = characters.find((x) => x.id === c.id) || c;
    const refs = [
      ...(fresh.refs || []),
      { id: uid().slice(0, 8), url: data.url, localUrl: data.localUrl || null, name: data.name || file.name, primary: false },
    ];
    await saveCharacter({ ...fresh, refs });
    toast("已添加参考图", "ok", 2000);
  } catch (err) {
    toast("参考图上传失败：" + err.message, "err", 5000);
  }
}

// ---------------------------------------------------------------------------
// 定妆照：生成（同步图片接口，几秒到几十秒）
// ---------------------------------------------------------------------------
async function generatePortrait(c, btn) {
  const prompt = await openDialog({
    title: "生成定妆照 · " + c.name,
    message: "后台生成并保存定妆照。需要提交视频时会刷新参考图地址。关闭页面后可从制作台素材库选用。",
    inputLabel: "提示词",
    inputValue: portraitPrompt(c.desc),
    confirmText: "生成",
    hasInput: true,
    multiline: true,
    wide: true,
  });
  if (!prompt) return;

  if (btn) { btn.disabled = true; btn.classList.add("is-busy"); btn.textContent = "生成中…"; }
  toast("正在生成定妆照，约需几秒到几十秒…", "info", 4000);
  try {
    const data = await CineJobs.image({
      provider: window.CineModels?.provider?.() || "agnes",
      prompt,
      size: PORTRAIT_SIZE,
      model: window.CineModels?.imageModel?.() || PORTRAIT_MODEL,
    }, {characterId:c.id});

    const first = Array.isArray(data.data) ? data.data[0] : null;
    const remote = first?.url;
    if (!remote) throw new Error("响应中未包含图片地址");

    // 转成长期可用的参考图：落盘 + 转存图床
    const conv = await fetch("/api/characters/ref", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: remote }),
    });
    const cd = await conv.json().catch(() => ({}));
    if (!conv.ok) throw new Error(cd.error || "转存失败");
    if (!cd.hosted) {
      toast("定妆照已保存；远程发布暂不可用，提交视频前将再次尝试发布。", "info", 7000);
    }

    const fresh = characters.find((x) => x.id === c.id) || c;
    const isFirst = !(fresh.refs || []).length;
    const refs = [
      ...(fresh.refs || []),
      { id: uid().slice(0, 8), url: cd.url, localUrl: cd.localUrl || null, assetId:cd.assetId, expiresAt:cd.expiresAt, name: c.name + " 定妆照", primary: isFirst },
    ];
    await saveCharacter({ ...fresh, refs });
    toast(isFirst ? "定妆照已生成并设为主图 🎨" : "定妆照已生成，可点「设为主图」启用", "ok", 4000);
  } catch (err) {
    toast("生成失败：" + err.message, "err", 6000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove("is-busy");
      btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="5" width="17" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="10" r="1.6" fill="currentColor"/><path d="M4.5 17l4.5-4.5 3.2 3.2 2.3-2.3 5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>生成定妆照`;
    }
  }
}

// ---------------------------------------------------------------------------
// 事件绑定与初始化
// ---------------------------------------------------------------------------
const charNewBtn = document.getElementById("charNew");
const charImportBtn = document.getElementById("charImportBible");
if (charNewBtn) charNewBtn.addEventListener("click", addCharacter);
if (charImportBtn) charImportBtn.addEventListener("click", importBible);

if (charSearchInput) {
  charSearchInput.addEventListener("input", () => {
    charSearch = charSearchInput.value;
    renderCharacters();
  });
}

if (charCapSelect) {
  charCapSelect.value = String(maxRefsPerShot);
  charCapSelect.addEventListener("change", async () => {
    const v = Number(charCapSelect.value);
    try {
      const res = await fetch("/api/characters/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxRefsPerShot: v }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "保存失败");
      maxRefsPerShot = data.maxRefsPerShot;
      charCapSelect.value = String(maxRefsPerShot);
      notifyChange();
      toast("每镜参考图上限已设为 " + maxRefsPerShot + " 张", "ok", 2400);
    } catch (err) {
      charCapSelect.value = String(maxRefsPerShot);
      toast("保存失败：" + err.message, "err");
    }
  });
}

renderCharacters();
