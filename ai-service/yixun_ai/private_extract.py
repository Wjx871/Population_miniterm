"""私库只读解析。保留片段与页 / 段位置，只有能定位到原句的显式关系才进入图。"""

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
import re
from xml.etree import ElementTree
from zipfile import ZipFile

MAX_BYTES = 5 * 1024**2
MAX_CHARS = 100_000
MAX_CHUNKS = 300
CHUNK_SIZE = 600
TOO_LONG = "正文超过 10 万字或 300 个片段，请拆分后上传。"


class _InvalidDocument(ValueError):
    """只允许固定文案通过解析子进程返回。"""


def _pdf(data):
    from pypdf import PdfReader, apply_configuration

    if not data.startswith(b"%PDF-"):
        raise _InvalidDocument("PDF 文件格式不正确，请重新导出。")
    # pypdf 默认允许数十 MB 解压流。限制配置仅影响本次读取，不解析嵌入文件及图片。
    with apply_configuration(maximum_declared_stream_length=MAX_BYTES,
                             array_based_stream_maximum_output_length=MAX_BYTES,
                             zlib_maximum_output_length=MAX_BYTES, lzw_maximum_output_length=MAX_BYTES,
                             brotli_maximum_output_length=MAX_BYTES, run_length_maximum_output_length=MAX_BYTES,
                             jbig2dec_binary=None, stream_decoding_work_maximum_length=2 * MAX_BYTES,
                             stream_parsing_work_maximum_count=200_000, xform_maximum_invocations_per_extraction=200,
                             page_tree_maximum_entries=500, page_tree_maximum_page_entries=10_000):
        pdf = PdfReader(BytesIO(data), xref_stream_maximum_entries=50_000, xref_rebuild_maximum_entries=50_000)
        if pdf.is_encrypted:
            raise _InvalidDocument("无法读取加密 PDF，请先解除密码保护。")
        if len(pdf.pages) > 150:
            raise _InvalidDocument("PDF 页数超过 150 页，请拆分后上传。")
        found = False
        for n, page in enumerate(pdf.pages, 1):
            text = page.extract_text()
            if len(text) > MAX_CHARS:
                raise _InvalidDocument(TOO_LONG)
            if text.strip():
                found = True
                for line in _pdf_paragraphs(text):
                    yield f"第 {n} 页", line, False
        if not found:
            raise _InvalidDocument("PDF 中没有可读取的文字。扫描件请先进行文字识别，再上传带文本层的 PDF。")


def _docx(data):
    # 不解压到磁盘，只读取正文的直接段落与表格。禁止 XML DTD 和实体扩展。
    with ZipFile(BytesIO(data)) as archive:
        members = archive.infolist()
        if (len(members) > 2000 or sum(i.file_size for i in members) > 30 * 1024**2
                or archive.getinfo("word/document.xml").file_size > MAX_BYTES):
            raise _InvalidDocument("DOCX 解压后过大，请拆分文档或移除图片后上传。")
        xml = archive.read("word/document.xml").decode("utf-8-sig")
    if "\0" in xml or "<!DOCTYPE" in xml or "<!ENTITY" in xml or xml.count("<") > 160_000:
        raise _InvalidDocument("DOCX 正文结构不受支持，请另存为标准 DOCX 文件。")
    root = ElementTree.fromstring(xml)
    ns = root.tag.removesuffix("document")
    body = root.find(ns + "body")
    if body is None:
        raise _InvalidDocument("DOCX 文件缺少正文。")

    def paragraph(node):
        return "".join(t.text or "" for t in node.iter(ns + "t")).strip()

    number = table = 0
    for child in body:
        if child.tag == ns + "p":
            number += 1
            style = child.find(f"{ns}pPr/{ns}pStyle")
            heading = style is not None and style.get(ns + "val", "").lower().startswith(("heading", "title", "标题"))
            yield f"第 {number} 段", paragraph(child), heading
        elif child.tag == ns + "tbl":
            table += 1
            yield "", "", False
            for row, tr in enumerate(child.findall(ns + "tr"), 1):
                values = [paragraph(tc) for tc in tr.findall(ns + "tc")]
                yield f"表 {table} 第 {row} 行", "\t".join(values), False
            yield "", "", False


