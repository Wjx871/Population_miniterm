"""Convert only the two audited MiniFASNet checkpoints in the isolated CPU container."""

import argparse
from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import re
import sys


@dataclass(frozen=True)
class Asset:
    checkpoint: str
    output: str
    size_bytes: int
    git_blob_sha1: str


ASSETS = {
    "minifasnet_v1se": Asset(
        "4_0_0_80x80_MiniFASNetV1SE.pth", "minifasnet_v1se.onnx", 1856130,
        "55a25b316ef33ced3925687007a31a5e306990db",
    ),
    "minifasnet_v2": Asset(
        "2.7_80x80_MiniFASNetV2.pth", "minifasnet_v2.onnx", 1849453,
        "47c4af2023fb072c0f5b0e0ade4824053a0558e1",
    ),
}
INPUT_SHAPE = (1, 3, 80, 80)
OUTPUT_SHAPE = (1, 3)
OPSET = 17
IR_VERSION = 8
MAX_ONNX_BYTES = 8 * 1024 * 1024
TORCH_VERSION = "2.15.0+cpu"
ONNX_VERSION = "1.23.2"
ONNX_OPS = frozenset({
    "Add", "BatchNormalization", "Concat", "Constant", "Conv", "Flatten", "Gather", "Gemm",
    "GlobalAveragePool", "Identity", "MatMul", "Mul", "PRelu", "Relu", "Reshape", "Shape",
    "Sigmoid", "Unsqueeze",
})


class ConversionError(ValueError):
    """A failure category that can be logged without checkpoint or tensor data."""


def _read_audited_source(role, checkpoint, expected_sha256):
    asset = ASSETS.get(role)
    if asset is None:
        raise ConversionError("ROLE_UNSUPPORTED")
    checkpoint = Path(checkpoint)
    if checkpoint.name != asset.checkpoint:
        raise ConversionError("CHECKPOINT_NAME_INVALID")
    if not isinstance(expected_sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha256):
        raise ConversionError("EXPECTED_SHA256_INVALID")

    from audit_legacy_checkpoint import audited_snapshot

    # The read-only source is structurally audited before torch is imported. The very
    # same immutable byte string passes to torch; the path is never reopened by it.
    try:
        snapshot, manifest = audited_snapshot(checkpoint)
    except (OSError, ValueError):
        raise ConversionError("CHECKPOINT_AUDIT_FAILED") from None
    if (type(snapshot) is not bytes or len(snapshot) != asset.size_bytes
            or manifest.get("filename") != asset.checkpoint
            or manifest.get("sizeBytes") != asset.size_bytes):
        raise ConversionError("CHECKPOINT_IDENTITY_INVALID")

    sha256 = hashlib.sha256(snapshot).hexdigest()
    git_blob = hashlib.sha1(usedforsecurity=False)  # Git object identity, not the SHA-256 trust anchor.
    git_blob.update(f"blob {len(snapshot)}\0".encode("ascii"))
    git_blob.update(snapshot)
    git_blob_sha1 = git_blob.hexdigest()
    if (not hmac.compare_digest(sha256, expected_sha256) or manifest.get("sha256") != sha256
            or not hmac.compare_digest(git_blob_sha1, asset.git_blob_sha1)
            or manifest.get("gitBlobSha1") != git_blob_sha1):
        raise ConversionError("CHECKPOINT_HASH_MISMATCH")
    return snapshot, {"filename": asset.checkpoint, "sizeBytes": len(snapshot),
                      "sha256": sha256, "gitBlobSha1": git_blob_sha1}


