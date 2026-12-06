"""Synthetic PAD geometry, fusion, and real CPU execution with an in-memory graph."""

from dataclasses import replace
from types import SimpleNamespace

import numpy as np
import onnxruntime as ort
import pytest

from app.errors import FaceAnalyzeError
from app.pad_r02 import (
    MINIFASNET_V1SE,
    MINIFASNET_V2,
    MiniFasNetPassiveEvaluator,
    OrtMiniFasNet,
    PadPolicy,
    crop_bounds,
    preprocess_minifasnet,
    softmax_logits,
)


class Logits:
    def __init__(self, values):
        self.values = np.asarray(values, dtype=np.float32)
        self.received = []

    def predict(self, tensor):
        self.received.append(tensor)
        return self.values


@pytest.fixture
def frame():
    y, x = np.indices((160, 200), dtype=np.uint8)
    return np.stack((x, y, 255 - x), axis=2)


BOX = (80.0, 60.0, 20.0, 20.0)


@pytest.mark.parametrize(("spec", "expected"), [
    (MINIFASNET_V1SE, (50, 30, 130, 110)),
    (MINIFASNET_V2, (63, 43, 117, 97)),
])
def test_roles_use_distinct_reference_window(spec, expected):
    assert crop_bounds(200, 160, BOX, spec.scale) == expected


@pytest.mark.parametrize(("box", "expected"), [
    ((5.0, 4.0, 18.0, 20.0), (0, 0, 72, 80)),
    ((88.0, 79.0, 12.0, 10.0), (51, 49, 99, 89)),
    ((0.0, 0.0, 99.0, 89.0), (0, 0, 99, 89)),
])
def test_edge_crop_translates_then_clamps_without_empty_slices(box, expected):
    assert crop_bounds(100, 90, box, MINIFASNET_V1SE.scale) == expected


@pytest.mark.parametrize("box", [
    (12.0, 12.0, 0.0, 20.0), (-80.0, 10.0, 30.0, 15.0),
    (None, 5.0, 30.0, 20.0), (12.0, float("inf"), 30.0, 20.0),
])
def test_bad_geometry_rejects(box):
    with pytest.raises(FaceAnalyzeError, match="^LOW_QUALITY$"):
        crop_bounds(100, 90, box, MINIFASNET_V1SE.scale)


@pytest.mark.parametrize("spec", [MINIFASNET_V1SE, MINIFASNET_V2])
def test_preprocessing_keeps_bgr_float32_nchw_and_byte_scale(spec):
    image = np.broadcast_to(np.array([23, 155, 249], dtype=np.uint8), (160, 200, 3))
    tensor = preprocess_minifasnet(image, BOX, spec)
    assert tensor.shape == (1, 3, 80, 80)
    assert tensor.dtype == np.float32 and tensor.flags.c_contiguous
    np.testing.assert_array_equal(tensor[0, :, 0, 0], (23, 155, 249))
    np.testing.assert_array_equal(tensor[0, :, 79, 79], (23, 155, 249))


def test_softmax_is_normalized_and_stable_at_large_logits():
    result = softmax_logits(np.array([[2000.0, 2001.0, 2002.0]]))
    np.testing.assert_allclose(result, [0.09003057, 0.24472847, 0.66524096])
    assert float(result.sum()) == pytest.approx(1.0)
    np.testing.assert_array_equal(
        softmax_logits(np.array([-np.finfo(np.float64).max, np.finfo(np.float64).max, 0.0])),
        [0.0, 1.0, 0.0],
    )


def test_both_models_get_their_own_crop_and_fuse(frame):
    v1se, v2 = Logits([[0, 7, 0]]), Logits([0, 5, 0])
    assert MiniFasNetPassiveEvaluator(v1se, v2).evaluate(frame, BOX) is True
    assert len(v1se.received) == len(v2.received) == 1
    assert not np.array_equal(v1se.received[0], v2.received[0])


@pytest.mark.parametrize(("v1se", "v2"), [
    ((0, 2, 0), (0, 0.5, 0)),
    ((7, 0, 0), (6, 0, 0)),
    ((0, 8, 0), (8, 0, 0)),
])
def test_low_probabilities_attack_winner_or_one_weak_model_reject(frame, v1se, v2):
    assert MiniFasNetPassiveEvaluator(Logits(v1se), Logits(v2)).evaluate(frame, BOX) is False


def test_nonreal_winner_rejects_even_if_score_exceeds_gate(frame):
    assert MiniFasNetPassiveEvaluator(
        Logits([2, 1, 0]), Logits([2, 1, 0]), PadPolicy(passive_real_threshold=0.0),
    ).evaluate(frame, BOX) is False


