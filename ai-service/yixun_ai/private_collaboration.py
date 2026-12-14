"""原文双读。两条支路互不可见，由本地调度器逐条对照完整证据。"""

from concurrent.futures import ThreadPoolExecutor
from threading import BoundedSemaphore

from .private_agents import AgentRun
from .private_candidates import grounded_facts, heading
from .private_library import Conflict, now
from .private_model import collaboration_provider, propose, verify
from .remote_retrieval import RemoteRetrievalError


# HTTP 自有并发池。单独限制协作任务，避免两个等待网络的线程占用 HTTP 执行槽。
_PAIR = BoundedSemaphore(1)
_VARIABLE = {"办理部门", "办理地点", "办理时限", "申请时段"}


def _read(run, role, reader, remote, source):
    with run.stage(role) as step:
        facts, count = reader(remote, source)
        supported, stats = grounded_facts(source, facts, count)
        step.update(stats)
        if not supported:
            step["state"] = "EMPTY"
        return supported


def _pair(run, remote, source):
    if not _PAIR.acquire(blocking=False):
        raise Conflict("已有片段正在双向核验，请稍后重试。")
    try:
        with ThreadPoolExecutor(max_workers=2, thread_name_prefix="private-reader") as pool:
            a = pool.submit(_read, run, "EXTRACTOR", propose, remote, source)
            b = pool.submit(_read, run, "VERIFIER", verify, remote, source)
            return a.result(), b.result()
    except RemoteRetrievalError:
        raise Conflict("双向核验未完成，本次结果未保存。请稍后重试。") from None
    finally:
        _PAIR.release()


def _compare(extracted, verified):
    # 对象相同但引文不同，也不等价于两方同时举证同一句。多项并列材料不判为冲突。
    for key, fact in {**extracted, **verified}.items():
        other = verified if key in extracted else extracted
        if key in other:
            verdict = "AGREED"
        elif any(k[:3] == key[:3] for k in other):
            verdict = "QUOTE_DIFF"
        elif key[1] in _VARIABLE and any(k[:2] == key[:2] for k in other):
            verdict = "VALUE_DIFF"
        else:
            verdict = "ONE_SIDED"
        yield dict(fact, verdict=verdict, extracted=key in extracted, verified=key in verified)


def run_pair(library, owner, identifier, version, ordinal, provider_id):
    run = AgentRun("EXTRACTION")
    with run.stage("COORDINATOR") as step:
        remote = library.remote_loader(library.path.parent)
        info = collaboration_provider(remote)
        if not info or info["providerId"] != provider_id:
            raise Conflict("核验配置已变化，请刷新后重新确认。")
        step["count"] = 2
    with run.stage("DOCUMENT") as step:
        chunks = library.review_source(owner, identifier, version)
        part = next((c for c in chunks if c["ordinal"] == ordinal and c["complete"]), None)
        if not part:
            raise Conflict("请选择有完整原文的可见片段。")
        # 不把身份、文档名、图中已有事实、审核历史或另一方结果交给任一角色。
        source = dict(section=heading(part), text=part["text"], complete=True, facts=[])
        step["count"] = 1
    extracted, verified = _pair(run, remote, source)
    with run.stage("COORDINATOR") as step:
        outcomes = list(_compare(extracted, verified))
        additions = [dict(fact, origin="MODEL", ordinal=ordinal)
                     for k, fact in extracted.items() if k in verified]
        step["count"] = len(additions)
        if not additions:
            step["state"] = "EMPTY"
    report = dict(ordinal=ordinal, checkedAt=now(), host=info["host"], model=info["model"],
                  agreed=len(additions), outcomes=outcomes, agentRun=run.result())
    return library.record_collaboration(owner, identifier, version, ordinal, additions, report)
