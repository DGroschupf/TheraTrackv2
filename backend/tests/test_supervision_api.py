"""Supervisors + supervision API: CRUD, listing, the since-last-supervision prep
window, highlights and todos."""


def test_supervisor_crud(api_client):
    r = api_client.post(
        "/api/supervisors/", json={"name": "Dr. Klein", "cost_per_hour": 90}
    )
    assert r.status_code == 200 and r.json()["name"] == "Dr. Klein"
    sid = r.json()["id"]
    assert len(api_client.get("/api/supervisors/").json()) == 1
    r = api_client.put(f"/api/supervisors/{sid}", json={"cost_per_hour": 110})
    assert r.json()["cost_per_hour"] == 110
    assert api_client.delete(f"/api/supervisors/{sid}").json()["ok"] is True
    assert api_client.get("/api/supervisors/").json() == []


def test_list_supervision_sessions(api_client, seed):
    rows = api_client.get("/api/supervision/list").json()
    # old_sup + target
    assert len(rows) == 2
    assert {r["id"] for r in rows} == {seed.old_sup.id, seed.target.id}


def test_prep_window_since_last_supervision(api_client, seed):
    data = api_client.get(f"/api/supervision/prep/{seed.target.id}").json()
    assert data["is_supervision"] is True
    pat = data["patients"][0]
    dates = sorted(s["date"] for s in pat["sessions"])
    # only the four therapy sessions after old_sup (2026-01-01), not old_sup/target
    assert dates == ["2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01"]
    assert pat["cutoff_date"] == "2026-01-01"


def test_therapy_prep_is_full_history(api_client, seed):
    data = api_client.get(f"/api/supervision/prep/{seed.therapy[-1].id}").json()
    assert data["is_supervision"] is False
    assert len(data["patients"][0]["sessions"]) >= 3


def test_highlight_and_todo_crud(api_client, seed):
    s = seed.target.id
    h = api_client.post(
        f"/api/supervision/{s}/highlights",
        json={
            "source_type": "note",
            "label": "Vermeidung",
            "note": "wichtig",
            "patient_id": seed.p1.id,
        },
    ).json()
    assert h["label"] == "Vermeidung"
    assert len(api_client.get(f"/api/supervision/{s}/highlights").json()) == 1
    upd = api_client.put(
        f"/api/supervision/highlights/{h['id']}", json={"note": "nachfragen"}
    ).json()
    assert upd["note"] == "nachfragen"
    assert (
        api_client.delete(f"/api/supervision/highlights/{h['id']}").json()["ok"] is True
    )

    t = api_client.post(
        f"/api/supervision/{s}/todos", json={"text": "Medikation prüfen"}
    ).json()
    assert t["text"] == "Medikation prüfen" and t["done"] is False
    assert (
        api_client.put(f"/api/supervision/todos/{t['id']}", json={"done": True}).json()[
            "done"
        ]
        is True
    )
    assert len(api_client.get(f"/api/supervision/{s}/todos").json()) == 1


def test_prep_404_for_unknown_session(api_client):
    assert api_client.get("/api/supervision/prep/9999").status_code == 404
