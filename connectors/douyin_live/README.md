# 抖音直播桥接器

独立进程：连接 [douyinLive](https://github.com/jwwsjlm/douyinLive) 收弹幕/礼物，按规则排队后调用本机器灵 `POST /v1/say` 朗读。不把文字发回抖音公屏。

依赖与环境由 [uv](https://docs.astral.sh/uv/) 管理（`pyproject.toml` + `uv.lock`）。

## 前置条件

1. 本机已安装 [uv](https://docs.astral.sh/uv/getting-started/installation/)。
2. 本机已启动器灵，且未静音：

   ```powershell
   curl http://127.0.0.1:8766/v1/health
   ```

3. douyinLive 已就绪（本仓库默认连 `telesoho.pn.wifi:1088`）：

   ```powershell
   curl http://telesoho.pn.wifi:1088/health
   ```

## 安装与启动

先启动器灵（`npm run tauri dev` 或已安装的桌宠），再开桥接：

```powershell
curl http://127.0.0.1:8766/v1/health
cd connectors\douyin_live
uv sync
uv run python main.py
```

器灵没起来时会出现连接被拒绝；台词会留在队列里，器灵就绪后会自动重试。

首次运行会从 `config.example.json` 复制出 `config.json`（不进 git）。

- 即时播报（首页）：<http://127.0.0.1:8770/>
- 直播回复规则（设定）：<http://127.0.0.1:8770/settings>

1. 填写直播间号（`https://live.douyin.com/` 后面那段）
2. 按需改礼物/弹幕/关注等规则；每种消息的模板每行填写一条，触发时随机抽取。礼物模板可用 `{name}`、`{gift}`、`{count}`，弹幕模板可用 `{name}`、`{text}`，关注/进场/点赞模板可用 `{name}`。情绪可选器灵支持的讲解/优势/劣势。
3. 点「保存」——保存后 WebSocket 会按新房间号重连
4. 在首页输入内容并选择情绪即可让器灵立即播报；不进入抖音消息队列，成功播报会出现在左侧历史列表（最多 20 条）。弹幕/礼物等自动回复在 [设定页](http://127.0.0.1:8770/settings) 配置。
5. 即时播报页支持本机语音录入：使用浏览器内运行的 [tinyasr](https://github.com/dkaraush/tinyasr)，可选**简体中文**或**日本語**。识别结果会填入播报框；音频仅在本地处理。各语言模型首次约 37 MB，会写入浏览器 IndexedDB，同一浏览器刷新后从缓存加载（清除站点数据会删掉缓存）。

加依赖后执行 `uv lock` / `uv sync` 更新环境。

## 直播时注意

- 直播伴侣需采集器灵 TTS 输出（桌面音频或虚拟声卡），观众才能听到。
- 直播时建议关闭器灵语音唤醒，避免念白被麦克风拾取后误识别。
- 礼物消息依赖 douyinLive 上游解析，不保证每条都有。

## 测试

```powershell
cd connectors\douyin_live
uv run python -m unittest discover -v
```