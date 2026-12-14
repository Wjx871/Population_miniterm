"""Offline coverage for the trusted selector and the identity same-frame boundary."""

import json
from unittest.mock import Mock

from fastapi.testclient import TestClient
import pytest

from test_p2_d4_diagnostics import GOOD, HEADERS, TOKEN, UNIT, Detector, Pad, Recognizer, made_face, statuses
from test_p2_e_liveness_console import B1, B2, B3, LIVENESS, multipart as liveness_multipart
from test_p2_f_identity_console import (
    ROOT, SESSION, VERSIONS, assert_identity, checked, install, multipart, post, status,
)
from tools.p2_d4_diagnostics import diag_server, identity_matcher
from tools.p2_d4_diagnostics.diag_server import (
    DIAGNOSTIC_RULE_POSE_DIAGNOSTIC as POSE,
    DIAGNOSTIC_RULE_STRICT as STRICT,
    _fixture_evaluator,
    create_app,
)
from tools.p2_d4_diagnostics.diagnostic_evaluator import DiagnosticEvaluator
from tools.p2_d4_diagnostics.identity_matcher import TemporaryTemplateStore


HEALTH = "/diag/v1/health"
RULE_KEY = "diagnosticRuleVersion"
RULE_ENV = "FACE_DIAG_RULE_VERSION"
RULE_FLAG = "--diagnostic-rule-version"
SWAPPED = (0.0, 1.0) + (0.0,) * 126


def comparison_upload(operation, *, axis, **kwargs):
    files = multipart(operation, **kwargs)
    for index, (name, part) in enumerate(files):
        if name == "clientSummary":
            rows = json.loads(part[1])
            for row in rows:
                if row["stageClass"] == "TARGET_TURN":
                    if axis in {"stage", "both"}:
                        row["stageClass"] = "INTERMEDIATE"
                    if axis in {"direction", "both"}:
                        row["rawPose"]["yaw"] = -25
            files[index] = (name, (None, json.dumps(rows)))
    return files


@pytest.mark.parametrize("rule", [STRICT, POSE])
@pytest.mark.parametrize("axis", ["stage", "direction", "both"])
def test_pose_rule_enrolls_and_compares_actual_templates_only_in_opt_in_mode(rule, axis, monkeypatch):
    comparisons = []
    original_compare = identity_matcher.compare_embeddings

    def trace(reference, candidate):
        result = original_compare(reference, candidate)
        comparisons.append(result)
        return result

    monkeypatch.setattr(identity_matcher, "compare_embeddings", trace)
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True, diagnostic_rule_version=rule)) as client:
        assert checked(client.get(HEALTH, headers=HEADERS)) == {
            "status": "UP", "mode": "SYNTHETIC_FIXTURE", RULE_KEY: rule,
        }

        def evaluate(operation, outcome, *, subject="A", replace="false"):
            response = checked(client.post(ROOT + "/" + operation, headers=HEADERS, files=comparison_upload(
                operation, axis=axis, subject=subject, replace=replace, count=6,
            )))
            assert_identity(response, outcome, complete=True, compared=outcome in {"MATCH", "NO_MATCH"})
            assert response[RULE_KEY] == rule
            assert statuses(response) == ["PASS"] * 5
            frames = response["sameFrameComparison"]["frames"]
            assert len(frames) == 6
            assert all(row["faceCountMatches"] is True and row["clientFaceCount"] == row["serviceFaceCount"] == 1
                       for row in frames)
            assert any(row["stageClassMatches"] is False for row in frames) == (axis in {"stage", "both"})
            assert any(row["directionSignMatches"] is False for row in frames) == (axis in {"direction", "both"})
            return response

        if rule == STRICT:
            first = evaluate("enroll", "UNKNOWN_RESULT")
            assert first["failureCategory"] == "SAME_FRAME_DISAGREEMENT"
            assert status(client) == {"status": "NO_TEMPLATE"}
            original_id = post(client, "enroll")["templateId"]
            replacement = evaluate("enroll", "UNKNOWN_RESULT", subject="B", replace="true")
            rejected = evaluate("verify", "UNKNOWN_RESULT")
            for response in (replacement, rejected):
                assert response["failureCategory"] == "SAME_FRAME_DISAGREEMENT"
                assert response["templateId"] is None
            assert status(client)["templateId"] == original_id
            assert not comparisons
        else:
            enrolled = evaluate("enroll", "ENROLL_SUCCESS")
            template_id = enrolled["templateId"]
            assert status(client)["templateId"] == template_id
            assert status(client)["versions"] == VERSIONS
            assert evaluate("verify", "MATCH")["templateId"] == template_id
            assert evaluate("verify", "NO_MATCH", subject="B")["templateId"] == template_id
            assert comparisons == ["MATCH", "NO_MATCH"]
            replacement = evaluate("enroll", "ENROLL_SUCCESS", subject="B", replace="true")["templateId"]
            assert replacement not in (None, template_id)
            assert status(client)["templateId"] == replacement
            assert evaluate("verify", "MATCH", subject="B")["templateId"] == replacement
            assert checked(client.post(ROOT + "/clear", json={"sessionId": SESSION}, headers=HEADERS)) == {
                "status": "NO_TEMPLATE",
            }
            missing = post(client, "verify")
            assert_identity(missing, "NO_TEMPLATE")
            assert missing[RULE_KEY] == rule and comparisons == ["MATCH", "NO_MATCH", "MATCH"]


