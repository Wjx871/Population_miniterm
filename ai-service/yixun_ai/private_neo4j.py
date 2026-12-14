"""私库的本机图索引。原文、文件名和摘句只留在私库，图中只写受控关系和散列。"""

from hashlib import sha256
import re

import httpx

from .private_search import INTENTS


# 同一次提交重试时仅重建该任务的快照；新旧 job 可并存，发布指针由私库事务切换。
_SCOPE = "{owner: $owner, document: $document, job: $job}"
_REMOVE = "MATCH (old:YixunPrivate " + _SCOPE + ") DETACH DELETE old\n"
PUBLISH = _REMOVE + """
WITH count(*) AS retired
CREATE (d:YixunPrivate:YixunPrivateSnapshot {
    owner: $owner, document: $document, job: $job, total: size($chunks)})
WITH d
UNWIND $chunks AS row
CREATE (c:YixunPrivate:YixunPrivateSegment {
    owner: $owner, document: $document, job: $job, ordinal: row.ordinal, total: size(row.facts)})
CREATE (d)-[:CONTAINS]->(c)
FOREACH (f IN row.facts |
    MERGE (s:YixunPrivate:YixunPrivateSubject {
        owner: $owner, document: $document, job: $job, token: f.subject})
    MERGE (t:YixunPrivate:YixunPrivateTarget {
        owner: $owner, document: $document, job: $job, token: f.target})
    CREATE (s)-[:SUPPORTS {seq: f.seq}]->(c)-[:HAS_FACT {seq: f.seq, kind: f.kind}]->(t)
)
RETURN count(c), sum(size(row.facts))
"""

# 同一片段可能有多个不同事项，必须按 seq 配对两跳关系，不能交叉拼接。
LOOKUP = """
UNWIND $snapshots AS ref
MATCH (d:YixunPrivateSnapshot {owner: $owner, document: ref.document, job: ref.job})
      -[:CONTAINS]->(c:YixunPrivateSegment {owner: $owner, document: ref.document, job: ref.job})
OPTIONAL MATCH (s:YixunPrivateSubject {owner: $owner, document: ref.document, job: ref.job})
      -[a:SUPPORTS]->(c)-[e:HAS_FACT]->
      (t:YixunPrivateTarget {owner: $owner, document: ref.document, job: ref.job})
WHERE a.seq = e.seq
WITH d, c, s, e, t ORDER BY c.ordinal, e.seq
WITH d, c, collect(CASE WHEN e IS NOT NULL THEN [e.seq, s.token, e.kind, t.token] END) AS facts
ORDER BY c.ordinal
RETURN d.document, d.job, d.total, collect([c.ordinal, c.total, facts])
"""


class PrivateGraphError(RuntimeError):
    """不回传数据库响应、内部地址或原始文档数据。"""


def digest(text: str) -> str:
    if not isinstance(text, str) or not text.strip():
        raise PrivateGraphError()
    try:
        return sha256(text.encode("utf-8")).hexdigest()
    except UnicodeError:
        raise PrivateGraphError() from None


def _scope(owner, identifier, job):
    if (type(owner) is not int or not 0 < owner < 2**63
            or not all(isinstance(v, str) and re.fullmatch("[0-9a-f]{32}", v) for v in (identifier, job))):
        raise PrivateGraphError()
    return {"owner": owner, "document": identifier, "job": job}


class PrivateGraph:
    def __init__(self, url: str, user: str, password: str):
        match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/?", url) if isinstance(url, str) else None
        if (not match or int(match[1]) > 65535
                or not all(isinstance(s, str) and s.strip() for s in (user, password))):
            raise PrivateGraphError()
        self.url = url.rstrip("/") + "/db/neo4j/query/v2"
        self._auth = (user, password)

    def _run(self, statement, **params):
        try:
            response = httpx.post(self.url, auth=self._auth, timeout=12, trust_env=False, follow_redirects=False,
                                  json={"statement": statement, "parameters": params})
            response.raise_for_status()
            payload = response.json()
            if payload.get("errors") or not isinstance(payload["data"]["values"], list):
                raise PrivateGraphError()
            return payload["data"]["values"]
        except (httpx.HTTPError, KeyError, TypeError, AttributeError, ValueError):
            raise PrivateGraphError() from None

    def publish(self, owner: int, identifier: str, job: str, chunks: list[dict]) -> int:
        scope = _scope(owner, identifier, job)
        if not isinstance(chunks, list) or not chunks:
            raise PrivateGraphError()
        rows, count = [], 0
        try:
            for ordinal, chunk in enumerate(chunks, 1):
                if not isinstance(chunk["facts"], list):
                    raise PrivateGraphError()
                facts = []
                for seq, fact in enumerate(chunk["facts"]):
                    if fact["relation"] not in INTENTS:
                        raise PrivateGraphError()
                    facts.append({"seq": seq, "subject": digest(fact["subject"]), "kind": fact["relation"],
                                  "target": digest(fact["object"])})
                count += len(facts)
                rows.append({"ordinal": ordinal, "facts": facts})
        except (KeyError, TypeError):
            raise PrivateGraphError() from None
        published = self._run(PUBLISH, chunks=rows, **scope)
        if published != [[len(rows), count]] or not all(type(n) is int for n in published[0]):
            raise PrivateGraphError()
        return count

    def lookup(self, owner: int, snapshots: dict[str, str]) -> dict[str, list[tuple[int, int, str, str, str]]]:
        if not isinstance(snapshots, dict):
            raise PrivateGraphError()
        if not snapshots:
            return {}
        refs = [_scope(owner, identifier, job) for identifier, job in snapshots.items()]
        result = {}
        try:
            for identifier, job, total, segments in self._run(LOOKUP, owner=owner, snapshots=refs):
                if (identifier not in snapshots or snapshots[identifier] != job or identifier in result
                        or not isinstance(segments, list) or not segments
                        or type(total) is not int or total != len(segments)):
                    raise PrivateGraphError()
                edges = []
                for n, (ordinal, count, facts) in enumerate(segments, 1):
                    if (type(ordinal) is not int or ordinal != n or not isinstance(facts, list)
                            or type(count) is not int or count != len(facts)):
                        raise PrivateGraphError()
                    for i, (seq, subject, kind, target) in enumerate(facts):
                        if (type(seq) is not int or seq != i or kind not in INTENTS
                                or not all(re.fullmatch("[0-9a-f]{64}", v) for v in (subject, target))):
                            raise PrivateGraphError()
                        edges.append((ordinal, seq, subject, kind, target))
                result[identifier] = edges
        except (TypeError, ValueError):
            raise PrivateGraphError() from None
        if result.keys() != snapshots.keys():
            raise PrivateGraphError()
        return result

    def remove(self, owner: int, identifier: str, job: str):
        rows = self._run(_REMOVE + "RETURN count(*)", **_scope(owner, identifier, job))
        if not (len(rows) == 1 and isinstance(rows[0], list) and len(rows[0]) == 1
                and type(rows[0][0]) is int and rows[0][0] >= 0):
            raise PrivateGraphError()
