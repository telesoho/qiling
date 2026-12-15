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
                body = json.dumps({"room": "516466932480", "rules": {"gift": {"speak": False}}}).encode()
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/config",
                    data=body,
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    self.assertEqual(response.status, 200)
                self.assertEqual(load_config(path).room, "516466932480")
                self.assertFalse(holder["config"].rules["gift"].speak)
                self.assertEqual(calls, ["516466932480"])
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as page:
                    html = page.read().decode()
                self.assertIn("礼物", html)
                self.assertIn("推销", html)
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()