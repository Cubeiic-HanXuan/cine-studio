/* ==========================================================================
   CineStudio — 前端逻辑
   ========================================================================== */

"use strict";

// ---------------------------------------------------------------------------
// 常量与配置
// ---------------------------------------------------------------------------
const DEFAULT_MODEL = "agnes-video-2.5";
let currentModel = DEFAULT_MODEL; // 当前模型：顶栏下拉切换，持久化在服务端 config.json
let modelList = [DEFAULT_MODEL]; // 可选模型列表（/api/models 动态拉取 + 自定义）
let activeProvider = "agnes"; // 当前厂商
let providerLabel = "Agnes AI";
let providerData = []; // /api/settings 返回的厂商列表
let modelCaps = {}; // 当前厂商的模型能力（来自 /api/models 的 capabilities）
let imageModelList = [];
let currentImageModel = "";
const STORAGE_KEY = "agnes.studio.tasks.v1";
const POLL_MS = 1500;


// Agnes Video 2.5 只有三个 API mode：text / keyframe / reference，没有独立的图生视频模式。
// 所以界面上的「图生视频」和「关键帧动画」都发 mode:"keyframe"，只是带的媒体字段不同。
// slots 声明每个模式真正会读取、并发送出去的素材槽位 —— media 是全局的，
// 切模式后残留的素材必须靠这份映射排除掉，否则会污染缩略图和「上传中」检查。
const MODES = {
  text: {
    key: "text",
    label: "文生视频",
    apiMode: "text",
    media: null,
    slots: [],
    hint: "用文字描述主体、动作、镜头与风格，无需任何素材。",
  },
  image: {
    key: "image",
    label: "图生视频",
    apiMode: "keyframe",
    media: "image",
    slots: ["image"],
    hint: "上传一张图片作为视频的<b>真实首帧</b>，描述从该画面开始的运动与运镜。这里发的是 <b>keyframe</b> 且只带 <b>first_frame</b>。",
  },
  multi: {
    key: "multi",
    label: "参考生成",
    apiMode: "reference",
    media: "multi",
    slots: ["multi", "audio", "video"],
    hint: "上传参考素材（图片 / 音频 / 视频），在提示词中用 <b>&lt;Picture N&gt;</b>、<b>&lt;Audio N&gt;</b>、<b>&lt;Video N&gt;</b> 引用它们。",
  },
  keyframe: {
    key: "keyframe",
    label: "关键帧动画",
    apiMode: "keyframe",
    media: "keyframe",
    slots: ["kfFirst", "kfLast"],
    hint: "上传<b>首帧</b>与<b>尾帧</b>，视频将在这两个关键帧之间平滑过渡（至少一张）。",
  },
};

const RATIOS = [
  { value: "16:9", label: "横屏", w: 16, h: 9 },
  { value: "9:16", label: "竖屏", w: 9, h: 16 },
  { value: "1:1", label: "方形", w: 1, h: 1 },
  { value: "4:3", label: "传统", w: 4, h: 3 },
  { value: "3:4", label: "人物", w: 3, h: 4 },
  { value: "21:9", label: "宽屏", w: 21, h: 9 },
];

const EXAMPLES = {
  text: [
    "雨后的未来城市街道，霓虹灯倒映在地面，一辆银色跑车缓慢驶过，电影级运镜，自然环境声",
    "夜晚的森林中，三只猫组成微型铜管乐队向前行进，镜头平稳后退，月光穿过树叶，自然脚步声与乐器声",
    "极简陶艺工作室，匠人双手在转盘上拉坯，柔和侧光，特写缓慢推近，陶土与水的细腻质感",
    "雪山之巅的日出延时，云雾在金色晨光中翻涌，一只鹰掠过画面，广角镜头，史诗级氛围",
  ],
  image: [
    "从首帧画面开始，人物缓缓转身走向窗边，衣物与发丝自然摆动，镜头缓慢推进，自然光",
    "以首帧为主体，镜头围绕主体做环绕运镜，光影随时间流动，保持主体外观与细节一致",
    "首帧场景中，微风拂过，水面泛起涟漪，树叶轻轻摇曳，固定机位，电影感色调",
  ],
  multi: [
    "以 <Picture 1> 中的角色和美术风格为参考，角色在花田中自然奔跑，保持外观一致，低机位跟拍",
    "以 <Picture 1> 为视觉主体，根据 <Audio 1> 的节奏设计动作和镜头切换，保持自然连贯",
    "参考 <Video 1> 的主体动作和镜头节奏，将场景改为月光下的卧室，保持时序连贯",
    "以 <Picture 1> 为角色参考，跟随 <Video 1> 的动作节奏，并配合 <Audio 1> 的配乐节拍",
  ],
  keyframe: [
    "从首帧姿态自然过渡到尾帧构图，镜头缓慢推进，运动平滑连贯，光线自然演变",
    "首尾帧之间如一段连续运镜，构图与光线自然过渡，保持主体外观一致",
    "人物从首帧的静态姿势缓缓动起来，最终定格在尾帧的画面，镜头轻微环绕",
  ],
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
let currentMode = "text";
let currentSize = "720P";
let currentRatio = "16:9";
let tasks = [];
const media = { image: [], multi: [], audio: [], video: [], kfFirst: null, kfLast: null };
let dropTarget = null;

// 当前模式真正会用到的素材。切模式不清空 media（切回来还能用），
// 所以凡是「这次请求涉及哪些素材」的判断都必须走这里，不能直接遍历 media 全部槽位。
function activeMedia(mode = currentMode) {
  return (MODES[mode].slots || []).flatMap((k) => {
    const v = media[k];
    return Array.isArray(v) ? v : v ? [v] : [];
  });
}

// 模型能力统一来自服务端 /api/models 的 capabilities；取不到时回退到旧的 flash 判断
function capsFor(model = currentModel) {
  return modelCaps[model] || null;
}
function maxRefImages() {
  const c = capsFor();
  return c ? (c.maxImages ?? 0) : 8;
}
function maxRefVideos() {
  const c = capsFor();
  return c ? (c.maxVideos ?? 0) : 1;
}
function maxRefAudios() {
  const c = capsFor();
  return c ? (c.maxAudios ?? 0) : 3;
}
function modelSupportsMode(apiMode) {
  const c = capsFor();
  return !c || c.modes.includes(apiMode);
}
function isFlashModel() {
  const c = capsFor();
  if (c) return c.maxVideos === 0;
  return /flash/i.test(currentModel || "");
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const promptEl = $("#prompt");
const promptCount = $("#promptCount");
const modeHint = $("#modeHint");
const reqPeek = $("#reqPeek");
const mediaZone = $("#mediaZone");
const mediaLabel = $("#mediaLabel");
const chipsEl = $("#chips");
const taskList = $("#taskList");
const emptyState = $("#emptyState");
const secondsEl = $("#seconds");
const secondsVal = $("#secondsVal");
const sizeSeg = $("#sizeSeg");
const ratioList = $("#ratioList");
const seedEl = $("#seed");
const generateBtn = $("#generateBtn");
const costLine = $("#costLine");
const statusBtn = $("#statusBtn");
const statusDot = $("#statusDot");
const statusLabel = $("#statusLabel");
const settingsBtn = $("#settingsBtn");
const settingsModal = $("#settingsModal");
const apiKeyInput = $("#apiKey");
const baseUrlInput = $("#baseUrl");
const videoDirInput = $("#videoDir");
const modelSwitch = $("#modelSwitch");
const modelBtn = $("#modelBtn");
const modelNameEl = $("#modelName");
const modelProviderEl = $("#modelProvider");
const modelMenu = $("#modelMenu");
const providerSelect = $("#providerSelect");
const secretRow = $("#secretRow");
const secretKeyInput = $("#secretKey");
const providerNote = $("#providerNote");
const providerKeyNote = $("#providerKeyNote");
const modelSelect = $("#modelSelect");
const imageModelSelect = $("#imageModelSelect");
const protocolRow = $("#protocolRow");
const protocolSelect = $("#protocolSelect");
const toastStack = $("#toastStack");
const addCustomModelBtn = $("#addCustomModelBtn");
const customModelList = $("#customModelList");
const customModelForm = $("#customModelForm");
const customModelFormTitle = $("#customModelFormTitle");
const cmId = $("#cmId");
const cmLabel = $("#cmLabel");
const cmKind = $("#cmKind");
const cmPrice = $("#cmPrice");
const cmVideoFields = $("#cmVideoFields");
const cmModes = $("#cmModes");
const cmSizes = $("#cmSizes");
const cmSeconds = $("#cmSeconds");
const cmRatios = $("#cmRatios");
const cmMaxImages = $("#cmMaxImages");
const cmMaxAudios = $("#cmMaxAudios");
const cmMaxVideos = $("#cmMaxVideos");
const cmSupportsSeed = $("#cmSupportsSeed");
const cmRequiresFirstFrame = $("#cmRequiresFirstFrame");
const cmImageNote = $("#cmImageNote");
const cmError = $("#cmError");

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
const el = (tag, cls) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  return n;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function toast(msg, type = "info", ms = 3400) {
  const t = el("div", "toast toast--" + type);
  t.textContent = msg;
  toastStack.appendChild(t);
  setTimeout(() => {
    t.classList.add("is-out");
    setTimeout(() => t.remove(), 320);
  }, ms);
}

// ---------------------------------------------------------------------------
// 自定义弹窗（替代原生 prompt / confirm），Promise 风格：
//   hasInput=true  → 确定时 resolve 输入值（字符串），取消/关闭 resolve null
//   hasInput=false → 确定时 resolve true，取消/关闭 resolve false
// 放在 app.js（最先加载）而不是 storyboard.js，因为 characters.js 在它之前加载也要用。
// ---------------------------------------------------------------------------
function openDialog(opts) {
  const {
    title = "",
    message = "",
    inputLabel = "",
    inputValue = "",
    inputPlaceholder = "",
    confirmText = "确定",
    cancelText = "取消",
    danger = false,
    hasInput = false,
    multiline = false,
    wide = false,
  } = opts;

  return new Promise((resolve) => {
    const mask = el("div", "dialog-mask");
    const card = el("div", "dialog-card" + (wide ? " dialog-card--wide" : ""));
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");

    if (title) {
      const h = el("h3", "dialog-title");
      h.textContent = title;
      card.appendChild(h);
    }
    if (message) {
      const m = el("p", "dialog-message");
      m.innerHTML = message; // 允许传入 <b> 等简单标记
      card.appendChild(m);
    }

    let inputEl = null;
    if (hasInput) {
      if (inputLabel) {
        const lab = el("label", "dialog-label");
        lab.textContent = inputLabel;
        card.appendChild(lab);
      }
      inputEl = el(multiline ? "textarea" : "input", "dialog-input");
      if (multiline) inputEl.rows = 7;
      else inputEl.type = "text";
      inputEl.value = inputValue;
      inputEl.placeholder = inputPlaceholder || "";
      inputEl.autocomplete = "off";
      card.appendChild(inputEl);
    }

    const actions = el("div", "dialog-actions");
    const cancelBtn = el("button", "btn btn--ghost");
    cancelBtn.type = "button";
    cancelBtn.textContent = cancelText;
    const okBtn = el("button", "btn " + (danger ? "btn--danger" : "btn--primary"));
    okBtn.type = "button";
    okBtn.textContent = confirmText;
    actions.append(cancelBtn, okBtn);
    card.appendChild(actions);

    mask.appendChild(card);
    document.body.appendChild(mask);

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onEsc);
      document.body.style.overflow = "";
      mask.remove();
      resolve(val);
    };

    cancelBtn.addEventListener("click", () => finish(hasInput ? null : false));
    okBtn.addEventListener("click", () => finish(hasInput ? (inputEl ? inputEl.value.trim() : "") : true));
    mask.addEventListener("click", (e) => { if (e.target === mask) finish(hasInput ? null : false); });

    function onEsc(e) {
      if (e.key === "Escape") finish(hasInput ? null : false);
    }
    document.addEventListener("keydown", onEsc);

    document.body.style.overflow = "hidden";
    if (inputEl) {
      inputEl.focus();
      if (!multiline) inputEl.select();
      inputEl.addEventListener("keydown", (e) => {
        // 多行输入里回车是换行，不该当成「确定」
        if (e.key === "Enter" && !multiline) { e.preventDefault(); okBtn.click(); }
      });
    } else {
      okBtn.focus();
    }
  });
}

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------
function updatePromptCount() {
  promptCount.textContent = promptEl.value.length;
}
promptEl.addEventListener("input", updatePromptCount);

