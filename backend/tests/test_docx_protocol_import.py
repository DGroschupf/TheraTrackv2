"""Tests for Word (.docx) protocol import — single-file parsing and the bulk
(folder) preview endpoint used by the Sammelimport flow.

Builds .docx files in memory with python-docx so no fixtures are needed.
"""
import io

import pytest
from app.services.docx_protocol_parser import parse_protocols
from docx import Document


def _make_docx(*blocks: str) -> bytes:
    """Render paragraphs into an in-memory .docx and return its bytes."""
    doc = Document()
    for text in blocks:
        doc.add_paragraph(text)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def test_parse_single_protocol_with_combined_header():
    data = _make_docx(
        "Behandlungsprotokoll",
        "Patient*in: Max Mustermann    Datum: 01.10.25    Sitzung Nr.: 15",
        "Der Patient berichtet über eine ruhige Woche.",
        "Fortsetzung geplant.",
    )
    protocols = parse_protocols(data)
    assert len(protocols) == 1
    p = protocols[0]
    assert p["session_no"] == 15
    assert p["patient_name"] == "Max Mustermann"
    assert p["session_date"] == "01.10.25"
    assert "ruhige Woche" in p["body_html"]


def test_parse_multiple_protocols_in_one_file():
    data = _make_docx(
        "Sitzung Nr.: 1",
        "Erstgespräch.",
        "Sitzung Nr.: 2",
        "Zweite Sitzung.",
        "Sitzung Nr.: 3",
        "Dritte Sitzung.",
    )
    protocols = parse_protocols(data)
    assert [p["session_no"] for p in protocols] == [1, 2, 3]


def test_parse_returns_empty_without_marker():
    data = _make_docx("Nur Fließtext ohne Sitzungsangabe.", "Noch eine Zeile.")
    assert parse_protocols(data) == []


def test_combined_header_with_antrag_phase_code():
    # "Sitzung Nr.: KZT 1; S4" — an antrag-phase marker, not a plain cumulative
    # number. Must still be recognized as a protocol boundary (previously
    # TITLE_RE required a digit immediately after "Nr.:", so a letter code in
    # between broke detection entirely); session_no stays None (a phase number
    # like "1" here is NOT a cumulative ordinal) and the raw marker is kept
    # verbatim for the AI-attribution step.
    data = _make_docx(
        "Behandlungsprotokoll",
        "Patient*in: Max Mustermann    Datum:    15.04.26                Sitzung Nr.: KZT 1; S4",
        "Der Patient berichtet über eine ruhige Woche.",
    )
    protocols = parse_protocols(data)
    assert len(protocols) == 1
    p = protocols[0]
    assert p["patient_name"] == "Max Mustermann"
    assert p["session_date"] == "15.04.26"
    assert p["session_no"] is None
    assert p["session_marker_raw"] == "Sitzung Nr.: KZT 1; S4"


def test_bare_title_with_lzt_phase_and_leading_cumulative_no():
    # Regression for the module docstring's own example: a bare title line
    # carrying both a plain cumulative count AND a trailing EPM-ish code.
    data = _make_docx("Sitzung Nr.: 43; LZT S13", "Text.")
    protocols = parse_protocols(data)
    assert len(protocols) == 1
    assert protocols[0]["session_no"] == 43


@pytest.fixture()
def protocol_client(db, user):
    """TestClient over the protocols router with auth overridden."""
    import app.api.dependencies as deps
    from app.api import protocols as proto_api
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(proto_api.router, prefix="/api/protocols")
    app.dependency_overrides[deps.get_db] = lambda: db
    app.dependency_overrides[deps.get_current_user] = lambda: user
    return TestClient(app)


def test_bulk_preview_groups_by_file_and_skips_bad(protocol_client):
    good_a = _make_docx("Sitzung Nr.: 1", "Erste.")
    good_b = _make_docx("Sitzung Nr.: 7", "Siebte.", "Sitzung Nr.: 8", "Achte.")
    empty = _make_docx("Kein Marker hier.")
    resp = protocol_client.post(
        "/api/protocols/import/preview-bulk",
        files=[
            ("files", ("a.docx", good_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
            ("files", ("b.docx", good_b, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
            ("files", ("empty.docx", empty, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")),
            ("files", ("notes.txt", b"ignore me", "text/plain")),
        ],
    )
    assert resp.status_code == 200
    body = resp.json()
    # notes.txt is silently skipped; the three .docx files are all reported.
    assert body["file_count"] == 3
    assert body["protocol_count"] == 3  # 1 + 2 + 0

    by_name = {f["filename"]: f for f in body["files"]}
    assert by_name["a.docx"]["count"] == 1
    assert by_name["b.docx"]["count"] == 2
    assert by_name["empty.docx"]["error"] is not None
    assert by_name["empty.docx"]["protocols"] == []


def test_bulk_preview_422_when_no_docx(protocol_client):
    resp = protocol_client.post(
        "/api/protocols/import/preview-bulk",
        files=[("files", ("notes.txt", b"nothing", "text/plain"))],
    )
    assert resp.status_code == 422
