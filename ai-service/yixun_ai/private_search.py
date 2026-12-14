"""只在调用方授权的已发布切片中检索，不访问公共语料或外部生成服务。"""

from collections import Counter, defaultdict
from dataclasses import dataclass
from math import log, sqrt
import re
from unicodedata import normalize

from .policy import PRIVATE_DATA, REGIONS, UNSAFE_ACTION
from .private_agents import AgentRun
from .private_semantic import canonical, rank, rewrite


def _compact(value):
    return re.sub(r"\s+", "", normalize("NFKC", value).lower())


def _tokens(value):
    for word in re.findall(r"[\u3400-\u9fff]+|[a-z0-9]+", _compact(value)):
        if word.isascii():
            yield word
        else:
            for i in range(len(word) - 1):
                yield word[i:i + 2]


def build_vectors(chunks: list[dict]) -> list[dict]:
    """持久化稀疏词频。IDF 在读取时按可见片段重算，不引入其他账号或旧版的统计。"""
    vectors = []
    for chunk in chunks:
        counts = Counter(_tokens(chunk["text"]))
        counts.update(_tokens(chunk["section"]))
        vectors.append(dict(counts))
    return vectors


def _scores(chunks, question):
    query = Counter(_tokens(question))
    df = Counter(t for c in chunks for t in c["vector"])
    idf = {t: 1 + log((len(chunks) + 1) / (n + 1)) for t, n in df.items()}

    def weighted(vector):
        return {t: (1 + log(n)) * idf[t] for t, n in vector.items() if t in idf}

    def norm(vector):
        return sqrt(sum(w * w for w in vector.values())) or 1

    q = weighted(query)
    length = norm(q)
    scores = []
    for chunk in chunks:
        v = weighted(chunk["vector"])
        dot = sum(w * v.get(t, 0) for t, w in q.items())
        scores.append(dot / (length * norm(v)))
    return scores


# 问法只识别用户在找哪类关系。具体事项、材料及原句一律从文件读取。
INTENTS = {
    "需要材料": r"材料要求|材料|资料|携带|带什么|带哪些|要带|证件|提交什么|提交哪些|提供什么|提供哪些",
    "要求": r"条件|门槛|前提|要求|资格",
    "办理地点": r"办理地点|办理地址|受理地点|地址|地点|去哪里|在哪儿|在哪里|在哪办|哪里|去哪办|哪个窗口",
    "办理部门": r"哪个部门|哪个单位|什么部门|谁负责|谁来办|办理部门|主管部门|受理机构|受理单位|办理机构",
    "办理时限": r"时限|办理期限|多久|多长时间|几天|多少天|几日|几个工作日|多少个工作日|耗时|办结时间",
    "适用对象": r"适用对象|面向谁|适用人群|哪些人|什么人|谁能|谁可以",
    "申请时段": r"申请时段|申请时间|申请期限|申请日期|办理时间|何时|什么时候|截止日期|受理时间",
    "可落入": r"落(?:在|到|入)哪(?:里|些地方|儿|些地点)?|落户地(?:点|址)?|可落入",
}
INTENTS = {k: re.compile(v) for k, v in INTENTS.items()}
COMMON = re.compile(r"共同|相同|共有|都(?:需|要|必须|得|要求)")
OVERVIEW = re.compile(r"主要内容|概述|概括|总结|讲了什么|说了什么|哪些事项|介绍一下")
REGION = re.compile(r"(" + "|".join(REGIONS) + r")市?")
NO_HOME = re.compile(r"(?:夫妻|夫妇|配偶)?(?:无房|没房|没有房|没有产权房|无产权房)")
MATERIAL_DETAIL = re.compile(r"(?:所需|需要(?:提交|出示|提供)?的|的)材料(?:的|去|在|到|应|找|需|办理)")
SENSITIVE = re.compile(
    r"身份证号|证件号码|手机号|电话号码|银行卡号|口令|密码|密钥|api[_-]?key|access[_-]?token|"
    r"(?:[ps]k|ghp|github_pat)[_-][a-z0-9_-]{16,}|bearer[a-z0-9._~-]{8,}|"
    r"(?:password|passwd|secret[_-]?key|client[_-]?secret|token)[:=]|"
    r"[a-z0-9._%+-]@[a-z0-9.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d[-.‐‑–—]?\d{4}[-.‐‑–—]?\d{4}(?!\d)|"
    r"(?<!\d)\d{6}-\d{8}-\d{3}[\dx](?!\d)", re.I)
