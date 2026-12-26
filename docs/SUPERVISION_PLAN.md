# Supervision & Session-Prep — Design & Implementation Plan

Status: **implemented** (audio-only; video deferred). Branch: `claude/supervision-supervisors-prep`.

## Implementation status
- **Phase 1 — Supervisors + cost** ✅ `Supervisor` model, `/api/supervisors` CRUD,
  `supervisor_id` on sessions, finance uses the supervisor's rate, supervisor
  dropdown with live cost on the Übersicht tab, `SupervisorManager` page.
- **Phase 2 — Session Workspace + tabs** ✅ `SessionWorkspace` with
  Übersicht/Vorbereitung/Sitzung/Protokoll, shared by therapy & supervision.
- **Phase 3 — Preparation board** ✅ `PreparationBoard` two-pane; `/api/supervision/prep`
  (therapy: full history; supervision: delta since each patient's last supervision).
- **Phase 4 — Highlights + todos** ✅ `Highlight` + `SupervisionTodo` models + CRUD;
  audio timestamp marking, protocol text-selection marking, reorderable script, agenda.
- **Phase 5 — Live session + Finish→summary** ✅ `LiveSession` audio capture (reuses
  the recording pipeline), read-only highlights, autosaved notes, Finish → AI summary →
  saved to the protocol.
- **AI / Chat integration** ✅ The workspace announces the current session + patient
  to the global assistant chat (extract info, ask questions). AI endpoints
  `suggest-highlights` and `summary` reuse the local model service.
- **Video capture + video highlights** ✅ `media_type` on recordings; the live
  session records the webcam (getUserMedia + MediaRecorder) with a live preview;
  video is stored via the recording pipeline and served statically; the prep board
  renders a `<video>` player and marks timestamp highlights on video exactly like
  audio (shared `start_seconds` span). Audio is transcribed; video transcription is
  skipped (status "skipped").

Validated: ORM `create_all` on SQLite + a 19-check FastAPI smoke test (supervisor CRUD,
supervision listing, prep delta window, highlights, todos). Frontend `tsc` + `vite build`
pass clean.

---


## Guiding principle
Reuse existing primitives; add the minimum new schema. The app already has a
supervision session type, a `SessionPatient` many-to-many join (works for
supervision too), an audio recording + transcription pipeline
(`SessionRecording` + `/api/recordings`), a protocol model with attachments
(`SessionProtocol` / `ProtocolAttachment`), a per-patient AI summary
(`PatientSummary`), and per-hour supervision cost logic in `finances.py`.
Migrations are idempotent `ALTER TABLE`s in `database.py::_run_migrations`.

A dependency analysis confirms the fit: the most-connected nodes are
`SessionLog`, `Patient`, `SessionType`, `SessionPatient`, `SessionProtocol` —
exactly the abstractions the new features attach to.

---

## Decisions log
- **Video is deferred.** Live capture is **audio-only** for v1 (reuses the
  existing recording pipeline end to end). A camera button is a later
  fast-follow — it is the only net-new capture infrastructure (video storage,
  serving, `<video>` playback).
- **Highlights are prep-scoped, not reused.** A highlight lives only in the
  preparation that created it. No cross-context propagation — cheaper model,
  each prep starts clean.
- **One pattern, two entry points.** Preparation (curate) and the live session
  (conduct) are the same two components for therapy and supervision; they
  differ only in what fills the source pane and where the summary saves.

---

## Information architecture — the "perfect UX"

### Principle: a session is one object with a lifecycle
Every session (therapy **or** supervision) moves through
**Plan → Prepare → Conduct → Document**. Instead of scattering these across the
sidebar, each session opens a **Session Workspace** — one page, phase tabs:

```
Session Workspace  (therapy OR supervision — identical shell)
┌──────────────────────────────────────────────────────────────┐
│ [ Übersicht ] [ Vorbereitung ] [ Sitzung ] [ Protokoll ]      │
├──────────────────────────────────────────────────────────────┤
│  tab content                                                   │
└──────────────────────────────────────────────────────────────┘
```

- **Übersicht** — session metadata: date, patient(s), type, billing. For
  supervision: the **supervisor dropdown** (cost loads on select) + which
  patients this supervision covers.
- **Vorbereitung** — the two-pane preparation board (below).
- **Sitzung** — the live conduct view (below).
- **Protokoll** — the finalized summary/protocol (the existing
  `SessionProtocol` editor), produced by Finish in the Sitzung tab.

The tabs read left→right as the session's life. Same labels for both session
kinds; only the content differs. This is the whole UX — no hunting.

### Vorbereitung tab (two-pane board)
```
┌─ Source data (left) ──────────┐   ┌─ Highlight-Skript (right) ─┐
│ [Patient accordion*]          │   │ • "avoidance loop"         │
│  ▸ Protokoll 12.05            │   │   audio 03:41–04:10        │
│  ▾ Audio 12.05  ▶──┃ mark     │──▶│ • Zitat aus 05.05          │
│  ▸ Anhang: PDF                │   │ • Todo: Medikation fragen  │
│  ▸ Diagnosen / Summary        │   │ (reorderable)              │
└───────────────────────────────┘   └────────────────────────────┘
  click a box → expand → mark a span → it appears on the right
```
- Left "boxes" = existing data: `SessionProtocol` (text span marking),
  `SessionRecording` (seekable audio, timestamp-span marking),
  `ProtocolAttachment`, `Diagnose`, `PatientSummary`.
- Right = the curated highlight script for this session, reorderable, plus (for
  supervision) a to-do/agenda list.
- **\*Difference between the two kinds — only the left pane:**

| | Left pane source | Summary saves to |
|---|---|---|
| **Therapy** | that one patient's *full* history | the session's `SessionProtocol` |
| **Supervision** | each linked patient's sessions *since their last supervision*, grouped by patient | the supervision session's protocol/notes |

### Sitzung tab (live conduct — audio only for v1)
```
┌───────────────────────────┬─────────────────────────┐
│ ● Aufnahme (Mikrofon)     │  Highlights (read-only) │
│                           │   • avoidance loop 03:41│
│  Notizen ▁▁▁▁▁▁▁▁▁▁▁▁▁▁   │   • Zitat aus 05.05     │
│  (autosaved)              │   • Todo: Medikation    │
├───────────────────────────┴─────────────────────────┤
│                    [ Sitzung beenden ]               │
└──────────────────────────────────────────────────────┘
        ↓ Finish → summary editor (prefilled with notes) → saved to Protokoll
```
- Shows only the curated highlights (not the full source data).
- Record via the existing `/api/recordings` pipeline (`session_id` = this
  session). Notes autosave to the session.
- **Finish** switches to the summary editor (the Protokoll tab), prefilled from
  the live notes; on save it persists the protocol/summary.

### Global navigation (left sidebar) — minimal change
Existing groups stay. Sessions are reached and opened as today (Verwaltung
list / Planer); clicking one opens the Session Workspace above.

Add one group:
```
Supervision
 ├─ Übersicht        /supervision              (list of supervision sessions)
 └─ Supervisor:innen /supervision/supervisors  (manage supervisors + cost/hour)
```
Optional Dashboard widget: "Vorzubereiten" — upcoming sessions needing prep.
The standalone **Aufnahme** page stays for ad-hoc recording; the Sitzung tab
supersedes needing it during a real session.

---

## Data model changes

**New: `Supervisor`**
`id, user_id, name, cost_per_hour, notes, is_active, created_at, updated_at`.

**`SessionLog`**: add `supervisor_id` FK (nullable) — one `ALTER TABLE`.

**New: `Highlight`** (prep-scoped)
`id, user_id, target_session_id (FK session_logs), patient_id,
source_type ("recording"|"protocol"), source_recording_id (nullable),
source_protocol_id (nullable), start_seconds, end_seconds (audio) |
text_quote, char_start, char_end (text), label, note, order_index, created_at`.

**New: `SupervisionTodo`**
`id, user_id, target_session_id, text, done, order_index, created_at`.

**Notes/summary**: live notes + summary reuse `SessionProtocol` where possible;
add a `session_notes` text column to `session_logs` if a scratch field
distinct from the final protocol is wanted.

**Cost integration** (`finances.py` ~line 188): when a supervision session has a
`supervisor_id`, use `supervisor.cost_per_hour` instead of the global
`education_settings` rate; fall back to the global rate when unset.

---

## Phased implementation

**Phase 1 — Supervisors + cost (Easy, ~1 day).** `Supervisor` table + CRUD API
(`/api/supervisors`) + `supervisor_id` on sessions + finance integration +
supervisor manager UI + dropdown on the Übersicht tab. Self-contained,
shippable alone.

**Phase 2 — Session Workspace shell + tabs (Medium).** The tabbed workspace
(`Übersicht/Vorbereitung/Sitzung/Protokoll`) wired for both therapy and
supervision. Übersicht + Protokoll reuse existing screens.

**Phase 3 — Preparation board (Medium).** The two-pane `PreparationBoard`
component + the prep data endpoints (therapy: one patient's full history;
supervision: linked patients' sessions since each patient's last supervision).
Read-only rendering of protocols, audio players, attachments.

**Phase 4 — Highlights (Medium).** `Highlight` model + CRUD; audio
timestamp-span marking (seekable player) and protocol text-span marking; right-
pane script; `SupervisionTodo` for the supervision agenda.

**Phase 5 — Live Sitzung + Finish→summary (Medium).** Audio capture (reuse
recordings), read-only highlights panel, autosaved notes, Finish → summary
editor saving to Protokoll.

**Deferred — Video capture.** Camera button, video storage/serving, `<video>`
playback + timestamp marking. Net-new; slots into the Sitzung tab and the
Highlight model (same span shape) without reworking the flow.

## Estimate
Phases 1–5 (audio-only): ~2 weeks for a solid first version.
