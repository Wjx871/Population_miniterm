"""Offline tests with tiny, synthetic color planes encoded in memory."""

import asyncio
from io import BytesIO
import tempfile

import pytest
from PIL import Image

from app.config import FaceAuthConfig
from app.errors import FaceAnalyzeError
from app.image_io import decode_jpeg
from app.multipart_parser import parse_multipart


_CONFIG = FaceAuthConfig()
_BOUNDARY = "r01-ingress-boundary"
_TYPE = f"multipart/form-data; boundary={_BOUNDARY}"
_FIELDS = {
    "requestId": "fixture-request-01",
    "purpose": "LOGIN",
    "expectedAction": "TURN_LEFT",
    "policyVersion": _CONFIG.policy_version,
    "modelBundleVersion": _CONFIG.model_bundle_version,
    "preprocessVersion": _CONFIG.preprocess_version,
}


def _jpeg(gray=120, dimensions=(20, 15), *, progressive=False):
    with BytesIO() as buffer:
        Image.new("RGB", dimensions, (gray, gray, gray)).save(buffer, "JPEG", progressive=progressive)
        return buffer.getvalue()


def _text(name, value):
    return f'Content-Disposition: form-data; name="{name}"\r\n'.encode(), value.encode("utf-8")


def _file(name, raw, mime="image/jpeg", filename='../../fixture;ignored.jpg'):
    headers = f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
    if mime:
        headers += f"Content-Type: {mime}\r\n"
    return headers.encode(), raw


def _wire(parts):
    prefix = f"--{_BOUNDARY}".encode()
    return (
        b"".join(prefix + b"\r\n" + headers + b"\r\n" + value + b"\r\n" for headers, value in parts)
        + prefix
        + b"--\r\n"
    )


def _parts(n=3, **changes):
    fields = _FIELDS | changes
    return [_text(k, v) for k, v in fields.items()] + [_file("frames", _jpeg(20 + 24 * i)) for i in range(n)]


def _parse(wire, mime=_TYPE, *, chunk_size=97):
    async def chunks():
        for offset in range(0, len(wire), chunk_size):
            yield wire[offset:offset + chunk_size]

    return asyncio.run(parse_multipart(mime, chunks(), _CONFIG))


@pytest.mark.parametrize("count,chunk_size", [(n, 97) for n in range(3, 9)] + [(3, 1)])
def test_round_trip_keeps_frame_order_and_does_not_spool(count, chunk_size, tmp_path, monkeypatch):
    def no_spooling(*args, **kwargs):
        pytest.fail("the upload attempted to spool to disk")

    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr(tempfile, "SpooledTemporaryFile", no_spooling)
    monkeypatch.setattr(tempfile, "NamedTemporaryFile", no_spooling)
    before = set(tmp_path.iterdir())
    parts = _parts(count)
    parsed = _parse(_wire(parts), f'multipart/form-data; boundary="{_BOUNDARY}"', chunk_size=chunk_size)
    assert parsed.metadata == _FIELDS
    assert parsed.frames == tuple(raw for _, raw in parts[-count:])
    decoded = [decode_jpeg(frame, _CONFIG) for frame in parsed.frames]
    assert [round(float(frame.mean())) for frame in decoded] == [20 + 24 * i for i in range(count)]
    assert set(tmp_path.iterdir()) == before


@pytest.mark.parametrize(
    "key",
    [
        "username", "userId", "jwt", "authorization", "template", "referenceEmbedding",
        "role", "roleCode", "clientLiveness", "clientScore", "landmarks", "imageUrl",
        "filePath", "unknown-field",
    ],
)
def test_only_whitelisted_parts_allowed(key):
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts() + [_text(key, "fixture")]))
    assert error.value.code == "INVALID_REQUEST"
    assert error.value.request_id == _FIELDS["requestId"]


@pytest.mark.parametrize("n", [2, 9])
def test_frame_count_is_bounded(n):
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts(n)))
    assert error.value.code == "INVALID_REQUEST"


@pytest.mark.parametrize("key", _FIELDS)
def test_text_parts_cannot_repeat(key):
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts() + [_text(key, _FIELDS[key])]))
    assert error.value.code == "INVALID_REQUEST"
    assert error.value.request_id == (None if key == "requestId" else _FIELDS["requestId"])