@pytest.mark.parametrize(("test_type", "action", "count", "summary"), [
    (B1, "TURN_LEFT", 6, "FRONTAL"),
    (B2, "NONE", 3, "FRONTAL"),
    (B3, "TURN_LEFT", 6, "FRONTAL"),
])
def test_scoped_liveness_reports_rule_without_changing_gates(test_type, action, count, summary):
    receipts = []
    for rule in (STRICT, POSE):
        with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True, diagnostic_rule_version=rule)) as client:
            receipt = checked(client.post(
                LIVENESS, files=liveness_multipart(test_type, action, count, summary=summary), headers=HEADERS,
            ))
            assert receipt.pop(RULE_KEY) == rule
            rejected = checked(client.post(
                LIVENESS, files=liveness_multipart(test_type, "bad-action", count), headers=HEADERS,
            ), code=400)
            assert rejected[RULE_KEY] == rule
            assert rejected["versions"] == receipt["versions"] == VERSIONS
            receipts.append(receipt)
    assert receipts[0] == receipts[1]


@pytest.mark.parametrize("invalid", [None, "", "unknown", True])
def test_create_app_rejects_unknown_rule(invalid):
    with pytest.raises(ValueError, match="^DIAG_RULE_VERSION_INVALID$"):
        create_app(TOKEN, _fixture_evaluator, fixture=True, diagnostic_rule_version=invalid)


@pytest.mark.parametrize(("env", "cli", "expected"), [
    (None, [], STRICT),
    (POSE, [], POSE),
    (None, [POSE], POSE),
    (POSE, [POSE], POSE),
    (STRICT, [POSE], None),
    (None, [STRICT, POSE], None),
    (None, ["unknown"], None),
    ("", [], None),
    ("unknown", [], None),
])
def test_cli_uses_only_consistent_trusted_selection(env, cli, expected, monkeypatch, capsys):
    monkeypatch.setenv("FACE_DIAG_TOKEN", TOKEN)
    if env is None:
        monkeypatch.delenv(RULE_ENV, raising=False)
    else:
        monkeypatch.setenv(RULE_ENV, env)
    starts = []

    class LocalServerProbe:
        started = True

        def __init__(self, config):
            self.app = config.app

        def run(self, *, sockets):
            assert sockets[0].getsockname()[0] == "127.0.0.1"
            with TestClient(self.app) as client:
                starts.append(checked(client.get(HEALTH, headers=HEADERS))[RULE_KEY])

    monkeypatch.setattr(diag_server.uvicorn, "Server", LocalServerProbe)
    args = ["--port", "0", *(part for value in cli for part in (RULE_FLAG, value))]
    if expected is None:
        monkeypatch.setattr(diag_server, "_isolated_evaluator", lambda: pytest.fail("loaded before rule validation"))
        assert diag_server.main(args) == 1
        assert capsys.readouterr().err == "DIAG_START_FAILED\n"
        assert not starts
    else:
        assert diag_server.main(args + ["--synthetic-fixture"]) == 0
        assert starts == [expected]


