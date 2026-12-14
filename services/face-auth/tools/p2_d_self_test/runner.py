"""Run the preregistered P2-D session; command line only verifies the local spec."""

from __future__ import annotations

import argparse
from collections.abc import Callable, Mapping
from dataclasses import dataclass
import getpass
import hashlib
import math
import os
from pathlib import Path
import re
import warnings

from .capture import CapturedSequence, CaptureError, capture_interactively
from .contract import (
    AnalyzeResult, BlackBoxClient, ContractViolationError, TransportError,
    assert_sanitized_report, cosine_similarity, strict_json_loads, write_sanitized_report,
)


SPEC_PATH = Path(__file__).with_name("spec_v2.json")
SPEC_SHA256 = "670b8590e535835a5a1d1a2a2f376bac8bb38c03a722a917b6e284fa93a96bd6"
SPEC_V1_PATH = Path(__file__).with_name("spec_v1.json")
SPEC_V1_SHA256 = "4f31f644d44ebb14e8ce58a424f04a66cecd6cb732d106a8cbd2ea6e3d78c52c"
VERSION_KEYS = ("modelBundleVersion", "preprocessVersion", "policyVersion")
DIRECTION_FAILURE = "STOPPED_DIRECTION_CALIBRATION_FAILURE"
UNEXPECTED_PASS_FAILURE = "STOPPED_UNEXPECTED_PASS_ON_REJECT_CASE"
GATE_PENDING = "PENDING_PRE_CAPTURE_CONFIRMATION"
TOKEN_ENV = "FACE_AUTH_SELF_TEST_TOKEN"
UNEXPECTED_KEYS = (
    "s2_genuine_rejected", "s2_below_candidate_threshold", "s3_visual_code_diff",
    "s3_other_rejection_diff", "s3_unexpected_pass", "s4_unexpected_result", "s5_unexpected_pass",
)


class SessionStop(RuntimeError):
    """A fixed stop code, never the text of a capture or transport exception."""


def load_spec(path: Path = SPEC_PATH) -> tuple[dict, str]:
    try:
        with path.open("rb") as handle:
            raw = handle.read(16385)
    except OSError:
        raise SessionStop("SPEC_UNAVAILABLE") from None
    digest = hashlib.sha256(raw).hexdigest()
    if len(raw) > 16384 or b"\r" in raw or digest != SPEC_SHA256:
        raise SessionStop("SPEC_INTEGRITY_MISMATCH")
    try:
        with SPEC_V1_PATH.open("rb") as handle:
            historical = handle.read(4709)
    except OSError:
        raise SessionStop("SPEC_V1_UNAVAILABLE") from None
    if len(historical) != 4708 or hashlib.sha256(historical).hexdigest() != SPEC_V1_SHA256:
        raise SessionStop("SPEC_V1_INTEGRITY_MISMATCH")
    doc = strict_json_loads(raw)
    if (doc["preCaptureGateStatus"] != GATE_PENDING or doc["schemaVersion"] != 2
            or doc["specId"] != "p2-d-self-test-spec-v2"
            or doc["supersedes"] != {"specId": "p2-d-self-test-spec-v1", "sha256": SPEC_V1_SHA256}):
        raise SessionStop("SPEC_GATE_MISMATCH")
    return doc, digest


def _valid_confirmation(value: str | None) -> bool:
    return (
        isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{7,63}", value) is not None
        and value.lower() not in {"pending-pre-capture-confirmation", "confirmation-needed", "not-approved"}
        and not re.match(r"(?i)^(?:pending|placeholder|default|example|change[-_]?me|replace[-_]?me|todo|your)(?:$|[-_.:])", value)
    )


