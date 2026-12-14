"""Inside the pinned runtime image: load four assets and benchmark only synthetic inputs."""

from argparse import ArgumentParser
from pathlib import Path
from time import perf_counter_ns
import json
import math

from perf_common import OPERATIONS, PerfError, distribution, read_spec


def timed_ms() -> float:
    return perf_counter_ns() / 1_000_000


def run(spec: dict, load_only: bool) -> dict:
    import cv2
    import numpy as np
    from app.assets import AssetVerifier
    from app.config import FaceAuthConfig
    from app.main import _load_cpu_runtime
    from app.pad_r02 import MINIFASNET_V1SE, MINIFASNET_V2, MiniFasNetPassiveEvaluator, OrtMiniFasNet, preprocess_minifasnet
    from app.vision_r01 import SFaceRecognizer, YuNetDetector, normalize_model_embedding

    cfg = FaceAuthConfig.from_env()
    if (cfg.model_dir != Path("/models") or cfg.manifest_path != Path("/models/manifest.json")
            or cfg.internal_token or (cfg.ort_intra_op_threads, cfg.ort_inter_op_threads, cfg.analyze_timeout_ms) != (2, 1, 4500)):
        raise PerfError("PERF_CONTAINER_CONFIG_INVALID")
    cv2.setNumThreads(2)
    if load_only:
        begin = timed_ms()
        pipeline = _load_cpu_runtime(cfg)
        elapsed = timed_ms() - begin
        if pipeline is None:
            raise PerfError("PERF_FRESH_RUNTIME_LOAD_FAILED")
        return {"method": "_load_cpu_runtime, already imported Python modules", "load_ms": elapsed}

    paths, sessions = AssetVerifier(cfg).verify_with_sessions()
    if any(session.get_providers() != ["CPUExecutionProvider"] for session in sessions.values()):
        raise PerfError("PERF_NON_CPU_PROVIDER")
    detector = YuNetDetector(paths["yunet"])
    recognizer = SFaceRecognizer(paths["sface"])
    v1se = OrtMiniFasNet(sessions["minifasnet_v1se"])
    v2 = OrtMiniFasNet(sessions["minifasnet_v2"])
    dual = MiniFasNetPassiveEvaluator(v1se, v2)
    settings = spec["microbench"]
    inputs = settings["inputs"]

    def flat(width: int, height: int, color: list[int]):
        pixels = np.empty((height, width, 3), dtype=np.uint8)
        pixels[:] = color
        return pixels

    small = flat(320, 240, inputs["yunet_bgr_uint8"])
    large = flat(640, 480, inputs["yunet_bgr_uint8"])
    aligned = flat(112, 112, inputs["sface_bgr_uint8"])
    width, height = inputs["pad_frame_wh"]
    y, x = np.indices((height, width), dtype=np.uint16)
    pad_frame = np.stack(((x * 3 + y) % 256, (x + y * 2) % 256, (y * 3 + 53) % 256), axis=-1).astype(np.uint8)
    box = tuple(inputs["pad_bbox_xywh"])
    input_v1se = preprocess_minifasnet(pad_frame, box, MINIFASNET_V1SE)
    input_v2 = preprocess_minifasnet(pad_frame, box, MINIFASNET_V2)

    callbacks = (
        lambda: detector.detect(small), lambda: detector.detect(large),
        lambda: normalize_model_embedding(recognizer.embed(aligned)),
        lambda: v1se.predict(input_v1se), lambda: v2.predict(input_v2), lambda: dual.evaluate(pad_frame, box),
    )

    def check(label: str, result: object) -> bool:
        if label.startswith("yunet_"):
            return type(result) is list and not result
        if label.startswith("sface_"):
            return (len(result) == 128 and all(math.isfinite(v) for v in result)
                    and math.isclose(math.fsum(v * v for v in result), 1.0, abs_tol=1e-6))
        if label.endswith("_fusion"):
            return type(result) is bool
        return (isinstance(result, np.ndarray) and result.shape in {(1, 3), (3,)}
                and result.dtype == np.float32 and bool(np.isfinite(result).all()))

    operations = {}
    for label, fn in zip(OPERATIONS, callbacks, strict=True):
        measurements = []
        for i in range(settings["warmups_per_operation"] + settings["samples_per_operation"]):
            begin = timed_ms()
            value = fn()
            dt = timed_ms() - begin
            if not check(label, value):
                raise PerfError("PERF_INVALID_SYNTHETIC_MODEL_OUTPUT")
            if i >= settings["warmups_per_operation"]:
                measurements.append(dt)
        operations[label] = {**distribution(measurements), "output_validation_failures": 0}
    return {"operations": operations, "provider": "CPUExecutionProvider", "warmups_per_operation": settings["warmups_per_operation"]}


def main() -> int:
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--spec-sha256", required=True)
    parser.add_argument("--load-only", action="store_true")
    args = parser.parse_args()
    try:
        spec = read_spec(Path(__file__).with_name("perf_spec.json"), args.spec_sha256)
        data = run(spec, args.load_only)
        print(json.dumps({"status": "PASS", "spec_sha256": args.spec_sha256, **data}, allow_nan=False, sort_keys=True))
        return 0
    except PerfError as error:
        print(json.dumps({"status": "FAIL", "reason": str(error)}, sort_keys=True))
    except Exception:
        print('{"status":"FAIL","reason":"PERF_MODEL_EXECUTION_FAILED"}')
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
