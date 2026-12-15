# 抖音直播桥接器 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在器灵仓库里加一个独立 Python 进程：连已安装的 douyinLive，按可编辑规则把礼物、关注、弹幕念给本机器灵，空闲时轮播推销台词。

**Architecture:** 桥接器不进 Tauri，也不重写 douyinLive。`rules.py` 把直播 JSON 收成事件并套模板；`queue.py` 负责去重、冷却、优先级和空闲推销；`ui.py` 在本机页面上改配置；`main.py` 连 WebSocket、排队后 `POST /v1/say`。纯逻辑用 `unittest` 测，不连真直播间。

**Tech Stack:** Python 3.11+、标准库 `json` / `http.server` / `unittest`、第三方仅 `websocket-client`（标准库没有 WebSocket 客户端）。

## Global Constraints

- 桥接器是独立进程，不改 `src-tauri`、`/v1/say` 协议和器灵界面。
- 器灵只听 `http://127.0.0.1:8766`。桥接器 UI 只绑 `127.0.0.1`。
- `POST /v1/say` 的 `text` 最多 400 字，`source` 固定为 `douyin-live`（不超过 64 字）。`phase` 只用 `say`。`mood` 只能是 `neutral`、`up`、`down`。
- 新的 `/v1/say` 会打断上一句，所以队列一次只送一句，并按字数占用说话时间。
- 采集仍用外部 douyinLive（`ws://telesoho.pn.wifi:1088/ws/{房间号}`）。本计划不把签名和 protobuf 搬进桥接器。
- 不接大模型，不把回复发回抖音公屏。
- 点赞默认不念。开播/下播状态不念，也不重置空闲计时。
- 本地 `config.json` 不提交。仓库只提交 `config.example.json`。
- 执行本计划时，用户没要求就不要 `git commit`。下面的提交步骤留到用户点头再做。

---

## 文件

| 文件 | 职责 |
| --- | --- |
| `connectors/douyin_live/rules.py` | 事件、规则、配置读写、模板 |
| `connectors/douyin_live/queue.py` | 去重、冷却、优先级、说话占用、空闲推销 |
| `connectors/douyin_live/ui.py` | 本机页面读写配置 |
| `connectors/douyin_live/main.py` | WebSocket、说话循环、启动 |
| `connectors/douyin_live/config.example.json` | 默认可提交配置 |
| `connectors/douyin_live/test_rules.py` | 解析与模板 |
| `connectors/douyin_live/test_queue.py` | 队列与空闲 |
| `connectors/douyin_live/test_ui.py` | 页面保存配置 |
| `connectors/douyin_live/README.md` | 怎么跑 |
| `.gitignore` | 忽略 `connectors/douyin_live/config.json` |

目录名用下划线，测试在该目录里 `import rules`。运行测试前先 `cd connectors/douyin_live`。

默认配置（各任务共用，写进 `config.example.json`）：

```json
{
  "douyin_ws_base": "ws://telesoho.pn.wifi:1088/ws/",
  "room": "",
  "qiling_say": "http://127.0.0.1:8766/v1/say",
  "ui_host": "127.0.0.1",
  "ui_port": 8770,
  "idle_after_sec": 45,
  "idle_cooldown_sec": 120,
  "max_queue": 8,
  "promos": [
    "还没关注的话点个关注",
    "喜欢的话进群，链接在主页",
    "觉得有用就点个赞"
  ],
  "rules": {
    "gift": {"speak": true, "priority": 0, "cooldown_sec": 20, "min_chars": 0, "mood": "up", "template": "谢谢{name}的{count}个{gift}"},
    "follow": {"speak": true, "priority": 1, "cooldown_sec": 86400, "min_chars": 0, "mood": "up", "template": "感谢{name}关注"},
    "chat": {"speak": true, "priority": 2, "cooldown_sec": 8, "min_chars": 4, "mood": "neutral", "template": "{name}说：{text}。收到啦。"},
    "enter": {"speak": false, "priority": 3, "cooldown_sec": 300, "min_chars": 0, "mood": "neutral", "template": "{name}来了"},
    "like": {"speak": false, "priority": 4, "cooldown_sec": 60, "min_chars": 0, "mood": "neutral", "template": "{name}点了赞"}
  }
}
```

