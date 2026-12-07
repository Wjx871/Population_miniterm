"""P2-B.2 pre-registered synthetic CPU equivalence; no images or tensor output."""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass, field
import hashlib
import hmac
import json
from pathlib import Path
import re
import sys
from time import monotonic

import numpy as np


HERE = Path(__file__).resolve().parent
SERVICE_ROOT = HERE.parent.parent
SPEC_PATH = HERE / "equivalence_spec.json"
SPEC_SIZES = {
    "p2-b.2-minifasnet-equivalence-v1": (26, 1040),
    "p2-b.2-minifasnet-equivalence-v2": (52, 2080),
}
ROLES = ("minifasnet_v1se", "minifasnet_v2")
CHW = (3, 80, 80)
SHAPE = (1, *CHW)
OUTPUT_SHAPE = (1, 3)
X = np.arange(80, dtype=np.int64)[None, None, :]
Y = np.arange(80, dtype=np.int64)[None, :, None]
CHANNEL = np.arange(3, dtype=np.int64)[:, None, None]
U, V = X / 79, Y / 79


def sha256(blob: bytes) -> str:
    return hashlib.sha256(blob).hexdigest()


def valid_hash(value: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{64}", value):
        raise argparse.ArgumentTypeError("expected lowercase SHA-256")
    return value


class VerificationError(Exception):
    """Fixed code suitable for recording without disclosing paths or tensors."""


def read_spec(spec_path: Path, expected_sha: str | None) -> tuple[dict, str]:
    data = spec_path.read_bytes()
    digest = sha256(data)
    if expected_sha is not None and not hmac.compare_digest(digest, expected_sha):
        raise VerificationError("SPEC_SHA256_MISMATCH")
    spec = json.loads(data)
    phases = spec["interpolation"]
    sizes = phases["steps_per_pair"], phases["probe_count"]
    if (
        tuple(spec["roles"]) != ROLES or tuple(spec["tensor"]["shape"]) != SHAPE
        or spec["tensor"]["dtype"] != "float32" or spec["tensor"]["channel_order"] != "BGR"
        or spec["tensor"]["range"] != [0, 255]
        or spec["rng"]["algorithm"] != "numpy.random.PCG64" or spec["rng"]["seed"] != 20261207
        or spec["rng"]["role_stride"] != 1099511627776
        or spec["base_samples_per_role"] != 256 or len(spec["base_families"]) != 6
        or sum(f["count"] for f in spec["base_families"]) != 256
        or any(type(n) is not int for n in sizes) or SPEC_SIZES.get(spec["spec_id"]) != sizes
        or len(phases["endpoints"]) != 20
        or len(phases["endpoint_pairs"]) != 40 or len({tuple(p) for p in phases["endpoint_pairs"]}) != 40
    ):
        raise VerificationError("SPEC_CONTRACT_MISMATCH")
    return spec, digest


def _signed_noise(rng: np.random.Generator, shape: tuple[int, ...]) -> np.ndarray:
    return 2 * rng.random(shape, dtype=np.float64) - 1


def _base_values(family: str, j: int, spec: dict, rng: np.random.Generator) -> np.ndarray:
    if family == "base-constant":
        return np.asarray(spec["constant_values"][j], dtype=np.float64)
    if family == "base-low-contrast":
        return 16 + (13 * j % 224) + (0.125 + 0.25 * (j % 8)) * _signed_noise(rng, CHW)
    if family == "base-uniform-noise":
        return 255 * rng.random(CHW, dtype=np.float64)
    if family == "base-gradient":
        ramp = (U, V, (U + V) / 2, (1 - U + V) / 2)[j % 4]
        if j // 4 % 2:
            ramp = 1 - ramp
        lo, hi = 11 * j % 70, 255 - (7 * j % 70)
        return lo + (hi - lo) * ramp
    if family == "base-spatial-frequency":
        stride = (1, 2, 3, 4, 5, 8, 10, 16)[j % 8]
        pos = (X, Y, X + Y)[j // 8 % 3] + CHANNEL + j // 24
        return 127.5 + (24 + 8 * (j % 12)) * (1 - 2 * (pos // stride % 2))
    if family == "base-channel-extreme":
        if j < 6:
            return 255 * (((j + 1) >> CHANNEL) & 1)
        q = j - 6
        variable = q % 3
        fixed = iter((255 * (q // 3 % 2), 255 * (1 - q // 3 % 2)))
        raster = 255 * (((X + 2 * Y + q) // (1 + q // 6)) % 2)
        planes = [raster if b == variable else next(fixed) for b in range(3)]
        return np.concatenate([np.broadcast_to(v, (1, 80, 80)) for v in planes])
    raise VerificationError("UNKNOWN_BASE_FAMILY")


def _endpoint(parameters: list, rng: np.random.Generator) -> np.ndarray:
    light, chroma, gx, gy, periodic, kx, ky, coarse, fine = parameters
    values = light + np.asarray(chroma, dtype=np.float64)[:, None, None] + gx * (2 * U - 1) + gy * (2 * V - 1)
    if periodic:
        ix = (X + np.array([0, 1, 3])[:, None, None]) // kx if kx else 0
        iy = (Y + np.array([0, 2, 1])[:, None, None]) // ky if ky else 0
        values = values + periodic * (1 - 2 * ((ix + iy) % 2))
    if coarse:
        blocks = _signed_noise(rng, (3, 10, 10)).repeat(8, axis=1).repeat(8, axis=2)
        values = values + coarse * blocks
    if fine:
        values = values + fine * _signed_noise(rng, CHW)
    return np.clip(values, 0, 255)


def _tensor(values: np.ndarray) -> np.ndarray:
    return np.ascontiguousarray(np.broadcast_to(np.clip(values, 0, 255), SHAPE), dtype=np.float32)


def iter_samples(spec: dict, role: str):
    cfg = spec["rng"]
    bitgen = np.random.PCG64(cfg["seed"])
    bitgen.advance(ROLES.index(role) * cfg["role_stride"])
    rng = np.random.Generator(bitgen)
    for family in spec["base_families"]:
        for j in range(family["count"]):
            yield f"{family['id']}-{j:03d}", _tensor(_base_values(family["id"], j, spec, rng))
    cfg = spec["interpolation"]
    steps = cfg["steps_per_pair"]
    for pair, (name_a, name_b) in enumerate(cfg["endpoint_pairs"], start=1):
        a = _endpoint(cfg["endpoints"][name_a], rng)
        b = _endpoint(cfg["endpoints"][name_b], rng)
        for step in range(1, steps + 1):
            frac = step / (steps + 1)
            yield f"probe-{pair:02d}-{step:02d}", _tensor((1 - frac) * a + frac * b)


def audited_samples(spec: dict, role: str, summary: dict):
    """Stream validated inputs and record a portable digest, with no tensor files."""
    seen, probes = set(), set()
    families = Counter()
    digest = hashlib.sha256()
    minimum, maximum = 255.0, 0.0
    for ident, tensor in iter_samples(spec, role):
        if ident in seen or tensor.shape != SHAPE or tensor.dtype != np.float32 or not tensor.flags.c_contiguous:
            raise VerificationError("CORPUS_INVALID_ID_OR_TENSOR")
        lo, hi = float(tensor.min()), float(tensor.max())
        if not np.isfinite(tensor).all() or lo < 0 or hi > 255:
            raise VerificationError("CORPUS_INVALID_RANGE")
        minimum, maximum = min(minimum, lo), max(maximum, hi)
        sample_bytes = tensor.astype("<f4", copy=False).tobytes(order="C")
        digest.update(ident.encode("ascii") + b"\0")
        digest.update(sample_bytes)
        seen.add(ident)
        probe_sha256 = None
        if ident.startswith("probe-"):
            probe_sha256 = sha256(sample_bytes)
            probes.add(probe_sha256)
            families["probe"] += 1
        else:
            families[ident.rsplit("-", 1)[0]] += 1
        yield ident, tensor, probe_sha256
    expected = {f["id"]: f["count"] for f in spec["base_families"]}
    expected["probe"] = spec["interpolation"]["probe_count"]
    if families != expected or len(probes) != expected["probe"]:
        raise VerificationError("CORPUS_COUNT_OR_UNIQUE_PROBE_MISMATCH")
    summary.update({"families": dict(families), "unique_probe_tensors": len(probes), "range": [minimum, maximum],
                    "case_count": len(seen), "non_finite_count": 0, "id_tensor_stream_sha256": digest.hexdigest()})


@dataclass
class Comparisons:
    failures: dict[str, list[str]] = field(default_factory=lambda: defaultdict(list))
    maxima: dict[str, float] = field(default_factory=dict)
    maximum_ids: dict[str, str] = field(default_factory=dict)

    def max(self, key: str, value: float, ident: str) -> None:
        if key not in self.maxima or value > self.maxima[key]:
            self.maxima[key] = value
            self.maximum_ids[key] = ident

    def fail(self, code: str, ident: str) -> None:
        self.failures[code].append(ident)

    def evidence(self) -> dict:
        return {"maxima": self.maxima, "maximum_case_ids": self.maximum_ids,
                "failure_counts": {code: len(ids) for code, ids in self.failures.items()},
                "failure_ids": dict(self.failures)}


def compare_logits(ref: np.ndarray, got: np.ndarray, cfg: dict, stats: Comparisons, ident: str) -> None:
    ref64 = ref.astype(np.float64)
    diff = np.abs(got.astype(np.float64) - ref64)
    worst = float(diff.max())
    stats.max("logit_abs", worst, ident)
    if np.any(diff > cfg["logit_absolute_term"] + cfg["logit_relative_term"] * np.abs(ref64)):
        stats.fail("LOGIT_ELEMENT_TOLERANCE", ident)
    if worst > cfg["logit_global_max_abs"]:
        stats.fail("LOGIT_GLOBAL_TOLERANCE", ident)


def compare_probabilities(ref: np.ndarray, got: np.ndarray, cfg: dict, stats: Comparisons, ident: str) -> None:
    diff = float(np.abs(got - ref).max())
    stats.max("probability_abs", diff, ident)
    if diff > cfg["probability_max_abs"]:
        stats.fail("PROBABILITY_TOLERANCE", ident)
    if int(np.argmax(ref)) != int(np.argmax(got)):
        stats.fail("ARGMAX_FLIP", ident)


def update_coverage(coverage: dict[str, dict[str, tuple[str, str]]], cfg: dict, ident: str, real: float,
                    v1se_sha256: str | None, v2_sha256: str | None) -> None:
    if not ident.startswith("probe-"):
        return
    if v1se_sha256 is None or v2_sha256 is None:
        raise VerificationError("PROBE_FINGERPRINT_MISSING")
    for band in cfg["coverage_bins"]:
        upper_ok = real <= band["hi"] if band["hi_inclusive"] else real < band["hi"]
        if band["lo"] <= real and upper_ok:
            coverage[band["id"]][ident] = (v1se_sha256, v2_sha256)


def _runtime(spec: dict, report: dict):
    if sys.platform != "linux":
        raise VerificationError("MODEL_RUN_REQUIRES_ISOLATED_LINUX")
    # Run this entry point only inside the separately approved offline container.
    sys.path.insert(0, str(SERVICE_ROOT))
    from app import pad_r02 as pad
    from app.assets import _cpu_session_from_bytes
    import cv2
    import onnxruntime as ort
    import torch
    from convert_minifasnet import load_reference

    cfg = spec["acceptance"]
    policy = pad.PadPolicy()
    models = (pad.MINIFASNET_V1SE, pad.MINIFASNET_V2)
    if (policy.version != cfg["policy_version"] or policy.passive_real_threshold != cfg["threshold"]
            or policy.per_model_min_real_probability != cfg["per_model_floor"]
            or tuple(m.role for m in models) != ROLES or [m.weight for m in models] != cfg["role_weights"]
            or any(m.real_class_index != cfg["real_class"] for m in models)):
        raise VerificationError("PRODUCTION_POLICY_DRIFT")
    torch.set_num_threads(spec["runtime"]["intra_threads"])
    torch.set_num_interop_threads(spec["runtime"]["inter_threads"])
    report["versions"].update(torch=torch.__version__, onnxruntime=ort.__version__, opencv=cv2.__version__)
    report["production_evaluator_sha256"] = sha256(Path(pad.__file__).read_bytes())
    return torch, pad, _cpu_session_from_bytes, load_reference


@dataclass(frozen=True)
class CaseOutput:
    ref_logits: np.ndarray | None
    ort_logits: np.ndarray | None
    ref_prob: np.ndarray | None
    ort_prob: np.ndarray | None
    probe_sha256: str | None


def _verified_target(pad, session_factory, path: Path, digest: str, cfg: dict):
    blob = path.read_bytes()
    if not hmac.compare_digest(sha256(blob), digest):
        raise VerificationError("ONNX_SHA256_MISMATCH")
    session = session_factory(blob, intra_threads=cfg["intra_threads"], inter_threads=cfg["inter_threads"],
                              external_folder_blocker=path)
    session.disable_fallback()
    inputs, outputs = session.get_inputs(), session.get_outputs()
    if (session.get_providers() != [cfg["provider"]] or len(inputs) != 1 or len(outputs) != 1
            or inputs[0].name != cfg["input_name"] or tuple(inputs[0].shape) != SHAPE
            or outputs[0].name != cfg["output_name"] or tuple(outputs[0].shape) != OUTPUT_SHAPE):
        raise VerificationError("ONNX_RUNTIME_CONTRACT_MISMATCH")
    return pad.OrtMiniFasNet(session), len(blob)


def _collect_role(spec: dict, role: str, files: tuple, runtime: tuple, report: dict) -> dict[str, CaseOutput]:
    torch, pad, session_factory, load_reference = runtime
    checkpoint, checkpoint_sha, onnx, onnx_sha = files
    clock = monotonic()
    print(json.dumps({"event": "role_started", "role": role}), file=sys.stderr, flush=True)
    report.update(checkpoint_sha256=checkpoint_sha, onnx_sha256=onnx_sha, corpus={})
    report["stage"] = "open_reference"
    model = load_reference(role, checkpoint, checkpoint_sha)
    if model.training or any(t.device.type != "cpu" for t in (*model.parameters(), *model.buffers())):
        raise VerificationError("TORCH_REFERENCE_MUST_BE_CPU_EVAL")
    report["stage"] = "open_target"
    if onnx.name != f"{role}.onnx":
        raise VerificationError("ONNX_ROLE_FILENAME_MISMATCH")
    target, report["onnx_bytes"] = _verified_target(pad, session_factory, onnx, onnx_sha, spec["runtime"])
    report["stage"] = "compare_samples"
    cases, stats = {}, Comparisons()
    cfg = spec["acceptance"]
    comparable = 0
    with torch.inference_mode():
        for ident, tensor, probe_sha256 in audited_samples(spec, role, report["corpus"]):
            report["last_case_id"] = ident
            # Preserve identical values even if a model uses an in-place operator.
            ref_t = model(torch.from_numpy(tensor.copy()))
            got = target.predict(tensor)
            if (not isinstance(ref_t, torch.Tensor) or ref_t.device.type != "cpu" or ref_t.dtype != torch.float32
                    or tuple(ref_t.shape) != OUTPUT_SHAPE):
                raise VerificationError("TORCH_OUTPUT_CONTRACT_MISMATCH")
            if not isinstance(got, np.ndarray) or got.dtype != np.float32 or got.shape != OUTPUT_SHAPE:
                raise VerificationError("ONNX_OUTPUT_CONTRACT_MISMATCH")
            ref = ref_t.numpy()
            ref_valid, got_valid = np.isfinite(ref).all(), np.isfinite(got).all()
            if not ref_valid:
                stats.fail("REFERENCE_NON_FINITE", ident)
            if not got_valid:
                stats.fail("TARGET_NON_FINITE", ident)
            if ref_valid and got_valid:
                compare_logits(ref, got, cfg, stats, ident)
            p_ref = pad.softmax_logits(ref) if ref_valid else None
            p_got = pad.softmax_logits(got) if got_valid else None
            if p_ref is not None and p_got is not None:
                compare_probabilities(p_ref, p_got, cfg, stats, ident)
                comparable += 1
            if p_ref is not None:
                p_torch = torch.softmax(ref_t, dim=1, dtype=torch.float32).numpy()[0]
                if not np.isfinite(p_torch).all():
                    stats.fail("TORCH_SOFTMAX_NON_FINITE", ident)
                else:
                    stats.max("torch_float32_vs_production_float64_softmax_abs",
                              float(np.abs(p_torch - p_ref).max()), ident)
            cases[ident] = CaseOutput(ref.copy() if ref_valid else None, got.copy() if got_valid else None,
                                     p_ref, p_got, probe_sha256)
    report.pop("last_case_id", None)
    report.update(stage="complete", comparable_cases=comparable, elapsed_seconds=monotonic() - clock, **stats.evidence())
    print(json.dumps({"event": "role_completed", "role": role, "elapsed_seconds": report["elapsed_seconds"]}),
          file=sys.stderr, flush=True)
    return cases


@dataclass(frozen=True)
class _CachedLogits:
    logits: np.ndarray

    def predict(self, _tensor: np.ndarray) -> np.ndarray:
        return self.logits


def _compare_fused(spec: dict, pad, left: dict[str, CaseOutput], right: dict[str, CaseOutput]) -> dict:
    cfg = spec["acceptance"]
    coverage: dict[str, dict[str, tuple[str, str]]] = {band["id"]: {} for band in cfg["coverage_bins"]}
    stats = Comparisons()
    frame = np.zeros((12, 12, 3), dtype=np.uint8)
    bbox = (2.0, 2.0, 2.0, 2.0)
    matched = 0
    for ident, a in left.items():
        if ident not in right:
            raise VerificationError("ROLE_CASE_IDS_MISMATCH")
        b = right[ident]
        if a.ref_prob is None or b.ref_prob is None:
            continue  # A non-finite reference was already recorded against its role.
        p_ref = np.average([a.ref_prob, b.ref_prob], axis=0, weights=cfg["role_weights"])
        update_coverage(coverage, cfg, ident, float(p_ref[cfg["real_class"]]), a.probe_sha256, b.probe_sha256)
        if a.ort_prob is None or b.ort_prob is None:
            continue  # Coverage depends only on the reference; the non-finite target still fails.
        matched += 1
        p_got = np.average([a.ort_prob, b.ort_prob], axis=0, weights=cfg["role_weights"])
        compare_probabilities(p_ref, p_got, cfg, stats, ident)
        ref_judge = pad.MiniFasNetPassiveEvaluator(_CachedLogits(a.ref_logits), _CachedLogits(b.ref_logits))
        got_judge = pad.MiniFasNetPassiveEvaluator(_CachedLogits(a.ort_logits), _CachedLogits(b.ort_logits))
        # The blank crop only calls the genuine production evaluator using cached synthetic logits.
        if ref_judge.evaluate(frame, bbox) != got_judge.evaluate(frame, bbox):
            stats.fail("EVALUATOR_FLIP", ident)
    bins = []
    for band in cfg["coverage_bins"]:
        hits = coverage[band["id"]]
        distinct_tensor_pair_count = len(set(hits.values()))
        bins.append({**band, "distinct_count": len(hits), "ids": sorted(hits),
                     "distinct_tensor_pair_count": distinct_tensor_pair_count,
                     "tensor_pair_sha256_by_id": hits,
                     "pass": distinct_tensor_pair_count == len(hits) >= band["min_distinct"]})
    return {"comparable_pairs": matched, "coverage": bins, **stats.evidence()}


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate-only", action="store_true", help="check synthetic corpus without loading models")
    parser.add_argument("--spec", type=Path, default=SPEC_PATH, help="registered equivalence spec (default: v1)")
    parser.add_argument("--spec-sha256", type=valid_hash, help="SHA-256 frozen by the pre-run review")
    for prefix in ("v1se", "v2"):
        for name in ("checkpoint", "onnx"):
            parser.add_argument(f"--{prefix}-{name}", type=Path)
            parser.add_argument(f"--{prefix}-{name}-sha256", type=valid_hash)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    files = [tuple(getattr(args, f"{prefix}_{suffix}") for suffix in (
        "checkpoint", "checkpoint_sha256", "onnx", "onnx_sha256")) for prefix in ("v1se", "v2")]
    if args.generate_only and any(value is not None for role in files for value in role):
        parser.error("--generate-only does not accept model arguments")
    if not args.generate_only and (args.spec_sha256 is None or any(None in role for role in files)):
        parser.error("full verification requires the frozen spec hash and both roles' model paths and hashes")
    report = {"status": "FAIL", "stage": "spec", "versions": {"python": sys.version.split()[0], "numpy": np.__version__},
              "roles": {}}
    try:
        spec, digest = read_spec(args.spec, args.spec_sha256)
        report.update(spec_id=spec["spec_id"], spec_sha256=digest, verifier_sha256=sha256(Path(__file__).read_bytes()),
                      generator=spec["rng"], tensor=spec["tensor"])
        if args.generate_only:
            report["stage"] = "generate"
            for role in ROLES:
                summary = report["roles"][role] = {}
                for _ in audited_samples(spec, role, summary):
                    pass
            report.update(status="GENERATION_ONLY", stage="complete")
            rc = 0
        else:
            report["stage"] = "runtime_setup"
            runtime = _runtime(spec, report)
            report["runtime"] = spec["runtime"]
            reference_assets, target_assets = ({role_file[i] for role_file in files} for i in (1, 3))
            if len(reference_assets) != 2 or len(target_assets) != 2:
                raise VerificationError("ROLE_ASSETS_MUST_BE_DISTINCT")
            case_tables = []
            for role, role_files in zip(ROLES, files, strict=True):
                report["stage"] = role
                role_report = report["roles"][role] = {}
                case_tables.append(_collect_role(spec, role, role_files, runtime, role_report))
            report["stage"] = "fusion"
            fused = report["fusion"] = _compare_fused(spec, runtime[1], *case_tables)
            report["global_max_abs_logit_error"] = max((r["maxima"].get("logit_abs", 0.0)
                                                         for r in report["roles"].values()), default=0.0)
            computed = spec["base_samples_per_role"] + spec["interpolation"]["probe_count"]
            failures = []
            if any(r["failure_counts"] for r in report["roles"].values()):
                failures.append("ROLE_COMPARISON_FAILED")
            if fused["comparable_pairs"] != computed or fused["failure_counts"]:
                failures.append("FUSED_COMPARISON_FAILED_OR_INCOMPLETE")
            if not all(b["pass"] for b in fused["coverage"]):
                failures.append("THRESHOLD_COVERAGE_INSUFFICIENT")
            if report["global_max_abs_logit_error"] > spec["acceptance"]["logit_global_max_abs"]:
                failures.append("MAX_LOGIT_ERROR_EXCEEDED")
            report.update(status="FAIL" if failures else "PASS", stage="complete", failure_reasons=failures)
            rc = 1 if failures else 0
    except VerificationError as exc:
        report["error_code"] = str(exc)
        rc = 2
    except Exception as exc:
        # Raw framework errors may contain paths, samples or local configuration.
        report["error_code"] = "VERIFIER_EXECUTION_FAILED"
        report["exception_type"] = type(exc).__name__
        rc = 2
    print(json.dumps(report, ensure_ascii=True, allow_nan=False, sort_keys=True))
    return rc


if __name__ == "__main__":
    sys.exit(main())
