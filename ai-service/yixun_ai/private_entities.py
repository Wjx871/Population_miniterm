"""可独立定位的政策实体。出现于同一段落不构成事实关系。"""

from datetime import date
import re


_TITLE = re.compile(r"《[^《》\n。]{2,80}》")
_NUMBER = re.compile(r"(?:文号为|依据|根据|参照|(?:^|[\s（(，,。；：、])(?:文号为|依据|根据|参照)?)"
                     r"([\u3400-\u9fff]{1,12}[〔\[﹝【](?:19|20)\d{2}[〕\]﹞】]\s?\d{1,6}\s?号)")
_DATE = re.compile(r"(?<!\d)((?:19|20)\d{2})年(\d{1,2})月(\d{1,2})日")
_PREFIX = r"(?:交由|由|经(?!济|开区)|送至|抄送|受理机关为|办理部门为|请向)"
_AGENCY = re.compile(
    rf"(?:{_PREFIX}|(?:^|[\s：:，。；、]){_PREFIX}?)"
    r"((?:(?!申请人|按照|自|根据|交由|负责|承担|请向|办理|提交|提供|受理|须|应|可|为|由|和|及|与)[\u3400-\u9fff]){1,22}?"
    r"(?:人民政府|公安分局|公安局|人力资源和社会保障局|民政局|教育局|司法局|卫生健康委员会|派出所|街道办事处))"
    r"(?=$|[，。；、：:（）\s]|承担|负责|公布|印发|发布|受理|审批|审核|办理|核准|制定|出具|转发|登记)")


def mentions(chunk):
    """只识别正文中的完整字面值，不读取文件名、隐藏元数据或推测缺失年份。"""
    text = chunk["text"]
    for match in _TITLE.finditer(text):
        yield "文件", match[0]
    for match in _NUMBER.finditer(text):
        yield "文号", match[1]
    for match in _DATE.finditer(text):
        try:
            date(*(int(v) for v in match.groups()))
        except ValueError:
            continue
        yield "日期", match[0]
    for match in _AGENCY.finditer(text):
        yield "机构", match[1]
