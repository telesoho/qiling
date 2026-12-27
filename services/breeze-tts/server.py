#!/usr/bin/env python3
"""Breeze-TTS-2 适配层：对外是器灵语音 API，对内连 breeze-server。

用户自行启动本进程和上游 breeze-server；器灵不拉起它们。
默认监听 http://127.0.0.1:8767，上游默认 http://127.0.0.1:8768。

    python services/breeze-tts/server.py --self-check
    python services/breeze-tts/server.py --port 8767
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Annotated, Any, BinaryIO, Iterator

from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

_COSY = Path(__file__).resolve().parent.parent / "cosyvoice-tts"
if str(_COSY) not in sys.path:
    sys.path.insert(0, str(_COSY))
from prompt_check import assess, wav_duration_secs  # noqa: E402

ENGINE = "breeze-tts-2"
BUILTIN_ID = "child-girl-zero-shot"
BUILTIN_NAME = "器灵（默认）"
SAMPLE_RATE = 24_000
DEFAULT_ADAPTER_PORT = 8767
DEFAULT_UPSTREAM_PORT = 8768
MAX_SPEECH_BODY = 16_000
MAX_UPLOAD_BODY = 10 * 1024 * 1024
VOICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
DEFAULT_INSTRUCTION = (
    "一位清澈自然的儿童女孩，语速适中，发音标准，适合温柔地讲解和陪伴。"
)
STREAM_PCM_CHUNK = 4800


def _default_upstream() -> str:
    return os.environ.get("QILING_BREEZE_UPSTREAM", f"http://127.0.0.1:{DEFAULT_UPSTREAM_PORT}").rstrip("/")


_UPSTREAM = _default_upstream()


def upstream_base() -> str:
    return _UPSTREAM


def set_upstream(url: str) -> None:
    global _UPSTREAM
    _UPSTREAM = url.rstrip("/")


STATE_DIR = (
    Path(os.environ.get("QILING_BREEZE_STATE", "")).expanduser()
    if os.environ.get("QILING_BREEZE_STATE", "").strip()
    else None
)
DEFAULT_FILE = "default.json"
app = FastAPI(title="器灵 Breeze 语音 API", version="0.1.0")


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


def breeze_state_dir() -> Path:
    if STATE_DIR is not None:
        return STATE_DIR
    return app_data_dir() / "breeze"


def prompt_paths(root: Path) -> tuple[Path, Path]:
    wav = Path(
        os.environ.get("QILING_BREEZE_PROMPT_WAV", "") or os.environ.get("QILING_COSYVOICE_PROMPT_WAV", "")
    ).expanduser()
    text = Path(
        os.environ.get("QILING_BREEZE_PROMPT_TEXT", "") or os.environ.get("QILING_COSYVOICE_PROMPT_TEXT", "")
    ).expanduser()
    if not str(wav).strip():
        wav = root / "voice-prompt-girl-child.wav"
    if not str(text).strip():
        text = root / "voice-prompt-girl-child.txt"
    return wav, text


def pcm_frame(pcm: bytes) -> bytes:
    return b"\x01" + len(pcm).to_bytes(4, "little") + pcm


def fail_frame(reason: str) -> bytes:
    text = reason if reason in {"cancelled", "failed"} else "failed"
    return b"\x02" + text.encode("ascii")


class HealthBody(BaseModel):
    ok: bool
    engine: str
    model: str
    voice: str
    defaultVoice: str
    voiceCount: int
    sampleRate: int
    device: str
    precision: str
    promptSeconds: float


class SpeechRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    input: str | None = None
    text: str | None = None
    voice: str | None = None
    voice_id: str | None = None
    dialect: str | None = None
    request_id: int | str | None = None
    id: int | str | None = None
    epoch: int | str | None = None
    stream: bool = False


class CancelRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    before: int | None = None
    request_id: int | str | None = None
    id: int | str | None = None


class CancelOk(BaseModel):
    ok: bool = True


class VoiceView(BaseModel):
    id: str
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    promptSeconds: float
    sampleRate: int
    createdAt: str
    builtin: bool


class VoiceBody(BaseModel):
    ok: bool = True
    voice: VoiceView


class VoiceListBody(BaseModel):
    ok: bool = True
    defaultVoice: str
    voices: list[VoiceView]


class DefaultVoiceBody(BaseModel):
    ok: bool = True
    defaultVoice: str


class VoicePatchRequest(BaseModel):
    name: str | None = None
    description: str | None = None


class StreamGate:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._live: dict[str, threading.Event] = {}
        self._dead: set[str] = set()
        self._before: int | None = None

    def register(self, request_id: str) -> threading.Event:
        event = threading.Event()
        with self._lock:
            self._live[request_id] = event
            if request_id in self._dead:
                self._dead.discard(request_id)
                event.set()
            if self._before is not None and request_id.isdigit() and int(request_id) < self._before:
                event.set()
        return event

    def finish(self, request_id: str) -> None:
        with self._lock:
            self._live.pop(request_id, None)

    def allowed(self, request_id: str) -> bool:
        with self._lock:
            event = self._live.get(request_id)
            if event is not None and event.is_set():
                return False
            if request_id in self._dead:
                return False
            if self._before is not None and request_id.isdigit() and int(request_id) < self._before:
                return False
        return True

    def apply_cancel(self, body: CancelRequest) -> None:
        with self._lock:
            if body.before is not None:
                self._before = int(body.before)
                for request_id, event in self._live.items():
                    if request_id.isdigit() and int(request_id) < self._before:
                        event.set()
            for value in (body.request_id, body.id):
                if value is None or value == "":
                    continue
                request_id = str(value)
                self._dead.add(request_id)
                event = self._live.get(request_id)
                if event is not None:
                    event.set()


GATE = StreamGate()
ACTIVE_UPSTREAM: dict[str, urllib.request.addinfourl] = {}
ACTIVE_LOCK = threading.Lock()


def upstream_request(
    method: str,
    path: str,
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 180.0,
) -> tuple[int, dict[str, str], bytes]:
    url = f"{upstream_base()}{path}"
    req_headers = dict(headers or {})
    if data is not None and "Content-Type" not in req_headers:
        req_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status = response.status
            hdrs = {key.lower(): value for key, value in response.headers.items()}
            body = response.read()
            return status, hdrs, body
    except urllib.error.HTTPError as exc:
        hdrs = {key.lower(): value for key, value in exc.headers.items()} if exc.headers else {}
        body = exc.read()
        return exc.code, hdrs, body
    except urllib.error.URLError as exc:
        raise ConnectionError(str(exc)) from exc


def upstream_json(method: str, path: str, payload: Any | None = None, timeout: float = 60.0) -> tuple[int, Any]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    status, _, body = upstream_request(method, path, data=data, timeout=timeout)
    if not body:
        return status, None
    try:
        return status, json.loads(body.decode("utf-8"))
    except json.JSONDecodeError:
        return status, body.decode("utf-8", "replace")


def upstream_ready() -> tuple[bool, str]:
    try:
        status, payload = upstream_json("GET", "/health", timeout=2.0)
    except ConnectionError as exc:
        return False, f"上游 breeze-server 没开（{upstream_base()}）：{exc}"
    if status != 200 or not isinstance(payload, dict):
        return False, "上游健康检查异常。"
    if payload.get("status") != "ok":
        return False, "上游尚未就绪。"
    if payload.get("loaded") is False:
        return False, "上游模型尚未加载到 GPU。"
    return True, ""


def default_voice_id() -> str:
    path = breeze_state_dir() / DEFAULT_FILE
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        voice = str(data.get("defaultVoice", "")).strip()
        if voice and VOICE_ID_RE.match(voice):
            return voice
    except (OSError, json.JSONDecodeError, TypeError):
        pass
    return BUILTIN_ID


def set_default_voice_id(voice_id: str) -> None:
    root = breeze_state_dir()
    root.mkdir(parents=True, exist_ok=True)
    (root / DEFAULT_FILE).write_text(json.dumps({"defaultVoice": voice_id}, ensure_ascii=False), encoding="utf-8")


def spoken_line(body: SpeechRequest) -> str:
    if body.input is not None:
        return body.input
    if body.text is not None:
        return body.text
    return ""


def request_id_of(body: SpeechRequest) -> str:
    for value in (body.request_id, body.id, body.epoch):
        if value is None or value == "":
            continue
        return str(value)
    return "0"


def requested_voice(body: SpeechRequest, fallback: str) -> str:
    for value in (body.voice, body.voice_id):
        if value is not None and str(value).strip():
            return str(value).strip()
    return fallback


def encode_multipart(fields: dict[str, str], files: dict[str, tuple[str, bytes]]) -> tuple[bytes, str]:
    boundary = f"qiling-breeze-{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for key, value in fields.items():
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(f'Content-Disposition: form-data; name="{key}"\r\n\r\n'.encode())
        chunks.append(value.encode("utf-8"))
        chunks.append(b"\r\n")
    for key, (filename, content) in files.items():
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(
            f'Content-Disposition: form-data; name="{key}"; filename="{filename}"\r\n'.encode()
        )
        chunks.append(b"Content-Type: application/octet-stream\r\n\r\n")
        chunks.append(content)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def breeze_voice_to_view(item: dict[str, Any]) -> VoiceView:
    voice_id = str(item.get("id", ""))
    seconds = float(item.get("seconds", 0.0) or 0.0)
    return VoiceView(
        id=voice_id,
        name=voice_id if voice_id != BUILTIN_ID else BUILTIN_NAME,
        description=str(item.get("description", "") or ""),
        tags=[],
        promptSeconds=seconds,
        sampleRate=SAMPLE_RATE,
        createdAt=time.strftime("%Y-%m-%dT%H:%M:%S"),
        builtin=voice_id == BUILTIN_ID,
    )


def list_upstream_voices() -> list[VoiceView]:
    status, payload = upstream_json("GET", "/v1/voices", timeout=5.0)
    if status != 200 or not isinstance(payload, list):
        return []
    return [breeze_voice_to_view(item) for item in payload if isinstance(item, dict)]


def voice_exists(voice_id: str) -> bool:
    status, payload = upstream_json("GET", f"/v1/voices/{voice_id}", timeout=5.0)
    return status == 200 and isinstance(payload, dict)


def health_payload() -> HealthBody:
    default = default_voice_id()
    voices = list_upstream_voices()
    count = len(voices) if voices else (1 if default else 0)
    return HealthBody(
        ok=True,
        engine=ENGINE,
        model="Breeze-TTS-2-GGUF",
        voice=default,
        defaultVoice=default,
        voiceCount=max(count, 1),
        sampleRate=SAMPLE_RATE,
        device="gpu",
        precision="gguf",
        promptSeconds=0.0,
    )


def iter_repack_pcm(reader: BinaryIO, cancel: threading.Event) -> Iterator[bytes]:
    pending = bytearray()
    emitted = False
    while True:
        if cancel.is_set():
            yield fail_frame("cancelled")
            return
        chunk = reader.read(8192)
        if not chunk:
            break
        pending.extend(chunk)
        while len(pending) >= STREAM_PCM_CHUNK:
            if cancel.is_set():
                yield fail_frame("cancelled")
                return
            piece = bytes(pending[:STREAM_PCM_CHUNK])
            del pending[:STREAM_PCM_CHUNK]
            yield pcm_frame(piece)
            emitted = True
    if pending and not cancel.is_set():
        yield pcm_frame(bytes(pending))
        emitted = True
    if cancel.is_set():
        yield fail_frame("cancelled")
        return
    if not emitted:
        yield fail_frame("failed")
        return
    yield b"\x00"


def close_active_upstream() -> None:
    with ACTIVE_LOCK:
        for conn in list(ACTIVE_UPSTREAM.values()):
            try:
                conn.close()
            except OSError:
                pass
        ACTIVE_UPSTREAM.clear()


def bootstrap_default_voice() -> None:
    root = app_data_dir()
    wav, text_path = prompt_paths(root)
    if not wav.is_file() or not text_path.is_file():
        return
    try:
        transcript = text_path.read_text(encoding="utf-8")
    except OSError:
        return
    duration = wav_duration_secs(wav)
    ok, _, spoken = assess(transcript, duration)
    if not ok or not spoken:
        return
    if voice_exists(BUILTIN_ID):
        set_default_voice_id(BUILTIN_ID)
        return
    body, content_type = encode_multipart(
        {"ref_text": spoken, "name": BUILTIN_ID},
        {"ref_audio": (wav.name, wav.read_bytes())},
    )
    status, _, raw = upstream_request("POST", "/v1/voices", data=body, headers={"Content-Type": content_type})
    if status in {200, 201}:
        set_default_voice_id(BUILTIN_ID)
        sys.stderr.write(f"qiling breeze bootstrap voice id={BUILTIN_ID}\n")
    else:
        sys.stderr.write(f"qiling breeze bootstrap skipped: HTTP {status} {raw[:200]!r}\n")


def parse_port(value: object | None, default: int = DEFAULT_ADAPTER_PORT) -> int:
    if value is None:
        return default
    text = str(value).strip()
    if not text:
        return default
    port = int(text)
    if port < 1 or port > 65535:
        raise ValueError("端口要在 1 到 65535")
    return port


def body_limit_for(method: str, path: str) -> int:
    route = path.rstrip("/")
    if method == "POST" and route == "/v1/voices":
        return MAX_UPLOAD_BODY
    if method == "PUT" and route.endswith("/prompt"):
        return MAX_UPLOAD_BODY
    return MAX_SPEECH_BODY


@app.middleware("http")
async def limit_body(request: Request, call_next):
    if request.method in {"POST", "PUT", "PATCH"}:
        raw = request.headers.get("content-length")
        if raw is not None:
            try:
                length = int(raw)
            except ValueError:
                length = -1
            limit = body_limit_for(request.method, request.url.path)
            if length < 0 or length > limit:
                error = "audio_too_large" if limit == MAX_UPLOAD_BODY else "too_large"
                return JSONResponse({"error": error}, status_code=413)
    return await call_next(request)


def upstream_not_ready() -> JSONResponse | None:
    ready, detail = upstream_ready()
    if ready:
        return None
    return JSONResponse({"ok": False, "error": "model_not_loaded", "detail": detail}, status_code=503)


@app.get("/health", response_model=HealthBody)
@app.get("/v1/health", response_model=HealthBody)
def health() -> HealthBody | JSONResponse:
    blocked = upstream_not_ready()
    if blocked is not None:
        return blocked
    return health_payload()


@app.get("/v1/voices", response_model=VoiceListBody)
def list_voices() -> VoiceListBody | JSONResponse:
    blocked = upstream_not_ready()
    if blocked is not None:
        return blocked
    return VoiceListBody(ok=True, defaultVoice=default_voice_id(), voices=list_upstream_voices())


@app.get("/v1/voices/{voice_id}", response_model=VoiceBody)
def get_voice(voice_id: str) -> VoiceBody | JSONResponse:
    if voice_id == BUILTIN_ID and not voice_exists(BUILTIN_ID):
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    status, payload = upstream_json("GET", f"/v1/voices/{voice_id}")
    if status == 404:
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    if status != 200 or not isinstance(payload, dict):
        return JSONResponse({"error": "upstream_error"}, status_code=status if status >= 400 else 502)
    return VoiceBody(ok=True, voice=breeze_voice_to_view(payload))


@app.post("/v1/voices", response_model=VoiceBody)
async def create_voice(
    prompt_text: Annotated[str, Form()],
    prompt_audio: Annotated[UploadFile, File()],
    voice_id: Annotated[str | None, Form()] = None,
    name: Annotated[str | None, Form()] = None,
    description: Annotated[str | None, Form()] = None,
) -> VoiceBody | JSONResponse:
    blocked = upstream_not_ready()
    if blocked is not None:
        return blocked
    spoken = prompt_text.strip()
    audio_bytes = await prompt_audio.read()
    if not spoken or not audio_bytes:
        return JSONResponse({"error": "prompt_text_empty"}, status_code=400)
    resolved_id = (voice_id or "").strip() or f"voice-{uuid.uuid4().hex[:8]}"
    if not VOICE_ID_RE.match(resolved_id):
        return JSONResponse({"error": "bad_voice_id"}, status_code=400)
    upstream_fields = {"ref_text": spoken, "name": resolved_id}
    if description and description.strip():
        upstream_fields["description"] = description.strip()
    body, body_type = encode_multipart(
        upstream_fields,
        {"ref_audio": (prompt_audio.filename or "prompt.wav", audio_bytes)},
    )
    status, _, _ = upstream_request("POST", "/v1/voices", data=body, headers={"Content-Type": body_type})
    if status == 409:
        return JSONResponse({"error": "voice_exists", "voice": resolved_id}, status_code=409)
    if status not in {200, 201}:
        return JSONResponse({"error": "register_failed"}, status_code=status if status >= 400 else 502)
    _, payload = upstream_json("GET", f"/v1/voices/{resolved_id}")
    view = breeze_voice_to_view(payload if isinstance(payload, dict) else {"id": resolved_id})
    if name and name.strip():
        view = view.model_copy(update={"name": name.strip()})
    return VoiceBody(ok=True, voice=view)


@app.patch("/v1/voices/{voice_id}", response_model=VoiceBody)
def patch_voice(voice_id: str, body: VoicePatchRequest) -> VoiceBody | JSONResponse:
    if voice_id == BUILTIN_ID:
        return JSONResponse({"error": "builtin_voice"}, status_code=400)
    patch = body.model_dump(exclude_unset=True)
    upstream_fields: dict[str, str] = {}
    if "description" in patch:
        upstream_fields["description"] = str(patch.get("description") or "")
    status, payload = upstream_json("PATCH", f"/v1/voices/{voice_id}", upstream_fields)
    if status == 404:
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    if status != 200 or not isinstance(payload, dict):
        return JSONResponse({"error": "upstream_error"}, status_code=status if status >= 400 else 502)
    view = breeze_voice_to_view(payload)
    if patch.get("name"):
        view = view.model_copy(update={"name": str(patch["name"])})
    return VoiceBody(ok=True, voice=view)


@app.delete("/v1/voices/{voice_id}")
def delete_voice(voice_id: str) -> JSONResponse:
    if voice_id == BUILTIN_ID:
        return JSONResponse({"error": "builtin_voice"}, status_code=400)
    status, _ = upstream_json("DELETE", f"/v1/voices/{voice_id}")
    if status == 404:
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    if status != 200:
        return JSONResponse({"error": "upstream_error"}, status_code=status if status >= 400 else 502)
    if default_voice_id() == voice_id:
        set_default_voice_id(BUILTIN_ID)
    return JSONResponse({"ok": True, "voice": voice_id})


@app.put("/v1/voices/{voice_id}/prompt", response_model=VoiceBody)
async def replace_prompt(
    voice_id: str,
    prompt_text: Annotated[str, Form()],
    prompt_audio: Annotated[UploadFile, File()],
) -> VoiceBody | JSONResponse:
    if voice_id == BUILTIN_ID:
        return JSONResponse({"error": "builtin_voice"}, status_code=400)
    spoken = prompt_text.strip()
    audio_bytes = await prompt_audio.read()
    if not spoken or not audio_bytes:
        return JSONResponse({"error": "prompt_text_empty"}, status_code=400)
    body, body_type = encode_multipart(
        {"ref_text": spoken, "name": voice_id},
        {"ref_audio": (prompt_audio.filename or "prompt.wav", audio_bytes)},
    )
    status, _, _ = upstream_request("POST", "/v1/voices", data=body, headers={"Content-Type": body_type})
    if status == 404:
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    if status not in {200, 201}:
        return JSONResponse({"error": "register_failed"}, status_code=status if status >= 400 else 502)
    _, payload = upstream_json("GET", f"/v1/voices/{voice_id}")
    view = breeze_voice_to_view(payload if isinstance(payload, dict) else {"id": voice_id})
    return VoiceBody(ok=True, voice=view)


@app.post("/v1/voices/{voice_id}/default", response_model=DefaultVoiceBody)
def set_default_voice(voice_id: str) -> DefaultVoiceBody | JSONResponse:
    if voice_id == BUILTIN_ID and not voice_exists(BUILTIN_ID):
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    if not voice_exists(voice_id):
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    set_default_voice_id(voice_id)
    return DefaultVoiceBody(ok=True, defaultVoice=voice_id)


@app.post("/v1/audio/cancel", response_model=CancelOk)
def cancel(body: CancelRequest) -> JSONResponse:
    try:
        GATE.apply_cancel(body)
    except (TypeError, ValueError):
        return JSONResponse({"error": "bad_cancel"}, status_code=400)
    close_active_upstream()
    return JSONResponse({"ok": True})


def open_upstream_speech(upstream_body: dict[str, Any]) -> urllib.request.addinfourl:
    data = json.dumps(upstream_body).encode("utf-8")
    req = urllib.request.Request(
        f"{upstream_base()}/v1/audio/speech",
        data=data,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    return urllib.request.urlopen(req, timeout=180.0)


@app.post("/v1/audio/speech")
def speech(body: SpeechRequest) -> Response:
    blocked = upstream_not_ready()
    if blocked is not None:
        return blocked
    line = " ".join(spoken_line(body).split())
    if not line:
        return JSONResponse({"error": "empty"}, status_code=400)
    if len(line) > 400:
        return JSONResponse({"error": "too_long"}, status_code=400)
    default = default_voice_id()
    voice_id = requested_voice(body, default)
    use_instruction = voice_id == BUILTIN_ID and not voice_exists(BUILTIN_ID)
    if not use_instruction and not voice_exists(voice_id):
        return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
    request_id = request_id_of(body)
    upstream_body: dict[str, Any] = {
        "input": line,
        "response_format": "pcm" if body.stream else "wav",
        "stream_format": "audio",
    }
    if use_instruction:
        upstream_body["instructions"] = os.environ.get("QILING_BREEZE_INSTRUCTION", DEFAULT_INSTRUCTION)
    else:
        upstream_body["voice"] = voice_id
    cancel = GATE.register(request_id)
    try:
        response = open_upstream_speech(upstream_body)
    except urllib.error.HTTPError as exc:
        GATE.finish(request_id)
        if exc.code == 404:
            return JSONResponse({"error": "voice_not_found", "voice": voice_id}, status_code=404)
        if exc.code == 409:
            return JSONResponse({"error": "cancelled"}, status_code=409)
        payload = exc.read()
        return JSONResponse(
            {"error": "synthesize_failed", "detail": payload[:200].decode("utf-8", "replace")},
            status_code=exc.code,
        )
    except urllib.error.URLError as exc:
        GATE.finish(request_id)
        return JSONResponse({"error": "upstream_unreachable", "detail": str(exc)}, status_code=503)

    with ACTIVE_LOCK:
        ACTIVE_UPSTREAM[request_id] = response

    if body.stream:
        def stream_body() -> Iterator[bytes]:
            try:
                yield from iter_repack_pcm(response, cancel)
            finally:
                with ACTIVE_LOCK:
                    ACTIVE_UPSTREAM.pop(request_id, None)
                GATE.finish(request_id)
                response.close()

        return StreamingResponse(
            stream_body(),
            media_type="application/octet-stream",
            headers={
                "X-Sample-Rate": str(SAMPLE_RATE),
                "X-Voice-Id": voice_id,
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    try:
        wav = response.read()
    finally:
        with ACTIVE_LOCK:
            ACTIVE_UPSTREAM.pop(request_id, None)
        GATE.finish(request_id)
        response.close()
    if cancel.is_set():
        return JSONResponse({"error": "cancelled"}, status_code=409)
    return Response(content=wav, media_type="audio/wav", headers={"X-Voice-Id": voice_id})


def run_self_check() -> None:
    assert pcm_frame(b"ab") == b"\x01\x02\x00\x00\x00ab"
    assert fail_frame("cancelled") == b"\x02cancelled"
    assert spoken_line(SpeechRequest(input="你好")) == "你好"
    assert spoken_line(SpeechRequest(text="a", input="b")) == "b"
    assert request_id_of(SpeechRequest(request_id=3)) == "3"
    gate = StreamGate()
    event = gate.register("7")
    gate.apply_cancel(CancelRequest(before=8))
    assert not gate.allowed("7")
    gate = StreamGate()
    event = gate.register("7")
    gate.apply_cancel(CancelRequest(request_id="7"))
    assert not gate.allowed("7")
    assert event.is_set()
    print("qiling breeze self-check ok")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="器灵 Breeze-TTS-2 语音 API 适配层")
    parser.add_argument("--self-check", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", default=None)
    parser.add_argument("--upstream", default=_default_upstream())
    args = parser.parse_args(argv)
    set_upstream(str(args.upstream))
    if args.self_check:
        run_self_check()
        return 0
    breeze_state_dir().mkdir(parents=True, exist_ok=True)
    ready, detail = upstream_ready()
    if ready:
        try:
            bootstrap_default_voice()
        except Exception as exc:
            sys.stderr.write(f"qiling breeze bootstrap warning: {exc}\n")
    else:
        sys.stderr.write(f"qiling breeze upstream not ready: {detail}\n")
    port = parse_port(args.port or os.environ.get("QILING_BREEZE_PORT"))
    host = args.host.strip() or "127.0.0.1"
    print(f"qiling breeze listening http://{host}:{port} upstream {upstream_base()}", flush=True)
    print(f"qiling breeze docs http://{host}:{port}/docs", flush=True)
    import uvicorn

    try:
        uvicorn.run(app, host=host, port=port, log_level="info")
    except OSError as exc:
        print(f"无法监听 {host}:{port}：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())