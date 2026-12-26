"""
AI-maintained per-patient clinical summary.

Built in three layers so no protocol is ever dropped, and so a small local model
never has to read the whole therapy at once:

  1. digest   — one cached clinical digest per protocol (SessionProtocol.digest_text).
                Generated once, reused until the protocol is edited.
  2. baseline — digests folded chronologically into the therapy course
                (PatientSummary.summary_text). Refolded rarely.
  3. recent   — what changed in the newest protocols, against the baseline
                (PatientSummary.recent_text). Refreshed after every protocol save.

Every statement carries its source as [P<protocol_id> – <date>], so it can be
traced back to the protocol it came from. The tags survive each fold because the
fold prompts require copying them verbatim.

Batch sizes derive from the model's context window, so a larger model simply
folds fewer times — same code path, less hierarchy.

Consumed by the Wiki therapy-suggestion mode (@patient mentions).
"""

import asyncio
import html
import json
import logging
import os
import re
from typing import NamedTuple

logger = logging.getLogger(__name__)

_HTML_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"[ \t\xa0]+")
_BLANKLINE_RE = re.compile(r"\n{3,}")

# Context window per model tag. Anything unknown gets the backend's default.
# Only the *fold* batch size depends on this — digests are per-protocol and small.
_MODEL_CTX = {
    # MLX
    "mlx-community/Qwen3-14B-4bit": 32768,
    "mlx-community/Qwen3.5-2B-4bit": 8192,
    # Ollama fallback
    "qwen3:14b": 8192,
    "qwen3.5:2b": 4096,
}

# Unknown tag: fall back to whatever the active backend reports.
def _default_ctx() -> int:
    from app.services import local_backend

    return local_backend.NUM_CTX


# Share of the context window the folded input may occupy; the rest is prompt
# scaffold and generated output. ~3 chars per token for German subwords.
_INPUT_CTX_SHARE = 0.55
_CHARS_PER_TOKEN = 3

# Protocols newer than the baseline before it gets refolded.
_BASELINE_STALE_AFTER = 5
# Protocols the "what's new" pass looks at.
_RECENT_PROTOCOL_COUNT = 3
# Guard against pathological fold depth; 2 levels already covers ~300 sessions.
_MAX_FOLD_LEVELS = 3
# Bound parallel Ollama calls — it serializes anyway, more just thrashes VRAM.
_MAX_CONCURRENT = 2

# Process-wide ceiling on concurrent *rebuilds*. The GPU gate in ai_service
# (_LOCAL_GEN_SEM) already serializes generation, but it does nothing about
# memory: a rebuild blocked on that gate still pins an open DB session, every
# decrypted protocol_text for its patient, and the whole digest/fold string
# pyramid. Fan out N rebuilds (group session, or a login that resumes N stuck
# rows) and you get N of those resident at once while only one can ever run —
# which is how this OOMs on a unified-memory Mac, where that RAM competes with
# the resident model weights. Rebuilds therefore queue *before* loading
# anything, so a waiting rebuild costs a coroutine frame and nothing else.
_REBUILD_GATE = asyncio.Semaphore(int(os.environ.get("SUMMARY_MAX_CONCURRENT", "1")))

# Rebuilds queued but not yet started, per patient. A second request for a
# patient that is still waiting folds into the pending one (flags OR-ed) instead
# of queueing redundant work — saving a protocol three times in a row should
# cost one rebuild, not three. A request arriving while a rebuild is already
# *running* is not coalesced: it carries protocols that run missed.
_PENDING: dict[int, dict] = {}

# Serializes same-patient rebuilds. Redundant at the default gate of 1, but
# keeps two rebuilds off one PatientSummary row if SUMMARY_MAX_CONCURRENT is
# raised. Acquired before the gate so a duplicate waits holding nothing.
# Entries are never removed: asyncio.Lock reports locked() False between a
# release and the next waiter resuming, so dropping one there could hand a later
# caller a different lock for the same patient. Bounded by the patient count.
_PATIENT_LOCKS: dict[int, asyncio.Lock] = {}


