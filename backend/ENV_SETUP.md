# Environment Variables Setup

## Quick Start

1. Copy the example file:
   ```bash
   cp .env.example .env
   ```

2. Edit `.env` with your actual values

3. The app will automatically load these variables on startup

## Required Variables

### DB_URL
**Required**: Yes  
**Description**: PostgreSQL database connection string

**Format**: `postgresql://username:password@host:port/database_name`

**Examples**:
- Local default: `postgresql://postgres:postgres@localhost/theratrack`
- Custom port: `postgresql://user:pass@localhost:5432/theratrack`
- Remote server: `postgresql://user:pass@db.example.com:5432/theratrack`

**How to get your connection string**:
1. Check your PostgreSQL username (usually `postgres` by default)
2. Check your PostgreSQL password (set during installation)
3. Default host is `localhost`, default port is `5432`
4. Create the database: `createdb theratrack` (or use pgAdmin)

### SECRET_KEY
**Required**: Yes (for production)  
**Description**: Secret key for JWT token signing and encryption

**Security Notes**:
- Must be at least 32 characters long
- Should be a random, unpredictable string
- Never commit this to version control
- Use different keys for development and production

**Generate a secure key**:
```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Or use an online generator, but ensure it's truly random.

## Local AI runtime

Which local LLM backend serves chat, protocol generation, vision and inline
suggestions. Unset means autodetect: **MLX** on Apple Silicon, **Ollama**
everywhere else.

```bash
# mlx | ollama — omit to autodetect
THERATRACK_LOCAL_BACKEND=mlx
```

**MLX** (macOS arm64). A text-only model covers chat and protocols; a small
sibling handles inline completion. No local vision — cloud providers
(Azure/Google/Anthropic) do image analysis instead, since a local model large
enough to be worth it OOMs on 24 GB unified-memory Macs:

```bash
uv sync --extra mlx
mlx_lm.server --model mlx-community/Qwen3-14B-4bit --port 8080
```

> **Port 8080, not 8000.** The FastAPI backend itself listens on 8000; starting
> the model server there makes both fail to bind.

**Ollama** (Windows and anything without Apple Silicon):

```bash
ollama serve
ollama pull qwen3:14b
ollama pull qwen3.5:2b
```

| Variable | Default | Applies to |
|---|---|---|
| `MLX_BASE_URL` | `http://localhost:8080/v1/` | MLX |
| `OLLAMA_BASE_URL` | `http://localhost:11434/v1/` | Ollama |
| `MLX_MODEL` | `mlx-community/Qwen3-14B-4bit` | MLX |
| `MLX_MODEL_VISION` | unset (no local vision) | MLX |
| `MLX_MODEL_INLINE` | `mlx-community/Qwen3.5-2B-4bit` | MLX |
| `OLLAMA_MODEL` | `qwen3:14b` | Ollama |
| `OLLAMA_MODEL_VISION` | `qwen3:14b` | Ollama |
| `OLLAMA_MODEL_INLINE` | `qwen3.5:2b` | Ollama |
| `LOCAL_LLM_TIMEOUT` | `900` (MLX) / `600` (Ollama) | both |
| `PROTOCOL_NUM_CTX` | `32768` (MLX) / `8192` (Ollama) | both |
| `OLLAMA_KEEP_ALIVE_RESIDENT` | `30m` | Ollama only |
| `OLLAMA_KEEP_ALIVE_TRANSIENT` | `60s` | Ollama only |

`keep_alive` and `num_ctx` are Ollama request parameters and are not sent to
MLX, which has no residency policy of its own — the server holds whatever model
it loaded.

MLX weights are pulled from the Hugging Face Hub on first load (~15.5 GB for the
27B) and cached under `HF_HOME`.

## Optional: AI Providers

The chat/assistant supports several AI providers, selected in the app under
**Einstellungen → KI**. Each cloud provider needs credentials — normally
entered in that same settings tab (stored encrypted in the DB, one row per
provider), which is the primary path since the desktop build ships no `.env`.
The environment variables below are a fallback used when no DB row exists
(dev checkouts, Azure deployments). See [../docs/AI_TOOLS.md](../docs/AI_TOOLS.md)
for the full provider/credential/tool architecture.

### Claude (Anthropic)

**ANTHROPIC_API_KEY**
- **Required**: only if you use the "Claude (Anthropic)" chat provider
- **Description**: your Anthropic API key. The official `anthropic` SDK reads it
  from the environment — never hardcode it in the app.
- **Get one**: https://console.anthropic.com/ → API Keys

```bash
ANTHROPIC_API_KEY=sk-ant-...
# Optional: override the default model globally (default: claude-opus-4-8)
ANTHROPIC_MODEL=claude-opus-4-8
```

