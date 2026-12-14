"""所有候选均来自合成材料，模型输出用普通字典模拟。"""

import pytest

from yixun_ai.private_candidates import heading, local_candidates, validate_candidate
from yixun_ai.private_extract import CHUNK_SIZE, extract
from yixun_ai.private_search import INTENTS


def chunk(text, section="户籍迁入", name="业务指南.md"):
    return dict(section=section, text=text, facts=[], name=name, ordinal=1, version=1)


def fact(quote, relation, obj, subject="户籍迁入"):
    return dict(subject=subject, relation=relation, object=obj, quote=quote)


def test_supplements_existing_index_without_duplicate_facts():
    data = """# 户籍迁入
受理机关为东城公安分局。
办事地点设在市民服务中心二楼综合窗口。
自受理之日起，五个工作日内办结。
申请人持居民身份证、户口簿到场办理。
申请人递交居住证明。"""
    chunks = extract("迁入指引.md", data.encode())
    assert len(chunks) == 5
    assert len(chunks[2]["facts"]) == 1
    assert not local_candidates(chunks[2])
    pairs = []
    for source in chunks:
        for item in local_candidates(source):
            assert set(item) == {"subject", "relation", "object", "quote"}
            assert item["subject"] == "户籍迁入" and item["quote"] == source["text"]
            assert validate_candidate(source, item) == item
            pairs.append((item["relation"], item["object"]))
            accepted = dict(source, facts=[item])
            assert not validate_candidate(accepted, item)
            assert item not in local_candidates(accepted)
    assert pairs == [("办理部门", "东城公安分局"), ("办理地点", "市民服务中心二楼综合窗口"),
                     ("需要材料", "居民身份证"), ("需要材料", "户口簿"), ("需要材料", "居住证明")]


CASES = [
    ("办理部门", "承办单位是东城派出所。", "东城派出所"),
    ("办理地点", "申请人可前往市民服务中心二楼办理。", "市民服务中心二楼"),
    ("办理时限", "受理时限为不超过十五个工作日。", "不超过十五个工作日"),
    ("需要材料", "申请人交验户口簿原件。", "户口簿原件"),
    ("需要材料", "请持居民身份证到户籍大厅办理。", "居民身份证"),
    ("要求", "前提条件是本人在本区稳定就业。", "本人在本区稳定就业"),
    ("适用对象", "申领对象为年满十八周岁的居民。", "年满十八周岁的居民"),
    ("申请时段", "申报时段为每年三月至五月。", "每年三月至五月"),
    ("可落入", "户口可以迁至单位集体户。", "单位集体户"),
]


def test_all_relations_have_a_grounded_example_and_no_role_substitution():
    assert set(INTENTS) == {r for r, _, _ in CASES}
    for relation, text, value in CASES:
        source = chunk(text, "第三条 · 户籍迁入指南")
        item = fact(text, relation, value)
        assert local_candidates(source) == [item]
        assert validate_candidate(source, item) == item
        for other in set(INTENTS) - {relation}:
            assert not validate_candidate(source, dict(item, relation=other))


@pytest.mark.parametrize("text,entity", [
    ("市公安局承担本事项的审核工作。", "市公安局"),
    ("该事项的受理与初审工作全部交由东城公安分局负责。", "东城公安分局"),
])
def test_model_can_identify_a_department_outside_the_fixed_patterns(text, entity):
    source = chunk(text)
    item = fact(text, "办理部门", entity)
    assert not local_candidates(source)
    assert validate_candidate(source, dict(item, score=.99)) == item
    assert not validate_candidate(source, dict(item, relation="办理地点"))
    assert not validate_candidate(source, dict(item, object=entity[1:]))
    assert not validate_candidate(source, dict(item, subject="户籍迁出"))


@pytest.mark.parametrize("relation,text,entity", [
    ("办理地点", "线下受理入口位于东城政务大厅。", "东城政务大厅"),
    ("需要材料", "现场核验时一并交回本人身份证。", "本人身份证"),
    ("办理时限", "正式受理后十个工作日即可办结。", "十个工作日"),
    ("申请时段", "市民可于每年三月份提交申请。", "每年三月份"),
    ("适用对象", "本市常住居民均可申请。", "本市常住居民"),
    ("可落入", "本人的户口可直接落至单位集体户。", "单位集体户"),
    ("要求", "受理此业务的前提是在本区连续就业六个月。", "在本区连续就业六个月"),
])
def test_model_spans_can_be_verified_against_cues_outside_exact_patterns(relation, text, entity):
    source = chunk(text)
    item = fact(text, relation, entity)
    assert not local_candidates(source)
    assert validate_candidate(source, item) == item
    assert not validate_candidate(source, dict(item, object=entity[:-1]))
    for other in set(INTENTS) - {relation}:
        assert not validate_candidate(source, dict(item, relation=other))