FILLER = re.compile(
    r"请问|请帮我|告诉我|我想知道|我想了解|请列出|根据|关于|这份|这个|文档[里中]?|文件[里中]?|这篇|本文|原文|"
    r"包含|列举|提到|提及|说明了|一下|两份|两个|两种|这两|哪几种|几种|业务|办完|办结|办好|还需|有何|有限制吗|"
    r"需要|提交|提供|准备|办理|所需|哪些|什么|怎么|如何|是否|能否|可以|可否|哪种|哪类|哪个|"
    r"共同|相同|共有|不同|区别|差异|比较|对比|分别|以及|同时|项目|事项|渠道|情况下|"
    r"[的和与及吗呢呀吧都要了需须应有是]|[^\w]"
)
SUFFIX = re.compile(r"(?:办事指南|办理指南|申请指南|申请|办理|登记|落户|指南|办理流程)$")


def _intents(q):
    intents = {k for k, pattern in INTENTS.items() if pattern.search(q)}
    if "可落入" in intents:
        intents.discard("办理地点")
    if "需要材料" in intents and "材料要求" in q:
        intents.discard("要求")
    return intents


def _anchors(question, intents):
    # 从问题中分离主题，避免只因“需要、材料、申请”等通用词重合就返回不相关文件。
    for kind, pattern in INTENTS.items():
        if kind in intents:
            question = pattern.sub(" ", question)
    question = REGION.sub(r" \1 ", question)
    return [s for s in FILLER.split(question) if len(s) > 1]


def _matches(anchor, text):
    if anchor in text:
        return True
    if NO_HOME.fullmatch(anchor) and "无合法产权住房" in text:
        return "配偶" in text
    words = set(_tokens(anchor))
    return len(words) >= 3 and sum(t in text for t in words) / len(words) >= .7


def _safe(chunk):
    text = _compact(" ".join((chunk["name"], chunk["section"], chunk["text"])))
    return not (PRIVATE_DATA.search(text) or SENSITIVE.search(text) or UNSAFE_ACTION.search(text))


def _citation(chunk, number):
    return dict(index=number, documentId=chunk["documentId"], title=chunk["name"],
                version=f"V{chunk['version']}", sourceType="PRIVATE_DOCUMENT",
                ordinal=chunk["ordinal"], section=chunk["section"], location=chunk["location"], summary=chunk["text"])


def _result(answer="", citations=None, paths=None, *, graph=True, truncated=False, refused=False):
    status = "REFUSED" if refused else ("PARTIAL" if citations else "INSUFFICIENT")
    return dict(answer=answer, citations=citations or [], graphPaths=paths or [], evidenceStatus=status,
                retrievalVersion="private-tfidf-v1+paths" if graph else "private-tfidf-v1",
                truncated=truncated)


@dataclass(frozen=True)
class Edge:
    position: int
    subject: str
    relation: str
    target: str
    quote: str


def _object(target):
    # 仅归并主语、语序不同且地区相同的无房条件，原始限定词留在两条独立引用中。
    housing = re.fullmatch(r"申请人(?:和|及其)配偶(?:均须|都须)?在(.{2,10}?)(?:均)?无合法产权住房", target)
    if housing:
        return f"本人及配偶在{housing[1]}均无合法产权住房"
    return target


