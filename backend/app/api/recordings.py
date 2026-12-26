"""Session recording upload, transcription & protocol generation."""
import os
import tempfile

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from app import paths
from app.api.dependencies import get_current_user, get_db
from app.db.model.model import SessionRecording, User

router = APIRouter()

RECORDINGS_DIR = str(paths.upload_subdir("recordings"))


class RecordingResponse(BaseModel):
    id: int
    session_id: int | None
    filename: str
    original_filename: str | None
    media_type: str | None
    duration_seconds: float | None
    transcript: str | None
    transcript_status: str
    created_at: str

    class Config:
        from_attributes = True


def _detect_media_type(content_type: str | None, filename: str | None) -> str:
    """Classify an upload as audio or video from its MIME type / extension."""
    if content_type and content_type.startswith("video/"):
        return "video"
    if content_type and content_type.startswith("audio/"):
        return "audio"
    ext = os.path.splitext(filename or "")[1].lower()
    if ext in (".mp4", ".mov", ".mkv", ".avi", ".m4v"):
        return "video"
    return "audio"


def _fmt(rec: SessionRecording) -> dict:
    media_type = getattr(rec, "media_type", None) or "audio"
    return {
        "id": rec.id,
        "session_id": rec.session_id,
        "filename": rec.filename,
        "original_filename": rec.original_filename,
        "media_type": media_type,
        "media_url": f"/api/recordings/{rec.id}/media",
        "duration_seconds": rec.duration_seconds,
        "transcript": rec.transcript,
        "transcript_status": rec.transcript_status,
        "created_at": rec.created_at.isoformat() if rec.created_at else None,
    }


async def _do_transcribe(recording_id: int, file_path: str):
    """Background task: transcribe audio and update recording.

    The stored file is encrypted; decrypt to a short-lived temp file for whisper,
    then remove it.

    Uses the app's shared, keyed engine — a plain create_engine() has no SQLCipher
    PRAGMA key and cannot read the encrypted vault ("file is not a database")."""
    from app.db.connection import get_session_factory
    from app.db.model.model import SessionRecording as SR
    from app.services.ai_service import transcribe
    from app.utils.media_crypto import decrypt_bytes

    db = get_session_factory()()
    tmp_path = None
    try:
        rec = db.query(SR).filter(SR.id == recording_id).first()
        if not rec:
            return
        rec.transcript_status = "transcribing"
        db.commit()
        try:
            with open(file_path, "rb") as f:
                plaintext = decrypt_bytes(f.read())
            suffix = os.path.splitext(file_path)[1] or ".webm"
            fd, tmp_path = tempfile.mkstemp(suffix=suffix)
            with os.fdopen(fd, "wb") as tf:
                tf.write(plaintext)
            transcript = await transcribe(tmp_path)
            rec.transcript = transcript
            rec.transcript_status = "done"
        except Exception as e:
            rec.transcript = f"Fehler: {e}"
            rec.transcript_status = "error"
        db.commit()
    finally:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        db.close()


