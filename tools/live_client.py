import sys
import os
import re
import json
import time
import threading
import urllib.request
import urllib.parse
from datetime import datetime

import av
from PySide6.QtCore import (
    Qt, QThread, Signal, QTimer, QPointF, QRectF, QByteArray, QIODevice
)
from PySide6.QtGui import (
    QImage, QPixmap, QPainter, QColor, QFont, QPen, QGuiApplication
)
from PySide6.QtWidgets import (
    QApplication, QMainWindow, QWidget, QVBoxLayout, QHBoxLayout,
    QLabel, QLineEdit, QPushButton, QComboBox, QCheckBox, QSlider,
    QTabWidget, QTextEdit, QListWidget, QListWidgetItem, QSplitter,
    QFrame, QMessageBox, QFileDialog, QGroupBox, QButtonGroup, QRadioButton,
    QScrollArea, QSizePolicy
)
from PySide6.QtMultimedia import QAudio, QAudioSink, QAudioFormat, QMediaDevices

try:
    import websockets.sync.client as ws_client
    HAS_WEBSOCKETS = True
except ImportError:
    HAS_WEBSOCKETS = False


DEFAULT_BASE_URL = os.getenv("HFUT_PLATFORM_BASE", "http://172.31.241.28:8443")
DEFAULT_TOKEN = os.getenv("HFUT_PLATFORM_TOKEN", "")
DEFAULT_LIVE_URL = os.getenv("HFUT_LIVE_URL", f"{DEFAULT_BASE_URL}/live/")


def extract_clean_token(raw_token: str) -> str:
    raw = raw_token.strip()
    m = re.search(r"Token=([A-Za-z0-9]+)", raw, re.IGNORECASE)
    if m:
        return m.group(1)
    m2 = re.search(r"JSESSIONID=([A-Za-z0-9]+)", raw, re.IGNORECASE)
    if m2:
        return m2.group(1)
    return raw.split(";")[0].strip()


def parse_live_target(raw_input: str):
    raw = raw_input.strip()
    m = re.match(r"^(https?://[^/]+)/live/([a-fA-F0-9]+)", raw)
    if m:
        return m.group(1), m.group(2)
    m2 = re.search(r"([a-fA-F0-9]{24,36})", raw)
    if m2:
        return DEFAULT_BASE_URL, m2.group(1)
    return DEFAULT_BASE_URL, raw


class ApiClient:
    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self.set_token(token)

    def set_token(self, raw_token: str):
        self.token = extract_clean_token(raw_token)

    def _headers(self):
        return {
            "Content-Type": "application/json",
            "Token": self.token,
            "Cookie": f"Token={self.token}; JSESSIONID={self.token}",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) CampusLiveClient/1.0",
        }

    def post(self, path: str, payload: dict, timeout: float = 6.0) -> dict:
        url = f"{self.base_url}{path}"
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=self._headers(), method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", errors="ignore"))

    def get_user_info(self) -> dict:
        return self.post("/api/login/info", {})

    def get_live_list(self, status: int = 2) -> dict:
        return self.post("/api/c/live/list", {
            "pageNo": 1,
            "pageSize": 30,
            "name": "",
            "status": status,
            "error": False
        })

    def get_live_detail(self, live_id: str, code: str = "") -> dict:
        payload = {"id": live_id}
        if code:
            payload["code"] = code
        return self.post("/api/c/live/detail", payload)

    def sign_in(self, live_id: str) -> dict:
        return self.post("/api/l/live/sign/user/add", {"liveId": live_id})


class VideoCanvas(QWidget):
    """支持滚轮缩放、鼠标拖拽平移、双击复位、保持宽高比的超清视频画布"""
    def __init__(self, title_label: str = "主画面", parent=None):
        super().__init__(parent)
        self.title_label = title_label
        self.current_image: QImage | None = None
        self.zoom = 1.0
        self.pan = QPointF(0.0, 0.0)
        self._dragging = False
        self._drag_start = QPointF(0.0, 0.0)
        self.overlay_text = "等待连接视频流..."
        self.stats_text = ""
        self.setMinimumSize(320, 200)
        self.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Expanding)
        self.setStyleSheet("background-color: #0f172a; border-radius: 6px;")

    def update_frame(self, img: QImage, stats: str = ""):
        self.current_image = img
        self.stats_text = stats
        self.update()

    def set_status(self, text: str):
        self.overlay_text = text
        self.update()

    def reset_view(self):
        self.zoom = 1.0
        self.pan = QPointF(0.0, 0.0)
        self.update()

    def wheelEvent(self, event):
        delta = event.angleDelta().y()
        factor = 1.15 if delta > 0 else (1.0 / 1.15)
        new_zoom = max(1.0, min(6.0, self.zoom * factor))
        if new_zoom == 1.0:
            self.pan = QPointF(0.0, 0.0)
        self.zoom = new_zoom
        self.update()

    def mousePressEvent(self, event):
        if event.button() == Qt.LeftButton and self.zoom > 1.0:
            self._dragging = True
            self._drag_start = event.position() - self.pan
            self.setCursor(Qt.ClosedHandCursor)

    def mouseMoveEvent(self, event):
        if self._dragging:
            self.pan = event.position() - self._drag_start
            self.update()

    def mouseReleaseEvent(self, event):
        if event.button() == Qt.LeftButton:
            self._dragging = False
            self.setCursor(Qt.ArrowCursor)

    def mouseDoubleClickEvent(self, event):
        self.reset_view()

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.SmoothPixmapTransform, True)
        rect = self.rect()
        painter.fillRect(rect, QColor("#0b0f19"))

        if self.current_image and not self.current_image.isNull():
            img_w = self.current_image.width()
            img_h = self.current_image.height()
            if img_w > 0 and img_h > 0:
                scale = min(rect.width() / img_w, rect.height() / img_h) * self.zoom
                draw_w = img_w * scale
                draw_h = img_h * scale
                cx = rect.width() / 2.0 + self.pan.x()
                cy = rect.height() / 2.0 + self.pan.y()
                target_rect = QRectF(cx - draw_w / 2.0, cy - draw_h / 2.0, draw_w, draw_h)
                painter.drawImage(target_rect, self.current_image)
        else:
            painter.setPen(QColor("#94a3b8"))
            font = QFont("Microsoft YaHei", 11)
            painter.setFont(font)
            painter.drawText(rect, Qt.AlignCenter, self.overlay_text)

        # 绘制左上角通道与延迟状态标签
        badge_text = f" {self.title_label} "
        if self.stats_text:
            badge_text += f"| {self.stats_text} "
        if self.zoom > 1.01:
            badge_text += f"| 缩放 {self.zoom:.1f}x (双击复位) "

        font = QFont("Microsoft YaHei", 9)
        painter.setFont(font)
        fm = painter.fontMetrics()
        tw = fm.horizontalAdvance(badge_text) + 12
        th = fm.height() + 8
        bg_rect = QRectF(8, 8, tw, th)
        painter.setPen(Qt.NoPen)
        painter.setBrush(QColor(15, 23, 42, 190))
        painter.drawRoundedRect(bg_rect, 4, 4)
        painter.setPen(QColor("#e2e8f0"))
        painter.drawText(bg_rect, Qt.AlignCenter, badge_text)
        painter.end()