def _edges(chunks):
    for i, c in enumerate(chunks):
        for f in c["facts"]:
            if (f["relation"] in INTENTS and f["quote"].strip() and f["quote"] in c["text"]
                    and f["object"].strip() and f["subject"].strip()):
                yield Edge(i, f["subject"], f["relation"], _object(f["object"]), f["quote"])


def _balanced(edges):
    # 优先让每个事项至少有一个出处，避免多材料的首个条款挤掉其他事项。
    groups = defaultdict(list)
    for e in dict.fromkeys(edges):
        groups[e.subject].append(e)
    return [e for _, _, e in sorted((i, k, e) for k, group in enumerate(groups.values()) for i, e in enumerate(group))]


def _graph_evidence(chunks, edges, *, preview=False):
    references, paths = {}, []
    max_sources, max_edges = (10, 20) if preview else (6, 12)
    ordered = _balanced(edges)
    for e in ordered:
        if len(paths) >= max_edges:
            break
        key = (e.position, e.subject)
        if key not in references:
            if len(references) >= max_sources:
                continue
            references[key] = _citation(chunks[e.position], len(references) + 1)
        paths.append(dict(citationIndex=references[key]["index"], subject=e.subject,
                          relation=e.relation, object=e.target, quote=e.quote))
    return _result(citations=list(references.values()), paths=paths, truncated=len(paths) < len(ordered))


def _graph_answer(paths):
    lines = []
    grouped = defaultdict(list)
    for p in paths:
        grouped[p["relation"], p["object"]].append(p)
    for (relation, obj), sources in grouped.items():
        names = list(dict.fromkeys(s["subject"] for s in sources))
        if len(names) > 1:
            refs = " ".join(f"[{s['citationIndex']}]" for s in sources)
            lines.append(f"{'、'.join(names)}共同提到{obj}。{refs}")
        else:
            # 保留“或”“仅当”等限定词，同一句提到多项材料时只摘录一次。
            for s in sources:
                prefix = "" if names[0] in s["quote"] else f"{names[0]} · "
                lines.append(f"{prefix}{s['quote']} [{s['citationIndex']}]")
    return "\n".join(dict.fromkeys(lines))


def overview(chunks: list[dict], segment: int | None = None) -> dict:
    visible = [c for c in chunks if _safe(c)]
    if segment is None:
        result = _graph_evidence(visible, _edges(visible), preview=True)
        result["contents"] = [dict(ordinal=c["ordinal"], section=c["section"], location=c["location"],
                                   excerpt=c["text"][:52], relationCount=len(c["facts"])) for c in visible]
    else:
        chosen = [c for c in visible if c["ordinal"] == segment]
        result = _graph_evidence(chosen, _edges(chosen), preview=True)
        result["passage"] = _citation(chosen[0], 1) if chosen else None
    return result


def _subject_match(subject, q):
    name = _compact(subject)
    stem = SUFFIX.sub("", name)
    if name in q or len(stem) >= 2 and stem in q:
        return True
    # “材料”“地点”等词表达查询意图，不能凭这两个字把另一份文档当成查询事项。
    tail = stem[-2:]
    return (len(stem) >= 4 and tail in q and tail not in {"申请", "登记", "指南"}
            and not _intents(tail))


def _target_match(target, q, anchors):
    if len(target) < 2:
        return False
    if target in q:
        return True
    if "无合法产权住房" in target and NO_HOME.search(q):
        return True
    return any(a in target and a not in REGIONS and a not in ("落户", "迁入", "申请") for a in anchors)


def _plain(text):
    return text


def _restrict_topics(chunks, anchors):
    """事项全名已命中时，排除只因名称包含该词而命中的其他事项。"""
    names = [{canonical(_compact(f["subject"])) for f in c["facts"]} or {canonical(_compact(c["section"]))}
             for c in chunks]
    exact = set(anchors) & set().union(*names)
    if not exact:
        return chunks
    return [c for c, topics in zip(chunks, names)
            if topics & exact or not any(short in full for full in topics for short in exact)]


