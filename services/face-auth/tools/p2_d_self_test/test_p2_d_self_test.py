"""P2-D regression with only generated pixels and an ephemeral loopback peer."""

import ast
from contextlib import contextmanager
from copy import deepcopy
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
from threading import Thread
import warnings

import cv2
import numpy as np
import pytest

from . import capture, contract, runner


TOKEN = "p2d-loopback-fixture-token-123456789"
APPROVAL = "written-fixture-001"
HEALTH = "/internal/v1/health"
READY = "/internal/v1/ready"
ANALYZE = "/internal/v1/face/analyze"
SPEC, _ = runner.load_spec()
VERSIONS = {key: SPEC["protocol"][key] for key in runner.VERSION_KEYS}
REQUEST = {"requestId": "fixture-request", "purpose": "LOGIN", "expectedAction": "TURN_LEFT", **VERSIONS}
UNIT = [1.0] + [0.0] * 127
ORTHOGONAL = [0.0, 1.0] + [0.0] * 126


def pass_result(metadata=REQUEST):
    return {
        "status": "PASS", "requestId": metadata["requestId"], "modelVersion": metadata["modelBundleVersion"],
        "preprocessVersion": metadata["preprocessVersion"], "policyVersion": metadata["policyVersion"],
        "qualitySummary": {"singleFace": True, "qualityGatePassed": True},
        "livenessSummary": {"activePassed": True, "passivePassed": True, "continuityPassed": True},
        "selectedFrameIndex": 5, "elapsedMs": 12, "embedding": list(UNIT),
    }


def reject_result(code, ident=REQUEST["requestId"]):
    value = {"status": "REJECT", "errorCode": code}
    if ident is not None:
        value["requestId"] = ident
    return value


def parse(status, value):
    data = value if type(value) is bytes else json.dumps(value).encode()
    return contract.validate_analyze_response(status, data, REQUEST, 6)


@pytest.mark.parametrize("scale", [0.999, 1, 1.001])
def test_pass_closed_norm_range_and_exact_endpoint_values(scale):
    payload = pass_result()
    payload["embedding"][0] = scale
    analysis = parse(200, payload)
    assert analysis.embedding[0] == scale
    assert analysis.http_status == 200 and analysis.status == "PASS" and analysis.request_id_echoed


@pytest.mark.parametrize("key,value", [
    ("status", "pass"), ("requestId", "other"), ("modelVersion", "other"), ("preprocessVersion", "other"),
    ("policyVersion", "other"), ("selectedFrameIndex", True), ("selectedFrameIndex", -1),
    ("selectedFrameIndex", 6), ("selectedFrameIndex", 1.0), ("elapsedMs", False), ("elapsedMs", -1),
    ("elapsedMs", 12.0), ("qualitySummary", {"singleFace": 1, "qualityGatePassed": True}),
    ("qualitySummary", {"singleFace": True, "qualityGatePassed": True, "extra": False}),
    ("livenessSummary", {"activePassed": True, "passivePassed": True, "continuityPassed": False}),
    ("livenessSummary", {"activePassed": True, "passivePassed": True}),
    ("embedding", UNIT[:127]), ("embedding", UNIT + [0.0]), ("embedding", {"item": UNIT}),
    ("embedding", [True] + UNIT[1:]), ("embedding", ["1"] + UNIT[1:]), ("embedding", UNIT[1:] + [0]),
    ("embedding", [1.002] + UNIT[1:]), ("embedding", [0.998] + UNIT[1:]),
    ("embedding", [float("nan")] + UNIT[1:]), ("embedding", [float("inf")] + UNIT[1:]),
    ("embedding", [float("-inf")] + UNIT[1:]), ("embedding", [10**400] + UNIT[1:]),
    ("unexpected", "private-diagnostic"),
])
def test_invalid_pass_never_returns_a_repaired_result(key, value):
    response = pass_result()
    response[key] = value
    with pytest.raises(contract.ContractViolationError) as error:
        parse(200, response)
    assert TOKEN not in str(error.value) and "private-diagnostic" not in str(error.value)


@pytest.mark.parametrize("field", list(pass_result()))
def test_pass_requires_every_declared_key(field):
    response = pass_result()
    del response[field]
    with pytest.raises(contract.ContractViolationError):
        parse(200, response)