def test_cli_configures_diagnostic_http_keep_alive(monkeypatch):
    monkeypatch.setenv("FACE_DIAG_TOKEN", TOKEN)
    monkeypatch.delenv(RULE_ENV, raising=False)
    server = Mock(started=True)
    server_factory = Mock(return_value=server)
    monkeypatch.setattr(diag_server.uvicorn, "Server", server_factory)

    assert diag_server.main(["--port", "0", "--synthetic-fixture"]) == 0
    server_factory.assert_called_once()
    server.run.assert_called_once()
    config = server_factory.call_args.args[0]
    assert config.timeout_keep_alive == 10
    assert config.backlog == 8
    assert config.host == "127.0.0.1"
    assert config.http == "h11" and config.ws == "none"
    assert not config.access_log and not config.proxy_headers and not config.server_header


def test_http_input_cannot_switch_default_rule(monkeypatch):
    monkeypatch.setenv(RULE_ENV, POSE)
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True)) as client:
        assert client.get(HEALTH).status_code == 401
        assert client.get(HEALTH, headers=HEADERS).json()[RULE_KEY] == STRICT
        url = ROOT + "/enroll"
        files = comparison_upload("enroll", axis="both")
        injected_header = {**HEADERS, "X-Face-Diag-Rule-Version": POSE}
        header_response = checked(client.post(url, files=files, headers=injected_header))
        assert header_response[RULE_KEY] == STRICT
        assert_identity(header_response, "UNKNOWN_RESULT", complete=True)
        assert header_response["failureCategory"] == "SAME_FRAME_DISAGREEMENT"
        query_response = checked(client.post(url, files=files, params={RULE_KEY: POSE}, headers=HEADERS), code=400)
        assert query_response[RULE_KEY] == STRICT
        part_response = checked(client.post(url, files=files + [(RULE_KEY, (None, POSE))], headers=HEADERS), code=400)
        assert part_response[RULE_KEY] == STRICT
        assert status(client) == {"status": "NO_TEMPLATE"}


@pytest.mark.parametrize("rule", [STRICT, POSE])
@pytest.mark.parametrize(("mutate", "category"), [
    (lambda report, rows: report.pop("sameFrameComparison"), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: report.update(sameFrameComparison=None), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: report["sameFrameComparison"].update(frames=tuple(rows)), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows.clear(), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows.pop(), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows.reverse(), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[2].update(frameIndex=1), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(frameIndex=True), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(clientFaceCount=True), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].pop("serviceFaceCount"), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(faceCountMatches=1), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(serviceFaceCount=0), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(directionSignMatches=None), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(stageClassMatches="false"), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].pop("stageClassMatches"), "UPSTREAM_PROTOCOL_ERROR"),
    (lambda report, rows: rows[1].update(faceCountMatches=False, serviceFaceCount=2), "SAME_FRAME_DISAGREEMENT"),
    (lambda report, rows: rows[1].update(clientFaceCount=2, serviceFaceCount=2), "SAME_FRAME_DISAGREEMENT"),
], ids=[
    "missing-comparison", "null-comparison", "non-list", "empty", "short", "out-of-order", "duplicate",
    "bool-index", "bool-count", "missing-count", "numeric-face-flag", "contradictory-face-flag", "null-direction", "string-stage",
    "missing-stage", "face-count-mismatch", "matching-multiple-faces",
])
def test_ineligible_comparison_never_replaces_or_compares(rule, mutate, category, monkeypatch):
    store = TemporaryTemplateStore()
    template_id = install(store)["templateId"]
    original = diag_server._identity_analysis

    def bad_comparison(*args, **kwargs):
        report, chosen = original(*args, **kwargs)
        assert chosen is not None
        mutate(report, report["sameFrameComparison"]["frames"])
        return report, chosen

    monkeypatch.setattr(diag_server, "_identity_analysis", bad_comparison)
    monkeypatch.setattr(store, "enroll", lambda *_: pytest.fail("ineligible vector enrolled"))
    monkeypatch.setattr(store, "verify", lambda *_: pytest.fail("ineligible vector compared"))
    with TestClient(create_app(TOKEN, _fixture_evaluator, fixture=True,
                               diagnostic_rule_version=rule, template_store=store)) as client:
        for operation in ("enroll", "verify"):
            protocol_error = category == "UPSTREAM_PROTOCOL_ERROR"
            report = post(client, operation, subject="B", replace="true", code=500 if protocol_error else 200)
            assert_identity(report, "UNKNOWN_RESULT", complete=not protocol_error)
            assert report["templateId"] is None and report["template"] is None
            assert report["failureCategory"] == category and report[RULE_KEY] == rule
            if protocol_error:
                assert report["publicErrorCode"] == "INTERNAL_ERROR"
                assert report["sameFrameComparison"] is None
        assert status(client)["templateId"] == template_id


