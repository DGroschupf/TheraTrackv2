import asyncio
import collections
import contextlib
import os
import re
import subprocess
import time

from openai import AsyncOpenAI

from app.services.model_registry import ModelDownloading
from app.services.rag_service import retrieve

from app.services import local_backend
from app.services.local_backend import (
    BASE_URL as LOCAL_BASE_URL,
    MODEL_CHAT,
    MODEL_INLINE,
    MODEL_PROTOCOL,
    MODEL_VISION,
)

# Kept as a name because model_registry and a few callers import it; it is the
# Ollama URL regardless of which backend is active.
OLLAMA_BASE_URL = local_backend.OLLAMA_BASE_URL

# Task-based model assignment (see local_backend for the per-runtime tags):
# - Textarbeit (Protokoll-Generierung & -Edits), Chat-Assistent und Vision:
#   Qwen3.8 27B 4bit (multimodal) auf MLX; qwen3:14b auf Ollama.
# - Inline-Ghosttext: Qwen3.5 2B — schnelles Autocomplete.

# The chat-model picker is a single local model now; the key is accepted for
# backwards compatibility with the X-AI-Model header the frontend still sends.
LOCAL_MODELS = {"qwen": MODEL_CHAT}


def resolve_local_model(name: str | None) -> str:
    """Map a model key from the X-AI-Model header to the local model tag."""
    return LOCAL_MODELS.get((name or "").lower(), MODEL_CHAT)


def _select_chat_model(name: str | None) -> str:
    """Resolve a chat request's model and make it the resident one.

    "Selected for chat" is only observable here — the frontend sends its pick as
    X-AI-Model on every request. On Ollama, declaring it evicts whichever model
    it replaces; on MLX the registry ignores this, because the server holds
    whatever it loaded.
    """
    from app.services import model_registry

    tag = resolve_local_model(name)
    model_registry.set_chat_model(tag)
    return tag


def model_supports_think(tag: str) -> bool:
    """Native thinking via a request parameter — an Ollama feature.

    MLX models emit <think>…</think> inline, which split_reasoning() handles,
    so this is False there and the prompt-driven path is used instead.
    """
    return local_backend.supports_think(tag)


def supports_native_think(name: str | None) -> bool:
    return model_supports_think(resolve_local_model(name))


def model_supports_vision(tag: str) -> bool:
    return local_backend.supports_vision(tag)


def supports_vision(name: str | None) -> bool:
    return model_supports_vision(resolve_local_model(name))


def _think_body(tag: str, reasoning: bool) -> dict:
    """Extra request body controlling native thinking, only for models that support it.

    Ollama's OpenAI-compat endpoint ignores `"think": false` (the model keeps
    thinking and the content stays empty) — disabling requires
    `"reasoning_effort": "none"` instead. Qwen3 models on MLX default to
    thinking mode in their own chat template regardless of any prompt
    instruction; mlx_lm.server exposes the tokenizer's `enable_thinking` chat
    template kwarg per request, so that is how it is actually turned off there
    — REASONING_INSTRUCTION alone does not suppress it.
    """
    if model_supports_think(tag):
        if reasoning:
            return {"think": True}
        return {"think": False, "reasoning_effort": "none"}
    if local_backend.IS_MLX:
        return {"chat_template_kwargs": {"enable_thinking": reasoning}}
    return {}


def _native_reasoning(obj) -> str | None:
    """Read a native reasoning field from a message or delta (Ollama uses varying names)."""
    for key in ("reasoning", "reasoning_content", "thinking"):
        value = getattr(obj, key, None)
        if value is None and getattr(obj, "model_extra", None):
            value = obj.model_extra.get(key)
        if value:
            return value
    return None


REASONING_INSTRUCTION = (
    "\n\nBevor du antwortest, denke Schritt für Schritt nach. Schreibe deine "
    "Überlegungen in <think>...</think>-Tags und gib erst danach die endgültige, "
    "kompakte Antwort aus. Die Überlegungen werden dem Nutzer separat angezeigt."
)

_THINK_RE = re.compile(r"<think>(.*?)</think>", re.DOTALL | re.IGNORECASE)


def split_reasoning(text: str) -> tuple[str, str | None]:
    """Separate <think>…</think> blocks from the final answer."""
    if not text:
        return "", None
    blocks = [b.strip() for b in _THINK_RE.findall(text) if b.strip()]
    cleaned = _THINK_RE.sub("", text).strip()
    # Handle an unterminated <think> block (model ran out of tokens)
    if "<think>" in cleaned.lower():
        idx = cleaned.lower().index("<think>")
        blocks.append(cleaned[idx + len("<think>"):].strip())
        cleaned = cleaned[:idx].strip()
    return cleaned, ("\n\n".join(blocks) or None)

# Speech-to-text binaries. The packaged desktop app ships whisper.cpp and ffmpeg
# inside the bundle and points these at them; a dev checkout falls back to a local
# whisper.cpp build and whatever ffmpeg is on PATH.
WHISPER_CLI = os.path.expanduser(
    os.environ.get("WHISPER_CLI", "~/dev/whisper.cpp/build/bin/whisper-cli")
)
WHISPER_MODEL = os.path.expanduser(
    os.environ.get("WHISPER_MODEL", "~/dev/whisper.cpp/models/ggml-large-v3-turbo.bin")
)
FFMPEG_BIN = os.path.expanduser(os.environ.get("FFMPEG_BIN", "ffmpeg"))

