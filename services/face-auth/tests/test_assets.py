"""Offline tests: opaque test bytes and deliberately invalid protobuf, no weights."""

import hashlib
import json
import socket
import stat
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.assets import AssetVerificationError, AssetVerifier, _cpu_session_from_bytes


def _write_manifest(bundle):
    (bundle.root / "manifest.json").write_text(
        json.dumps(bundle.manifest), encoding="utf-8"
    )


@pytest.fixture
def bundle(tmp_path, monkeypatch):
    def network_forbidden(*_args, **_kwargs):
        pytest.fail("asset verification attempted network I/O")

    monkeypatch.setattr(socket.socket, "connect", network_forbidden)
    monkeypatch.setattr(socket.socket, "connect_ex", network_forbidden)
    monkeypatch.setattr(socket, "create_connection", network_forbidden)
    root = tmp_path / "model-dir"
    root.mkdir()
    cfg = SimpleNamespace(
        model_dir=root,
        manifest_path=None,
        model_bundle_version="fixture-bundle-1",
        policy_version="fixture-policy-1",
        preprocess_version="r02-bgr112-sface-minifas80-v1",
        ort_intra_op_threads=2,
        ort_inter_op_threads=1,
    )
    manifest = {
        "modelBundleVersion": cfg.model_bundle_version,
        "policyVersion": cfg.policy_version,
        "preprocessVersion": cfg.preprocess_version,
        "models": [],
    }
    files = {}
    for role, layout, dtype, shape in [
        ("yunet", "HWC", "uint8", [None, None, 3]),
        ("sface", "HWC", "uint8", [112, 112, 3]),
        ("minifasnet_v1se", "NCHW", "float32", [1, 3, 80, 80]),
        ("minifasnet_v2", "NCHW", "float32", [1, 3, 80, 80]),
    ]:
        # Invalid protobuf field tag followed by arbitrary bytes. Not ONNX.
        blob = b"\xff\xff\x00 opaque fixture: " + role.encode("ascii")
        file = root / f"{role}.onnx"
        file.write_bytes(blob)
        files[role] = file
        manifest["models"].append({
            "role": role,
            "filename": file.name,
            "sha256": hashlib.sha256(blob).hexdigest(),
            "sizeBytes": len(blob),
            "inputSpec": {
                "layout": layout,
                "dtype": dtype,
                "colorOrder": "BGR",
                "shape": shape,
            },
        })
    fixture = SimpleNamespace(
        root=root, cfg=cfg, files=files, manifest=manifest, scratch=tmp_path,
        factory=Mock(return_value=SimpleNamespace(get_providers=lambda: ["CPUExecutionProvider"])),
    )
    _write_manifest(fixture)
    return fixture


def _expect(bundle, code, *, expect_load=False):
    verifier = AssetVerifier(bundle.cfg, session_factory=bundle.factory)
    with pytest.raises(AssetVerificationError) as failure:
        verifier.verify()
    assert failure.value.code == code
    assert str(failure.value) == code
    if not expect_load:
        bundle.factory.assert_not_called()


def test_approved_shape_passes_all_assets_to_cpu_loader(bundle):
    assert AssetVerifier(bundle.cfg, session_factory=bundle.factory).verify() == bundle.files
    assert bundle.factory.call_count == 4
    for call, file in zip(bundle.factory.call_args_list, bundle.files.values(), strict=True):
        assert call.args == (file,)
        assert call.kwargs == {"intra_threads": 2, "inter_threads": 1}


def test_verified_sessions_are_returned_for_all_roles_without_reload(bundle):
    sessions = {
        role: SimpleNamespace(get_providers=lambda: ["CPUExecutionProvider"])
        for role in bundle.files
    }
    bundle.factory.side_effect = list(sessions.values())
    paths, loaded = AssetVerifier(bundle.cfg, session_factory=bundle.factory).verify_with_sessions()
    assert paths == bundle.files
    assert loaded.keys() == sessions.keys()
    assert all(loaded[role] is session for role, session in sessions.items())
    assert bundle.factory.call_count == 4


def test_r01_two_role_manifest_cannot_be_ready(bundle):
    bundle.manifest["models"] = bundle.manifest["models"][:2]
    _write_manifest(bundle)
    _expect(bundle, "MANIFEST_INVALID")