class LowLatencyStreamWorker(QThread):
    """基于 PyAV (FFmpeg) 的零缓冲 RTMP/HLS 解码线程"""
    frame_ready = Signal(QImage, str)
    audio_ready = Signal(bytes)
    status_changed = Signal(str)

    def __init__(self, name: str, rtmp_url: str, hls_url: str = "", enable_video: bool = True, enable_audio: bool = True):
        super().__init__()
        self.stream_name = name
        self.rtmp_url = rtmp_url
        self.hls_url = hls_url
        self.enable_video = enable_video
        self.enable_audio = enable_audio
        self._running = True
        self._flush_requested = False
        self._prefer_hls = False

    def stop(self):
        self._running = False

    def request_flush(self):
        self._flush_requested = True

    def set_prefer_hls(self, prefer_hls: bool):
        if self._prefer_hls != prefer_hls:
            self._prefer_hls = prefer_hls
            self._flush_requested = True

    def run(self):
        while self._running:
            url = self.hls_url if (self._prefer_hls and self.hls_url) else (self.rtmp_url or self.hls_url)
            if not url:
                self.status_changed.emit("无可用流地址")
                return

            proto = "HLS" if ".m3u8" in url else "RTMP直连"
            self.status_changed.emit(f"正在连接 {self.stream_name} ({proto})...")
            try:
                container = av.open(url, timeout=8.0)

                v_stream = container.streams.video[0] if (container.streams.video and self.enable_video) else None
                a_stream = container.streams.audio[0] if (container.streams.audio and self.enable_audio) else None

                if v_stream:
                    v_stream.thread_type = "AUTO"
                    try:
                        v_stream.codec_context.flags |= av.codec.context.Flags.LOW_DELAY
                    except Exception:
                        pass

                resampler = None
                if a_stream:
                    resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)

                self._flush_requested = False
                frame_count = 0
                fps_t0 = time.time()
                fps_val = 0.0
                t_decode_start = time.time()
                last_v_emit = 0.0

                demux_streams = [s for s in (v_stream, a_stream) if s is not None]
                if not demux_streams:
                    return

                for packet in container.demux(demux_streams):
                    if not self._running or self._flush_requested:
                        break
                    if packet.dts is None:
                        continue

                    for frame in packet.decode():
                        if not self._running or self._flush_requested:
                            break
                        now = time.time()
                        # 排空 av.open 探测阶段积压的旧包（约前 180ms 内高速涌出的包直接丢弃），瞬间锁定实时边缘
                        in_probe_burst = (now - t_decode_start) < 0.18

                        if isinstance(frame, av.VideoFrame) and self.enable_video:
                            dt = now - last_v_emit
                            last_v_emit = now
                            if in_probe_burst and dt < 0.012 and frame_count > 0:
                                continue

                            frame_count += 1
                            if now - fps_t0 >= 1.0:
                                fps_val = frame_count / (now - fps_t0)
                                frame_count = 0
                                fps_t0 = now

                            rgb = frame.to_ndarray(format="rgb24")
                            h, w, ch = rgb.shape
                            qimg = QImage(rgb.data, w, h, ch * w, QImage.Format_RGB888).copy()
                            audio_tag = "🔊有声" if self.enable_audio else "静音"
                            stats = f"{proto} | {w}x{h} | {fps_val:.0f}fps | {audio_tag} | <0.2s延迟"
                            self.frame_ready.emit(qimg, stats)

                        elif isinstance(frame, av.AudioFrame) and resampler and self.enable_audio and not in_probe_burst:
                            out_frames = resampler.resample(frame)
                            for of in out_frames:
                                # 去除 FFmpeg plane 尾部 SIMD 对齐填充字节，并自动将单边麦克风声道复制到双声道
                                arr = of.to_ndarray()  # shape: (1, N*2) for packed s16 stereo
                                raw_s16 = arr.reshape(-1, 2)
                                if raw_s16.shape[0] > 0:
                                    # 教室老师流实测仅左声道(ch0)有麦、右声道(ch1)全0，自动镜像到右声道实现双耳立体声
                                    if not raw_s16[:, 1].any() and raw_s16[:, 0].any():
                                        raw_s16[:, 1] = raw_s16[:, 0]
                                    elif not raw_s16[:, 0].any() and raw_s16[:, 1].any():
                                        raw_s16[:, 0] = raw_s16[:, 1]
                                pcm = raw_s16.tobytes()
                                self.audio_ready.emit(pcm)

            except Exception as e:
                if not self._running:
                    break
                err_msg = str(e)
                self.status_changed.emit(f"{self.stream_name} 信号等待/重连中 ({err_msg[:36]})...")
                time.sleep(1.0)