---

### Task 1: 消息解析和规则模板

**Files:**
- Create: `connectors/douyin_live/rules.py`
- Test: `connectors/douyin_live/test_rules.py`

**Interfaces:**
- Consumes: douyinLive 推来的 JSON 对象（`method`、`user.nickname`、`content`、`gift.name`、`gift.count` / `repeatCount` / `comboCount`、`msg_id`）
- Produces:
  - `Event(kind, msg_id, name, text, gift, count)`
  - `Rule(speak, priority, cooldown_sec, template, min_chars, mood)`
  - `Config`（字段与上面的 JSON 一致，`rules` 是 `dict[str, Rule]`）
  - `parse_message(payload: dict) -> Event | None`
  - `render(template: str, event: Event) -> str`
  - `acceptable(event: Event, rule: Rule) -> bool`
  - `load_config(path: Path) -> Config`
  - `save_config(path: Path, config: Config) -> None`
  - `say_payload(text: str, mood: str) -> dict`
  - `DEFAULT_CONFIG: Config`

- [ ] **Step 1: 写失败测试**

`connectors/douyin_live/test_rules.py`：

```python
import json
import tempfile
import unittest
from pathlib import Path

from rules import acceptable, load_config, parse_message, render, say_payload, save_config


class ParseTests(unittest.TestCase):
    def test_chat(self):
        event = parse_message(
            {"method": "WebcastChatMessage", "msg_id": "1", "user": {"nickname": "小明"}, "content": "这是什么"}
        )
        self.assertEqual(event.kind, "chat")
        self.assertEqual(event.name, "小明")
        self.assertEqual(event.text, "这是什么")

    def test_gift_count_falls_back_to_repeat(self):
        event = parse_message(
            {
                "method": "WebcastGiftMessage",
                "msg_id": "2",
                "user": {"nickname": "小红"},
                "gift": {"name": "粉丝灯牌"},
                "repeatCount": 3,
            }
        )
        self.assertEqual((event.kind, event.gift, event.count), ("gift", "粉丝灯牌", 3))

    def test_status_and_unknown_are_ignored(self):
        self.assertIsNone(parse_message({"type": "system", "event": "live_status", "live": True}))
        self.assertIsNone(parse_message({"method": "WebcastSomethingElse"}))

    def test_follow_and_enter_and_like(self):
        self.assertEqual(parse_message({"method": "WebcastSocialMessage", "user": {"nickname": "甲"}}) .kind, "follow")
        self.assertEqual(parse_message({"method": "WebcastMemberMessage", "user": {"nickname": "乙"}}).kind, "enter")
        self.assertEqual(parse_message({"method": "WebcastLikeMessage", "user": {"nickname": "丙"}}).kind, "like")


class RuleTests(unittest.TestCase):
    def test_render_gift(self):
        event = parse_message(
            {"method": "WebcastGiftMessage", "msg_id": "9", "user": {"nickname": "小明"}, "gift": {"name": "玫瑰", "count": 2}}
        )
        self.assertEqual(render("谢谢{name}的{count}个{gift}", event), "谢谢小明的2个玫瑰")

    def test_chat_noise_rejected(self):
        config = load_config(None)
        short = parse_message({"method": "WebcastChatMessage", "msg_id": "a", "user": {"nickname": "小明"}, "content": "666"})
        question = parse_message({"method": "WebcastChatMessage", "msg_id": "b", "user": {"nickname": "小明"}, "content": "怎么买"})
        self.assertFalse(acceptable(short, config.rules["chat"]))
        self.assertTrue(acceptable(question, config.rules["chat"]))

    def test_save_roundtrip(self):
        config = load_config(None)
        config.room = "123"
        config.rules["enter"].speak = True
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            save_config(path, config)
            loaded = load_config(path)
        self.assertEqual(loaded.room, "123")
        self.assertTrue(loaded.rules["enter"].speak)
        self.assertEqual(loaded.rules["gift"].priority, 0)

    def test_say_payload_clips_text(self):
        body = say_payload("啊" * 500, "up")
        self.assertEqual(body["source"], "douyin-live")
        self.assertEqual(body["phase"], "say")
        self.assertEqual(body["mood"], "up")
        self.assertEqual(len(body["text"]), 400)

    def test_bad_mood_becomes_neutral(self):
        self.assertEqual(say_payload("你好", "loud")["mood"], "neutral")


if __name__ == "__main__":
    unittest.main()
```