The per-chat model can also be set in the app (Einstellungen → KI → Claude-Modell);
that overrides `ANTHROPIC_MODEL` for the request. Suggested models:
`claude-opus-4-8` (most capable, default), `claude-sonnet-5` (balanced),
`claude-haiku-4-5` (fast/cheap).

> Note: Claude gets the same read + write tool-calling (session/patient
> lookups, `propose_document_edit`, etc.) as the local/Azure/Google paths, via
> the `anthropic` SDK's native tool_use — not the OpenAI-compatible shim the
> other cloud providers use.

## Database encryption at rest (SQLite / desktop)

On the desktop / Electron build the entire SQLite database is encrypted at rest
with **SQLCipher**, and the key is derived from the **user's login password** —
there is **no key in the code, no env var, and nothing on disk**. See
`SECURITY.md` for the full design; the essentials:

- **Setup (first run):** the user chooses a password. A random master key is
  generated, wrapped by that password, and stored (wrapped only) in `vault.json`.
  A one-time **recovery code** is shown once — it is the only other way in.
- **Login:** the password unwraps the master key into memory and opens the DB.
  Wrong password → the DB simply won't decrypt. Logout / restart re-locks it.
- **Multiple users:** each user's password wraps its own copy of the shared
  master key. Add users via `POST /api/auth/users` while logged in.
- **Recovery:** `POST /api/auth/recover` with the recovery code sets a new
  password.

Install the SQLCipher driver (the optional `encryption` extra; required for the
desktop build; platform-specific — no macOS wheel, so it builds from Homebrew's
SQLCipher):

```bash
# Linux:
uv sync --extra encryption
# macOS:
brew install sqlcipher
C_INCLUDE_PATH="$(brew --prefix sqlcipher)/include" \
LIBRARY_PATH="$(brew --prefix sqlcipher)/lib" \
uv sync --extra encryption
```

See `SECURITY.md` → "Installing the SQLCipher driver" for details (incl. Windows).

Notes:
- **No env key.** `DB_ENCRYPTION_KEY` is not used. The key lives only in the
  backend process memory after login. Run the desktop backend as a **single
  worker** (uvicorn, not multi-worker gunicorn) — the key is not shared between
  workers.
- **Lose password + recovery code = data is unrecoverable.** That is the point
  of zero-knowledge encryption; there is no escrow. Store the recovery code
  safely and keep a copy of `vault.json` alongside DB backups (it is required to
  unlock, and holds only wrapped ciphertext).
- **Driver missing → the app fails loud** rather than storing PHI in plaintext.
- **Vector store.** The RAPTOR/wiki Chroma index (`backend/data/chroma/`) stores
  the same text as chunks; its `documents` payloads are encrypted with the vault
  key too (`app/services/chroma_crypto.py`). Chunk metadata `title`/`source`
  remains plaintext — see `SECURITY.md`.
- **Postgres deployments (Azure)** do not use the vault — they rely on platform
  transparent data encryption (TDE); see the deployment guide.

## Media encryption (recordings)

Session recordings (audio/video) hold PHI, so they are **encrypted at rest** and
only served — decrypted — through the authenticated `/api/recordings/{id}/media`
endpoint. On the desktop build the key is the unlocked **vault master key** (same
password-derived key as the DB). On server deployments without the vault it falls
back to `MEDIA_ENCRYPTION_KEY`, else `SECRET_KEY`.

```bash
# Server deployments only — dedicated key for recording encryption (else SECRET_KEY)
MEDIA_ENCRYPTION_KEY=<random string>
```

> Recordings created before this feature (plaintext) are still served correctly
> (decryption falls back transparently). Changing the key source makes existing
> ciphertext recordings unreadable.

## Default Values

If you don't create a `.env` file, the app will use these defaults:
- `DB_URL`: `postgresql://postgres:postgres@localhost/theratrack`
- `SECRET_KEY`: `your-secret-key-change-in-production` (⚠️ NOT SECURE - change this!)

## File Location

Place the `.env` file in the `backend/` directory:
```
TheraTrack/
└── backend/
    ├── .env          ← Create this file here
    ├── .env.example
    └── app/
```

## Verification

To verify your `.env` file is being loaded correctly, you can check the FastAPI startup logs. The database connection will be attempted on startup.

## Troubleshooting

**Database connection errors**:
- Verify PostgreSQL is running: `pg_isready` or `psql -U postgres`
- Check username/password are correct
- Ensure database exists: `createdb theratrack`
- Check firewall/network if using remote database

**Secret key issues**:
- Ensure it's at least 32 characters
- No special characters that might break shell parsing (use quotes if needed)
- Restart the server after changing

