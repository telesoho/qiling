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
        self.assertEqual(parse_message({"method": "WebcastSocialMessage", "user": {"nickname": "甲"}}).kind, "follow")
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
        question = parse_message({"method": "WebcastChatMessage", "msg_id": "b", "user": {"nickname": "小明"}, "content": "怎么买呀"})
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