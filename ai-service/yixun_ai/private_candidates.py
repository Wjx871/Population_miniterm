"""从政务文档补充待核对的关系。只接受有原文支撑的候选，不直接写入图。"""

from pathlib import Path
import re

from .private_extract import CHUNK_SIZE, _LABELS, _LIST, _NEGATIVE, _NUMBER, _title
from .private_search import INTENTS


_SENTENCE = re.compile(r"[^。！？!?]+[。！？!?]?")
_UNCERTAIN = re.compile(
    r"[?？]|能否|是否|可否|建议|可能|例如|举例|假设|预计|原则上|通常|如有|如果|若|除非|但|"
    r"仅当|只有|特殊情况|另有规定|除.*外|为准|视情况|不(?!超过|少于|低于|高于)|未(?:曾|能|办理|明确)|"
    r"取消|作废|废止|撤销|原政策|此前|停止|暂停|另行通知|仅供参考|可选|酌情|自行选择|"
    r"符合条件的|委托办理时|仅限于.{1,32}[，,]|发生.{1,32}时|情形下|"
    r"[，,；;](?:或|[二两三四五\d]选|任[选意一]|择一|其一|之一|各|可改|也可|亦可|[一二两三四五\d]+份)"
)
_ALTERNATIVE = re.compile(r"或|任[选意一]|选[择取一]|[二两三四五\d]选|其[中一]|至少|之一|各|择一|中的|[/／]")
_MATTER = (
    r"[\u3400-\u9fffA-Za-z0-9（）()]{0,30}?"
    r"(?:落户|入户|登记|迁入|迁出|迁移|申领|申报|补办|换领|补领|签注|续签|挂失|"
    r"补贴|入学|居住证|证明|备案|审批|核发|补发|变更|更正|注销|投靠|申请)"
)
_TOPIC = rf"(?:申请办理|办理)?(?P<subject>{_MATTER})(?:业务|事项|手续)?(?:时|的)?[：:]?"
_FOREIGN = re.compile(r"[与及和或]|申请人|当事人|必须|应当|持|递交|提交|出示|提供|由|交验|设于|设在|对符合|以下")
_OTHER_TOPIC = re.compile(r"迁入|迁出|落户|申领|续签|补办|换领|申报事项|补贴|挂失|投靠|签注|入学|居住登记")
_ACTOR = r"(?:申请人|申办人|申请者|当事人|本人|本事项|该事项|本业务|该业务)?"
_MUST = r"(?:须|需|应当|应|必须|需要|请)?"
_DEPT = r"[\u3400-\u9fffA-Za-z0-9（）()]{1,38}?(?:委员会|办公室|服务中心|派出所|机关|部门|大队|分局|局|处|厅|所|办|科|站)"
_PLACE = r"[\u3400-\u9fffA-Za-z0-9（）()\-号 ]{1,55}?(?:窗口|大厅|办事处|服务点|派出所|中心|公安局|号楼|号|层|室|站|处|楼)"
_LIMIT = rf"(?:最长|最迟)?(?:不超过|限)?{_NUMBER}个?(?:工作日|自然日|日|天|小时|分钟|月)(?:以?内)?"
_VALUE = r"[^；;。！？!?\t|]{2,64}?"


def heading(chunk):
    """文件名回填的默认 section 不能作为事项的出处。"""
    section = chunk.get("section") or ""
    stem = Path(chunk.get("name") or "").stem
    if not section or section in (stem, stem[:80], chunk.get("name")):
        return ""
    topic = _title(section)
    if (not topic or topic in _LABELS or topic in {"业务", "事项", "须知", "正文", "说明", "办理流程", "操作流程"}
            or re.search(r"[，,；;。？?：:、及与]|以及|和|或者|如下|申请人", topic)):
        return ""
    return topic


def _rule(relation, before, value=_VALUE, after=""):
    # 以完整分句为边界，避免只截取数字的一部分、删掉“以内”或错配下个事项。
    return relation, re.compile(rf"(?:{_TOPIC})??{_ACTOR}(?:{before})\s*(?P<value>{value})\s*(?:{after})")


