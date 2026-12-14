"""R02 liveness tests use geometry, checkerboards, and synthetic embeddings only."""

from dataclasses import replace
from math import cos, radians, sin

import numpy as np
import pytest

from app.errors import FaceAnalyzeError
from app.liveness_r02 import LivenessPolicy, R02FacePipeline
from app.vision_r01 import DetectedFace, align_face_5pt, validate_embedding


def _face(yaw=0.0, roll=0.0, center=(100.0, 90.0), scale=1.0, score=0.98):
    c, s = cos(radians(roll)), sin(radians(roll))
    coordinates = ((-25, -20), (25, -20), (50 * yaw, -2), (-17, 19), (17, 19))
    return DetectedFace(
        (center[0] - 54 * scale, center[1] - 54 * scale, 108 * scale, 108 * scale),
        score,
        tuple(
            (center[0] + scale * (x * c - y * s), center[1] + scale * (x * s + y * c))
            for x, y in coordinates
        ),
    )


def _frame(index):
    y, x = np.indices((190, 240))
    squares = (65 + index + 64 * ((x // 3 + y // 3) % 2)).astype(np.uint8)
    return np.repeat(squares[:, :, None], 3, axis=2)


def _vector(angle=0):
    return (cos(radians(angle)), sin(radians(angle))) + (0.0,) * 126


class _Detector:
    def __init__(self, observations):
        self.observations = iter(observations)
        self.calls = []

    def detect(self, frame):
        self.calls.append(frame)
        return next(self.observations)


class _Recognizer:
    def __init__(self, vectors=None):
        self.vectors = None if vectors is None else iter(vectors)
        self.calls = []

    def embed(self, face):
        self.calls.append(face)
        return _vector() if self.vectors is None else next(self.vectors)


class _Passive:
    def __init__(self, outcomes=None):
        self.outcomes = None if outcomes is None else iter(outcomes)
        self.calls = []

    def evaluate(self, image, bbox):
        self.calls.append((image, bbox))
        return True if self.outcomes is None else next(self.outcomes)


def _components(faces, *, vectors=None, outcomes=None, policy=LivenessPolicy(), frames=None):
    detector, recognizer, passive = _Detector(faces), _Recognizer(vectors), _Passive(outcomes)
    source = [_frame(i) for i in range(len(faces))] if frames is None else frames
    pipeline = R02FacePipeline(detector, recognizer, passive, policy=policy)
    return pipeline, source, detector, recognizer, passive


def _expect(code, pipeline, frames, action="TURN_LEFT"):
    with pytest.raises(FaceAnalyzeError) as exc:
        pipeline.analyze(frames, action)
    assert exc.value.code == code


@pytest.mark.parametrize(("action", "sign"), [("TURN_LEFT", 1), ("TURN_RIGHT", -1)])
@pytest.mark.parametrize(
    ("yaws", "selected_index"),
    [
        ([0.04, 0.30, 0.0], 2),
        ([0.05, 0.0, 0.28, 0.30, 0.06, 0.02], 1),
        ([0.05, 0.02, 0.11, 0.14, 0.11, 0.31, 0.08, 0.0], 7),
    ],
)
def test_both_actions_choose_frontal_at_various_sequence_lengths(action, sign, yaws, selected_index):
    faces = [[_face(yaw * sign)] for yaw in yaws]
    vectors = [_vector(i) for i in range(len(yaws))]
    pipeline, frames, _, recognizer, passive = _components(faces, vectors=vectors)
    result = pipeline.analyze(frames, action)
    assert result.selected_frame_index == selected_index
    assert result.embedding == pytest.approx(vectors[selected_index])
    assert result.embedding == validate_embedding(result.embedding)
    assert len(recognizer.calls) == len(frames)  # Reuse selected embedding.
    np.testing.assert_array_equal(
        recognizer.calls[selected_index],
        align_face_5pt(frames[selected_index], faces[selected_index][0].landmarks_5pt),
    )
    assert [id(image) for image, _ in passive.calls] == [id(frame) for frame in frames]
    assert [bbox for _, bbox in passive.calls] == [one[0].bbox for one in faces]


@pytest.mark.parametrize(
    "yaws",
    [
        [0, -0.30, 0],                    # Wrong expected direction.
        [0, 0.31, -0.28, 0],              # Large opposite turn despite valid triplet.
        [-0.32, 0, 0.31, 0],              # Opposite turn before the baseline.
        [0, 0.31, 0, -0.32],              # Opposite turn after the return.
        [0.15, 0.31, 0],                  # No baseline frontal frame.
        [0, 0.33, 0.27],                  # No return.
        [0, 0, 0],                        # Static input.
        [0, 0.19, 0],                     # Absolute action threshold missed.
        [0.10, 0.225, 0],                 # Absolute threshold met, baseline delta missed.
    ],
)
def test_phase_failure_does_not_reach_embeddings_or_pad(yaws):
    pipeline, frames, _, recognizer, passive = _components([[_face(yaw)] for yaw in yaws])
    _expect("LIVENESS_FAILED", pipeline, frames)
    assert not recognizer.calls and not passive.calls


def test_excessive_roll_in_turn_does_not_count_as_a_peak():
    faces = [[_face()], [_face(yaw=0.31, roll=28)], [_face()]]
    pipeline, frames, _, _, _ = _components(faces)
    _expect("LIVENESS_FAILED", pipeline, frames)


def test_blur_cannot_hide_reverse_turn_when_confident_landmarks_are_visible():
    faces = [[_face()], [_face(0.31)], [_face(-0.28)], [_face()]]
    raw_frames = [_frame(i) for i in range(4)]
    raw_frames[2].fill(120)
    pipeline, frames, _, recognizer, passive = _components(faces, frames=raw_frames)
    _expect("LIVENESS_FAILED", pipeline, frames)
    assert not recognizer.calls and not passive.calls


def test_yaw_mapping_can_be_configured_without_assuming_camera_calibration():
    policy = replace(LivenessPolicy(), yaw_sign_for_turn_left=-1)
    faces = [[_face()], [_face(-0.31)], [_face()]]
    pipeline, frames, _, _, _ = _components(faces, policy=policy)
    assert pipeline.analyze(frames, "TURN_LEFT").selected_frame_index == 0


def test_one_blink_or_no_face_can_be_excluded_when_three_qualified_frames_remain():
    faces = [[_face(0.04)], [], [_face(0.30)], [_face(score=0.3)], [_face()]]
    pipeline, frames, _, recognizer, passive = _components(faces)
    assert pipeline.analyze(frames, "TURN_LEFT").selected_frame_index == 4
    assert len(recognizer.calls) == 3
    assert [id(image) for image, _ in passive.calls] == [id(frames[i]) for i in (0, 2, 4)]


def test_any_second_face_stops_before_requesting_later_detections_or_features():
    faces = [[_face(score=0.1)], [_face(0.30), _face()], [_face()]]
    pipeline, frames, detector, recognizer, passive = _components(faces)
    _expect("MULTI_FACE", pipeline, frames)
    assert len(detector.calls) == 2
    assert not recognizer.calls and not passive.calls


@pytest.mark.parametrize(
    ("faces", "code"),
    [
        ([[], [], []], "NO_FACE"),
        ([[_face()], [], [_face()]], "NO_FACE"),
        ([[], [_face(scale=0.3)], []], "LOW_QUALITY"),
        ([[_face()], [_face(0.32, score=0.4)], [_face()]], "LOW_QUALITY"),
    ],
)
def test_visual_input_errors_precede_action_failure(faces, code):
    pipeline, frames, _, recognizer, passive = _components(faces)
    _expect(code, pipeline, frames)
    assert not recognizer.calls and not passive.calls


@pytest.mark.parametrize(
    "vectors",
    [
        [_vector(), _vector(90), _vector()],       # Same bbox and valid motion, identity swap.
        [_vector(), _vector(40), _vector(80)],      # Adjacent pass; selected anchor fails.
        [_vector(), _vector(50), _vector(-50)],    # Selected anchor passes; adjacent fails.
    ],
)
def test_identity_requires_adjacent_and_final_anchor_similarity(vectors):
    faces = [[_face()], [_face(0.33)], [_face()]]
    pipeline, frames, _, recognizer, passive = _components(faces, vectors=vectors)
    _expect("LIVENESS_FAILED", pipeline, frames)
    assert len(recognizer.calls) == 3 and not passive.calls


@pytest.mark.parametrize(
    ("face_before", "face_during"),
    [
        (_face(center=(75, 90)), _face(0.33, center=(143, 90))),
        (_face(), _face(0.33, scale=0.60)),
    ],
)
def test_abrupt_center_or_scale_change_fails_even_with_identical_embeddings(face_before, face_during):
    faces = [[face_before], [face_during], [face_before]]
    pipeline, frames, _, _, passive = _components(faces)
    _expect("LIVENESS_FAILED", pipeline, frames)
    assert not passive.calls


@pytest.mark.parametrize(
    "bad",
    [
        (0.0,) * 128,
        (float("nan"),) + (0.0,) * 127,
        (float("inf"),) + (0.0,) * 127,
        (float("-inf"),) + (0.0,) * 127,
        (1.0,) * 127,
        np.ones((1, 128), dtype=np.float32),
    ],
    ids=["zero", "nan", "posinf", "neginf", "wrong-length", "wrong-shape"],
)
def test_one_invalid_sface_output_fails_closed_as_internal_error(bad):
    faces = [[_face()], [_face(0.3)], [_face()]]
    pipeline, frames, _, _, passive = _components(faces, vectors=[_vector(), _vector(90), bad])
    _expect("INTERNAL_ERROR", pipeline, frames)
    assert not passive.calls


def test_one_pad_rejection_cannot_be_hidden_by_good_scores_on_other_frames():
    faces = [[_face(0.04)], [_face(0.32)], [_face()], [_face(0.02)]]
    pipeline, frames, _, _, passive = _components(faces, outcomes=[True, False, True, True])
    _expect("LIVENESS_FAILED", pipeline, frames)
    assert [id(image) for image, _ in passive.calls] == [id(frame) for frame in frames]


def test_passive_adapter_must_explicitly_return_bool():
    faces = [[_face()], [_face(0.32)], [_face()]]
    pipeline, frames, _, _, _ = _components(faces, outcomes=[True, 1, True])
    _expect("INTERNAL_ERROR", pipeline, frames)


@pytest.mark.parametrize(("count", "action"), [(2, "TURN_LEFT"), (9, "TURN_RIGHT"), (3, "NOD")])
def test_invalid_action_and_frame_counts_never_reach_detector(count, action):
    pipeline, frames, detector, _, _ = _components([[]] * count)
    _expect("INVALID_REQUEST", pipeline, frames, action)
    assert not detector.calls
