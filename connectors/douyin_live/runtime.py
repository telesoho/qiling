from __future__ import annotations

import json
import socket
import threading
from pathlib import Path

from rules import Config, config_to_dict, load_config, normalize_ui_host


def lan_ipv4_addresses() -> list[str]:
    found: list[str] = []
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("8.8.8.8", 80))
        found.append(probe.getsockname()[0])
        probe.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and ip not in found:
                found.append(ip)
    except OSError:
        pass
    return found


def ui_access_hosts(bind_host: str) -> list[str]:
    host = normalize_ui_host(bind_host)
    if host == "0.0.0.0":
        hosts = lan_ipv4_addresses() + ["127.0.0.1"]
    else:
        hosts = [host]
    unique: list[str] = []
    for item in hosts:
        if item not in unique:
            unique.append(item)
    return unique


def ui_access_urls(bind_host: str, port: int) -> list[str]:
    return [f"http://{host}:{port}" for host in ui_access_hosts(bind_host)]


def print_ui_banner(bind_host: str, port: int) -> None:
    print("抖音直播桥接 · 管理页")
    for base in ui_access_urls(bind_host, port):
        print(f"  即时播报 {base}/")
        print(f"  回复规则 {base}/settings")
    if normalize_ui_host(bind_host) == "0.0.0.0":
        print("  手机请用与电脑同一 Wi-Fi，在浏览器打开上述局域网地址。")
        print("  注意：非 HTTPS 时手机可能无法使用麦克风录音，文字播报仍可用。")


def configs_equal(left: Config, right: Config) -> bool:
    return config_to_dict(left) == config_to_dict(right)


def apply_config(holder: dict, lock: threading.Lock, config: Config) -> bool:
    """Push config into holder and optional on_save callback. Returns True if applied."""
    with lock:
        current = holder.get("config")
        if isinstance(current, Config) and configs_equal(current, config):
            return False
        holder["config"] = config
        callback = holder.get("on_save")
    if callback is not None:
        callback(config)
    return True


def reload_config_from_disk(config_path: Path, holder: dict, lock: threading.Lock) -> tuple[bool, str]:
    try:
        config = load_config(config_path)
    except (OSError, json.JSONDecodeError, TypeError, ValueError) as error:
        return False, f"读取配置失败：{error}"
    if apply_config(holder, lock, config):
        return True, "已从磁盘重新加载配置"
    return True, "配置无变化"


class ConfigWatcher:
    def __init__(self, config_path: Path, holder: dict, lock: threading.Lock):
        self.config_path = config_path
        self.holder = holder
        self.lock = lock
        self._mtime = 0.0
        self._touch_mtime()

    def _touch_mtime(self) -> None:
        try:
            self._mtime = self.config_path.stat().st_mtime
        except OSError:
            self._mtime = 0.0

    def poll(self) -> bool:
        try:
            mtime = self.config_path.stat().st_mtime
        except OSError:
            return False
        if mtime <= self._mtime:
            return False
        self._mtime = mtime
        ok, message = reload_config_from_disk(self.config_path, self.holder, self.lock)
        if ok and message.startswith("已从磁盘"):
            print(message)
        elif not ok:
            print(message)
        return ok

    def note_saved(self) -> None:
        self._touch_mtime()