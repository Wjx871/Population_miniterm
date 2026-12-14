"""受约束的渠道 → 条款 → 条件检索。只有绑定到已核对摘要的关系可以进入回答。"""

from dataclasses import dataclass
from hashlib import sha256
import re
from typing import Literal

from pydantic import Field

from .knowledge import normalize
from .models import StrictModel

NO_HOME = "本人及配偶在青岛均无合法产权住房"
REGISTER = "居住登记"
LEASE = "租赁合同备案"
FAMILY = "城镇近亲属家庭户"


@dataclass(frozen=True)
class Fact:
    key: str
    subject: str
    relation: str
    target: str
    quote: str


class Annotation(StrictModel):
    sentence: int = Field(ge=1, strict=True)
    relation: Literal["要求", "申请时段", "可落入"]
    object: str = Field(min_length=1, max_length=80)


class Section(StrictModel):
    section: str
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    aliases: list[str]
    facts: list[Annotation] = Field(min_length=1)


class GraphDocument(StrictModel):
    logicalPath: str
    sourceVersion: str
    sourceUrl: str
    regionCodes: list[str]
    effectiveDate: str
    expiresOn: str | None
    sections: list[Section] = Field(min_length=1)


TARGETS = {
    REGISTER: ("居住登记", "登记居住"),
    NO_HOME: ("无房", "没房", "没有房", "名下有房", "有住房", "无合法产权", "没有产权房", "没有合法产权"),
    LEASE: ("备案",),
    "产权人书面同意": ("书面同意", "产权人同意"),
    "拟落户房屋未登记户口": ("登记户口", "已有户口", "户口登记"),
    "单位集体户": ("单位集体户",),
    FAMILY: ("家庭户",),
}
# 现有图不含这些主题，防止把题中碰巧出现的渠道词当成问题已经有依据。
UNSUPPORTED = re.compile(r"人才|学历|居住证|积分|投靠落户|购房落户|买房落户|社保|年龄|费用|收费|材料|证件|税|"
                         r"办理时限|多久|多长时间|(?:多少|几|满[零一二三四五六七八九十\d]+)个?[天日年月岁]|"
                         r"办理地址|办理地点|电话|窗口|补贴|学区")
DESTINATION = re.compile(r"落在哪|落到哪|能落哪|可落哪|落户地|落入哪|集体户|家庭户|可以落到|可选地址")
PERIOD = re.compile(r"什么时候|申请时[间段]|期间|期内|何时")
COMMON = re.compile(r"共同|相同|共有|都有哪些|都需要哪些")
CONDITIONS = re.compile(r"条件|要求|门槛|限制|需要什么")


class GraphUnavailable(RuntimeError):
    pass


def load_annotations(index):
    """只载入随知识库发布的审核文件，整份标注与来源绑定，正文更新时不复用残缺关系。"""
    chunks = {c.key: c for c in index.chunks}
    facts, channels = [], {}
    for path in sorted(index.directory.glob("*.graph.json")):
        doc = GraphDocument.model_validate_json(path.read_bytes())
        rows, aliases = [], {}
        for section in doc.sections:
            chunk = chunks.get(f"{doc.logicalPath}#{section.section}")
            if (not chunk or chunk.source_type != "OFFICIAL_POLICY" or chunk.version != doc.sourceVersion
                    or chunk.region_codes != tuple(doc.regionCodes) or chunk.source_url != doc.sourceUrl
                    or chunk.effective_date != doc.effectiveDate or chunk.expires_on != doc.expiresOn
                    or sha256(chunk.content.encode()).hexdigest() != section.sha256):
                break
            sentences = re.findall(r"[^。]+。", chunk.content[:260])
            subject = chunk.section.split(" · ")[-1]
            aliases[chunk.key] = (subject, [subject, *filter(None, section.aliases)])
            for item in section.facts:
                if item.sentence > len(sentences):
                    raise ValueError(f"Invalid sentence number for {chunk.key}")
                rows.append(Fact(chunk.key, subject, item.relation, item.object, sentences[item.sentence - 1]))
        else:
            if channels.keys() & aliases.keys() or len(rows) != len(set(rows)):
                raise ValueError("Duplicate graph annotation")
            facts.extend(rows)
            channels.update(aliases)
    return tuple(facts), channels


@dataclass(frozen=True)
class Focus:
    subjects: tuple[str, ...]
    targets: tuple[str, ...]
    relations: tuple[str, ...]
    common: bool


