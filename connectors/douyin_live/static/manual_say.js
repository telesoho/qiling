(() => {
  const moods = [
    ["neutral", "讲解 / 中立"],
    ["up", "优势"],
    ["down", "劣势"],
  ];
  const moodLabels = Object.fromEntries(moods);

  const byId = (id) => document.getElementById(id);
  const form = byId("manual-say-form");
  if (!form) return;

  let config = {};
  let sayHistory = [];
  const ICON_SAY = '<svg class="icon-button-svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M11 5 6 9H3v6h3l5 4V5zm2.17 2.17a7 7 0 0 1 0 9.66l1.42 1.42a9 9 0 0 0 0-12.5l-1.42 1.42zm2.83 2.83a3 3 0 0 1 0 4.24l1.41 1.41a5 5 0 0 0 0-7.07l-1.41 1.42z"/></svg>';
  const ICON_DELETE = '<svg class="icon-button-svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2zm1 6h2v9h-2V9zm4 0h2v9h-2V9zM7 9h2v9H7V9z"/></svg>';

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]);
  }

  function renderSayHistory(entries) {
    sayHistory = Array.isArray(entries) ? entries : [];
    const list = byId("manual-history-list");
    list.replaceChildren();
    if (sayHistory.length === 0) {
      const empty = document.createElement("li");
      empty.className = "history-empty";
      empty.textContent = "暂无历史播报";
      list.append(empty);
      return;
    }
    for (const [index, entry] of sayHistory.entries()) {
      const li = document.createElement("li");
      li.className = "history-item";
      li.innerHTML =
        `<button type="button" class="history-item-main" data-action="pick" data-index="${index}">`
        + `<span class="history-item-text">${escapeHTML(entry.text)}</span>`
        + `<span class="history-item-meta">${escapeHTML(moodLabels[entry.mood] || entry.mood)}</span>`
        + `</button>`
        + `<div class="history-item-actions">`
        + `<button type="button" class="icon-button" data-action="say" data-index="${index}" aria-label="立即播报这条">`
        + `${ICON_SAY}</button>`
        + `<button type="button" class="icon-button icon-button--danger" data-action="delete" data-index="${index}" aria-label="删除这条记录">`
        + `${ICON_DELETE}</button>`
        + `</div>`;
      list.append(li);
    }
  }

  function fillComposer(entry) {
    byId("manual-text").value = entry.text;
    byId("manual-mood").value = entry.mood;
  }

  async function postSay(text, mood, { clearAfter = false } = {}) {
    const status = byId("manual-status");
    const trimmed = text.trim();
    if (!trimmed || Array.from(trimmed).length > 400) {
      status.textContent = "播报内容无效（最多 400 个字符）";
      return false;
    }
    status.textContent = "正在直接播报…";
    try {
      const response = await fetch("/api/say", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: trimmed, mood }),
      });
      const result = await response.json();
      if (response.ok) {
        config.say_history = result.history;
        renderSayHistory(config.say_history);
        status.textContent = "已发送给器灵，正在即时播报";
        if (clearAfter) byId("manual-text").value = "";
        return true;
      }
      if (result.error === "history_save_failed") {
        status.textContent = "已发送给器灵，但本机历史记录保存失败，请检查配置文件权限";
        return true;
      }
      status.textContent = "播报失败，请确认器灵已启动且地址正确";
      return false;
    } catch (error) {
      status.textContent = `播报失败：${error.message}`;
      return false;
    }
  }

  function setComposerEnabled(enabled) {
    byId("manual-text").disabled = !enabled;
    byId("manual-mood").disabled = !enabled;
    byId("manual-text-clear").disabled = !enabled;
    byId("manual-say-submit").disabled = !enabled;
  }

  async function load() {
    const status = byId("manual-status");
    try {
      const response = await fetch("/api/config");
      if (!response.ok) throw new Error("无法读取配置");
      config = await response.json();
      byId("manual-mood").innerHTML = moods
        .map(([value, caption]) => `<option value="${value}">${caption}</option>`)
        .join("");
      renderSayHistory(config.say_history || []);
      setComposerEnabled(true);
      status.textContent = "";
    } catch (error) {
      status.textContent = `读取配置失败：${error.message}`;
    }
  }

  byId("manual-text-clear").addEventListener("click", () => {
    if (byId("manual-text").readOnly) return;
    byId("manual-text").value = "";
    byId("manual-status").textContent = "";
    window.dispatchEvent(new CustomEvent("douyin-manual-text-cleared"));
  });

  byId("manual-history-list").addEventListener("click", async (event) => {
    if (byId("manual-text").readOnly) return;
    const actionEl = event.target.closest("[data-action]");
    if (!actionEl) return;
    const index = Number(actionEl.dataset.index);
    const entry = sayHistory[index];
    if (!entry) return;
    const action = actionEl.dataset.action;
    if (action === "pick") {
      fillComposer(entry);
      byId("manual-status").textContent = "已从历史填入，可编辑后播报";
      return;
    }
    if (action === "say") {
      const btn = event.target.closest('button[data-action="say"]');
      if (btn) btn.disabled = true;
      fillComposer(entry);
      await postSay(entry.text, entry.mood);
      if (btn) btn.disabled = false;
      return;
    }
    if (action === "delete") {
      const btn = event.target.closest('button[data-action="delete"]');
      const status = byId("manual-status");
      if (btn) btn.disabled = true;
      status.textContent = "正在删除历史记录…";
      try {
        const response = await fetch("/api/say-history/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(entry),
        });
        const result = await response.json();
        if (!response.ok) {
          status.textContent = result.error === "history_save_failed"
            ? "历史记录删除失败，请检查配置文件权限"
            : result.error === "history_not_found"
              ? "这条历史记录已不存在，请刷新页面"
              : "删除失败，请刷新页面后重试";
          return;
        }
        config.say_history = result.history;
        renderSayHistory(config.say_history);
        status.textContent = "已删除这条历史记录";
      } catch (error) {
        status.textContent = `删除失败：${error.message}`;
      }
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (byId("manual-text").readOnly) return;
    const button = byId("manual-say-submit");
    const text = byId("manual-text").value;
    if (!text.trim() || Array.from(text).length > 400) {
      byId("manual-status").textContent = "请输入内容（最多 400 个字符）";
      return;
    }
    button.disabled = true;
    await postSay(text, byId("manual-mood").value, { clearAfter: true });
    button.disabled = byId("manual-text").readOnly;
  });

  window.addEventListener("douyin-voice-dictating", (event) => {
    const active = Boolean(event.detail && event.detail.active);
    const text = byId("manual-text");
    text.readOnly = active;
    byId("manual-text-clear").disabled = active;
    byId("manual-say-submit").disabled = active;
    byId("manual-mood").disabled = active;
    const list = byId("manual-history-list");
    list.querySelectorAll("button").forEach((btn) => { btn.disabled = active; });
  });

  load();
})();