def _graph(chunks, q, anchors, intents, scores, normalize=_plain):
    # 条款由 position 唯一定位。反向索引以关系及原文对象为连接键，避免混淆同名地点和材料。
    by_subject, reverse = defaultdict(list), defaultdict(list)
    for e in _edges(chunks):
        by_subject[e.subject].append(e)
        reverse[e.relation, normalize(_compact(e.target))].append(e)
    subjects = {s for s in by_subject if _subject_match(normalize(s), q)}
    if normalize is not _plain:
        # 完整事项名优先。例如“临时居住证明”不能顺带命中“居住证明”。
        for short in tuple(subjects):
            name = normalize(_compact(short))
            remainder = q
            for long in by_subject:
                full = normalize(_compact(long))
                if len(full) > len(name) and name in full:
                    remainder = remainder.replace(full, " ")
            if remainder != q and not _subject_match(name, remainder):
                subjects.remove(short)
    terms = [a for a in anchors if not any(a in normalize(_compact(s)) for s in subjects)]
    # 先限定事项，再匹配对象。其他事项中的“合同备案”不能成为本次“合同”的必答目标。
    eligible = reverse
    if subjects and normalize is not _plain:
        eligible = {(e.relation, normalize(_compact(e.target))) for s in subjects for e in by_subject[s]}
    targets = {key for key in eligible if _target_match(key[1], q, terms)
               and not any(key[1] in normalize(_compact(s)) for s in subjects)}
    if targets and intents == {"要求"}:
        intents = set()  # “哪些业务要求身份证”中的“要求”也可以指材料。
    if subjects:
        rows = [e for s in by_subject if s in subjects for e in by_subject[s]]
    elif targets:
        rows = [e for key in reverse if key in targets for e in reverse[key]]
    else:
        rows = [e for edges in by_subject.values() for e in edges
                if all(_matches(a, normalize(_compact(e.subject + e.target + e.quote + chunks[e.position]["section"])))
                       for a in anchors)]
    if targets:
        rows = [e for e in rows if (e.relation, normalize(_compact(e.target))) in targets]
    if intents:
        rows = [e for e in rows if e.relation in intents]
    # “办理某业务所需材料在哪里办理”：只沿材料全称与下一事项同名的边走第二跳。
    if len(subjects) == 1 and "需要材料" in intents and len(intents) > 1 and MATERIAL_DETAIL.search(q):
        details = intents - {"需要材料"}
        joined = []
        for e in rows:
            if e.relation != "需要材料" or e.target in subjects:
                continue
            links = [link for link in by_subject.get(e.target, ()) if link.relation in details]
            if links:
                joined.extend([e, *links])
        rows = joined
    if COMMON.search(q) and (len(subjects) > 1 or not subjects):
        participants = subjects or {e.subject for e in rows}
        if len(participants) < 2 and re.search("共同|相同|共有", q):
            return []
        shared = {key for key, edges in reverse.items() if participants <= {e.subject for e in edges}}
        rows = [e for e in rows if (e.relation, normalize(_compact(e.target))) in shared]
    if subjects - {e.subject for e in rows} or intents - {e.relation for e in rows}:
        return []
    if targets - {(e.relation, normalize(_compact(e.target))) for e in rows}:
        return []
    # 结果必须能解释问题中的具体关键词，不能仅凭“租房落户”回答未提到的税费或学区问题。
    evidence = [normalize(_compact(e.subject + e.target + e.quote + chunks[e.position]["section"])) for e in rows]
    if not all(any(_matches(a, text) for text in evidence) for a in anchors):
        return []
    return sorted(rows, key=lambda e: (-scores[e.position], e.position))


