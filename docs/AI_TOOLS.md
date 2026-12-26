# AI Tools & Providers

How TheraTrack's AI assistant works: the four providers it can talk to, where
credentials live, the function-calling tool registry, and the
`propose_document_edit` flow that lets the assistant edit a protocol/report
through a reviewable diff instead of writing directly to the database.

## Providers

Four providers, selected **per request** via HTTP headers the frontend sets
from `localStorage` (`X-AI-Provider`, plus per-provider model headers) — there
is no `provider` field on any request body, and no server-side "current
provider" per user.

| Provider | Where it runs | Client | Notes |
|---|---|---|---|
| `local` | On-device Ollama | OpenAI-compat SDK against `http://localhost:11434/v1/`, plus a native `/api/chat` path for reliable "think" suppression | Free, offline, no credentials. Default when no header is sent. |
| `azure` | Azure OpenAI | Raw `httpx` POST to `{endpoint}/openai/deployments/{deployment}/chat/completions` | Supports multiple deployments (`extra_deployments`), reasoning-model quirks (`_skip_temperature()`) |
| `google` | Google Gemini | Gemini's OpenAI-compatibility endpoint (`.../v1beta/openai/chat/completions`) | Default model `gemini-1.5-pro` |
| `anthropic` | Claude | Official `anthropic` SDK (`AsyncAnthropic`), native Messages API — not the OpenAI shim | Default model `claude-opus-4-8`; tool-calling **is** wired (see below) |

Backend header parsing: `get_provider()`, `get_local_model()`,
`get_azure_model()`, `get_google_model()`, `get_anthropic_model()`,
`get_reasoning()` in [backend/app/api/ai_completion.py:49-116](../backend/app/api/ai_completion.py).

### Local model assignment

[backend/app/services/local_backend.py](../backend/app/services/local_backend.py) picks the
runtime and the model for each task. MLX is the default on Apple Silicon, Ollama
the fallback elsewhere; `THERATRACK_LOCAL_BACKEND=mlx|ollama` overrides.

**MLX** — text-only, no local vision (a multimodal model large enough to be
worth it OOMs on 24 GB unified-memory Macs; cloud providers do image analysis
instead):

- `mlx-community/Qwen3-14B-4bit` — chat, protocol generation, text work
- `mlx-community/Qwen3.5-2B-4bit` — fast inline-suggestion autocomplete

**Ollama** (fallback):

- `qwen3:14b` — chat / protocol generation / text work
- `qwen3.5:2b` — fast inline-suggestion autocomplete

[backend/app/services/model_registry.py](../backend/app/services/model_registry.py) governs
GPU/VRAM residency **on Ollama only**, so a 14B chat model and a 2B completer never
sit resident together: only the selected chat model stays loaded
(`keep_alive=30m`), everything else loads on demand with a short
`keep_alive=60s` and is pulled lazily on first use. Under MLX the server owns
residency — `keep_alive` and `num_ctx` are not sent at all, and there is nothing
to pull because weights come from the Hugging Face cache. A `_PriorityGate` gives
interactive calls (chat, inline-suggest, protocol edit) the right to preempt a
running background generation (digests, folds, condensation) rather than
queue behind it — neither runtime has mid-generation resume, so a preempted call
is simply re-run from scratch.

### Credential storage

[backend/app/db/model/model.py:763-790](../backend/app/db/model/model.py) —
`AIProviderCredential`, one row per cloud provider (`azure` / `google` /
`anthropic`) in table `ai_provider_credentials`. Entered via
**Einstellungen → KI** in the app rather than the environment, because the
desktop build ships no `.env` — baking API keys into the installer would hand
them to everyone with a copy of the DMG. Rows are protected exactly like the
rest of the database: SQLCipher on desktop, platform TDE on Azure.

Resolution in [backend/app/services/provider_config.py](../backend/app/services/provider_config.py):
DB row first, environment variable fallback (`AZURE_OPENAI_*`,
`ANTHROPIC_API_KEY`, etc. — see [backend/ENV_SETUP.md](../backend/ENV_SETUP.md)), which
keeps a dev checkout or an Azure deployment without any DB rows working
unchanged. A locked vault (desktop, pre-login) is treated as "no row", not an
error. Keys are never returned once stored — the settings API only reports a
masked form (`••••3f9a`).

Settings API — [backend/app/api/ai_providers.py](../backend/app/api/ai_providers.py),
mounted at `/api/ai/providers` (registered *after* `/api/ai` so its
`/{provider}` route doesn't shadow `ai_completion`'s routes):

