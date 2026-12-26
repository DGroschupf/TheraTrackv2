# TheraTrack — Encryption & Key Management

TheraTrack stores clinical PHI (session protocols, transcriptions, patient data).
This document describes how that data is protected at rest and how the keys work.

## Desktop / Electron: password-unlocked, zero-knowledge

The local SQLite database is fully encrypted with **SQLCipher**. The encryption
key is derived from the **user's login password** — it is never written to disk,
never read from an environment variable, and only ever exists in the backend
process's memory while a user is logged in.

### Envelope encryption

```
                       ┌── wrapped by KDF(user A password) ──┐
random master key (MK) ┼── wrapped by KDF(user B password) ──┤ → vault.json
   (32 random bytes)   └── wrapped by KDF(recovery code)  ───┘   (ciphertext only)

MK ── (as SQLCipher raw key) ──▶ encrypts the whole DB file
MK ── (as Fernet key)        ──▶ encrypts session recordings
```

- **MK** encrypts everything. It is random, not derived from any password.
- MK is stored only **wrapped** (encrypted) — once per user password and once by
  a recovery code — in `vault.json`. That file contains no plaintext key
  material; losing it is not a plaintext leak, but it is required to unlock.
- PBKDF2-HMAC-SHA256, 600k iterations (OWASP 2023), unique random salt per wrap.

### Flows (see `app/api/auth.py`, `app/utils/vault.py`)

| Endpoint | What it does |
|---|---|
| `POST /api/auth/register` | First-run setup: generate MK, wrap by password + recovery code, build the encrypted DB, return a **one-time recovery code**. |
| `POST /api/auth/login` | Unwrap MK with the password (this *is* auth), open the DB, issue a JWT. |
| `POST /api/auth/users` | Add another user (must be logged in): wrap the shared MK for the new password. |
| `POST /api/auth/logout` | Drop MK from memory and dispose DB connections (re-locks). |
| `POST /api/auth/recover` | Unlock with the recovery code, then set a new password. |
| `GET  /api/auth/needs-setup` / `lock-status` | First-run / locked-state detection for the frontend. |

### Operational rules (must-follow)

1. **Single worker.** MK lives in one process's memory. Run the desktop backend
   as a single uvicorn worker. A multi-worker server would unlock MK in one
   worker only and 423 on the others.
2. **No key in env/code.** `DB_ENCRYPTION_KEY` does not exist anymore. Do not add
   one — it would defeat the zero-knowledge property.
3. **Recovery code is the only backup key.** Lose both password and recovery code
   → data is unrecoverable by design. Show the recovery code at setup and store
   it safely.
4. **Back up `vault.json` with the DB.** It is needed to unlock and is safe to
   store (wrapped ciphertext only). Losing it while keeping the DB = locked out.
   The *Encrypted DB Backup* in Settings therefore produces a ZIP **bundle**
   (`theratrack.db` + `vault.json` + manifest), and that bundle is the only
   form that can be restored on another device: `POST /api/backup/restore-encrypted`
   (or the "Wiederherstellen" option on the first-run screen) verifies that the
   given username + password unwrap the bundled key *and* that the key opens the
   bundled DB before replacing the live files. A bare `.db` copied to another
   install can never be decrypted — that install's vault holds a different MK.
5. **Patient real names are field-encrypted with a key derived from MK**
   (`app/utils/encryption.py`, `v2:` prefix), so they travel with the bundle
   and are revealed only after re-entering the login password
   (`POST /api/patients/{id}/decrypt`). Legacy rows (plaintext written by old
   clients, or tokens under a separate "master password") still decrypt and are
   migrated to `v2` on first read. The plaintext JSON export decrypts names and
   the import re-encrypts them under the local MK, so JSON stays device-independent.
6. **Locked = 423.** Any DB-backed request before login returns HTTP 423; the
   frontend routes that to the unlock screen.

## Installing the SQLCipher driver

The app imports the `sqlcipher3` module; the DB will not open without it (it
fails loud rather than storing plaintext). It is the optional `encryption` extra
in `pyproject.toml`. Install with uv, platform-specific:

- **Linux** (incl. Azure/CI Linux): prebuilt wheel.
  ```bash
  uv sync --extra encryption
  ```
