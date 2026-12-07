"""Interactive, in-memory P2-D capture; importing this module never opens a camera.

Releasing the source and clearing frame references is not secure memory erasure.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
import time
from typing import TYPE_CHECKING, Protocol, Sequence

if TYPE_CHECKING:
    from numpy import ndarray


TARGET_FRAMES = 6
STAGE_FRAME_COUNTS = (2, 2, 2)
CAPTURE_INTERVAL_MS = 500
MAX_WIDTH = 640
MAX_HEIGHT = 480
MAX_FRAME_BYTES = 204_800
_JPEG_QUALITIES = (90, 80, 70, 60, 50, 40, 30)


class CaptureError(RuntimeError):
    """An operator-facing capture error without frame data or OS diagnostics."""


class CaptureState(StrEnum):
    IDLE = "IDLE"
    PREVIEWING = "PREVIEWING"
    CAPTURING = "CAPTURING"
    READY_TO_SEND = "READY_TO_SEND"
    ABORTED = "ABORTED"
    CLOSED = "CLOSED"


@dataclass(frozen=True)
class CapturedSequence:
    """JPEGs and relative timings measured during one confirmed capture."""

    frames: list[bytes] = field(repr=False)
    capture_duration_ms: float
    frame_intervals_ms: tuple[float, ...]


class FrameSource(Protocol):
    def read(self) -> ndarray:
        """Read one raw BGR frame."""
        ...

    def close(self) -> None:
        """Release the source."""
        ...


class OpenCvCameraSource:
    """A local camera that stays closed until explicitly opened."""

    def __init__(self, index: int = 0) -> None:
        if type(index) is not int or index < 0:
            raise CaptureError("相机编号必须是非负整数。")
        self._index = index
        self._camera = None

    def open(self) -> None:
        import cv2

        if self._camera is not None:
            raise CaptureError("相机已打开。")
        self._camera = cv2.VideoCapture(self._index)
        if not self._camera.isOpened():
            self.close()
            raise CaptureError("无法打开相机。")
        self._camera.set(cv2.CAP_PROP_FRAME_WIDTH, MAX_WIDTH)
        self._camera.set(cv2.CAP_PROP_FRAME_HEIGHT, MAX_HEIGHT)

    def read(self) -> ndarray:
        if self._camera is None:
            raise CaptureError("尚未开启相机预览。")
        ok, frame = self._camera.read()
        if not ok:
            raise CaptureError("未读到相机画面。")
        return frame

    def close(self) -> None:
        if self._camera is not None:
            self._camera.release()
            self._camera = None


def _validate_bgr(frame: ndarray) -> None:
    import numpy as np

    if (
        not isinstance(frame, np.ndarray)
        or frame.dtype != np.uint8
        or frame.ndim != 3
        or frame.shape[2] != 3
        or not frame.shape[0]
        or not frame.shape[1]
    ):
        raise CaptureError("相机画面格式无效。")


def _fit_frame(frame: ndarray) -> ndarray:
    import cv2

    height, width = frame.shape[:2]
    if width <= MAX_WIDTH and height <= MAX_HEIGHT:
        return frame
    if width * MAX_HEIGHT >= height * MAX_WIDTH:
        size = (MAX_WIDTH, max(1, height * MAX_WIDTH // width))
    else:
        size = (max(1, width * MAX_HEIGHT // height), MAX_HEIGHT)
    return cv2.resize(frame, size, interpolation=cv2.INTER_AREA)


def encode_frame_jpeg(frame: ndarray) -> bytes:
    """Encode an unmirrored BGR frame as a bounded JPEG, in memory only."""
    import cv2

    _validate_bgr(frame)
    try:
        fitted = _fit_frame(frame)
        for quality in _JPEG_QUALITIES:
            ok, encoded = cv2.imencode(".jpg", fitted, [cv2.IMWRITE_JPEG_QUALITY, quality])
            if ok and encoded is not None and 0 < encoded.nbytes <= MAX_FRAME_BYTES:
                return encoded.tobytes()
    except cv2.error:
        raise CaptureError("无法编码相机画面。") from None
    raise CaptureError("无法将相机画面压缩至 JPEG 字节上限。")


class InteractiveCaptureController:
    """One attempt: preview, confirmed capture, then send or discard."""

    def __init__(self, source: FrameSource, *, mirror_preview: bool = True) -> None:
        self._source = source
        self._mirror_preview = mirror_preview
        self._source_released = False
        self._state = CaptureState.IDLE
        self._frames: list[bytes] = []
        self._capture_started_at: float | None = None
        self._capture_finished_at: float | None = None
        self._frame_times: list[float] = []

    @property
    def state(self) -> CaptureState:
        return self._state

    @property
    def frame_count(self) -> int:
        return len(self._frames)

    def _require(self, *states: CaptureState) -> None:
        if self._state not in states:
            raise CaptureError("当前采集状态不允许此操作。")

    def _release_source(self) -> None:
        if not self._source_released:
            self._source.close()
            self._source_released = True

    def _clear_timing(self) -> None:
        self._capture_started_at = None
        self._capture_finished_at = None
        self._frame_times.clear()

    def _on_failure(self, message: str) -> CaptureError:
        try:
            self.abort()
        except Exception:
            return CaptureError("采集失败，且相机未能正常关闭。")
        return CaptureError(message)

    def start_preview(self) -> CaptureState:
        self._require(CaptureState.IDLE)
        try:
            open_source = getattr(self._source, "open", None)
            if open_source is not None:
                open_source()
        except Exception:
            raise self._on_failure("无法开启相机预览。") from None
        self._state = CaptureState.PREVIEWING
        return self._state

    def _read_bgr(self) -> ndarray:
        frame = self._source.read()
        _validate_bgr(frame)
        return frame

    def preview_frame(self) -> ndarray:
        self._require(CaptureState.PREVIEWING, CaptureState.CAPTURING)
        try:
            raw = self._read_bgr()
            preview = raw[:, ::-1] if self._mirror_preview else raw
            return preview.copy()
        except Exception:
            raise self._on_failure("读取相机预览失败。") from None

    def confirm_start_capture(self) -> CaptureState:
        self._require(CaptureState.PREVIEWING)
        self._capture_started_at = time.monotonic()
        self._state = CaptureState.CAPTURING
        return self._state

    def capture_next(self) -> CaptureState:
        self._require(CaptureState.CAPTURING)
        try:
            self._frame_times.append(time.monotonic())
            self._frames.append(encode_frame_jpeg(self._read_bgr()))
            if len(self._frames) == TARGET_FRAMES:
                self._capture_finished_at = time.monotonic()
                self._release_source()
                self._state = CaptureState.READY_TO_SEND
        except Exception:
            raise self._on_failure("读取或编码采集画面失败。") from None
        return self._state

    def take_capture(self) -> CapturedSequence:
        self._require(CaptureState.READY_TO_SEND)
        started_at, finished_at = self._capture_started_at, self._capture_finished_at
        if started_at is None or finished_at is None:
            raise self._on_failure("采集计时不完整。")
        capture = CapturedSequence(
            frames=self._frames,
            capture_duration_ms=(finished_at - started_at) * 1000,
            frame_intervals_ms=tuple(
                (after - before) * 1000
                for before, after in zip(self._frame_times, self._frame_times[1:])
            ),
        )
        self._frames = []
        self._clear_timing()
        self._state = CaptureState.CLOSED
        return capture

    def take_frames(self) -> list[bytes]:
        return self.take_capture().frames

    def abort(self) -> CaptureState:
        self._frames.clear()
        self._clear_timing()
        if self._state != CaptureState.CLOSED:
            self._state = CaptureState.ABORTED
        self._release_source()
        return self._state

    def close(self) -> CaptureState:
        self._frames.clear()
        self._clear_timing()
        self._state = CaptureState.CLOSED
        self._release_source()
        return self._state


def capture_interactively(
    *,
    title: str,
    action: str,
    stage_instructions: Sequence[str] | None = None,
    authorized: bool = False,
) -> CapturedSequence | None:
    """Return the measured capture only after the operator presses Send."""
    if authorized is not True:
        return None
    if action not in ("TURN_LEFT", "TURN_RIGHT"):
        raise CaptureError("采集动作无效。")
    direction = "左" if action == "TURN_LEFT" else "右"
    instructions = (
        "正脸看向镜头，保持不动。",
        f"向你自己的{direction}侧转头，并短暂保持。",
        "回到正脸，保持不动。",
    ) if stage_instructions is None else tuple(stage_instructions)
    if len(instructions) != len(STAGE_FRAME_COUNTS) or not all(
        isinstance(stage, str) and stage.strip() for stage in instructions
    ):
        raise CaptureError("采集引导必须提供三个有效阶段。")

    import math
    try:
        import tkinter as tk
        from tkinter import ttk

        import cv2
        from PIL import Image, ImageTk

        root = tk.Tk()
    except Exception:
        raise CaptureError("无法初始化人工采集界面。") from None

    controller: InteractiveCaptureController | None = None
    result: CapturedSequence | None = None
    error: CaptureError | None = None
    photo: ImageTk.PhotoImage | None = None
    preview_timer: str | None = None
    capture_timer: str | None = None

    def stop_preview() -> None:
        nonlocal photo, preview_timer
        if preview_timer is not None:
            root.after_cancel(preview_timer)
            preview_timer = None
        preview.configure(image="")
        photo = None

    def finish(*, send: bool = False, failure: CaptureError | None = None) -> None:
        nonlocal result, error, capture_timer
        error = failure
        try:
            if controller is not None:
                if send and controller.state == CaptureState.READY_TO_SEND:
                    result = controller.take_capture()
                else:
                    controller.abort()
        except Exception:
            result = None
            error = CaptureError("采集已丢弃，但相机未能正常关闭。")
        finally:
            try:
                if capture_timer is not None:
                    root.after_cancel(capture_timer)
                    capture_timer = None
                stop_preview()
            finally:
                root.destroy()

    def show_preview() -> None:
        nonlocal photo, preview_timer
        preview_timer = None
        if controller is None or controller.state not in (CaptureState.PREVIEWING, CaptureState.CAPTURING):
            return
        try:
            frame = _fit_frame(controller.preview_frame())
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            displayed = ImageTk.PhotoImage(Image.fromarray(rgb), master=root)
            preview.configure(image=displayed)
            photo = displayed
            preview_timer = root.after(50, show_preview)
        except Exception:
            finish(failure=CaptureError("相机预览失败，已丢弃此次采集。"))

    def start_preview() -> None:
        nonlocal controller
        start_preview_button.configure(state="disabled")
        try:
            controller = InteractiveCaptureController(OpenCvCameraSource())
            controller.start_preview()
        except CaptureError as exc:
            finish(failure=exc)
            return
        message.set("请确认画面中无旁人，准备后再开始取样。预览为镜像。")
        start_capture_button.configure(state="normal")
        show_preview()

    def guide(frame_count: int) -> None:
        first, second, _ = STAGE_FRAME_COUNTS
        stage = 0 if frame_count < first else 1 if frame_count < first + second else 2
        message.set(f"第 {stage + 1} 阶段 · 已采集 {frame_count}/{TARGET_FRAMES} 帧：{instructions[stage]}")

    def capture_one() -> None:
        nonlocal capture_timer
        capture_timer = None
        if controller is None or controller.state != CaptureState.CAPTURING:
            return
        started = time.monotonic()
        try:
            state = controller.capture_next()
        except CaptureError as exc:
            finish(failure=exc)
            return
        if state == CaptureState.READY_TO_SEND:
            stop_preview()
            message.set("6 帧已采集，相机已关闭。请选择发送或丢弃。")
            send_button.configure(state="normal")
            return
        guide(controller.frame_count)
        elapsed_ms = (time.monotonic() - started) * 1000
        capture_timer = root.after(max(1, math.ceil(CAPTURE_INTERVAL_MS - elapsed_ms)), capture_one)

    def start_capture() -> None:
        nonlocal capture_timer
        if controller is None or controller.state != CaptureState.PREVIEWING:
            return
        controller.confirm_start_capture()
        start_capture_button.configure(state="disabled")
        guide(0)
        capture_timer = root.after(CAPTURE_INTERVAL_MS, capture_one)

    def on_callback_error(_exc_type: object, _exc: object, _traceback: object) -> None:
        finish(failure=CaptureError("采集界面发生错误，已丢弃此次采集。"))

    try:
        root.title(title)
        root.protocol("WM_DELETE_WINDOW", finish)
        root.bind("<Escape>", lambda _event: finish())
        body = ttk.Frame(root, padding=12)
        body.pack(fill="both", expand=True)
        message = tk.StringVar(master=root, value="请确认只有你本人可以进入画面，且周围无旁人，再开启相机预览。")
        ttk.Label(body, textvariable=message, wraplength=620).pack(fill="x", pady=(0, 8))
        preview = ttk.Label(body, anchor="center")
        preview.pack(fill="both", expand=True)
        controls = ttk.Frame(body)
        controls.pack(fill="x", pady=(8, 0))
        start_preview_button = ttk.Button(controls, text="确认并开启预览", command=start_preview)
        start_capture_button = ttk.Button(controls, text="确认开始取样", command=start_capture, state="disabled")
        send_button = ttk.Button(controls, text="确认发送", command=lambda: finish(send=True), state="disabled")
        discard_button = ttk.Button(controls, text="丢弃并退出", command=finish)
        for button in (start_preview_button, start_capture_button, send_button, discard_button):
            button.pack(side="left", padx=(0, 8))
        root.report_callback_exception = on_callback_error
        root.mainloop()
    finally:
        try:
            if controller is not None:
                controller.close()
        except Exception:
            raise CaptureError("相机未能正常关闭。") from None
        finally:
            # The Tk event loop can also exit through an interrupt.
            try:
                root.destroy()
            except tk.TclError:
                pass
    if error is not None:
        raise error
    return result
