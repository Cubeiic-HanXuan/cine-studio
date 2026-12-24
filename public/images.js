/* ==========================================================================
   CineStudio — 图片生成视图
   依赖 app.js 先加载（提供 el / toast / uid / esc / sleep 等全局工具）。
   与视频生成不同：Agnes 图片接口是同步的（POST /api/images 直接返回结果），
   所以没有轮询逻辑，等待期间卡片保持「生成中」占位。
   ========================================================================== */

"use strict";

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
const IMG_STORAGE_KEY = "agnes.studio.images.v1";
const IMG_DEFAULT_MODEL = "agnes-image-2.5-flash";
// 上游 /models 实际可用的图片模型（2.0-flash 已下线），界面下拉可切换（见 index.html #imgModel）
// 接口仅支持这三档尺寸
const IMG_SIZES = [
  { value: "1024x1024", label: "方形", w: 1, h: 1 },
  { value: "1024x768", label: "横版", w: 4, h: 3 },
  { value: "768x1024", label: "竖版", w: 3, h: 4 },
];
const IMG_MAX_REFS = 5; // 参考图上限（文档：前 3 张免费，第 4 张起收费）

const IMG_MODES = {
  text: { key: "text", label: "文生图", hint: "用文字描述主体、场景、风格、光照与构图，无需任何素材。" },
  image: { key: "image", label: "图生图", hint: "上传 1-5 张参考图，描述要修改的内容与需要保留的元素（物体替换 / 背景更换 / 风格迁移 / 多图合成）。" },
};

const IMG_EXAMPLES = {
  text: [
    "一只玻璃立方体置于极简白色展台上，内部悬浮着一朵发光的花，柔和顶光，产品摄影，浅景深，高细节",
    "雨后的江南古镇，青石板路倒映着暖黄灯笼光，薄雾，电影感色调，广角构图",
    "赛博朋克风格的未来都市夜景，霓虹灯牌与全息广告，湿润路面反射， cinematic lighting，8k 细节",
  ],
  image: [
    "将这张照片转换为电影感的赛博朋克风格，保留主体姿态与构图，加入蓝紫色调霓虹光效",
    "把背景替换为日落时分的海边，保持人物外观、服装与表情完全不变",
    "将图 1 的角色放入图 2 的场景中，保持角色外观一致，光照与场景融合自然",
  ],
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
let imgMode = "text";
let imgSize = "1024x1024";
let imgTasks = []; // 图片生成记录（等价于视频的 tasks）
let imgRefs = []; // 图生图参考图：{id, name, url, localUrl, preview, status, error}
let imgBusy = false;

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const imgPromptEl = $("#imgPrompt");
const imgPromptCount = $("#imgPromptCount");
const imgModeHint = $("#imgModeHint");
const imgRefField = $("#imgRefField");
const imgRefZone = $("#imgRefZone");
const imgSizeSeg = $("#imgSizeSeg");
const imgModelSel = $("#imgModel");
const imgGenerateBtn = $("#imgGenerateBtn");
const imgTaskList = $("#imgTaskList");
const imgEmptyState = $("#imgEmptyState");

// ---------------------------------------------------------------------------
// 持久化（localStorage 同步读 + CineStore 防抖写服务端）
// ---------------------------------------------------------------------------
function saveImgTasks() { if (window.CineStore) CineStore.set("images", imgTasks); }

function loadImgTasks() {
  try {
    imgTasks = CineStore.get("images").filter(t => t && t.id);
  } catch {
    imgTasks = [];
  }
  // 同步接口没有轮询恢复，刷新时仍卡在「生成中」的记录标记为失败
  imgTasks.forEach((t) => {
    if (!t.jobId && (t.status === "in_progress" || t.status === "queued")) {
      t.status = "failed";
      t.error = "历史记录缺少后台任务 ID，请核对供应商结果后再生成";
    }
  });
}

// ---------------------------------------------------------------------------
// 模式与参数控件
// ---------------------------------------------------------------------------
function updateImgPromptCount() {
  imgPromptCount.textContent = imgPromptEl.value.length;
}
imgPromptEl.addEventListener("input", updateImgPromptCount);

document.querySelectorAll(".img-mode").forEach((btn) => {
  btn.addEventListener("click", () => setImgMode(btn.dataset.imgMode));
});

function setImgMode(key) {
  imgMode = key;
  document.querySelectorAll(".img-mode").forEach((b) => {
    const active = b.dataset.imgMode === key;
    b.classList.toggle("is-active", active);
    b.setAttribute("aria-selected", String(active));
  });
  imgModeHint.innerHTML = IMG_MODES[key].hint;
  imgRefField.style.display = key === "image" ? "" : "none";
  renderImgRefs();
}

$("#imgDiceBtn").addEventListener("click", () => {
  const list = IMG_EXAMPLES[imgMode] || [];
  if (!list.length) return;
  imgPromptEl.value = list[Math.floor(Math.random() * list.length)];
  updateImgPromptCount();
  toast("已填入灵感示例，可直接修改", "info", 2000);
});

imgSizeSeg.querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    imgSize = b.dataset.imgSize;
    imgSizeSeg.querySelectorAll("button").forEach((x) => x.classList.toggle("is-active", x === b));
  });
});

