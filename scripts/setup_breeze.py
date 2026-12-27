#!/usr/bin/env python3
"""Download Breeze-TTS-2.cpp runtime and q8_0 GGUF into app data.

器灵 does not bundle these files. After setup:

    python scripts/start_breeze.py

Weight license: BreezeBlue Research and Non-Commercial License.
Runtime license: Apache 2.0 (Breeze-TTS-2.cpp).
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

DOWNLOAD_TIMEOUT_SECONDS = 120
DOWNLOAD_ATTEMPTS = 5

BREEZE_VERSION = "v0.1.7"
RELEASE_BASE = f"https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases/download/{BREEZE_VERSION}"
WIN_ZIP = f"breeze-tts-2-{BREEZE_VERSION}-windows-x64-vulkan.zip"
LINUX_TAR = f"breeze-tts-2-{BREEZE_VERSION}-linux-x64-vulkan.tar.gz"
GGUF_NAME = "breeze-tts-2-q8_0.gguf"
GGUF_REPO = "HoppouAI/Breeze-TTS-2.cpp"
DEFAULT_HF_MIRROR = "https://hf-mirror.com"
DEFAULT_PIP_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"


def app_data_dir() -> Path:
    override = os.environ.get("QILING_APPDATA", "").strip() or os.environ.get("SIJU_APPDATA", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        base_text = os.environ.get("APPDATA", "").strip()
        base = Path(base_text) if base_text else Path.home() / "AppData" / "Roaming"
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        xdg = os.environ.get("XDG_DATA_HOME", "").strip()
        base = Path(xdg) if xdg else Path.home() / ".local" / "share"
    return base / "com.qiling.pet"


def breeze_home(root: Path) -> Path:
    return root / "breeze"


def venv_python(home: Path) -> Path:
    if os.name == "nt":
        return home / ".venv" / "Scripts" / "python.exe"
    return home / ".venv" / "bin" / "python"


def requirements_path() -> Path:
    return Path(__file__).resolve().parents[1] / "services" / "breeze-tts" / "requirements.txt"


def pip_index() -> str:
    return os.environ.get("SIJU_PIP_INDEX_URL", "").strip() or os.environ.get("QILING_PIP_INDEX_URL", "").strip() or DEFAULT_PIP_INDEX


def hf_endpoint() -> str:
    for key in ("QILING_HF_ENDPOINT", "SIJU_HF_ENDPOINT", "HF_ENDPOINT"):
        value = os.environ.get(key, "").strip().rstrip("/")
        if value:
            return value
    return DEFAULT_HF_MIRROR


def gguf_download_url() -> str:
    override = os.environ.get("QILING_BREEZE_GGUF_URL", "").strip() or os.environ.get(
        "SIJU_BREEZE_GGUF_URL", ""
    ).strip()
    if override:
        return override
    base = hf_endpoint()
    return f"{base}/{GGUF_REPO}/resolve/main/{GGUF_NAME}"


def ensure_venv(home: Path) -> Path:
    python = venv_python(home)
    if not python.is_file():
        subprocess.check_call([sys.executable, "-m", "venv", str(home / ".venv")])
    index = pip_index()
    subprocess.check_call([str(python), "-m", "pip", "install", "-i", index, "-U", "pip"])
    subprocess.check_call(
        [str(python), "-m", "pip", "install", "-i", index, "-r", str(requirements_path())]
    )
    return python


def _human_bytes(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    value = float(size)
    for unit in ("KB", "MB", "GB", "TB"):
        value /= 1024.0
        if value < 1024.0 or unit == "TB":
            return f"{value:.1f} {unit}"
    return f"{size} B"


def _progress_bar(done: int, total: int, width: int = 32) -> str:
    if total <= 0:
        return _human_bytes(done)
    ratio = min(done / total, 1.0)
    filled = int(width * ratio)
    bar = "=" * filled + (">" if filled < width else "") + " " * (width - filled - (1 if filled < width else 0))
    pct = done * 100.0 / total
    return f"[{bar}] {pct:5.1f}%  {_human_bytes(done)} / {_human_bytes(total)}"


def download(url: str, dest: Path, chunk: int = 1 << 20, *, progress: bool = False) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_suffix(dest.suffix + ".part")
    last_error: Exception | None = None
    headers_base = {"User-Agent": "qiling-setup-breeze"}

    for attempt in range(DOWNLOAD_ATTEMPTS):
        offset = partial.stat().st_size if partial.is_file() else 0
        headers = dict(headers_base)
        if offset:
            headers["Range"] = f"bytes={offset}-"
        request = urllib.request.Request(url, headers=headers)
        try:
            response = urllib.request.urlopen(request, timeout=DOWNLOAD_TIMEOUT_SECONDS)
        except urllib.error.HTTPError as error:
            if error.code != 429 and not 500 <= error.code < 600:
                raise
            last_error = error
        except (TimeoutError, ConnectionError, urllib.error.URLError) as error:
            last_error = error
        else:
            total: int | None = None
            with response:
                status = getattr(response, "status", 200)
                if offset and status == 206:
                    content_range = re.fullmatch(
                        r"bytes (\d+)-(\d+)/(\d+|\*)",
                        response.headers.get("Content-Range", ""),
                    )
                    if not content_range or int(content_range.group(1)) != offset:
                        raise RuntimeError("续传响应的 Content-Range 无效")
                    total_text = content_range.group(3)
                    total = int(total_text) if total_text != "*" else None
                    mode = "ab"
                elif status == 200:
                    offset = 0
                    length = response.headers.get("Content-Length", "")
                    total = int(length) if length.isdigit() else None
                    mode = "wb"
                else:
                    raise RuntimeError(f"不支持的 HTTP 状态：{status}")

                try:
                    with partial.open(mode) as output:
                        progress_size = offset
                        last_draw = 0.0
                        while True:
                            try:
                                data = response.read(chunk)
                            except http.client.IncompleteRead as error:
                                if error.partial:
                                    output.write(error.partial)
                                    progress_size += len(error.partial)
                                last_error = error
                                break
                            except (TimeoutError, ConnectionError, urllib.error.URLError) as error:
                                last_error = error
                                break
                            if not data:
                                break
                            output.write(data)
                            progress_size += len(data)
                            if progress:
                                now = time.monotonic()
                                if total is None:
                                    if now - last_draw >= 0.5:
                                        print(
                                            f"\r已下载 {_human_bytes(progress_size)}",
                                            end="",
                                            flush=True,
                                        )
                                        last_draw = now
                                elif now - last_draw >= 0.2 or progress_size >= total:
                                    print(
                                        f"\r{_progress_bar(progress_size, total)}",
                                        end="",
                                        flush=True,
                                    )
                                    last_draw = now
                except OSError:
                    raise

            received = partial.stat().st_size
            if total is None or received >= total:
                if progress:
                    if total:
                        print(f"\r{_progress_bar(received, total)}", flush=True)
                    else:
                        print(f"\r已下载 {_human_bytes(received)}", flush=True)
                partial.replace(dest)
                return
            if total is not None and received > total:
                raise RuntimeError("下载超出预期大小")
            last_error = RuntimeError("下载未完成，将续传")

        if attempt + 1 < DOWNLOAD_ATTEMPTS:
            delay = min(2**attempt, 15)
            print(
                f"\n下载中断（{last_error}），{delay} 秒后重试（{attempt + 1}/{DOWNLOAD_ATTEMPTS}）…",
                flush=True,
            )
            time.sleep(delay)

    raise RuntimeError(
        f"下载在 {DOWNLOAD_ATTEMPTS} 次尝试后失败；已下载部分：{partial}。最后错误：{last_error}"
    ) from last_error


def find_breeze_server(root: Path) -> Path | None:
    for path in root.rglob("breeze-server.exe" if os.name == "nt" else "breeze-server"):
        if path.is_file():
            return path
    return None


def extract_archive(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    if archive.suffix == ".zip":
        with zipfile.ZipFile(archive) as handle:
            handle.extractall(dest)
        return
    with tarfile.open(archive, "r:gz") as handle:
        handle.extractall(dest)


def runtime_download_url() -> str:
    override = os.environ.get("QILING_BREEZE_RUNTIME_URL", "").strip()
    if override:
        return override
    if os.name == "nt":
        return f"{RELEASE_BASE}/{WIN_ZIP}"
    return f"{RELEASE_BASE}/{LINUX_TAR}"


def install_runtime(home: Path) -> Path:
    runtime = home / "runtime"
    existing = find_breeze_server(runtime)
    if existing is not None:
        return existing
    local_archive = os.environ.get("QILING_BREEZE_RUNTIME_ARCHIVE", "").strip()
    if local_archive:
        archive = Path(local_archive)
        if not archive.is_file():
            raise SystemExit(f"QILING_BREEZE_RUNTIME_ARCHIVE 不是有效文件：{archive}")
        print(f"使用本地运行时包：{archive}")
        extract_archive(archive, runtime)
    else:
        if os.name == "nt":
            archive_name = WIN_ZIP
        else:
            archive_name = LINUX_TAR
        url = runtime_download_url()
        cache = home / "downloads" / archive_name
        print(f"下载运行时：{url}")
        download(url, cache)
        extract_archive(cache, runtime)
    found = find_breeze_server(runtime)
    if found is None:
        raise SystemExit(f"解压后未找到 breeze-server，请检查 {runtime}")
    return found


def install_model(home: Path) -> Path:
    models = home / "models"
    models.mkdir(parents=True, exist_ok=True)
    dest = models / GGUF_NAME
    if dest.is_file() and dest.stat().st_size > 1_000_000_000:
        return dest
    url = gguf_download_url()
    print(f"下载权重：{url}")
    print("约 3.3 GB。权重受 BreezeBlue 非商用许可约束，请自行确认使用范围。")
    download(url, dest, progress=True)
    return dest


def check(home: Path) -> dict[str, object]:
    server = find_breeze_server(home / "runtime")
    model = home / "models" / GGUF_NAME
    venv = venv_python(home)
    return {
        "home": str(home),
        "venv": str(venv) if venv.is_file() else None,
        "runtime": str(server) if server else None,
        "model": str(model) if model.is_file() else None,
        "modelBytes": model.stat().st_size if model.is_file() else 0,
        "ready": server is not None and model.is_file() and venv.is_file(),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="安装 Breeze-TTS-2.cpp 运行时与 q8_0 权重")
    parser.add_argument("--check", action="store_true", help="只打印安装状态")
    parser.add_argument("--skip-runtime", action="store_true")
    parser.add_argument("--skip-model", action="store_true")
    parser.add_argument("--skip-pip", action="store_true", help="跳过适配层 FastAPI 虚拟环境")
    args = parser.parse_args()
    root = app_data_dir()
    home = breeze_home(root)
    if args.check:
        print(json.dumps(check(home), ensure_ascii=False, indent=2))
        return 0
    print(f"应用数据目录：{home}")
    server = None
    model = None
    if not args.skip_runtime:
        server = install_runtime(home)
        print(f"运行时：{server}")
    if not args.skip_model:
        model = install_model(home)
        print(f"权重：{model}")
    if not args.skip_pip:
        venv = ensure_venv(home)
        print(f"适配层虚拟环境：{venv}")
    status = check(home)
    if not status["ready"]:
        raise SystemExit("安装未完成。用 --check 查看缺什么。")
    print()
    print("安装完成。启动：")
    print("  python scripts/start_breeze.py")
    print("适配层默认 http://127.0.0.1:8767（Swagger /docs），上游 breeze-server 8768。")
    print(f"FastAPI 虚拟环境：{venv_python(home)}")
    print("器灵设置里选「本机 Breeze TTS」，或设 QILING_BREEZE_URL。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())