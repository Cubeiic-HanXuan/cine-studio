/* ==========================================================================
   CineStudio — 分镜脚本管理
   复用 app.js 的全局工具：el / toast / sleep / uid / esc / extractUrl
   以及 STATUS_LABEL / STATUS_TAG
   ========================================================================== */

"use strict";

const SB_KEY = "agnes.studio.projects.v1";
const POLL_SB_MS = 1500;

const SHOT_SIZES = ["大远景", "远景", "全景", "中景", "中近景", "近景", "特写", "大特写"];
const CAMERA_MOVES = ["固定", "推", "拉", "摇", "移", "跟", "升降", "环绕", "甩镜", "手持", "变焦"];
const SHOT_ANGLES = ["平视", "俯拍", "仰拍", "斜角", "过肩", "航拍"];
const SHOT_LENSES = ["广角", "标准", "长焦", "微距"];
const SHOT_LIGHTS = ["自然光", "柔光", "硬光", "逆光", "侧光", "霓虹", "低调", "高调"];
const COLOR_TONES = ["自然", "冷调", "暖调", "胶片", "霓虹", "黑白", "赛博"];
const SHOT_TRANSITIONS = ["切", "叠化", "淡入淡出", "划像", "白闪"];
const STORY_BEATS = ["钩子", "铺垫", "冲突", "反转", "高潮", "收尾"];

// 场次容器的配色，按创建顺序循环取用
const SCENE_COLORS = ["#8b5cf6", "#22d3ee", "#f472b6", "#f59e0b", "#34d399", "#60a5fa", "#fb7185", "#a3e635"];

// 结构化字段 → 镜头语言短语。写成短语而不是直接拼字段，
// 是因为模型对「缓慢推近」的响应明显好于「推」。
const CAMERA_PHRASE = {
  size: {
    大远景: "大远景，环境为主",
    远景: "远景，交代空间关系",
    全景: "全景，人物全身入画",
    中景: "中景，人物腰部以上",
    中近景: "中近景，胸口以上",
    近景: "近景，面部为主",
    特写: "特写，强调细节",
    大特写: "大特写，极致细节",
  },
  angle: {
    平视: "平视机位",
    俯拍: "俯拍",
    仰拍: "仰拍",
    斜角: "斜角构图",
    过肩: "过肩镜头",
    航拍: "航拍俯视",
  },
  move: {
    固定: "固定机位",
    推: "缓慢推近",
    拉: "缓慢拉远",
    摇: "横摇镜头",
    移: "平移跟移",
    跟: "跟随拍摄",
    升降: "升降镜头",
    环绕: "环绕主体",
    甩镜: "快速甩镜",
    手持: "手持轻微晃动",
    变焦: "变焦推拉",
  },
  lens: {
    广角: "广角镜头，空间纵深强",
    标准: "标准 35mm 视角",
    长焦: "长焦压缩空间",
    微距: "微距细节",
  },
  light: {
    自然光: "自然光",
    柔光: "柔和散射光",
    硬光: "硬光高反差",
    逆光: "逆光轮廓",
    侧光: "侧光造型",
    霓虹: "霓虹环境光",
    低调: "低调布光",
    高调: "高调明亮",
  },
  tone: {
    自然: "自然色调",
    冷调: "冷色调",
    暖调: "暖色调",
    胶片: "胶片质感",
    霓虹: "霓虹赛博色",
    黑白: "黑白影调",
    赛博: "赛博朋克色调",
  },
  transition: {
    切: "硬切",
    叠化: "叠化",
    淡入淡出: "淡入淡出",
    划像: "划像",
    白闪: "白闪过渡",
  },
};
const SHOT_MODES = [
  { value: "text", label: "文生视频" },
  { value: "image", label: "图生视频" },
];
// Agnes Video 2.5 / 2.5-flash 的 seconds 是字符串 "4"–"12"（整数，默认 "5"）。
// 单镜视图的滑块本来就是 min=4 max=12 step=1，这里以前少了 7/9/11，
// 导致合并后凑出 7s 的镜头被迫上抬到 8s 白烧一秒。
const SECONDS_OPTIONS = ["4", "5", "6", "7", "8", "9", "10", "11", "12"];

let projects = [];
let currentProjectId = null;

// DOM
const singleView = document.getElementById("singleView");
const sbView = document.getElementById("storyboardView");
const sbList = document.getElementById("sbList");
const sbEmpty = document.getElementById("sbEmpty");
const sbProjectSelect = document.getElementById("sbProjectSelect");
const sbSize = document.getElementById("sbSize");
const sbAspect = document.getElementById("sbAspect");
const sbBatchBtn = document.getElementById("sbBatchGenerate");
const sbImportFile = document.getElementById("sbImportFile");

// ---------------------------------------------------------------------------
// 项目持久化
// ---------------------------------------------------------------------------
function loadProjects() {
  try {
    projects = CineStore.get("projects");
  } catch {
    projects = [];
  }
  if (!Array.isArray(projects)) projects = [];
  projects = projects.filter((p) => p && typeof p === "object").map(ensureProjectShape);
  projects.forEach(p => { if (p.size === "960P") p.size = "1080P"; });
  projects.forEach((p) =>
    (p.shots || []).forEach((s) => {
      if (s.task) s.task.pollerActive = false;
    })
  );
  if (!projects.length) projects = [newProject("我的短剧")];
  if (!projects.some((p) => p.id === currentProjectId)) {
    currentProjectId = projects[0].id;
  }
}

function saveProjects() { if (window.CineStore) CineStore.set("projects", projects); }
function projectForShot(shot) { return projects.find(p => p.shots.some(s => s.id === shot.id)); }

function currentProject() {
  return projects.find((p) => p.id === currentProjectId) || projects[0];
}

function newProject(name) {
  const now = Date.now();
  return {
    id: uid(),
    name: name || "未命名剧本",
    createdAt: now,
    updatedAt: now,
    size: "720P",
    aspect_ratio: "9:16",
    shots: [],
    scenes: [],
    promptLib: [],
    cameraInject: true,
    canvas: { zoom: 1, x: 40, y: 40, grid: true, snap: true, minimap: true },
  };
}

// 老项目 / 老 JSON 没有画布相关字段，读取时统一补齐，不写迁移脚本。
function ensureProjectShape(p) {
  if (!Array.isArray(p.scenes)) p.scenes = [];
  // 手动连线已废弃：箭头现在由镜号顺序自动推导，旧数据直接丢弃，避免残留孤立边
  if (p.edges !== undefined) delete p.edges;
  if (!Array.isArray(p.promptLib)) p.promptLib = [];
  if (p.cameraInject === undefined) p.cameraInject = true;
  if (!p.canvas || typeof p.canvas !== "object") p.canvas = {};
  const c = p.canvas;
  if (!Number.isFinite(c.zoom) || c.zoom <= 0) c.zoom = 1;
  if (!Number.isFinite(c.x)) c.x = 40;
  if (!Number.isFinite(c.y)) c.y = 40;
  if (typeof c.grid !== "boolean") c.grid = true;
  if (typeof c.snap !== "boolean") c.snap = true;
  if (typeof c.minimap !== "boolean") c.minimap = true;
  if (typeof c.showFlow !== "boolean") c.showFlow = true;
  if (!Array.isArray(p.shots)) p.shots = [];
  return p;
}

function sceneById(proj, id) {
  return (proj?.scenes || []).find((s) => s.id === id) || null;
}

function addScene(proj, name) {
  const color = SCENE_COLORS[(proj.scenes?.length || 0) % SCENE_COLORS.length];
  const scene = { id: uid(), name: name || `第 ${(proj.scenes?.length || 0) + 1} 场`, color, note: "" };
  proj.scenes ||= [];
  proj.scenes.push(scene);
  return scene;
}

