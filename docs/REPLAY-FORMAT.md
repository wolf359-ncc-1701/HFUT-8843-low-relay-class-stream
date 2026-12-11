# 回放接口与播放格式

实测日期：2026-12-11  
实测对象：`理论力学B-柏晓东-翠一教202-第14周星期五第3,4节`  
实测 `liveId`：`af123ab4c2b8438286a71973099a848d`

本文不记录任何认证凭据、会话值或 Cookie 值。认证仅由本地服务的内存状态或当前测试进程环境提供。

## 结论

- 该回放的真实媒体资源是 **MP4**，不是 HLS。
- 详情顶层的 `itemList[*].playUrl` 虽然是 `_end.m3u8`，但实测返回 `404`，不能作为当前回放的播放源。
- `status=3` 时应读取 `detail.resource`，优先使用 `resource.liveStreams[*].source`。
- 当前回放包含两个通道：`PPT` 和 `教师`，清晰度只有 `高清`。
- 媒体文件无需平台认证，支持 CORS 和 HTTP Range；浏览器可直接通过单个 `<video>` 播放。
- 当前本地页面“点了没反应”的直接原因是 `app.js` 在 `detail.status !== 2` 时提前返回，没有进入任何回放播放器实现。

## 平台接口

### 回放列表

```http
POST /api/c/live/list
Content-Type: application/json
```

```json
{
  "pageNo": 1,
  "pageSize": 30,
  "name": "",
  "status": 3,
  "error": false
}
```

详情页现有本地代理：

```http
POST /api/platform/live-list
Content-Type: application/json
```

### 回放详情

平台原始接口：

```http
POST /api/c/live/detail
Content-Type: application/json
```

```json
{
  "id": "<liveId>"
}
```

页面推荐继续使用本地代理，由本地服务从 `authState` 注入认证信息：

```http
POST /api/platform/live-detail
Content-Type: application/json
```

```json
{
  "id": "<liveId>"
}
```

实测本地代理返回 `HTTP 200`、`success: true`，`data.status=3`，并包含完整的 `data.resource`。

平台详情接口需要有效认证。不带有效认证时返回：

```json
{
  "success": false,
  "msg": "权限不足，访问请求被拒绝",
  "code": 1001,
  "data": 1001
}
```

因此页面和回放模块不应自行保存或拼接认证信息，详情请求统一走本地代理。

## 脱敏响应样例

以下结构来自真实第一门回放，仅替换 ID、主机名和存储路径。

```json
{
  "success": true,
  "data": {
    "id": "<liveId>",
    "name": "理论力学B-柏晓东-翠一教202-第14周星期五第3,4节",
    "status": 3,
    "statusName": "已结束",
    "resourceId": "<resourceId>",
    "itemList": [
      {
        "id": "<channelId>",
        "name": "PPT",
        "stream": "HD",
        "url": "rtmp://<media-host>/live/<streamCode>_4_1_end",
        "playUrl": "http://<media-host>:81/live/<streamCode>_4_1_end.m3u8"
      }
    ],
    "resource": {
      "duration": 6240,
      "type": "MULTISCREEN",
      "typeName": "多分屏",
      "curMode": "高清",
      "liveStreams": {
        "高清": {
          "duration": 6240,
          "source": [
            {
              "id": "<channelId>",
              "scene": "PPT",
              "name": "PPT",
              "url": "http://<media-host>:81/vod/<path>/PPT_HD.mp4",
              "webUrl": "http://<media-host>:81/vod/<path>/PPT_HD.mp4"
            },
            {
              "id": "<channelId>",
              "scene": "TEACHER",
              "name": "教师",
              "url": "http://<media-host>:81/vod/<path>/teacher_HD.mp4",
              "webUrl": "http://<media-host>:81/vod/<path>/teacher_HD.mp4"
            }
          ]
        }
      },
      "fileList": [
        {
          "fileName": "<channel>_HD.mp4",
          "scene": "PPT",
          "stream": "HD",
          "httpPath": "http://<media-host>:81/vod/<path>/PPT_HD.mp4"
        }
      ]
    }
  }
}
```

