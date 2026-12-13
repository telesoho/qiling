"""Local dialect catalog for CosyVoice 3 instruct2 synthesis.

Dialects do not add speakers. They swap the instruct string on an existing
zero-shot voice. Cached model ids are `{voice_id}__{dialect_id}` only in
`frontend.spk2info`, never on disk beside voices/.
"""

from __future__ import annotations

import json
import os
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path

import voice_store

INSTRUCT_PREFIX = "You are a helpful assistant."
INSTRUCT_SUFFIX = "<|endofprompt|>"
MAX_INSTRUCT_CHARS = 200
DIALECTS_FILE = "dialects.json"
CACHE_SEP = "__"

# CosyVoice 074ca6d cosyvoice/utils/common.py instruct_list (dialect rows only).
_BUILTIN: tuple[tuple[str, str, str], ...] = (
    ("yue", "广东话", f"{INSTRUCT_PREFIX} 请用广东话表达。{INSTRUCT_SUFFIX}"),
    ("dongbei", "东北话", f"{INSTRUCT_PREFIX} 请用东北话表达。{INSTRUCT_SUFFIX}"),
    ("gansu", "甘肃话", f"{INSTRUCT_PREFIX} 请用甘肃话表达。{INSTRUCT_SUFFIX}"),
    ("guizhou", "贵州话", f"{INSTRUCT_PREFIX} 请用贵州话表达。{INSTRUCT_SUFFIX}"),
    ("henan", "河南话", f"{INSTRUCT_PREFIX} 请用河南话表达。{INSTRUCT_SUFFIX}"),
    ("hubei", "湖北话", f"{INSTRUCT_PREFIX} 请用湖北话表达。{INSTRUCT_SUFFIX}"),
    ("hunan", "湖南话", f"{INSTRUCT_PREFIX} 请用湖南话表达。{INSTRUCT_SUFFIX}"),
    ("jiangxi", "江西话", f"{INSTRUCT_PREFIX} 请用江西话表达。{INSTRUCT_SUFFIX}"),
    ("minnan", "闽南话", f"{INSTRUCT_PREFIX} 请用闽南话表达。{INSTRUCT_SUFFIX}"),
    ("ningxia", "宁夏话", f"{INSTRUCT_PREFIX} 请用宁夏话表达。{INSTRUCT_SUFFIX}"),
    ("shanxi", "山西话", f"{INSTRUCT_PREFIX} 请用山西话表达。{INSTRUCT_SUFFIX}"),
    ("shaanxi", "陕西话", f"{INSTRUCT_PREFIX} 请用陕西话表达。{INSTRUCT_SUFFIX}"),
    ("shandong", "山东话", f"{INSTRUCT_PREFIX} 请用山东话表达。{INSTRUCT_SUFFIX}"),
    ("shanghai", "上海话", f"{INSTRUCT_PREFIX} 请用上海话表达。{INSTRUCT_SUFFIX}"),
    ("sichuan", "四川话", f"{INSTRUCT_PREFIX} 请用四川话表达。{INSTRUCT_SUFFIX}"),
    ("tianjin", "天津话", f"{INSTRUCT_PREFIX} 请用天津话表达。{INSTRUCT_SUFFIX}"),
    ("yunnan", "云南话", f"{INSTRUCT_PREFIX} 请用云南话表达。{INSTRUCT_SUFFIX}"),
)

BUILTIN_IDS = frozenset(row[0] for row in _BUILTIN)


class DialectExists(Exception):
    pass


@dataclass(frozen=True)
class Dialect:
    id: str
    name: str
    instruct: str
    builtin: bool

    def public(self) -> dict[str, object]:
        return {"id": self.id, "name": self.name, "builtin": self.builtin}


def cache_id(voice_id: str, dialect_id: str) -> str:
    return f"{voice_id}{CACHE_SEP}{dialect_id}"


def is_dialect_cache_id(spk_id: str, voice_id: str) -> bool:
    prefix = f"{voice_id}{CACHE_SEP}"
    return spk_id.startswith(prefix) and len(spk_id) > len(prefix)


def normalize_instruct(raw: object) -> str:
    text = " ".join(str(raw or "").split()).strip()
    if not text:
        return ""
    if INSTRUCT_SUFFIX in text and INSTRUCT_PREFIX in text:
        return text if len(text) <= MAX_INSTRUCT_CHARS else ""
    body = text if text.endswith("。") else f"{text.rstrip('.')}。"
    result = f"{INSTRUCT_PREFIX} {body}{INSTRUCT_SUFFIX}"
    return result if len(result) <= MAX_INSTRUCT_CHARS else ""


