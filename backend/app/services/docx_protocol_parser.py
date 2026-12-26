"""Parse a Word (.docx) file into one or more session protocols.

A single Word document often holds many session protocols back to back, each
carrying the same schema. The session marker ``Sitzung Nr.: 15`` may sit on its
own title line (``Sitzung Nr.: 43; LZT S13``) or embedded in a combined header
row such as::

    Behandlungsprotokoll
    Patient*in: Max Mustermann    Datum: 01.10.25    Sitzung Nr.: 15

This module splits the document wherever a paragraph *contains* the session
marker, lifts the patient name / date / session number out of that header row,
drops the ``Behandlungsprotokoll`` doc-title and name/date remnants, and converts
each protocol body to simple HTML for the rich-text editor.
"""
from __future__ import annotations

import io
import re
from html import escape
from typing import TypedDict

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.paragraph import Paragraph

# A protocol starts wherever a paragraph carries the session marker — on its own
# title line or inside a combined header row. Colon optional ("Sitzung Nr.: 2",
# "Sitzung Nr. 2", "Sitzung Nr 2"); an antrag-phase code may sit between the
# label and the number ("Sitzung Nr.: KZT 1", "Sitzung Nr.: LZT"); a digit or a
# known phase word must still follow somewhere so prose like "letzte Sitzung"
# never matches.
TITLE_RE = re.compile(r"sitzung\s*nr\.?\s*:?\s*(?:[a-zäöü]{1,12}\s*)?\d", re.IGNORECASE)
# Number right after the session marker — e.g. 15 in "... Sitzung Nr.: 15".
# Deliberately does NOT allow a phase code in between: this stays the plain
# "cumulative session count" reading, so a phase marker like "KZT 1" never gets
# misread as an ordinal (see session_marker_raw / epm_attribution_service for
# the antrag-phase case).
SESSION_NO_RE = re.compile(r"sitzung\s*nr\.?\s*:?\s*(\d+)", re.IGNORECASE)
# Verbatim "Sitzung Nr...." field text, e.g. "Sitzung Nr.: KZT 1; S4" — the raw
# input the AI-based EPM-attribution step reads antrag-type + phase-session-no
# from when SESSION_NO_RE can't resolve a plain cumulative number.
SESSION_MARKER_RAW_RE = re.compile(r"sitzung\s*nr\.?\s*:?\s*.+$", re.IGNORECASE)
# EPM/session marker in the title, e.g. "LZT S13", "T1", "P3", "S12".
EPM_RE = re.compile(r"\b([A-Za-zÄÖÜ]{1,4}\s*\d+|[TPS]\d+)\b")
# A German date like 12.03.2024 or 3.4.24 — a header signal.
DATE_RE = re.compile(r"\b\d{1,2}\.\d{1,2}\.\d{2,4}\b")
# Patient name inside a combined header: "Patient*in: Max Mustermann". Stops at a
# tab, a run of spaces, or the next labelled field.
PATIENT_RE = re.compile(
    r"patient\*?in\s*:?\s*(.+?)(?:\t|\s{2,}|datum\b|sitzung\b|$)", re.IGNORECASE
)
# Date attached to a "Datum:" label — preferred over a bare date match.
DATUM_RE = re.compile(r"datum\s*:?\s*(\d{1,2}\.\d{1,2}\.\d{2,4})", re.IGNORECASE)
# Standalone document-title line to drop, e.g. "Behandlungsprotokoll".
DOC_TITLE_RE = re.compile(r"^(behandlungs)?protokoll$", re.IGNORECASE)


class ParsedProtocol(TypedDict):
    title: str
    body_html: str
    session_no: int | None
    epm_hint: str | None
    patient_name: str | None
    session_date: str | None
    session_marker_raw: str | None


def _para_to_html(para: Paragraph) -> str:
    """Render one paragraph to HTML, keeping bold/italic/underline runs and lists."""
    parts: list[str] = []
    for run in para.runs:
        text = escape(run.text)
        if not text:
            continue
        if run.bold:
            text = f"<b>{text}</b>"
        if run.italic:
            text = f"<i>{text}</i>"
        if run.underline:
            text = f"<u>{text}</u>"
        parts.append(text)
    inner = "".join(parts) or escape(para.text)
    if _is_list_paragraph(para):
        return f"<li>{inner}</li>"
    return f"<p>{inner}</p>"


