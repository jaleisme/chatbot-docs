from __future__ import annotations

import io
import logging
import os
import re
from collections.abc import Sequence
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

import httpx
from docx import Document as WordDocument
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from google.genai import types
from pydantic import BaseModel, Field
from pypdf import PdfReader
from supabase import Client, create_client

load_dotenv()

BUCKET_NAME = "documents"
EMBEDDING_DIMENSIONS = 768
CHUNK_SIZE = 1200
CHUNK_OVERLAP = 180
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".txt", ".md"}

app = FastAPI(title="Document Chat API", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://localhost:8443",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:8443",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_supabase: Client | None = None
_gemini: genai.Client | None = None
logger = logging.getLogger("uvicorn.error")


class IngestRequest(BaseModel):
    conversation_id: UUID
    storage_path: str = Field(min_length=1, max_length=600)
    file_name: str = Field(min_length=1, max_length=255)
    content_type: str = Field(min_length=1, max_length=160)
    size_bytes: int = Field(gt=0)


class ChatRequest(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    document_id: UUID


def _env(name: str, *fallbacks: str) -> str:
    for candidate in (name, *fallbacks):
        value = os.getenv(candidate, "").strip()
        if value:
            return value
    raise HTTPException(status_code=503, detail=f"Server setting {name} is missing.")


def _db() -> Client:
    global _supabase
    if _supabase is None:
        _supabase = create_client(
            _env("SUPABASE_URL"),
            _env("SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"),
        )
    return _supabase


def _ai() -> genai.Client:
    global _gemini
    if _gemini is None:
        _gemini = genai.Client(api_key=_env("GEMINI_API_KEY"))
    return _gemini


def require_user(authorization: str | None = Header(default=None)) -> str:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Sign in to continue.")
    token = authorization.split(" ", 1)[1].strip()
    try:
        response = httpx.get(
            f"{_env('SUPABASE_URL')}/auth/v1/user",
            headers={
                "apikey": _env("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEY"),
                "Authorization": f"Bearer {token}",
            },
            timeout=10,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Could not verify the session.") from exc
    if response.status_code != 200:
        raise HTTPException(status_code=401, detail="Your session has expired. Sign in again.")
    user_id = response.json().get("id")
    if not user_id:
        raise HTTPException(status_code=401, detail="The session is not valid.")
    return str(user_id)


def _extract_document(raw: bytes, file_name: str) -> list[tuple[str, int | None]]:
    suffix = os.path.splitext(file_name)[1].lower()
    if suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=415, detail="Choose a PDF, DOCX, TXT, or MD file.")

    if suffix == ".pdf":
        try:
            reader = PdfReader(io.BytesIO(raw))
            if reader.is_encrypted:
                raise HTTPException(status_code=422, detail="Password-protected PDFs are not supported.")
            pages = [(page.extract_text() or "", index) for index, page in enumerate(reader.pages, 1)]
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=422, detail="This PDF could not be read.") from exc
    elif suffix == ".docx":
        try:
            doc = WordDocument(io.BytesIO(raw))
            parts = [paragraph.text for paragraph in doc.paragraphs if paragraph.text.strip()]
            for table in doc.tables:
                parts.extend(
                    " | ".join(cell.text.strip() for cell in row.cells if cell.text.strip())
                    for row in table.rows
                )
            pages = [("\n".join(parts), None)]
        except Exception as exc:
            raise HTTPException(status_code=422, detail="This DOCX file could not be read.") from exc
    else:
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            try:
                text = raw.decode("cp1252")
            except UnicodeDecodeError as exc:
                raise HTTPException(status_code=422, detail="This text file must use UTF-8 encoding.") from exc
        pages = [(text, None)]

    if not any(text.strip() for text, _ in pages):
        raise HTTPException(
            status_code=422,
            detail="No selectable text was found. Scanned PDFs need OCR before they can be searched.",
        )
    return pages


def _make_chunks(pages: Sequence[tuple[str, int | None]]) -> list[dict[str, Any]]:
    chunks: list[dict[str, Any]] = []
    for page_text, page_number in pages:
        text = re.sub(r"[ \t]+\n", "\n", page_text).strip()
        start = 0
        while start < len(text):
            end = min(start + CHUNK_SIZE, len(text))
            content = text[start:end].strip()
            if content:
                chunks.append(
                    {
                        "chunk_index": len(chunks),
                        "page_number": page_number,
                        "content": content,
                    }
                )
            if end >= len(text):
                break
            start = max(end - CHUNK_OVERLAP, start + 1)
    if not chunks:
        raise HTTPException(status_code=422, detail="No searchable text was found in this file.")
    return chunks


def _embed(texts: list[str], task_type: str) -> list[list[float]]:
    model = os.getenv("GEMINI_EMBEDDING_MODEL", "gemini-embedding-001")
    try:
        result = _ai().models.embed_content(
            model=model,
            contents=texts,
            config=types.EmbedContentConfig(
                task_type=task_type,
                output_dimensionality=EMBEDDING_DIMENSIONS,
            ),
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail="The embedding service could not process this request.") from exc
    embeddings = getattr(result, "embeddings", None) or []
    vectors = [list(item.values or []) for item in embeddings]
    if len(vectors) != len(texts) or any(len(vector) != EMBEDDING_DIMENSIONS for vector in vectors):
        raise HTTPException(status_code=502, detail="The embedding service returned an unexpected result.")
    return vectors


def _vector_literal(vector: Sequence[float]) -> str:
    return "[" + ",".join(f"{value:.8f}" for value in vector) + "]"


def _ensure_conversation(db: Client, conversation_id: UUID, user_id: str) -> dict[str, Any]:
    response = (
        db.table("conversations")
        .select("id,title")
        .eq("id", str(conversation_id))
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    rows = response.data or []
    if not rows:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return rows[0]


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "document-chat"}


@app.post("/api/documents/ingest")
def ingest_document(body: IngestRequest, user_id: str = Depends(require_user)) -> dict[str, Any]:
    max_bytes = int(os.getenv("MAX_UPLOAD_MB", "10")) * 1024 * 1024
    if body.size_bytes > max_bytes:
        raise HTTPException(status_code=413, detail="This file is larger than the 10 MB limit.")
    suffix = os.path.splitext(body.file_name)[1].lower()
    if suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=415, detail="Choose a PDF, DOCX, TXT, or MD file.")
    if not body.storage_path.startswith(f"{user_id}/"):
        raise HTTPException(status_code=403, detail="This storage path does not belong to your account.")

    db = _db()
    conversation = _ensure_conversation(db, body.conversation_id, user_id)
    created: dict[str, Any] | None = None
    try:
        stored = db.storage.from_(BUCKET_NAME).download(body.storage_path)
        raw = bytes(stored)
        if len(raw) > max_bytes:
            raise HTTPException(status_code=413, detail="This file is larger than the 10 MB limit.")
        if suffix == ".pdf" and not raw.startswith(b"%PDF"):
            raise HTTPException(status_code=422, detail="The uploaded file is not a valid PDF.")
        if suffix == ".docx" and not raw.startswith(b"PK"):
            raise HTTPException(status_code=422, detail="The uploaded file is not a valid DOCX.")

        existing_result = (
            db.table("documents")
            .select("id,status,file_name,size_bytes,content_type,storage_path")
            .eq("storage_path", body.storage_path)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        existing_rows = existing_result.data or []
        existing = existing_rows[0] if existing_rows else None
        if existing and existing["status"] == "ready":
            return existing
        if existing and existing["status"] == "processing":
            raise HTTPException(status_code=409, detail="This document is already being processed.")
        if existing:
            created = existing
            db.table("document_chunks").delete().eq("document_id", created["id"]).execute()
            db.table("documents").update(
                {"status": "processing", "error_message": None}
            ).eq("id", created["id"]).execute()
        else:
            inserted = (
                db.table("documents")
                .insert(
                    {
                        "user_id": user_id,
                        "conversation_id": str(body.conversation_id),
                        "file_name": body.file_name,
                        "storage_path": body.storage_path,
                        "content_type": body.content_type,
                        "size_bytes": len(raw),
                        "status": "processing",
                    }
                )
                .execute()
            )
            created = inserted.data[0]
        chunks = _make_chunks(_extract_document(raw, body.file_name))
        vectors: list[list[float]] = []
        for offset in range(0, len(chunks), 16):
            batch = chunks[offset : offset + 16]
            vectors.extend(_embed([item["content"] for item in batch], "RETRIEVAL_DOCUMENT"))

        rows = [
            {
                "document_id": created["id"],
                "user_id": user_id,
                "chunk_index": chunk["chunk_index"],
                "page_number": chunk["page_number"],
                "content": chunk["content"],
                "embedding": _vector_literal(vector),
            }
            for chunk, vector in zip(chunks, vectors, strict=True)
        ]
        for offset in range(0, len(rows), 40):
            db.table("document_chunks").insert(rows[offset : offset + 40]).execute()

        ready = (
            db.table("documents")
            .update({"status": "ready", "error_message": None})
            .eq("id", created["id"])
            .execute()
        )
        db.table("conversations").update(
            {"updated_at": datetime.now(timezone.utc).isoformat()}
        ).eq("id", conversation["id"]).execute()
        return ready.data[0]
    except HTTPException as exc:
        if created:
            db.table("documents").update(
                {"status": "failed", "error_message": str(exc.detail)[:500]}
            ).eq("id", created["id"]).execute()
        raise
    except Exception as exc:
        logger.exception("Document ingestion failed.")
        if created:
            try:
                db.table("documents").update(
                    {"status": "failed", "error_message": "Document processing failed."}
                ).eq("id", created["id"]).execute()
            except Exception:
                pass
        raise HTTPException(
            status_code=502,
            detail="Document processing failed. Check the server configuration and try again.",
        ) from exc


@app.post("/api/conversations/{conversation_id}/messages")
def send_message(
    conversation_id: UUID,
    body: ChatRequest,
    user_id: str = Depends(require_user),
) -> dict[str, Any]:
    db = _db()
    conversation = _ensure_conversation(db, conversation_id, user_id)
    document_result = (
        db.table("documents")
        .select("id,file_name,status")
        .eq("id", str(body.document_id))
        .eq("conversation_id", str(conversation_id))
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    document_rows = document_result.data or []
    document = document_rows[0] if document_rows else None
    if not document:
        raise HTTPException(status_code=404, detail="The document for this conversation was not found.")
    if document["status"] != "ready":
        raise HTTPException(status_code=409, detail="Wait until document processing is complete.")

    recent_result = (
        db.table("messages")
        .select("role,content")
        .eq("conversation_id", str(conversation_id))
        .eq("user_id", user_id)
        .order("created_at", desc=True)
        .limit(6)
        .execute()
    )
    recent_messages = list(reversed(recent_result.data or []))
    query_vector = _embed([body.text.strip()], "RETRIEVAL_QUERY")[0]
    matched = db.rpc(
        "match_document_chunks",
        {
            "p_query_embedding": _vector_literal(query_vector),
            "p_document_id": str(body.document_id),
            "p_user_id": user_id,
            "p_match_count": 6,
        },
    ).execute()
    sources = matched.data or []
    if not sources:
        raise HTTPException(status_code=404, detail="No relevant text was found in this document.")

    context = "\n\n".join(
        f"[Source {index} | {('page ' + str(item['page_number'])) if item.get('page_number') else 'section ' + str(item.get('chunk_index', index))}]\n"
        f"{item['content']}"
        for index, item in enumerate(sources, 1)
    )
    history = "\n".join(
        f"{'User' if item['role'] == 'user' else 'Assistant'}: {item['content']}"
        for item in recent_messages
    )
    prompt = (
        "You answer questions about the user's document. Use only the source excerpts below. "
        "If they do not contain the answer, say that you could not find it in the document. "
        "Do not invent facts, page numbers, or quotations. Cite supporting sources as [Source 1], [Source 2], etc. "
        "Answer in the same language as the user's question.\n\n"
        f"Document: {document['file_name']}\n\n"
        f"Recent conversation:\n{history or '(none)'}\n\n"
        f"Source excerpts:\n{context}\n\n"
        f"User question: {body.text.strip()}\n\n"
        "Answer:"
    )
    try:
        chat_model = os.getenv("GEMINI_CHAT_MODEL", "gemini-3.8-flash").strip()
        fallback_model = os.getenv(
            "GEMINI_FALLBACK_CHAT_MODEL", "gemini-3.5-flash-lite"
        ).strip()
        generation_config = types.GenerateContentConfig(
            temperature=0.2, max_output_tokens=900
        )
        try:
            generated = _ai().models.generate_content(
                model=chat_model,
                contents=prompt,
                config=generation_config,
            )
        except Exception as primary_error:
            status = getattr(primary_error, "code", None) or getattr(
                primary_error, "status_code", None
            )
            if status is None:
                match = re.search(r"\b(429|500|502|503|504)\b", str(primary_error))
                status = int(match.group(1)) if match else None
            if status not in {429, 500, 502, 503, 504} or not fallback_model or fallback_model == chat_model:
                raise
            logger.warning(
                "Gemini model %s returned HTTP %s; retrying with %s.",
                chat_model,
                status,
                fallback_model,
            )
            generated = _ai().models.generate_content(
                model=fallback_model,
                contents=prompt,
                config=generation_config,
            )
        answer = (generated.text or "").strip()
    except Exception as exc:
        logger.exception("Gemini answer generation failed.")
        raise HTTPException(status_code=502, detail="The answer service is unavailable. Try again shortly.") from exc
    if not answer:
        raise HTTPException(status_code=502, detail="The answer service returned an empty response.")

    citations = [
        {
            "file_name": document["file_name"],
            "page_number": item.get("page_number"),
            "chunk_index": item.get("chunk_index"),
            "snippet": item["content"][:240],
        }
        for item in sources
    ]
    user_message = (
        db.table("messages")
        .insert(
            {
                "conversation_id": str(conversation_id),
                "user_id": user_id,
                "document_id": str(body.document_id),
                "role": "user",
                "content": body.text.strip(),
                "citations": [],
            }
        )
        .execute()
        .data[0]
    )
    assistant_message = (
        db.table("messages")
        .insert(
            {
                "conversation_id": str(conversation_id),
                "user_id": user_id,
                "document_id": str(body.document_id),
                "role": "assistant",
                "content": answer,
                "citations": citations,
            }
        )
        .execute()
        .data[0]
    )
    title = conversation["title"]
    if title == "New conversation":
        title = body.text.strip().replace("\n", " ")[:60] or "Document chat"
    db.table("conversations").update(
        {"title": title, "updated_at": datetime.now(timezone.utc).isoformat()}
    ).eq("id", str(conversation_id)).eq("user_id", user_id).execute()
    return {"user_message": user_message, "assistant_message": assistant_message}
