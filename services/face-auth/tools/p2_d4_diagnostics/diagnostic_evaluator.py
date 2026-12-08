"""Report only the observed stages of the frozen R02 pipeline, without vectors."""

from dataclasses import dataclass
from typing import Sequence

import numpy as np

from app.errors import FaceAnalyzeError
from app.liveness_r02 import (
    LivenessPolicy, _cosine, _face, _is_frontal, _quality_metrics, _stable_geometry, _verify_action,
)
from app.pad_r02 import PassiveLivenessEvaluator
from app.vision_r01 import (
    Detector, QualityPolicy, Recognizer, align_face_5pt, analyze_frame_quality,
    normalize_model_embedding, select_best_frontal_frame, validate_embedding,
)

GATE_NAMES = ("quality", "directionAndAction", "continuity", "passivePad", "alignmentAndEmbedding")
ACTION_NAMES = frozenset({"TURN_LEFT", "TURN_RIGHT"})
STAGES = frozenset({"FRONTAL", "TARGET_TURN", "REVERSE_TURN", "INTERMEDIATE"})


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


def _service_class(metrics, direction: int, policy: LivenessPolicy) -> tuple[str, str | None]:
    if metrics is None:
        return "INTERMEDIATE", None
    yaw = metrics.coarse_yaw_ratio
    sign = "NEUTRAL" if abs(yaw) <= policy.frontal_max_abs_yaw else ("POSITIVE" if yaw > 0 else "NEGATIVE")
    if _is_frontal(metrics, policy):
        return "FRONTAL", sign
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

        report = _base_report()
        gates = report["gates"]
        phase = "quality"
        policy = self.policy
        direction = policy.yaw_sign_for_turn_left * (1 if expected_action == "TURN_LEFT" else -1)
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
                if (face is not None and metrics is not None and not metrics.out_of_bounds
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
            if len(eligible) < 3:
                raise FaceAnalyzeError("LOW_QUALITY" if any_low_quality else "NO_FACE")
            quality["status"] = "PASS"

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
                raise FaceAnalyzeError("LIVENESS_FAILED")
            frontal = _verify_action(eligible, direction, policy)
            baseline, peak, returned = _triplet_indices(eligible, direction, policy)
            action.update(status="PASS", actionTripletPassed=True, baselineIndex=baseline, peakIndex=peak,
                          returnedIndex=returned)
            selected = select_best_frontal_frame(frontal).frame_index

            # R02 generates transient internal vectors before continuity. The
            # last gate denotes final vector validation, not disclosure or export.
            phase = "alignmentAndEmbedding"
            embeddings = {}
            for item in eligible:
                aligned = align_face_5pt(frames[item.frame_index], _face(item).landmarks_5pt)
                embeddings[item.frame_index] = normalize_model_embedding(self.recognizer.embed(aligned))
            chosen = embeddings[selected]

            phase = "continuity"
            continuity = gates[phase] = {"status": "NOT_RUN", "embeddingContinuityPassed": None,
                                          "geometryContinuityPassed": None}
            if any(_cosine(vec, chosen) < policy.continuity_min_cosine for vec in embeddings.values()):
                continuity["embeddingContinuityPassed"] = False
                raise FaceAnalyzeError("LIVENESS_FAILED")
            for previous, current in zip(eligible, eligible[1:]):
                if _cosine(embeddings[previous.frame_index], embeddings[current.frame_index]) < policy.continuity_min_cosine:
                    continuity["embeddingContinuityPassed"] = False
                    raise FaceAnalyzeError("LIVENESS_FAILED")
                if not _stable_geometry(_face(previous), _face(current), policy):
                    continuity["geometryContinuityPassed"] = False
                    raise FaceAnalyzeError("LIVENESS_FAILED")
            continuity.update(status="PASS", embeddingContinuityPassed=True, geometryContinuityPassed=True)

            phase = "passivePad"
            pad = gates[phase] = {"status": "NOT_RUN", "allEligiblePassed": False,
                                  "passedCount": 0, "evaluatedCount": 0}
            results = []
            for item in eligible:
                result = self.passive.evaluate(frames[item.frame_index], _face(item).bbox)
                results.append(result)
                pad["evaluatedCount"] += 1
                pad["passedCount"] += result is True
            if any(type(result) is not bool for result in results):
                raise FaceAnalyzeError("INTERNAL_ERROR")
            if not all(results):
                raise FaceAnalyzeError("LIVENESS_FAILED")
            pad.update(status="PASS", allEligiblePassed=True)

            phase = "alignmentAndEmbedding"
            validate_embedding(chosen)
            gates[phase] = {"status": "PASS", "embeddingGenerated": True, "unitNormValid": True}
            report.update(overallStatus="PASS", publicErrorCode=None)
        except FaceAnalyzeError as error:
            gates[phase]["status"] = "FAIL"
            report["publicErrorCode"] = error.code
        except Exception:
            # Do not serialize exception messages or log tracebacks: native errors
            # and Python fixtures may include real assets or sample details.
            gates[phase]["status"] = "FAIL"
        report["sameFrameComparison"] = _comparison(observed, clients)
        return report