function insertAtCursor(text) {
  const s = promptEl.selectionStart ?? promptEl.value.length;
  const e = promptEl.selectionEnd ?? s;
  promptEl.value = promptEl.value.slice(0, s) + text + promptEl.value.slice(e);
  promptEl.focus();
  promptEl.selectionStart = promptEl.selectionEnd = s + text.length;
  updatePromptCount();
}

function rollExample() {
  const list = EXAMPLES[currentMode] || [];
  if (!list.length) return;
  const idx = Math.floor(Math.random() * list.length);
  promptEl.value = list[idx];
  updatePromptCount();
  toast("已填入灵感示例，可直接修改", "info", 2000);
}

$("#diceBtn").addEventListener("click", rollExample);

// ---------------------------------------------------------------------------
// 模式切换
// ---------------------------------------------------------------------------
// 注意：#imagesView 的图片模式按钮也带 .mode 类（复用样式），必须限定在 #singleView 内查询
document.querySelectorAll("#singleView .mode").forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

function setMode(key) {
  currentMode = key;
  document.querySelectorAll("#singleView .mode").forEach((b) => {
    const active = b.dataset.mode === key;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", String(active));
  });
  const m = MODES[key];
  modeHint.innerHTML = m.hint;
  mediaLabel.textContent = m.media === null ? "" : m.media === "image" ? "首帧图片" : m.media === "keyframe" ? "关键帧" : "参考素材";
  // 素材区在纯文本模式隐藏
  document.querySelector("#mediaZone").closest(".field").style.display = m.media === null ? "none" : "";
  renderMedia();
  renderChips();
}

// ---------------------------------------------------------------------------
// 画幅选择器
// ---------------------------------------------------------------------------
function renderRatios() {
  ratioList.innerHTML = "";
  RATIOS.forEach((r) => {
    const box = 36;
    let w, h;
    if (r.w >= r.h) { w = box; h = Math.round((box * r.h) / r.w); }
    else { h = box; w = Math.round((box * r.w) / r.h); }
    const b = el("button", "ratio" + (r.value === currentRatio ? " is-active" : ""));
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", r.value === currentRatio);
    const frame = el("span", "ratio__frame");
    frame.style.width = w + "px";
    frame.style.height = h + "px";
    const label = el("small");
    label.textContent = r.label;
    b.append(frame, label);
    b.addEventListener("click", () => {
      currentRatio = r.value;
      renderRatios();
      updateCost();
    });
    ratioList.appendChild(b);
  });
}

// ---------------------------------------------------------------------------
// 分辨率与时长
// ---------------------------------------------------------------------------
// 不同模型支持的分辨率不同：agnes-video-2.5-flash 等 flash 系列仅支持 720P
function allowedSizes(model) {
  const caps = modelCaps[model] || (model === currentModel ? capsFor() : null);
  if (caps?.sizes?.length) return caps.sizes;
  return /flash/i.test(model || "") ? ["720P"] : ["720P", "1080P", "2K"];
}

// 按当前模型的 seconds 能力调整时长滑杆，长视频模型（如 Seedance 30 秒）才能选到上限
function applySecondsAvailability() {
  const secs = (capsFor()?.seconds || []).map(Number).filter(Number.isFinite);
  const min = secs.length ? Math.min(...secs) : 4;
  const max = secs.length ? Math.max(...secs) : 12;
  secondsEl.min = String(min);
  secondsEl.max = String(max);
  const value = Math.min(max, Math.max(min, Number(secondsEl.value) || min));
  secondsEl.value = String(value);
  // 时长刻度也随模型范围更新（Seedance 30 秒 / HappyWan 45 秒 / 自定义模型）
  const ticks = [...document.querySelectorAll(".range-ticks span")];
  if (ticks.length) {
    if (max === min) ticks.forEach((t, i) => (t.textContent = i === 0 ? String(min) : ""));
    else
      ticks.forEach((t, i) => {
        t.textContent = String(Math.round(min + ((max - min) * i) / (ticks.length - 1)));
      });
  }
  updateSlider();
}

// 当前模型不支持的生成模式直接禁用，避免选了再被服务端拒绝
function applyModeAvailability() {
  const caps = capsFor();
  if (!caps || !Array.isArray(caps.modes)) return;
  document.querySelectorAll("#singleView .mode").forEach((b) => {
    const m = MODES[b.dataset.mode];
    if (!m) return;
    const ok = caps.modes.includes(m.apiMode);
    b.disabled = !ok;
    b.title = ok ? "" : "当前模型不支持此模式";
  });
  if (!caps.modes.includes(MODES[currentMode].apiMode)) {
    const next = Object.keys(MODES).find((k) =>
      caps.modes.includes(MODES[k].apiMode),
    );
    if (next) setMode(next);
  }
}

// 分辨率按钮原来写死 720P/1080P/2K；自定义模型和 HappyWan 等会出现 480P/4K/1K，
// 所以按当前模型的能力动态重建，而不是只禁用写死的三个按钮。
function renderSizeButtons(allowed) {
  const caps = capsFor();
  const signature = allowed.join("|") + "::" + JSON.stringify(caps?.priceCents || null);
  if (sizeSeg.dataset.signature === signature) return;
  sizeSeg.dataset.signature = signature;
  sizeSeg.innerHTML = "";
  allowed.forEach((size) => {
    const b = el("button");
    b.type = "button";
    b.dataset.size = size;
    const strong = el("b");
    strong.textContent = size;
    b.appendChild(strong);
    const price = caps?.priceCents?.[size];
    if (price !== undefined && price !== null) {
      const small = el("small");
      small.textContent = `¥${(price / 100).toFixed(2)}/秒`;
      b.appendChild(small);
    }
    b.addEventListener("click", () => {
      if (b.disabled) return;
      currentSize = size;
      sizeSeg.querySelectorAll("button").forEach((x) => x.classList.toggle("is-active", x === b));
      updateCost();
    });
    sizeSeg.appendChild(b);
  });
}

function renderStoryboardSizes(allowed) {
  const sbSizeEl = document.getElementById("sbSize");
  if (!sbSizeEl) return;
  const signature = allowed.join("|");
  if (sbSizeEl.dataset.signature !== signature) {
    const previous = sbSizeEl.value;
    sbSizeEl.dataset.signature = signature;
    sbSizeEl.innerHTML = "";
    allowed.forEach((size) => {
      const option = el("option");
      option.value = size;
      option.textContent = size;
      sbSizeEl.appendChild(option);
    });
    if (allowed.includes(previous)) sbSizeEl.value = previous;
  }
  if (!allowed.includes(sbSizeEl.value)) {
    sbSizeEl.value = allowed[0];
    sbSizeEl.dispatchEvent(new Event("change"));
  }
}

// 按当前模型刷新所有分辨率选择控件（主表单 seg + 分镜脚本下拉）的可用状态
function applySizeAvailability() {
  const allowed = allowedSizes(currentModel);
  if (!allowed.length) return;
  if (!allowed.includes(currentSize)) currentSize = allowed[0];
  renderSizeButtons(allowed);
  sizeSeg.querySelectorAll("button").forEach((b) => {
    const ok = allowed.includes(b.dataset.size);
    b.disabled = !ok;
    b.classList.toggle("is-active", b.dataset.size === currentSize);
  });
  renderStoryboardSizes(allowed);

  // 模型能力影响参考素材区（flash 不支持视频参考）与引用角标，一并刷新
  renderMedia();
  renderChips();

  applySecondsAvailability();
  applyModeAvailability();
  updateCost();
}

function updateSlider() {
  const v = +secondsEl.value;
  const min = +secondsEl.min;
  const max = +secondsEl.max;
  const pct = max === min ? 100 : ((v - min) / (max - min)) * 100;
  secondsEl.style.setProperty("--fill", pct + "%");
  secondsVal.textContent = v + " 秒";
}
secondsEl.addEventListener("input", () => { updateSlider(); updateCost(); });

