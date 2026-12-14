"""Offline tests of the test transport; the service fixture uses no weights."""

from pathlib import Path
import socket
import sys
from threading import Thread
from time import monotonic, sleep

import pytest

from fault_checks import cancel_before_upload, run_timeout
from http_checks import (
    MAX_FRAME, CheckFailure, checks, jpeg, metadata, multipart, server_reject,
)


def test_fixture_jpeg_has_valid_pixel_dimensions_and_boundary_length():
    import cv2
    import numpy as np

    for width, height in ((320, 240), (640, 480), (641, 480), (640, 481)):
        frame = jpeg(width, height, MAX_FRAME if width <= 640 and height <= 480 else None)
        image = cv2.imdecode(np.frombuffer(frame, dtype=np.uint8), cv2.IMREAD_COLOR)
        assert image.shape == (height, width, 3) and image.min() == image.max() == 128
    assert len(jpeg(320, 240, MAX_FRAME)) == MAX_FRAME
    assert len(jpeg(320, 240, MAX_FRAME + 1)) == MAX_FRAME + 1
    with pytest.raises(ValueError, match="SYNTHETIC_SIZE"):
        jpeg(65536, 480)


def test_multipart_fixture_order_is_materially_different():
    fields = metadata("synthetic-only")
    frame = jpeg(320, 240)
    first, first_type = multipart(fields, [frame] * 3)
    last, last_type = multipart(fields, [frame] * 3, order="last")
    inter, inter_type = multipart(fields, [frame] * 3, order="interleave")
    assert first_type == last_type == inter_type
    assert first.index(b'name="requestId"') < first.index(b'name="frames"')
    assert last.index(b'name="frames"') < last.index(b'name="requestId"')
    assert inter.index(b'name="requestId"') < inter.index(b'name="frames"') < inter.index(b'name="expectedAction"')


def test_server_trace_must_not_use_a_client_id():
    response = 503, b'{"status":"REJECT","errorCode":"SERVICE_NOT_READY","requestId":"p2c-client"}', 0
    with pytest.raises(CheckFailure, match="TRACE_INVALID"):
        server_reject(response, "TRACE_INVALID")


@pytest.fixture
def serve(monkeypatch):
    import uvicorn

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2]))
    from app.config import FaceAuthConfig
    from app.errors import FaceAnalyzeError
    from app.main import create_app

    servers = []
    token = "synthetic-" + "q" * 40

    def launch(delay: float = 0.0):
        class NoFace:
            def analyze(self, *_):
                if delay:
                    sleep(delay)
                raise FaceAnalyzeError("NO_FACE")

        cfg = FaceAuthConfig(internal_token=token, analyze_timeout_ms=500 if delay else 4500)
        conn = socket.socket()
        conn.bind(("127.0.0.1", 0))
        conn.listen(32)
        port = conn.getsockname()[1]
        service = uvicorn.Server(uvicorn.Config(create_app(cfg, NoFace()), access_log=False, log_level="error"))
        thread = Thread(target=service.run, kwargs={"sockets": [conn]}, daemon=True)
        thread.start()
        servers.append((service, thread, conn))
        end = monotonic() + 5
        while not service.started and monotonic() < end:
            sleep(0.01)
        assert service.started
        return port, token

    yield launch
    for service, thread, conn in servers:
        service.should_exit = True
        thread.join(timeout=8)
        conn.close()
        assert not thread.is_alive()


def test_suite_messages_against_local_socket_fixture(serve):
    port, token = serve()
    results = {}
    checks(port, token, results)
    assert len(results) >= 35 and results["overload"]["recoveredAtConcurrency"] == 2
    assert cancel_before_upload(port, token)["recoveredCapacity"] == 2


def test_timeout_with_background_work_requires_both_slots_back(serve, monkeypatch):
    port, token = serve(1.5)
    monkeypatch.setattr(sys.modules["fault_checks"], "docker", lambda *_: "FACE_ANALYSIS_TIMEOUT\n" * 2)
    got = run_timeout("offline-server-with-no-docker", port, token)
    assert got["status"] == 503 and got["requestIdEchoes"] == 2
    assert got["slotStillOccupied"] and got["recoveredCapacity"] == 2