class DirectionCalibrationMonitor:
    def __init__(self, rule: Mapping):
        self.actions = tuple(rule["actionOrder"])
        self.total = rule["attemptsPerDirection"]
        self.minimum = rule["minimumPassesPerDirection"]
        self.max_misses = rule["maximumConsecutiveNonPasses"]
        self.counts = {action: {"attempts": 0, "passes": 0} for action in self.actions}
        self._action_index = 0
        self._streak = 0
        self.status = "IN_PROGRESS"

    def observe(self, action: str, passed: bool) -> str:
        if self.status != "IN_PROGRESS" or action != self.actions[self._action_index] or type(passed) is not bool:
            raise SessionStop("DIRECTION_SEQUENCE_INVALID")
        row = self.counts[action]
        row["attempts"] += 1
        row["passes"] += int(passed)
        self._streak = 0 if passed else self._streak + 1
        if self._streak > self.max_misses or (row["attempts"] == self.total and row["passes"] < self.minimum):
            self.status = DIRECTION_FAILURE
        elif row["attempts"] == self.total:
            self._action_index += 1
            self._streak = 0
            if self._action_index == len(self.actions):
                self.status = "PASSED"
        return self.status


class GenuineMatchSession:
    """Keep only the current reference, and release it on every exit path."""

    def __init__(self, threshold: float):
        self.threshold = threshold
        self._reference: list | None = None

    def enroll(self, result: AnalyzeResult) -> None:
        if self._reference is not None or result.status != "PASS" or result.embedding is None:
            raise SessionStop("STOPPED_REFERENCE_NOT_ACCEPTED")
        self._reference = result.embedding

    def compare(self, result: AnalyzeResult) -> dict:
        if self._reference is None:
            raise SessionStop("STOPPED_REFERENCE_NOT_ACCEPTED")
        if result.status != "PASS":
            return {"cosine": None, "at_or_above_candidate": None, "expected": False,
                    "outcome": "GENUINE_REJECTED"}
        score = cosine_similarity(self._reference, result.embedding)
        matched = score >= self.threshold
        return {"cosine": score, "at_or_above_candidate": matched, "expected": matched,
                "outcome": "MATCHED_CANDIDATE_THRESHOLD" if matched else "BELOW_CANDIDATE_THRESHOLD"}

    def close(self) -> None:
        self._reference = None


@dataclass(frozen=True)
class Trial:
    group: str
    case: str
    purpose: str = "LOGIN"
    action: str = "TURN_LEFT"
    version_mismatch: bool = False
    medium_id: str | None = None


def _metric(value: list[int | float], names: tuple[str, ...]) -> dict:
    ordered = sorted(value)
    result: dict[str, int | float | None] = {"n": len(ordered)}
    for name in names:
        result[name] = None if not ordered else {
            "min": ordered[0],
            "p50": ordered[math.ceil(len(ordered) * 0.50) - 1],
            "p95": ordered[math.ceil(len(ordered) * 0.95) - 1],
            "max": ordered[-1],
        }[name]
    return result


def _summary(result: AnalyzeResult) -> dict:
    return {"http_status": result.http_status, "status": result.status, "error_code": result.error_code,
            "request_id_echoed": result.request_id_echoed, "elapsed_ms": result.elapsed_ms,
            "http_rtt_ms": result.rtt_ms}


def _registered_medium(medium_id: str | None, registered: Mapping[str, str], kind: str | None = None) -> str:
    if not isinstance(medium_id, str) or re.fullmatch(r"medium-[A-Za-z0-9_-]{1,40}", medium_id) is None:
        raise SessionStop("MEDIUM_NOT_REGISTERED")
    registered_kind = registered.get(medium_id)
    if registered_kind not in {"print", "screen"} or (kind is not None and registered_kind != kind):
        raise SessionStop("MEDIUM_NOT_REGISTERED")
    return medium_id


def blackbox_medium_observation(result: AnalyzeResult, medium_id: str, registered: Mapping[str, str]) -> dict:
    return {"medium_id": _registered_medium(medium_id, registered),
            "observation": "blackbox_combined_gate_only", "attribution": "BLACKBOX_COMBINED_GATE_UNATTRIBUTED",
            "independent_pad_metric": False, **_summary(result)}


def _scope_groups(spec: dict, run_scope: str, include_optional_s4: bool, include_optional_s5: bool) -> list[str]:
    if (type(run_scope) is not str or run_scope not in spec["runScopes"]
            or type(include_optional_s4) is not bool or type(include_optional_s5) is not bool):
        raise SessionStop("STOPPED_INVALID_RUN_SCOPE")
    enabled = {"S4": include_optional_s4, "S5": include_optional_s5}
    if run_scope != "poc01_with_optional" and any(enabled.values()):
        raise SessionStop("STOPPED_INVALID_RUN_SCOPE")
    return [group for group in spec["runScopes"][run_scope] if enabled.get(group, True)]