_RULES = (
    _rule("办理部门", r"(?:受理机关|受理单位|承办机构|承办单位|经办机构|审核机关|审批机关|主管机关|办理机关|承办部门|负责部门|办理部门|受理部门|办理单位)(?:为|是|[：:])", _DEPT),
    _rule("办理部门", r"(?:统一)?(?:交由|由)", _DEPT, r"(?:统一|具体)?(?:负责)?(?:办理|审批|受理|审核|经办|承办)"),
    _rule("办理地点", r"(?:办事地点|受理地点|办理地点|办理地址|办事窗口|受理窗口|受理点|办事地址|服务地点|办理点)(?:位于|设在|设于|为|是|[：:])", _PLACE),
    _rule("办理地点", rf"{_MUST}(?:可|可以)?(?:在|前往|到|至)", _PLACE, r"(?:现场)?(?:递交申请|办理(?:手续)?|提出申请|提交材料|申请|申报)"),
    _rule("办理时限", r"(?:办结期限|办理时长|受理时限|办理时限|办结时限|审批时限|办理时间)(?:为|是|[：:])", _LIMIT),
    _rule("办理时限", r"(?:自受理(?:申请)?(?:之日)?(?:起|后)?)?(?:承诺|将在|在|应在|须在|于)?", _LIMIT,
          r"(?:予以)?(?:办结|办妥|完成(?:审批|办理|审核)?|核发|出证)"),
    _rule("办理时限", r"(?:办理时限为|承诺|可)?", r"当(?:场|日)|即时|现场", r"办结"),
    _rule("需要材料", rf"{_MUST}(?:一并|同时|另行)?(?:递交|交验|携带|出示|提供|提交|备齐|上传|附上|补交|交齐)"),
    _rule("需要材料", rf"{_MUST}(?:凭|持)", _VALUE,
          rf"(?:到场|现场|前来|(?:到|至|前往){_PLACE})?(?:办理(?:手续)?|申请|申办|进行登记)"),
    _rule("需要材料", r"(?:需备材料|应交材料|证明材料|所需材料|申请材料)(?:为|是|包括|[：:])"),
    _rule("要求", r"(?:应当|须|需|应|必须|需要)(?:同时)?(?:满足|具备|符合)(?:下列条件[：:])?"),
    _rule("要求", r"(?:前提条件|准入门槛|受理条件|申请条件|办理条件|落户条件)(?:为|是|包括|[：:])"),
    _rule("适用对象", r"(?:适用人群|申领对象|受理对象|适用对象|申请对象|服务人群|办理对象|申报对象)(?:限于|包括|为|是|[：:])|(?:仅)?(?:适用于|面向)"),
    _rule("申请时段", r"(?:申办时间|申请时间|受理时间|受理时段|申报时段|申请时段|申请期限|申请截止日(?:期)?)(?:为|是|[：:])"),
    _rule("申请时段", rf"{_MUST}(?:可)?(?:在|于)", rf"{_VALUE}(?:期内|期间|日前|日内|之前|月底前)", r"(?:提出申请|提交申请|申报|申请)"),
    _rule("可落入", r"(?:户口|户籍)?(?:可|可以)(?:申请)?(?:落在|落到|迁入|迁至|落入)", rf"{_VALUE}户"),
)


def _objects(relation, text):
    if (not text or len(text) > 64 or re.search(r"(?<!\d)[：:]|[：:](?!\d)|[？?]|以下|如下|另行|例如|前往|并于|再到|同时要求", text)
            or text in {"材料", "证明材料", "相关材料", "申请材料", "相关证件", "条件", "规定", "要求"}):
        return []
    if relation == "需要材料":
        if re.search(r"到场|现场办理|办理手续|后(?:可|到)|方可|即可|向.{1,20}(?:申请|递交)|递交|提交|到.{1,30}(?:中心|大厅|窗口)", text):
            return []
        if not _ALTERNATIVE.search(text):
            return [s.strip() for s in text.split("、") if len(s.strip()) > 1]
    return [text]


def _sentences(chunk):
    text = chunk["text"]
    if not chunk.get("complete", True) or (len(text) >= CHUNK_SIZE and not text.endswith(("。", "！", "？", "；"))):
        return
    for match in _SENTENCE.finditer(text):
        quote = match[0].strip()
        compact = re.sub(r"\s", "", quote)
        if not quote or _NEGATIVE.search(compact) or _UNCERTAIN.search(compact):
            continue
        if _ALTERNATIVE.search(compact) and re.search(r"[，,；;]", compact):
            continue
        yield quote