// ---------------------------------------------------------------------------
// 参考图上传（复用 /api/upload 图床链路，只支持图片）
// ---------------------------------------------------------------------------
const imgFileInput = document.createElement("input");
imgFileInput.type = "file";
imgFileInput.accept = "image/*";
imgFileInput.multiple = true;
imgFileInput.style.display = "none";
document.body.appendChild(imgFileInput);

imgFileInput.addEventListener("change", async () => {
  const files = [...imgFileInput.files];
  imgFileInput.value = "";
  for (const f of files) await addImgRef(f);
});

function renderImgRefs() {
  imgRefZone.innerHTML = "";
  if (imgRefs.length) {
    const list = el("div", "media-list");
    imgRefs.forEach((it) => list.appendChild(makeImgRefThumb(it)));
    imgRefZone.appendChild(list);
  }
  if (imgRefs.length < IMG_MAX_REFS) {
    const d = el("div", "drop");
    d.innerHTML =
      `<svg viewBox="0 0 24 24" fill="none"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 16.5V18a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>` +
      `<span class="drop__title">添加参考图</span><span class="drop__sub">可多张，最多 ${IMG_MAX_REFS} 张 · PNG / JPG</span>`;
    d.addEventListener("click", () => imgFileInput.click());
    d.addEventListener("dragover", (e) => { e.preventDefault(); d.classList.add("is-drag"); });
    d.addEventListener("dragleave", () => d.classList.remove("is-drag"));
    d.addEventListener("drop", async (e) => {
      e.preventDefault();
      d.classList.remove("is-drag");
      const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
      if (!files.length) { toast("请拖入图片文件", "err"); return; }
      for (const f of files) await addImgRef(f);
    });
    imgRefZone.appendChild(d);
  }
  imgRefZone.appendChild(makeImgUrlRow());
}

function makeImgRefThumb(item) {
  const t = el("div", "thumb thumb--image");
  if (item.status === "uploading") t.classList.add("is-uploading");
  if (item.status === "error") t.classList.add("is-error");

  const img = el("img");
  img.src = item.preview || item.url || "";
  img.alt = item.name || "";
  t.appendChild(img);

  const kindTag = el("span", "thumb__kind");
  kindTag.textContent = "图";
  t.appendChild(kindTag);

  if (item.status === "uploading") {
    const s = el("div", "thumb__status");
    s.appendChild(el("span", "spinner"));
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
  x.addEventListener("click", () => {
    imgRefs = imgRefs.filter((r) => r !== item);
    renderImgRefs();
  });
  t.appendChild(x);
  return t;
}

function makeImgUrlRow() {
  const row = el("div", "url-row");
  const input = el("input");
  input.type = "url";
  input.placeholder = "或粘贴公开图片链接（https://…）";
  input.setAttribute("aria-label", "粘贴图片链接");
  const add = el("button", "tool-btn");
  add.type = "button";
  add.textContent = "添加";
  const doAdd = () => {
    const u = input.value.trim();
    if (!/^https?:\/\//.test(u)) { toast("请输入以 http(s):// 开头的链接", "err"); return; }
    if (imgRefs.length >= IMG_MAX_REFS) { toast(`参考图最多 ${IMG_MAX_REFS} 张`, "err"); return; }
    imgRefs.push({ id: uid(), name: u.split("/").pop() || "图片", url: u, localUrl: null, preview: u, status: "ready", error: null });
    input.value = "";
    renderImgRefs();
    toast("已添加图片链接", "ok", 2000);
  };
  add.addEventListener("click", doAdd);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });
  row.append(input, add);
  return row;
}