class WebSocketWorker(QThread):
    """课堂互动 WebSocket 线程：监听随堂答题 (/websocket/qs) 与聊天/在线人数 (/websocket/chat) 及字幕 (/websocket/ln)"""
    question_received = Signal(dict)
    chat_received = Signal(dict)
    subtitle_received = Signal(str)
    ws_status = Signal(str)

    def __init__(self, host: str, user_id: str, live_id: str, source_ip: str = ""):
        super().__init__()
        self.host = host.replace("http://", "").replace("https://", "").rstrip("/")
        self.user_id = user_id or str(int(time.time() * 1000) % 1000000)
        self.live_id = live_id
        self.source_ip = source_ip
        self._running = True
        self.qs_ws = None
        self.chat_ws = None

    def stop(self):
        self._running = False
        for w in (self.qs_ws, self.chat_ws):
            if w:
                try:
                    w.close()
                except Exception:
                    pass

    def send_answer(self, question_id: str, answer: str) -> bool:
        if self.qs_ws:
            try:
                payload = json.dumps({"reply": True, "id": question_id, "answer": answer})
                self.qs_ws.send(payload)
                return True
            except Exception:
                return False
        return False

    def send_chat(self, text: str, start_time_ms: int = 0) -> bool:
        if self.chat_ws and text.strip():
            try:
                delta = max(0, int(time.time() * 1000) - start_time_ms) if start_time_ms else 1000
                msg = f"#ffffff|||24|||100|||{text.strip()}|||{delta}"
                self.chat_ws.send(msg)
                return True
            except Exception:
                return False
        return False

    def _loop_qs(self):
        url = f"ws://{self.host}/websocket/qs/{self.user_id}/LIVE/{self.live_id}"
        while self._running:
            try:
                with ws_client.connect(url, open_timeout=5) as ws:
                    self.qs_ws = ws
                    self.ws_status.emit("随堂答题WS已连接")
                    while self._running:
                        msg = ws.recv(timeout=2.0)
                        if msg:
                            data = json.loads(msg)
                            self.question_received.emit(data)
            except TimeoutError:
                continue
            except Exception:
                if not self._running:
                    break
                time.sleep(2.0)

    def _loop_chat(self):
        url = f"ws://{self.host}/websocket/chat/{self.user_id}/LIVE/{self.live_id}"
        while self._running:
            try:
                with ws_client.connect(url, open_timeout=5) as ws:
                    self.chat_ws = ws
                    while self._running:
                        msg = ws.recv(timeout=2.0)
                        if msg:
                            data = json.loads(msg)
                            self.chat_received.emit(data)
            except TimeoutError:
                continue
            except Exception:
                if not self._running:
                    break
                time.sleep(3.0)

    def _loop_subtitle(self):
        if not self.source_ip:
            return
        url = f"ws://{self.host}/websocket/ln/{self.source_ip}/conn"
        while self._running:
            try:
                with ws_client.connect(url, open_timeout=5) as ws:
                    while self._running:
                        msg = ws.recv(timeout=2.0)
                        if msg:
                            self.subtitle_received.emit(str(msg))
            except TimeoutError:
                continue
            except Exception:
                if not self._running:
                    break
                time.sleep(3.0)

    def run(self):
        if not HAS_WEBSOCKETS:
            self.ws_status.emit("未安装 websockets 库")
            return
        threads = [
            threading.Thread(target=self._loop_qs, daemon=True),
            threading.Thread(target=self._loop_chat, daemon=True),
        ]
        if self.source_ip:
            threads.append(threading.Thread(target=self._loop_subtitle, daemon=True))
        for t in threads:
            t.start()
        while self._running:
            time.sleep(0.3)


