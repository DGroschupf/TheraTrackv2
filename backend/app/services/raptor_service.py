"""
RAPTOR — Recursive Abstractive Processing for Tree-Organized Retrieval.

Tree structure stored in ChromaDB collection `raptor_wiki` (wiki documents)
and `raptor_protocols` (therapy session protocols).

Every node carries strict page-number metadata so any retrieved chunk can be
traced back to an exact page in the source PDF / protocol record.

Node metadata schema
────────────────────
  doc_id       int          wiki document id (or protocol_id for protocols)
  level        int          0 = leaf chunk, 1/2/3 = summary levels
  node_id      str          f"doc{doc_id}_L{level}_N{index}"
  pages_json   str          JSON list of int page numbers, e.g. "[1,2,3]"
  children_json str         JSON list of child node_ids (summary nodes only)
  title        str          document / protocol title
  source       str          original filename

Retrieval modes
───────────────
  collapsed_retrieval   — query all levels simultaneously (Wiki: best recall)
  tree_traversal        — top-down: pick best root→children recursively (Protocols)
"""

from __future__ import annotations

import asyncio
import json
import logging
import re

import numpy as np

logger = logging.getLogger(__name__)

RAPTOR_WIKI_COLLECTION = "raptor_wiki"
RAPTOR_PROTOCOLS_COLLECTION = "raptor_protocols"

MAX_LEVELS = 3
MIN_CHUNKS_FOR_TREE = 6      # skip tree if fewer leaf nodes
TARGET_CLUSTER_SIZE = 6      # target nodes per cluster
MAX_SUMMARIZE_CONCURRENT = 3 # max parallel Ollama calls during tree build


# ── helpers ───────────────────────────────────────────────────────────────────

def _chroma():
    from app.services.chroma_crypto import wrap_client
    from app.services.rag_service import _client
    # Wrapped so document payloads (protocol chunks, RAPTOR summaries) are
    # encrypted at rest with the vault key — see chroma_crypto.
    return wrap_client(_client)


def _model():
    from app.services.rag_service import get_model
    return get_model()


def chunk_pages(
    pages_content: list[tuple[int, str]],
    words_per_chunk: int = 90,
    overlap_words: int = 15,
) -> list[tuple[str, list[int]]]:
    """
    Split page texts into overlapping word-window chunks.

    Returns list of (chunk_text, [page_number]) so every chunk carries an exact
    page provenance. Chunks never cross page boundaries.
    """
    result: list[tuple[str, list[int]]] = []
    for page_num, text in pages_content:
        words = text.split()
        if not words:
            continue
        i = 0
        while i < len(words):
            chunk = " ".join(words[i : i + words_per_chunk])
            if chunk.strip():
                result.append((chunk, [page_num]))
            if i + words_per_chunk >= len(words):
                break
            i += words_per_chunk - overlap_words
    return result


def _cluster(embeddings: np.ndarray, n_clusters: int) -> np.ndarray:
    """
    UMAP dimensionality reduction → Gaussian Mixture Model soft clustering.
    Falls back to AgglomerativeClustering if UMAP or GMM fails.
    """
    n = len(embeddings)
    n_clusters = max(2, min(n_clusters, n - 1))
    try:
        import warnings

        import umap
        from sklearn.mixture import GaussianMixture

        n_components = min(10, n - 1)
        n_neighbors = min(15, n - 1)
        reducer = umap.UMAP(
            n_components=n_components,
            n_neighbors=n_neighbors,
            metric="cosine",
            random_state=42,
            low_memory=True,
        )
        with warnings.catch_warnings():
            # random_state intentionally fixed for reproducible clusters; UMAP
            # warns that this disables parallelism — expected, not actionable.
            warnings.filterwarnings("ignore", category=UserWarning, module="umap")
            reduced = reducer.fit_transform(embeddings)
        gm = GaussianMixture(
            n_components=n_clusters, covariance_type="full", random_state=42
        )
        gm.fit(reduced)
        return gm.predict(reduced)
    except Exception as exc:
        logger.warning("UMAP/GMM failed (%s) — falling back to agglomerative", exc)
        from sklearn.cluster import AgglomerativeClustering

        ac = AgglomerativeClustering(
            n_clusters=n_clusters, metric="cosine", linkage="average"
        )
        return ac.fit_predict(embeddings)