def identify(question: str, channels) -> Focus | None:
    text = normalize(question)
    if UNSUPPORTED.search(text):
        return None
    subjects = tuple(dict.fromkeys(name for name, aliases in channels
                                   if any(normalize(alias) in text for alias in aliases)))
    targets = tuple(name for name, aliases in TARGETS.items() if any(alias in text for alias in aliases))
    relations = []
    if DESTINATION.search(text):
        relations.append("可落入")
    if PERIOD.search(text):
        relations.append("申请时段")
    if not targets and not relations:
        if CONDITIONS.search(text):
            relations.append("要求")
        elif not re.search(r"政策|介绍|区别|对比|怎么落户|怎么办理|落户[？?。]?$", text):
            return None
    if not subjects and not targets:
        return None
    return Focus(subjects, targets, tuple(relations), bool(COMMON.search(text)))


def outside_reviewed_scope(question, allowed):
    """仅限当前三段青岛摘要。将来扩库后，不能据此屏蔽新文件能回答的问题。"""
    return (len(allowed) <= 3 and all(c.logical_path == "qingdao-household-reform-2023"
                                     and c.version == "青政字〔2023〕32号" for c in allowed.values())
            and bool(UNSUPPORTED.search(normalize(question))))


class PolicyGraph:
    def __init__(self, index, store=None):
        self.facts, self.channels = (store.facts, store.channels) if store else load_annotations(index)
        self.store = store
        self.engine = "graph-neo4j" if store else "graph-memory"

    def search(self, question, allowed):
        focus = identify(question, (entry for key, entry in self.channels.items() if key in allowed))
        if not focus:
            return []
        # 先按本次请求的有效日期、地区、来源约束限定条款，再沿指定方向遍历。
        scope = {fact.key for fact in self.facts if fact.key in allowed}
        if not scope:
            return []
        if self.store:
            rows = self.store.lookup(scope, focus)
        else:
            # 有渠道时正向取证，否则从条件反查支持它的全部渠道。
            rows = [f for f in self.facts if f.key in scope and
                    (f.subject in focus.subjects if focus.subjects else f.target in focus.targets)]
        if not set(focus.targets).issubset({f.target for f in rows}):
            return []
        if not set(focus.relations).issubset({f.relation for f in rows}):
            return []
        if focus.targets or focus.relations:
            rows = [f for f in rows if f.target in focus.targets or f.relation in focus.relations]
        if focus.common and len(focus.subjects) > 1:
            shared = set.intersection(*({(f.relation, f.target) for f in rows if f.subject == name}
                                        for name in focus.subjects))
            rows = [f for f in rows if (f.relation, f.target) in shared]
        if not focus.relations and focus.targets:
            # “甲和乙都要 X 和 Y 吗”必须逐一核对，不能把甲的 X 和乙的 Y 合并成共同结论。
            for subject in focus.subjects or {f.subject for f in rows}:
                if not set(focus.targets).issubset({f.target for f in rows if f.subject == subject}):
                    if focus.subjects:
                        return []
                    rows = [f for f in rows if f.subject != subject]
        if "集体户" in question and "家庭户" not in question and not re.search(r"哪些地方|落户地|落在哪|落到哪", question):
            rows = [f for f in rows if f.relation != "可落入" or f.target.endswith("集体户")]
        if not set(focus.subjects).issubset({f.subject for f in rows}):
            return []  # 无法覆盖点名的每个渠道，不能只回答一半。
        return rows


def describe(paths):
    """相同条件合并引用。未列出的关系不推断为禁止。"""
    grouped = {}
    for path in paths:
        key = (path.relation, path.object)
        grouped.setdefault(key, []).append((path.subject, path.citationIndex))
    lines = []
    for (relation, target), sources in grouped.items():
        names = [subject for subject, _ in sources]
        subjects = "、".join(names[:-1]) + "和" + names[-1] if len(names) > 1 else names[0]
        refs = " ".join(f"[{index}]" for _, index in sources)
        predicate = {"要求": "要求", "可落入": "在符合条件时可申请落入", "申请时段": "的申请时段为"}[relation]
        if target == REGISTER:
            predicate = "需要办理"
        prefix = "都" if len(sources) > 1 and relation != "申请时段" else ""
        lines.append(f"{subjects}{prefix}{predicate}{target}。{refs}")
    return "\n".join(lines)
