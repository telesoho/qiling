# 器灵

器灵是一只本机桌宠：别的程序把一句话送到本机，器灵就会在桌面上念出来。识局是它的第一个客户端。

如果你想了解产品方向和阶段性路线，请看 [器灵开发计划](docs/development-plan.md)。

## 1. 项目概览

- 目标：把语音与桌宠动画组合成一个本地运行的“会说话的桌宠”。
- 当前完成情况：
  - 默认角色为灵泡（SVG 动态骨架）；诗琚保留为第二内置角色。
  - 灵泡可以听系统正在播放的音乐，先区分音乐与人声，再在本机分析节拍后自动切换「舒缓 / 轻快 / 激烈」并跟着节拍摇摆。
  - 器灵自带本机曲库：可添加本地音频文件或网络音频直链，播放时同样按节拍切换表情；网络歌曲首次播放下载到本机缓存。
  - Spirit Protocol V1 的本机 WebSocket、配对、撤销、状态事件和 Action 闭环已通过实现和桌面验收。
  - 客户端语音口令已改为按声明的 Action 元数据动态发现；新客户端接入后无需修改器灵代码。
  - TypeScript 客户端 SDK 和参考示例已通过阶段 4 验收，见 [SDK README](sdk/typescript/README.md)。
  - VS Code Connector 已实现并可打包，见 [Connector README](connectors/vscode/README.md)。
  - 语音闭环与第二客户端（VS Code）已通过阶段 5 验收；下一阶段见开发计划「阶段 6：产品化可试用」。

## 2. 本机接口

监听地址默认是 `127.0.0.1:8766`，可通过环境变量 `QILING_PORT` 修改。启动时会读取当前目录、可执行文件目录和仓库根目录的 `.env`（已在进程里的变量优先，示例见 `.env.example`）。额外的跨源来源写在 `QILING_ALLOWED_ORIGINS`，逗号分隔，加在内置白名单后面。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/v1/health` | 健康检查：返回 `{ "ok": true, "name": "器灵" }` |
| POST | `/v1/say` | 让器灵朗读文本，参数包含 `source`、`phase`、`text`、`mood` |
| POST | `/v1/say/queue` | 将非空 `say` 台词加入 FIFO 队列（最多 32 条待播） |
| POST | `/v1/cancel` | 停止当前正在朗读的内容 |
| GET | `/docs` | Swagger UI，可直接在浏览器里试接口 |
| GET | `/openapi.yaml` | 协议原文（OpenAPI 3.1） |

接口参数说明：

- `phase`：`thinking`、`say`、`idle`
  - `thinking` 表示思考中，不张嘴。
- `mood`：`neutral`、`up`、`down`
  - 用于决定动画表情与说话状态，例如优势、劣势、讲解。
- `source`：调用来源标识。
- `/v1/say` 是即时播报，会打断当前语音；`/v1/say/queue` 排队等待。即时播报或 `/v1/cancel` 不会清除尚未开始的队列内容；队列仅保存在进程内，器灵退出后丢弃。

> 现有 HTTP 接口以 `docs/openapi.yaml` 为准，Swagger UI 资源内嵌在程序中，离线也能查看。启动器灵后，可在浏览器访问 `http://127.0.0.1:8766/docs`（如果改过 `QILING_PORT`，请使用对应端口）。

> HTTP CORS 仅允许已知的本机应用 Origin。修改现有接口时，需同步更新 `docs/openapi.yaml` 和 `src-tauri/src/http.rs`。

> Spirit WebSocket 支持经用户配对批准、无参数、`no_state_change` 的 Action，并从中动态生成语音口令；客户端仍不能调用任意应用 Action，语音口令也不构成授权。

## 3. 本地开发与运行

```bash
# 如果已有 qiling 进程在跑，可先关闭
# Get-Process qiling -ErrorAction SilentlyContinue | Stop-Process -Force
# $env:CARGO_TARGET_DIR = "C:\Users\telesoho\qiling-target-medium"

npm install
npm run tauri dev
```

注意事项：

- `tauri dev` 必须在普通（非沙箱）终端中运行。
- 先关闭已经在运行的器灵，否则可能出现 WebView2 启动失败。
- WebView2 需要在 `%LOCALAPPDATA%\com.qiling.pet\EBWebView` 下创建用户数据目录；如果目录被占用，或者沙箱限制写入，就可能报 `0x800700AA` / `0x8000FFFF` 启动错误。