- `GET /api/ai/providers` — state of all three cloud providers, never the key
- `PUT /api/ai/providers/{provider}` — upsert; omitted `api_key` keeps the
  stored key, an explicit `""` clears it
- `DELETE /api/ai/providers/{provider}` — clear, falls back to env
- `POST /api/ai/providers/{provider}/test` — live probe, German error text

Frontend: **Settings → AI tab** ([frontend/src/pages/Settings.tsx](../frontend/src/pages/Settings.tsx)),
credential form per cloud provider is [frontend/src/components/ProviderCredentials.tsx](../frontend/src/components/ProviderCredentials.tsx).
Multiple providers can be enabled simultaneously and switched between in chat.

### Usage / spend limits

[backend/app/services/llm_usage.py](../backend/app/services/llm_usage.py) meters the
three external providers only (local is free): per-model USD/1M-token price
table, and a `usage_guard` FastAPI dependency on every AI endpoint that
pre-flight-checks a user's configured cap (tokens or money; total/daily/
weekly/monthly window) and raises HTTP 429 if exceeded. Endpoints at
`/api/llm-usage` (`GET /summary`, `GET /limits`, `PUT /limits`, `POST /reset`).

## Tool-calling (function calling)

All tools are defined once in
[backend/app/api/assistant_tools.py](../backend/app/api/assistant_tools.py) as an
OpenAI-style `ASSISTANT_TOOLS` list, each with a synchronous executor
`(args, db, user) -> (result, action)` in `ASSISTANT_TOOL_EXECUTORS`. ~39 tools
total.

**Read tools** — query the DB/RAG, never mutate: `list_sessions`,
`get_session_details`, `list_patients`, `get_patient_protocols`,
`get_patient_diagnoses`, `lookup_icd10` (RAG over ICD-10-GM), `get_statistics`,
`search_protocols`, `list_session_attachments`, `get_patient_summary`,
`ask_wiki` (RAG over uploaded guideline docs), `list_supervisions`,
`get_supervision_prep`, `get_patients_near_limit`, `get_patient_antraege`,
`get_education_progress`, `check_supervision_due`,
`suggest_epm_billing_code`, `get_agenda`, `get_finance_summary`,
`get_quarter_billing`, `get_supervision_highlights`, `compare_protocols`,
`get_supervisors`, `get_session_recordings`, `draft_amdp_befund`.

**Write tools** — never mutate directly. Each returns a `result` plus an
`action = {type, payload, summary}` that the frontend renders as a
confirm/cancel proposal card: `propose_create_session`,
`propose_update_session`, `propose_delete_session`, `propose_create_patient`,
`propose_update_patient`, `propose_create_protocol`, `propose_add_highlight`,
`propose_add_supervision_todo`, `propose_draft_bericht`,
`propose_create_diagnose`, `propose_create_antrag`,
`propose_assign_supervisor`, `propose_schedule_recurring`, and
`propose_document_edit` (special-cased — see below).

**Tool-set variants**, all filtered from the same master list:

- `LOCAL_ASSISTANT_TOOLS` — a curated ~17-tool subset for the local provider.
  Small local models silently return empty completions once the tool list
  exceeds ~20 definitions, so the local path never sees the full set.
- `BERICHT_EDIT_TOOLS` — read-only tools (protocols, diagnoses, summary,
  compare, search, antraege, ICD-10, wiki) plus `propose_document_edit`, used
  by the protocol/report-editing endpoints across all four providers.

### Tool-calling loop, per provider

There's no single shared loop function — four call sites (`/assistant`,
`/assistant/stream`, and the protocol/bericht edit loop, non-stream and
streaming) each run the same *pattern* (up to 5 iterations: call model with
tools → execute any tool calls via `ASSISTANT_TOOL_EXECUTORS` → append
`role:"tool"` results → repeat until a plain answer or a `propose_*` call
comes back) but with provider-specific step functions:

- **Local**: `ai_service.assistant_chat()` / `assistant_chat_stream()`.
  Tools are exposed only on the first ("gathering") step — once any
  `role:"tool"` result is in history, the next step runs **tools-stripped**,
  because weak local models blank out or answer generically when handed both
  a large tool list and tool results at once. If the model still returns
  nothing, one more tools-stripped retry follows.
- **Azure** / **Google**: `_azure_assistant_step()` / `_google_assistant_step()`
  (and `*_stream` variants) in `ai_completion.py` — OpenAI-style `tools` param.