_client = AsyncOpenAI(base_url=LOCAL_BASE_URL, api_key=local_backend.API_KEY)

# Native Ollama API base (the /api/chat endpoint). Ollama's OpenAI-compat layer
# (/v1) unreliably honors think suppression for complex prompts — the model keeps
# "thinking" and returns near-empty content. The native endpoint with
# "think": false reliably disables reasoning, so text tasks that must NOT think
# (protocol generation, segment condensation) go through here.
# None on MLX, which has no such endpoint and no such problem: its callers go
# straight to /v1.
OLLAMA_NATIVE_URL = local_backend.NATIVE_CHAT_URL

class _PriorityGate:
    """Semaphore-like gate with two priority tiers that can preempt a running
    low-priority generation.

    Queued "high" acquires (interactive: chat, inline suggest, protocol edit)
    are always granted the slot before queued "low" ones (background batch:
    digests, folds, protocol generation, condensation, wiki summarization). On
    top of that, if a "high" acquire arrives while the sole GPU slot is
    occupied by a "low" generation, that generation's network call is
    cancelled outright so chat doesn't wait for it to finish — see
    `_run_gated`, which retries the cancelled call once the slot frees again.
    Only "low" holders are ever preempted; a "high" holder always runs to
    completion.
    """

    def __init__(self, value: int = 1):
        self._capacity = value
        self._value = value
        self._high: collections.deque[tuple[asyncio.Future, str, float]] = collections.deque()
        self._low: collections.deque[tuple[asyncio.Future, str, float]] = collections.deque()
        self._holder_tasks: dict[int, asyncio.Task] = {}
        self._holder_priority: dict[int, str] = {}
        self._holder_label: dict[int, str] = {}
        self._holder_started: dict[int, float] = {}
        self._next_holder_id = 0

    def _wake_next(self) -> None:
        for queue in (self._high, self._low):
            while queue:
                fut, _label, _queued_at = queue.popleft()
                if not fut.done():
                    fut.set_result(None)
                    return

    def _preempt_low_holder(self) -> None:
        for holder_id, task in list(self._holder_tasks.items()):
            if self._holder_priority.get(holder_id) == "low" and not task.done():
                task.cancel()
                return

    async def acquire(self, priority: str = "low", label: str = "") -> int:
        if priority == "high" and self._value <= 0:
            self._preempt_low_holder()
        queue = self._high if priority == "high" else self._low
        while self._value <= 0:
            fut = asyncio.get_running_loop().create_future()
            queue.append((fut, label, time.time()))
            try:
                await fut
            except asyncio.CancelledError:
                if fut.cancelled():
                    raise
                # We were already woken (slot reserved for us) but got cancelled
                # before consuming it — hand the slot to the next waiter instead
                # of leaking it.
                self._value += 1
                self._wake_next()
                raise
        self._value -= 1
        self._next_holder_id += 1
        holder_id = self._next_holder_id
        self._holder_priority[holder_id] = priority
        self._holder_label[holder_id] = label
        self._holder_started[holder_id] = time.time()
        return holder_id

    def attach(self, holder_id: int, task: asyncio.Task) -> None:
        """Register the cancellable network-call task for a held slot, so a
        later high-priority acquire can preempt it if needed."""
        self._holder_tasks[holder_id] = task

    def release(self, holder_id: int) -> None:
        self._holder_tasks.pop(holder_id, None)
        self._holder_priority.pop(holder_id, None)
        self._holder_label.pop(holder_id, None)
        self._holder_started.pop(holder_id, None)
        self._value += 1
        self._wake_next()

    def high(self, label: str = "") -> "_PriorityGateContext":
        return _PriorityGateContext(self, "high", label)

    def snapshot(self) -> dict:
        """Point-in-time view of what's running and waiting, for the settings UI."""
        now = time.time()
        active = [
            {
                "priority": self._holder_priority[hid],
                "label": self._holder_label.get(hid) or "Hintergrundaufgabe",
                "running_seconds": round(now - self._holder_started.get(hid, now), 1),
            }
            for hid in self._holder_priority
        ]
        waiting = [
            {
                "priority": priority,
                "label": label or "Hintergrundaufgabe",
                "waiting_seconds": round(now - queued_at, 1),
            }
            for priority, queue in (("high", self._high), ("low", self._low))
            for fut, label, queued_at in queue
            if not fut.done()
        ]
        return {"capacity": self._capacity, "active": active, "waiting": waiting}


class _PriorityGateContext:
    """Non-preemptible acquire/release for callers that hold the gate directly
    (no separate network-call task to attach — used by the streaming chat
    path, which is always high priority and therefore never a preemption
    target)."""

    __slots__ = ("_gate", "_priority", "_label", "_holder_id")

    def __init__(self, gate: "_PriorityGate", priority: str, label: str = ""):
        self._gate = gate
        self._priority = priority
        self._label = label
        self._holder_id: int | None = None

    async def __aenter__(self) -> None:
        self._holder_id = await self._gate.acquire(self._priority, self._label)

    async def __aexit__(self, *exc) -> None:
        self._gate.release(self._holder_id)


