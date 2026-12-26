import asyncio
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import OAuth2PasswordRequestForm
from jose import jwt
from pydantic import BaseModel, EmailStr
from sqlalchemy.orm import Session

from app.api.dependencies import ALGORITHM, SECRET_KEY, get_current_user, get_db
from app.api.wiki import resume_stuck_wiki_uploads
from app.db.connection import get_db_session, reset_engine
from app.db.database import ensure_db_ready
from app.services.patient_summary_service import resume_stuck_summaries
from app.db.model.model import (
    ConfigUserSettings,
    EducationProgress,
    EducationSettings,
    TaxSettings,
    User,
)
from app.utils import vault
from app.utils.auth import hash_password, verify_password

router = APIRouter()

ACCESS_TOKEN_EXPIRE_MINUTES = 30 * 24 * 60  # 30 days


import secrets
import string


def _provision_user(db, username: str, email: str, hashed_pwd: str) -> User:
    """Create a User row plus its default education progress/settings."""
    user = User(username=username, email=email, hashed_password=hashed_pwd)
    db.add(user)
    db.commit()
    db.refresh(user)
    db.add(EducationProgress(user_id=user.id))
    db.add(EducationSettings(user_id=user.id))
    db.commit()
    db.refresh(user)
    return user


class UserRegister(BaseModel):
    username: str
    email: EmailStr
    password: str


class SetupResponse(BaseModel):
    access_token: str
    token_type: str
    user: "UserResponse"
    recovery_code: str


class RecoverRequest(BaseModel):
    username: str
    recovery_code: str
    new_password: str

class MsalRegister(BaseModel):
    token: str
    username: str


class UserResponse(BaseModel):
    id: int
    username: str
    email: str

    class Config:
        from_attributes = True

class ConfigSettingsUpdate(BaseModel):
    hourly_rate_private_therapy: float | None = None
    hourly_rate_supervision: float | None = None
    income_after_education: float | None = None
    therapy_modality: str | None = None


class Token(BaseModel):
    access_token: str
    token_type: str
    user: UserResponse


def create_access_token(data: dict, expires_delta: timedelta = None):
    """Create JWT access token"""
    to_encode = data.copy()
    if expires_delta:
        expire = datetime.utcnow() + expires_delta
    else:
        expire = datetime.utcnow() + timedelta(minutes=15)
    to_encode.update({"exp": expire})
    # Ensure 'sub' is a string (jose library requirement)
    if "sub" in to_encode:
        to_encode["sub"] = str(to_encode["sub"])
    encoded_jwt = jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)
    return encoded_jwt


@router.post("/register", response_model=SetupResponse)
async def register(user_data: UserRegister):
    """First-run setup: create the encryption vault and the first user.

    The password initialises the vault — it derives the key that unlocks the
    encrypted database. A one-time recovery code is returned; it is the only way
    back in if the password is lost, so it must be shown to the user once and
    stored safely. To add further users afterwards, use POST /users while logged
    in (their passwords each get their own wrap of the shared key)."""
    if vault.is_initialized():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Already set up. Log in, then use /users to add another user.",
        )

    # Create the vault (generates the master key, unlocks it) BEFORE any DB
    # access — the encrypted DB cannot be opened until the vault is unlocked.
    recovery_code = vault.setup(user_data.username, user_data.password)
    try:
        ensure_db_ready()  # build the encrypted schema + seed reference data
        with get_db_session() as db:
            user = _provision_user(
                db, user_data.username, user_data.email, hash_password(user_data.password)
            )
            user_out = UserResponse.model_validate(user)
    except Exception:
        # setup failed after vault creation — relock so a retry starts clean
        vault.lock()
        raise

    access_token = create_access_token(
        data={"sub": user_out.id}, expires_delta=timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    )
    return {
        "access_token": access_token,
        "token_type": "bearer",
        "user": user_out,
        "recovery_code": recovery_code,
    }


@router.post("/users", response_model=UserResponse)
async def add_user(
    user_data: UserRegister,
    current_user: User = Depends(get_current_user),
):
    """Add another user to the shared encrypted database. Requires an unlocked
    session (an existing logged-in user), because the shared master key must be
    in memory to wrap it for the new user's password."""
    if not vault.is_unlocked():
        raise HTTPException(status_code=status.HTTP_423_LOCKED, detail="Vault is locked")
    with get_db_session() as db:
        existing = db.query(User).filter(
            (User.username == user_data.username) | (User.email == user_data.email)
        ).first()
        if existing:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Username or email already registered",
            )
        # Wrap the shared master key for the new password first; if that fails we
        # do not create an orphan user row.
        vault.add_user(user_data.username, user_data.password)
        user = _provision_user(
            db, user_data.username, user_data.email, hash_password(user_data.password)
        )
        return UserResponse.model_validate(user)