def clean_text(raw: str) -> str:
    """Strip markup down to readable prose.

    Protocols are frequently pasted out of Word, so they arrive as tag soup with
    HTML entities and inline base64 images. Tags (and therefore the base64 src
    attributes) go first, then entities are decoded, then whitespace collapses —
    otherwise the model spends its context on &nbsp; runs.
    """
    text = _HTML_RE.sub(" ", raw or "")
    text = html.unescape(text)
    text = _WS_RE.sub(" ", text)
    text = _BLANKLINE_RE.sub("\n\n", text)
    return "\n".join(line.strip() for line in text.splitlines()).strip()


# Any bracket opening with P<digit> is a citation group; the "P<digit>" guard
# keeps prose brackets such as [Patient] out of it. Contents are validated in
# repair_citations, which leaves anything it cannot parse untouched.
_CITATION_GROUP_RE = re.compile(r"\[([Pp]\s*\d[^\]]{0,140})\]")
_CITATION_ID_RE = re.compile(r"[Pp]?\s*(\d+)")


def repair_citations(text: str, id_to_date: dict[int, str]) -> str:
    """Normalize every [P…] tag back to the full [P<id> – <date>] form.

    The fold prompts ask for this, but the model drops dates and merges tags into
    lists or ranges often enough that prompting alone cannot be relied on — and a
    tag without its date no longer points at one protocol. Rewriting the tags
    deterministically from the known id→date map is exact, so the prompt rule only
    has to be followed approximately.

    Ids the patient does not actually have are left untouched rather than
    invented into a date; a wrong-looking tag is better than a plausible lie.
    """
    if not text:
        return text

    def _fix(match: re.Match) -> str:
        inner = match.group(1)
        # A range ([P5–P7]) is only expandable to ids we know; a bare "5–7" with
        # no P prefix on the second half is a range, not an id-date pair.
        is_range = bool(re.fullmatch(r"[Pp]?\s*\d+\s*[–—-]\s*[Pp]\s*\d+", inner))
        ids = [int(i) for i in _CITATION_ID_RE.findall(inner)] if is_range else None
        if is_range and ids and len(ids) == 2:
            lo, hi = sorted(ids)
            found = [i for i in sorted(id_to_date) if lo <= i <= hi]
            if found:
                return "[" + "; ".join(f"P{i} – {id_to_date[i]}" for i in found) + "]"
            return match.group(0)

        parts = [p.strip() for p in re.split(r"[;,]", inner) if p.strip()]
        rendered = []
        for part in parts:
            m = _CITATION_ID_RE.match(part)
            if not m:
                return match.group(0)
            pid = int(m.group(1))
            if pid not in id_to_date:
                rendered.append(part)
                continue
            rendered.append(f"P{pid} – {id_to_date[pid]}")
        return "[" + "; ".join(rendered) + "]"

    return _CITATION_GROUP_RE.sub(_fix, text)


def summary_context_text(summary) -> str:
    """Render a PatientSummary row as prompt/context text.

    Single place that decides how the two layers read together, so every consumer
    (chat context, supervision, wiki, AMDP draft) sees the same thing.
    """
    if not summary:
        return ""
    parts = []
    if (summary.summary_text or "").strip():
        parts.append(summary.summary_text.strip())
    if (summary.recent_text or "").strip():
        parts.append("Neu seit den letzten Sitzungen:\n" + summary.recent_text.strip())
    return "\n\n".join(parts)


def _budget_chars(model_tag: str) -> int:
    ctx = _MODEL_CTX.get(model_tag) or _default_ctx()
    return int(ctx * _INPUT_CTX_SHARE) * _CHARS_PER_TOKEN


def _session_date(protocol) -> str:
    return str(protocol.session.date) if protocol.session and protocol.session.date else "?"


def _patient_pseudonym(protocol) -> str:
    assignments = protocol.session.patient_assignments if protocol.session else []
    return assignments[0].patient.pseudonym if assignments and assignments[0].patient else ""


DIGEST_SYSTEM_PROMPT = """Du bist klinischer Assistent für einen Psychotherapeuten.
Fasse das folgende Sitzungsprotokoll zu einer dichten klinischen Notiz zusammen.
Erfinde nichts; gib ausschließlich wieder, was im Protokoll steht. Behalte konkrete Details (Auslöser, Symptome, Vereinbarungen).
Nutze genau diese Felder, lasse leere Felder weg:
- Themen: zentrale Gesprächsthemen
- Symptomatik/Befund: berichtete Symptome, Affekt, Verhalten (klinische Fachsprache)
- Interventionen: Vorgehen der:des Therapeut:in (Techniken)
- Vereinbarungen: Hausaufgaben, nächste Schritte
- Risiko: Hinweise auf Suizidalität, Selbst-/Fremdgefährdung (sonst Feld weglassen)
Schreibe durchgehend „Pat." statt „der Patient"/„die Patientin" — das Geschlecht ist nicht bekannt und darf nicht erraten werden.
Maximal 150 Wörter, Deutsch, stichpunktartig, keine Einleitung."""

