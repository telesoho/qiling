from __future__ import annotations

from dataclasses import dataclass

from rules import Event, Rule, acceptable, choose_template, merge_enter_template, render


def speech_seconds(text: str) -> float:
    return max(2.0, len(text) / 4 + 1)


@dataclass
class _Item:
    priority: int
    seq: int
    text: str
    mood: str
    kind: str = ""
    name: str = ""
    template: str = ""
    say_target: str = "say"


class SpeechQueue:
    def __init__(
        self,
        idle_after: float,
        idle_cooldown: float,
        max_queue: int,
        promos: list[str],
        boot: float,
        merge_enter: bool = False,
    ):
        self.idle_after = idle_after
        self.idle_cooldown = idle_cooldown
        self.max_queue = max_queue
        self.promos = list(promos)
        self.merge_enter = merge_enter
        self.boot = boot
        self.items: list[_Item] = []
        self.seen: set[str] = set()
        self.last_at: dict[str, float] = {}
        self.seq = 0
        self.speaking_until = 0.0
        self.last_audience = boot
        self.last_promo = boot - idle_cooldown
        self.promo_i = 0

    def apply_settings(
        self,
        idle_after: float,
        idle_cooldown: float,
        max_queue: int,
        promos: list[str],
        merge_enter: bool = False,
    ) -> None:
        self.idle_after = idle_after
        self.idle_cooldown = idle_cooldown
        self.max_queue = max_queue
        self.promos = list(promos)
        self.merge_enter = merge_enter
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
        template = choose_template(rule.templates)
        text = render(template, event).strip()
        if not text:
            return False
        key = f"{event.kind}:{event.name}"
        if now - self.last_at.get(key, -1e18) < rule.cooldown_sec:
            return False
        self.last_at[key] = now
        self.seq += 1
        target = rule.say_target if rule.say_target in {"say", "queue"} else "say"
        self.items.append(
            _Item(rule.priority, self.seq, text, rule.mood, event.kind, event.name, template, target)
        )
        self.items.sort(key=lambda item: (item.priority, item.seq))
        self._trim()
        return any(item.seq == self.seq for item in self.items)

    def ready(self, now: float) -> tuple[str, str, str] | None:
        if now < self.speaking_until:
            return None
        if self.items:
            head = self.items[0]
            if self.merge_enter and head.kind == "enter":
                enters = [item for item in self.items if item.kind == "enter"]
                self.items = [item for item in self.items if item.kind != "enter"]
                self.items.sort(key=lambda item: (item.priority, item.seq))
                if len(enters) == 1:
                    item = enters[0]
                    return item.text, item.mood, item.say_target
                ordered = sorted(enters, key=lambda item: (item.priority, item.seq))
                template = ordered[0].template
                names = [item.name for item in ordered]
                return merge_enter_template(template, names), ordered[0].mood, ordered[0].say_target
            item = self.items.pop(0)
            return item.text, item.mood, item.say_target
        if not self.promos:
            return None
        if now - self.last_audience < self.idle_after:
            return None
        if now - self.last_promo < self.idle_cooldown:
            return None
        text = self.promos[self.promo_i % len(self.promos)]
        self.promo_i += 1
        self.last_promo = now
        return text, "neutral", "say"

    def mark_spoken(self, now: float, text: str) -> None:
        self.speaking_until = now + speech_seconds(text)

    def push_front(self, text: str, mood: str, say_target: str = "say") -> None:
        self.seq += 1
        target = say_target if say_target in {"say", "queue"} else "say"
        self.items.insert(0, _Item(0, self.seq, text, mood, say_target=target))

    def _trim(self) -> None:
        while len(self.items) > self.max_queue:
            worst = max(range(len(self.items)), key=lambda index: (self.items[index].priority, self.items[index].seq))
            del self.items[worst]