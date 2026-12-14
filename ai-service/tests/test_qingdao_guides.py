"""青岛政务网指南在公共检索和自选导入两条路径上的回归用例。"""

from datetime import date

import pytest

from yixun_ai.app import DEFAULT_KNOWLEDGE
from yixun_ai.knowledge import KnowledgeIndex
from yixun_ai.models import PolicyQuery
from yixun_ai.private_extract import extract
from yixun_ai.rag import RagPipeline


TODAY = date(2026, 12, 14)


@pytest.fixture(scope="module")
def pipeline():
    return RagPipeline(KnowledgeIndex(DEFAULT_KNOWLEDGE))


@pytest.mark.parametrize("question,guide,fragment", [
    ("青岛租房落户需要准备哪些材料？", "rental-2024", "房屋租赁登记备案凭证"),
    ("青岛租房落户到近亲属家庭户还需要补充什么？", "rental-2024", "签字捺印"),
    ("青岛车库能落户吗？", "property-2023", "车库"),
    ("在青岛亲属的产权房落户需要什么材料？", "property-2023", "购房合同和发票"),
    ("青岛投资创业落户怎么办？", "property-2023", "营业执照"),
    ("在青岛因工作调动迁到单位集体户需要什么材料？", "transfer-2024", "单位所在地户籍派出所"),
    ("青岛大学生入学迁户口需要哪些材料？", "transfer-2024", "录取通知书"),
    ("青岛夫妻投靠落户要带什么？", "transfer-2024", "结婚证"),
    ("青岛父母投靠成年子女有年龄限制吗？", "transfer-2024", "父母没有年龄限制"),
    ("青岛子女投靠父母如何办理？", "transfer-2024", "抚养关系"),
    ("在青岛办理新生儿出生登记能跨省通办吗？", "transfer-2024", "其他监护人"),
    ("青岛流动人口包括哪些人？", "residence-2023", "胶州"),
    ("青岛居住证收费吗？", "residence-2023", "不收费"),
    ("青岛居住登记需要什么材料？", "residence-2023", "本人身份证"),
    ("青岛搬家后如何变更居住登记？", "residence-2023", "3个工作日内重新申报"),
    ("我在青岛住酒店，是否需要申报居住登记？", "residence-2023", "酒店"),
    ("青岛申领居住证的条件是什么？", "residence-2023", "预计居住至少半年"),
    ("青岛居住证可以找人代办吗？", "residence-2023", "监护人或近亲属"),
    ("青岛房屋出租人对流动人口要怎么报告？", "residence-2023", "24小时"),
    ("青岛居民身份证有效期多久？", "idcard-2025", "46周岁"),
    ("青岛身份证到期可以提前多久办理？", "idcard-2025", "六个月"),
    ("青岛省外户籍首次申领身份证要什么材料？", "idcard-2025", "监护人身份证"),
    ("青岛临时身份证需要带哪些材料？", "temp-idcard-2024", "居民身份证领取凭证"),
    ("青岛身份证丢了怎么补办？", "lost-idcard-2026", "40元"),
    ("青岛电子居住证如何申领？", "online-application-2024", "居住证首次申领"),
    ("青岛如何出示电子居住证？", "online-display-2024", "我的证照"),
])
def test_retrieval_only_returns_direct_official_evidence(pipeline, question, guide, fragment):
    result = pipeline.query(PolicyQuery(question=question), "test", TODAY)
    citation, = result.citations
    assert citation.logicalPath == "qingdao-guide-" + guide
    assert citation.sourceUrl.startswith("https://www.qingdao.gov.cn/")
    assert citation.sourceType == "OFFICIAL_POLICY"
    assert citation.regionCodes == ["370200"]
    assert fragment in citation.excerpt and fragment in result.answer


@pytest.mark.parametrize("question,options", [
    ("青岛稳定就业落户需要什么材料？", {}),
    ("青岛居住证办理需要多久？", {}),
    ("青岛租房落户需要什么材料？", {"retrievalMode": "GRAPH_RAG"}),
    ("潍坊申请临时身份证去哪里？", {}),
    ("青岛身份证丢失补领多少钱？", {"asOf": "2026-05-25"}),
    ("青岛居住登记去哪里办理？", {"asOf": "2023-12-07"}),
    ("青岛居住登记去哪里办理？", {"asOf": "2028-12-08"}),
])
def test_uncovered_guides_do_not_fall_back_to_unrelated_clauses(pipeline, question, options):
    result = pipeline.query(PolicyQuery(question=question, **options), "test", date(2028, 12, 10))
    assert result.evidenceStatus == "INSUFFICIENT" and not result.citations and not result.graphPaths


def test_guides_intact_for_public_citations_and_private_import(pipeline):
    documents = sorted(DEFAULT_KNOWLEDGE.glob("qingdao-guide-*.md"))
    assert documents
    for document in documents:
        rows = [c for c in pipeline.index.chunks if c.logical_path == document.stem]
        assert rows and all(c.guide_topic and len(c.content) <= 260 for c in rows)
        segments = extract(document.name, document.read_bytes())
        assert len(segments) == len(rows)
        facts = [f for chunk in segments for f in chunk["facts"]]
        assert facts and all(any(f["quote"] in row.content for row in rows) for f in facts)
        if rows[0].guide_topic == "rental":
            # 近亲属家庭户的补充材料不可变成所有租户的共同要求。
            assert {f["subject"] for f in facts if f["object"] == "户主身份证"} == {"租房落户至近亲属家庭户"}