@pytest.mark.parametrize("raw", [
    b'{"a":1,"a":2}', b'{"a":{"a":1,"a":2}}', b'{"a":"\xff"}',
    b'{"a":NaN}', b'{"a":Infinity}', b'{"a":-Infinity}', b'{"a":1} extra',
])
def test_strict_json_parser_fails_closed(raw):
    with pytest.raises(contract.ContractViolationError):
        contract.strict_json_loads(raw)


@pytest.mark.parametrize("status,code", [
    (422, "NO_FACE"), (422, "MULTI_FACE"), (422, "LOW_QUALITY"), (422, "LIVENESS_FAILED"),
    (400, "INVALID_REQUEST"), (413, "PAYLOAD_TOO_LARGE"), (409, "VERSION_MISMATCH"),
    (503, "SERVICE_NOT_READY"), (500, "INTERNAL_ERROR"),
])
def test_reject_status_matrix_and_embedding_never_allowed(status, code):
    parsed = parse(status, reject_result(code))
    assert parsed.embedding is None and parsed.status == "REJECT" and parsed.error_code == code
    assert parsed.request_id_echoed is True
    with pytest.raises(contract.ContractViolationError):
        parse(status, {**reject_result(code), "embedding": None})
    with pytest.raises(contract.ContractViolationError):
        parse(status, {**reject_result(code), "message": "private"})
    with pytest.raises(contract.ContractViolationError):
        parse(200, reject_result(code))


@pytest.mark.parametrize("status,code", [(400, "INVALID_REQUEST"), (413, "PAYLOAD_TOO_LARGE")])
def test_optional_reject_trace_omission_only(status, code):
    assert parse(status, reject_result(code, None)).request_id_echoed is False
    with pytest.raises(contract.ContractViolationError):
        parse(status, reject_result(code, "unexpected"))


@pytest.mark.parametrize("status,code", [
    (422, "NO_FACE"), (409, "VERSION_MISMATCH"), (500, "INTERNAL_ERROR"), (503, "SERVICE_NOT_READY"),
])
def test_reject_trace_validation(status, code):
    for ident in (None, "unexpected", "srv-/invalid"):
        with pytest.raises(contract.ContractViolationError):
            parse(status, reject_result(code, ident))
    if status == 503:
        assert parse(status, reject_result(code, "srv-local_1.2-3")).request_id_echoed is False
    else:
        with pytest.raises(contract.ContractViolationError):
            parse(status, reject_result(code, "srv-local_1.2-3"))


def test_cosine_semantics():
    assert contract.cosine_similarity(UNIT, UNIT) == pytest.approx(1.0)
    assert contract.cosine_similarity(UNIT, [-1.0] + UNIT[1:]) == pytest.approx(-1.0)
    assert contract.cosine_similarity(UNIT, [0, 1.0] + UNIT[2:]) == pytest.approx(0.0)
    with pytest.raises(contract.ContractViolationError):
        contract.cosine_similarity(UNIT, [0] * 128)


@pytest.mark.parametrize("leak", [
    {"EMBEDDINGS": []}, {"info": {"raw-Response": "sensitive"}}, {"frameBytes": []}, {"jpg": b""},
    {"record": bytearray(b"x")}, {"record": memoryview(b"x")}, {"record": [0.1] * 16},
    {"record": "/9j/AA=="}, {"record": "data:IMAGE/jpeg;base64,"}, {"record": f"prefix{TOKEN}suffix"},
    {f"prefix{TOKEN}": 1}, {"authorization": "[redacted]"}, {"userName": "do not save"},
    {"record": float("nan")}, {"record": [{"password": "sensitive"}]},
])
def test_report_scan_rejects_leaks_before_opening_destination(tmp_path, leak):
    path = tmp_path / "report.json"
    with pytest.raises(contract.ContractViolationError):
        contract.assert_sanitized_report(leak, (TOKEN,))
    with pytest.raises(contract.ContractViolationError):
        contract.write_sanitized_report(path, leak, (TOKEN,))
    assert not path.exists()


@pytest.mark.parametrize("host", ["0.0.0.0", "::1", "127.0.0.2", "127.1", "localhost.", "127.0.0.1:80",
                                 "https://localhost", "localhost\n", "192.0.2.1"])