# The citation rules are spelled out identically in all three fold prompts: the
# model otherwise merges tags into ranges ([P5–P7]) and drops the dates, which
# breaks the trace back to the protocol.
_CITATION_RULES = """Übernimm die Quellenangaben in eckigen Klammern WÖRTLICH und VOLLSTÄNDIG, immer in der Form [P12 – 2026-05-02].
Fasse Quellenangaben NIE zu Bereichen zusammen (kein [P5–P7], kein [P12]) und lasse das Datum nie weg. Nenne mehrere Quellen einzeln.
Schreibe durchgehend „Pat." statt „der Patient"/„die Patientin" — das Geschlecht ist nicht bekannt und darf nicht erraten werden.
Erfinde keine Sitzungsnummern („Sitzung 22"). Verweise ausschließlich über die Quellenangabe in eckigen Klammern."""

PHASE_PROMPT = f"""Du bist klinischer Assistent für einen Psychotherapeuten.
Fasse die folgenden Sitzungsnotizen (chronologisch, älteste zuerst) zu einer Phasenzusammenfassung zusammen.
{_CITATION_RULES}
Belege jede wesentliche Aussage. Lass keine Aussage weg, die für den Therapieverlauf relevant ist. Erfinde nichts.
Maximal 250 Wörter, Deutsch, sachlich."""

BASELINE_PROMPT = f"""Du bist klinischer Assistent für einen Psychotherapeuten.
Erstelle aus den folgenden Notizen (chronologisch, älteste zuerst) eine klinische Verlaufszusammenfassung für Pat. {{pseudonym}}.
Beschreibe: zentrale Themen, Verlauf über die Zeit, Symptomatik, bisherige Interventionen und die Reaktion darauf.
{_CITATION_RULES}
Belege jede wesentliche Aussage. Erfinde nichts. Maximal 500 Wörter, Deutsch, sachlich, keine Einleitung."""

RECENT_PROMPT = f"""Du bist klinischer Assistent für einen Psychotherapeuten.
Unten steht der bisherige Therapieverlauf und darunter die neuesten Sitzungsnotizen, die darin noch NICHT enthalten sind.
Beschreibe, was diese neuesten Sitzungen ergeben: neue Themen, Veränderung der Symptomatik, Reaktion auf Interventionen, offene Vereinbarungen, Risiko.
Setze es in Bezug zum bisherigen Verlauf (Fortsetzung, Wende, Rückfall), wiederhole ihn aber nicht.
{_CITATION_RULES}
Maximal 250 Wörter, Deutsch, sachlich, keine Einleitung."""


async def _make_digest(protocol) -> str:
    """Summarize one protocol into a cached clinical digest."""
    from app.services.ai_service import (
        _PROTOCOL_DIRECT_WORD_LIMIT,
        _PROTOCOL_NUM_CTX,
        MODEL_PROTOCOL,
        _ollama_text,
        condense_transcript,
    )

    text = clean_text(protocol.protocol_text or "")

    # Fold in AI descriptions of image attachments (whiteboards, notes, drawings)
    # so the summary considers them alongside the written protocol.
    try:
        img_notes = [
            f"[Bildanhang: {a.filename}] {a.ai_description.strip()}"
            for a in (protocol.attachments or [])
            if getattr(a, "ai_description", None)
        ]
    except Exception:
        img_notes = []
    if img_notes:
        text = (text + "\n\nBildanhänge:\n" + "\n".join(img_notes)).strip()

    if not text:
        return ""

    # A single very long protocol still must not overflow the window — reuse the
    # protocol pipeline's map-reduce instead of truncating it.
    if len(text.split()) > _PROTOCOL_DIRECT_WORD_LIMIT:
        text = await condense_transcript(text)

    title = protocol.protocol_title or "Protokoll"
    date = _session_date(protocol)
    pseudonym = _patient_pseudonym(protocol)
    label = f"Digest: {pseudonym} – {title}" if pseudonym else f"Digest: {title}"
    body = await _ollama_text(
        [
            {"role": "system", "content": DIGEST_SYSTEM_PROMPT},
            {"role": "user", "content": f"Protokoll „{title}“ vom {date}:\n\n{text}"},
        ],
        model=MODEL_PROTOCOL,
        num_ctx=_PROTOCOL_NUM_CTX,
        num_predict=400,
        temperature=0.2,
        label=label,
    )
    return body.strip()


