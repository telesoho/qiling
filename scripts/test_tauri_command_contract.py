import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class TauriCommandContractTests(unittest.TestCase):
    def test_voice_assistant_status_command_is_registered_and_allowed(self):
        pet = (ROOT / "src/pet/PetApp.tsx").read_text(encoding="utf-8")
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        command = "qiling_voice_assistant_status"

        self.assertIn(command, pet)
        self.assertIn(command, settings)
        self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
        self.assertRegex(
            rust,
            rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
        )
        self.assertRegex(permissions, rf'"{re.escape(command)}"')

    def test_barge_in_command_is_registered_and_allowed(self):
        pet = (ROOT / "src/pet/PetApp.tsx").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        command = "qiling_voice_barge_in"

        self.assertIn(command, pet)
        self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
        self.assertRegex(
            rust,
            rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
        )
        self.assertRegex(permissions, rf'"{re.escape(command)}"')
        # The barge-in path must cancel the model and both synthesis engines,
        # not just the audio the page already knows about.
        definition = re.search(
            rf"fn {re.escape(command)}\s*\([\s\S]*?\n\}}", rust
        )
        self.assertIsNotNone(definition)
        body = definition.group(0)
        for cancel in ("local_llm.cancel()", "voice.cancel()", "edge_voice.cancel_all()"):
            self.assertIn(cancel, body)

    def test_edge_voice_commands_are_registered_and_allowed(self):
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        speech = (ROOT / "src/lib/speech.ts").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )

        for command, frontend in (
            ("qiling_edge_voice_list", settings),
            ("qiling_edge_voice_synthesize", speech),
            ("qiling_edge_voice_cancel", speech),
        ):
            with self.subTest(command=command):
                self.assertIn(command, frontend)
                self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
                self.assertRegex(
                    rust,
                    rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
                )
                self.assertRegex(permissions, rf'"{re.escape(command)}"')

    def test_generic_action_command_is_registered_and_allowed(self):
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        command = "spirit_invoke_action"

        self.assertIn(command, settings)
        self.assertRegex(settings, rf"invoke\(['\"]{re.escape(command)}['\"]")
        self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
        self.assertRegex(
            rust,
            rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
        )
        self.assertRegex(permissions, rf'"{re.escape(command)}"')
        # The old per-client invoke commands must not come back: new clients are
        # reached through the generic command only.
        self.assertNotIn("spirit_invoke_vscode_explain_selection", settings)
        self.assertNotIn("spirit_invoke_narrate_current", settings)
        self.assertNotIn("spirit_invoke_vscode_explain_selection", rust)
        self.assertNotIn("spirit_invoke_narrate_current", rust)

    def test_music_sense_commands_are_registered_and_allowed(self):
        pet = (ROOT / "src/pet/PetApp.tsx").read_text(encoding="utf-8")
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        sense = (ROOT / "src/pet/useMusicSense.ts").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        music = (ROOT / "src-tauri/src/music.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )

        for command, frontend in (
            ("qiling_music_sense_start", sense),
            ("qiling_music_sense_stop", sense),
            ("qiling_music_sense_status", sense),
            ("qiling_music_sense_configure", sense),
        ):
            with self.subTest(command=command):
                self.assertIn(command, frontend)
                self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
                self.assertRegex(
                    rust,
                    rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
                )
                self.assertRegex(permissions, rf'"{re.escape(command)}"')

        # 设定页要能显示监听状态；隐藏器灵必须停止采集。
        self.assertIn("loadMusicSenseStatus", settings)
        self.assertRegex(
            rust,
            r"fn set_pet_open[\s\S]*?state\.music\.stop\(\)",
        )
        # 采集只做实时分析，不落盘。
        self.assertNotIn("fs::write", music)
        self.assertNotIn("File::create", music)
        self.assertNotIn("std::fs", music)

    def test_music_library_commands_are_registered_and_allowed(self):
        music_app = (ROOT / "src/pet/MusicApp.tsx").read_text(encoding="utf-8")
        library = (ROOT / "src/pet/musicLibrary.ts").read_text(encoding="utf-8")
        local = (ROOT / "src/pet/useLocalMusic.ts").read_text(encoding="utf-8")
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        capability = (ROOT / "src-tauri/capabilities/music.json").read_text(
            encoding="utf-8"
        )
        default_capability = (ROOT / "src-tauri/capabilities/default.json").read_text(
            encoding="utf-8"
        )

        for command, source in (
            ("qiling_music_open", settings),
            ("qiling_music_pick_files", library),
            ("qiling_music_library_get", library),
            ("qiling_music_library_add_local", library),
            ("qiling_music_library_add_remote", library),
            ("qiling_music_library_remove", library),
            ("qiling_music_library_clear", library),
            ("qiling_music_track_audio", local),
            ("qiling_music_cache_clear", library),
        ):
            with self.subTest(command=command):
                self.assertIn(command, source)
                self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
                self.assertRegex(
                    rust,
                    rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
                )
                self.assertRegex(permissions, rf'"{re.escape(command)}"')

        # 曲库窗口自己一份最小权限；pet/settings 用同一组命令。
        self.assertIn("allow-music-commands", permissions)
        self.assertIn("allow-music-commands", capability)
        self.assertRegex(capability, r'"windows"\s*:\s*\["music"\]')
        self.assertIn("allow-music-commands", default_capability)
        # 曲库窗口页面也要有入口。
        self.assertIn("曲库", music_app)

    def test_pet_pack_commands_are_registered_and_allowed(self):
        packs = (ROOT / "src/pet/packs.ts").read_text(encoding="utf-8")
        page = (ROOT / "src/pet/PacksApp.tsx").read_text(encoding="utf-8")
        settings = (ROOT / "src/pet/SettingsApp.tsx").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        capability = (ROOT / "src-tauri/capabilities/packs.json").read_text(
            encoding="utf-8"
        )

        frontend = {
            "pet_packs_list": packs,
            "pet_character_current": packs,
            "pet_pack_load": packs,
            "pet_pack_install": page,
            "pet_pack_uninstall": page,
            "pet_pack_set_active": page,
            "pet_pack_pick_archive": page,
            "pet_packs_open": settings,
        }
        for command, source in frontend.items():
            with self.subTest(command=command):
                self.assertIn(command, source)
                self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
                self.assertRegex(
                    rust,
                    rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
                )
                self.assertRegex(permissions, rf'"{re.escape(command)}"')
        self.assertIn("allow-pet-pack-commands", capability)
        self.assertRegex(capability, r'"windows"\s*:\s*\["packs"\]')


    def test_music_voice_result_command_is_registered_and_allowed(self):
        local = (ROOT / "src/pet/useLocalMusic.ts").read_text(encoding="utf-8")
        music_voice = (ROOT / "src/pet/musicVoice.ts").read_text(encoding="utf-8")
        rust = (ROOT / "src-tauri/src/main.rs").read_text(encoding="utf-8")
        permissions = (ROOT / "src-tauri/permissions/app.toml").read_text(
            encoding="utf-8"
        )
        command = "qiling_music_voice_result"

        self.assertRegex(local, rf"invoke\(\s*['\"]{re.escape(command)}['\"]")
        self.assertRegex(rust, rf"fn {re.escape(command)}\s*\(")
        self.assertRegex(
            rust,
            rf"generate_handler!\s*\[[\s\S]*?\b{re.escape(command)}\b",
        )
        self.assertRegex(permissions, rf'"{re.escape(command)}"')
        # Rust 发事件、页面监听同一个事件名，台词才回得去。
        self.assertIn("qiling-music-voice", rust)
        self.assertIn("qiling-music-voice", music_voice)

    def test_music_voice_command_table_is_shared_by_rust_and_python(self):
        rust = (ROOT / "src-tauri/src/voice_command.rs").read_text(encoding="utf-8")
        python_voice = (ROOT / "scripts/voice_assistant.py").read_text(
            encoding="utf-8"
        )
        config = (ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8")
        table = json.loads(
            (ROOT / "scripts/music_voice_commands.json").read_text(encoding="utf-8")
        )

        self.assertEqual(table["version"], 1)
        play = next(item for item in table["intents"] if item["id"] == "play")
        self.assertEqual(play["canonical"], "播放音乐")
        self.assertIn("放音乐", play["aliases"])
        forward = next(item for item in table["intents"] if item["id"] == "next")
        self.assertEqual(forward["canonical"], "换一首")
        self.assertIn("下一首", forward["aliases"])
        stop = next(item for item in table["intents"] if item["id"] == "stop")
        self.assertEqual(stop["canonical"], "停止播放")
        self.assertIn("别放了", stop["aliases"])
        repeat_one = next(
            item for item in table["intents"] if item["id"] == "repeat-one"
        )
        self.assertEqual(repeat_one["canonical"], "单曲循环")
        self.assertIn("单首循环", repeat_one["aliases"])
        repeat_all = next(
            item for item in table["intents"] if item["id"] == "repeat-all"
        )
        self.assertEqual(repeat_all["canonical"], "列表循环")
        self.assertIn("所有歌循环", repeat_all["aliases"])
        # Rust 的 id 映射必须覆盖表中每一个意图。
        for entry in table["intents"]:
            self.assertIn(f'"{entry["id"]}" => Some(Self::', rust, entry["id"])
        # 编译期嵌入与运行期读取必须指向同一份文件，否则两侧口令会漂移。
        self.assertIn(
            'include_str!("../../scripts/music_voice_commands.json")', rust
        )
        self.assertIn(
            'MUSIC_VOICE_PATH = Path(__file__).with_name("music_voice_commands.json")',
            python_voice,
        )
        # 打包后 Python 只能看见 bundle resources 里的那份。
        self.assertIn(
            '"../scripts/music_voice_commands.json": "qiling/music_voice_commands.json"',
            config,
        )



if __name__ == "__main__":
    unittest.main()