function updateCost() {
  const sec = +secondsEl.value;
  const rate = capsFor()?.priceCents?.[currentSize];
  if (!rate || (currentMode === "multi" && media.video.length)) {
    costLine.textContent = "费用待核对 · 按实际模型和参考视频计费";
    return;
  }
  const cost = sec * (rate / 100);
  costLine.innerHTML = `预估 <b>¥${cost.toFixed(2)}</b> · ${sec} 秒 ${currentSize} · ${currentRatio}`;
}

// ---------------------------------------------------------------------------
// 请求字段预览
// ---------------------------------------------------------------------------
// 文档把媒体字段和 mode 绑死：first_frame / last_frame 只属于 keyframe，
// images / audios / videos 只属于 reference，text 带任何一个都会 400。
// 而界面上「图生视频」「关键帧动画」都发 mode:"keyframe"，光看按钮分不出发的是哪些字段，
// 所以直接把结果写在界面上，不必开 devtools 才能确认。
function mediaFields(mode = currentMode) {
  const f = [];
  if (mode === "image") {
    f.push(media.image[0] ? "first_frame" : "first_frame（待上传）");
  } else if (mode === "keyframe") {
    if (media.kfFirst) f.push("first_frame");
    if (media.kfLast) f.push("last_frame");
    if (!f.length) f.push("first_frame / last_frame（至少一张，待上传）");
  } else if (mode === "multi") {
    if (media.multi.length) f.push(`images×${media.multi.length}`);
    if (media.audio.length) f.push(`audios×${media.audio.length}`);
    if (media.video.length && maxRefVideos() > 0) f.push(`videos×${media.video.length}`);
    if (!f.length) f.push("images / audios / videos（至少一类，待添加）");
  }
  return f;
}

function renderReqPeek() {
  if (!reqPeek) return;
  const f = mediaFields();
  reqPeek.innerHTML =
    `将发送 <b>mode: "${MODES[currentMode].apiMode}"</b>` +
    (f.length ? ` · <b>${f.join("</b> + <b>")}</b>` : " · 不带任何媒体字段");
}

// 已创建任务的实际请求体摘要 —— 直接读 task.request（真正发出去的那份），
// 不重新推导，历史任务也能核对。
function requestSummary(req) {
  if (!req || !req.mode) return "";
  const f = [];
  if (req.first_frame) f.push("first_frame");
  if (req.last_frame) f.push("last_frame");
  if (req.images?.length) f.push(`images×${req.images.length}`);
  if (req.audios?.length) f.push(`audios×${req.audios.length}`);
  if (req.videos?.length) f.push(`videos×${req.videos.length}`);
  return `mode: "${req.mode}"` + (f.length ? " · " + f.join(" + ") : "");
}

// ---------------------------------------------------------------------------
// 媒体上传
// ---------------------------------------------------------------------------
const fileInput = document.createElement("input");
fileInput.type = "file";
fileInput.accept = "image/*";
fileInput.style.display = "none";
document.body.appendChild(fileInput);

fileInput.addEventListener("change", async () => {
  const files = [...fileInput.files];
  const target = dropTarget;
  dropTarget = null;
  if (!target || !files.length) return;
  for (const f of files) await addFile(target, f);
});

// 各上传目标对应的素材类型与文件选择器 accept
const TARGET_KIND = { image: "image", multi: "image", kfFirst: "image", kfLast: "image", audio: "audio", video: "video" };
const TARGET_ACCEPT = { image: "image/*", multi: "image/*", kfFirst: "image/*", kfLast: "image/*", audio: "audio/*", video: "video/*" };
// 链接输入框占位提示
const TARGET_URL_PH = {
  image: "或粘贴公开图片链接（https://…）",
  multi: "或粘贴公开图片链接（https://…）",
  audio: "或粘贴公开音频链接（https://…）",
  video: "或粘贴公开视频链接（https://…）",
};

function openPicker(target) {
  dropTarget = target;
  fileInput.multiple = target === "multi" || target === "audio" || target === "video";
  fileInput.accept = TARGET_ACCEPT[target] || "image/*";
  fileInput.value = "";
  fileInput.click();
}

const DROP_ICON = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 16.5V18a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;

function makeDrop(target, title, sub) {
  const kind = TARGET_KIND[target] || "image";
  const d = el("div", "drop");
  d.innerHTML = `${DROP_ICON}<span class="drop__title">${title}</span><span class="drop__sub">${esc(sub)}</span>`;
  d.addEventListener("click", () => openPicker(target));
  d.addEventListener("dragover", (e) => { e.preventDefault(); d.classList.add("is-drag"); });
  d.addEventListener("dragleave", () => d.classList.remove("is-drag"));
  d.addEventListener("drop", (e) => {
    e.preventDefault();
    d.classList.remove("is-drag");
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith(kind + "/"));
    if (!files.length) { toast("请拖入" + KIND_NOUN[kind] + "文件", "err"); return; }
    files.forEach((f) => addFile(target, f));
  });
  return d;
}

const KIND_LABEL = { image: "图", audio: "音", video: "视频" };
const KIND_NOUN = { image: "图片", audio: "音频", video: "视频" };

function makeThumb(item, refLabel) {
  const t = el("div", "thumb");
  const kind = item.kind || "image";
  t.classList.add("thumb--" + kind);
  if (item.status === "uploading") t.classList.add("is-uploading");
  if (item.status === "error") t.classList.add("is-error");

  // 音频 / 视频没有可用的静态预览图，靠 ::after 图标遮罩展示，避免破图
  if (kind === "image") {
    const img = el("img");
    img.src = item.preview || item.url || "";
    img.alt = item.name || "";
    t.appendChild(img);
  }

  if (refLabel) {
    const idx = el("span", "thumb__idx");
    idx.textContent = refLabel;
    t.appendChild(idx);
  }

  const kindTag = el("span", "thumb__kind");
  kindTag.textContent = KIND_LABEL[kind] || kind;
  t.appendChild(kindTag);

  if (item.status === "uploading") {
    const s = el("div", "thumb__status");
    const sp = el("span", "spinner");
    s.appendChild(sp);
    t.appendChild(s);
  } else if (item.status === "error") {
    const s = el("div", "thumb__status");
    s.textContent = "上传失败";
    s.title = item.error || "";
    t.appendChild(s);
  }

  const x = el("button", "thumb__x");
  x.type = "button";
  x.textContent = "✕";
  x.title = "移除";
  x.addEventListener("click", () => removeItem(item));
  t.appendChild(x);
  return t;
}

function renderMedia() {
  renderReqPeek(); // 素材一变，实际发出的媒体字段就变，跟着刷新
  const m = MODES[currentMode];
  mediaZone.innerHTML = "";
  if (!m.media) return;

  if (m.media === "image") {
    if (!media.image.length) {
      mediaZone.appendChild(makeDrop("image", "上传首帧图片", "拖拽图片到此处，或点击选择 · PNG / JPG"));
    } else {
      mediaZone.appendChild(makeThumb(media.image[0]));
    }
    mediaZone.appendChild(makeUrlRow("image"));
  } else if (m.media === "keyframe") {
    const grid = el("div", "keyframe-slots");
    const s1 = el("div", "slot");
    s1.appendChild(media.kfFirst ? makeThumb(media.kfFirst) : makeDrop("kfFirst", "首帧", "点击或拖入"));
    const s2 = el("div", "slot");
    s2.appendChild(media.kfLast ? makeThumb(media.kfLast) : makeDrop("kfLast", "尾帧", "点击或拖入"));
    grid.append(s1, s2);
    mediaZone.appendChild(grid);
  } else if (m.media === "multi") {
    mediaZone.appendChild(makeThumbSection({
      title: "参考图片",
      hint: "提示词用 &lt;Picture N&gt; 引用" + (maxRefImages() ? ` · 最多 ${maxRefImages()} 张` : ""),
      target: "multi",
      items: media.multi,
      refPrefix: "Picture",
      dropTitle: "添加参考图",
      dropSub: "可多张 · PNG / JPG",
    }));
    mediaZone.appendChild(makeThumbSection({
      title: "参考音频",
      hint: "提示词用 &lt;Audio N&gt; 引用",
      target: "audio",
      items: media.audio,
      refPrefix: "Audio",
      dropTitle: "添加参考音频",
      dropSub: "可多个 · MP3 / WAV / M4A",
    }));
    if (maxRefVideos() === 0) {
      const note = el("div", "media-flash-note");
      note.textContent = `当前模型（${currentModel}）不支持视频参考，切换到支持视频参考的模型即可使用。`;
      mediaZone.appendChild(note);
    } else {
      mediaZone.appendChild(makeVideoSection());
    }
  }
}

// 参考素材分区头（标题 + 引用提示）
function makeRefHead(title, hint) {
  const head = el("div", "ref-sec__head");
  const t = el("span", "ref-sec__title");
  t.textContent = title;
  const h = el("span", "ref-sec__hint");
  h.innerHTML = hint;
  head.append(t, h);
  return head;
}

// 图片 / 音频参考分区：缩略图网格 + 拖拽区 + 链接输入
function makeThumbSection(opts) {
  const sec = el("div", "ref-sec");
  sec.appendChild(makeRefHead(opts.title, opts.hint));
  if (opts.items.length) {
    const list = el("div", "media-list");
    opts.items.forEach((it, i) => list.appendChild(makeThumb(it, `<${opts.refPrefix} ${i + 1}>`)));
    sec.appendChild(list);
  }
  sec.appendChild(makeDrop(opts.target, opts.dropTitle, opts.dropSub));
  sec.appendChild(makeUrlRow(opts.target));
  return sec;
}

// 视频参考分区：每段视频可单独设置起始秒与是否要求音轨
function makeVideoSection() {
  const sec = el("div", "ref-sec");
  sec.appendChild(makeRefHead("参考视频", "提示词用 &lt;Video N&gt; 引用，可设置起始秒与是否需音轨"));
  if (media.video.length) {
    const list = el("div", "video-ref-list");
    media.video.forEach((it, i) => list.appendChild(makeVideoRow(it, i)));
    sec.appendChild(list);
  }
  sec.appendChild(makeDrop("video", "添加参考视频", "可多个 · MP4 / MOV / WebM"));
  sec.appendChild(makeUrlRow("video"));
  return sec;
}