def test_only_explicit_allowed_loopback_hosts(host):
    with pytest.raises((contract.ContractViolationError, contract.TransportError)):
        contract.BlackBoxClient(VERSIONS, host=host, internal_token=TOKEN)


class FakeFrames:
    def __init__(self):
        self.reads = 0
        self.closed = 0
        self.frame = np.zeros((80, 166, 3), dtype=np.uint8)
        self.frame[:, :60] = 255

    def read(self):
        self.reads += 1
        return self.frame.copy()

    def close(self):
        self.closed += 1


def test_mirrored_preview_never_changes_uploaded_orientation():
    frames = FakeFrames()
    controller = capture.InteractiveCaptureController(frames, mirror_preview=True)
    with pytest.raises(capture.CaptureError):
        controller.capture_next()
    with pytest.raises(capture.CaptureError):
        controller.confirm_start_capture()
    assert frames.reads == 0
    controller.start_preview()
    assert np.array_equal(controller.preview_frame(), frames.frame[:, ::-1])
    controller.confirm_start_capture()
    for _ in range(6):
        controller.capture_next()
    result = controller.take_frames()
    assert len(result) == 6
    for payload in result:
        decoded = cv2.imdecode(np.frombuffer(payload, np.uint8), cv2.IMREAD_COLOR)
        assert decoded[:, :40].mean() > 250 and decoded[:, -40:].mean() < 5
    controller.close()
    assert frames.closed == 1 and controller.state.name == "CLOSED"


@pytest.mark.parametrize("phase", ["idle", "preview", "capture", "ready"])
def test_operator_abort_drops_partial_and_complete_captures_and_releases_source(phase):
    frames = FakeFrames()
    controller = capture.InteractiveCaptureController(frames)
    if phase != "idle":
        controller.start_preview()
    if phase in {"capture", "ready"}:
        controller.confirm_start_capture()
        for _ in range(6 if phase == "ready" else 2):
            controller.capture_next()
    reads = frames.reads
    controller.abort()
    with pytest.raises(capture.CaptureError):
        controller.take_frames()
    with pytest.raises(capture.CaptureError):
        controller.capture_next()
    assert frames.closed == 1 and frames.reads == reads and controller.state.name == "ABORTED"
    controller.close()
    assert frames.closed == 1


def test_in_memory_encoder_limits_dimensions_and_payload_size():
    frame = np.random.default_rng(241).integers(0, 256, size=(900, 1200, 3), dtype=np.uint8)
    encoded = capture.encode_frame_jpeg(frame)
    h, w, _ = cv2.imdecode(np.frombuffer(encoded, dtype=np.uint8), cv2.IMREAD_COLOR).shape
    assert 0 < w <= 640 and 0 < h <= 480 and 3 <= len(encoded) <= 204800


def test_unauthorized_gui_does_not_construct_camera(monkeypatch):
    def fail(*args, **kwargs):
        pytest.fail("camera source constructed before admission")
    monkeypatch.setattr(capture, "OpenCvCameraSource", fail)
    assert capture.capture_interactively(title="synthetic", action="TURN_LEFT", authorized=False) is None


def test_no_image_persistence_and_no_capture_cli():
    for file in (capture.__file__, runner.__file__, contract.__file__):
        tree = ast.parse(Path(file).read_text(encoding="utf-8"))
        assert not any(isinstance(node, ast.Attribute) and node.attr in {"imwrite", "save", "imencode_to_file"}
                       for node in ast.walk(tree))
        assert not any(isinstance(node, ast.alias) and node.name == "tempfile" for node in ast.walk(tree))
    assert runner.main(["--verify-spec"]) == 0
    with pytest.raises(SystemExit) as error:
        runner.main(["--verify-spec", "--capture"])
    assert error.value.code == 2


