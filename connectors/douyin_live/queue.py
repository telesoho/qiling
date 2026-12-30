from __future__ import annotations

from dataclasses import dataclass

from rules import Event, Rule, acceptable, choose_template, render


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
        if not rule.templates:
            return False
        text = render(choose_template(rule.templates), event).strip()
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

    def push_front(self, text: str, mood: str) -> None:
        self.seq += 1
        self.items.insert(0, _Item(0, self.seq, text, mood))

    def _trim(self) -> None:
        while len(self.items) > self.max_queue:
            worst = max(range(len(self.items)), key=lambda index: (self.items[index].priority, self.items[index].seq))
            del self.items[worst]