async function addImgRef(file) {
  if (imgRefs.length >= IMG_MAX_REFS) { toast(`参考图最多 ${IMG_MAX_REFS} 张`, "err"); return; }
  const item = {
    id: uid(),
    name: file.name,
    url: null,
    localUrl: null,
    preview: URL.createObjectURL(file),
    status: "uploading",
    error: null,
  };
  imgRefs.push(item);
  renderImgRefs();

  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "上传失败");
    item.url = data.url; // 图床公开地址（发给 Agnes 用）
    item.localUrl = data.localUrl || null; // 本地落盘地址（展示用，图床过期不丢）
    item.status = "ready";
  } catch (err) {
    item.status = "error";
    item.error = err.message;
    toast("参考图上传失败：" + err.message, "err", 5000);
  }
  renderImgRefs();
}

// ---------------------------------------------------------------------------
// 生成（同步接口：一次请求直接拿结果）
// ---------------------------------------------------------------------------
function collectImgRequest() {
  const prompt = imgPromptEl.value.trim();
  if (!prompt) return { error: "请先填写画面描述" };

  if (window.CineModels && window.CineModels.imageModels().length === 0)
    return { error: "当前厂商不支持图片生成，请在设置中切换到支持图片的厂商" };
  const body = {
    provider: window.CineModels?.provider?.() || "agnes",
    prompt,
    size: imgSize,
    model: imgModelSel.value || window.CineModels?.imageModel?.() || IMG_DEFAULT_MODEL,
  };

  if (imgMode === "image") {
    if (imgRefs.some((x) => x.status === "uploading")) return { error: "参考图仍在上传中，请稍候" };
    if (imgRefs.some((x) => x.status === "error")) return { error: "存在上传失败的参考图，请移除后重试" };
    const ready = imgRefs.filter((x) => x.status === "ready" && x.url);
    if (!ready.length) return { error: "图生图需要至少上传一张参考图" };
    body.images = ready.map((x) => x.url);
  }
  return { body };
}

function setImgBusy(b) {
  imgBusy = b;
  imgGenerateBtn.disabled = b;
  imgGenerateBtn.classList.toggle("is-busy", b);
}

async function followImage(task) {
  if (!task.jobId || task.following) return;
  task.following = true;
  try {
    const job = await CineJobs.wait(task.jobId);
    task.status = "completed";
    task.url = job.result.sourceUrl || job.result.localUrl;
    task.localUrl = job.result.localUrl;
    task.assetId = job.result.id;
    task.localFile = job.result.localUrl.split("/").pop();
    task.error = null;
  } catch (e) { task.status = "failed"; task.error = e.message; }
  finally { task.following = false; saveImgTasks(); renderImages(); }
}
async function generateImage(requestBody, retryOf) {
  if (imgBusy) return;
  if (retryOf?.jobId) { toast("请在制作台后台任务中恢复或核对结果；重新生成请使用新的请求。", "info", 5000); return; }
  setImgBusy(true);
  try {
    const data = await CineJobs.submit("/api/images", requestBody);
    let task = imgTasks.find(t => t.jobId === data.jobId);
    if (!task) {
      task = {id:data.jobId,jobId:data.jobId,status:"in_progress",prompt:requestBody.prompt,model:requestBody.model,size:requestBody.size,modeLabel:IMG_MODES[requestBody.images?.length?"image":"text"].label,request:requestBody,createdAt:Date.now()};
      imgTasks.push(task);
    }
    saveImgTasks(); renderImages(); followImage(task);
    toast("图片任务已交给后台，可关闭页面", "ok");
  } catch (e) { toast(e.message, "err", 6000); }
  finally { setImgBusy(false); }
}

// 下载生成的图片到本地存储目录，回填 localUrl（之后展示/下载都走本地文件）
async function archiveImage(task) {
  try {
    const res = await fetch("/api/images/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: task.url, id: task.id }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.localUrl) {
      task.localUrl = data.localUrl;
      task.localFile = data.file || null;
      saveImgTasks();
      renderImages();
    }
  } catch (e) {
    // 落盘失败不影响使用（仍可回退到远程地址）
    console.warn("[images archive]", e.message);
  }
}

// ---------------------------------------------------------------------------
// 结果列表渲染
// ---------------------------------------------------------------------------
function imgAspectRatio(size) {
  const m = /^(\d+)x(\d+)$/.exec(size || "");
  return m ? `${m[1]} / ${m[2]}` : "1 / 1";
}

function renderImages() {
  imgTaskList.innerHTML = "";
  if (!imgTasks.length) {
    imgTaskList.appendChild(imgEmptyState);
    return;
  }
  [...imgTasks].reverse().forEach((t) => imgTaskList.appendChild(makeImgCard(t)));
}