@pytest.mark.parametrize(("faces", "vectors", "pad", "action", "code", "category"), [
    (([made_face(), made_face()], GOOD[1], GOOD[2]), (UNIT,) * 3, (True,) * 3,
     "TURN_LEFT", 422, "MULTI_FACE"),
    (([], GOOD[1], GOOD[2]), (UNIT,) * 3, (True,) * 3, "TURN_LEFT", 422, "NO_FACE"),
    (([made_face(score=.3)], GOOD[1], GOOD[2]), (UNIT,) * 3, (True,) * 3, "TURN_LEFT", 422, "LOW_QUALITY"),
    (GOOD, (UNIT,) * 3, (True,) * 3, "TURN_RIGHT", 422, "REVERSE_TURN"),
    ((GOOD[0], GOOD[1], GOOD[1]), (UNIT,) * 3, (True,) * 3, "TURN_LEFT", 422, "ACTION_NOT_COMPLETED"),
    (GOOD, (UNIT, SWAPPED, UNIT), (True,) * 3, "TURN_LEFT", 422, "IDENTITY_CONTINUITY_FAILED"),
    (GOOD, (UNIT,) * 3, (True, False, True), "TURN_LEFT", 422, "PASSIVE_PAD_FAILED"),
    (GOOD, (UNIT, (0.0,) * 128, UNIT), (True,) * 3, "TURN_LEFT", 500, "EMBEDDING_INVALID"),
])
def test_pose_rule_does_not_bypass_frozen_identity_gates(faces, vectors, pad, action, code, category, monkeypatch):
    store = TemporaryTemplateStore()
    template_id = install(store)["templateId"]
    monkeypatch.setattr(store, "enroll", lambda *_: pytest.fail("failed gate enrolled"))
    monkeypatch.setattr(store, "verify", lambda *_: pytest.fail("failed gate compared"))

    def evaluator(_count):
        return DiagnosticEvaluator(Detector(faces), Recognizer(vectors), Pad(pad))

    with TestClient(create_app(TOKEN, evaluator, fixture=True, template_store=store,
                               diagnostic_rule_version=POSE)) as client:
        for operation in ("enroll", "verify"):
            report = checked(client.post(ROOT + "/" + operation, headers=HEADERS, files=comparison_upload(
                operation, axis="both", action=action, replace="true",
            )), code=code)
            assert_identity(report, "LIVENESS_REJECTED" if code == 422 else "SERVICE_UNAVAILABLE")
            assert report["failureCategory"] == category and report[RULE_KEY] == POSE
        assert status(client)["templateId"] == template_id
