# ruff: noqa: E501
import json
import os
import shutil
import time
import zipfile
from datetime import datetime
from datetime import time as dt_time
from pathlib import Path
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.db.connection import DB_URL, _sqlite_path
from app.db.model import model
from app.utils import vault
from app.utils.encryption import (
    NameDecryptionError,
    decrypt_name,
    encrypt_name,
    is_v2,
    looks_like_legacy_token,
)

BACKUP_DIR = "data/backups"

# Portable encrypted backup ("bundle"): the SQLCipher DB *and* the vault file.
# The DB alone is useless on another device — its key only exists wrapped by
# the users' passwords inside vault.json — which is exactly why a bare .db
# restored elsewhere could never be decrypted.
BUNDLE_FORMAT = "theratrack-encrypted-bundle"
BUNDLE_VERSION = 1
BUNDLE_DB_MEMBER = "theratrack.db"
BUNDLE_VAULT_MEMBER = "vault.json"
BUNDLE_MANIFEST_MEMBER = "manifest.json"

def check_and_run_auto_backup() -> bool:
    """
    Checks if the last encrypted backup is older than 24 hours.
    If so, creates a new backup. Returns True if a backup was created, False otherwise.
    Only applies to SQLite databases.
    """
    if not DB_URL.startswith("sqlite"):
        return False

    os.makedirs(BACKUP_DIR, exist_ok=True)
    db_path = _sqlite_path(DB_URL)

    if not os.path.exists(db_path):
        return False

    # Find the most recent backup
    backups = [f for f in os.listdir(BACKUP_DIR) if f.startswith("theratrack_auto_") and f.endswith(".db")]

    should_backup = True
    if backups:
        backups.sort()
        latest_backup = backups[-1]
        latest_path = os.path.join(BACKUP_DIR, latest_backup)
        # Check file modification time
        mtime = os.path.getmtime(latest_path)
        if (time.time() - mtime) < 86400:  # 24 hours
            should_backup = False

    if should_backup:
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_filename = f"theratrack_auto_{timestamp}.db"
        backup_path = os.path.join(BACKUP_DIR, backup_filename)
        shutil.copy2(db_path, backup_path)

        # Optional: cleanup older auto backups (keep last 3)
        standard_backups = [f for f in os.listdir(BACKUP_DIR) if f.startswith("theratrack_auto_") and not f.startswith("theratrack_auto_reverted_") and f.endswith(".db")]
        standard_backups.sort()
        if len(standard_backups) > 3:
            for old_backup in standard_backups[:-3]:
                try:
                    os.remove(os.path.join(BACKUP_DIR, old_backup))
                except Exception:
                    pass

        # Cleanup reverted backups older than 1 day
        reverted_backups = [f for f in os.listdir(BACKUP_DIR) if f.startswith("theratrack_auto_reverted_") and f.endswith(".db")]
        now = time.time()
        for old_reverted in reverted_backups:
            filepath = os.path.join(BACKUP_DIR, old_reverted)
            if now - os.path.getmtime(filepath) > 86400:
                try:
                    os.remove(filepath)
                except Exception:
                    pass

        return True

    return False

def get_encrypted_backup_path() -> str:
    """
    Creates a fresh copy of the encrypted DB for manual download and returns its path.
    Only applies to SQLite databases.
    """
    if not DB_URL.startswith("sqlite"):
        raise ValueError("Encrypted DB download is only available for local SQLite deployments.")

    os.makedirs(BACKUP_DIR, exist_ok=True)
    db_path = _sqlite_path(DB_URL)

    if not os.path.exists(db_path):
        raise FileNotFoundError("Database file not found.")

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_filename = f"theratrack_manual_{timestamp}.db"
    backup_path = os.path.join(BACKUP_DIR, backup_filename)
    shutil.copy2(db_path, backup_path)

    return backup_path


