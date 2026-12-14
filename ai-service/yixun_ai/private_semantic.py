"""私库的轻量检索。只改写检索表达，答案与图引用始终取自文档原句。"""

from collections import Counter
from math import log1p
import re

from .remote_retrieval import RemoteRetrievalError


# 不把居住证、居住证明、居住登记归为同类，也不把申请时段等同于办结时限。
CONCEPTS = {
    "租房": ("租住房屋", "租住住房", "租赁住房", "租赁房屋", "租房子", "租了房子", "租了房", "租房住", "租客", "承租人"),
    "稳定就业": ("稳定工作", "稳定上班", "固定工作"),
    "就业": ("在职工作", "上班工作", "有工作", "上班", "务工"),
    "劳动合同": ("用工合同", "劳动合约"),
    "租赁合同": ("房屋租赁合同", "房屋租赁协议", "租房合同", "房租合同", "租房协议", "租赁协议", "租约"),
    "产权人": ("房屋所有权人", "房屋所有人", "房主"),
    "居住登记": ("居住信息登记", "登记居住信息", "登记住址", "居住地登记"),
    "户口簿": ("居民户口簿", "户口本", "户口薄"),
    "身份证": ("居民身份证", "身份證"),
    "落户": ("办理落户手续", "落户口", "入户口", "落下户口", "把户口迁过来", "迁户口过来"),
    "户籍迁入": ("户口迁进来", "户口迁回来", "户口迁入", "把户口迁入", "迁入户口", "户口迁入手续"),
    "户籍迁出": ("户口迁出去", "户口迁出", "把户口迁出", "迁出户口", "户口迁出手续"),
    "夫妻": ("夫妻俩", "夫妇", "两口子"),
    "补办": ("补领", "遗失补办", "丢失补办"),
    "续签": ("续期", "续办", "到期续签", "到期签注", "延期签注"),
    "派出所": ("公安派出所",),
    "知识库": ("隐私信息库", "私有信息库", "私有资料库", "隐私库"),
    "人脸识别": ("刷脸", "面部识别"),
    "受理进度": ("办事进度", "办理进度", "办件进度", "审批进度", "申请进度"),
    "登录": ("登陆",),
}
_ALIASES = {word: concept for concept, words in CONCEPTS.items() for word in words}
_TERMS = re.compile("|".join(map(re.escape, sorted(_ALIASES, key=len, reverse=True))))