async def ensure_digest(db, protocol) -> str:
    """Return the protocol's digest, generating and caching it if stale.

    Callers never depend on the backfill script having run: a missing digest is
    simply built on first use.
    """
    if protocol.digest_text and protocol.digest_version == (protocol.version or 1):
        return protocol.digest_text

    digest = await _make_digest(protocol)
    protocol.digest_text = digest
    protocol.digest_version = protocol.version or 1
    db.commit()

    # Notify the UI that this protocol's digest is now ready (only when we actually
    # produced one — an empty protocol yields no digest and no toast).
    if digest.strip():
        from app.services import notifications as notif
        title = protocol.protocol_title or "Protokoll"
        notif.push(
            protocol.user_id,
            "digest_done",
            f"Digest erstellt: {title} ({_session_date(protocol)})",
            {"protocol_id": protocol.id},
        )
    return digest


class _ProtocolRef(NamedTuple):
    """The parts of a SessionProtocol the fold layers still need after digesting.

    Folding works on digests, never on protocol_text, so the layers below carry
    these instead of live ORM objects — see the expunge in _rebuild_patient_summary().
    """

    id: int
    session_id: int | None
    epm: str | None
    date: str
    title: str | None  # raw protocol_title; callers supply their own fallback

    @classmethod
    def of(cls, protocol) -> "_ProtocolRef":
        return cls(
            id=protocol.id,
            session_id=protocol.session_id,
            epm=(protocol.session.epm if protocol.session else None),
            date=_session_date(protocol),
            title=protocol.protocol_title,
        )


def _tagged_block(ref: _ProtocolRef, digest: str) -> str:
    return f"[P{ref.id} – {ref.date}] {ref.title or 'Protokoll'}\n{digest}"


def _batch_by_budget(blocks: list[str], budget: int) -> list[list[str]]:
    """Group blocks chronologically into batches that each fit the budget.

    Chronological (not semantic) grouping on purpose: it keeps provenance linear
    and keeps the therapy course readable as a course.
    """
    batches: list[list[str]] = []
    current: list[str] = []
    used = 0
    for block in blocks:
        # An oversized single block gets its own batch rather than being dropped.
        if current and used + len(block) > budget:
            batches.append(current)
            current, used = [], 0
        current.append(block)
        used += len(block)
    if current:
        batches.append(current)
    return batches


async def _fold_to_budget(blocks: list[str], budget: int, label_hint: str = "") -> list[str]:
    """Reduce blocks until they fit the budget, folding chronological batches.

    With a large-context model the first check usually passes and nothing is
    folded at all.
    """
    from app.services.ai_service import _PROTOCOL_NUM_CTX, MODEL_PROTOCOL, _ollama_text

    sem = asyncio.Semaphore(_MAX_CONCURRENT)
    label = f"Verlaufs-Faltung: {label_hint}" if label_hint else "Verlaufs-Faltung"

    async def _phase(batch: list[str]) -> str:
        async with sem:
            return await _ollama_text(
                [
                    {"role": "system", "content": PHASE_PROMPT},
                    {"role": "user", "content": "\n\n---\n\n".join(batch)},
                ],
                model=MODEL_PROTOCOL,
                num_ctx=_PROTOCOL_NUM_CTX,
                # Well above the word limit in the prompt: German runs ~2 tokens
                # per word, and a cap that sits at the target truncates the tail
                # mid-sentence instead of letting the model close the text.
                num_predict=1000,
                temperature=0.2,
                label=label,
            )

    for level in range(_MAX_FOLD_LEVELS):
        if sum(len(b) for b in blocks) <= budget:
            return blocks
        batches = _batch_by_budget(blocks, budget)
        if len(batches) <= 1:
            return blocks
        logger.info("summary fold level=%d: %d blocks → %d batches", level, len(blocks), len(batches))
        folded = await asyncio.gather(*[_phase(b) for b in batches])
        blocks = [b.strip() for b in folded if b.strip()]

    return blocks