def create_encrypted_bundle() -> str:
    """Write a zip with the encrypted DB + vault.json (+ manifest) into
    BACKUP_DIR and return its path. Everything inside stays ciphertext: the
    vault holds only password-wrapped keys, so the bundle is safe to store or
    move to another device. Only for local SQLite deployments."""
    if not DB_URL.startswith("sqlite"):
        raise ValueError("Encrypted DB download is only available for local SQLite deployments.")

    os.makedirs(BACKUP_DIR, exist_ok=True)
    db_path = _sqlite_path(DB_URL)
    vault_file = vault.vault_path()

    if not os.path.exists(db_path):
        raise FileNotFoundError("Database file not found.")
    if not vault_file.exists():
        raise FileNotFoundError("Vault file not found — cannot create a restorable backup.")

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    bundle_path = os.path.join(BACKUP_DIR, f"theratrack_bundle_{timestamp}.zip")
    manifest = {
        "format": BUNDLE_FORMAT,
        "version": BUNDLE_VERSION,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "users": vault.usernames_in_file(vault_file),
    }
    with zipfile.ZipFile(bundle_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.write(db_path, BUNDLE_DB_MEMBER)
        zf.write(vault_file, BUNDLE_VAULT_MEMBER)
        zf.writestr(BUNDLE_MANIFEST_MEMBER, json.dumps(manifest, indent=2))
    return bundle_path


def _probe_bundle_db(db_path: str, master_key: bytes) -> bool:
    from app.db.connection import probe_sqlcipher_key

    return probe_sqlcipher_key(db_path, master_key)


def restore_encrypted_bundle(bundle_path: str, username: str, password: str) -> dict[str, Any]:
    """Replace the live DB + vault with the contents of a bundle.

    The bundle is verified before anything is overwritten: ``password`` must
    unwrap ``username``'s key in the bundled vault, and that key must open the
    bundled SQLCipher file. This guarantees the pair belongs together and that
    the user will be able to log in afterwards. The current files are kept as
    ``*_reverted_*`` copies. Leaves the vault locked — the caller must log in.
    """
    if not DB_URL.startswith("sqlite"):
        raise ValueError("Restore is only supported for local SQLite databases.")

    os.makedirs(BACKUP_DIR, exist_ok=True)
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    staging = Path(BACKUP_DIR) / f"_restore_{timestamp}"
    staging.mkdir(parents=True, exist_ok=False)
    try:
        try:
            zf = zipfile.ZipFile(bundle_path)
        except zipfile.BadZipFile as e:
            raise ValueError("Ungültige Backup-Datei (kein ZIP-Bundle).") from e
        with zf:
            names = set(zf.namelist())
            required = {BUNDLE_DB_MEMBER, BUNDLE_VAULT_MEMBER, BUNDLE_MANIFEST_MEMBER}
            if not required.issubset(names):
                raise ValueError(
                    "Ungültiges Backup-Bundle: Datenbank, vault.json oder Manifest fehlt."
                )
            manifest = json.loads(zf.read(BUNDLE_MANIFEST_MEMBER))
            if manifest.get("format") != BUNDLE_FORMAT or manifest.get("version", 0) > BUNDLE_VERSION:
                raise ValueError("Ungültiges oder unbekanntes Backup-Bundle-Format.")
            for member in required:  # fixed member names → no path traversal
                (staging / member).write_bytes(zf.read(member))

        staged_vault = staging / BUNDLE_VAULT_MEMBER
        staged_db = staging / BUNDLE_DB_MEMBER

        mk = vault.unwrap_from_file(staged_vault, username, password)
        if mk is None:
            raise ValueError("Benutzername oder Passwort passt nicht zu diesem Backup.")
        if not _probe_bundle_db(str(staged_db), mk):
            raise ValueError(
                "Die Datenbank im Backup lässt sich mit dem Schlüssel aus dessen vault.json "
                "nicht öffnen — das Bundle ist beschädigt."
            )

        # Verified. Tear down the live encrypted connections and key, keep
        # copies of the current files, then install the new pair.
        from app.db.connection import reset_engine

        reset_engine()
        vault.lock()

        db_path = _sqlite_path(DB_URL)
        live_vault = vault.vault_path()
        if os.path.exists(db_path):
            shutil.copy2(db_path, os.path.join(BACKUP_DIR, f"theratrack_auto_reverted_{timestamp}.db"))
        if live_vault.exists():
            shutil.copy2(live_vault, os.path.join(BACKUP_DIR, f"vault_reverted_{timestamp}.json"))

        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        live_vault.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(staged_db, db_path)
        shutil.copy2(staged_vault, live_vault)
        try:
            os.chmod(live_vault, 0o600)
        except OSError:
            pass
        return {"users": vault.usernames_in_file(live_vault), "created_at": manifest.get("created_at")}
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def list_auto_backups() -> list[dict[str, Any]]:
    """Returns a list of available automated backups sorted by date (newest first)."""
    if not os.path.exists(BACKUP_DIR):
        return []

    backups = []
    for f in os.listdir(BACKUP_DIR):
        if f.startswith("theratrack_auto_") and f.endswith(".db"):
            filepath = os.path.join(BACKUP_DIR, f)
            size = os.path.getsize(filepath)

            # Extract timestamp from filename
            try:
                if "reverted" in f:
                    date_str = f.replace("theratrack_auto_reverted_", "").replace(".db", "")
                else:
                    date_str = f.replace("theratrack_auto_", "").replace(".db", "")
                dt = datetime.strptime(date_str, "%Y%m%d_%H%M%S")
                timestamp = dt.isoformat()
            except ValueError:
                # Fallback to file modified time if filename doesn't match expected format
                mtime = os.path.getmtime(filepath)
                timestamp = datetime.fromtimestamp(mtime).isoformat()

            backups.append({
                "filename": f,
                "timestamp": timestamp,
                "size_bytes": size
            })

    # Sort newest first
    backups.sort(key=lambda x: x["timestamp"], reverse=True)
    return backups


def restore_auto_backup(filename: str) -> bool:
    """
    Restores the SQLite database from a specific auto-backup file.
    DANGER: This overwrites the current database file.
    """
    from app.db.connection import DB_URL, _sqlite_path, reset_engine

    if not DB_URL.startswith("sqlite"):
        raise ValueError("Restore is only supported for local SQLite databases.")

    backup_path = os.path.join(BACKUP_DIR, filename)
    if not os.path.exists(backup_path):
        raise ValueError(f"Backup file {filename} not found.")

    if not filename.startswith("theratrack_auto_") or not filename.endswith(".db"):
        raise ValueError("Invalid backup filename.")

    db_path = _sqlite_path(DB_URL)

    # Drop all active database connections before copying/overwriting
    reset_engine()

    # Create a reverted backup of the current database before overwriting
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    reverted_filename = f"theratrack_auto_reverted_{timestamp}.db"
    reverted_path = os.path.join(BACKUP_DIR, reverted_filename)
    if os.path.exists(db_path):
        shutil.copy2(db_path, reverted_path)

    # Overwrite the active database file with the backup
    shutil.copy2(backup_path, db_path)
    return True


def export_user_data_to_json(db: Session, user_id: int) -> dict[str, Any]:
    """
    Exports all data for the given user into a JSON-serializable dictionary.
    """
    def serialize_row(row):
        d = {}
        for column in row.__table__.columns:
            val = getattr(row, column.name)
            if isinstance(val, datetime):
                d[column.name] = val.isoformat()
            elif hasattr(val, "isoformat"):  # Date, Time
                d[column.name] = val.isoformat()
            else:
                d[column.name] = val
        return d

    data = {}

    # 1. Base User config
    data["users"] = [serialize_row(u) for u in db.scalars(select(model.User).where(model.User.id == user_id)).all()]
    data["education_settings"] = [serialize_row(u) for u in db.scalars(select(model.EducationSettings).where(model.EducationSettings.user_id == user_id)).all()]
    data["education_progress"] = [serialize_row(u) for u in db.scalars(select(model.EducationProgress).where(model.EducationProgress.user_id == user_id)).all()]
    data["education_jobs"] = [serialize_row(u) for u in db.scalars(select(model.EducationJob).where(model.EducationJob.user_id == user_id)).all()]
    data["tax_settings"] = [serialize_row(u) for u in db.scalars(select(model.TaxSettings).where(model.TaxSettings.user_id == user_id)).all()]
    data["config_user_settings"] = [serialize_row(u) for u in db.scalars(select(model.ConfigUserSettings).where(model.ConfigUserSettings.user_id == user_id)).all()]
    data["private_expenses_monthly"] = [serialize_row(u) for u in db.scalars(select(model.PrivateExpensesMonthly).where(model.PrivateExpensesMonthly.user_id == user_id)).all()]
    data["sidejobs"] = [serialize_row(u) for u in db.scalars(select(model.Sidejob).where(model.Sidejob.user_id == user_id)).all()]
    data["credits"] = [serialize_row(u) for u in db.scalars(select(model.Credit).where(model.Credit.user_id == user_id)).all()]
    data["user_income"] = [serialize_row(u) for u in db.scalars(select(model.UserIncome).where(model.UserIncome.user_id == user_id)).all()]
    data["supervisors"] = [serialize_row(u) for u in db.scalars(select(model.Supervisor).where(model.Supervisor.user_id == user_id)).all()]
    data["llm_usage_records"] = [serialize_row(u) for u in db.scalars(select(model.LLMUsageRecord).where(model.LLMUsageRecord.user_id == user_id)).all()]
    data["llm_usage_limits"] = [serialize_row(u) for u in db.scalars(select(model.LLMUsageLimit).where(model.LLMUsageLimit.user_id == user_id)).all()]

    # 2. Patients & related
    data["patients"] = [serialize_row(u) for u in db.scalars(select(model.Patient).where(model.Patient.user_id == user_id)).all()]
    data["pseudonym_mappings"] = [serialize_row(u) for u in db.scalars(
        select(model.PseudonymMapping).join(model.Patient).where(model.Patient.user_id == user_id)
    ).all()]
    # This export is explicitly plaintext ("Klartext") and device-independent:
    # real names are stored encrypted under *this* device's vault key, which a
    # different install cannot decrypt, so export them decrypted and let the
    # import re-encrypt under the local key.
    for mapping in data["pseudonym_mappings"]:
        stored = mapping.get("patient_name_encrypted")
        if is_v2(stored):
            try:
                mapping["patient_name_encrypted"] = decrypt_name(stored)
            except NameDecryptionError:
                pass  # keep ciphertext rather than fail the whole export
    data["patient_antraege"] = [serialize_row(u) for u in db.scalars(select(model.PatientAntrag).where(model.PatientAntrag.user_id == user_id)).all()]
    data["patient_berichte"] = [serialize_row(u) for u in db.scalars(select(model.PatientBericht).where(model.PatientBericht.user_id == user_id)).all()]
    data["diagnosen"] = [serialize_row(u) for u in db.scalars(select(model.Diagnose).where(model.Diagnose.user_id == user_id)).all()]
    data["patient_summaries"] = [serialize_row(u) for u in db.scalars(select(model.PatientSummary).where(model.PatientSummary.user_id == user_id)).all()]

    # 3. Sessions & related
    data["session_series"] = [serialize_row(u) for u in db.scalars(select(model.SessionSeries).where(model.SessionSeries.user_id == user_id)).all()]
    data["planned_sessions"] = [serialize_row(u) for u in db.scalars(select(model.PlannedSession).where(model.PlannedSession.user_id == user_id)).all()]
    data["session_logs"] = [serialize_row(u) for u in db.scalars(select(model.SessionLog).where(model.SessionLog.user_id == user_id)).all()]
    data["session_patients"] = [serialize_row(u) for u in db.scalars(
        select(model.SessionPatient).join(model.SessionLog).where(model.SessionLog.user_id == user_id)
    ).all()]
    data["session_protocols"] = [serialize_row(u) for u in db.scalars(select(model.SessionProtocol).where(model.SessionProtocol.user_id == user_id)).all()]
    data["protocol_attachments"] = [serialize_row(u) for u in db.scalars(
        select(model.ProtocolAttachment).join(model.SessionProtocol).where(model.SessionProtocol.user_id == user_id)
    ).all()]
    data["session_recordings"] = [serialize_row(u) for u in db.scalars(select(model.SessionRecording).where(model.SessionRecording.user_id == user_id)).all()]
    data["highlights"] = [serialize_row(u) for u in db.scalars(select(model.Highlight).where(model.Highlight.user_id == user_id)).all()]
    data["supervision_todos"] = [serialize_row(u) for u in db.scalars(select(model.SupervisionTodo).where(model.SupervisionTodo.user_id == user_id)).all()]

    # 4. Other user features
    data["wiki_documents"] = [serialize_row(u) for u in db.scalars(select(model.WikiDocument).where(model.WikiDocument.user_id == user_id)).all()]
    data["chat_conversations"] = [serialize_row(u) for u in db.scalars(select(model.ChatConversation).where(model.ChatConversation.user_id == user_id)).all()]

    return data

def _delete_user_data(db: Session, user_id: int) -> None:
    # Deleting in reverse topological order (respecting foreign keys)
    # Using raw delete where statements to avoid fetching everything to memory

    # 1. Deepest linked tables
    db.execute(
        delete(model.ProtocolAttachment).where(
            model.ProtocolAttachment.protocol_id.in_(
                select(model.SessionProtocol.id).where(
                    model.SessionProtocol.user_id == user_id
                )
            )
        )
    )
    db.execute(
        delete(model.SessionPatient).where(
            model.SessionPatient.session_id.in_(
                select(model.SessionLog.id).where(
                    model.SessionLog.user_id == user_id
                )
            )
        )
    )

    # 2. Session related
    db.execute(delete(model.Highlight).where(model.Highlight.user_id == user_id))
    db.execute(
        delete(model.SupervisionTodo).where(model.SupervisionTodo.user_id == user_id)
    )
    db.execute(
        delete(model.SessionRecording).where(model.SessionRecording.user_id == user_id)
    )
    db.execute(
        delete(model.SessionProtocol).where(model.SessionProtocol.user_id == user_id)
    )
    db.execute(delete(model.SessionLog).where(model.SessionLog.user_id == user_id))
    db.execute(
        delete(model.SessionSeries).where(model.SessionSeries.user_id == user_id)
    )
    db.execute(
        delete(model.PlannedSession).where(model.PlannedSession.user_id == user_id)
    )

    # 3. Patient related
    db.execute(
        delete(model.PatientSummary).where(model.PatientSummary.user_id == user_id)
    )
    db.execute(delete(model.Diagnose).where(model.Diagnose.user_id == user_id))
    db.execute(
        delete(model.PatientBericht).where(model.PatientBericht.user_id == user_id)
    )
    db.execute(
        delete(model.PatientAntrag).where(model.PatientAntrag.user_id == user_id)
    )

    mapping_ids = db.scalars(
        select(model.Patient.pseudonym_mapping_id)
        .where(model.Patient.user_id == user_id)
        .where(model.Patient.pseudonym_mapping_id.isnot(None))
    ).all()

    db.execute(delete(model.Patient).where(model.Patient.user_id == user_id))

    if mapping_ids:
        db.execute(
            delete(model.PseudonymMapping).where(
                model.PseudonymMapping.id.in_(mapping_ids)
            )
        )

    # 4. Independent user records
    db.execute(delete(model.WikiDocument).where(model.WikiDocument.user_id == user_id))
    db.execute(
        delete(model.ChatConversation).where(model.ChatConversation.user_id == user_id)
    )
    db.execute(delete(model.EducationJob).where(model.EducationJob.user_id == user_id))
    db.execute(
        delete(model.ConfigUserSettings).where(
            model.ConfigUserSettings.user_id == user_id
        )
    )
    db.execute(delete(model.TaxSettings).where(model.TaxSettings.user_id == user_id))
    db.execute(
        delete(model.PrivateExpensesMonthly).where(
            model.PrivateExpensesMonthly.user_id == user_id
        )
    )
    db.execute(delete(model.Sidejob).where(model.Sidejob.user_id == user_id))
    db.execute(delete(model.Credit).where(model.Credit.user_id == user_id))
    db.execute(delete(model.UserIncome).where(model.UserIncome.user_id == user_id))
    db.execute(
        delete(model.EducationProgress).where(
            model.EducationProgress.user_id == user_id
        )
    )
    db.execute(
        delete(model.EducationSettings).where(
            model.EducationSettings.user_id == user_id
        )
    )
    db.execute(delete(model.Supervisor).where(model.Supervisor.user_id == user_id))
    db.execute(
        delete(model.LLMUsageRecord).where(model.LLMUsageRecord.user_id == user_id)
    )
    db.execute(
        delete(model.LLMUsageLimit).where(model.LLMUsageLimit.user_id == user_id)
    )

    # Intentionally skipping deleting model.User because the user is currently
    # logged in, and we want to preserve their base identity (which contains
    # passwords/keys).
    # The JSON import will just update the user row if needed.

def _parse_column_value(col: Any, v: Any) -> Any:  # noqa: ANN401
    """Parses date/time strings into python objects based on column type."""
    if not isinstance(v, str):
        return v

    if isinstance(col.type, model.DateTime):
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00"))
        except ValueError:
            pass
    elif isinstance(col.type, model.Date):
        try:
            return datetime.fromisoformat(v.replace("Z", "+00:00")).date()
        except ValueError:
            pass
    elif isinstance(col.type, model.Time):
        try:
            return dt_time.fromisoformat(v)
        except ValueError:
            pass

    return v

def _deserialize(cls: Any, items: list[dict[str, Any]]) -> list[Any]:  # noqa: ANN401
    """Helper to reconstruct objects handling dates."""
    objects = []
    for item in items:
        kwargs = {}
        for k, v in item.items():
            if v is not None and k in cls.__table__.columns:
                kwargs[k] = _parse_column_value(cls.__table__.columns[k], v)
        objects.append(cls(**kwargs))
    return objects

_MODEL_IMPORT_ORDER = [
    # Base features
    (model.EducationSettings, "education_settings"),
    (model.EducationProgress, "education_progress"),
    (model.EducationJob, "education_jobs"),
    (model.TaxSettings, "tax_settings"),
    (model.ConfigUserSettings, "config_user_settings"),
    (model.PrivateExpensesMonthly, "private_expenses_monthly"),
    (model.Sidejob, "sidejobs"),
    (model.Credit, "credits"),
    (model.UserIncome, "user_income"),
    (model.Supervisor, "supervisors"),
    (model.LLMUsageRecord, "llm_usage_records"),
    (model.LLMUsageLimit, "llm_usage_limits"),
    # Patient related
    (model.PseudonymMapping, "pseudonym_mappings"),
    (model.Patient, "patients"),
    (model.PatientAntrag, "patient_antraege"),
    (model.PatientBericht, "patient_berichte"),
    (model.Diagnose, "diagnosen"),
    (model.PatientSummary, "patient_summaries"),
    # Sessions
    (model.SessionSeries, "session_series"),
    (model.PlannedSession, "planned_sessions"),
    (model.SessionLog, "session_logs"),
    (model.SessionPatient, "session_patients"),
    (model.SessionProtocol, "session_protocols"),
    (model.ProtocolAttachment, "protocol_attachments"),
    (model.SessionRecording, "session_recordings"),
    (model.Highlight, "highlights"),
    (model.SupervisionTodo, "supervision_todos"),
    # Other
    (model.WikiDocument, "wiki_documents"),
    (model.ChatConversation, "chat_conversations"),
]

def _reencrypt_patient_names(mappings: list[dict[str, Any]]) -> None:
    """Encrypt plaintext real names from a JSON export under the local vault
    key. Already-current (v2) values and legacy password-derived tokens are
    left alone (the latter are still readable via the legacy master password)."""
    for mapping in mappings:
        stored = mapping.get("patient_name_encrypted")
        if not stored or is_v2(stored) or looks_like_legacy_token(stored):
            continue
        mapping["patient_name_encrypted"] = encrypt_name(stored)


def import_user_data_from_json(db: Session, user_id: int, data: dict[str, Any]) -> None:
    """
    Imports user data from a JSON dict. Clears existing data first.
    """
    # 1. Clear existing data
    _delete_user_data(db, user_id)
    db.flush()

    # 2. Restore in topological order
    # Users (update existing instead of inserting)
    if "users" in data and len(data["users"]) > 0:
        user_data = data["users"][0]
        # Remove primary key and auth critical fields that shouldn't change
        for k in ["id", "hashed_password", "master_encryption_hash"]:
            user_data.pop(k, None)
        # Exported values are JSON (dates as ISO strings); coerce them like every
        # other table, otherwise SQLite rejects the datetime columns.
        user_cols = model.User.__table__.columns
        user_data = {
            k: _parse_column_value(user_cols[k], v)
            for k, v in user_data.items()
            if k in user_cols
        }
        if user_data:
            db.query(model.User).filter(model.User.id == user_id).update(user_data)

    db.flush()

    for cls, key in _MODEL_IMPORT_ORDER:
        if key in data and data[key]:
            if key == "pseudonym_mappings":
                _reencrypt_patient_names(data[key])
            objs = _deserialize(cls, data[key])
            db.bulk_save_objects(objs)
            db.flush()

    db.commit()