def _text(data, markdown):
    if data.startswith((b"%PDF-", b"PK\x03\x04")):
        raise _InvalidDocument("文件内容与文本扩展名不符。")
    try:
        text = data.decode("utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("gb18030")
    if re.search(r"[\x00-\x08\x0b\x0e-\x1f]", text):
        raise _InvalidDocument("文本包含不可读字符，请转换为 UTF-8 编码。")
    if len(text) > MAX_CHARS:
        raise _InvalidDocument(TOO_LONG)
    lines = text.splitlines()
    start = 0
    if markdown and lines and lines[0].strip() == "---":
        start = next((i + 1 for i, line in enumerate(lines[1:], 1) if line.strip() == "---"), 0)
    for i, line in enumerate(lines[start:], start + 1):
        yield f"第 {i} 行", line, False


_FIELDS = {
    "需要材料": ("所需材料", "申请材料", "申报材料", "办理材料", "提交材料", "材料清单", "材料要求", "必备材料", "需要材料", "材料"),
    "要求": ("办理条件", "申请条件", "受理条件", "准入条件", "基本条件", "条件", "要求"),
    "办理时限": ("办理时限", "办结时限", "承诺时限", "办理期限", "法定时限", "承诺办结时限", "时限"),
    "办理地点": ("办理地点", "办理地址", "受理地点", "办理窗口", "受理地址", "受理窗口", "办理机构地址"),
    "办理部门": ("主管部门", "受理部门", "办理部门", "受理机构", "办理机构", "实施主体", "办理单位"),
    "适用对象": ("适用对象", "服务对象", "办理对象", "适用范围", "申请对象", "申请人范围"),
    "可落入": ("可落入", "落户地点", "落户地址"),
    "申请时段": ("申请时段", "申请时间", "申报时间", "受理时间", "申请期限"),
}
_LABELS = {word: group for group, labels in _FIELDS.items() for word in labels}
_KEYS = "|".join(sorted(_LABELS, key=len, reverse=True))
_FIELD = re.compile(r"(" + _KEYS + r")\s*(?:[：:]|为|包括|如下|有：)")
_NEXT_FIELD = re.compile(r"[，,](?=(?:" + _KEYS + r")\s*(?:[：:]|为|包括|如下)|(?:并)?(?:由|自受理|应提交|须提交|需提交))")
_INTRO = re.compile(r"(?:提交|提供|出示|准备|满足|具备|符合|携带)(?:的|以下|下列|如下)?(?:各项)?(条件|材料)(?:如下)?[：:]$")
_NUMBER = r"[零〇一二三四五六七八九十百千万两\d]+"
_ARTICLE = re.compile(rf"^((?:第{_NUMBER}[章节条款项])+)[\s·、：:]*")
_LIST = re.compile(rf"^(?:[-*+]\s+|[（(]{_NUMBER}[)）]|{_NUMBER}[、.．])\s*")
_NEGATIVE = re.compile(r"不(?:再|必|得|需|用|应|予|可|能|要求|属于|适用|强制)|[无毋][须需]|免(?:于|交|予|除|提交|提供)|禁止|除外|可不|未要求")
_ACTION = re.compile(r"(?P<material>(?:应当|应|需|须|必须|需要|(?<!申)请|要求)(?:同时|一并|另行)?(?:提交|提供|出示|携带|上传|准备|补交))"
                     r"|(?P<destination>可(?:以)?(?:申请)?落入)"
                     r"|(?P<condition>同时要求|必须满足|必须具备|应当具备|须具备|需要满足|应满足|需满足|要求|必须|需要|须|需(?!求))"
                     r"|(?P<audience>适用于|面向)")
_ROLES = {"申请人", "申请者", "本人", "当事人", "其", "用户", "该事项", "本事项", "该业务", "本业务", "本条", "本办法"}
_TOPIC = re.compile(r"指南|办法|落户|登记|迁入|迁出|申领|申请|申报|办理|补办|换领|签注|续签|补贴|入学|居住证|证明|备案|审批")
_DETAILS = {
    "申请时段": re.compile(r"在([^，。；]{1,24}?(?:期内|期间|日前|日内|之前))(?:提出申请|提交|申请|申报)"),
    "办理时限": re.compile(rf"({_NUMBER}个?(?:工作日|自然日|天|日|小时)内)(?:予以)?(?:办结|完成|核发|办妥)"),
    "办理地点": re.compile(r"(?:前往|到|至)([^，；。]{2,28}?(?:大厅|窗口|派出所|中心))(?:申请|办理|提交)"),
    "办理部门": re.compile(r"由([^，；。]{2,24}?)(?:负责)?(?:办理|受理|审核)"),
}


def _heading(line):
    if len(line) >= 60 or re.search(r"[。；,，：:]", line) or _ACTION.search(line):
        return False
    return _ARTICLE.match(line) or not _LIST.match(line) and line.endswith(
        ("指南", "办法", "落户", "登记", "迁入", "申领", "补办"))


def _pdf_paragraphs(text):
    """跨物理行的正文仍引用同页原句，保留行间换行，遇条号、清单和字段时另起。"""
    pending = ""
    # 一些演示文稿转 PDF 后，符号字体的圆点被读成 n 或 o，仅在重复的列表中处理。
    bullet = re.compile(r"^\s*[no]\s+(?=[一-鿿])")
    lines = text.splitlines()
    glyphs = sum(bool(bullet.match(line)) for line in lines) >= 2
    for line in lines:
        is_item = glyphs and bullet.match(line)
        if is_item:
            line = line[is_item.end():]
        label = _LIST.sub("", line.strip()).strip(" ：:")
        boundary = (is_item or not label or _ARTICLE.match(line.strip()) or _LIST.match(line.strip())
                    or label in _LABELS or _FIELD.match(label))
        if pending and (boundary or _heading(pending.strip()) or pending.strip() in _LABELS
                        or pending.rstrip().endswith(("。", "！", "？", "；", "：", ":"))):
            yield pending
            pending = ""
        if label:
            pending = pending + "\n" + line if pending else line
    if pending:
        yield pending


def _title(value):
    value = _ARTICLE.sub("", _LIST.sub("", value)).split(" · ")[-1].strip("* ：:")
    value = re.sub(r"(?:办事指南|办理指南|服务指南|指南)$", "", value).strip()
    return value if 1 < len(value) <= 64 and value not in _ROLES else ""


def _matter(prefix):
    """只有显式事项可接管上文主题，避免把条件从句或代词当成新的事项。"""
    name = _title(re.sub(r"^(?:申请办理|申请(?!人|者)|办理)", "", prefix.strip()))
    if (not name or re.search(r"[、，。；：:的]|申请人|当事人|配偶|该|办理时|同时|如下", name)
            or name.endswith(("时", "后", "均", "都", "可", "不", "应", "需", "须", "提供", "以下", "如下"))):
        return ""
    return name


def _values(relation, value):
    value = value.strip(" ：:；;。\t")
    if not value or _NEGATIVE.search(value):
        return
    if relation == "可落入":
        values = re.split(r"[、，,]|或(?:者)?", value)
    elif relation == "需要材料":
        if "或" in value or "任选" in value:
            values = [value]  # 二选一不能显示为两个必需项
        else:
            values = re.split(r"[、，,]|和(?!国)|以及|(?<!涉)及(?!其)", value)
    elif relation == "要求":
        values = re.split(r"[、，,]|且|(?<!申请人)和(?!配偶)", value)
    else:
        values = [value]
    for part in values:
        part = _LIST.sub("", part).strip(" ：:；;。")
        if 1 < len(part) <= 64 and part not in ("以下", "如下", "以下条件", "以下材料", "相关材料", "材料"):
            yield part


def _claims(sentence, group):
    """只切分明确列举的对象，不靠关键词出现次数推断关系。"""
    if _NEGATIVE.search(sentence) or re.search(r"[？?]|是否|能否|可以吗|以.*为准|页面要求|(?:可能|确认)需要", sentence):
        return
    clauses = re.split(r"[，,]", sentence)
    first = clauses[0]
    field = _FIELD.search(sentence)
    if field:
        label = field.group(1)
        prefix = sentence[:field.start()]
        matter = "" if re.search(r"满足|符合|具备|下列|以下", prefix) else _matter(prefix)
        yield matter, _LABELS[label], sentence[field.end():]
        return
    action = _ACTION.search(sentence)
    if action:
        prefix = sentence[:action.start()].split("，")[-1]
        rest = sentence[action.end():]
        if action["destination"]:
            yield "", "可落入", rest
        elif action["material"]:
            yield _matter(prefix), "需要材料", rest.split("，并")[0]
        elif action["audience"]:
            yield _matter(prefix), "适用对象", rest
        elif "配偶" in prefix and "无" in rest:
            yield "", "要求", first
        elif (prefix in _ROLES or _TOPIC.search(prefix) or not prefix or group == "要求") and not re.match(
                r"于|由|向|提交|提出申请|按|先|关注|查看|基本功能|实现|进行|提前告知|在.*(?:期间|期内|日前|日内)(?:提交|申请|提出)", rest):
            yield _matter(prefix), "要求", re.split(r"[，,]", rest)[0]
    explicit = False
    for relation, pattern in _DETAILS.items():
        for match in pattern.finditer(sentence):
            explicit = True
            yield "", relation, match[1]
    if group and not action and not explicit and not re.search(r"[：:]|注意|备注|例如|说明|可以|不得|请勿|参考", sentence):
        yield "", group, sentence


@dataclass
class _Context:
    subject: str
    section: str
    group: str = ""
    columns: tuple = ()

    def heading(self, name):
        self.section = name[:80]
        label = _title(name.rstrip("：:"))
        self.group = _LABELS.get(label, "")
        if label and not self.group:
            self.subject = label

    def facts(self, text):
        result = []
        seen = set()

        def add(subject, relation, values, quote):
            for target in _values(relation, values):
                key = subject, relation, target
                if key in seen or target == subject:
                    continue
                seen.add(key)
                result.append(dict(subject=subject, relation=relation, object=target, quote=quote))
                if len(result) > 32:
                    raise _InvalidDocument("单个片段包含过多列表项，请将长列表分成多段。")

        cells = [s.strip(" *") for s in re.split(r"[\t|]", text.strip("|"))]
        if len(cells) > 1:
            if cells[0] in _LABELS and len(cells) == 2:
                add(self.subject, _LABELS[cells[0]], cells[1], text)
            elif any(cell in _LABELS for cell in cells):
                self.columns = tuple(cells)
            elif self.columns and len(cells) == len(self.columns) and not re.fullmatch(r"[\s|:\-]+", text):
                row = dict(zip(self.columns, cells))
                item = next((row[k] for k in ("事项", "业务名称", "事项名称", "办理事项") if row.get(k)), "")
                subject = _title(item) or self.subject
                for label, value in row.items():
                    if label in _LABELS:
                        add(subject, _LABELS[label], value, text)
            return result

        for quote in re.findall(r"[^；;。！？!?]+[；;。！？!?]?", text):
            quote = quote.strip()
            sentence = _LIST.sub("", quote.replace("**", "").replace("\n", "")).strip(" ；;。")
            for clause in _NEXT_FIELD.split(sentence):
                for matter, relation, values in _claims(clause, self.group):
                    if matter and not matter.endswith(self.subject):
                        self.subject = matter
                    if relation != self.group:
                        self.group = ""
                    add(self.subject, relation, values, quote)
        return result


def _split(value):
    """优先在完整句末分片。超长单句保留为检索文本，避免从半句构图。"""
    complete = True
    while len(value) > CHUNK_SIZE:
        limit = max(value.rfind(c, 0, CHUNK_SIZE) for c in "。；！？;") + 1
        cut = limit or CHUNK_SIZE
        yield value[:cut], complete and bool(limit)
        complete = bool(limit)
        value = value[cut:]
    if value:
        yield value, complete


def _segments(rows, name):
    context = _Context(name[:64], name[:80])
    chunks = []
    size = 0
    for location, value, styled in rows:
        size += len(value)
        if size > MAX_CHARS:
            raise _InvalidDocument(TOO_LONG)
        line = value.strip()
        if not line:
            context.columns = ()
            continue
        heading = re.match(r"^#{1,6}\s+(.+)", line)
        article = _ARTICLE.match(line)
        label = _LIST.sub("", line).strip("* ：:")
        intro = _INTRO.search(line)
        if intro and _NEGATIVE.search(line):
            context.group = ""
        elif intro:
            matter = _matter(re.sub(r"(?:(?:需要|应当|应|需|须|必须|请)(?:同时)?)?$", "", line[:intro.start()]))
            if matter:
                context.subject = matter
            context.group = _LABELS[intro[1]]
            context.section = line[:80]
            continue
        if heading or styled or label in _LABELS or _heading(line):
            context.heading(heading[1] if heading else line)
            continue
        if article:
            context.section = article[1]
            context.group = ""
        for text, complete in _split(line):
            facts = context.facts(text) if complete else []
            chunks.append(dict(section=context.section, location=location, text=text, facts=facts))
            if len(chunks) > MAX_CHUNKS:
                raise _InvalidDocument(TOO_LONG)
    if not chunks:
        raise _InvalidDocument("文档没有可读取的正文，请检查文件内容。")
    return chunks


def extract(name: str, content: bytes) -> list[dict]:
    """支持 PDF、DOCX、Markdown 和纯文本。错误不携带路径、正文或解析器内部细节。"""
    suffix = Path(name).suffix.lower()
    if not content or len(content) > MAX_BYTES:
        raise ValueError("请上传内容非空且不超过 5 MB 的文档。")
    if suffix not in (".pdf", ".docx", ".md", ".txt"):
        raise ValueError("仅支持 PDF、DOCX、MD 和 TXT 文件。")
    try:
        if suffix == ".pdf":
            rows = _pdf(content)
        elif suffix == ".docx":
            rows = _docx(content)
        else:
            rows = _text(content, suffix == ".md")
        return _segments(rows, Path(name).stem)
    except _InvalidDocument:
        raise
    except Exception:
        raise ValueError("文档读取失败，请检查格式、编码或重新导出后上传。") from None