def test_checked_in_template_declares_all_roles_but_is_not_runnable(bundle):
    template = Path(__file__).resolve().parents[1] / "model_manifest.template.json"
    raw = template.read_text(encoding="utf-8")
    manifest = json.loads(raw)
    assert manifest["modelBundleVersion"] == manifest["policyVersion"] == "PENDING_VERIFICATION"
    assert manifest["preprocessVersion"] == bundle.cfg.preprocess_version
    assert {
        model["role"]: model["inputSpec"] for model in manifest["models"]
    } == {
        model["role"]: model["inputSpec"] for model in bundle.manifest["models"]
    }
    assert all(
        model["sha256"] == model["sizeBytes"] == "PENDING_VERIFICATION"
        for model in manifest["models"]
    )
    (bundle.root / "manifest.json").write_text(raw, encoding="utf-8")
    _expect(bundle, "MANIFEST_INVALID")


@pytest.mark.parametrize("bad_role", ["minifasnet_v1se", "anti-spoof-mn3", "MINIFASNET_V2", {}])
def test_missing_duplicate_or_unknown_pad_role(bundle, bad_role):
    bundle.manifest["models"][3]["role"] = bad_role
    _write_manifest(bundle)
    _expect(bundle, "MANIFEST_INVALID")


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("shape", [1, 3, 112, 112]),
        ("shape", [True, 3, 80, 80]),
        ("colorOrder", "RGB"),
        ("layout", "NHWC"),
        ("dtype", "uint8"),
    ],
)
def test_pad_input_spec_requires_exact_nchw_bgr80_float32(bundle, key, value):
    bundle.manifest["models"][3]["inputSpec"][key] = value
    _write_manifest(bundle)
    _expect(bundle, "MANIFEST_INVALID")


@pytest.mark.parametrize(("key", "value", "expected"), [
    ("filename", "missing.onnx", "MODEL_MISSING"),
    ("filename", "minifasnet_v2.pth", "MODEL_PATH_INVALID"),
    ("sizeBytes", 1, "MODEL_SIZE_MISMATCH"),
    ("sha256", hashlib.sha256(b"mismatched opaque blob").hexdigest(), "MODEL_HASH_MISMATCH"),
])
def test_final_pad_role_must_be_verified_before_loading_any_model(bundle, key, value, expected):
    bundle.manifest["models"][3][key] = value
    _write_manifest(bundle)
    _expect(bundle, expected)


def test_last_pad_session_must_initialize_before_any_results_are_returned(bundle):
    cpu = bundle.factory.return_value
    bundle.factory.side_effect = [cpu, cpu, cpu, RuntimeError("private path or data")]
    _expect(bundle, "CPU_RUNTIME_FAILED", expect_load=True)
    assert bundle.factory.call_count == 4


def test_missing_manifest(bundle):
    bundle.cfg.manifest_path = Path("missing.json")
    _expect(bundle, "MANIFEST_MISSING")


def test_manifest_must_be_under_model_dir(bundle):
    bundle.cfg.manifest_path = bundle.scratch / "not-inside.json"
    _expect(bundle, "MANIFEST_INVALID")


@pytest.mark.parametrize(
    "raw",
    [
        '{"models":[],"models":[]}',
        '{"models":[{"inputSpec":{"dtype":"uint8","dtype":"float32"}}]}',
        '{"sizeBytes": NaN}',
        "[]",
        " " * 65_537,
    ],
    ids=["duplicate-root-key", "duplicate-nested-key", "non-json-value", "array", "too-large"],
)
def test_malformed_manifest_fails_closed(bundle, raw):
    (bundle.root / "manifest.json").write_text(raw, encoding="utf-8")
    _expect(bundle, "MANIFEST_INVALID")


@pytest.mark.parametrize("field", ["modelBundleVersion", "policyVersion", "preprocessVersion"])
def test_version_mismatch(bundle, field):
    bundle.manifest[field] = "fixture-wrong-version"
    _write_manifest(bundle)
    _expect(bundle, "VERSION_MISMATCH")