// ---------------------------------------------------------------------------
// 镜头语言 → prompt
// 画布、分镜列表、批量生成、prompt 预览共用这一份实现，
// 避免出现「预览的和发出去的不一样」。
// ---------------------------------------------------------------------------
function cameraPhrase(shot) {
  const parts = [];
  const size = CAMERA_PHRASE.size[shot.shotSize] || shot.shotSize;
  if (size) parts.push(size);
  if (shot.angle) parts.push(CAMERA_PHRASE.angle[shot.angle] || shot.angle);
  if (shot.cameraMove) parts.push(CAMERA_PHRASE.move[shot.cameraMove] || shot.cameraMove);
  if (shot.lens) parts.push(CAMERA_PHRASE.lens[shot.lens] || shot.lens);
  return parts.filter(Boolean).join(" · ");
}

function lightPhrase(shot) {
  return [
    shot.lighting ? CAMERA_PHRASE.light[shot.lighting] || shot.lighting : "",
    shot.tone ? CAMERA_PHRASE.tone[shot.tone] || shot.tone : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function composeShotPrompt(shot, proj) {
  const inject = !proj || proj.cameraInject !== false;
  const lines = [];
  const desc = (shot.description || "").trim();
  if (desc) lines.push("【画面】" + desc);
  if (!inject) return lines.join("\n");

  const cam = cameraPhrase(shot);
  if (cam) lines.push("【镜头】" + cam);
  const light = lightPhrase(shot);
  if (light) lines.push("【光线】" + light);
  if (shot.beat) lines.push("【叙事】" + shot.beat);
  // 转场是剪辑阶段的镜头间属性，模型无法在单镜生成里表现，
  // 所以只进分镜表/分镜册，不污染提交的 prompt。
  return lines.join("\n");
}

function persist() {
  const p = currentProject();
  if (p) p.updatedAt = Date.now();
  saveProjects();
}

function normalizeShot(s) {
  return {
    id: s.id || uid(),
    sceneId: s.sceneId || null,
    scene: s.scene || "",
    shotSize: s.shotSize || "中景",
    angle: s.angle || "平视",
    cameraMove: s.cameraMove || "固定",
    lens: s.lens || "标准",
    lighting: s.lighting || "自然光",
    tone: s.tone || "自然",
    transition: s.transition || "切",
    beat: s.beat || "",
    // 随机种子：填了就带上，便于复现某个镜头；留空则由服务端随机
    seed: Number.isSafeInteger(s.seed) ? s.seed : null,
    description: s.description || "",
    dialogue: s.dialogue || "",
    seconds: s.seconds || 5,
    mode: s.mode === "image" ? "image" : "text",
    refImage: s.refImage && s.refImage.url
      ? { url: s.refImage.url, localUrl: s.refImage.localUrl || null, name: s.refImage.name || "" }
      : null,
    // 角色绑定：数组 = 手动指定（[] 表示本镜不用参考图），null = 跟随自动识别。
    // 导入的剧本一律是 null，不必在 691 条镜头里预写任何东西。
    cast: Array.isArray(s.cast) ? s.cast.filter((x) => typeof x === "string") : null,
    note: s.note || "",
    task: s.task && s.task.videoId ? { ...s.task, pollerActive: false } : null,
    takes: Array.isArray(s.takes) ? s.takes : [],
    selectedTakeId: s.selectedTakeId || null,
    _src: s._src ? structuredClone(s._src) : null,
    castVariants: s.castVariants || {},
    // 画布坐标。缺失时由画布在首次进入时自动排布，不写死默认值，
    // 这样导入老剧本仍然可以按新的自动布局规则落位。
    canvas: s.canvas && Number.isFinite(s.canvas.x) && Number.isFinite(s.canvas.y)
      ? { x: s.canvas.x, y: s.canvas.y }
      : null,
  };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function makeSelect(options, selectedValue) {
  const s = el("select");
  options.forEach((o) => {
    const opt = el("option");
    if (typeof o === "string") { opt.value = o; opt.textContent = o; }
    else { opt.value = o.value; opt.textContent = o.label; }
    s.appendChild(opt);
  });
  s.value = String(selectedValue);
  return s;
}

function shotEl(shot, sel) {
  const card = document.querySelector('.shot-card[data-id="' + shot.id + '"]');
  return card ? card.querySelector(sel) : null;
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------
function renderProjectSelect() {
  sbProjectSelect.innerHTML = "";
  projects.forEach((p) => {
    const opt = el("option");
    opt.value = p.id;
    opt.textContent = p.name;
    sbProjectSelect.appendChild(opt);
  });
  sbProjectSelect.value = currentProjectId;
}

function renderStoryboard() {
  const proj = currentProject();
  if (!proj) return;
  sbSize.value = proj.size || "720P";
  // 按当前模型禁用不支持的分辨率（如 flash 系列仅 720P），并在值被禁用时回退
  if (typeof applySizeAvailability === "function") applySizeAvailability();
  sbAspect.value = proj.aspect_ratio || "9:16";
  sbList.innerHTML = "";
  // 镜头很多时关掉逐卡入场动画（见 styles.css 的 .sb-list.is-long）
  sbList.classList.toggle("is-long", proj.shots.length > 40);
  if (!proj.shots.length) {
    sbList.appendChild(sbEmpty);
    renderCastStat();
    return;
  }
  proj.shots.forEach((shot, i) => sbList.appendChild(makeShotCard(shot, i)));
  renderCastStat();
}

function makeShotCard(shot, index) {
  const proj = currentProject();
  const card = el("div", "shot-card");
  card.dataset.id = shot.id;

  // ---- 头部 ----
  const head = el("div", "shot-head");
  const no = el("div", "shot-no");
  no.textContent = String(index + 1).padStart(2, "0");

  const scene = el("input", "shot-input shot-scene");
  scene.type = "text";
  scene.placeholder = "场景（如：咖啡馆内 / 雨夜街头）";
  scene.value = shot.scene || "";
  scene.addEventListener("input", () => { shot.scene = scene.value; persist(); });

  const sizeSel = makeSelect(SHOT_SIZES, shot.shotSize || "中景");
  sizeSel.classList.add("shot-select");
  sizeSel.title = "景别";
  sizeSel.addEventListener("change", () => { shot.shotSize = sizeSel.value; persist(); });

  const camSel = makeSelect(CAMERA_MOVES, shot.cameraMove || "固定");
  camSel.classList.add("shot-select");
  camSel.title = "运镜";
  camSel.addEventListener("change", () => { shot.cameraMove = camSel.value; persist(); });

  const secSel = makeSelect(SECONDS_OPTIONS, String(shot.seconds || 5));
  secSel.classList.add("shot-select");
  secSel.title = "时长（秒）";
  secSel.addEventListener("change", () => { shot.seconds = secSel.value; persist(); });

  const modeSel = makeSelect(SHOT_MODES, shot.mode || "text");
  modeSel.classList.add("shot-select");
  modeSel.title = "生成模式";

  head.append(no, scene, sizeSel, camSel, secSel, modeSel);

  // ---- 镜头语言 ----
  // 景别 / 运镜原来直接拼在 prompt 尾部，机位、焦段、光线、色调、转场、节拍
  // 这六项在短剧里同样决定画面，所以做成结构化字段，统一由 composeShotPrompt 生成。
  const camRow = el("div", "shot-camera");
  // 带小标签的字段，避免一排没有说明的下拉框（只有 title 提示不够直观）
  const camField = (labelText, control) => {
    const wrap = el("label", "shot-camera__field");
    const span = el("span", "shot-camera__label");
    span.textContent = labelText;
    wrap.append(span, control);
    return wrap;
  };
  const sceneOpts = [{ value: "", label: "未分场" }, ...(proj.scenes || []).map((s) => ({ value: s.id, label: s.name }))];
  const sceneSel = makeSelect(sceneOpts, shot.sceneId || "");
  sceneSel.classList.add("shot-select", "shot-camera__select", "shot-camera__scene");
  sceneSel.title = "场次";
  sceneSel.addEventListener("change", () => {
    shot.sceneId = sceneSel.value || null;
    persist();
  });
  camRow.appendChild(camField("场次", sceneSel));

  const addCamSelect = (field, options, title) => {
    const sel = makeSelect(options, shot[field] || "");
    sel.classList.add("shot-select", "shot-camera__select");
    sel.title = title;
    sel.addEventListener("change", () => {
      shot[field] = sel.value;
      persist();
    });
    camRow.appendChild(camField(title.replace(/^镜头/, "").replace(/^与下一镜的/, ""), sel));
  };
  addCamSelect("angle", SHOT_ANGLES, "机位角度");
  addCamSelect("lens", SHOT_LENSES, "镜头焦段");
  addCamSelect("lighting", SHOT_LIGHTS, "光线");
  addCamSelect("tone", COLOR_TONES, "色调");
  addCamSelect("transition", SHOT_TRANSITIONS, "与下一镜的转场");
  addCamSelect("beat", [{ value: "", label: "节拍 —" }, ...STORY_BEATS.map((b) => ({ value: b, label: b }))], "叙事节拍");

  // ---- 描述与台词 ----
  const body = el("div", "shot-body");
  const descWrap = el("div", "shot-field");
  const descLabel = el("label", "shot-label");
  descLabel.textContent = "画面描述（prompt）";
  const desc = el("textarea", "shot-textarea");
  desc.rows = 3;
  desc.placeholder = "主体与场景 · 动作 · 镜头语言 · 视觉风格 · 声音";
  desc.value = shot.description || "";
  desc.addEventListener("input", () => { shot.description = desc.value; persist(); });
  // 自动识别跟着描述走，但按 change（失焦）刷新而不是每次击键，避免整行 chip 抖动
  desc.addEventListener("change", () => renderShotCast(shot, shotEl(shot, ".shot-cast")));
  descWrap.append(descLabel, desc);

  const diaWrap = el("div", "shot-field");
  const diaLabel = el("label", "shot-label");
  diaLabel.textContent = "台词 / 旁白（仅脚本用，不注入模型）";
  const dia = el("textarea", "shot-textarea");
  dia.rows = 3;
  dia.placeholder = "角色对白或旁白";
  dia.value = shot.dialogue || "";
  dia.addEventListener("input", () => { shot.dialogue = dia.value; persist(); });
  diaWrap.append(diaLabel, dia);

  body.append(descWrap, diaWrap);

  // ---- 参考图 + 备注 ----
  const meta = el("div", "shot-meta");
  const mediaEl = el("div", "shot-media");
  const note = el("input", "shot-input shot-note");
  note.type = "text";
  note.placeholder = "备注（可选）";
  note.value = shot.note || "";
  note.addEventListener("input", () => { shot.note = note.value; persist(); });
  meta.append(mediaEl, note);

  // ---- 结果区 ----
  const resultEl = el("div", "shot-result");

  // ---- 操作 ----
  const actions = el("div", "shot-actions");
  const genBtn = el("button", "btn btn--primary");
  genBtn.type = "button";
  genBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor"/></svg>生成`;
  genBtn.addEventListener("click", () => generateShot(shot, genBtn));

  const upBtn = el("button", "mini-btn");
  upBtn.type = "button";
  upBtn.textContent = "↑ 上移";
  upBtn.title = "上移";
  upBtn.disabled = index === 0;
  upBtn.addEventListener("click", () => moveShot(shot.id, -1));

  const downBtn = el("button", "mini-btn");
  downBtn.type = "button";
  downBtn.textContent = "↓ 下移";
  downBtn.title = "下移";
  downBtn.disabled = index === proj.shots.length - 1;
  downBtn.addEventListener("click", () => moveShot(shot.id, 1));

  const delBtn = el("button", "mini-btn mini-btn--danger");
  delBtn.type = "button";
  delBtn.textContent = "删除";
  delBtn.addEventListener("click", async () => {
    const ok = await openDialog({
      title: "删除镜头",
      message: "确定删除该镜头吗？",
      confirmText: "删除",
      cancelText: "取消",
      danger: true,
    });
    if (ok) removeShot(shot.id);
  });

  actions.append(genBtn, upBtn, downBtn, delBtn);

  // ---- 组装 ----
  const castEl = el("div", "shot-cast");
  card.append(head, camRow, castEl, body, meta, resultEl, actions);

  // 模式切换：切换参考图区域的显示
  modeSel.addEventListener("change", () => {
    shot.mode = modeSel.value;
    persist();
    renderShotMedia(shot, mediaEl);
    renderShotCast(shot, castEl); // 图生视频与角色参考互斥，提示要跟着变
  });

  renderShotCast(shot, castEl);
  renderShotMedia(shot, mediaEl);
  renderShotResult(shot, resultEl);
  return card;
}

// ---------------------------------------------------------------------------
// 角色绑定
// ---------------------------------------------------------------------------
const CIRCLED = ["", "①", "②", "③", "④", "⑤"];

function renderShotCast(shot, castEl) {
  if (!castEl || !window.CineCast) return;
  castEl.innerHTML = "";

  const chars = CineCast.all();
  const cap = CineCast.cap();
  const resolved = CineCast.resolveCast(shot, chars);
  const picks = CineCast.pickRefs(shot, chars, cap);
  const indexOf = new Map(picks.map((p) => [p.character.id, p.index]));

  const label = el("span", "shot-cast__label");
  label.textContent = "角色";
  castEl.appendChild(label);

  const chips = el("div", "chips shot-cast__chips");
  if (!resolved.length) {
    const none = el("span", "shot-cast__none");
    none.textContent = Array.isArray(shot.cast) ? "本镜不用参考图" : "未识别到角色";
    chips.appendChild(none);
  }

  resolved.forEach((item) => {
    const c = item.character;
    const n = c ? indexOf.get(c.id) : null;
    const chip = el("span", "chip shot-cast__chip" + (n ? "" : " chip--muted"));
    const text = el("span");
    text.textContent = item.label + (n ? " " + CIRCLED[n] : "");
    chip.appendChild(text);

    if (!c) {
      chip.classList.add("chip--ghost");
      chip.title = "角色库里没有「" + item.label + "」，点击建档";
      text.addEventListener("click", () => quickCreateCharacter(item.label, shot, castEl));
    } else if (!n) {
      chip.title = CineCast.primaryRef(c)
        ? `超出每镜 ${cap} 张的上限，本镜保留纯文字人设`
        : "还没配定妆照，本镜保留纯文字人设";
    } else {
      chip.title = `已绑定 <Picture ${n}>`;
    }

    const x = el("button", "chip__x");
    x.type = "button";
    x.textContent = "✕";
    x.title = "从本镜移除";
    x.addEventListener("click", () => {
      shot.cast = resolved.filter((r) => r !== item && r.character).map((r) => r.character.id);
      persist();
      renderShotCast(shot, shotEl(shot, ".shot-cast"));
    });
    chip.appendChild(x);
    chips.appendChild(chip);
  });
  castEl.appendChild(chips);

  // ---- 右侧工具 ----
  const tools = el("div", "shot-cast__tools");

  const state = el("span", "shot-cast__state" + (Array.isArray(shot.cast) ? " is-manual" : ""));
  state.textContent = Array.isArray(shot.cast) ? "手动" : "自动";
  state.title = Array.isArray(shot.cast)
    ? "已手动指定，不再跟随画面描述变化"
    : "跟随「画面描述」的人设块自动识别";
  tools.appendChild(state);

  if (Array.isArray(shot.cast)) {
    const reset = el("button", "mini-btn");
    reset.type = "button";
    reset.textContent = "恢复自动";
    reset.addEventListener("click", () => {
      shot.cast = null;
      persist();
      renderShotCast(shot, shotEl(shot, ".shot-cast"));
    });
    tools.appendChild(reset);
  }

  const addBtn = el("button", "mini-btn");
  addBtn.type = "button";
  addBtn.textContent = "＋ 角色";
  addBtn.addEventListener("click", () => addCastToShot(shot, resolved));
  tools.appendChild(addBtn);

  const preview = el("button", "mini-btn");
  preview.type = "button";
  preview.textContent = "预览最终 prompt";
  preview.addEventListener("click", () => previewShotPrompt(shot));
  tools.appendChild(preview);

  if (shot.mode === "image" && picks.length) {
    const warn = el("span", "shot-cast__warn");
    warn.textContent = "图生视频下不生效";
    warn.title = "first_frame 属于 keyframe 模式，与 reference 的 images[] 互斥，不能同时发送";
    tools.appendChild(warn);
  }
  castEl.appendChild(tools);
  for (const item of resolved) {
    const c = item.character;
    if (!c?.variants?.length) continue;
    const choice = el("select", "shot-select"); choice.title = c.name + "的造型";
    const defaultOption = el("option"); defaultOption.value = ""; defaultOption.textContent = c.name + " · 默认造型"; choice.append(defaultOption);
    for (const v of c.variants) { const option = el("option"); option.value = v.id; option.textContent = v.name; choice.append(option); }
    choice.value = shot.castVariants?.[c.id] || "";
    choice.addEventListener("change", () => { shot.castVariants ||= {}; shot.castVariants[c.id] = choice.value; persist(); renderShotCast(shot, castEl); });
    castEl.append(choice);
  }
}

async function quickCreateCharacter(name, shot, castEl) {
  const ok = await openDialog({
    title: "建档角色",
    message: `把「<b>${esc(name)}</b>」加入角色库？建档后去「角色库」配一张定妆照，本镜就会自动带上参考图。`,
    confirmText: "建档",
  });
  if (!ok) return;
  const c = await CineCast.create(name);
  if (c) {
    toast(`已建档「${c.name}」，去角色库配定妆照即可生效`, "ok", 4200);
    renderShotCast(shot, castEl || shotEl(shot, ".shot-cast"));
  }
}

async function addCastToShot(shot, resolved) {
  const chars = CineCast.all();
  if (!chars.length) { toast("角色库还是空的，先去「角色库」建档", "info", 3200); return; }
  const have = new Set(resolved.filter((r) => r.character).map((r) => r.character.id));
  const avail = chars.filter((c) => !have.has(c.id));
  if (!avail.length) { toast("角色库里的角色都已在本镜中", "info"); return; }

  const ready = avail.filter((c) => CineCast.primaryRef(c)).map((c) => c.name);
  const name = await openDialog({
    title: "给本镜添加角色",
    message: ready.length
      ? "已配定妆照的可选角色：<b>" + esc(ready.join("、")) + "</b>"
      : "角色库里还没有配好定妆照的角色，加进来也只会保留纯文字人设。",
    inputLabel: "角色名",
    inputPlaceholder: "输入角色库里的名字",
    confirmText: "添加",
    hasInput: true,
  });
  if (!name) return;

  const c = CineCast.findByLabel(chars, name);
  if (!c) { toast(`角色库里没有「${name}」`, "err"); return; }
  if (have.has(c.id)) { toast("该角色已在本镜中", "info"); return; }
  shot.cast = [...resolved.filter((r) => r.character).map((r) => r.character.id), c.id];
  persist();
  renderShotCast(shot, shotEl(shot, ".shot-cast"));
}

// 展示真正会发出去的那份 prompt —— 标签注入是隐式的，不给看就没法校对
async function previewShotPrompt(shot) {
  const { body, error } = buildShotRequest(shot);
  if (error) { toast(error, "err"); return; }
  const meta = [`mode: ${body.mode}`];
  if (body.images?.length) meta.push(`images: ${body.images.length} 张`);
  if (body.first_frame) meta.push("first_frame: 1 张");
  meta.push(`${body.seconds} 秒 · ${body.size} · ${body.aspect_ratio}`);

  const v = await openDialog({
    title: "最终 prompt",
    message: esc(meta.join(" · ")),
    inputLabel: "实际发送给模型的完整提示词",
    inputValue: body.prompt,
    confirmText: "复制",
    cancelText: "关闭",
    hasInput: true,
    multiline: true,
    wide: true,
  });
  if (v != null) {
    try { await navigator.clipboard.writeText(v); toast("提示词已复制", "ok"); }
    catch { toast("复制失败，请手动选择复制", "err"); }
  }
}

// 本剧本的参考图覆盖率 + 最该优先配定妆照的角色
function renderCastStat() {
  const statEl = document.getElementById("sbCastStat");
  if (!statEl || !window.CineCast) return;
  const proj = currentProject();
  if (!proj || !proj.shots.length) { statEl.textContent = ""; return; }

  const chars = CineCast.all();
  const cap = CineCast.cap();
  let covered = 0;
  const missing = new Map();
  proj.shots.forEach((s) => {
    if (CineCast.pickRefs(s, chars, cap).length) covered++;
    CineCast.resolveCast(s, chars).forEach((r) => {
      if (r.character && CineCast.primaryRef(r.character)) return;
      const key = r.character ? r.character.name : r.label;
      missing.set(key, (missing.get(key) || 0) + 1);
    });
  });

  const top = [...missing.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([n, c]) => `${n}(${c})`);
  statEl.textContent =
    `${covered}/${proj.shots.length} 镜可用参考图` + (top.length ? ` · 待配定妆照：${top.join("、")}` : "");
}

// ---------------------------------------------------------------------------
// 参考图
// ---------------------------------------------------------------------------
const refInput = document.createElement("input");
refInput.type = "file";
refInput.accept = "image/*";
refInput.style.display = "none";
document.body.appendChild(refInput);
let refTarget = null;

refInput.addEventListener("change", async () => {
  const f = refInput.files[0];
  const target = refTarget;
  refTarget = null;
  if (!f || !target) return;

  target.refImage = { url: URL.createObjectURL(f), name: f.name, uploading: true };
  renderShotMedia(target, shotEl(target, ".shot-media"));

  const form = new FormData();
  form.append("file", f);
  try {
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "上传失败");
    target.refImage = { url: data.url, localUrl: data.localUrl || null, name: data.name, uploading: false };
  } catch (err) {
    target.refImage = null;
    toast("参考图上传失败：" + err.message, "err", 5000);
  }
  persist();
  renderShotMedia(target, shotEl(target, ".shot-media"));
});

function pickRefImage(shot) {
  refTarget = shot;
  refInput.value = "";
  refInput.click();
}

function renderShotMedia(shot, mediaEl) {
  if (!mediaEl) return;
  mediaEl.innerHTML = "";
  if (shot.mode !== "image") {
    const hint = el("div", "shot-media-hint");
    hint.textContent = "文生视频 · 无需参考图";
    mediaEl.appendChild(hint);
    return;
  }
  if (shot.refImage?.url) {
    const thumb = el("div", "shot-media-thumb" + (shot.refImage.uploading ? " is-uploading" : ""));
    const img = el("img");
    img.src = shot.refImage.localUrl || shot.refImage.url;
    img.alt = shot.refImage.name || "";
    thumb.appendChild(img);
    const x = el("button", "thumb__x");
    x.type = "button";
    x.textContent = "✕";
    x.title = "移除参考图";
    x.addEventListener("click", () => {
      shot.refImage = null;
      persist();
      renderShotMedia(shot, shotEl(shot, ".shot-media"));
    });
    thumb.appendChild(x);
    mediaEl.appendChild(thumb);
  } else {
    const drop = el("button", "shot-media-drop");
    drop.type = "button";
    drop.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>上传首帧参考图`;
    drop.addEventListener("click", () => pickRefImage(shot));
    mediaEl.appendChild(drop);
  }
}

// ---------------------------------------------------------------------------
// 结果回填
// ---------------------------------------------------------------------------
function renderShotResult(shot, resultEl) {
  if (!resultEl) return;
  resultEl.innerHTML = "";
  const t = shot.task;
  if (!t) return;

  const statusRow = el("div", "shot-result__status");
  const tag = el("span", "tag tag--" + (STATUS_TAG[t.status] || "queued"));
  tag.textContent = STATUS_LABEL[t.status] || t.status || "…";
  statusRow.appendChild(tag);
  if (t.status === "queued" || t.status === "in_progress") {
    const pct = el("span", "task__pct");
    pct.textContent = (t.progress || 0) + "%";
    statusRow.appendChild(pct);
  }
  resultEl.appendChild(statusRow);

  if (t.status === "queued" || t.status === "in_progress") {
    const p = el("div", "progress");
    const bar = el("div", "progress__bar");
    bar.style.width = (t.progress || 0) + "%";
    p.appendChild(bar);
    resultEl.appendChild(p);
  }

  if (t.status === "completed" && t.url) {
    const src = t.localUrl || t.url; // 优先本地文件
    const wrap = el("div", "task__video-wrap");
    const video = el("video");
    video.src = src;
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    if (shot.refImage?.url && !shot.refImage.uploading)
      video.poster = shot.refImage.localUrl || shot.refImage.url;
    video.style.aspectRatio = ((currentProject()?.aspect_ratio || "9:16")).replace(":", " / ");
    wrap.appendChild(video);
    resultEl.appendChild(wrap);

    const acts = el("div", "task__actions");
    const dl = el("a", "mini-btn");
    if (t.localUrl) {
      dl.href = t.localUrl;
      dl.setAttribute("download", (t.localFile || "video.mp4").split("/").pop());
    } else {
      dl.href = "/api/download?url=" + encodeURIComponent(t.url);
    }
    dl.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M12 4v11m0 0 4-4m-4 4-4-4M4 19h16" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>下载`;
    acts.appendChild(dl);

    const open = el("a", "mini-btn");
    open.href = src;
    open.target = "_blank";
    open.rel = "noreferrer";
    open.textContent = "新窗口打开";
    acts.appendChild(open);

    const copy = el("button", "mini-btn");
    copy.type = "button";
    copy.textContent = "复制链接";
    const copyTarget = src.startsWith("/") ? location.origin + src : src;
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(copyTarget); toast("链接已复制", "ok"); }
      catch { toast("复制失败", "err"); }
    });
    acts.appendChild(copy);
    resultEl.appendChild(acts);
  }

  if (t.status === "failed" || t.status === "error") {
    const err = el("div", "task__error");
    err.textContent = t.error || "生成失败";
    resultEl.appendChild(err);
    const retry = el("button", "mini-btn");
    retry.type = "button";
    retry.textContent = "恢复原任务";
    retry.addEventListener("click", async () => {
      try {
        const response = await fetch("/api/jobs/" + encodeURIComponent(t.videoId) + "/reconcile", {method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "恢复失败");
        t.status = "in_progress"; t.error = null; t.pollerActive = false; persist(); pollShot(shot);
      } catch(e) { toast(e.message + "；可在制作台核对供应商任务", "err", 6000); }
    });
    resultEl.appendChild(retry);
  }
}

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------
function buildShotRequest(shot) {
  const proj = projectForShot(shot) || currentProject();
  const description = (shot.description || "").trim();
  if (!description) return { error: "请先填写「画面描述」" };
  const mode = shot.mode || "text";
  const body = {
    provider: window.CineModels?.provider?.() || "agnes",
    prompt: composeShotPrompt(shot, proj),
    seconds: String(shot.seconds || 5),
    size: proj.size || "720P",
    aspect_ratio: proj.aspect_ratio || "9:16",
    mode: mode === "image" ? "keyframe" : "text",
    model: currentModel, // 复用 app.js 顶栏选择的模型
  };
  if (Number.isSafeInteger(shot.seed)) body.seed = shot.seed;

  if (mode === "image") {
    if (!shot.refImage?.url || shot.refImage.uploading) return { error: "图生视频需要先上传参考图" };
    body.first_frame = shot.refImage.localUrl || shot.refImage.url;
    // first_frame 属于 keyframe，images[] 属于 reference，两者互斥。
    // 所以图生视频模式下角色定妆照不参与，界面上也会明确提示。
    return { body, picks: [] };
  }

  for (const [characterId, variantId] of Object.entries(shot.castVariants || {})) {
    const character = window.CineCast?.all().find(c => c.id === characterId);
    const variant = character?.variants?.find(v => v.id === variantId);
    if (variant?.desc) body.prompt += "\n本镜造型约束：" + character.name + "，" + variant.desc + "。";
  }

  // 文生视频：本镜若有可用的角色定妆照，就升级成 reference 模式，
  // 把图连同 <Picture N> 标签一起发出去，把角色长相锁住。
  const picks = window.CineCast ? CineCast.pickRefs(shot, CineCast.all(), CineCast.cap()) : [];
  if (picks.length) {
    body.mode = "reference";
    body.images = picks.map((p) => p.ref.localUrl || p.ref.url);
    body.prompt = CineCast.injectCast(body.prompt, picks);
  }
  return { body, picks };
}

async function generateShot(shot, genBtn, opts) {
  if (["submission_unknown", "needs_review"].includes(shot.task?.jobStatus)) { toast("上次提交结果待对账，请先在制作台核对，避免重复付费", "err", 6000); return; }
  if (shot.task && ["queued", "in_progress"].includes(shot.task.status)) {
    toast("该镜头已在生成中", "info", 2000);
    return;
  }
  const { body, error } = buildShotRequest(shot);
  if (error) { toast("镜头「" + (shot.scene || shot.description || "?") + "」" + error, "err"); return; }

  if (genBtn) { genBtn.disabled = true; genBtn.classList.add("is-busy"); }

  try {
    await CineStore.flush();
    const data = await CineJobs.submit("/api/videos", { ...body, context: { projectId: projectForShot(shot)?.id, shotId: shot.id } });
    const videoId = data.video_id || data.id || data.task_id;
    if (!videoId) { toast("响应缺少 video_id", "err"); return; }

    if (shot.task && shot.task.videoId !== videoId) { shot.takes ||= []; if (!shot.takes.some(t => t.videoId === shot.task.videoId)) shot.takes.push({ ...shot.task }); }
    shot.task = {
      videoId,
      jobId: data.jobId,
      projectId: projectForShot(shot)?.id,
      request: body,
      taskId: data.id || data.task_id || videoId,
      status: data.status || "queued",
      progress: data.progress || 0,
      url: null,
      error: null,
      model: body.model,
      pollerActive: false,
      createdAt: Date.now(),
    };
    persist();
    renderShotResult(shot, shotEl(shot, ".shot-result"));
    if (!opts?.silent) toast("镜头已提交生成", "ok", 2000);
    pollShot(shot);
  } catch (err) {
    toast("创建失败：" + err.message, "err");
  } finally {
    if (genBtn) { genBtn.disabled = false; genBtn.classList.remove("is-busy"); }
  }
}

async function pollShot(shot) {
  const t = shot.task;
  if (!t || t.pollerActive) return;
  t.pollerActive = true;
  let backoff = 2000;

  while (true) {
    try {
      // 沿用镜头创建时的模型查询进度（切换模型不影响旧任务）
      const statusUrl = "/api/status?video_id=" + encodeURIComponent(t.videoId) +
        (t.model ? "&model_name=" + encodeURIComponent(t.model) : "");
      const res = await fetch(statusUrl);
      if (res.status === 429) {
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15000);
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        backoff = 2000;
        const prevStatus = t.status;
        const prevProgress = t.progress;
        t.status = data.status || t.status;
        t.progress = typeof data.progress === "number" ? data.progress : t.progress;
        t.url = extractUrl(data) || t.url || null;
        if (data.localUrl) { t.localUrl = data.localUrl; t.localFile = data.localFile; t.assetId = data.assetId; }
        t.jobStatus = data.jobStatus;
        t.error = data.error?.message || data.error || null;
      } else {
        t.error = data.error || "查询暂不可用，后台将继续恢复";
        await sleep(5000); continue;
      }
      // 进度每 1.5s 变一次就整表落盘太浪费（批量生成时是每秒几十次 localStorage 写入），
      // 只在状态变化或用肉眼可见的进度档位变化时保存。
      if (t.status !== prevStatus || Math.abs((t.progress || 0) - (prevProgress || 0)) >= 5) persist();
      renderShotResult(shot, shotEl(shot, ".shot-result"));
      if (t.status === "completed") { toast("镜头生成完成 🎬", "ok", 2000); break; }
      if (t.status === "failed" || t.status === "error") break;
    } catch (err) {
      t.error = "连接中断，后台仍会继续处理：" + err.message;
      await sleep(5000); continue;
    }
    await sleep(POLL_SB_MS);
  }
  t.pollerActive = false;
  // 完成后：记入视频库（与项目数据解耦）+ 自动下载到本地
  if (shot.task === t && t.status === "completed" && t.url) {
    addToLibrary(shotToLibraryRecord(shot, projectForShot(shot)));
    if (!t.localUrl) archiveShot(shot);
  }
}

