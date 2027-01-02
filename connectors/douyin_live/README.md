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

首次运行会从 `config.example.json` 复制出 `config.json`（不进 git）。启动时终端会打印当前管理页地址。

- 即时播报（首页）：<http://127.0.0.1:8770/>
- 直播回复规则（设定）：<http://127.0.0.1:8770/settings>
- 局域网状态：`GET http://127.0.0.1:8770/api/info` 返回可用访问地址列表

### 手机访问

在 `config.json` 或设定页将 **管理页监听地址**（`ui_host`）设为 `0.0.0.0` 或 `lan`，**重启桥接**后用手机浏览器打开终端里打印的局域网地址（电脑与手机需同一 Wi-Fi）。Windows 防火墙若拦截，需允许该端口的专用网络访问。

管理页未做登录校验，仅在可信局域网使用。HTTP 下手机浏览器可能无法使用麦克风录入，文字即时播报仍可用。

### 配置热加载

运行中直接编辑 `config.json` 保存后，桥接会约每 0.2 秒检测到变更并自动重载（房间号、规则、器灵地址等立即生效，无需重启进程）。也可 `POST /api/reload` 手动触发。修改 `ui_host` / `ui_port` 仍须重启桥接。关闭热加载：`uv run python main.py --no-config-watch`。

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