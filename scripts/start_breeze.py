#!/usr/bin/env python3
"""Start breeze-server and the qiling Breeze adapter.

器灵 does not spawn this. Extra args after `--` go to the adapter only.

    python scripts/start_breeze.py
    python scripts/start_breeze.py -- --port 8767
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

from setup_breeze import GGUF_NAME, app_data_dir, breeze_home, check, venv_python


def server_script() -> Path:
    return Path(__file__).resolve().parents[1] / "services" / "breeze-tts" / "server.py"


def upstream_port() -> int:
    raw = os.environ.get("QILING_BREEZE_UPSTREAM_PORT", "8768").strip()
    try:
        return int(raw)
    except ValueError:
        return 8768


def adapter_port() -> int:
    raw = os.environ.get("QILING_BREEZE_PORT", "8767").strip()
    try:
        return int(raw)
    except ValueError:
        return 8767


def launch_upstream(server: Path, model: Path, host: str, port: int, voices_dir: Path) -> list[str]:
    voices_dir.mkdir(parents=True, exist_ok=True)
    return [
        str(server),
        str(model),
        "--host",
        host,
        "--port",
        str(port),
        "--voices-dir",
        str(voices_dir),
    ]


def launch_adapter(python: Path, host: str, port: int, upstream: str, extra: list[str]) -> list[str]:
    cmd = [str(python), str(server_script()), "--host", host, "--port", str(port), "--upstream", upstream]
    cmd.extend(extra)
    return cmd


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="启动 Breeze-TTS-2 上游与器灵适配层")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--upstream-port", type=int, default=None)
    parser.add_argument("--port", type=int, default=None, help="适配层端口，默认 8767")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("adapter_args", nargs="*", help="放在 -- 之后的适配层参数")
    args, unknown = parser.parse_known_args(argv)
    if unknown and unknown[0] == "--":
        args.adapter_args = unknown[1:] + args.adapter_args

    home = breeze_home(app_data_dir())
    status = check(home)
    if args.check:
        import json

        print(json.dumps(status, ensure_ascii=False, indent=2))
        return 0 if status.get("ready") else 2
    python = venv_python(home)
    if not status.get("ready") or not python.is_file():
        print("Breeze 尚未安装完整。先运行 python scripts/setup_breeze.py", file=sys.stderr)
        return 2

    server = Path(str(status["runtime"]))
    model = home / "models" / GGUF_NAME
    up_port = args.upstream_port if args.upstream_port is not None else upstream_port()
    ad_port = args.port if args.port is not None else adapter_port()
    upstream_url = f"http://{args.host}:{up_port}"
    voices_dir = home / "voices"

    upstream_cmd = launch_upstream(server, model, args.host, up_port, voices_dir)
    adapter_cmd = launch_adapter(python, args.host, ad_port, upstream_url, list(args.adapter_args))

    upstream = subprocess.Popen(upstream_cmd)
    try:
        time.sleep(1.5)
        adapter = subprocess.Popen(adapter_cmd)
    except Exception:
        upstream.terminate()
        raise

    def shutdown(*_args: object) -> None:
        for proc in (adapter, upstream):
            if proc.poll() is None:
                proc.terminate()

    if os.name == "nt":
        signal.signal(signal.SIGINT, shutdown)
        signal.signal(signal.SIGTERM, shutdown)
    else:
        signal.signal(signal.SIGINT, shutdown)
        signal.signal(signal.SIGTERM, shutdown)

    try:
        while True:
            if upstream.poll() is not None:
                print(f"breeze-server exited {upstream.returncode}", file=sys.stderr)
                adapter.terminate()
                return upstream.returncode or 1
            if adapter.poll() is not None:
                print(f"breeze adapter exited {adapter.returncode}", file=sys.stderr)
                upstream.terminate()
                return adapter.returncode or 1
            time.sleep(0.5)
    except KeyboardInterrupt:
        shutdown()
        return 0


if __name__ == "__main__":
    raise SystemExit(main())