function shotToLibraryRecord(shot, proj) {
  const t = shot.task;
  return {
    id: shot.id,
    videoId: t.videoId,
    group: (proj && proj.name) || "未命名剧本",
    shotNo: proj ? proj.shots.indexOf(shot) + 1 : null,
    scene: shot.scene || "",
    prompt: shot.description || "",
    url: t.url,
    localUrl: t.localUrl || null,
    localFile: t.localFile || null,
    seconds: shot.seconds,
    size: t.request?.size || (proj ? proj.size : "720P"),
    ratio: t.request?.aspect_ratio || (proj ? proj.aspect_ratio : "9:16"),
    modeLabel: shot.mode === "image" ? "图生视频" : "文生视频",
    createdAt: t.createdAt || (proj && proj.updatedAt) || Date.now(),
    thumb: (shot.refImage && (shot.refImage.localUrl || shot.refImage.url)) || null,
  };
}

async function archiveShot(shot) {
  const proj = projectForShot(shot);
  if (!proj) return;
  const t = shot.task;
  if (!t || !t.url) return;
  try {
    const res = await fetch("/api/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        records: [
          {
            url: t.url,
            videoId: t.videoId,
            group: proj.name || "未命名剧本",
            shotNo: proj.shots.indexOf(shot) + 1,
            scene: shot.scene || "",
            prompt: shot.description || "",
            seconds: shot.seconds,
            size: proj.size,
            ratio: proj.aspect_ratio,
            createdAt: t.createdAt || proj.updatedAt || Date.now(),
            thumb: (shot.refImage && (shot.refImage.localUrl || shot.refImage.url)) || null,
          },
        ],
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.saved && data.saved[0]) {
      t.localUrl = data.saved[0].localUrl;
      t.localFile = data.saved[0].file;
      persist();
      renderShotResult(shot, shotEl(shot, ".shot-result"));
      addToLibrary(shotToLibraryRecord(shot, proj)); // 同步本地化结果到视频库
    }
  } catch (e) {
    console.warn("[archive]", e.message);
  }
}

