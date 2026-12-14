from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

from pypdf import PageObject, PdfWriter, get_configuration
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
import pytest

from yixun_ai.private_extract import CHUNK_SIZE, MAX_BYTES, MAX_CHARS, MAX_CHUNKS, extract


def _triples(chunks):
    return {(f["subject"], f["relation"], f["object"]) for chunk in chunks for f in chunk["facts"]}


def test_qingdao_markdown_automatically_extracts_paths_from_body_only():
    path = Path(__file__).resolve().parents[2] / "src/main/resources/policy-knowledge/qingdao-household-reform-2023.md"
    content = path.read_bytes()
    chunks = extract("新文件.md", content)
    assert len(chunks) == 3
    assert sum(len(c["facts"]) for c in chunks) == 16
    assert all(f["quote"] in c["text"] and f["quote"] in content.decode()
               for c in chunks for f in c["facts"])
    assert all("sourceUrl" not in c["text"] for c in chunks)
    assert chunks[1]["section"] == "第二条第二项 · 租房落户"
    paths = _triples(chunks)
    assert {s for s, relation, obj in paths if relation == "要求" and obj == "居住登记"} == {"租房落户", "稳定就业落户"}
    assert ("稳定就业落户", "可落入", "单位集体户") in paths
    assert ("租房落户", "可落入", "租住房屋所在地的城镇社区集体户") in paths
    assert ("租房落户", "申请时段", "租赁期内") in paths
    assert ("近亲属产权房落户", "要求", "拟落户房屋未登记户口") in paths


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "gb18030", "utf-16"])
def test_unseen_document_heading_list_and_followup(encoding):
    text = """人才服务卡申领指南
一、申请条件
（一）具有本科及以上学历。
（二）在本市参加社会保险。
申请人应当提交以下材料：
- 毕业证明
- 本人身份证
办理时限：5个工作日。办理地点：东区服务大厅。
由人才服务中心受理。"""
    rows = extract("个人资料.TXT", text.encode(encoding))
    assert _triples(rows) == {("人才服务卡申领", relation, obj) for relation, obj in [
        ("要求", "具有本科及以上学历"), ("要求", "在本市参加社会保险"),
        ("需要材料", "毕业证明"), ("需要材料", "本人身份证"),
        ("办理部门", "人才服务中心"), ("办理时限", "5个工作日"), ("办理地点", "东区服务大厅")]}
    assert rows[0]["location"] == "第 3 行"


def test_multiple_subjects_and_mixed_fields_no_cross_contamination():
    rows = extract("事项.md", """## 户口迁出
适用对象：本地户籍人员。
申请人须提交身份证、户口簿和申请表，办结时限为3个工作日。
## 居住证续签
受理机构：社区服务中心。
申请人应提供居住证明或租赁合同。""".encode())
    assert _triples(rows) == {
        ("户口迁出", "适用对象", "本地户籍人员"), ("户口迁出", "需要材料", "身份证"),
        ("户口迁出", "需要材料", "户口簿"), ("户口迁出", "需要材料", "申请表"),
        ("户口迁出", "办理时限", "3个工作日"), ("居住证续签", "办理部门", "社区服务中心"),
        ("居住证续签", "需要材料", "居住证明或租赁合同"),
    }


@pytest.mark.parametrize("fragment", [
    "申请人无需提交原件。", "此事项免交租赁合同。", "不要求提供申请表。", "申请人无须提供房产证。",
    "监护人未要求补交证明。", "能否申请落入该家庭户？", "能否要求提交证明。", "今天天气晴朗。",
    "申请提交后进入等待审批状态。", "请按页面要求填写证件号码。", "具体办理要求以实际规定为准。",
])
def test_non_evidence_remains_searchable_without_fabricated_edges(fragment):
    rows = extract("材料.txt", fragment.encode())
    assert rows[0]["text"] == fragment
    assert not _triples(rows)


def test_negative_list_cancels_previous_material_field():
    rows = extract("申请.md", """# 居住证续签
**申请材料：**
1. 居住证明
申请人无需提供以下材料：
2. 租房合同""".encode())
    assert _triples(rows) == {("居住证续签", "需要材料", "居住证明")}


def test_long_sentence_not_converted_into_false_independent_claim():
    long_sentence = "不执行以下内容" + "例" * CHUNK_SIZE + "应提供密码。"
    rows = extract("长句.txt", long_sentence.encode())
    assert "".join(c["text"] for c in rows) == long_sentence
    assert not _triples(rows)
    assert all(len(c["text"]) <= CHUNK_SIZE for c in rows)


