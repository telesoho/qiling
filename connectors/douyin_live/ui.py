from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from rules import MOODS, config_from_dict, config_to_dict, record_say_history, remove_say_history, save_config

PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>直播回复规则</title>
<style>
  :root {
    color-scheme: light;
    --canvas: #f3eee6;
    --surface: #fffaf5;
    --surface-raised: #fffdf9;
    --surface-soft: #f8f1e8;
    --ink: #3a342e;
    --muted: #685e54;
    --line: #e7d9ca;
    --line-strong: #cdb9a5;
    --accent: #805638;
    --accent-hover: #68452f;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--canvas);
    color: var(--ink);
    font: 15px/1.5 "PingFang SC", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  }
  .page-shell { inline-size: min(100% - 40px, 1040px); margin-inline: auto; padding-block: 44px 72px; }
  .page-header { display: flex; align-items: center; justify-content: space-between; gap: 24px; margin-block-end: 28px; }
  .page-header h1 { margin: 0; font-size: 30px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.25; }
  .page-header p { max-inline-size: 65ch; margin: 9px 0 0; color: var(--muted); }
  .local-badge { flex: none; padding: 8px 12px; border: 1px solid var(--line-strong); border-radius: 999px; background: var(--surface); color: var(--muted); font-size: 13px; }
  .section-layout { display: grid; grid-template-columns: 190px minmax(0, 1fr); align-items: start; gap: 24px; }
  .section-nav { position: sticky; inset-block-start: 24px; padding: 16px 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
  .section-nav-heading { margin: 0 8px 10px; font-size: 14px; font-weight: 700; }
  .section-nav-list { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
  .section-nav a { display: flex; min-block-size: 44px; align-items: center; padding: 8px 10px; border-radius: 8px; color: var(--muted); font-size: 14px; text-decoration: none; }
  .section-nav a:hover { background: var(--surface-soft); color: var(--accent-hover); }
  .section-nav a:focus-visible { outline: 3px solid #c17b31; outline-offset: 2px; }
  .section-content { min-inline-size: 0; }
  .section-layout section[id] { scroll-margin-block-start: 24px; }
  .settings-stack { display: grid; gap: 18px; }
  .panel { min-inline-size: 0; padding: 24px; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); }
  .section-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin-block-end: 20px; }
  .section-heading h2 { margin: 0; font-size: 19px; font-weight: 700; line-height: 1.35; }
  .section-heading p { margin: 4px 0 0; color: var(--muted); font-size: 14px; }
  .field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px 20px; }
  .connection-fields { grid-template-columns: 0.9fr 1.3fr 1.3fr; }
  .field-grid--three { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .field { display: grid; min-inline-size: 0; align-content: start; gap: 7px; }
  .field-label { color: var(--ink); font-size: 13px; font-weight: 650; }
  .field-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.45; }
  .control {
    inline-size: 100%;
    min-block-size: 46px;
    padding: 10px 12px;
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    background: var(--surface-raised);
    color: var(--ink);
    font: inherit;
    font-size: max(1rem, 1em);
    caret-color: var(--accent);
    transition: border-color 150ms ease, background-color 150ms ease;
  }
  textarea.control { min-block-size: 96px; resize: vertical; }
  .control:hover { border-color: var(--accent); }
  .control:focus-visible, button:focus-visible {
    outline: 3px solid #c17b31;
    outline-offset: 2px;
  }
  .control:disabled { background: var(--surface-soft); color: var(--muted); cursor: not-allowed; }
  .rule-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
  .rule-card { display: grid; min-inline-size: 0; gap: 14px; margin: 0; padding: 18px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface-raised); }
  .rule-card legend { padding-inline: 4px; color: var(--ink); font-size: 16px; font-weight: 700; }
  .rule-enable { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-block-end: 12px; border-block-end: 1px solid var(--line); }
  .rule-enable-text { color: var(--muted); font-size: 13px; }
  .toggle { display: inline-flex; align-items: center; gap: 8px; min-block-size: 40px; color: var(--ink); font-size: 13px; font-weight: 650; cursor: pointer; }
  .toggle input { inline-size: 18px; block-size: 18px; margin: 0; accent-color: var(--accent); }
  .rule-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .rule-template { grid-column: 1 / -1; }
  .rule-template textarea { min-block-size: 92px; }
  .form-actions { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 4px 2px; }
  .status { min-block-size: 24px; margin: 0; color: var(--muted); font-size: 14px; }
  .status:empty { visibility: hidden; }
  .button {
    display: inline-flex;
    min-block-size: 48px;
    align-items: center;
    justify-content: center;
    padding: 0 20px;
    border: 1px solid var(--accent);
    border-radius: 8px;
    background: var(--accent);
    color: #fffaf5;
    font: inherit;
    font-weight: 650;
    cursor: pointer;
    transition: background-color 150ms ease, border-color 150ms ease;
  }
  .button:hover:not(:disabled) { border-color: var(--accent-hover); background: var(--accent-hover); }
  .button:disabled { border-color: var(--line-strong); background: #ded2c5; color: #62584f; cursor: not-allowed; }
  .manual-panel { margin-block-start: 28px; }
  .manual-layout { display: grid; grid-template-columns: minmax(220px, 0.85fr) minmax(0, 1.5fr); gap: 24px; align-items: start; }
  .manual-composer { display: grid; gap: 16px; min-inline-size: 0; }
  .manual-controls { display: flex; align-items: end; gap: 14px; }
  .manual-controls .field { flex: 1 1 220px; }
  .manual-controls .button { flex: 0 0 auto; }
  .history-controls { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: center; }
  .button--quiet { min-block-size: 46px; padding-inline: 14px; border-color: var(--line-strong); background: var(--surface-raised); color: var(--ink); font-size: 14px; }
  .button--quiet:hover:not(:disabled) { border-color: var(--accent); background: var(--surface-soft); color: var(--accent-hover); }
  .button--quiet:disabled { border-color: var(--line); background: var(--surface-soft); color: var(--muted); }
  ::selection { background: #ead4bd; color: var(--ink); }
  input, textarea, select, button { font-family: inherit; }
  @media (max-width: 760px) {
    .page-shell { inline-size: min(100% - 32px, 640px); padding-block: 30px 48px; }
    .page-header { align-items: flex-start; }
    .page-header h1 { font-size: 27px; }
    .connection-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .field-grid--three { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .rule-grid { grid-template-columns: 1fr; }
    .manual-layout { grid-template-columns: 1fr; gap: 18px; }
    .section-layout { grid-template-columns: 1fr; gap: 16px; }
    .section-nav { position: static; padding: 14px 16px; }
    .section-nav-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .section-nav a { padding-inline: 12px; }
  }
  @media (max-width: 520px) {
    .page-shell { inline-size: min(100% - 24px, 440px); padding-block: 22px 36px; }
    .page-header { display: block; margin-block-end: 20px; }
    .page-header h1 { font-size: 24px; }
    .local-badge { display: inline-flex; margin-block-start: 14px; }
    .panel { padding: 18px 16px; }
    .section-heading { margin-block-end: 16px; }
    .field-grid, .field-grid--three { grid-template-columns: 1fr; gap: 14px; }
    .rule-card { padding: 16px 14px; }
    .rule-fields { gap: 12px; }
    .form-actions { align-items: stretch; flex-direction: column-reverse; }
    .button { inline-size: 100%; }
    .manual-controls { align-items: stretch; flex-direction: column; }
    .manual-controls .field { flex-basis: auto; }
    .history-controls { grid-template-columns: 1fr; }
    .history-controls .button { inline-size: 100%; }
    .section-nav-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .section-nav a { justify-content: center; text-align: center; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { scroll-behavior: auto !important; transition-duration: 0.01ms !important; }
  }
</style>
</head>
<body>
<main class="page-shell">
  <header class="page-header">
    <div>
      <h1 id="settings-heading">直播回复规则</h1>
      <p>管理直播间连接、自动回复，以及器灵的即时播报。</p>
    </div>
    <span class="local-badge">本机配置</span>
  </header>
  <div class="section-layout">
    <nav class="section-nav" aria-label="页面板块">
      <h2 class="section-nav-heading">快速跳转</h2>
      <ul class="section-nav-list">
        <li><a href="#connection-settings">连接设置</a></li>
        <li><a href="#idle-settings">空闲时播报</a></li>
        <li><a href="#message-rules">消息回复</a></li>
        <li><a href="#manual-say">即时播报</a></li>
      </ul>
    </nav>
    <div class="section-content">
  <form id="settings-form" action="/api/config" method="post" aria-labelledby="settings-heading">
    <div class="settings-stack">
      <section class="panel" id="connection-settings" aria-labelledby="connection-heading">
        <div class="section-heading">
          <div>
            <h2 id="connection-heading">连接设置</h2>
            <p>设置弹幕来源和器灵播报地址。</p>
          </div>
        </div>
        <div class="field-grid connection-fields">
          <div class="field">
            <label class="field-label" for="room">直播间号</label>
            <input class="control" id="room" name="room">
          </div>
          <div class="field">
            <label class="field-label" for="douyin_ws_base">弹幕地址前缀</label>
            <input class="control" id="douyin_ws_base" name="douyin_ws_base">
          </div>
          <div class="field">
            <label class="field-label" for="qiling_say">器灵地址</label>
            <input class="control" id="qiling_say" name="qiling_say">
          </div>
        </div>
      </section>
      <section class="panel" id="idle-settings" aria-labelledby="idle-heading">
        <div class="section-heading">
          <div>
            <h2 id="idle-heading">空闲时播报</h2>
            <p>没人发言时轮播推销台词，并控制消息等待队列。</p>
          </div>
        </div>
        <div class="field-grid field-grid--three">
          <div class="field">
            <label class="field-label" for="idle_after_sec">等待多久后播报（秒）</label>
            <input class="control" id="idle_after_sec" name="idle_after_sec" type="number" step="any">
          </div>
          <div class="field">
            <label class="field-label" for="idle_cooldown_sec">推销间隔（秒）</label>
            <input class="control" id="idle_cooldown_sec" name="idle_cooldown_sec" type="number" step="any">
          </div>
          <div class="field">
            <label class="field-label" for="max_queue">待播消息上限</label>
            <input class="control" id="max_queue" name="max_queue" type="number">
          </div>
          <div class="field rule-template">
            <label class="field-label" for="promos">推销台词（一行一句）</label>
            <textarea class="control" id="promos" name="promos" rows="3"></textarea>
          </div>
        </div>
      </section>
      <section class="panel" id="message-rules" aria-labelledby="rules-heading">
        <div class="section-heading">
          <div>
            <h2 id="rules-heading">消息回复</h2>
            <p>为不同消息类型设置播报开关、情绪和回复模板。</p>
          </div>
        </div>
        <div class="rule-grid" id="rules">
          <p class="status" role="status">正在读取消息规则…</p>
        </div>
      </section>
      <div class="form-actions">
        <p class="status" id="status" role="status" aria-live="polite">正在读取配置…</p>
        <button class="button" id="save" type="submit" disabled>保存设置</button>
      </div>
    </div>
  </form>
  <section class="panel manual-panel" id="manual-say" aria-labelledby="manual-say-heading">
    <div class="section-heading">
      <div>
        <h2 id="manual-say-heading">即时播报</h2>
        <p>直接交给器灵播报，不进入抖音消息队列。</p>
      </div>
    </div>
    <form id="manual-say-form" action="/api/say" method="post" aria-labelledby="manual-say-heading">
      <div class="manual-layout">
        <div class="field">
          <label class="field-label" for="manual-history">最近播报（最多 20 条）</label>
          <div class="history-controls">
            <select class="control" id="manual-history" name="history" aria-describedby="history-hint" disabled>
              <option>正在读取历史记录…</option>
            </select>
            <button class="button button--quiet" id="manual-history-delete" type="button" disabled>删除所选记录</button>
          </div>
          <p class="field-hint" id="history-hint">选择记录会填入内容和情绪；删除记录不会清空已填入的内容。</p>
        </div>
        <div class="manual-composer">
          <div class="field">
            <label class="field-label" for="manual-text">播报内容（最多 400 字）</label>
            <textarea class="control" id="manual-text" name="text" rows="3" required disabled></textarea>
          </div>
          <div class="manual-controls">
            <div class="field">
              <label class="field-label" for="manual-mood">情绪</label>
              <select class="control" id="manual-mood" name="mood" disabled></select>
            </div>
            <button class="button" id="manual-say-submit" type="submit" disabled>立即播报</button>
          </div>
          <p class="status" id="manual-status" role="status" aria-live="polite"></p>
        </div>
      </div>
    </form>
  </section>
    </div>
  </div>
</main>
<script>
const kinds = [
  ["gift", "礼物"], ["follow", "关注"], ["chat", "弹幕"], ["enter", "进场"], ["like", "点赞"]
];
const moods = [
  ["neutral", "讲解 / 中立"], ["up", "优势"], ["down", "劣势"]
];
const moodLabels = Object.fromEntries(moods);
const templateHints = {
  gift: "模板每行一条，收到礼物时随机播报。变量：{name}（昵称）、{gift}（礼物名）、{count}（数量）。",
  follow: "模板每行一条，有人关注时随机播报。变量：{name}（昵称）。",
  chat: "模板每行一条，收到弹幕时随机播报。变量：{name}（昵称）、{text}（弹幕内容）。",
  enter: "模板每行一条，观众进场时随机播报。变量：{name}（昵称）。",
  like: "模板每行一条，收到点赞时随机播报。变量：{name}（昵称）。"
};
const byId = (id) => document.getElementById(id);
const settingsForm = byId("settings-form");
const manualSayForm = byId("manual-say-form");
let config = {};
let sayHistory = [];
function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}
function numberField(kind, label, field, value) {
  const id = `${kind}-${field}`;
  const step = field === "cooldown_sec" ? "any" : "1";
  return `<div class="field"><label class="field-label" for="${id}">${label}</label>`
    + `<input class="control" id="${id}" name="${id}" data-field="${field}" type="number" step="${step}" value="${escapeHTML(value)}"></div>`;
}
function moodField(kind, label, rule) {
  const id = `${kind}-mood`;
  return `<div class="field"><label class="field-label" for="${id}">${label}情绪</label>`
    + `<select class="control" id="${id}" name="${id}" data-field="mood">`
    + moods.map(([value, caption]) => `<option value="${value}" ${rule.mood === value ? "selected" : ""}>${caption}</option>`).join("")
    + "</select></div>";
}
function ruleCard(kind, label, rule) {
  const speakId = `${kind}-speak`;
  const templates = rule.templates || (rule.template ? [rule.template] : []);
  return `<fieldset class="rule-card" data-kind="${kind}"><legend>${label}</legend>`
    + `<div class="rule-enable"><span class="rule-enable-text">收到此类消息时</span>`
    + `<label class="toggle" for="${speakId}"><input id="${speakId}" name="${speakId}" data-field="speak" type="checkbox" ${rule.speak ? "checked" : ""}>启用播报</label></div>`
    + `<div class="rule-fields">`
    + `<div class="field rule-template"><label class="field-label" for="${kind}-templates">回复模板</label>`
    + `<textarea class="control" id="${kind}-templates" name="${kind}-templates" data-field="templates" aria-describedby="${kind}-templates-hint" rows="3">${escapeHTML(templates.join("\\n"))}</textarea>`
    + `<p class="field-hint" id="${kind}-templates-hint">${templateHints[kind]}</p></div>`
    + numberField(kind, "优先级", "priority", rule.priority)
    + numberField(kind, "冷却时间（秒）", "cooldown_sec", rule.cooldown_sec)
    + numberField(kind, "最少字数", "min_chars", rule.min_chars)
    + moodField(kind, label, rule)
    + "</div></fieldset>";
}
function renderSayHistory(entries) {
  sayHistory = Array.isArray(entries) ? entries : [];
  const select = byId("manual-history");
  byId("manual-history-delete").disabled = true;
  select.replaceChildren();
  if (sayHistory.length === 0) {
    const empty = document.createElement("option");
    empty.textContent = "暂无历史播报";
    empty.disabled = true;
    empty.selected = true;
    select.append(empty);
    select.disabled = true;
    return;
  }
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "选择一条历史内容";
  select.append(placeholder);
  sayHistory.forEach((entry, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = `${entry.text}（${moodLabels[entry.mood] || entry.mood}）`;
    option.title = entry.text;
    select.append(option);
  });
  select.disabled = false;
}
function read() {
  config.room = byId("room").value.trim();
  config.douyin_ws_base = byId("douyin_ws_base").value.trim();
  config.qiling_say = byId("qiling_say").value.trim();
  config.idle_after_sec = Number(byId("idle_after_sec").value);
  config.idle_cooldown_sec = Number(byId("idle_cooldown_sec").value);
  config.max_queue = Number(byId("max_queue").value);
  config.promos = byId("promos").value.split(/\\n/).map((line) => line.trim()).filter(Boolean);
  for (const card of byId("rules").querySelectorAll("[data-kind]")) {
    const rule = config.rules[card.dataset.kind];
    for (const input of card.querySelectorAll("[data-field]")) {
      const value = input.type === "checkbox" ? input.checked : input.value;
      rule[input.dataset.field] = input.dataset.field === "templates"
        ? value.split(/\\n/).map((line) => line.trim()).filter(Boolean)
        : value;
    }
  }
}
async function load() {
  try {
    const response = await fetch("/api/config");
    if (!response.ok) throw new Error("无法读取配置");
    config = await response.json();
    byId("room").value = config.room || "";
    byId("douyin_ws_base").value = config.douyin_ws_base || "";
    byId("qiling_say").value = config.qiling_say || "";
    byId("idle_after_sec").value = config.idle_after_sec;
    byId("idle_cooldown_sec").value = config.idle_cooldown_sec;
    byId("max_queue").value = config.max_queue;
    byId("promos").value = (config.promos || []).join("\\n");
    byId("rules").innerHTML = kinds.map(([kind, label]) => ruleCard(kind, label, config.rules[kind])).join("");
    byId("manual-mood").innerHTML = moods.map(([value, caption]) => `<option value="${value}">${caption}</option>`).join("");
    renderSayHistory(config.say_history || []);
    byId("manual-text").disabled = false;
    byId("manual-mood").disabled = false;
    byId("manual-say-submit").disabled = false;
    byId("save").disabled = false;
    byId("status").textContent = "";
  } catch (error) {
    byId("status").textContent = `读取配置失败：${error.message}`;
    byId("rules").innerHTML = `<p class="status">${escapeHTML(error.message)}</p>`;
  }
}
settingsForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  read();
  const status = byId("status");
  const button = byId("save");
  button.disabled = true;
  status.textContent = "正在保存…";
  try {
    const response = await fetch("/api/config", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(config)});
    status.textContent = response.ok ? "已保存" : "保存失败，请检查配置";
  } catch (error) {
    status.textContent = `保存失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});
byId("manual-history").addEventListener("change", (event) => {
  const entry = sayHistory[Number(event.target.value)];
  if (!entry) {
    byId("manual-history-delete").disabled = true;
    return;
  }
  byId("manual-text").value = entry.text;
  byId("manual-mood").value = entry.mood;
  byId("manual-history-delete").disabled = false;
});
byId("manual-history-delete").addEventListener("click", async (event) => {
  const select = byId("manual-history");
  const entry = sayHistory[Number(select.value)];
  if (!entry) return;
  const button = event.currentTarget;
  const status = byId("manual-status");
  button.disabled = true;
  status.textContent = "正在删除历史记录…";
  try {
    const response = await fetch("/api/say-history/delete", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(entry)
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
  } finally {
    button.disabled = select.value === "";
  }
});
manualSayForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = byId("manual-say-submit");
  const status = byId("manual-status");
  const text = byId("manual-text").value;
  if (!text.trim() || Array.from(text).length > 400) {
    status.textContent = "请输入内容（最多 400 个字符）";
    return;
  }
  button.disabled = true;
  status.textContent = "正在直接播报…";
  try {
    const response = await fetch("/api/say", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({text, mood: byId("manual-mood").value})
    });
    const result = await response.json();
    if (response.ok) {
      config.say_history = result.history;
      renderSayHistory(config.say_history);
      status.textContent = "已发送给器灵，正在即时播报";
      byId("manual-text").value = "";
    } else if (result.error === "history_save_failed") {
      status.textContent = "已发送给器灵，但本机历史记录保存失败，请检查配置文件权限";
    } else {
      status.textContent = "播报失败，请确认器灵已启动且地址正确";
    }
  } catch (error) {
    status.textContent = `播报失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});
load();
</script>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        return

    def _send(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/":
            self._send(200, PAGE.encode(), "text/html; charset=utf-8")
            return
        if self.path == "/api/config":
            with self.server.lock:
                body = json.dumps(config_to_dict(self.server.holder["config"]), ensure_ascii=False).encode()
            self._send(200, body, "application/json; charset=utf-8")
            return
        self._send(404, b"", "text/plain")

    def do_POST(self) -> None:
        if self.path not in {"/api/config", "/api/say", "/api/say-history/delete"}:
            self._send(404, b"", "text/plain")
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            data = json.loads(self.rfile.read(length).decode())
            if not isinstance(data, dict):
                raise ValueError("Expected an object")
        except (json.JSONDecodeError, TypeError, ValueError):
            self._send(400, b'{"ok": false}', "application/json")
            return
        if self.path == "/api/say-history/delete":
            text = data.get("text")
            mood = data.get("mood")
            if not isinstance(text, str) or not isinstance(mood, str):
                self._send(400, b'{"ok": false}', "application/json")
                return
            text = text.strip()
            if not text or len(text) > 400 or mood not in MOODS:
                self._send(400, b'{"ok": false}', "application/json")
                return
            with self.server.lock:
                config = self.server.holder["config"]
                previous_history = config.say_history
                if not remove_say_history(config, text, mood):
                    self._send(404, b'{"ok": false, "error": "history_not_found"}', "application/json")
                    return
                try:
                    save_config(self.server.config_path, config)
                except OSError:
                    config.say_history = previous_history
                    self._send(500, b'{"ok": false, "error": "history_save_failed"}', "application/json")
                    return
                history = config.say_history
            body = json.dumps({"ok": True, "history": history}, ensure_ascii=False).encode()
            self._send(200, body, "application/json")
            return
        if self.path == "/api/say":
            text = data.get("text")
            mood = data.get("mood")
            if not isinstance(text, str) or not isinstance(mood, str):
                self._send(400, b'{"ok": false}', "application/json")
                return
            text = text.strip()
            if not text or len(text) > 400 or mood not in MOODS:
                self._send(400, b'{"ok": false}', "application/json")
                return
            callback = self.server.holder.get("on_say")
            if callback is None or not callback(text, mood):
                self._send(502, b'{"ok": false, "error": "qiling_unavailable"}', "application/json")
                return
            with self.server.lock:
                config = self.server.holder["config"]
                previous_history = config.say_history
                record_say_history(config, text, mood)
                try:
                    save_config(self.server.config_path, config)
                except OSError:
                    config.say_history = previous_history
                    self._send(500, b'{"ok": false, "error": "history_save_failed"}', "application/json")
                    return
                history = config.say_history
            body = json.dumps({"ok": True, "history": history}, ensure_ascii=False).encode()
            self._send(200, body, "application/json")
            return
        try:
            config = config_from_dict(data)
        except (TypeError, ValueError):
            self._send(400, b'{"ok": false}', "application/json")
            return
        save_config(self.server.config_path, config)
        with self.server.lock:
            self.server.holder["config"] = config
            callback = self.server.holder.get("on_save")
        if callback is not None:
            callback(config)
        self._send(200, b'{"ok": true}', "application/json")


def start_ui(config_path: Path, holder: dict, lock: threading.Lock, port: int | None = None) -> threading.Thread:
    host = "127.0.0.1"
    bind_port = int(holder["config"].ui_port) if port is None else port
    server = ThreadingHTTPServer((host, bind_port), Handler)
    server.holder = holder
    server.lock = lock
    server.config_path = config_path
    holder["server"] = server
    holder["port"] = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return thread