def test_tied_best_class_fails_closed(frame):
    assert MiniFasNetPassiveEvaluator(
        Logits([0, 1, 1]), Logits([0, 1, 1]), PadPolicy(passive_real_threshold=0.0),
    ).evaluate(frame, BOX) is False


def test_configured_weights_and_optional_per_model_floor_are_both_enforced(frame):
    high, weak = Logits([0, 8, 0]), Logits([0, 0, 0])
    weighted = replace(MINIFASNET_V1SE, weight=3.0)
    assert MiniFasNetPassiveEvaluator(high, weak, v1se_spec=weighted).evaluate(frame, BOX) is True
    per_model = PadPolicy(per_model_min_real_probability=0.5)
    assert MiniFasNetPassiveEvaluator(high, weak, per_model, v1se_spec=weighted).evaluate(frame, BOX) is False


@pytest.mark.parametrize("invalid", [
    [0.0, 8.0], [[0.0], [8.0], [0.0]], [[[0.0, 8.0, 0.0]]],
    [float("nan"), 8.0, 0.0], [float("inf"), 8.0, 0.0], [float("-inf"), 8.0, 0.0],
])
def test_bad_prediction_never_disappears_into_fusion(frame, invalid):
    with pytest.raises(FaceAnalyzeError, match="^INTERNAL_ERROR$"):
        MiniFasNetPassiveEvaluator(Logits([0, 8, 0]), Logits(invalid)).evaluate(frame, BOX)


def test_no_single_model_or_wrong_role_fallback():
    adapted = Logits([0, 8, 0])
    with pytest.raises(ValueError):
        MiniFasNetPassiveEvaluator(adapted, None)
    with pytest.raises(ValueError):
        MiniFasNetPassiveEvaluator(adapted, adapted, v1se_spec=MINIFASNET_V2)


@pytest.mark.parametrize(("providers", "input_shape", "output_shape"), [
    (["CUDAExecutionProvider", "CPUExecutionProvider"], (1, 3, 80, 80), (1, 3)),
    (["CPUExecutionProvider"], (1, 80, 80, 3), (1, 3)),
    (["CPUExecutionProvider"], (1, 3, 80, 80), (1, 1, 3)),
])
def test_session_adapter_refuses_non_cpu_or_incompatible_shapes(providers, input_shape, output_shape):
    session = SimpleNamespace(
        get_providers=lambda: providers,
        get_inputs=lambda: [SimpleNamespace(type="tensor(float)", shape=input_shape)],
        get_outputs=lambda: [SimpleNamespace(type="tensor(float)", shape=output_shape)],
    )
    with pytest.raises(FaceAnalyzeError, match="^INTERNAL_ERROR$"):
        OrtMiniFasNet(session)


def _varint(value):
    out = bytearray()
    while value > 127:
        out.append((value & 127) | 128)
        value >>= 7
    out.append(value)
    return bytes(out)


def _number(tag, value):
    return _varint(tag << 3) + _varint(value)


def _field(tag, value):
    return _varint((tag << 3) | 2) + _varint(len(value)) + value


def _info(name, dims):
    shape = b"".join(_field(1, _number(1, dim)) for dim in dims)
    tensor_type = _number(1, 1) + _field(2, shape)
    return _field(1, name) + _field(2, _field(1, tensor_type))


def _spatial_mean_graph():
    # ONNX IR 8 / opset 13, only ReduceMean over H,W. No initializers,
    # constants, or trained parameters; the three channels are mock logits.
    axes = _field(1, b"axes") + _number(8, 2) + _number(8, 3) + _number(20, 7)
    keep = _field(1, b"keepdims") + _number(3, 0) + _number(20, 2)
    node = (_field(1, b"image") + _field(2, b"logits") + _field(4, b"ReduceMean")
            + _field(5, axes) + _field(5, keep))
    graph = (_field(1, node) + _field(2, b"synthetic_mean") + _field(11, _info(b"image", (1, 3, 80, 80)))
             + _field(12, _info(b"logits", (1, 3))))
    return _number(1, 8) + _field(7, graph) + _field(8, _number(2, 13))


def test_real_ort_cpu_runs_weightless_three_logit_graph_in_memory():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    options.log_severity_level = 4
    model = _spatial_mean_graph()
    v1se, v2 = (ort.InferenceSession(model, sess_options=options, providers=["CPUExecutionProvider"])
                for _ in range(2))
    assert v1se.get_providers() == v2.get_providers() == ["CPUExecutionProvider"]
    evaluator = MiniFasNetPassiveEvaluator.from_sessions(v1se, v2)
    real = np.broadcast_to(np.array([0, 150, 7], dtype=np.uint8), (160, 200, 3))
    attack = real[:, :, ::-1].copy()
    attack[:, :, 0] = 180
    assert evaluator.evaluate(real, BOX) is True
    assert evaluator.evaluate(attack, BOX) is False