@pytest.mark.parametrize("mutated", ["pending", "role", "sizeType", "spec", "extraKey"])
def test_manifest_declared_types_and_fields_are_strict(bundle, mutated):
    model = bundle.manifest["models"][1]
    if mutated == "pending":
        model["sha256"] = "PENDING_VERIFICATION"
    elif mutated == "role":
        model["role"] = "yunet"
    elif mutated == "sizeType":
        model["sizeBytes"] = True
    elif mutated == "spec":
        model["inputSpec"]["shape"] = [112.0, 112, 3]
    else:
        model["path"] = "unexpected-value"
    _write_manifest(bundle)
    _expect(bundle, "MANIFEST_INVALID")


def test_missing_model_is_detected_before_any_cpu_load(bundle):
    bundle.manifest["models"][1]["filename"] = "missing.onnx"
    _write_manifest(bundle)
    _expect(bundle, "MODEL_MISSING")


def test_wrong_size_is_detected_before_any_cpu_load(bundle):
    bundle.manifest["models"][1]["sizeBytes"] += 1
    _write_manifest(bundle)
    _expect(bundle, "MODEL_SIZE_MISMATCH")


def test_wrong_hash_is_detected_before_any_cpu_load(bundle):
    second = bundle.files["sface"]
    original = second.read_bytes()
    second.write_bytes(b"." + original[1:])
    _expect(bundle, "MODEL_HASH_MISMATCH")


@pytest.mark.parametrize(
    "filename", ["../outside.onnx", "C:\\outside.onnx", "https://test.invalid/m.onnx", "NUL.onnx"]
)
def test_invalid_model_name(bundle, filename):
    bundle.manifest["models"][1]["filename"] = filename
    _write_manifest(bundle)
    _expect(bundle, "MODEL_PATH_INVALID")


def test_nonregular_model_is_rejected(bundle):
    bundle.manifest["models"][1]["filename"] = "directory.onnx"
    (bundle.root / "directory.onnx").mkdir()
    _write_manifest(bundle)
    _expect(bundle, "MODEL_PATH_INVALID")


def test_outside_symlink_is_rejected_before_target_is_opened(bundle, monkeypatch):
    outside = bundle.scratch / "outside"
    outside.write_bytes(bundle.files["sface"].read_bytes())
    link = bundle.root / "out-of-tree.onnx"
    try:
        link.symlink_to(outside)
    except OSError as error:
        # Windows without Developer Mode / SeCreateSymbolicLinkPrivilege:
        # exercise the same branch with a mocked lstat result.
        if getattr(error, "winerror", None) != 1314:
            raise
        lstat = Path.lstat

        def symbolic_lstat(path):
            if path == link:
                return SimpleNamespace(st_mode=stat.S_IFLNK)
            return lstat(path)

        monkeypatch.setattr(Path, "lstat", symbolic_lstat)
    original_open = Path.open

    def guarded_open(path, *args, **kwargs):
        assert path not in (link, outside), "link or its target was opened"
        return original_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", guarded_open)
    bundle.manifest["models"][1]["filename"] = link.name
    _write_manifest(bundle)
    _expect(bundle, "MODEL_PATH_INVALID")


@pytest.mark.parametrize("providers", [[], ["CUDAExecutionProvider"], ["TensorrtExecutionProvider", "CPUExecutionProvider"]])
def test_non_cpu_or_mixed_provider_fails_closed(bundle, providers):
    bundle.factory.return_value = SimpleNamespace(get_providers=lambda: providers)
    _expect(bundle, "CPU_RUNTIME_FAILED", expect_load=True)


def test_cpu_load_error_omits_sensitive_native_error(bundle):
    bundle.factory.side_effect = ValueError("token/path/hash must not leak")
    _expect(bundle, "CPU_RUNTIME_FAILED", expect_load=True)


def test_cpu_runtime_options_are_explicit(bundle, monkeypatch):
    constructor = Mock(return_value=SimpleNamespace(get_providers=lambda: ["CPUExecutionProvider"]))
    monkeypatch.setitem(sys.modules, "onnxruntime", SimpleNamespace(
        InferenceSession=constructor,
        SessionOptions=lambda: SimpleNamespace(add_session_config_entry=Mock()),
    ))
    assert AssetVerifier(bundle.cfg).verify() == bundle.files
    for call, file in zip(constructor.call_args_list, bundle.files.values(), strict=True):
        assert call.args == (file.read_bytes(),)
        assert call.kwargs["providers"] == ["CPUExecutionProvider"]
        opts = call.kwargs["sess_options"]
        assert opts.intra_op_num_threads == 2
        assert opts.inter_op_num_threads == 1
        opts.add_session_config_entry.assert_called_once_with(
            "session.model_external_initializers_file_folder_path", str(file)
        )