@pytest.mark.parametrize(
    "part",
    [
        _text("frames", "not a file"),
        _file("purpose", b"LOGIN"),
        _file("frames", b"\xff\xd8\xff", mime="application/octet-stream"),
        _file("frames", b"\xff\xd8\xff", mime=None),
        (b'Content-Disposition: form-data; name="frames"; name="purpose"; filename="f.jpg"\r\n'
         b'Content-Type: image/jpeg\r\n', b"\xff\xd8\xff"),
    ],
)
def test_requires_declared_part_kind_and_jpeg_content_type(part):
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts() + [part]))
    assert error.value.code == "INVALID_REQUEST"


@pytest.mark.parametrize(
    "changes",
    [
        {"requestId": "x" * 65},
        {"requestId": "fixture\n"},
        {"policyVersion": "wrong space"},
        {"modelBundleVersion": "_invalid-prefix"},
        {"preprocessVersion": ""},
        {"purpose": "UNKNOWN"},
        {"expectedAction": "FRONTAL"},
    ],
)
def test_metadata_matches_contract_shape(changes):
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts(**changes)))
    assert error.value.code == "INVALID_REQUEST"


@pytest.mark.parametrize(
    "content_type", ["application/json", "multipart/form-data", _TYPE + "; boundary=second",
                     "multipart/form-data; boundary=" + "x" * 71]
)
def test_rejects_invalid_content_type_before_reading_stream(content_type):
    async def should_not_read():
        pytest.fail("invalid content type read the upload")
        yield b""

    with pytest.raises(FaceAnalyzeError) as error:
        asyncio.run(parse_multipart(content_type, should_not_read(), _CONFIG))
    assert error.value.code == "INVALID_REQUEST" and error.value.request_id is None


def test_rejects_truncation_without_closing_boundary():
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(_wire(_parts())[:-6])
    assert error.value.code == "INVALID_REQUEST"


def test_rejects_oversize_frame():
    form = _wire(_parts() + [_file("frames", b"f" * (_CONFIG.max_frame_bytes + 1))])
    with pytest.raises(FaceAnalyzeError) as error:
        _parse(form, chunk_size=16_384)
    assert error.value.code == "PAYLOAD_TOO_LARGE"
    assert error.value.request_id == _FIELDS["requestId"]


def test_caps_total_bytes_and_stops_reading_without_content_length():
    prefix = _wire(_parts())
    consumed = []

    async def chunks():
        yield prefix
        for index in range(4):
            consumed.append(index)
            yield b"x" * 1_048_576

    with pytest.raises(FaceAnalyzeError) as error:
        asyncio.run(parse_multipart(_TYPE, chunks(), _CONFIG))
    assert error.value.code == "PAYLOAD_TOO_LARGE"
    assert error.value.request_id == _FIELDS["requestId"]
    assert consumed == [0, 1, 2]


@pytest.mark.parametrize("raw", [b"", b"GIF89a", b"\xff\xd8\xfftext", _jpeg()[:-2], _jpeg() + b"extra"])
def test_rejects_non_jpeg_and_broken_stream(raw):
    with pytest.raises(FaceAnalyzeError) as error:
        decode_jpeg(raw, _CONFIG)
    assert error.value.code == "INVALID_REQUEST"


@pytest.mark.parametrize("dims", [(641, 1), (1, 481), (4096, 4096)])
def test_pixel_bounds_checked_before_native_decoder(dims, monkeypatch):
    # Patch a tiny in-memory JPEG's SOF dimensions instead of allocating a
    # huge image just to model a maliciously advertised resolution.
    from app import image_io

    raw = bytearray(_jpeg())
    pos = raw.index(b"\xff\xc0")
    raw[pos + 5:pos + 7] = dims[1].to_bytes(2, "big")
    raw[pos + 7:pos + 9] = dims[0].to_bytes(2, "big")
    monkeypatch.setattr(image_io.cv2, "imdecode", lambda *args: pytest.fail("pixel limit checked too late"))
    with pytest.raises(FaceAnalyzeError) as error:
        decode_jpeg(bytes(raw), _CONFIG)
    assert error.value.code == "INVALID_REQUEST"


def test_rejects_decoder_failure_even_with_valid_jpeg_envelope(monkeypatch):
    from app import image_io

    monkeypatch.setattr(image_io.cv2, "imdecode", lambda *args: None)
    with pytest.raises(FaceAnalyzeError) as error:
        decode_jpeg(_jpeg(), _CONFIG)
    assert error.value.code == "INVALID_REQUEST"


def test_accepts_progressive_and_boundary_dimensions():
    assert decode_jpeg(_jpeg(dimensions=(640, 480), progressive=True), _CONFIG).shape == (480, 640, 3)
