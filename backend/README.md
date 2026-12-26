# TheraTrack Backend

FastAPI backend for TheraTrack. Managed with [uv](https://docs.astral.sh/uv/);
**`pyproject.toml` is the single source of dependencies** — do not hand-edit
`requirements.txt` (it is generated for Azure/Oryx, see below).

## Setup

```bash
# install uv once: https://docs.astral.sh/uv/getting-started/installation/
cd backend
uv sync                 # create .venv and install all dependencies + dev group
```

Run the app / tests via uv (no need to activate the venv):

```bash
uv run uvicorn app.main:app --reload      # dev server (single worker)
uv run pytest                              # tests
```

## Managing dependencies

```bash
uv add <package>                 # add a runtime dependency (edits pyproject.toml)
uv add --group dev <package>     # add a dev-only dependency
uv remove <package>              # remove one
uv lock                          # refresh uv.lock
```

## Database encryption (desktop build)

The SQLite database is encrypted with SQLCipher, unlocked by the user's login
password — see [`SECURITY.md`](SECURITY.md) and [`ENV_SETUP.md`](ENV_SETUP.md).
The driver is an **optional** extra (`encryption`) because it is platform-specific
and Postgres/Azure deployments do not need it:

```bash
# Linux (prebuilt wheel):
uv sync --extra encryption

# macOS (builds from source against Homebrew's SQLCipher):
brew install sqlcipher
C_INCLUDE_PATH="$(brew --prefix sqlcipher)/include" \
LIBRARY_PATH="$(brew --prefix sqlcipher)/lib" \
uv sync --extra encryption
```

## Azure / Oryx deployment

Azure App Service (Oryx) installs from `requirements.txt`, which does not speak
uv. That file is **generated from `pyproject.toml`** — regenerate it after any
dependency change:

```bash
uv export --no-hashes --no-emit-project --format requirements-txt -o requirements.txt
```