@router.post("/register-msal", response_model=UserResponse)
async def register_msal(data: MsalRegister, db: Session = Depends(get_db)):
    """Register a new user authenticated via MSAL"""
    # 1. Verify Token and get Email
    try:
        # Re-verify token (same logic as dependencies.py)
        # PRODUCTION WARNING: Enable signature verification!
        payload = jwt.get_unverified_claims(data.token)
        email = payload.get("preferred_username") or payload.get("email")

        if not email:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Token does not contain email"
            )

    except (jwt.JWTError, ValueError, TypeError):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid token"
        )

    # 2. Check if user exists
    existing_user = db.query(User).filter(
        (User.username == data.username) | (User.email == email)
    ).first()

    if existing_user:
        if existing_user.email == email:
             raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="User with this email already exists" # Should have logged in
            )
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Username already taken"
            )

    # 3. Create User with Random Password (since they use SSO)
    # Generate a strong random password
    alphabet = string.ascii_letters + string.digits + string.punctuation
    random_password = ''.join(secrets.choice(alphabet) for i in range(32))

    hashed_pwd = hash_password(random_password)

    user = User(
        username=data.username,
        email=email,
        hashed_password=hashed_pwd
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    # 4. Initialize Settings
    progress = EducationProgress(user_id=user.id)
    settings = EducationSettings(user_id=user.id)
    db.add(progress)
    db.add(settings)
    db.commit()

    return UserResponse.model_validate(user)


@router.post("/login", response_model=Token)
async def login(form_data: OAuth2PasswordRequestForm = Depends()):
    """Login: unlock the vault with the password, then issue a token.

    Unlocking the vault (decrypting the shared master key with the password) IS
    the authentication step — a wrong password cannot unwrap the key. The stored
    password hash is still verified as a second check."""
    invalid = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Incorrect username or password",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if not vault.is_initialized():
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Not set up yet")

    if not vault.unlock(form_data.username, form_data.password):
        raise invalid

    # Vault unlocked → the encrypted DB can now be opened. Ensure schema exists
    # (first login after a restart), then verify the user + hash.
    ensure_db_ready()
    asyncio.create_task(resume_stuck_summaries())
    asyncio.create_task(resume_stuck_wiki_uploads())
    with get_db_session() as db:
        user = db.query(User).filter(User.username == form_data.username).first()
        if not user or not verify_password(form_data.password, user.hashed_password):
            vault.lock()
            reset_engine()
            raise invalid
        user_out = UserResponse.model_validate(user)

    access_token = create_access_token(
        data={"sub": user_out.id}, expires_delta=timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    )
    return {"access_token": access_token, "token_type": "bearer", "user": user_out}


@router.post("/logout")
async def logout(current_user: User = Depends(get_current_user)):
    """Lock the vault: drop the master key from memory and tear down the
    encrypted DB connections. After this the DB is unreadable until the next
    login. (JWTs remain valid until expiry, but every DB-backed request returns
    423 while locked.)"""
    vault.lock()
    reset_engine()
    return {"message": "locked"}


@router.post("/recover", response_model=Token)
async def recover(data: RecoverRequest):
    """Regain access with the recovery code when the password is forgotten:
    unlock with the code, set a new password for the user, then log in."""
    if not vault.unlock_with_recovery(data.recovery_code):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid recovery code")
    vault.set_password(data.username, data.new_password)
    ensure_db_ready()
    asyncio.create_task(resume_stuck_summaries())
    asyncio.create_task(resume_stuck_wiki_uploads())
    with get_db_session() as db:
        user = db.query(User).filter(User.username == data.username).first()
        if not user:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown user")
        user.hashed_password = hash_password(data.new_password)
        db.commit()
        db.refresh(user)
        user_out = UserResponse.model_validate(user)

    access_token = create_access_token(
        data={"sub": user_out.id}, expires_delta=timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    )
    return {"access_token": access_token, "token_type": "bearer", "user": user_out}


@router.get("/me", response_model=UserResponse)
async def get_current_user_info(current_user: User = Depends(get_current_user)):
    """Get current user information"""
    return UserResponse.model_validate(current_user)

@router.get("/me/settings")
async def get_user_settings(current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    settings = db.query(ConfigUserSettings).filter(ConfigUserSettings.user_id == current_user.id).first()
    if not settings:
        return {
            "hourly_rate_private_therapy": 100.0,
            "hourly_rate_supervision": 100.0,
            "income_after_education": 4000.0,
            "therapy_modality": "VT"
        }
    return {
        "hourly_rate_private_therapy": settings.hourly_rate_private_therapy,
        "hourly_rate_supervision": settings.hourly_rate_supervision,
        "income_after_education": settings.income_after_education,
        "therapy_modality": settings.therapy_modality
    }

@router.put("/me/settings")
async def update_user_settings(update_data: ConfigSettingsUpdate, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    settings = db.query(ConfigUserSettings).filter(ConfigUserSettings.user_id == current_user.id).first()
    if not settings:
        tax_settings = db.query(TaxSettings).filter(TaxSettings.user_id == current_user.id).first()
        if not tax_settings:
            tax_settings = TaxSettings(user_id=current_user.id)
            db.add(tax_settings)
            db.flush()
        settings = ConfigUserSettings(
            user_id=current_user.id,
            hourly_rate_private_therapy=100.0,
            hourly_rate_supervision=100.0,
            income_after_education=4000.0,
            tax_settings_id=tax_settings.id,
            therapy_modality="VT"
        )
        db.add(settings)

    update_dict = update_data.dict(exclude_unset=True)
    for k, v in update_dict.items():
        setattr(settings, k, v)
    db.commit()

    return {"message": "Settings updated"}

@router.get("/needs-setup")
async def needs_setup():
    """Returns true before first-run setup. Checks the vault (which exists before
    the DB can be opened), not the users table."""
    return {"needs_setup": not vault.is_initialized()}


@router.get("/lock-status")
async def lock_status():
    """Whether the DB is currently unlocked — lets the frontend decide between
    the login screen and the app after a backend restart."""
    return {"initialized": vault.is_initialized(), "unlocked": vault.is_unlocked()}