@contextmanager
def local_blackbox(*, health_up=True, replies=(), forced=None):
    observations = {"get": [], "post": []}
    results = iter(replies)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def respond(self, status, body, headers=None):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_GET(self):
            authorized = self.headers.get("x-face-internal-token") == TOKEN
            observations["get"].append((self.path, authorized))
            if self.path not in {HEALTH, READY}:
                self.respond(404, b"")
            elif not authorized:
                self.respond(401, b"")
            elif self.path == HEALTH:
                self.respond(200, {"status": "UP" if health_up else "WRONG"})
            else:
                self.respond(200, {"status": "READY"})

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            msg = BytesParser(policy=policy.default).parsebytes(
                ("Content-Type: " + self.headers["Content-Type"] + "\r\n\r\n").encode() + body
            )
            pairs = {}
            frames = 0
            for part in msg.iter_parts():
                name = part.get_param("name", header="content-disposition")
                if name == "frames" and part.get_content_type() == "image/jpeg" and part.get_filename():
                    frames += 1
                else:
                    pairs[name] = part.get_payload(decode=True).decode()
            observations["post"].append({"path": self.path, "fields": pairs, "frame_count": frames,
                                         "authorized": self.headers.get("x-face-internal-token") == TOKEN})
            if forced is not None:
                self.respond(*forced)
                return
            status, code = next(results, (200, "PASS"))
            if status == 200:
                result = pass_result(pairs)
                if code == "ORTHOGONAL":
                    result["embedding"] = list(ORTHOGONAL)
            else:
                result = reject_result(code, pairs["requestId"])
            self.respond(status, result)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=lambda: server.serve_forever(poll_interval=0.03), daemon=True)
        thread.start()
        try:
            yield contract.BlackBoxClient(VERSIONS, host="localhost", port=server.server_port, internal_token=TOKEN), observations
        finally:
            server.shutdown()
            thread.join(timeout=3)


def _capture_recorder():
    jpeg = capture.encode_frame_jpeg(np.zeros((20, 30, 3), dtype=np.uint8))
    calls = []

    def collect(trial):
        calls.append(trial)
        return [jpeg] * 6

    return collect, calls


@pytest.mark.parametrize("confirmation,consent", [(None, True), ("placeholder-123", True), (APPROVAL, False)])
def test_gate_stops_before_any_local_http_or_capture(confirmation, consent):
    collect, calls = _capture_recorder()
    with local_blackbox() as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=confirmation, confirm=lambda: consent)
    assert report["status"] == runner.GATE_PENDING and not calls and obs == {"get": [], "post": []}


def test_real_entry_pre_gate_does_not_open_ui_or_load_client(monkeypatch, tmp_path):
    def never(*args, **kwargs):
        pytest.fail("real UI or transport configured before explicit ID")
    monkeypatch.setattr(runner, "_confirm_in_person", never)
    monkeypatch.setattr(runner, "BlackBoxClient", never)
    monkeypatch.setattr(runner, "capture_interactively", never)
    path = tmp_path / "pending.json"
    report = runner.run_interactive_session("pending-0000", report_path=path)
    assert report["status"] == runner.GATE_PENDING and json.loads(path.read_bytes()) == report


def test_s0_failure_does_not_start_s1_or_capture():
    collect, calls = _capture_recorder()
    with local_blackbox(health_up=False) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True)
    assert report["status"] == "STOPPED_S0_CHECK_FAILED"
    assert set(report["groups"]) == {"S0"} and not calls and not obs["post"]


def test_direction_three_consecutive_stops_before_s2(tmp_path):
    collect, calls = _capture_recorder()
    dest = tmp_path / "stopped.json"
    with local_blackbox(replies=[(422, "LIVENESS_FAILED")] * 3) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True, report_path=dest)
    assert report["status"] == runner.DIRECTION_FAILURE and json.loads(dest.read_bytes()) == report
    assert report["flow_completed"] is report["results_as_expected"] is False
    assert report["groups"]["S1"]["failure_scope"] == "FULL_PIPELINE_NOT_PASSED_NON_ATTRIBUTED_TO_YAW_SIGN"
    assert set(report["groups"]) == {"S0", "S1"} and [case.action for case in calls] == ["TURN_LEFT"] * 3
    assert len(obs["post"]) == 3


def test_direction_fails_five_trial_minimum_with_nonconsecutive_misses():
    rule = SPEC["groups"]["S1"]
    monitor = runner.DirectionCalibrationMonitor(rule)
    for passed in [False, True, False, True]:
        assert monitor.observe("TURN_LEFT", passed) == "IN_PROGRESS"
    assert monitor.observe("TURN_LEFT", False) == runner.DIRECTION_FAILURE
    with pytest.raises(runner.SessionStop):
        monitor.observe("TURN_RIGHT", True)