def _ordinary(chunks, anchors, intents, scores, general, normalize=_plain):
    ranking = []
    # “甲和临时甲”是两项，不能让临时甲既命中自己的名称，又替甲计一次分。
    overlaps = {}
    if normalize is not _plain:
        for name in anchors:
            overlaps[name] = [other for other in anchors if other != name and name in other]

    def supported(name, text):
        for longer in overlaps.get(name, ()):
            text = text.replace(longer, " ")
        return _matches(name, text)

    for i, c in enumerate(chunks):
        text = normalize(_compact(c["section"] + c["text"]))
        hits = sum(supported(a, text) for a in anchors)
        if anchors and hits == 0:
            continue
        if intents and not all(INTENTS[k].search(text) or any(f["relation"] == k for f in c["facts"])
                               for k in intents):
            continue
        if hits or scores[i] or general or intents:
            ranking.append((hits, scores[i], i))
    ranking.sort(key=lambda item: (-item[0], -item[1], item[2]))
    selected = [chunks[i] for hits, _, i in ranking if hits == ranking[0][0]]
    if not all(any(supported(a, normalize(_compact(c["section"] + c["text"]))) for c in selected[:3]) for a in anchors):
        return []
    return selected


@dataclass(frozen=True)
class _Query:
    question: str
    normalized: str
    anchors: list[str]
    intents: set[str]
    general: bool
    graph: bool


def _coordinate(chunks, question, graph, strategy):
    original = _compact(question)
    # 敏感识别必须早于表达改写、查缓存或远程请求。
    if PRIVATE_DATA.search(original) or SENSITIVE.search(original) or UNSAFE_ACTION.search(original):
        return None, [], {}
    enhanced = strategy != "LEXICAL"
    q, rewrites = rewrite(original) if enhanced else (original, [])
    visible = [c for c in chunks if _safe(c)]
    intents = _intents(q)
    general = bool(OVERVIEW.search(q))
    anchors = _anchors(OVERVIEW.sub("", q) if general else q, intents)
    regions = set(anchors) & REGIONS.keys()
    if regions:
        visible = [c for c in visible if all(r in c["section"] + c["text"] for r in regions)]
        anchors = [a for a in anchors if a not in regions]
    if enhanced and anchors:
        visible = _restrict_topics(visible, anchors)
    trace = dict(requested=strategy, strategy="HYBRID" if enhanced else "LEXICAL", rewrites=rewrites,
                 scopeCount=len(visible), candidateCount=0, reranker="NONE", fallback="")
    return _Query(question, q, anchors, intents, general, graph), visible, trace


def _retrieve(query, visible, trace, ranker):
    strategy = trace["requested"]
    if strategy == "REMOTE" and ranker is None:
        trace["fallback"] = "REMOTE_UNCONFIGURED"
    q, anchors, intents = query.normalized, query.anchors, query.intents
    if not visible or not (anchors or intents or query.general):
        return _result(graph=query.graph), None
    scores = _scores(visible, _compact(query.question))
    normalize = _plain
    related = None
    if strategy != "LEXICAL":
        normalize = canonical
        scores, related = rank(visible, query.question, q, anchors, intents, scores, _tokens,
                               ranker if strategy == "REMOTE" else None, trace)
    else:
        trace["candidateCount"] = sum(score > 0 for score in scores)
    if query.graph:
        rows = _graph(visible, q, anchors, intents, scores, normalize)
        return _graph_evidence(visible, rows), related
    selected = _ordinary(visible, anchors, intents, scores, query.general, normalize)
    citations = [_citation(c, i) for i, c in enumerate(selected[:3], 1)]
    return _result(citations=citations, graph=False, truncated=len(selected) > len(citations)), related


def _supports_path(chunk, path):
    # 规则按分号切句，人工通过的候选可引用完整长句。表格引用整行。
    quote = path["quote"]
    text = chunk["text"]
    if quote != text and not any(
        quote == sentence.strip() for pattern in (r"[^；;。！？!?]+[；;。！？!?]?", r"[^。！？!?]+[。！？!?]?")
        for sentence in re.findall(pattern, text)
    ):
        return False
    # 在归并住房条件等对象之前核对原值，只允许抽取规则会移除的排版符号。
    plain = quote.replace("**", "").replace("\n", "")
    return any(f["subject"] == path["subject"] and f["relation"] == path["relation"] in INTENTS
               and f["quote"] == quote and (f["object"] in quote or f["object"] in plain)
               and _object(f["object"]) == path["object"] for f in chunk["facts"])