- [ ] **Step 2: 确认失败**

```powershell
cd connectors\douyin_live
python -m unittest test_rules.py -v
```

Expected: FAIL，`ModuleNotFoundError: No module named 'rules'`。

- [ ] **Step 3: 实现 `rules.py`**

```python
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
```

`load_config(None)` 给测试用。缺文件时也回落到默认配置。`ui_host` 读进来也强制成 `127.0.0.1`。

- [ ] **Step 4: 确认通过**

```powershell
cd connectors\douyin_live
python -m unittest test_rules.py -v
```

Expected: PASS，5 个测试类方法全部 ok（Parse 4 个 + Rule 4 个）。

- [ ] **Step 5: 提交**

用户要求提交时再执行：

```powershell
git add connectors/douyin_live/rules.py connectors/douyin_live/test_rules.py
git commit -m "feat: parse Douyin live events into speech rules"
```

---

### Task 2: 说话队列和空闲推销

**Files:**
- Create: `connectors/douyin_live/queue.py`
- Test: `connectors/douyin_live/test_queue.py`

**Interfaces:**
- Consumes: `Event`、`Rule`、`acceptable`、`render`（Task 1）
- Produces:
  - `SpeechQueue(idle_after, idle_cooldown, max_queue, promos, boot)`
  - `SpeechQueue.offer(event, rule, now) -> bool`
  - `SpeechQueue.ready(now) -> tuple[str, str] | None`，返回 `(text, mood)`
  - `SpeechQueue.mark_spoken(now, text) -> None`
  - `SpeechQueue.apply_settings(idle_after, idle_cooldown, max_queue, promos) -> None`
  - `speech_seconds(text: str) -> float`，`max(2.0, len(text) / 4 + 1)`

- [ ] **Step 1: 写失败测试**

`connectors/douyin_live/test_queue.py`：

```python
import unittest

from queue import SpeechQueue
from rules import parse_message, default_config


def chat(msg_id, text, name="小明"):
    return parse_message({"method": "WebcastChatMessage", "msg_id": msg_id, "user": {"nickname": name}, "content": text})


def gift(msg_id, name="小红"):
    return parse_message(
        {"method": "WebcastGiftMessage", "msg_id": msg_id, "user": {"nickname": name}, "gift": {"name": "玫瑰", "count": 1}}
    )


class QueueTests(unittest.TestCase):
    def setUp(self):
        config = default_config()
        self.rules = config.rules
        self.queue = SpeechQueue(45, 120, 8, list(config.promos), boot=0)

    def test_gift_jumps_ahead_of_chat(self):
        self.queue.offer(chat("c1", "怎么买"), self.rules["chat"], now=10)
        self.queue.offer(gift("g1"), self.rules["gift"], now=11)
        first = self.queue.ready(11)
        self.assertIn("玫瑰", first[0])

    def test_duplicate_and_cooldown(self):
        event = chat("c1", "怎么买")
        self.assertTrue(self.queue.offer(event, self.rules["chat"], now=10))
        self.assertFalse(self.queue.offer(event, self.rules["chat"], now=11))
        self.assertFalse(self.queue.offer(chat("c2", "还在吗"), self.rules["chat"], now=12))
        self.assertTrue(self.queue.offer(chat("c3", "还在吗"), self.rules["chat"], now=19))

    def test_noise_not_queued(self):
        self.assertFalse(self.queue.offer(chat("n", "666"), self.rules["chat"], now=5))

    def test_enter_dropped_when_full(self):
        self.rules["enter"].speak = True
        for index in range(8):
            self.queue.offer(chat(f"c{index}", "怎么买呀", name=f"人{index}"), self.rules["chat"], now=10 + index)
        self.queue.offer(
            parse_message({"method": "WebcastMemberMessage", "msg_id": "e", "user": {"nickname": "新人"}}),
            self.rules["enter"],
            now=30,
        )
        texts = []
        now = 30
        while True:
            item = self.queue.ready(now)
            if item is None:
                break
            texts.append(item[0])
            self.queue.mark_spoken(now, item[0])
            now = self.queue.speaking_until
        self.assertFalse(any("来了" in text for text in texts))
        self.assertEqual(len(texts), 8)

    def test_does_not_talk_over_itself(self):
        self.queue.offer(chat("c1", "怎么买"), self.rules["chat"], now=10)
        first = self.queue.ready(10)
        self.queue.mark_spoken(10, first[0])
        self.queue.offer(gift("g1"), self.rules["gift"], now=11)
        self.assertIsNone(self.queue.ready(11))
        self.assertIsNotNone(self.queue.ready(self.queue.speaking_until))

    def test_promo_after_idle(self):
        self.assertIsNone(self.queue.ready(44))
        first = self.queue.ready(45)
        self.assertEqual(first[0], "还没关注的话点个关注")
        self.queue.mark_spoken(45, first[0])
        self.assertIsNone(self.queue.ready(self.queue.speaking_until))
        second = self.queue.ready(45 + 120)
        self.assertEqual(second[0], "喜欢的话进群，链接在主页")

    def test_audience_resets_idle(self):
        self.queue.offer(chat("c1", "怎么买"), self.rules["chat"], now=40)
        self.queue.ready(40)
        self.assertIsNone(self.queue.ready(50))
        self.assertIsNotNone(self.queue.ready(40 + 45))


if __name__ == "__main__":
    unittest.main()
```