@router.get("/", response_model=list[dict])
def list_recordings(
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    recs = (
        db.query(SessionRecording)
        .filter(SessionRecording.user_id == user.id)
        .order_by(SessionRecording.created_at.desc())
        .all()
    )
    return [_fmt(r) for r in recs]


@router.get("/{recording_id}")
def get_recording(
    recording_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")
    return _fmt(rec)


_CONTENT_TYPES = {
    ".webm": "video/webm", ".mp4": "video/mp4", ".mov": "video/quicktime",
    ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
}


def _content_type(media_type: str | None, ext: str) -> str:
    ct = _CONTENT_TYPES.get(ext.lower())
    if ct:
        # .webm is ambiguous — disambiguate audio vs video by the stored media_type.
        if ext.lower() == ".webm" and (media_type or "audio") == "audio":
            return "audio/webm"
        return ct
    return "video/webm" if (media_type == "video") else "audio/webm"


@router.get("/{recording_id}/media")
def stream_media(
    recording_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Authenticated, decrypted playback/download of a recording. This is the
    only sanctioned way to access recording bytes — the on-disk file is
    encrypted, so the static uploads mount only ever exposes ciphertext."""
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")
    file_path = os.path.join(RECORDINGS_DIR, rec.filename)
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Mediendatei nicht gefunden")

    from app.utils.media_crypto import decrypt_bytes
    with open(file_path, "rb") as f:
        data = decrypt_bytes(f.read())
    ext = os.path.splitext(rec.filename)[1]
    media_type = _content_type(getattr(rec, "media_type", None), ext)
    return Response(
        content=data,
        media_type=media_type,
        headers={"Content-Disposition": f'inline; filename="{rec.original_filename or rec.filename}"'},
    )


@router.post("/")
async def upload_recording(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    session_id: int | None = None,
    media_type: str | None = None,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Upload an audio or video file. Audio is transcribed in the background;
    video is stored as-is (transcription skipped)."""
    resolved_media = (media_type or _detect_media_type(file.content_type, file.filename))
    if resolved_media not in ("audio", "video"):
        resolved_media = "audio"

    suffix = os.path.splitext(file.filename or resolved_media)[1] or (".webm")
    dest_filename = f"rec_{user.id}_{os.urandom(8).hex()}{suffix}"
    dest_path = os.path.join(RECORDINGS_DIR, dest_filename)

    # Encrypt at rest — PHI must not be readable from the raw file on disk.
    from app.utils.media_crypto import encrypt_bytes
    raw = file.file.read()
    with open(dest_path, "wb") as f:
        f.write(encrypt_bytes(raw))

    is_audio = resolved_media == "audio"
    rec = SessionRecording(
        user_id=user.id,
        session_id=session_id,
        filename=dest_filename,
        original_filename=file.filename,
        media_type=resolved_media,
        transcript_status="pending" if is_audio else "skipped",
    )
    db.add(rec)
    db.commit()
    db.refresh(rec)

    # Only audio is auto-transcribed; video is kept for review/highlighting.
    if is_audio:
        background_tasks.add_task(_do_transcribe, rec.id, dest_path)
        db.query(SessionRecording).filter(SessionRecording.id == rec.id).update(
            {"transcript_status": "transcribing"}
        )
        db.commit()
        db.refresh(rec)

    return _fmt(rec)


@router.post("/{recording_id}/transcribe")
async def retranscribe(
    recording_id: int,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Re-run transcription on an already-uploaded recording."""
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")

    file_path = os.path.join(RECORDINGS_DIR, rec.filename)
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Audiodatei nicht gefunden")

    rec.transcript_status = "transcribing"
    rec.transcript = None
    db.commit()

    background_tasks.add_task(_do_transcribe, rec.id, file_path)
    return _fmt(rec)


class ProtocolFromTranscriptRequest(BaseModel):
    transcript: str


@router.post("/{recording_id}/protocol")
async def generate_protocol_from_recording(
    recording_id: int,
    body: ProtocolFromTranscriptRequest,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Generate a protocol draft from the recording's transcript."""
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")

    transcript = body.transcript or rec.transcript or ""
    if not transcript.strip():
        raise HTTPException(status_code=400, detail="Kein Transkript vorhanden")

    from app.services.ai_service import (
        _PROTOCOL_DIRECT_WORD_LIMIT,
        _chunk_transcript,
        generate_protocol,
    )

    # Long transcripts (e.g. a full hour) are condensed via map-reduce before the
    # protocol prompt so the model never overflows context. Report it to the UI.
    will_condense = len(transcript.split()) > _PROTOCOL_DIRECT_WORD_LIMIT
    segments = len(_chunk_transcript(transcript)) if will_condense else 0

    try:
        protocol = await generate_protocol(transcript)
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Protokollgenerierung fehlgeschlagen: {e}")

    return {
        "protocol": protocol,
        "condensed": will_condense and segments > 1,
        "segments": segments if segments > 1 else 0,
    }


@router.put("/{recording_id}")
def update_recording(
    recording_id: int,
    session_id: int | None = None,
    transcript: str | None = None,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")
    if session_id is not None:
        rec.session_id = session_id
    if transcript is not None:
        rec.transcript = transcript
        rec.transcript_status = "done"
    db.commit()
    db.refresh(rec)
    return _fmt(rec)


@router.delete("/{recording_id}")
def delete_recording(
    recording_id: int,
    db: DbSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    rec = db.query(SessionRecording).filter(
        SessionRecording.id == recording_id,
        SessionRecording.user_id == user.id,
    ).first()
    if not rec:
        raise HTTPException(status_code=404, detail="Aufnahme nicht gefunden")

    file_path = os.path.join(RECORDINGS_DIR, rec.filename)
    if os.path.exists(file_path):
        try:
            os.unlink(file_path)
        except OSError:
            pass

    db.delete(rec)
    db.commit()
    return {"ok": True}
