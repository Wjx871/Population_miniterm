"""已审核的政策关系快照。只有显式发布命令能写库，在线查询不建库、不传用户原话。"""

from dataclasses import asdict
from hashlib import sha256
import json
import os
from urllib.parse import urlsplit

import httpx

from .policy_graph import Fact, GraphUnavailable, load_annotations

PUBLISH = """
UNWIND $rows AS row
MERGE (s:YixunChannel {snapshot: $snapshot, name: row.subject})
MERGE (c:YixunClause {snapshot: $snapshot, key: row.key})
SET c.version = row.version, c.regions = row.regions, c.effective = row.effective,
    c.expires = row.expires, c.url = row.url
MERGE (o:YixunTerm {snapshot: $snapshot, name: row.target})
MERGE (s)-[:CITES]->(c)
MERGE (c)-[e:HAS_FACT {kind: row.relation}]->(o)
SET e.quote = row.quote
RETURN count(e)
"""
LOOKUP = """
MATCH (s:YixunChannel {snapshot: $snapshot})-[:CITES]->(c:YixunClause {snapshot: $snapshot})
      -[e:HAS_FACT]->(o:YixunTerm {snapshot: $snapshot})
WHERE c.key IN $scope AND
      (CASE WHEN size($subjects) > 0 THEN s.name IN $subjects ELSE o.name IN $targets END)
RETURN c.key, s.name, e.kind, o.name, e.quote
LIMIT 33
"""


class Neo4jGraph:
    def __init__(self, index, url, user, password):
        parsed = urlsplit(url)
        if (not user or not password or not parsed.hostname or parsed.username or parsed.password
                or parsed.query or parsed.fragment or parsed.path not in ("", "/")
                or not (parsed.scheme == "https" or (parsed.scheme == "http" and parsed.hostname in
                        ("127.0.0.1", "::1", "localhost")))):
            raise ValueError("Set graph credentials and an HTTPS or loopback Neo4j base URL")
        self.url = url.rstrip("/") + "/db/neo4j/query/v2"
        self.auth = (user, password)
        self.facts, self.channels = load_annotations(index)
        self.chunks = {c.key: c for c in index.chunks}
        data = json.dumps([asdict(f) for f in self.facts], sort_keys=True, ensure_ascii=False)
        self.snapshot = sha256((index.version + data).encode()).hexdigest()

    @classmethod
    def from_env(cls, index):
        return cls(index, os.environ["YIXUN_GRAPH_URL"], os.getenv("YIXUN_GRAPH_USER", ""),
                   os.getenv("YIXUN_GRAPH_PASSWORD", ""))

    def _run(self, statement, **params):
        try:
            response = httpx.post(self.url, auth=self.auth, timeout=10, trust_env=False, follow_redirects=False,
                                  json={"statement": statement, "parameters": {"snapshot": self.snapshot, **params}})
            response.raise_for_status()
            payload = response.json()
            if payload.get("errors") or not isinstance(payload["data"]["values"], list):
                raise GraphUnavailable()
            return payload["data"]["values"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            raise GraphUnavailable("Neo4j query failed") from None

    def publish(self):
        rows = []
        for fact in self.facts:
            c = self.chunks[fact.key]
            rows.append(dict(asdict(fact), version=c.version, regions=c.region_codes, effective=c.effective_date,
                             expires=c.expires_on, url=c.source_url))
        if not rows or self._run(PUBLISH, rows=rows) != [[len(rows)]]:
            raise GraphUnavailable("Policy graph publication failed")
        return len(rows)

    def lookup(self, scope, focus):
        raw = self._run(LOOKUP, scope=sorted(scope), subjects=focus.subjects, targets=focus.targets)
        try:
            rows = [Fact(*row) for row in raw]
            # 拒绝错版、部分发布、越范围或原句被改写的路径，并保持与知识库一致的编号顺序。
            expected = [f for f in self.facts if f.key in scope and
                        (f.subject in focus.subjects if focus.subjects else f.target in focus.targets)]
            if len(rows) != len(expected) or set(rows) != set(expected):
                raise GraphUnavailable("Incomplete graph snapshot")
            return sorted(rows, key=self.facts.index)
        except (TypeError, ValueError):
            raise GraphUnavailable("Invalid graph row") from None


if __name__ == "__main__":
    from pathlib import Path
    from .app import DEFAULT_KNOWLEDGE
    from .knowledge import KnowledgeIndex
    graph = Neo4jGraph.from_env(KnowledgeIndex(Path(os.getenv("YIXUN_AI_KNOWLEDGE_DIR", DEFAULT_KNOWLEDGE))))
    print(f"Published {graph.publish()} relationships, snapshot {graph.snapshot[:12]}")