def _is_list_paragraph(para: Paragraph) -> bool:
    """True for a list item — either Word numbering (numPr) or a List* style."""
    style = (para.style.name or "").lower() if para.style else ""
    if "list" in style:
        return True
    try:
        pPr = para._p.pPr
        return pPr is not None and pPr.numPr is not None
    except AttributeError:
        return False


def _wrap_lists(html_parts: list[str]) -> str:
    """Wrap consecutive <li> items in a single <ul>."""
    out: list[str] = []
    in_list = False
    for part in html_parts:
        is_li = part.startswith("<li>")
        if is_li and not in_list:
            out.append("<ul>")
            in_list = True
        elif not is_li and in_list:
            out.append("</ul>")
            in_list = False
        out.append(part)
    if in_list:
        out.append("</ul>")
    return "".join(out)


def _is_header_line(para: Paragraph) -> bool:
    """A name/date/doc-title remnant: empty, a date, the "Behandlungsprotokoll"
    doc title, or a short name-like line with no sentence punctuation. List items
    are never headers."""
    if _is_list_paragraph(para):
        return False
    t = (para.text or "").strip()
    if not t:
        return True
    if DOC_TITLE_RE.match(t):
        return True
    if DATE_RE.search(t):
        return True
    words = t.split()
    return len(words) <= 4 and not re.search(r"[.!?:]$", t) and len(t) < 40


def _strip_header_run(paragraphs: list[Paragraph], reverse: bool) -> list[Paragraph]:
    """Peel a leading (or trailing, if reverse) run of header-like paragraphs, but
    only commit the strip when the run actually contains a date or the doc-title —
    the reliable header signals — so short body lines and list bullets survive."""
    seq = list(reversed(paragraphs)) if reverse else paragraphs
    run_len = 0
    has_anchor = False
    for p in seq:
        if not _is_header_line(p):
            break
        run_len += 1
        t = (p.text or "").strip()
        if DATE_RE.search(t) or DOC_TITLE_RE.match(t):
            has_anchor = True
    if not has_anchor:
        # Still drop purely-empty edges even without a date/doc-title.
        run_len = 0
        for p in seq:
            if (p.text or "").strip() or _is_list_paragraph(p):
                break
            run_len += 1
    kept = seq[run_len:]
    return list(reversed(kept)) if reverse else kept


def _clean_body(paragraphs: list[Paragraph]) -> str:
    """Drop leading/trailing name/date/doc-title remnants, then render to HTML."""
    body = _strip_header_run(paragraphs, reverse=False)
    body = _strip_header_run(body, reverse=True)
    html_parts = [_para_to_html(p) for p in body if (p.text or "").strip() or _is_list_paragraph(p)]
    return _wrap_lists(html_parts)


def _extract_epm(title: str) -> str | None:
    # Prefer the tail after a separator (e.g. "; LZT S13" -> "LZT S13").
    tail = re.split(r"[;·|]", title)
    if len(tail) > 1:
        candidate = tail[-1].strip()
        if candidate:
            return candidate
    m = EPM_RE.search(title)
    return m.group(1).strip() if m else None


def _extract_session_marker_raw(raw_title: str) -> str | None:
    """Verbatim 'Sitzung Nr...' field text, e.g. 'Sitzung Nr.: KZT 1; S4' — kept
    whole (unlike _extract_epm, which discards the antrag-type prefix) so a
    later AI-based attribution step can read the antrag-phase code and the
    in-phase session number out of it."""
    m = SESSION_MARKER_RAW_RE.search(raw_title)
    return m.group(0).strip() if m else None


