from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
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
    template: str
    min_chars: int = 0
    mood: str = "neutral"


@dataclass
class Config:
    douyin_ws_base: str = "ws://telesoho.pn.wifi:1088/ws/"
    room: str = ""
    qiling_say: str = "http://127.0.0.1:8766/v1/say"
    ui_host: str = "127.0.0.1"
    ui_port: int = 8770
    idle_after_sec: float = 45
    idle_cooldown_sec: float = 120
    max_queue: int = 8
    promos: list[str] = field(default_factory=list)
    rules: dict[str, Rule] = field(default_factory=dict)


def default_config() -> Config:
    return Config(
        promos=[
            "还没关注的话点个关注",
            "喜欢的话进群，链接在主页",
            "觉得有用就点个赞",
        ],
        rules={
            "gift": Rule(True, 0, 20, "谢谢{name}的{count}个{gift}", 0, "up"),
            "follow": Rule(True, 1, 86400, "感谢{name}关注", 0, "up"),
            "chat": Rule(True, 2, 8, "{name}说：{text}。收到啦。", 4, "neutral"),
            "enter": Rule(False, 3, 300, "{name}来了", 0, "neutral"),
            "like": Rule(False, 4, 60, "{name}点了赞", 0, "neutral"),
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


def _rule_from(value: dict, base: Rule) -> Rule:
    mood = value.get("mood", base.mood)
    return Rule(
        speak=bool(value["speak"]) if "speak" in value else base.speak,
        priority=int(value.get("priority", base.priority)),
        cooldown_sec=float(value.get("cooldown_sec", base.cooldown_sec)),
        template=str(value["template"]) if "template" in value else base.template,
        min_chars=int(value.get("min_chars", base.min_chars)),
        mood=mood if mood in MOODS else "neutral",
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
    return Config(
        douyin_ws_base=str(data.get("douyin_ws_base") or base.douyin_ws_base),
        room=str(data.get("room") or "").strip(),
        qiling_say=str(data.get("qiling_say") or base.qiling_say),
        ui_host="127.0.0.1",
        ui_port=int(data.get("ui_port") or base.ui_port),
        idle_after_sec=float(data.get("idle_after_sec", base.idle_after_sec)),
        idle_cooldown_sec=float(data.get("idle_cooldown_sec", base.idle_cooldown_sec)),
        max_queue=int(data.get("max_queue", base.max_queue)),
        promos=promos,
        rules=rules,
    )


def config_to_dict(config: Config) -> dict:
    body = asdict(config)
    body["ui_host"] = "127.0.0.1"
    return body


def load_config(path: Path | None) -> Config:
    if path is None or not path.is_file():
        return default_config()
    return config_from_dict(json.loads(path.read_text(encoding="utf-8")))


def save_config(path: Path, config: Config) -> None:
    path.write_text(json.dumps(config_to_dict(config), ensure_ascii=False, indent=2), encoding="utf-8")