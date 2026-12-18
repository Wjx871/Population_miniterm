"""私库单进程任务队列。待处理原件、已发布原件和两类索引均归属同一账号。"""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from uuid import uuid4
import zlib

from . import private_review as review
from .private_config import configured_remote
from .private_dense import DenseRanker, SCHEMA as DENSE_SCHEMA
from .private_extract import CHUNK_SIZE
from .private_neo4j import PrivateGraphError, digest
from .private_review import Conflict
from .private_search import _safe, build_vectors, overview, search

SCHEMA = """
CREATE TABLE IF NOT EXISTS document (
    id TEXT PRIMARY KEY, owner INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0,
    name TEXT, content BLOB, digest TEXT, stage TEXT NOT NULL, error TEXT,
    pending_name TEXT, pending_content BLOB, pending_digest TEXT, job TEXT,
    chunks INTEGER NOT NULL DEFAULT 0, relations INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS by_owner ON document(owner, updated DESC);
CREATE TABLE IF NOT EXISTS retired (
    owner INTEGER, document TEXT, job TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS segment (
    document TEXT REFERENCES document(id) ON DELETE CASCADE,
    ordinal INTEGER, section TEXT, location TEXT, body TEXT, vector BLOB,
    PRIMARY KEY(document, ordinal)
);
CREATE TABLE IF NOT EXISTS edge (
    document TEXT, ordinal INTEGER, subject TEXT, relation TEXT, target TEXT, quote TEXT,
    FOREIGN KEY(document, ordinal) REFERENCES segment(document, ordinal) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS by_segment ON edge(document, ordinal);
"""
META = """id, coalesce(name,pending_name) name, version, stage status, error,
          pending_name pendingName, chunks chunkCount, relations relationCount, updated updatedAt,
          length(coalesce(content,pending_content)) size"""
IN_PROGRESS = ("QUEUED", "PARSING", "INDEXING")


