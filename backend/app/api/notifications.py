"""Polling endpoint for background-task notifications (see services/notifications.py)."""

from fastapi import APIRouter, Depends, Query

from app.api.dependencies import get_current_user
from app.db.model.model import User
from app.services import notifications as notif

router = APIRouter()


@router.get("")
def poll_notifications(
    since: int = Query(0, ge=0, description="Last event id the client has seen"),
    current_user: User = Depends(get_current_user),
):
    """Return this user's events newer than `since`, plus the cursor to poll next.

    The cursor is the global latest id (not just this user's) so a single-user
    client advances past events it will never receive and never re-scans them.
    """
    events = notif.since(current_user.id, since)
    return {"events": events, "cursor": notif.latest_id()}
