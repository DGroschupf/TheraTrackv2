import json
import os
import shutil
import tempfile

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse

from app.api.dependencies import get_current_user, oauth2_scheme
from app.db.connection import get_db_session
from app.db.model.model import User
from app.services import backup_service
from app.utils import vault

router = APIRouter(tags=["backup"])

@router.post("/auto-check")
def auto_check_backup(
    current_user: User = Depends(get_current_user)
):
    """
    Checks if a background backup is needed and runs it.
    Requires authentication to ensure it runs only when the app is actively used.
    """
    try:
        backed_up = backup_service.check_and_run_auto_backup()
        return {"status": "ok", "backed_up": backed_up}
    except Exception as e:
        # Don't fail the request if auto-backup fails, just log it
        print(f"Auto-backup failed: {e}")
        return {"status": "error", "backed_up": False}

@router.get("/auto-backups")
def get_auto_backups(
    current_user: User = Depends(get_current_user)
):
    """
    Returns a list of the recent automated backups.
    """
    try:
        backups = backup_service.list_auto_backups()
        return backups
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to list backups: {e}")

@router.post("/restore/{filename}")
def restore_backup(
    filename: str,
    current_user: User = Depends(get_current_user)
):
    """
    Restores the database from a specific auto-backup file.
    """
    try:
        backup_service.restore_auto_backup(filename)
        return {"status": "success", "message": "Backup restored successfully"}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        print(f"Restore failed: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to restore backup: {e}") from e

@router.get("/download-encrypted")
def download_encrypted_db(
    current_user: User = Depends(get_current_user)
):
    """Creates a portable encrypted backup bundle (SQLCipher DB + vault.json)
    and returns it. The bundle — not the bare .db — is what can be restored on
    another device, because the DB key only exists wrapped inside the vault."""
    try:
        file_path = backup_service.create_encrypted_bundle()
        return FileResponse(
            path=file_path,
            filename="theratrack_encrypted_backup.zip",
            media_type="application/zip"
        )
    except (ValueError, FileNotFoundError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to create backup: {e}")


@router.post("/restore-encrypted")
async def restore_encrypted_bundle(
    file: UploadFile = File(...),
    username: str = Form(...),
    password: str = Form(...),
    token: str | None = Depends(oauth2_scheme),
):
    """Restore a bundle produced by ``download-encrypted`` — the way to move a
    complete, still-encrypted TheraTrack to another device.

    On a fresh install (no vault yet) this needs no login: there is nothing to
    protect yet, and the bundle itself is only usable with a matching
    username + password. On an initialised device a logged-in user is required.
    The bundle is verified (password unwraps the key, key opens the DB) before
    any live file is replaced. Afterwards the vault is locked: log in again."""
    if vault.is_initialized():
        with get_db_session() as db:
            get_current_user(token=token, db=db)  # raises 401 if not logged in

    tmp_dir = tempfile.mkdtemp(prefix="theratrack_restore_")
    tmp_path = os.path.join(tmp_dir, "bundle.zip")
    try:
        with open(tmp_path, "wb") as out:
            shutil.copyfileobj(file.file, out)
        info = backup_service.restore_encrypted_bundle(tmp_path, username, password)
        return {"status": "success", "message": "Backup wiederhergestellt", **info}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except RuntimeError as e:  # e.g. SQLCipher driver missing
        raise HTTPException(status_code=500, detail=str(e)) from e
    except Exception as e:
        print(f"Bundle restore failed: {type(e).__name__}")
        raise HTTPException(status_code=500, detail="Failed to restore backup") from e
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@router.get("/export-json")
def export_user_data(
    current_user: User = Depends(get_current_user)
):
    """
    Exports all data for the currently authenticated user as unencrypted JSON.
    """
    with get_db_session() as db:
        data = backup_service.export_user_data_to_json(db, current_user.id)
        return data

@router.post("/import-json")
async def import_user_data(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user)
):
    """
    Imports user data from an uploaded JSON file, replacing the user's current data.
    """
    try:
        content = await file.read()
        data = json.loads(content)

        with get_db_session() as db:
            backup_service.import_user_data_from_json(db, current_user.id, data)

        return {"status": "success", "message": "Daten erfolgreich importiert"}
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Invalid JSON file format.")
    except Exception as e:
        print(f"Import error: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to import data: {e}")