function makeVideoRow(item, i) {
  const row = el("div", "video-ref");
  if (item.status === "uploading") row.classList.add("is-uploading");
  if (item.status === "error") row.classList.add("is-error");

  const badge = el("span", "video-ref__badge");
  badge.textContent = `<Video ${i + 1}>`;
  row.appendChild(badge);

  const name = el("span", "video-ref__name");
  name.textContent = item.status === "uploading" ? "上传中…" : item.status === "error" ? "上传失败" : (item.name || "参考视频");
  name.title = item.error || item.name || "";
  row.appendChild(name);

  // 起始秒
  const startField = el("label", "video-ref__field");
  const startLabel = el("span", "video-ref__label");
  startLabel.textContent = "起始(秒)";
  const startInput = el("input", "video-ref__num");
  startInput.type = "number";
  startInput.min = "0";
  startInput.step = "1";
  startInput.value = String(item.start_seconds || 0);
  startInput.disabled = item.status !== "ready";
  startInput.addEventListener("change", () => { item.start_seconds = Math.max(0, Number(startInput.value) || 0); });
  startField.append(startLabel, startInput);
  row.appendChild(startField);

  // 是否要求音轨
  const audioField = el("label", "video-ref__check");
  const audioInput = el("input");
  audioInput.type = "checkbox";
  audioInput.checked = !!item.require_audio;
  audioInput.disabled = item.status !== "ready";
  audioInput.addEventListener("change", () => { item.require_audio = audioInput.checked; });
  const audioText = el("span");
  audioText.textContent = "需音轨";
  audioField.append(audioInput, audioText);
  row.appendChild(audioField);

  const x = el("button", "video-ref__x");
  x.type = "button";
  x.textContent = "✕";
  x.title = "移除";
  x.addEventListener("click", () => removeItem(item));
  row.appendChild(x);
  return row;
}

function makeUrlRow(target) {
  const kind = TARGET_KIND[target] || "image";
  const row = el("div", "url-row");
  const input = el("input");
  input.type = "url";
  input.placeholder = TARGET_URL_PH[target] || TARGET_URL_PH.image;
  input.setAttribute("aria-label", "粘贴" + KIND_NOUN[kind] + "链接");
  const add = el("button", "tool-btn");
  add.type = "button";
  add.textContent = "添加";
  const doAdd = () => {
    const u = input.value.trim();
    if (!/^https?:\/\//.test(u)) { toast("请输入以 http(s):// 开头的链接", "err"); return; }
    const item = {
      id: uid(),
      name: u.split("/").pop() || KIND_NOUN[kind],
      type: kind + "/*",
      kind,
      url: u,
      preview: kind === "image" ? u : null,
      status: "ready",
      error: null,
      start_seconds: 0,
      require_audio: false,
    };
    if (target === "image") media.image = [item];
    else if (target === "multi") media.multi.push(item);
    else if (target === "audio") media.audio.push(item);
    else if (target === "video") media.video.push(item);
    input.value = "";
    renderMedia();
    renderChips();
    toast("已添加" + KIND_NOUN[kind] + "链接", "ok", 2000);
  };
  add.addEventListener("click", doAdd);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });
  row.append(input, add);
  return row;
}

function addChip(label, name) {
  const c = el("button", "chip");
  c.type = "button";
  c.textContent = label;
  c.title = name || "";
  c.addEventListener("click", () => insertAtCursor(label));
  chipsEl.appendChild(c);
}

function renderChips() {
  chipsEl.innerHTML = "";
  if (currentMode !== "multi") return;
  media.multi.forEach((it, i) => addChip(`<Picture ${i + 1}>`, it.name));
  media.audio.forEach((it, i) => addChip(`<Audio ${i + 1}>`, it.name));
  if (maxRefVideos() > 0) media.video.forEach((it, i) => addChip(`<Video ${i + 1}>`, it.name));
}

async function addFile(target, file) {
  const kind = TARGET_KIND[target] || "image";
  const item = {
    id: uid(),
    name: file.name,
    type: file.type,
    kind,
    url: null,
    preview: kind === "image" ? URL.createObjectURL(file) : null, // 音频/视频无静态预览图
    status: "uploading",
    error: null,
    start_seconds: 0,
    require_audio: false,
  };

  if (target === "image") media.image = [item];
  else if (target === "kfFirst") media.kfFirst = item;
  else if (target === "kfLast") media.kfLast = item;
  else if (target === "multi") media.multi.push(item);
  else if (target === "audio") media.audio.push(item);
  else if (target === "video") media.video.push(item);

  renderMedia();
  renderChips();

  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "上传失败");
    item.url = data.url;
    item.localUrl = data.localUrl || null; // 素材本地落盘地址（图床过期也不丢）
    item.status = "ready";
  } catch (err) {
    item.status = "error";
    item.error = err.message;
    toast("素材上传失败：" + err.message, "err", 5000);
  }
  renderMedia();
}

function removeItem(item) {
  media.image = media.image.filter((x) => x !== item);
  media.multi = media.multi.filter((x) => x !== item);
  media.audio = media.audio.filter((x) => x !== item);
  media.video = media.video.filter((x) => x !== item);
  if (media.kfFirst === item) media.kfFirst = null;
  if (media.kfLast === item) media.kfLast = null;
  renderMedia();
  renderChips();
}

// ---------------------------------------------------------------------------
// 任务状态
// ---------------------------------------------------------------------------
const STATUS_LABEL = {
  queued: "排队中",
  in_progress: "生成中",
  completed: "已完成",
  failed: "失败",
  error: "连接异常",
};
const STATUS_TAG = { queued: "queued", in_progress: "in_progress", completed: "completed", failed: "failed", error: "error" };

// 兼容不同返回结构，尽量从多个字段里提取视频地址
function extractUrl(data) {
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

function saveTasks() { if (window.CineStore) CineStore.set("tasks", tasks); }

function loadTasks() {
  try {
    tasks = CineStore.get("tasks").filter(t => t && t.videoId);
  } catch {
    tasks = [];
  }
  tasks.forEach((t) => { t.pollerActive = false; });
}

// ---------------------------------------------------------------------------
// 视频库：独立于「生成队列」的已完成视频记录，清除队列不影响它
// ---------------------------------------------------------------------------
const LIBRARY_KEY = "agnes.studio.library.v1";

function readLibrary() {
  try {
    const l = CineStore.get("library");
    return Array.isArray(l) ? l : [];
  } catch {
    return [];
  }
}

function writeLibrary(list) { if (window.CineStore) CineStore.set("library", list); }

function addToLibrary(record) {
  if (!record || (!record.url && !record.videoId)) return;
  const list = readLibrary();
  const i = list.findIndex(
    (x) => (record.videoId && x.videoId === record.videoId) || (record.url && x.url === record.url)
  );
  let changed = false;
  if (i >= 0) {
    const merged = { ...list[i], ...record };
    if (JSON.stringify(merged) !== JSON.stringify(list[i])) { list[i] = merged; changed = true; }
  } else {
    list.unshift(record);
    changed = true;
  }
  if (changed) writeLibrary(list);
}

function taskToLibraryRecord(task) {
  return {
    id: task.id,
    videoId: task.videoId,
    group: "单镜生成",
    shotNo: null,
    scene: "",
    prompt: task.prompt || "",
    url: task.url,
    localUrl: task.localUrl || null,
    localFile: task.localFile || null,
    seconds: task.seconds,
    size: task.size,
    ratio: task.ratio,
    modeLabel: task.modeLabel || "文生视频",
    createdAt: task.createdAt || 0,
    thumb: task.thumb || null,
  };
}

function resumePolling() {
  tasks.forEach((t) => {
    if (["queued", "in_progress"].includes(t.status) && !t.pollerActive) poll(t);
  });
}

function renderTasks() {
  taskList.innerHTML = "";
  if (!tasks.length) {
    taskList.appendChild(emptyState);
    return;
  }
  [...tasks].reverse().forEach((t) => {
    const card = makeTaskCard(t);
    taskList.appendChild(card);
    // 提示词未溢出两行时，隐藏「展开」按钮
    const prompt = card.querySelector(".task__prompt");
    const tools = card.querySelector(".task__prompt-tools");
    if (prompt && tools && prompt.classList.contains("is-collapsed")) {
      if (prompt.scrollHeight <= prompt.clientHeight + 1) {
        tools.style.display = "none";
        prompt.title = "";
      }
    }
  });
}

function makeTaskCard(task) {
  const card = el("div", "task");
  card.dataset.id = task.id;

  // 顶部（静态：不随轮询变化）
  const top = el("div", "task__top");
  const thumb = el("div", "task__thumb");
  if (task.thumb) {
    const img = el("img");
    img.src = task.thumb;
    thumb.appendChild(img);
  } else {
    thumb.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 6h16M4 12h10M4 18h7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
  }
  const meta = el("div", "task__meta");
  const modeTag = el("div", "task__mode");
  modeTag.textContent = `${task.modeLabel} · ${task.seconds} 秒 · ${task.size} · ${task.ratio}`;

  // 实际请求体摘要：早期任务没存 request，取不到就不显示
  const apiTag = el("div", "task__api");
  apiTag.textContent = requestSummary(task.request);
  apiTag.hidden = !apiTag.textContent;

  // 提示词：默认收缩 2 行，点「展开」显示全文并可复制
  const promptBox = el("div", "task__prompt-box");
  const promptLine = el("div", "task__prompt is-collapsed");
  promptLine.textContent = task.prompt || "";
  promptLine.title = "点击展开 / 收起";

  const promptTools = el("div", "task__prompt-tools");
  const toggleBtn = el("button", "task__prompt-toggle");
  toggleBtn.type = "button";
  toggleBtn.textContent = "展开";
  const copyBtn = el("button", "task__prompt-toggle task__prompt-copy");
  copyBtn.type = "button";
  copyBtn.textContent = "复制";
  copyBtn.hidden = true;

  const isCollapsed = () => promptLine.classList.contains("is-collapsed");
  const setExpanded = (expanded) => {
    promptLine.classList.toggle("is-collapsed", !expanded);
    toggleBtn.textContent = expanded ? "收起" : "展开";
    copyBtn.hidden = !expanded;
  };
  toggleBtn.addEventListener("click", () => setExpanded(isCollapsed()));
  promptLine.addEventListener("click", () => setExpanded(isCollapsed()));
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(task.prompt || "");
      toast("提示词已复制", "ok");
    } catch {
      toast("复制失败，请手动选择复制", "err");
    }
  });

  promptTools.append(toggleBtn, copyBtn);
  promptBox.append(promptLine, promptTools);
  meta.append(modeTag, apiTag, promptBox);
  top.append(thumb, meta);
  card.appendChild(top);

  // 动态区域（状态 / 进度 / 视频 / 操作，随轮询就地更新）
  const body = el("div", "task__body");
  renderTaskBody(task, body);
  card.appendChild(body);
  return card;
}