class CampusLiveClientWindow(QMainWindow):
    quiz_image_ready = Signal(QImage)

    def __init__(self):
        super().__init__()
        self.setWindowTitle("合工大智慧课堂超低延迟直播客户端 (RTMP直连 <0.5s 延迟)")
        self.resize(1360, 820)
        self.quiz_image_ready.connect(self._on_quiz_image_ready)

        self.api = ApiClient(DEFAULT_BASE_URL, DEFAULT_TOKEN)
        self.user_info = {}
        self.live_detail = {}
        self.channels = []  # [{"name": "PPT", "rtmp": ..., "hls": ...}, ...]
        self.questions = []

        self.main_worker: LowLatencyStreamWorker | None = None
        self.sub_worker: LowLatencyStreamWorker | None = None
        self.audio_only_worker: LowLatencyStreamWorker | None = None
        self.ws_worker: WebSocketWorker | None = None

        self._init_audio()
        self._build_ui()
        self._apply_dark_theme()

        # 定时巡检签到状态（每 10 秒）
        self.sign_timer = QTimer(self)
        self.sign_timer.timeout.connect(self._poll_live_status)
        self.sign_timer.start(10000)

        # 启动后自动加载当前课程
        QTimer.singleShot(200, self.connect_live)

    def _init_audio(self):
        self.audio_sink: QAudioSink | None = None
        self.audio_io: QIODevice | None = None
        self.muted = False
        try:
            fmt = QAudioFormat()
            fmt.setSampleRate(48000)
            fmt.setChannelCount(2)
            fmt.setSampleFormat(QAudioFormat.Int16)
            device = QMediaDevices.defaultAudioOutput()
            if not device.isNull():
                self.audio_sink = QAudioSink(device, fmt, self)
                # 1秒容量环形缓冲，兼容RTMP关键帧突发音频包，杜绝丢帧断音
                self.audio_sink.setBufferSize(48000 * 2 * 2)
                self.audio_sink.setVolume(0.95)
                self.audio_io = self.audio_sink.start()
        except Exception as e:
            print("Audio init warning:", e)

    def _on_audio_pcm(self, pcm: bytes):
        if self.muted or not self.audio_sink:
            return
        try:
            if self.audio_sink.state() == QAudio.State.StoppedState or self.audio_io is None:
                self.audio_io = self.audio_sink.start()
            # 若缓冲区积压超过 0.65 秒则丢弃一帧自动追帧，否则正常写入
            used = self.audio_sink.bufferSize() - self.audio_sink.bytesFree()
            if used < int(48000 * 2 * 2 * 0.65) and self.audio_sink.bytesFree() >= len(pcm):
                self.audio_io.write(pcm)
        except Exception as e:
            print("Audio write error:", e, flush=True)

    def _build_ui(self):
        central = QWidget()
        self.setCentralWidget(central)
        root_layout = QVBoxLayout(central)
        root_layout.setContentsMargins(10, 10, 10, 10)
        root_layout.setSpacing(8)

        # 1. 顶部连接与状态栏
        top_bar = QFrame()
        top_bar.setObjectName("CardFrame")
        top_layout = QHBoxLayout(top_bar)
        top_layout.setContentsMargins(10, 8, 10, 8)
        top_layout.setSpacing(8)

        top_layout.addWidget(QLabel("直播链接/ID:"))
        self.url_input = QLineEdit(DEFAULT_LIVE_URL)
        self.url_input.setMinimumWidth(340)
        top_layout.addWidget(self.url_input, 2)

        top_layout.addWidget(QLabel("Token:"))
        self.token_input = QLineEdit(DEFAULT_TOKEN)
        self.token_input.setMinimumWidth(220)
        top_layout.addWidget(self.token_input, 1)

        self.connect_btn = QPushButton("连接直播")
        self.connect_btn.setObjectName("PrimaryBtn")
        self.connect_btn.clicked.connect(self.connect_live)
        top_layout.addWidget(self.connect_btn)

        self.live_list_combo = QComboBox()
        self.live_list_combo.setMinimumWidth(200)
        self.live_list_combo.addItem("点击刷新正在直播的课程...", "")
        self.live_list_combo.activated.connect(self._on_select_live_from_list)
        top_layout.addWidget(self.live_list_combo)

        self.refresh_list_btn = QPushButton("刷新课表")
        self.refresh_list_btn.clicked.connect(self.refresh_live_list)
        top_layout.addWidget(self.refresh_list_btn)

        root_layout.addWidget(top_bar)

        # 2. 第二行：课程信息、机位切换、追帧、截图、签到控制栏
        ctrl_bar = QFrame()
        ctrl_bar.setObjectName("CardFrame")
        ctrl_layout = QHBoxLayout(ctrl_bar)
        ctrl_layout.setContentsMargins(10, 6, 10, 6)
        ctrl_layout.setSpacing(10)

        self.course_label = QLabel("当前课程：未连接")
        self.course_label.setStyleSheet("font-weight: bold; color: #38bdf8; font-size: 13px;")
        ctrl_layout.addWidget(self.course_label)

        ctrl_layout.addStretch(1)

        ctrl_layout.addWidget(QLabel("主画面:"))
        self.main_cam_combo = QComboBox()
        self.main_cam_combo.currentIndexChanged.connect(self._on_channel_changed)
        ctrl_layout.addWidget(self.main_cam_combo)

        self.dual_view_chk = QCheckBox("双画面同屏 (副画面):")
        self.dual_view_chk.setChecked(True)
        self.dual_view_chk.toggled.connect(self._on_dual_view_toggled)
        ctrl_layout.addWidget(self.dual_view_chk)

        self.sub_cam_combo = QComboBox()
        self.sub_cam_combo.currentIndexChanged.connect(self._on_sub_channel_changed)
        ctrl_layout.addWidget(self.sub_cam_combo)

        ctrl_layout.addWidget(QLabel("🔊声音源:"))
        self.audio_cam_combo = QComboBox()
        self.audio_cam_combo.setToolTip("实测教室PPT通道音轨为静音，默认自动从【老师】机位提取教室麦克风声音")
        self.audio_cam_combo.currentIndexChanged.connect(self._on_audio_channel_changed)
        ctrl_layout.addWidget(self.audio_cam_combo)

        self.proto_combo = QComboBox()
        self.proto_combo.addItems(["RTMP 超低延迟 (<0.5s)", "HLS 兼容流 (M3U8)"])
        self.proto_combo.currentIndexChanged.connect(self._on_proto_changed)
        ctrl_layout.addWidget(self.proto_combo)

        self.flush_btn = QPushButton("⚡ 一键追帧/重连")
        self.flush_btn.setToolTip("立即清空解码缓冲并跳到最新实时帧")
        self.flush_btn.clicked.connect(self.flush_streams)
        ctrl_layout.addWidget(self.flush_btn)

        self.snap_btn = QPushButton("📷 复制PPT截图")
        self.snap_btn.setToolTip("将主画面直接复制到系统剪贴板，按 Ctrl+V 即可粘贴到笔记")
        self.snap_btn.clicked.connect(self.copy_snapshot)
        ctrl_layout.addWidget(self.snap_btn)

        self.save_snap_btn = QPushButton("💾 保存截图")
        self.save_snap_btn.clicked.connect(self.save_snapshot)
        ctrl_layout.addWidget(self.save_snap_btn)

        self.mute_chk = QCheckBox("静音")
        self.mute_chk.toggled.connect(self._on_mute_toggled)
        ctrl_layout.addWidget(self.mute_chk)

        self.vol_slider = QSlider(Qt.Horizontal)
        self.vol_slider.setRange(0, 100)
        self.vol_slider.setValue(90)
        self.vol_slider.setFixedWidth(75)
        self.vol_slider.valueChanged.connect(self._on_volume_changed)
        ctrl_layout.addWidget(self.vol_slider)

        root_layout.addWidget(ctrl_bar)

        # 3. 主体区域：左侧视频画布 + 右侧互动/副画面/签到/答题面板
        main_splitter = QSplitter(Qt.Horizontal)

        # 左侧主视频
        self.main_canvas = VideoCanvas("主画面 (PPT)")
        main_splitter.addWidget(self.main_canvas)

        # 右侧面板（上方副画面 + 下方多功能 Tab）
        right_panel = QSplitter(Qt.Vertical)
        self.sub_canvas = VideoCanvas("副画面 (老师/学生)")
        self.sub_canvas.setMinimumHeight(210)
        right_panel.addWidget(self.sub_canvas)

        # 右下角：账号签到状态 + Tab (随堂答题 / 实时字幕 / 课堂聊天)
        interact_box = QWidget()
        interact_layout = QVBoxLayout(interact_box)
        interact_layout.setContentsMargins(0, 0, 0, 0)
        interact_layout.setSpacing(6)

        sign_card = QFrame()
        sign_card.setObjectName("CardFrame")
        sign_layout = QHBoxLayout(sign_card)
        sign_layout.setContentsMargins(8, 6, 8, 6)

        self.user_label = QLabel("账号: 未验证")
        sign_layout.addWidget(self.user_label)
        sign_layout.addStretch(1)

        self.auto_sign_chk = QCheckBox("自动签到")
        self.auto_sign_chk.setChecked(True)
        sign_layout.addWidget(self.auto_sign_chk)

        self.sign_btn = QPushButton("立即签到")
        self.sign_btn.clicked.connect(self.manual_sign_in)
        sign_layout.addWidget(self.sign_btn)

        interact_layout.addWidget(sign_card)

        self.tabs = QTabWidget()

        # Tab 1: 随堂答题
        quiz_tab = QWidget()
        quiz_layout = QVBoxLayout(quiz_tab)
        self.quiz_status_label = QLabel("正在监听老师发布的随堂测验 (WebSocket实时推送)...")
        self.quiz_status_label.setStyleSheet("color: #94a3b8;")
        quiz_layout.addWidget(self.quiz_status_label)

        self.quiz_img_label = QLabel("暂无题目")
        self.quiz_img_label.setAlignment(Qt.AlignCenter)
        self.quiz_img_label.setMinimumHeight(160)
        self.quiz_img_label.setStyleSheet("background-color: #0b0f19; border: 1px solid #334155; border-radius: 4px;")
        quiz_layout.addWidget(self.quiz_img_label, 1)

        ans_row = QHBoxLayout()
        self.ans_group = QButtonGroup(self)
        self.ans_radios = {}
        for opt in ["A", "B", "C", "D"]:
            rb = QRadioButton(f"选项 {opt}")
            self.ans_group.addButton(rb)
            self.ans_radios[opt] = rb
            ans_row.addWidget(rb)
        self.submit_ans_btn = QPushButton("提交答案")
        self.submit_ans_btn.setObjectName("PrimaryBtn")
        self.submit_ans_btn.clicked.connect(self.submit_current_answer)
        ans_row.addWidget(self.submit_ans_btn)
        quiz_layout.addLayout(ans_row)
        self.tabs.addTab(quiz_tab, "📝 随堂答题 (0)")

        # Tab 2: 课堂聊天与在线人数
        chat_tab = QWidget()
        chat_layout = QVBoxLayout(chat_tab)
        self.online_label = QLabel("在线人数: 1")
        chat_layout.addWidget(self.online_label)
        self.chat_list = QListWidget()
        chat_layout.addWidget(self.chat_list, 1)
        chat_send_row = QHBoxLayout()
        self.chat_input = QLineEdit()
        self.chat_input.setPlaceholderText("输入课堂提问或弹幕，回车发送...")
        self.chat_input.returnPressed.connect(self.send_chat_message)
        chat_send_row.addWidget(self.chat_input, 1)
        send_btn = QPushButton("发送")
        send_btn.clicked.connect(self.send_chat_message)
        chat_send_row.addWidget(send_btn)
        chat_layout.addLayout(chat_send_row)
        self.tabs.addTab(chat_tab, "💬 课堂互动")

        # Tab 3: AI 实时语音字幕 & 流地址详情
        info_tab = QWidget()
        info_layout = QVBoxLayout(info_tab)
        self.stream_info_text = QTextEdit()
        self.stream_info_text.setReadOnly(True)
        info_layout.addWidget(self.stream_info_text)
        self.tabs.addTab(info_tab, "🔗 直播源与字幕")

        interact_layout.addWidget(self.tabs, 1)
        right_panel.addWidget(interact_box)
        right_panel.setSizes([260, 460])

        main_splitter.addWidget(right_panel)
        main_splitter.setSizes([920, 420])
        root_layout.addWidget(main_splitter, 1)

    def _apply_dark_theme(self):
        self.setStyleSheet("""
            QMainWindow, QWidget {
                background-color: #0f172a;
                color: #e2e8f0;
                font-family: "Microsoft YaHei", sans-serif;
                font-size: 12px;
            }
            QFrame#CardFrame {
                background-color: #1e293b;
                border: 1px solid #334155;
                border-radius: 6px;
            }
            QLineEdit, QComboBox, QTextEdit, QListWidget {
                background-color: #0f172a;
                border: 1px solid #475569;
                border-radius: 4px;
                padding: 4px 8px;
                color: #f8fafc;
            }
            QPushButton {
                background-color: #334155;
                border: 1px solid #475569;
                border-radius: 4px;
                padding: 5px 12px;
                color: #f8fafc;
            }
            QPushButton:hover {
                background-color: #475569;
            }
            QPushButton#PrimaryBtn {
                background-color: #0284c7;
                border-color: #0369a1;
                font-weight: bold;
            }
            QPushButton#PrimaryBtn:hover {
                background-color: #0369a1;
            }
            QTabWidget::pane {
                border: 1px solid #334155;
                background-color: #1e293b;
                border-radius: 4px;
            }
            QTabBar::tab {
                background-color: #1e293b;
                color: #94a3b8;
                padding: 6px 12px;
                border-top-left-radius: 4px;
                border-top-right-radius: 4px;
            }
            QTabBar::tab:selected {
                background-color: #0284c7;
                color: #ffffff;
                font-weight: bold;
            }
        """)

    def connect_live(self):
        base_url, live_id = parse_live_target(self.url_input.text())
        self.api.base_url = base_url
        self.api.set_token(self.token_input.text())

        # 1. 验证用户身份
        try:
            u_res = self.api.get_user_info()
            if u_res.get("success") and u_res.get("data"):
                self.user_info = u_res["data"]
                name = self.user_info.get("realName", "未知")
                code = self.user_info.get("code", "")
                self.user_label.setText(f"账号: {name} ({code})")
                self.user_label.setStyleSheet("color: #4ade80; font-weight: bold;")
            else:
                self.user_label.setText("账号: Token无效或游客模式")
                self.user_label.setStyleSheet("color: #f87171;")
        except Exception as e:
            self.user_label.setText(f"账号验证异常: {e}")

        # 2. 获取当前直播详情
        try:
            res = self.api.get_live_detail(live_id)
            if not res.get("success") or not isinstance(res.get("data"), dict):
                QMessageBox.warning(self, "获取直播失败", f"接口返回：{res.get('msg') or res}")
                return

            self.live_detail = res["data"]
            course_name = self.live_detail.get("name", "未命名直播")
            room_name = self.live_detail.get("classroomName", "")
            status_code = self.live_detail.get("status", 0)
            status_map = {1: "未开始", 2: "直播中", 3: "已结束(回放)"}
            self.course_label.setText(
                f"当前课程：{course_name}  [{room_name}]  ({status_map.get(status_code, '未知状态')})"
            )

            # 解析直播通道
            self.channels = []
            for item in self.live_detail.get("itemList") or []:
                ch_name = item.get("name") or "通道"
                rtmp_url = item.get("url") or item.get("httpUrl") or ""
                hls_url = item.get("playUrl") or ""
                self.channels.append({
                    "name": ch_name,
                    "rtmp": rtmp_url,
                    "hls": hls_url,
                })

            self._populate_channel_combos()
            self._update_stream_info_text()
            self._check_and_handle_sign()
            self._start_websocket(live_id)
            self.refresh_live_list(silent=True)

        except Exception as e:
            QMessageBox.critical(self, "连接错误", f"请求直播接口失败:\n{e}")

    def _populate_channel_combos(self):
        self.main_cam_combo.blockSignals(True)
        self.sub_cam_combo.blockSignals(True)
        self.audio_cam_combo.blockSignals(True)
        self.main_cam_combo.clear()
        self.sub_cam_combo.clear()
        self.audio_cam_combo.clear()

        teacher_idx = -1
        for i, ch in enumerate(self.channels):
            self.main_cam_combo.addItem(ch["name"])
            self.sub_cam_combo.addItem(ch["name"])
            self.audio_cam_combo.addItem(ch["name"])
            if "老师" in ch["name"] or "教师" in ch["name"]:
                teacher_idx = i

        # 默认主画面选 PPT (0)，副画面与声音源默认选 老师（因为PPT通道采集卡无麦克风音轨）
        if len(self.channels) > 0:
            self.main_cam_combo.setCurrentIndex(0)
        default_sub_or_audio = teacher_idx if teacher_idx >= 0 else (len(self.channels) - 1)
        if default_sub_or_audio >= 0:
            self.sub_cam_combo.setCurrentIndex(default_sub_or_audio)
            self.audio_cam_combo.setCurrentIndex(default_sub_or_audio)

        self.main_cam_combo.blockSignals(False)
        self.sub_cam_combo.blockSignals(False)
        self.audio_cam_combo.blockSignals(False)

        self._restart_main_stream()
        self._restart_sub_stream()
        self._sync_audio_routing()

    def _update_stream_info_text(self):
        lines = [
            f"课程名称: {self.live_detail.get('name', '')}",
            f"教室位置: {self.live_detail.get('classroomName', '')}",
            f"开课时间: {self.live_detail.get('startTime', '')} ~ {self.live_detail.get('endTime', '')}",
            "-" * 50,
            "提取到的原生超低延迟流地址 (可直接用于 ffplay / PotPlayer / OBS):",
        ]
        for ch in self.channels:
            lines.append(f"\n【{ch['name']}】")
            lines.append(f"  RTMP (<0.5s延迟): {ch['rtmp']}")
            lines.append(f"  HLS  (网页端M3U8): {ch['hls']}")
        lines.append("\n" + "-" * 50)
        lines.append("实时课堂语音转写字幕:")
        self.stream_info_text.setPlainText("\n".join(lines))

    def _stop_audio_only_worker(self):
        if self.audio_only_worker:
            try:
                self.audio_only_worker.audio_ready.disconnect()
            except Exception:
                pass
            self.audio_only_worker.stop()
            self.audio_only_worker = None

    def _sync_audio_routing(self):
        """根据【🔊声音源】下拉框动态绑定音轨，即使只看单画面PPT也能听【老师】麦克风声音"""
        self._stop_audio_only_worker()
        audio_idx = self.audio_cam_combo.currentIndex()
        main_idx = self.main_cam_combo.currentIndex()
        sub_idx = self.sub_cam_combo.currentIndex() if self.dual_view_chk.isChecked() else -1

        if self.main_worker:
            self.main_worker.enable_audio = (main_idx == audio_idx)

        if self.sub_worker:
            self.sub_worker.enable_audio = (sub_idx == audio_idx and main_idx != audio_idx)

        # 若当前选中的声音源既不在主画面也不在副画面（如关闭了副画面只看PPT），启动独立纯音频流
        if audio_idx >= 0 and audio_idx < len(self.channels) and audio_idx != main_idx and audio_idx != sub_idx:
            ch = self.channels[audio_idx]
            self.audio_only_worker = LowLatencyStreamWorker(
                f"{ch['name']}-音频", ch["rtmp"], ch["hls"], enable_video=False, enable_audio=True
            )
            self.audio_only_worker.set_prefer_hls(self.proto_combo.currentIndex() == 1)
            self.audio_only_worker.audio_ready.connect(self._on_audio_pcm)
            self.audio_only_worker.start()

    def _restart_main_stream(self):
        if self.main_worker:
            self.main_worker.enable_audio = False
            self.main_worker.enable_video = False
            self.main_worker.stop()
            self.main_worker = None

        idx = self.main_cam_combo.currentIndex()
        if idx < 0 or idx >= len(self.channels):
            return
        ch = self.channels[idx]
        use_audio = (idx == self.audio_cam_combo.currentIndex())
        self.main_canvas.title_label = f"主画面 ({ch['name']})"
        self.main_canvas.current_image = None
        self.main_canvas.set_status(f"正在连接 {ch['name']} 超低延迟流...")

        self.main_worker = LowLatencyStreamWorker(
            ch["name"], ch["rtmp"], ch["hls"], enable_video=True, enable_audio=use_audio
        )
        self.main_worker.set_prefer_hls(self.proto_combo.currentIndex() == 1)
        self.main_worker.frame_ready.connect(self.main_canvas.update_frame)
        self.main_worker.status_changed.connect(self.main_canvas.set_status)
        self.main_worker.audio_ready.connect(self._on_audio_pcm)
        self.main_worker.start()

    def _restart_sub_stream(self):
        if self.sub_worker:
            self.sub_worker.enable_audio = False
            self.sub_worker.enable_video = False
            self.sub_worker.stop()
            self.sub_worker = None

        if not self.dual_view_chk.isChecked():
            self.sub_canvas.hide()
            return
        self.sub_canvas.show()

        idx = self.sub_cam_combo.currentIndex()
        if idx < 0 or idx >= len(self.channels):
            return
        ch = self.channels[idx]
        use_audio = (idx == self.audio_cam_combo.currentIndex() and self.main_cam_combo.currentIndex() != idx)
        self.sub_canvas.title_label = f"副画面 ({ch['name']})"
        self.sub_canvas.current_image = None
        self.sub_canvas.set_status(f"正在连接 {ch['name']}...")

        self.sub_worker = LowLatencyStreamWorker(
            ch["name"], ch["rtmp"], ch["hls"], enable_video=True, enable_audio=use_audio
        )
        self.sub_worker.set_prefer_hls(self.proto_combo.currentIndex() == 1)
        self.sub_worker.frame_ready.connect(self.sub_canvas.update_frame)
        self.sub_worker.status_changed.connect(self.sub_canvas.set_status)
        self.sub_worker.audio_ready.connect(self._on_audio_pcm)
        self.sub_worker.start()

    def _on_channel_changed(self):
        self._restart_main_stream()
        self._sync_audio_routing()

    def _on_sub_channel_changed(self):
        self._restart_sub_stream()
        self._sync_audio_routing()

    def _on_dual_view_toggled(self, checked: bool):
        self._restart_sub_stream()
        self._sync_audio_routing()

    def _on_audio_channel_changed(self):
        self._restart_main_stream()
        self._restart_sub_stream()
        self._sync_audio_routing()

    def _on_proto_changed(self, idx: int):
        prefer_hls = (idx == 1)
        if self.main_worker:
            self.main_worker.set_prefer_hls(prefer_hls)
        if self.sub_worker:
            self.sub_worker.set_prefer_hls(prefer_hls)
        if self.audio_only_worker:
            self.audio_only_worker.set_prefer_hls(prefer_hls)

    def flush_streams(self):
        if self.main_worker:
            self.main_worker.request_flush()
        if self.sub_worker:
            self.sub_worker.request_flush()
        if self.audio_only_worker:
            self.audio_only_worker.request_flush()

    def copy_snapshot(self):
        if self.main_canvas.current_image and not self.main_canvas.current_image.isNull():
            QGuiApplication.clipboard().setImage(self.main_canvas.current_image)
            self.snap_btn.setText("✅ 已复制!")
            QTimer.singleShot(1500, lambda: self.snap_btn.setText("📷 复制PPT截图"))
        else:
            QMessageBox.information(self, "提示", "当前主画面尚无视频帧可截图")

    def save_snapshot(self):
        if not self.main_canvas.current_image or self.main_canvas.current_image.isNull():
            QMessageBox.information(self, "提示", "当前主画面尚无视频帧可保存")
            return
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        default_name = f"PPT截图_{ts}.png"
        path, _ = QFileDialog.getSaveFileName(self, "保存截图", default_name, "PNG Images (*.png)")
        if path:
            self.main_canvas.current_image.save(path, "PNG")

    def _on_mute_toggled(self, checked: bool):
        self.muted = checked

    def _on_volume_changed(self, val: int):
        if self.audio_sink:
            self.audio_sink.setVolume(val / 100.0)

    def refresh_live_list(self, silent: bool = False):
        try:
            res = self.api.get_live_list(status=2)
            if res.get("success") and res.get("data"):
                lst = res["data"].get("list") or []
                self.live_list_combo.blockSignals(True)
                self.live_list_combo.clear()
                self.live_list_combo.addItem(f"正在直播的课程 ({len(lst)} 门)...", "")
                for item in lst:
                    lid = item.get("id", "")
                    lname = item.get("name", "")
                    room = item.get("classroomName", "")
                    self.live_list_combo.addItem(f"[{room}] {lname}", lid)
                self.live_list_combo.blockSignals(False)
        except Exception as e:
            if not silent:
                QMessageBox.warning(self, "刷新失败", str(e))

    def _on_select_live_from_list(self, idx: int):
        lid = self.live_list_combo.itemData(idx)
        if lid:
            self.url_input.setText(f"{self.api.base_url}/live/{lid}")
            self.connect_live()

    def _poll_live_status(self):
        lid = self.live_detail.get("id")
        if not lid:
            return
        try:
            res = self.api.get_live_detail(lid)
            if res.get("success") and isinstance(res.get("data"), dict):
                self.live_detail = res["data"]
                self._check_and_handle_sign()
        except Exception:
            pass

    def _check_and_handle_sign(self):
        open_sign = bool(self.live_detail.get("openSign"))
        signed = bool(self.live_detail.get("signed"))
        if signed:
            self.sign_btn.setText("✅ 已签到")
        elif open_sign:
            self.sign_btn.setText("🔔 老师发起签到! 点击签到")
            if self.auto_sign_chk.isChecked():
                self.manual_sign_in(auto=True)
        else:
            self.sign_btn.setText("立即签到 (暂未开启)")

    def manual_sign_in(self, auto: bool = False):
        lid = self.live_detail.get("id")
        if not lid:
            return
        try:
            res = self.api.sign_in(lid)
            if res.get("success"):
                self.live_detail["signed"] = 1
                self.sign_btn.setText("✅ 已签到")
                if not auto:
                    QMessageBox.information(self, "签到成功", "直播课堂签到成功！")
            else:
                if not auto:
                    QMessageBox.warning(self, "签到提示", f"签到返回: {res.get('msg') or res}")
        except Exception as e:
            if not auto:
                QMessageBox.warning(self, "签到失败", str(e))

    def _start_websocket(self, live_id: str):
        if self.ws_worker:
            self.ws_worker.stop()
            self.ws_worker.wait(1000)
            self.ws_worker = None

        uid = self.user_info.get("id") or ""
        source_ip = self.live_detail.get("sourceIp") or ""
        self.ws_worker = WebSocketWorker(self.api.base_url, uid, live_id, source_ip)
        self.ws_worker.question_received.connect(self._on_ws_question)
        self.ws_worker.chat_received.connect(self._on_ws_chat)
        self.ws_worker.subtitle_received.connect(self._on_ws_subtitle)
        self.ws_worker.ws_status.connect(lambda s: self.quiz_status_label.setText(s))
        self.ws_worker.start()

    def _on_ws_question(self, data: dict):
        if data.get("list") and data.get("questionList"):
            self.questions = data["questionList"]
        elif data.get("add"):
            q = data.get("question") or data
            self.questions.insert(0, q)
            QApplication.beep()
            self.tabs.setCurrentIndex(0)
        elif data.get("end"):
            qid = data.get("id")
            for q in self.questions:
                if q.get("id") == qid:
                    q["isEnd"] = 1
                    q["answer"] = data.get("answer")

        self.tabs.setTabText(0, f"📝 随堂答题 ({len(self.questions)})")
        if self.questions:
            latest = self.questions[0]
            status_str = "已结束" if latest.get("isEnd") == 1 else "正在作答中!"
            ans_str = f" | 正确答案: {latest.get('answer')}" if latest.get("answer") else ""
            self.quiz_status_label.setText(f"最新题目 ID: {latest.get('id', '')[:8]} ({status_str}{ans_str})")
            img_url = latest.get("imgUrl") or ""
            if img_url:
                if img_url.startswith("/"):
                    img_url = self.api.base_url + img_url
                self._load_quiz_image(img_url)

    def _load_quiz_image(self, url: str):
        def _fetch():
            try:
                raw = urllib.request.urlopen(url, timeout=5).read()
                img = QImage.fromData(raw)
                if not img.isNull():
                    self.quiz_image_ready.emit(img)
            except Exception:
                pass

        threading.Thread(target=_fetch, daemon=True).start()

    def _on_quiz_image_ready(self, img: QImage):
        pix = QPixmap.fromImage(img).scaled(
            self.quiz_img_label.size(), Qt.KeepAspectRatio, Qt.SmoothTransformation
        )
        self.quiz_img_label.setPixmap(pix)

    def submit_current_answer(self):
        if not self.questions:
            QMessageBox.information(self, "提示", "当前没有待作答的随堂题目")
            return
        latest = self.questions[0]
        if latest.get("isEnd") == 1:
            QMessageBox.information(self, "提示", "该题目已结束作答")
            return
        selected = None
        for opt, rb in self.ans_radios.items():
            if rb.isChecked():
                selected = opt
                break
        if not selected:
            QMessageBox.warning(self, "提示", "请先选择 A / B / C / D 选项")
            return
        if self.ws_worker and self.ws_worker.send_answer(latest.get("id", ""), selected):
            QMessageBox.information(self, "提交成功", f"已提交随堂答案：{selected}")
        else:
            QMessageBox.warning(self, "失败", "随堂答题 WebSocket 未连接")

    def _on_ws_chat(self, data: dict):
        if "oc" in data:
            self.online_label.setText(f"在线人数: {data['oc']}")
        if "ml" in data and isinstance(data["ml"], list):
            for m in data["ml"]:
                raw_c = m.get("c", "")
                parts = raw_c.split("|||")
                content = parts[3] if len(parts) >= 4 else raw_c
                sender = m.get("un") or "同学"
                self.chat_list.addItem(f"[{sender}]: {content}")
            self.chat_list.scrollToBottom()

    def send_chat_message(self):
        txt = self.chat_input.text().strip()
        if not txt:
            return
        if self.ws_worker and self.ws_worker.send_chat(txt):
            self.chat_list.addItem(f"[我]: {txt}")
            self.chat_list.scrollToBottom()
            self.chat_input.clear()

    def _on_ws_subtitle(self, text: str):
        self.stream_info_text.append(text)

    def closeEvent(self, event):
        self.sign_timer.stop()
        if self.ws_worker:
            self.ws_worker.stop()
        if self.main_worker:
            self.main_worker.stop()
        if self.sub_worker:
            self.sub_worker.stop()
        event.accept()
        os._exit(0)


if __name__ == "__main__":
    app = QApplication(sys.argv)
    win = CampusLiveClientWindow()
    win.show()
    sys.exit(app.exec())