- **Anthropic**: `anthropic_service.run_assistant()` / `stream_assistant()` —
  genuinely native Claude `tool_use`, converting the app's tool defs to
  Anthropic's `input_schema` shape. Architecturally different from the other
  three: the whole multi-step loop, including tool execution, lives *inside*
  `anthropic_service.py` via a callback, not in `ai_completion.py`. This
  supersedes the older assumption (documented in
  [backend/ENV_SETUP.md](../backend/ENV_SETUP.md)) that tool-calling wasn't wired for
  Claude — it now gets the same read + write tools as every other provider.

## `propose_document_edit` — protocol/report editing end to end

Lets the assistant propose changes to a protocol or Bericht as a reviewable
diff, instead of writing HTML directly into the document.

1. **Block numbering**: `number_protocol_blocks(html)` splits the current
   document into `[BLOCK-1]`, `[BLOCK-2]`, … at top-level HTML elements
   (`h1-6`, `p`, `ul`, `ol`, `table`, `div`, `section`, `article`,
   `blockquote`) and embeds that numbered form in the prompt.
2. **Tool call**: the model calls `propose_document_edit` with `summary`
   (required), `edits` (array of `{block, operation: replace|insert_after|delete, html}`
   referencing `[BLOCK-N]`), or `full_html` for a complete rewrite (e.g. an
   empty document).
3. **Resolution**: the tool's own executor is a no-op — only the caller in
   `ai_completion.py` holds the original blocks. `_resolve_document_edit_args()`
   applies `full_html` directly, or splices per-block edits via
   `apply_block_edits()` (processed in descending block order so indices stay
   stable), producing `(summary, updated_html, message)`.
4. **Response**: `/protocol-edit` and `/bericht-edit` (stream and non-stream)
   return `{updated_html, summary, message, error?}`. `message` is set only
   when the model answered conversationally (a clarifying question) instead
   of proposing an edit — that text goes to chat, never into the editor.
5. **Frontend**: `PatientChatWidget.applyEditResult()` hands a non-empty
   `updatedHtml` to the protocol editor via the `ProtocolEditorBridge`
   (`onEditProposal`). `ProtocolEditorPanel.handleAiEditProposal()` computes a
   word-level diff against the current document, injects
   `<ins class="ai-diff-ins">` / `<del class="ai-diff-del">` markup wrapped in
   per-hunk blocks with inline ✓/✕ controls, and stores the pending edit.
   Individual hunks resolve independently (`resolveHunk()`); "Alle
   übernehmen" accepts the whole diff at once.

## RAG / RAPTOR

[backend/app/services/rag_service.py](../backend/app/services/rag_service.py) — local
retrieval via ChromaDB + the `smanjil/German-MedBERT` embedding model (forced
offline, no external calls). Two collections:

- `icd10` — the ICD-10-GM catalog, ingested via `backend/scripts/ingest_document.py`.
  Backs the `lookup_icd10` tool and auto-augments every protocol-generation
  prompt.
- `wiki` — user-uploaded guideline documents, chunked (500 chars / 80
  overlap). Backs the `ask_wiki` tool.

[backend/app/services/raptor_service.py](../backend/app/services/raptor_service.py) —
builds a hierarchical summarization tree over wiki documents (embedding
clustering + recursive LLM summarization), enabling `wiki_navigate_retrieval`
(overview → leaf navigation with page-cited excerpts) as a richer alternative
to flat retrieval. Used specifically for @-mentioned wiki docs in the main
assistant chat; the `ask_wiki` tool itself still uses the flatter
`rag_service.retrieve_wiki`.

## TTS

[backend/app/services/tts_service.py](../backend/app/services/tts_service.py) — fully
local, no cloud provider. Kokoro (82M-parameter) pipeline, German voice
`df_eva` by default, requires `espeak-ng` for phonemization. Part of the
on-device voice pipeline: Mikrofon → whisper.cpp (STT) → lokales LLM (MLX/Ollama) →
Kokoro (TTS) → Lautsprecher — independent of which text-generation provider
is selected for chat/protocols. Exposed via `POST /api/ai/tts`.

## Known issue

`_document_edit_tool_loop()` in `ai_completion.py` is currently defined twice,
verbatim (~lines 1058–1165 and 1892–1999), along with the surrounding
`BerichtEditRequest`/system-prompt block it depends on. Python just keeps the
second definition, so it's functionally harmless, but it roughly doubles the
apparent size of that section of the file — worth deduplicating.