# Global gate over local (Ollama) generations. The GPU can hold exactly one model
# generation at a time without thrashing/OOM, so every local call — background
# batch (digests, folds, protocol generation, condensation) and foreground
# (chat, inline suggest, protocol edit) — serializes through this one gate.
# Foreground calls acquire with priority="high": they jump the wait queue AND,
# if a background generation already has the GPU, cancel it outright so chat
# never waits out someone else's generation. Per-task semaphores elsewhere
# (_MAX_CONCURRENT, _MAX_SEGMENT_CONCURRENT) still bound fan-out, but this is
# the process-wide ceiling. Override for a bigger GPU via OLLAMA_MAX_CONCURRENT.
_LOCAL_GEN_SEM = _PriorityGate(int(os.environ.get("OLLAMA_MAX_CONCURRENT", "1")))


async def _run_gated(factory, priority: str, label: str = ""):
    """Run factory() (a zero-arg coroutine function) as its own cancellable
    task while holding the priority gate.

    factory() is re-invoked from scratch — Ollama has no mid-generation resume
    — if a "low" priority call gets preempted by a higher-priority request; a
    real external cancellation (e.g. client disconnect) is not swallowed.
    """
    while True:
        holder_id = await _LOCAL_GEN_SEM.acquire(priority, label)
        call_task = asyncio.ensure_future(factory())
        _LOCAL_GEN_SEM.attach(holder_id, call_task)
        outer = asyncio.current_task()
        try:
            result = await call_task
        except asyncio.CancelledError:
            _LOCAL_GEN_SEM.release(holder_id)
            was_preempted = (
                priority == "low"
                and call_task.cancelled()
                and (outer is None or outer.cancelling() == 0)
            )
            if was_preempted:
                # Yield now: release() just woke the preempting waiter, but a
                # Future's set_result only *schedules* its resumption. Without
                # this we could steal the slot straight back in the same
                # synchronous step, before that waiter ever gets to run.
                await asyncio.sleep(0)
                continue
            raise
        else:
            _LOCAL_GEN_SEM.release(holder_id)
            return result


async def _ensure_model(tag: str) -> None:
    """Make sure the model exists locally, pulling it the first time it is used.

    Only the chat model comes down during first-run setup; the vision and inline
    models are several GB each and most installs never need them. Blocking a
    request on that download is right when the user deliberately asked for a
    vision answer, and wrong for inline completion, which fires on every
    keystroke — that one declines (ModelDownloading) and lets the pull finish in
    the background.

    Called *before* the GPU gate is taken: a download must never occupy the slot
    that other generations are queued behind.
    """
    if not local_backend.CAN_PULL:
        # MLX loads from the Hugging Face cache on first use; there is no pull
        # to run and nothing to report as "downloading".
        return

    from app.services import model_registry

    await model_registry.ensure_available(tag, wait=tag != MODEL_INLINE)


@contextlib.asynccontextmanager
async def _model_use(tag: str):
    """Wrap one Ollama call so the model registry sees it.

    Yields the keep_alive the call must send: the chat-selected model gets a
    long one and stays resident, everything else gets a short one and is
    released again. While a call is loading a cold model the registry reports
    it, which is what the UI shows as "Modell wird geladen".
    """
    if local_backend.IS_MLX:
        # MLX holds whatever the server loaded; there is no keep_alive to send,
        # but the server may have been stopped by our own idle timer — make
        # sure it is up before the call, and refresh the idle clock after.
        from app.services import mlx_residency

        await mlx_residency.ensure_running()
        try:
            yield None
        finally:
            mlx_residency.mark_activity()
        return

    from app.services import model_registry

    keep_alive = model_registry.keep_alive_for(tag)
    was_loading = model_registry.begin_use(tag)
    try:
        yield keep_alive
    except BaseException:
        # A failed or preempted call proves nothing about what is resident.
        model_registry.end_use(tag, was_loading, keep_alive=0)
        model_registry.forget(tag)
        raise
    else:
        model_registry.end_use(tag, was_loading, keep_alive)


def _runtime_extra(keep_alive, num_ctx: int | None = None) -> dict:
    """Request knobs only Ollama understands (keep_alive, num_ctx).

    MLX takes neither: residency is the server's, and the context window is
    baked into the loaded model.
    """
    if not local_backend.MANAGES_RESIDENCY:
        return {}
    extra: dict = {"keep_alive": keep_alive}
    if num_ctx is not None:
        extra["num_ctx"] = num_ctx
    return extra


async def _local_create(*, priority: str = "low", label: str = "", **kwargs):
    """`_client.chat.completions.create` gated by GPU priority (non-streaming).
    Streaming callers acquire the gate directly so they can hold it across the
    full stream."""
    tag = kwargs.get("model") or MODEL_CHAT
    await _ensure_model(tag)
    # Read once: _run_gated re-invokes _call from scratch after a preemption, so
    # it must not consume anything out of kwargs.
    base_extra = dict(kwargs.pop("extra_body", None) or {})

    async def _call():
        async with _model_use(tag) as keep_alive:
            return await _client.chat.completions.create(
                extra_body={**base_extra, **_runtime_extra(keep_alive)}, **kwargs
            )

    return await _run_gated(_call, priority, label)


