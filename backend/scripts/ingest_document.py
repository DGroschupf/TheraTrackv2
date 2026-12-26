"""Ingest a PDF into the local ChromaDB vector store.

Extracts text page by page with pdfplumber, splits it into overlapping
chunks, embeds each chunk with German-MedBERT and stores everything in a
persistent ChromaDB collection. Re-running the script for an existing
collection clears it first, so documents can be updated at any time.

Usage:
    python ingest_document.py --file path/to/file.pdf --collection icd10
"""

import time
from pathlib import Path

import chromadb
import click
import pdfplumber
from sentence_transformers import SentenceTransformer

EMBEDDING_MODEL = "smanjil/German-MedBERT"

# Anchor the store to backend/data/chroma regardless of the working
# directory, so the script and the API server always use the same store.
CHROMA_PATH = Path(__file__).resolve().parents[1] / "data" / "chroma"

# ~500 tokens per chunk with ~50 tokens overlap, approximated as
# 4 characters per token.
CHUNK_SIZE = 2000
CHUNK_OVERLAP = 200


def chunk_text(text: str, chunk_size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """Split text into overlapping character-based chunks."""
    chunks = []
    start = 0
    while start < len(text):
        end = start + chunk_size
        chunk = text[start:end].strip()
        if chunk:
            chunks.append(chunk)
        if end >= len(text):
            break
        start = end - overlap
    return chunks


@click.command()
@click.option(
    "--file",
    "file_path",
    required=True,
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    help="Path to the PDF file to ingest.",
)
@click.option(
    "--collection",
    "collection_name",
    default="documents",
    show_default=True,
    help="Name of the ChromaDB collection to store the document in.",
)
def main(file_path: Path, collection_name: str) -> None:
    """Ingest a PDF into a ChromaDB collection as German-MedBERT embeddings."""
    start_time = time.time()

    click.echo(f"Loading embedding model '{EMBEDDING_MODEL}' (downloads ~400 MB on first run)...")
    model = SentenceTransformer(EMBEDDING_MODEL)

    client = chromadb.PersistentClient(path=str(CHROMA_PATH))
    try:
        client.delete_collection(collection_name)
        click.echo(f"Existing collection '{collection_name}' cleared for re-ingestion.")
    except Exception:
        pass
    collection = client.create_collection(collection_name)

    source = file_path.name
    pages_processed = 0
    total_chunks = 0

    click.echo(f"Ingesting '{source}' into collection '{collection_name}'...")
    with pdfplumber.open(file_path) as pdf:
        num_pages = len(pdf.pages)
        for page_number, page in enumerate(pdf.pages, start=1):
            text = page.extract_text() or ""
            pages_processed += 1

            chunks = chunk_text(text)
            if chunks:
                embeddings = model.encode(chunks, show_progress_bar=False).tolist()
                collection.add(
                    ids=[f"{source}-p{page_number}-c{i}" for i in range(len(chunks))],
                    documents=chunks,
                    embeddings=embeddings,
                    metadatas=[
                        {"source": source, "page": page_number, "chunk_index": i}
                        for i in range(len(chunks))
                    ],
                )
                total_chunks += len(chunks)

            if page_number % 25 == 0 or page_number == num_pages:
                click.echo(f"  {page_number}/{num_pages} pages processed, {total_chunks} chunks created")

    elapsed = time.time() - start_time
    click.echo(
        f"Done: {pages_processed} pages processed, {total_chunks} chunks created "
        f"in {elapsed:.1f} s"
    )
    click.echo(f"Collection '{collection_name}' stored at {CHROMA_PATH}")


if __name__ == "__main__":
    main()
