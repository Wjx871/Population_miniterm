"""Produce a hash lock from the exact wheels resolved on approved Linux cp311."""

import argparse
import hashlib
import platform
import re
import sys
from email.parser import BytesParser
from pathlib import Path
from zipfile import BadZipFile, ZipFile


def normalized(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def wheel_line(path):
    if path.is_symlink() or not path.is_file() or path.suffix != ".whl":
        raise ValueError("wheelhouse must contain regular wheel files only")
    filename = path.name
    fields = filename[:-4].split("-")
    if len(fields) not in (5, 6) or not re.fullmatch(r"[A-Za-z0-9_.+-]+\.whl", filename):
        raise ValueError("invalid wheel filename")
    with ZipFile(path) as wheel:
        metadata = [i for i in wheel.infolist() if re.fullmatch(r"[^/]+\.dist-info/METADATA", i.filename)]
        if len(metadata) != 1 or not 0 < metadata[0].file_size <= 256 * 1024:
            raise ValueError("invalid wheel metadata")
        headers = BytesParser().parsebytes(wheel.read(metadata[0]), headersonly=True)
    names, versions = headers.get_all("Name", []), headers.get_all("Version", [])
    if len(names) != 1 or len(versions) != 1:
        raise ValueError("invalid wheel package identity")
    name, version = normalized(names[0]), versions[0]
    if (
        not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", name)
        or not re.fullmatch(r"[0-9][0-9A-Za-z.!+]*", version)
        or name != normalized(fields[0])
        or version != fields[1]
    ):
        raise ValueError("wheel filename and metadata disagree")
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return name, version, f"# {filename}\n{name}=={version} --hash=sha256:{digest}\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wheelhouse", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--require", action="append", required=True, metavar="PACKAGE==VERSION")
    args = parser.parse_args()
    try:
        if (sys.platform, sys.version_info[:2], platform.machine()) != ("linux", (3, 11), "x86_64"):
            raise ValueError("lock requires target Linux x86_64 CPython 3.11")
        rows = {}
        for file in sorted(args.wheelhouse.iterdir()):
            name, version, line = wheel_line(file)
            if name in rows:
                raise ValueError("multiple wheels for a single package")
            rows[name] = version, line
        for identity in args.require:
            name, version = identity.split("==")
            if rows.get(normalized(name), (None,))[0] != version:
                raise ValueError("required exact package or version missing")
        if "onnxruntime-gpu" in rows or any(p.startswith("nvidia-") for p in rows):
            raise ValueError("GPU wheel in CPU wheelhouse")
        with args.output.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write("# Resolved target wheels. Verify by a fresh offline pip install and pip check.\n")
            stream.writelines(rows[k][1] for k in sorted(rows))
    except (ValueError, OSError, BadZipFile):
        sys.exit("wheelhouse lock rejected")


if __name__ == "__main__":
    main()