def _parse_header(raw_title: str) -> tuple[str | None, str | None]:
    """Lift patient name and date out of a combined header row. Returns
    (patient_name, session_date) — either may be None."""
    pm = PATIENT_RE.search(raw_title)
    patient_name = pm.group(1).strip() if pm and pm.group(1).strip() else None
    dm = DATUM_RE.search(raw_title)
    if dm:
        session_date = dm.group(1)
    else:
        bare = DATE_RE.search(raw_title)
        session_date = bare.group(0) if bare else None
    return patient_name, session_date


def _synthetic_para(text: str, doc) -> Paragraph:
    """A stand-in Paragraph carrying joined text — used to fold a table row into a
    single line so a header laid out across table cells is seen as one line."""
    p = OxmlElement("w:p")
    r = OxmlElement("w:r")
    t = OxmlElement("w:t")
    t.set(qn("xml:space"), "preserve")
    t.text = text
    r.append(t)
    p.append(r)
    return Paragraph(p, doc)


def _iter_block_paragraphs(doc) -> list[Paragraph]:
    """Flatten the document body in reading order. Body paragraphs pass through
    unchanged; each table row is collapsed into one synthetic paragraph (cell
    texts joined by tabs, merged-cell duplicates removed) so a header row spread
    across cells matches the combined-header logic. python-docx's doc.paragraphs
    skips tables entirely, which is why header-in-table docs went unrecognised."""
    out: list[Paragraph] = []
    for child in doc.element.body.iterchildren():
        if child.tag == qn("w:p"):
            out.append(Paragraph(child, doc))
        elif child.tag == qn("w:tbl"):
            table = Table(child, doc)
            for row in table.rows:
                seen = set()
                cell_texts: list[str] = []
                for cell in row.cells:
                    key = id(cell._tc)
                    if key in seen:
                        continue
                    seen.add(key)
                    txt = " ".join((cell.text or "").split()).strip()
                    if txt:
                        cell_texts.append(txt)
                if cell_texts:
                    out.append(_synthetic_para("\t".join(cell_texts), doc))
    return out


def parse_protocols(file_bytes: bytes) -> list[ParsedProtocol]:
    """Split a .docx into protocols, one per paragraph carrying 'Sitzung Nr.:'.

    Handles the session marker on its own line, inside a combined header row, or
    laid out across the cells of a header table.
    """
    doc = Document(io.BytesIO(file_bytes))
    paragraphs = _iter_block_paragraphs(doc)

    # Indices of paragraphs carrying the session marker — the split points.
    title_idx = [i for i, p in enumerate(paragraphs) if TITLE_RE.search(p.text or "")]
    if not title_idx:
        return []

    protocols: list[ParsedProtocol] = []
    for n, start in enumerate(title_idx):
        end = title_idx[n + 1] if n + 1 < len(title_idx) else len(paragraphs)
        raw_title = " ".join((paragraphs[start].text or "").split()).strip()
        patient_name, session_date = _parse_header(raw_title)
        no_match = SESSION_NO_RE.search(raw_title)
        session_no = int(no_match.group(1)) if no_match else None
        session_marker_raw = _extract_session_marker_raw(raw_title)

        # A combined header row (carries patient/date labels) makes an ugly title;
        # normalise it to "Sitzung Nr.: N" when a plain cumulative number was
        # found. When the marker instead carries an antrag-phase code ("KZT 1;
        # S4") session_no is None — fall back to the verbatim marker text so the
        # title stays readable and the AI-attribution step still has something
        # to read. A bare title line is kept verbatim.
        is_combined = bool(patient_name or DATUM_RE.search(raw_title) or "patient" in raw_title.lower())
        if is_combined:
            if session_no is not None:
                title = f"Sitzung Nr.: {session_no}"
                epm_hint = None
            else:
                title = session_marker_raw or raw_title
                epm_hint = _extract_epm(raw_title)
        else:
            title = raw_title
            epm_hint = _extract_epm(raw_title)

        protocols.append(ParsedProtocol(
            title=title,
            body_html=_clean_body(paragraphs[start + 1:end]),
            session_no=session_no,
            epm_hint=epm_hint,
            patient_name=patient_name,
            session_date=session_date,
            session_marker_raw=session_marker_raw,
        ))
    return protocols
