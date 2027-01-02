import json
import tempfile
import unittest
from pathlib import Path

from rules import (
    MAX_SAY_HISTORY,
    acceptable,
    config_from_dict,
    config_to_dict,
    load_config,
    normalize_ui_host,
    merge_enter_template,
    normalize_qiling_base,
    parse_message,
    qiling_say_url,
    MAX_ROOM_HISTORY,
    record_room_history,
    record_say_history,
    remove_say_history,
    render,
    say_payload,
    save_config,
)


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
        config.rules["gift"].templates = ["谢谢{name}", "欢迎{name}"]
        config.say_history = [{"text": "欢迎回来", "mood": "up"}]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            save_config(path, config)
            loaded = load_config(path)
        self.assertEqual(loaded.room, "123")
        self.assertTrue(loaded.rules["enter"].speak)
        self.assertEqual(loaded.rules["gift"].priority, 0)
        self.assertEqual(loaded.rules["gift"].templates, ["谢谢{name}", "欢迎{name}"])
        self.assertEqual(loaded.say_history, [{"text": "欢迎回来", "mood": "up"}])

    def test_load_config_syncs_current_room_into_history(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            path.write_text(
                json.dumps({"room": "516466932480", "room_history": []}, ensure_ascii=False),
                encoding="utf-8",
            )
            loaded = load_config(path)
            self.assertEqual(loaded.room_history, ["516466932480"])
            self.assertEqual(load_config(path).room_history, ["516466932480"])

    def test_room_history_is_recent_unique_and_limited(self):
        config = load_config(None)
        for index in range(MAX_ROOM_HISTORY + 2):
            config.room = str(index)
            record_room_history(config)
        config.room = "9"
        record_room_history(config)
        self.assertEqual(len(config.room_history), MAX_ROOM_HISTORY)
        self.assertEqual(config.room_history[0], "9")
        self.assertNotIn("9", config.room_history[1:])

    def test_say_history_is_recent_unique_and_limited(self):
        config = load_config(None)
        for index in range(MAX_SAY_HISTORY + 1):
            record_say_history(config, f"播报{index}", "neutral")
        record_say_history(config, "播报10", "neutral")
        self.assertEqual(len(config.say_history), MAX_SAY_HISTORY)
        self.assertEqual(config.say_history[0], {"text": "播报10", "mood": "neutral"})
        self.assertEqual(len({entry["text"] for entry in config.say_history}), MAX_SAY_HISTORY)

    def test_remove_say_history_removes_matching_entry_only(self):
        config = load_config(None)
        config.say_history = [
            {"text": "保留", "mood": "neutral"},
            {"text": "删除", "mood": "up"},
        ]
        self.assertTrue(remove_say_history(config, "删除", "up"))
        self.assertEqual(config.say_history, [{"text": "保留", "mood": "neutral"}])
        self.assertFalse(remove_say_history(config, "不存在", "up"))

    def test_legacy_single_template_config_is_supported(self):
        migrated = config_from_dict({"rules": {"gift": {"template": "欢迎{name}"}}})
        self.assertEqual(migrated.rules["gift"].templates, ["欢迎{name}"])
        self.assertEqual(load_config(None).rules["gift"].templates, ["谢谢{name}的{count}个{gift}"])

    def test_empty_template_list_stays_empty(self):
        migrated = config_from_dict({"rules": {"gift": {"templates": []}}})
        self.assertEqual(migrated.rules["gift"].templates, [])

    def test_say_payload_clips_text(self):
        body = say_payload("啊" * 500, "up")
        self.assertEqual(body["source"], "douyin-live")
        self.assertEqual(body["phase"], "say")
        self.assertEqual(body["mood"], "up")
        self.assertEqual(len(body["text"]), 400)

    def test_bad_mood_becomes_neutral(self):
        self.assertEqual(say_payload("你好", "loud")["mood"], "neutral")

    def test_merge_enter_template_joins_names(self):
        text = merge_enter_template("欢迎{name}，进入聊天室", ["用户1", "用户2", "用户3"])
        self.assertEqual(text, "欢迎用户1，用户2，用户3，进入聊天室")

    def test_ui_host_normalization(self):
        self.assertEqual(normalize_ui_host("lan"), "0.0.0.0")
        self.assertEqual(normalize_ui_host("0.0.0.0"), "0.0.0.0")
        migrated = config_from_dict({"ui_host": "lan", "ui_port": 9001})
        self.assertEqual(migrated.ui_host, "0.0.0.0")
        self.assertEqual(migrated.ui_port, 9001)
        self.assertEqual(config_to_dict(migrated)["ui_host"], "0.0.0.0")

    def test_qiling_base_strips_api_path(self):
        self.assertEqual(
            normalize_qiling_base("http://127.0.0.1:8766/v1/say/queue"),
            "http://127.0.0.1:8766",
        )
        self.assertEqual(qiling_say_url("http://127.0.0.1:8766/"), "http://127.0.0.1:8766/v1/say")
        self.assertEqual(
            qiling_say_url("http://127.0.0.1:8766", "queue"),
            "http://127.0.0.1:8766/v1/say/queue",
        )

    def test_rule_say_target_from_config(self):
        migrated = config_from_dict({"rules": {"chat": {"say_target": "queue"}}})
        self.assertEqual(migrated.rules["chat"].say_target, "queue")
        bad = config_from_dict({"rules": {"chat": {"say_target": "nope"}}})
        self.assertEqual(bad.rules["chat"].say_target, "say")
        migrated = config_from_dict({"qiling_say": "http://127.0.0.1:8766/v1/say"})
        self.assertEqual(migrated.qiling_base, "http://127.0.0.1:8766")


if __name__ == "__main__":
    unittest.main()