class MissingDocument(Exception):
    pass


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def parse_file(name, data):
    # 单独进程限制解析时间并隔离异常文件，命令行和日志不含文档与凭证。
    env = {"PYTHONUTF8": "1"}
    if sys.platform == "win32":
        # Windows 加载系统 DLL 需要 SystemRoot，不把父进程的业务密钥带给解析器。
        env["SystemRoot"] = os.environ["SystemRoot"]
    result = subprocess.run([sys.executable, "-B", "-m", "yixun_ai.private_parser"],
                            cwd=Path(__file__).resolve().parents[1], env=env,
                            input=name.encode() + b"\n" + data, timeout=35,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise ValueError("无法解析此文件，请检查文件内容或转换为纯文本。")
    response = json.loads(result.stdout)
    if "error" in response:
        raise ValueError(response["error"])
    return response["chunks"]


class Library:
    def __init__(self, directory: Path, graph=None, *, remote_loader=None):
        self.graph = graph
        self.remote_loader = configured_remote if remote_loader is None else remote_loader
        directory.mkdir(mode=0o700, exist_ok=True, parents=True)
        self.path = directory / "library.sqlite3"
        self.path.touch(mode=0o600, exist_ok=True)
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="document-index")
        with self.db() as db:
            db.executescript(SCHEMA + DENSE_SCHEMA + review.SCHEMA)
            columns = {row[1] for row in db.execute("PRAGMA table_info(document)")}
            if "snapshot" not in columns:
                db.execute("ALTER TABLE document ADD COLUMN snapshot TEXT")
            if "edge_revision" not in columns:
                db.execute("ALTER TABLE document ADD COLUMN edge_revision INTEGER NOT NULL DEFAULT 0")
            # 单进程重启后，未提交审核指针的旧快照仍在 retired 中，允许清理。
            db.execute("DELETE FROM review_stage")
            jobs = db.execute("SELECT id,job FROM document WHERE stage IN ('QUEUED','PARSING','INDEXING')").fetchall()
        if self.graph:
            self.pool.submit(self._cleanup)
        for row in jobs:
            self.pool.submit(self._process, row["id"], row["job"])

    def close(self):
        self.pool.shutdown(wait=True, cancel_futures=True)

    @contextmanager
    def db(self, write=False):
        db = sqlite3.connect(self.path, timeout=6)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA secure_delete=ON")
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        finally:
            db.close()

    @staticmethod
    def _one(db, owner, identifier):
        row = db.execute(f"SELECT {META} FROM document WHERE owner=? AND id=?", (owner, identifier)).fetchone()
        if not row:
            raise MissingDocument()
        return dict(row)

    def documents(self, owner):
        with self.db() as db:
            rows = db.execute(f"SELECT {META} FROM document WHERE owner=? ORDER BY updated DESC", (owner,))
            return [dict(row) for row in rows]

    def submit(self, owner, name, data, identifier=None):
        digest, job = sha256(data).hexdigest(), uuid4().hex
        with self.db(True) as db:
            if identifier and self._one(db, owner, identifier)["status"] in IN_PROGRESS:
                raise Conflict("文档还在处理中，请等待本次入库完成。")
            duplicate = db.execute("""SELECT id FROM document WHERE owner=? AND
                                    (digest=? OR (pending_digest=? AND (id<>? OR stage<>'FAILED')))""",
                                   (owner, digest, digest, identifier or "")).fetchone()
            if duplicate:
                raise Conflict("这份内容已存在，请直接选择原文件，或在失败记录上重试。")
            # 同时约束失败原件、等待任务和已发布文档，避免队列无限积压。
            usage = db.execute("""SELECT count(*),coalesce(sum(coalesce(length(content),0) +
                               CASE WHEN id=? THEN 0 ELSE coalesce(length(pending_content),0) END),0)
                               FROM document WHERE owner=?""", (identifier or "", owner)).fetchone()
            if (not identifier and usage[0] >= 100) or usage[1] + len(data) > 100 * 1024**2:
                raise Conflict("每个账号最多保存 100 份文档、共 100 MB，请先清理不再需要的文件。")
            if not identifier:
                identifier = uuid4().hex
                db.execute("INSERT INTO document(id,owner,stage,updated) VALUES(?,?,'QUEUED',?)",
                           (identifier, owner, now()))
            db.execute("""UPDATE document SET pending_name=?,pending_content=?,pending_digest=?,job=?,
                          stage='QUEUED',error=NULL,updated=? WHERE id=? AND owner=?""",
                       (name, data, digest, job, now(), identifier, owner))
            meta = self._one(db, owner, identifier)
        self.pool.submit(self._process, identifier, job)
        return meta

    def retry(self, owner, identifier):
        job = uuid4().hex
        with self.db(True) as db:
            if self._one(db, owner, identifier)["status"] != "FAILED":
                raise Conflict("只有入库失败的文档可以重试。")
            db.execute("UPDATE document SET job=?,stage='QUEUED',error=NULL,updated=? WHERE id=? AND owner=?",
                       (job, now(), identifier, owner))
            meta = self._one(db, owner, identifier)
        self.pool.submit(self._process, identifier, job)
        return meta

    def _cleanup(self):
        # 先撤掉可见指针，再清理图快照。服务中断时保留清理记录，重启可重试。
        with self.db() as db:
            pending = db.execute("""SELECT owner,document,job FROM retired
                                    WHERE job NOT IN (SELECT job FROM review_stage)""").fetchall()
        for row in pending:
            try:
                self.graph.remove(*row)
            except PrivateGraphError:
                break
            with self.db(True) as db:
                db.execute("DELETE FROM retired WHERE job=?", (row["job"],))

    def _process(self, identifier, job):
        try:
            with self.db(True) as db:
                row = db.execute("SELECT owner,pending_name,pending_content FROM document WHERE id=? AND job=?",
                                 (identifier, job)).fetchone()
                if not row:
                    return
                db.execute("UPDATE document SET stage='PARSING' WHERE id=? AND job=?", (identifier, job))
            try:
                chunks = parse_file(row["pending_name"], row["pending_content"])
            except ValueError as exc:
                return self._fail(identifier, job, str(exc))
            if not chunks:
                return self._fail(identifier, job, "未找到可读取的文字，请更换文件。")
            with self.db(True) as db:
                if not db.execute("UPDATE document SET stage='INDEXING' WHERE id=? AND job=?",
                                  (identifier, job)).rowcount:
                    return
            vectors = build_vectors(chunks)
            segments, edges = [], []
            for n, (c, vector) in enumerate(zip(chunks, vectors, strict=True), 1):
                encoded = json.dumps(vector, ensure_ascii=False, separators=(",", ":")).encode()
                segments.append((identifier, n, c["section"], c["location"], c["text"], zlib.compress(encoded)))
                for f in c["facts"]:
                    if f["quote"] and f["quote"] in c["text"]:
                        edges.append((identifier, n, f["subject"], f["relation"], f["object"], f["quote"]))
            owner = row["owner"]
            if self.graph:
                # 先登记待清理的候选版本。只有原件和两个索引同时提交才能转为可读。
                with self.db(True) as db:
                    db.execute("INSERT OR IGNORE INTO retired VALUES(?,?,?)", (owner, identifier, job))
                if self.graph.publish(owner, identifier, job, chunks) != len(edges):
                    raise PrivateGraphError()
            # 同一事务内切换原件、向量和图。任务执行期间删除、取消或换版后不得复活旧数据。
            with self.db(True) as db:
                total = db.execute("SELECT coalesce(sum(chunks),0) FROM document WHERE owner=? AND id<>?",
                                   (owner, identifier)).fetchone()[0]
                if total + len(segments) > 1200:
                    db.execute("UPDATE document SET stage='FAILED',job=NULL,error=? WHERE id=? AND job=?",
                               ("已超出账号的 1200 个片段容量，请移除旧文档后重试。", identifier, job))
                    return
                db.execute("""INSERT OR IGNORE INTO retired SELECT owner,id,snapshot FROM document
                              WHERE id=? AND job=? AND snapshot IS NOT NULL""", (identifier, job))
                if not db.execute("""UPDATE document SET name=pending_name,content=pending_content,
                        digest=pending_digest,version=version+1,stage='READY',job=NULL,
                        pending_name=NULL,pending_content=NULL,pending_digest=NULL,
                        snapshot=?,chunks=?,relations=?,updated=? WHERE id=? AND job=?""",
                        (job if self.graph else None, len(segments), len(edges), now(), identifier, job)).rowcount:
                    return
                db.execute("DELETE FROM retired WHERE job=?", (job,))
                db.execute("DELETE FROM segment WHERE document=?", (identifier,))
                db.executemany("INSERT INTO segment VALUES(?,?,?,?,?,?)", segments)
                db.executemany("INSERT INTO edge VALUES(?,?,?,?,?,?)", edges)
        except PrivateGraphError:
            self._fail(identifier, job, "图索引写入失败，请检查图服务后重试。")
        except subprocess.TimeoutExpired:
            self._fail(identifier, job, "解析超时，请拆分文件后重新上传。")
        except Exception:
            self._fail(identifier, job, "索引未能完成，请重试或更换文件。")

        finally:
            if self.graph:
                self._cleanup()

    def _fail(self, identifier, job, message):
        with self.db(True) as db:
            db.execute("UPDATE document SET stage='FAILED',job=NULL,error=?,updated=? WHERE id=? AND job=?",
                       (message[:140], now(), identifier, job))

    def delete(self, owner, identifier):
        with self.db(True) as db:
            db.execute("""INSERT OR IGNORE INTO retired SELECT owner,id,snapshot FROM document
                          WHERE owner=? AND id=? AND snapshot IS NOT NULL""", (owner, identifier))
            if not db.execute("DELETE FROM document WHERE id=? AND owner=?", (identifier, owner)).rowcount:
                raise MissingDocument()

        if self.graph:
            self.pool.submit(self._cleanup)

    def download(self, owner, identifier):
        with self.db() as db:
            row = db.execute("SELECT name,content FROM document WHERE id=? AND owner=? AND version>0",
                             (identifier, owner)).fetchone()
            if not row:
                raise MissingDocument()
            return row["name"], row["content"]

    def _verify_version(self, db, owner, identifier, version):
        if type(owner) is not int or not 0 < owner < 2**63:
            raise MissingDocument()
        meta = self._one(db, owner, identifier)
        if type(version) is not int or version < 1 or version != meta["version"]:
            raise Conflict("文档已更新，请重新选择版本。")

    def _review_chunks(self, db, owner, identifier, version):
        self._verify_version(db, owner, identifier, version)
        chunks = self._chunks(db, "d.owner=? AND d.id=?", (owner, identifier))
        # 必须在过滤敏感段之前判断连续长句，不能把隐藏段的后半句当作完整条件。
        previous_cut = None
        for c in chunks.values():
            cut = len(c["text"]) >= CHUNK_SIZE and not c["text"].endswith(tuple("。；！？;"))
            c["complete"] = not cut and previous_cut != c["location"]
            previous_cut = c["location"] if cut else None
        return list(chunks.values())

    @staticmethod
    def _visible(chunks):
        keys = ("documentId", "name", "version", "ordinal", "section", "location", "text", "facts", "complete")
        return [{k: c[k] for k in keys} for c in chunks if _safe(c)]

    def review_source(self, owner, identifier, version):
        with self.db() as db:
            return self._visible(self._review_chunks(db, owner, identifier, version))

    def review_state(self, owner, identifier, version, *, with_audits=False):
        # 在同一读事务核对已发布关系与候选状态，避免并发撤回时错归为原始规则。
        with self.db() as db:
            chunks = self._review_chunks(db, owner, identifier, version)
            visible = self._visible(chunks)
            items = review.candidates(db, identifier, chunks)
            if with_audits:
                return visible, items, review.audits(db, identifier, visible)
            return visible, items

    def record_collaboration(self, owner, identifier, version, ordinal, additions, report):
        # 两次模型调用完成后才加写锁，重新核对已发布版本，候选和片段报告共同提交。
        with self.db(True) as db:
            chunks = self._visible(self._review_chunks(db, owner, identifier, version))
            return review.record_collaboration(db, identifier, chunks, ordinal, additions, report)

    def suggestions(self, owner, identifier, version, additions=()):
        with self.db(bool(additions)) as db:
            chunks = self._review_chunks(db, owner, identifier, version)
            return review.candidates(db, identifier, chunks, additions)

    def decide(self, owner, identifier, version, ids, decision):
        with self.db(True) as db:
            chunks = self._review_chunks(db, owner, identifier, version)
            if db.execute("SELECT 1 FROM review_stage WHERE document=?", (identifier,)).fetchone():
                raise Conflict("该文档正在更新图索引，请稍后重试。")
            items = review.candidates(db, identifier, chunks)
            changes, touched = review.prepare(chunks, items, ids, decision)
            if not self.graph or not touched:
                return review.commit(db, identifier, chunks, changes, touched, None, now())

            # 预留快照和文档的审核权。清理任务不能删除正在发布的快照。
            job = uuid4().hex
            db.execute("INSERT INTO retired VALUES(?,?,?)", (owner, identifier, job))
            db.execute("INSERT INTO review_stage VALUES(?,?)", (identifier, job))
        try:
            # 外部图操作不占用 SQLite 锁。失败或换版时旧图与审核记录均不改变。
            if self.graph.publish(owner, identifier, job, chunks) != sum(len(c["facts"]) for c in chunks):
                raise PrivateGraphError()
            with self.db(True) as db:
                self._verify_version(db, owner, identifier, version)
                if not db.execute("SELECT 1 FROM review_stage WHERE document=? AND job=?",
                                  (identifier, job)).fetchone():
                    raise Conflict("审核任务已失效，请刷新后重试。")
                return review.commit(db, identifier, chunks, changes, touched, job, now())
        except PrivateGraphError:
            raise Conflict("图索引写入失败，审核状态未变更，请稍后重试。") from None
        finally:
            with self.db(True) as db:
                db.execute("DELETE FROM review_stage WHERE job=?", (job,))
            self.pool.submit(self._cleanup)

    @staticmethod
    def _chunks(db, scope, args, *, with_vectors=False):
        rows = db.execute(f"""SELECT d.id documentId,d.name,d.version,d.snapshot,d.edge_revision,
                            s.ordinal,s.section,s.location,s.body text,s.vector FROM document d
                            JOIN segment s ON d.id=s.document WHERE {scope} ORDER BY d.updated DESC,d.id,s.ordinal""",
                          args)
        chunks = {}
        for row in rows:
            c = dict(row)
            c["facts"] = []
            c["vector"] = json.loads(zlib.decompress(c["vector"])) if with_vectors else {}
            chunks[(c["documentId"], c["ordinal"])] = c
        for row in db.execute(f"""SELECT e.* FROM edge e JOIN document d ON d.id=e.document
                               WHERE {scope} ORDER BY e.rowid""", args):
            chunks[row["document"], row["ordinal"]]["facts"].append(dict(
                subject=row["subject"], relation=row["relation"], object=row["target"], quote=row["quote"]))
        return chunks

    def _read_graph(self, owner, snapshots, chunks):
        # 仅还原图中实际返回且与本地原句匹配的路径。缺边、错版等均拒绝展示。
        try:
            paths = self.graph.lookup(owner, snapshots)
            for doc in snapshots:
                expected = [(n, i, digest(f["subject"]), f["relation"], digest(f["object"]))
                            for (d, n), chunk in chunks.items() if d == doc
                            for i, f in enumerate(chunk["facts"])]
                if paths.get(doc) != expected:
                    raise PrivateGraphError()
        except PrivateGraphError:
            raise Conflict("图索引暂时不可用，请稍后重试或使用原文检索。") from None

    def retrieve(self, owner, identifier, question=None, mode=None, *, segment=None, version=None,
                 strategy="HYBRID", allow_remote=False, provider_id=None):
        if strategy == "REMOTE" and (allow_remote is not True or not identifier or type(version) is not int
                                     or version < 1 or not question or not provider_id):
            raise Conflict("请明确授权本次查询所用的文档版本和检索服务。")
        # 一致性快照只读取本账号已发布版本，查询结束前再次核对版本与撤权。
        scope = "d.owner=? AND d.version>0"
        args = [owner]
        if identifier:
            scope += " AND d.id=?"
            args.append(identifier)
        with self.db() as db:
            chunks = self._chunks(db, scope, args, with_vectors=bool(question))
            if not chunks:
                if identifier:
                    self._one(db, owner, identifier)
                raise Conflict("当前范围没有已入库的文档，请先上传并等待处理完成。")
        source = list(chunks.values())
        if version is not None and source[0]["version"] != version:
            raise Conflict("文档已更新，请重新选择片段。")
        snapshots = {c["documentId"]: c["snapshot"] for c in source if c["snapshot"]}
        if self.graph and snapshots and (not question or mode == "GRAPH_RAG"):
            self._read_graph(owner, snapshots, chunks)
        ranker = None
        if strategy == "REMOTE":
            remote = self.remote_loader(self.path.parent)
            if remote:
                # 校验与实际查询使用同一实例，避免确认后切换到其他服务或模型。
                if remote.provider_id != provider_id:
                    raise Conflict("远程检索服务或模型已变更，请刷新后重新确认。")
                ranker = DenseRanker(remote, self.db, owner, identifier, version)
        if question is not None:
            result = search(source, question, mode, strategy, ranker=ranker)
        else:
            result = overview(source, segment)
            if segment is None:
                remote = self.remote_loader(self.path.parent)
                result["remoteRetrieval"] = (dict(host=remote.host, providerId=remote.provider_id,
                                                  embedding=remote.embedding_model,
                                                  reranker=remote.rerank_model) if remote else None)
        if segment is not None and not result.get("passage"):
            raise MissingDocument()
        with self.db() as db:
            versions = {doc: (ver, rev) for doc, ver, rev in db.execute(
                f"SELECT d.id,d.version,d.edge_revision FROM document d WHERE {scope}", args)}
            if any(versions.get(c["documentId"]) != (c["version"], c["edge_revision"]) for c in source):
                raise Conflict("文档已变更，请重新检索。")
        if not question:
            result["version"] = source[0]["version"]
        if result["graphPaths"]:
            result["graphBackend"] = ("neo4j" if self.graph and all(c["documentId"] in snapshots
                                      for c in result["citations"]) else "sqlite")
        return result