async function batchGenerate() {
  const proj = currentProject();
  if (!proj) return;
  const pending = proj.shots.filter((s) => !["submission_unknown", "needs_review"].includes(s.task?.jobStatus) && !(s.task && s.task.status === "completed" && s.task.url));
  if (!pending.length) { toast("所有镜头均已生成", "info"); return; }

  for (let i = 0; i < pending.length; i++) {
    const s = pending[i];
    if (s.task && ["queued", "in_progress"].includes(s.task.status)) continue; // 已在生成中，跳过
    const { error } = buildShotRequest(s);
    if (error) { toast("第 " + (proj.shots.indexOf(s) + 1) + " 镜：" + error, "err"); return; }
  }

  const toGen = pending.filter((s) => !(s.task && ["queued", "in_progress"].includes(s.task.status)));
  if (!toGen.length) { toast("剩余镜头都已在生成中", "info"); return; }

  setBatchBusy(true);
  try {
    await CineStore.flush();
    const batchKey = proj._batchSubmitKey ||= crypto.randomUUID();
    const items = toGen.map(s => ({request: buildShotRequest(s).body, context: {projectId:proj.id, shotId:s.id}}));
    const response = await fetch("/api/batches", {method:"POST",headers:{"Content-Type":"application/json","Idempotency-Key":batchKey},body:JSON.stringify({items})});
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "批次提交失败");
    delete proj._batchSubmitKey;
    for (let i = 0; i < toGen.length; i++) {
      const shot = toGen[i];
      if (shot.task) { shot.takes ||= []; shot.takes.push({...shot.task}); }
      shot.task = {...data.jobs[i],videoId:data.jobs[i].video_id,request:items[i].request,pollerActive:false};
      pollShot(shot);
    }
    saveProjects(); renderStoryboard();
    toast("已交给后台处理 " + toGen.length + " 个镜头，可以关闭页面", "ok");
  } catch (e) { toast(e.message, "err", 6000); }
  finally { setBatchBusy(false); }
}