function renderTaskBody(task, body) {
  body.innerHTML = "";
  const src = task.localUrl || task.url; // 优先本地文件，回退远程

  // 状态行
  const statusRow = el("div", "task__status");
  const tag = el("span", "tag tag--" + (STATUS_TAG[task.status] || "queued"));
  tag.textContent = STATUS_LABEL[task.status] || task.status;
  statusRow.appendChild(tag);
  if (task.status === "in_progress" || task.status === "queued") {
    const pct = el("span", "task__pct");
    pct.textContent = (task.progress || 0) + "%";
    statusRow.appendChild(pct);
  }
  body.appendChild(statusRow);

  // 进度条
  if (task.status === "in_progress" || task.status === "queued") {
    const p = el("div", "progress");
    const bar = el("div", "progress__bar");
    bar.style.width = (task.progress || 0) + "%";
    p.appendChild(bar);
    body.appendChild(p);
  }

  // 视频预览
  if (task.status === "completed" && task.url) {
    const wrap = el("div", "task__video-wrap");
    const video = el("video");
    video.src = src;
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    if (task.thumb) video.poster = task.thumb;
    if (task.ratio) video.style.aspectRatio = task.ratio.replace(":", " / ");

    const fail = el("div", "task__video-fail");
    fail.hidden = true;
    const failText = el("span");
    failText.textContent = "视频预览加载失败";
    const failLink = el("a", "mini-btn");
    failLink.href = src;
    failLink.target = "_blank";
    failLink.rel = "noreferrer";
    failLink.textContent = "在新窗口打开";
    fail.append(failText, failLink);
    video.addEventListener("error", () => {
      video.style.display = "none";
      fail.hidden = false;
    });

    wrap.append(video, fail);
    body.appendChild(wrap);
  } else if (task.status === "completed" && !task.url) {
    const miss = el("div", "task__video-miss");
    const missText = el("span");
    missText.textContent = "任务已完成，但未获取到视频地址";
    const fetchBtn = el("button", "mini-btn");
    fetchBtn.type = "button";
    fetchBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>刷新获取`;
    fetchBtn.addEventListener("click", () => refreshTask(task));
    miss.append(missText, fetchBtn);
    body.appendChild(miss);
  }

  // 错误
  if (task.status === "failed" || task.status === "error") {
    const err = el("div", "task__error");
    err.textContent = task.error || "生成失败，请重试";
    body.appendChild(err);
  }

  // 操作
  const actions = el("div", "task__actions");

  if (task.status === "completed" && task.url) {
    const dl = el("a", "mini-btn");
    if (task.localUrl) {
      dl.href = task.localUrl;
      dl.setAttribute("download", (task.localFile || "video.mp4").split("/").pop());
    } else {
      dl.href = "/api/download?url=" + encodeURIComponent(task.url);
    }
    dl.title = "下载视频";
    dl.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 4v11m0 0 4-4m-4 4-4-4M4 19h16" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>下载`;
    actions.appendChild(dl);

    const open = el("a", "mini-btn");
    open.href = src;
    open.target = "_blank";
    open.rel = "noreferrer";
    open.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M7 17L17 7M9 7h8v8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>新窗口打开`;
    actions.appendChild(open);

    const copy = el("button", "mini-btn");
    copy.type = "button";
    copy.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><rect x="9" y="9" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M5 15V6a2 2 0 0 1 2-2h9" stroke="currentColor" stroke-width="1.6"/></svg>复制链接`;
    const copyTarget = src.startsWith("/") ? location.origin + src : src;
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyTarget);
        toast("链接已复制", "ok");
      } catch {
        toast("复制失败，请手动复制", "err");
      }
    });
    actions.appendChild(copy);
  }

  if (task.status === "failed" || task.status === "error") {
    const retry = el("button", "mini-btn");
    retry.type = "button";
    retry.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>重试`;
    retry.addEventListener("click", async () => {
      if (task.jobId || task.videoId?.startsWith("job_")) {
        toast("请在制作台的后台任务中查看结果或恢复查询；需要新版本时请重新填写后生成。", "info", 5000);
        return;
      }
      refreshTask(task);
    });
    actions.appendChild(retry);

    const refresh = el("button", "mini-btn");
    refresh.type = "button";
    refresh.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>刷新状态`;
    refresh.addEventListener("click", () => refreshTask(task));
    actions.appendChild(refresh);
  }

  const del = el("button", "mini-btn mini-btn--danger");
  del.type = "button";
  del.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>删除`;
  del.addEventListener("click", () => removeTask(task));
  actions.appendChild(del);

  body.appendChild(actions);
}

// 就地更新单个任务卡片的动态区域（不重建整个列表，避免闪烁）
function updateTask(task) {
  const card = document.querySelector('.task[data-id="' + task.id + '"]');
  if (!card) return;
  const body = card.querySelector(".task__body");
  if (body) renderTaskBody(task, body);
}

function removeTask(task) {
  tasks = tasks.filter((t) => t !== task);
  saveTasks();
  renderTasks();
}

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------
function collectRequest() {
  const m = MODES[currentMode];
  const prompt = promptEl.value.trim();
  if (!prompt) return { error: "请先填写画面描述" };

  if (!modelSupportsMode(m.apiMode))
    return { error: `${providerLabel} 的 ${currentModel} 不支持当前生成模式，请切换模型` };
  const body = {
    provider: activeProvider,
    prompt,
    seconds: String(+secondsEl.value),
    size: currentSize,
    aspect_ratio: currentRatio,
    mode: m.apiMode,
    model: currentModel, // 创建时选定模型，任务轮询沿用该模型
  };
  if (seedEl.value && seedEl.value.trim() !== "") body.seed = Number(seedEl.value);

  // 校验并附加媒体（只看当前模式的槽位：文生视频不该被别的模式里卡住的上传挡下）
  const pending = activeMedia().filter((x) => x && x.status === "uploading");
  if (pending.length) return { error: "素材仍在上传中，请稍候" };

  if (m.media === "image") {
    const it = media.image[0];
    if (!it) return { error: "请上传一张首帧图片" };
    if (it.status === "error") return { error: "首帧图片上传失败，请重新上传" };
    body.first_frame = it.url;
  } else if (m.media === "keyframe") {
    if (!media.kfFirst && !media.kfLast) return { error: "请至少上传首帧或尾帧" };
    if (media.kfFirst?.status === "error" || media.kfLast?.status === "error")
      return { error: "关键帧图片上传失败，请重新上传" };
    if (media.kfFirst) body.first_frame = media.kfFirst.url;
    if (media.kfLast) body.last_frame = media.kfLast.url;
  } else if (m.media === "multi") {
    // reference 模式：图片 / 音频 / 视频三类参考素材，至少一类非空
    const all = [...media.multi, ...media.audio, ...media.video];
    if (all.some((x) => x.status === "error")) return { error: "存在上传失败的素材，请移除后重试" };
    if (media.video.length > maxRefVideos())
      return {
        error:
          maxRefVideos() === 0
            ? "当前模型不支持视频参考，请移除视频或切换模型"
            : `当前模型参考视频最多 ${maxRefVideos()} 个，请移除多余的视频`,
      };
    if (media.multi.length > maxRefImages())
      return { error: `当前模型参考图片最多 ${maxRefImages()} 张，请移除多余的图片` };
    if (media.audio.length > maxRefAudios())
      return { error: `当前模型参考音频最多 ${maxRefAudios()} 个，请移除多余的音频` };

    const imgs = media.multi.map((x) => x.url);
    const auds = media.audio.map((x) => x.url);
    const vids = media.video.map((x) => ({
      url: x.url,
      start_seconds: Math.max(0, Number(x.start_seconds) || 0),
      require_audio: !!x.require_audio,
    }));
    if (!imgs.length && !auds.length && !vids.length)
      return { error: "请至少添加一类参考素材（图片 / 音频 / 视频）" };
    if (imgs.length) body.images = imgs;
    if (auds.length) body.audios = auds;
    if (vids.length) body.videos = vids;
  }
  return { body };
}

// 缩略图只能取本次请求真正发出去的素材。以前是 media.image[0] || kfFirst || ... 有啥拿啥，
// 结果「图生视频传过图 → 切回文生视频生成」的任务会挂着一张根本没发送的图，看着像图被发了。
function firstThumb() {
  const it = activeMedia()[0];
  return it ? it.localUrl || it.url || it.preview : null;
}

async function createTask(requestBody, retryOf) {
  setBusy(true);
  let data;
  try {
    data = await CineJobs.submit("/api/videos", requestBody);
  } catch (err) {
    toast("无法连接本地服务：" + err.message, "err");
    setBusy(false);
    return;
  }

  const videoId = data.video_id || data.id || data.task_id;
  if (!videoId) {
    toast("响应中缺少 video_id，请查看控制台", "err");
    setBusy(false);
    return;
  }

  const task = {
    id: videoId,
    videoId,
    taskId: data.id || data.task_id || videoId,
    status: data.status || "queued",
    progress: data.progress || 0,
    prompt: requestBody.prompt,
    model: requestBody.model || currentModel,
    modeLabel: MODES[currentMode].label,
    modeKey: currentMode,
    seconds: requestBody.seconds,
    size: requestBody.size,
    ratio: requestBody.aspect_ratio,
    thumb: firstThumb(),
    url: null,
    error: null,
    request: requestBody,
    jobId: data.jobId || null,
    createdAt: Date.now(),
    pollerActive: false,
  };

  if (tasks.some(t => t.videoId === videoId)) { setBusy(false); resumePolling(); return; }
  tasks.push(task);
  saveTasks();
  renderTasks();
  setBusy(false);
  toast("任务已创建，正在生成…", "ok", 2600);
  poll(task);
}

async function poll(task) {
  if (task.pollerActive) return;
  task.pollerActive = true;
  let backoff = 2000;

  while (true) {
    try {
      // 沿用任务创建时的模型查询进度（切换模型不影响旧任务）
      const statusUrl = "/api/status?video_id=" + encodeURIComponent(task.videoId) +
        (task.model ? "&model_name=" + encodeURIComponent(task.model) : "");
      const res = await fetch(statusUrl);
      if (res.status === 429) {
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15000);
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        backoff = 2000;
        task.status = data.status || task.status;
        task.progress = typeof data.progress === "number" ? data.progress : task.progress;
        task.url = extractUrl(data) || task.url || null;
        if (data.localUrl) { task.localUrl = data.localUrl; task.localFile = data.localFile; task.assetId = data.assetId; }
        task.jobStatus = data.jobStatus || task.jobStatus;
        task.error = data.error?.message || data.error || null;
      } else {
        task.error = data.error || `查询暂不可用（HTTP ${res.status}），将继续恢复`;
        await sleep(5000); continue;
      }
      saveTasks();
      updateTask(task);
      if (task.status === "completed") {
        toast("视频生成完成 🎬", "ok");
        break;
      }
      if (task.status === "failed" || task.status === "error") {
        break;
      }
    } catch (err) {
      task.error = "连接中断，后台仍会继续处理：" + err.message;
      updateTask(task);
      await sleep(5000); continue;
    }
    await sleep(POLL_MS);
  }
  task.pollerActive = false;
  // 完成后：先记入视频库（与生成队列解耦），再自动下载到本地存储目录
  if (task.status === "completed" && task.url) {
    addToLibrary(taskToLibraryRecord(task));
    if (!task.localUrl) archiveTask(task);
  }
}

// 下载单个任务视频到本地存储目录，并记录 localUrl / localFile
async function archiveTask(task) {
  try {
    const res = await fetch("/api/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        records: [
          {
            url: task.url,
            videoId: task.videoId,
            group: "单镜生成",
            shotNo: null,
            scene: "",
            prompt: task.prompt,
            seconds: task.seconds,
            size: task.size,
            ratio: task.ratio,
            createdAt: task.createdAt,
            thumb: task.thumb || null,
          },
        ],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.saved && data.saved[0]) {
      task.localUrl = data.saved[0].localUrl;
      task.localFile = data.saved[0].file;
      saveTasks();
      updateTask(task);
      addToLibrary(taskToLibraryRecord(task)); // 同步本地化结果到视频库
    }
  } catch (e) {
    // 落盘失败不影响使用（仍可回退到远程地址）
    console.warn("[archive]", e.message);
  }
}

// 手动刷新单个任务状态（如已完成但未拿到视频地址时）
async function refreshTask(task) {
  try {
    const statusUrl = "/api/status?video_id=" + encodeURIComponent(task.videoId) +
      (task.model ? "&model_name=" + encodeURIComponent(task.model) : "");
    const res = await fetch(statusUrl);
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      task.status = data.status || task.status;
      task.progress = typeof data.progress === "number" ? data.progress : task.progress;
      task.url = extractUrl(data) || task.url || null;
      if (data.localUrl) { task.localUrl = data.localUrl; task.localFile = data.localFile; task.assetId = data.assetId; }
      task.error = data.error?.message || data.error || null;
      saveTasks();
      updateTask(task);
      if (task.status === "completed" && task.url) {
        addToLibrary(taskToLibraryRecord(task));
        if (!task.localUrl) archiveTask(task);
        toast("已获取到视频", "ok", 1600);
      }
      else if (task.status === "completed") toast("任务已完成，但暂未返回视频地址", "info", 2600);
      else toast("状态已刷新", "ok", 1600);
    } else {
      toast(data.error || "刷新失败", "err");
    }
  } catch (err) {
    toast("刷新失败：" + err.message, "err");
  }
}

function setBusy(b) {
  generateBtn.disabled = b;
  generateBtn.classList.toggle("is-busy", b);
}

generateBtn.addEventListener("click", () => {
  const { body, error } = collectRequest();
  if (error) {
    toast(error, "err");
    return;
  }
  createTask(body);
});

$("#clearDoneBtn").addEventListener("click", () => {
  const before = tasks.length;
  tasks = tasks.filter((t) => !["completed", "failed", "error"].includes(t.status));
  if (tasks.length < before) {
    saveTasks();
    renderTasks();
    toast("已清除完成/失败的任务", "info", 2000);
  }
});

// 随机种子
$("#seedRandom").addEventListener("click", () => {
  seedEl.value = String(Math.floor(Math.random() * 1_000_000));
});

// ---------------------------------------------------------------------------
// 模型切换（顶栏下拉）：切换结果保存在服务端，对所有新生成的任务生效
// ---------------------------------------------------------------------------
function renderModelMenu() {
  modelMenu.innerHTML = "";
  const title = el("div", "model-menu__title");
  title.textContent = "选择模型 · " + providerLabel;
  modelMenu.appendChild(title);

  // 确保当前使用的模型始终出现在列表里
  const models = modelList.includes(currentModel) ? modelList : [currentModel, ...modelList];
  models.forEach((m) => {
    const b = el("button", "model-menu__item" + (m === currentModel ? " is-active" : ""));
    b.type = "button";
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(m === currentModel));
    b.title = m;
    const span = el("span");
    span.textContent = m;
    b.appendChild(span);
    if (m === currentModel) {
      const check = el("span", "check");
      check.textContent = "✓";
      b.appendChild(check);
    }
    b.addEventListener("click", () => {
      closeModelMenu();
      if (m !== currentModel) switchModel(m);
    });
    modelMenu.appendChild(b);
  });

  modelMenu.appendChild(el("div", "model-menu__divider"));

  // 自定义模型：新 ID 先沿用当前模型的能力声明，再切换（随后可在设置里编辑）
  const row = el("div", "model-menu__custom");
  const input = el("input");
  input.type = "text";
  input.placeholder = "新模型 ID（沿用当前模型能力）…";
  input.setAttribute("aria-label", "自定义模型 ID");
  const ok = el("button", "tool-btn");
  ok.type = "button";
  ok.textContent = "使用";
  const applyCustom = async () => {
    const v = input.value.trim();
    if (!v) {
      toast("请输入模型 ID", "err", 2000);
      return;
    }
    closeModelMenu();
    if (modelList.includes(v)) {
      switchModel(v);
      return;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/.test(v)) {
      toast("模型 ID 须为 1–80 位字母、数字或 . _ : / @ + -（不能有空格）", "err", 4200);
      return;
    }
    const source = currentModel;
    try {
      const res = await fetch("/api/settings/custom-models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: activeProvider,
          id: v,
          cloneFrom: source,
          use: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "添加自定义模型失败");
      toast(
        `已添加自定义模型 ${v}（能力沿用 ${source}），可在设置中调整`,
        "ok",
        5200,
      );
      await loadSettings();
      await loadModels();
    } catch (e) {
      toast(e.message || "添加自定义模型失败", "err", 4200);
    }
  };
  ok.addEventListener("click", applyCustom);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyCustom();
    }
  });
  row.append(input, ok);
  modelMenu.appendChild(row);
}

function openModelMenu() {
  // 顶栏的 mask-image 会把伸出顶栏的下拉菜单一起羽化成透明，菜单必须挂在 body 下定位
  if (modelMenu.parentElement !== document.body) document.body.appendChild(modelMenu);
  const r = modelBtn.getBoundingClientRect();
  modelMenu.style.top = Math.round(r.bottom + 8) + "px";
  modelMenu.style.right = Math.max(8, Math.round(window.innerWidth - r.right)) + "px";
  modelMenu.hidden = false;
  modelBtn.setAttribute("aria-expanded", "true");
}
function closeModelMenu() {
  modelMenu.hidden = true;
  modelBtn.setAttribute("aria-expanded", "false");
}

modelBtn.addEventListener("click", () => {
  if (modelMenu.hidden) {
    renderModelMenu();
    openModelMenu();
    loadModels(); // 打开时拉取最新可选模型列表
  } else {
    closeModelMenu();
  }
});

document.addEventListener("click", (e) => {
  // 菜单已挂在 body 下，按钮区域与菜单内部都不算「外部点击」
  const t = e.target;
  if (!modelMenu.hidden && !modelSwitch.contains(t) && !modelMenu.contains(t)) closeModelMenu();
});

async function switchModel(m) {
  const prev = currentModel;
  currentModel = m;
  modelNameEl.textContent = m;
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: m }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "模型切换失败");
    applySizeAvailability(); // 切换模型后刷新分辨率可用状态
    toast("模型已切换为 " + m, "ok", 2400);
  } catch (e) {
    currentModel = prev;
    modelNameEl.textContent = prev;
    toast(e.message || "模型切换失败", "err");
  }
}

// 从服务端拉取当前厂商的模型与能力（失败时回退当前模型）
async function loadModels() {
  try {
    const res = await fetch("/api/models");
    const data = await res.json();
    if (data.provider) activeProvider = data.provider;
    if (data.providerLabel) providerLabel = data.providerLabel;
    if (data.capabilities) modelCaps = data.capabilities;
    if (Array.isArray(data.imageModels)) imageModelList = data.imageModels;
    if (typeof data.imageModel === "string") currentImageModel = data.imageModel;
    if (Array.isArray(data.models) && data.models.length) {
      modelList = [...new Set([currentModel, ...data.models])];
      if (!modelMenu.hidden) renderModelMenu();
    }
    if (modelProviderEl) {
      modelProviderEl.textContent = providerLabel;
      modelProviderEl.title = "当前厂商：" + providerLabel;
    }
    applySizeAvailability();
    refreshImageModels();
  } catch {
    // 拉取失败：保留下拉里的现有项与自定义入口
  }
}

// ---------------------------------------------------------------------------
// 设置与连接状态
// ---------------------------------------------------------------------------
async function loadSettings() {
  try {
    const res = await fetch("/api/settings");
    const data = await res.json();
    applyStatus(data);
    providerData = data.providers || [];
    activeProvider = data.provider || "agnes";
    providerLabel = data.providerLabel || "Agnes AI";
    currentImageModel = data.imageModel || "";
    videoDirInput.value = data.videoDir || "";
    currentModel = data.model || (data.provider === "custom" ? "" : DEFAULT_MODEL);
    modelNameEl.textContent = currentModel || "未配置模型";
    if (modelProviderEl) {
      modelProviderEl.textContent = providerLabel;
      modelProviderEl.title = "当前厂商：" + providerLabel;
    }
    applySizeAvailability(); // 按持久化的模型初始化分辨率可用状态
    renderProviderSelect(activeProvider);
    refreshImageModels();
  } catch {
    applyStatus({ configured: false });
  }
}

// ---- 厂商设置面板 ----
function renderProviderSelect(activeId) {
  if (!providerSelect) return;
  providerSelect.innerHTML = "";
  providerData.forEach((p) => {
    const opt = el("option");
    opt.value = p.id;
    opt.textContent = p.label + (p.configured ? "" : " · 未配置") + (p.verified ? "" : " · 实验性");
    providerSelect.appendChild(opt);
  });
  providerSelect.value = activeId || activeProvider;
  fillProviderFields(providerSelect.value);
}

function fillProviderFields(id) {
  const p = providerData.find((x) => x.id === id);
  if (!p) return;
  apiKeyInput.value = "";
  apiKeyInput.placeholder = p.configured
    ? "已配置 " + p.apiKeyMasked + "（留空保持不变）"
    : p.needsSecret
      ? "Access Key"
      : "sk-…";
  baseUrlInput.value = p.baseUrl || "";
  baseUrlInput.placeholder = p.defaultBaseUrl || "";
  if (secretRow) secretRow.hidden = !p.needsSecret;
  if (secretKeyInput) {
    secretKeyInput.value = "";
    secretKeyInput.placeholder = p.secretKeyMasked
      ? "已配置 " + p.secretKeyMasked + "（留空保持不变）"
      : "Secret Key";
  }
  if (protocolRow) {
    protocolRow.hidden = !p.custom;
    if (protocolSelect)
      protocolSelect.value = p.protocol || p.defaultProtocol || "openai";
  }
  if (providerNote) {
    const parts = [];
    if (p.note) parts.push(p.note);
    if (p.docs) parts.push("文档：" + p.docs);
    providerNote.textContent = parts.join(" ");
  }
  if (providerKeyNote) {
    providerKeyNote.textContent = p.verified
      ? "已通过验证的适配。"
      : "实验性适配：字段映射按厂商公开文档实现，首次使用建议先用一条短任务验证。";
  }
  if (modelSelect) {
    modelSelect.innerHTML = "";
    const customIds = new Set((p.customModels || []).map((m) => m.id));
    (p.models || []).forEach((m) => {
      const opt = el("option");
      opt.value = m;
      opt.textContent = m + (customIds.has(m) ? " · 自定义" : "");
      modelSelect.appendChild(opt);
    });
    modelSelect.value = (p.models || []).includes(p.model)
      ? p.model
      : p.defaultModel || (p.models || [])[0] || "";
  }
  if (imageModelSelect) {
    imageModelSelect.innerHTML = "";
    const imageIds = p.imageModels || [];
    const customImageIds = new Set(
      (p.customModels || [])
        .filter((m) => m.kind === "image")
        .map((m) => m.id),
    );
    if (!imageIds.length) {
      const opt = el("option");
      opt.value = "";
      opt.textContent = p.custom
        ? "暂未添加图片模型，请先在下方添加"
        : "当前厂商不支持图片生成";
      imageModelSelect.appendChild(opt);
      imageModelSelect.disabled = true;
    } else {
      imageModelSelect.disabled = false;
      imageIds.forEach((m) => {
        const opt = el("option");
        opt.value = m;
        opt.textContent = m + (customImageIds.has(m) ? " · 自定义" : "");
        imageModelSelect.appendChild(opt);
      });
      imageModelSelect.value = imageIds.includes(p.imageModel)
        ? p.imageModel
        : imageIds.includes(p.defaultImageModel)
          ? p.defaultImageModel
          : imageIds[0];
    }
  }
  if (cmImageNote) {
    cmImageNote.textContent = p.custom
      ? "图片模型沿用当前接口协议：OpenAI 兼容走 /images/generations，DashScope 兼容走多模态图片接口。"
      : "图片模型只需要模型 ID 与显示名称；能力沿用该厂商已有的图片接口（Agnes、OpenAI、蚂蚁数科 MaaS）。";
  }
  closeCustomModelForm();
  renderCustomModelList(p);
}

// ---- 自定义模型：列表 + 内联表单 ----
const CUSTOM_MODE_LABELS = { text: "文生", keyframe: "首/尾帧", reference: "参考" };

function summarizeCustomModel(caps) {
  if (!caps) return "";
  if ((caps.kind || "video") === "image") return "图片模型";
  const parts = [];
  if (Array.isArray(caps.modes))
    parts.push(caps.modes.map((m) => CUSTOM_MODE_LABELS[m] || m).join(" / "));
  if (caps.sizes?.length) parts.push(caps.sizes.join(" / "));
  if (caps.seconds?.length)
    parts.push(`${caps.seconds[0]}–${caps.seconds[caps.seconds.length - 1]} 秒`);
  if (caps.maxImages || caps.maxAudios || caps.maxVideos) {
    const refs = [];
    if (caps.maxImages) refs.push(`图 ${caps.maxImages}`);
    if (caps.maxAudios) refs.push(`音 ${caps.maxAudios}`);
    if (caps.maxVideos) refs.push(`视频 ${caps.maxVideos}`);
    parts.push("参考上限 " + refs.join("、"));
  }
  return parts.join(" · ");
}

function formatSecondsForInput(seconds) {
  const nums = [...new Set((seconds || []).map(Number).filter(Number.isFinite))].sort(
    (a, b) => a - b,
  );
  if (!nums.length) return "";
  const parts = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === prev + 1) {
      prev = nums[i];
      continue;
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`);
    start = prev = nums[i];
  }
  parts.push(start === prev ? String(start) : `${start}-${prev}`);
  return parts.join(", ");
}

