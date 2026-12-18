"""仅显式指定 --live-public 时发送经过校验的公开摘编与固定问题。"""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai-service"))

from yixun_ai.private_config import DEFAULT_DIRECTORY, ENV_KEYS, configured_remote
from yixun_ai.private_library import Library

DOCUMENT = ROOT / "src/main/resources/policy-knowledge/qingdao-household-reform-2023.md"
DIGEST = "10a4f26a415968a3ed903b20568b6067a0eccef5d858265edba1eac58bded966"
QUESTIONS = (
    ("RAG", "在青岛上班，能把户口放到公司集体户吗？"),
    ("RAG", "借用爸妈的房子迁户，房主需要签字吗？"),
    ("RAG", "青岛租客没给租约办登记能迁户吗？"),
    ("GRAPH_RAG", "青岛有稳定工作，落户要做居住登记吗？"),
    ("RAG", "在青岛办落户需要交多少钱？"),
    ("RAG", "青岛小学入学怎么报名？"),
    ("GRAPH_RAG", "哪些落户渠道要求居住登记？"),
)


def run(library, data, provider_id):
    doc = library.submit(7, "青岛落户政策摘编.md", data)
    library.pool.submit(lambda: None).result(45)
    identifier = doc["id"]
    sections = {c["section"]: c["ordinal"] for c in library.retrieve(7, identifier, version=1)["contents"]}
    if len(sections) != 3:
        raise SystemExit("公开摘编分段不符合预期，已停止。")
    rows = []
    for mode, question in QUESTIONS:
        row = dict(mode=mode, question=question)
        for strategy in ("LEXICAL", "HYBRID", "REMOTE"):
            remote = strategy == "REMOTE"
            result = library.retrieve(7, identifier, question, mode, version=1, strategy=strategy,
                                      allow_remote=remote, provider_id=provider_id if remote else None)
            trace = result["retrieval"]
            if remote and (trace["fallback"] or (trace["candidateCount"] and trace["reranker"] != "MODEL")):
                reason = trace["fallback"] or "重排未完成"
                raise SystemExit(f"第 {len(rows) + 1} 题未完成远程检索（{reason}），未将降级结果记录为实测。")
            row[strategy] = dict(status=result["evidenceStatus"], sources=[c["ordinal"] for c in result["citations"]],
                                 related=sections.get(result.get("related", {}).get("section")),
                                 paths=len(result["graphPaths"]))
            if remote:
                row[strategy]["executed"] = trace["strategy"]
                row[strategy].update({k: trace.get(k, 0) for k in ("denseCount", "cachedCount", "rerankedCount")})
        rows.append(row)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live-public", action="store_true", help="仅向硅基流动提交固定问题和青岛公开摘编")
    parser.add_argument("--output", type=Path, help="另存结果，不覆盖已存在的文件")
    args = parser.parse_args()
    if not args.live_public:
        parser.error("当前未授权远程调用，请阅读说明后显式指定 --live-public")
    if args.output and args.output.exists():
        parser.error("结果文件已存在")
    data = DOCUMENT.read_bytes()
    if sha256(data).hexdigest() != DIGEST or any(k in os.environ for k in ENV_KEYS):
        parser.error("公开摘编已变化或存在其他服务配置，已停止")
    remote = configured_remote(DEFAULT_DIRECTORY)
    if not remote or remote.host != "api.siliconflow.cn":
        parser.error("未启用指定的远程服务")
    with TemporaryDirectory() as directory:
        library = Library(Path(directory), remote_loader=lambda _: remote)
        try:
            rows = run(library, data, remote.provider_id)
        finally:
            library.close()
    report = dict(sha256=DIGEST, embedding=remote.embedding_model, reranker=remote.rerank_model, rows=rows)
    if args.output:
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(report, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
    for row in rows:
        result = row["REMOTE"]
        print(row["question"], "引用", *(row[k]["sources"] for k in ("LEXICAL", "HYBRID", "REMOTE")),
              "相关段落", result["related"], "缓存", result["cachedCount"], "重排", result["rerankedCount"])


if __name__ == "__main__":
    main()
