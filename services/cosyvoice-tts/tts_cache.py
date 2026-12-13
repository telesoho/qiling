"""Bounded in-process WAV cache for non-streaming CosyVoice synthesis."""

from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict

# ponytail: fixed bounds; env knobs when operators need tuning without redeploy.
DEFAULT_MAX_ENTRIES = 64
DEFAULT_MAX_BYTES = 32 * 1024 * 1024


def normalize_line(text: str) -> str:
    return " ".join(text.split())


def prompt_revision(
    *,
    voice_id: str,
    prompt_text: str,
    prompt_seconds: float,
    sample_rate: int,
    prompt_wav_mtime_ns: int | None,
    prompt_wav_size: int | None,
) -> str:
    material = "|".join(
        (
            voice_id,
            prompt_text,
            f"{float(prompt_seconds):.3f}",
            str(int(sample_rate)),
            str(prompt_wav_mtime_ns or 0),
            str(prompt_wav_size or 0),
        )
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:16]


def identity_digest(
    *,
    line: str,
    voice_id: str,
    prompt_rev: str,
    dialect_id: str | None,
    dialect_instruct: str | None,
    engine: str,
    model: str,
    sample_rate: int,
    precision: str,
    utterance_chars: int,
    speed: float = 1.0,
) -> str:
    payload = {
        "dialect": dialect_id or "",
        "dialectInstruct": dialect_instruct or "",
        "engine": engine,
        "line": line,
        "model": model,
        "precision": precision,
        "promptRev": prompt_rev,
        "sampleRate": int(sample_rate),
        "speed": float(speed),
        "utteranceChars": int(utterance_chars),
        "voice": voice_id,
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def log_key(digest: str) -> str:
    return digest[:16]


class TtsCache:
    def __init__(self, max_entries: int = DEFAULT_MAX_ENTRIES, max_bytes: int = DEFAULT_MAX_BYTES) -> None:
        self.max_entries = max(1, int(max_entries))
        self.max_bytes = max(1024, int(max_bytes))
        self._lock = threading.RLock()
        self._entries: OrderedDict[str, bytes] = OrderedDict()
        self._bytes = 0
        self.hits = 0
        self.misses = 0

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._bytes = 0

    def stats(self) -> tuple[int, int, float]:
        with self._lock:
            total = self.hits + self.misses
            rate = self.hits / total if total else 0.0
            return self.hits, self.misses, rate

    def get(self, key: str) -> bytes | None:
        with self._lock:
            value = self._entries.get(key)
            if value is None:
                self.misses += 1
                return None
            self._entries.move_to_end(key)
            self.hits += 1
            return value

    def put(self, key: str, wav: bytes) -> None:
        if not wav:
            return
        with self._lock:
            if key in self._entries:
                self._bytes -= len(self._entries.pop(key))
            self._entries[key] = wav
            self._bytes += len(wav)
            self._entries.move_to_end(key)
            while self._entries and (
                len(self._entries) > self.max_entries or self._bytes > self.max_bytes
            ):
                _, evicted = self._entries.popitem(last=False)
                self._bytes -= len(evicted)

    def size(self) -> tuple[int, int]:
        with self._lock:
            return len(self._entries), self._bytes


def self_check() -> None:
    cache = TtsCache(max_entries=2, max_bytes=10_000)
    key_a = identity_digest(
        line="你好。",
        voice_id="pet-a",
        prompt_rev="abc",
        dialect_id=None,
        dialect_instruct=None,
        engine="e",
        model="m",
        sample_rate=24000,
        precision="fp32",
        utterance_chars=48,
    )
    key_b = identity_digest(
        line="你好呀。",
        voice_id="pet-a",
        prompt_rev="abc",
        dialect_id=None,
        dialect_instruct=None,
        engine="e",
        model="m",
        sample_rate=24000,
        precision="fp32",
        utterance_chars=48,
    )
    assert key_a != key_b
    key_dialect = identity_digest(
        line="你好。",
        voice_id="pet-a",
        prompt_rev="abc",
        dialect_id="sichuan",
        dialect_instruct="请用四川话表达。",
        engine="e",
        model="m",
        sample_rate=24000,
        precision="fp32",
        utterance_chars=48,
    )
    assert key_a != key_dialect

    wav = b"RIFF" + b"\x00" * 100
    assert cache.get(key_a) is None
    cache.put(key_a, wav)
    assert cache.get(key_a) == wav
    assert cache.get(key_a) == wav
    hits, misses, rate = cache.stats()
    assert hits == 2 and misses == 1 and abs(rate - 2 / 3) < 1e-6

    cache.put(key_b, b"RIFF" + b"\x01" * 100)
    cache.put(
        identity_digest(
            line="第三句。",
            voice_id="pet-a",
            prompt_rev="abc",
            dialect_id=None,
            dialect_instruct=None,
            engine="e",
            model="m",
            sample_rate=24000,
            precision="fp32",
            utterance_chars=48,
        ),
        b"RIFF" + b"\x02" * 9000,
    )
    count, bytes_used = cache.size()
    assert count <= 2
    assert bytes_used <= cache.max_bytes


if __name__ == "__main__":
    self_check()
    print("tts_cache self-check ok")