# 消除口语问法的句式差异，保留地名、数字、否定词和问题中特有的限制。
_EXPRESSIONS = [
    # 将动作和证件对齐到事项名称。只调整检索词，不替换最终引用。
    (r"(申领|补办|续签|换领)(居住证|身份证|户口簿)", lambda m: m[2] + m[1]),
    # 分开查找房屋、主体和同意条件，不推断房屋归属或同意方式。
    (r"(?:借用|使用|借|用)?(近亲属|直系亲属|亲属)的?(?:房子|房屋|住房)(?=在|办理|申请|落户)", lambda m: m[1] + " 房屋 "),
    (r"产权人(?=同意|签字|书面同意)", "产权人 "),
    (r"(?:第一次|首次|初次|头一次)(?:想要|想|去)?(?:办理|办|申请|领取|申领)?(居住证|身份证)", lambda m: m[1] + "申领"),
    (r"(居住证|身份证)(?:首次|第一次|初次)(?:申办|申请|办理|领取)?", lambda m: m[1] + "申领"),
    (r"(居住证|身份证)(?:快|即将|马上|已|已经)?(?:要)?(?:到期|过期)了?[,，]?(?:想要|需要|想|怎么)?(?:续签|续|签注)", lambda m: m[1] + "续签"),
    (r"(?<=租房)入户|(?<=就业)入户|(?<=买房)入户|(?<=人才)入户", "落户"),
    (r"(?:查询|查看|查一下|查|看一下|看)(?=受理进度)", ""),
    (r"(?:应当|应该|该|要|得|需要)?(?:到|去|找|在)(?:哪个|哪个办事|哪一个|哪家)(?:窗口|大厅|服务点|办事处)(?:去|办|办理)?", "办理地点"),
    (r"(?:(?:要|得|需|需要|应该|应当)?(?:带上|带齐|携带|准备|递交|上交|提交|提供|带|交|备好|备))"
     r"(?:点|些)?(?:哪些|什么|啥|哪几种|哪几样)(?:样|东西|文件|证件|资料|材料|证明)?", "需要哪些材料"),
    (r"所需文件|要件清单|材料清单|要什么资料|要啥材料|带齐资料|要带的东西", "材料"),
    (r"得等(?:上)?多久|多久(?:能|可以)?(?:办好|拿到|下来|出结果|办结|办完)|"
     r"(?:几|多少)个?工作日|多长时间(?:能|可以)?(?:办好|办结|办完)|(?:几|多少)天(?:能|可以)?(?:办好|办结|办完|下来)", "办理时限"),
    (r"(?:找|归|由)?哪(?:个|家)(?:部门|单位|机构)(?:来|负责)?(?:受理|负责|管|办理)?|找谁办|谁(?:来)?(?:受理|负责办理)", "办理部门"),
    (r"(?:得|应该|可以|要|能)?(?:去|到|在|跑|前往)?(?:哪儿|哪里|什么地方|哪个地方|哪个窗口|哪个大厅|哪)"
     r"(?:去|可以|能|才)?(?:办理|办手续|办|递交|提交|受理|跑一趟)|去哪儿|去哪里|去哪办|办理位置", "办理地点"),
    (r"(?:户口|户籍)?(?:可以|能)?落(?:户)?(?:在|到|入)?哪(?:儿|里|些地方|些地点|个地方|些户)", "可落入"),
    (r"什么(?:时候|时段|时间)(?:可以|能|才能|提出)?(?:提交|申请)|何时(?:能|可以)?申请|申请窗口期", "申请时段"),
    (r"哪些人(?:能|可以)申请|谁(?:能|可以)申请|适合哪些人|面向哪些人", "适用对象"),
    (r"(?:得|需|要|需要|应)?(?:满足|符合|具备)(?:什么|哪些|啥|怎样的)?(?:基本|前置)?(?:要求|条件|资格)|有啥要求", "条件"),
    (r"夫妻(?:双方|二人)?(?:名下)?(?:都|均)?(?:没(?:有)?|无)(?:产权)?房(?:产|子)?", "夫妻无房"),
    (r"(?:名下)?没(?:有)?房(?:子|产)?", "无房"),
    (r"(?:一样的|共同的|相同的)(?=材料|条件|要求)|都(?:需要|得|要)(?=满足|具备|什么|哪些|条件)", "共同"),
    (r"(?:租房|就业)(?:的|来|想|想要|能|可以|了|在这里|怎么|如何|要)+落户", lambda m: m[0][:2] + "落户"),
    (r"(?:居住证|身份证)(?:掉了|丢了|丢失了?|遗失了?)(?:怎么|如何|想|需要)?(?:重新)?(?:办|补办|补)?", lambda m: m[0][:3] + "补办"),
    (r"租赁合同(?:有没有必要|要不要|需不需要|需要|是否需要|必须|还要|得|用不用)(?:办理|进行)?备案", "租赁合同备案"),
    (r"^请问一下|^请问|^我想知道|^我想问一下|^想咨询一下|^麻烦问一下|^请告诉我|^(?:我|我们|本人)(?:现在|想要|想|准备|要)?(?:在|去|到)?", ""),
    (r"能不能|可不可以|有没有必要|是不是|需不需要|用不用|要不要|得不得|必须要|还得|还要|"
     r"想把|想要|想办|我想|现在|怎么办理|办一下|这件事|的手续|的流程是怎样的|怎么弄|啥时候", " "),
    (r"(?:靠|通过|凭|想|计划|打算|希望|准备|需要)(?=稳定就业|就业|租房|户籍迁[入出]|落户|补办|续签)", " "),
    (r"户籍迁入(?:来|进来)|户籍迁出(?:去|去了)", lambda m: m[0][:4]),
    (r"(?:能否|能|可以|可不可以|是否可以)(?:落到|落在|落入)(?=[^哪])", " "),
    (r"(?:办理|进行|做|办|补)(?=居住登记|租赁合同备案)", " "),
    (r"想(?:要)?(?=落户)|(?:哪些|哪几种)(?:方式|途径|办法)(?:可以|能)?(?=落户)", ""),
    (r"啥", "什么"),
]
_REWRITES = [(re.compile(pattern), replacement) for pattern, replacement in _EXPRESSIONS]