def test_full_loopback_session_distinguishes_combined_gate_and_saves_only_sanitized_results(tmp_path):
    collect, calls = _capture_recorder()
    replies = ([(200, "PASS")] * 17
               + [(422, "NO_FACE"), (422, "LOW_QUALITY"), (409, "VERSION_MISMATCH")]
               + [(422, "LIVENESS_FAILED")] * 4)
    out = tmp_path / "report.json"
    with local_blackbox(replies=replies) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    report_path=out, eyewear_applicable=False, registered_media={"medium-fixture": "print"},
                                    medium_cases={"print": "medium-fixture"}, run_scope="poc01_with_optional",
                                    include_optional_s4=True, include_optional_s5=True)
    assert report["status"] == "COMPLETED" and report["execution_mode"] == "synthetic_fixture"
    assert report["flow_completed"] is report["results_as_expected"] is True
    assert report["unexpected_count"] == 0 and report["scope_excluded_groups"] == []
    assert list(report["groups"]) == SPEC["groupOrder"]
    assert [call.action for call in calls[:10]] == ["TURN_LEFT"] * 5 + ["TURN_RIGHT"] * 5
    assert calls[10].purpose == "ENROLL"
    assert report["groups"]["S2"]["matches_per_attempt"] == {"x": 6, "n": 6}
    assert report["groups"]["S2"]["cosine_summary"] == {"n": 6, "min": 1.0, "p50": 1.0, "max": 1.0}
    assert report["groups"]["S6"]["service_pass_latency"] == {"n": 17, "p50": 12, "p95": 12, "max": 12}
    medium, = report["groups"]["S5"]["observations"]
    unrun, = report["groups"]["S5"]["not_run"]
    assert medium["attribution"] == "BLACKBOX_COMBINED_GATE_UNATTRIBUTED" and not medium["independent_pad_metric"]
    assert report["groups"]["S5"]["observation_scope"] == "optional_blackbox_preliminary_only"
    assert report["groups"]["S4"][0]["observation_scope"] == "optional_blackbox_preliminary_only"
    assert unrun["status"] == "NOT_RUN_NO_APPROVED_MEDIUM" and not report["independent_pad_evaluated"]
    assert all(request["authorized"] and request["frame_count"] == 6 and request["path"] == ANALYZE
               and request["fields"].keys() == REQUEST.keys() for request in obs["post"])
    assert len(obs["post"]) == 24 and obs["post"][19]["fields"]["policyVersion"] != VERSIONS["policyVersion"]
    assert (HEALTH, False) in obs["get"] and (READY, True) in obs["get"]
    raw = out.read_bytes()
    assert all(word not in raw for word in [b'"embedding"', TOKEN.encode(), APPROVAL.encode(), b"fixture-request"])
    assert json.loads(raw) == report


def test_s5_explicitly_refuses_unregistered_medium_id():
    collect, calls = _capture_recorder()
    with local_blackbox() as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    medium_cases={"print": "medium-missing"}, registered_media={},
                                    run_scope="poc01_with_optional", include_optional_s5=True)
    assert report["status"] == "STOPPED_MEDIUM_NOT_REGISTERED"
    assert not calls and obs == {"post": [], "get": []}


@pytest.mark.parametrize("forced", [
    (302, b"", {"Location": "http://127.0.0.1:1/must-not-follow"}),
    (200, b" " * 16385), (422, b" " * 8193),
])
def test_oversized_replies_and_redirects_fail_closed(forced):
    jpeg = capture.encode_frame_jpeg(np.zeros((10, 16, 3), dtype=np.uint8))
    with local_blackbox(forced=forced) as (client, obs):
        with pytest.raises((contract.ContractViolationError, contract.TransportError)) as exc:
            client.analyze([jpeg] * 6, purpose="LOGIN", expected_action="TURN_LEFT")
    assert len(obs["post"]) == 1 and "must-not-follow" not in str(exc.value)


def test_frozen_spec_has_checkout_line_ending_rule():
    attributes = runner.SPEC_PATH.with_name(".gitattributes")
    assert set(attributes.read_bytes().splitlines()) >= {b"spec_v1.json text eol=lf", b"spec_v2.json text eol=lf"}


