"""Local text-to-speech via Kokoro (82M) — no cloud, runs entirely on-device.

Pipeline position: Mikrofon → whisper.cpp (STT) → Ollama LLM → Kokoro (TTS) → Lautsprecher.

German output uses lang_code 'd' (requires a Kokoro build with German support,
e.g. the kokoro_german package, or a recent kokoro release). The voice and
language are configurable via environment variables:

    KOKORO_LANG   (default: "d"      — German)
    KOKORO_VOICE  (default: "df_eva" — German female voice)

System requirement: espeak-ng (used by Kokoro's G2P for phonemization).
"""

import asyncio
import io
import os
import re

KOKORO_LANG = os.environ.get("KOKORO_LANG", "d")
KOKORO_VOICE = os.environ.get("KOKORO_VOICE", "df_eva")
SAMPLE_RATE = 24000
MAX_TTS_CHARS = 2000

_pipeline = None
_pipeline_lock = asyncio.Lock()


def _load_pipeline():
    """Load the Kokoro pipeline once (model is ~82M parameters, loads in seconds)."""
    global _pipeline
    if _pipeline is not None:
        return _pipeline
    try:
        # German fork/extension first, then the mainline package
        try:
            from kokoro_german.kokoro import KPipeline  # type: ignore
        except ImportError:
            from kokoro import KPipeline  # type: ignore
    except ImportError as e:
        raise RuntimeError(
            "Kokoro TTS ist nicht installiert. Installiere es mit "
            "'pip install kokoro soundfile' (plus Systempaket espeak-ng)."
        ) from e
    _pipeline = KPipeline(lang_code=KOKORO_LANG)
    return _pipeline


def _clean_text(text: str) -> str:
    """Make chat output speakable: drop emoji/markdown leftovers and tighten whitespace."""
    text = re.sub(r"[☀-➿\U0001F300-\U0001FAFF]", "", text or "")
    text = re.sub(r"[*_#`>|]", "", text)
    text = re.sub(r"\s{2,}", " ", text)
    return text.strip()[:MAX_TTS_CHARS]


def _synthesize_sync(text: str, voice: str) -> bytes:
    import numpy as np
    import soundfile as sf

    pipeline = _load_pipeline()
    chunks = []
    for _, _, audio in pipeline(text, voice=voice):
        # Kokoro yields numpy arrays or torch tensors depending on version
        if hasattr(audio, "detach"):
            audio = audio.detach().cpu().numpy()
        chunks.append(np.asarray(audio, dtype="float32"))

    if not chunks:
        raise RuntimeError("Kokoro hat kein Audio erzeugt.")

    samples = np.concatenate(chunks)
    buffer = io.BytesIO()
    sf.write(buffer, samples, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buffer.getvalue()


async def synthesize(text: str, voice: str | None = None) -> bytes:
    """Synthesize German speech for the given text; returns WAV bytes (24 kHz)."""
    cleaned = _clean_text(text)
    if not cleaned:
        raise ValueError("Kein vorlesbarer Text.")
    # Serialize access: the pipeline is not guaranteed to be thread-safe
    async with _pipeline_lock:
        return await asyncio.to_thread(_synthesize_sync, cleaned, voice or KOKORO_VOICE)
