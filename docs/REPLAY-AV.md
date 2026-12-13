# 回放音视频增强

实测日期：2026-12-11

实测回放：`理论力学B-柏晓东-翠一教202-第14周星期五第3,4节`

实测 `liveId`：`af123ab4c2b8438286a71973099a848d`

本文不记录平台 Token、Cookie、会话值或媒体签名参数。平台详情实测仅用于本地核验。

## 平台字幕实测结论

使用与现有代码一致的认证头请求：

```http
POST http://172.31.241.28:8443/api/c/live/detail
Content-Type: application/json
```

返回结果：

```text
HTTP 200
success=true
data.status=3
data.statusName=已结束
```

对完整详情递归扫描 93 个不同键，重点检查了以下位置：

- 顶层字段和 `pushItemList`
- `itemList[*]`
- `resource`
- `resource.fileList[*]`
- `resource.liveStreams.<quality>.source[*]`
- 所有嵌套对象中的字幕、caption、subtitle、SRT、VTT、transcript、speech、voice、ASR 和 text track 相关键

实测结果：

- `resource.hasVoiceText=false`
- `itemList[*]` 只有 `id`、`isVisiable`、`liveId`、`name`、`url`、`stream`、`isInternal`、`playUrl`、`httpUrl`、`isVisible`，没有 `caption` 或 `subtitle` 字段。
- `resource.liveStreams.高清.source[*]` 只有 `id`、`scene`、`name`、`url`、`webUrl`、`weburl`，没有字幕 URL。
- `resource.fileList[*]` 只有 MP4 文件、场景、码率和存储地址字段，没有 SRT/VTT 文件。
- 全部详情中没有 `.srt` 或 `.vtt` URL。
- 字幕/转写关键词扫描只命中 `resource.hasVoiceText=false`。

因此该回放当前没有平台远程字幕资源。前端不得根据 `hasVoiceText` 生成占位字幕，也不得把普通 MP4 地址伪装成字幕地址。

`ReplaySubtitleController` 对这种情况使用明确错误码：

```text
NO_REMOTE_SUBTITLES
```

这时播放台默认启用本地语音转写，也可导入 SRT/VTT 文件。

## 音频结构实测

回放资源位于 `resource.liveStreams.高清.source`，包含两条独立 MP4：

| 通道 | 用途 | 视频 | 音频 | 时长 | 文件大小 |
| --- | --- | --- | --- | --- | --- |
| `PPT` | 可见画面 | H.264, 1920x1080 | AAC, 48000 Hz, stereo | 6238.707333 秒 | 1272476289 bytes |
| `TEACHER` | 教师和教室麦克风 | H.264, 1280x720 | AAC, 48000 Hz, mono | 6239.176953 秒 | 592925935 bytes |

媒体服务器返回 MP4、支持 HTTP Range，并允许跨域。抽样 60 到 80 秒时：

| 通道 | mean volume | max volume |
| --- | --- | --- |
| `PPT` | -91.0 dB | -90.3 dB |
| `TEACHER` | -18.6 dB | -6.1 dB |

PPT 视频提供回放时钟。每次选课时新建独立的教师视频，教室画面显示与否由布局决定。双屏、单屏、画中画共用这两路媒体。切换布局保留播放位置、音量和降噪模式。漂移超过 0.05 秒时以最多 4% 的速率差追赶，达到 0.35 秒时直接对齐。缓冲和跳转会暂停跟随轨道。

## 画面和语音

[replay-view.js](../replay-view.js) 管理画中画拖动、吸附、双指缩放以及共用进度条。小窗位于播放器内。全屏覆盖整个播放器，包括字幕和布局按钮。

「⇄ 互换」和 X 键只交换主画面与小窗的位置，两路视频保留原来的播放时钟、音频和字幕。教室切到主画面时，停止运动追踪，固定当前取景中心并以 1.3 倍显示。取景靠近边缘时会向内调整以免出现黑边。点按可重新选取焦点，收起 PPT 仍保持取景。再次互换时恢复小窗原有的追焦开关和缩放设置。

[replay-vision.js](../replay-vision.js) 在 96 × 54 的预览上跟踪连续运动，忽略整体曝光变化和边缘噪点。小窗在缺少稳定目标时默认以 1.55 倍取景前方讲台，运动跟随可达 2.4 倍。多人移动时可点按目标锁定并调至 3 倍。WebGL 使用 12 点边缘自适应空间重建，720p 输入通常以 1080p 画布渲染。缺少 WebGL 时仍可用 Canvas 2D 放大。媒体无法读取像素时显示原视频。

[speech-captions.js](../speech-captions.js) 在全局字幕开启时优先加载平台字幕。缺失或加载失败时，向本机请求当前 12 秒片段及下一段。跳转、切换字幕来源或退出回放会取消过时请求。导入 SRT/VTT 后也可切回自动转写。

[speech.mjs](../speech.mjs) 使用平台详情中的 MP4 地址，由 FFmpeg 解出 16 kHz 单声道音频。直播桥接模式会在平台字幕空缺时读取本地教室分片。语音处理进程运行 SenseVoice INT8，按时间戳、标点、停顿拆分短句，空闲三分钟后退出。

学科词库由 [course-terms.js](../course-terms.js) 维护。课程名按最长别名匹配。组内每命中一个不同术语加 0.12，最多加 0.24，原词另加 0.12。得分用于排序，可能超过 1。选取排名前 12 的候选词，中文只校正至少三字、拼音一致且最多差一个字的术语。英文词组可修复遗漏的空格。用户导入的字幕和平台原文直接显示。

## 引入方式

主页面在 `replay.js` 之后、应用集成代码之前引入：

