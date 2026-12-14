"""双智能体报告仅绑定到同一账号、已发布版本下的完整片段。测试只写临时私库。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest

from yixun_ai.private_library import Conflict, Library, MissingDocument


TEXT = """## 青年落户
申请人须提交毕业证。
请携本人学位证和合同原件访问服务站。
居民身份证号见下表。
办事地点设在新城大厅。"""
FACT = dict(subject="青年落户", relation="需要材料", object="学位证", origin="MODEL",
            ordinal=2, quote="请携本人学位证和合同原件访问服务站。")
REPORT = dict(ordinal=2, agreed=1, agentRun={"task": "EXTRACTION"}, outcomes=[{"quote": FACT["quote"]}])


def upload(store, doc=None, text=TEXT):
    meta = store.submit(7, "政策.md", text.encode(), doc)
    store.pool.submit(lambda: None).result(timeout=10)
    assert store.documents(7)[0]["status"] == "READY"
    return meta["id"]


def test_restart_and_recheck_preserve_decisions_and_only_latest_report_per_segment(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        assert len(store.review_state(7, doc, 1)) == 2
        assert not store.review_state(7, doc, 1, with_audits=True)[2]
        other = store.record_collaboration(7, doc, 1, 4, [], dict(ordinal=4, outcomes=[]))
        assert other["added"] == 0
        saved = store.record_collaboration(7, doc, 1, 2, [FACT, FACT, dict(FACT, object="伪造证明")],
                                           dict(REPORT, added=99))
        assert saved == dict(REPORT, added=1)
        assert store.documents(7)[0]["relationCount"] == 1
    with closing(Library(tmp_path)) as store:
        chunks, (item,), reports = store.review_state(7, doc, 1, with_audits=True)
        assert reports == [saved, other]
        assert not chunks[1]["facts"] and item["status"] == "PENDING"
        rejected = store.decide(7, doc, 1, [item["id"]], "REJECT")
        repeated = store.record_collaboration(7, doc, 1, 2, [FACT], dict(REPORT, elapsedMs=103))
        assert repeated["added"] == 0
        assert store.review_state(7, doc, 1, with_audits=True)[1:] == (rejected, [repeated, other])


def test_scope_validation_and_report_write_rollback(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        saved = store.record_collaboration(7, doc, 1, 2, [], dict(ordinal=2, outcomes=[]))
        with pytest.raises(MissingDocument):
            store.review_state(8, doc, 1, with_audits=True)
        with pytest.raises(MissingDocument):
            store.record_collaboration(8, doc, 1, 2, [FACT], REPORT)
        for ordinal in (3, 9, True):
            with pytest.raises(Conflict):
                store.record_collaboration(7, doc, 1, ordinal, [], dict(ordinal=ordinal))
        for additions, report in (([FACT], dict(REPORT, ordinal=4)), ([FACT, dict(FACT, ordinal=4)], REPORT),
                                  ([dict(FACT, origin="LOCAL")], REPORT), ([FACT], dict(REPORT, value=float("nan")))):
            with pytest.raises(Conflict):
                store.record_collaboration(7, doc, 1, 2, additions, report)
        assert store.review_state(7, doc, 1, with_audits=True)[1:] == ([], [saved])
        upload(store, doc, "## 青年落户\n" + "甲" * 600 + FACT["quote"])
        for ordinal in (1, 2):
            with pytest.raises(Conflict):
                store.record_collaboration(7, doc, 2, ordinal, [], dict(ordinal=ordinal))


def test_cascade_on_successful_replacement_and_delete_but_not_failed_replacement(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        saved = store.record_collaboration(7, doc, 1, 2, [FACT], REPORT)
        store.submit(7, "无效.pdf", b"invalid", doc)
        store.pool.submit(lambda: None).result(timeout=10)
        assert store.documents(7)[0]["status"] == "FAILED"
        assert store.review_state(7, doc, 1, with_audits=True)[2] == [saved]
        upload(store, doc, TEXT + "\n新版。")
        with pytest.raises(Conflict):
            store.record_collaboration(7, doc, 1, 2, [FACT], REPORT)
        assert store.review_state(7, doc, 2, with_audits=True)[1:] == ([], [])
        store.record_collaboration(7, doc, 2, 2, [FACT], REPORT)
        store.delete(7, doc)
        with pytest.raises(MissingDocument):
            store.record_collaboration(7, doc, 2, 2, [FACT], REPORT)
        with store.db() as db:
            assert db.execute("SELECT count(*) FROM segment_audit").fetchone()[0] == 0


def test_concurrent_runs_only_count_one_actual_addition(tmp_path):
    with closing(Library(tmp_path)) as store, ThreadPoolExecutor(2) as workers:
        doc = upload(store)
        jobs = [workers.submit(store.record_collaboration, 7, doc, 1, 2, [FACT], REPORT) for _ in range(2)]
        assert sorted(job.result(timeout=10)["added"] for job in jobs) == [0, 1]
        _, items, audits = store.review_state(7, doc, 1, with_audits=True)
        assert len(items) == len(audits) == 1
        assert audits[0]["added"] == 0


def test_upgrade_keeps_original_local_decision_on_remote_agreement(tmp_path):
    with closing(Library(tmp_path)) as store:
        doc = upload(store)
        item, = store.suggestions(7, doc, 1, [dict(FACT, origin="LOCAL")])
        accepted = store.decide(7, doc, 1, [item["id"]], "ACCEPT")
        # 仅在临时库模拟升级前尚无报告的结构。
        with store.db(True) as db:
            db.execute("DROP TABLE segment_audit")
    with closing(Library(tmp_path)) as store:
        assert store.review_state(7, doc, 1, with_audits=True)[1:] == (accepted, [])
        saved = store.record_collaboration(7, doc, 1, 2, [FACT], REPORT)
        assert saved["added"] == 0
        assert store.review_state(7, doc, 1, with_audits=True)[1:] == (accepted, [saved])
