"""Fetch only the four approved immutable source blobs on the approved VM."""

import hashlib
import hmac
import json
import os
import socket
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path("/opt/yixun/face-auth/build/p2-b2")
ZOO_PIN = "48b10fa505aeb51fbd127fc60a5c660040e823b7"
MINI_PIN = "b6d5f04ad78778917853b25c778acef6d5626d15"
ZOO = f"https://media.githubusercontent.com/media/opencv/opencv_zoo/{ZOO_PIN}/models"
ZOO_TEXT = f"https://raw.githubusercontent.com/opencv/opencv_zoo/{ZOO_PIN}/models"
MINI = f"https://raw.githubusercontent.com/minivision-ai/Silent-Face-Anti-Spoofing/{MINI_PIN}"
ORIGINALS = {
    "yunet": ("face_detection_yunet_2023mar.onnx", f"{ZOO}/face_detection_yunet", ZOO_PIN,
              232589, "sha256", "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
    "sface": ("face_recognition_sface_2021dec.onnx", f"{ZOO}/face_recognition_sface", ZOO_PIN,
              38696353, "sha256", "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79"),
    "minifasnet_v1se": ("4_0_0_80x80_MiniFASNetV1SE.pth", f"{MINI}/resources/anti_spoof_models", MINI_PIN,
                       1856130, "gitBlobSha1", "55a25b316ef33ced3925687007a31a5e306990db"),
    "minifasnet_v2": ("2.7_80x80_MiniFASNetV2.pth", f"{MINI}/resources/anti_spoof_models", MINI_PIN,
                     1849453, "gitBlobSha1", "47c4af2023fb072c0f5b0e0ade4824053a0558e1"),
}
LICENSES = {
    "yunet-LICENSE.txt": f"{ZOO_TEXT}/face_detection_yunet/LICENSE",
    "sface-LICENSE.txt": f"{ZOO_TEXT}/face_recognition_sface/LICENSE",
    "minivision-LICENSE.txt": f"{MINI}/LICENSE",
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("unexpected redirect from pinned URL")


def fetch(url, partial, max_bytes, blob_size=None):
    sha256 = hashlib.sha256()
    blob = None
    if blob_size is not None:
        blob = hashlib.sha1(usedforsecurity=False)
        blob.update(f"blob {blob_size}".encode("ascii") + b"\0")
    count = 0
    request = Request(url, headers={"Accept-Encoding": "identity", "User-Agent": "yixun-p2-b2"})
    with build_opener(NoRedirect()).open(request, timeout=30) as response, partial.open("xb") as dest:
        if response.status != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
            raise ValueError("unexpected HTTP response")
        for data in iter(lambda: response.read(65536), b""):
            count += len(data)
            if count > max_bytes:
                raise ValueError("download exceeds bound")
            dest.write(data)
            sha256.update(data)
            if blob is not None:
                blob.update(data)
    if not count:
        raise ValueError("empty download")
    row = {"url": url, "sizeBytes": count, "sha256": sha256.hexdigest()}
    if blob is not None:
        row["gitBlobSha1"] = blob.hexdigest()
    return row


def main():
    stage = "host gate"
    try:
        if sys.platform != "linux" or socket.gethostname() != "yixun-face-auth" or os.geteuid() == 0:
            raise ValueError("approved Linux conversion host required")
        os.umask(0o077)
        if ROOT.parent.resolve(strict=True) != ROOT.parent:
            raise ValueError("unexpected staging root")
        ROOT.mkdir(mode=0o700)  # No silent overwrite/resume of a prior attempt.
        for sub in ("raw", "licenses", "out", "verified", "logs", "wheelhouse-convert", "wheelhouse-prod"):
            (ROOT / sub).mkdir(mode=0o700)
        models, licenses = {}, {}
        for role, (filename, base, commit, size, algorithm, digest) in ORIGINALS.items():
            stage = role
            dest = ROOT / "raw" / filename
            partial = dest.with_suffix(dest.suffix + ".part")
            row = fetch(f"{base}/{filename}", partial, size, size if algorithm == "gitBlobSha1" else None)
            if row["sizeBytes"] != size or not hmac.compare_digest(row[algorithm], digest):
                raise ValueError("source integrity mismatch")
            final_row = {"filename": filename, "commit": commit, **row}
            partial.chmod(0o400)
            partial.rename(dest)
            models[role] = final_row
        for name, url in LICENSES.items():
            stage = name
            outfile = ROOT / "licenses" / name
            partial = outfile.with_suffix(".part")
            row = fetch(url, partial, 131072)
            first = partial.read_bytes().decode("utf-8")
            if "License" not in first or "<html" in first.lower():
                raise ValueError("unexpected license body")
            partial.chmod(0o400)
            partial.rename(outfile)
            licenses[name] = row
        stage = "provenance publication"
        provenance = ROOT / "logs" / "raw_provenance.json"
        with provenance.open("x", encoding="utf-8") as output:
            json.dump({"collectedAt": datetime.now(timezone.utc).isoformat(), "models": models,
                       "licenses": licenses}, output, indent=2, sort_keys=True)
            output.write("\n")
    except Exception as error:
        sys.exit(f"P2-B.2 acquisition stopped at {stage}: {type(error).__name__}; preserve staging")
    print("P2-B.2 acquired and checked four original assets and three license texts")


if __name__ == "__main__":
    main()
