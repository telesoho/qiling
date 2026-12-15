from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from rules import config_from_dict, config_to_dict, save_config

PAGE = """<!DOCTYPE html>
<meta charset="utf-8">
<title>直播回复规则</title>
<style>
  body { font: 14px sans-serif; margin: 24px; max-width: 920px; }
  label { display: block; margin: 8px 0; }
  input, textarea { width: 100%; box-sizing: border-box; }
  table { border-collapse: collapse; width: 100%; }
  td, th { border: 1px solid #ccc; padding: 4px; }
  button { margin-top: 12px; }
</style>
<h1>直播回复规则</h1>
<label>直播间号 <input id="room"></label>
<label>弹幕地址前缀 <input id="douyin_ws_base"></label>
<label>器灵地址 <input id="qiling_say"></label>
<label>没人说话多少秒后推销 <input id="idle_after_sec" type="number"></label>
<label>推销间隔秒 <input id="idle_cooldown_sec" type="number"></label>
<label>队列最多几句 <input id="max_queue" type="number"></label>
<label>推销台词（一行一句） <textarea id="promos" rows="4"></textarea></label>
<table id="rules"></table>
<button id="save">保存</button>
<p id="status"></p>
<script>
const kinds = [
  ["gift", "礼物"], ["follow", "关注"], ["chat", "弹幕"], ["enter", "进场"], ["like", "点赞"]
];
const fields = ["speak", "priority", "cooldown_sec", "min_chars", "mood", "template"];
let config = {};
function row(kind, label, rule) {
  return `<tr data-kind="${kind}"><th>${label}</th>` + fields.map((field) => {
    const value = rule[field] ?? "";
    if (field === "speak") return `<td><input data-field="${field}" type="checkbox" ${value ? "checked" : ""}></td>`;
    return `<td><input data-field="${field}" value="${String(value).replaceAll('"', "&quot;")}"></td>`;
  }).join("") + "</tr>";
}
function read() {
  config.room = room.value.trim();
  config.douyin_ws_base = douyin_ws_base.value.trim();
  config.qiling_say = qiling_say.value.trim();
  config.idle_after_sec = Number(idle_after_sec.value);
  config.idle_cooldown_sec = Number(idle_cooldown_sec.value);
  config.max_queue = Number(max_queue.value);
  config.promos = promos.value.split(/\\n/).map((line) => line.trim()).filter(Boolean);
  for (const tr of rules.querySelectorAll("tr[data-kind]")) {
    const rule = config.rules[tr.dataset.kind];
    for (const input of tr.querySelectorAll("input")) {
      rule[input.dataset.field] = input.type === "checkbox" ? input.checked : input.value;
    }
  }
}
async function load() {
  config = await (await fetch("/api/config")).json();
  room.value = config.room || "";
  douyin_ws_base.value = config.douyin_ws_base || "";
  qiling_say.value = config.qiling_say || "";
  idle_after_sec.value = config.idle_after_sec;
  idle_cooldown_sec.value = config.idle_cooldown_sec;
  max_queue.value = config.max_queue;
  promos.value = (config.promos || []).join("\\n");
  rules.innerHTML = "<tr><th>消息</th><th>念</th><th>优先级</th><th>冷却秒</th><th>最少字</th><th>情绪</th><th>模板</th></tr>"
    + kinds.map(([kind, label]) => row(kind, label, config.rules[kind])).join("");
}
save.onclick = async () => {
  read();
  const response = await fetch("/api/config", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(config)});
  status.textContent = response.ok ? "已保存" : "保存失败";
};
load();
</script>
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
        if self.path != "/api/config":
            self._send(404, b"", "text/plain")
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            data = json.loads(self.rfile.read(length).decode())
            config = config_from_dict(data)
        except (json.JSONDecodeError, TypeError, ValueError):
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