关键字段：

| 字段 | 含义 |
| --- | --- |
| `status` | `3` 表示回放 |
| `resource` | 回放的真实资源容器 |
| `resource.duration` | 课程时长，单位秒 |
| `resource.type` | 当前为 `MULTISCREEN` |
| `resource.liveStreams` | 按清晰度分组的可播放通道 |
| `liveStreams.<quality>.source` | 该清晰度下的通道列表 |
| `source.scene` | `PPT`、`TEACHER` 等通道类型 |
| `source.url` / `source.webUrl` | 直接媒体地址 |
| `resource.fileList` | 原始文件元数据，可作为 `liveStreams` 缺失时的后备 |

## 媒体实测

### 顶层 HLS 地址

实测地址：

```text
http://<media-host>:81/live/<streamCode>_4_1_end.m3u8
```

结果为：

```text
HEAD 404
GET  404
ffprobe: Server returned 404 Not Found
```

因此没有可用的 master playlist 或 media playlist，不能靠把 `itemList` 映射给 hls.js 修复当前回放。

### 真实 MP4

`PPT` 通道：

| 项目 | 实测值 |
| --- | --- |
| Content-Type | `video/mp4` |
| 文件大小 | `1272476289` bytes |
| Range | 支持；`bytes=0-1023` 返回 `206` |
| CORS | `access-control-allow-origin: *` |
| 视频 | H.264，1920x1080，`yuv420p`，平均约 25 fps |
| 音频 | AAC，48000 Hz，2 声道 |
| ffprobe 时长 | `6238.707333` 秒 |
| ffprobe 容器 | `mov,mp4,m4a,3gp,3g2,mj2` |

`教师` 通道：

| 项目 | 实测值 |
| --- | --- |
| 文件大小 | `592925935` bytes |
| 视频 | H.264，1280x720，`yuvj420p`，平均约 25 fps |
| 音频 | AAC，48000 Hz，1 声道 |
| ffprobe 时长 | `6239.176953` 秒 |

MP4 请求在未带平台认证的情况下返回 `200`/`206`，媒体服务器允许跨域。响应带 `Content-Disposition: attachment;`，但浏览器媒体元素仍可正常按 `video/mp4` 播放。

## 当前播放器根因

`app.js` 的详情选择流程已经成功拿到回放详情，但随后执行了：

```js
if (Number(detail.status) !== 2) {
  ui.listMessage.textContent = Number(detail.status) === 3
    ? "回放课程已选中，当前本地追帧模式只播放直播"
    : "课程尚未开始";
  return;
}
```

主线程复现结果与该分支完全一致：

- `listMessage` 显示“回放课程已选中，当前本地追帧模式只播放直播”。
- 两个 `<video>` 仍保留直播 hls.js 的 blob `src`。
- `readyState=0`。

根因不是详情请求、认证或路由状态：

- 本地 `/api/platform/live-detail` 实测成功。
- `detail.resource` 实测包含两个 MP4 通道。
- 没有回放分支、没有资源归一化，也没有把视频元素从直播 hls.js 资源切换为回放资源。
- 当前回放也不适合继续走直播 HLS 模式，因为详情顶层 HLS 地址已经 `404`。

## 独立模块

新模块：`replay.js`

页面以普通脚本引入后暴露：

```js
window.ReplayController
window.ReplayError
window.normalizeReplayDetail
```

模块不引入第三方依赖。HLS 源复用页面已有的 `window.Hls`。

### 主要 API

```js
ReplayController.normalize(detail)
```

把详情或本地代理响应规范化为清晰度和通道列表。

```js
ReplayController.fetchDetail(liveId, {
  endpoint: "/api/platform/live-detail"
})
```

默认请求本地详情代理，不向请求体写认证信息。

