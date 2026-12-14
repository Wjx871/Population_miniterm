"""Synthetic byte fixtures; nothing here is a real checkpoint or is deserialized."""

import hashlib
import io
import pickle
import struct
import tarfile
import zipfile

import pytest

from audit_legacy_checkpoint import MAGIC, PROTOCOL, AuditError, audit_checkpoint


def uni(text):
    raw = text.encode("ascii")
    return b"X" + struct.pack("<I", len(raw)) + raw


def small(number):
    return b"J" + struct.pack("<i", number)


def ordered():
    return b"ccollections\nOrderedDict\n)R"


def tensor(key, dtype, declared, offset, shape, stride):
    storage = b"(" + uni("storage") + f"ctorch\n{dtype}Storage\n".encode() + uni(key) + uni("cpu") + small(declared) + b"NtQ"
    shape = b"(" + b"".join(map(small, shape)) + b"t"
    stride = b"(" + b"".join(map(small, stride)) + b"t"
    return b"ctorch._utils\n_rebuild_tensor_v2\n(" + storage + small(offset) + shape + stride + b"\x89" + ordered() + b"tR"


def fixture(*, keys=("11", "22"), n=6, offset=0, leading_body=None, extra_tensor=b"",
            middle=None, suffix=b"", magic=MAGIC, dtype="Float", tensor_name="module.conv.weight"):
    info = {"protocol_version": PROTOCOL, "little_endian": True, "type_sizes": {"short": 2, "int": 4, "long": 4}}
    prefix = b"".join(pickle.dumps(value, protocol=2) for value in (magic, PROTOCOL, info))
    body = (ordered() + b"(" + uni(tensor_name) + tensor("11", dtype, 6, offset, (2, 3), (3, 1))
            + uni("module.bn.num_batches_tracked") + tensor("22", "Long", 1, 0, (), ()) + extra_tensor + b"u")
    raw = struct.pack("<q", n) + bytes(24) + struct.pack("<q", 1) + bytes(8)
    return prefix + b"\x80\x02" + (body if leading_body is None else leading_body) + b"." + (
        pickle.dumps(list(keys), protocol=2) if middle is None else middle
    ) + raw + suffix


def approved_file(tmp_path, data, expected=None):
    p = tmp_path / "example.fixture"
    p.write_bytes(data)
    actual = hashlib.sha256(data).hexdigest()
    blob = hashlib.sha1(f"blob {len(data)}".encode() + b"\0" + data, usedforsecurity=False).hexdigest()
    return p, {p.name: (len(data), expected or actual, blob)}


def test_closes_five_streams_and_storage(tmp_path):
    data = fixture()
    p, approval = approved_file(tmp_path, data)
    report = audit_checkpoint(p, approved=approval)
    assert report["tensorCount"] == report["storageCount"] == 2
    assert report["storageBytes"] == 32 and report["storageHeaderBytes"] == 16
    assert report["rawStart"] + 48 == report["eofOffset"] == len(data)
    assert [s["index"] for s in report["streams"]] == [1, 2, 3, 4, 5]
    assert "torch._utils._rebuild_tensor_v2" in report["globals"]
    assert "BINPERSID" in report["opcodes"]


@pytest.mark.parametrize(
    ("data", "reason"),
    [
        (fixture()[:15], "INVALID_SERIALIZATION"),
        (fixture()[:-1], "STORAGE_PAYLOAD_TRUNCATED"),
        (fixture()[:-47], "STORAGE_HEADER_TRUNCATED"),
        (fixture(leading_body=b"\x97"), "PICKLE_OPCODE_NOT_ALLOWED"),
        (fixture(leading_body=b"cos\nsystem\n"), "PICKLE_GLOBAL_NOT_ALLOWED"),
        (fixture(leading_body=b"cbuiltins\neval\n"), "PICKLE_GLOBAL_NOT_ALLOWED"),
        (fixture(n=5), "STORAGE_HEADER_COUNT"),
        (fixture(n=-1), "STORAGE_HEADER_COUNT"),
        (fixture(n=2**60), "STORAGE_HEADER_COUNT"),
        (fixture(offset=1), "TENSOR_OUT_OF_BOUNDS"),
        (fixture(offset=-1), "TENSOR_ARGUMENTS"),
        (fixture(keys=("11",)), "STORAGE_INDEX_MISMATCH"),
        (fixture(keys=("11", "22", "33")), "STORAGE_INDEX_MISMATCH"),
        (fixture(keys=("11", "22", "22")), "STORAGE_INDEX_MISMATCH"),
        (fixture(extra_tensor=uni("module.extra") + tensor("11", "Long", 6, 0, (6,), (1,))), "STORAGE_CONFLICT"),
        (fixture(extra_tensor=uni("module.extra") + tensor("11", "Float", 7, 0, (6,), (1,))), "STORAGE_CONFLICT"),
        (fixture(extra_tensor=uni("module.conv.weight") + tensor("11", "Float", 6, 0, (6,), (1,))), "MAPPING_KEY"),
        (fixture(tensor_name="conv.weight"), "STATE_PREFIX_MIX"),
        (fixture(tensor_name="module.module.conv.weight"), "STATE_REPEATED_PREFIX"),
        (fixture(suffix=b"extra"), "STORAGE_TRAILING_DATA"),
        (fixture(magic=1), "LEGACY_MAGIC"),
        (b"not an archive", "UNKNOWN_LEGACY_SIGNATURE"),
    ],
)
def test_rejects_bad_structure(tmp_path, data, reason):
    p, approval = approved_file(tmp_path, data)
    with pytest.raises(AuditError, match=f"^{reason}$"):
        audit_checkpoint(p, approved=approval)


@pytest.mark.parametrize("mode", ("zip", "ustar", "v7"))
def test_rejects_archive_formats(tmp_path, mode):
    raw = io.BytesIO()
    if mode == "zip":
        with zipfile.ZipFile(raw, "w") as z:
            z.writestr("safe-fixture.txt", "test")
    else:
        with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as t:
            t.addfile(tarfile.TarInfo("empty.txt"))
        if mode == "v7":
            data = bytearray(raw.getvalue())
            data[257:265] = bytes(8)
            data[148:156] = b" " * 8
            data[148:156] = f"{sum(data[:512]):06o}".encode() + b"\0 "
            raw = io.BytesIO(data)
    p, approval = approved_file(tmp_path, raw.getvalue())
    with pytest.raises(AuditError, match="^(ZIP_NOT_THIS_ROUTE|TAR_NOT_ALLOWED)$"):
        audit_checkpoint(p, approved=approval)


def test_sha_and_filename_fail_closed(tmp_path):
    p, approval = approved_file(tmp_path, fixture(), "0" * 64)
    with pytest.raises(AuditError, match="^FILE_SHA256_MISMATCH$"):
        audit_checkpoint(p, approved=approval)
    with pytest.raises(AuditError, match="^FILE_NOT_APPROVED$"):
        audit_checkpoint(p)


def test_non_regular_with_approved_name(tmp_path):
    p = tmp_path / "example.fixture"
    p.mkdir()
    with pytest.raises(AuditError, match="^FILE_NOT_REGULAR$"):
        audit_checkpoint(p, approved={p.name: (1, "0" * 64, "0" * 40)})