function setBatchBusy(b) {
  sbBatchBtn.disabled = b;
  sbBatchBtn.classList.toggle("is-busy", b);
  if (b) sbBatchBtn.textContent = "批量生成中…";
  else sbBatchBtn.innerHTML = `<span class="btn__idle"><svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor"/></svg>一键批量生成</span>`;
}

// ---------------------------------------------------------------------------
// 镜头增删排序
// ---------------------------------------------------------------------------
function addShot() {
  const proj = currentProject();
  if (!proj) return;
  // 统一走 normalizeShot：新增的镜头语言字段（机位/焦段/光线/色调/转场/节拍）
  // 都要有默认值，否则下拉框的 value 对不上 option，会显示成空白。
  proj.shots.push(normalizeShot({}));
  persist();
  renderStoryboard();
}

function moveShot(id, dir) {
  const proj = currentProject();
  const i = proj.shots.findIndex((s) => s.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= proj.shots.length) return;
  const [s] = proj.shots.splice(i, 1);
  proj.shots.splice(j, 0, s);
  persist();
  renderStoryboard();
}

function removeShot(id) {
  const proj = currentProject();
  proj.shots = proj.shots.filter((s) => s.id !== id);
  persist();
  renderStoryboard();
}

// ---------------------------------------------------------------------------
// 项目 CRUD
// ---------------------------------------------------------------------------
async function addProject() {
  const name = await openDialog({
    title: "新建剧本",
    inputLabel: "剧本名称",
    inputValue: "我的短剧",
    inputPlaceholder: "输入剧本名称",
    confirmText: "创建",
    hasInput: true,
  });
  if (name == null) return;
  const p = newProject(name || "未命名剧本");
  projects.push(p);
  currentProjectId = p.id;
  saveProjects();
  renderProjectSelect();
  renderStoryboard();
}