```js
const replay = await ReplayController.start({
  detail,
  video: document.querySelector("#screenVideo"),
  autoPlay: true,
  onReady({ source, duration }) {},
  onSourceChange({ source }) {},
  onError(error) {}
});
```

也可以不传 `detail`，直接传 `liveId`：

```js
const replay = await ReplayController.start({
  liveId: "<liveId>",
  video: document.querySelector("#screenVideo")
});
```

控制器方法：

| 方法 | 作用 |
| --- | --- |
| `playFirst()` | 播放归一化后的第一个通道 |
| `play()` / `pause()` | 控制当前 `<video>` |
| `setChannel(nameOrKey)` | 切换 `PPT`、`教师` 等通道 |
| `playChannel(nameOrKey)` | 切换通道并请求播放 |
| `setQuality(name)` | 切换清晰度，尽量保留同类型通道 |
| `seek(seconds)` | 按秒 seek，并限制在有效时长内 |
| `getCurrentTime()` | 当前播放时间 |
| `getDuration()` | 优先返回媒体时长，否则回退 `resource.duration` |
| `getAvailableQualities()` | 可用清晰度列表 |
| `getAvailableChannels(quality)` | 指定清晰度下的通道列表 |
| `destroy()` | 销毁 HLS 实例、媒体源和事件监听 |

切换通道时默认保留当前播放位置和播放/暂停状态。错误通过 `onError` 返回 `ReplayError`，主要错误码包括：

- `DETAIL_FAILED`
- `NO_REPLAY_SOURCE`
- `CHANNEL_NOT_FOUND`
- `QUALITY_NOT_FOUND`
- `UNSUPPORTED_MEDIA`
- `HLS_UNSUPPORTED`
- `HLS_ERROR`
- `MEDIA_ERROR`
- `PLAYBACK_BLOCKED`

## 集成方式

在主页面中，于 `app.js` 之前引入：

```html
<script src="./vendor/hls.min.js"></script>
<script src="./replay.js"></script>
<script src="./app.js"></script>
```

当前复现实例的 `4174` 进程由父目录 `E:\GPT\LCARS\server.mjs` 启动，静态根目录是 `E:\GPT\LCARS`；本次模块位于 `E:\GPT\LCARS\repo`。集成时应从 `repo` 目录启动服务，或由主线程把同一模块纳入其实际静态根目录。否则现有 `4174` 页面不会自动出现 `/replay.js`。

用以下逻辑替换 `selectLiveItem()` 中对 `status !== 2` 的提前返回分支。若页面此前已经把直播 hls.js 挂到了同一 `<video>`，切换回放前必须显式销毁旧直播实例，避免两个播放器争用媒体元素：

```js
if (Number(detail.status) === 3) {
  Object.values(state.players).forEach((entry) => entry.hls?.destroy());
  state.players = {};
  state.replay?.destroy();

  state.replay = await window.ReplayController.start({
    detail,
    video: channels.screen.video,
    autoPlay: true,
    onReady: ({ source, duration }) => {
      ui.listMessage.textContent = `${source.name} · ${Math.round(duration)} 秒`;
    },
    onError: (error) => {
      ui.listMessage.textContent = error.message;
      showToast(error.message);
    }
  });

  setDrawer(false);
  return;
}
```

只用一个 `<video>` 时，可通过 `setChannel("教师")` 在两个回放通道间切换，不需要直播模式的双 HLS 播放器。

## 验证

纯模块测试：

```powershell
node --test tests/replay-probe.mjs
```

真实回放测试。若本地 `4174` 服务已完成认证，脚本会走本地详情代理；也可在进程环境中提供平台 Token，让脚本直接请求平台详情。Token 不写入文件：

```powershell
$env:REPLAY_PROBE_LIVE = "1"
node --test tests/replay-probe.mjs
```

该在线测试会验证：

```text
详情 status=3
resource.liveStreams 可归一化
MP4 Range 请求成功
Content-Type 为 video/mp4
ffprobe 可识别 H.264 视频和 AAC 音频
```

实测结果：全部通过。