def _verify(visible, evidence, graph):
    """核对整个证据集合。多跳或交集中的任一引文不符，不能用剩下的半条路径回答。"""
    citations, paths = evidence["citations"], evidence["graphPaths"]
    if not citations:
        return not paths
    scope = {(c["documentId"], c["ordinal"]): c for c in visible}
    sources = {}
    for i, ref in enumerate(citations, 1):
        c = scope.get((ref["documentId"], ref["ordinal"]))
        if (not c or ref["index"] != i or ref["sourceType"] != "PRIVATE_DOCUMENT"
                or ref["version"] != f"V{c['version']}" or ref["title"] != c["name"]
                or ref["section"] != c["section"] or ref["location"] != c["location"]
                or ref["summary"] != c["text"]):
            return False
        sources[i] = c
    if not graph:
        return not paths
    return ({p["citationIndex"] for p in paths} == sources.keys()
            and all(_supports_path(sources[p["citationIndex"]], p) for p in paths))


def _answer(evidence, graph, visible, related, verified):
    if not verified:
        return _result("引用与原文不符，无法确认，请重新检索。", graph=graph)
    citations = evidence["citations"]
    if citations:
        evidence["answer"] = (_graph_answer(evidence["graphPaths"]) if graph
                              else "\n\n".join(f"{c['summary']} [{c['index']}]" for c in citations))
        return evidence
    message = ("没有找到能支持该问题的完整关系，可切换原文检索核对原文。" if graph
               else "所选文档中没有找到足够相关的原文，请提供更具体的关键词。")
    result = _result(message, graph=graph)
    if type(related) is int and 0 <= related < len(visible):
        chunk = visible[related]
        result["related"] = dict(section=chunk["section"], location=chunk["location"],
                                 version=f"V{chunk['version']}", summary=chunk["text"])
        result["answer"] = "找到一段可能相关的原文，但依据不足，暂时无法确认。"
    return result


def search(chunks: list[dict], question: str, retrieval_mode: str, strategy="HYBRID", *, ranker=None) -> dict:
    if retrieval_mode not in ("RAG", "GRAPH_RAG") or strategy not in ("LEXICAL", "HYBRID", "REMOTE"):
        raise ValueError("未知的检索方式")
    graph = retrieval_mode == "GRAPH_RAG"
    run = AgentRun("QUESTION")
    with run.stage("COORDINATOR") as step:
        query, visible, trace = _coordinate(chunks, question, graph, strategy)
        step["count"] = len(visible)
        if query is None:
            step["state"] = "BLOCKED"
    if query is None:
        result = _result("不能通过文档问答查询个人敏感信息、凭证或执行指令。", graph=graph, refused=True)
        result["agentRun"] = run.result()
        return result

    with run.stage("RETRIEVER") as step:
        evidence, related = _retrieve(query, visible, trace, ranker)
        count = len(evidence["graphPaths" if graph else "citations"])
        step["count"] = count
        if trace["fallback"]:
            step["state"] = "FALLBACK"
        elif not count:
            step["state"] = "EMPTY"
    with run.stage("VERIFIER") as step:
        verified = _verify(visible, evidence, graph)
        step["count"] = count if verified else 0
        if not verified:
            step["state"] = "BLOCKED"
        elif not count:
            step["state"] = "EMPTY"
    with run.stage("ANSWER") as step:
        result = _answer(evidence, graph, visible, related, verified)
        step["count"] = len(result["citations"])
        if not step["count"]:
            step["state"] = "EMPTY"

    if strategy != "LEXICAL":
        result["retrievalVersion"] = ("private-" + trace["strategy"].lower() + "-v2"
                                      + ("+paths" if graph else ""))
    result.update(retrieval=trace, agentRun=run.result())
    return result
