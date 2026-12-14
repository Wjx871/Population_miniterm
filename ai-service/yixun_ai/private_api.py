"""只接受已鉴权网关提供的用户 ID。私库远程检索只允许用户逐次授权的单份文档版本。"""

from base64 import b64decode
from typing import Annotated, Literal
from urllib.parse import quote
import re
import unicodedata

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, Field, StrictBool, field_validator, model_validator

from .models import StrictModel
from .private_library import Conflict, Library, MissingDocument

MAX_FILE = 5 * 1024 * 1024
DOC_ID = r"^[0-9a-f]{32}$"


class Upload(StrictModel):
    name: str = Field(min_length=3, max_length=200)
    contentBase64: str = Field(min_length=4, max_length=4 * ((MAX_FILE + 2) // 3))

    def decode(self):
        if (not re.fullmatch(r'[^/\\:*?"<>|]+\.(pdf|docx|txt|md)', self.name, re.I)
                or any(unicodedata.category(c).startswith("C") for c in self.name)):
            raise HTTPException(400, "仅支持 PDF、DOCX、TXT 和 Markdown 文件。")
        try:
            data = b64decode(self.contentBase64, validate=True)
        except ValueError:
            raise HTTPException(400, "文件传输不完整，请重新上传。") from None
        if not 0 < len(data) <= MAX_FILE:
            raise HTTPException(413, "文件不能为空，且不能超过 5 MB。")
        return data


class PrivateQuestion(StrictModel):
    question: str = Field(min_length=1, max_length=500)
    documentId: str | None = Field(default=None, pattern=DOC_ID)
    retrievalMode: Literal["RAG", "GRAPH_RAG"]
    strategy: Literal["LEXICAL", "HYBRID", "REMOTE"] = "HYBRID"
    allowRemote: StrictBool = False
    version: int | None = Field(default=None, gt=0, strict=True)
    providerId: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$", strict=True)

    @model_validator(mode="after")
    def check_scope(self):
        if self.allowRemote != (self.strategy == "REMOTE") or (self.allowRemote and not self.version):
            raise ValueError("远程请求必须逐次授权指定文档版本")
        if self.allowRemote != (self.providerId is not None):
            raise ValueError("远程请求必须绑定授权时的检索服务")
        if self.version and not self.documentId:
            raise ValueError("版本号仅限单份文档")
        return self


class ExtractionScan(StrictModel):
    # 保持与 Java 网关一致，含空白的服务或候选编号应直接拒绝。
    model_config = ConfigDict(str_strip_whitespace=False)
    version: int = Field(ge=1, le=2**31 - 1, strict=True)


class ExtractionModel(ExtractionScan):
    ordinal: int = Field(ge=1, le=300, strict=True)
    allowRemote: StrictBool
    providerId: str = Field(pattern=r"^[0-9a-f]{64}$", strict=True)

    @field_validator("allowRemote")
    @classmethod
    def require_consent(cls, value):
        if not value:
            raise ValueError("远程抽取须单独授权本次请求")
        return value


class ExtractionReview(ExtractionScan):
    ids: list[Annotated[str, Field(pattern=DOC_ID, strict=True)]] = Field(min_length=1, max_length=50)
    decision: Literal["ACCEPT", "REJECT", "RESET"]

    @field_validator("ids")
    @classmethod
    def unique_ids(cls, values):
        if len(set(values)) != len(values):
            raise ValueError("候选关系编号不能重复")
        return values


def register_library(app, authenticate):
    routes = APIRouter(prefix="/internal/library")

    def account(request: Request, response: Response, authenticated: bool = Depends(authenticate),
                owner: str = Header(default="", alias="X-Library-Owner")):
        if not authenticated or not re.fullmatch(r"[1-9]\d{0,18}", owner) or int(owner) >= 2**63:
            raise HTTPException(401, "缺少有效的内部认证或用户信息。")
        if request.app.state.library is None:
            raise HTTPException(503, "私有知识库尚未启用。")
        response.headers["Cache-Control"] = "no-store"
        return request.app.state.library, int(owner)

    user = Annotated[tuple[Library, int], Depends(account)]
    doc_id = Annotated[str, Field(pattern=DOC_ID)]

    @app.exception_handler(MissingDocument)
    async def not_found(request, exc):
        return JSONResponse({"detail": "文档不存在或不可访问。"}, 404)

    @app.exception_handler(Conflict)
    async def conflict(request, exc):
        return JSONResponse({"detail": str(exc)}, 409)

    @routes.get("/documents")
    def documents(ctx: user):
        return ctx[0].documents(ctx[1])

    @routes.post("/documents")
    def upload(body: Upload, ctx: user):
        return ctx[0].submit(ctx[1], body.name, body.decode())

    @routes.put("/documents/{identifier}")
    def replace(identifier: doc_id, body: Upload, ctx: user):
        return ctx[0].submit(ctx[1], body.name, body.decode(), identifier)

    @routes.post("/documents/{identifier}/retry")
    def retry(identifier: doc_id, ctx: user):
        return ctx[0].retry(ctx[1], identifier)

    @routes.post("/documents/{identifier}/extraction/scan")
    def scan_document(identifier: doc_id, body: ExtractionScan, ctx: user):
        from .private_extraction import scan
        return scan(ctx[0], ctx[1], identifier, body.version)

    @routes.post("/documents/{identifier}/extraction/model")
    def analyze_segment(identifier: doc_id, body: ExtractionModel, ctx: user):
        from .private_extraction import analyze
        return analyze(ctx[0], ctx[1], identifier, body.version, body.ordinal, body.providerId)

    @routes.post("/documents/{identifier}/extraction/collaborate")
    def collaborate_segment(identifier: doc_id, body: ExtractionModel, ctx: user):
        from .private_extraction import collaborate
        return collaborate(ctx[0], ctx[1], identifier, body.version, body.ordinal, body.providerId)

    @routes.post("/documents/{identifier}/extraction/review")
    def review_candidates(identifier: doc_id, body: ExtractionReview, ctx: user):
        from .private_extraction import review
        return review(ctx[0], ctx[1], identifier, body.version, body.ids, body.decision)

    @routes.delete("/documents/{identifier}")
    def delete(identifier: doc_id, ctx: user):
        ctx[0].delete(ctx[1], identifier)
        return {"deleted": True}

    @routes.get("/documents/{identifier}/download")
    def download(identifier: doc_id, ctx: user):
        name, content = ctx[0].download(ctx[1], identifier)
        return Response(content, media_type="application/octet-stream", headers={
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe="")})

    @routes.get("/documents/{identifier}/graph")
    def graph(identifier: doc_id, ctx: user, segment: int | None = Query(default=None, ge=1, le=300),
              version: int | None = Query(default=None, ge=1)):
        return ctx[0].retrieve(ctx[1], identifier, segment=segment, version=version)

    @routes.post("/query")
    def query(body: PrivateQuestion, ctx: user):
        return ctx[0].retrieve(ctx[1], body.documentId, body.question, body.retrievalMode,
                               strategy=body.strategy, version=body.version, allow_remote=body.allowRemote,
                               provider_id=body.providerId)

    app.include_router(routes)