文件名 `queue.py` 会挡住标准库 `queue`。测试里只在 `connectors/douyin_live` 目录运行，可以接受。`main.py` 也不要 `import queue`。若以后冲突，把模块改名为 `speech_queue.py`，同时改测试 import。

- [ ] **Step 2: 确认失败**

```powershell
cd connectors\douyin_live
python -m unittest test_queue.py -v
```

Expected: FAIL，`ModuleNotFoundError: No module named 'queue'` 之外的本地模块缺失，或 `ImportError`（若误导入了标准库 `queue`，则没有 `SpeechQueue`）。

- [ ] **Step 3: 实现 `queue.py`**

```python
from __future__ import annotations

from dataclasses import dataclass

from rules import Event, Rule, acceptable, render


def speech_seconds(text: str) -> float:
    return max(2.0, len(text) / 4 + 1)


@dataclass
class _Item:
    priority: int
    seq: int
    text: str
    mood: str


class SpeechQueue:
    def __init__(self, idle_after: float, idle_cooldown: float, max_queue: int, promos: list[str], boot: float):
        self.idle_after = idle_after
        self.idle_cooldown = idle_cooldown
        self.max_queue = max_queue
        self.promos = list(promos)
        self.boot = boot
        self.items: list[_Item] = []
        self.seen: set[str] = set()
        self.last_at: dict[str, float] = {}
        self.seq = 0
        self.speaking_until = 0.0
        self.last_audience = boot
        self.last_promo = boot - idle_cooldown
        self.promo_i = 0

    def apply_settings(self, idle_after: float, idle_cooldown: float, max_queue: int, promos: list[str]) -> None:
        self.idle_after = idle_after
        self.idle_cooldown = idle_cooldown
        self.max_queue = max_queue
        self.promos = list(promos)
        self._trim()

    def offer(self, event: Event, rule: Rule, now: float) -> bool:
        if event.msg_id in self.seen:
            return False
        self.seen.add(event.msg_id)
        self.last_audience = now
        if not rule.speak or not acceptable(event, rule):
            return False
        text = render(rule.template, event).strip()
        if not text:
            return False
        key = f"{event.kind}:{event.name}"
        if now - self.last_at.get(key, -1e18) < rule.cooldown_sec:
            return False
        self.last_at[key] = now
        self.seq += 1
        self.items.append(_Item(rule.priority, self.seq, text, rule.mood))
        self.items.sort(key=lambda item: (item.priority, item.seq))
        self._trim()
        return any(item.seq == self.seq for item in self.items)

    def ready(self, now: float) -> tuple[str, str] | None:
        if now < self.speaking_until:
            return None
        if self.items:
            item = self.items.pop(0)
            return item.text, item.mood
        if not self.promos:
            return None
        if now - self.last_audience < self.idle_after:
            return None
        if now - self.last_promo < self.idle_cooldown:
            return None
        text = self.promos[self.promo_i % len(self.promos)]
        self.promo_i += 1
        self.last_promo = now
        return text, "neutral"

    def mark_spoken(self, now: float, text: str) -> None:
        self.speaking_until = now + speech_seconds(text)

    def _trim(self) -> None:
        while len(self.items) > self.max_queue:
            worst = max(range(len(self.items)), key=lambda index: (self.items[index].priority, self.items[index].seq))
            del self.items[worst]
```