### 浏览器预览

- 预览地址：`http://localhost:5421/?pet=1`
- 例如：
  - `&phase=say&mood=up&text=这步不错`：查看说话状态
  - `&track=shiju-butterfly`：锁定某一条运行时轨道（仅位图角色）
  - `&character=shiju`：在浏览器里切换到诗琚；默认是灵泡
  - `&music=calm` / `&music=groove` / `&music=intense`：强制音乐档位预览，不采集系统声音
- 拖拽器灵时会播放“吊起 / 悬空跟手 / 落下”的动画；浏览器预览时窗口本身不动，但动画会照常播放。

### 动画轨道生成

桌宠动画轨来自 `design/anim/tracks.manifest.json`，执行：

```bash
npm run bake:anim
```

它会输出到 `public/pet/anim/`。`dev` / `build` / `test` 前会自动执行。

## 4. 播报声音

### 默认语音方案

器灵默认使用 Edge 在线语音；在“自动”模式中，如果 Edge TTS 不可用或合成失败，会回退到 Windows 系统语音。

也可在设置中固定选择：

- Edge
- Windows 系统语音
- 本机 CosyVoice
- 本机 Breeze TTS（[Breeze-TTS-2.cpp](https://github.com/HoppouAI/Breeze-TTS-2.cpp)）

CosyVoice 的权重目录优先查找 `com.qiling.pet`，如果不存在，则回退到已安装的 `com.siju.app/cosyvoice`；环境变量优先使用 `QILING_COSYVOICE_*`，未设置时再尝试 `SIJU_COSYVOICE_*`。

Breeze 运行时与 GGUF 权重安装在 `%APPDATA%\com.qiling.pet\breeze\`；适配层 FastAPI 的虚拟环境在 `%APPDATA%\com.qiling.pet\breeze\.venv\`（与 CosyVoice 的 `%APPDATA%\com.qiling.pet\cosyvoice\CosyVoice\.venv\` 分开）。适配层默认 `http://127.0.0.1:8767`（`/docs`），上游 `breeze-server` 默认 `8768`。器灵用 `QILING_BREEZE_URL` 连接适配层。权重受 [BreezeBlue 研究与非商用许可](https://huggingface.co/BreezeBlue/Breeze-TTS-2) 约束；运行时源码为 Apache 2.0。

### Edge TTS

- 通过 Rust `edge-tts-rust` 连接 Edge Read Aloud 在线服务，不需要安装 Python。
- 默认中文音色：`zh-CN-XiaoxiaoNeural`
- 在器灵设置中，可点击“读取 Edge 音色”刷新中文音色列表，并选择别的声音。
- Edge 合成或音频解码偶发失败时会间隔重试一次；仍不可用时回退到 Windows 系统语音，并在控制台记录 Edge 错误详情。

### 隐私提示

**重要：**自动模式和 Edge 音色会把器灵要朗读的文本发送到在线语音服务。麦克风音频和其他应用数据不会发送给 Edge。

如果你想完全离线播报，请选：

- “本机 CosyVoice”
- “本机 Breeze TTS”
- “Windows 系统语音”

设置页会明确显示联网行为。

```bash
python scripts/setup_cosyvoice.py
python scripts/start_cosyvoice.py
```

```bash
python scripts/setup_breeze.py
python scripts/start_breeze.py
```

若 `setup_breeze.py` 从 GitHub 拉运行时出现 `ConnectionResetError`，脚本会自动重试并续传（缓存于 `breeze\downloads\`）。仍失败时可手动下载 [Breeze-TTS-2.cpp v0.1.7 Windows zip](https://github.com/HoppouAI/Breeze-TTS-2.cpp/releases/download/v0.1.7/breeze-tts-2-v0.1.7-windows-x64-vulkan.zip)，再设环境变量 `QILING_BREEZE_RUNTIME_ARCHIVE` 指向该文件后重跑安装；或用 `QILING_BREEZE_RUNTIME_URL` 指向可访问的镜像 URL。

q8_0 权重默认从 [hf-mirror](https://hf-mirror.com/) 下载（`HF_ENDPOINT` / `QILING_HF_ENDPOINT` 可改回 `https://huggingface.co` 或任意镜像根 URL；也可用 `QILING_BREEZE_GGUF_URL` 指定完整下载链接）。断点续传写在 `breeze\models\` 旁的 `.part` 文件。

Breeze 适配层对外契约与 CosyVoice 服务相同（`GET /health`、`POST /v1/audio/speech`、流式 PCM 帧、`POST /v1/audio/cancel`、音色管理）。第三方客户端可连 `8767` 使用同一套 API；方言 `dialect` 字段在 Breeze 路径上会被忽略。

## 5. 多角色音色

服务只加载一份 CosyVoice 3 权重，角色是服务内的音色预设。默认音色仍然是 `child-girl-zero-shot`。

参考音按以下顺序解析：

1. `QILING_COSYVOICE_*` / `SIJU_COSYVOICE_*`
2. 应用数据目录中的已有权重目录
3. 默认路径

额外音色会放在：

`%APPDATA%\com.qiling.pet\cosyvoice\voices\<voice_id>\`

其中包含：

- `meta.json`
- `prompt.wav`

启动时会扫描这些目录，并逐个调用 `add_zero_shot_spk` 从 `prompt.wav` 中重新提取嵌入并注册进模型。这里不写 `embedding.pt`，这样在更换模型版本后，不会读到过期缓存。

合成请求只带音色 ID，不重复上传参考音。

服务启动并加载模型后，打开 `http://127.0.0.1:8765/demo` 可交互试听多角色、多方言对话。

### 语音 API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `POST` | `/v1/voices` | 注册音色，`multipart/form-data`：`prompt_text` + `prompt_audio`，可选 `voice_id`、`name`、`description`、`tags` |
| `GET` | `/v1/voices` | 列出全部音色和 `defaultVoice` |
| `GET` | `/v1/voices/{voice_id}` | 查看单个音色 |
| `PATCH` | `/v1/voices/{voice_id}` | 修改显示名、说明、标签 |
| `PUT` | `/v1/voices/{voice_id}/prompt` | 替换参考音并重新注册 |
| `DELETE` | `/v1/voices/{voice_id}` | 删除音色；内置音色会返回 `400 builtin_voice` |
| `POST` | `/v1/voices/{voice_id}/default` | 设为默认音色 |
| `POST` | `/v1/audio/speech` | 合成语音；可选 `voice`（或 `voice_id`）、可选 `dialect`（方言 id），默认使用当前默认音色与普通话 |
| `GET` | `/v1/dialects` | 列出内置方言与用户自定义方言 |
| `POST` | `/v1/dialects` | 注册自定义方言，JSON：`name` + `instruct`，可选 `id` |
| `DELETE` | `/v1/dialects/{dialect_id}` | 删除用户方言；内置方言返回 `400 builtin_dialect` |

```bash
# 注册：3–10 秒单人干声；支持 wav/mp3/m4a；单次 1–30 秒，最大 10 MB
curl -F voice_id=pet-a -F name=宠物A -F prompt_text='今天想先看棋盘上的这一步。' \
  -F tags='宠物,旁白' -F prompt_audio=@pet-a.wav http://127.0.0.1:8765/v1/voices

curl http://127.0.0.1:8765/v1/voices

curl -H 'Content-Type: application/json' \
  -d '{"input":"红方略优。","voice":"pet-a","request_id":1,"stream":true}' \
  http://127.0.0.1:8765/v1/audio/speech

curl http://127.0.0.1:8765/v1/dialects

curl -H 'Content-Type: application/json' \
  -d '{"input":"红方略优。","voice":"pet-a","dialect":"sichuan","request_id":2}' \
  http://127.0.0.1:8765/v1/audio/speech
```

方言不改音色预设：仍选 `voice`，另加 `dialect`（如 `sichuan`、`yue`）时走 CosyVoice 3 的 instruct 合成。用户自定义方言保存在 `%APPDATA%\com.qiling.pet\cosyvoice\dialects.json`；`instruct` 可写完整控制串，或简写「请用吴语表达。」。

细节说明：

- `prompt_text` 必须和参考音严格对应，长度限制为 1–500 字。
- 音频按魔数校验，不看扩展名。
- `mp3` / `m4a` 依赖 CosyVoice 环境中已有的 `soundfile` / `torchaudio` / `librosa`；如果缺少解码器，会提示改用 `wav`。
- `voice_id` 只允许 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`，用于避免路径穿越。
- 找不到请求里的 `voice` 时返回 `404 voice_not_found`，不会静默回落默认音色。
- 找不到 `dialect` 时返回 `404 dialect_not_found`，不会回落普通话。
- 流式和整段响应都带 `X-Voice-Id`；使用方言时还带 `X-Dialect-Id`。
- `GET /v1/health` 里的 `voice` 保留为默认音色，并新增 `defaultVoice` 和 `voiceCount`。Health 接口常用于轮询，因此不返回完整音色列表。
- 合成、注册、删除共用一把推理锁。注册是同步的（提取嵌入需要几百毫秒到几秒），桌面宠物不需要额外任务队列。
- 注册请求体上限约 10 MB；合成仍保持 16 KB 级别。

## 6. 说话卡壳时：常见优化点

宠物说话“卡壳”，大多数不是算力不够，而是首包等待过久，或一句话太长导致延迟变大。当前服务已默认做了这些优化，并在 stderr 中为每一句输出日志：

`voice=… dialect=… chars=… chunks=… first=…ms rtf=…`（无方言时不输出 `dialect=`）。非流式整段 WAV 合成另有进程内 LRU 缓存；stderr 会打 `qiling cosyvoice3 cache hit|miss key=… hits=… misses=… rate=…`（`key` 为摘要，不含原文）。流式 `stream: true` 不走缓存。

优化策略包括：

- 流式输出是默认路径：每合成一块就返回一块 PCM，播放端边收边播，不必等完整句子生成完。
- CUDA 默认启用 fp16 autocast：可通过 `QILING_COSYVOICE_FP16=0` 关闭，或 `=1` 强制打开；也支持 `--fp16` / `--fp32`。
- 启动时会预热一句：避免首次推理时把 cuDNN / cuBLAS 自动调优和显存增长计入第一句台词。
- 每句按标点切成不超过 48 字：可通过 `QILING_COSYVOICE_UTTERANCE_CHARS` 调整（最小 8）。这样首包更早返回，长句也不会越说越慢。
- 显存碎片：若未设置 `PYTORCH_CUDA_ALLOC_CONF`，会自动设置为 `expandable_segments:True`，减少 8GB 级卡上长句分配失败的概率。
- 单请求串行：使用一把推理锁，不做批处理，桌面宠物没有并发批处理需求。 

如果仍然卡住，可优先查看日志：

- `first` 很大：首包问题
- `rtf` 持续大于 1：当前显卡跟不上，建议换后端，例如 llama.cpp 的 GGUF，或在 Ampere 及更新的显卡上尝试 TensorRT

> 0.5B 模型不值得上 8-bit 量化：权重本来只有 1–2GB，量化带来的计算开销可能抵消显存收益。

## 7. 唤醒词与语音对话

可选的唤醒词与中文识别使用本机 `sherpa-onnx`。语音识别文本会发送给设置页中选择的对话模型；默认是本机 Ollama，也可以使用 DeepSeek 或自定义 OpenAI 兼容云端服务。

云端服务只接收识别文字；在追问“刚才讲了什么”时，还会附带最近几条播报正文，但不会收到麦克风音频。

安装前请审阅依赖和模型的上游许可；安装会下载模型，但不会打开麦克风。

```powershell
python scripts/setup_voice_assistant.py
ollama list
```

### 运行要求

- 唤醒词与中文识别需要 64 位 Python 3.12
- Ollama 服务和默认模型 `qwen3.5:4b` 仅在使用本机 Ollama 时需要
- 语音运行时安装在器灵自己的应用数据目录
- 如果模型下载中断，可以重新运行脚本；脚本会尝试从已下载位置续传

### 唤醒词行为

启动器灵后，在“设定”中可以：

- 选择对话模型和播报声音
- 设置 2–8 个连续汉字作为自定义唤醒词（默认是“器灵”）
- 手动启用“唤醒词监听（麦克风）”

注意：

- 唤醒词按拼音匹配，而不是直接按汉字匹配
- 程序会把近音读法一起写入关键词表，如：
  - zh/z、ch/c、sh/s
  - n/l
  - ing/in、eng/en、ang/an
- 因此“七零七零”也可能命中“麒麟麒麟”“七凌七凌”
- 如果关键词检测器漏检，本机识别出的整句转写还会再按拼音比对一次唤醒词
- 声调说错（如“七/欺/其”）仍可能唤醒
- 但整句必须就是唤醒词；句子中间出现唤醒词不会触发

### 口头请求识局重新解说

启用唤醒词后，如果识局已配对并获准 `siju.narrate_current`，可以直接对器灵说：

- “重新解说当前局面”
- “再解说一次”
- “再讲一遍这盘棋”
- “请识局重新解说当前局面”

器灵用本机确定性口令匹配识别这些请求，命中后直接走既有协议调用，不交给对话模型决定；因此每次重新解说仍受同一配对、授权和连接状态约束。语音本身不构成授权。

- 未命中口令的语音仍按普通对话处理。
- “刚才讲了什么”“再复述一遍”仍由对话模型复述最近播报，不会触发识局。
- 说“解释当前选区”暂不会触发 VS Code 选区解释；请用设定页的“解释当前选区”按钮，或在 VS Code 中执行“器灵：解释当前选区”。
- 识局未连接、未授权、当前分析不可用/过期或解说服务失败时，器灵会明确说明，不会把旧解说当成成功。
- 设定页的“请识局重新解说当前局面”按钮保留，作为语音不可用或手动重试时的备用入口。

### 控制内置音乐播放器

曲库播放器也可以直接用语音控制。目前支持：

- “播放音乐”，同义说法包括“放音乐”“放首歌”“来首歌”“播放歌曲”“放点音乐”
- “换一首”，同义说法包括“换首歌”“下一首”“下一曲”“切歌”“换下一首”
- “停止播放”，同义说法包括“停止音乐”“停止播放音乐”“关掉音乐”“别放了”
- “单曲循环”，同义说法包括“单首循环”“单曲循环播放”“循环播放这首”“这首歌循环”
- “列表循环”，同义说法包括“列表循环播放”“全部循环”“循环播放列表”“所有歌循环”
- “随机播放”，同义说法包括“随机播放音乐”“乱序播放”“随机切歌”

播放会按当前播放会话进行：暂停中继续当前曲目；手动停止后从当前曲目开头重播；自然播完或从未播放过则从当前播放列表第一首开始；已经在播放时不会打断。

“换一首”按当前播放模式前进并立即播放：顺序播放有下一首就换，最后一首只提示“已经是最后一首了”，不停止也不切歌；单曲循环和列表循环会回到第一首；随机播放会换到另一首。暂停中也会开始播放。

“停止播放”在播放中或暂停中都有效，停止后当前曲目保留，下次播放从这首开头开始。单独说“停止”仍然只是打断器灵说话，不会停止音乐。

“单曲循环”“列表循环”和“随机播放”只切换播放模式，与曲库窗口的模式按钮共用同一状态：播放中切换会继续当前曲目，暂停中切换保持暂停，不重播、不跳进度、也不恢复播放。已经是该模式时会直接说明；空闲时不会切换模式。

没有活动播放列表时会提示先选择播放列表；没有播放会话时会提示先放首歌；加载中不说话也不执行；当前曲目不可用或播放失败时按播放器的错误状态处理。

音乐口令优先于打断：器灵正在说话时也可以直接说这些口令，会先停下当前说话，再执行口令并说出结果；三四个字的“换一首”“停止播放”不会被续听门槛吞掉。单独说“停止”仍然只打断说话。

音乐口令属于器灵自身能力，第三方客户端不能用相同例句占用；说“不要播放音乐”“不要停止播放”等否定句仍按普通对话处理。

### 第三方客户端的语音指令

客户端可在 Spirit 能力清单的 Action 中声明可选语音元数据：

```json
{
  "id": "demo.say_hello",
  "risk": "no_state_change",
  "voice": { "locale": "zh-CN", "examples": ["打个招呼", "说声你好"] }
}
```

- 只有已配对、经用户批准、无参数且 `no_state_change` 的 Action 可以声明语音口令；其他组合会被拒绝。
- 配对批准后，口令自动进入器灵目录；客户端断线时明确提示未连接，撤销授权或移除元数据后立即失效。
- 客户端可以在重连时更新例句，但新增 Action、修改风险/Schema/描述/事件仍需要重新配对。
- 多个客户端同义口令时，器灵会先按客户端名定向，仍冲突则要求澄清，不会随机执行。
- 语音口令只用于匹配，不扩大授权，也不会进入对话模型；识别结果未命中时仍按普通对话处理。
- `sdk/typescript/examples/voice-client.mjs` 是无需修改器灵代码的参考客户端。

### 语音交互细节

- 使用本机 Ollama 时，“模型名称”会读取 `ollama list` 中已安装且可对话的模型供下拉选择，也可点击“刷新已安装模型”重读
- DeepSeek 与自定义 OpenAI 兼容服务仍然需要手动填写模型名
- 云端 API 密钥保存在 Windows 凭据管理器
- 语音播报旁有“试听”按钮，可用当前选择的 Edge 在线语音、本机 CosyVoice 或 Windows 系统语音播放示例
- DeepSeek / 自定义 OpenAI 兼容服务要求 HTTPS
- 启用唤醒监听时，程序会明确说明语音识别文字将发送到所选云端服务；音频始终只在本机处理
- 检测到唤醒词后，器灵会先说“我在，请说。”，在回应播放完毕后才开始识别你的问题，避免把自己的回应识别进去

### 对话与打断

对话采用“打断优先”的全双工流程：

- 从器灵开始生成回答到播报结束，麦克风一直开着，只是不再送入唤醒词检测
- 与正在播报的文稿高度重合的识别结果会被视为扬声器回声丢弃，因此回答过程中仍可插话，包括思考阶段也能打断
- 打断判断不是等整句识别完成，而是用流式识别前几个字决定
- 例如：
  - “不对”“等一下”“停”这类纠错开头会立即停止
  - 其他内容累计四个字时立即停止
  - 累计两个字且同样读法连续保持约 0.3 秒时，会先把播报音量压到约 35% 作为过渡
  - “嗯”“对”这类应答声即使听到也不会压低或打断（至少要两个音节）

> 系统语音无法中途调音量，只会直接停止。

已停止的回答会同时取消：

- 模型生成
- CosyVoice / Edge 合成
- 已排队的音频

不会在稍后重新播出来。

停止后麦克风会继续听完这一句，并把整句当作新的问题，因此“等一下，那明天呢”不会丢掉后半句。

其他应用发来的播报（例如 VS Code 选区解释）同样可以打断：

- 说“停”“等一下”会立即停下并取消该轮请求
- 说一句 12 字以内、含“吗/什么/怎么/为什么”等疑问词，会停下并将该句当作新问题回答
- 回答本身也可以继续被打断
- 说唤醒词也能接管当前播报

但要注意：

- 只有正在念的那句本身包含唤醒词时，才会临时开放唤醒词检测；避免器灵被自己的声音叫醒
- 单纯“嗯”一声不会打断
- 如果当前句子含较多英文标识符或数字（代码类解释），本机识别器可能把器灵自己的读音听成别的话；这种情况下只接受明确的停止指令（“停”“等一下”“别说了”），普通新问题不会打断它，以免把自己的声音当成用户插话

### 最近说过的话

器灵会记住最近几条别人让它念的稿子（例如 VS Code 选区解释、识局解说等），这些内容仅存在内存中，退出即清空；不写日志，也不落盘。

只有在你问以下问题时，才会把这些正文随问题发给所选对话模型：

- “刚才讲了什么”
- “再复述一遍”

普通问题不会自动附带这些上下文。

### 语音状态管理

- 说话结束后会先静音约 0.4 秒，让尾音消散，再恢复对话，避免把自己的回答当成新问题
- 唤醒后会保持对话状态，5 分钟内可以直接追问，不必再说唤醒词
- 连续 5 分钟没有新问题，才回到只监听唤醒词的非唤醒状态
- 本机 ASR 转写和 KWS 命中结果会写入 `%APPDATA%\com.qiling.pet\voice-assistant\voice-assistant.log`，并轮换保留最多 4 个日志文件
- 隐藏宠物或关闭监听会停止语音子进程并关闭麦克风；再次显示器灵时，只要开关仍保持打开，就会自动恢复监听
- 如果不想下次启动自动恢复监听，请在退出前关闭开关

### 模型切换

对话模型设置按服务商分别保存在本机：

- Ollama
- DeepSeek
- 自定义 OpenAI 兼容服务

在服务商之间切换后，返回原服务商时会恢复各自上次保存的地址和模型。云端 API 密钥仍独立保存在 Windows 凭据管理器。

## 8. 托盘与交互

器灵常驻系统托盘：

- 左键单击托盘图标，或使用托盘菜单，可在“显示器灵 / 隐藏器灵”之间切换
- 托盘菜单中也有：
  - “设定…”
  - “曲库…”
  - “角色资源包…”
  - “退出器灵”

右键器灵可以打开“曲库…”“角色资源包…”与“设定”。

注意：关闭器灵窗口现在只是隐藏宠物；要真正退出，请使用托盘菜单中的“退出器灵”。

## 9. 多角色宠物与角色资源包

器灵默认显示灵泡；诗琚保留为第二内置角色。还可以安装第三方角色资源包，同一时间只有一个角色在场。

入口：

- 「设定 → 宠物角色 → 管理角色资源包…」
- 右键器灵 →「角色资源包…」
- 托盘菜单 →「角色资源包…」

资源包是自包含 ZIP（推荐扩展名 `.qilingpet`），安装后会立即注册为可选角色。两个内置角色（灵泡、诗琚）始终可用、不可卸载；卸载正在使用的资源包会自动回到灵泡。

- 资源包只包含 WebP/PNG 图片与 JSON，器灵不会执行其中的代码，也不会上传包内容。
- 安装位置：`%APPDATA%\com.qiling.pet\pet-packs\<characterId>\`
- 动画轨 id／tags 遵循[多角色动画资产规范](docs/multi-character-animation-spec.md)：`<characterId>-<action>`、`tags` 含动作与角色 id（姿势轨加 `pose`）。
- 必做动作：`idle`、`think`、`explain`、`advantage`、`disadvantage`；`pickup` 默认要求完整 lift/hover/drop，也可声明 `"pickup": "window-only"` 只保留移窗。
- 制作格式、字段表、导出与打包步骤、错误码见[角色资源包：制作与安装](docs/pet-packs.md)。

### 默认角色：灵泡

灵泡是器灵的默认角色，用 SVG 骨架而不是逐帧位图：呼吸、漂浮、随机眨眼、眼神跟随鼠标、说话嘴、拖拽拉长都由参数驱动，讲解/思考/优势/劣势各有姿态。它不进入 `design/anim/tracks.manifest.json`，也不参与 `npm run bake:anim` 或资源包格式。

诗琚是第二内置角色，继续使用原有 WebP 轨与吊起逐帧动画；两者可以在角色资源包页切换。

### 听音乐（灵泡）

灵泡会听系统正在播放的音乐，并自动切换状态。默认开启，可在「设定 → 听音乐」关掉。

- 只读取默认播放设备的输出（Windows WASAPI 回环），在本机实时分析音量、低频与节拍；不录音、不保存、不上传。
- 会先区分音乐与人声/噪声：视频里的说话、播客、短提示音不会触发摇摆；抒情慢歌即使鼓点很弱，也会靠音色特征被识别。判定带滞回，不会在边界抖动。
- 按能量自动分三档：舒缓闭眼呼吸漂浮；轻快睁眼微笑、按节拍左右摇摆（不上下跳）；激烈保持同样摇摆，只在鼓点轻弹一下。
- 边界使用滞回，不会在阈值附近来回闪；估计不出 BPM 时用 96 兜底，仍会持续摇摆。
- BPM 支持 40–200：原来 60 BPM（半拍）会被 70 的下限滤掉，现在能识别；八分音符反拍不会再把速度翻倍；≥140 BPM 时沿用原型的取向，半拍候选（65–105）有稳定起音就按半拍驱动动画。
- 音乐停止后约 2 秒内退出音乐状态；声音完全安静约 3.5 秒后停止监听。
- 「设定 → 听音乐 → 识别阈值（进阶）」可以自己调 6 个阈值：音乐进入/退出分数，以及舒缓/轻快/激烈三档的进入/退出能量阈值。调低音乐进入阈值会更灵敏，但也更容易把人声当成音乐；三档阈值决定同样音量下显示哪一档。调整后立即生效，可一键恢复默认。
- 「设定 → 听音乐」的监听状态会显示最近听到的是“正在跟随音乐 · BPM”“正在跟随音乐 · 未识别到节拍（按 96 BPM 摆动）”“听到声音，但不是音乐”还是“等待音乐”，方便确认系统声音是否被读到。判定为音乐和估出 BPM 是两件事：弱拍/靠音色认出的音乐估不出速度时仍会摇摆，只是按备用拍走。
- 关闭开关或隐藏器灵后立即停止采集；再次显示且开关仍打开时恢复。器灵自己播报时会优先显示讲解/思考等姿态，播报期间不会进入音乐状态。
- 限制：只读默认播放设备；独占模式、受版权保护的音频或非默认设备可能听不到。音乐/人声判别是规则法而不是训练好的分类模型，强节奏的语音、说唱或游戏音效仍可能误判。音乐效果目前只对灵泡生效。

> 默认阈值与运动参数来自设计原型 [`lingpao-groove.html`](design/characters/lingpao/sheets/lingpao-groove.html)，并用仓库里的 `design/characters/lingpao/_workshop/test-120bpm.wav` 对照原型做过能量标定（见 `src-tauri/src/music.rs` 与 `src/pet/music.ts` 的注释）。用户可在设定页覆盖识别阈值；没有调整时仍使用这套标定值。
> 原型现在也能听系统声音（「本地音乐 / 系统声音」切换）：浏览器用 `getDisplayMedia` 分享屏幕/标签页音频，仅用于设计验证，需要 Windows 的 Chrome / Edge 并手动分享；真机实现走 WASAPI，不需要分享。

### 曲库与本地播放（灵泡）

器灵自带一个本机曲库：可以添加本地音频文件，也可以添加网络音频直链。播放只从播放列表进行：先建列表并加入歌曲，选中列表后按当前播放模式播放（默认顺序播放），默认从上次播放的曲目（或列表第一首）开始。

入口：

- 「设定 → 听音乐 → 打开曲库…」
- 右键器灵 →「曲库…」
- 托盘菜单 →「曲库…」

- 曲库索引保存在 `%APPDATA%\com.qiling.pet\music-library.json`。本地歌曲只保存路径，不复制文件；网络歌曲首次播放时下载到 `%APPDATA%\com.qiling.pet\music-cache\`，之后复用缓存。
- 播放列表保存在 `%APPDATA%\com.qiling.pet\music-playlists.json`。可以建多份列表，从曲库勾选或整库加入，并上移/下移调整顺序。点「播放此列表」后，播放与上一首/下一首都只在该列表内进行；曲库里的歌需先加入列表才能播放。从曲库删除歌曲时，各列表里的对应项也会去掉。
- 支持 mp3 / wav / flac / ogg / m4a / aac / opus（以 WebView2 解码为准）；单文件 ≤64 MB、时长 ≤10 分钟。
- 播放/暂停/停止/上一首/下一首/拖动进度/音量都作用于当前播放列表；控制区的模式按钮在顺序播放、单曲循环、列表循环、随机播放之间切换，当前模式会记住。顺序播放时当前曲目播完自动下一首，最后一首结束停止；单曲循环重播当前曲目；列表循环播完最后一首回到第一首；随机播放播完后从其余曲目里抽下一首。没有活动播放列表时播放按钮会提示先选择播放列表。语音说“换一首”与曲库窗口的“下一首”共用同一套模式推进；顺序播放最后一首时手动下一首不会停止当前曲目。语音说“停止播放”与点击停止一致，当前曲目会保留。
- 播放时在本机分析能量与节拍：三档表情与「听音乐时自动切换状态」共用设定页的识别阈值；两个“音乐判定分数”只作用于系统声音（本地文件本身就是音乐）。每拍还有一次轻微眯眼点缀。
- 节拍识别与设计原型同源：使用 libsonare analysis-only WASM（`analyzeBpm` + `detectBeats`）在起播前分析前 3 分钟，取逐拍时间并用中位拍长决定动画 BPM；分析约几百毫秒，首次播放会稍等，WASM 不可用时退回轻量估速或 96 备用拍。模块只在播放曲库时按需加载。
- 曲库播放时系统声音监听自动暂停，暂停/停止后恢复；器灵播报期间音乐表情让位，播完恢复。关闭曲库窗口不会停止播放；隐藏器灵也不停止，退出器灵才停止。
- 网络歌曲只接受能直接下载音频文件的 http(s) 直链；不支持流媒体服务、登录/防盗链、m3u8/HLS 或搜索。下载失败会给出中文提示，不会留下半截缓存。
- 隐私：本地文件与曲库索引不离开本机；添加网络歌曲时只有你填写的 URL 会发给对应服务器用于下载音频，不上传曲库、播放记录或任何音频。
- 限制：只使用默认播放设备；音乐表情目前只对灵泡生效。文件被移动或删除后曲目会标记为不可用，可移除后重新添加。

## 10. 测试

```bash
npm test
cargo test --manifest-path src-tauri/Cargo.toml
python -m unittest discover -s scripts -p "test_*.py"
```
