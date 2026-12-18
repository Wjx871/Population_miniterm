"""对照正式政策的完整条款、拒答和图关系。默认使用离线内存图，--output 可另存逐题结果。"""

import argparse
from datetime import date
from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import median
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai-service"))

from yixun_ai.knowledge import KnowledgeIndex
from yixun_ai.models import PolicyQuery
from yixun_ai.neo4j_graph import Neo4jGraph
from yixun_ai.rag import RagPipeline

DATASET = ROOT / "evaluation/datasets/policy_graph.v1.jsonl"
KNOWLEDGE = ROOT / "src/main/resources/policy-knowledge"
AS_OF = date(2026, 12, 13)
NO_HOUSING = "本人及配偶在青岛均无合法产权住房"


def supports(quote, obj):
    # 三段摘要对夫妻无房的表述不同，不能只匹配“住房”二字。
    if obj == NO_HOUSING:
        return all(word in quote for word in ("申请人", "配偶", "青岛", "无合法产权住房"))
    return obj in quote


def check_paths(required, citations, paths):
    missing = {(key, obj) for key, objects in required.items() for obj in objects}
    for path in paths:
        citation = citations.get(path.citationIndex)
        relation = "可落入" if path.object.endswith("户") else "要求"
        if (not citation or not path.quote.strip() or path.quote not in citation.excerpt
                or path.subject != citation.section.split(" · ")[-1]
                or path.relation != relation or not supports(path.quote, path.object)):
            return False
        pair = (citation.chunkId, path.object)
        if pair not in missing:
            return False
        missing.remove(pair)
    return not missing


def assess(case, result, mode, chunks):
    required = case["required_paths"]
    citations = {c.index: c for c in result.citations}
    actual = [c.chunkId for c in result.citations]
    exact = len(actual) == len(required) and set(actual) == set(required)
    grounded = list(citations) == list(range(1, len(actual) + 1)) and all(
        c.chunkId in chunks and c.chunkId == f"{c.logicalPath}#{c.section}"
        and c.sourceType == "OFFICIAL_POLICY" and c.sourceUrl == chunks[c.chunkId].source_url
        and c.sourceVersion == chunks[c.chunkId].version and c.excerpt.strip()
        and c.excerpt in chunks[c.chunkId].content
        and all(supports(c.excerpt, obj) for obj in required.get(c.chunkId, []))
        for c in result.citations)
    # 服务异常和候选容量不足同样返回 INSUFFICIENT，不能计为正确弃答。
    status = (result.evidenceStatus == case["expected_status"]
              and result.reasonCode not in ("GRAPH_UNAVAILABLE", "INCOMPLETE_GRAPH_SCOPE")
              and ("expected_reason" not in case or result.reasonCode == case["expected_reason"])
              and (result.mode == "SAFE_REFUSAL") == (case["expected_status"] == "REFUSED"))
    evidence = status and exact and grounded and (bool(required) or not result.graphPaths)
    # 两种方案按完全相同的证据条件计分，图关系的完整性单独列出。
    graph = check_paths(required, citations, result.graphPaths) if mode == "GRAPH_RAG" else None
    return {"status": status, "exact_sections": exact, "grounded_excerpts": grounded,
            "evidence_pass": evidence, "paths_pass": graph, "passed": evidence and graph is not False}


def summarize(rows):
    timings = sorted(row["elapsed_ms"] for row in rows)
    groups = {}
    for group in ("multi_section", "single_section", "abstention_or_refusal"):
        subset = [row for row in rows if row["group"] == group]
        groups[group] = {"cases": len(subset), "evidence_passes": sum(row["checks"]["evidence_pass"] for row in subset)}
    positives = [row for row in rows if row["group"] != "abstention_or_refusal"
                 and row["checks"]["paths_pass"] is not None]
    path_count = sum(row["checks"]["paths_pass"] for row in positives)
    return {"cases": len(rows), "groups": groups,
            "evidence_passes": sum(row["checks"]["evidence_pass"] for row in rows),
            "positive_paths": {"cases": len(positives), "passes": path_count} if positives else None,
            "failed_ids": [row["id"] for row in rows if not row["checks"]["passed"]],
            "invalid_path_ids": [row["id"] for row in rows if row["checks"]["paths_pass"] is False],
            "p50_ms": round(median(timings), 3), "p95_ms": timings[math.ceil(.95 * len(timings)) - 1]}


def compare(*, neo4j=False):
    raw = DATASET.read_bytes()
    digest = sha256(raw).hexdigest()
    if DATASET.with_suffix(".sha256").read_text().strip() != digest:
        raise ValueError("Frozen graph dataset changed")
    cases = [json.loads(line) for line in raw.decode().splitlines()]
    index = KnowledgeIndex(KNOWLEDGE)
    chunks = {c.key: c for c in index.chunks}
    # 只查询已经发布的关系快照。默认不读取 Neo4j 配置及凭证。
    store = Neo4jGraph.from_env(index) if neo4j else None
    pipeline = RagPipeline(index, graph_store=store)
    modes = {"RAG": [], "GRAPH_RAG": []}
    for case in cases:
        count = len(case["required_paths"])
        group = "abstention_or_refusal" if not count else "single_section" if count == 1 else "multi_section"
        for mode, rows in modes.items():
            payload = PolicyQuery(question=case["question"], topK=4, retrievalMode=mode)
            start = perf_counter()
            result = pipeline.query(payload, case["id"], AS_OF)
            elapsed = round((perf_counter() - start) * 1000, 3)
            rows.append({"id": case["id"], "group": group, "question": case["question"], "elapsed_ms": elapsed,
                         "checks": assess(case, result, mode, chunks), "response": result.model_dump()})
    return {"dataset": DATASET.name, "dataset_sha256": digest, "knowledge_version": index.version,
            "conditions": {"as_of": AS_OF.isoformat(), "generation": False, "semantic": False, "top_k": 4,
                           "repetitions": 1, "target": "python_pipeline", "graph_backend": pipeline.graph.engine,
                           "graph_snapshot": store.snapshot if store else None},
            "limitations": ["只比较冻结开发题的证据和图关系，未评价回答文风及实际办理结果。",
                            "耗时为单进程各题一次。使用 Neo4j 时计入图查询开销，未计索引初始化与前端渲染。"],
            "summary": {mode: summarize(rows) for mode, rows in modes.items()}, "rows": modes}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--neo4j", action="store_true", help="使用环境变量中配置的 Neo4j，只读查询已发布快照")
    parser.add_argument("--output", type=Path, help="将对照结果写入新文件，保留已有记录")
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("Output already exists")
    try:
        report = compare(neo4j=args.neo4j)
    except KeyError as exc:
        if str(exc.args[0]).startswith("YIXUN_GRAPH_"):
            parser.error(f"Missing {exc.args[0]}")
        raise
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
    print(json.dumps({"graph_backend": report["conditions"]["graph_backend"], **report["summary"]},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
