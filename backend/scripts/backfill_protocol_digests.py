"""Warm the per-protocol digest cache for protocols that predate the digest layer.

Optional: a missing digest is generated on demand the first time a patient
summary is built. Running this up front just moves that cost out of the request
path, so existing patients get a good summary immediately instead of after one
slow rebuild.

Idempotent and resumable — it only touches protocols whose digest is missing or
stale (digest_version != version), so an interrupted run can simply be repeated.

Usage:
    python -m scripts.backfill_protocol_digests --dry-run
    python -m scripts.backfill_protocol_digests --patient 1
    python -m scripts.backfill_protocol_digests
    python -m scripts.backfill_protocol_digests --force --rebuild-summaries
"""

import argparse
import asyncio
import sys
import time

from app.db.connection import DB_URL
from app.db.model.model import (
    Patient,
    SessionLog,
    SessionPatient,
    SessionProtocol,
)
from app.services.patient_summary_service import (
    _make_digest,
    clean_text,
    rebuild_patient_summary,
)


def _open_session():
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    connect_args = {"check_same_thread": False} if DB_URL.startswith("sqlite") else {}
    engine = create_engine(DB_URL, connect_args=connect_args)
    return sessionmaker(bind=engine)(), engine


def _protocols_for(db, patient_id: int | None):
    q = db.query(SessionProtocol).join(SessionLog)
    if patient_id is not None:
        session_ids = [
            r[0] for r in db.query(SessionPatient.session_id).filter(
                SessionPatient.patient_id == patient_id
            ).all()
        ]
        if not session_ids:
            return []
        q = q.filter(SessionProtocol.session_id.in_(session_ids))
    return q.order_by(SessionLog.date.asc()).all()


def _needs_digest(p, force: bool) -> bool:
    if not clean_text(p.protocol_text or ""):
        return False
    if force:
        return True
    return not p.digest_text or p.digest_version != (p.version or 1)


async def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--patient", type=int, help="only this patient id")
    ap.add_argument("--limit", type=int, help="stop after N protocols")
    ap.add_argument("--force", action="store_true", help="regenerate digests that are already current")
    ap.add_argument("--dry-run", action="store_true", help="list what would be done, call no model")
    ap.add_argument("--rebuild-summaries", action="store_true",
                    help="after digesting, refold each affected patient's summary")
    args = ap.parse_args()

    db, engine = _open_session()
    try:
        protocols = _protocols_for(db, args.patient)
        todo = [p for p in protocols if _needs_digest(p, args.force)]
        if args.limit:
            todo = todo[: args.limit]

        skipped = len(protocols) - len(todo)
        print(f"{len(protocols)} protocol(s) in scope — {len(todo)} to digest, {skipped} skipped (current or empty)")

        if args.dry_run:
            for p in todo:
                words = len(clean_text(p.protocol_text or "").split())
                date = str(p.session.date) if p.session and p.session.date else "?"
                print(f"  would digest P{p.id} ({date}, {words} words)")
            return 0

        failed = 0
        started = time.monotonic()
        for i, p in enumerate(todo, 1):
            date = str(p.session.date) if p.session and p.session.date else "?"
            try:
                t0 = time.monotonic()
                digest = await _make_digest(p)
                if not digest.strip():
                    print(f"  [{i}/{len(todo)}] P{p.id} ({date}): empty digest, skipped")
                    failed += 1
                    continue
                p.digest_text = digest
                p.digest_version = p.version or 1
                db.commit()
                print(f"  [{i}/{len(todo)}] P{p.id} ({date}): {len(digest)} chars in {time.monotonic() - t0:.1f}s")
            except Exception as exc:
                # One bad protocol must not abort the other 42 — rerun picks it up.
                db.rollback()
                failed += 1
                print(f"  [{i}/{len(todo)}] P{p.id} ({date}): FAILED — {exc}")

        print(f"done in {time.monotonic() - started:.0f}s — {len(todo) - failed} digested, {failed} failed")

        if args.rebuild_summaries:
            if args.patient is not None:
                patient_ids = [args.patient]
            else:
                patient_ids = [r[0] for r in db.query(Patient.id).order_by(Patient.id).all()]
            for pid in patient_ids:
                print(f"  refolding summary for patient {pid}…")
                await rebuild_patient_summary(pid, True)

        return 1 if failed else 0
    finally:
        db.close()
        engine.dispose()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