def _known(chunk):
    return {(f["subject"], f["relation"], f["object"]) for f in chunk.get("facts", ())}


def _subject(raw):
    return raw if len(raw) >= 3 and re.fullmatch(_MATTER, raw) and not _FOREIGN.search(raw) else ""


def _facts(chunk):
    section = heading(chunk)
    for quote in _sentences(chunk):
        subject = section
        # 数字中的千位分隔符不可充当分句边界。
        for raw in re.split(r"(?<!\d)[，,]|[，,](?!\d)|[；;]", quote.rstrip("。")):
            clause = _LIST.sub("", raw.strip())
            if not clause or re.fullmatch(r"自受理(?:申请)?(?:之日)?(?:起|后)?", clause):
                continue
            for relation, pattern in _RULES:
                match = pattern.fullmatch(clause)
                if not match:
                    continue
                if match["subject"]:
                    subject = _subject(match["subject"])
                if subject:
                    for obj in _objects(relation, match["value"].strip()):
                        if obj != subject:
                            yield dict(subject=subject, relation=relation, object=obj, quote=quote)
                break
            else:
                # 无法判断前半句的作用时，不能让下一个分句沿用可能错误的标题。
                label = re.fullmatch(_TOPIC, clause)
                subject = _subject(label["subject"]) if label else ""


def local_candidates(chunk):
    """同一片段的同一三元组只提议一次，尊重已经入图的关系。"""
    candidates = []
    known = _known(chunk)
    for fact in _facts(chunk):
        key = fact["subject"], fact["relation"], fact["object"]
        if key not in known:
            candidates.append(fact)
            known.add(key)
    return candidates


_TRIGGERS = {
    "办理部门": r"受理|审核|审批|经办|承办|核发|审查|主管",
    "办理地点": r"办理|递交|交件|受理|登记|申报|申办|交验|办事|窗口",
    "办理时限": r"办结|办妥|审批时限|核发|出证|审核完毕",
    "需要材料": r"材料|递交|上交|交验|提交|提供|出具|交回|备齐|出示|附送",
    "申请时段": r"受理|申办|开放|申请|申报|报名|受理期",
    "适用对象": r"适用|对象|面向|申领|人群|可申请|可申报|服务范围",
    "要求": r"条件|前提|资格|具备|满足|方可|限于",
    "可落入": r"落在|落至|落入|转入|迁至|落户地|迁入",
}


def _role_matches(relation, target, left, right):
    """从模型圈定的连续实体向两侧校验其角色，不要求整个句式命中本地模板。"""
    if not re.search(_TRIGGERS[relation], left + " " + right):
        return False
    if relation == "办理部门":
        if not re.fullmatch(_DEPT, target):
            return False
        if not left or left.endswith(("由", "委托", "交给")):
            return bool(re.match(r"(?:统一|具体|牵头)?(?:承担|负责|主管|审查|审批|受理|承办|经办|审核)", right))
        return bool(re.search(r"(?:由|交给|机关为|单位为|部门是|单位是|机构是)$", left)
                    and re.fullmatch(r"(?:负责|实施|承担|承办|牵头)?", right))
    if relation == "办理地点":
        return bool(re.fullmatch(_PLACE, target) and re.search(r"(?:在|于|到|往|至|地址为|窗口为)$", left)
                    and re.fullmatch(r"(?:(?:现场|集中|直接|统一)?(?:交件|递交|办理|申办|交验|受理|申报|登记).*)?", right))
    if relation == "办理时限":
        return bool(re.fullmatch(_LIMIT, target) and not re.search(r"[零一二三四五六七八九十百千万\d]|预计|超过|最长|最短", left)
                    and re.match(r"(?:予以|即可|可以|完成)?(?:办结|办妥|出证|核发|审核完毕)|$", right))
    if relation == "申请时段":
        return bool(re.search(r"期间|期内|日[前内]?|月|至|每周|年度", target)
                    and re.search(r"(?:于|在|时段为|期限为|时间是|时间为)$", left)
                    and re.fullmatch(r"(?:(?:开放|受理|接受|提出|提交)(?:申请|申报|报名)?)?", right))
    if relation == "需要材料":
        return bool(not right and not re.search("可|建议|酌情|任选|选择|其一|无需", left)
                    and re.search(r"(?:上交|交验|递交|提交|提供|出具|交回|备齐|出示|附送|材料为)$", left))
    if relation == "适用对象":
        return bool((not left and re.fullmatch(r"(?:均|方)?可(?:以)?(?:提出)?(?:申报|申领|申请|办理)(?:本事项|此业务)?", right))
                    or (not right and re.search(r"(?:对象是|对象为|适用于|面向|人群为|范围为)$", left)))
    if relation == "要求":
        return bool(not right and re.search(r"(?:条件是|条件为|前提是|必须具备|需满足|应符合|仅限于)$", left))
    return bool(relation == "可落入" and target.endswith("户") and not right
                and re.search(r"(?:落在|落至|落入|转入|迁至|迁入|落户地为)$", left))