def _report_start(spec: dict, digest: str, mode: str, scope: str, included: list[str]) -> dict:
    return {"spec_id": spec["specId"], "spec_sha256": digest, "execution_mode": mode,
            "pre_capture_gate_status": spec["preCaptureGateStatus"], **spec["limitations"],
            "run_scope": scope, "scope_excluded_groups": [group for group in spec["groupOrder"] if group not in included],
            "flow_completed": False, "results_as_expected": False, "security_gate_failed": False,
            "unexpected_count": 0, "unexpected_summary": dict.fromkeys(UNEXPECTED_KEYS, 0), "groups": {}}


def _reject_case_summary(
    result: AnalyzeResult, expected: tuple[int, str] | None, *, distinguish_visual_code: bool = False,
) -> dict:
    passed = result.status == "PASS"
    matched = not passed and (expected is None or (result.http_status, result.error_code) == expected)
    if passed:
        outcome = "UNEXPECTED_PASS"
    elif matched:
        outcome = "EXPECTED_REJECTION"
    elif distinguish_visual_code and result.http_status == expected[0] == 422:
        outcome = "VISUAL_REJECT_CODE_DIFF"
    else:
        outcome = "OTHER_REJECTION_DIFF"
    return {"expected": matched, "still_rejected": not passed, "outcome": outcome,
            "security_gate_failed": passed}


