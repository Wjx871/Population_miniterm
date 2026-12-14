"""私库抽取工作流。候选与正式图分开，只有审核动作可以改动正式关系。"""

from collections import defaultdict

from .private_candidates import grounded_facts, heading, local_candidates
from .private_entities import mentions
from .private_library import Conflict
from .private_collaboration import run_pair
from .private_model import collaboration_provider, propose, provider
from .remote_retrieval import RemoteRetrievalError

ENTITY_TYPES = {
    "需要材料": "材料", "办理地点": "地点", "办理时限": "时限", "办理部门": "机构",
    "适用对象": "人群", "申请时段": "时段", "可落入": "落户地", "要求": "条件",
}
CHECK_DIFFERENCES = {"办理地点", "办理时限", "办理部门", "申请时段"}


def _key(n, fact):
    return n, fact["subject"], fact["relation"], fact["object"]


def _classify(relations, chunks):
    # 只对同一事项、同一关系做提示。多个办理地点可以同时有效，判断权留给审核人。
    values = defaultdict(set)
    entities = defaultdict(set)
    for row in relations:
        row["objectType"] = ENTITY_TYPES[row["relation"]]
        if row["status"] != "REJECTED":
            entities["事项", row["subject"]].add(row["ordinal"])
            entities[row["objectType"], row["object"]].add(row["ordinal"])
            if row["relation"] in CHECK_DIFFERENCES:
                values[row["subject"], row["relation"]].add(row["object"])
    for row in relations:
        row["different"] = (row["status"] != "REJECTED" and
                            len(values.get((row["subject"], row["relation"]), ())) > 1)
    connected = set(entities)
    for chunk in chunks:
        if chunk["complete"]:
            for key in mentions(chunk):
                entities[key].add(chunk["ordinal"])
    return [dict(type=t, label=label, ordinals=sorted(numbers), linked=(t, label) in connected)
            for (t, label), numbers in entities.items()]


def _result(library, owner, identifier, version, *, report=None):
    chunks, suggestions, audits = library.review_state(owner, identifier, version, with_audits=True)
    approved = {_key(r["ordinal"], r) for r in suggestions if r["status"] == "ACCEPTED"}
    relations = list(suggestions)
    segments = []
    for c in chunks:
        n = c["ordinal"]
        segments.append(dict(ordinal=n, location=c["location"], section=c["section"], title=heading(c),
                             text=c["text"], complete=c["complete"]))
        for i, fact in enumerate(c["facts"]):
            if _key(n, fact) not in approved and fact["relation"] in ENTITY_TYPES:
                relations.append(dict(**fact, ordinal=n, origin="RULE", id=f"rule-{n}-{i}", status="ACTIVE"))
    remote = library.remote_loader(library.path.parent)
    return dict(version=version, segments=segments, relations=relations, entities=_classify(relations, chunks),
                provider=provider(remote), report=report, collaboration=collaboration_provider(remote), audits=audits)


def collaborate(library, owner, identifier, version, ordinal, provider_id):
    run_pair(library, owner, identifier, version, ordinal, provider_id)
    return _result(library, owner, identifier, version)


def scan(library, owner, identifier, version):
    additions = []
    for chunk in library.review_source(owner, identifier, version):
        if chunk["complete"]:
            additions.extend(dict(**f, ordinal=chunk["ordinal"], origin="LOCAL") for f in local_candidates(chunk))
    library.suggestions(owner, identifier, version, additions)
    return _result(library, owner, identifier, version)


def analyze(library, owner, identifier, version, ordinal, provider_id):
    remote = library.remote_loader(library.path.parent)
    info = provider(remote)
    if not info or info["providerId"] != provider_id:
        raise Conflict("模型配置已变化，请刷新后重新确认。")
    chunks, before = library.review_state(owner, identifier, version)
    selected = next((c for c in chunks if c["ordinal"] == ordinal and c["complete"]), None)
    if not selected:
        raise Conflict("无法分析该片段，请选择有完整原文的可见片段。")
    try:
        facts, total = propose(remote, selected)
    except RemoteRetrievalError:
        raise Conflict("模型未返回可用的结构化结果。原有关系已保留，可稍后重试。") from None
    additions = []
    known = {_key(r["ordinal"], r) for r in before} | {_key(ordinal, f) for f in selected["facts"]}
    supported, stats = grounded_facts(selected, facts, total)
    for checked in supported.values():
        if _key(ordinal, checked) not in known:
            known.add(_key(ordinal, checked))
            additions.append(dict(**checked, ordinal=ordinal, origin="MODEL"))
    saved = library.suggestions(owner, identifier, version, additions)
    stored = {_key(row["ordinal"], row) for row in saved}
    count = sum(_key(ordinal, fact) in stored for fact in additions)
    invalid = stats["invalid"] + len(additions) - count
    report = dict(ordinal=ordinal, proposed=total, invalid=invalid,
                  duplicate=total + stats["expanded"] - invalid - count, added=count)
    if stats["expanded"]:
        report["expanded"] = stats["expanded"]
    return _result(library, owner, identifier, version, report=report)


def review(library, owner, identifier, version, ids, decision):
    library.decide(owner, identifier, version, ids, decision)
    return _result(library, owner, identifier, version)
