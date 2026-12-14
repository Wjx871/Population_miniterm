"""Report only the observed stages of the frozen R02 pipeline, without vectors."""

from dataclasses import dataclass
from typing import Sequence

import numpy as np

from app.config import FaceAuthConfig
from app.errors import FaceAnalyzeError
from app.liveness_r02 import (
    LIVENESS_POLICY_VERSION, PREPROCESS_VERSION, LivenessPolicy, _cosine, _face, _is_frontal, _quality_metrics,
    _stable_geometry, _verify_action,
)
from app.pad_r02 import (
    MINIFASNET_V1SE,
    Box,
    MiniFasNetPassiveEvaluator,
    PassiveLivenessEvaluator,
    preprocess_minifasnet,
    softmax_logits,
)
from app.vision_r01 import (
    Detector, QualityPolicy, Recognizer, align_face_5pt, analyze_frame_quality,
    normalize_model_embedding, select_best_frontal_frame, validate_embedding,
)

GATE_NAMES = ("quality", "directionAndAction", "continuity", "passivePad", "alignmentAndEmbedding")
ACTION_NAMES = frozenset({"TURN_LEFT", "TURN_RIGHT"})
STAGES = frozenset({"FRONTAL", "TARGET_TURN", "REVERSE_TURN", "INTERMEDIATE"})
B1_FULL_LIVENESS = "B1_FULL_LIVENESS"
B2_PASSIVE_PAD_ONLY = "B2_PASSIVE_PAD_ONLY"
B3_ACTIVE_CONTINUITY = "B3_ACTIVE_CONTINUITY"
RESULT_SCOPES = {
    B1_FULL_LIVENESS: "FULL_LIVENESS_DIAGNOSTIC",
    B2_PASSIVE_PAD_ONLY: "PAD_ONLY_DIAGNOSTIC",
    B3_ACTIVE_CONTINUITY: "ACTIVE_CONTINUITY_ONLY_DIAGNOSTIC",
}
_SYNTHETIC_FIXTURE = "SYNTHETIC_FIXTURE"
_ISOLATED_MODELS = "ISOLATED_MODELS"
C1_TEMPORARY_ENROLL = "C1_TEMPORARY_ENROLL"
C2_IDENTITY_VERIFY = "C2_IDENTITY_VERIFY"
IDENTITY_SCOPES = {C1_TEMPORARY_ENROLL: "TEMPORARY_ENROLL_DIAGNOSTIC",
                   C2_IDENTITY_VERIFY: "IDENTITY_VERIFY_1TO1_DIAGNOSTIC"}


@dataclass(frozen=True, slots=True)
class _PadObservations:
    fusion: bool
    minifasnet_v1se: bool
    minifasnet_v2: bool


class DiagnosticMiniFasNetPassiveEvaluator(MiniFasNetPassiveEvaluator):
    """Same PAD policy as R02; report discrete decisions from a single inference pass."""

    def evaluate_discrete(self, frame: np.ndarray, bbox: Box) -> _PadObservations:
        scores = [
            softmax_logits(model.predict(preprocess_minifasnet(frame, bbox, spec)))
            for model, spec in self._models
        ]
        real = MINIFASNET_V1SE.real_class_index
        floor = self._policy.per_model_min_real_probability
        threshold = self._policy.passive_real_threshold

        def passes(probabilities):
            real_score = probabilities[real]
            return bool(real_score >= threshold
                        and all(real_score > p for i, p in enumerate(probabilities) if i != real))

        floor_passed = [floor is None or probabilities[real] >= floor for probabilities in scores]
        # Match the frozen evaluator's weight scaling before averaging so even
        # very large configured weights cannot overflow in the sum.
        max_weight = max(spec.weight for _, spec in self._models)
        weights = [spec.weight / max_weight for _, spec in self._models]
        fusion = all(floor_passed) and passes(np.average(scores, axis=0, weights=weights))
        single_v1se, single_v2 = (bool(meets_floor and passes(row))
                                 for meets_floor, row in zip(floor_passed, scores, strict=True))
        return _PadObservations(fusion, single_v1se, single_v2)


@dataclass(frozen=True, slots=True)
class ClientObservation:
    frame_index: int
    face_count: int
    stage_class: str
    direction_sign: str | None


