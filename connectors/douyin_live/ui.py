from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from rules import MOODS, config_from_dict, config_to_dict, normalize_ui_host, record_room_history, record_say_history, remove_say_history, save_config
from runtime import reload_config_from_disk, ui_access_urls

HERE = Path(__file__).resolve().parent
STATIC_ROOT = HERE / "static"
STATIC_TYPES = {
    ".js": "application/javascript; charset=utf-8",
    ".wasm": "application/wasm",
    ".css": "text/css; charset=utf-8",
}

PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>直播回复规则</title>
<link rel="stylesheet" href="/static/bridge.css">
</head>
<body>
<main class="page-shell">
  <header class="page-header">
    <div>
      <h1 id="settings-heading">直播回复规则</h1>
      <p>管理直播间连接与自动回复规则。<a href="/">返回即时播报</a>。</p>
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
            <input class="control" id="room" name="room" list="room-history" autocomplete="off">
            <datalist id="room-history"></datalist>
            <p class="field-hint">保存后会记入历史，可从输入框下拉选择。</p>
          </div>
          <div class="field">
            <label class="field-label" for="douyin_ws_base">弹幕地址前缀</label>
            <input class="control" id="douyin_ws_base" name="douyin_ws_base">
          </div>
          <div class="field">
            <label class="field-label" for="qiling_base">器灵服务器</label>
            <input class="control" id="qiling_base" name="qiling_base" placeholder="http://127.0.0.1:8766">
            <p class="field-hint">只填服务根地址；各消息规则可选 <code>/v1/say</code> 或 <code>/v1/say/queue</code>。</p>
          </div>
          <div class="field">
            <label class="field-label" for="ui_host">管理页监听地址</label>
            <input class="control" id="ui_host" name="ui_host" placeholder="127.0.0.1" autocomplete="off">
            <p class="field-hint">填 <code>0.0.0.0</code> 或 <code>lan</code> 可供手机等同网段访问；修改监听地址或端口后需重启桥接。</p>
          </div>
          <div class="field">
            <label class="field-label" for="ui_port">管理页端口</label>
            <input class="control" id="ui_port" name="ui_port" type="number" min="1" max="65535" step="1">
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
  enter: "模板每行一条，观众进场时随机播报。变量：{name}（昵称）。开启「多人同时播报」时，轮到进场会将队列里所有进场昵称合并为一条（{name} 替换为「甲，乙，丙」）。",
  like: "模板每行一条，收到点赞时随机播报。变量：{name}（昵称）。"
};
const byId = (id) => document.getElementById(id);
const settingsForm = byId("settings-form");
let config = {};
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
function sayTargetField(kind, rule) {
  const id = `${kind}-say_target`;
  const value = rule.say_target === "queue" ? "queue" : "say";
  return `<div class="field"><label class="field-label" for="${id}">器灵接口</label>`
    + `<select class="control" id="${id}" name="${id}" data-field="say_target">`
    + `<option value="say" ${value === "say" ? "selected" : ""}>即时播报（/v1/say）</option>`
    + `<option value="queue" ${value === "queue" ? "selected" : ""}>排队（/v1/say/queue）</option>`
    + "</select></div>";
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
  const mergeEnter = kind === "enter"
    ? `<p class="rule-enable"><label class="toggle" for="enter-merge_enter"><input id="enter-merge_enter" name="enter-merge_enter" data-field="merge_enter" type="checkbox" ${rule.merge_enter ? "checked" : ""}>多人同时播报（合并队列中的进场昵称）</label></p>`
    : "";
  return `<fieldset class="rule-card" data-kind="${kind}"><legend>${label}</legend>`
    + `<div class="rule-enable"><span class="rule-enable-text">收到此类消息时</span>`
    + `<label class="toggle" for="${speakId}"><input id="${speakId}" name="${speakId}" data-field="speak" type="checkbox" ${rule.speak ? "checked" : ""}>启用播报</label></div>`
    + mergeEnter
    + `<div class="rule-fields">`
    + `<div class="field rule-template"><label class="field-label" for="${kind}-templates">回复模板</label>`
    + `<textarea class="control" id="${kind}-templates" name="${kind}-templates" data-field="templates" aria-describedby="${kind}-templates-hint" rows="3">${escapeHTML(templates.join("\\n"))}</textarea>`
    + `<p class="field-hint" id="${kind}-templates-hint">${templateHints[kind]}</p></div>`
    + numberField(kind, "优先级", "priority", rule.priority)
    + numberField(kind, "冷却时间（秒）", "cooldown_sec", rule.cooldown_sec)
    + numberField(kind, "最少字数", "min_chars", rule.min_chars)
    + sayTargetField(kind, rule)
    + moodField(kind, label, rule)
    + "</div></fieldset>";
}
function renderRoomHistory(rooms) {
  const seen = new Set();
  const options = [];
  for (const room of rooms || []) {
  const id = String(room).trim();
  if (id && !seen.has(id)) {
    seen.add(id);
    options.push(id);
  }
  }
  const current = (byId("room").value || config.room || "").trim();
  if (current && !seen.has(current)) {
    options.unshift(current);
  }
  byId("room-history").innerHTML = options.map((room) => `<option value="${escapeHTML(room)}"></option>`).join("");
}
function read() {
  config.room = byId("room").value.trim();
  config.douyin_ws_base = byId("douyin_ws_base").value.trim();
  config.qiling_base = byId("qiling_base").value.trim();
  config.ui_host = byId("ui_host").value.trim();
  config.ui_port = Number(byId("ui_port").value);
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
    renderRoomHistory(config.room_history);
    byId("douyin_ws_base").value = config.douyin_ws_base || "";
    byId("qiling_base").value = config.qiling_base || "";
    byId("ui_host").value = config.ui_host || "127.0.0.1";
    byId("ui_port").value = config.ui_port ?? 8770;
    byId("idle_after_sec").value = config.idle_after_sec;
    byId("idle_cooldown_sec").value = config.idle_cooldown_sec;
    byId("max_queue").value = config.max_queue;
    byId("promos").value = (config.promos || []).join("\\n");
    byId("rules").innerHTML = kinds.map(([kind, label]) => ruleCard(kind, label, config.rules[kind])).join("");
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
    if (response.ok) {
      const result = await response.json();
      if (Array.isArray(result.room_history)) {
        config.room_history = result.room_history;
        renderRoomHistory(config.room_history);
      }
      status.textContent = "已保存";
    } else {
      status.textContent = "保存失败，请检查配置";
    }
  } catch (error) {
    status.textContent = `保存失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});
load();
</script>
</body>
</html>
"""

SAY_PAGE = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>即时播报</title>
<link rel="stylesheet" href="/static/bridge.css">
</head>
<body>
<main class="page-shell page-shell--say">
  <header class="page-header">
    <div>
      <h1 id="manual-say-heading">即时播报</h1>
      <p>直接交给器灵播报，不进入抖音消息队列。</p>
    </div>
    <a class="local-badge" href="/settings">规则/设定</a>
  </header>
  <form id="manual-say-form" class="say-page-layout" action="/api/say" method="post" aria-labelledby="manual-say-heading">
    <section class="panel history-panel" aria-labelledby="history-heading">
      <div class="section-heading">
        <div>
          <h2 id="history-heading">播报历史</h2>
          <p>最近成功播报（最多 20 条）。点击条目填入右侧；喇叭图标立即播报。</p>
        </div>
      </div>
      <ul class="history-list" id="manual-history-list" aria-live="polite">
        <li class="history-empty">正在读取历史记录…</li>
      </ul>
    </section>
    <section class="panel manual-composer" aria-label="播报编辑">
      <div class="voice-controls" aria-label="语音输入">
        <div class="field">
          <label class="field-label" for="voice-lang">语音识别语言</label>
          <select class="control" id="voice-lang" disabled>
            <option value="zh-Hans">简体中文</option>
            <option value="ja">日本語</option>
          </select>
        </div>
        <button class="button button--quiet button--record" id="voice-mic" type="button" disabled>开始录音</button>
        <p class="field-hint">本机 <a href="https://github.com/dkaraush/tinyasr" target="_blank" rel="noopener">tinyasr</a> 在浏览器内识别；录音时播报框只读，停止后可编辑。模型首次约 37 MB，会缓存在本浏览器。</p>
        <p class="status" id="voice-status" role="status" aria-live="polite"></p>
      </div>
      <div class="field">
        <label class="field-label" for="manual-text">播报内容</label>
        <textarea class="control" id="manual-text" name="text" rows="5" required disabled></textarea>
        <p class="field-hint" id="manual-text-hint">与器灵 <code>POST /v1/say</code> 一致：单句最多 400 个 Unicode 字符。</p>
      </div>
      <div class="manual-controls">
        <div class="field">
          <label class="field-label" for="manual-mood">情绪</label>
          <select class="control" id="manual-mood" name="mood" disabled></select>
        </div>
        <button class="button button--quiet" id="manual-text-clear" type="button" disabled>清除内容</button>
        <button class="button" id="manual-say-submit" type="submit" disabled>立即播报</button>
      </div>
      <p class="status" id="manual-status" role="status" aria-live="polite"></p>
    </section>
  </form>
</main>
<script src="/static/manual_say.js" defer></script>
<script src="/static/tinyasr_voice.js" defer></script>
</body>
</html>
"""


def _client_disconnected(error: BaseException) -> bool:
    if isinstance(error, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
        return True
    if isinstance(error, OSError):
        winerror = getattr(error, "winerror", None)
        if winerror in {10053, 10054}:
            return True
        if getattr(error, "errno", None) in {32, 54, 104}:
            return True
    return False


class BridgeHTTPServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address) -> None:  # noqa: ANN001
        import sys

        error = sys.exc_info()[1]
        if error is not None and _client_disconnected(error):
            return
        super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        return

    def _send(self, code: int, body: bytes, content_type: str) -> None:
        try:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            return
        except OSError as error:
            if _client_disconnected(error):
                return
            raise

    def _serve_static(self, rel: str) -> None:
        rel = rel.split("?", 1)[0]
        if not rel or ".." in rel.replace("\\", "/").split("/"):
            self._send(404, b"", "text/plain")
            return
        path = (STATIC_ROOT / rel).resolve()
        try:
            path.relative_to(STATIC_ROOT.resolve())
        except ValueError:
            self._send(404, b"", "text/plain")
            return
        if not path.is_file():
            self._send(404, b"", "text/plain")
            return
        body = path.read_bytes()
        content_type = STATIC_TYPES.get(path.suffix.lower(), "application/octet-stream")
        self._send(200, body, content_type)

    def do_GET(self) -> None:
        if self.path in {"/", "/say"}:
            self._send(200, SAY_PAGE.encode(), "text/html; charset=utf-8")
            return
        if self.path == "/settings":
            self._send(200, PAGE.encode(), "text/html; charset=utf-8")
            return
        if self.path.startswith("/static/"):
            self._serve_static(self.path[len("/static/") :])
            return
        if self.path == "/api/config":
            with self.server.lock:
                body = json.dumps(config_to_dict(self.server.holder["config"]), ensure_ascii=False).encode()
            self._send(200, body, "application/json; charset=utf-8")
            return
        if self.path == "/api/info":
            with self.server.lock:
                config = self.server.holder["config"]
                bind_host = getattr(self.server, "bind_host", config.ui_host)
                port = self.server.server_address[1]
            payload = {
                "ui_host": bind_host,
                "ui_port": port,
                "urls": ui_access_urls(bind_host, port),
            }
            body = json.dumps(payload, ensure_ascii=False).encode()
            self._send(200, body, "application/json; charset=utf-8")
            return
        self._send(404, b"", "text/plain")

    def do_POST(self) -> None:
        if self.path not in {"/api/config", "/api/reload", "/api/say", "/api/say-history/delete"}:
            self._send(404, b"", "text/plain")
            return
        if self.path == "/api/reload":
            ok, message = reload_config_from_disk(
                self.server.config_path,
                self.server.holder,
                self.server.lock,
            )
            watcher = self.server.holder.get("config_watcher")
            if watcher is not None and ok:
                watcher.note_saved()
            code = 200 if ok else 400
            body = json.dumps({"ok": ok, "message": message}, ensure_ascii=False).encode()
            self._send(code, body, "application/json")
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
        record_room_history(config)
        save_config(self.server.config_path, config)
        with self.server.lock:
            self.server.holder["config"] = config
            callback = self.server.holder.get("on_save")
        if callback is not None:
            callback(config)
        watcher = self.server.holder.get("config_watcher")
        if watcher is not None:
            watcher.note_saved()
        body = json.dumps({"ok": True, "room_history": config.room_history}, ensure_ascii=False).encode()
        self._send(200, body, "application/json")


def start_ui(config_path: Path, holder: dict, lock: threading.Lock, port: int | None = None) -> threading.Thread:
    host = normalize_ui_host(holder["config"].ui_host)
    bind_port = int(holder["config"].ui_port) if port is None else port
    server = BridgeHTTPServer((host, bind_port), Handler)
    server.holder = holder
    server.lock = lock
    server.config_path = config_path
    server.bind_host = host
    holder["server"] = server
    holder["port"] = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return thread