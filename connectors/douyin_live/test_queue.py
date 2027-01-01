import unittest
from unittest.mock import patch

from queue import SpeechQueue
from rules import default_config, parse_message, qiling_say_url


def chat(msg_id, text, name="小明"):
    return parse_message({"method": "WebcastChatMessage", "msg_id": msg_id, "user": {"nickname": name}, "content": text})


def enter(msg_id, name="新人"):
    return parse_message({"method": "WebcastMemberMessage", "msg_id": msg_id, "user": {"nickname": name}})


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
        self.queue.offer(chat("c1", "怎么买呀"), self.rules["chat"], now=10)
        self.queue.offer(gift("g1"), self.rules["gift"], now=11)
        first = self.queue.ready(11)
        self.assertIn("玫瑰", first[0])

    def test_random_template_is_used_for_message(self):
        self.rules["gift"].templates = ["模板一：{name}", "模板二：{gift}"]
        with patch("rules.random.choice", return_value=self.rules["gift"].templates[1]) as choose:
            self.queue.offer(gift("g1"), self.rules["gift"], now=1)
        self.assertEqual(self.queue.ready(1)[0], "模板二：玫瑰")
        choose.assert_called_once_with(self.rules["gift"].templates)

    def test_duplicate_and_cooldown(self):
        event = chat("c1", "怎么买呀")
        self.assertTrue(self.queue.offer(event, self.rules["chat"], now=10))
        self.assertFalse(self.queue.offer(event, self.rules["chat"], now=11))
        self.assertFalse(self.queue.offer(chat("c2", "还在吗呀"), self.rules["chat"], now=12))
        self.assertTrue(self.queue.offer(chat("c3", "还在吗呀"), self.rules["chat"], now=19))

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
        self.queue.offer(chat("c1", "怎么买呀"), self.rules["chat"], now=10)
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
        self.queue.offer(chat("c1", "怎么买呀"), self.rules["chat"], now=40)
        self.queue.ready(40)
        self.assertIsNone(self.queue.ready(50))
        self.assertIsNotNone(self.queue.ready(40 + 45))

    def test_merge_enter_combines_queued_names(self):
        self.rules["enter"].speak = True
        self.rules["enter"].merge_enter = True
        self.rules["enter"].templates = ["欢迎{name}，进入聊天室"]
        self.rules["enter"].cooldown_sec = 0
        queue = SpeechQueue(45, 120, 8, [], boot=0, merge_enter=True)
        queue.offer(enter("e1", "甲"), self.rules["enter"], now=1)
        queue.offer(enter("e2", "乙"), self.rules["enter"], now=2)
        queue.offer(enter("e3", "丙"), self.rules["enter"], now=3)
        self.assertEqual(len(queue.items), 3)
        text, mood, target = queue.ready(3)
        self.assertEqual(text, "欢迎甲，乙，丙，进入聊天室")
        self.assertEqual(mood, "neutral")
        self.assertEqual(target, "say")
        self.assertEqual(queue.items, [])

    def test_merge_enter_off_keeps_separate_lines(self):
        self.rules["enter"].speak = True
        self.rules["enter"].templates = ["欢迎{name}，进入聊天室"]
        self.rules["enter"].cooldown_sec = 0
        queue = SpeechQueue(45, 120, 8, [], boot=0, merge_enter=False)
        queue.offer(enter("e1", "甲"), self.rules["enter"], now=1)
        queue.offer(enter("e2", "乙"), self.rules["enter"], now=2)
        self.assertEqual(queue.ready(2)[0], "欢迎甲，进入聊天室")
        self.assertEqual(queue.ready(2)[0], "欢迎乙，进入聊天室")

    def test_merge_enter_waits_for_higher_priority(self):
        self.rules["enter"].speak = True
        self.rules["enter"].merge_enter = True
        self.rules["enter"].templates = ["欢迎{name}"]
        self.rules["enter"].cooldown_sec = 0
        queue = SpeechQueue(45, 120, 8, [], boot=0, merge_enter=True)
        queue.offer(enter("e1", "甲"), self.rules["enter"], now=1)
        queue.offer(gift("g1"), self.rules["gift"], now=2)
        queue.offer(enter("e2", "乙"), self.rules["enter"], now=3)
        self.assertIn("玫瑰", queue.ready(3)[0])
        self.assertEqual(queue.ready(3)[0], "欢迎甲，乙")


class LoopTests(unittest.TestCase):
    def test_handle_payload_queues_gift_line(self):
        from main import Bridge

        config = default_config()
        spoken = []
        bridge = Bridge(
            config,
            post=lambda url, body: spoken.append((url, body)) or True,
            clock=lambda: 10,
        )
        bridge.handle_payload(
            {"method": "WebcastGiftMessage", "msg_id": "g", "user": {"nickname": "小明"}, "gift": {"name": "玫瑰", "count": 2}}
        )
        bridge.tick()
        self.assertEqual(spoken[0][0], qiling_say_url(config.qiling_base))
        self.assertEqual(spoken[0][1]["text"], "谢谢小明的2个玫瑰")
        self.assertEqual(spoken[0][1]["mood"], "up")

    def test_gift_uses_rule_say_queue_url(self):
        from main import Bridge

        config = default_config()
        config.rules["gift"].say_target = "queue"
        spoken = []
        bridge = Bridge(
            config,
            post=lambda url, body: spoken.append((url, body)) or True,
            clock=lambda: 10,
        )
        bridge.handle_payload(
            {"method": "WebcastGiftMessage", "msg_id": "g", "user": {"nickname": "小明"}, "gift": {"name": "玫瑰", "count": 1}}
        )
        bridge.tick()
        self.assertEqual(spoken[0][0], qiling_say_url(config.qiling_base, "queue"))

    def test_manual_say_bypasses_connector_queue(self):
        from main import Bridge

        config = default_config()
        spoken = []
        bridge = Bridge(config, post=lambda url, body: spoken.append((url, body)) or True, clock=lambda: 10)
        bridge.handle_payload(
            {"method": "WebcastGiftMessage", "msg_id": "g", "user": {"nickname": "小明"}, "gift": {"name": "玫瑰"}}
        )
        self.assertEqual(len(bridge.queue.items), 1)

        self.assertTrue(bridge.say_now("临时播报", "down"))

        self.assertEqual(len(bridge.queue.items), 1)
        self.assertEqual(spoken[0][1]["text"], "临时播报")
        self.assertEqual(spoken[0][1]["mood"], "down")
        self.assertIsNone(bridge.queue.ready(10))

    def test_status_does_not_promote(self):
        from main import Bridge

        config = default_config()
        config.idle_after_sec = 45
        spoken = []
        now = {"t": 0}
        bridge = Bridge(config, post=lambda url, body: spoken.append(body) or True, clock=lambda: now["t"])
        bridge.handle_payload({"type": "system", "event": "live_status", "live": True})
        now["t"] = 10
        bridge.tick()
        self.assertEqual(spoken, [])


if __name__ == "__main__":
    unittest.main()