"""
Script to reset education progress to zero

Usage:
    python -m scripts.reset_progress

This will reset all completed_hours_* fields in the EducationProgress table to 0.0
and invalidate the cache. Useful after data migration.
"""
import os
import sys

from app.db.connection import get_db_session
from app.db.model.model import EducationProgress, User
from app.utils.cache_utils import invalidate_progress_caches

# Add parent directory to path
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def reset_progress():
    """Reset education progress to zero for all users"""
    with get_db_session() as session:
        # Get all users
        users = session.query(User).all()

        if not users:
            print("No users found in database.")
            return

        for user in users:
            progress = session.query(EducationProgress).filter(
                EducationProgress.user_id == user.id
            ).first()

            if not progress:
                progress = EducationProgress(user_id=user.id)
                session.add(progress)

            # Reset all progress fields to 0
            progress.completed_hours_private_therapy = 0.0
            progress.completed_hours_seminars = 0.0
            progress.completed_hours_single_supervision = 0.0
            progress.completed_hours_group_supervision = 0.0
            progress.completed_hours_self_experience = 0.0
            progress.completed_hours_pt1 = 0.0
            progress.completed_hours_pt2 = 0.0

            # Invalidate cache
            invalidate_progress_caches(user.id)

            print(f"Reset progress for user: {user.username} (ID: {user.id})")

        session.commit()
        print("\nProgress reset complete!")
        print("All completed_hours_* fields have been set to 0.0")
        print("Progress will now be calculated only from sessions.")


if __name__ == "__main__":
    reset_progress()

