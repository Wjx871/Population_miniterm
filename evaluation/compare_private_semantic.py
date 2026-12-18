"""私库固定题集的离线检索对照。运行过程不访问账号数据、外部接口或模型。"""

import argparse
from hashlib import sha256
from inspect import signature
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai-service"))

from yixun_ai.private_extract import extract
from yixun_ai.private_search import build_vectors, search

DATASET = ROOT / "evaluation/datasets/private_semantic.v1.jsonl"
HOLDOUT = DATASET.with_name("private_semantic_holdout.v1.jsonl")
FRESH = DATASET.with_name("private_semantic_fresh.v1.jsonl")
FIXTURES = DATASET.with_name("private_semantic.corpus.v1.json")
QINGDAO = ROOT / "src/main/resources/policy-knowledge/qingdao-household-reform-2023.md"
GROUPS = ("literal", "paraphrase", "multi", "absent", "sensitive")
NO_HOUSING = "本人及配偶在青岛市均无合法产权住房"


def read_inputs(dataset=DATASET):
    files = (dataset, FIXTURES, QINGDAO)
    hashes = {p.relative_to(ROOT).as_posix(): sha256(p.read_bytes()).hexdigest() for p in files}
    manifest = dataset.with_suffix(".sha256").read_text(encoding="utf-8")
    if hashes != {name: digest for digest, name in (line.split("  ", 1) for line in manifest.splitlines())}:
        raise ValueError("题目或语料与冻结版本不符，请核对输入文件")
    cases = [json.loads(line) for line in dataset.read_text(encoding="utf-8").splitlines()]
    if len({c["id"] for c in cases}) != len(cases):
        raise ValueError("题号重复")
    fixtures = json.loads(FIXTURES.read_text(encoding="utf-8"))
    documents = {"qd": {"name": "青岛落户政策摘编.md", "text": QINGDAO.read_text(encoding="utf-8")}, **fixtures}
    sources = {}
    for doc, meta in documents.items():
        chunks = extract(meta["name"], meta["text"].encode())
        for i, (chunk, vector) in enumerate(zip(chunks, build_vectors(chunks), strict=True), 1):
            chunk.update(documentId=doc, ordinal=i, version=1, name=meta["name"], vector=vector)
            sources[f"{doc}:{i}"] = chunk
    return hashes, cases, sources


def paths(case):
    if case["mode"] != "GRAPH_RAG":
        return set()
    return {(key, relation, obj) for key, expected in case["sources"].items()
            for relation, values in expected.items() for obj in values}


def supports(quote, obj):
    # 青岛原件中夫妻无房的语序不一，仍须保留主体、地点和住房性质。
    if obj == NO_HOUSING:
        return all(token in quote for token in ("申请人", "配偶", "青岛市", "无合法产权住房"))
    return obj in quote


def validate(case, scoped):
    if case["mode"] not in ("GRAPH_RAG", "RAG") or case["group"] not in GROUPS:
        raise ValueError(f"{case['id']} 检索类型或分组错误")
    if (case["status"] == "PARTIAL") != bool(case["sources"]) or not case["sources"].keys() <= scoped.keys():
        raise ValueError(f"{case['id']} 预期来源或状态错误")
    for key, _, obj in paths(case):
        if not supports(scoped[key]["text"], obj):
            raise ValueError(f"{case['id']} 预期对象未出现在原文")
    if case["mode"] == "RAG":
        for key, tokens in case["sources"].items():
            if not tokens or not all(token in scoped[key]["text"] for token in tokens):
                raise ValueError(f"{case['id']} 预期关键词未出现在原文")


def assess(case, result, scoped):
    citations = result["citations"]
    answer = result["answer"]
    ids = [f"{c['documentId']}:{c['ordinal']}" for c in citations]
    expected = set(case["sources"])
    actual = set(ids)
    checks = {
        "status": result["evidenceStatus"] == case["status"],
        "sources": actual == expected and len(ids) == len(actual),
        "markers": {int(i) for i in re.findall(r"\[(\d+)\]", answer)} == set(range(1, len(ids) + 1)),
        "grounded": True,
    }
    for pos, (c, key) in enumerate(zip(citations, ids, strict=True), 1):
        row = scoped.get(key)
        if not (row and c["index"] == pos and c["sourceType"] == "PRIVATE_DOCUMENT"
                and c["title"] == row["name"] and c["version"] == f"V{row['version']}"
                and c["location"] == row["location"] and c["section"] == row["section"]
                and c["summary"] == row["text"]):
            checks["grounded"] = False
    if case["mode"] == "RAG":
        checks["terms"] = all(token in answer for terms in case["sources"].values() for token in terms)
    received = set()
    for path in result["graphPaths"]:
        idx = path["citationIndex"]
        if type(idx) is not int or not 1 <= idx <= len(ids):
            checks["grounded"] = False
            continue
        key = ids[idx - 1]
        quoted = path["quote"]
        row = scoped.get(key)
        if not (row and quoted and quoted in row["text"] and supports(quoted, path["object"])
                and path["subject"] == row["section"].split(" · ")[-1]):
            checks["grounded"] = False
        received.add((key, path["relation"], path["object"]))
    wanted = paths(case)
    checks["paths"] = received == wanted and len(received) == len(result["graphPaths"])
    return {"passed": all(checks.values()), "checks": checks, "status": result["evidenceStatus"],
            "sources": ids, "missing": sorted(expected - actual), "extra": sorted(actual - expected),
            "missing_paths": sorted(wanted - received), "extra_paths": sorted(received - wanted),
            "answer": answer, "version": result.get("retrievalVersion")}


