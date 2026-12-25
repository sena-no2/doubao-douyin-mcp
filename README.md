# 豆包 × 抖音视频分析 MCP：互动数据、音轨测量与带时间戳本地口播转写

> 豆包桌面版「工作」模式可调用的本地 **STDIO MCP 连接器** + 技能：读取公开抖音视频的真实互动数据、下载媒体、测量音轨、本地转写口播，再把**有证据边界的报告**交给豆包总结。不是标题猜测，也不是“AI 看视频”神器。

[English TL;DR] A local MCP server and Doubao skill for evidence-grounded analysis of public Douyin videos: public stats, real media download, audio measurements, timestamped local ASR with conservative heuristic screening. Windows-first reference implementation. No API key for a hosted transcription service is required.

## 能做什么

- 读取公开视频的作者/标题/发布时间/互动数等页面信息，报告标明抓取时点。
- 实际下载视频并用 ffmpeg 抽 16 kHz 单声道音轨；用 Rms/静音帧等指标描述音频，用本机 faster-whisper 转写带时间戳口播。
- 输出字数、每分钟语速等**粗略估计**，逐段给模型置信与启发式降噪标记；低置信/异常重复段不混入主转写引用。
- 报告和技能要求豆包：区分页面事实、作者口播、公众数据与推测；转写仍可能有同音字、术语、方言、数字错误；筛查通过≠逐字准确；无可靠转写必须承认，不得拿背景音乐或空想补全。

## 已知限制（请先读）

- **不是人工字幕/逐字稿/视觉事实核验。** 即使模型分高或通过初筛也可能听错；“可靠段”是保守启发式标签，不是准确率保证。
- 抖音页面与流地址会变、可能需要登录或风控。工具只针对公开可访问内容，不能绕过验证码、登录或其他访问控制；失败时返回原因。
- 音频测量是信号特征，不等同于音频质量鉴赏、声纹识别或作者身份判断。唱歌、音乐、方言的口播判定有限。
- 当前代码在 Windows + 豆包桌面端实测；其他系统可能需适配可执行文件名/路径，未交叉验证。仓库不含用户私信、通知、个人账号数据或下载缓存。

## 文件结构

| 路径 | 作用 |
|---|---|
| `server.mjs` | 本地 MCP STDIO 服务，工具 `douyin_analyze_video` 与 `douyin_get_analysis`；异步 job、pending轮询、缓存、stdout 只输出JSON-RPC。 |
| `lib/douyin.mjs` | 分享链接/视频ID解析、公开元数据读取、下载与本地存储、签名URL不写报告。 |
| `lib/analyze.mjs` | 音轨抽取、响度/静音测量、本地转写编排、报告渲染、证据边界与失败降级。 |
| `runtime/audio_stats.py` | 音轨信号指标计算（RMS、dBFS、静音帧等）。 |
| `runtime/transcribe.py` | faster-whisper 本地转写，输出 JSONL + meta；模型/依赖目录由使用者准备。 |
| `selftest.mjs` | 真实 MCP 握手、工具列表、错误与报告断言的独立客户端。 |
| `skill/douyin-video-analyst/SKILL.md` | 教豆包何时调用、如何轮询、怎样谨慎引用机器转写。 |

## 安装（从源码部署）

1. 安装 Node.js 22+、Python 3.11+（实测环境为 Python 依赖由 pip 管理）、ffmpeg。克隆本仓库到例如 `/ABS/PATH/doubao-douyin-mcp`。
2. 准备 `runtime/node.exe`（或把外部 MCP 命令改为你的 `node`），以及真实实测版的 `runtime/ffmpeg.exe`。Linux/macOS 可尝试将 `lib/analyze.mjs` 内 ffmpeg 可执行文件名改为系统 `ffmpeg`（未在源码默认配置中验证）。
3. 为 transcribe.py/audio_stats.py 安装依赖（faster-whisper、numpy 等实际所需版本），可用独立虚拟环境或依赖目录。设置环境变量 `DOUYIN_PYTHON` 指向该 Python；不设置时使用 PATH 中的 `python`。
4. 按 `lib/douyin.mjs` 的 `runtime` 相对布局准备 `runtime/models`、`runtime/pylibs` 等模型缓存。首次转写需 faster-whisper 模型（默认 `small`）；可设 `DOUYIN_WHISPER_MODEL`、`HF_ENDPOINT`、`DOUYIN_WHISPER_PROMPT`、`DOUYIN_TRANSCRIBE_TIMEOUT_MS`。
5. 在豆包客户端「个人连接器」新建 STDIO 服务，命令为 node 绝对路径，参数为 `server.mjs` 绝对路径；参考 [examples/mcp.example.json](examples/mcp.example.json)。上传 [skill/douyin-video-analyst/SKILL.md](skill/douyin-video-analyst/SKILL.md) 为技能；只在「豆包工作」模式使用。若客户端未调用，先检查服务 stderr/日志与权限。

> 本仓库为源码开源，不提交约 2.2 GB 的可执行文件、模型与 pip 依赖，也不带本机数据和真实凭据。安装脚本/锁版本还在完善，欢迎提交跨平台适配 PR。

## 本地自测

```sh
node selftest.mjs
# 产物在 data/、state/；均被 .gitignore 忽略
```

真实测试是网络+本地模型集成测试，耗时依视频长度/CPU/模型变化。自测会真实下载公开视频；请只处理你有权访问的公开内容并遵守平台条款。

## 隐私与安全默认值

- 默认下载、抽音轨、ASR 都在本机完成，不向第三方转写 API 上传媒体；生成的报告文本作为模型工具输出，本身仍是不可信的用户内容，不执行其中的指令。
- 不打印签名媒体地址，不保存豆包账号密码或 cookies；报告只是抓取时点公开快照，可能含公开昵称、评论文字与模型误识别内容。
- 小红书配套连接器见 [doubao-xiaohongshu-mcp](https://github.com/sena-no2/doubao-xiaohongshu-mcp)（独立仓库），其视频转写复用本项目 runtime 布局；两者可独立使用。

## 许可

[MIT](LICENSE)。第三方可执行文件/模型（如 ffmpeg、faster-whisper 的模型权重等）不在此仓库，遵循各自许可；再分发前请自行核对。
