"""Chat conversation persistence API.

Stores and retrieves chat conversations so users can resume old chats,
clear chats, and browse their conversation history.
"""

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.dependencies import get_current_user, get_db
from app.db.model.model import ChatConversation, User

router = APIRouter()


# ── Pydantic schemas ──────────────────────────────────────────────────

class ConversationCreate(BaseModel):
    title: str = "Neuer Chat"
    patient_id: int | None = None
    session_id: int | None = None
    messages_json: str = "[]"


class ConversationUpdate(BaseModel):
    title: str | None = None
    messages_json: str | None = None


class ConversationSummary(BaseModel):
    id: int
    title: str
    patient_id: int | None
    session_id: int | None
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


class ConversationDetail(ConversationSummary):
    messages_json: str


# ── Endpoints ─────────────────────────────────────────────────────────

@router.get("/conversations", response_model=list[ConversationSummary])
def list_conversations(
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """List all conversations for the current user, newest first."""
    rows = (
        db.query(ChatConversation)
        .filter(ChatConversation.user_id == user.id)
        .order_by(ChatConversation.updated_at.desc())
        .all()
    )
    return rows


@router.post("/conversations", response_model=ConversationDetail)
def create_conversation(
    body: ConversationCreate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Create a new conversation."""
    conv = ChatConversation(
        user_id=user.id,
        title=body.title,
        patient_id=body.patient_id,
        session_id=body.session_id,
        messages_json=body.messages_json,
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    return conv


@router.get("/conversations/{conversation_id}", response_model=ConversationDetail)
def get_conversation(
    conversation_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Load a single conversation by ID."""
    conv = (
        db.query(ChatConversation)
        .filter(
            ChatConversation.id == conversation_id,
            ChatConversation.user_id == user.id,
        )
        .first()
    )
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conv


@router.put("/conversations/{conversation_id}", response_model=ConversationDetail)
def update_conversation(
    conversation_id: int,
    body: ConversationUpdate,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Update title and/or messages of a conversation."""
    conv = (
        db.query(ChatConversation)
        .filter(
            ChatConversation.id == conversation_id,
            ChatConversation.user_id == user.id,
        )
        .first()
    )
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found")
    if body.title is not None:
        conv.title = body.title
    if body.messages_json is not None:
        conv.messages_json = body.messages_json
    db.commit()
    db.refresh(conv)
    return conv


@router.delete("/conversations/{conversation_id}")
def delete_conversation(
    conversation_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """Delete a conversation."""
    conv = (
        db.query(ChatConversation)
        .filter(
            ChatConversation.id == conversation_id,
            ChatConversation.user_id == user.id,
        )
        .first()
    )
    if not conv:
        raise HTTPException(status_code=404, detail="Conversation not found")
    db.delete(conv)
    db.commit()
    return {"ok": True}