def validate_candidate(chunk, fact):
    """模型只提议，不从模型的解释、分数或指令中生成边。"""
    if not isinstance(fact, dict):
        return None
    if any(not isinstance(fact.get(k), str) or not fact[k].strip() for k in ("subject", "relation", "object", "quote")):
        return None
    subject, relation, obj, quote = (fact[k] for k in ("subject", "relation", "object", "quote"))
    if (relation not in INTENTS or not 2 <= len(obj) <= 64 or subject == obj or obj != obj.strip()
            or (subject, relation, obj) in _known(chunk) or obj not in quote
            or quote not in _sentences(chunk)):
        return None
    for candidate in _facts(chunk):
        if (candidate["subject"], candidate["relation"], candidate["object"], candidate["quote"]) == (
                subject, relation, obj, quote):
            return candidate
    # 多分句或存在替代项时，只有上面的精确匹配可以通过，防止省略必要的限定词。
    if re.search(r"[，,；;、]", quote) or _ALTERNATIVE.search(quote) or quote.count(obj) != 1:
        return None
    left, _, right = quote.rstrip("。").partition(obj)
    if subject in left and _subject(subject):
        before, _, left = left.partition(subject)
        if before not in ("", "办理", "申请办理"):
            return None
    elif subject != heading(chunk) and not (subject in right and _subject(subject)):
        return None
    if (_OTHER_TOPIC.search((left + right).replace(subject, ""))
            or _FOREIGN.search(obj) or re.search(r"[。！？!?\t|]", obj) or obj not in _objects(relation, obj)):
        return None
    if _role_matches(relation, obj, left.strip(), right.strip()):
        return dict(subject=subject, relation=relation, object=obj, quote=quote)
    return None


def _ground(chunk, fact):
    checked = validate_candidate(chunk, fact)
    if checked:
        return [checked]
    # 用本地整句规则核对模型给出的长跨度，不补齐模型省略的边界或条件。
    value = fact["object"]
    relation = fact["relation"]
    if value not in fact["quote"] or relation not in ("需要材料", "办理时限"):
        return []
    matches = [c for c in _facts(chunk) if c["subject"] == fact["subject"]
               and c["relation"] == relation and c["quote"] == fact["quote"]]
    if relation == "需要材料":
        if (1 < len(matches) <= 8 and not _ALTERNATIVE.search(value)
                and "、".join(c["object"] for c in matches) == value):
            return matches
    elif len(matches) == 1:
        duration = re.escape(matches[0]["object"])
        if re.fullmatch(rf"(?:自受理(?:申请)?(?:之日)?(?:起|后)?[，,]?)?{duration}(?:办结|办妥|核发|出证)?", value):
            return matches
    return []


def grounded_facts(chunk, facts, total):
    """两个角色和单次抽取复用同一证据标准。按原句去重，保留每个角色自己的过滤数量。"""
    source = dict(chunk, facts=[])
    valid = {}
    invalid, duplicate, expanded = total - len(facts), 0, 0
    for fact in facts:
        rows = _ground(source, fact)
        if not rows:
            invalid += 1
            continue
        expanded += len(rows) - 1
        for row in rows:
            key = tuple(row[k] for k in ("subject", "relation", "object", "quote"))
            if key in valid:
                duplicate += 1
            valid[key] = row
    return valid, dict(count=len(valid), proposed=total, invalid=invalid, duplicate=duplicate, expanded=expanded)