def test_spec_tampering_cannot_weaken_preregistered_controls(tmp_path):
    changed = deepcopy(SPEC)
    changed["groups"]["S1"]["minimumPassesPerDirection"] = 1
    alternate = tmp_path / "changed.json"
    alternate.write_text(json.dumps(changed), encoding="utf-8")
    with pytest.raises(runner.SessionStop, match="SPEC_INTEGRITY_MISMATCH"):
        runner.load_spec(alternate)


@pytest.mark.parametrize("missing", [False, True])
def test_history_integrity_is_checked_even_with_valid_v2(tmp_path, monkeypatch, missing):
    history = tmp_path / "spec_v1.json"
    if not missing:
        history.write_bytes(b"{}")
    monkeypatch.setattr(runner, "SPEC_V1_PATH", history)
    code = "SPEC_V1_UNAVAILABLE" if missing else "SPEC_V1_INTEGRITY_MISMATCH"
    with pytest.raises(runner.SessionStop, match=code):
        runner.load_spec()


@pytest.mark.parametrize("below,rejected", [(6, 0), (0, 6), (3, 3)])
def test_s2_misses_are_unexpected_after_completing_the_flow(below, rejected):
    collect, calls = _capture_recorder()
    replies = [(200, "PASS")] * 11 + [(200, "ORTHOGONAL")] * below + [(422, "LOW_QUALITY")] * rejected
    with local_blackbox(replies=replies) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    run_scope="s0_s1_s2", eyewear_applicable=False)
    assert report["status"] == "COMPLETED_WITH_UNEXPECTED_RESULTS"
    assert report["flow_completed"] is True and report["results_as_expected"] is False
    counts = report["unexpected_summary"]
    assert counts["s2_below_candidate_threshold"] == below and counts["s2_genuine_rejected"] == rejected
    assert report["unexpected_count"] == sum(counts.values()) == 6
    rows = report["groups"]["S2"]["login_trials"]
    assert all(row["expected"] is False for row in rows)
    assert [(row["outcome"], row["cosine"]) for row in rows] == (
        [("BELOW_CANDIDATE_THRESHOLD", 0.0)] * below + [("GENUINE_REJECTED", None)] * rejected
    )
    assert len(calls) == len(obs["post"]) == 17


@pytest.mark.parametrize("code", ["NO_FACE", "LIVENESS_FAILED"])
def test_s3_different_422_is_recorded_but_does_not_stop(code):
    collect, calls = _capture_recorder()
    replies = [(200, "PASS")] * 17 + [(422, "NO_FACE"), (422, code), (409, "VERSION_MISMATCH")]
    with local_blackbox(replies=replies) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    run_scope="poc01_core", eyewear_applicable=False)
    assert len(calls) == len(obs["post"]) == 20 and calls[-1].case == "version_mismatch"
    assert report["status"] == "COMPLETED_WITH_UNEXPECTED_RESULTS"
    assert report["flow_completed"] is True and report["security_gate_failed"] is report["results_as_expected"] is False
    assert report["unexpected_summary"]["s3_visual_code_diff"] == report["unexpected_count"] == 1
    row = report["groups"]["S3"][1]
    assert row["still_rejected"] is True and row["security_gate_failed"] is row["expected"] is False
    assert row["outcome"] == "VISUAL_REJECT_CODE_DIFF" and row["error_code"] == code


def test_s3_version_case_with_a_different_rejection_counts_as_unexpected():
    collect, calls = _capture_recorder()
    replies = [(200, "PASS")] * 17 + [(422, "NO_FACE"), (422, "LOW_QUALITY"), (422, "NO_FACE")]
    with local_blackbox(replies=replies) as (client, _):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    run_scope="poc01_core", eyewear_applicable=False)
    assert report["status"] == "COMPLETED_WITH_UNEXPECTED_RESULTS"
    assert report["unexpected_summary"]["s3_other_rejection_diff"] == 1
    assert report["unexpected_summary"]["s3_visual_code_diff"] == 0
    row = report["groups"]["S3"][-1]
    assert row["still_rejected"] and not row["security_gate_failed"] and not row["expected"]
    assert row["outcome"] == "OTHER_REJECTION_DIFF" and calls[-1].case == "version_mismatch"