class DialectStore:
    def __init__(self, config_path: Path) -> None:
        self.path = Path(config_path)
        self._lock = threading.RLock()
        self._user: dict[str, Dialect] = {}
        self.warnings: list[str] = []

    def load(self) -> None:
        warnings: list[str] = []
        user: dict[str, Dialect] = {}
        if self.path.is_file():
            try:
                payload = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                warnings.append(f"读取方言文件失败：{exc}")
                payload = []
            items = payload.get("dialects") if isinstance(payload, dict) else payload
            if not isinstance(items, list):
                warnings.append("方言文件格式不对，已忽略用户方言。")
                items = []
            for entry in items:
                if not isinstance(entry, dict):
                    continue
                dialect_id = str(entry.get("id") or "").strip()
                if dialect_id in BUILTIN_IDS:
                    warnings.append(f"跳过用户方言 {dialect_id!r}：与内置 id 冲突。")
                    continue
                if not voice_store.valid_voice_id(dialect_id):
                    warnings.append(f"跳过用户方言 {dialect_id!r}：id 不合法。")
                    continue
                name = " ".join(str(entry.get("name") or "").split())[: voice_store.MAX_NAME] or dialect_id
                instruct = normalize_instruct(entry.get("instruct"))
                if not instruct:
                    warnings.append(f"跳过用户方言 {dialect_id!r}：instruct 为空。")
                    continue
                user[dialect_id] = Dialect(id=dialect_id, name=name, instruct=instruct, builtin=False)
        with self._lock:
            self._user = user
            self.warnings = warnings

    def get(self, dialect_id: str) -> Dialect | None:
        for row in _BUILTIN:
            if row[0] == dialect_id:
                return Dialect(id=row[0], name=row[1], instruct=row[2], builtin=True)
        with self._lock:
            return self._user.get(dialect_id)

    def list(self) -> list[Dialect]:
        builtin = [Dialect(id=a, name=b, instruct=c, builtin=True) for a, b, c in _BUILTIN]
        with self._lock:
            custom = sorted(self._user.values(), key=lambda item: (item.id,))
        return builtin + custom

    def add(self, *, dialect_id: str, name: str, instruct_raw: object) -> Dialect:
        if dialect_id in BUILTIN_IDS:
            raise ValueError("builtin_dialect")
        if not voice_store.valid_voice_id(dialect_id):
            raise ValueError("bad_dialect_id")
        instruct = normalize_instruct(instruct_raw)
        if not instruct:
            raise ValueError("instruct_empty")
        if len(instruct) > MAX_INSTRUCT_CHARS:
            raise ValueError("instruct_too_long")
        name = " ".join(name.split())[: voice_store.MAX_NAME] or dialect_id
        dialect = Dialect(id=dialect_id, name=name, instruct=instruct, builtin=False)
        with self._lock:
            if dialect_id in self._user:
                raise DialectExists(dialect_id)
            self._user[dialect_id] = dialect
            self._save_locked()
        return dialect

    def delete(self, dialect_id: str) -> Dialect:
        if dialect_id in BUILTIN_IDS:
            raise ValueError("builtin_dialect")
        with self._lock:
            dialect = self._user.pop(dialect_id, None)
            if dialect is None:
                raise KeyError(dialect_id)
            self._save_locked()
        return dialect

    def new_id(self) -> str:
        with self._lock:
            taken = set(self._user) | set(BUILTIN_IDS)
        while True:
            candidate = f"dialect-{uuid.uuid4().hex[:10]}"
            if candidate not in taken:
                return candidate

    def _save_locked(self) -> None:
        payload = {
            "dialects": [
                {"id": item.id, "name": item.name, "instruct": item.instruct}
                for item in sorted(self._user.values(), key=lambda d: d.id)
            ]
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        data = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True).encode("utf-8")
        temporary = self.path.with_suffix(".json.tmp")
        temporary.write_bytes(data)
        os.replace(temporary, self.path)


def self_check() -> None:
    assert normalize_instruct("请用吴语表达。") == f"{INSTRUCT_PREFIX} 请用吴语表达。{INSTRUCT_SUFFIX}"
    full = f"{INSTRUCT_PREFIX} 请用四川话表达。{INSTRUCT_SUFFIX}"
    assert normalize_instruct(full) == full
    assert normalize_instruct("") == ""
    assert cache_id("pet-a", "sichuan") == "pet-a__sichuan"
    assert is_dialect_cache_id("pet-a__sichuan", "pet-a")
    assert not is_dialect_cache_id("pet-a", "pet-a")

    import contextlib
    import tempfile

    @contextlib.contextmanager
    def scratch():
        base = Path(tempfile.gettempdir()) / f"qiling-dialects-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        base.mkdir(parents=True)
        try:
            yield base
        finally:
            import shutil

            shutil.rmtree(base, ignore_errors=True)

    store = DialectStore(Path("/nonexistent/dialects.json"))
    store.load()
    assert len(store.list()) == len(_BUILTIN)
    assert store.get("sichuan").instruct.find("四川话") >= 0

    with scratch() as tmp:
        path = tmp / DIALECTS_FILE
        store = DialectStore(path)
        store.load()
        created = store.add(dialect_id="demo-wu", name="吴语", instruct_raw="请用吴语表达。")
        assert created.id == "demo-wu"
        assert store.get("demo-wu") is not None
        restarted = DialectStore(path)
        restarted.load()
        assert restarted.get("demo-wu").name == "吴语"
        try:
            store.add(dialect_id="demo-wu", name="重复", instruct_raw="请用吴语表达。")
        except DialectExists:
            pass
        else:
            raise AssertionError("duplicate dialect accepted")
        try:
            store.delete("sichuan")
        except ValueError as exc:
            assert "builtin" in str(exc)
        else:
            raise AssertionError("deleted builtin dialect")
        store.delete("demo-wu")
        assert store.get("demo-wu") is None


if __name__ == "__main__":
    self_check()
    voice_store.self_check()
    print("dialects self-check ok")