```html
<script src="./replay.js"></script>
<script src="./replay-audio.js"></script>
<script src="./replay-subtitles.js"></script>
<script src="./replay-vision.js"></script>
<script src="./replay-view.js"></script>
<script src="./course-terms.js"></script>
<script src="./speech-captions.js"></script>
```

这些模块都以普通脚本运行。浏览器端无需打包，本地语音识别环境可通过启动脚本准备。

## ReplayAudioMixer

浏览器全局：

```js
window.ReplayAudioMixer
```

构造：

```js
const mixer = new window.ReplayAudioMixer({
  visibleVideo: pptVideo,
  audioVideo: teacherAudioVideo,
  mode: "standard",
});
```

公共方法：

| 方法 | 作用 |
| --- | --- |
| `play()` | 同步后同时播放可见视频和教师音轨 |
| `pause()` | 同时暂停 |
| `seek(seconds)` | 同时 seek，并限制在可见视频时长内 |
| `setPlaybackRate(rate)` | 设置双视频基础播放速率 |
| `syncNow()` | 立即执行漂移检测和纠正 |
| `setMode(mode)` | 切换原声、标准增强或强增强，返回 Promise |
| `getStats()` | 读取模式、DSP、漂移和纠错统计 |
| `destroy()` | 移除监听、音频图和同步定时器 |

模式值：

| 模式 | 实际处理 |
| --- | --- |
| `original` | Web Audio 原声旁路，不做 EQ、压缩或噪声门 |
| `standard` | 高通、低通、低中频和 2.6 kHz 附近人声 EQ、分频降噪、压缩、限幅 |
| `strong` | 更窄频带、更明显的人声 EQ、更强压缩和更高的分频降噪强度 |

也可使用中文别名 `原声`、`标准增强`、`强增强`。

标准和强模式使用 AudioWorklet 对重叠窗进行频域分析，分频段更新背景噪声估计，并平滑调整衰减幅度。随后经过压缩、限幅和峰值保护。原声旁路与处理链切换时渐变音量。工作线程不可用时保留教师原声并标明降级状态。

## ReplaySubtitleController

浏览器全局：

```js
window.ReplaySubtitleController
window.ReplaySubtitleError
window.parseReplaySubtitleText
```

构造：

```js
const subtitles = new window.ReplaySubtitleController({
  video: visibleVideo,
  onCue(cue) {
    // cue 为 null 或 { id, start, end, text, settings }
    subtitleElement.textContent = cue?.text || "";
  },
});
```

公共方法：

| 方法 | 作用 |
| --- | --- |
| `loadFromText(text, options)` | 解析 SRT/VTT 文本并添加轨道 |
| `loadFromFile(file, options)` | 调用 `File.text()` 后走本地文本导入 |
| `loadFromUrl(url, options)` | 下载并解析远程 SRT/VTT |
| `addTrack(track, options)` | 添加已解析轨道 |
| `setTrack(idOrIndex)` | 切换轨道 |
| `setOffset(seconds)` | 设置字幕时间偏移 |
| `start()` | 监听原生视频时间并触发 `onCue` |
| `stop()` | 停止时间监听 |
| `destroy()` | 清理轨道、监听和定时器 |
| `findCueAt(time)` | 查找指定视频时间的 cue |

本地文件导入：

```html
<input id="subtitle-file" type="file" accept=".srt,.vtt,text/vtt,application/x-subrip">
```

```js
document.querySelector("#subtitle-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;

  subtitles.loadFromFile(file, {
    label: file.name,
    activate: true,
  });
  subtitles.start();
});
```

本地文本导入：

```js
subtitles.loadFromText(srtOrVttText, {
  label: "用户导入字幕",
  activate: true,
});
subtitles.start();
```

远程字幕：

```js
try {
  await subtitles.loadFromUrl(remoteSrtOrVttUrl, {
    label: "平台字幕",
    activate: true,
  });
  subtitles.start();
} catch (error) {
  if (error.code === "NO_REMOTE_SUBTITLES") {
    // 显示“导入本地字幕”，不要生成伪造字幕。
  }
}
```

平台详情自动发现：

```js
try {
  await subtitles.loadFromPlatform(replayDetail);
} catch (error) {
  if (error.code === "NO_REMOTE_SUBTITLES") {
    // 当前实测回放会进入这里。
  }
}
```

也可以只查询而不加载：

```js
const tracks = window.ReplaySubtitleController.discoverRemoteTracks(detail, {
  throwOnMissing: false,
});
// 当前回放返回 []。
```

SRT 和 VTT 支持：

- SRT 的 `HH:MM:SS,mmm --> HH:MM:SS,mmm`
- VTT 的 `WEBVTT` 头
- VTT 的 `MM:SS.mmm` 和 `HH:MM:SS.mmm`
- cue identifier、`NOTE`、`STYLE`、`REGION`
- VTT timing 行末尾的位置设置
- 多行 cue 文本

控制器不会注入 HTML。消费方应将 `cue.text` 作为文本显示，例如使用 `textContent`。

## 测试

专项测试：

```powershell
node --test tests/replay-av.test.mjs
```

覆盖：

- 双视频 play/pause/seek/rate
- 硬漂移 seek 纠错
- 切换可见源时隐藏教师音轨保持
- Web Audio 和 AudioWorklet 节点创建
- SRT/VTT 解析
- 轨道切换与时间偏移
- `NO_REMOTE_SUBTITLES`

现有回放探测测试：

```powershell
node --test tests/replay-probe.mjs
```

真实回放探测：

```powershell
$env:REPLAY_PROBE_LIVE = "1"
node --test tests/replay-probe.mjs
```

Token 只从当前进程环境读取，不写入仓库文件。