@pytest.mark.parametrize("target,extra,last_case,counter", [
    ("S3", [], "no_face", "s3_unexpected_pass"),
    ("S4", [(422, "NO_FACE"), (422, "LOW_QUALITY"), (409, "VERSION_MISMATCH")], "static", "s4_unexpected_result"),
    ("S5", [(422, "NO_FACE"), (422, "LOW_QUALITY"), (409, "VERSION_MISMATCH")] + [(422, "LIVENESS_FAILED")] * 3,
     "print", "s5_unexpected_pass"),
])
def test_unexpected_pass_in_each_reject_group_stops_all_following_trials(tmp_path, target, extra, last_case, counter):
    collect, calls = _capture_recorder()
    replies = [(200, "PASS")] * 17 + extra + [(200, "PASS")]
    out = tmp_path / "rejected-flow.json"
    with local_blackbox(replies=replies) as (client, obs):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    run_scope="poc01_with_optional", include_optional_s4=True,
                                    include_optional_s5=True, eyewear_applicable=False, report_path=out,
                                    registered_media={"medium-fixture": "print", "medium-another": "screen"},
                                    medium_cases={"print": "medium-fixture", "screen": "medium-another"})
    assert len(calls) == len(obs["post"]) == len(replies) and calls[-1].case == last_case
    assert report["status"] == "STOPPED_UNEXPECTED_PASS_ON_REJECT_CASE" and report["security_gate_failed"] is True
    assert report["flow_completed"] is report["results_as_expected"] is False
    assert report["unexpected_summary"][counter] == report["unexpected_count"] == 1
    assert list(report["groups"])[-1] == target
    rows = report["groups"][target]
    row = (rows["observations"] if target == "S5" else rows)[-1]
    assert row["http_status"] == 200 and row["outcome"] == "UNEXPECTED_PASS"
    assert row["still_rejected"] is row["expected"] is False and row["security_gate_failed"] is True
    raw = out.read_bytes()
    assert json.loads(raw) == report and b"embedding" not in raw and TOKEN.encode() not in raw


@pytest.mark.parametrize("scope,s4,s5,included", [
    ("s0_s1", False, False, ["S0", "S1", "S6"]),
    ("s0_s1_s2", False, False, ["S0", "S1", "S2", "S6"]),
    ("poc01_core", False, False, ["S0", "S1", "S2", "S3", "S6"]),
    ("poc01_with_optional", False, False, ["S0", "S1", "S2", "S3", "S6"]),
    ("poc01_with_optional", True, False, ["S0", "S1", "S2", "S3", "S4", "S6"]),
    ("poc01_with_optional", False, True, ["S0", "S1", "S2", "S3", "S5", "S6"]),
])
def test_scope_matches_actual_groups_and_excluded_groups(scope, s4, s5, included):
    collect, calls = _capture_recorder()
    replies = [(200, "PASS")] * 17 + [(422, "NO_FACE"), (422, "LOW_QUALITY"), (409, "VERSION_MISMATCH")]
    replies += [(422, "LIVENESS_FAILED")] * 3
    with local_blackbox(replies=replies) as (client, _):
        report = runner.run_session(client, collect, confirmation_id=APPROVAL, confirm=lambda: True,
                                    run_scope=scope, include_optional_s4=s4, include_optional_s5=s5,
                                    eyewear_applicable=False)
    assert report["status"] == "COMPLETED" and list(report["groups"]) == included
    assert report["scope_excluded_groups"] == [group for group in SPEC["groupOrder"] if group not in included]
    assert [item.group for item in calls[:10]] == ["S1"] * 10


def test_capture_geometry_report_uses_monotonic_timing_and_does_not_print_frames(monkeypatch):
    values = iter([10, 10.25, 10.75, 11.25, 11.75, 12.25, 12.75, 13.0])
    monkeypatch.setattr(capture.time, "monotonic", lambda: next(values))
    controller = capture.InteractiveCaptureController(FakeFrames())
    controller.start_preview()
    controller.confirm_start_capture()
    for _ in range(6):
        controller.capture_next()
    sequence = controller.take_capture()
    assert sequence.capture_duration_ms == 3000 and sequence.frame_intervals_ms == (500,) * 5
    assert len(sequence.frames) == 6 and "frames=" not in repr(sequence)
    controller.close()