冷却按「消息种类 + 昵称」。同一人 8 秒内第二条实质弹幕不进队。礼物和弹幕的冷却分开。队满时丢掉优先级数字最大的那条；同优先级丢掉最新的。进场默认 `speak: false`，测试里临时打开它，用来证明满队时它被丢掉。

`offer` 在看见观众消息时就更新 `last_audience`，哪怕这句因为冷却或噪音没进队。这样刷「666」也会推迟推销。状态消息不会走到 `offer`。

- [ ] **Step 4: 确认通过**

```powershell
cd connectors\douyin_live
python -m unittest test_queue.py test_rules.py -v
```

Expected: PASS。

- [ ] **Step 5: 提交**

用户要求提交时再执行：

```powershell
git add connectors/douyin_live/queue.py connectors/douyin_live/test_queue.py
git commit -m "feat: queue live replies and idle promotions"
```

---

### Task 3: 本机规则页面

**Files:**
- Create: `connectors/douyin_live/ui.py`
- Create: `connectors/douyin_live/config.example.json`
- Test: `connectors/douyin_live/test_ui.py`
- Modify: `.gitignore`

**Interfaces:**
- Consumes: `Config`、`load_config`、`save_config`、`config_from_dict`、`config_to_dict`
- Produces:
  - `start_ui(config_path: Path, holder: dict, lock: threading.Lock) -> Thread`
  - `holder["config"]` 是当前 `Config`。页面保存后替换它，并调用 `holder["on_save"](config)`（没有这个键就只写文件）
  - `GET /` 返回 HTML
  - `GET /api/config` 返回配置 JSON
  - `POST /api/config` 写入配置。非法 JSON 返回 400

页面要能改：房间号、`douyin_ws_base`、`qiling_say`、空闲秒数、推销间隔、队列长度、每条推销台词、五条规则的开关、优先级、冷却、最少字数、情绪、模板。保存按钮把整份 JSON POST 回去。

- [ ] **Step 1: 写失败测试**

`connectors/douyin_live/test_ui.py`：

```python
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
```

`port=0` 让系统分配端口。`start_ui` 必须在返回前把实际端口写进 `holder["port"]`，把服务器写进 `holder["server"]`。

- [ ] **Step 2: 确认失败**

```powershell
cd connectors\douyin_live
python -m unittest test_ui.py -v
```

Expected: FAIL，`ModuleNotFoundError: No module named 'ui'`。

- [ ] **Step 3: 实现页面、示例配置，并忽略本地配置**

`config.example.json` 内容就是本计划「默认配置」那一段 JSON。`.gitignore` 追加 `connectors/douyin_live/config.json`。

`connectors/douyin_live/ui.py`：

