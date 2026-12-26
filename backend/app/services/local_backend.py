"""Which local LLM runtime this install talks to, and with which models.

Two runtimes serve the same OpenAI-compatible surface:

* **MLX** (`mlx_lm.server`) — the default on Apple Silicon. A 14B text-only
  model covers chat and protocols; a small sibling handles inline completion.
  No local vision model — a 24 GB unified-memory Mac cannot hold a multimodal
  model of comparable quality without risking a Metal OOM (see git history:
  Qwen3.8-27B-4bit crashed generation with "Insufficient Memory" on a 24 GB
  Air). Local image analysis is unavailable under MLX; cloud providers
  (Azure/Google/Anthropic) still do vision. The server holds whatever it
  loaded, so there is no residency policy to run and nothing to pull: weights
  come out of the Hugging Face cache.
* **Ollama** — the fallback everywhere else (notably the win32-x64 build, where
  MLX does not exist). Keeps the per-role tags, the keep_alive residency policy
  and the on-demand pulls in `model_registry`.

Everything runtime-specific lives here so the call sites stay one code path.
Ollama-only request knobs (`keep_alive`, `num_ctx`, `think`) are emitted only
for the Ollama backend; MLX rejects nothing but honours none of them either.
"""

import os
import platform

OLLAMA = "ollama"
MLX = "mlx"


def _detect() -> str:
    """Pick a backend: explicit env wins, else MLX on Apple Silicon."""
    choice = (os.environ.get("THERATRACK_LOCAL_BACKEND") or "").strip().lower()
    if choice in (OLLAMA, MLX):
        return choice
    if platform.system() == "Darwin" and platform.machine() == "arm64":
        return MLX
    return OLLAMA


BACKEND = _detect()
IS_MLX = BACKEND == MLX

# mlx_lm.server defaults to 8080 here on purpose: the FastAPI backend owns 8000.
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434/v1/")
MLX_BASE_URL = os.environ.get("MLX_BASE_URL", "http://localhost:8080/v1/")

BASE_URL = MLX_BASE_URL if IS_MLX else OLLAMA_BASE_URL
API_KEY = "mlx" if IS_MLX else "ollama"

# Native Ollama /api/chat. It is the only way to reliably suppress thinking on
# that runtime; MLX has no equivalent, so its callers go straight to /v1.
NATIVE_CHAT_URL = None if IS_MLX else OLLAMA_BASE_URL.replace("/v1/", "") + "/api/chat"

# --- Models per role -------------------------------------------------------
# MLX: Qwen3-14B-4bit is text-only (~7.7 GB weights) — the strongest local model
# that fits a 24 GB unified-memory Mac with real headroom. It has no vision
# role: the multimodal alternative that would (Qwen3.8-27B-4bit, ~15.5 GB)
# leaves too little room for the KV cache plus OS/Electron/backend and OOMs
# mid-generation. MLX_MODEL_VISION is therefore unset by default; callers must
# check supports_vision()/MODEL_VISION is None before routing an image request
# to the local backend (see analyze_attachment in ai_completion.py). Inline
# completion fires on every keystroke burst and gets the 2B instead.
_MLX_MODELS = {
    "protocol": os.environ.get("MLX_MODEL", "mlx-community/Qwen3-14B-4bit"),
    "vision": os.environ.get("MLX_MODEL_VISION") or None,
    "inline": os.environ.get("MLX_MODEL_INLINE", "mlx-community/Qwen3.5-2B-4bit"),
}

_OLLAMA_MODELS = {
    "protocol": os.environ.get("OLLAMA_MODEL", "qwen3:14b"),
    "vision": os.environ.get("OLLAMA_MODEL_VISION", "qwen3:14b"),
    "inline": os.environ.get("OLLAMA_MODEL_INLINE", "qwen3.5:2b"),
}

MODELS = _MLX_MODELS if IS_MLX else _OLLAMA_MODELS

MODEL_PROTOCOL = MODELS["protocol"]
MODEL_CHAT = MODEL_PROTOCOL
MODEL_VISION = MODELS["vision"]
MODEL_INLINE = MODELS["inline"]

# Tags that accept image input. On MLX there is none by default (MODEL_VISION
# is None); on Ollama, the tags that are multimodal in their own right.
VISION_TAGS = frozenset({MODEL_VISION}) if MODEL_VISION else frozenset()

# Native thinking via a request parameter is an Ollama feature (`think`). MLX
# models emit <think>…</think> inline instead, which split_reasoning() already
# separates, so the prompt-driven path is used there.
NATIVE_THINK_PREFIXES = () if IS_MLX else ("qwen3",)

# Residency (keep_alive) and on-demand pulls are Ollama concepts.
MANAGES_RESIDENCY = not IS_MLX
CAN_PULL = not IS_MLX

# MLX needs the model resident in unified memory; a 14B-4bit is ~7.7 GB and a
# cold load off disk is slow, so first-token latency runs long on a cold server.
DEFAULT_TIMEOUT = float(os.environ.get("LOCAL_LLM_TIMEOUT", "900" if IS_MLX else "600"))

# Context window. Qwen3.8 carries a large window natively; on Ollama num_ctx has
# to be requested per call (and changing it reloads the model).
NUM_CTX = int(os.environ.get("PROTOCOL_NUM_CTX", "32768" if IS_MLX else "8192"))


def supports_vision(tag: str) -> bool:
    return tag in VISION_TAGS


def supports_think(tag: str) -> bool:
    return bool(NATIVE_THINK_PREFIXES) and tag.startswith(NATIVE_THINK_PREFIXES)


def describe() -> dict:
    """Backend summary for the settings UI / diagnostics."""
    return {
        "backend": BACKEND,
        "base_url": BASE_URL,
        "models": dict(MODELS),
        "manages_residency": MANAGES_RESIDENCY,
    }
