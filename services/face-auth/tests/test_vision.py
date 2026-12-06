from dataclasses import replace
from math import hypot
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np
import pytest

from app.errors import FaceAnalyzeError
from app.vision_r01 import (
    DetectedFace,
    R01Vision,
    SFaceRecognizer,
    YuNetDetector,
    align_face_5pt,
    estimate_coarse_pose,
    normalize_model_embedding,
    validate_embedding,
)

FRONTAL = DetectedFace(
    (30.0, 24.0, 115.0, 110.0), 0.97,
    ((55.0, 62.0), (113.0, 62.0), (84.0, 85.0), (64.0, 106.0), (104.0, 106.0)),
)
TURNED = replace(
    FRONTAL, landmarks_5pt=((55.0, 62.0), (113.0, 66.0), (105.0, 85.0),
                            (64.0, 106.0), (104.0, 106.0)),
)


def pattern(level=70):
    y, x = np.indices((160, 180))
    squares = (((x // 3 + y // 3) % 2) * 60 + level).astype(np.uint8)
    return np.repeat(squares[:, :, np.newaxis], 3, axis=2)


class FakeDetector:
    def __init__(self, *per_frame):
        self.per_frame = iter(per_frame)

    def detect(self, _frame):
        return next(self.per_frame)


class FakeRecognizer:
    def __init__(self, result=None):
        self.result = result if result is not None else np.full(128, 2.0, dtype=np.float32)
        self.calls = []

    def embed(self, aligned_face):
        self.calls.append(aligned_face)
        return self.result


def assert_code(expected, run):
    with pytest.raises(FaceAnalyzeError) as caught:
        run()
    assert caught.value.code == expected


def test_selects_most_frontal_eligible_frame_and_normalizes_embedding():
    frames = [pattern(), pattern(110), pattern(140)]
    recognizer = FakeRecognizer()
    pipeline = R01Vision(FakeDetector([TURNED], [FRONTAL], []), recognizer)
    result = pipeline.analyze(frames)
    assert result.selected_frame_index == 1
    assert [f.error_code for f in result.frames] == [None, None, "NO_FACE"]
    assert len(recognizer.calls) == 1
    np.testing.assert_array_equal(recognizer.calls[0], align_face_5pt(frames[1], FRONTAL.landmarks_5pt))
    assert result.embedding == validate_embedding(result.embedding)
    assert hypot(*result.embedding) == pytest.approx(1.0)


def test_any_multiface_frame_rejects_entire_sequence_without_embedding():
    recognizer = FakeRecognizer()
    pipeline = R01Vision(FakeDetector([FRONTAL], [FRONTAL, TURNED], [FRONTAL]), recognizer)
    assert_code("MULTI_FACE", lambda: pipeline.analyze([pattern()] * 3))
    assert not recognizer.calls


def test_no_faces_in_any_frame_rejects_without_embedding():
    recognizer = FakeRecognizer()
    pipeline = R01Vision(FakeDetector([], [], []), recognizer)
    assert_code("NO_FACE", lambda: pipeline.analyze([pattern()] * 3))
    assert not recognizer.calls


@pytest.mark.parametrize(
    ("make_frame", "face"),
    [
        (lambda: np.full((160, 180, 3), 100, dtype=np.uint8), FRONTAL),  # blur
        (lambda: pattern(0), FRONTAL),  # dark
        (lambda: pattern(190), FRONTAL),  # overexposed
        (pattern, replace(FRONTAL, bbox=(60.0, 55.0, 31.0, 30.0))),  # too small
        (pattern, replace(FRONTAL, bbox=(-40.0, 24.0, 115.0, 110.0))),  # clipped
        (pattern, replace(FRONTAL, score=0.70)),  # low confidence
    ],
)
def test_quality_rejection_is_per_frame_and_no_embedding_if_none_are_eligible(make_frame, face):
    recognizer = FakeRecognizer()
    pipeline = R01Vision(FakeDetector([face], [], [face]), recognizer)
    assert_code("LOW_QUALITY", lambda: pipeline.analyze([make_frame()] * 3))
    assert not recognizer.calls


def test_five_point_alignment_repositions_known_synthetic_geometry():
    points = np.array(
        [(38.2946, 51.6963), (73.5318, 51.5014), (56.0252, 71.7366),
         (41.5493, 92.3655), (70.7299, 92.2041)],
    )
    source = points + (25.0, 30.0)
    frame = np.zeros((155, 150, 3), dtype=np.uint8)
    for x, y in source:
        cv2.circle(frame, (round(x), round(y)), 2, (0, 0, 255), -1)
    aligned = align_face_5pt(frame, source)
    assert aligned.shape == (112, 112, 3)
    for x, y in points:
        assert aligned[round(y), round(x)].tolist() == [0, 0, 255]
    assert_code("LOW_QUALITY", lambda: align_face_5pt(frame, [(10.0, 10.0)] * 5))


def test_coarse_pose_reports_nose_displacement_and_roll_separately():
    assert estimate_coarse_pose(FRONTAL.landmarks_5pt) == (0.0, 0.0)
    yaw, roll = estimate_coarse_pose(TURNED.landmarks_5pt)
    assert 0.25 < yaw < 0.45
    assert 0 < roll < 10
    assert_code("LOW_QUALITY", lambda: estimate_coarse_pose([(10.0, 10.0)] * 5))


@pytest.mark.parametrize("bad", [
    [1.0] + [0.0] * 126,
    [1.0] + [0.0] * 128,
    [0.0] * 128,
    [1e-7] + [0.0] * 127,
    [float("nan")] + [0.0] * 127,
    [float("inf")] + [0.0] * 127,
    [float("-inf")] + [0.0] * 127,
    [True] + [0.0] * 127,
    np.zeros((1, 128), dtype=np.float32),
])
def test_invalid_model_output_is_not_normalized_or_passed_through(bad):
    assert_code("INTERNAL_ERROR", lambda: normalize_model_embedding(bad))
    assert_code("INTERNAL_ERROR", lambda: validate_embedding(bad))


def test_protocol_norm_drift_is_rejected_but_finite_raw_model_output_can_be_normalized():
    raw = [2.5] + [0.0] * 127
    assert_code("INTERNAL_ERROR", lambda: validate_embedding(raw))
    assert normalize_model_embedding(raw) == (1.0,) + (0.0,) * 127


def test_native_adapters_pin_cpu_target_and_keep_opencv_shape_contract(monkeypatch):
    observed = {}
    hit = np.array([[*FRONTAL.bbox, *(v for pair in FRONTAL.landmarks_5pt for v in pair), FRONTAL.score]])

    def fake_detector(*args):
        observed["detector_create"] = args
        return SimpleNamespace(
            setInputSize=lambda size: observed.update(size=size),
            detect=lambda frame: (1, hit),
        )

    def fake_recognizer(*args):
        observed["recognizer_create"] = args
        return SimpleNamespace(feature=lambda face: np.ones((1, 128), dtype=np.float32))

    monkeypatch.setattr(cv2, "FaceDetectorYN", SimpleNamespace(create=fake_detector))
    monkeypatch.setattr(cv2, "FaceRecognizerSF", SimpleNamespace(create=fake_recognizer))
    frame = pattern()
    [face] = YuNetDetector(Path("not-read-by-test")).detect(frame)
    assert face == FRONTAL
    assert observed["size"] == (180, 160)
    aligned = align_face_5pt(frame, face.landmarks_5pt)
    assert SFaceRecognizer(Path("not-read-by-test")).embed(aligned).shape == (128,)
    expected = (cv2.dnn.DNN_BACKEND_OPENCV, cv2.dnn.DNN_TARGET_CPU)
    assert observed["detector_create"][-2:] == observed["recognizer_create"][-2:] == expected