def summarize(rows, strategy):
    def totals(subset):
        output = [row[strategy] for row in subset]
        return {"cases": len(output), "passed": sum(item["passed"] for item in output),
                "missing_sources": sum(len(item["missing"]) for item in output),
                "extra_sources": sum(len(item["extra"]) for item in output)}

    positives = [row for row in rows if row["expected"]]
    expected = sum(len(row["expected"]) for row in positives)
    retrieved = sum(len(set(row[strategy]["sources"])) for row in positives)
    correct = expected - totals(positives)["missing_sources"]
    return {
        **totals(rows),
        "groups": {g: totals([r for r in rows if r["group"] == g]) for g in GROUPS},
        "modes": {m: totals([r for r in rows if r["mode"] == m]) for m in ("RAG", "GRAPH_RAG")},
        "positive_sources": {"expected": expected, "retrieved": retrieved, "correct": correct,
                             "recall": round(correct / expected, 4),
                             "precision": round(correct / retrieved, 4) if retrieved else None},
        "failed": [r["id"] for r in rows if not r[strategy]["passed"]],
    }


def compare(baseline_only=False, *, holdout=False, fresh=False):
    if fresh and holdout:
        raise ValueError("一次只能指定一组题目")
    dataset = FRESH if fresh else HOLDOUT if holdout else DATASET
    hashes, cases, sources = read_inputs(dataset)
    code = {}
    for module in ("private_extract", "private_search", "private_semantic", "policy"):
        path = ROOT / "ai-service/yixun_ai" / (module + ".py")
        if path.is_file():
            code[path.name] = sha256(path.read_bytes()).hexdigest()
    strategies = ["LEXICAL"] if baseline_only else ["LEXICAL", "HYBRID"]
    # 为尚未引入 strategy 参数时保存的原始基线提供兼容入口。
    legacy = "strategy" not in signature(search).parameters
    if legacy and not baseline_only:
        raise ValueError("当前代码不含增强策略，请使用 --baseline-only")
    rows = []
    for case in cases:
        scoped = {k: c for k, c in sources.items() if "scope" not in case or c["documentId"] in case["scope"]}
        validate(case, scoped)
        row = {"id": case["id"], "group": case["group"], "mode": case["mode"], "question": case["question"],
               "expected": sorted(case["sources"]), "expected_status": case["status"]}
        for strategy in strategies:
            args = {} if legacy else {"strategy": strategy}
            result = search(list(scoped.values()), case["question"], case["mode"], **args)
            row[strategy] = assess(case, result, scoped)
        rows.append(row)
    summary = {s: summarize(rows, s) for s in strategies}
    if not baseline_only:
        summary["gained"] = [r["id"] for r in rows if not r["LEXICAL"]["passed"] and r["HYBRID"]["passed"]]
        summary["lost"] = [r["id"] for r in rows if r["LEXICAL"]["passed"] and not r["HYBRID"]["passed"]]
    return {"dataset": "fresh" if fresh else "holdout" if holdout else "development", "inputs": hashes, "code": code,
            "chunks": len(sources), "summary": summary, "rows": rows,
            "limitations": ["固定题集，三份合成指南不代表真实办理政策。",
                            "只评估可见片段上的本地检索，不评估外部向量模型、生成、网络或账号权限。"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="另存逐题结果，禁止覆盖已有记录")
    parser.add_argument("--baseline-only", action="store_true", help="只运行原词检索")
    datasets = parser.add_mutually_exclusive_group()
    datasets.add_argument("--holdout", action="store_true", help="改用独立冻结的保留题，默认只跑开发题")
    datasets.add_argument("--fresh", action="store_true", help="改用第二轮独立冻结的校验题")
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("目标文件已存在")
    report = compare(args.baseline_only, holdout=args.holdout, fresh=args.fresh)
    if args.output:
        args.output.parent.mkdir(exist_ok=True, parents=True)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, indent=2, ensure_ascii=False)
            stream.write("\n")
    print(json.dumps(report["summary"], indent=2, ensure_ascii=False))
    for strategy in ("LEXICAL", "HYBRID"):
        if strategy in report["summary"]:
            failures = [r for r in report["rows"] if not r[strategy]["passed"]]
            for row in failures[:3]:
                out = row[strategy]
                print(strategy, row["id"], row["question"], "漏引", out["missing"], "多引", out["extra"],
                      "未通过", [k for k, ok in out["checks"].items() if not ok])


if __name__ == "__main__":
    main()
