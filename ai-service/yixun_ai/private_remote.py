"""私库的可选远程检索协议。调用方负责授权与选择片段，会话不保存文档或向量。"""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from threading import BoundedSemaphore
from time import monotonic
from urllib.parse import urlsplit

import httpx

from .remote_retrieval import RemotePolicyRetrieval, RemoteRetrievalError


MAX_BATCH = 16
MAX_EMBEDDED = 65  # 每次查询最多 64 个候选及 1 个问题
QUERY_BUDGET = 6.0
_MAX_RESPONSE = 2 * 1024**2
# httpx 的读超时按单次接收计算。限制总等待时间及在途请求数，不排队积压私有正文。
_WORKERS = ThreadPoolExecutor(max_workers=3, thread_name_prefix="private-retrieval")
_SLOTS = BoundedSemaphore(3)


class PrivateRemote:
    def __init__(self, url, key, embedding_model, rerank_model="", *, transport=None):
        if (not all(isinstance(s, str) and s.strip() == s for s in (url, key, embedding_model, rerank_model))
                or not embedding_model or not key or not key.isascii() or not key.isprintable()
                or " " in key or "\\" in url or any(ch.isspace() for ch in url)):
            raise ValueError("Invalid private retrieval configuration")
        try:
            endpoint = urlsplit(url)
            if (endpoint.scheme != "https" or not endpoint.hostname or endpoint.username is not None
                    or endpoint.port == 0 or "?" in url or "#" in url):
                raise ValueError
            self._url = str(httpx.URL(url)).rstrip("/")
            self.host = endpoint.hostname
        except (ValueError, httpx.InvalidURL):
            raise ValueError("Invalid private retrieval endpoint") from None
        self._key = key
        self._transport = transport
        self.embedding_model = embedding_model
        self.rerank_model = rerank_model
        self.fingerprint = sha256(f"{self._url}\n{embedding_model}".encode()).hexdigest()
        # 用户确认的接收方还包含重排模型。此标识不含密钥，与只依赖向量模型的缓存分开。
        provider = json.dumps([self._url, embedding_model, rerank_model], separators=(",", ":"))
        self.provider_id = sha256(provider.encode()).hexdigest()

    def session(self):
        return _Session(self)

    @property
    def supports_extraction(self):
        return self._url == "https://api.siliconflow.cn/v1"

    def extract_json(self, payload):
        # 只与显式授权的同一接收方通信。复用超时、并发、响应上限、禁重定向和错误脱敏。
        if not self.supports_extraction:
            raise RemoteRetrievalError("UNSUPPORTED_EXTRACTION_PROVIDER")
        return _Session(self, budget=15)._request("chat/completions", payload)


class _Session(RemotePolicyRetrieval):
    """只复用公开客户端的协议校验，不构建公共政策索引。每次检索创建独立会话。"""

    def __init__(self, config, *, budget=None):
        self._config = config
        self.embedding_model = config.embedding_model
        self.rerank_model = config.rerank_model
        self._deadline = monotonic() + (QUERY_BUDGET if budget is None else budget)
        self._embedded = self._ranked = 0
        self._dimension = None
        self.texts = {}

    def _remaining(self):
        seconds = self._deadline - monotonic()
        if seconds <= 0:
            raise RemoteRetrievalError("RETRIEVAL_TIMEOUT")
        return seconds

    def _send(self, route, payload):
        config = self._config
        headers = {"Authorization": f"Bearer {config._key}", "Accept-Encoding": "identity"}
        with httpx.Client(transport=config._transport, trust_env=False, follow_redirects=False) as client:
            with client.stream("POST", f"{config._url}/{route}", json=payload, headers=headers,
                               timeout=self._remaining()) as response:
                response.raise_for_status()
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise RemoteRetrievalError("RETRIEVAL_RESPONSE_INVALID")
                body = bytearray()
                for part in response.iter_bytes():
                    self._remaining()
                    if len(body) + len(part) > _MAX_RESPONSE:
                        raise RemoteRetrievalError("RETRIEVAL_RESPONSE_INVALID")
                    body.extend(part)
                return json.loads(body)

    def _request(self, route, payload):
        self._remaining()
        if not _SLOTS.acquire(blocking=False):
            raise RemoteRetrievalError("RETRIEVAL_BUSY")
        try:
            job = _WORKERS.submit(self._send, route, payload)
        except RuntimeError:
            _SLOTS.release()
            raise RemoteRetrievalError("RETRIEVAL_BUSY") from None
        job.add_done_callback(lambda _: _SLOTS.release())
        try:
            result = job.result(timeout=self._remaining())
            self._remaining()
            return result
        except (TimeoutError, httpx.TimeoutException):
            raise RemoteRetrievalError("RETRIEVAL_TIMEOUT") from None
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, RecursionError, OSError):
            raise RemoteRetrievalError(f"{route.upper()}_UNAVAILABLE") from None

    @staticmethod
    def _validate(texts):
        if (not isinstance(texts, list) or not 1 <= len(texts) <= MAX_BATCH
                or not all(isinstance(t, str) and t.strip() and len(t) <= 2048 for t in texts)):
            raise RemoteRetrievalError("RETRIEVAL_BATCH_INVALID")

    def embed(self, texts: list[str]) -> list[tuple[float, ...]]:
        self._validate(texts)
        self._embedded += len(texts)
        if self._embedded > MAX_EMBEDDED:
            raise RemoteRetrievalError("RETRIEVAL_BATCH_LIMIT")
        vectors = self._embed(texts)
        self._dimension = self._dimension or len(vectors[0])
        if any(len(v) != self._dimension for v in vectors):
            raise RemoteRetrievalError("EMBEDDING_DIMENSION_MISMATCH")
        self._remaining()
        return vectors

    def rerank(self, question: str, texts: list[str]) -> list[float]:
        self._validate(texts)
        self._ranked += len(texts)
        if self._ranked > MAX_BATCH:
            raise RemoteRetrievalError("RETRIEVAL_BATCH_LIMIT")
        if not isinstance(question, str) or not question.strip() or len(question) > 500:
            raise RemoteRetrievalError("RERANK_NOT_APPLICABLE")
        self.texts = dict(enumerate(texts))
        try:
            scores = super().rerank(question, list(self.texts))
            self._remaining()
            return [float(scores[i]) for i in self.texts]
        finally:
            self.texts.clear()