async def _summarize(texts: list[str], context_hint: str = "", label_hint: str = "") -> str:
    """Generate a cluster summary via the local LLM (no thinking tokens)."""
    from app.services.ai_service import MODEL_PROTOCOL, _local_create, _think_body

    combined = "\n\n---\n\n".join(texts[:10])
    hint = f" (Kontext: {context_hint})" if context_hint else ""
    prompt = (
        f"Fasse folgende Textabschnitte{hint} in einem prägnanten deutschen Absatz zusammen. "
        "Behalte alle Diagnosen, Fachbegriffe, Methoden und klinisch relevanten Fakten bei:\n\n"
        f"{combined}"
    )
    try:
        # priority="low": one cluster summary per call, so queuing behind an
        # in-flight one bounds a waiting chat message to a single short
        # generation instead of the whole tree build.
        resp = await _local_create(
            model=MODEL_PROTOCOL,
            messages=[{"role": "user", "content": prompt}],
            extra_body=_think_body(MODEL_PROTOCOL, False),
            max_tokens=350,
            priority="low",
            label=f"RAPTOR: {label_hint or context_hint}" if (label_hint or context_hint) else "RAPTOR-Zusammenfassung",
        )
        return resp.choices[0].message.content or combined[:400]
    except Exception as exc:
        logger.warning("Summarization failed: %s", exc)
        return combined[:400]


# ── tree builder ──────────────────────────────────────────────────────────────