def run_session(
    client: BlackBoxClient, capture_trial: Callable[[Trial], CapturedSequence | list[bytes] | None], *,
    confirmation_id: str | None, confirm: Callable[[], bool], report_path: Path | None = None,
    registered_media: Mapping[str, str] | None = None, medium_cases: Mapping[str, str] | None = None,
    eyewear_applicable: bool = True, execution_mode: str = "synthetic_fixture",
    run_scope: str = "s0_s1", include_optional_s4: bool = False, include_optional_s5: bool = False,
) -> dict:
    """Execute the same ordered checks for injected fixtures or a reviewed operator.

    The UI entry point is run_interactive_session; injected fixtures never cause
    camera access. A confirmation ID references external approval and cannot
    substitute for it. Report objects carry no reference or response payload.
    """
    spec, digest = load_spec()
    if execution_mode not in {"synthetic_fixture", "operator_self_test"}:
        raise SessionStop("SESSION_MODE_INVALID")
    groups = spec["groups"]
    included = _scope_groups(spec, run_scope, include_optional_s4, include_optional_s5)
    report = _report_start(spec, digest, execution_mode, run_scope, included)

    def finish() -> dict:
        report["unexpected_count"] = sum(report["unexpected_summary"].values())
        report["results_as_expected"] = report["flow_completed"] and report["unexpected_count"] == 0
        if report["flow_completed"]:
            report["status"] = "COMPLETED" if report["results_as_expected"] else "COMPLETED_WITH_UNEXPECTED_RESULTS"
        assert_sanitized_report(report, client.secret_tokens)
        if report_path is not None:
            write_sanitized_report(report_path, report, client.secret_tokens)
        return report

    if not _valid_confirmation(confirmation_id) or confirm() is not True:
        report["status"] = GATE_PENDING
        return finish()

    report["operator_gate_confirmed"] = True
    records = report["groups"]
    registered = dict(registered_media or {})
    selected = dict(medium_cases or {})
    pass_elapsed_ms: list[int] = []
    pass_rtt_ms: list[float] = []
    capture_durations: list[float] = []
    frame_intervals: list[float] = []
    match = GenuineMatchSession(groups["S2"]["javaCandidateThreshold"])
    unexpected = report["unexpected_summary"]

    def stop_on_unexpected_pass(row: dict, counter: str) -> None:
        if row["security_gate_failed"]:
            unexpected[counter] += 1
            report["security_gate_failed"] = True
            raise SessionStop(UNEXPECTED_PASS_FAILURE)

    def analyze(trial: Trial) -> tuple[AnalyzeResult, dict]:
        captured = capture_trial(trial)
        if captured is None:
            raise SessionStop("STOPPED_OPERATOR_ABORT")
        timed = isinstance(captured, CapturedSequence)
        frames = captured.frames if timed else captured
        if len(frames) != spec["capture"]["targetFrames"]:
            raise SessionStop("STOPPED_CAPTURE_FRAME_COUNT_MISMATCH")
        duration = captured.capture_duration_ms if timed else None
        intervals = captured.frame_intervals_ms if timed else None
        if timed and (len(intervals) != len(frames) - 1 or not all(
            type(value) in (int, float) and math.isfinite(value) and value >= 0
            for value in (duration, *intervals)
        )):
            raise SessionStop("STOPPED_CAPTURE_TIMING_INVALID")
        result = client.analyze(frames, purpose=trial.purpose, expected_action=trial.action,
                                version_mismatch=trial.version_mismatch)
        if timed:
            capture_durations.append(duration)
            frame_intervals.extend(intervals)
        if result.status == "PASS":
            pass_elapsed_ms.append(result.elapsed_ms)
            pass_rtt_ms.append(result.rtt_ms)
        return result, {**_summary(result), "capture_duration_ms": duration,
                        "frame_intervals_ms": list(intervals) if timed else None}

    def run_genuine() -> None:
        genuine = {"candidate_threshold": match.threshold, "login_trials": [], "not_run": []}
        records["S2"] = genuine
        result, row = analyze(Trial("S2", "reference", purpose="ENROLL"))
        genuine["reference"] = row
        match.enroll(result)
        del result
        try:
            for scenario in groups["S2"]["loginScenarios"]:
                if scenario.get("allowNotApplicableBeforeCapture") and not eyewear_applicable:
                    genuine["not_run"].append({"case": scenario["id"], "reason": "NOT_APPLICABLE_PREDECLARED"})
                    continue
                for attempt in range(1, scenario["attempts"] + 1):
                    result, row = analyze(Trial("S2", scenario["id"], action="TURN_LEFT" if attempt == 1 else "TURN_RIGHT"))
                    verdict = match.compare(result)
                    genuine["login_trials"].append({"case": scenario["id"], "attempt": attempt, **row, **verdict})
                    if verdict["outcome"] == "GENUINE_REJECTED":
                        unexpected["s2_genuine_rejected"] += 1
                    elif verdict["outcome"] == "BELOW_CANDIDATE_THRESHOLD":
                        unexpected["s2_below_candidate_threshold"] += 1
                    del result
        finally:
            match.close()
        login_rows = genuine["login_trials"]
        scores = [row["cosine"] for row in login_rows if row["cosine"] is not None]
        genuine["cosine_summary"] = _metric(scores, ("min", "p50", "max"))
        genuine["login_passes"] = {"x": len(scores), "n": len(login_rows)}
        matches = sum(row["at_or_above_candidate"] is True for row in login_rows)
        genuine["matches_per_attempt"] = {"x": matches, "n": len(login_rows)}
        genuine["matches_per_score"] = {"x": matches, "n": len(scores)}

    def run_quality() -> None:
        quality = records["S3"] = []
        for case in groups["S3"]["cases"]:
            case_id = case["id"]
            medium_id = selected.get(case_id)
            if case.get("registeredMediumRequired") and medium_id is None:
                quality.append({"case": case_id, "status": "NOT_RUN_NO_APPROVED_MEDIUM"})
                continue
            result, summary = analyze(Trial("S3", case_id, version_mismatch=case_id == "version_mismatch",
                                            medium_id=medium_id))
            expected = (case["httpStatus"], case["errorCode"])
            row = {"case": case_id, **summary, **_reject_case_summary(result, expected, distinguish_visual_code=True)}
            if medium_id is not None:
                row["medium_id"] = medium_id
            quality.append(row)
            del result
            stop_on_unexpected_pass(row, "s3_unexpected_pass")
            if not row["expected"]:
                counter = "s3_visual_code_diff" if row["outcome"] == "VISUAL_REJECT_CODE_DIFF" else "s3_other_rejection_diff"
                unexpected[counter] += 1

    def run_active() -> None:
        active = records["S4"] = []
        for case_id in groups["S4"]["cases"]:
            result, summary = analyze(Trial("S4", case_id))
            expected = (groups["S4"]["httpStatus"], groups["S4"]["errorCode"])
            row = {"case": case_id, "observation_scope": groups["S4"]["observation_scope"], **summary,
                   **_reject_case_summary(result, expected)}
            active.append(row)
            del result
            stop_on_unexpected_pass(row, "s4_unexpected_result")
            if not row["expected"]:
                unexpected["s4_unexpected_result"] += 1

    def run_media() -> None:
        medium = records["S5"] = {"observations": [], "not_run": [], "independent_pad_metric": False,
                                  "observation_scope": groups["S5"]["observation_scope"]}
        for kind in groups["S5"]["cases"]:
            if kind not in selected:
                medium["not_run"].append({"case": kind, "status": "NOT_RUN_NO_APPROVED_MEDIUM"})
                continue
            medium_id = _registered_medium(selected[kind], registered, kind)
            result, summary = analyze(Trial("S5", kind, medium_id=medium_id))
            row = {"case": kind, **blackbox_medium_observation(result, medium_id, registered), **summary,
                   **_reject_case_summary(result, None)}
            medium["observations"].append(row)
            del result
            stop_on_unexpected_pass(row, "s5_unexpected_pass")

    try:
        if not selected.keys() <= {"multiple_faces", "print", "screen"}:
            raise SessionStop("STOPPED_MEDIUM_CASE_UNKNOWN")
        for case, identifier in selected.items():
            if ("S3" in included and case == "multiple_faces") or ("S5" in included and case != "multiple_faces"):
                _registered_medium(identifier, registered, None if case == "multiple_faces" else case)
        try:
            records["S0"] = {"status": "PASSED", **client.health_check()}
        except (ContractViolationError, TransportError):
            records["S0"] = {"status": "FAILED"}
            raise SessionStop("STOPPED_S0_CHECK_FAILED") from None

        calibration = DirectionCalibrationMonitor(groups["S1"])
        direction = {"status": calibration.status, "counts": calibration.counts, "trials": [],
                     "failure_scope": groups["S1"]["failure_scope"]}
        records["S1"] = direction
        for action in calibration.actions:
            for attempt in range(1, calibration.total + 1):
                result, row = analyze(Trial("S1", "direction", action=action))
                direction["trials"].append({"action": action, "attempt": attempt, **row})
                direction["status"] = calibration.observe(action, result.status == "PASS")
                del result
                if direction["status"] == DIRECTION_FAILURE:
                    raise SessionStop(DIRECTION_FAILURE)
        if calibration.status != "PASSED":
            raise SessionStop(DIRECTION_FAILURE)

        if "S2" in included:
            run_genuine()
        if "S3" in included:
            run_quality()
        if "S4" in included:
            run_active()
        if "S5" in included:
            run_media()
    except SessionStop as error:
        code = str(error)
        report["status"] = code if code.startswith("STOPPED_") else f"STOPPED_{code}"
    except (CaptureError, ContractViolationError, TransportError):
        report["status"] = "STOPPED_CAPTURE_OR_PROTOCOL_FAILURE"
    except KeyboardInterrupt:
        report["status"] = "STOPPED_OPERATOR_ABORT"
    else:
        with_min = ("min", "p50", "p95", "max")
        pass_latency = ("p50", "p95", "max")
        records["S6"] = {"capture_duration_ms": _metric(capture_durations, with_min),
                         "frame_interval_ms": _metric(frame_intervals, with_min),
                         "http_pass_latency": _metric(pass_rtt_ms, pass_latency),
                         "service_pass_latency": _metric(pass_elapsed_ms, pass_latency),
                         "no_persistence_audit": [{"check": item, "status": "PENDING_MANUAL_INSPECTION"}
                                                  for item in groups["S6"]["manualAudit"]]}
        report["flow_completed"] = True
    finally:
        match.close()
    return finish()


