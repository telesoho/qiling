import json
import tempfile
import threading
import time
import unittest
import urllib.request
from pathlib import Path

from rules import load_config, save_config
from runtime import ConfigWatcher, reload_config_from_disk
from ui import start_ui


class RuntimeTests(unittest.TestCase):
    def test_config_watcher_reload_from_disk(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            save_config(path, load_config(None))
            calls = []
            holder = {
                "config": load_config(path),
                "on_save": lambda config: calls.append(config.room),
            }
            lock = threading.Lock()
            watcher = ConfigWatcher(path, holder, lock)
            time.sleep(0.05)
            watcher.note_saved()
            on_disk = load_config(path)
            on_disk.room = "123456789"
            save_config(path, on_disk)
            self.assertTrue(watcher.poll())
            self.assertEqual(holder["config"].room, "123456789")
            self.assertEqual(calls, ["123456789"])

    def test_api_reload_endpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            save_config(path, load_config(None))
            calls = []
            holder = {
                "config": load_config(path),
                "on_save": lambda config: calls.append(config.idle_after_sec),
            }
            thread = start_ui(path, holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                on_disk = load_config(path)
                on_disk.idle_after_sec = 33
                save_config(path, on_disk)
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/reload",
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    payload = json.loads(response.read().decode())
                self.assertTrue(payload["ok"])
                self.assertEqual(holder["config"].idle_after_sec, 33)
                self.assertEqual(calls, [33])
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()

    def test_api_info_includes_urls(self):
        with tempfile.TemporaryDirectory() as directory:
            config = load_config(None)
            config.ui_host = "0.0.0.0"
            holder = {"config": config}
            thread = start_ui(Path(directory) / "config.json", holder, threading.Lock(), port=0)
            port = holder["port"]
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/info", timeout=5) as response:
                    payload = json.loads(response.read().decode())
                self.assertEqual(payload["ui_host"], "0.0.0.0")
                self.assertTrue(any("127.0.0.1" in url for url in payload["urls"]))
            finally:
                holder["server"].shutdown()
                thread.join(timeout=5)
                holder["server"].server_close()


if __name__ == "__main__":
    unittest.main()