function makeImgCard(task) {
  const card = el("div", "task");
  card.dataset.id = task.id;

  // 顶部（静态信息）
  const top = el("div", "task__top");
  const thumb = el("div", "task__thumb");
  if (task.thumb) {
    const img = el("img");
    img.src = task.thumb;
    thumb.appendChild(img);
  } else {
    thumb.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="5" width="17" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><circle cx="9" cy="10" r="1.6" fill="currentColor"/><path d="M4.5 17l4.5-4.5 3.2 3.2 2.3-2.3 5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  const meta = el("div", "task__meta");
  const modeTag = el("div", "task__mode");
  modeTag.textContent = `${task.modeLabel} · ${task.size} · ${task.model}`;
  const promptBox = el("div", "task__prompt-box");
  const promptLine = el("div", "task__prompt");
  promptLine.textContent = task.prompt || "";
  promptBox.appendChild(promptLine);
  meta.append(modeTag, promptBox);
  top.append(thumb, meta);
  card.appendChild(top);

  // 动态区域
  const body = el("div", "task__body");
  renderImgCardBody(task, body);
  card.appendChild(body);
  return card;
}

function renderImgCardBody(task, body) {
  body.innerHTML = "";
  const src = task.localUrl || task.url; // 优先本地文件，回退远程

  // 状态行
  const statusRow = el("div", "task__status");
  const tag = el("span", "tag tag--" + (task.status === "completed" ? "completed" : task.status === "failed" ? "failed" : "in_progress"));
  tag.textContent = task.status === "completed" ? "已完成" : task.status === "failed" ? "失败" : "生成中";
  statusRow.appendChild(tag);
  if (task.status === "in_progress") {
    const tip = el("span", "task__pct");
    tip.textContent = "同步接口，约需几秒到几十秒";
    statusRow.appendChild(tip);
  }
  body.appendChild(statusRow);

  // 生成中：进度条动画（不确定进度，用 shimmer 样式）
  if (task.status === "in_progress") {
    const p = el("div", "progress");
    p.appendChild(el("div", "progress__bar progress__bar--indeterminate"));
    body.appendChild(p);
  }

  // 图片预览
  if (task.status === "completed" && task.url) {
    const wrap = el("div", "task__img-wrap");
    const img = el("img");
    img.src = src;
    img.alt = task.prompt || "";
    img.style.aspectRatio = imgAspectRatio(task.size);
    img.loading = "lazy";

    const fail = el("div", "task__video-fail");
    fail.hidden = true;
    const failText = el("span");
    failText.textContent = "图片预览加载失败";
    const failLink = el("a", "mini-btn");
    failLink.href = src;
    failLink.target = "_blank";
    failLink.rel = "noreferrer";
    failLink.textContent = "在新窗口打开";
    fail.append(failText, failLink);
    img.addEventListener("error", () => {
      img.style.display = "none";
      fail.hidden = false;
    });

    wrap.append(img, fail);
    body.appendChild(wrap);
  }

  // 错误
  if (task.status === "failed") {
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
      dl.setAttribute("download", (task.localFile || "image.png").split("/").pop());
    } else {
      dl.href = "/api/download?kind=image&url=" + encodeURIComponent(task.url);
    }
    dl.title = "下载图片";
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

  if (task.status === "failed") {
    const retry = el("button", "mini-btn");
    retry.type = "button";
    retry.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>重试`;
    retry.addEventListener("click", () => generateImage(task.request, task));
    actions.appendChild(retry);
  }

  const del = el("button", "mini-btn mini-btn--danger");
  del.type = "button";
  del.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m3 0v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>删除`;
  del.addEventListener("click", () => {
    imgTasks = imgTasks.filter((t) => t !== task);
    saveImgTasks();
    renderImages();
  });
  actions.appendChild(del);

  body.appendChild(actions);
}

// ---------------------------------------------------------------------------
// 事件绑定与初始化
// ---------------------------------------------------------------------------
imgGenerateBtn.addEventListener("click", () => {
  const { body, error } = collectImgRequest();
  if (error) {
    toast(error, "err");
    return;
  }
  generateImage(body);
});

$("#imgClearDoneBtn").addEventListener("click", () => {
  const before = imgTasks.length;
  imgTasks = imgTasks.filter((t) => t.status === "in_progress");
  if (imgTasks.length < before) {
    saveImgTasks();
    renderImages();
    toast("已清除完成/失败的任务", "info", 2000);
  }
});

function initImages() {
  window.CineModels?.refreshImageModels?.();
  updateImgPromptCount();
  setImgMode("text");
  loadImgTasks();
  imgTasks.forEach(t => { t.following = false; if (t.jobId && ["in_progress", "queued"].includes(t.status)) followImage(t); });
  renderImages();
}

initImages();