def test_s6_keeps_capture_and_two_pass_latency_populations_separate():
    collect, _ = _capture_recorder()
    sequence_count = 0

    def collect_with_two_formats(trial):
        nonlocal sequence_count
        frames = collect(trial)
        sequence_count += 1
        if sequence_count == 2:
            return frames
        return capture.CapturedSequence(frames, float(2000 + 100 * sequence_count), (10., 20., 30., 40., 50.))

    with local_blackbox(replies=[(422, "NO_FACE")]) as (client, _):
        report = runner.run_session(client, collect_with_two_formats, confirmation_id=APPROVAL, confirm=lambda: True)
    rows = report["groups"]["S1"]["trials"]
    assert rows[0]["frame_intervals_ms"] == [10., 20., 30., 40., 50.]
    assert rows[1]["frame_intervals_ms"] is rows[1]["capture_duration_ms"] is None
    s6 = report["groups"]["S6"]
    assert s6["capture_duration_ms"] == {"n": 9, "min": 2100., "p50": 2600., "p95": 3000., "max": 3000.}
    assert s6["frame_interval_ms"] == {"n": 45, "min": 10., "p50": 30., "p95": 50., "max": 50.}
    assert s6["http_pass_latency"]["n"] == s6["service_pass_latency"]["n"] == 9
    assert s6["service_pass_latency"]["max"] == 12 and "min" not in s6["http_pass_latency"]
    contract.assert_sanitized_report(report, [TOKEN])


@pytest.mark.parametrize("env_provided", [True, False])
@pytest.mark.parametrize("session_fails", [True, False])
def test_interactive_token_one_shot_default_scope_and_closes_client(tmp_path, monkeypatch, env_provided, session_fails):
    clients = []
    prompts = []
    monkeypatch.setattr(runner, "_confirm_in_person", lambda: True)
    if env_provided:
        monkeypatch.setenv(runner.TOKEN_ENV, TOKEN)
    else:
        monkeypatch.delenv(runner.TOKEN_ENV, raising=False)

    def getpass(prompt):
        prompts.append(prompt)
        return TOKEN

    def local_session(client, capture_trial, **kwargs):
        assert runner.TOKEN_ENV not in os.environ and client.secret_tokens == (TOKEN,)
        assert kwargs["run_scope"] == "s0_s1" and not kwargs["include_optional_s4"] and not kwargs["include_optional_s5"]
        clients.append(client)
        if session_fails:
            raise runner.SessionStop("STOPPED_TEST")
        return {"status": "COMPLETED"}

    monkeypatch.setattr(runner.getpass, "getpass", getpass)
    monkeypatch.setattr(runner, "run_session", local_session)
    kwargs = {"report_path": tmp_path / "report.json"}
    if session_fails:
        with pytest.raises(runner.SessionStop, match="STOPPED_TEST"):
            runner.run_interactive_session(APPROVAL, **kwargs)
    else:
        assert runner.run_interactive_session(APPROVAL, **kwargs)["status"] == "COMPLETED"
    assert len(prompts) == (0 if env_provided else 1) and runner.TOKEN_ENV not in os.environ
    client, = clients
    assert client.secret_tokens == ()
    with pytest.raises(contract.ContractViolationError, match="SELF_TEST_CLIENT_CLOSED"):
        client.health_check()


def test_interactive_does_not_allow_getpass_echo_fallback(tmp_path, monkeypatch):
    monkeypatch.delenv(runner.TOKEN_ENV, raising=False)
    monkeypatch.setattr(runner, "_confirm_in_person", lambda: True)

    def unsafe_fallback(_):
        warnings.warn("echo fallback", runner.getpass.GetPassWarning)
        pytest.fail("echo fallback was not intercepted")

    monkeypatch.setattr(runner.getpass, "getpass", unsafe_fallback)
    out = tmp_path / "stopped.json"
    report = runner.run_interactive_session(APPROVAL, report_path=out)
    assert report["status"] == "STOPPED_TOKEN_INPUT_UNAVAILABLE"
    assert report["flow_completed"] is report["results_as_expected"] is False
    assert json.loads(out.read_bytes()) == report