def _confirm_in_person() -> bool:
    import tkinter as tk
    from tkinter import messagebox

    root = tk.Tk()
    try:
        root.withdraw()
        return messagebox.askyesno(
            "本人自测启用确认",
            "我已取得本次本人自测与传输路径的书面放行，现场无其他人出镜。是否继续？",
            parent=root,
        )
    finally:
        root.destroy()


_STAGE_INSTRUCTIONS = {
    "no_face": ("不入镜", "保持无人脸", "保持无人脸"),
    "low_quality": ("按批准方案降低质量", "维持较低质量", "保持原状"),
    "static": ("正脸", "不要转头", "保持正脸"),
    "opposite_direction": ("正脸", "转向提示的相反方向", "回正"),
    "no_return": ("正脸", "按提示物理方向转头", "保持转头，不回正"),
    "print": ("使用单列获批的本人介质", "保持批准的试验状态", "保持批准的试验状态"),
    "screen": ("使用单列获批的本人介质", "保持批准的试验状态", "保持批准的试验状态"),
}
_OPERATOR_SETUP = {
    "normal_light": "使用正常光照",
    "dim_light": "调整为偏暗环境",
    "side_light": "调整为侧光环境",
    "eyewear_change": "按获批方案改变佩戴眼镜状态",
    "multiple_faces": "仅可加入本次单列获批的本人介质，不得增加第二人",
}