def _base_report() -> dict:
    return {
        "overallStatus": "REJECT",
        "publicErrorCode": "INTERNAL_ERROR",
        "gates": {name: {"status": "NOT_RUN"} for name in GATE_NAMES},
        "sameFrameComparison": None,
    }


def rejected(code: str) -> dict:
    report = _base_report()
    report["publicErrorCode"] = FaceAnalyzeError(code).code
    return report


def liveness_request_valid(test_type: str | None, expected_action: str | None, count: int) -> bool:
    if test_type == B2_PASSIVE_PAD_ONLY:
        return expected_action == "NONE" and 1 <= count <= 3
    return test_type in RESULT_SCOPES and expected_action in ACTION_NAMES and 3 <= count <= 8


def _liveness_report(test_type: str | None, sample_mode: str, policy_version: str) -> dict:
    scopes = RESULT_SCOPES | IDENTITY_SCOPES
    if test_type not in scopes:
        test_type = None
    config = FaceAuthConfig()
    bundle = "fixture-bundle-1" if sample_mode == _SYNTHETIC_FIXTURE else config.model_bundle_version
    report = _base_report()
    report.update(
        testType=test_type,
        resultScope=scopes.get(test_type),
        fullLivenessChainCompleted=False,
        fullAuthEligible=False,
        notProductionAuth=True,
        sampleMode=sample_mode,
        versions={
            # The private response maps the runtime bundle identifier to modelVersion.
            "modelVersion": bundle,
            "modelBundleVersion": bundle,
            "preprocessVersion": PREPROCESS_VERSION,
            "policyVersion": policy_version,
        },
        failureCategory="INTERNAL_ERROR",
    )
    if test_type == B2_PASSIVE_PAD_ONLY:
        for phase in ("directionAndAction", "continuity", "alignmentAndEmbedding"):
            report["gates"][phase]["notApplicable"] = True
    if test_type == B3_ACTIVE_CONTINUITY:
        for phase in ("passivePad", "alignmentAndEmbedding"):
            report["gates"][phase]["notApplicable"] = True
    return report


def liveness_rejected(code: str, test_type: str | None, *, fixture: bool) -> dict:
    sample_mode = _SYNTHETIC_FIXTURE if fixture else _ISOLATED_MODELS
    report = _liveness_report(test_type, sample_mode, LIVENESS_POLICY_VERSION)
    report["publicErrorCode"] = FaceAnalyzeError(code).code
    return report


def _service_class(metrics, direction: int | None, policy: LivenessPolicy) -> tuple[str, str | None]:
    if metrics is None:
        return "INTERMEDIATE", None
    yaw = metrics.coarse_yaw_ratio
    sign = "NEUTRAL" if abs(yaw) <= policy.frontal_max_abs_yaw else ("POSITIVE" if yaw > 0 else "NEGATIVE")
    if _is_frontal(metrics, policy):
        return "FRONTAL", sign
    if direction is not None:
        if direction * yaw < -policy.reverse_max_abs_yaw:
            return "REVERSE_TURN", sign
        if direction * yaw >= policy.min_action_abs_yaw and abs(metrics.coarse_roll_deg) <= policy.max_action_abs_roll:
            return "TARGET_TURN", sign
    return "INTERMEDIATE", sign


def _comparison(observed: list[dict], clients: Sequence[ClientObservation] | None) -> dict | None:
    if clients is None:
        return None
    rows = {entry["frameIndex"]: entry for entry in observed}
    comparison = []
    for client in clients:
        row = rows.get(client.frame_index)
        comparable = row is not None and row["directionSign"] is not None and client.direction_sign is not None
        comparison.append({
            "frameIndex": client.frame_index,
            "clientFaceCount": client.face_count,
            "serviceFaceCount": row["faceCount"] if row else None,
            "clientStageClass": client.stage_class,
            "serviceStageClass": row["stageClass"] if row else None,
            "clientDirectionSign": client.direction_sign,
            "serviceDirectionSign": row["directionSign"] if row else None,
            "faceCountMatches": row["faceCount"] == client.face_count if row else None,
            "stageClassMatches": row["stageClass"] == client.stage_class if comparable else None,
            "directionSignMatches": row["directionSign"] == client.direction_sign if comparable else None,
        })

    def rate(key):
        known = [entry[key] for entry in comparison if entry[key] is not None]
        return sum(known) / len(known) if known else None

    return {"frames": comparison,
            "faceCountAgreementRate": rate("faceCountMatches"),
            "stageClassAgreementRate": rate("stageClassMatches"),
            "directionSignAgreementRate": rate("directionSignMatches")}


