# 课堂直播本地追帧播放器

这是一个由本地 Node 服务加浏览器组成的双流播放器。服务端使用 FFmpeg 从 RTMP 直拉课堂流，无转码复用为约 1 秒的本地 HLS 分片，浏览器再用 `hls.js` 播放：

- 绕过网页端的 6 秒 HLS 分片，本地生成约 1 秒分片。
- 保持 H.264 和 AAC 原始编码，不做转码。
- 投影视频保持无损复制，教室音轨可选人声增强和谱减降噪。
- 优先从本地直播清单边缘附近起播。
- 每 800 毫秒检查播放点相对清单边缘的距离。
- 轻微落后时提高播放速率，明显落后时跳回直播边缘。
- 支持投影画面、教室全景以及双屏布局。
- 支持替换媒体流 ID，推流重启后不需要改代码。
- 可读取平台直播列表、未开始课程和回放列表。
- 回放可单看 PPT、单看教室、双屏或画中画。教室音频跟随共用进度条、播放和倍速。
- 教室画面支持运动追焦、手动锁定和 WebGL 边缘自适应超分，声音可切换原声、标准降噪和强降噪。
- 字幕默认开启，支持平台字幕、本机 SenseVoice 转写和导入 SRT/VTT。
- 直播优先使用平台实时字幕，使用本地桥接时可在平台字幕缺失期间转写教室音频。
- 首次进入播放器显示 HFUT 统一身份认证入口。
- 支持从官方“课程点播”登录链接导入平台会话。

## 运行

Windows x64 上准备 Python 3.9–3.12 或 uv，双击 [start.cmd](./start.cmd)。脚本会检查运行环境，准备缺失的依赖并打开 [播放器](http://127.0.0.1:4174/)。首次安装需要访问 PyPI 和 Hugging Face。

也可在项目目录运行以下命令。

```powershell
python start.py
```

使用 `python start.py --prepare` 单独准备依赖，使用 `--port` 指定端口。已自行配置环境的用户仍可通过 `node server.mjs --port 4174` 启动。

## 依赖

启动脚本优先使用系统的 Node.js 20+ 和 FFmpeg，缺少时安装固定版本的 `nodejs-wheel` 和 `imageio-ffmpeg`。语音依赖见 [requirements.txt](./requirements.txt)，由脚本装入 `.venv`。前端包含本地 hls.js。也可以通过 `FFMPEG_PATH`、`HFUT_PYTHON` 指定程序路径。

[SenseVoice INT8](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/2365baeacb507f821a0c8120fcee3d484dba7a07) 的模型及词表合计约 240 MB。脚本复用同版本 Hugging Face 缓存，或下载到用户目录的 `.cache/hfut-player` 并校验 SHA-256。已下载这两个文件时可设置 `HFUT_ASR_MODEL` 指向它们所在的目录。课堂音频和转写内容在本机处理，模型、运行时和课程文件都排除在 Git 之外。

直播列表需要平台登录 Token。Token 只保存在浏览器本地存储中，并由本地 Node 服务代请求平台接口，不写入项目文件。

## HFUT CAS 登录

HFUT CAS 只允许固定白名单服务回调，`127.0.0.1` 没有注册为 OAuth 服务，因此不能直接把 CAS `code` 回调到本地播放器。项目采用官方允许的门户流程：

1. 点击播放器中的“打开 HFUT CAS 登录”。
2. 完成学校统一身份认证并进入 `https://one.hfut.edu.cn/home/index`。
3. 在门户打开“课程点播”。
4. 把地址栏中的 `login-auto?token=...` 链接粘贴回播放器，或直接点击“从剪贴板导入”。
5. 播放器校验 Token、读取当前用户并自动加载直播列表。

这条流程不会绕过 CAS，也不会要求用户把密码交给本地播放器。平台 Token 只保存在本机。

原 PySide6 桌面实验客户端保留在 `tools/live_client.py`，作为 RTMP、直播详情和 WebSocket 接口的参考实现。

## 回放格式

回放与直播不是同一种媒体格式。实测回放详情中的 `itemList[*].playUrl` 指向的 `_end.m3u8` 已失效，真实资源位于 `resource.liveStreams`，为支持 HTTP Range 的 MP4：

- PPT：H.264 1920x1080，AAC 48 kHz 双声道
- 教师：H.264 1280x720，AAC 48 kHz 单声道

播放器通过 [replay.js](./replay.js) 自动识别 HLS 或 MP4。详细字段和验证方式见 [docs/REPLAY-FORMAT.md](./docs/REPLAY-FORMAT.md)。

## 回放操作

- 有两路视频时默认以 PPT 为主画面，教室显示在播放器内的小窗。按 1、2、3、4 切换双屏、投影、教室和画中画。方向键前后跳转 5 秒，F 切换全屏。
- 在画中画模式点「⇄ 互换」或按 X，教室成为主画面，PPT 缩到小窗。此时会停止追焦，以当前焦点为中心放大到 1.3 倍。点按画面可重新取景。再次互换会恢复教室小窗原来的追焦设置。
- 拖动小窗会吸附到四角，双击或双指缩放可调整大小。点按教室画面锁定焦点，手动放大可调至 3 倍。重新打开「自动追焦」恢复跟随。多人活动时可能误跟随，静止时小窗优先取景讲台。
- 「CC」控制所有布局的字幕。回放优先加载平台 SRT/VTT，缺失时自动从教室 MP4 预读 12 秒音频，在本地生成带时间戳的字幕。拖动后会重新识别当前位置。远场录音、口音和公式可能导致错词。
- 在「学科词库」选择自动匹配或手动指定学科，展开「术语关联权重」查看当前排序。课程别名、术语组和基础权重见 [course-terms.js](./course-terms.js)。相邻片段中出现的术语和同组词会获得更高的权重。更多实现细节见 [回放音视频增强](./docs/REPLAY-AV.md)。

## 验证

```powershell
npm test
```

真实接口和媒体探测：

```powershell
$env:REPLAY_PROBE_LIVE = "1"
node --test tests/replay-probe.mjs
```

## 延迟说明

原始网页使用约 6 秒分片的 HLS。当前本地桥接改为从 RTMP 拉流并切成约 1 秒分片，通常可以把端到端延迟降到约 1 到 3 秒。进一步降低到亚秒级需要 WebRTC 或浏览器内原生 RTMP 解码能力。