def run_interactive_session(
    confirmation_id: str, *, report_path: Path, host: str = "127.0.0.1", port: int = 18870,
    registered_media: Mapping[str, str] | None = None, medium_cases: Mapping[str, str] | None = None,
    eyewear_applicable: bool = True,
    run_scope: str = "s0_s1", include_optional_s4: bool = False, include_optional_s5: bool = False,
) -> dict:
    """Operator-only Python entry; caller must have separate written admission."""
    token = os.environ.pop(TOKEN_ENV, None)
    client = None

    def prompt(trial: Trial) -> CapturedSequence | None:
        setup = _OPERATOR_SETUP.get(trial.case, trial.case)
        return capture_interactively(title=f"{trial.group} · {setup} · {trial.action}",
                                     action=trial.action, stage_instructions=_STAGE_INSTRUCTIONS.get(trial.case),
                                     authorized=True)

    try:
        spec, digest = load_spec()
        included = _scope_groups(spec, run_scope, include_optional_s4, include_optional_s5)

        def stopped_before_capture(status: str) -> dict:
            report = _report_start(spec, digest, "operator_self_test", run_scope, included)
            report["status"] = status
            write_sanitized_report(report_path, report, (token,) if token else ())
            return report

        if not _valid_confirmation(confirmation_id) or _confirm_in_person() is not True:
            return stopped_before_capture(GATE_PENDING)
        if token is None:
            try:
                with warnings.catch_warnings():
                    # Never use getpass's echoed fallback when the terminal cannot hide input.
                    warnings.simplefilter("error", getpass.GetPassWarning)
                    token = getpass.getpass("Private service token (input hidden): ")
            except (EOFError, OSError, KeyboardInterrupt, getpass.GetPassWarning):
                return stopped_before_capture("STOPPED_TOKEN_INPUT_UNAVAILABLE")
        try:
            client = BlackBoxClient({key: spec["protocol"][key] for key in VERSION_KEYS},
                                    host=host, port=port, internal_token=token)
        except ContractViolationError:
            return stopped_before_capture("STOPPED_CLIENT_CONFIGURATION_INVALID")
        token = None
        return run_session(client, prompt, confirmation_id=confirmation_id, confirm=lambda: True,
                           report_path=report_path, registered_media=registered_media, medium_cases=medium_cases,
                           eyewear_applicable=eyewear_applicable, execution_mode="operator_self_test",
                           run_scope=run_scope, include_optional_s4=include_optional_s4,
                           include_optional_s5=include_optional_s5)
    finally:
        if client is not None:
            client.close()
        token = None  # Drop references; this does not erase immutable Python string copies.


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-spec", action="store_true", required=True)
    parser.parse_args(argv)
    try:
        spec, digest = load_spec()
    except (SessionStop, ContractViolationError):
        print("SPEC_VERIFICATION_FAILED")
        return 1
    print(f"{spec['specId']} SHA-256 {digest} {GATE_PENDING}")
    print(f"p2-d-self-test-spec-v1 SHA-256 {SPEC_V1_SHA256} VERIFIED_UNCHANGED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