- **macOS** (no prebuilt wheel — builds from source against Homebrew SQLCipher):
  ```bash
  brew install sqlcipher
  C_INCLUDE_PATH="$(brew --prefix sqlcipher)/include" \
  LIBRARY_PATH="$(brew --prefix sqlcipher)/lib" \
  uv sync --extra encryption
  ```
- **Windows**: no `uv sync` path — use `sqlcipher3-wheels` (below), which is what
  the packaged desktop build installs.

All of `sqlcipher3-binary` (Linux), `sqlcipher3` (macOS) and `sqlcipher3-wheels`
expose the same `sqlcipher3` module, so no code change is needed — only the
install differs. Note a plain `uv sync` (without `--extra encryption`) removes the
driver again.

### The packaged desktop build

`scripts/vendor.mjs` installs **`sqlcipher3-wheels`** instead, which publishes
prebuilt wheels with SQLCipher statically linked for macOS arm64 and Windows x64
alike. That removes the Homebrew/compiler requirement from the build machine and
makes the shipped app's encryption identical on both platforms. Verified after
staging with:

```bash
electron/vendor/<target>/python/bin/python3 -c "import sqlcipher3; print('ok')"
```

## Cloud AI provider keys

Azure OpenAI / Google / Anthropic credentials resolve through
`app/services/provider_config.py`, in this order:

1. a row in `ai_provider_credentials`, written by the Settings screen;
2. the environment (`AZURE_OPENAI_*`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`).

The desktop build has no `.env` — an installer is copied to other machines, so a
key baked into it is a key given away — which is why the database is the primary
source there. The row is protected exactly like patient data: SQLCipher on the
desktop, platform TDE on Azure. Server deployments keep using environment
variables and are unaffected.

Rules the API enforces:

- **A stored key is never returned.** `GET /api/ai/providers` and every write
  response carry only `api_key_masked` ("••••3f9a"). There is no read endpoint.
- **Writes are partial.** Omitting `api_key` keeps the stored one, so editing an
  endpoint does not require re-typing the secret; an explicit `""` clears it.
- **Nothing is logged but the provider name** — never the key, not even truncated.
- `POST /api/ai/providers/{provider}/test` makes the smallest real call the
  provider allows, so a wrong key is found in Settings instead of halfway
  through writing a protocol.

## Server / Azure (Postgres): platform TDE

The vault is desktop-only. On Postgres deployments the backend is stateless and
multi-worker, so a password-in-memory key cannot work. There, rely on:

- Azure Database for PostgreSQL **transparent data encryption** (on by default),
- encrypted managed disks for the Chroma store,
- encrypted backups.

## Chroma vector store — encrypted document payloads

The Chroma store (`backend/data/chroma/`) persists the same clinical text as
retrievable chunks (protocol chunks, RAPTOR summaries, wiki text). SQLCipher only
covers the SQLite file, so `app/services/chroma_crypto.py` wraps every Chroma
collection: **`documents` payloads are encrypted with the vault master key on
write and decrypted transparently on read.** Embeddings are computed from the
plaintext *before* the wrapper, so semantic search is unaffected — only the
stored human-readable text is ciphertext. When the vault is locked (server
deployments, tests) it passes through unchanged.

Residual (minor): chunk **metadata** `title`/`source` is still stored plaintext
(used for display/filtering). For protocols these can carry identifiers; encrypt
those fields too if that is in scope. Embeddings themselves are not reversible to
exact text but do leak semantic similarity — standard for local RAG.

## Other follow-ups

- **Patient-name field encryption** (`app/utils/encryption.py`) is now redundant
  on the desktop build because the whole DB is SQLCipher-encrypted. It is kept
  (harmless defense-in-depth) but could be simplified.
- **MSAL / SSO** users have no memorable password to derive a key from, so SSO is
  incompatible with the local vault. Use password login on the desktop build;
  MSAL remains for the Postgres/Azure deployment (which uses TDE, not the vault).
- **Never ship `backend/data/chroma` or `backend/theratrack.db` in an installer.**
  Both hold real patient data on a dev machine. The electron-builder config copies
  only `backend/app/`, and everything writable is created fresh under the per-user
  data directory (see `app/paths.py` and BUILD_DESKTOP.md).
