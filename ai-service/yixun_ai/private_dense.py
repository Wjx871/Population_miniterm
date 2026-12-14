"""仅对调用方已授权的单个文档版本取向量，不跨账号缓存，也不缓存问题。"""

from hashlib import sha256
from math import isfinite, sqrt
import sqlite3
from struct import Struct

from .private_remote import MAX_BATCH, MAX_EMBEDDED
from .remote_retrieval import RemoteRetrievalError


SCHEMA = """
CREATE TABLE IF NOT EXISTS private_dense (
    owner INTEGER NOT NULL, document TEXT NOT NULL, version INTEGER NOT NULL,
    fingerprint TEXT NOT NULL, ordinal INTEGER NOT NULL, vector BLOB NOT NULL, checksum BLOB NOT NULL,
    PRIMARY KEY(document, ordinal),
    FOREIGN KEY(document, ordinal) REFERENCES segment(document, ordinal) ON DELETE CASCADE
) WITHOUT ROWID;
"""


def _shortlist(order, dense):
    # 精确词命中和语义命中交替入选，避免仅在一条召回路径中排得靠前的片段被排除。
    semantic = sorted(order, key=dense.get, reverse=True)
    merged = dict.fromkeys(i for pair in zip(semantic, order) for i in pair)
    return list(merged)[:MAX_BATCH]


class DenseRanker:
    def __init__(self, remote, db, owner, identifier, version):
        self.remote = remote
        self.db = db
        self.scope = (owner, identifier, version)

    def _check(self, db):
        if not db.execute("SELECT 1 FROM document WHERE owner=? AND id=? AND version=? AND version>0",
                          self.scope).fetchone():
            raise RemoteRetrievalError("RETRIEVAL_SCOPE_CHANGED")

    def _load(self, candidates):
        ordinals = [ordinal for ordinal, _ in candidates.values()]
        placeholders = ",".join("?" for _ in ordinals)
        with self.db() as db:
            self._check(db)
            rows = db.execute(f"""SELECT s.ordinal,s.body,v.vector,v.checksum FROM segment s
                                LEFT JOIN private_dense v ON v.document=s.document AND v.ordinal=s.ordinal
                                AND v.owner=? AND v.version=? AND v.fingerprint=?
                                WHERE s.document=? AND s.ordinal IN ({placeholders})""",
                              (self.scope[0], self.scope[2], self.remote.fingerprint, self.scope[1], *ordinals))
            cached = {n: (body, vector, checksum) for n, body, vector, checksum in rows}
        if len(cached) != len(candidates) or any(cached[n][0] != text for n, text in candidates.values()):
            raise RemoteRetrievalError("RETRIEVAL_SCOPE_CHANGED")
        return cached

    def _checksum(self, ordinal, text, vector):
        # 内容或行错位时一律重算，模型维度相同也不复用错误向量。
        owner, doc, version = self.scope
        binding = f"{owner}:{doc}:{version}:{self.remote.fingerprint}:{ordinal}:{text}".encode()
        return sha256(binding + vector).digest()

    def rank(self, question, chunks, order) -> tuple[dict[int, float], dict[int, float], int, str]:
        try:
            owner, doc, version = self.scope
            if (type(owner) is not int or owner <= 0 or not isinstance(doc, str) or not doc
                    or type(version) is not int or version <= 0):
                raise RemoteRetrievalError("RETRIEVAL_SCOPE_CHANGED")
            if not isinstance(question, str) or not question.strip() or len(question) > 500:
                raise RemoteRetrievalError("RETRIEVAL_QUESTION_INVALID")
            candidates = {}
            for i in order:
                if type(i) is not int or not 0 <= i < len(chunks):
                    raise RemoteRetrievalError("RETRIEVAL_CANDIDATE_INVALID")
                c = chunks[i]
                if (c["documentId"] != doc or type(c["version"]) is not int or c["version"] != version
                        or type(c["ordinal"]) is not int or c["ordinal"] <= 0
                        or not isinstance(c["text"], str) or not c["text"].strip()):
                    raise RemoteRetrievalError("RETRIEVAL_SCOPE_CHANGED")
                candidates[i] = (c["ordinal"], c["text"])
                if len(candidates) >= MAX_EMBEDDED - 1:
                    break
            if not candidates:
                return {}, {}, 0, ""
            return self._rank(question, candidates)
        except (sqlite3.Error, TypeError, ValueError, KeyError, OverflowError):
            raise RemoteRetrievalError("RETRIEVAL_CACHE_UNAVAILABLE") from None

    def _rank(self, question, candidates):
        session = self.remote.session()
        cached = self._load(candidates)
        query, = session.embed([question])
        codec = Struct(f"<{len(query)}f")
        vectors, missing, writes = {}, [], []
        for i, (n, text) in candidates.items():
            _, blob, digest = cached[n]
            if isinstance(blob, bytes) and len(blob) == codec.size and digest == self._checksum(n, text, blob):
                values = codec.unpack(blob)
                norm = sum(v * v for v in values)
                if isfinite(norm) and abs(norm - 1) < 1e-5:
                    vectors[i] = values
                    continue
            missing.append(i)
        cached_count = len(vectors)
        for start in range(0, len(missing), MAX_BATCH):
            batch = missing[start:start + MAX_BATCH]
            with self.db() as db:
                self._check(db)
            fresh = session.embed([candidates[i][1] for i in batch])
            for i, values in zip(batch, fresh, strict=True):
                n, text = candidates[i]
                blob = codec.pack(*values)
                vectors[i] = codec.unpack(blob)
                writes.append((*self.scope, self.remote.fingerprint, n, blob, self._checksum(n, text, blob)))

        # 问题向量由协议层归一化。对片段统一使用落盘精度，避免首次与缓存命中的顺序变化。
        dense = {}
        for i in candidates:
            values = vectors[i]
            dot = sum(a * b for a, b in zip(query, values, strict=True))
            dense[i] = max(-1., min(1., dot / sqrt(sum(v * v for v in values))))
        reranked, fallback = {}, ""
        if self.remote.rerank_model:
            shortlist = _shortlist(candidates, dense)
            with self.db() as db:
                self._check(db)
            try:
                scores = session.rerank(question, [candidates[i][1] for i in shortlist])
                reranked = dict(zip(shortlist, scores, strict=True))
            except RemoteRetrievalError:
                fallback = "RERANK_UNAVAILABLE"

        # 任何外发期间都不持有数据库事务。撤权后不写回旧结果，也不把旧分数传给融合层。
        with self.db(bool(writes)) as db:
            self._check(db)
            if writes:
                db.executemany("INSERT OR REPLACE INTO private_dense VALUES(?,?,?,?,?,?,?)", writes)
        return dense, reranked, cached_count, fallback
