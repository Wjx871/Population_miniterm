"""片段级候选。待核对和忽略项不进入检索索引，原件换版时随片段一起删除。"""

import json
from uuid import uuid4

from .private_search import INTENTS, _safe


SCHEMA = """
CREATE TABLE IF NOT EXISTS suggestion (
    id TEXT PRIMARY KEY, document TEXT NOT NULL, ordinal INTEGER NOT NULL,
    subject TEXT NOT NULL, relation TEXT NOT NULL, target TEXT NOT NULL, quote TEXT NOT NULL,
    origin TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING',
    UNIQUE(document, ordinal, subject, relation, target),
    FOREIGN KEY(document, ordinal) REFERENCES segment(document, ordinal) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS segment_audit (
    document TEXT NOT NULL, ordinal INTEGER NOT NULL, report TEXT NOT NULL,
    PRIMARY KEY(document, ordinal),
    FOREIGN KEY(document, ordinal) REFERENCES segment(document, ordinal) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS review_stage (
    document TEXT PRIMARY KEY, job TEXT NOT NULL UNIQUE REFERENCES retired(job) ON DELETE CASCADE
);
"""
MAX_SUGGESTIONS = 600
FIELDS = ("subject", "relation", "object", "quote")


class Conflict(Exception):
    pass


def _supported(chunk, item):
    """不信任上游候选。正文、标题与已有事项取自数据库，不能由审核请求提供。"""
    if not chunk or not chunk["complete"]:
        return False
    if not all(isinstance(item.get(key), str) and item[key].strip() for key in FIELDS):
        return False
    subject, relation, target, quote = (item[key] for key in FIELDS)
    if (relation not in INTENTS or item.get("origin") not in ("LOCAL", "MODEL")
            or len(subject) > 80 or len(target) > 128 or subject == target
            or quote not in chunk["text"] or target not in quote):
        return False
    return ((subject in chunk["section"] or subject in chunk["text"]
             or any(f["subject"] == subject for f in chunk["facts"]))
            and _safe(dict(name=subject, section=target, text=quote)))


def candidates(db, identifier, chunks, additions=()):
    visible = {c["ordinal"]: c for c in chunks if _safe(c)}
    if additions:
        indexed = {(n, f["subject"], f["relation"], f["object"])
                   for n, c in visible.items() for f in c["facts"]}
        count = db.execute("SELECT count(*) FROM suggestion WHERE document=?", (identifier,)).fetchone()[0]
        for item in additions:
            if not isinstance(item, dict) or type(item.get("ordinal")) is not int:
                continue
            n = item["ordinal"]
            if not _supported(visible.get(n), item):
                continue
            subject, relation, target, quote = (item[key] for key in FIELDS)
            if (n, subject, relation, target) in indexed:
                continue
            # 重跑或另一来源提取到相同关系时保留首次证据和已有审核状态。
            count += db.execute("""INSERT INTO suggestion
                (id, document, ordinal, subject, relation, target, quote, origin) VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(document, ordinal, subject, relation, target) DO NOTHING""",
                (uuid4().hex, identifier, n, subject, relation, target, quote, item["origin"])).rowcount
            if count > MAX_SUGGESTIONS:
                raise Conflict("单份文档最多保存 600 条候选关系，请拆分后处理。")
    rows = db.execute("""SELECT id,ordinal,subject,relation,target AS object,quote,origin,status
                         FROM suggestion WHERE document=? ORDER BY ordinal,rowid""", (identifier,))
    return [item for item in map(dict, rows) if _supported(visible.get(item["ordinal"]), item)]


def record_collaboration(db, identifier, chunks, ordinal, additions, report):
    selected = next((c for c in chunks if c["ordinal"] == ordinal and c["complete"]), None)
    if (type(ordinal) is not int or not selected or not isinstance(report, dict)
            or type(report.get("ordinal")) is not int or report["ordinal"] != ordinal):
        raise Conflict("核验报告必须对应当前可见的完整片段。")
    additions = list(additions)
    if any(not isinstance(item, dict) or type(item.get("ordinal")) is not int
           or item["ordinal"] != ordinal or item.get("origin") != "MODEL" for item in additions):
        raise Conflict("核验候选与当前片段或来源不一致。")
    # 同一连接内只执行候选插入。重复、已有审核结论或未通过证据校验的记录不计入新增。
    before = db.total_changes
    candidates(db, identifier, [selected], additions)
    saved = dict(report, added=db.total_changes - before)
    try:
        encoded = json.dumps(saved, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError, RecursionError):
        raise Conflict("核验报告格式无效，原有结果已保留。") from None
    db.execute("""INSERT INTO segment_audit(document, ordinal, report) VALUES(?,?,?)
                  ON CONFLICT(document, ordinal) DO UPDATE SET report=excluded.report""",
               (identifier, ordinal, encoded))
    return saved


def audits(db, identifier, chunks):
    visible = {c["ordinal"] for c in chunks if c["complete"]}
    rows = db.execute("SELECT ordinal, report FROM segment_audit WHERE document=? ORDER BY ordinal",
                      (identifier,))
    return [json.loads(report) for n, report in rows if n in visible]


def prepare(chunks, items, ids, decision):
    """在内存中预演整批变更，为 SQLite 与 Neo4j 生成完全相同的有序事实。"""
    states = {"ACCEPT": "ACCEPTED", "REJECT": "REJECTED", "RESET": "PENDING"}
    if (not isinstance(decision, str) or decision not in states
            or not isinstance(ids, (list, tuple)) or not ids or len(ids) > MAX_SUGGESTIONS
            or not all(isinstance(value, str) for value in ids) or len(set(ids)) != len(ids)):
        raise Conflict("请选择有效且不重复的候选关系。")
    selected = set(ids)
    changes, touched = [], set()
    for item in items:
        if item["id"] not in selected:
            continue
        old, new = item["status"], states[decision]
        if (decision == "RESET" and old == "PENDING") or (decision != "RESET" and old != "PENDING"):
            raise Conflict("审核状态已变更，请刷新后重新选择。")
        changes.append((new, item["id"]))
        if "ACCEPTED" in (old, new):
            n = item["ordinal"]
            facts = chunks[n - 1]["facts"]
            fact = {key: item[key] for key in FIELDS}
            if new == "ACCEPTED":
                facts.append(fact)
            elif fact in facts:
                facts.remove(fact)
            else:
                raise Conflict("已采纳关系与图索引不一致，请重新核对。")
            touched.add(n)
    if len(changes) != len(ids):
        raise Conflict("候选关系不存在或不属于当前文档版本。")
    return changes, touched


def commit(db, identifier, chunks, changes, touched, snapshot, timestamp):
    db.executemany("UPDATE suggestion SET status=? WHERE id=?", changes)
    if touched:
        db.executemany("DELETE FROM edge WHERE document=? AND ordinal=?", [(identifier, n) for n in touched])
        db.executemany("INSERT INTO edge VALUES(?,?,?,?,?,?)",
                       [(identifier, n, *(f[key] for key in FIELDS))
                        for n in sorted(touched) for f in chunks[n - 1]["facts"]])
        db.execute("""INSERT OR IGNORE INTO retired SELECT owner,id,snapshot FROM document
                      WHERE id=? AND snapshot IS NOT NULL""", (identifier,))
        db.execute("""UPDATE document SET snapshot=?,relations=?,edge_revision=edge_revision+1,
                      updated=? WHERE id=?""",
                   (snapshot, sum(len(c["facts"]) for c in chunks), timestamp, identifier))
        if snapshot:
            db.execute("DELETE FROM retired WHERE job=?", (snapshot,))
    return candidates(db, identifier, chunks)