def canonical(value):
    return _TERMS.sub(lambda m: _ALIASES[m[0]], value)


def rewrite(question):
    changes = []

    def replace(m):
        changes.append((m[0], _ALIASES[m[0]]))
        return _ALIASES[m[0]]

    normalized = _TERMS.sub(replace, question)
    for pattern, replacement in _REWRITES:
        def substitute(match):
            value = replacement(match) if callable(replacement) else replacement
            if value.strip() and value.strip() != match[0]:
                changes.append((match[0], value.strip()))
            return value
        normalized = pattern.sub(substitute, normalized)
    return normalized.strip(), [dict(original=a, term=b) for a, b in dict.fromkeys(changes)][:6]


def _bm25(vectors, terms):
    # 只统计本次可见文档。查询词很少，无需构造整库的第二份倒排表。
    total = len(vectors)
    lengths = [sum(v.values()) for v in vectors]
    avg = sum(lengths) / total or 1
    weights = {}
    for term in dict.fromkeys(terms):
        count = sum(term in vector for vector in vectors)
        weights[term] = log1p((total - count + .5) / (count + .5))
    return [sum(w * 2.2 * tf / (tf + 1.2 * (.25 + .75 * length / avg))
                for term, w in weights.items() if (tf := vector.get(term, 0)))
            for vector, length in zip(vectors, lengths)]


def _fuse(scores, values, weight):
    # 按名次融合，避免把不同模型分数当作同一量纲。并列项使用相同名次。
    previous = None
    for i, (index, score) in enumerate(sorted(values.items(), key=lambda p: -p[1])):
        if previous != score:
            rank = i + 1
            previous = score
        scores[index] += weight / (12 + rank)


def rank(chunks, question, normalized, anchors, intents, sparse, tokenize, ranker, trace):
    titles = [canonical(c["section"].lower()) for c in chunks]
    bodies = [canonical(c["text"].lower()) for c in chunks]
    fields = [title + " " + body for title, body in zip(titles, bodies)]
    bm25 = _bm25([Counter(tokenize(field)) for field in fields], tokenize(normalized))
    scores = [0.] * len(chunks)
    for signal in [sparse, bm25]:
        _fuse(scores, {i: value for i, value in enumerate(signal) if value > 0}, 1)
    alignment = {}
    for i, chunk in enumerate(chunks):
        field = fields[i]
        concepts = sum(1 + int(a in titles[i]) for a in anchors if a in field)
        relations = len(intents.intersection(f["relation"] for f in chunk["facts"]))
        if concepts or relations:
            alignment[i] = concepts + 2 * relations
    _fuse(scores, alignment, 1.2)
    trace.update(candidateCount=sum(s > 0 for s in scores), reranker="FIELD")
    if ranker is None or not trace["candidateCount"]:
        return scores, None
    # 无任何文本或字段匹配的片段不外发。模型只能在已授权的候选内调整次序。
    order = sorted((i for i, score in enumerate(scores) if score > 0), key=lambda i: -scores[i])
    try:
        dense, reranked, cached, reason = ranker.rank(question, chunks, order)
    except RemoteRetrievalError:
        trace["fallback"] = "REMOTE_UNAVAILABLE"
        return scores, None
    _fuse(scores, dense, 1.8)
    _fuse(scores, reranked, 3)
    trace.update(strategy="REMOTE", denseCount=len(dense), rerankedCount=len(reranked),
                 cachedCount=cached, reranker="MODEL" if reranked else "FIELD", fallback=reason)
    # 仅供用户核对原文。相似度不能替代事实、关系或条件校验。
    related = None
    if dense and reranked:
        best = max(reranked, key=reranked.get)
        runner_up = max((s for i, s in reranked.items() if i != best), default=0.)
        if (best == max(dense, key=dense.get) and dense[best] >= .55
                and reranked[best] >= .5 and reranked[best] - runner_up >= .12):
            related = best
    return scores, related
