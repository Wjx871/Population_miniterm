"""同一次双读中对照抽取方与双方交集。仅接受脚本内固定的合成资料。"""

import argparse
import json
import os
from pathlib import Path
from statistics import median
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai-service"))

from yixun_ai.private_collaboration import run_pair
from yixun_ai.private_config import DEFAULT_DIRECTORY, ENV_KEYS, configured_remote
from yixun_ai.private_library import Library
from yixun_ai.private_model import collaboration_provider


# 这组样例只标注可单独成立的关系。任选材料须保留“或”，不能拆成两项必交材料。
TITLE = "居住证申领"
CASES = (
    ("机关", "市公安局承担本事项的审核工作。", [("办理部门", "市公安局")]),
    ("材料", "申请人递交居住证明。", [("需要材料", "居住证明")]),
    ("地点", "办事地点设在市民服务中心二楼综合窗口。", [("办理地点", "市民服务中心二楼综合窗口")]),
    ("时限", "自受理之日起，五个工作日内办结。", [("办理时限", "五个工作日内")]),
    ("并列", "申请人持居民身份证、户口簿到场办理。", [("需要材料", "居民身份证"), ("需要材料", "户口簿")]),
    ("任选", "申请人需携带居民身份证或户口簿。", [("需要材料", "居民身份证或户口簿")]),
    ("否定", "申请人无需提供房产证。", []),
    ("条件", "若申请人委托他人办理，需提供委托书。", []),
)


def evaluate(library, info):
    data = "# " + TITLE + "\n" + "\n".join(text for _, text, _ in CASES)
    doc = library.submit(7, "合成条款.md", data.encode())
    library.pool.submit(lambda: None).result(timeout=30)
    args = (7, doc["id"], 1)
    source = library.review_source(*args)
    if [(s["section"], s["text"]) for s in source] != [(TITLE, text) for _, text, _ in CASES]:
        raise SystemExit("分段与标注不一致，已停止。")
    rows = []
    for chunk, (name, text, expected) in zip(source, CASES, strict=True):
        report = run_pair(library, *args, chunk["ordinal"], info["providerId"])
        steps = report["agentRun"]["steps"]
        extractor = next(s for s in steps if s["role"] == "EXTRACTOR")
        row = dict(case=name, expected=len(expected), singleMs=extractor["elapsedMs"],
                   pairMs=report["agentRun"]["elapsedMs"])
        gold = {(TITLE, r, o, text) for r, o in expected}
        for mode in ("extracted", "verified", "agreed"):
            result = {(o["subject"], o["relation"], o["object"], o["quote"]) for o in report["outcomes"]
                      if (o["verdict"] == "AGREED" if mode == "agreed" else o[mode])}
            row[mode] = dict(tp=len(result & gold), fp=len(result - gold), fn=len(gold - result))
        rows.append(row)
        print(name, row["extracted"], row["agreed"], flush=True)
    return rows


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--live-synthetic", action="store_true", help="仅向硅基流动发送 8 段固定合成条款，每段 2 次")
    cli.add_argument("--output", type=Path, help="另存统计结果，不覆盖原文件")
    opt = cli.parse_args()
    if not opt.live_synthetic or any(key in os.environ for key in ENV_KEYS):
        cli.error("需要 --live-synthetic 且未设置覆盖服务的环境变量")
    if opt.output and opt.output.exists():
        cli.error("输出文件已存在")
    remote = configured_remote(DEFAULT_DIRECTORY)
    info = collaboration_provider(remote)
    if not info or info["host"] != "api.siliconflow.cn":
        cli.error("未配置支持核验的硅基流动服务")
    with TemporaryDirectory() as tmp:
        library = Library(Path(tmp), remote_loader=lambda _: remote)
        try:
            rows = evaluate(library, info)
        finally:
            library.close()
    total = {mode: {key: sum(r[mode][key] for r in rows) for key in ("tp", "fp", "fn")}
             for mode in ("extracted", "verified", "agreed")}
    durations = {k: median(r[k] for r in rows) for k in ("singleMs", "pairMs")}
    print(total, durations)
    if opt.output:
        with opt.output.open("x", encoding="utf-8") as out:
            json.dump(dict(model=info["model"], total=total, median=durations, rows=rows),
                      out, indent=2, ensure_ascii=False)
            out.write("\n")


if __name__ == "__main__":
    main()