async function renameProject() {
  const p = currentProject();
  if (!p) return;
  const name = await openDialog({
    title: "重命名剧本",
    inputLabel: "剧本名称",
    inputValue: p.name,
    inputPlaceholder: "输入剧本名称",
    confirmText: "保存",
    hasInput: true,
  });
  if (name == null) return;
  p.name = name || p.name;
  persist();
  renderProjectSelect();
}

async function deleteProject() {
  const p = currentProject();
  if (!p) return;
  const ok = await openDialog({
    title: "删除剧本",
    message: `确定删除剧本「<b>${esc(p.name)}</b>」吗？其中的所有镜头也会一并删除，此操作不可撤销。`,
    confirmText: "删除",
    cancelText: "取消",
    danger: true,
  });
  if (!ok) return;
  projects = projects.filter((x) => x.id !== p.id);
  if (!projects.length) projects = [newProject("我的短剧")];
  currentProjectId = projects[0].id;
  saveProjects();
  renderProjectSelect();
  renderStoryboard();
}

function exportProject() {
  const p = currentProject();
  if (!p) return;
  const blob = new Blob([JSON.stringify(p, null, 2)], { type: "application/json" });
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = (p.name || "project").replace(/[\\/:*?"<>|]/g, "_") + ".json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
  toast("已导出剧本 JSON", "ok");
}

// ---------------------------------------------------------------------------
// 导出：分镜表 CSV / 分镜册（可打印成 PDF）
// ---------------------------------------------------------------------------
const absMedia = (u) => {
  if (!u) return "";
  if (/^(https?:|data:)/i.test(u)) return u;
  if (u.startsWith("blob:")) return "";
  return location.origin + (u.startsWith("/") ? u : "/" + u);
};

function shotCastLabel(shot) {
  if (!window.CineCast) return "";
  return CineCast.resolveCast(shot, CineCast.all())
    .map((r) => (r.character ? r.character.name : r.label))
    .join("、");
}

function shotStatusLabel(shot) {
  return shot.task ? STATUS_LABEL[shot.task.status] || shot.task.status : "未生成";
}

function storyboardRows(proj) {
  return (proj.shots || []).map((shot, i) => {
    const scene = sceneById(proj, shot.sceneId);
    return {
      no: String(i + 1).padStart(2, "0"),
      sceneGroup: scene ? scene.name : "",
      location: shot.scene || "",
      shotSize: shot.shotSize || "",
      angle: shot.angle || "",
      move: shot.cameraMove || "",
      lens: shot.lens || "",
      lighting: shot.lighting || "",
      tone: shot.tone || "",
      transition: shot.transition || "",
      beat: shot.beat || "",
      seconds: shot.seconds || 5,
      cast: shotCastLabel(shot),
      description: shot.description || "",
      dialogue: shot.dialogue || "",
      note: shot.note || "",
      status: shotStatusLabel(shot),
    };
  });
}

function downloadBlob(blob, name) {
  const a = el("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const CSV_COLUMNS = [
  ["no", "镜号"],
  ["sceneGroup", "场次"],
  ["location", "场景"],
  ["shotSize", "景别"],
  ["angle", "机位"],
  ["move", "运镜"],
  ["lens", "焦段"],
  ["lighting", "光线"],
  ["tone", "色调"],
  ["transition", "转场"],
  ["beat", "叙事节拍"],
  ["seconds", "时长(秒)"],
  ["cast", "角色"],
  ["description", "画面描述"],
  ["dialogue", "台词"],
  ["note", "备注"],
  ["status", "状态"],
];

function exportStoryboardCsv() {
  const proj = currentProject();
  if (!proj) return;
  if (!proj.shots.length) { toast("这个剧本还没有镜头", "info"); return; }
  const quote = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
  const lines = [CSV_COLUMNS.map((c) => quote(c[1])).join(",")];
  storyboardRows(proj).forEach((row) => {
    lines.push(CSV_COLUMNS.map(([k]) => quote(row[k])).join(","));
  });
  // BOM 让 Excel 按 UTF-8 打开，不然中文全是乱码
  downloadBlob(
    new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }),
    (proj.name || "storyboard").replace(/[\\/:*?"<>|]/g, "_") + "-分镜表.csv"
  );
  toast("已导出分镜表 CSV", "ok");
}

function openStoryboardSheet() {
  const proj = currentProject();
  if (!proj) return;
  if (!proj.shots.length) { toast("这个剧本还没有镜头", "info"); return; }

  const rows = storyboardRows(proj);
  const total = rows.reduce((n, r) => n + Number(r.seconds || 0), 0);
  const done = rows.filter((r) => r.status === "已完成").length;
  const cast = new Set();
  rows.forEach((r) => r.cast.split("、").filter(Boolean).forEach((n) => cast.add(n)));

  const cards = rows
    .map((r, i) => {
      const shot = proj.shots[i];
      const video = shotVideoUrl(shot);
      const still = absMedia(shot.refImage && (shot.refImage.localUrl || shot.refImage.url));
      const media = video
        ? `<video src="${esc(absMedia(video))}" preload="metadata" muted playsinline></video>`
        : still
        ? `<img src="${esc(still)}" alt="">`
        : `<div class="blank">${esc(r.shotSize || "未生成")}</div>`;
      return `<figure class="card">
        <div class="card__media">${media}<span class="card__no">${r.no}</span></div>
        <figcaption>
          <div class="card__row"><b>${esc(r.location || r.sceneGroup || "未命名场景")}</b><span>${r.seconds}s</span></div>
          <div class="card__tags">${[r.shotSize, r.angle, r.move, r.lens].filter(Boolean).map((t) => `<i>${esc(t)}</i>`).join("")}</div>
          <p class="card__desc">${esc(r.description)}</p>
          ${r.dialogue ? `<p class="card__dia">「${esc(r.dialogue)}」</p>` : ""}
          <div class="card__meta">${[r.cast && "角色：" + r.cast, r.lighting, r.tone, r.transition].filter(Boolean).map(esc).join(" ｜ ")}</div>
        </figcaption>
      </figure>`;
    })
    .join("");

  const html = `<!doctype html><html lang="zh-Hans"><head><meta charset="utf-8">
  <title>${esc(proj.name)} · 分镜册</title>
  <style>
    :root{--ink:#12101a;--muted:#6b6880;--line:#e3e0ee}
    *{box-sizing:border-box}
    body{margin:0;padding:32px 36px 48px;background:#fff;color:var(--ink);
      font:14px/1.6 "Inter","PingFang SC","Microsoft YaHei",system-ui,sans-serif}
    header{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;
      border-bottom:2px solid var(--ink);padding-bottom:14px;margin-bottom:8px}
    h1{font-size:26px;margin:0;letter-spacing:.01em}
    .meta{color:var(--muted);font-size:12.5px;text-align:right;line-height:1.7}
    .stats{display:flex;gap:18px;flex-wrap:wrap;margin:14px 0 22px;color:var(--muted);font-size:12.5px}
    .stats b{color:var(--ink);font-weight:600}
    .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:18px}
    .card{margin:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;break-inside:avoid;background:#fff}
    .card__media{position:relative;width:100%;aspect-ratio:var(--ar,16/9);background:#f3f1f8;display:grid;place-items:center;overflow:hidden}
    .card__media img,.card__media video{object-fit:contain;background:#f3f1f8}
    .card__media img,.card__media video{width:100%;height:100%;object-fit:cover;display:block}
    .card__media .blank{color:#a7a3b8;font-size:12px}
    .card__no{position:absolute;left:8px;top:8px;background:var(--ink);color:#fff;font:600 11px/1 ui-monospace,monospace;
      padding:5px 7px;border-radius:6px;letter-spacing:.05em}
    figcaption{padding:10px 12px 12px}
    .card__row{display:flex;justify-content:space-between;gap:8px;font-size:13px}
    .card__row span{color:var(--muted);font-variant-numeric:tabular-nums}
    .card__tags{display:flex;gap:4px;flex-wrap:wrap;margin:6px 0 7px}
    .card__tags i{font-style:normal;font-size:10.5px;color:#4b3f77;background:#efecfa;border:1px solid #e2ddf5;
      border-radius:5px;padding:1px 5px}
    .card__desc{margin:0;font-size:12.5px;line-height:1.65;white-space:pre-wrap}
    .card__dia{margin:6px 0 0;font-size:12.5px;color:#7c3aed}
    .card__meta{margin-top:7px;color:var(--muted);font-size:11px}
    .toolbar{position:fixed;right:20px;bottom:20px;display:flex;gap:8px}
    .toolbar button{font:inherit;padding:9px 16px;border-radius:9px;border:1px solid var(--ink);background:var(--ink);
      color:#fff;cursor:pointer}
    @page{size:A4;margin:12mm}
    @media print{.toolbar{display:none}body{padding:0}}
  </style></head><body>
  <header><h1>${esc(proj.name)}</h1>
    <div class="meta">${esc(proj.aspect_ratio || "")} · ${esc(proj.size || "")}<br>${new Date().toLocaleDateString("zh-CN")}</div>
  </header>
  <div class="stats"><span><b>${rows.length}</b> 个镜头</span><span>总时长 <b>${total}s</b></span>
    <span>已生成 <b>${done}</b></span><span>角色 <b>${cast.size}</b></span></div>
  <div class="grid" style="--ar:${esc((proj.aspect_ratio || "16:9").replace(":", "/"))}">${cards}</div>
  <div class="toolbar"><button onclick="window.print()">打印 / 存为 PDF</button></div>
  </body></html>`;

  const win = window.open("", "_blank");
  if (!win) {
    downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), (proj.name || "storyboard") + "-分镜册.html");
    toast("已下载分镜册 HTML（浏览器拦截了新窗口）", "info", 4200);
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  toast("分镜册已打开，可直接打印成 PDF", "ok");
}

function shotVideoUrl(shot) {
  const t = shot.task;
  if (!t || t.status !== "completed") return "";
  return t.localUrl || t.url || "";
}

function importProject() {
  sbImportFile.click();
}

sbImportFile.addEventListener("change", async () => {
  const f = sbImportFile.files[0];
  sbImportFile.value = "";
  if (!f) return;
  try {
    const text = await f.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.shots)) throw new Error("文件缺少 shots 数组");
    const p = newProject(data.name || f.name.replace(/\.json$/i, ""));
    p.shots = (data.shots || []).map(normalizeShot);
    p.size = data.size === "960P" ? "1080P" : data.size || "720P";
    p.aspect_ratio = data.aspect_ratio || "9:16";
    p.scenes = Array.isArray(data.scenes)
      ? data.scenes
          .filter((s) => s && s.id)
          .map((s) => ({ id: s.id, name: s.name || "未命名场", color: s.color || "#8b5cf6", note: s.note || "" }))
      : [];
    p.promptLib = Array.isArray(data.promptLib)
      ? data.promptLib.filter((x) => x && x.text).map((x) => ({ id: x.id || uid(), name: x.name || "片段", text: String(x.text), tags: Array.isArray(x.tags) ? x.tags : [] }))
      : [];
    p.cameraInject = data.cameraInject !== false;
    ensureProjectShape(p);
    // 引用了不存在的场次时清空，避免画布出现幽灵分组
    const sceneIds = new Set(p.scenes.map((s) => s.id));
    p.shots.forEach((s) => { if (s.sceneId && !sceneIds.has(s.sceneId)) s.sceneId = null; });
    projects.push(p);
    currentProjectId = p.id;
    saveProjects();
    renderProjectSelect();
    renderStoryboard();
    toast("已导入剧本「" + p.name + "」（" + p.shots.length + " 个镜头）", "ok");
  } catch (err) {
    toast("导入失败：" + err.message, "err");
  }
});

