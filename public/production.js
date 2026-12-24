/* Local production workflow: durable jobs → selected assets → editable timeline → delivery. */
"use strict";
(function () {
  const root = document.getElementById("productionView");
  let assets = [],
    jobList = [],
    timelines = [],
    config = {},
    activeTab = "edit",
    timelineVersion = 0,
    selectedClip = -1,
    dirty = false,
    refreshing = false;
  let timeline = {
    id: crypto.randomUUID(),
    schemaVersion: 1,
    name: "我的成片",
    width: 720,
    height: 1280,
    fps: 25,
    clips: [],
    audioTracks: [],
    subtitles: [],
    originalAudio: true,
    burnSubtitles: true,
  };
  try {
    const draft = JSON.parse(
      localStorage.getItem("cine.timeline.draft") || "null",
    );
    if (draft?.timeline) {
      timeline = draft.timeline;
      timelineVersion = draft.version || 0;
      dirty = true;
    }
  } catch {}
  const labels = {
    queued: "等待提交",
    preparing: "准备素材",
    submitting: "提交中",
    submission_unknown: "待对账",
    running: "生成中",
    provider_succeeded: "生成完成",
    archiving: "素材入库",
    archive_retry: "入库待重试",
    rendering: "导出中",
    ready: "已完成",
    failed: "失败",
    cancelled: "已取消",
    needs_review: "待处理",
  };
  const node = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const button = (text, handler, cls = "mini-btn") => {
    const b = node("button", cls, text);
    b.type = "button";
    b.onclick = async () => {
      b.disabled = true;
      try {
        await handler();
      } catch (e) {
        toast(e.message, "err", 6000);
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  async function api(url, body, method) {
    const r = await fetch(
      url,
      body !== undefined
        ? {
            method: method || "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `请求失败 HTTP ${r.status}`);
    return d;
  }
  function asset(id) {
    return assets.find((a) => a.id === id);
  }
  function duration() {
    return timeline.clips.reduce(
      (n, c) => n + Number(c.sourceOut) - Number(c.sourceIn || 0),
      0,
    );
  }
  function saveDraft() {
    dirty = true;
    try {
      localStorage.setItem(
        "cine.timeline.draft",
        JSON.stringify({ timeline, version: timelineVersion }),
      );
    } catch {
      toast("剪辑草稿缓存空间不足，请立即保存工程", "err");
    }
  }
  function input(value, onChange, type = "text", attrs = {}) {
    const e = node("input", "production-input");
    e.type = type;
    e.value = value ?? "";
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.onchange = () => onChange(type === "number" ? Number(e.value) : e.value);
    return e;
  }
  function field(label, control) {
    const e = node("label", "production-field");
    e.append(node("span", "production-label", label), control);
    return e;
  }
  function select(values, value, onChange) {
    const e = node("select", "production-input");
    values.forEach(([v, label]) => {
      const o = node("option", "", label);
      o.value = v;
      e.append(o);
    });
    e.value = value;
    e.onchange = () => onChange(e.value);
    return e;
  }
  function empty(message) {
    return node("p", "production-empty", message);
  }
  function checkbox(label, value, onChange) {
    const e = node("label", "production-check");
    const c = document.createElement("input");
    c.type = "checkbox";
    c.checked = value;
    c.onchange = () => onChange(c.checked);
    e.append(c, document.createTextNode(label));
    return e;
  }
  function download(text, name, type = "application/json") {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  let restoredSavedTimeline = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const [a, j, t, c] = await Promise.all([
        api("/api/assets?limit=1000"),
        api("/api/jobs?limit=500"),
        api("/api/timelines"),
        api("/api/production/settings"),
      ]);
      assets = a.assets;
      jobList = j.jobs;
      timelines = t.timelines;
      config = c;
      if (!restoredSavedTimeline) {
        restoredSavedTimeline = true;
        if (!dirty) {
          const previous = timelines.find(
            (row) => row.id === localStorage.getItem("cine.timeline.last"),
          );
          if (previous) {
            timeline = structuredClone(previous.value);
            timelineVersion = previous.version;
          }
        }
      }
      render();
    } catch (e) {
      toast(e.message, "err");
    } finally {
      refreshing = false;
    }
  }
  function render() {
    root.replaceChildren();
    const hero = node("div", "production-hero");
    const intro = node("div");
    intro.append(
      node("p", "production-eyebrow", "CINESTUDIO / POST PRODUCTION"),
      node("h1", "production-title", "让镜头成为作品"),
      node(
        "p",
        "production-subtitle",
        "管理后台任务，挑选画面，编排声音与字幕，导出完整成片。",
      ),
    );
    const stats = node("div", "production-stats");
    [
      [assets.filter((a) => a.kind === "video").length, "视频素材"],
      [
        jobList.filter(
          (j) => !["ready", "failed", "cancelled"].includes(j.status),
        ).length,
        "待完成任务",
      ],
      [timelines.length, "剪辑工程"],
    ].forEach(([n, t]) => {
      const e = node("div");
      e.append(node("strong", "", n), node("span", "", t));
      stats.append(e);
    });
    hero.append(intro, stats);
    root.append(hero);
    const nav = node("div", "production-nav");
    [
      ["edit", "剪辑与导出"],
      ["assets", "素材库"],
      ["jobs", "后台任务"],
      ["speech", "配音"],
      ["manage", "工程与设置"],
    ].forEach(([id, label]) =>
      nav.append(
        button(
          label,
          () => {
            activeTab = id;
            render();
          },
          "production-tab" + (activeTab === id ? " is-active" : ""),
        ),
      ),
    );
    nav.append(button("刷新", refresh));
    root.append(nav);
    const content = node("div", "production-content");
    root.append(content);
    ({
      edit: renderEditor,
      assets: renderAssets,
      jobs: renderJobs,
      speech: renderSpeech,
      manage: renderManage,
    })[activeTab](content);
  }
  function renderEditor(container) {
    const bar = node("div", "production-toolbar");
    bar.append(
      field(
        "工程名称",
        input(timeline.name, (v) => {
          timeline.name = v;
          saveDraft();
        }),
      ),
      field(
        "导出规格",
        select(
          [
            ["720x1280", "竖屏 · 720 × 1280"],
            ["1280x720", "横屏 · 1280 × 720"],
            ["1080x1920", "竖屏 · 1080 × 1920"],
            ["1920x1080", "横屏 · 1920 × 1080"],
            ["720x720", "方形 · 720 × 720"],
          ],
          `${timeline.width}x${timeline.height}`,
          (v) => {
            [timeline.width, timeline.height] = v.split("x").map(Number);
            saveDraft();
            render();
          },
        ),
      ),
      field(
        "帧率",
        select(
          [
            ["24", "24 fps"],
            ["25", "25 fps"],
            ["30", "30 fps"],
          ],
          String(timeline.fps),
          (v) => {
            timeline.fps = Number(v);
            saveDraft();
          },
        ),
      ),
    );
    const save = async () => {
      const data = await api(
        "/api/timelines/" + timeline.id,
        { timeline, version: timelineVersion },
        "PUT",
      );
      timelineVersion = data.version;
      localStorage.setItem("cine.timeline.last", timeline.id);
      dirty = false;
      localStorage.removeItem("cine.timeline.draft");
      toast("剪辑工程已保存 · 版本 " + timelineVersion, "ok");
      await refresh();
    };
    bar.append(
      button(dirty ? "保存修改" : "保存工程", save, "btn btn--ghost"),
      button(
        "导出成片",
        async () => {
          const r = await fetch("/api/renders", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: JSON.stringify({ timeline }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error);
          activeTab = "jobs";
          toast("成片已进入后台导出，可以继续编辑", "ok");
          await refresh();
        },
        "btn btn--primary",
      ),
    );
    container.append(bar);
    const grid = node("div", "production-edit-grid");
    const monitor = node("section", "production-panel production-monitor");
    monitor.append(node("h2", "production-heading", "片段预览"));
    const preview = node("video", "production-preview");
    preview.controls = true;
    preview.preload = "auto";
    const selected = timeline.clips[selectedClip] || timeline.clips[0];
    const current = selected && asset(selected.assetId);
    if (current) {
      preview.src = current.localUrl;
      preview.addEventListener("loadedmetadata", () => {
        preview.currentTime = Number(selected.sourceIn) || 0;
      });
      preview.addEventListener("timeupdate", () => {
        if (
          preview.currentTime >= Number(selected.sourceOut) &&
          !preview.paused
        )
          preview.pause();
      });
    }
    monitor.append(
      preview,
      node(
        "p",
        "production-help",
        "预览所选片段的裁切范围；配音、字幕与整集拼接以导出成片为准。",
      ),
    );
    const controls = node("div", "production-inline");
    controls.append(
      checkbox("保留视频原声", timeline.originalAudio, (v) => {
        timeline.originalAudio = v;
        saveDraft();
      }),
      checkbox("烧录字幕", timeline.burnSubtitles, (v) => {
        timeline.burnSubtitles = v;
        saveDraft();
      }),
    );
    monitor.append(controls);
    const clipPanel = node("section", "production-panel");
    const head = node("div", "production-section-head");
    head.append(
      node("h2", "production-heading", "画面编排"),
      node("span", "production-duration", duration().toFixed(2) + " 秒"),
    );
    clipPanel.append(head);
    const add = node("div", "production-inline");
    let addId = assets.find((a) => a.kind === "video")?.id || "";
    const sel = select(
      assets.filter((a) => a.kind === "video").map((a) => [a.id, a.name]),
      addId,
      (v) => (addId = v),
    );
    sel.setAttribute("aria-label", "选择视频素材");
    add.append(
      sel,
      button("加入镜头", () => {
        const a = asset(addId);
        if (!a) throw new Error("请先上传或生成视频");
        timeline.clips.push({
          assetId: a.id,
          sourceIn: 0,
          sourceOut: a.duration,
        });
        selectedClip = timeline.clips.length - 1;
        saveDraft();
        render();
      }),
    );
    clipPanel.append(add);
    const projectsNow = typeof projects !== "undefined" ? projects : [];
    let projectId = timeline.projectId || projectsNow[0]?.id || "";
    const fromProject = node("div", "production-inline");
    fromProject.append(
      select(
        projectsNow.map((p) => [p.id, p.name]),
        projectId,
        (v) => (projectId = v),
      ),
      button("加入已选分镜", async () => {
        const p = projectsNow.find((p) => p.id === projectId);
        if (!p) throw new Error("没有可用项目");
        let added = 0;
        for (const shot of p.shots) {
          const j = jobList.find(
            (j) =>
              j.id === (shot.selectedTakeId || shot.task?.videoId) &&
              j.status === "ready",
          );
          const a = j?.result
            ? asset(j.result.id)
            : assets.find((a) => a.localUrl === shot.task?.localUrl);
          if (!a) continue;
          timeline.clips.push({
            assetId: a.id,
            takeId: j?.id,
            sourceIn: 0,
            sourceOut: Math.min(
              a.duration,
              Number(shot._src?.rawSec) || a.duration,
            ),
          });
          added++;
        }
        if (!added)
          throw new Error("该项目还没有可用的已选分镜；历史视频可先扫描入库");
        timeline.projectId = p.id;
        timeline.name = p.name;
        saveDraft();
        render();
        toast(`已加入 ${added} 个镜头；未完成镜头未加入`, "ok");
      }),
    );
    clipPanel.append(fromProject);
    if (!timeline.clips.length)
      clipPanel.append(empty("先从视频素材或已生成分镜加入镜头。"));
    timeline.clips.forEach((c, i) => {
      const a = asset(c.assetId),
        row = node(
          "div",
          "production-clip" + (i === selectedClip ? " is-selected" : ""),
        );
      const title = button(
        String(i + 1).padStart(2, "0") + "  " + (a?.name || "素材缺失"),
        () => {
          selectedClip = i;
          render();
        },
        "production-clip-title",
      );
      const range = node("div", "production-inline");
      range.append(
        field(
          "入点 / 秒",
          input(
            c.sourceIn,
            (v) => {
              c.sourceIn = v;
              saveDraft();
              render();
            },
            "number",
            { min: 0, step: 0.04 },
          ),
        ),
        field(
          "出点 / 秒",
          input(
            c.sourceOut,
            (v) => {
              c.sourceOut = v;
              saveDraft();
              render();
            },
            "number",
            { min: 0, step: 0.04 },
          ),
        ),
        button("↑", () => {
          if (i) {
            [timeline.clips[i - 1], timeline.clips[i]] = [
              c,
              timeline.clips[i - 1],
            ];
            selectedClip = i - 1;
            saveDraft();
            render();
          }
        }),
        button("↓", () => {
          if (i < timeline.clips.length - 1) {
            [timeline.clips[i + 1], timeline.clips[i]] = [
              c,
              timeline.clips[i + 1],
            ];
            selectedClip = i + 1;
            saveDraft();
            render();
          }
        }),
        button("移除", () => {
          timeline.clips.splice(i, 1);
          saveDraft();
          render();
        }),
      );
      row.append(title, range);
      clipPanel.append(row);
    });
    grid.append(monitor, clipPanel);
    container.append(grid);
    const lower = node("div", "production-edit-grid");
    const sound = node("section", "production-panel");
    sound.append(node("h2", "production-heading", "配音与音乐"));
    let audioId = assets.find((a) => a.kind === "audio")?.id || "";
    const audioAdd = node("div", "production-inline");
    audioAdd.append(
      select(
        assets.filter((a) => a.kind === "audio").map((a) => [a.id, a.name]),
        audioId,
        (v) => (audioId = v),
      ),
      button("加入音轨", () => {
        if (!audioId) throw new Error("请上传音频或生成配音");
        timeline.audioTracks.push({ assetId: audioId, start: 0, volume: 1 });
        saveDraft();
        render();
      }),
    );
    sound.append(audioAdd);
    timeline.audioTracks.forEach((a, i) => {
      const row = node("div", "production-audio-row");
      row.append(
        node("strong", "", asset(a.assetId)?.name || "素材缺失"),
        field(
          "起始 / 秒",
          input(
            a.start,
            (v) => {
              a.start = v;
              saveDraft();
            },
            "number",
            { min: 0, step: 0.1 },
          ),
        ),
        field(
          "音量",
          input(
            a.volume,
            (v) => {
              a.volume = v;
              saveDraft();
            },
            "number",
            { min: 0, max: 2, step: 0.1 },
          ),
        ),
        button("移除", () => {
          timeline.audioTracks.splice(i, 1);
          saveDraft();
          render();
        }),
      );
      sound.append(row);
    });
    if (!timeline.audioTracks.length)
      sound.append(empty("上传对白或背景音乐，或在配音页生成声音。"));
    const subs = node("section", "production-panel");
    subs.append(node("h2", "production-heading", "字幕时间轴"));
    subs.append(
      node(
        "p",
        "production-help",
        "逐条校对字幕的时间和文字。可导入 SRT；配音生成不会伪造词级时间。",
      ),
    );
    const subActions = node("div", "production-inline");
    subActions.append(
      button("添加字幕", () => {
        timeline.subtitles.push({
          start: 0,
          end: Math.min(3, duration() || 3),
          text: "",
        });
        saveDraft();
        render();
      }),
      button("导入 SRT", () =>
        pickFile(".srt", async (file) => {
          timeline.subtitles = parseSrt(await file.text());
          saveDraft();
          render();
        }),
      ),
      button("导出 SRT", () =>
        download(srt(timeline.subtitles), "captions.srt", "text/plain"),
      ),
    );
    subs.append(subActions);
    timeline.subtitles.forEach((c, i) => {
      const row = node("div", "production-subtitle-row");
      const text = node("textarea", "production-input");
      text.value = c.text;
      text.rows = 2;
      text.setAttribute("aria-label", "字幕文字");
      text.onchange = () => {
        c.text = text.value;
        saveDraft();
      };
      row.append(
        input(
          c.start,
          (v) => {
            c.start = v;
            saveDraft();
          },
          "number",
          { min: 0, step: 0.01, "aria-label": "字幕开始秒" },
        ),
        input(
          c.end,
          (v) => {
            c.end = v;
            saveDraft();
          },
          "number",
          { min: 0, step: 0.01, "aria-label": "字幕结束秒" },
        ),
        text,
        button("移除", () => {
          timeline.subtitles.splice(i, 1);
          saveDraft();
          render();
        }),
      );
      subs.append(row);
    });
    lower.append(sound, subs);
    container.append(lower);
  }
  function pickFile(accept, handler, multiple = false) {
    const e = document.createElement("input");
    e.type = "file";
    e.accept = accept;
    e.multiple = multiple;
    e.onchange = async () => {
      try {
        for (const f of e.files) await handler(f);
      } catch (err) {
        toast(err.message, "err", 7000);
      }
    };
    e.click();
  }
  function parseSrt(text) {
    const blocks = text
      .replace(/\r/g, "")
      .trim()
      .split(/\n\s*\n/);
    const time = (s) => {
      const m = /^(\d+):(\d{2}):(\d{2})[,.](\d{3})$/.exec(s);
      if (!m) throw new Error("SRT 时间格式无效");
      return (
        Number(m[1]) * 3600 +
        Number(m[2]) * 60 +
        Number(m[3]) +
        Number(m[4]) / 1000
      );
    };
    return blocks.map((b) => {
      const lines = b.split("\n");
      const index = lines.findIndex((l) => l.includes("-->"));
      if (index < 0) throw new Error("SRT 缺少时间轴");
      const [a, z] = lines[index].split(/\s*-->\s*/);
      return {
        start: time(a.trim()),
        end: time(z.trim()),
        text: lines.slice(index + 1).join("\n"),
      };
    });
  }
  function srt(cues) {
    const t = (s) => {
      const ms = Math.round(s * 1000);
      return `${String(Math.floor(ms / 3600000)).padStart(2, "0")}:${String(Math.floor(ms / 60000) % 60).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
    };
    return cues
      .map((c, i) => `${i + 1}\n${t(c.start)} --> ${t(c.end)}\n${c.text}\n`)
      .join("\n");
  }
  async function upload(file) {
    const form = new FormData();
    form.append("file", file);
    const r = await fetch("/api/assets/upload", { method: "POST", body: form });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error);
    toast("素材已入库：" + file.name, "ok");
    await refresh();
    return d;
  }
  function renderAssets(container) {
    const bar = node("div", "production-toolbar");
    bar.append(
      button(
        "上传视频 / 音频 / 图片",
        () => pickFile("video/*,audio/*,image/*", upload, true),
        "btn btn--primary",
      ),
      button("扫描历史媒体", async () => {
        const d = await api("/api/assets/scan", {});
        toast(
          `新增 ${d.added} 项素材，${d.errors.length} 项未通过校验`,
          d.errors.length ? "info" : "ok",
          5000,
        );
        await refresh();
      }),
    );
    const search = input("", (v) => show(v), "search", {
      placeholder: "按名称查找素材",
      "aria-label": "搜索素材",
    });
    bar.append(search);
    container.append(bar);
    const grid = node("div", "production-asset-grid");
    container.append(grid);
    const show = (q) => {
      grid.replaceChildren();
      const list = assets.filter(
        (a) => !q || a.name.toLowerCase().includes(q.toLowerCase()),
      );
      if (!list.length)
        grid.append(empty("素材库为空，上传素材或完成一次生成后即可使用。"));
      list.forEach((a) => {
        const card = node("article", "production-asset");
        if (a.kind === "image") {
          const image = node("img");
          image.src = a.localUrl;
          image.alt = a.name;
          image.loading = "lazy";
          card.append(image);
        } else if (a.kind === "video") {
          const v = node("video");
          v.src = a.localUrl;
          v.controls = true;
          v.preload = "metadata";
          card.append(v);
        } else {
          const v = node("audio");
          v.src = a.localUrl;
          v.controls = true;
          v.preload = "metadata";
          card.append(v);
        }
        card.append(
          node("h3", "", a.name),
          node(
            "p",
            "production-help",
            `${a.kind} · ${(a.bytes / 1024 / 1024).toFixed(1)} MB${a.duration ? " · " + a.duration.toFixed(2) + " 秒" : ""}`,
          ),
        );
        const actions = node("div", "production-inline");
        const dl = node("a", "mini-btn", "下载");
        dl.href = a.localUrl;
        dl.download = a.name;
        actions.append(dl);
        if (a.kind === "video")
          actions.append(
            button("加入剪辑", () => {
              timeline.clips.push({
                assetId: a.id,
                sourceIn: 0,
                sourceOut: a.duration,
              });
              saveDraft();
              activeTab = "edit";
              render();
            }),
          );
        if (a.kind === "audio")
          actions.append(
            button("加入音轨", () => {
              timeline.audioTracks.push({ assetId: a.id, start: 0, volume: 1 });
              saveDraft();
              activeTab = "edit";
              render();
            }),
          );
        if (a.kind === "image")
          actions.append(
            button("绑定分镜首帧", () => bindImage(a)),
            button("绑定角色参考", () => bindCharacter(a)),
          );
        card.append(actions);
        grid.append(card);
      });
    };
    show("");
  }
  function modal(title) {
    const backdrop = node("div", "production-modal");
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    const panel = node("section", "production-panel");
    const head = node("div", "production-section-head");
    head.append(
      node("h2", "production-heading", title),
      button("关闭", () => backdrop.remove()),
    );
    panel.append(head);
    backdrop.append(panel);
    document.body.append(backdrop);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.remove();
    });
    return { panel, close: () => backdrop.remove() };
  }
  function bindImage(a) {
    const m = modal("选择分镜 · " + a.name);
    const list = typeof projects !== "undefined" ? projects : [];
    let pid = list[0]?.id || "";
    const shotsBox = node("div");
    const show = () => {
      shotsBox.replaceChildren();
      const p = list.find((p) => p.id === pid);
      if (!p) return;
      for (const [i, s] of p.shots.entries())
        shotsBox.append(
          button(
            `${i + 1}. ${s.scene || s.description.slice(0, 25)}`,
            async () => {
              s.refImage = {
                url: a.localUrl,
                localUrl: a.localUrl,
                assetId: a.id,
                name: a.name,
              };
              s.mode = "image";
              saveProjects();
              await CineStore.flush();
              toast("已绑定首帧", "ok");
              m.close();
              if (!sbView.hidden) renderStoryboard();
            },
          ),
        );
    };
    m.panel.append(
      select(
        list.map((p) => [p.id, p.name]),
        pid,
        (v) => {
          pid = v;
          show();
        },
      ),
      shotsBox,
    );
    show();
  }
  function bindCharacter(a) {
    const m = modal("选择角色 · " + a.name);
    const chars = CineCast.all();
    if (!chars.length) m.panel.append(empty("请先在角色库建档。"));
    for (const c of chars)
      m.panel.append(
        button(c.name, async () => {
          const refs = [
            ...(c.refs || []),
            {
              id: crypto.randomUUID(),
              url: a.localUrl,
              localUrl: a.localUrl,
              assetId: a.id,
              name: a.name,
              primary: !c.refs?.length,
            },
          ];
          const result = await saveCharacter({ ...c, refs });
          if (!result) throw new Error("角色保存失败");
          m.close();
          toast("已绑定角色参考图", "ok");
        }),
      );
  }
  function renderJobs(container) {
    const top = node("div", "production-toolbar");
    top.append(
      node(
        "p",
        "production-help",
        "任务由后台持续处理。恢复查询不会重新创建付费任务；待对账任务需填写供应商任务 ID。",
      ),
      button("刷新任务", refresh),
    );
    container.append(top);
    if (!jobList.length)
      container.append(
        empty("尚无后台任务。提交视频、图片、配音或导出后，会显示在这里。"),
      );
    for (const job of jobList) {
      const row = node("article", "production-job");
      const main = node("div", "production-job-main");
      main.append(
        node(
          "span",
          "production-job-state state-" + job.status,
          job.paused ? "已暂停" : labels[job.status] || job.status,
        ),
        node(
          "strong",
          "",
          job.context?.projectName ||
            job.payload?.name ||
            job.payload?.prompt?.slice(0, 65) ||
            job.payload?.text?.slice(0, 65) ||
            job.id,
        ),
        node(
          "small",
          "",
          `${job.kind} · ${new Date(job.createdAt).toLocaleString()} · ${job.estimatedCents == null ? "费用待核对" : "预计 ¥" + (job.estimatedCents / 100).toFixed(2)}`,
        ),
      );
      if (job.error) main.append(node("p", "production-job-error", job.error));
      if (job.providerId)
        main.append(
          node("code", "production-help", "供应商 ID：" + job.providerId),
        );
      const actions = node("div", "production-job-actions");
      if (job.status === "queued") {
        actions.append(
          button(job.paused ? "恢复排队" : "暂停", async () => {
            await api(
              `/api/jobs/${job.id}/${job.paused ? "resume" : "pause"}`,
              {},
            );
            await refresh();
          }),
          button("取消排队", async () => {
            await api(`/api/jobs/${job.id}/cancel`, {});
            await refresh();
          }),
        );
      }
      if (["running", "archive_retry", "failed"].includes(job.status))
        actions.append(
          button("恢复原任务", async () => {
            await api(`/api/jobs/${job.id}/reconcile`, {});
            await refresh();
          }),
        );
      if (job.status === "submission_unknown" && job.kind === "video")
        actions.append(
          button("关联供应商任务", async () => {
            const id = await openDialog({
              title: "关联已有供应商任务",
              message:
                "先在供应商平台确认对应任务，再填写任务 ID。此操作只恢复查询，不重新提交。",
              hasInput: true,
              inputLabel: "供应商任务 ID",
              confirmText: "恢复查询",
            });
            if (id) {
              await api(`/api/jobs/${job.id}/reconcile`, {
                providerId: id.trim(),
              });
              await refresh();
            }
          }),
        );
      if (job.result) {
        const link = node("a", "mini-btn", "下载结果");
        link.href = job.result.localUrl;
        link.download = job.result.name;
        actions.append(link);
        if (job.kind === "video" && job.context?.shotId)
          actions.append(
            button("选为当前镜头", async () => {
              const p = projects.find((p) => p.id === job.context.projectId),
                s = p?.shots.find((s) => s.id === job.context.shotId);
              if (!s) throw new Error("原镜头已移除，素材仍保留");
              if (s.task) {
                s.takes ||= [];
                if (!s.takes.some((t) => t.videoId === s.task.videoId))
                  s.takes.push({ ...s.task });
              }
              s.selectedTakeId = job.id;
              s.task = {
                videoId: job.id,
                jobId: job.id,
                status: "completed",
                progress: 100,
                url: job.result.sourceUrl || job.result.localUrl,
                localUrl: job.result.localUrl,
                assetId: job.result.id,
                request: job.payload,
                createdAt: job.createdAt,
              };
              saveProjects();
              await CineStore.flush();
              toast("已更新镜头选片", "ok");
            }),
          );
        if (job.result.subtitleUrl) {
          const sub = node("a", "mini-btn", "字幕 SRT");
          sub.href = job.result.subtitleUrl;
          sub.download = "captions.srt";
          actions.append(sub);
        }
        if (job.kind === "render") {
          const v = node("video", "production-result");
          v.controls = true;
          v.preload = "metadata";
          v.src = job.result.localUrl;
          main.append(v);
        }
      }
      row.append(main, actions);
      container.append(row);
    }
  }
  function renderSpeech(container) {
    const grid = node("div", "production-edit-grid"),
      panel = node("section", "production-panel");
    panel.append(
      node("h2", "production-heading", "角色配音"),
      node(
        "p",
        "production-help",
        config.speechConfigured
          ? "使用已配置的 Azure Speech 生成配音。语音时长以实际输出为准。"
          : "尚未配置语音服务。可以上传已有配音，或在工程与设置中配置 Azure Speech。",
      ),
    );
    let characterId = "",
      voice = config.speechVoice || "zh-CN-XiaoxiaoNeural";
    const charSelect = select(
      [["", "旁白"], ...CineCast.all().map((c) => [c.id, c.name])],
      characterId,
      (v) => {
        characterId = v;
        const c = CineCast.all().find((c) => c.id === v);
        if (c?.voice) {
          voice = c.voice;
          voiceInput.value = voice;
        }
      },
    );
    const voiceInput = input(voice, (v) => (voice = v));
    const text = node("textarea", "production-input production-script");
    text.placeholder = "输入角色台词或旁白，可一次生成一段后加入时间线。";
    text.maxLength = 3000;
    panel.append(
      field("角色", charSelect),
      field("音色名称", voiceInput),
      field("台词 / 旁白", text),
    );
    const actions = node("div", "production-inline");
    actions.append(
      button(
        "生成配音",
        async () => {
          const r = await fetch("/api/speech", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": crypto.randomUUID(),
            },
            body: JSON.stringify({ text: text.value, voice, characterId }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error);
          if (characterId) {
            const c = CineCast.all().find((c) => c.id === characterId);
            await saveCharacter({ ...c, voice });
          }
          activeTab = "jobs";
          await refresh();
        },
        "btn btn--primary",
      ),
      button("上传已有配音", () => pickFile("audio/*", upload)),
    );
    panel.append(actions);
    const side = node("section", "production-panel");
    side.append(node("h2", "production-heading", "声音素材"));
    for (const a of assets.filter((a) => a.kind === "audio")) {
      const row = node("div", "production-speech-asset");
      const audio = node("audio");
      audio.src = a.localUrl;
      audio.controls = true;
      audio.preload = "metadata";
      row.append(
        node("strong", "", a.name),
        audio,
        button("加入当前剪辑", () => {
          timeline.audioTracks.push({ assetId: a.id, start: 0, volume: 1 });
          saveDraft();
          activeTab = "edit";
          render();
        }),
      );
      side.append(row);
    }
    grid.append(panel, side);
    container.append(grid);
  }
  function renderManage(container) {
    const grid = node("div", "production-edit-grid");
    const panel = node("section", "production-panel");
    panel.append(node("h2", "production-heading", "剪辑工程"));
    panel.append(
      button("新建剪辑工程", () => {
        if (dirty && !confirm("当前剪辑有未保存修改，确定新建？")) return;
        timeline = {
          id: crypto.randomUUID(),
          name: "新的成片",
          width: 720,
          height: 1280,
          fps: 25,
          clips: [],
          audioTracks: [],
          subtitles: [],
          originalAudio: true,
          burnSubtitles: true,
        };
        timelineVersion = 0;
        saveDraft();
        activeTab = "edit";
        render();
      }),
    );
    for (const t of timelines) {
      const row = node("div", "production-inline");
      row.append(
        node(
          "span",
          "",
          `${t.value.name} · v${t.version} · ${t.value.clips.length} 镜`,
        ),
        button("打开", () => {
          if (dirty && !confirm("当前剪辑有未保存修改，确定打开其他工程？"))
            return;
          timeline = structuredClone(t.value);
          timelineVersion = t.version;
          localStorage.setItem("cine.timeline.last", timeline.id);
          dirty = false;
          localStorage.removeItem("cine.timeline.draft");
          activeTab = "edit";
          render();
        }),
        button("导出工程 JSON", () =>
          download(JSON.stringify(t.value, null, 2), "timeline.json"),
        ),
      );
      panel.append(row);
    }
    panel.append(
      button("导入剪辑工程 JSON", () =>
        pickFile(".json", async (f) => {
          const d = JSON.parse(await f.text());
          if (!Array.isArray(d.clips)) throw new Error("缺少 clips");
          timeline = { ...d, id: crypto.randomUUID() };
          timelineVersion = 0;
          saveDraft();
          activeTab = "edit";
          render();
        }),
      ),
    );
    panel.append(node("h2", "production-heading", "剧本与数据"));
    panel.append(
      button("批量导入分镜 JSON", () =>
        pickFile(
          ".json",
          async (file) => {
            const data = JSON.parse(await file.text());
            const incoming = Array.isArray(data)
              ? data
              : data.project
                ? [data.project]
                : [data];
            for (const d of incoming) {
              if (!Array.isArray(d.shots)) throw new Error("文件缺少 shots");
              const p = newProject(d.name || file.name);
              p.shots = d.shots.map((s) => normalizeShot({ ...s, id: uid() }));
              p.size = d.size === "960P" ? "1080P" : d.size || "720P";
              p.aspect_ratio = d.aspect_ratio || "9:16";
              projects.push(p);
            }
            saveProjects();
            await CineStore.flush();
            renderProjectSelect();
            toast("已导入 " + incoming.length + " 个剧本", "ok");
          },
          true,
        ),
      ),
    );
    panel.append(
      button("解析分镜 DOCX", () =>
        pickFile(".docx", async (file) => {
          const form = new FormData();
          form.append("file", file);
          toast("正在解析剧本…", "info");
          const r = await fetch("/api/imports/storyboard", {
            method: "POST",
            body: form,
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error);
          const shots = d.projects.reduce((n, p) => n + p.shots.length, 0);
          const ok = await openDialog({
            title: "确认导入解析结果",
            message: `识别到 ${d.projects.length} 集、${shots} 条生成镜头。导入后请在分镜页校对，不会自动开始付费生成。`,
            confirmText: "导入分镜",
          });
          if (ok) {
            d.projects.forEach((p) =>
              projects.push({
                ...newProject(p.name),
                size: p.size,
                aspect_ratio: p.aspect_ratio,
                shots: p.shots.map(normalizeShot),
              }),
            );
            saveProjects();
            await CineStore.flush();
            renderProjectSelect();
            toast("已导入，请校对分镜", "ok");
          }
        }),
      ),
    );
    panel.append(
      button("备份数据库", async () => {
        const d = await api("/api/backups", {});
        toast(d.note, "ok", 8000);
      }),
      button("回收站", async () => {
        const d = await api("/api/trash");
        const m = modal("回收站");
        if (!d.items.length) m.panel.append(empty("回收站为空"));
        for (const item of d.items)
          m.panel.append(
            button(
              (item.value.name || item.value.prompt || item.id).slice(0, 60) +
                " · 恢复",
              async () => {
                await api("/api/trash/restore", {
                  collection: item.collection,
                  id: item.id,
                  version: item.version,
                });
                toast("已恢复，刷新页面加载完整记录", "ok");
                m.close();
              },
            ),
          );
      }),
    );
    panel.append(
      button("查找未保存草稿", () => {
        const drafts = CineStore.drafts();
        const m = modal("其他页面的未保存草稿");
        if (!drafts.length) m.panel.append(empty("没有发现其他页面遗留的修改"));
        for (const d of drafts) {
          const row = node("div", "production-inline");
          row.append(
            node("span", "", Object.keys(d.pending).join(" / ")),
            button("导出草稿", () =>
              download(JSON.stringify(d, null, 2), "unsaved-draft.json"),
            ),
            button("恢复到当前页", () => {
              if (
                !confirm(
                  "恢复会重新加载当前页面，并按照草稿原版本检查冲突。确定继续？",
                )
              )
                return;
              CineStore.recover(d);
            }),
          );
          m.panel.append(row);
        }
      }),
    );
    panel.append(
      node(
        "p",
        "production-help",
        "数据库备份不包含媒体文件，请同时备份 data/assets、images 与 videos 目录。删除记录进入回收站，媒体不会自动删除。",
      ),
    );
    const settings = node("section", "production-panel");
    settings.append(node("h2", "production-heading", "后台与语音设置"));
    const concurrency = input(config.concurrency || 2, () => {}, "number", {
      min: 1,
      max: 8,
    });
    const budget = input(
      (config.dailyBudgetCents || 0) / 100,
      () => {},
      "number",
      { min: 0, step: 0.01 },
    );
    const region = input(config.speechRegion || "", () => {}),
      keyInput = input("", () => {}, "password", {
        autocomplete: "new-password",
        placeholder: config.speechConfigured
          ? "已配置，留空保留"
          : "Azure Speech Key",
      }),
      voice = input(config.speechVoice || "zh-CN-XiaoxiaoNeural", () => {}),
      base = input(config.publicAssetBase || "", () => {}, "url", {
        placeholder: "可选：可公开访问本工作台素材的 HTTPS 地址",
      });
    settings.append(
      field("同时运行的生成任务", concurrency),
      field("每日估算预算 / 元（0 为不限制）", budget),
      node(
        "p",
        "production-help",
        "预算使用刊例估算；未知价格的任务在开启预算后会被拒绝。待对账和已失败任务不会自动释放估算额度。",
      ),
      field("Azure 区域", region),
      field("语音服务密钥", keyInput),
      field("默认音色", voice),
      field("受控素材公开地址（可选）", base),
      node(
        "p",
        "production-help",
        "此地址必须已经配置为可访问素材的外部服务。未配置时沿用临时图床，并在任务提交前按需重新发布。共享口令模式请使用独立素材存储。",
      ),
      button(
        "保存设置",
        async () => {
          await api("/api/production/settings", {
            concurrency: Number(concurrency.value),
            dailyBudgetCents: Math.round(Number(budget.value) * 100),
            speechRegion: region.value.trim(),
            speechKey: keyInput.value.trim(),
            speechVoice: voice.value.trim(),
            publicAssetBase: base.value.trim(),
          });
          toast("设置已保存", "ok");
          await refresh();
        },
        "btn btn--primary",
      ),
      button("检查运行环境", async () => {
        const d = await api("/api/health");
        toast(
          d.checks
            .map((c) => c.name + ": " + (c.available ? "可用" : "未安装"))
            .join(" · "),
          "info",
          7000,
        );
      }),
    );
    grid.append(panel, settings);
    container.append(grid);
  }
  function editVariants(character) {
    const m = modal("造型阶段 · " + character.name);
    const variants = structuredClone(character.variants || []);
    const list = node("div");
    m.panel.append(
      node(
        "p",
        "production-help",
        "先上传各造型参考图，再选择对应图片。分镜卡可以逐镜选择造型阶段。",
      ),
      list,
    );
    const draw = () => {
      list.replaceChildren();
      variants.forEach((v, i) => {
        const section = node("div", "production-clip");
        section.append(
          field(
            "阶段名称",
            input(v.name, (x) => (v.name = x)),
          ),
          field(
            "造型说明",
            input(v.desc || "", (x) => (v.desc = x)),
          ),
        );
        const refs = character.refs || [];
        const current = v.refs?.[0]?.id || "";
        section.append(
          field(
            "使用的参考图",
            select(
              [
                ["", "默认主参考图"],
                ...refs.map((r) => [r.id, r.name || r.id]),
              ],
              current,
              (id) => {
                v.refs = id
                  ? [{ ...refs.find((r) => r.id === id), primary: true }]
                  : [];
              },
            ),
          ),
          button("移除此造型", () => {
            variants.splice(i, 1);
            draw();
          }),
        );
        list.append(section);
      });
    };
    draw();
    m.panel.append(
      button("新增造型", () => {
        variants.push({
          id: crypto.randomUUID(),
          name: "新的造型",
          desc: "",
          refs: [],
        });
        draw();
      }),
      button(
        "保存造型",
        async () => {
          if (variants.some((v) => !v.name.trim()))
            throw new Error("造型名称不能为空");
          const fresh =
            CineCast.all().find((c) => c.id === character.id) || character;
          const saved = await saveCharacter({ ...fresh, variants });
          if (!saved) throw new Error("角色保存失败");
          m.close();
          toast("造型阶段已保存", "ok");
        },
        "btn btn--primary",
      ),
    );
  }
  window.CineProduction = { refresh, bindImage, bindCharacter, editVariants };
  // 任务列表可自动刷新，编辑时不重绘以免打断用户输入。
  setInterval(() => {
    // 页面在后台 / 不在任务页时不刷新，避免无意义的请求和整页重绘
    if (!document.hidden && !root.hidden && activeTab === "jobs") refresh();
  }, 5000);
})();
