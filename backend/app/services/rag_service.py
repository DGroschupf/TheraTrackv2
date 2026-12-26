"""Local retrieval service backed by ChromaDB and German-MedBERT.

Documents are ingested via backend/scripts/ingest_document.py. All
embedding and retrieval happens locally — no external API calls.
"""

import logging
import os
import warnings

import chromadb

from app import paths
from app.services.chroma_crypto import wrap

logger = logging.getLogger(__name__)

EMBEDDING_MODEL = "smanjil/German-MedBERT"

# Same store the ingestion script writes to: backend/data/chroma in dev, the
# per-user data directory in the packaged app — independent of the server's
# working directory either way.
CHROMA_PATH = paths.chroma_dir()

# Prevent Hub version-check network calls on every startup (model already cached locally).
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

_model = None

def get_model():
    global _model
    if _model is None:
        from sentence_transformers import SentenceTransformer
        # Suppress the harmless UNEXPECTED-key warnings from German-MedBERT's unused MLM head.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            _model = SentenceTransformer(EMBEDDING_MODEL)
    return _model

_client = chromadb.PersistentClient(path=str(CHROMA_PATH))


def retrieve(query: str, collection: str = "icd10", n_results: int = 5) -> str:
    """Return the top matching chunks for a query as a prompt-ready string.

    Returns an empty string if the collection has not been ingested yet.
    """
    try:
        chroma_collection = wrap(_client.get_collection(collection))
    except Exception:
        logger.warning(
            "ChromaDB collection '%s' does not exist yet — run "
            "backend/scripts/ingest_document.py to build it.",
            collection,
        )
        return ""

    query_embedding = get_model().encode(query).tolist()
    results = chroma_collection.query(query_embeddings=[query_embedding], n_results=n_results)

    documents = (results.get("documents") or [[]])[0]
    metadatas = (results.get("metadatas") or [[]])[0]

    parts = []
    for i, document in enumerate(documents):
        metadata = metadatas[i] if i < len(metadatas) and metadatas[i] else {}
        source = metadata.get("source", "unbekannt")
        page = metadata.get("page", "?")
        parts.append(f"[{i + 1}] (Quelle: {source}, Seite {page})\n{document}")

    return "\n\n".join(parts)


def list_collections() -> list[str]:
    """Return the names of all available ChromaDB collections."""
    names = []
    for collection in _client.list_collections():
        # ChromaDB < 0.6 returns Collection objects, >= 0.6 returns names.
        names.append(collection if isinstance(collection, str) else collection.name)
    return names


# ── Wiki RAG ──────────────────────────────────────────────────────────────────

WIKI_COLLECTION = "wiki"
_CHUNK_SIZE = 500
_CHUNK_OVERLAP = 80


def _chunk_text(text: str) -> list[str]:
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = min(start + _CHUNK_SIZE, len(text))
        chunks.append(text[start:end])
        if end == len(text):
            break
        start += _CHUNK_SIZE - _CHUNK_OVERLAP
    return chunks


def ingest_wiki_document(doc_id: int, text: str, title: str, source: str = "") -> int:
    """Chunk, embed and upsert a wiki document. Returns number of chunks ingested."""
    chunks = _chunk_text(text.strip())
    if not chunks:
        return 0

    col = wrap(_client.get_or_create_collection(WIKI_COLLECTION))
    ids = [f"wiki_{doc_id}_{i}" for i in range(len(chunks))]
    embeddings = get_model().encode(chunks).tolist()
    metadatas = [
        {"doc_id": doc_id, "title": title, "source": source, "chunk_index": i}
        for i in range(len(chunks))
    ]
    col.upsert(ids=ids, embeddings=embeddings, documents=chunks, metadatas=metadatas)
    return len(chunks)


def delete_wiki_document(doc_id: int) -> None:
    """Remove all ChromaDB chunks belonging to doc_id."""
    try:
        col = wrap(_client.get_collection(WIKI_COLLECTION))
        col.delete(where={"doc_id": {"$eq": doc_id}})
    except Exception as exc:
        logger.warning("Could not delete wiki chunks for doc %d: %s", doc_id, exc)


def retrieve_wiki(query: str, n_results: int = 6, doc_id: int | None = None, doc_ids: list[int] | None = None) -> str:
    """Semantic search over the wiki collection. Returns a prompt-ready string."""
    try:
        col = wrap(_client.get_collection(WIKI_COLLECTION))
    except Exception:
        return ""

    count = col.count()
    if count == 0:
        return ""

    k = min(n_results, count)
    query_embedding = get_model().encode(query).tolist()
    kwargs: dict = {"query_embeddings": [query_embedding], "n_results": k}
    if doc_ids:
        kwargs["where"] = {"doc_id": {"$in": doc_ids}}
    elif doc_id is not None:
        kwargs["where"] = {"doc_id": {"$eq": doc_id}}

    results = col.query(**kwargs)
    documents = (results.get("documents") or [[]])[0]
    metadatas = (results.get("metadatas") or [[]])[0]

    parts = []
    for i, text in enumerate(documents):
        meta = metadatas[i] if i < len(metadatas) else {}
        parts.append(f"[{meta.get('title', '?')}]\n{text}")
    return "\n\n".join(parts)