function parseSecondsForInput(text) {
  const out = new Set();
  const pieces = String(text || "").split(/[,，\s]+/).filter(Boolean);
  if (!pieces.length) throw new Error("请填写时长，例如 5, 10 或 2-45");
  for (const piece of pieces) {
    const range = /^(\d+)\s*[-–~]\s*(\d+)$/.exec(piece);
    if (range) {
      let a = Number(range[1]);
      let b = Number(range[2]);
      if (a > b) [a, b] = [b, a];
      if (a < 1 || b > 600) throw new Error("时长须在 1–600 秒之间");
      if (b - a > 500) throw new Error("时长区间过大");
      for (let n = a; n <= b; n++) out.add(n);
    } else if (/^\d+$/.test(piece)) {
      const n = Number(piece);
      if (n < 1 || n > 600) throw new Error("时长须在 1–600 秒之间");
      out.add(n);
    } else {
      throw new Error(`无法识别的时长：${piece}`);
    }
  }
  return [...out].sort((a, b) => a - b).map(String);
}

function renderCustomRatioChecks(selected = RATIOS.map((r) => r.value)) {
  if (!cmRatios) return;
  cmRatios.innerHTML = "";
  RATIOS.forEach((r) => {
    const label = el("label", "custom-check");
    const input = el("input");
    input.type = "checkbox";
    input.value = r.value;
    input.checked = selected.includes(r.value);
    const text = el("span");
    text.textContent = `${r.value} ${r.label}`;
    label.append(input, text);
    cmRatios.appendChild(label);
  });
}