def _docx(body):
    output = BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", body)
    return output.getvalue()


def test_docx_paragraph_and_table_with_row_subject():
    def cell(value):
        return f"<w:tc><w:p><w:r><w:t>{value}</w:t></w:r></w:p></w:tc>"

    doc = _docx(f"""<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>补发证件</w:t></w:r></w:p>
    <w:p><w:r><w:t>申请人应</w:t></w:r><w:r><w:t>提交声明书。</w:t></w:r></w:p>
    <w:tbl>
    <w:tr>{cell("事项")}{cell("申请材料")}{cell("办理地点")}</w:tr>
    <w:tr>{cell("借阅证挂失")}{cell("学生证、申请表")}{cell("东馆一楼")}</w:tr>
    </w:tbl></w:body></w:document>""")
    rows = extract("test.DOCX", doc)
    assert rows[0]["location"] == "第 2 段"
    assert rows[-1]["location"] == "表 1 第 2 行"
    assert _triples(rows) == {("补发证件", "需要材料", "声明书"), ("借阅证挂失", "需要材料", "学生证"),
                              ("借阅证挂失", "需要材料", "申请表"), ("借阅证挂失", "办理地点", "东馆一楼")}


def _pdf(*, text=False, encrypted=False):
    writer = PdfWriter()
    writer.add_blank_page(width=300, height=200)
    if text:
        page = writer.add_blank_page(width=300, height=200)
        font = DictionaryObject({NameObject(k): NameObject(v) for k, v in {
            "/Type": "/Font", "/Subtype": "/Type1", "/BaseFont": "/Helvetica"}.items()})
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = DecodedStreamObject()
        stream.set_data(b"BT /F1 12 Tf 50 100 Td (New library notice) Tj ET")
        page[NameObject("/Contents")] = stream
    if encrypted:
        writer.encrypt("for-tests")
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def test_pdf_text_layer_page_and_scoped_limits():
    original = get_configuration()
    rows = extract("note.pdf", _pdf(text=True))
    assert rows[0]["location"] == "第 2 页"
    assert rows[0]["text"] == "New library notice"
    assert get_configuration() == original


def test_pdf_soft_line_breaks_preserve_evidence_and_heading(monkeypatch):
    body = "申请人须提交劳动合\n同、身份证。"
    monkeypatch.setattr(PageObject, "extract_text", lambda page: "人才落户\n" + body)
    rows = extract("文件.pdf", _pdf())
    assert _triples(rows) == {("人才落户", "需要材料", obj) for obj in ("劳动合同", "身份证")}
    assert all(f["quote"] == body for f in rows[0]["facts"])


@pytest.mark.parametrize("name,content,match", [
    ("隐私.pdf", _pdf(), "扫描件"), ("隐私.pdf", _pdf(encrypted=True), "加密"),
    ("隐私.pdf", b"not a pdf", "PDF"), ("隐私.docx", b"invalid", "失败"),
    ("隐私.docx", _docx('<!DOCTYPE root [<!ENTITY fake "x">]><root/>'), "不受支持"),
    ("隐私.txt", b"a\0b", "不可读"), ("隐私.txt", b"  ", "没有"),
    ("隐私.pdf", b"123" * (MAX_BYTES // 3 + 1), "5 MB"),
    ("隐私.md", b"a" * (MAX_CHARS + 1), "拆分"),
    ("隐私.txt", b"a\n" * (MAX_CHUNKS + 1), "拆分"),
], ids=lambda p: str(len(p)) if isinstance(p, bytes) else p)
def test_bad_inputs_are_rejected_without_file_details(name, content, match):
    with pytest.raises(ValueError, match=match) as exc:
        extract(name, content)
    assert "隐私" not in str(exc.value)


def test_pdf_symbol_font_is_a_boundary_not_a_continuation(monkeypatch):
    body = "工作安排\no 要求基本功能\nn 如有特殊情况，需提前告知\nn 第12周周六晚上，需要进行系统展示"
    monkeypatch.setattr(PageObject, "extract_text", lambda page: body)
    rows = extract("安排.pdf", _pdf())
    assert len(rows) == 4 and all(row["location"] == "第 1 页" for row in rows)
    assert rows[-2]["text"] == "如有特殊情况，需提前告知"
    assert not _triples(rows)