// ---------------------------------------------------------------------------
// 视图切换
// ---------------------------------------------------------------------------
const VIEW_TARGETS = {
  single: "singleView",
  images: "imagesView",
  characters: "charactersView",
  board: "boardView",
  storyboard: "storyboardView",
  videos: "videosView",
  production: "productionView",
};

document.querySelectorAll(".view-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".view-tab").forEach((t) => {
      const active = t === tab;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", String(active));
    });
    const view = tab.dataset.view;
    for (const [name, id] of Object.entries(VIEW_TARGETS)) {
      const node = document.getElementById(id);
      if (node) node.hidden = name !== view;
    }
    // 离开画布时退出最大化，避免其它视图被隐藏掉顶栏
    if (view !== "board") document.body.classList.remove("is-board-max");
    if (view === "storyboard") renderStoryboard();
    if (view === "images" && typeof renderImages === "function") renderImages();
    if (view === "characters" && typeof renderCharacters === "function") renderCharacters();
    if (view === "videos" && typeof renderVideos === "function") renderVideos();
    if (view === "board" && window.CineBoard) CineBoard.refresh();
    if (view === "production" && window.CineProduction) CineProduction.refresh();
  });
});

// ---------------------------------------------------------------------------
// 事件绑定与初始化
// ---------------------------------------------------------------------------
sbProjectSelect.addEventListener("change", () => {
  currentProjectId = sbProjectSelect.value;
  saveProjects();
  renderStoryboard();
});

