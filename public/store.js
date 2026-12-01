/* SQLite entity sync. Browser cache is a recoverable draft, never an authoritative full-table write. */
"use strict";
(function () {
  const KEYS = {
    tasks: "agnes.studio.tasks.v1",
    projects: "agnes.studio.projects.v1",
    library: "agnes.studio.library.v1",
    images: "agnes.studio.images.v1",
  };
  const tabId = sessionStorage.getItem("cine.tab.id") || crypto.randomUUID();
  sessionStorage.setItem("cine.tab.id", tabId);
  const JOURNAL = "cine.pending.v2." + tabId;
  let baseline = {},
    versions = {},
    pending = {},
    cache = {},
    timers = {},
    running = {},
    blocked = new Set(),
    connected = false;
  const banner = document.createElement("div");
  banner.className = "sync-banner";
  banner.setAttribute("role", "status");
  banner.hidden = true;
  document.body.prepend(banner);
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const key = (c, v) =>
    c === "library" ? v.videoId || v.localFile || v.url || v.id : v.id;
  const parse = (name, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(name) || JSON.stringify(fallback));
    } catch {
      return fallback;
    }
  };
  function notify(message, bad = false) {
    banner.hidden = !message;
    banner.classList.toggle("is-error", bad);
    banner.replaceChildren();
    if (!message) return;
    const text = document.createElement("span");
    text.textContent = message;
    banner.append(text);
    if (bad) {
      const backup = document.createElement("button");
      backup.className = "mini-btn";
      backup.textContent = "导出本地修改";
      backup.onclick = () => {
        const blob = new Blob(
          [
            JSON.stringify(
              {
                savedAt: new Date().toISOString(),
                collections: cache,
                pending,
              },
              null,
              2,
            ),
          ],
          { type: "application/json" },
        );
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "cine-unsynced-draft.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      };
      banner.append(backup);
      const retry = document.createElement("button");
      retry.className = "mini-btn";
      retry.textContent = blocked.size ? "重新加载（先导出修改）" : "重试保存";
      retry.onclick = () => {
        if (blocked.size) {
          if (
            confirm(
              "请先导出本地修改。重新加载将使用服务端版本；导出的修改可手动合并。",
            )
          ) {
            localStorage.removeItem(JOURNAL);
            location.reload();
          }
        } else Object.keys(pending).forEach((c) => sync(c).catch(() => {}));
      };
      banner.append(retry);
    }
  }
  function journal() {
    try {
      localStorage.setItem(JOURNAL, JSON.stringify(pending));
    } catch {
      notify(
        "浏览器缓存空间不足，本页修改仍在内存中；请保持页面并导出本地修改。",
        true,
      );
    }
  }
  function write(c, value) {
    cache[c] = clone(value);
    try {
      localStorage.setItem(KEYS[c], JSON.stringify(value));
    } catch {
      notify("浏览器缓存已满，请先导出修改；正在尝试保存至服务端。", true);
    }
  }
  function mark(c) {
    if (!KEYS[c]) return;
    if (!cache[c]) cache[c] = parse(KEYS[c], []);
    pending[c] = {
      value: clone(cache[c]),
      baseline: clone(baseline[c] || []),
      versions: clone(versions[c] || {}),
    };
    journal();
    if (blocked.has(c))
      notify("该集合存在版本冲突，请导出本地修改后重新加载并合并。", true);
    else notify("正在保存…");
    clearTimeout(timers[c]);
    timers[c] = setTimeout(() => sync(c).catch(() => {}), 350);
  }
  async function sync(c) {
    if (running[c]) return running[c];
    if (blocked.has(c)) throw new Error("存在版本冲突，请先处理本地修改");
    if (!pending[c]) return;
    running[c] = (async () => {
      try {
        if (!connected) throw new Error("尚未连接服务端，修改已保留在本地");
        while (pending[c]) {
          const snapshot = clone(cache[c]);
          const before = new Map(
            (baseline[c] || []).map((v) => [key(c, v), v]),
          );
          const after = new Map(snapshot.map((v) => [key(c, v), v]));
          const operations = [];
          for (const [id, value] of after)
            if (
              !before.has(id) ||
              JSON.stringify(before.get(id)) !== JSON.stringify(value)
            )
              operations.push({ id, value, version: versions[c]?.[id] || 0 });
          for (const [id] of before)
            if (!after.has(id))
              operations.push({
                id,
                delete: true,
                version: versions[c]?.[id] || 0,
              });
          if (!operations.length) {
            delete pending[c];
            journal();
            break;
          }
          // 单条项目更新，避免一次上传所有剧集。版本冲突不会重试覆盖。
          for (const op of operations) {
            const res = await fetch("/api/state/" + c, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ operations: [op] }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              if (res.status === 409) blocked.add(c);
              throw new Error(data.error || `保存失败 HTTP ${res.status}`);
            }
            const result = data.results[0];
            versions[c][op.id] = result.version;
            baseline[c] = (baseline[c] || []).filter(
              (v) => key(c, v) !== op.id,
            );
            if (!op.delete) baseline[c].push(op.value);
            if (pending[c]) {
              pending[c].baseline = clone(baseline[c]);
              pending[c].versions = clone(versions[c]);
              pending[c].value = clone(cache[c]);
              journal();
            }
          }
        }
        if (!Object.keys(pending).length) notify("");
      } catch (e) {
        notify(e.message + "；未保存的修改已保留，请勿清理浏览器数据。", true);
        throw e;
      } finally {
        delete running[c];
      }
    })();
    return running[c];
  }
  function persist(c) {
    mark(c);
  }
  function set(c, value) {
    write(c, value);
    persist(c);
  }
  async function flush() {
    for (const c of Object.keys(pending)) {
      clearTimeout(timers[c]);
      await sync(c);
    }
  }
  async function load() {
    pending = parse(JOURNAL, {});
    const response = await fetch("/api/state");
    if (!response.ok) throw new Error("服务端数据读取失败");
    const state = await response.json();
    connected = true;
    for (const c of Object.keys(KEYS)) {
      if (pending[c]) {
        baseline[c] = pending[c].baseline || [];
        versions[c] = pending[c].versions || {};
        write(c, pending[c].value || []);
      } else {
        baseline[c] = clone(state[c] || []);
        versions[c] = state.versions?.[c] || {};
        const local = parse(KEYS[c], []);
        if (!state.exists && Array.isArray(local) && local.length) {
          write(c, local);
          mark(c);
        } else write(c, state[c] || []);
      }
    }
  }
  async function login() {
    const info = await (await fetch("/api/session")).json();
    if (!info.required || info.authenticated) return;
    await new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.className = "login-gate";
      const form = document.createElement("form");
      form.className = "login-panel";
      const title = document.createElement("h2");
      title.textContent = "进入 CineStudio";
      const label = document.createElement("label");
      label.textContent = "工作台访问口令";
      const input = document.createElement("input");
      input.type = "password";
      input.autocomplete = "current-password";
      input.required = true;
      label.append(input);
      const button = document.createElement("button");
      button.className = "btn btn--primary";
      button.textContent = "登录";
      const msg = document.createElement("p");
      msg.setAttribute("role", "alert");
      form.append(title, label, button, msg);
      wrap.append(form);
      document.body.append(wrap);
      form.onsubmit = async (event) => {
        event.preventDefault();
        button.disabled = true;
        try {
          const r = await fetch("/api/session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: input.value }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error);
          wrap.remove();
          resolve();
        } catch (e) {
          msg.textContent = e.message;
        } finally {
          button.disabled = false;
        }
      };
      input.focus();
    });
  }
  window.CineStore = {
    load,
    persist,
    set,
    flush,
    get: (c) => clone(cache[c] || []),
    hasPending: () => !!Object.keys(pending).length,
    drafts: () =>
      Object.keys(localStorage)
        .filter((k) => k.startsWith("cine.pending.v2.") && k !== JOURNAL)
        .map((k) => ({ key: k, pending: parse(k, {}) }))
        .filter((d) => Object.keys(d.pending).length),
    recover: (draft) => {
      if (Object.keys(pending).length)
        throw new Error("当前页面仍有待保存修改，请先导出或处理");
      localStorage.setItem(JOURNAL, JSON.stringify(draft.pending));
      location.reload();
    },
  };
  window.addEventListener("beforeunload", (event) => {
    if (Object.keys(pending).length) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  window.addEventListener("online", () => {
    if (!connected) location.reload();
    else Object.keys(pending).forEach((c) => sync(c).catch(() => {}));
  });
  async function loadScript(src) {
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error("加载失败：" + src));
      document.body.append(s);
    });
  }
  (async () => {
    try {
      await login();
      await load();
      const r = await fetch("/api/characters");
      if (!r.ok) throw new Error("角色库读取失败");
      window.CineCharacters = await r.json();
    } catch (e) {
      notify(
        e.message + "；已停止初始化以保护现有数据，请重启服务后刷新。",
        true,
      );
      return;
    }
    for (const src of [
      "background.js",
      "app.js",
      "images.js",
      "characters.js",
      "storyboard.js",
      "videos.js",
      "production.js",
    ]) {
      try {
        await loadScript(src);
      } catch (e) {
        notify(e.message, true);
        return;
      }
    }
    for (const c of Object.keys(pending)) sync(c).catch(() => {});
  })();
})();
