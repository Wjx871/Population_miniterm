"""私库任务编排。并行阶段全部成功后才能交接，不持有文档、提示词或模型密钥。"""

from contextlib import contextmanager
from threading import Lock
from time import monotonic_ns


# 每一组角色可以并行，后续阶段必须等待当前组完整结束。两条流程通过人工采纳的图谱衔接。
PLANS = {
    "EXTRACTION": (("COORDINATOR",), ("DOCUMENT",), ("EXTRACTOR", "VERIFIER"), ("COORDINATOR",)),
    "QUESTION": (("COORDINATOR",), ("RETRIEVER",), ("VERIFIER",), ("ANSWER",)),
}


class AgentRun:
    def __init__(self, task):
        self.task = task
        self.steps = []
        self.start = monotonic_ns()
        self._lock = Lock()
        self._phases = iter(PLANS[task])
        self._ready = set(next(self._phases))
        self._active = set()

    @contextmanager
    def stage(self, role):
        with self._lock:
            if role not in self._ready:
                raise RuntimeError("角色重复执行或缺少前置步骤")
            self._ready.remove(role)
            self._active.add(role)
        start = monotonic_ns()
        # 相对同一次运行的时间，保留并发读者的实际交叠及不足一毫秒的本地步骤。
        step = dict(role=role, count=0, state="OK", startUs=(start - self.start) // 1000)
        # 异常交给调用方中止整个请求，失败的步骤不可触发交接或产生成功报告。
        yield step
        end = monotonic_ns()
        step["endUs"] = (end - self.start) // 1000
        step["elapsedMs"] = round((end - start) / 1_000_000)
        with self._lock:
            self.steps.append(step)
            self._active.remove(role)
            if not self._ready and not self._active:
                if role != "COORDINATOR" or step["state"] != "BLOCKED":
                    self._ready.update(next(self._phases, ()))

    def result(self):
        with self._lock:
            if self._active or self._ready:
                raise RuntimeError("任务未完整执行")
            duration = monotonic_ns() - self.start
            return dict(task=self.task, steps=list(self.steps),
                        elapsedMs=round(duration / 1_000_000), elapsedUs=duration // 1000)
