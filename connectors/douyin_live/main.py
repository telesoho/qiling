from __future__ import annotations

import argparse
import json
import shutil
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from queue import SpeechQueue
from rules import Config, load_config, parse_message, qiling_say_url, say_payload
from runtime import ConfigWatcher, print_ui_banner
from ui import start_ui

HERE = Path(__file__).resolve().parent
_LAST_QILING_WARN = 0.0


class Bridge:
    def __init__(self, config: Config, post, clock=None):
        self.post = post
        self.clock = clock or time.monotonic
        self.lock = threading.Lock()
        self.speech_lock = threading.Lock()
        now = self.clock()
        self.config = config
        self.queue = SpeechQueue(
            config.idle_after_sec,
            config.idle_cooldown_sec,
            config.max_queue,
            list(config.promos),
            boot=now,
            merge_enter=config.rules["enter"].merge_enter,
        )

    def replace_config(self, config: Config) -> None:
        with self.lock:
            self.config = config
            self.queue.apply_settings(
                config.idle_after_sec,
                config.idle_cooldown_sec,
                config.max_queue,
                list(config.promos),
                merge_enter=config.rules["enter"].merge_enter,
            )

    def handle_payload(self, payload: dict) -> None:
        event = parse_message(payload)
        if event is None:
            return
        with self.lock:
            rule = self.config.rules.get(event.kind)
            if rule is None:
                return
            self.queue.offer(event, rule, self.clock())

    def tick(self) -> None:
        with self.speech_lock:
            with self.lock:
                item = self.queue.ready(self.clock())
                base = self.config.qiling_base
            if item is None:
                return
            text, mood, say_target = item
            url = qiling_say_url(base, say_target)
            if not self.post(url, say_payload(text, mood)):
                with self.lock:
                    self.queue.push_front(text, mood, say_target)
                return
            with self.lock:
                self.queue.mark_spoken(self.clock(), text)

    def say_now(self, text: str, mood: str) -> bool:
        with self.speech_lock:
            with self.lock:
                url = qiling_say_url(self.config.qiling_base)
            if not self.post(url, say_payload(text, mood)):
                return False
            with self.lock:
                self.queue.mark_spoken(self.clock(), text)
            return True


def http_post(url: str, body: dict) -> bool:
    global _LAST_QILING_WARN
    data = json.dumps(body, ensure_ascii=False).encode()
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(request, timeout=5).read()
        return True
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        now = time.monotonic()
        if now - _LAST_QILING_WARN >= 30:
            _LAST_QILING_WARN = now
            print(
                f"器灵未就绪（{error}）。请先启动器灵并确认 "
                "http://127.0.0.1:8766/v1/health 返回 ok，桥接会继续重试。"
            )
        return False


def room_url(config: Config) -> str:
    if not config.room:
        return ""
    base = config.douyin_ws_base
    if not base.endswith("/"):
        base += "/"
    return base + config.room


def serve_ws(bridge: Bridge, stop: threading.Event) -> None:
    import websocket

    while not stop.is_set():
        with bridge.lock:
            url = room_url(bridge.config)
        if not url:
            time.sleep(0.5)
            continue
        closed = threading.Event()

        def on_message(_ws, raw: str) -> None:
            if raw == "ping":
                return
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                return
            if isinstance(payload, dict):
                bridge.handle_payload(payload)

        def on_close(_ws, _status, _message) -> None:
            closed.set()

        app = websocket.WebSocketApp(url, on_message=on_message, on_close=on_close)
        threading.Thread(target=app.run_forever, daemon=True).start()
        while not stop.is_set() and not closed.is_set():
            with bridge.lock:
                changed = room_url(bridge.config) != url
            if changed:
                app.close()
                break
            time.sleep(0.5)
        app.close()
        closed.wait(timeout=2)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=HERE / "config.json")
    parser.add_argument(
        "--no-config-watch",
        action="store_true",
        help="关闭 config.json 热加载（默认开启，约每 0.2 秒检查一次）",
    )
    args = parser.parse_args()
    if not args.config.is_file():
        shutil.copyfile(HERE / "config.example.json", args.config)
    config = load_config(args.config)
    bridge = Bridge(config, post=http_post)
    holder = {"config": config, "on_save": bridge.replace_config, "on_say": bridge.say_now}
    watcher = ConfigWatcher(args.config, holder, bridge.lock)
    holder["config_watcher"] = watcher
    start_ui(args.config, holder, bridge.lock)
    print_ui_banner(holder["config"].ui_host, holder["port"])
    stop = threading.Event()
    threading.Thread(target=serve_ws, args=(bridge, stop), daemon=True).start()
    while True:
        if not args.no_config_watch:
            watcher.poll()
        bridge.tick()
        time.sleep(0.2)


if __name__ == "__main__":
    main()