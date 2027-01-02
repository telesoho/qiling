import json
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

from rules import load_config
from ui import start_ui


class UiTests(unittest.TestCase):
    def test_save_updates_file_and_holder(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            calls = []
            holder = {"config": load_config(None), "on_save": lambda config: calls.append(config.room)}
            thread = start_ui(path, holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                body = json.dumps({
                    "room": "516466932480",
                    "rules": {
                        "gift": {
                            "speak": False,
                            "mood": "down",
                            "templates": ["欢迎{name}", "感谢{name}送礼"],
                        }
                    },
                }).encode()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/config",
                    data=body,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    self.assertEqual(response.status, 200)
                self.assertEqual(load_config(path).room, "516466932480")
                self.assertEqual(load_config(path).room_history, ["516466932480"])
                self.assertFalse(holder["config"].rules["gift"].speak)
                self.assertEqual(holder["config"].rules["gift"].mood, "down")
                self.assertEqual(holder["config"].rules["gift"].templates, ["欢迎{name}", "感谢{name}送礼"])
                self.assertEqual(calls, ["516466932480"])
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/settings", timeout=5) as page:
                    html = page.read().decode()
                self.assertIn("礼物", html)
                self.assertIn("推销", html)
                self.assertIn('href="/"', html)
                self.assertNotIn("manual-history-list", html)
                self.assertIn('["down", "劣势"]', html)
                self.assertIn("收到礼物时随机播报", html)
                self.assertIn("有人关注时随机播报", html)
                self.assertIn("观众进场时随机播报", html)
                self.assertIn("收到点赞时随机播报", html)
                self.assertIn("弹幕内容", html)
                self.assertIn('id="ui_host"', html)
                self.assertIn('id="ui_port"', html)
                self.assertNotIn("每行一条，触发时随机选用", html)
                self.assertIn('<nav class="section-nav" aria-label="页面板块">', html)
                for section_id in ("connection-settings", "idle-settings", "message-rules"):
                    self.assertIn(f'href="#{section_id}"', html)
                    self.assertIn(f'id="{section_id}"', html)
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_say_page_served(self):
        with tempfile.TemporaryDirectory() as directory:
            holder = {"config": load_config(None)}
            thread = start_ui(Path(directory) / "config.json", holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as page:
                    html = page.read().decode()
                self.assertIn("即时播报", html)
                self.assertIn("manual-history-list", html)
                self.assertIn("语音识别语言", html)
                self.assertIn("清除内容", html)
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/static/manual_say.js", timeout=5) as script:
                    js = script.read().decode()
                self.assertIn("立即播报这条", js)
                self.assertIn("history-item-main", js)
                self.assertIn("/static/manual_say.js", html)
                self.assertIn("/static/tinyasr_voice.js", html)
                self.assertIn('href="/settings"', html)
                self.assertIn("规则/设定", html)
                self.assertNotIn('class="top-nav"', html)
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/say", timeout=5) as legacy:
                    self.assertIn("即时播报", legacy.read().decode())
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_manual_say_calls_immediate_callback(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            calls = []
            holder = {
                "config": load_config(None),
                "on_say": lambda text, mood: calls.append((text, mood)) or True,
            }
            thread = start_ui(path, holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                body = json.dumps({"text": "欢迎来到直播间", "mood": "up"}).encode()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/say",
                    data=body,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    payload = json.loads(response.read().decode())
                self.assertEqual(calls, [("欢迎来到直播间", "up")])
                self.assertEqual(payload["history"], [{"text": "欢迎来到直播间", "mood": "up"}])
                self.assertEqual(load_config(path).say_history, payload["history"])
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_manual_say_rejects_unsupported_mood(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            holder = {
                "config": load_config(None),
                "on_say": lambda text, mood: calls.append((text, mood)) or True,
            }
            thread = start_ui(Path(directory) / "config.json", holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                body = json.dumps({"text": "你好", "mood": "happy"}).encode()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/say",
                    data=body,
                    headers={"Content-Type": "application/json"},
                )
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(request, timeout=5)
                self.assertEqual(error.exception.code, 400)
                self.assertEqual(calls, [])
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_static_tinyasr_script_is_served(self):
        with tempfile.TemporaryDirectory() as directory:
            holder = {"config": load_config(None)}
            thread = start_ui(Path(directory) / "config.json", holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/static/tinyasr_voice.js", timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    body = response.read(80).decode()
                self.assertIn("tinyasr", body)
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/static/bridge.css", timeout=5) as response:
                    self.assertEqual(response.status, 200)
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_delete_manual_say_history_persists(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            config = load_config(None)
            config.say_history = [
                {"text": "保留这条", "mood": "neutral"},
                {"text": "删除这条", "mood": "up"},
            ]
            holder = {"config": config}
            thread = start_ui(path, holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                body = json.dumps({"text": "删除这条", "mood": "up"}).encode()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/say-history/delete",
                    data=body,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    payload = json.loads(response.read().decode())
                expected = [{"text": "保留这条", "mood": "neutral"}]
                self.assertEqual(payload["history"], expected)
                self.assertEqual(holder["config"].say_history, expected)
                self.assertEqual(load_config(path).say_history, expected)
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()


if __name__ == "__main__":
    unittest.main()