def test_real_cpu_runtime_rejects_deliberately_invalid_protobuf(bundle):
    ort = pytest.importorskip("onnxruntime")
    assert "CPUExecutionProvider" in ort.get_available_providers()
    with pytest.raises(AssetVerificationError) as failure:
        AssetVerifier(bundle.cfg).verify()
    assert str(failure.value) == "CPU_RUNTIME_FAILED"


def _protobuf_bytes_field(number, payload):
    # The hand-encoded test slices have single-byte tags and lengths.
    return bytes([(number << 3) | 2, len(payload)]) + payload


def _tensor_value_info(name):
    f = _protobuf_bytes_field
    tensor_type = f(1, b"\x08\x01" + f(2, f(1, b"\x08\x01")))
    return f(1, name) + f(2, tensor_type)


def _onnx_graph(graph):
    f = _protobuf_bytes_field
    return b"\x08\x08" + f(7, graph) + f(8, b"\x10\x0d")  # IR 8, opset 13.


def test_real_cpu_runtime_executes_weightless_identity_in_memory(bundle):
    pytest.importorskip("onnxruntime")
    np = pytest.importorskip("numpy")

    # Minimal ONNX ModelProto for y = Identity(x). There are no initializers
    # or operators requiring trained parameters, and no file is created.
    field = _protobuf_bytes_field
    value_in = _tensor_value_info(b"x")
    value_out = _tensor_value_info(b"y")
    node = field(1, b"x") + field(2, b"y") + field(4, b"Identity")
    graph = field(1, node) + field(2, b"weightless") + field(11, value_in) + field(12, value_out)
    session = _cpu_session_from_bytes(
        _onnx_graph(graph),
        intra_threads=2,
        inter_threads=1,
        external_folder_blocker=bundle.files["sface"],
    )
    assert session.get_providers() == ["CPUExecutionProvider"]
    value = np.asarray([0.25], dtype=np.float32)
    np.testing.assert_array_equal(session.run(["y"], {"x": value})[0], value)


def test_real_cpu_runtime_rejects_graph_referencing_unverified_sidecar(bundle, capfd):
    ort = pytest.importorskip("onnxruntime")
    field = _protobuf_bytes_field
    filename = b"sentinel.dat"
    (bundle.scratch / filename.decode("ascii")).write_bytes(b"\x00\x00\x80\x3f")
    # A graph that tries to consume the file as a single FLOAT constant.
    # The graph and its constant are synthetic; no ONNX file is written.
    metadata = field(1, b"location") + field(2, filename)
    tensor = b"\x08\x01\x10\x01" + field(8, b"x") + field(13, metadata) + b"\x70\x01"
    node = field(1, b"x") + field(2, b"y") + field(4, b"Identity")
    graph = field(1, node) + field(2, b"external") + field(5, tensor)
    blob = _onnx_graph(graph + field(12, _tensor_value_info(b"y")))
    # Positive control: ORT can parse the graph and resolves this existing
    # sidecar when explicitly given the parent directory.
    control_opts = ort.SessionOptions()
    control_opts.log_severity_level = 4
    control_opts.add_session_config_entry(
        "session.model_external_initializers_file_folder_path", str(bundle.scratch)
    )
    control = ort.InferenceSession(blob, sess_options=control_opts, providers=["CPUExecutionProvider"])
    assert control.get_providers() == ["CPUExecutionProvider"]
    with pytest.raises(ort.capi.onnxruntime_pybind11_state.Fail, match=r"(?i)(external|sentinel)"):
        _cpu_session_from_bytes(
            blob,
            intra_threads=2,
            inter_threads=1,
            external_folder_blocker=bundle.files["sface"],
        )
    output = capfd.readouterr()
    assert not output.out and not output.err