function toggleCustomModelKind() {
  const image = cmKind?.value === "image";
  if (cmVideoFields) cmVideoFields.hidden = image;
  if (cmImageNote) cmImageNote.hidden = !image;
  if (cmPrice) cmPrice.closest(".custom-field").hidden = image;
}

function showCustomModelError(message) {
  if (!cmError) return;
  cmError.textContent = message;
  cmError.hidden = !message;
}

function closeCustomModelForm() {
  if (customModelForm) customModelForm.hidden = true;
  showCustomModelError("");
}

function openCustomModelForm(p, model = null, templateId = null) {
  if (!customModelForm) return;
  const caps = model || (templateId ? p.capabilities?.[templateId] : null) || {
    kind: "video",
    modes: ["text"],
    sizes: ["720P"],
    seconds: ["5"],
    aspectRatios: RATIOS.map((r) => r.value),
    maxImages: 0,
    maxAudios: 0,
    maxVideos: 0,
    supportsSeed: false,
    requiresFirstFrame: false,
  };
  const kind = model ? (model.kind === "image" ? "image" : "video") : "video";
  customModelFormTitle.textContent = model ? "编辑自定义模型" : "添加自定义模型";
  showCustomModelError("");
  cmId.value = model?.id || "";
  cmId.disabled = !!model;
  const label = model ? model.label || "" : "";
  cmLabel.value = label && label !== model?.id ? label : "";
  cmKind.value = kind;
  cmKind.disabled = !!model;
  const imageOption = cmKind.querySelector('option[value="image"]');
  if (imageOption)
    imageOption.disabled = !p.custom && !(p.imageModels || []).length;
  let price = "";
  if (model?.priceCents) {
    const first = Object.values(model.priceCents)[0];
    if (Number.isFinite(Number(first))) price = String(Number(first) / 100);
  }
  cmPrice.value = price;
  const supportedModes = p.supportedModes || ["text", "keyframe", "reference"];
  cmModes.querySelectorAll('input[type="checkbox"]').forEach((input) => {
    input.disabled = !supportedModes.includes(input.value);
    input.checked = !input.disabled && (caps.modes || []).includes(input.value);
  });
  cmSizes.value = (caps.sizes || []).join(", ");
  cmSeconds.value = formatSecondsForInput(caps.seconds);
  renderCustomRatioChecks(
    Array.isArray(caps.aspectRatios) && caps.aspectRatios.length
      ? caps.aspectRatios
      : RATIOS.map((r) => r.value),
  );
  cmMaxImages.value = String(caps.maxImages ?? 0);
  cmMaxAudios.value = String(caps.maxAudios ?? 0);
  cmMaxVideos.value = String(caps.maxVideos ?? 0);
  cmSupportsSeed.checked = !!caps.supportsSeed;
  cmRequiresFirstFrame.checked = !!caps.requiresFirstFrame;
  toggleCustomModelKind();
  customModelForm.hidden = false;
  if (!model) cmId.focus();
}

