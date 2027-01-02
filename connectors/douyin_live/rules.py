from __future__ import annotations

import json
import random
from dataclasses import asdict, dataclass, field
import ipaddress
from pathlib import Path

METHODS = {
    "WebcastGiftMessage": "gift",
    "WebcastSocialMessage": "follow",
    "WebcastChatMessage": "chat",
    "WebcastMemberMessage": "enter",
    "WebcastLikeMessage": "like",
}
NOISE = {"666", "来了", "哈哈", "哈哈哈", "哈", "1", "2", "6"}
MOODS = {"neutral", "up", "down"}
SAY_TARGETS = {"say", "queue"}
MAX_SAY_HISTORY = 20
MAX_ROOM_HISTORY = 10


@dataclass(frozen=True)
class Event:
    kind: str
    msg_id: str
    name: str
    text: str = ""
    gift: str = ""
    count: int = 1


@dataclass
class Rule:
    speak: bool
    priority: int
    cooldown_sec: float
    templates: list[str]
    min_chars: int = 0
    mood: str = "neutral"
    merge_enter: bool = False
    say_target: str = "say"


@dataclass
class Config:
    douyin_ws_base: str = "ws://telesoho.pn.wifi:1088/ws/"
    room: str = ""
    qiling_base: str = "http://127.0.0.1:8766"
    ui_host: str = "127.0.0.1"
    ui_port: int = 8770
    idle_after_sec: float = 45
    idle_cooldown_sec: float = 120
    max_queue: int = 8
    promos: list[str] = field(default_factory=list)
    rules: dict[str, Rule] = field(default_factory=dict)
    say_history: list[dict[str, str]] = field(default_factory=list)
    room_history: list[str] = field(default_factory=list)


def normalize_ui_host(raw: str | None, default: str = "127.0.0.1") -> str:
    if raw is None:
        return default
    host = str(raw).strip()
    if not host:
        return default
    lowered = host.lower()
    if lowered in {"localhost", "local"}:
        return "127.0.0.1"
    if lowered in {"0.0.0.0", "all", "any", "lan", "*"}:
        return "0.0.0.0"
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        return default