def _triplet_indices(eligible, direction: int, policy: LivenessPolicy) -> tuple[int, int, int]:
    """Explain the first witness of the already-passed frozen _verify_action check."""
    frontal = [i for i, row in enumerate(eligible) if _is_frontal(_quality_metrics(row), policy)]
    for baseline in frontal:
        for returned in frontal:
            for peak in range(baseline + 1, returned):
                base, turn = _quality_metrics(eligible[baseline]), _quality_metrics(eligible[peak])
                y0, y1 = direction * base.coarse_yaw_ratio, direction * turn.coarse_yaw_ratio
                if (y1 >= policy.min_action_abs_yaw and y1 - y0 >= policy.min_yaw_delta
                        and abs(turn.coarse_roll_deg) <= policy.max_action_abs_roll):
                    return tuple(eligible[i].frame_index for i in (baseline, peak, returned))
    raise FaceAnalyzeError("INTERNAL_ERROR")


@dataclass(frozen=True, slots=True)
class DiagnosticEvaluator:
    detector: Detector
    recognizer: Recognizer
    passive: PassiveLivenessEvaluator
    policy: LivenessPolicy = LivenessPolicy()
    quality: QualityPolicy = QualityPolicy()

    def evaluate(self, frames: Sequence[np.ndarray], expected_action: str,
                 clients: Sequence[ClientObservation] | None = None) -> dict:
        if not 3 <= len(frames) <= 8 or expected_action not in ACTION_NAMES:
            return rejected("INVALID_REQUEST")
        if clients is not None and tuple(row.frame_index for row in clients) != tuple(range(len(frames))):
            return rejected("INVALID_REQUEST")
        return self._evaluate(frames, expected_action, clients, _base_report(), None)

    def evaluate_liveness(self, frames: Sequence[np.ndarray], expected_action: str, test_type: str,
                          clients: Sequence[ClientObservation] | None = None, *, fixture: bool = False) -> dict:
        sample_mode = _SYNTHETIC_FIXTURE if fixture else _ISOLATED_MODELS
        report = _liveness_report(test_type, sample_mode, self.policy.version)
        if (not liveness_request_valid(test_type, expected_action, len(frames))
                or (clients is not None and tuple(row.frame_index for row in clients) != tuple(range(len(frames))))
                or (test_type == B2_PASSIVE_PAD_ONLY and clients is not None
                    and any(row.stage_class not in {"FRONTAL", "INTERMEDIATE"} for row in clients))):
            report["publicErrorCode"] = "INVALID_REQUEST"
            return report
        return self._evaluate(frames, expected_action, clients, report, test_type)

    def evaluate_identity_input(self, frames, expected_action, clients, *, enroll: bool, fixture: bool):
        test_type = C1_TEMPORARY_ENROLL if enroll else C2_IDENTITY_VERIFY
        report = _liveness_report(test_type, _SYNTHETIC_FIXTURE if fixture else _ISOLATED_MODELS, self.policy.version)
        if (expected_action not in ACTION_NAMES or not 3 <= len(frames) <= 8 or clients is None
                or tuple(row.frame_index for row in clients) != tuple(range(len(frames)))):
            report["publicErrorCode"] = "INVALID_REQUEST"
            return report, None
        internal = []
        self._evaluate(frames, expected_action, clients, report, test_type, internal)
        return report, internal.pop() if internal else None

    def _evaluate(self, frames, expected_action, clients, report, test_type, internal=None):
        passive_only = test_type == B2_PASSIVE_PAD_ONLY
        active_only = test_type == B3_ACTIVE_CONTINUITY
        gates = report["gates"]
        phase = "quality"
        failure = "INTERNAL_ERROR"
        policy = self.policy
        direction = None if passive_only else policy.yaw_sign_for_turn_left * (
            1 if expected_action == "TURN_LEFT" else -1)
        observed, eligible, metrics_seen = [], [], []
        reverse_turn = False
        any_low_quality = False
        quality = gates[phase] = {
            "status": "NOT_RUN", "validFrameCount": 0, "totalFrameCount": len(frames), "frames": observed,
        }
        try:
            for index, frame in enumerate(frames):
                observation = analyze_frame_quality(self.detector, index, frame, self.quality)
                code = observation.error_code
                stage, sign = _service_class(observation.metrics, direction, policy)
                observed.append({"frameIndex": index, "status": code or "OK", "stageClass": stage,
                                 "directionSign": sign, "faceCount": 2 if code == "MULTI_FACE" else (
                                     0 if code == "NO_FACE" else 1)})
                if code == "MULTI_FACE":
                    raise FaceAnalyzeError("MULTI_FACE")
                face, metrics = observation.face, observation.metrics
                if metrics is not None:
                    metrics_seen.append(metrics)
                # Same precedence as R02: visually reliable reverse motion counts
                # even if blur or exposure made that particular frame ineligible.
                if (direction is not None and face is not None and metrics is not None and not metrics.out_of_bounds
                        and face.score >= self.quality.min_detection_score
                        and min(face.bbox[2:]) >= self.quality.min_face_side_px
                        and metrics.face_ratio >= self.quality.min_face_ratio
                        and direction * metrics.coarse_yaw_ratio < -policy.reverse_max_abs_yaw):
                    reverse_turn = True
                if code == "LOW_QUALITY":
                    any_low_quality = True
                elif code is None:
                    eligible.append(observation)
                    quality["validFrameCount"] = len(eligible)
            minimum = min(len(frames), 2) if passive_only else 3
            if len(eligible) < minimum:
                raise FaceAnalyzeError("LOW_QUALITY" if any_low_quality else "NO_FACE")
            quality["status"] = "PASS"

            if not passive_only:
                phase = "directionAndAction"
                action = gates[phase] = {
                    "status": "NOT_RUN", "reverseTurnDetected": reverse_turn, "actionTripletPassed": False,
                    "yawSignForTurnLeft": policy.yaw_sign_for_turn_left,
                    "baselineIndex": None, "peakIndex": None, "returnedIndex": None,
                    "yawRatioMin": round(min(m.coarse_yaw_ratio for m in metrics_seen), 3),
                    "yawRatioMax": round(max(m.coarse_yaw_ratio for m in metrics_seen), 3),
                    "maxAbsRollDeg": round(max(abs(m.coarse_roll_deg) for m in metrics_seen), 1),
                }
                if reverse_turn:
                    failure = "REVERSE_TURN"
                    raise FaceAnalyzeError("LIVENESS_FAILED")
                try:
                    frontal = _verify_action(eligible, direction, policy)
                except FaceAnalyzeError as error:
                    if error.code == "LIVENESS_FAILED":
                        failure = "ACTION_NOT_COMPLETED"
                    raise
                baseline, peak, returned = _triplet_indices(eligible, direction, policy)
                action.update(status="PASS", actionTripletPassed=True, baselineIndex=baseline, peakIndex=peak,
                              returnedIndex=returned)
                selected = select_best_frontal_frame(frontal).frame_index

                # Internal vectors are temporary working values in both active
                # modes; the final validation gate applies only to the full chain.
                continuity = {"status": "NOT_RUN", "embeddingContinuityPassed": None,
                              "geometryContinuityPassed": None}
                phase = "continuity" if active_only else "alignmentAndEmbedding"
                if active_only:
                    gates[phase] = continuity
                embeddings = {}
                for item in eligible:
                    aligned = align_face_5pt(frames[item.frame_index], _face(item).landmarks_5pt)
                    raw = self.recognizer.embed(aligned)
                    try:
                        embeddings[item.frame_index] = normalize_model_embedding(raw)
                    except FaceAnalyzeError:
                        failure = "EMBEDDING_INVALID"
                        raise
                    finally:
                        del raw
                chosen = embeddings[selected]

                phase = "continuity"
                gates[phase] = continuity
                if any(_cosine(vec, chosen) < policy.continuity_min_cosine for vec in embeddings.values()):
                    continuity["embeddingContinuityPassed"] = False
                    failure = "IDENTITY_CONTINUITY_FAILED"
                    raise FaceAnalyzeError("LIVENESS_FAILED")
                for previous, current in zip(eligible, eligible[1:]):
                    if _cosine(embeddings[previous.frame_index], embeddings[current.frame_index]) < policy.continuity_min_cosine:
                        continuity["embeddingContinuityPassed"] = False
                        failure = "IDENTITY_CONTINUITY_FAILED"
                        raise FaceAnalyzeError("LIVENESS_FAILED")
                    if not _stable_geometry(_face(previous), _face(current), policy):
                        continuity["geometryContinuityPassed"] = False
                        failure = "GEOMETRY_CONTINUITY_FAILED"
                        raise FaceAnalyzeError("LIVENESS_FAILED")
                continuity.update(status="PASS", embeddingContinuityPassed=True, geometryContinuityPassed=True)

            if not active_only:
                phase = "passivePad"
                pad = gates[phase] = {"status": "NOT_RUN", "allEligiblePassed": False,
                                      "passedCount": 0, "evaluatedCount": 0}
                if not self._run_pad(frames, eligible, pad, test_type is not None):
                    failure = "PASSIVE_PAD_FAILED"
                    raise FaceAnalyzeError("LIVENESS_FAILED")

            if not passive_only and not active_only:
                phase = "alignmentAndEmbedding"
                try:
                    validate_embedding(chosen)
                except FaceAnalyzeError:
                    failure = "EMBEDDING_INVALID"
                    raise
                gates[phase] = {"status": "PASS", "embeddingGenerated": True, "unitNormValid": True}
            report.update(overallStatus="PASS", publicErrorCode=None)
            if internal is not None:
                internal.append(chosen)
            failure = "NONE"
        except FaceAnalyzeError as error:
            gates[phase]["status"] = "FAIL"
            report["publicErrorCode"] = error.code
            if error.code in {"MULTI_FACE", "NO_FACE", "LOW_QUALITY"}:
                failure = error.code
        except Exception:
            # Do not serialize exception messages or log tracebacks: native errors
            # and Python fixtures may include real assets or sample details.
            gates[phase]["status"] = "FAIL"
        report["sameFrameComparison"] = _comparison(observed, clients)
        if test_type is not None:
            report["failureCategory"] = failure
            report["fullLivenessChainCompleted"] = (
                test_type in (B1_FULL_LIVENESS, *IDENTITY_SCOPES) and report["overallStatus"] == "PASS")
        return report

    def _run_pad(self, frames, eligible, pad, discrete: bool) -> bool:
        observable = discrete and isinstance(self.passive, DiagnosticMiniFasNetPassiveEvaluator)
        individual_keys = ("minifasnetV1se", "minifasnetV2")
        if discrete:
            pad["fusion"] = {"status": "NOT_RUN", "passedCount": 0, "evaluatedCount": 0}
            for key in individual_keys:
                pad[key] = ({"status": "NOT_RUN", "passedCount": 0, "evaluatedCount": 0} if observable else
                            {"status": "NOT_OBSERVABLE", "passedCount": None, "evaluatedCount": None})

        def record(summary, result):
            summary["evaluatedCount"] += 1
            summary["passedCount"] += result is True

        results = []
        try:
            for item in eligible:
                frame, bbox = frames[item.frame_index], _face(item).bbox
                if observable:
                    observed = self.passive.evaluate_discrete(frame, bbox)
                    result = observed.fusion
                    for key, passed in zip(individual_keys, (observed.minifasnet_v1se, observed.minifasnet_v2)):
                        record(pad[key], passed)
                else:
                    result = self.passive.evaluate(frame, bbox)
                results.append(result)
                record(pad, result)
                if discrete:
                    record(pad["fusion"], result)
            if any(type(result) is not bool for result in results):
                raise FaceAnalyzeError("INTERNAL_ERROR")
        except Exception:
            if discrete:
                pad["fusion"]["status"] = "FAIL"
                if observable:
                    for key in individual_keys:
                        pad[key]["status"] = "FAIL" if pad[key]["evaluatedCount"] else "NOT_RUN"
            raise
        if discrete:
            completed = ("fusion", *individual_keys) if observable else ("fusion",)
            for key in completed:
                summary = pad[key]
                summary["status"] = "PASS" if summary["passedCount"] == summary["evaluatedCount"] else "FAIL"
        all_passed = all(results)
        pad.update(status="PASS" if all_passed else "FAIL", allEligiblePassed=all_passed)
        return all_passed