def _load_approved_torch():
    if os.environ.get("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "").lower() in {"1", "y", "yes", "true"}:
        raise ConversionError("WEIGHTS_ONLY_ENV_CONFLICT")
    os.environ["TORCH_FORCE_WEIGHTS_ONLY_LOAD"] = "1"
    try:
        import torch
    except ImportError:
        raise ConversionError("TORCH_UNAVAILABLE") from None
    if (torch.__version__ != TORCH_VERSION or torch.version.cuda is not None
            or torch.version.hip is not None):
        raise ConversionError("TORCH_CPU_VERSION_MISMATCH")
    # PyTorch 2.15.0 registers these two classes while importing device_mesh.
    builtin_mesh_globals = {
        ("torch.distributed._mesh_layout", "_FlatLayout"),
        ("torch.distributed._mesh_layout", "_MeshLayout"),
    }
    if any(
        not isinstance(g, type)
        or (getattr(g, "__module__", None), getattr(g, "__qualname__", None)) not in builtin_mesh_globals
        for g in torch.serialization.get_safe_globals()
    ):
        raise ConversionError("TORCH_USER_GLOBALS_PRESENT")
    return torch


def _normalize_state(state):
    if type(state) not in (dict, OrderedDict) or not state or any(type(key) is not str for key in state):
        raise ConversionError("STATE_MAPPING_INVALID")
    prefix = "module."
    has_prefix = [key.startswith(prefix) for key in state]
    if any(has_prefix) and not all(has_prefix):
        raise ConversionError("STATE_PREFIX_MIXED")
    normalized = OrderedDict()
    for key, value in state.items():
        name = key.removeprefix(prefix) if has_prefix[0] else key
        if not name or name.startswith(prefix) or name in normalized:
            raise ConversionError("STATE_KEY_CONFLICT")
        normalized[name] = value
    return normalized


def _load_reference(role, checkpoint, expected_sha256):
    snapshot, source_report = _read_audited_source(role, checkpoint, expected_sha256)
    torch = _load_approved_torch()
    from minifasnet_arch import build_reference

    try:
        raw_state = torch.load(io.BytesIO(snapshot), map_location="cpu", weights_only=True)
    except Exception:
        raise ConversionError("TORCH_WEIGHTS_ONLY_LOAD_FAILED") from None
    state = _normalize_state(raw_state)
    with torch.device("cpu"), torch.no_grad():
        model = build_reference(role).to(device="cpu", dtype=torch.float32).eval()
        reference = model.state_dict()
        if state.keys() != reference.keys():
            raise ConversionError("STATE_KEYS_MISMATCH")
        for key, expected in reference.items():
            actual = state[key]
            if (type(actual) is not torch.Tensor or actual.device.type != "cpu"
                    or actual.layout != torch.strided or actual.dtype != expected.dtype
                    or actual.shape != expected.shape):
                raise ConversionError("STATE_TENSOR_CONTRACT_MISMATCH")
            if not torch.isfinite(actual).all().item():
                raise ConversionError("STATE_NONFINITE")
        try:
            model.load_state_dict(state, strict=True)
        except RuntimeError:
            raise ConversionError("STATE_STRICT_LOAD_FAILED") from None
    return model, source_report


def load_reference(role, checkpoint, expected_sha256):
    """Return the exact audited PyTorch reference in CPU eval mode."""
    model, _ = _load_reference(role, checkpoint, expected_sha256)
    return model


def _check_tensor_signature(value, name, expected_shape, onnx):
    if value.name != name or not value.type.HasField("tensor_type"):
        raise ConversionError("ONNX_SIGNATURE_INVALID")
    tensor = value.type.tensor_type
    if (tensor.elem_type != onnx.TensorProto.FLOAT or not tensor.HasField("shape")
            or len(tensor.shape.dim) != len(expected_shape)
            or any(not dim.HasField("dim_value") or dim.dim_value != size
                   for dim, size in zip(tensor.shape.dim, expected_shape))):
        raise ConversionError("ONNX_SIGNATURE_INVALID")


def _check_onnx(data, onnx):
    if not data or len(data) > MAX_ONNX_BYTES:
        raise ConversionError("ONNX_SIZE_INVALID")
    try:
        model = onnx.load_model(io.BytesIO(data), load_external_data=False)
    except Exception:
        raise ConversionError("ONNX_PARSE_FAILED") from None
    imports = [(item.domain, item.version) for item in model.opset_import]
    if (model.ir_version != IR_VERSION or imports != [("", OPSET)]
            or model.functions or model.training_info or model.domain or not model.HasField("graph")):
        raise ConversionError("ONNX_IR_OPSET_OR_GRAPH_INVALID")
    if len(model.graph.input) != 1 or len(model.graph.output) != 1:
        raise ConversionError("ONNX_SIGNATURE_INVALID")
    _check_tensor_signature(model.graph.input[0], "images", INPUT_SHAPE, onnx)
    _check_tensor_signature(model.graph.output[0], "logits", OUTPUT_SHAPE, onnx)
    if {tensor.name for tensor in model.graph.initializer} & {"images", "logits"}:
        raise ConversionError("ONNX_SIGNATURE_INVALID")

    # Inspect every populated message field, including graph-valued attributes,
    # constant tensors and both values and indices of sparse tensor attributes.
    pending = [(model, 0)]
    operators = set()
    node_count = 0
    while pending:
        message, depth = pending.pop()
        if depth > 64:
            raise ConversionError("ONNX_NESTING_EXCEEDED")
        if isinstance(message, onnx.TensorProto):
            if message.external_data or message.data_location != onnx.TensorProto.DEFAULT:
                raise ConversionError("ONNX_EXTERNAL_DATA_FORBIDDEN")
        elif isinstance(message, onnx.NodeProto):
            if message.domain or getattr(message, "overload", "") or message.op_type not in ONNX_OPS:
                raise ConversionError("ONNX_OPERATOR_NOT_APPROVED")
            operators.add(message.op_type)
            node_count += 1
        for field, value in message.ListFields():
            if field.message_type is None:
                continue
            repeated = getattr(field, "is_repeated", None)
            if repeated is None:
                repeated = field.label == field.LABEL_REPEATED
            if repeated:
                pending.extend((child, depth + 1) for child in value)
            else:
                pending.append((value, depth + 1))
    if not node_count:
        raise ConversionError("ONNX_NO_NODES")
    try:
        onnx.checker.check_model(model, full_check=True)
    except Exception:
        raise ConversionError("ONNX_FULL_CHECK_FAILED") from None
    return {"irVersion": IR_VERSION, "opset": OPSET, "nodeCount": node_count,
            "operators": sorted(operators), "externalData": False,
            "input": {"name": "images", "shape": INPUT_SHAPE, "dtype": "float32"},
            "output": {"name": "logits", "shape": OUTPUT_SHAPE, "dtype": "float32"}}


def _export(model):
    torch = _load_approved_torch()
    try:
        import onnx
    except ImportError:
        raise ConversionError("ONNX_UNAVAILABLE") from None
    if onnx.__version__ != ONNX_VERSION:
        raise ConversionError("ONNX_VERSION_MISMATCH")
    torch.set_num_threads(2)
    buffer = io.BytesIO()
    with torch.inference_mode():
        example = torch.zeros(INPUT_SHAPE, dtype=torch.float32, device="cpu")
        try:
            torch.onnx.export(
                model, (example,), buffer, dynamo=False, opset_version=OPSET, external_data=False,
                input_names=["images"], output_names=["logits"], dynamic_axes=None,
                keep_initializers_as_inputs=False,
            )
        except Exception:
            raise ConversionError("ONNX_EXPORT_FAILED") from None
    data = buffer.getvalue()
    metadata = _check_onnx(data, onnx)
    return data, {**metadata, "torchVersion": str(torch.__version__), "onnxVersion": onnx.__version__}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--role", required=True, choices=ASSETS)
    parser.add_argument("--checkpoint", required=True, type=Path)
    parser.add_argument("--expected-sha256", required=True)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        if args.output.name != ASSETS[args.role].output:
            raise ConversionError("OUTPUT_NAME_INVALID")
        if args.output.exists() or args.output.is_symlink():
            raise ConversionError("OUTPUT_ALREADY_EXISTS")
        model, source = _load_reference(args.role, args.checkpoint, args.expected_sha256)
        data, report = _export(model)
        try:
            with args.output.open("x+b") as stream:
                if stream.write(data) != len(data):
                    raise ConversionError("OUTPUT_WRITE_INCOMPLETE")
                stream.flush()
                os.fsync(stream.fileno())
                stream.seek(0)
                actual = stream.read(len(data) + 1)
        except OSError:
            raise ConversionError("OUTPUT_WRITE_FAILED") from None
        if actual != data:
            raise ConversionError("OUTPUT_READ_BACK_MISMATCH")
        print(json.dumps({"status": "PASS", "stage": "conversion_static", "role": args.role, "source": source,
                          "onnx": {"filename": args.output.name, "sizeBytes": len(actual),
                                   "sha256": hashlib.sha256(actual).hexdigest(), **report}}, sort_keys=True))
        return 0
    except ConversionError as error:
        print(json.dumps({"status": "FAIL", "role": args.role, "code": str(error)}), file=sys.stderr)
        return 1
    except Exception:
        print(json.dumps({"status": "FAIL", "role": args.role, "code": "CONVERSION_FAILED"}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