def normalize_ui_port(raw: object, default: int = 8770) -> int:
    try:
        port = int(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    if 1 <= port <= 65535:
        return port
    return default


def normalize_qiling_base(raw: str) -> str:
    base = raw.strip().rstrip("/")
    for suffix in ("/v1/say/queue", "/v1/say", "/v1/health"):
        if base.endswith(suffix):
            return base[: -len(suffix)].rstrip("/")
    return base


def qiling_say_url(base: str, target: str = "say") -> str:
    root = normalize_qiling_base(base).rstrip("/")
    if target == "queue":
        return f"{root}/v1/say/queue"
    return f"{root}/v1/say"


def default_config() -> Config:
    return Config(
        promos=[
            "还没关注的话点个关注",
            "喜欢的话进群，链接在主页",
            "觉得有用就点个赞",
        ],
        rules={
            "gift": Rule(True, 0, 20, ["谢谢{name}的{count}个{gift}"], 0, "up"),
            "follow": Rule(True, 1, 86400, ["感谢{name}关注"], 0, "up"),
            "chat": Rule(True, 2, 8, ["{name}说：{text}。收到啦。"], 4, "neutral"),
            "enter": Rule(False, 3, 300, ["{name}来了"], 0, "neutral"),
            "like": Rule(False, 4, 60, ["{name}点了赞"], 0, "neutral"),
        },
    )


def _count(payload: dict) -> int:
    gift = payload.get("gift") or {}
    raw = gift.get("count", payload.get("repeatCount", payload.get("comboCount", 1)))
    try:
        count = int(raw)
    except (TypeError, ValueError):
        count = 1
    return count if count > 0 else 1


def parse_message(payload: dict) -> Event | None:
    if payload.get("type") == "system" or payload.get("event") == "live_status":
        return None
    kind = METHODS.get(str(payload.get("method") or ""))
    if kind is None:
        return None
    user = payload.get("user") or {}
    name = str(user.get("nickname") or "朋友").strip() or "朋友"
    text = str(payload.get("content") or "").strip()
    gift = str((payload.get("gift") or {}).get("name") or "")
    msg_id = str(payload.get("msg_id") or payload.get("msgId") or "")
    if not msg_id:
        msg_id = f"{kind}:{name}:{text}:{gift}:{_count(payload)}"
    return Event(kind, msg_id, name, text, gift, _count(payload))


def render(template: str, event: Event) -> str:
    return template.format(name=event.name, text=event.text, gift=event.gift, count=event.count)


def merge_enter_template(template: str, names: list[str]) -> str:
    joined = "，".join(name for name in names if name)
    return template.replace("{name}", joined).strip()


def choose_template(templates: list[str]) -> str:
    return random.choice(templates)


def acceptable(event: Event, rule: Rule) -> bool:
    if event.kind != "chat":
        return True
    text = event.text.strip()
    if text in NOISE or len(text) < rule.min_chars:
        return False
    return True


def say_payload(text: str, mood: str) -> dict:
    return {
        "source": "douyin-live",
        "phase": "say",
        "text": text.strip()[:400],
        "mood": mood if mood in MOODS else "neutral",
    }


def record_room_history(config: Config) -> None:
    room = config.room.strip()
    if not room:
        return
    rest = [item for item in config.room_history if item != room]
    config.room_history = [room, *rest[: MAX_ROOM_HISTORY - 1]]


def sync_room_history(config: Config) -> bool:
    """Ensure the current room appears in history. Returns True if history changed."""
    room = config.room.strip()
    if not room or room in config.room_history:
        return False
    record_room_history(config)
    return True


def record_say_history(config: Config, text: str, mood: str) -> None:
    entry = {"text": text, "mood": mood}
    recent = [item for item in config.say_history if item != entry]
    config.say_history = [entry, *recent[: MAX_SAY_HISTORY - 1]]


def remove_say_history(config: Config, text: str, mood: str) -> bool:
    entry = {"text": text, "mood": mood}
    remaining = [item for item in config.say_history if item != entry]
    if len(remaining) == len(config.say_history):
        return False
    config.say_history = remaining
    return True


def _rule_from(value: dict, base: Rule) -> Rule:
    mood = value.get("mood", base.mood)
    configured_templates = value.get("templates")
    if isinstance(configured_templates, list):
        templates = [str(template).strip() for template in configured_templates if str(template).strip()]
    else:
        legacy_template = value.get("template")
        templates = [str(legacy_template).strip()] if legacy_template and str(legacy_template).strip() else list(base.templates)
    return Rule(
        speak=bool(value["speak"]) if "speak" in value else base.speak,
        priority=int(value.get("priority", base.priority)),
        cooldown_sec=float(value.get("cooldown_sec", base.cooldown_sec)),
        templates=templates,
        min_chars=int(value.get("min_chars", base.min_chars)),
        mood=mood if mood in MOODS else "neutral",
        merge_enter=bool(value["merge_enter"]) if "merge_enter" in value else base.merge_enter,
        say_target=(
            value.get("say_target", base.say_target)
            if value.get("say_target", base.say_target) in SAY_TARGETS
            else "say"
        ),
    )


def config_from_dict(data: dict) -> Config:
    base = default_config()
    rules = dict(base.rules)
    for kind, value in (data.get("rules") or {}).items():
        if kind in rules and isinstance(value, dict):
            rules[kind] = _rule_from(value, rules[kind])
    promos = data.get("promos", base.promos)
    if not isinstance(promos, list):
        promos = base.promos
    promos = [str(line).strip() for line in promos if str(line).strip()]
    raw_history = data.get("say_history", [])
    say_history = []
    if isinstance(raw_history, list):
        for item in raw_history:
            if not isinstance(item, dict):
                continue
            text = item.get("text")
            mood = item.get("mood")
            if isinstance(text, str) and isinstance(mood, str) and text.strip() and mood in MOODS and len(text.strip()) <= 400:
                say_history.append({"text": text.strip(), "mood": mood})
    raw_rooms = data.get("room_history", [])
    room_history: list[str] = []
    if isinstance(raw_rooms, list):
        for item in raw_rooms:
            if not isinstance(item, str):
                continue
            room_id = item.strip()
            if room_id and room_id not in room_history:
                room_history.append(room_id)
    return Config(
        douyin_ws_base=str(data.get("douyin_ws_base") or base.douyin_ws_base),
        room=str(data.get("room") or "").strip(),
        qiling_base=normalize_qiling_base(
            str(data.get("qiling_base") or data.get("qiling_say") or base.qiling_base)
        ),
        ui_host=normalize_ui_host(data.get("ui_host"), base.ui_host),
        ui_port=normalize_ui_port(data.get("ui_port"), base.ui_port),
        idle_after_sec=float(data.get("idle_after_sec", base.idle_after_sec)),
        idle_cooldown_sec=float(data.get("idle_cooldown_sec", base.idle_cooldown_sec)),
        max_queue=int(data.get("max_queue", base.max_queue)),
        promos=promos,
        rules=rules,
        say_history=say_history[:MAX_SAY_HISTORY],
        room_history=room_history[:MAX_ROOM_HISTORY],
    )


def config_to_dict(config: Config) -> dict:
    body = asdict(config)
    body["ui_host"] = normalize_ui_host(config.ui_host)
    body["ui_port"] = normalize_ui_port(config.ui_port)
    return body


def load_config(path: Path | None) -> Config:
    if path is None or not path.is_file():
        return default_config()
    config = config_from_dict(json.loads(path.read_text(encoding="utf-8")))
    if path is not None and sync_room_history(config):
        save_config(path, config)
    return config


def save_config(path: Path, config: Config) -> None:
    path.write_text(json.dumps(config_to_dict(config), ensure_ascii=False, indent=2), encoding="utf-8")