```python
from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from rules import config_from_dict, config_to_dict, save_config

PAGE = """<!DOCTYPE html>
<meta charset="utf-8">
<title>直播回复规则</title>
<style>
  body { font: 14px sans-serif; margin: 24px; max-width: 920px; }
  label { display: block; margin: 8px 0; }
  input, textarea { width: 100%; box-sizing: border-box; }
  table { border-collapse: collapse; width: 100%; }
  td, th { border: 1px solid #ccc; padding: 4px; }
  button { margin-top: 12px; }
</style>
<h1>直播回复规则</h1>
<label>直播间号 <input id="room"></label>
<label>弹幕地址前缀 <input id="douyin_ws_base"></label>
<label>器灵地址 <input id="qiling_say"></label>
<label>没人说话多少秒后推销 <input id="idle_after_sec" type="number"></label>
<label>推销间隔秒 <input id="idle_cooldown_sec" type="number"></label>
<label>队列最多几句 <input id="max_queue" type="number"></label>
<label>推销台词（一行一句） <textarea id="promos" rows="4"></textarea></label>
<table id="rules"></table>
<button id="save">保存</button>
<p id="status"></p>
<script>
const kinds = [
  ["gift", "礼物"], ["follow", "关注"], ["chat", "弹幕"], ["enter", "进场"], ["like", "点赞"]
];
const fields = ["speak", "priority", "cooldown_sec", "min_chars", "mood", "template"];
let config = {};
function row(kind, label, rule) {
  return `<tr data-kind="${kind}"><th>${label}</th>` + fields.map((field) => {
    const value = rule[field] ?? "";
    if (field === "speak") return `<td><input data-field="${field}" type="checkbox" ${value ? "checked" : ""}></td>`;
    return `<td><input data-field="${field}" value="${String(value).replaceAll('"', "&quot;")}"></td>`;
  }).join("") + "</tr>";
}
function read() {
  config.room = room.value.trim();
  config.douyin_ws_base = douyin_ws_base.value.trim();
  config.qiling_say = qiling_say.value.trim();
  config.idle_after_sec = Number(idle_after_sec.value);
  config.idle_cooldown_sec = Number(idle_cooldown_sec.value);
  config.max_queue = Number(max_queue.value);
  config.promos = promos.value.split(/\\n/).map((line) => line.trim()).filter(Boolean);
  for (const tr of rules.querySelectorAll("tr[data-kind]")) {
    const rule = config.rules[tr.dataset.kind];
    for (const input of tr.querySelectorAll("input")) {
      rule[input.dataset.field] = input.type === "checkbox" ? input.checked : input.value;
    }
  }
}
async function load() {
  config = await (await fetch("/api/config")).json();
  room.value = config.room || "";
  douyin_ws_base.value = config.douyin_ws_base || "";
  qiling_say.value = config.qiling_say || "";
  idle_after_sec.value = config.idle_after_sec;
  idle_cooldown_sec.value = config.idle_cooldown_sec;
  max_queue.value = config.max_queue;
  promos.value = (config.promos || []).join("\\n");
  rules.innerHTML = "<tr><th>消息</th><th>念</th><th>优先级</th><th>冷却秒</th><th>最少字</th><th>情绪</th><th>模板</th></tr>"
    + kinds.map(([kind, label]) => row(kind, label, config.rules[kind])).join("");
}
save.onclick = async () => {
  read();
  const response = await fetch("/api/config", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(config)});
  status.textContent = response.ok ? "已保存" : "保存失败";
};
load();
</script>
"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        return

    def _send(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path == "/":
            self._send(200, PAGE.encode(), "text/html; charset=utf-8")
            return
        if self.path == "/api/config":
            with self.server.lock:
                body = json.dumps(config_to_dict(self.server.holder["config"]), ensure_ascii=False).encode()
            self._send(200, body, "application/json; charset=utf-8")
            return
        self._send(404, b"", "text/plain")

    def do_POST(self) -> None:
        if self.path != "/api/config":
            self._send(404, b"", "text/plain")
            return
        length = int(self.headers.get("Content-Length", "0"))
        try:
            data = json.loads(self.rfile.read(length).decode())
            config = config_from_dict(data)
        except (json.JSONDecodeError, TypeError, ValueError):
            self._send(400, b'{"ok": false}', "application/json")
            return
        save_config(self.server.config_path, config)
        with self.server.lock:
            self.server.holder["config"] = config
            callback = self.server.holder.get("on_save")
        if callback is not None:
            callback(config)
        self._send(200, b'{"ok": true}', "application/json")


def start_ui(config_path: Path, holder: dict, lock: threading.Lock, port: int | None = None) -> threading.Thread:
    host = "127.0.0.1"
    bind_port = 0 if port is None else port
    if port is None:
        bind_port = int(holder["config"].ui_port)
    server = ThreadingHTTPServer((host, bind_port), Handler)
    server.holder = holder
    server.lock = lock
    server.config_path = config_path
    holder["server"] = server
    holder["port"] = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return thread
```

`start_ui(..., port=0)` 给测试分配端口。正式启动不传 `port`，用配置里的 `ui_port`。页面只从 `127.0.0.1` 提供。

- [ ] **Step 4: 确认通过**

```powershell
cd connectors\douyin_live
python -m unittest test_ui.py test_rules.py test_queue.py -v
```

Expected: PASS。浏览器可稍后在 Task 4 一起看 `http://127.0.0.1:8770/`。

- [ ] **Step 5: 提交**

用户要求提交时再执行：

```powershell
git add connectors/douyin_live/ui.py connectors/douyin_live/test_ui.py connectors/douyin_live/config.example.json .gitignore
git commit -m "feat: edit live reply rules in a local page"
```

---

### Task 4: 接上 douyinLive 和器灵

**Files:**
- Create: `connectors/douyin_live/main.py`
- Create: `connectors/douyin_live/README.md`
- Create: `connectors/douyin_live/requirements.txt`

**Interfaces:**
- Consumes: `load_config`、`parse_message`、`say_payload`、`SpeechQueue`、`start_ui`
- Produces: `python main.py --config config.json`。缺配置时从 `config.example.json` 复制出 `config.json`。

- [ ] **Step 1: 写说话循环的失败测试**

把这段加到 `connectors/douyin_live/test_queue.py` 末尾之前，或新建同目录测试并在文件里：

```python
class LoopTests(unittest.TestCase):
    def test_handle_payload_queues_gift_line(self):
        from main import Bridge

        config = default_config()
        spoken = []
        bridge = Bridge(config, post=lambda url, body: spoken.append((url, body)), clock=lambda: 10)
        bridge.handle_payload({"method": "WebcastGiftMessage", "msg_id": "g", "user": {"nickname": "小明"}, "gift": {"name": "玫瑰", "count": 2}})
        bridge.tick()
        self.assertEqual(spoken[0][0], config.qiling_say)
        self.assertEqual(spoken[0][1]["text"], "谢谢小明的2个玫瑰")
        self.assertEqual(spoken[0][1]["mood"], "up")

    def test_status_does_not_promote(self):
        from main import Bridge

        config = default_config()
        config.idle_after_sec = 45
        spoken = []
        now = {"t": 0}
        bridge = Bridge(config, post=lambda url, body: spoken.append(body), clock=lambda: now["t"])
        bridge.handle_payload({"type": "system", "event": "live_status", "live": True})
        now["t"] = 10
        bridge.tick()
        self.assertEqual(spoken, [])
```

`Bridge.__init__(config, post, clock)` 建 `SpeechQueue(..., boot=clock())`。`handle_payload` 解析后 `offer`。`tick` 调用 `ready(clock())`，有台词就 `post(qiling_say, say_payload(text, mood))` 然后 `mark_spoken`。

- [ ] **Step 2: 确认失败**

```powershell
cd connectors\douyin_live
python -m unittest test_queue.py -v
```

Expected: FAIL，`main` 不存在或没有 `Bridge`。

- [ ] **Step 3: 实现 `main.py`**

`requirements.txt` 只有一行：`websocket-client`。

`connectors/douyin_live/main.py`：

```python
from __future__ import annotations

import argparse
import json
import shutil
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from queue import SpeechQueue
from rules import Config, load_config, parse_message, say_payload
from ui import start_ui

HERE = Path(__file__).resolve().parent


class Bridge:
    def __init__(self, config: Config, post, clock=None):
        self.post = post
        self.clock = clock or time.monotonic
        self.lock = threading.Lock()
        now = self.clock()
        self.config = config
        self.queue = SpeechQueue(
            config.idle_after_sec,
            config.idle_cooldown_sec,
            config.max_queue,
            list(config.promos),
            boot=now,
        )

    def replace_config(self, config: Config) -> None:
        with self.lock:
            self.config = config
            self.queue.apply_settings(
                config.idle_after_sec,
                config.idle_cooldown_sec,
                config.max_queue,
                list(config.promos),
            )

    def handle_payload(self, payload: dict) -> None:
        event = parse_message(payload)
        if event is None:
            return
        with self.lock:
            rule = self.config.rules.get(event.kind)
            if rule is None:
                return
            self.queue.offer(event, rule, self.clock())

    def tick(self) -> None:
        with self.lock:
            item = self.queue.ready(self.clock())
            url = self.config.qiling_say
        if item is None:
            return
        text, mood = item
        self.post(url, say_payload(text, mood))
        with self.lock:
            self.queue.mark_spoken(self.clock(), text)


def http_post(url: str, body: dict) -> None:
    data = json.dumps(body, ensure_ascii=False).encode()
    request = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(request, timeout=5).read()
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        print(f"say failed: {error}")


def room_url(config: Config) -> str:
    if not config.room:
        return ""
    base = config.douyin_ws_base
    if not base.endswith("/"):
        base += "/"
    return base + config.room


def serve_ws(bridge: Bridge, stop: threading.Event) -> None:
    import websocket

    while not stop.is_set():
        with bridge.lock:
            url = room_url(bridge.config)
        if not url:
            time.sleep(0.5)
            continue
        closed = threading.Event()

        def on_message(_ws, raw: str) -> None:
            if raw == "ping":
                return
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                return
            if isinstance(payload, dict):
                bridge.handle_payload(payload)

        def on_close(_ws, _status, _message) -> None:
            closed.set()

        app = websocket.WebSocketApp(url, on_message=on_message, on_close=on_close)
        threading.Thread(target=app.run_forever, daemon=True).start()
        while not stop.is_set() and not closed.is_set():
            with bridge.lock:
                changed = room_url(bridge.config) != url
            if changed:
                app.close()
                break
            time.sleep(0.5)
        app.close()
        closed.wait(timeout=2)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, default=HERE / "config.json")
    args = parser.parse_args()
    if not args.config.is_file():
        shutil.copyfile(HERE / "config.example.json", args.config)
    config = load_config(args.config)
    bridge = Bridge(config, post=http_post)
    holder = {"config": config, "on_save": bridge.replace_config}
    start_ui(args.config, holder, bridge.lock)
    stop = threading.Event()
    threading.Thread(target=serve_ws, args=(bridge, stop), daemon=True).start()
    while True:
        bridge.tick()
        time.sleep(0.2)


if __name__ == "__main__":
    main()
```

`README.md` 写明：

- 先在本机启动器灵，确认 `curl http://127.0.0.1:8766/v1/health`。
- 远程 douyinLive 已在 `telesoho.pn.wifi:1088`。
- 安装与启动：

```powershell
cd connectors\douyin_live
pip install -r requirements.txt
python main.py
```

- 打开 `http://127.0.0.1:8770/`，填直播间号（`live.douyin.com/` 后面那段），保存。
- 手动确认器灵会出声：页面先保持房间号为空，用 PowerShell 不必测真直播；实现时另备一个不进仓库的手动步骤：把房间号填成正在播的房间，送礼物或发弹幕，听器灵是否念模板。空闲超过 45 秒念推销，两分钟内不连念。
- 直播伴侣采集器灵的输出。直播时关掉器灵唤醒，避免念白被自己听进去。
- 本桥接不把文字发回公屏。礼物字段解析失败时，douyinLive 上游不保证修补。

- [ ] **Step 4: 确认通过**

```powershell
cd connectors\douyin_live
python -m unittest discover -v
```

Expected: PASS。

然后本机有器灵时：

```powershell
python main.py
```

打开 `http://127.0.0.1:8770/`，改一条礼物模板并保存，再跑：

```powershell
python -c "import json,urllib.request; urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8770/api/config'))"
```

Expected: JSON 里能看到刚改的模板。有在播房间时填房间号，弹幕和礼物会变成器灵台词；约 45 秒没人说话会念关注/进群/点赞。

- [ ] **Step 5: 提交**

用户要求提交时再执行：

```powershell
git add connectors/douyin_live/main.py connectors/douyin_live/README.md connectors/douyin_live/requirements.txt connectors/douyin_live/test_queue.py
git commit -m "feat: speak Douyin live events through the local pet"
```

---

## 自检

- 不同消息不同回复：Task 1 的规则模板 + Task 2 的优先级。
- 规则 UI：Task 3。
- 没人说话时推销关注、进群、点赞：Task 2 的空闲时钟，文案在 Task 3 可改。
- 不进器灵进程、不重写 douyinLive：Global Constraints 与 Task 4。
- 满队丢低优先级、说话不重叠：Task 2。
- 点赞默认关、状态消息不推销：Task 1 默认配置与 Task 4 测试。