sbSize.addEventListener("change", () => { const p = currentProject(); p.size = sbSize.value; persist(); });
sbAspect.addEventListener("change", () => { const p = currentProject(); p.aspect_ratio = sbAspect.value; persist(); });

document.getElementById("sbNewProject").addEventListener("click", addProject);
document.getElementById("sbRenameProject").addEventListener("click", renameProject);
document.getElementById("sbDeleteProject").addEventListener("click", deleteProject);
document.getElementById("sbExport").addEventListener("click", exportProject);
document.getElementById("sbImport").addEventListener("click", importProject);
document.getElementById("sbAddShot").addEventListener("click", addShot);
sbBatchBtn.addEventListener("click", batchGenerate);
document.getElementById("sbAddScene")?.addEventListener("click", addSceneFromList);

async function addSceneFromList() {
  const p = currentProject();
  if (!p) return;
  const name = await openDialog({
    title: "新建场次",
    message: "场次用于把同一场景的镜头组织在一起；新建后可在每个镜头的「场次」下拉里选择。",
    inputLabel: "场次名称",
    inputValue: `第 ${(p.scenes?.length || 0) + 1} 场`,
    hasInput: true,
    confirmText: "创建",
  });
  if (!name) return;
  addScene(p, name);
  persist();
  renderStoryboard();
  toast("场次已创建", "ok", 2000);
}

// 画布 / 导出相关的对外接口。board.js 在 storyboard.js 之后加载，
// 复用这里的项目数据、提示词合成与生成链路，避免两套实现漂移。
window.CineStoryboard = {
  projects: () => projects,
  current: () => currentProject(),
  setCurrent: (id) => { currentProjectId = id; saveProjects(); renderProjectSelect(); renderStoryboard(); },
  persist,
  saveProjects,
  normalizeShot,
  newProject,
  addScene,
  sceneById,
  composeShotPrompt,
  cameraPhrase,
  lightPhrase,
  buildShotRequest,
  generateShot,
  renderStoryboard,
  renderProjectSelect,
  exportStoryboardCsv,
  openStoryboardSheet,
  shotVideoUrl,
  shotCastLabel,
  shotStatusLabel,
  SHOT_SIZES,
  CAMERA_MOVES,
  SHOT_ANGLES,
  SHOT_LENSES,
  SHOT_LIGHTS,
  COLOR_TONES,
  SHOT_TRANSITIONS,
  STORY_BEATS,
  SCENE_COLORS,
};

function initStoryboard() {
  loadProjects();
  renderProjectSelect();
  renderStoryboard();
  const csvBtn = document.getElementById("sbExportCsv");
  if (csvBtn) csvBtn.addEventListener("click", exportStoryboardCsv);
  const sheetBtn = document.getElementById("sbExportSheet");
  if (sheetBtn) sheetBtn.addEventListener("click", openStoryboardSheet);
  // 角色库变动（新建 / 配了定妆照 / 改上限）后刷新角色行。
  // 只在分镜视图可见时重渲染：一个剧本可能有几十条镜头，后台白跑没必要。
  if (window.CineCast) {
    CineCast.onChange(() => { if (!sbView.hidden) renderStoryboard(); });
  }
  // 恢复未完成镜头的轮询
  projects.forEach((p) =>
    p.shots.forEach((s) => {
      if (s.task && ["queued", "in_progress"].includes(s.task.status)) pollShot(s);
    })
  );
}

initStoryboard();
