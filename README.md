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
- 回放直接播放平台原始 MP4，支持 PPT/教师通道、拖动、暂停和倍速。
- 回放支持 PPT 画面 + 教师音轨双轨同步，而不是只播放 PPT 静音轨。
- 回放声音可切换原声、标准降噪和强降噪。
- 回放可导入本地 SRT/VTT 字幕。
- 选中直播课程后自动获取字幕源并连接平台实时字幕 WebSocket。
- 首次进入播放器显示 HFUT 统一身份认证入口。
- 支持从官方“课程点播”登录链接导入平台会话。

## 运行

```powershell
node server.mjs
```

然后访问 `http://127.0.0.1:4173`。

## 依赖

默认使用 `C:\Users\user\AppData\Local\Programs\ffmpeg\bin\ffmpeg.exe`。如果 FFmpeg 位于其他位置，可在启动服务前设置 `FFMPEG_PATH`。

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

回放音视频增强实现见 [replay-audio.js](./replay-audio.js) 和 [replay-subtitles.js](./replay-subtitles.js)。实测平台当前回放没有远程 SRT/VTT 资源，`resource.hasVoiceText=false`，因此不生成伪造字幕，只支持用户导入本地字幕。详细结论见 [docs/REPLAY-AV.md](./docs/REPLAY-AV.md)。

## 验证

```powershell
node --test tests/replay-probe.mjs
```

真实接口和媒体探测：

```powershell
$env:REPLAY_PROBE_LIVE = "1"
node --test tests/replay-probe.mjs
```

## 延迟说明

原始网页使用约 6 秒分片的 HLS。当前本地桥接改为从 RTMP 拉流并切成约 1 秒分片，通常可以把端到端延迟降到约 1 到 3 秒。进一步降低到亚秒级需要 WebRTC 或浏览器内原生 RTMP 解码能力。