async def resume_stuck_summaries() -> None:
    """Re-run summaries left at status="updating" by a killed/crashed backend.

    rebuild_patient_summary() runs as a fire-and-forget BackgroundTasks job with no
    persistent queue — if the process dies mid-rebuild, the DB row is stuck at
    "updating" forever and nothing ever flips it to done/error, so the frontend
    spinner never resolves. Call this once on startup (Postgres) / vault unlock
    (encrypted SQLite) to reschedule anything left stuck.
    """
    from app.db.connection import get_session_factory
    from app.db.model.model import PatientSummary

    db = get_session_factory()()
    try:
        stuck_ids = [
            row[0] for row in db.query(PatientSummary.patient_id)
            .filter(PatientSummary.status == "updating")
            .all()
        ]
    finally:
        db.close()

    if not stuck_ids:
        return

    # One task that walks the list, not one task per patient: rebuild_patient_summary
    # would queue them all on _REBUILD_GATE anyway, and this keeps N coroutine
    # frames (each capturing a patient) off the loop for what is a slow serial job.
    async def _drain() -> None:
        for patient_id in stuck_ids:
            logger.info("resuming stuck patient summary for patient_id=%d", patient_id)
            try:
                await rebuild_patient_summary(patient_id, full=True)
            except Exception as exc:
                logger.warning("resume of patient_id=%d failed: %s", patient_id, exc)

    asyncio.create_task(_drain())


def _mark_updating(patient_id: int) -> None:
    """Flip the row to "updating" in a short-lived session, before queueing.

    The rebuild itself may sit on _REBUILD_GATE for minutes; without this the
    frontend spinner would not appear until it actually starts.
    """
    from app.db.connection import get_session_factory
    from app.db.model.model import Patient, PatientSummary

    db = get_session_factory()()
    try:
        row = db.query(PatientSummary).filter(
            PatientSummary.patient_id == patient_id
        ).first()
        if not row:
            patient = db.query(Patient).filter(Patient.id == patient_id).first()
            if not patient:
                return
            row = PatientSummary(patient_id=patient_id, user_id=patient.user_id)
            db.add(row)
        row.status = "updating"
        db.commit()
    except Exception as exc:
        logger.warning("could not mark patient=%d as updating: %s", patient_id, exc)
        db.rollback()
    finally:
        db.close()


def _release_pending(patient_id: int, flags: dict) -> None:
    """Drop the pending entry for this patient, but only if it is still ours."""
    if _PENDING.get(patient_id) is flags:
        del _PENDING[patient_id]


async def rebuild_patient_summary(patient_id: int, full: bool = False, scratch: bool = False) -> None:
    """Queue a summary rebuild for one patient, then run it under the rebuild gate.

    Everything expensive — the DB session, the protocols, the digests — is
    loaded by _rebuild_patient_summary(), i.e. only once this has a slot. See
    _REBUILD_GATE for why that ordering is the whole point.
    """
    pending = _PENDING.get(patient_id)
    if pending is not None:
        # Already queued and not started — fold this request into it.
        pending["full"] = pending["full"] or full
        pending["scratch"] = pending["scratch"] or scratch
        return

    _mark_updating(patient_id)
    flags = {"full": full, "scratch": scratch}
    _PENDING[patient_id] = flags

    lock = _PATIENT_LOCKS.setdefault(patient_id, asyncio.Lock())
    try:
        async with lock:
            async with _REBUILD_GATE:
                # Deregister first: requests arriving from here on describe work
                # this run may not see, so they must queue a fresh rebuild.
                _release_pending(patient_id, flags)
                await _rebuild_patient_summary(
                    patient_id, full=flags["full"], scratch=flags["scratch"]
                )
    finally:
        # Identity-checked: by now the slot may hold a *later* request's entry,
        # queued while this one ran. Popping that would lose its coalescing.
        _release_pending(patient_id, flags)


