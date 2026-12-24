/* ==========================================================================
   CineStudio — 分镜画布（无限画布 / 场次容器 / 顺序箭头 / 检查器 / 预演）

   设计约束：
   - 不引入第三方画布库，纯 DOM + Pointer Events + SVG，和现有脚本风格一致；
   - 数据仍然存在 project.shots 里，只额外加 shot.canvas / shot.sceneId /
     project.scenes，旧项目打开自动补位；
   - 镜头间的箭头由镜号顺序自动推导（project.shots 的相邻关系），
     不是可编辑对象：调整顺序即改变箭头，不能单独创建或删除；
   - 生成链路复用 storyboard.js 的 buildShotRequest / generateShot，
     画布只负责「组织」和「编排」，不另起一套请求逻辑。
   ========================================================================== */

"use strict";

(function () {
  const S = window.CineStoryboard;
  if (!S) return;

  // ---------------------------------------------------------------------------
  // 常量
  // ---------------------------------------------------------------------------
  const NODE_W = 248;
  const NODE_H = 258;
  const GAP = 46;
  const GRID = 8;
  const MIN_ZOOM = 0.16;
  const MAX_ZOOM = 2.4;
  const COLS = 4;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const pad2 = (n) => String(n).padStart(2, "0");
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ---------------------------------------------------------------------------
  // DOM
  // ---------------------------------------------------------------------------
  const view = document.getElementById("boardView");
  const viewport = document.getElementById("boardViewport");
  const world = document.getElementById("boardWorld");
  const nodeLayer = document.getElementById("boardNodes");
  const edgeSvg = document.getElementById("boardEdges");
  const marquee = document.getElementById("boardMarquee");
  const emptyEl = document.getElementById("boardEmpty");
  const inspector = document.getElementById("boardInspector");
  const filmstrip = document.getElementById("boardFilmstrip");
  const statsEl = document.getElementById("boardStats");
  const zoomLabel = document.getElementById("boardZoomLabel");
  const minimap = document.getElementById("boardMinimap");
  const hintEl = document.getElementById("boardHint");
  const projectSelect = document.getElementById("boardProjectSelect");
  const snapToggle = document.getElementById("boardSnap");
  const gridToggle = document.getElementById("boardGrid");
  const cameraInjectToggle = document.getElementById("boardCameraInject");
  const flowToggle = document.getElementById("boardFlow");
  const boardMaxBtn = document.getElementById("boardMaxBtn");
  const helpBtn = document.getElementById("boardHelpBtn");
  const helpPop = document.getElementById("boardHelpPop");

  if (!view || !viewport) return;

  const sceneLayer = document.createElement("div");
  sceneLayer.className = "board__scenes";
  world.insertBefore(sceneLayer, edgeSvg);

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------
  const st = {
    sel: new Set(),
    selScene: null,
    inspectorId: null,
    drag: null,
    space: false,
    history: [],
    future: [],
    timer: null,
    lastStatus: "",
    minimapMap: null,
  };

  // ---------------------------------------------------------------------------
  // 基础读取
  // ---------------------------------------------------------------------------
  function proj() {
    return S.current();
  }

  function shots() {
    const p = proj();
    return p ? p.shots : [];
  }

  function findShot(id) {
    return shots().find((s) => s.id === id) || null;
  }

  function shotIndex(id) {
    return shots().findIndex((s) => s.id === id);
  }

  function ensurePositions(p) {
    let changed = false;
    (p.shots || []).forEach((shot, i) => {
      if (!shot.canvas || !Number.isFinite(shot.canvas.x) || !Number.isFinite(shot.canvas.y)) {
        shot.canvas = gridSlot(i);
        changed = true;
      }
    });
    if (changed) S.persist();
  }

  function gridSlot(i) {
    return {
      x: 80 + (i % COLS) * (NODE_W + GAP),
      y: 80 + Math.floor(i / COLS) * (NODE_H + GAP),
    };
  }

  function dragSnap(v) {
    const p = proj();
    return p?.canvas?.snap ? Math.round(v / GRID) * GRID : Math.round(v);
  }

  // ---------------------------------------------------------------------------
  // 视图变换
  // ---------------------------------------------------------------------------
  function canvasState() {
    const p = proj();
    if (!p) return { zoom: 1, x: 40, y: 40 };
    if (!p.canvas) p.canvas = { zoom: 1, x: 40, y: 40, grid: true, snap: true, minimap: true, showFlow: true };
    if (typeof p.canvas.showFlow !== "boolean") p.canvas.showFlow = true;
    return p.canvas;
  }

  function applyTransform() {
    const c = canvasState();
    world.style.transform = `translate(${c.x}px, ${c.y}px) scale(${c.zoom})`;
    world.style.setProperty("--board-zoom", c.zoom);
    zoomLabel.textContent = Math.round(c.zoom * 100) + "%";
    const p = proj();
    if (p?.canvas) {
      if (snapToggle) snapToggle.checked = p.canvas.snap !== false;
      if (gridToggle) gridToggle.checked = p.canvas.grid !== false;
    }
    if (cameraInjectToggle) cameraInjectToggle.checked = p?.cameraInject !== false;
    if (flowToggle) flowToggle.checked = p?.canvas?.showFlow !== false;
    viewport.classList.toggle("is-grid", p?.canvas?.grid !== false);
  }

  function viewportSize() {
    const r = viewport.getBoundingClientRect();
    return { w: r.width, h: r.height };
  }

  function screenToWorld(clientX, clientY) {
    const r = viewport.getBoundingClientRect();
    const c = canvasState();
    return {
      x: (clientX - r.left - c.x) / c.zoom,
      y: (clientY - r.top - c.y) / c.zoom,
    };
  }

  function zoomAt(clientX, clientY, nextZoom) {
    const c = canvasState();
    const r = viewport.getBoundingClientRect();
    const sx = clientX - r.left;
    const sy = clientY - r.top;
    const wx = (sx - c.x) / c.zoom;
    const wy = (sy - c.y) / c.zoom;
    c.zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
    c.x = sx - wx * c.zoom;
    c.y = sy - wy * c.zoom;
    applyTransform();
    drawMinimap();
    persistSoon();
  }

  function zoomBy(factor, clientX, clientY) {
    const r = viewport.getBoundingClientRect();
    zoomAt(clientX ?? r.left + r.width / 2, clientY ?? r.top + r.height / 2, canvasState().zoom * factor);
  }

  function contentBounds(p) {
    const list = p?.shots || [];
    if (!list.length) return null;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    list.forEach((s) => {
      if (!s.canvas) return;
      x1 = Math.min(x1, s.canvas.x);
      y1 = Math.min(y1, s.canvas.y);
      x2 = Math.max(x2, s.canvas.x + NODE_W);
      y2 = Math.max(y2, s.canvas.y + NODE_H);
    });
    if (!Number.isFinite(x1)) return null;
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }

  function fit(animate = true) {
    const p = proj();
    const b = contentBounds(p);
    if (!b) return;
    const { w, h } = viewportSize();
    const pad = 72;
    // 手机上把整条分镜缩到 26% 会小到看不清卡片内容；保留一个可读下限，
    // 宁可让用户横向平移，也不要给一屏缩略图。
    const minFit = w < 640 ? 0.55 : MIN_ZOOM;
    const zoom = clamp(Math.min((w - pad * 2) / b.w, (h - pad * 2) / b.h), minFit, 1.1);
    const c = canvasState();
    c.zoom = zoom;
    c.x = (w - b.w * zoom) / 2 - b.x * zoom;
    c.y = (h - b.h * zoom) / 2 - b.y * zoom;
    world.style.transition = animate ? "transform .28s cubic-bezier(.22,1,.36,1)" : "none";
    applyTransform();
    setTimeout(() => { world.style.transition = ""; }, 300);
    drawMinimap();
    persistSoon();
  }

  function centerOn(shot, zoom) {
    const c = canvasState();
    const { w, h } = viewportSize();
    c.zoom = clamp(zoom ?? Math.max(c.zoom, 0.9), MIN_ZOOM, MAX_ZOOM);
    c.x = w / 2 - (shot.canvas.x + NODE_W / 2) * c.zoom;
    c.y = h / 2 - (shot.canvas.y + NODE_H / 2) * c.zoom;
    world.style.transition = "transform .28s cubic-bezier(.22,1,.36,1)";
    applyTransform();
    setTimeout(() => { world.style.transition = ""; }, 300);
    drawMinimap();
    persistSoon();
  }

  // ---------------------------------------------------------------------------
  // 历史（撤销 / 重做）
  // ---------------------------------------------------------------------------
  function snapshot() {
    const p = proj();
    if (!p) return "{}";
    return JSON.stringify({ shots: p.shots, scenes: p.scenes || [] });
  }

  // 视图缩放/平移和检查器输入都是高频事件，每次直接整表落盘会造成可感知的卡顿。
  // 这里做 250ms 防抖，并在提交生成、切页、关闭页面前强制落盘。
  let persistTimer = 0;
  function persistSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = 0;
      S.persist();
    }, 250);
  }
  function flushPersist() {
    if (!persistTimer) return;
    clearTimeout(persistTimer);
    persistTimer = 0;
    S.persist();
  }
  window.addEventListener("beforeunload", flushPersist);
  window.addEventListener("pagehide", flushPersist);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushPersist(); });

  function pushHistory() {
    st.history.push(snapshot());
    if (st.history.length > 60) st.history.shift();
    st.future.length = 0;
  }

  function restore(json) {
    const p = proj();
    if (!p) return;
    let data;
    try { data = JSON.parse(json); } catch { return; }
    p.shots = data.shots || [];
    p.scenes = data.scenes || [];
    st.sel = new Set([...st.sel].filter((id) => p.shots.some((s) => s.id === id)));
    if (st.inspectorId && !p.shots.some((s) => s.id === st.inspectorId)) st.inspectorId = null;
    S.persist();
    render();
  }

  function undo() {
    if (!st.history.length) { toast("没有可撤销的操作", "info", 1600); return; }
    st.future.push(snapshot());
    restore(st.history.pop());
  }

  function redo() {
    if (!st.future.length) { toast("没有可重做的操作", "info", 1600); return; }
    st.history.push(snapshot());
    restore(st.future.pop());
  }

  // ---------------------------------------------------------------------------
  // 渲染：节点
  // ---------------------------------------------------------------------------
  function render() {
    const p = proj();
    if (!p) return;
    ensurePositions(p);
    renderProjectSelect(p);
    renderNodes(p);
    renderScenes(p);
    renderEdges(p);
    renderFilmstrip(p);
    renderStats(p);
    renderInspector();
    applyTransform();
    emptyEl.hidden = p.shots.length > 0;
    hintEl.textContent = p.shots.length
      ? "拖拽移动 · 滚轮平移 · Ctrl/⌘+滚轮缩放 · 空格拖拽平移 · 双击空白新建镜头 · 箭头=镜号顺序"
      : "";
    drawMinimap();
    startStatusTimer();
  }

  function renderProjectSelect(p) {
    if (!projectSelect) return;
    projectSelect.innerHTML = "";
    S.projects().forEach((item) => {
      const opt = document.createElement("option");
      opt.value = item.id;
      opt.textContent = item.name;
      projectSelect.appendChild(opt);
    });
    projectSelect.value = p.id;
  }

  function sceneOf(shot) {
    return S.sceneById(proj(), shot.sceneId);
  }

  // ---------------------------------------------------------------------------
  // 视频缩略图：缓存首帧，而不是每个镜头挂一个 <video>
  // 每挂一个 <video> 就多一个解码器和一份视频纹理；一集几十个镜头时光是缩略图
  // 就能把 GPU 吃满。这里把首帧抽成 JPEG 缓存复用，只有鼠标悬停的那张才临时播放。
  // ---------------------------------------------------------------------------
  const posters = new Map();
  const posterQueue = [];
  const posterPending = new Set();
  let posterRunning = 0;
  const POSTER_W = 320;
  const POSTER_LIMIT = 240;

  function posterFor(url) {
    if (posters.has(url)) return posters.get(url);
    if (!posterPending.has(url)) {
      posterPending.add(url);
      posterQueue.push(url);
      drainPosters();
    }
    return "";
  }

  function drainPosters() {
    // 同时最多抽两帧，避免一次性把 CPU 打满
    while (posterRunning < 2 && posterQueue.length) {
      const url = posterQueue.shift();
      posterRunning++;
      capturePoster(url, (data) => {
        posterRunning--;
        posterPending.delete(url);
        posters.set(url, data || "");
        if (posters.size > POSTER_LIMIT) posters.delete(posters.keys().next().value);
        applyPoster(url, data || "");
        drainPosters();
      });
    }
  }

  function capturePoster(url, done) {
    const v = document.createElement("video");
    v.preload = "auto";
    v.muted = true;
    v.playsInline = true;
    let settled = false;
    const finish = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      v.removeAttribute("src");
      try { v.load(); } catch {}
      done(data);
    };
    const timer = setTimeout(() => finish(""), 8000);
    v.addEventListener("error", () => finish(""), { once: true });
    v.addEventListener("loadeddata", () => {
      try { v.currentTime = Math.min(0.1, (v.duration || 1) * 0.1); }
      catch { finish(""); }
    }, { once: true });
    v.addEventListener("seeked", () => {
      try {
        const w = v.videoWidth || 320;
        const h = v.videoHeight || Math.round((w * 9) / 16);
        const canvas = document.createElement("canvas");
        canvas.width = POSTER_W;
        canvas.height = Math.max(1, Math.round((h / w) * POSTER_W));
        canvas.getContext("2d").drawImage(v, 0, 0, canvas.width, canvas.height);
        finish(canvas.toDataURL("image/jpeg", 0.72));
      } catch {
        finish("");
      }
    }, { once: true });
    v.src = url;
  }

  function applyPoster(url, data) {
    document.querySelectorAll(`[data-poster-url="${cssAttr(url)}"]`).forEach((holder) => {
      // 首帧抽好（或抽取失败）都要撤掉“提取首帧…”占位
      holder.classList.remove("is-loading-poster");
      if (!data) return;
      let img = holder.querySelector(".poster-img");
      if (!img) {
        img = document.createElement("img");
        img.className = "poster-img";
        img.alt = "";
        holder.insertBefore(img, holder.firstChild);
      }
      img.src = data;
    });
  }

  function cssAttr(v) {
    return String(v).replace(/["\\]/g, "\\$&");
  }

  // 悬停才临时挂一个 <video>，移开就移除，保证同一时刻只有一个解码器在跑
  function mountPreview(holder, url) {
    if (holder.querySelector("video.thumb-video")) return;
    const v = document.createElement("video");
    v.className = "thumb-video";
    v.src = url;
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = "auto";
    holder.classList.add("is-playing");
    holder.appendChild(v);
    v.play().catch(() => {});
  }

  function unmountPreview(holder) {
    holder.classList.remove("is-playing");
    const v = holder.querySelector("video.thumb-video");
    if (!v) return;
    v.pause();
    v.removeAttribute("src");
    try { v.load(); } catch {}
    v.remove();
  }

  function posterImg(url, cls) {
    const data = posterFor(url);
    if (!data) return null;
    const img = document.createElement("img");
    img.className = cls + " poster-img";
    img.src = data;
    img.alt = "";
    return img;
  }

  function nodeThumb(shot) {
    const wrap = el("div", "bnode__thumb");
    const videoUrl = S.shotVideoUrl(shot);
    const still = shot.refImage && (shot.refImage.localUrl || shot.refImage.url);
    if (videoUrl) {
      wrap.dataset.posterUrl = videoUrl;
      const img = posterImg(videoUrl, "");
      if (img) wrap.appendChild(img);
      else wrap.classList.add("is-loading-poster");
      wrap.addEventListener("mouseenter", () => mountPreview(wrap, videoUrl));
      wrap.addEventListener("mouseleave", () => unmountPreview(wrap));
    } else if (still) {
      const img = document.createElement("img");
      img.src = still;
      img.alt = "";
      wrap.appendChild(img);
    } else {
      const blank = el("div", "bnode__blank");
      blank.textContent = shot.shotSize || "未生成";
      wrap.appendChild(blank);
    }

    const dur = el("span", "bnode__dur");
    dur.textContent = (shot.seconds || 5) + "s";
    wrap.appendChild(dur);

    const gen = el("button", "bnode__gen");
    gen.type = "button";
    gen.title = shot.task?.status === "completed" ? "重拍这一镜" : "生成这一镜";
    gen.innerHTML = `<svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor"/></svg>`;
    gen.addEventListener("click", (e) => {
      e.stopPropagation();
      generate(shot, gen);
    });
    wrap.appendChild(gen);

    if (shot.task && ["queued", "in_progress"].includes(shot.task.status)) {
      const bar = el("div", "bnode__progress");
      const fill = el("i");
      fill.style.width = (shot.task.progress || 0) + "%";
      bar.appendChild(fill);
      wrap.appendChild(bar);
    }
    return wrap;
  }

  function nodeEl(shot, index) {
    const node = el("div", "bnode");
    node.dataset.id = shot.id;
    node.style.width = NODE_W + "px";
    node.style.height = NODE_H + "px";
    node.style.transform = `translate3d(${shot.canvas.x}px, ${shot.canvas.y}px, 0)`;
    if (st.sel.has(shot.id)) node.classList.add("is-selected");
    if (st.inspectorId === shot.id) node.classList.add("is-focused");
    const status = shot.task?.status || "idle";
    node.dataset.status = status;

    const scene = sceneOf(shot);
    if (scene) node.style.setProperty("--scene-color", scene.color);

    const head = el("div", "bnode__head");
    const no = el("span", "bnode__no");
    no.textContent = pad2(index + 1);
    const place = el("span", "bnode__scene");
    place.textContent = shot.scene || scene?.name || "未命名场景";
    place.title = shot.scene || "";
    const tag = el("span", "bnode__tag");
    if (shot.task && shot.task.status === "completed") tag.classList.add("is-done");
    if (shot.task && ["queued", "in_progress"].includes(shot.task.status)) tag.classList.add("is-live");
    if (shot.task && ["failed", "error"].includes(shot.task.status)) tag.classList.add("is-bad");
    tag.title = STATUS_LABEL[status] || "未生成";
    head.append(no, place, tag);

    const desc = el("p", "bnode__desc");
    desc.textContent = shot.description || "（还没有画面描述）";
    if (!shot.description) desc.classList.add("is-empty");

    const meta = el("div", "bnode__meta");
    meta.textContent = [shot.shotSize, shot.angle, shot.cameraMove, shot.transition && "→" + shot.transition]
      .filter(Boolean)
      .join(" · ");

    node.append(head, nodeThumb(shot), desc, meta);

    node.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      st.inspectorId = shot.id;
      selectOnly(shot.id);
      centerOn(shot);
    });
    return node;
  }

  function renderNodes(p) {
    // 用 DocumentFragment 一次性插入：120 镜逐个 append 会反复触发布局，
    // 实测首屏能从秒级降到几百毫秒。
    const frag = document.createDocumentFragment();
    p.shots.forEach((shot, i) => {
      shot.canvas ||= gridSlot(i);
      frag.appendChild(nodeEl(shot, i));
    });
    nodeLayer.replaceChildren(frag);
  }

  function refreshNode(shot) {
    const old = nodeLayer.querySelector(`.bnode[data-id="${cssEscape(shot.id)}"]`);
    if (!old) return;
    const i = shotIndex(shot.id);
    old.replaceWith(nodeEl(shot, i < 0 ? 0 : i));
    renderStats(proj());
    drawMinimap();
  }

  function cssEscape(v) {
    return String(v).replace(/["\\]/g, "\\$&");
  }

  // ---------------------------------------------------------------------------
  // 渲染：场次容器
  // ---------------------------------------------------------------------------
  function sceneBoxes(p) {
    const map = new Map();
    (p.scenes || []).forEach((scene) => {
      const members = p.shots.filter((s) => s.sceneId === scene.id && s.canvas);
      if (members.length) {
        let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        members.forEach((s) => {
          x1 = Math.min(x1, s.canvas.x);
          y1 = Math.min(y1, s.canvas.y);
          x2 = Math.max(x2, s.canvas.x + NODE_W);
          y2 = Math.max(y2, s.canvas.y + NODE_H);
        });
        map.set(scene.id, { x: x1 - 26, y: y1 - 58, w: x2 - x1 + 52, h: y2 - y1 + 84 });
      } else {
        map.set(scene.id, {
          x: Number.isFinite(scene.x) ? scene.x : 80,
          y: Number.isFinite(scene.y) ? scene.y : 80,
          w: 300,
          h: 210,
        });
      }
    });
    return map;
  }

  function renderScenes(p) {
    sceneLayer.replaceChildren();
    if (!(p.scenes || []).length) return;
    const boxes = sceneBoxes(p);
    p.scenes.forEach((scene) => {
      const box = boxes.get(scene.id);
      const node = el("div", "bscene");
      node.dataset.scene = scene.id;
      node.style.setProperty("--scene-color", scene.color);
      node.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`;
      node.style.width = box.w + "px";
      node.style.height = box.h + "px";
      if (st.selScene === scene.id) node.classList.add("is-selected");

      const head = el("div", "bscene__head");
      const name = el("span", "bscene__name");
      name.textContent = scene.name;
      const count = el("span", "bscene__count");
      const n = p.shots.filter((s) => s.sceneId === scene.id).length;
      count.textContent = n ? n + " 镜" : "空场";
      const del = el("button", "bscene__del");
      del.type = "button";
      del.textContent = "✕";
      del.title = "删除场次（镜头保留）";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteScene(scene.id);
      });
      head.append(name, count, del);
      head.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        renameScene(scene.id);
      });
      node.appendChild(head);
      sceneLayer.appendChild(node);
    });
  }

  function sceneAtPoint(p, worldPt) {
    const boxes = sceneBoxes(p);
    for (const scene of p.scenes || []) {
      const b = boxes.get(scene.id);
      if (!b) continue;
      if (worldPt.x >= b.x && worldPt.x <= b.x + b.w && worldPt.y >= b.y && worldPt.y <= b.y + b.h) {
        return scene;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 渲染：镜头顺序箭头
  // 箭头不是可编辑对象，而是由 project.shots 的相邻顺序推导出来的：
  // 调整镜头顺序（胶片条拖动 / 按画布重排 / 删除镜头）后箭头自动跟着变，
  // 因此不存在「建了删不掉」的问题。
  // ---------------------------------------------------------------------------
  function edgePath(a, b) {
    const ac = { x: a.x + NODE_W / 2, y: a.y + NODE_H / 2 };
    const bc = { x: b.x + NODE_W / 2, y: b.y + NODE_H / 2 };
    const dx = bc.x - ac.x;
    const dy = bc.y - ac.y;
    // 先看纵向：下一镜在下方/上方时，从卡片下沿出、上沿入。
    // 否则换行时箭头会从下一镜右侧“倒退”进卡片，看着像指错了方向。
    if (dy > NODE_H * 0.6 || dy < -NODE_H * 0.6) {
      const down = dy > 0;
      const y1 = down ? a.y + NODE_H : a.y;
      const y2 = down ? b.y : b.y + NODE_H;
      const bend = Math.max(50, Math.abs(y2 - y1) * 0.45);
      const sgn = down ? 1 : -1;
      return `M${ac.x},${y1} C${ac.x},${y1 + sgn * bend} ${bc.x},${y2 - sgn * bend} ${bc.x},${y2}`;
    }
    // 同一行：从右/左边缘出入，避免横穿卡片把文字盖住
    const right = dx >= 0;
    const x1 = right ? a.x + NODE_W : a.x;
    const x2 = right ? b.x : b.x + NODE_W;
    const bend = Math.max(50, Math.abs(x2 - x1) * 0.45);
    const sgn = right ? 1 : -1;
    return `M${x1},${ac.y} C${x1 + sgn * bend},${ac.y} ${x2 - sgn * bend},${bc.y} ${x2},${bc.y}`;
  }

  function renderEdges(p) {
    if (!edgeSvg.querySelector("defs")) {
      edgeSvg.innerHTML = `<defs>
        <marker id="boardArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" fill="rgba(167,139,250,.85)"></path>
        </marker>
      </defs>`;
    }
    const flow = p.canvas?.showFlow !== false;
    const pairs = [];
    if (flow) {
      for (let i = 0; i < p.shots.length - 1; i++) pairs.push([p.shots[i], p.shots[i + 1]]);
    }
    let paths = [...edgeSvg.querySelectorAll("path.bedge")];
    if (paths.length !== pairs.length) {
      paths.forEach((path) => path.remove());
      paths = pairs.map(() => {
        const path = document.createElementNS(SVG_NS, "path");
        path.setAttribute("class", "bedge");
        path.setAttribute("marker-end", "url(#boardArrow)");
        edgeSvg.appendChild(path);
        return path;
      });
    }
    // 只改 d 属性，不重建元素 —— 拖动时每帧都会来一次
    pairs.forEach(([a, b], i) => {
      if (a.canvas && b.canvas) paths[i].setAttribute("d", edgePath(a.canvas, b.canvas));
    });
  }

  // ---------------------------------------------------------------------------
  // 渲染：胶片条 / 统计
  // ---------------------------------------------------------------------------
  function renderFilmstrip(p) {
    filmstrip.innerHTML = "";
    if (!p.shots.length) {
      filmstrip.hidden = true;
      return;
    }
    filmstrip.hidden = false;

    const label = el("div", "bfilm__label");
    label.innerHTML = `<b>${p.shots.length}</b> 镜 · ${totalSeconds(p)}s`;

    const track = el("div", "bfilm__track");
    p.shots.forEach((shot, i) => {
      const item = el("button", "bframe");
      item.type = "button";
      item.dataset.id = shot.id;
      item.draggable = true;
      item.title = `第 ${i + 1} 镜 · 拖拽调整顺序`;
      if (st.sel.has(shot.id)) item.classList.add("is-selected");

      const no = el("span", "bframe__no");
      no.textContent = pad2(i + 1);

      const thumb = el("span", "bframe__thumb");
      const videoUrl = S.shotVideoUrl(shot);
      const still = shot.refImage && (shot.refImage.localUrl || shot.refImage.url);
      if (videoUrl) {
        thumb.dataset.posterUrl = videoUrl;
        const img = posterImg(videoUrl, "");
        if (img) thumb.appendChild(img);
      } else if (still) {
        const img = document.createElement("img");
        img.src = still;
        img.alt = "";
        thumb.appendChild(img);
      }
      const dur = el("span", "bframe__dur");
      dur.textContent = (shot.seconds || 5) + "s";
      item.append(no, thumb, dur);

      item.addEventListener("click", () => {
        selectOnly(shot.id);
        st.inspectorId = shot.id;
        render();
        centerOn(shot);
      });
      item.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/cine-shot", shot.id);
        e.dataTransfer.effectAllowed = "move";
        item.classList.add("is-dragging");
      });
      item.addEventListener("dragend", () => item.classList.remove("is-dragging"));
      item.addEventListener("dragover", (e) => {
        e.preventDefault();
        item.classList.add("is-drop");
      });
      item.addEventListener("dragleave", () => item.classList.remove("is-drop"));
      item.addEventListener("drop", (e) => {
        e.preventDefault();
        item.classList.remove("is-drop");
        const fromId = e.dataTransfer.getData("text/cine-shot");
        if (fromId && fromId !== shot.id) reorderShot(fromId, shot.id);
      });
      track.appendChild(item);
    });

    const reorder = el("button", "mini-btn bfilm__reorder");
    reorder.type = "button";
    reorder.textContent = "按画布重排";
    reorder.title = "按画布上的位置（先上后下、先左后右）重排镜号";
    reorder.addEventListener("click", reorderByPosition);

    filmstrip.append(label, track, reorder);
  }

  function totalSeconds(p) {
    return p.shots.reduce((n, s) => n + Number(s.seconds || 5), 0);
  }

  function renderStats(p) {
    if (!statsEl) return;
    if (!p) { statsEl.textContent = ""; return; }
    const total = totalSeconds(p);
    const done = p.shots.filter((s) => s.task?.status === "completed").length;
    const live = p.shots.filter((s) => s.task && ["queued", "in_progress"].includes(s.task.status)).length;
    const price = (typeof PRICE !== "undefined" ? PRICE[p.size] : 0.15) || 0.15;
    const cost = p.shots.reduce((n, s) => n + price * Number(s.seconds || 5), 0);
    statsEl.innerHTML =
      `<span><b>${p.shots.length}</b> 镜</span>` +
      `<span>总时长 <b>${total}s</b></span>` +
      `<span>已生成 <b>${done}</b></span>` +
      (live ? `<span class="is-live">生成中 <b>${live}</b></span>` : "") +
      `<span>预估 <b>¥${cost.toFixed(2)}</b></span>`;
  }

  // ---------------------------------------------------------------------------
  // 渲染：检查器
  // ---------------------------------------------------------------------------
  function renderInspector() {
    const p = proj();
    st.promptRefresh = null;
    const ids = [...st.sel];
    // 没有选中镜头时整块收起：右栏宽度全部让给画布
    if (!p || !ids.length) {
      if (!inspector.hidden) {
        inspector.hidden = true;
        inspector.innerHTML = "";
        requestAnimationFrame(drawMinimap);
      }
      return;
    }
    const wasHidden = inspector.hidden;
    inspector.hidden = false;
    inspector.innerHTML = "";
    if (ids.length > 1) {
      inspector.appendChild(bulkPanel(p, ids));
      return;
    }
    const shot = findShot(ids[0]);
    if (!shot) {
      inspector.hidden = true;
      return;
    }
    inspector.appendChild(singlePanel(p, shot));
    // 从收起切到展开时右栏会占掉 340px，别让刚选中的卡片被挤到可视区外
    if (wasHidden) requestAnimationFrame(() => revealShot(shot, false));
  }

  function field(labelText, control) {
    const wrap = el("label", "insp__field");
    const label = el("span", "insp__label");
    label.textContent = labelText;
    wrap.append(label, control);
    return wrap;
  }

  function textInput(value, onInput, attrs = {}) {
    const input = el("input", "insp__input");
    input.type = attrs.type || "text";
    input.value = value ?? "";
    if (attrs.placeholder) input.placeholder = attrs.placeholder;
    if (attrs.rows) {
      // textarea 分支
    }
    input.addEventListener("input", () => onInput(input.value));
    return input;
  }

  function textarea(value, onInput, rows = 3, placeholder = "") {
    const t = el("textarea", "insp__textarea");
    t.rows = rows;
    t.value = value ?? "";
    t.placeholder = placeholder;
    t.spellcheck = false;
    t.addEventListener("input", () => onInput(t.value));
    return t;
  }

  function selectInput(options, value, onChange) {
    const sel = el("select", "insp__select");
    options.forEach((o) => {
      const opt = document.createElement("option");
      if (typeof o === "string") { opt.value = o; opt.textContent = o; }
      else { opt.value = o.value; opt.textContent = o.label; }
      sel.appendChild(opt);
    });
    sel.value = value ?? "";
    sel.addEventListener("change", () => onChange(sel.value));
    return sel;
  }

  function commit(shot, { rebuild = false } = {}) {
    // 内容修改立即落盘：其它视图和提交链路都依赖「改了就已经保存」
    S.persist();
    refreshNode(shot);
    renderStats(proj());
    st.promptRefresh?.();
    if (rebuild) renderInspector();
  }

  function singlePanel(p, shot) {
    const idx = shotIndex(shot.id);
    const box = el("div", "insp");

    // ---- 头部 ----
    const head = el("div", "insp__head");
    const no = el("span", "insp__no");
    no.textContent = pad2(idx + 1);
    const titleWrap = el("div", "insp__headtext");
    const title = el("b");
    title.textContent = shot.scene || sceneOf(shot)?.name || "未命名场景";
    const sub = el("span");
    sub.textContent = `${totalSeconds({ shots: [shot] })}s · ${shot.shotSize} · ${shot.cameraMove}`;
    titleWrap.append(title, sub);
    const close = el("button", "insp__icon");
    close.type = "button";
    close.textContent = "✕";
    close.title = "取消选择";
    close.addEventListener("click", () => { st.sel.clear(); st.inspectorId = null; render(); });
    head.append(no, titleWrap, close);

    // ---- 操作 ----
    const actions = el("div", "insp__actions");
    const gen = el("button", "btn btn--primary insp__gen");
    gen.type = "button";
    const live = shot.task && ["queued", "in_progress"].includes(shot.task.status);
    gen.innerHTML = live
      ? `<span>生成中 ${shot.task.progress || 0}%</span>`
      : `<svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5-10-6.5Z" fill="currentColor"/></svg>${shot.task ? "重拍这一镜" : "生成这一镜"}`;
    gen.disabled = live;
    gen.addEventListener("click", () => generate(shot, gen));
    actions.appendChild(gen);

    const dup = el("button", "mini-btn");
    dup.type = "button";
    dup.textContent = "复制";
    dup.addEventListener("click", () => duplicateShot(shot.id));
    actions.appendChild(dup);

    const locate = el("button", "mini-btn");
    locate.type = "button";
    locate.textContent = "定位";
    locate.addEventListener("click", () => centerOn(shot));
    actions.appendChild(locate);

    const del = el("button", "mini-btn mini-btn--danger");
    del.type = "button";
    del.textContent = "删除";
    del.addEventListener("click", () => deleteShots([shot.id]));
    actions.appendChild(del);

    // ---- 场次 / 场景 ----
    const group1 = el("div", "insp__group");
    const sceneOpts = [{ value: "", label: "未分场" }, ...(p.scenes || []).map((s) => ({ value: s.id, label: s.name }))];
    const sceneSel = selectInput(sceneOpts, shot.sceneId || "", (v) => {
      shot.sceneId = v || null;
      commit(shot, { rebuild: true });
      renderScenes(p);
    });
    const location = textInput(shot.scene, (v) => { shot.scene = v; commit(shot); }, { placeholder: "场景，例如：咖啡馆内 / 雨夜街头" });
    group1.append(field("场次", sceneSel), field("场景", location));

    // ---- 镜头语言 ----
    const group2 = el("div", "insp__group");
    const grid = el("div", "insp__grid");
    grid.append(
      field("景别", selectInput(S.SHOT_SIZES, shot.shotSize, (v) => { shot.shotSize = v; commit(shot); })),
      field("机位", selectInput(S.SHOT_ANGLES, shot.angle, (v) => { shot.angle = v; commit(shot); })),
      field("运镜", selectInput(S.CAMERA_MOVES, shot.cameraMove, (v) => { shot.cameraMove = v; commit(shot); })),
      field("焦段", selectInput(S.SHOT_LENSES, shot.lens, (v) => { shot.lens = v; commit(shot); })),
      field("光线", selectInput(S.SHOT_LIGHTS, shot.lighting, (v) => { shot.lighting = v; commit(shot); })),
      field("色调", selectInput(S.COLOR_TONES, shot.tone, (v) => { shot.tone = v; commit(shot); })),
      field("转场", selectInput(S.SHOT_TRANSITIONS, shot.transition, (v) => { shot.transition = v; commit(shot); })),
      field("节拍", selectInput([{ value: "", label: "—" }, ...S.STORY_BEATS], shot.beat, (v) => { shot.beat = v; commit(shot); })),
      field("时长", selectInput(["4", "5", "6", "7", "8", "9", "10", "11", "12"].map((v) => ({ value: v, label: v + " 秒" })), String(shot.seconds || 5), (v) => {
        shot.seconds = v;
        commit(shot, { rebuild: true });
      })),
      field("模式", selectInput([{ value: "text", label: "文生视频" }, { value: "image", label: "图生视频" }], shot.mode || "text", (v) => {
        shot.mode = v;
        commit(shot, { rebuild: true });
      })),
      field("随机种子", (() => {
        const row = el("div", "insp__seed");
        const input = el("input", "insp__input");
        input.type = "number";
        input.min = "0";
        input.placeholder = "留空随机";
        input.value = Number.isSafeInteger(shot.seed) ? String(shot.seed) : "";
        input.addEventListener("change", () => {
          const raw = input.value.trim();
          shot.seed = raw === "" ? null : Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
          commit(shot);
        });
        const dice = el("button", "mini-btn");
        dice.type = "button";
        dice.textContent = "随机";
        dice.title = "生成一个可复现的随机种子";
        dice.addEventListener("click", () => {
          shot.seed = Math.floor(Math.random() * 1_000_000);
          input.value = String(shot.seed);
          commit(shot);
        });
        row.append(input, dice);
        return row;
      })())
    );
    group2.appendChild(grid);

    // ---- 画面描述 ----
    const group3 = el("div", "insp__group");
    const desc = textarea(shot.description, (v) => {
      shot.description = v;
      commit(shot);
      updatePromptPreview();
    }, 4, "主体与场景 · 动作 · 镜头语言 · 视觉风格");
    const promptBox = el("div", "insp__prompt");
    const promptHead = el("div", "insp__prompt-head");
    const promptLabel = el("span");
    promptLabel.textContent = "最终 prompt 预览";
    const copyBtn = el("button", "mini-btn");
    copyBtn.type = "button";
    copyBtn.textContent = "复制";
    promptHead.append(promptLabel, copyBtn);
    const promptText = el("pre", "insp__prompt-text");
    promptBox.append(promptHead, promptText);

    function refreshPrompt() {
      const { body, error } = S.buildShotRequest(shot);
      promptText.textContent = error ? "⚠ " + error : body.prompt;
      promptText.classList.toggle("is-error", !!error);
      copyBtn.onclick = async () => {
        if (error) return;
        try { await navigator.clipboard.writeText(body.prompt); toast("已复制最终 prompt", "ok", 1800); }
        catch { toast("复制失败", "err"); }
      };
    }
    function updatePromptPreview() { refreshPrompt(); }
    refreshPrompt();
    // 镜头语言字段改动时只需要刷新这段预览，不必重建整个检查器（会丢焦点）
    st.promptRefresh = refreshPrompt;

    const descRow = el("div", "insp__desc-row");
    const snippetBtn = el("button", "mini-btn");
    snippetBtn.type = "button";
    snippetBtn.textContent = "存为片段";
    snippetBtn.title = "把当前画面描述存进本剧的提示词片段库";
    snippetBtn.addEventListener("click", () => saveSnippet(shot.description));
    descRow.appendChild(snippetBtn);
    group3.append(field("画面描述", desc), descRow, promptBox);

    // ---- 提示词片段 ----
    group3.appendChild(snippetList(shot));

    // ---- 台词 / 备注 ----
    const group4 = el("div", "insp__group");
    const dialogue = textarea(shot.dialogue, (v) => { shot.dialogue = v; commit(shot); }, 2, "角色对白或旁白（不注入模型）");
    const note = textInput(shot.note, (v) => { shot.note = v; commit(shot); }, { placeholder: "备注（可选）" });
    group4.append(field("台词 / 旁白", dialogue), field("备注", note));

    // ---- 参考图 ----
    const group5 = el("div", "insp__group");
    group5.appendChild(refImageRow(shot));

    // ---- 角色 ----
    const group6 = el("div", "insp__group");
    group6.appendChild(castRow(shot));

    // ---- 结果 / 版本 ----
    const group7 = el("div", "insp__group");
    group7.appendChild(resultPanel(shot));

    box.append(head, actions, group1, group2, group3, group4, group5, group6, group7);
    return box;
  }

  function snippetList(shot) {
    const p = proj();
    const wrap = el("div", "insp__snippets");
    const lib = p.promptLib || [];
    if (!lib.length) {
      const hint = el("span", "insp__mini-hint");
      hint.textContent = "还没有片段。把常用的描述存成片段，下次一键插入。";
      wrap.appendChild(hint);
      return wrap;
    }
    lib.forEach((snip) => {
      const chip = el("button", "insp__snippet");
      chip.type = "button";
      chip.textContent = snip.name;
      chip.title = snip.text;
      chip.addEventListener("click", () => {
        shot.description = (shot.description ? shot.description.replace(/\s*$/, "") + "，" : "") + snip.text;
        S.persist();
        render();
      });
      wrap.appendChild(chip);
    });
    return wrap;
  }

  async function saveSnippet(text) {
    if (!text || !text.trim()) { toast("画面描述还是空的", "info"); return; }
    const name = await openDialog({
      title: "存为提示词片段",
      message: "片段会保存在本剧的片段库里，可反复插入到任意镜头。",
      inputLabel: "片段名称",
      inputPlaceholder: "例如：雨夜霓虹空镜",
      hasInput: true,
      confirmText: "保存",
    });
    if (!name) return;
    const p = proj();
    p.promptLib ||= [];
    p.promptLib.push({ id: Math.random().toString(36).slice(2, 10), name: name.slice(0, 40), text: text.trim(), tags: [] });
    S.persist();
    renderInspector();
    toast("片段已保存", "ok", 2000);
  }

  function refImageRow(shot) {
    const wrap = el("div", "insp__ref");
    const label = el("span", "insp__label");
    label.textContent = "首帧 / 参考图";
    wrap.appendChild(label);
    const row = el("div", "insp__ref-row");
    const still = shot.refImage && (shot.refImage.localUrl || shot.refImage.url);
    if (still) {
      const thumb = el("div", "insp__ref-thumb");
      const img = document.createElement("img");
      img.src = still;
      img.alt = "";
      const rm = el("button", "thumb__x");
      rm.type = "button";
      rm.textContent = "✕";
      rm.addEventListener("click", () => {
        shot.refImage = null;
        commit(shot, { rebuild: true });
      });
      thumb.append(img, rm);
      row.appendChild(thumb);
    }
    const upload = el("button", "btn btn--ghost");
    upload.type = "button";
    upload.textContent = still ? "替换图片" : "上传图片";
    upload.addEventListener("click", () => pickRefFor(shot));
    row.appendChild(upload);
    if (shot.mode !== "image" && still) {
      const hint = el("span", "insp__mini-hint");
      hint.textContent = "参考图只在图生视频模式下作为首帧发送";
      row.appendChild(hint);
    }
    wrap.appendChild(row);
    return wrap;
  }

  function castRow(shot) {
    const wrap = el("div", "insp__cast");
    const label = el("span", "insp__label");
    label.textContent = "角色（注入 <Picture N>）";
    wrap.appendChild(label);
    if (!window.CineCast) return wrap;

    const chars = CineCast.all();
    if (!chars.length) {
      const hint = el("span", "insp__mini-hint");
      hint.textContent = "角色库还是空的，先去「角色库」建档。";
      wrap.appendChild(hint);
      return wrap;
    }
    const resolved = CineCast.resolveCast(shot, chars);
    const picks = CineCast.pickRefs(shot, chars, CineCast.cap());
    const picked = new Map(picks.map((p) => [p.character.id, p.index]));
    const onIds = new Set(resolved.filter((r) => r.character).map((r) => r.character.id));

    const chips = el("div", "insp__castchips");
    chars.forEach((c) => {
      const on = onIds.has(c.id);
      const chip = el("button", "insp__castchip" + (on ? " is-on" : ""));
      chip.type = "button";
      chip.title = CineCast.primaryRef(c) ? "已配定妆照，会作为参考图发送" : "还没配定妆照，只保留文字人设";
      chip.textContent = c.name + (on && picked.has(c.id) ? ` ${picked.get(c.id)}` : "");
      chip.addEventListener("click", () => {
        const next = new Set(onIds);
        if (on) next.delete(c.id);
        else next.add(c.id);
        // 手动勾选即视为显式指定，不再跟随描述自动识别
        shot.cast = chars.filter((x) => next.has(x.id)).map((x) => x.id);
        commit(shot, { rebuild: true });
      });
      chips.appendChild(chip);
    });
    wrap.appendChild(chips);

    if (Array.isArray(shot.cast)) {
      const reset = el("button", "mini-btn");
      reset.type = "button";
      reset.textContent = "恢复自动识别";
      reset.addEventListener("click", () => { shot.cast = null; commit(shot, { rebuild: true }); });
      wrap.appendChild(reset);
    }

    resolved.forEach((item) => {
      const c = item.character;
      if (!c?.variants?.length) return;
      const sel = selectInput(
        [{ value: "", label: c.name + " · 默认造型" }, ...c.variants.map((v) => ({ value: v.id, label: v.name }))],
        shot.castVariants?.[c.id] || "",
        (v) => { shot.castVariants ||= {}; shot.castVariants[c.id] = v; S.persist(); }
      );
      wrap.appendChild(field(c.name + " 造型", sel));
    });
    return wrap;
  }

  function resultPanel(shot) {
    const wrap = el("div", "insp__result");
    const label = el("span", "insp__label");
    label.textContent = "生成结果";
    wrap.appendChild(label);

    const t = shot.task;
    if (!t) {
      const hint = el("span", "insp__mini-hint");
      hint.textContent = "还没有生成记录。点「生成这一镜」开始。";
      wrap.appendChild(hint);
    } else {
      const row = el("div", "insp__status-row");
      const tag = el("span", "tag tag--" + (STATUS_TAG[t.status] || "queued"));
      tag.textContent = STATUS_LABEL[t.status] || t.status;
      row.appendChild(tag);
      if (["queued", "in_progress"].includes(t.status)) {
        const pct = el("span", "insp__mini-hint");
        pct.textContent = (t.progress || 0) + "%";
        row.appendChild(pct);
      }
      if (t.error) {
        const err = el("span", "insp__error");
        err.textContent = t.error;
        row.appendChild(err);
      }
      wrap.appendChild(row);

      if (t.status === "completed" && (t.localUrl || t.url)) {
        const video = document.createElement("video");
        video.src = t.localUrl || t.url;
        video.controls = true;
        video.preload = "metadata";
        video.playsInline = true;
        video.className = "insp__video";
        video.style.aspectRatio = (proj()?.aspect_ratio || "9:16").replace(":", " / ");
        wrap.appendChild(video);

        const actions = el("div", "insp__result-actions");
        const dl = document.createElement("a");
        dl.className = "mini-btn";
        dl.textContent = "下载";
        dl.href = t.localUrl || "/api/download?url=" + encodeURIComponent(t.url);
        dl.setAttribute("download", (t.localFile || "video.mp4").split("/").pop());
        const open = document.createElement("a");
        open.className = "mini-btn";
        open.textContent = "新窗口打开";
        open.href = t.localUrl || t.url;
        open.target = "_blank";
        open.rel = "noreferrer";
        actions.append(dl, open);
        wrap.appendChild(actions);
      }
    }

    // ---- 版本 ----
    const takes = (shot.takes || []).filter((x) => x && x.videoId);
    if (takes.length) {
      const head = el("div", "insp__takes-head");
      head.textContent = `历史版本 ${takes.length}`;
      wrap.appendChild(head);
      const list = el("div", "insp__takes");
      takes.forEach((tk, i) => {
        const item = el("button", "insp__take" + (t && tk.videoId === t.videoId ? " is-current" : ""));
        item.type = "button";
        const name = el("span");
        name.textContent = `v${i + 1} · ${(tk.createdAt && new Date(tk.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })) || tk.videoId.slice(0, 6)}`;
        const state = el("span", "insp__take-state");
        state.textContent = STATUS_LABEL[tk.status] || tk.status || "";
        item.append(name, state);
        item.disabled = t && tk.videoId === t.videoId;
        item.addEventListener("click", () => setCurrentTake(shot, tk));
        list.appendChild(item);
      });
      wrap.appendChild(list);
    }
    return wrap;
  }

  function setCurrentTake(shot, take) {
    if (!take || take.videoId === shot.task?.videoId) return;
    pushHistory();
    const current = shot.task;
    if (current && current.videoId && !(shot.takes || []).some((t) => t.videoId === current.videoId)) {
      shot.takes ||= [];
      shot.takes.push({ ...current });
    }
    shot.takes = (shot.takes || []).filter((t) => t.videoId !== take.videoId);
    shot.task = { ...take };
    shot.selectedTakeId = take.videoId;
    S.persist();
    render();
    toast("已切换到该版本", "ok", 2000);
  }

  function bulkPanel(p, ids) {
    const box = el("div", "insp");
    const head = el("div", "insp__head");
    const no = el("span", "insp__no");
    no.textContent = ids.length;
    const text = el("div", "insp__headtext");
    const b = el("b");
    b.textContent = "已选镜头";
    const sub = el("span");
    sub.textContent = `共 ${ids.reduce((n, id) => n + Number(findShot(id)?.seconds || 5), 0)}s`;
    text.append(b, sub);
    head.append(no, text);
    box.appendChild(head);

    const actions = el("div", "insp__actions");
    const genAll = el("button", "btn btn--primary");
    genAll.type = "button";
    genAll.textContent = "批量生成所选";
    genAll.addEventListener("click", () => generateMany(ids));
    const del = el("button", "mini-btn mini-btn--danger");
    del.type = "button";
    del.textContent = "删除";
    del.addEventListener("click", () => deleteShots(ids));
    const dup = el("button", "mini-btn");
    dup.type = "button";
    dup.textContent = "复制";
    dup.addEventListener("click", () => duplicateShots(ids));
    actions.append(genAll, dup, del);
    box.appendChild(actions);

    // 归入场次
    const group = el("div", "insp__group");
    const sceneOpts = [{ value: "", label: "未分场" }, ...(p.scenes || []).map((s) => ({ value: s.id, label: s.name }))];
    const sel = selectInput(sceneOpts, "", (v) => {
      pushHistory();
      ids.forEach((id) => { const s = findShot(id); if (s) s.sceneId = v || null; });
      S.persist();
      render();
      toast("已归入" + (v ? S.sceneById(p, v)?.name : "未分场"), "ok", 2000);
    });
    group.appendChild(field("归入场次", sel));

    const layoutRow = el("div", "insp__bulkrow");
    const alignLeft = el("button", "mini-btn");
    alignLeft.type = "button";
    alignLeft.textContent = "左对齐";
    alignLeft.addEventListener("click", () => alignSelection(ids, "left"));
    const alignTop = el("button", "mini-btn");
    alignTop.type = "button";
    alignTop.textContent = "顶对齐";
    alignTop.addEventListener("click", () => alignSelection(ids, "top"));
    const spreadX = el("button", "mini-btn");
    spreadX.type = "button";
    spreadX.textContent = "水平均分";
    spreadX.addEventListener("click", () => distribute(ids, "x"));
    const spreadY = el("button", "mini-btn");
    spreadY.type = "button";
    spreadY.textContent = "垂直均分";
    spreadY.addEventListener("click", () => distribute(ids, "y"));
    layoutRow.append(alignLeft, alignTop, spreadX, spreadY);
    group.appendChild(layoutRow);
    box.appendChild(group);

    const list = el("div", "insp__bulklist");
    ids.slice(0, 60).forEach((id) => {
      const shot = findShot(id);
      if (!shot) return;
      const row = el("button", "insp__bulkitem");
      row.type = "button";
      row.textContent = `${pad2(shotIndex(id) + 1)}  ${shot.scene || sceneOf(shot)?.name || "未命名"} · ${shot.shotSize}`;
      row.addEventListener("click", () => { selectOnly(id); st.inspectorId = id; render(); centerOn(shot); });
      list.appendChild(row);
    });
    box.appendChild(list);
    return box;
  }

  // ---------------------------------------------------------------------------
  // 画布交互
  // ---------------------------------------------------------------------------
  function selectOnly(id) {
    st.sel = new Set([id]);
    st.selScene = null;
  }

  // 只切换选中态，不重建节点 DOM。
  // 重建会让「点击生成按钮」的 click 事件落在已被替换的元素上而丢失，
  // 也会打断双击判定。
  function applySelectionClasses() {
    nodeLayer.querySelectorAll(".bnode").forEach((node) => {
      node.classList.toggle("is-selected", st.sel.has(node.dataset.id));
      node.classList.toggle("is-focused", st.inspectorId === node.dataset.id);
    });
    sceneLayer.querySelectorAll(".bscene").forEach((node) => {
      node.classList.toggle("is-selected", st.selScene === node.dataset.scene);
    });
  }

  function onPointerDown(e) {
    if (e.button === 2) return;
    viewport.focus({ preventScroll: true });
    const target = e.target;
    const nodeEl = target.closest?.(".bnode");
    const sceneHead = target.closest?.(".bscene__head");
    const inControls = target.closest?.("button,a,input,textarea,select,video");

    if (nodeEl) {
      const id = nodeEl.dataset.id;
      // 控件（生成按钮等）自己处理点击：只同步选中态，不重建节点
      if (inControls) {
        if (!st.sel.has(id)) {
          st.sel = new Set([id]);
          st.selScene = null;
          st.inspectorId = id;
          applySelectionClasses();
          renderInspector();
        }
        return;
      }
      if (e.shiftKey) {
        if (st.sel.has(id)) st.sel.delete(id);
        else st.sel.add(id);
      } else if (!st.sel.has(id)) {
        st.sel = new Set([id]);
      }
      st.selScene = null;
      st.inspectorId = st.sel.size === 1 ? [...st.sel][0] : null;
      applySelectionClasses();
      renderInspector();
      // 在多选状态下点中其中一张卡：先保留整组以便拖动，
      // 真正松手且没有拖动时再收敛到这一张（和 Figma 的手感一致）。
      startNodeDrag(e, null, st.sel.size > 1 ? id : null);
      return;
    }

    if (sceneHead) {
      const sceneId = sceneHead.parentElement.dataset.scene;
      st.selScene = sceneId;
      st.sel.clear();
      // 不要在这里重建场次 DOM：双击的第二下会落在已经被替换掉的元素上，
      // 重命名对话框就永远打不开。只切换选中态即可。
      applySelectionClasses();
      const members = shots().filter((s) => s.sceneId === sceneId);
      if (members.length) startNodeDrag(e, members.map((s) => s.id));
      else startSceneDrag(e, sceneId);
      return;
    }

    // 空白：平移 / 框选
    if (st.space || e.button === 1) {
      startPan(e);
      return;
    }
    if (e.shiftKey || e.button === 0) {
      startMarquee(e);
    }
  }

  function startNodeDrag(e, idsOverride, collapseTo) {
    const ids = idsOverride || [...st.sel];
    const origins = new Map();
    ids.forEach((id) => {
      const s = findShot(id);
      if (s?.canvas) origins.set(id, { x: s.canvas.x, y: s.canvas.y });
    });
    st.drag = {
      mode: "node",
      startX: e.clientX,
      startY: e.clientY,
      origins,
      ids,
      moved: false,
      // 先记下拖拽前的快照，等真正发生位移再入栈，
      // 避免「只是点了一下」也占用一步撤销。
      pre: snapshot(),
      hist: false,
      collapseTo: collapseTo || null,
      sceneId: idsOverride ? st.selScene : null,
    };
    viewport.classList.add("is-grabbing");
  }

  function startSceneDrag(e, sceneId) {
    const scene = S.sceneById(proj(), sceneId);
    if (!scene) return;
    st.drag = {
      mode: "scene",
      startX: e.clientX,
      startY: e.clientY,
      sceneId,
      origin: { x: scene.x || 0, y: scene.y || 0 },
      moved: false,
      pre: snapshot(),
      hist: false,
    };
    viewport.classList.add("is-grabbing");
  }

  function startPan(e) {
    const c = canvasState();
    st.drag = { mode: "pan", startX: e.clientX, startY: e.clientY, origin: { x: c.x, y: c.y }, moved: false };
    viewport.classList.add("is-panning");
  }

  function startMarquee(e) {
    st.drag = { mode: "marquee", startX: e.clientX, startY: e.clientY, moved: false, additive: e.shiftKey };
    const r = viewport.getBoundingClientRect();
    st.drag.origin = { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function onPointerMove(e) {
    const d = st.drag;
    if (!d) return;
    const c = canvasState();
    const dx = (e.clientX - d.startX) / c.zoom;
    const dy = (e.clientY - d.startY) / c.zoom;
    if (Math.abs(e.clientX - d.startX) > 3 || Math.abs(e.clientY - d.startY) > 3) d.moved = true;

    if (d.mode === "pan") {
      c.x = d.origin.x + (e.clientX - d.startX);
      c.y = d.origin.y + (e.clientY - d.startY);
      applyTransform();
      drawMinimap();
      return;
    }

    if (d.mode === "node") {
      if (d.moved && !d.hist) {
        st.history.push(d.pre);
        if (st.history.length > 60) st.history.shift();
        st.future.length = 0;
        d.hist = true;
      }
      d.origins.forEach((origin, id) => {
        const shot = findShot(id);
        if (!shot) return;
        shot.canvas = { x: dragSnap(origin.x + dx), y: dragSnap(origin.y + dy) };
        const node = nodeLayer.querySelector(`.bnode[data-id="${cssEscape(id)}"]`);
        if (node) node.style.transform = `translate3d(${shot.canvas.x}px, ${shot.canvas.y}px, 0)`;
      });
      renderScenes(proj());
      renderEdges(proj());
      drawMinimap();
      return;
    }

    if (d.mode === "scene") {
      if (d.moved && !d.hist) {
        st.history.push(d.pre);
        if (st.history.length > 60) st.history.shift();
        st.future.length = 0;
        d.hist = true;
      }
      const scene = S.sceneById(proj(), d.sceneId);
      if (!scene) return;
      scene.x = dragSnap(d.origin.x + dx);
      scene.y = dragSnap(d.origin.y + dy);
      renderScenes(proj());
      return;
    }

    if (d.mode === "marquee") {
      const r = viewport.getBoundingClientRect();
      const x1 = Math.min(d.origin.x, e.clientX - r.left);
      const y1 = Math.min(d.origin.y, e.clientY - r.top);
      const x2 = Math.max(d.origin.x, e.clientX - r.left);
      const y2 = Math.max(d.origin.y, e.clientY - r.top);
      marquee.hidden = false;
      marquee.style.left = x1 + "px";
      marquee.style.top = y1 + "px";
      marquee.style.width = x2 - x1 + "px";
      marquee.style.height = y2 - y1 + "px";
      return;
    }
  }

  function onPointerUp(e) {
    const d = st.drag;
    st.drag = null;
    viewport.classList.remove("is-grabbing", "is-panning");
    if (!d) return;

    if (d.mode === "marquee") {
      marquee.hidden = true;
      const r = viewport.getBoundingClientRect();
      const x1 = Math.min(d.origin.x, e.clientX - r.left);
      const y1 = Math.min(d.origin.y, e.clientY - r.top);
      const x2 = Math.max(d.origin.x, e.clientX - r.left);
      const y2 = Math.max(d.origin.y, e.clientY - r.top);
      if (d.moved) {
        const a = screenToWorld(r.left + x1, r.top + y1);
        const b = screenToWorld(r.left + x2, r.top + y2);
        if (!d.additive) st.sel.clear();
        shots().forEach((shot) => {
          const sx = shot.canvas.x, sy = shot.canvas.y;
          const hit = sx + NODE_W > a.x && sx < b.x && sy + NODE_H > a.y && sy < b.y;
          if (hit) st.sel.add(shot.id);
        });
        st.inspectorId = st.sel.size === 1 ? [...st.sel][0] : null;
        render();
      } else {
        st.sel.clear();
        st.inspectorId = null;
        st.selScene = null;
        render();
      }
      return;
    }

    if (d.mode === "node") {
      if (d.moved) {
        S.persist();
        renderScenes(proj());
        renderEdges(proj());
        drawMinimap();
      } else if (d.collapseTo) {
        selectOnly(d.collapseTo);
        st.inspectorId = d.collapseTo;
        applySelectionClasses();
        renderInspector();
      }
      return;
    }

    if (d.mode === "scene") {
      if (d.moved) { S.persist(); drawMinimap(); }
      return;
    }

    if (d.mode === "pan") {
      S.persist();
      drawMinimap();
    }
  }

  viewport.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);

  // 滚轮：默认平移（对齐触控板），Ctrl/⌘ 缩放
  viewport.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0022);
        zoomAt(e.clientX, e.clientY, canvasState().zoom * factor);
      } else {
        e.preventDefault();
        const c = canvasState();
        c.x -= e.deltaX;
        c.y -= e.deltaY;
        applyTransform();
        drawMinimap();
      }
    },
    { passive: false }
  );

  viewport.addEventListener("dblclick", (e) => {
    if (e.target.closest(".bnode") || e.target.closest(".bscene")) return;
    const pt = screenToWorld(e.clientX, e.clientY);
    addShotAt(pt.x, pt.y);
  });

  viewport.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".bnode")) e.preventDefault();
  });

  // ---------------------------------------------------------------------------
  // 镜头操作
  // ---------------------------------------------------------------------------
  function addShotAt(x, y) {
    const p = proj();
    if (!p) return;
    pushHistory();
    const spot = freeSpot(x, y);
    const scene = sceneAtPoint(p, spot);
    const shot = S.normalizeShot({ description: "" });
    shot.sceneId = scene ? scene.id : null;
    shot.scene = "";
    shot.canvas = spot;
    p.shots.push(shot);
    st.sel = new Set([shot.id]);
    st.inspectorId = shot.id;
    st.selScene = null;
    S.persist();
    render();
    revealShot(shot);
    focusInspectorInput();
    toast("已新建镜头，在右侧检查器里填写画面描述", "ok", 2400);
  }

  // 新建镜头时避开已占用的位置：连点几次「＋ 镜头」否则会全部叠在一起，
  // 画布上看不出有几镜，也没法单独拖走。
  function freeSpot(x, y) {
    const existing = shots().filter((s) => s.canvas);
    const overlaps = (a, b) => Math.abs(a.x - b.x) < NODE_W + 20 && Math.abs(a.y - b.y) < NODE_H + 20;
    if (!existing.some((s) => overlaps({ x, y }, s.canvas))) return { x: dragSnap(x), y: dragSnap(y) };
    // 以卡片为步长向外找空位（先近后远），保证新卡片不会互相压住
    const stepX = NODE_W + GAP;
    const stepY = NODE_H + GAP;
    for (let ring = 1; ring <= 8; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const cand = { x: x + dx * stepX, y: y + dy * stepY };
          if (!existing.some((s) => overlaps(cand, s.canvas))) {
            return { x: dragSnap(cand.x), y: dragSnap(cand.y) };
          }
        }
      }
    }
    return { x: dragSnap(x + 40), y: dragSnap(y + 40) };
  }

  function addShotAtCenter() {
    const p = proj();
    const { w, h } = viewportSize();
    const c = canvasState();
    // 已有镜头时接在序列末尾往右排，而不是每次都往视口中心堆
    if (p.shots.length) {
      const last = p.shots[p.shots.length - 1];
      const base = last.canvas || { x: 0, y: 0 };
      // 一行最多 COLS 张，超出就换行；否则镜头一多画布会变成一条无限长的横带，
      // 每次新建都要把视角拖到很远的地方。
      const inRow = p.shots.filter((s) => s.canvas && Math.abs(s.canvas.y - base.y) < 20);
      if (inRow.length >= COLS) {
        const rowStart = Math.min(...inRow.map((s) => s.canvas.x));
        addShotAt(rowStart, base.y + NODE_H + GAP);
      } else {
        addShotAt(base.x + NODE_W + GAP, base.y);
      }
      return;
    }
    const pt = { x: (w / 2 - c.x) / c.zoom - NODE_W / 2, y: (h / 2 - c.y) / c.zoom - NODE_H / 2 };
    addShotAt(pt.x, pt.y);
  }

  // 新镜头如果落在可视区外（比如接在很长的序列末尾），平移画布把它带进来，
  // 但不动缩放，避免每次新建都把视角拉飞。
  function revealShot(shot, persist = true) {
    const c = canvasState();
    const vp = viewportSize();
    if (!vp.w || !shot.canvas) return;
    const x1 = shot.canvas.x * c.zoom + c.x;
    const y1 = shot.canvas.y * c.zoom + c.y;
    const x2 = x1 + NODE_W * c.zoom;
    const y2 = y1 + NODE_H * c.zoom;
    const pad = 28;
    if (x1 >= pad && y1 >= pad && x2 <= vp.w - pad && y2 <= vp.h - pad) return;
    if (x1 < pad) c.x += pad - x1;
    else if (x2 > vp.w - pad) c.x += vp.w - pad - x2;
    if (y1 < pad) c.y += pad - y1;
    else if (y2 > vp.h - pad) c.y += vp.h - pad - y2;
    applyTransform();
    drawMinimap();
    if (persist) S.persist();
  }

  function focusInspectorInput() {
    setTimeout(() => {
      const target = inspector.querySelector(".insp__textarea");
      if (target) target.focus();
    }, 30);
  }

  function duplicateShot(id) {
    duplicateShots([id]);
  }

  function duplicateShots(ids) {
    const p = proj();
    if (!p) return;
    pushHistory();
    const created = [];
    ids.forEach((id) => {
      const src = findShot(id);
      if (!src) return;
      const copy = S.normalizeShot(JSON.parse(JSON.stringify(src)));
      copy.id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
      // 复制体放在旁边而不是压在原卡片上，否则看起来像没复制成功
      copy.canvas = freeSpot((src.canvas?.x || 0) + NODE_W + GAP, src.canvas?.y || 0);
      copy.task = null;
      copy.takes = [];
      copy.selectedTakeId = null;
      const at = p.shots.indexOf(src);
      p.shots.splice(at + 1, 0, copy);
      created.push(copy.id);
    });
    st.sel = new Set(created);
    st.inspectorId = created.length === 1 ? created[0] : null;
    S.persist();
    render();
    toast(`已复制 ${created.length} 个镜头`, "ok", 2000);
  }

  function deleteShots(ids) {
    const p = proj();
    if (!p) return;
    pushHistory();
    const set = new Set(ids);
    p.shots = p.shots.filter((s) => !set.has(s.id));
    st.sel.clear();
    st.inspectorId = null;
    S.persist();
    render();
    toast(`已删除 ${ids.length} 个镜头 · Ctrl/⌘+Z 可撤销`, "info", 3200);
  }

  function reorderShot(fromId, toId) {
    const p = proj();
    const from = p.shots.findIndex((s) => s.id === fromId);
    const to = p.shots.findIndex((s) => s.id === toId);
    if (from < 0 || to < 0 || from === to) return;
    pushHistory();
    const [item] = p.shots.splice(from, 1);
    p.shots.splice(to, 0, item);
    S.persist();
    render();
  }

  function reorderByPosition() {
    const p = proj();
    if (!p) return;
    pushHistory();
    p.shots.sort((a, b) => {
      const ay = a.canvas?.y || 0, by = b.canvas?.y || 0;
      if (Math.abs(ay - by) > NODE_H / 2) return ay - by;
      return (a.canvas?.x || 0) - (b.canvas?.x || 0);
    });
    S.persist();
    render();
    toast("已按画布位置重排镜号", "ok", 2200);
  }

  function alignSelection(ids, edge) {
    const list = ids.map(findShot).filter(Boolean);
    if (list.length < 2) return;
    pushHistory();
    const base = edge === "left" ? Math.min(...list.map((s) => s.canvas.x)) : Math.min(...list.map((s) => s.canvas.y));
    list.forEach((s) => {
      if (edge === "left") s.canvas.x = base;
      else s.canvas.y = base;
    });
    S.persist();
    render();
  }

  function distribute(ids, axis) {
    const list = ids.map(findShot).filter(Boolean);
    if (list.length < 3) { toast("至少选 3 个镜头才能均分", "info"); return; }
    pushHistory();
    const key = axis === "x" ? "x" : "y";
    const size = axis === "x" ? NODE_W : NODE_H;
    list.sort((a, b) => a.canvas[key] - b.canvas[key]);
    const first = list[0].canvas[key];
    const last = list[list.length - 1].canvas[key];
    const step = (last - first) / (list.length - 1);
    list.forEach((s, i) => { s.canvas[key] = dragSnap(first + step * i); });
    S.persist();
    render();
  }

  // ---------------------------------------------------------------------------
  // 场次
  // ---------------------------------------------------------------------------
  async function createScene() {
    const p = proj();
    if (!p) return;
    const name = await openDialog({
      title: "新建场次",
      message: "场次是「场 / 镜」结构里的场，用来把同一场景的镜头框在一起，画布上会显示成彩色容器。",
      inputLabel: "场次名称",
      inputValue: `第 ${(p.scenes?.length || 0) + 1} 场`,
      hasInput: true,
      confirmText: "创建",
    });
    if (!name) return;
    pushHistory();
    const scene = S.addScene(p, name);
    const ids = [...st.sel];
    if (ids.length) ids.forEach((id) => { const s = findShot(id); if (s) s.sceneId = scene.id; });
    else {
      const c = canvasState();
      const { w, h } = viewportSize();
      scene.x = (w / 2 - c.x) / c.zoom - 150;
      scene.y = (h / 2 - c.y) / c.zoom - 60;
    }
    S.persist();
    render();
    toast(`已创建「${scene.name}」`, "ok", 2200);
  }

  async function renameScene(sceneId) {
    const p = proj();
    const scene = S.sceneById(p, sceneId);
    if (!scene) return;
    const name = await openDialog({
      title: "重命名场次",
      inputLabel: "场次名称",
      inputValue: scene.name,
      hasInput: true,
      confirmText: "保存",
    });
    if (!name) return;
    pushHistory();
    scene.name = name;
    S.persist();
    render();
  }

  function deleteScene(sceneId) {
    const p = proj();
    pushHistory();
    p.scenes = (p.scenes || []).filter((s) => s.id !== sceneId);
    p.shots.forEach((s) => { if (s.sceneId === sceneId) s.sceneId = null; });
    st.selScene = null;
    S.persist();
    render();
    toast("场次已删除，镜头保留", "info", 2400);
  }

  // ---------------------------------------------------------------------------
  // 自动布局
  // ---------------------------------------------------------------------------
  function layoutTimeline() {
    const p = proj();
    if (!p.shots.length) return;
    pushHistory();
    // 有场次时按场次分行，否则单行从左到右
    const scenes = p.scenes || [];
    let row = 0;
    let x = 80;
    let y = 100;
    let lastScene = undefined;
    p.shots.forEach((shot, i) => {
      const sid = shot.sceneId || "";
      if (scenes.length && sid !== lastScene) {
        if (i !== 0) { row++; x = 80; }
        lastScene = sid;
      }
      shot.canvas = { x, y: y + row * (NODE_H + 120) };
      x += NODE_W + GAP;
      if (x > 80 + COLS * (NODE_W + GAP)) { x = 80; row++; }
    });
    S.persist();
    render();
    fit();
    toast("已按时间线布局", "ok", 1800);
  }

  function layoutGrid() {
    const p = proj();
    pushHistory();
    p.shots.forEach((shot, i) => { shot.canvas = gridSlot(i); });
    S.persist();
    render();
    fit();
    toast("已按网格布局", "ok", 1800);
  }

  function layoutScenes() {
    const p = proj();
    pushHistory();
    const groups = new Map();
    p.shots.forEach((shot) => {
      const key = shot.sceneId || "__none";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(shot);
    });
    let y = 120;
    [...groups.entries()].forEach(([key, list]) => {
      const width = viewportSize().w;
      const cols = Math.max(1, Math.min(list.length, Math.floor((width - 120) / (NODE_W + GAP)) || 3));
      list.forEach((shot, i) => {
        shot.canvas = {
          x: 100 + (i % cols) * (NODE_W + GAP),
          y: y + Math.floor(i / cols) * (NODE_H + GAP),
        };
      });
      const rows = Math.ceil(list.length / cols);
      y += rows * (NODE_H + GAP) + 60;
    });
    S.persist();
    render();
    fit();
    toast("已按场次布局", "ok", 1800);
  }

  // ---------------------------------------------------------------------------
  // 生成
  // ---------------------------------------------------------------------------
  async function generate(shot, btn) {
    flushPersist();
    if (btn) btn.disabled = true;
    try {
      const { error } = S.buildShotRequest(shot);
      if (error) { toast(error, "err", 3200); return; }
      await S.generateShot(shot, btn, { silent: false });
      S.persist();
      refreshNode(shot);
      if (st.inspectorId === shot.id) renderInspector();
      renderStats(proj());
      startStatusTimer();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function generateMany(ids) {
    flushPersist();
    const list = ids.map(findShot).filter(Boolean);
    let started = 0;
    for (const shot of list) {
      if (shot.task && ["queued", "in_progress"].includes(shot.task.status)) continue;
      const { error } = S.buildShotRequest(shot);
      if (error) { toast(`第 ${shotIndex(shot.id) + 1} 镜：${error}`, "err"); continue; }
      await S.generateShot(shot, null, { silent: true });
      started++;
    }
    S.persist();
    render();
    if (started) toast(`已提交 ${started} 个镜头，可关闭页面交给后台`, "ok", 3600);
  }

  function startStatusTimer() {
    if (st.timer) return;
    const p = proj();
    const active = p?.shots.some((s) => s.task && ["queued", "in_progress"].includes(s.task.status));
    if (!active) return;
    st.timer = setInterval(() => {
      const project = proj();
      if (!project) return;
      const still = project.shots.some((s) => s.task && ["queued", "in_progress"].includes(s.task.status));
      if (!still) {
        clearInterval(st.timer);
        st.timer = null;
        S.persist();
        if (!view.hidden) {
          renderNodes(project);
          renderStats(project);
          renderInspector();
        }
        return;
      }
      // 画布不可见时不做无谓的 DOM 重建，只保留「任务全部结束」的收尾判断
      if (view.hidden) return;
      const statuses = project.shots
        .filter((s) => s.task)
        .map((s) => `${s.id}:${s.task.status}:${s.task.progress || 0}`)
        .join("|");
      // 只更新有任务的那几张卡，而不是整屏重建 —— 生成中每 1.6s 重建上百个节点
      // 会造成持续掉帧。
      project.shots.forEach((s) => { if (s.task) updateNodeDynamic(s); });
      renderStats(project);
      if (statuses !== st.lastStatus) {
        st.lastStatus = statuses;
        renderInspector();
      }
    }, 1600);
  }

  // 局部刷新：状态点、进度条、生成按钮文案
  function updateNodeDynamic(shot) {
    const node = nodeLayer.querySelector(`.bnode[data-id="${cssEscape(shot.id)}"]`);
    if (!node) return;
    const status = shot.task?.status || "idle";
    node.dataset.status = status;
    const tag = node.querySelector(".bnode__tag");
    if (tag) {
      tag.classList.toggle("is-done", status === "completed");
      tag.classList.toggle("is-live", status === "queued" || status === "in_progress");
      tag.classList.toggle("is-bad", status === "failed" || status === "error");
      tag.title = STATUS_LABEL[status] || "未生成";
    }
    const thumb = node.querySelector(".bnode__thumb");
    if (!thumb) return;
    const live = status === "queued" || status === "in_progress";
    let bar = thumb.querySelector(".bnode__progress");
    if (live) {
      if (!bar) {
        bar = el("div", "bnode__progress");
        bar.appendChild(el("i"));
        thumb.appendChild(bar);
      }
      bar.firstChild.style.width = (shot.task.progress || 0) + "%";
    } else if (bar) {
      bar.remove();
    }
    // 首次生成完成时把占位换成首帧
    if (status === "completed" && !thumb.querySelector("img, video")) {
      const url = S.shotVideoUrl(shot);
      if (url) {
        thumb.dataset.posterUrl = url;
        const img = posterImg(url, "");
        if (img) thumb.appendChild(img);
        else thumb.classList.add("is-loading-poster");
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 参考图上传
  // ---------------------------------------------------------------------------
  let refTarget = null;
  const refInput = document.createElement("input");
  refInput.type = "file";
  refInput.accept = "image/*";
  refInput.hidden = true;
  document.body.appendChild(refInput);

  function pickRefFor(shot) {
    refTarget = shot;
    refInput.value = "";
    refInput.click();
  }

  refInput.addEventListener("change", async () => {
    const file = refInput.files?.[0];
    const shot = refTarget;
    refTarget = null;
    if (!file || !shot) return;
    shot.refImage = { url: URL.createObjectURL(file), name: file.name, uploading: true };
    refreshNode(shot);
    const form = new FormData();
    form.append("file", file);
    try {
      const res = await fetch("/api/upload", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "上传失败");
      shot.refImage = { url: data.url, localUrl: data.localUrl || null, name: data.name, uploading: false };
      toast("参考图已上传", "ok", 2000);
    } catch (err) {
      shot.refImage = null;
      toast("参考图上传失败：" + err.message, "err", 5000);
    }
    S.persist();
    refreshNode(shot);
    if (st.inspectorId === shot.id) renderInspector();
  });

  // ---------------------------------------------------------------------------
  // 预演（Animatic）
  // ---------------------------------------------------------------------------
  function openAnimatic() {
    const p = proj();
    const list = p.shots.filter((s) => s.description || s.task || s.refImage);
    if (!list.length) { toast("没有可以预演的镜头", "info"); return; }

    const overlay = el("div", "animatic");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "分镜预演");

    const stage = el("div", "animatic__stage");
    const media = el("div", "animatic__media");
    const info = el("div", "animatic__info");
    const infoTitle = el("b");
    const infoSub = el("span");
    info.append(infoTitle, infoSub);
    const subtitle = el("p", "animatic__subtitle");
    stage.append(media, info, subtitle);

    const controls = el("div", "animatic__controls");
    const playBtn = el("button", "animatic__btn");
    playBtn.type = "button";
    playBtn.textContent = "▶";
    const prevBtn = el("button", "animatic__btn");
    prevBtn.type = "button";
    prevBtn.textContent = "◀";
    const nextBtn = el("button", "animatic__btn");
    nextBtn.type = "button";
    nextBtn.textContent = "▶|";
    const time = el("span", "animatic__time");
    const bar = el("div", "animatic__bar");
    const fill = el("i");
    bar.appendChild(fill);
    const closeBtn = el("button", "animatic__close");
    closeBtn.type = "button";
    closeBtn.textContent = "关闭 ✕";
    controls.append(prevBtn, playBtn, nextBtn, bar, time, closeBtn);

    overlay.append(stage, controls);
    document.body.appendChild(overlay);

    let index = 0;
    let playing = true;
    let elapsed = 0;
    let last = performance.now();
    let videoEl = null;
    let raf = 0;

    const total = list.reduce((n, s) => n + Number(s.seconds || 5), 0);

    const segments = el("div", "animatic__segments");
    list.forEach((s, i) => {
      const seg = el("button", "animatic__seg");
      seg.type = "button";
      seg.style.flex = String(Number(s.seconds || 5));
      seg.title = `第 ${i + 1} 镜`;
      seg.addEventListener("click", () => { index = i; elapsed = 0; show(); });
      segments.appendChild(seg);
    });
    bar.innerHTML = "";
    bar.appendChild(segments);
    bar.appendChild(fill);

    function show() {
      const shot = list[index];
      if (!shot) return;
      media.innerHTML = "";
      videoEl = null;
      const url = S.shotVideoUrl(shot);
      const still = shot.refImage && (shot.refImage.localUrl || shot.refImage.url);
      if (url) {
        const v = document.createElement("video");
        v.src = url;
        v.playsInline = true;
        v.preload = "auto";
        v.muted = false;
        v.className = "animatic__video";
        v.style.aspectRatio = (p.aspect_ratio || "9:16").replace(":", " / ");
        v.addEventListener("loadeddata", () => { if (playing) v.play().catch(() => {}); });
        media.appendChild(v);
        videoEl = v;
      } else if (still) {
        const img = document.createElement("img");
        img.src = still;
        img.alt = "";
        img.className = "animatic__still";
        img.style.aspectRatio = (p.aspect_ratio || "9:16").replace(":", " / ");
        media.appendChild(img);
      } else {
        const blank = el("div", "animatic__blank");
        blank.textContent = "这一镜还没有画面";
        media.appendChild(blank);
      }
      infoTitle.textContent = `第 ${p.shots.indexOf(shot) + 1} 镜 · ${shot.scene || sceneOf(shot)?.name || "未命名"}`;
      infoSub.textContent = [shot.shotSize, shot.angle, shot.cameraMove, shot.lighting, (shot.seconds || 5) + "s"].filter(Boolean).join(" · ");
      subtitle.textContent = shot.dialogue || "";
      [...segments.children].forEach((seg, i) => seg.classList.toggle("is-current", i === index));
      updateTime();
    }

    function updateTime() {
      const before = list.slice(0, index).reduce((n, s) => n + Number(s.seconds || 5), 0);
      const cur = Math.min(elapsed, Number(list[index]?.seconds || 5));
      time.textContent = `${(before + cur).toFixed(1)} / ${total}s`;
      fill.style.width = (total ? ((before + cur) / total) * 100 : 0) + "%";
    }

    function tick(now) {
      raf = 0;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (!playing) return;
      elapsed += dt;
      const shot = list[index];
      const dur = Number(shot?.seconds || 5);
      if (elapsed >= dur) {
        if (index < list.length - 1) {
          index++;
          elapsed = 0;
          show();
        } else {
          playing = false;
          elapsed = dur;
          playBtn.textContent = "▶";
          videoEl?.pause();
        }
      }
      updateTime();
      if (!playing) return;
      // 只有播放中才继续排下一帧；暂停时彻底停下来，不要空转
      if (playing) {
        last = now;
        raf = requestAnimationFrame(tick);
      }
    }

    function startLoop() {
      if (raf) return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }

    function setPlaying(v) {
      playing = v;
      playBtn.textContent = v ? "❚❚" : "▶";
      if (!v) videoEl?.pause();
      else videoEl?.play().catch(() => {});
      last = performance.now();
      if (v) startLoop();
    }

    playBtn.addEventListener("click", () => setPlaying(!playing));
    prevBtn.addEventListener("click", () => { index = Math.max(0, index - 1); elapsed = 0; show(); });
    nextBtn.addEventListener("click", () => { index = Math.min(list.length - 1, index + 1); elapsed = 0; show(); });
    closeBtn.addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); close(); }
      else if (e.key === " ") { e.preventDefault(); setPlaying(!playing); }
      else if (e.key === "ArrowRight") { e.preventDefault(); index = Math.min(list.length - 1, index + 1); elapsed = 0; show(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); index = Math.max(0, index - 1); elapsed = 0; show(); }
    }
    document.addEventListener("keydown", onKey, true);

    function close() {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey, true);
      videoEl?.pause();
      overlay.remove();
    }

    show();
    if (playing) startLoop();
  }

  // ---------------------------------------------------------------------------
  // 小地图
  // ---------------------------------------------------------------------------
  // 拖动时每帧都会请求重画小地图，合并到一次 rAF 里，避免一帧画好几遍
  let minimapFrame = 0;
  function drawMinimap() {
    if (minimapFrame) return;
    minimapFrame = requestAnimationFrame(() => {
      minimapFrame = 0;
      paintMinimap();
    });
  }

  function paintMinimap() {
    const p = proj();
    if (!p || !minimap || p.canvas?.minimap === false) return;
    const dpr = window.devicePixelRatio || 1;
    const w = 200, h = 132;
    if (minimap.width !== w * dpr) {
      minimap.width = w * dpr;
      minimap.height = h * dpr;
    }
    const ctx = minimap.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const b = contentBounds(p);
    if (!b) { st.minimapMap = null; return; }
    const pad = 8;
    const scale = Math.min((w - pad * 2) / Math.max(b.w, 1), (h - pad * 2) / Math.max(b.h, 1));
    const ox = pad - b.x * scale + (w - pad * 2 - b.w * scale) / 2;
    const oy = pad - b.y * scale + (h - pad * 2 - b.h * scale) / 2;
    st.minimapMap = { scale, ox, oy };

    // 场次
    const boxes = sceneBoxes(p);
    boxes.forEach((box, id) => {
      const scene = S.sceneById(p, id);
      ctx.fillStyle = hexA(scene?.color || "#8b5cf6", 0.16);
      ctx.strokeStyle = hexA(scene?.color || "#8b5cf6", 0.5);
      ctx.lineWidth = 1;
      roundRect(ctx, ox + box.x * scale, oy + box.y * scale, box.w * scale, box.h * scale, 3);
      ctx.fill();
      ctx.stroke();
    });

    // 节点
    p.shots.forEach((s) => {
      const selected = st.sel.has(s.id);
      ctx.fillStyle = selected ? "rgba(167,139,250,.95)" : "rgba(236,234,244,.42)";
      const x = ox + s.canvas.x * scale;
      const y = oy + s.canvas.y * scale;
      roundRect(ctx, x, y, Math.max(2, NODE_W * scale), Math.max(2, NODE_H * scale), 2);
      ctx.fill();
    });

    // 视口
    const vp = viewportSize();
    const c = canvasState();
    const vx = (-c.x / c.zoom) * scale + ox;
    const vy = (-c.y / c.zoom) * scale + oy;
    ctx.strokeStyle = "rgba(147,165,253,.9)";
    ctx.lineWidth = 1.2;
    ctx.strokeRect(vx, vy, (vp.w / c.zoom) * scale, (vp.h / c.zoom) * scale);
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function hexA(hex, a) {
    const v = String(hex).replace("#", "");
    const full = v.length === 3 ? v.split("").map((c) => c + c).join("") : v;
    const n = parseInt(full.slice(0, 6) || "8b5cf6", 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  minimap?.addEventListener("click", (e) => {
    const map = st.minimapMap;
    if (!map) return;
    const r = minimap.getBoundingClientRect();
    const mx = ((e.clientX - r.left) / r.width) * 200;
    const my = ((e.clientY - r.top) / r.height) * 132;
    const wx = (mx - map.ox) / map.scale;
    const wy = (my - map.oy) / map.scale;
    const c = canvasState();
    const vp = viewportSize();
    c.x = vp.w / 2 - wx * c.zoom;
    c.y = vp.h / 2 - wy * c.zoom;
    applyTransform();
    drawMinimap();
    S.persist();
  });

  // ---------------------------------------------------------------------------
  // 键盘
  // ---------------------------------------------------------------------------
  function isTyping(target) {
    return !!target?.closest?.("input,textarea,select,[contenteditable=true]");
  }

  window.addEventListener("keydown", (e) => {
    if (view.hidden) return;
    const onControl = !!e.target?.closest?.("button,a,[role=button]");
    if (e.code === "Space" && !isTyping(e.target) && !onControl) {
      st.space = true;
      viewport.classList.add("is-space");
      e.preventDefault();
      return;
    }
    if (isTyping(e.target)) return;

    const mod = e.ctrlKey || e.metaKey;

    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
    if (mod && e.key.toLowerCase() === "d") {
      e.preventDefault();
      if (st.sel.size) duplicateShots([...st.sel]);
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      st.sel = new Set(shots().map((s) => s.id));
      render();
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      if (st.selScene) {
        e.preventDefault();
        deleteScene(st.selScene);
      } else if (st.sel.size) {
        e.preventDefault();
        deleteShots([...st.sel]);
      }
      return;
    }
    if (e.key === "Escape") {
      // 弹窗自己有 Esc 处理，别顺手把画布选中也清了
      if (document.querySelector(".dialog-mask")) return;
      if (helpPop && !helpPop.hidden) {
        helpPop.hidden = true;
        helpBtn?.setAttribute("aria-expanded", "false");
        return;
      }
      // 最大化状态下 Esc 先退出全屏，再按一次才取消选中
      if (document.body.classList.contains("is-board-max")) {
        setMaximized(false);
        return;
      }
      st.sel.clear();
      st.selScene = null;
      st.inspectorId = null;
      render();
      return;
    }
    if (e.key.toLowerCase() === "f") {
      fit();
      return;
    }
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(1.18); return; }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.18); return; }
    if (e.key === "0") { e.preventDefault(); resetZoom(); return; }
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key) && st.sel.size) {
      e.preventDefault();
      const step = e.shiftKey ? GRID * 4 : GRID;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      pushHistory();
      st.sel.forEach((id) => {
        const s = findShot(id);
        if (s?.canvas) { s.canvas.x += dx; s.canvas.y += dy; }
      });
      S.persist();
      renderNodes(proj());
      renderScenes(proj());
      renderEdges(proj());
      drawMinimap();
    }
  });

  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") {
      st.space = false;
      viewport.classList.remove("is-space");
    }
  });

  function resetZoom() {
    const c = canvasState();
    c.zoom = 1;
    applyTransform();
    drawMinimap();
    S.persist();
  }

  // ---------------------------------------------------------------------------
  // 工具栏绑定
  // ---------------------------------------------------------------------------
  function setMaximized(on) {
    const next = !!on;
    document.body.classList.toggle("is-board-max", next);
    boardMaxBtn?.setAttribute("aria-pressed", String(next));
    if (boardMaxBtn) boardMaxBtn.title = next ? "退出最大化（Esc）" : "最大化画布";
    if (next && helpPop) {
      helpPop.hidden = true;
      helpBtn?.setAttribute("aria-expanded", "false");
    }
    // 视口尺寸变了，重算小地图和世界变换
    requestAnimationFrame(() => {
      applyTransform();
      drawMinimap();
    });
  }

  function toggleHelp(force) {
    if (!helpPop) return;
    const show = force ?? helpPop.hidden;
    helpPop.hidden = !show;
    helpBtn?.setAttribute("aria-expanded", String(show));
  }
  helpBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleHelp();
  });
  boardMaxBtn?.addEventListener("click", () => {
    setMaximized(!document.body.classList.contains("is-board-max"));
  });
  document.addEventListener("click", (e) => {
    if (!helpPop || helpPop.hidden) return;
    if (helpPop.contains(e.target) || helpBtn?.contains(e.target)) return;
    toggleHelp(false);
  });
  document.getElementById("boardAddShot")?.addEventListener("click", addShotAtCenter);
  document.getElementById("boardAddScene")?.addEventListener("click", createScene);
  document.getElementById("boardLayoutTimeline")?.addEventListener("click", layoutTimeline);
  document.getElementById("boardLayoutGrid")?.addEventListener("click", layoutGrid);
  document.getElementById("boardLayoutScenes")?.addEventListener("click", layoutScenes);
  document.getElementById("boardAnimatic")?.addEventListener("click", openAnimatic);
  document.getElementById("boardCsv")?.addEventListener("click", () => S.exportStoryboardCsv());
  document.getElementById("boardSheet")?.addEventListener("click", () => S.openStoryboardSheet());
  document.getElementById("boardZoomIn")?.addEventListener("click", () => zoomBy(1.18));
  document.getElementById("boardZoomOut")?.addEventListener("click", () => zoomBy(1 / 1.18));
  document.getElementById("boardZoomFit")?.addEventListener("click", () => fit());

  snapToggle?.addEventListener("change", () => {
    const c = canvasState();
    c.snap = snapToggle.checked;
    S.persist();
  });
  flowToggle?.addEventListener("change", () => {
    const p = proj();
    if (!p) return;
    canvasState().showFlow = flowToggle.checked;
    S.persist();
    renderEdges(p);
    toast(flowToggle.checked ? "已显示镜头顺序箭头" : "已隐藏镜头顺序箭头（镜头顺序不变）", "info", 2200);
  });
  cameraInjectToggle?.addEventListener("change", () => {
    const p = proj();
    if (!p) return;
    p.cameraInject = cameraInjectToggle.checked;
    S.persist();
    st.promptRefresh?.();
    toast(p.cameraInject ? "已开启镜头语言注入" : "已关闭镜头语言注入，只发画面描述", "info", 2400);
  });
  gridToggle?.addEventListener("change", () => {
    const c = canvasState();
    c.grid = gridToggle.checked;
    viewport.classList.toggle("is-grid", c.grid);
    S.persist();
  });

  projectSelect?.addEventListener("change", () => {
    S.setCurrent(projectSelect.value);
    st.sel.clear();
    st.inspectorId = null;
    st.selScene = null;
    render();
  });

  // ---------------------------------------------------------------------------
  // 尺寸变化
  // ---------------------------------------------------------------------------
  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    if (view.hidden) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      applyTransform();
      drawMinimap();
    }, 160);
  });

  // ---------------------------------------------------------------------------
  // 对外
  // ---------------------------------------------------------------------------
  function refresh() {
    const p = proj();
    if (!p) return;
    if (boardMaxBtn) {
      const on = document.body.classList.contains("is-board-max");
      boardMaxBtn.setAttribute("aria-pressed", String(on));
      boardMaxBtn.title = on ? "退出最大化（Esc）" : "最大化画布";
    }
    if (helpPop && !helpPop.hidden) {
      helpPop.hidden = true;
      helpBtn?.setAttribute("aria-expanded", "false");
    }
    render();
    // 首次进入 / 换了设备或窗口尺寸导致镜头看不见时自动适应画面；
    // 其余情况保留用户自己的视图，不要每次切回来都把镜头拉回去。
    if (!view.hidden && (!p.boardSeen || !contentVisible(p))) {
      requestAnimationFrame(() => {
        // 首次进入长剧集时不要「缩放到能看见全部」——120 镜会缩到 16%，
        // 满屏小方块什么也读不出来；改为停在第一镜附近的可读缩放。
        if (!p.boardSeen && p.shots.length > 24) {
          centerOn(p.shots[0], 0.62);
        } else {
          fit(false);
        }
        p.boardSeen = true;
        S.persist();
      });
    }
    requestAnimationFrame(drawMinimap);
  }

  function contentVisible(p) {
    const b = contentBounds(p);
    if (!b) return true;
    const c = canvasState();
    const vp = viewportSize();
    if (!vp.w || !vp.h) return true;
    const vx1 = -c.x / c.zoom;
    const vy1 = -c.y / c.zoom;
    const vx2 = (vp.w - c.x) / c.zoom;
    const vy2 = (vp.h - c.y) / c.zoom;
    const ix = Math.max(0, Math.min(b.x + b.w, vx2) - Math.max(b.x, vx1));
    const iy = Math.max(0, Math.min(b.y + b.h, vy2) - Math.max(b.y, vy1));
    return (ix * iy) / Math.max(1, b.w * b.h) > 0.3;
  }

  window.CineBoard = {
    refresh,
    focusShot: (id) => {
      const shot = findShot(id);
      if (shot) { selectOnly(id); st.inspectorId = id; render(); centerOn(shot); }
    },
  };

  // 角色库变动后，若画布可见则刷新（角色 chips 依赖角色库）
  if (window.CineCast?.onChange) {
    CineCast.onChange(() => { if (!view.hidden) { renderNodes(proj()); if (!inspector.hidden) renderInspector(); } });
  }

  // 初次挂载时如果画布是当前视图（例如直接刷新到 #board），补一次渲染
  if (!view.hidden) refresh();
})();