function renderCustomModelList(p) {
  if (!customModelList) return;
  customModelList.innerHTML = "";
  const list = p.customModels || [];
  if (!list.length) {
    const empty = el("div", "custom-model-empty");
    empty.textContent = "暂无自定义模型。点「添加」，填入模型 ID 并按厂商文档声明能力。";
    customModelList.appendChild(empty);
    return;
  }
  list.forEach((m) => {
    const row = el("div", "custom-model-item");
    const main = el("div", "custom-model-item__main");
    const name = el("div", "custom-model-item__name");
    name.textContent = (m.label && m.label !== m.id ? m.label + " · " : "") + m.id;
    const tag = el("small");
    tag.textContent = (p.builtinModels || []).includes(m.id)
      ? "覆盖内置"
      : m.kind === "image"
        ? "图片"
        : "自定义";
    name.appendChild(tag);
    const meta = el("div", "custom-model-item__meta");
    let summary = summarizeCustomModel(p.capabilities?.[m.id] || m);
    if (m.priceCents) {
      const first = Object.values(m.priceCents)[0];
      if (Number.isFinite(Number(first)))
        summary += ` · ¥${(Number(first) / 100).toFixed(2)}/秒`;
    }
    meta.textContent = summary;
    main.append(name, meta);
    const actions = el("div", "custom-model-item__actions");
    const edit = el("button", "tool-btn");
    edit.type = "button";
    edit.textContent = "编辑";
    edit.setAttribute("aria-label", "编辑自定义模型 " + m.id);
    edit.addEventListener("click", () => openCustomModelForm(p, m));
    const remove = el("button", "tool-btn");
    remove.type = "button";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", "删除自定义模型 " + m.id);
    remove.addEventListener("click", () => deleteCustomModel(p, m));
    actions.append(edit, remove);
    row.append(main, actions);
    customModelList.appendChild(row);
  });
}

async function saveCustomModel() {
  const p = providerData.find((x) => x.id === providerSelect?.value);
  if (!p) return;
  showCustomModelError("");
  const id = cmId.value.trim();
  if (!id) return showCustomModelError("请填写模型 ID");
  const kind = cmKind.value;
  const body = {
    provider: p.id,
    id,
    kind,
    label: cmLabel.value.trim() || id,
  };
  if (kind === "video") {
    const modes = [...cmModes.querySelectorAll('input[type="checkbox"]:checked')].map(
      (i) => i.value,
    );
    if (!modes.length) return showCustomModelError("请至少选择一种生成模式");
    const sizes = [
      ...new Set(
        cmSizes.value
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (!sizes.length) return showCustomModelError("请填写至少一个分辨率，例如 720P");
    let seconds;
    try {
      seconds = parseSecondsForInput(cmSeconds.value);
    } catch (e) {
      return showCustomModelError(e.message);
    }
    const aspectRatios = [
      ...cmRatios.querySelectorAll('input[type="checkbox"]:checked'),
    ].map((i) => i.value);
    if (!aspectRatios.length) return showCustomModelError("请至少选择一个画幅");
    const limit = (input, label) => {
      const n = Number(input.value || 0);
      if (!Number.isInteger(n) || n < 0 || n > 200)
        throw new Error(`${label}须为 0–200 的整数`);
      return n;
    };
    try {
      Object.assign(body, {
        modes,
        sizes,
        seconds,
        aspectRatios,
        maxImages: limit(cmMaxImages, "参考图上限"),
        maxAudios: limit(cmMaxAudios, "参考音频上限"),
        maxVideos: limit(cmMaxVideos, "参考视频上限"),
        supportsSeed: cmSupportsSeed.checked,
        requiresFirstFrame: cmRequiresFirstFrame.checked,
      });
    } catch (e) {
      return showCustomModelError(e.message);
    }
    if (cmPrice.value.trim() !== "") {
      const yuan = Number(cmPrice.value);
      if (!Number.isFinite(yuan) || yuan < 0)
        return showCustomModelError("参考单价须为非负数");
      body.priceCents = Object.fromEntries(
        sizes.map((s) => [s, Math.round(yuan * 100)]),
      );
    }
  }
  try {
    const res = await fetch("/api/settings/custom-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "保存自定义模型失败");
    closeCustomModelForm();
    toast("自定义模型已保存，点「保存」应用为默认模型", "ok");
    await loadSettings();
    if (providerSelect) {
      providerSelect.value = p.id;
      fillProviderFields(p.id);
    }
    if (kind === "image") {
      if (imageModelSelect && !imageModelSelect.disabled) imageModelSelect.value = id;
    } else if (modelSelect) modelSelect.value = id;
    await loadModels();
  } catch (e) {
    showCustomModelError(e.message || "保存自定义模型失败");
    toast(e.message || "保存自定义模型失败", "err");
  }
}

async function deleteCustomModel(p, model) {
  const ok = await openDialog({
    title: "删除自定义模型",
    message: `确定删除「${model.id}」吗？${p.builtinModels?.includes(model.id) ? "内置模型的原始能力声明会恢复。" : ""}`,
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await fetch(
      `/api/settings/custom-models/${encodeURIComponent(p.id)}/${encodeURIComponent(model.id)}`,
      { method: "DELETE" },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "删除失败");
    toast("已删除自定义模型 " + model.id, "info");
    await loadSettings();
    if (providerSelect) {
      providerSelect.value = p.id;
      fillProviderFields(p.id);
    }
    await loadModels();
  } catch (e) {
    toast(e.message || "删除自定义模型失败", "err");
  }
}

function refreshImageModels() {
  const sel = document.getElementById("imgModel");
  const btn = document.getElementById("imgGenerateBtn");
  if (!sel) return;
  const list = imageModelList.slice();
  sel.innerHTML = "";
  if (!list.length) {
    const opt = el("option");
    opt.value = "";
    opt.textContent =
      activeProvider === "custom"
        ? "自定义配置尚未添加图片模型"
        : "当前厂商不支持图片生成";
    sel.appendChild(opt);
    sel.disabled = true;
    if (btn) btn.disabled = true;
    return;
  }
  sel.disabled = false;
  if (btn) btn.disabled = false;
  list.forEach((m) => {
    const opt = el("option");
    opt.value = m;
    opt.textContent = m;
    sel.appendChild(opt);
  });
  sel.value = list.includes(currentImageModel) ? currentImageModel : list[0];
  currentImageModel = sel.value;
}

// 供其它模块读取当前厂商/图片模型
window.CineModels = {
  provider: () => activeProvider,
  providerLabel: () => providerLabel,
  model: () => currentModel,
  imageModel: () => currentImageModel || document.getElementById("imgModel")?.value || "",
  imageModels: () => imageModelList.slice(),
  caps: (m) => modelCaps[m] || null,
  refreshImageModels,
};

function applyStatus(data) {
  statusBtn.classList.toggle("is-ok", !!data.configured);
  statusBtn.classList.toggle("is-no", !data.configured);
  statusLabel.textContent = data.configured ? "已连接" : "未配置密钥";
}

function openSettings() {
  loadSettings();
  loadModels();
  settingsModal.hidden = false;
  document.body.style.overflow = "hidden";
}
function closeSettings() {
  settingsModal.hidden = true;
  document.body.style.overflow = "";
}

settingsBtn.addEventListener("click", openSettings);
statusBtn.addEventListener("click", openSettings);
settingsModal.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeSettings));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!settingsModal.hidden) closeSettings();
    if (!modelMenu.hidden) closeModelMenu();
  }
});

providerSelect?.addEventListener("change", () => fillProviderFields(providerSelect.value));

protocolSelect?.addEventListener("change", () => {
  // 未保存前也让自定义模型表单按所选协议即时判断可声明的生成模式。
  const p = providerData.find((x) => x.id === providerSelect?.value);
  if (!p?.custom) return;
  p.protocol = protocolSelect.value;
  p.supportedModes =
    protocolSelect.value === "dashscope"
      ? ["text", "keyframe", "reference"]
      : ["text", "keyframe"];
});

addCustomModelBtn?.addEventListener("click", () => {
  const p = providerData.find((x) => x.id === providerSelect?.value);
  if (!p) return;
  const templateId =
    modelSelect?.value && p.capabilities?.[modelSelect.value]
      ? modelSelect.value
      : null;
  openCustomModelForm(p, null, templateId);
});
cmKind?.addEventListener("change", toggleCustomModelKind);
customModelForm?.addEventListener("submit", (e) => {
  e.preventDefault();
  saveCustomModel();
});
$("#cmCancelBtn")?.addEventListener("click", closeCustomModelForm);

$("#toggleKey").addEventListener("click", () => {
  const isPw = apiKeyInput.type === "password";
  apiKeyInput.type = isPw ? "text" : "password";
  $("#toggleKey").textContent = isPw ? "隐藏" : "显示";
});

$("#saveSettingsBtn").addEventListener("click", async () => {
  const providerId = providerSelect ? providerSelect.value : activeProvider;
  const payload = {
    provider: providerId,
    baseUrl: baseUrlInput.value.trim(),
    videoDir: videoDirInput.value.trim(),
  };
  if (apiKeyInput.value.trim()) payload.apiKey = apiKeyInput.value.trim();
  if (secretRow && !secretRow.hidden && secretKeyInput.value.trim())
    payload.secretKey = secretKeyInput.value.trim();
  if (modelSelect && modelSelect.value) payload.model = modelSelect.value;
  if (imageModelSelect && !imageModelSelect.disabled && imageModelSelect.value)
    payload.imageModel = imageModelSelect.value;
  if (protocolRow && !protocolRow.hidden && protocolSelect)
    payload.protocol = protocolSelect.value;
  try {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "保存失败");
    apiKeyInput.value = "";
    if (secretKeyInput) secretKeyInput.value = "";
    toast("设置已保存", "ok");
    await loadSettings();
    await loadModels();
    closeSettings();
  } catch (e) {
    toast(e.message || "保存失败", "err");
  }
});

$("#clearKeyBtn").addEventListener("click", async () => {
  try {
    await fetch("/api/settings/clear", { method: "POST" });
    apiKeyInput.value = "";
    if (secretKeyInput) secretKeyInput.value = "";
    toast("密钥已清除", "info");
    await loadSettings();
    await loadModels();
  } catch {
    toast("清除失败", "err");
  }
});

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------
function init() {
  renderRatios();
  updateSlider();
  updateCost();
  updatePromptCount();
  setMode("text");
  loadTasks();
  renderTasks();
  resumePolling();
  loadSettings().then(loadModels);
}

init();