def test_incomplete_fragment_never_supplies_a_claim():
    source = dict(chunk("申请人递交居住证明。"), complete=False)
    assert not local_candidates(source)
    assert not validate_candidate(source, fact(source["text"], "需要材料", "居住证明"))


@pytest.mark.parametrize("section,name", [
    ("户籍迁入", "户籍迁入.md"), ("户籍迁入.pdf", "户籍迁入.pdf"),
    ("临" * 80, "临" * 90 + ".docx"), ("材料清单", "申请.md"), ("第一章", "申请.md"),
    ("户籍迁入和户籍迁出", "申请.md"), ("", "申请.md"),
])
def test_no_file_name_guessing_but_same_sentence_name_is_valid(section, name):
    source = chunk("受理机关为东城公安分局。", section, name)
    assert not heading(source)
    assert not local_candidates(source)
    assert not validate_candidate(source, fact(source["text"], "办理部门", "东城公安分局"))
    explicit = dict(source, text="户籍迁入受理机关为东城公安分局。")
    assert local_candidates(explicit) == [fact(explicit["text"], "办理部门", "东城公安分局")]


def test_multiple_matters_are_not_crossed():
    text = "户籍迁入由东城公安分局办理，户籍迁出由西城公安分局办理。"
    first = fact(text, "办理部门", "东城公安分局")
    second = fact(text, "办理部门", "西城公安分局", "户籍迁出")
    source = chunk(text, "户籍业务")
    assert local_candidates(source) == [first, second]
    assert not validate_candidate(source, dict(first, object=second["object"]))
    assert not validate_candidate(source, dict(second, subject=first["subject"]))
    assert not validate_candidate(source, dict(first, quote="户籍迁入由东城公安分局办理"))
    foreign = "市公安局负责户籍迁出的审核工作。"
    assert not validate_candidate(chunk(foreign), fact(foreign, "办理部门", "市公安局"))


@pytest.mark.parametrize("text", [
    "申请人递交身份证或户口簿任选其一。", "申请人递交身份证、户口簿二选一。",
    "申请人递交身份证、户口簿原件各一份。", "申请人递交身份证、户口簿中的一种。",
])
def test_choice_and_quantity_cannot_be_split(text):
    source = chunk(text)
    item = fact(text, "需要材料", text[len("申请人递交"):-1])
    assert local_candidates(source) == [item]
    assert validate_candidate(source, item) == item
    assert not validate_candidate(source, dict(item, object="身份证"))
    assert not validate_candidate(source, dict(item, object="户口簿"))


@pytest.mark.parametrize("text", [
    "无需递交身份证。", "申请人可递交身份证。", "不 再 要 求申请人递交身份证。",
    "申请人递交身份证，或递交居住证明。", "如果本人未到场，申请人递交身份证。",
    "申请人递交身份证，但特殊情况除外。", "委托办理时，申请人递交身份证。",
    "申请人递交身份证，任选其一。", "申请人递交身份证？", "申请人是否需要递交身份证。",
    "申请人递交身份证；未成年人除外。", "例如，申请人递交身份证。",
    "申请人递交身份证，户口簿二选一。", "申请人递交身份证复印件，三份。",
    "申请人递交身份证" + "甲" * (CHUNK_SIZE - len("申请人递交身份证")),
])
def test_unreliable_evidence_is_not_extracted_or_accepted(text):
    source = chunk(text)
    assert not local_candidates(source)
    assert not validate_candidate(source, fact(text, "需要材料", "身份证"))


def test_exact_quote_value_and_role_are_all_required():
    text = "受理机关为海港公安分局。办理时长为15个工作日。"
    source = chunk(text)
    item = fact("办理时长为15个工作日。", "办理时限", "15个工作日")
    assert validate_candidate(source, item) == item
    for invalid in (None, [], {}, dict(item, subject=None), dict(item, relation=[]),
                    dict(item, quote=text), dict(item, quote="15个工作日。"), dict(item, object="5个工作日"),
                    dict(item, object="15"), dict(item, object="十五个工作日"), dict(item, object="海港公安分局"),
                    dict(item, relation="收费标准"), dict(item, subject="该事项")):
        assert validate_candidate(source, invalid) is None


def test_condition_cannot_shed_quantity_modifiers_or_change_to_a_material():
    text = "前提条件为租金每月不少于1,500元。"
    source = chunk(text)
    assert local_candidates(source) == [fact(text, "要求", "租金每月不少于1,500元")]
    for target in ("1,500元", "500元", "租金每月", "租金每月不少于1"):
        assert not validate_candidate(source, fact(text, "要求", target))
        assert not validate_candidate(source, fact(text, "需要材料", target))


def test_clock_values_are_not_interpreted_as_field_separators():
    text = "申办时间为工作日09:00至11:30。"
    source = chunk(text)
    assert local_candidates(source) == [fact(text, "申请时段", "工作日09:00至11:30")]
    assert not validate_candidate(source, fact(text, "申请时段", "11:30"))
