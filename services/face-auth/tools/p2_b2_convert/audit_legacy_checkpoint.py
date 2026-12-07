"""Strict static reader for two pinned PyTorch legacy checkpoints; no pickle execution."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import json
import os
import pickletools
import re
import stat
import struct
import tarfile
import zipfile
from dataclasses import dataclass
from pathlib import Path

MAGIC = 0x1950A86A20F9469CFC6C
PROTOCOL = 1001
APPROVED = {
    "4_0_0_80x80_MiniFASNetV1SE.pth": (
        1856130, "84ee1d37d96894d5e82de5a57df044ef80a58be2b218b5ed7cdfd875ec2f5990",
        "55a25b316ef33ced3925687007a31a5e306990db",
    ),
    "2.7_80x80_MiniFASNetV2.pth": (
        1849453, "a5eb02e1843f19b5386b953cc4c9f011c3f985d0ee2bb9819eea9a142099bec0",
        "47c4af2023fb072c0f5b0e0ade4824053a0558e1",
    ),
}
MAX_BYTES = 2 << 20
MAX_OPS = 60000
MAX_ITEMS = 4096
MAX_DIM = 8
ORDERED = ("collections", "OrderedDict")
REBUILD = ("torch._utils", "_rebuild_tensor_v2")
TYPES = {("torch", "FloatStorage"): 4, ("torch", "LongStorage"): 8}
GLOBALS = {ORDERED, REBUILD, *TYPES}
NUMBERS = {"BININT", "BININT1", "BININT2", "LONG1", "LONG4"}
MEMO = {"BINPUT", "LONG_BINPUT", "BINGET", "LONG_BINGET"}
DICT = {"EMPTY_DICT", "SETITEM", "SETITEMS", "MARK"}
TUPLE = {"EMPTY_TUPLE", "MARK", "TUPLE", "TUPLE1", "TUPLE2", "TUPLE3"}
TEXT = {"BINUNICODE"}
BOOL = {"NEWTRUE", "NEWFALSE"}
SETS = {
    1: NUMBERS,
    2: NUMBERS,
    3: NUMBERS | MEMO | DICT | TEXT | BOOL,
    4: NUMBERS | MEMO | DICT | TUPLE | TEXT | BOOL | {"NONE", "GLOBAL", "REDUCE", "BINPERSID", "BUILD"},
    5: MEMO | TEXT | {"EMPTY_LIST", "MARK", "APPEND", "APPENDS"},
}
KEY = re.compile(r"[0-9]{1,24}\Z")
PARAM = re.compile(r"[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*\Z")
LOCATION = re.compile(r"(?:cpu|cuda:(?:0|[1-9][0-9]?))\Z")


class AuditError(ValueError):
    """A stable reason that contains no private paths, parameter names or bytes."""


def need(ok, reason):
    if not ok:
        raise AuditError(reason)


@dataclass(frozen=True)
class Symbol:
    pair: tuple[str, str]


@dataclass(frozen=True)
class Storage:
    key: str
    kind: tuple[str, str]
    location: str
    count: int


@dataclass(frozen=True)
class Tensor:
    storage: Storage


class Map(dict):
    """Only a Python-owned placeholder for an encoded OrderedDict."""
    attached = False


MARKER = object()


def remove_pop(stack, count):
    need(len(stack) >= count, "STACK_UNDERFLOW")
    if not count:
        return []
    values = stack[-count:]
    del stack[-count:]
    need(all(v is not MARKER for v in values), "UNEXPECTED_MARK")
    return values


def marked(stack):
    for pos in range(len(stack) - 1, -1, -1):
        if stack[pos] is MARKER:
            out = stack[pos + 1:]
            del stack[pos:]
            return out
    raise AuditError("MISSING_MARK")


def assign(target, pairs):
    need(type(target) in (dict, Map) and len(pairs) % 2 == 0, "MAPPING_STRUCTURE")
    need(len(target) + len(pairs) // 2 <= MAX_ITEMS, "MAPPING_LIMIT")
    for i in range(0, len(pairs), 2):
        k, v = pairs[i:i + 2]
        need(type(k) is str and k not in target and v is not target, "MAPPING_KEY")
        target[k] = v


def valid_count(x):
    return type(x) is int and 0 <= x <= MAX_BYTES


def persistent(value, refs):
    need(type(value) is tuple and len(value) == 6, "STORAGE_ID_SCHEMA")
    tag, kind, key, location, count, view = value
    need(tag == "storage" and type(kind) is Symbol and kind.pair in TYPES and view is None, "STORAGE_KIND_OR_VIEW")
    need(type(key) is str and KEY.fullmatch(key) and type(location) is str and LOCATION.fullmatch(location), "STORAGE_KEY_OR_LOCATION")
    need(valid_count(count) and count * TYPES[kind.pair] <= MAX_BYTES, "STORAGE_COUNT")
    storage = Storage(key, kind.pair, location, count)
    need(refs.setdefault(key, storage) == storage and len(refs) <= MAX_ITEMS, "STORAGE_CONFLICT")
    return storage


def rebuild(function, args):
    need(type(function) is Symbol and type(args) is tuple, "REDUCE_SCHEMA")
    if function.pair == ORDERED:
        need(not args, "ORDERED_ARGUMENTS")
        return Map()
    need(function.pair == REBUILD and len(args) == 6, "REBUILD_SIGNATURE")
    storage, offset, shape, stride, grad, hooks = args
    need(type(storage) is Storage and valid_count(offset) and type(grad) is bool, "TENSOR_ARGUMENTS")
    need(type(hooks) is Map and not hooks and not hooks.attached, "TENSOR_HOOKS")
    need(type(shape) is tuple and type(stride) is tuple and len(shape) == len(stride) <= MAX_DIM, "TENSOR_RANK")
    need(all(valid_count(v) for v in (*shape, *stride)), "TENSOR_DIMENSION")
    if 0 in shape:
        span = 0
    else:
        # A rank-zero tensor occupies one element; an empty dimension occupies none.
        span = 1 + sum((dim - 1) * step for dim, step in zip(shape, stride, strict=True))
    need(offset + span <= storage.count, "TENSOR_OUT_OF_BOUNDS")
    return Tensor(storage)


def attach_metadata(target, attrs):
    need(type(target) is Map and not target.attached and type(attrs) is dict and attrs.keys() == {"_metadata"}, "BUILD_STATE")
    metadata = attrs["_metadata"]
    need(type(metadata) is Map and not metadata.attached, "STATE_METADATA")
    for key, value in metadata.items():
        need((not key or PARAM.fullmatch(key)) and type(value) is dict and value.keys() == {"version"}, "METADATA_ENTRY")
        need(type(value["version"]) is int and 0 <= value["version"] <= 100, "METADATA_VERSION")
    target.attached = True


def read_stream(source, index, refs):
    start = source.tell()
    stack, memo, opcodes, globals_seen = [], {}, set(), set()
    for count, (op, value, pos) in enumerate(pickletools.genops(source), 1):
        need(count <= MAX_OPS and len(stack) <= MAX_ITEMS and len(memo) <= MAX_ITEMS, "PICKLE_LIMIT")
        name = op.name
        opcodes.add(name)
        if count == 1:
            need(name == "PROTO" and value == 2 and pos == start, "PICKLE_PROTOCOL")
            continue
        if name == "STOP":
            result, = remove_pop(stack, 1)
            need(not stack, "PICKLE_STACK_RESIDUE")
            return result, {
                "index": index, "protocol": 2, "start": start, "end": source.tell(),
                "opcodes": sorted(opcodes), "globals": sorted(globals_seen),
            }
        need(name in SETS[index], "PICKLE_OPCODE_NOT_ALLOWED")
        if name in NUMBERS:
            need(type(value) is int and (value == MAGIC and index == 1 or -(1 << 63) <= value < (1 << 63)), "PICKLE_INTEGER")
            stack.append(value)
        elif name in TEXT:
            need(type(value) is str and len(value) <= 512 and value.isascii(), "PICKLE_TEXT")
            stack.append(value)
        elif name in BOOL:
            stack.append(name == "NEWTRUE")
        elif name == "NONE":
            stack.append(None)
        elif name == "MARK":
            stack.append(MARKER)
        elif name == "EMPTY_TUPLE":
            stack.append(())
        elif name == "TUPLE":
            stack.append(tuple(marked(stack)))
        elif name in {"TUPLE1", "TUPLE2", "TUPLE3"}:
            stack.append(tuple(remove_pop(stack, int(name[-1]))))
        elif name in {"BINPUT", "LONG_BINPUT"}:
            need(stack and stack[-1] is not MARKER and value not in memo and 0 <= value < MAX_ITEMS, "MEMO_WRITE")
            memo[value] = stack[-1]
        elif name in {"BINGET", "LONG_BINGET"}:
            need(value in memo, "MEMO_READ")
            stack.append(memo[value])
        elif name == "GLOBAL":
            pair = tuple(value.split(" ", 1))
            need(pair in GLOBALS, "PICKLE_GLOBAL_NOT_ALLOWED")
            globals_seen.add(".".join(pair))
            stack.append(Symbol(pair))
        elif name == "REDUCE":
            fn, args = remove_pop(stack, 2)
            stack.append(rebuild(fn, args))
        elif name == "BINPERSID":
            stack.append(persistent(remove_pop(stack, 1)[0], refs))
        elif name == "EMPTY_DICT":
            stack.append({})
        elif name in {"SETITEM", "SETITEMS"}:
            pairs = remove_pop(stack, 2) if name == "SETITEM" else marked(stack)
            need(stack, "MISSING_MAPPING")
            assign(stack[-1], pairs)
        elif name == "EMPTY_LIST":
            stack.append([])
        elif name in {"APPEND", "APPENDS"}:
            items = remove_pop(stack, 1) if name == "APPEND" else marked(stack)
            need(stack and type(stack[-1]) is list and len(stack[-1]) + len(items) <= MAX_ITEMS, "LIST_STRUCTURE")
            need(all(type(item) is str for item in items), "LIST_ITEM")
            stack[-1].extend(items)
        elif name == "BUILD":
            state, = remove_pop(stack, 1)
            need(stack, "MISSING_BUILD_TARGET")
            attach_metadata(stack[-1], state)
    raise AuditError("PICKLE_MISSING_STOP")


def validate_sys_info(value):
    need(type(value) is dict and value.keys() == {"protocol_version", "little_endian", "type_sizes"}, "SYS_INFO")
    need(type(value["protocol_version"]) is int and value["protocol_version"] == PROTOCOL, "SYS_PROTOCOL")
    need(type(value["little_endian"]) is bool, "SYS_ENDIANNESS")
    sizes = value["type_sizes"]
    need(type(sizes) is dict and sizes.keys() == {"short", "int", "long"}, "SYS_SIZES")
    need(all(type(n) is int for n in sizes.values()) and sizes["short"] == 2 and sizes["int"] == 4 and sizes["long"] in (4, 8), "SYS_SIZE_VALUE")
    return value["little_endian"]


def validate_tensors(tensors, refs):
    need(type(tensors) in (Map, dict) and bool(tensors), "STATE_MAPPING")
    need(all(type(k) is str and PARAM.fullmatch(k) and type(t) is Tensor for k, t in tensors.items()), "STATE_TENSOR")
    prefixed = [k.startswith("module.") for k in tensors]
    need(all(prefixed) or not any(prefixed), "STATE_PREFIX_MIX")
    if all(prefixed):
        need(all(not k.removeprefix("module.").startswith("module.") for k in tensors), "STATE_REPEATED_PREFIX")
    need({t.storage.key for t in tensors.values()} == refs.keys(), "UNUSED_STORAGE_REFERENCE")


def inspect(data):
    source = io.BytesIO(data)
    refs = {}
    streams = []
    try:
        # Archive detection is read-only; it never extracts archive members.
        need(not data.startswith((b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")) and not zipfile.is_zipfile(source), "ZIP_NOT_THIS_ROUTE")
        source.seek(0)
        need(data[257:262] != b"ustar", "TAR_NOT_ALLOWED")
        try:
            # This target route requires uncompressed legacy bytes. Avoid
            # decompressing arbitrary data while identifying TAR.
            with tarfile.open(fileobj=source, mode="r:"):
                raise AuditError("TAR_NOT_ALLOWED")
        except tarfile.ReadError:
            pass
        source.seek(0)
        need(data.startswith(b"\x80\x02"), "UNKNOWN_LEGACY_SIGNATURE")
        first, row = read_stream(source, 1, refs)
        streams.append(row)
        need(type(first) is int and first == MAGIC, "LEGACY_MAGIC")
        second, row = read_stream(source, 2, refs)
        streams.append(row)
        need(type(second) is int and second == PROTOCOL, "LEGACY_VERSION")
        info, row = read_stream(source, 3, refs)
        streams.append(row)
        little = validate_sys_info(info)
        tensors, row = read_stream(source, 4, refs)
        streams.append(row)
        validate_tensors(tensors, refs)
        keys, row = read_stream(source, 5, refs)
        streams.append(row)
        need(type(keys) is list and all(type(k) is str for k in keys) and len(set(keys)) == len(keys) and set(keys) == refs.keys(), "STORAGE_INDEX_MISMATCH")
        raw_start = source.tell()
        offset, payload = raw_start, 0
        counter = struct.Struct("<q" if little else ">q")
        for key in keys:
            storage = refs[key]
            # PyTorch storage records use int64 regardless of native C long.
            need(offset + counter.size <= len(data), "STORAGE_HEADER_TRUNCATED")
            count, = counter.unpack_from(data, offset)
            need(count >= 0 and count == storage.count, "STORAGE_HEADER_COUNT")
            count_bytes = count * TYPES[storage.kind]
            payload += count_bytes
            offset += counter.size + count_bytes
            need(offset <= len(data), "STORAGE_PAYLOAD_TRUNCATED")
        need(offset == len(data), "STORAGE_TRAILING_DATA")
    except AuditError:
        raise
    except (ValueError, EOFError, OSError, tarfile.TarError, zipfile.BadZipFile, struct.error, OverflowError):
        raise AuditError("INVALID_SERIALIZATION") from None
    return {
        "streams": streams, "tensorCount": len(tensors), "storageCount": len(refs),
        "storageBytes": payload, "storageHeaderBytes": len(keys) * counter.size,
        "rawStart": raw_start, "eofOffset": offset, "littleEndian": little,
        "typeSizes": info["type_sizes"],
        "opcodes": sorted({op for row in streams for op in row["opcodes"]}),
        "globals": sorted({g for row in streams for g in row["globals"]}),
    }


def audited_snapshot(path: Path, *, approved=None):
    path = Path(path)
    allowed = APPROVED if approved is None else approved  # Test-only dependency injection, never a CLI option.
    need(path.name in allowed, "FILE_NOT_APPROVED")
    size, expected_sha, expected_blob = allowed[path.name]
    need(0 < size <= MAX_BYTES, "FILE_SIZE_LIMIT")
    try:
        before = path.lstat()
        need(stat.S_ISREG(before.st_mode) and not path.is_symlink(), "FILE_NOT_REGULAR")
        need(before.st_size == size, "FILE_SIZE_MISMATCH")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(path, flags), "rb") as f:
            current = os.fstat(f.fileno())
            need(stat.S_ISREG(current.st_mode) and (before.st_dev, before.st_ino, size) == (current.st_dev, current.st_ino, current.st_size), "FILE_CHANGED")
            data = f.read(size + 1)
    except OSError:
        raise AuditError("FILE_UNAVAILABLE") from None
    need(len(data) == size, "FILE_SIZE_MISMATCH")
    sha = hashlib.sha256(data).hexdigest()
    need(hmac.compare_digest(sha, expected_sha), "FILE_SHA256_MISMATCH")
    blob = hashlib.sha1(f"blob {size}".encode() + b"\0" + data, usedforsecurity=False).hexdigest()
    need(hmac.compare_digest(blob, expected_blob), "FILE_GIT_BLOB_MISMATCH")
    return data, {"filename": path.name, "sizeBytes": size, "sha256": sha, "gitBlobSha1": blob, **inspect(data)}


def audit_checkpoint(path: Path, *, approved=None):
    return audited_snapshot(path, approved=approved)[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoints", type=Path, nargs="+")
    args = parser.parse_args()
    results = []
    status = "PASS"
    for path in args.checkpoints:
        try:
            results.append({"status": "PASS", **audit_checkpoint(path)})
        except AuditError as error:
            status = "BLOCKED"
            results.append({"status": "BLOCKED", "filename": path.name if path.name in APPROVED else "<unapproved>", "reason": str(error)})
    print(json.dumps({"status": status, "checkpoints": results}, indent=2, sort_keys=True))
    return 0 if status == "PASS" else 42


if __name__ == "__main__":
    raise SystemExit(main())
