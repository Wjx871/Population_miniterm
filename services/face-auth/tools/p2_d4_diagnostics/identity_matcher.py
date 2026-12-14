"""Isolated one-template matcher. Never serialize working feature buffers."""

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import math
import struct
from threading import Lock
import time
from uuid import uuid4

import numpy as np

DIMENSIONS = 128
MATCH_THRESHOLD = 0.40
MAX_TTL_SECONDS = 1800
VERSION_KEYS = ("modelVersion", "modelBundleVersion", "preprocessVersion", "policyVersion")


def validate_float32_unit_vector(values) -> np.ndarray:
    if len(values) != DIMENSIONS:
        raise ValueError("INVALID_VECTOR")
    vector = np.empty(DIMENSIONS, dtype="<f4")
    original = stored = 0.0
    try:
        for i, item in enumerate(values):
            if isinstance(item, (bool, np.bool_)) or not isinstance(item, (int, float, np.integer, np.floating)):
                raise ValueError("INVALID_VECTOR")
            value = float(item)
            if not math.isfinite(value):
                raise ValueError("INVALID_VECTOR")
            rounded, = struct.unpack("<f", struct.pack("<f", value))
            vector[i] = rounded
            original += value * value
            stored += rounded * rounded
        if not all(0.999 <= math.sqrt(norm) <= 1.001 for norm in (original, stored)):
            raise ValueError("INVALID_VECTOR")
        return vector
    except (ArithmeticError, ValueError, TypeError):
        vector.fill(0)
        raise ValueError("INVALID_VECTOR") from None


def cosine_float64(reference, candidate) -> float:
    dot = ref_sq = cand_sq = 0.0
    for i in range(DIMENSIONS):
        r, c = float(reference[i]), float(candidate[i])
        dot += r * c
        ref_sq += r * r
        cand_sq += c * c
    return dot / math.sqrt(ref_sq * cand_sq)


def compare_embeddings(reference, candidate) -> str:
    score = cosine_float64(reference, candidate)
    return "MATCH" if math.isfinite(score) and score >= MATCH_THRESHOLD else "NO_MATCH"


@dataclass(frozen=True, slots=True)
class _Template:
    template_id: str
    session_id: str
    created_at: datetime
    expires_at: datetime
    expires_mono: float
    versions: dict
    sample_mode: str
    generation: int
    vector: np.ndarray = field(repr=False, compare=False)


class TemporaryTemplateStore:
    """Single process, one session's template. Cleanup is not an OS memory erase."""

    def __init__(self, *, monotonic=time.monotonic):
        self.template_lock = Lock()
        self._clock = monotonic
        self._current: _Template | None = None
        self._expired_session: str | None = None
        self._generation = 0

    def deadline(self, session_remaining: int, *, started=None) -> float:
        return (self._clock() if started is None else started) + min(session_remaining, MAX_TTL_SECONDS)

    def begin_upload(self):
        with self.template_lock:
            self._expire_locked()
            return self._clock(), self._generation

    def _remove_locked(self):
        if self._current is not None:
            self._current.vector.fill(0)
            self._current = None
        self._generation += 1

    def _expire_locked(self):
        if self._current is not None and self._current.expires_mono <= self._clock():
            self._expired_session = self._current.session_id
            self._remove_locked()

    def expire(self):
        with self.template_lock:
            self._expire_locked()

    def close(self):
        with self.template_lock:
            self._remove_locked()
            self._expired_session = None

    def _get_locked(self, session_id):
        self._expire_locked()
        current = self._current
        return current if current is not None and current.session_id == session_id else None

    def _status_locked(self, session_id) -> dict:
        current = self._get_locked(session_id)
        if current is None:
            return {"status": "TEMPLATE_EXPIRED" if self._expired_session == session_id else "NO_TEMPLATE"}
        return self._metadata(current, self._clock())

    @staticmethod
    def _metadata(current, now_mono):
        return {"status": "TEMPLATE_ACTIVE", "templateId": current.template_id,
                "createdAtUtc": current.created_at.isoformat(), "expiresAtUtc": current.expires_at.isoformat(),
                "remainingTtlSec": max(0, math.floor(current.expires_mono - now_mono)),
                "versions": dict(current.versions), "sampleMode": current.sample_mode}

    def status(self, session_id):
        with self.template_lock:
            return self._status_locked(session_id)

    def clear(self, session_id):
        with self.template_lock:
            if self._current is None or self._current.session_id == session_id:
                self._remove_locked()
            if self._expired_session == session_id:
                self._expired_session = None
            return {"status": "NO_TEMPLATE"}

    def enroll_ticket(self, session_id, replace):
        with self.template_lock:
            current = self._get_locked(session_id)
            if self._current is not None and (current is None or not replace):
                return "TEMPLATE_ALREADY_EXISTS", None
            return None, self._generation

    def enroll(self, session_id, ticket, deadline, vector, versions, sample_mode):
        with self.template_lock:
            self._expire_locked()
            now_mono = self._clock()
            remaining = deadline - now_mono
            if remaining <= 0:
                return "TEMPLATE_EXPIRED", None
            if ticket != self._generation:
                return "ABORTED", None
            now = datetime.now(timezone.utc)
            stored = vector.copy()
            self._remove_locked()
            self._expired_session = None
            self._current = _Template(uuid4().hex, session_id, now, now + timedelta(seconds=remaining),
                                      deadline, dict(versions), sample_mode, self._generation, stored)
            return "ENROLL_SUCCESS", self._metadata(self._current, now_mono)

    def verify_ticket(self, session_id):
        with self.template_lock:
            current = self._get_locked(session_id)
            if current is None:
                return self._status_locked(session_id)["status"], None
            return None, (current.template_id, current.generation, current.session_id)

    def verify(self, session_id, ticket, candidate, versions, sample_mode):
        with self.template_lock:
            current = self._get_locked(session_id)
            if current is None and self._expired_session == session_id:
                return "TEMPLATE_EXPIRED", None
            if current is None or ticket != (current.template_id, current.generation, current.session_id):
                return "NO_TEMPLATE", "TEMPLATE_INVALIDATED_DURING_VERIFY"
            if current.versions != versions or current.sample_mode != sample_mode:
                return "VERSION_MISMATCH", None
            return compare_embeddings(current.vector, candidate), current.template_id