async def build_raptor_tree(
    doc_id: int,
    pages_content: list[tuple[int, str]],
    title: str,
    source: str = "",
    collection_name: str = RAPTOR_WIKI_COLLECTION,
    extra_metadata: dict | None = None,
    on_progress: object | None = None,  # callable(str) → None
    queue_label: str | None = None,
) -> dict:
    """
    Build a full RAPTOR tree for one document.

    1. Chunk pages with page-number provenance.
    2. Embed leaves → insert into ChromaDB (level=0).
    3. Cluster → summarise → insert level-N nodes, storing children_json and
       the union of all descendant page numbers.
    4. Recurse until < MIN_CHUNKS_FOR_TREE nodes remain.

    Returns {"leaf_count": int, "summary_count": int, "levels": int}.
    """
    col = _chroma().get_or_create_collection(collection_name)
    model = _model()

    # Remove any existing tree for this doc
    try:
        col.delete(where={"doc_id": {"$eq": doc_id}})
    except Exception:
        pass

    chunks = chunk_pages(pages_content)
    if not chunks:
        return {"leaf_count": 0, "summary_count": 0, "levels": 0}

    texts = [c[0] for c in chunks]
    page_lists = [c[1] for c in chunks]

    # ── level 0: leaves ───────────────────────────────────────────────────────
    import asyncio
    leaf_embeddings = await asyncio.to_thread(lambda: model.encode(texts).tolist())
    base_meta = extra_metadata or {}
    leaf_ids: list[str] = []

    for i, (text, emb, pages) in enumerate(zip(texts, leaf_embeddings, page_lists)):
        nid = f"doc{doc_id}_L0_N{i}"
        col.upsert(
            ids=[nid],
            embeddings=[emb],
            documents=[text],
            metadatas=[{
                **base_meta,
                "doc_id": doc_id,
                "level": 0,
                "node_id": nid,
                "pages_json": json.dumps(sorted(set(pages))),
                "children_json": "[]",
                "title": title,
                "source": source,
            }],
        )
        leaf_ids.append(nid)

    # ── recursive summarisation ───────────────────────────────────────────────
    cur_ids = leaf_ids
    cur_texts = texts
    cur_embeddings = np.array(leaf_embeddings)
    cur_pages = [sorted(set(p)) for p in page_lists]
    summary_count = 0

    sem = asyncio.Semaphore(MAX_SUMMARIZE_CONCURRENT)

    async def _safe_summarize(t: list[str]) -> str:
        async with sem:
            return await _summarize(t, context_hint=title, label_hint=queue_label or title)

    for level in range(1, MAX_LEVELS + 1):
        n = len(cur_ids)
        if n < MIN_CHUNKS_FOR_TREE:
            break

        n_clusters = max(2, n // TARGET_CLUSTER_SIZE + 1)
        labels = await asyncio.to_thread(_cluster, cur_embeddings, n_clusters)

        # Build cluster groups
        clusters: dict[int, list[int]] = {}
        for i, lbl in enumerate(labels):
            clusters.setdefault(int(lbl), []).append(i)

        # Summarise all clusters in parallel (bounded by semaphore), reporting progress
        cluster_items = list(clusters.items())
        total_clusters = len(cluster_items)
        done_count = 0

        if on_progress:
            on_progress(f"L{level}: 0/{total_clusters}")

        async def _summarize_with_progress(texts: list[str]) -> str:
            nonlocal done_count
            result = await _safe_summarize(texts)
            done_count += 1
            if on_progress:
                on_progress(f"L{level}: {done_count}/{total_clusters}")
            return result

        summaries = await asyncio.gather(*[
            _summarize_with_progress([cur_texts[i] for i in indices])
            for _, indices in cluster_items
        ])

        new_ids, new_texts, new_embeddings, new_pages_list = [], [], [], []
        summary_embeddings = await asyncio.to_thread(lambda: model.encode(summaries).tolist())

        for (cluster_idx, indices), summary, s_emb in zip(
            cluster_items, summaries, summary_embeddings
        ):
            inherited_pages = sorted(set(p for i in indices for p in cur_pages[i]))
            child_ids = [cur_ids[i] for i in indices]
            nid = f"doc{doc_id}_L{level}_N{len(new_ids)}"

            col.upsert(
                ids=[nid],
                embeddings=[s_emb],
                documents=[summary],
                metadatas=[{
                    **base_meta,
                    "doc_id": doc_id,
                    "level": level,
                    "node_id": nid,
                    "pages_json": json.dumps(inherited_pages),
                    "children_json": json.dumps(child_ids),
                    "title": title,
                    "source": source,
                }],
            )
            new_ids.append(nid)
            new_texts.append(summary)
            new_embeddings.append(s_emb)
            new_pages_list.append(inherited_pages)
            summary_count += 1

        cur_ids = new_ids
        cur_texts = new_texts
        cur_embeddings = np.array(new_embeddings)
        cur_pages = new_pages_list

    return {"leaf_count": len(leaf_ids), "summary_count": summary_count, "levels": level - 1}


def delete_raptor_tree(doc_id: int, collection_name: str = RAPTOR_WIKI_COLLECTION) -> None:
    try:
        col = _chroma().get_collection(collection_name)
        col.delete(where={"doc_id": {"$eq": doc_id}})
    except Exception as exc:
        logger.warning("delete_raptor_tree doc=%d: %s", doc_id, exc)


# ── Task 1: collapsed retrieval (Wiki) ────────────────────────────────────────

def collapsed_retrieval(
    query: str,
    doc_id: int | None = None,
    n_results: int = 6,
    collection_name: str = RAPTOR_WIKI_COLLECTION,
    doc_ids: list[int] | None = None,
) -> list[dict]:
    """
    Query all tree levels simultaneously (best recall for open-domain Wiki questions).

    Returns de-duplicated nodes sorted by relevance:
      [{text, pages, level, node_id, doc_id, title, source}, ...]

    Higher-level summary nodes covering the same pages as their children are
    preferred (they carry broader context while keeping the same citations).
    """
    try:
        col = _chroma().get_collection(collection_name)
    except Exception:
        return []

    count = col.count()
    if count == 0:
        return []

    k = min(n_results * 3, count)
    q_emb = _model().encode([query])[0].tolist()
    kwargs: dict = {"query_embeddings": [q_emb], "n_results": k}
    if doc_ids:
        kwargs["where"] = {"doc_id": {"$in": doc_ids}}
    elif doc_id is not None:
        kwargs["where"] = {"doc_id": {"$eq": doc_id}}

    results = col.query(**kwargs)
    docs = (results.get("documents") or [[]])[0]
    metas = (results.get("metadatas") or [[]])[0]

    nodes = [
        {
            "text": text,
            "pages": json.loads(meta.get("pages_json") or "[]"),
            "level": meta.get("level", 0),
            "node_id": meta.get("node_id", ""),
            "doc_id": meta.get("doc_id"),
            "title": meta.get("title", ""),
            "source": meta.get("source", ""),
        }
        for text, meta in zip(docs, metas)
    ]

    # De-duplicate: for nodes with identical page coverage prefer higher level
    seen: dict[str, dict] = {}
    for node in sorted(nodes, key=lambda x: -x["level"]):
        key = f"{node['doc_id']}::{sorted(node['pages'])}"
        if key not in seen:
            seen[key] = node

    deduped = list(seen.values())[:n_results]
    return deduped


# ── Wiki navigation retrieval: summaries steer, leaves answer ────────────────

def wiki_navigate_retrieval(
    query: str,
    doc_ids: list[int] | None = None,
    n_results: int = 8,
    collection_name: str = RAPTOR_WIKI_COLLECTION,
) -> dict:
    """
    Use the RAPTOR tree the way it is meant to be used: summary levels are
    *navigation*, not context. Per document:

      1. Score the top-level summary nodes against the query.
      2. Beam-descend through children_json, re-ranking children each level.
      3. Collect level-0 leaf chunks (exact text + exact page provenance).
      4. Keep the best top-level summary as a short "Überblick".

    Leaves from all documents are then re-ranked globally by cosine similarity.

    Returns {"leaves": [node, ...], "overviews": [node, ...]} where node is the
    same dict shape as collapsed_retrieval. Empty lists when no tree exists.
    """
    BEAM_WIDTH = 6   # children kept per level during descent
    SEED_TOP = 2     # top-level summaries explored per document

    try:
        col = _chroma().get_collection(collection_name)
    except Exception:
        return {"leaves": [], "overviews": []}
    if col.count() == 0:
        return {"leaves": [], "overviews": []}

    q_emb = np.array(_model().encode([query])[0])
    q_norm = q_emb / (np.linalg.norm(q_emb) + 1e-9)

    def _sims(ids: list[str]) -> list[tuple[str, float]]:
        if not ids:
            return []
        data = col.get(ids=ids, include=["embeddings"])
        got_ids = data.get("ids") or []
        raw = data.get("embeddings")
        embs = np.array(raw) if raw is not None and len(raw) > 0 else np.array([])
        if embs.size == 0:
            return [(i, 0.0) for i in ids]
        norms = np.linalg.norm(embs, axis=1, keepdims=True) + 1e-9
        scores = (embs / norms) @ q_norm
        return list(zip(got_ids, scores.tolist()))

    def _meta_to_node(text: str, meta: dict, score: float) -> dict:
        return {
            "text": text,
            "pages": json.loads(meta.get("pages_json") or "[]"),
            "level": meta.get("level", 0),
            "node_id": meta.get("node_id", ""),
            "doc_id": meta.get("doc_id"),
            "title": meta.get("title", ""),
            "source": meta.get("source", ""),
            "score": score,
        }

    # Resolve target documents
    if not doc_ids:
        all_meta = col.get(include=["metadatas"], limit=10000).get("metadatas") or []
        doc_ids = sorted({m.get("doc_id") for m in all_meta if m.get("doc_id") is not None})

    all_leaves: list[dict] = []
    overviews: list[dict] = []
    seen_leaf_ids: set[str] = set()

    def _add_leaf(node: dict) -> None:
        if node["node_id"] not in seen_leaf_ids:
            seen_leaf_ids.add(node["node_id"])
            all_leaves.append(node)

    for d in doc_ids:
        where_doc = {"doc_id": {"$eq": d}}
        metas = col.get(where=where_doc, include=["metadatas"], limit=10000).get("metadatas") or []
        if not metas:
            continue
        max_level = max(m.get("level", 0) for m in metas)

        if max_level == 0:
            # No tree (small doc) — query leaves directly
            res = col.query(query_embeddings=[q_emb.tolist()], n_results=min(4, len(metas)), where=where_doc)
            leaf_ids0 = (res.get("ids") or [[]])[0]
            scores0 = dict(_sims(leaf_ids0))
            for text, meta in zip(
                (res.get("documents") or [[]])[0],
                (res.get("metadatas") or [[]])[0],
            ):
                _add_leaf(_meta_to_node(text, meta, scores0.get(meta.get("node_id", ""), 0.0)))
            continue

        # Seed: best top-level summaries for this doc
        top_res = col.query(
            query_embeddings=[q_emb.tolist()],
            n_results=SEED_TOP,
            where={"$and": [where_doc, {"level": {"$eq": max_level}}]},
            include=["documents", "metadatas", "distances"],
        )
        seed_ids = (top_res.get("ids") or [[]])[0]
        if not seed_ids:
            continue

        # Best seed becomes the document overview (cosine-scored like the leaves)
        seed_scores = dict(_sims(seed_ids))
        overviews.append(_meta_to_node(
            (top_res.get("documents") or [[]])[0][0],
            (top_res.get("metadatas") or [[]])[0][0],
            seed_scores.get(seed_ids[0], 0.0),
        ))

        # Beam descent through children_json down to leaves
        candidate_ids = seed_ids
        for _level in range(max_level, 0, -1):
            child_ids: list[str] = []
            node_data = col.get(ids=candidate_ids, include=["metadatas"])
            for meta in (node_data.get("metadatas") or []):
                child_ids.extend(json.loads(meta.get("children_json") or "[]"))
            if not child_ids:
                break
            ranked = sorted(_sims(child_ids), key=lambda x: -x[1])
            candidate_ids = [i for i, _ in ranked[:BEAM_WIDTH]]

        # Collect leaves reached by descent
        leaf_data = col.get(ids=candidate_ids, include=["documents", "metadatas"])
        leaf_scores = dict(_sims(candidate_ids))
        for text, meta in zip(leaf_data.get("documents") or [], leaf_data.get("metadatas") or []):
            if meta.get("level", 0) == 0:
                _add_leaf(_meta_to_node(text, meta, leaf_scores.get(meta.get("node_id", ""), 0.0)))

    # Direct leaf search as a safety net: the beam can follow a misleading
    # summary path and miss the page where the query terms literally appear.
    leaf_where: dict = {"level": {"$eq": 0}}
    if doc_ids:
        leaf_where = {"$and": [{"doc_id": {"$in": list(doc_ids)}}, leaf_where]}
    try:
        direct = col.query(
            query_embeddings=[q_emb.tolist()],
            n_results=min(n_results, col.count()),
            where=leaf_where,
        )
        direct_ids = (direct.get("ids") or [[]])[0]
        direct_scores = dict(_sims(direct_ids))
        for text, meta in zip(
            (direct.get("documents") or [[]])[0],
            (direct.get("metadatas") or [[]])[0],
        ):
            _add_leaf(_meta_to_node(text, meta, direct_scores.get(meta.get("node_id", ""), 0.0)))
    except Exception:
        pass

    # Keyword candidates: fetch leaves that literally contain the longest query
    # terms — embeddings alone can rank the exact-terminology page below top-k.
    key_terms = sorted({t for t in re.findall(r"\w{6,}", query)}, key=len, reverse=True)[:4]
    variants: set[str] = set()
    for t in key_terms:
        variants.update({t, t.lower(), t.capitalize()})
    if variants:
        clauses = [{"$contains": v} for v in variants]
        where_doc_clause = clauses[0] if len(clauses) == 1 else {"$or": clauses}
        try:
            kw = col.get(
                where=leaf_where, where_document=where_doc_clause,
                include=["documents", "metadatas"], limit=30,
            )
            kw_ids = kw.get("ids") or []
            kw_scores = dict(_sims(kw_ids))
            for text, meta in zip(kw.get("documents") or [], kw.get("metadatas") or []):
                _add_leaf(_meta_to_node(text, meta, kw_scores.get(meta.get("node_id", ""), 0.0)))
        except Exception:
            pass

    # Lexical boost: embedding similarity alone misses exact terminology hits,
    # so leaves literally containing the query terms move up the ranking.
    terms = [w for w in re.findall(r"\w{4,}", query.lower())]
    if terms:
        for node in all_leaves:
            text_low = node["text"].lower()
            matched = sum(1 for t in terms if t in text_low)
            node["score"] += 0.25 * (matched / len(terms))

    ranked_leaves = sorted(all_leaves, key=lambda x: -x["score"])
    overviews.sort(key=lambda x: -x["score"])
    return {"leaves": ranked_leaves[:n_results], "overviews": overviews[:2]}


# ── Task 2: tree-traversal retrieval (Protocols) ─────────────────────────────

def tree_traversal_retrieval(
    query: str,
    doc_id: int | None = None,
    n_results: int = 5,
    collection_name: str = RAPTOR_PROTOCOLS_COLLECTION,
) -> list[dict]:
    """
    Top-down RAPTOR tree traversal — designed for the Protokoll module.

    Algorithm:
      1. Find the highest level in the tree.
      2. Score all top-level nodes by cosine similarity to the query.
      3. Take the top-k most relevant; expand their children.
      4. Re-score children, keep top-k; expand again.
      5. Repeat until level-0 (leaf) nodes reached.
      6. Return leaf nodes + inherited metadata.

    This is more precise than collapsed retrieval when you need the exact
    source passages (with provenance) rather than a broad overview.
    """
    try:
        col = _chroma().get_collection(collection_name)
    except Exception:
        return []

    count = col.count()
    if count == 0:
        return []

    q_emb = np.array(_model().encode([query])[0])

    where_base: dict = {"doc_id": {"$eq": doc_id}} if doc_id is not None else {}

    # Determine max level in tree
    all_meta_result = col.get(
        where=where_base if where_base else None,
        include=["metadatas"],
        limit=10000,
    )
    all_metas = all_meta_result.get("metadatas") or []
    if not all_metas:
        return []

    max_level = max(m.get("level", 0) for m in all_metas)
    if max_level == 0:
        # Flat collection — fall back to collapsed retrieval
        return collapsed_retrieval(query, doc_id=doc_id, n_results=n_results,
                                   collection_name=collection_name)

    def _cosine_rank(ids: list[str], top_k: int) -> list[str]:
        """Fetch embeddings for ids, rank by cosine sim, return top_k ids."""
        if not ids:
            return []
        data = col.get(ids=ids, include=["embeddings"])
        embs = np.array(data.get("embeddings") or [])
        if len(embs) == 0:
            return ids[:top_k]
        norms = np.linalg.norm(embs, axis=1, keepdims=True) + 1e-9
        sims = (embs / norms) @ q_emb / (np.linalg.norm(q_emb) + 1e-9)
        ranked = np.argsort(-sims)[:top_k]
        return [ids[i] for i in ranked]

    # Step 1 — seed with top-level nodes
    top_level_where: dict
    if where_base:
        top_level_where = {"$and": [where_base, {"level": {"$eq": max_level}}]}
    else:
        top_level_where = {"level": {"$eq": max_level}}

    top_res = col.query(
        query_embeddings=[q_emb.tolist()],
        n_results=min(4, count),
        where=top_level_where,
    )
    candidate_ids = (top_res.get("ids") or [[]])[0]

    # Step 2 — traverse downward through children_json
    for level in range(max_level - 1, -1, -1):
        child_ids: list[str] = []
        if candidate_ids:
            node_data = col.get(ids=candidate_ids, include=["metadatas"])
            for meta in (node_data.get("metadatas") or []):
                children = json.loads(meta.get("children_json") or "[]")
                child_ids.extend(children)

        if not child_ids:
            break

        # Re-rank children by query relevance
        candidate_ids = _cosine_rank(child_ids, top_k=min(n_results + 2, len(child_ids)))

    # Step 3 — collect final nodes with full metadata
    if not candidate_ids:
        return []

    final = col.get(
        ids=candidate_ids[:n_results],
        include=["documents", "metadatas"],
    )
    final_docs = final.get("documents") or []
    final_metas = final.get("metadatas") or []

    return [
        {
            "text": text,
            "pages": json.loads(meta.get("pages_json") or "[]"),
            "level": meta.get("level", 0),
            "node_id": meta.get("node_id", ""),
            "doc_id": meta.get("doc_id"),
            "title": meta.get("title", ""),
            "source": meta.get("source", ""),
            # protocol-specific fields (present when indexing protocols)
            "session_date": meta.get("session_date", ""),
            "patient_id": meta.get("patient_id"),
            "protocol_id": meta.get("protocol_id"),
        }
        for text, meta in zip(final_docs, final_metas)
    ]