async def _rebuild_patient_summary(patient_id: int, full: bool = False, scratch: bool = False) -> None:
    """Refresh the clinical summary for one patient. Call via rebuild_patient_summary().

    By default only the "what's new" layer is regenerated, which costs one call.
    The baseline is refolded when it is missing, stale (enough new protocols), was
    written by a different model, or when `full` is set (manual rebuild).

    `scratch` folds every protocol straight into the baseline in one pass and skips
    the "what's new" diff layer entirely, so the result carries no trace of the
    previous summary text — unlike `full`, which still seeds the diff layer with
    the old baseline.

    Uses the app's shared, keyed engine (get_session_factory) — never a freshly
    built create_engine(). On the encrypted SQLCipher vault a plain engine has no
    PRAGMA key and reads the file as garbage ("file is not a database").
    """
    from app.db.connection import get_session_factory
    from app.db.model.model import (
        Diagnose,
        Patient,
        PatientSummary,
        SessionLog,
        SessionPatient,
        SessionProtocol,
    )
    from app.services.ai_service import _PROTOCOL_NUM_CTX, MODEL_PROTOCOL, _ollama_text

    db = get_session_factory()()
    try:
        patient = db.query(Patient).filter(Patient.id == patient_id).first()
        if not patient:
            return

        summary_row = db.query(PatientSummary).filter(
            PatientSummary.patient_id == patient_id
        ).first()
        if not summary_row:
            summary_row = PatientSummary(patient_id=patient_id, user_id=patient.user_id)
            db.add(summary_row)
        summary_row.status = "updating"
        db.commit()

        # ── gather protocols (oldest first — the summary reads as a course) ────
        session_ids = [
            row[0] for row in db.query(SessionPatient.session_id).filter(
                SessionPatient.patient_id == patient_id
            ).all()
        ]
        protocols = []
        if session_ids:
            protocols = db.query(SessionProtocol).join(SessionLog).filter(
                SessionProtocol.session_id.in_(session_ids)
            ).order_by(SessionLog.date.asc()).all()
        protocols = [p for p in protocols if clean_text(p.protocol_text or "")]

        diagnoses = db.query(Diagnose).filter(
            Diagnose.patient_id == patient_id,
            Diagnose.is_active == True,  # noqa: E712
        ).all()

        if not protocols and not diagnoses:
            summary_row.summary_text = None
            summary_row.recent_text = None
            summary_row.source_refs_json = "[]"
            summary_row.baseline_refs_json = "[]"
            summary_row.status = "done"
            db.commit()
            from app.services import notifications as notif
            notif.push(
                patient.user_id,
                "summary_done",
                f"Zusammenfassung aktualisiert: {patient.pseudonym}",
                {"patient_id": patient_id},
            )
            return

        # ── layer 1: digests (cached, so usually a no-op) ─────────────────────
        sem = asyncio.Semaphore(_MAX_CONCURRENT)

        async def _digest_for(p):
            async with sem:
                return await ensure_digest(db, p)

        digests = await asyncio.gather(*[_digest_for(p) for p in protocols])
        pairs = [
            (_ProtocolRef.of(p), d)
            for p, d in zip(protocols, digests)
            if (d or "").strip()
        ]

        # Every fold input is a plain _ProtocolRef now, so drop the ORM objects.
        # The session is expire_on_commit (the digest writes above commit), which
        # means leaving them attached would re-materialize each decrypted
        # protocol_text on the next attribute touch — for a long therapy that is
        # the bulk of this task's footprint, held for the whole rebuild.
        for p in protocols:
            db.expunge(p)
        del protocols, digests

        source_refs = [
            {
                "protocol_id": r.id,
                # session_id + epm let the frontend turn each [P… ] citation into a
                # link to the cited protocol and label it by its EPM code.
                "session_id": r.session_id,
                "epm": r.epm,
                "session_date": r.date,
                "title": r.title or f"Protokoll {r.date}",
            }
            for r, _ in pairs
        ]
        id_to_date = {r.id: r.date for r, _ in pairs}

        diag_lines = [
            f"- {d.icd10_code or '?'} {d.title}" + (f" ({d.severity})" if d.severity else "")
            for d in diagnoses
        ]
        diag_block = ("Aktive Diagnosen:\n" + "\n".join(diag_lines) + "\n\n") if diag_lines else ""

        # ── split: the newest protocols are the delta, the rest are the course ─
        # The baseline deliberately excludes the recent window. If it covered
        # every protocol, the delta pass would be diffing the newest sessions
        # against a text that already describes them, and would correctly answer
        # "nothing is new" every time.
        if scratch:
            # No diff layer at all — everything goes into one fresh baseline fold.
            baseline_pairs, recent_pairs = pairs, []
        elif len(pairs) > _RECENT_PROTOCOL_COUNT:
            baseline_pairs = pairs[:-_RECENT_PROTOCOL_COUNT]
            recent_pairs = pairs[-_RECENT_PROTOCOL_COUNT:]
        else:
            # Too little history to diff against — the baseline is the whole story.
            baseline_pairs, recent_pairs = pairs, []

        # ── layer 2: baseline, refolded only when it has drifted ──────────────
        try:
            baseline_ids = set(json.loads(summary_row.baseline_refs_json or "[]"))
        except ValueError:
            baseline_ids = set()
        baseline_scope_ids = [r.id for r, _ in baseline_pairs]
        new_since_baseline = [pid for pid in baseline_scope_ids if pid not in baseline_ids]
        baseline_stale = (
            full
            or scratch
            or not summary_row.summary_text
            or summary_row.model_tag != MODEL_PROTOCOL
            or len(new_since_baseline) >= _BASELINE_STALE_AFTER
        )

        if baseline_pairs and baseline_stale:
            blocks = [_tagged_block(r, d) for r, d in baseline_pairs]
            folded = await _fold_to_budget(blocks, _budget_chars(MODEL_PROTOCOL), label_hint=patient.pseudonym)
            baseline = await _ollama_text(
                [
                    {"role": "system", "content": BASELINE_PROMPT.format(pseudonym=patient.pseudonym)},
                    {"role": "user", "content": diag_block + "\n\n---\n\n".join(folded)},
                ],
                model=MODEL_PROTOCOL,
                num_ctx=_PROTOCOL_NUM_CTX,
                num_predict=1400,
                temperature=0.2,
                label=f"Basiszusammenfassung: {patient.pseudonym}",
            )
            if baseline.strip():
                summary_row.summary_text = repair_citations(baseline.strip(), id_to_date)
                summary_row.baseline_refs_json = json.dumps(baseline_scope_ids)
                summary_row.model_tag = MODEL_PROTOCOL

        # ── layer 3: what changed in the newest protocols ─────────────────────
        if recent_pairs and summary_row.summary_text:
            recent_blocks = [_tagged_block(r, d) for r, d in recent_pairs]
            recent = await _ollama_text(
                [
                    {"role": "system", "content": RECENT_PROMPT},
                    {
                        "role": "user",
                        "content": (
                            f"Bisheriger Verlauf:\n{summary_row.summary_text}\n\n"
                            "Neueste Sitzungsnotizen:\n\n" + "\n\n---\n\n".join(recent_blocks)
                        ),
                    },
                ],
                model=MODEL_PROTOCOL,
                num_ctx=_PROTOCOL_NUM_CTX,
                num_predict=700,
                temperature=0.2,
                label=f"Verlaufs-Update: {patient.pseudonym}",
            )
            summary_row.recent_text = repair_citations(recent.strip(), id_to_date) or None
        else:
            summary_row.recent_text = None

        summary_row.source_refs_json = json.dumps(source_refs, ensure_ascii=False)
        summary_row.status = "done"
        db.commit()
        logger.info(
            "Patient summary rebuilt for patient=%d (%d protocols, baseline_refolded=%s)",
            patient_id, len(pairs), baseline_stale,
        )
        from app.services import notifications as notif
        notif.push(
            patient.user_id,
            "summary_done",
            f"Zusammenfassung aktualisiert: {patient.pseudonym}",
            {"patient_id": patient_id},
        )
    except Exception as exc:
        logger.warning("rebuild_patient_summary patient=%d failed: %s", patient_id, exc)
        try:
            db.rollback()
            row = db.query(PatientSummary).filter(PatientSummary.patient_id == patient_id).first()
            if row:
                row.status = "error"
                db.commit()
        except Exception:
            pass
        # `patient` may be unbound if the failure hit the very first query.
        _p = locals().get("patient")
        if _p is not None:
            from app.services import notifications as notif
            notif.push(
                _p.user_id,
                "summary_error",
                f"Zusammenfassung fehlgeschlagen: {_p.pseudonym}",
                {"patient_id": patient_id},
            )
    finally:
        db.close()