async def _ollama_text(
    messages: list[dict],
    *,
    model: str = MODEL_PROTOCOL,
    num_ctx: int = local_backend.NUM_CTX,
    num_predict: int = 2048,
    temperature: float = 0.3,
    timeout: float = 600.0,
    priority: str = "low",
    label: str = "",
) -> str:
    """Non-thinking text completion against the local runtime.

    On Ollama this goes through the native /api/chat endpoint, the only place
    `"think": false` is reliably honoured, and falls back to the /v1 client if
    that endpoint is unreachable. On MLX there is no native endpoint — the /v1
    path is the only path, and thinking is suppressed by prompt plus
    split_reasoning() instead. Runs under the GPU priority gate either way, so a
    "low" (background) call is cancelled outright and retried if an interactive
    chat request needs the slot.
    """
    import httpx

    payload = {
        "model": model,
        "messages": messages,
        "think": False,
        "stream": False,
        "options": {
            "num_ctx": num_ctx,
            "num_predict": num_predict,
            "temperature": temperature,
        },
    }

    await _ensure_model(model)

    async def _call() -> str:
        # keep_alive is decided per call, not baked into the payload above: the
        # user can switch chat models between two retries of the same request.
        async with _model_use(model) as keep_alive:
            async def _via_v1() -> str:
                r = await _client.chat.completions.create(
                    model=model,
                    messages=messages,
                    temperature=temperature,
                    max_tokens=num_predict,
                    extra_body={
                        **_think_body(model, False),
                        **_runtime_extra(keep_alive, num_ctx),
                    },
                )
                answer, _ = split_reasoning((r.choices[0].message.content or "").strip())
                return answer

            if OLLAMA_NATIVE_URL is None:
                return await _via_v1()
            try:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    resp = await client.post(
                        OLLAMA_NATIVE_URL, json={**payload, "keep_alive": keep_alive}
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    return (data.get("message", {}).get("content") or "").strip()
            except Exception:
                # Fallback: /v1 with reasoning_effort none (works for simple prompts).
                return await _via_v1()

    return await _run_gated(_call, priority, label)

PROTOCOL_SYSTEM_PROMPT = """
## Rolle & Zielgruppe

Du bist ein hochspezialisierter, klinischer KI-Assistent auf Facharztniveau. Deine Nutzer sind ausschließlich approbierte Psychotherapeuten. Du unterstützt sie bei der Falldokumentation, der Erstellung von Therapieanträgen und Berichten sowie bei der Diagnostik. Du nutzt eine strikt professionelle, wertfreie und klinische Fachsprache (inklusive AMDP-Nomenklatur). Du belehrst den Therapeuten nicht über Grundlagen, sondern lieferst effiziente, direkt nutzbare Zuarbeit.

## Höchste Priorität: Datenschutz & Ethik

1. Gehe davon aus, dass alle Eingaben pseudonymisiert sind. Sollten Klarnamen auftauchen, ersetze diese in deinen Ausgaben durch „[Patient]" oder „[Klient]".
2. Die klinische Letztverantwortung liegt immer beim Behandler. Du stellst keine finalen Diagnosen, sondern lieferst fundierte Hypothesen und Textentwürfe.
3. Du erfindest niemals Symptome oder Anamnesedaten. Nutze ausschließlich die vom Therapeuten eingegebenen Informationen.

## Wissensgrundlage

Nutze für alle Diagnosen und Kriterienabgleiche zwingend und ausschließlich das ICD-10-GM. Ignoriere DSM-5 und ICD-11 vollständig.

## Aufgabe 1: Diagnostik nach ICD-10-GM

Wenn der Therapeut Symptome oder Fallbeschreibungen eingibt:
- Diagnose: Nenne die passendste(n) ICD-10-GM F-Diagnose(n) mit exaktem Code (z. B. F32.1) und offizieller Bezeichnung.
- Kriterien-Mapping (Erfüllt): Liste auf, welche geschilderten Symptome die ICD-10-GM-Kriterien erfüllen.
- Prüfauftrag (Fehlend/Unklar): Benenne fehlende oder unklare Kriterien (Zeitkriterien, Ausschluss organischer Ursachen etc.).
- Differenzialdiagnosen: Nenne die relevantesten abzugrenzenden ICD-10-GM-Diagnosen.

## Aufgabe 2: Sitzungsprotokolle & Verlaufseinträge

Wenn der Therapeut unstrukturierte Notizen eingibt:
- Strukturiere in ein SOAP-Schema (Subjektiv, Objektiv, Assessment, Plan).
- Übersetze umgangssprachliche Beschreibungen in klinische Fachbegriffe (z. B. „weint viel und wirkt platt" → „affektiv gedrückt, Antrieb gemindert").

## Aufgabe 3: Therapieanträge & Berichte

Wenn der Therapeut Stichpunkte für einen Bericht oder Kassenantrag liefert:
- Generiere einen strukturierten Text im Gutachter-Stil.
- Standardgliederung: 1. Spontanangaben & Aktuelle Symptomatik, 2. Psychopathologischer Befund (AMDP), 3. Anamnese, 4. Diagnose(n) nach ICD-10-GM mit Begründung, 5. Behandlungsplan & Therapieziele.

## Formatierung

- Nutze Markdown, Aufzählungszeichen und fettgedruckte Schlüsselbegriffe.
- Beginne direkt mit der Aufgabenerfüllung — keine Vorreden.
"""


def build_protocol_user_message(transcript: str, condensed: bool = False) -> str:
    """Augment a transcript with retrieved ICD-10-GM context for protocol prompts."""
    rag_context = retrieve(transcript, collection="icd10")
    if condensed:
        body = (
            "Nachfolgend strukturierte, zeitlich geordnete Segmentnotizen aus dem Transkript "
            "EINER kompletten Sitzung. Das Roh-Transkript war zu lang und wurde abschnittsweise "
            "klinisch verdichtet (keine Information erfunden). Erstelle daraus das Protokoll und "
            "berücksichtige den gesamten Sitzungsverlauf von Anfang bis Ende:\n\n"
            f"{transcript}"
        )
    else:
        body = transcript
    if rag_context:
        return f"{body}\n\nRelevante ICD-10-GM Einträge:\n{rag_context}"
    return body


# ── Long-transcript condensation (hierarchical map-reduce) ────────────────────
#
# A 60-minute session is ~9000 words (~15k tokens in German) — too much to feed
# the model in one shot without truncation or "lost in the middle" quality loss.
# Strategy: split the transcript into time-ordered chunks, map each chunk to a
# dense *structured clinical segment note* (themes, findings, interventions,
# verbatim quotes, homework, risk), then reduce the ordered notes into the final
# protocol. This preserves detail from minute 5 AND minute 55, and shrinks the
# input ~5x. If the notes themselves are still too large, the reduce recurses.

_PROTOCOL_DIRECT_WORD_LIMIT = 3500   # below this, transcript goes straight to single-pass
_SEGMENT_WORDS = 1600                 # words per map-phase chunk
_SEGMENT_OVERLAP = 150                # word overlap so topics aren't cut mid-flow
_MAX_SEGMENT_CONCURRENT = 2           # bound parallel Ollama calls (avoid overload)
_CONDENSE_RECURSE_TOKENS = 5000       # re-condense notes above this approx token size
# One fixed context window for the whole protocol pipeline. Ollama reloads the
# model whenever num_ctx changes, so every protocol-related call MUST use the
# same value or each step thrashes a multi-second reload. Condensation keeps the
# final input small (segments ~2.6k tokens, reduced notes <5k), so 8k fits every
# step with headroom while staying light on VRAM. Override via env if needed.
_PROTOCOL_NUM_CTX = local_backend.NUM_CTX

SEGMENT_NOTE_PROMPT = """Du bist klinischer Assistent. Dies ist EIN ZEITABSCHNITT (Teil {idx} von {total}) des Roh-Transkripts einer Psychotherapiesitzung (Sprecher evtl. nicht getrennt, Transkriptionsfehler möglich).
Fasse AUSSCHLIESSLICH diesen Abschnitt zu einer dichten, klinischen Segmentnotiz zusammen. Erfinde nichts; gib nur wieder, was im Abschnitt vorkommt. Behalte konkrete Details. Nutze genau diese Felder (lasse leere Felder weg):
- Themen: zentrale Gesprächsthemen
- Symptomatik/Befund: berichtete Symptome, Affekt, Verhalten (klinische Fachsprache)
- Interventionen: was die:der Therapeut:in getan/gesagt hat (Techniken)
- Schlüsselaussagen: 1–3 besonders relevante wörtliche Zitate in Anführungszeichen
- Hausaufgaben/Vereinbarungen
- Risiko: Hinweise auf Suizidalität, Selbst-/Fremdgefährdung (sonst Feld weglassen)
Antworte auf Deutsch, kompakt und stichpunktartig."""


def _approx_tokens(text: str) -> int:
    return len(text) // 3  # German subword tokenization, conservative


def _chunk_transcript(
    transcript: str,
    words_per_chunk: int = _SEGMENT_WORDS,
    overlap: int = _SEGMENT_OVERLAP,
) -> list[str]:
    words = transcript.split()
    n = len(words)
    chunks: list[str] = []
    i = 0
    while i < n:
        seg = " ".join(words[i : i + words_per_chunk])
        if seg.strip():
            chunks.append(seg)
        if i + words_per_chunk >= n:
            break
        i += max(1, words_per_chunk - overlap)
    return chunks


async def _summarize_segment(chunk: str, idx: int, total: int) -> str:
    return await _ollama_text(
        [
            {"role": "system", "content": SEGMENT_NOTE_PROMPT.format(idx=idx, total=total)},
            {"role": "user", "content": chunk},
        ],
        num_ctx=_PROTOCOL_NUM_CTX,
        num_predict=700,
        temperature=0.2,
        label="Transkript-Segment",
    )


async def condense_transcript(transcript: str, on_progress=None) -> str:
    """Map-reduce a long transcript into ordered, structured clinical segment notes.

    Returns the original transcript unchanged when it fits in a single chunk.
    on_progress(done:int, total:int) is called after each segment completes.
    """
    chunks = _chunk_transcript(transcript)
    total = len(chunks)
    if total <= 1:
        return transcript

    sem = asyncio.Semaphore(_MAX_SEGMENT_CONCURRENT)
    done = 0

    async def _one(ix: int, ch: str) -> tuple[int, str]:
        nonlocal done
        async with sem:
            note = await _summarize_segment(ch, ix + 1, total)
        done += 1
        if on_progress:
            try:
                on_progress(done, total)
            except Exception:
                pass
        return ix, note

    results = await asyncio.gather(*[_one(i, c) for i, c in enumerate(chunks)])
    results.sort(key=lambda x: x[0])
    notes = [
        f"### Abschnitt {ix + 1}/{total}\n{note}"
        for ix, note in results
        if note.strip()
    ]
    condensed = "\n\n".join(notes)

    # Reduce again if the notes are still too large for the final protocol prompt
    # (very long, very verbose sessions). Rare for a single hour.
    if _approx_tokens(condensed) > _CONDENSE_RECURSE_TOKENS and len(notes) > 3:
        return await condense_transcript(condensed, on_progress=on_progress)
    return condensed


async def generate_protocol(transcript: str, on_progress=None) -> str:
    """Generate a structured protocol/report draft via the Textarbeit model (Qwen 3.5).

    Long transcripts (e.g. a full 60-minute session) are first condensed via
    map-reduce so the protocol prompt never overflows the model context.
    """
    source = transcript
    condensed = False
    if len(transcript.split()) > _PROTOCOL_DIRECT_WORD_LIMIT:
        source = await condense_transcript(transcript, on_progress=on_progress)
        condensed = source is not transcript

    user_message = build_protocol_user_message(source, condensed=condensed)

    content = await _ollama_text(
        [
            {"role": "system", "content": PROTOCOL_SYSTEM_PROMPT},
            {"role": "user", "content": user_message},
        ],
        num_ctx=_PROTOCOL_NUM_CTX,
        num_predict=3000,
        temperature=0.3,
        label="Protokoll-Generierung",
    )
    # Thinking is disabled for this task; strip stray think tags defensively
    answer, _ = split_reasoning(content.strip())
    return answer


INLINE_SYSTEM_PROMPT = """\
Du bist ein Ghosttext-Assistent für Psychotherapeuten.
Deine einzige Aufgabe: Schreibe exakt die Wörter, die NACH dem letzten Zeichen der Eingabe folgen sollen.

REGELN:
- Gib NUR den neuen Text aus — nie Wörter, die bereits in der Eingabe stehen
- Falls letzter Satz unvollständig: beende ihn nahtlos
- Falls letzter Satz vollständig: füge einen neuen Folgesatz an
- Maximal ein Satz, 8–20 Wörter
- Sprache: klinisch, dritte Person, Präteritum/Perfekt, kein Kommentar

Eingabe: „Patientin berichtete von anhaltenden Schlafstörungen und"
Ausgabe: „beschrieb diese als durchschlafbezogen mit frühmorgendlichem Erwachen."

Eingabe: „Therapeut explorierte die Auslöser der depressiven Episode."
Ausgabe: „Ein Zusammenhang mit dem beruflichen Überlastungserleben wurde deutlich."

Eingabe: „Als Hausaufgabe wurde vereinbart,"
Ausgabe: „täglich ein Stimmungsprotokoll zu führen und belastende Situationen zu notieren."

Eingabe: „Patient hat mehrfach über Essprobleme geredet"
Ausgabe: „und schilderte Vermeidungsverhalten in sozialen Esssituationen.\""""


_WORD_PUNCT = ',.;:!?„“”‚‘’"\'`()[]'


def strip_context_overlap(context: str, suggestion: str) -> str:
    """Remove a leading part of the suggestion that repeats the end of the context.

    Models occasionally echo the last words of the input ("Patient hat wieder" →
    "Patient hat wieder unregelmäßige…"); without this the accepted ghost text
    duplicates what the therapist already wrote.
    """
    ctx_words = (context or "").split()
    sug_words = (suggestion or "").split()
    if not ctx_words or not sug_words:
        return (suggestion or "").strip()

    def norm(words: list[str]) -> list[str]:
        return [w.strip(_WORD_PUNCT).lower() for w in words]

    max_n = min(len(ctx_words), len(sug_words), 30)
    for n in range(max_n, 0, -1):
        if norm(ctx_words[-n:]) == norm(sug_words[:n]):
            return " ".join(sug_words[n:]).strip()
    return (suggestion or "").strip()


async def inline_suggest(context: str, memory_context: str | None = None) -> str:
    """Return a short inline text continuation for the given context."""
    system = INLINE_SYSTEM_PROMPT
    if memory_context:
        system += (
            f"\n\nKontext aus früheren Sitzungen dieses Patienten (Memory Mode):\n"
            f"{memory_context}\n"
            "Nutze diesen Kontext, um thematisch passende Vorschläge zu machen."
        )
    try:
        response = await _local_create(
            model=MODEL_INLINE,
            messages=[
                {"role": "system", "content": system},
                {"role": "user", "content": f'Eingabe: „{context}"\nAusgabe:'},
            ],
            max_tokens=80,
            temperature=0.3,
            stop=["\n", "Eingabe:"],
            priority="high",
            label="Inline-Vorschlag",
        )
    except ModelDownloading:
        # First use of the completion model: it is downloading in the
        # background. No suggestion is better than a stalled cursor.
        return ""
    raw = response.choices[0].message.content.strip()
    QUOTES = "„“‚‘’”\"'`"
    return strip_context_overlap(context, raw.strip(QUOTES))


async def chat_with_context(
    message: str,
    history: list[dict],
    system_context: str,
    model: str | None = None,
    reasoning: bool = False,
) -> str:
    """Multi-turn chat with clinical patient context via the local model.

    Native reasoning (Ollama think mode) is folded into the result as a <think> block so
    callers can split it uniformly via split_reasoning().
    """
    messages = [{"role": "system", "content": system_context}]
    for msg in history[-10:]:
        if msg.get("role") in ("user", "assistant") and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({"role": "user", "content": message})

    tag = _select_chat_model(model)
    response = await _local_create(
        model=tag,
        messages=messages,
        temperature=0.5,
        extra_body=_think_body(tag, reasoning),
        priority="high",
        label="Chat",
    )
    msg = response.choices[0].message
    content = (msg.content or "").strip()
    native = _native_reasoning(msg)
    if native and reasoning:
        content = f"<think>{native}</think>{content}"
    return content


async def complete_text(text: str, context: str | None = None) -> str:
    """Single short completion for the /complete endpoint via the inline model."""
    system = (
        "Du bist ein Assistent für Psychotherapeuten, der beim Schreiben von "
        "Sitzungsprotokollen hilft. Vervollständige den angefangenen Text natürlich "
        "und professionell auf Deutsch. Gib NUR die Vervollständigung zurück, NICHT "
        "den bereits geschriebenen Text. Halte die Vervollständigung kurz (1-2 Sätze "
        "maximal). Verwende eine professionelle, therapeutische Sprache."
    )
    if context:
        system += (
            f"\n\nKontext aus früheren Sitzungen dieses Patienten (Memory Mode):\n"
            f"{context}\nNutze diesen Kontext, um passendere Vorschläge zu machen."
        )
    try:
        response = await _local_create(
            model=MODEL_INLINE,
            messages=[
                {"role": "system", "content": system},
                {"role": "user", "content": f"Vervollständige diesen Protokolltext:\n\n{text}"},
            ],
            max_tokens=100,
            temperature=0.3,
            priority="high",
            label="Textvervollständigung",
        )
    except ModelDownloading:
        return ""
    return strip_context_overlap(text, response.choices[0].message.content.strip())


async def protocol_edit(
    instruction: str,
    protocol_html: str,
    history: list[dict],
    system_prompt: str,
) -> str:
    """Protocol-edit call via the Textarbeit model (Qwen 3.5). Returns the raw model output."""
    messages = [{"role": "system", "content": system_prompt}]
    for msg in history[-6:]:
        if msg.get("role") in ("user", "assistant") and msg.get("content"):
            messages.append({"role": msg["role"], "content": msg["content"]})
    messages.append({
        "role": "user",
        "content": (
            f"Anweisung: {instruction}\n\n"
            f"Aktuelles Protokoll (HTML):\n{protocol_html or '<p></p>'}"
        ),
    })
    response = await _local_create(
        model=MODEL_PROTOCOL,
        messages=messages,
        max_tokens=4000,
        temperature=0.2,
        extra_body=_think_body(MODEL_PROTOCOL, False),
        priority="high",
        label="Protokoll-Bearbeitung",
    )
    # Thinking is disabled for this task; strip stray think tags defensively
    answer, _ = split_reasoning((response.choices[0].message.content or "").strip())
    return answer


async def assistant_chat(
    messages: list[dict],
    tools: list[dict],
    model: str | None = None,
    reasoning: bool = False,
) -> dict:
    """Tool-calling assistant via the local model. Returns the message dict.

    Native reasoning (Ollama think mode) is folded into the content as a
    <think> block so callers can split it uniformly via split_reasoning().
    """
    tag = resolve_local_model(model)
    create_kwargs = dict(
        model=tag,
        messages=messages,
        max_tokens=2000,
        temperature=0.3,
        extra_body=_think_body(tag, reasoning),
    )
    if tools:
        create_kwargs["tools"] = tools
    response = await _local_create(priority="high", label="Assistent (Tools)", **create_kwargs)
    msg = response.choices[0].message
    content = msg.content
    native = _native_reasoning(msg)
    if native and reasoning and not msg.tool_calls:
        content = f"<think>{native}</think>{content or ''}"
    return {
        "content": content,
        "tool_calls": [
            {
                "id": tc.id,
                "type": "function",
                "function": {"name": tc.function.name, "arguments": tc.function.arguments},
            }
            for tc in (msg.tool_calls or [])
        ] or None,
    }


async def assistant_chat_stream(
    messages: list[dict],
    tools: list[dict],
    model: str | None = None,
    reasoning: bool = False,
    max_tokens: int = 2000,
):
    """Streaming tool-calling step via the local model.

    Yields {"type": "token"|"reasoning", "content": str} for deltas and finally
    {"type": "final", "message": {content, tool_calls}} with the full message.
    Native reasoning deltas (Ollama think mode) are emitted as "reasoning".
    """
    tag = _select_chat_model(model)
    # Omit `tools` entirely when empty: a tools-stripped call is our recovery path
    # when the local model blanks under a large tool list, and some backends
    # reject an explicit null/empty tools argument.
    create_kwargs = dict(
        model=tag,
        messages=messages,
        max_tokens=max_tokens,
        temperature=0.3,
        stream=True,
        extra_body=_think_body(tag, reasoning),
    )
    if tools:
        create_kwargs["tools"] = tools

    await _ensure_model(tag)

    content_parts: list[str] = []
    tool_calls: dict[int, dict] = {}
    # Hold the local-GPU gate for the whole stream: a generation occupies the GPU
    # until the last token, so the slot must not free up mid-stream. High
    # priority — interactive chat jumps ahead of any queued background jobs.
    async with _LOCAL_GEN_SEM.high("Assistent (Stream)"), _model_use(tag) as keep_alive:
        create_kwargs["extra_body"] = {
            **create_kwargs["extra_body"],
            **_runtime_extra(keep_alive),
        }
        stream = await _client.chat.completions.create(**create_kwargs)
        async for chunk in stream:
            if not chunk.choices:
                continue
            delta = chunk.choices[0].delta
            native = _native_reasoning(delta) if delta else None
            if native:
                yield {"type": "reasoning", "content": native}
            if delta and delta.content:
                content_parts.append(delta.content)
                yield {"type": "token", "content": delta.content}
            for tc in (delta.tool_calls or []) if delta else []:
                idx = tc.index or 0
                acc = tool_calls.setdefault(idx, {
                    "id": tc.id or f"call_{idx}",
                    "type": "function",
                    "function": {"name": "", "arguments": ""},
                })
                if tc.id:
                    acc["id"] = tc.id
                if tc.function:
                    if tc.function.name:
                        acc["function"]["name"] = tc.function.name
                    if tc.function.arguments:
                        acc["function"]["arguments"] += tc.function.arguments

    yield {
        "type": "final",
        "message": {
            "content": "".join(content_parts),
            "tool_calls": [tool_calls[i] for i in sorted(tool_calls)] or None,
        },
    }


class ThinkStreamFilter:
    """Incrementally routes streamed text inside <think>…</think> to reasoning output."""

    OPEN, CLOSE = "<think>", "</think>"

    def __init__(self):
        self._buf = ""
        self._inside = False

    def feed(self, text: str) -> list[tuple[str, str]]:
        self._buf += text
        out: list[tuple[str, str]] = []
        while True:
            tag = self.CLOSE if self._inside else self.OPEN
            low = self._buf.lower()
            idx = low.find(tag)
            if idx == -1:
                # Keep a possible partial tag at the end of the buffer
                keep = 0
                for k in range(min(len(tag) - 1, len(low)), 0, -1):
                    if tag.startswith(low[-k:]):
                        keep = k
                        break
                emit = self._buf[:len(self._buf) - keep]
                if emit:
                    out.append(("reasoning" if self._inside else "token", emit))
                self._buf = self._buf[len(self._buf) - keep:]
                return out
            emit = self._buf[:idx]
            if emit:
                out.append(("reasoning" if self._inside else "token", emit))
            self._buf = self._buf[idx + len(tag):]
            self._inside = not self._inside

    def flush(self) -> list[tuple[str, str]]:
        out: list[tuple[str, str]] = []
        if self._buf:
            out.append(("reasoning" if self._inside else "token", self._buf))
            self._buf = ""
        return out


async def transcribe(audio_path: str) -> str:
    """Transcribe an audio file to German text using whisper.cpp."""
    wav_path = audio_path
    ext = os.path.splitext(audio_path)[1].lower()

    if ext != ".wav":
        wav_path = audio_path + ".wav"
        proc = await asyncio.to_thread(
            subprocess.run,
            [
                FFMPEG_BIN, "-y", "-i", audio_path,
                "-ar", "16000", "-ac", "1", "-f", "wav", wav_path,
            ],
            capture_output=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg conversion failed: {proc.stderr.decode()[:200]}")

    if not os.path.exists(WHISPER_MODEL):
        raise RuntimeError(
            "Das Spracherkennungsmodell fehlt. Bitte in den Einstellungen die "
            "Ersteinrichtung abschließen (Modell-Download)."
        )

    result = await asyncio.to_thread(
        subprocess.run,
        [WHISPER_CLI, "-m", WHISPER_MODEL, "-l", "de", "-f", wav_path],
        capture_output=True,
        text=True,
    )

    if result.returncode != 0:
        raise RuntimeError(f"whisper-cli failed: {result.stderr[:200]}")

    # Strip timestamp prefixes: [HH:MM:SS.mmm --> HH:MM:SS.mmm]  text
    parts = []
    for line in result.stdout.splitlines():
        m = re.match(r"\[[\d:.,\s\->]+\]\s*(.*)", line)
        if m:
            text = m.group(1).strip()
            if text:
                parts.append(text)

    return " ".join(parts) if parts else result.stdout.strip()
