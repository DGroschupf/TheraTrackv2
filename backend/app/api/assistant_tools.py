"""LLM-callable assistant tools for the AI assistant.

Read tools return data for the model to reason over; ``propose_*`` tools return
a confirm-in-UI action rather than mutating state directly. Executors run
synchronously against the DB (no LLM, no network) and are dispatched by name
through ``ASSISTANT_TOOL_EXECUTORS``. Extracted from ``ai_completion.py``.
"""
import json
import re
from datetime import date as DateObj
from datetime import datetime

from sqlalchemy.orm import Session

from app.db.model.model import (
    Patient,
    SessionLog,
    SessionPatient,
    SessionProtocol,
    SessionStatus,
    SessionType,
    User,
)
from app.utils.epm import (
    billing_code_for_epm as _billing_code_for_epm,
)
from app.utils.epm import (
    compute_patient_next_epm as _compute_patient_next_epm,
)

ASSISTANT_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "list_sessions",
            "description": "Listet die Sitzungen des Therapeuten auf, optional gefiltert nach Patient, Zeitraum oder Status. Sortiert nach Datum absteigend.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer", "description": "Nur Sitzungen dieses Patienten"},
                    "start_date": {"type": "string", "description": "Frühestes Datum (YYYY-MM-DD)"},
                    "end_date": {"type": "string", "description": "Spätestes Datum (YYYY-MM-DD)"},
                    "status_code": {"type": "string", "description": "Statuscode, z. B. PLANNED oder COMPLETED"},
                    "limit": {"type": "integer", "description": "Maximale Anzahl Ergebnisse (Standard 20, max. 50)"}
                }
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_session_details",
            "description": "Liefert alle Details einer Sitzung inklusive Notizen und Sitzungsprotokoll (falls vorhanden). Nutze dies z. B. für Fragen wie 'Was habe ich in der letzten Sitzung mit Patient X gemacht?'.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer"}
                },
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_create_session",
            "description": "Erstellt einen VORSCHLAG für eine neue Sitzung. Die Sitzung wird NICHT direkt angelegt, sondern dem Nutzer in der Oberfläche zur Bestätigung angezeigt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "date": {"type": "string", "description": "Datum im Format YYYY-MM-DD"},
                    "time": {"type": "string", "description": "Uhrzeit HH:MM (optional; wird in den Notizen vermerkt, da Sitzungen nur Datum und Dauer speichern)"},
                    "session_type_id": {"type": "integer", "description": "ID des Sitzungstyps (siehe Referenzliste)"},
                    "session_status_id": {"type": "integer", "description": "Optional; Standard ist der Status 'Geplant'"},
                    "duration_hours": {"type": "number", "description": "Dauer in Stunden (Standard 1.0)"},
                    "patient_ids": {"type": "array", "items": {"type": "integer"}, "description": "IDs der teilnehmenden Patienten"},
                    "notes": {"type": "string", "description": "Optionale Notizen"}
                },
                "required": ["date", "session_type_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_update_session",
            "description": "Erstellt einen VORSCHLAG, eine bestehende Sitzung zu ändern (z. B. verschieben, absagen, Dauer oder Teilnehmer ändern). Die Änderung wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Gib nur die Felder an, die sich ändern sollen.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der zu ändernden Sitzung"},
                    "date": {"type": "string", "description": "Neues Datum (YYYY-MM-DD)"},
                    "time": {"type": "string", "description": "Neue Uhrzeit HH:MM (wird in den Notizen vermerkt)"},
                    "session_type_id": {"type": "integer", "description": "Neuer Sitzungstyp (siehe Referenzliste)"},
                    "session_status_id": {"type": "integer", "description": "Neuer Status, z. B. zum Absagen den Status mit Code CANCELLED"},
                    "duration_hours": {"type": "number", "description": "Neue Dauer in Stunden"},
                    "patient_ids": {"type": "array", "items": {"type": "integer"}, "description": "Neue Liste der teilnehmenden Patienten (ersetzt die bisherige)"},
                    "notes": {"type": "string", "description": "Neue Notizen (ersetzen die bisherigen)"}
                },
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "list_patients",
            "description": "Listet alle Patienten des Therapeuten mit Details auf: Pseudonym, geplante Therapiestunden, Frequenz, Kommentar und Anzahl der Sitzungen.",
            "parameters": {
                "type": "object",
                "properties": {}
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_create_patient",
            "description": "Erstellt einen VORSCHLAG für einen neuen Patienten. Der Patient wird NICHT direkt angelegt, sondern dem Nutzer zur Bestätigung angezeigt. Verwende als Pseudonym niemals einen Klarnamen.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pseudonym": {"type": "string", "description": "Pseudonym des Patienten (kein Klarname!)"},
                    "therapy_hours_planned": {"type": "number", "description": "Geplante Therapiestunden (optional)"},
                    "comments": {"type": "string", "description": "Kommentar (optional)"}
                },
                "required": ["pseudonym"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_update_patient",
            "description": "Erstellt einen VORSCHLAG, die Stammdaten eines Patienten zu ändern (Pseudonym, geplante Stunden, Kommentar). Die Änderung wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Gib nur die Felder an, die sich ändern sollen.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer", "description": "ID des Patienten"},
                    "pseudonym": {"type": "string", "description": "Neues Pseudonym (kein Klarname!)"},
                    "therapy_hours_planned": {"type": "number", "description": "Neue geplante Therapiestunden"},
                    "comments": {"type": "string", "description": "Neuer Kommentar (ersetzt den bisherigen)"}
                },
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_patient_protocols",
            "description": "Lädt die Sitzungsprotokolle eines Patienten (neueste zuerst, optional nach Zeitraum gefiltert). Nutze dies, um Protokolle zusammenzufassen oder Fragen zum Therapieverlauf zu beantworten.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer", "description": "ID des Patienten"},
                    "start_date": {"type": "string", "description": "Frühestes Datum (YYYY-MM-DD)"},
                    "end_date": {"type": "string", "description": "Spätestes Datum (YYYY-MM-DD)"},
                    "limit": {"type": "integer", "description": "Maximale Anzahl Protokolle (Standard 5, max. 10)"}
                },
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_protocol",
            "description": "Lädt ein einzelnes Sitzungsprotokoll vollständig (ohne Kürzung) anhand seiner Protokoll-ID. Nutze dies, um ein Protokoll im Detail zu lesen, auf das eine Quellenangabe wie [P12 – 2026-05-02] in der Patientenzusammenfassung verweist.",
            "parameters": {
                "type": "object",
                "properties": {
                    "protocol_id": {"type": "integer", "description": "Protokoll-ID, z. B. die 12 aus [P12 – ...]"}
                },
                "required": ["protocol_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_patient_diagnoses",
            "description": "Liefert die dokumentierten ICD-10-Diagnosen eines Patienten (aktive und inaktive). Nutze dies bei Fragen zum Diagnosestatus, Schweregrad oder Verlauf.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer", "description": "ID des Patienten"}
                },
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "lookup_icd10",
            "description": "Durchsucht das lokale ICD-10-GM-Nachschlagewerk (RAG) nach Diagnosen, Codes und Kriterien. Nutze dies bei Fragen zu Diagnosen, Symptombildern oder konkreten ICD-10-Codes und zitiere die gefundenen Codes exakt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Suchanfrage, z. B. ein Symptombild oder ein Code wie F32.1"}
                },
                "required": ["query"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_statistics",
            "description": "Berechnet Statistiken über die Sitzungen des Therapeuten in einem Zeitraum: Gesamtzahl, Gesamtstunden, Aufschlüsselung nach Status und Sitzungstyp. Nutze dies für Fragen wie 'Wie viele Sitzungen hatte ich diesen Monat?'.",
            "parameters": {
                "type": "object",
                "properties": {
                    "start_date": {"type": "string", "description": "Frühestes Datum (YYYY-MM-DD)"},
                    "end_date": {"type": "string", "description": "Spätestes Datum (YYYY-MM-DD)"},
                    "patient_id": {"type": "integer", "description": "Optional: nur Sitzungen dieses Patienten"}
                }
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "search_protocols",
            "description": "Volltextsuche über alle Sitzungsprotokolle des Therapeuten (Titel und Inhalt). Nutze dies für Fragen wie 'In welcher Sitzung ging es um Expositionsübungen?'.",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Suchbegriff oder Phrase"},
                    "patient_id": {"type": "integer", "description": "Optional: nur Protokolle dieses Patienten"},
                    "limit": {"type": "integer", "description": "Maximale Anzahl Treffer (Standard 5, max. 10)"}
                },
                "required": ["query"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_delete_session",
            "description": "Erstellt einen VORSCHLAG, eine Sitzung zu löschen. Die Sitzung wird NICHT direkt gelöscht, sondern dem Nutzer zur Bestätigung angezeigt. Suche die Sitzung vorher mit list_sessions, falls du die ID nicht kennst.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der zu löschenden Sitzung"}
                },
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_create_protocol",
            "description": "Erstellt einen VORSCHLAG für ein Sitzungsprotokoll (Entwurf) zu einer Sitzung. Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Formuliere den Protokolltext als einfaches HTML (<h2>, <p>, <ul>) und stütze dich nur auf Informationen des Nutzers.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der Sitzung"},
                    "protocol_title": {"type": "string", "description": "Titel des Protokolls"},
                    "protocol_html": {"type": "string", "description": "Protokolltext als einfaches HTML"}
                },
                "required": ["session_id", "protocol_html"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "list_session_attachments",
            "description": "Listet die Dateianhänge (Bilder, PDFs, Audio) auf, die mit einer Sitzung bzw. deren Protokoll verknüpft sind.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der Sitzung"}
                },
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_patient_summary",
            "description": "Liefert die KI-gepflegte klinische Zusammenfassung eines Patienten (wird nach jeder Protokoll-/Diagnoseänderung aktualisiert). Bevorzuge dies gegenüber dem Einlesen einzelner Protokolle, um den aktuellen Stand kompakt zu erhalten.",
            "parameters": {
                "type": "object",
                "properties": {"patient_id": {"type": "integer"}},
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "ask_wiki",
            "description": "Durchsucht die vom Nutzer hochgeladene Fachliteratur / Leitlinien (Wiki, RAG) und liefert die relevantesten Passagen. Nutze dies für fachliche Fragen ('Was sagt die Leitlinie zu ...?') und zitiere die Quellen.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string", "description": "Fachliche Suchanfrage oder Frage"}},
                "required": ["query"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "list_supervisions",
            "description": "Listet die Supervisionssitzungen des Therapeuten auf (Datum, Supervisor:in, zugeordnete Patient:innen, Anzahl Highlights). Nutze dies, um anstehende Supervisionen zu finden.",
            "parameters": {"type": "object", "properties": {}}
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_supervision_prep",
            "description": "Liefert das Vorbereitungsmaterial für eine Supervisionssitzung: pro zugeordnetem Patienten die Sitzungen seit der letzten Supervision inkl. Protokollen und Aufnahmen, plus Diagnosen und Zusammenfassung. Nutze dies, um eine Supervision inhaltlich vorzubereiten.",
            "parameters": {
                "type": "object",
                "properties": {"session_id": {"type": "integer", "description": "ID der Supervisionssitzung"}},
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_patients_near_limit",
            "description": "Liefert Patient:innen, die ihr bewilligtes Stundenkontingent bald erreichen (verbleibende Sitzungen <= Schwellwert). Nutze dies für Fragen wie 'Für wen muss ich bald einen Folgeantrag stellen?'.",
            "parameters": {
                "type": "object",
                "properties": {"threshold": {"type": "integer", "description": "Schwellwert verbleibender Sitzungen (Standard 3)"}}
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_patient_antraege",
            "description": "Liefert die Anträge (Sprechstunde, Probatorik, KZT1/2, LZT) eines Patienten mit Status, bewilligter Sitzungszahl und (falls vorhanden) dem Berichtsentwurf. Nutze dies vor propose_draft_bericht, um die antrag_id zu ermitteln.",
            "parameters": {
                "type": "object",
                "properties": {"patient_id": {"type": "integer"}},
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_education_progress",
            "description": "Liefert den Ausbildungsfortschritt des Therapeuten: benötigte vs. absolvierte Stunden je Kategorie (Praktische Ausbildung PT1/PT2, Einzel-/Gruppen-Supervision, Selbsterfahrung, Theorie/Seminare). Nutze dies für Fragen wie 'Wie viele Supervisionsstunden fehlen mir noch?'.",
            "parameters": {"type": "object", "properties": {}}
        }
    },
    {
        "type": "function",
        "function": {
            "name": "check_supervision_due",
            "description": "Prüft je Patient, ob nach dem eingestellten Supervisionsintervall (Therapiestunden seit letzter Supervision) eine Supervision fällig ist. Nutze dies für 'Für welche Patienten steht eine Supervision an?'.",
            "parameters": {"type": "object", "properties": {}}
        }
    },
    {
        "type": "function",
        "function": {
            "name": "suggest_epm_billing_code",
            "description": "Schlägt den nächsten EBM-/EPM-Code für einen Patienten vor, basierend auf den bisher abgerechneten Codes. Nutze dies beim Anlegen einer Sitzung.",
            "parameters": {
                "type": "object",
                "properties": {"patient_id": {"type": "integer"}},
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_add_highlight",
            "description": "Erstellt einen VORSCHLAG, einer Supervisionssitzung ein Highlight (Notiz für die Besprechung) hinzuzufügen. Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der Supervisionssitzung"},
                    "label": {"type": "string", "description": "Kurzer Titel des Highlights"},
                    "note": {"type": "string", "description": "Notiz / warum relevant (optional)"},
                    "patient_id": {"type": "integer", "description": "Optional: betroffener Patient"}
                },
                "required": ["session_id", "label"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_add_supervision_todo",
            "description": "Erstellt einen VORSCHLAG, einer Supervisionssitzung einen Agenda-/To-do-Punkt hinzuzufügen. Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der Supervisionssitzung"},
                    "text": {"type": "string", "description": "Text des Agenda-Punkts"}
                },
                "required": ["session_id", "text"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_draft_bericht",
            "description": "Erstellt einen VORSCHLAG für den Berichtstext (Bericht an den Gutachter) eines bestehenden Antrags. Ermittle die antrag_id vorher mit get_patient_antraege. Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Stütze dich nur auf dokumentierte Informationen und achte strikt auf Pseudonymisierung.",
            "parameters": {
                "type": "object",
                "properties": {
                    "antrag_id": {"type": "integer", "description": "ID des Antrags (aus get_patient_antraege)"},
                    "bericht_text": {"type": "string", "description": "Der Berichtsentwurf (Klartext oder einfaches HTML)"}
                },
                "required": ["antrag_id", "bericht_text"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_agenda",
            "description": "Liefert die anstehenden Sitzungen (Datum aufsteigend) für einen Zeitraum. Standard: heute bis in 7 Tagen. Nutze dies für 'Was steht diese Woche an?' oder 'Welche Termine habe ich morgen?'.",
            "parameters": {
                "type": "object",
                "properties": {
                    "start_date": {"type": "string", "description": "Startdatum YYYY-MM-DD (Standard: heute)"},
                    "end_date": {"type": "string", "description": "Enddatum YYYY-MM-DD (Standard: heute + 7 Tage)"}
                }
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_finance_summary",
            "description": "Liefert eine Finanzübersicht: durchschnittliche monatliche Therapieeinnahmen, Nebenjob-Einnahmen, Sitzungskosten sowie monatliches und jährliches Netto. Nutze dies für Fragen zur wirtschaftlichen Situation.",
            "parameters": {"type": "object", "properties": {}}
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_quarter_billing",
            "description": "Liefert die Quartalsabrechnung (Stunden je Patient und Abrechnungsziffer) für ein Quartal. Nutze dies bei Abrechnungsfragen.",
            "parameters": {
                "type": "object",
                "properties": {
                    "year": {"type": "integer", "description": "Jahr, z. B. 2026"},
                    "quarter": {"type": "integer", "description": "Quartal 1-4"}
                },
                "required": ["year", "quarter"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_supervision_highlights",
            "description": "Liefert die markierten Highlights (kuratierte Besprechungspunkte) einer Supervisionssitzung. Nutze dies während der Supervision, um die vorbereiteten Punkte abzurufen.",
            "parameters": {
                "type": "object",
                "properties": {"session_id": {"type": "integer", "description": "ID der Supervisionssitzung"}},
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "compare_protocols",
            "description": "Liefert die letzten N Protokolle eines Patienten kompakt (Datum, Titel, Auszug) plus Diagnosen — optimiert für Verlaufs-/Trendvergleiche ('Wie hat sich Patient X über die letzten Sitzungen entwickelt?').",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer"},
                    "limit": {"type": "integer", "description": "Anzahl Protokolle (Standard 5, max. 12)"}
                },
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_supervisors",
            "description": "Listet die angelegten Supervisor:innen (Name, Kosten pro Stunde). Nutze dies, um vor propose_assign_supervisor die supervisor_id zu ermitteln.",
            "parameters": {"type": "object", "properties": {}}
        }
    },
    {
        "type": "function",
        "function": {
            "name": "get_session_recordings",
            "description": "Listet die Audio-/Videoaufnahmen einer Sitzung inkl. Transkript-Auszug. Nutze dies, um aus einer Aufnahme mit propose_create_protocol einen Protokollentwurf zu erstellen.",
            "parameters": {
                "type": "object",
                "properties": {"session_id": {"type": "integer", "description": "ID der Sitzung"}},
                "required": ["session_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "draft_amdp_befund",
            "description": "Stellt das klinische Material eines Patienten zusammen (Zusammenfassung, Diagnosen, jüngste Protokollauszüge) und fordert dich auf, daraus einen strukturierten psychopathologischen Befund nach AMDP-System zu formulieren. Achte strikt auf Pseudonymisierung.",
            "parameters": {
                "type": "object",
                "properties": {"patient_id": {"type": "integer"}},
                "required": ["patient_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_create_diagnose",
            "description": "Erstellt einen VORSCHLAG, eine ICD-10-Diagnose für einen Patienten zu dokumentieren. Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Ermittle den Code ggf. vorher mit lookup_icd10.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer"},
                    "icd10_code": {"type": "string", "description": "ICD-10-GM-Code, z. B. F32.1"},
                    "title": {"type": "string", "description": "Bezeichnung der Diagnose"},
                    "description": {"type": "string", "description": "Optionale Beschreibung/Begründung"},
                    "severity": {"type": "string", "description": "Optional: Schweregrad (leicht/mittelgradig/schwer)"}
                },
                "required": ["patient_id", "title"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_create_antrag",
            "description": "Erstellt einen VORSCHLAG für einen neuen Antrag (Sprechstunde, Probatorik, KZT1, KZT2, LZT). Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "patient_id": {"type": "integer"},
                    "antrag_type": {"type": "string", "description": "SPRECHSTUNDE | PROBATORIK | KZT1 | KZT2 | LZT"},
                    "session_count": {"type": "integer", "description": "Anzahl beantragter Sitzungen"},
                    "notes": {"type": "string", "description": "Optionale Notizen"}
                },
                "required": ["patient_id", "antrag_type", "session_count"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_assign_supervisor",
            "description": "Erstellt einen VORSCHLAG, einer Supervisionssitzung eine:n Supervisor:in zuzuordnen (die Kosten werden dann automatisch übernommen). Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt. Ermittle die supervisor_id vorher mit get_supervisors.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_id": {"type": "integer", "description": "ID der Supervisionssitzung"},
                    "supervisor_id": {"type": "integer", "description": "ID der/des Supervisor:in"}
                },
                "required": ["session_id", "supervisor_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_schedule_recurring",
            "description": "Erstellt einen VORSCHLAG für eine wiederkehrende Sitzungsserie (z. B. wöchentliche Therapie). Wird NICHT direkt gespeichert, sondern dem Nutzer zur Bestätigung angezeigt.",
            "parameters": {
                "type": "object",
                "properties": {
                    "session_type_id": {"type": "integer", "description": "ID des Sitzungstyps"},
                    "date": {"type": "string", "description": "Startdatum YYYY-MM-DD"},
                    "duration_hours": {"type": "number", "description": "Dauer in Stunden (Standard 1.0)"},
                    "patient_ids": {"type": "array", "items": {"type": "integer"}},
                    "recurrence_interval": {"type": "string", "description": "daily | weekly | monthly | custom"},
                    "recurrence_interval_days": {"type": "integer", "description": "Nur bei custom: Abstand in Tagen"},
                    "recurrence_end_date": {"type": "string", "description": "Enddatum YYYY-MM-DD (optional)"},
                    "notes": {"type": "string"}
                },
                "required": ["session_type_id", "date", "recurrence_interval"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "propose_document_edit",
            "description": (
                "Schlage Änderungen am Protokoll oder Bericht vor. Der Therapeut prüft die Änderungen "
                "im Editor (Diff-Ansicht) und kann sie annehmen oder ablehnen. "
                "Referenziere die zu ändernden Blöcke über ihre [BLOCK-N] Nummer aus dem Prompt. "
                "Für komplette Neufassungen (z.B. leeres Dokument) verwende full_html statt edits."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "summary": {
                        "type": "string",
                        "description": "Kurze Beschreibung der Änderungen (1–2 Sätze, Deutsch)",
                    },
                    "edits": {
                        "type": "array",
                        "description": "Liste der blockweisen Änderungen",
                        "items": {
                            "type": "object",
                            "properties": {
                                "block": {
                                    "type": "integer",
                                    "description": "Blocknummer aus [BLOCK-N]",
                                },
                                "operation": {
                                    "type": "string",
                                    "enum": ["replace", "insert_after", "delete"],
                                    "description": "Art der Änderung",
                                },
                                "html": {
                                    "type": "string",
                                    "description": "Neuer HTML-Inhalt (bei replace/insert_after)",
                                },
                            },
                            "required": ["block", "operation"],
                        },
                    },
                    "full_html": {
                        "type": "string",
                        "description": (
                            "Komplettes neues Dokument-HTML. Nur verwenden wenn das "
                            "gesamte Dokument neu geschrieben wird oder das Dokument leer ist."
                        ),
                    },
                },
                "required": ["summary"],
            },
        },
    },
]


def _strip_html(html: str) -> str:
    return re.sub(r"<[^<]+?>", " ", html or "").strip()


def _session_to_dict(session: SessionLog) -> dict:
    return {
        "session_id": session.id,
        "date": str(session.date),
        "type": session.session_type.name if session.session_type else None,
        "status": session.session_status.name if session.session_status else None,
        "duration_hours": session.duration_hours,
        "patients": [
            {"id": sp.patient_id, "pseudonym": sp.patient.pseudonym if sp.patient else None}
            for sp in session.patient_assignments
        ],
        "notes": (session.notes or "")[:300],
        "epm": session.epm,
        "has_protocol": session.protocol is not None,
    }


def _tool_list_sessions(args: dict, db: Session, user: User):
    query = db.query(SessionLog).filter(SessionLog.user_id == user.id)
    if args.get("start_date"):
        query = query.filter(SessionLog.date >= args["start_date"])
    if args.get("end_date"):
        query = query.filter(SessionLog.date <= args["end_date"])
    if args.get("status_code"):
        status = db.query(SessionStatus).filter(SessionStatus.code == args["status_code"]).first()
        if status:
            query = query.filter(SessionLog.session_status_id == status.id)
    sessions = query.order_by(SessionLog.date.desc()).all()

    patient_id = args.get("patient_id")
    if patient_id:
        sessions = [
            s for s in sessions
            if any(sp.patient_id == patient_id for sp in s.patient_assignments)
        ]

    limit = min(int(args.get("limit") or 20), 50)
    return [_session_to_dict(s) for s in sessions[:limit]], None


def _tool_get_session_details(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"),
        SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None

    result = _session_to_dict(session)
    result["notes"] = session.notes or ""
    if session.protocol:
        result["protocol_title"] = session.protocol.protocol_title
        result["protocol_text"] = _strip_html(session.protocol.protocol_text or "")[:4000]
    return result, None


def _tool_propose_create_session(args: dict, db: Session, user: User):
    try:
        session_date = datetime.strptime(str(args.get("date", "")), "%Y-%m-%d").date()
    except ValueError:
        return {"error": "Ungültiges Datum, erwartet YYYY-MM-DD."}, None

    session_type = db.query(SessionType).filter(SessionType.id == args.get("session_type_id")).first()
    if not session_type:
        return {"error": "Unbekannte session_type_id. Nutze eine ID aus der Referenzliste."}, None

    status = None
    if args.get("session_status_id"):
        status = db.query(SessionStatus).filter(SessionStatus.id == args["session_status_id"]).first()
    if not status:
        status = db.query(SessionStatus).filter(SessionStatus.code == "PLANNED").first()
    if not status:
        status = db.query(SessionStatus).first()
    if not status:
        return {"error": "Kein Sitzungsstatus verfügbar."}, None

    patient_ids = []
    patient_names = []
    for pid in args.get("patient_ids") or []:
        patient = db.query(Patient).filter(Patient.id == pid, Patient.user_id == user.id).first()
        if not patient:
            return {"error": f"Patient mit ID {pid} nicht gefunden."}, None
        patient_ids.append(patient.id)
        patient_names.append(patient.pseudonym)

    duration = float(args.get("duration_hours") or 1.0)
    time_str = (args.get("time") or "").strip()
    notes = (args.get("notes") or "").strip()
    if time_str:
        notes = f"Uhrzeit: {time_str}" + (f"\n{notes}" if notes else "")

    payload = {
        "session_type_id": session_type.id,
        "session_status_id": status.id,
        "date": str(session_date),
        "duration_hours": duration,
        "notes": notes or None,
        "patient_ids": patient_ids or None,
    }

    summary = f"{session_type.name} am {session_date.strftime('%d.%m.%Y')}"
    if time_str:
        summary += f" um {time_str} Uhr"
    summary += f", {duration:g} h, Status: {status.name}"
    if patient_names:
        summary += f", Patient(en): {', '.join(patient_names)}"

    action = {"type": "create_session", "payload": payload, "summary": summary}
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Fasse in deiner Antwort kurz zusammen, was vorgeschlagen wurde."
    }
    return result, action


def _tool_propose_update_session(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"),
        SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None

    data = {}
    changes = []

    if args.get("date"):
        try:
            new_date = datetime.strptime(str(args["date"]), "%Y-%m-%d").date()
        except ValueError:
            return {"error": "Ungültiges Datum, erwartet YYYY-MM-DD."}, None
        data["date"] = str(new_date)
        changes.append(f"Datum → {new_date.strftime('%d.%m.%Y')}")

    if args.get("session_type_id"):
        session_type = db.query(SessionType).filter(SessionType.id == args["session_type_id"]).first()
        if not session_type:
            return {"error": "Unbekannte session_type_id. Nutze eine ID aus der Referenzliste."}, None
        data["session_type_id"] = session_type.id
        changes.append(f"Typ → {session_type.name}")

    if args.get("session_status_id"):
        status = db.query(SessionStatus).filter(SessionStatus.id == args["session_status_id"]).first()
        if not status:
            return {"error": "Unbekannte session_status_id. Nutze eine ID aus der Referenzliste."}, None
        data["session_status_id"] = status.id
        changes.append(f"Status → {status.name}")

    if args.get("duration_hours") is not None:
        duration = float(args["duration_hours"])
        data["duration_hours"] = duration
        changes.append(f"Dauer → {duration:g} h")

    if args.get("patient_ids") is not None:
        patient_names = []
        for pid in args["patient_ids"]:
            patient = db.query(Patient).filter(Patient.id == pid, Patient.user_id == user.id).first()
            if not patient:
                return {"error": f"Patient mit ID {pid} nicht gefunden."}, None
            patient_names.append(patient.pseudonym)
        data["patient_ids"] = list(args["patient_ids"])
        changes.append(f"Patient(en) → {', '.join(patient_names) or 'keine'}")

    notes = args.get("notes")
    time_str = (args.get("time") or "").strip()
    if notes is not None and time_str:
        notes = f"Uhrzeit: {time_str}\n{notes}".strip()
    elif time_str:
        # Nur die Uhrzeit ändert sich: bestehende Notizen erhalten, alten Uhrzeit-Vermerk ersetzen
        existing = re.sub(r"^Uhrzeit: \S+\s*\n?", "", session.notes or "").strip()
        notes = f"Uhrzeit: {time_str}" + (f"\n{existing}" if existing else "")
    if time_str:
        changes.append(f"Uhrzeit → {time_str}")
    elif notes is not None:
        changes.append("Notizen aktualisiert")
    if notes is not None:
        data["notes"] = notes

    if not data:
        return {"error": "Keine Änderungen angegeben."}, None

    current = f"{session.session_type.name if session.session_type else 'Sitzung'} am {session.date.strftime('%d.%m.%Y')}"
    summary = f"Sitzung #{session.id} ({current}) ändern: " + ", ".join(changes)

    action = {"type": "update_session", "payload": {"session_id": session.id, "data": data}, "summary": summary}
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Fasse in deiner Antwort kurz zusammen, was geändert werden soll."
    }
    return result, action


def _tool_list_patients(args: dict, db: Session, user: User):
    patients = db.query(Patient).filter(Patient.user_id == user.id).order_by(Patient.pseudonym).all()
    result = []
    for patient in patients:
        session_count = db.query(SessionLog).join(SessionPatient).filter(
            SessionPatient.patient_id == patient.id,
            SessionLog.user_id == user.id
        ).count()
        result.append({
            "patient_id": patient.id,
            "pseudonym": patient.pseudonym,
            "therapy_hours_planned": patient.therapy_hours_planned,
            "comments": (patient.comments or "")[:300],
            "session_count": session_count,
        })
    return result, None


def _tool_propose_create_patient(args: dict, db: Session, user: User):
    pseudonym = (args.get("pseudonym") or "").strip()
    if not pseudonym:
        return {"error": "Pseudonym fehlt."}, None

    existing = db.query(Patient).filter(
        Patient.user_id == user.id,
        Patient.pseudonym == pseudonym
    ).first()
    if existing:
        return {"error": f"Es gibt bereits einen Patienten mit dem Pseudonym „{pseudonym}“ (id {existing.id})."}, None

    hours = float(args.get("therapy_hours_planned") or 0)
    comments = (args.get("comments") or "").strip() or None

    payload = {
        "pseudonym": pseudonym,
        "encrypted_name": "",  # Klarname wird nicht über den Chat erfasst
        "therapy_hours_planned": hours,
        "comments": comments,
    }

    summary = f"Neuer Patient „{pseudonym}“"
    if hours:
        summary += f", geplante Stunden: {hours:g}"

    action = {"type": "create_patient", "payload": payload, "summary": summary}
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Weise darauf hin, dass der Klarname später auf der Patientenseite hinterlegt werden kann."
    }
    return result, action


def _tool_propose_update_patient(args: dict, db: Session, user: User):
    patient = db.query(Patient).filter(
        Patient.id == args.get("patient_id"),
        Patient.user_id == user.id
    ).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None

    data = {}
    changes = []

    pseudonym = (args.get("pseudonym") or "").strip()
    if pseudonym and pseudonym != patient.pseudonym:
        duplicate = db.query(Patient).filter(
            Patient.user_id == user.id,
            Patient.pseudonym == pseudonym,
            Patient.id != patient.id
        ).first()
        if duplicate:
            return {"error": f"Das Pseudonym „{pseudonym}“ wird bereits verwendet (id {duplicate.id})."}, None
        data["pseudonym"] = pseudonym
        changes.append(f"Pseudonym → {pseudonym}")

    if args.get("therapy_hours_planned") is not None:
        hours = float(args["therapy_hours_planned"])
        data["therapy_hours_planned"] = hours
        changes.append(f"Geplante Stunden → {hours:g}")

    if args.get("comments") is not None:
        data["comments"] = str(args["comments"]).strip() or None
        changes.append("Kommentar aktualisiert")

    if not data:
        return {"error": "Keine Änderungen angegeben."}, None

    summary = f"Patient „{patient.pseudonym}“ ändern: " + ", ".join(changes)
    action = {"type": "update_patient", "payload": {"patient_id": patient.id, "data": data}, "summary": summary}
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Fasse in deiner Antwort kurz zusammen, was geändert werden soll."
    }
    return result, action


def _tool_get_patient_protocols(args: dict, db: Session, user: User):
    patient = db.query(Patient).filter(
        Patient.id == args.get("patient_id"),
        Patient.user_id == user.id
    ).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None

    query = (
        db.query(SessionLog)
        .join(SessionPatient, SessionPatient.session_id == SessionLog.id)
        .filter(SessionPatient.patient_id == patient.id, SessionLog.user_id == user.id)
    )
    if args.get("start_date"):
        query = query.filter(SessionLog.date >= args["start_date"])
    if args.get("end_date"):
        query = query.filter(SessionLog.date <= args["end_date"])
    sessions = query.order_by(SessionLog.date.desc()).all()

    limit = min(int(args.get("limit") or 5), 10)
    protocols = []
    for session in sessions:
        if not session.protocol:
            continue
        protocols.append({
            "protocol_id": session.protocol.id,
            "session_id": session.id,
            "date": str(session.date),
            "type": session.session_type.name if session.session_type else None,
            "protocol_title": session.protocol.protocol_title,
        })
        if len(protocols) >= limit:
            break

    if not protocols:
        return {"info": f"Für „{patient.pseudonym}“ wurden im angegebenen Zeitraum keine Protokolle gefunden."}, None
    return {
        "patient": patient.pseudonym,
        "protocols": protocols,
        "hint": "Nur ein Index (kein Volltext). Hole den Text eines Protokolls über get_protocol(protocol_id).",
    }, None


def _tool_get_protocol(args: dict, db: Session, user: User):
    protocol = (
        db.query(SessionProtocol)
        .join(SessionLog, SessionProtocol.session_id == SessionLog.id)
        .filter(SessionProtocol.id == args.get("protocol_id"), SessionLog.user_id == user.id)
        .first()
    )
    if not protocol:
        return {"error": "Protokoll nicht gefunden."}, None
    return {
        "protocol_id": protocol.id,
        "date": str(protocol.session.date) if protocol.session else None,
        "title": protocol.protocol_title,
        "text": _strip_html(protocol.protocol_text or ""),
    }, None


def _tool_get_patient_diagnoses(args: dict, db: Session, user: User):
    from app.db.model.model import Diagnose
    patient = db.query(Patient).filter(
        Patient.id == args.get("patient_id"),
        Patient.user_id == user.id
    ).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None

    diagnosen = (
        db.query(Diagnose)
        .filter(Diagnose.patient_id == patient.id)
        .order_by(Diagnose.is_active.desc(), Diagnose.date_diagnosed.desc())
        .all()
    )
    if not diagnosen:
        return {"info": f"Fuer Patient {patient.pseudonym!r} sind keine Diagnosen dokumentiert."}, None

    result = []
    for d in diagnosen:
        result.append({
            "icd10_code": d.icd10_code,
            "title": d.title,
            "severity": d.severity,
            "date_diagnosed": str(d.date_diagnosed) if d.date_diagnosed else None,
            "is_active": d.is_active,
            "description": (d.description or "")[:500],
        })
    return {"patient": patient.pseudonym, "diagnosen": result}, None


def _tool_lookup_icd10(args: dict, db: Session, user: User):
    from app.db.model.model import WikiDocument
    search_query = (args.get("query") or "").strip()
    if not search_query:
        return {"error": "Suchanfrage fehlt."}, None

    # Prefer an ICD-10 document uploaded via the Wiki (flat "wiki" collection,
    # scoped to this user's docs) — falls back to the standalone "icd10"
    # collection populated by scripts/ingest_document.py, if present.
    try:
        from app.services.rag_service import retrieve_wiki
        doc_ids = [row[0] for row in db.query(WikiDocument.id).filter(WikiDocument.user_id == user.id).all()]
        chunks = retrieve_wiki(search_query, n_results=5, doc_ids=doc_ids) if doc_ids else ""
    except Exception:
        chunks = ""

    if chunks and chunks.strip():
        return {"icd10_excerpts": chunks}, None

    try:
        from app.services.rag_service import retrieve
        chunks = retrieve(search_query, collection="icd10", n_results=5)
    except Exception as e:
        return {"error": f"ICD-10-Suche nicht verfügbar: {e}"}, None
    if not chunks:
        return {"info": "Keine ICD-10-Daten gefunden. Das ICD-10-GM-Dokument wurde möglicherweise noch nicht ingestiert."}, None
    return {"icd10_excerpts": chunks}, None


def _tool_get_statistics(args: dict, db: Session, user: User):
    query = db.query(SessionLog).filter(SessionLog.user_id == user.id)
    if args.get("start_date"):
        query = query.filter(SessionLog.date >= args["start_date"])
    if args.get("end_date"):
        query = query.filter(SessionLog.date <= args["end_date"])
    sessions = query.all()

    patient_id = args.get("patient_id")
    if patient_id:
        sessions = [
            s for s in sessions
            if any(sp.patient_id == patient_id for sp in s.patient_assignments)
        ]

    by_status: dict = {}
    by_type: dict = {}
    total_hours = 0.0
    with_protocol = 0
    for s in sessions:
        status = s.session_status.name if s.session_status else "Unbekannt"
        s_type = s.session_type.name if s.session_type else "Unbekannt"
        by_status[status] = by_status.get(status, 0) + 1
        by_type[s_type] = by_type.get(s_type, 0) + 1
        total_hours += s.duration_hours or 0
        if s.protocol:
            with_protocol += 1

    return {
        "session_count": len(sessions),
        "total_hours": round(total_hours, 2),
        "sessions_with_protocol": with_protocol,
        "by_status": by_status,
        "by_type": by_type,
    }, None


def _tool_search_protocols(args: dict, db: Session, user: User):
    search = (args.get("query") or "").strip()
    if not search:
        return {"error": "Suchbegriff fehlt."}, None

    query = (
        db.query(SessionProtocol)
        .join(SessionLog, SessionProtocol.session_id == SessionLog.id)
        .filter(SessionLog.user_id == user.id)
    )
    if args.get("patient_id"):
        session_ids = [
            sp.session_id
            for sp in db.query(SessionPatient).filter(SessionPatient.patient_id == args["patient_id"]).all()
        ]
        query = query.filter(SessionProtocol.session_id.in_(session_ids or [-1]))

    protocols = query.order_by(SessionLog.date.desc()).all()
    limit = min(int(args.get("limit") or 5), 10)
    needle = search.lower()
    hits = []
    for protocol in protocols:
        text = _strip_html(protocol.protocol_text or "")
        haystack = f"{protocol.protocol_title or ''}\n{text}".lower()
        pos = haystack.find(needle)
        if pos == -1:
            continue
        snippet_start = max(0, pos - 120)
        snippet = haystack[snippet_start:pos + len(needle) + 200].strip()
        session = protocol.session
        hits.append({
            "session_id": protocol.session_id,
            "date": str(session.date) if session else None,
            "protocol_title": protocol.protocol_title,
            "patients": [
                sp.patient.pseudonym for sp in (session.patient_assignments if session else []) if sp.patient
            ],
            "snippet": f"…{snippet}…",
        })
        if len(hits) >= limit:
            break

    if not hits:
        return {"info": f"Keine Protokolle mit „{search}“ gefunden."}, None
    return {"matches": hits}, None


def _tool_propose_delete_session(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"),
        SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None

    type_name = session.session_type.name if session.session_type else "Sitzung"
    patient_names = [sp.patient.pseudonym for sp in session.patient_assignments if sp.patient]
    summary = f"Sitzung #{session.id} ({type_name} am {session.date.strftime('%d.%m.%Y')}"
    if patient_names:
        summary += f", Patient(en): {', '.join(patient_names)}"
    summary += ") löschen"
    if session.protocol:
        summary += " – Achtung: Das verknüpfte Protokoll wird mitgelöscht!"

    action = {"type": "delete_session", "payload": {"session_id": session.id}, "summary": summary}
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Weise auf die Konsequenzen hin."
    }
    return result, action


def _tool_propose_create_protocol(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"),
        SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None

    protocol_html = (args.get("protocol_html") or "").strip()
    if not protocol_html:
        return {"error": "Protokolltext fehlt."}, None
    protocol_html = _strip_code_fences(protocol_html)
    if "<" not in protocol_html:
        protocol_html = _plaintext_to_html(protocol_html)

    title = (args.get("protocol_title") or "").strip() or None
    type_name = session.session_type.name if session.session_type else "Sitzung"
    summary = f"Protokollentwurf für Sitzung #{session.id} ({type_name} am {session.date.strftime('%d.%m.%Y')})"
    if title:
        summary += f": „{title}“"
    if session.protocol and (session.protocol.protocol_text or "").strip():
        summary += " – Achtung: Es existiert bereits ein Protokoll, das überschrieben würde."

    action = {
        "type": "create_protocol",
        "payload": {
            "session_id": session.id,
            "data": {"protocol_text": protocol_html, "protocol_title": title},
        },
        "summary": summary,
    }
    result = {
        "status": "proposal_created",
        "summary": summary,
        "hint": "Der Entwurf wird dem Nutzer mit Bestätigen/Abbrechen-Buttons angezeigt. Fasse kurz zusammen, was das Protokoll enthält."
    }
    return result, action


def _tool_list_session_attachments(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"),
        SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None
    if not session.protocol or not session.protocol.attachments:
        return {"info": "Für diese Sitzung sind keine Anhänge vorhanden."}, None
    return {
        "session_id": session.id,
        "attachments": [
            {
                "id": a.id,
                "filename": a.filename,
                "mime_type": a.mime_type,
                "file_size_kb": round((a.file_size or 0) / 1024, 1),
                "uploaded_at": a.created_at.isoformat() if a.created_at else None,
            }
            for a in session.protocol.attachments
        ],
    }, None


def _tool_get_patient_summary(args: dict, db: Session, user: User):
    from app.db.model.model import PatientSummary
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    from app.services.patient_summary_service import summary_context_text
    s = db.query(PatientSummary).filter(PatientSummary.patient_id == patient.id).first()
    if not s or not (s.summary_text or "").strip():
        return {"pseudonym": patient.pseudonym, "status": "none",
                "message": "Noch keine KI-Zusammenfassung vorhanden. Nutze get_patient_protocols für Details."}, None
    try:
        sources = json.loads(s.source_refs_json or "[]")
    except ValueError:
        sources = []
    return {
        "pseudonym": patient.pseudonym,
        "status": s.status,
        "summary": summary_context_text(s),
        "sources": sources,
        "updated_at": s.updated_at.isoformat() if s.updated_at else None,
        "hint": "sources listet die protocol_id jedes zitierten Protokolls ([P<id>] in der Zusammenfassung). "
                "Hole den Volltext bei Bedarf über get_protocol(protocol_id).",
    }, None


def _tool_ask_wiki(args: dict, db: Session, user: User):
    from app.db.model.model import WikiDocument
    from app.services.rag_service import retrieve_wiki
    query = (args.get("query") or "").strip()
    if not query:
        return {"error": "Leere Anfrage."}, None
    doc_ids = [row[0] for row in db.query(WikiDocument.id).filter(WikiDocument.user_id == user.id).all()]
    if not doc_ids:
        return {"status": "no_documents", "message": "Es sind keine Wiki-Dokumente hochgeladen."}, None
    try:
        passages = retrieve_wiki(query, n_results=6, doc_ids=doc_ids)
    except Exception as e:  # noqa: BLE001
        return {"error": f"Wiki-Suche fehlgeschlagen: {e}"}, None
    if not passages or not passages.strip():
        return {"status": "no_results", "message": "Keine passenden Wiki-Inhalte gefunden."}, None
    return {"passages": passages,
            "hint": "Beantworte die Frage anhand dieser Passagen und nenne die Quelle. Wenn die Passagen nicht ausreichen, sage das ehrlich."}, None


def _tool_list_supervisions(args: dict, db: Session, user: User):
    from app.api.supervision import list_supervision_sessions
    try:
        return {"supervisions": list_supervision_sessions(db, user)}, None
    except Exception as e:  # noqa: BLE001
        return {"error": f"Konnte Supervisionen nicht laden: {e}"}, None


def _tool_get_supervision_prep(args: dict, db: Session, user: User):
    from app.api.supervision import get_prep_data
    try:
        data = get_prep_data(args.get("session_id"), db, user)
    except HTTPException as e:
        return {"error": e.detail}, None
    except Exception as e:  # noqa: BLE001
        return {"error": f"Konnte Vorbereitung nicht laden: {e}"}, None
    # Compact the payload so long transcripts/protocols don't blow the context.
    for p in data.get("patients", []):
        for s in p.get("sessions", []):
            proto = s.get("protocol")
            if proto and proto.get("text"):
                proto["text"] = _strip_html(proto["text"])[:800]
            recs = s.get("recordings", [])
            s["recordings"] = [{
                "id": r.get("id"),
                "media_type": r.get("media_type"),
                "transcript_excerpt": (r.get("transcript") or "")[:400] or None,
            } for r in recs]
    return data, None


def _tool_get_patients_near_limit(args: dict, db: Session, user: User):
    from app.db.model.model import PatientAntrag
    threshold = int(args.get("threshold") or 3)
    completed_status = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    if not completed_status:
        return {"patients": [], "info": "Kein Status COMPLETED vorhanden."}, None
    out = []
    for patient in db.query(Patient).filter(Patient.user_id == user.id).all():
        completed = db.query(SessionLog).join(SessionPatient).filter(
            SessionPatient.patient_id == patient.id,
            SessionLog.user_id == user.id,
            SessionLog.session_status_id == completed_status.id,
        ).count()
        if patient.therapy_hours_planned and patient.therapy_hours_planned > 0:
            total_allowed = int(patient.therapy_hours_planned)
        else:
            granted = db.query(PatientAntrag).filter(
                PatientAntrag.patient_id == patient.id,
                PatientAntrag.status == "GRANTED", PatientAntrag.is_active == True,  # noqa: E712
            ).all()
            total_allowed = sum(a.session_count for a in granted)
        if total_allowed > 0:
            remaining = total_allowed - completed
            if 0 <= remaining <= threshold:
                out.append({"patient_id": patient.id, "pseudonym": patient.pseudonym,
                            "completed_sessions": completed, "total_allowed": total_allowed,
                            "remaining_sessions": remaining})
    out.sort(key=lambda x: x["remaining_sessions"])
    return {"threshold": threshold, "patients": out}, None


def _tool_get_patient_antraege(args: dict, db: Session, user: User):
    from app.db.model.model import PatientAntrag
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    rows = db.query(PatientAntrag).filter(
        PatientAntrag.patient_id == patient.id, PatientAntrag.user_id == user.id
    ).order_by(PatientAntrag.created_at.desc()).all()
    return {
        "pseudonym": patient.pseudonym,
        "antraege": [{
            "antrag_id": a.id,
            "type": a.antrag_type,
            "session_count": a.session_count,
            "status": a.status,
            "granted_date": a.granted_date.isoformat() if a.granted_date else None,
            "has_bericht": bool((a.antrag_text or "").strip()),
            "notes": a.notes,
        } for a in rows],
    }, None


def _tool_get_education_progress(args: dict, db: Session, user: User):
    from app.db.model.model import EducationProgress, EducationSettings
    prog = db.query(EducationProgress).filter(EducationProgress.user_id == user.id).first()
    settings = db.query(EducationSettings).filter(EducationSettings.user_id == user.id).first()
    if not prog or not settings:
        return {"info": "Ausbildungsdaten sind noch nicht eingerichtet."}, None

    def row(need, done):
        need = need or 0
        done = done or 0
        return {"needed": need, "completed": round(done, 1), "remaining": round(max(0, need - done), 1)}

    return {"categories": {
        "praktische_ausbildung_pt1": row(settings.needed_hours_pt1, prog.completed_hours_pt1),
        "praktische_ausbildung_pt2": row(settings.needed_hours_pt2, prog.completed_hours_pt2),
        "einzel_supervision": row(settings.needed_hours_single_supervision, prog.completed_hours_single_supervision),
        "gruppen_supervision": row(settings.needed_hours_group_supervision, prog.completed_hours_group_supervision),
        "selbsterfahrung": row(settings.needed_hours_self_experience, prog.completed_hours_self_experience),
        "theorie_seminare": row(settings.needed_hours_seminars, prog.completed_hours_seminars),
        "einzel_gruppen_therapie": row(settings.needed_hours_private_therapy, prog.completed_hours_private_therapy),
    }}, None


def _tool_check_supervision_due(args: dict, db: Session, user: User):
    from app.db.model.model import EducationSettings
    settings = db.query(EducationSettings).filter(EducationSettings.user_id == user.id).first()
    interval = settings.interval_supervision_per_private_therapy if settings else None
    if not interval or interval <= 0:
        return {"info": "Kein Supervisionsintervall eingestellt (Ausbildung → Einstellungen)."}, None

    sup_ids = [r[0] for r in db.query(SessionType.id).filter(SessionType.code.like("%SUPERVISION%")).all()]
    ther_ids = [r[0] for r in db.query(SessionType.id).filter(SessionType.code.like("%THERAPIE%")).all()]
    completed_status = db.query(SessionStatus).filter(SessionStatus.code == "COMPLETED").first()
    due = []
    for patient in db.query(Patient).filter(Patient.user_id == user.id).all():
        # Only a *completed* supervision resets the counter — a planned/future one
        # is exactly what the therapist is preparing for.
        last_q = db.query(SessionLog).join(
            SessionPatient, SessionPatient.session_id == SessionLog.id
        ).filter(
            SessionPatient.patient_id == patient.id, SessionLog.user_id == user.id,
            SessionLog.session_type_id.in_(sup_ids or [-1]),
        )
        if completed_status:
            last_q = last_q.filter(SessionLog.session_status_id == completed_status.id)
        last_sup = last_q.order_by(SessionLog.date.desc()).first()
        q = db.query(SessionLog).join(SessionPatient, SessionPatient.session_id == SessionLog.id).filter(
            SessionPatient.patient_id == patient.id, SessionLog.user_id == user.id,
            SessionLog.session_type_id.in_(ther_ids or [-1]),
        )
        if last_sup:
            q = q.filter(SessionLog.date > last_sup.date)
        hours = sum((s.duration_hours or 0) for s in q.all())
        if hours >= interval:
            due.append({"patient_id": patient.id, "pseudonym": patient.pseudonym,
                        "therapy_hours_since_last_supervision": round(hours, 1),
                        "interval": interval,
                        "last_supervision": last_sup.date.isoformat() if last_sup else None})
    due.sort(key=lambda x: -x["therapy_hours_since_last_supervision"])
    return {"interval": interval, "due": due}, None


def _tool_suggest_epm_billing_code(args: dict, db: Session, user: User):
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    nxt = _compute_patient_next_epm(db, user.id, patient.id)
    code = _billing_code_for_epm(nxt) if nxt else None
    return {"pseudonym": patient.pseudonym, "next_epm": nxt, "billing_code": code,
            "hint": "Schlage diesen Code beim Anlegen der nächsten Sitzung vor." if nxt else "Kein Vorschlag ableitbar."}, None


def _tool_propose_add_highlight(args: dict, db: Session, user: User):
    from app.db.model.model import Highlight  # noqa: F401 — validates the model exists
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"), SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None
    label = (args.get("label") or "").strip()
    if not label:
        return {"error": "label ist erforderlich."}, None
    data = {"source_type": "note", "label": label, "note": (args.get("note") or "").strip() or None}
    if args.get("patient_id"):
        data["patient_id"] = args["patient_id"]
    summary = f"Highlight „{label}“ zur Supervision am {session.date.strftime('%d.%m.%Y')}"
    action = {"type": "add_highlight", "payload": {"session_id": session.id, "data": data}, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_add_supervision_todo(args: dict, db: Session, user: User):
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"), SessionLog.user_id == user.id
    ).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None
    text = (args.get("text") or "").strip()
    if not text:
        return {"error": "text ist erforderlich."}, None
    summary = f"Agenda-Punkt „{text[:60]}“ zur Supervision am {session.date.strftime('%d.%m.%Y')}"
    action = {"type": "add_supervision_todo", "payload": {"session_id": session.id, "data": {"text": text}}, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_draft_bericht(args: dict, db: Session, user: User):
    from app.db.model.model import PatientAntrag
    antrag = db.query(PatientAntrag).filter(
        PatientAntrag.id == args.get("antrag_id"), PatientAntrag.user_id == user.id
    ).first()
    if not antrag:
        return {"error": "Antrag nicht gefunden. Ermittle die antrag_id mit get_patient_antraege."}, None
    text = (args.get("bericht_text") or "").strip()
    if not text:
        return {"error": "bericht_text ist erforderlich."}, None
    summary = f"Berichtsentwurf für Antrag {antrag.antrag_type} (ID {antrag.id})"
    action = {"type": "draft_bericht", "payload": {"antrag_id": antrag.id, "data": {"antrag_text": text}}, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Entwurf wird dem Nutzer mit Bestätigen/Abbrechen angezeigt. Fasse kurz zusammen, was der Bericht enthält."}, action


def _call_sync_coro(coro):
    """Run a coroutine that contains no real await points to completion and
    return its value. Used to reuse the async finance/billing route functions
    (which are async-in-name only) from the synchronous tool executors."""
    try:
        coro.send(None)
    except StopIteration as e:
        return e.value
    raise RuntimeError("Route unexpectedly awaited.")


def _tool_get_agenda(args: dict, db: Session, user: User):
    from datetime import timedelta
    today = DateObj.today()
    try:
        start = datetime.strptime(args["start_date"], "%Y-%m-%d").date() if args.get("start_date") else today
        end = datetime.strptime(args["end_date"], "%Y-%m-%d").date() if args.get("end_date") else today + timedelta(days=7)
    except ValueError:
        return {"error": "Ungültiges Datum, erwartet YYYY-MM-DD."}, None
    sessions = db.query(SessionLog).filter(
        SessionLog.user_id == user.id, SessionLog.date >= start, SessionLog.date <= end,
    ).order_by(SessionLog.date.asc()).all()
    return {"from": str(start), "to": str(end), "count": len(sessions),
            "sessions": [_session_to_dict(s) for s in sessions]}, None


def _tool_get_finance_summary(args: dict, db: Session, user: User):
    from app.api.finances import get_income_summary
    try:
        data = _call_sync_coro(get_income_summary(user, db))
    except Exception as e:  # noqa: BLE001
        return {"error": f"Konnte Finanzübersicht nicht laden: {e}"}, None
    return {k: data.get(k) for k in (
        "therapy_income_monthly", "sidejob_income_monthly", "session_costs_monthly",
        "total_monthly", "total_annual",
    )}, None


def _tool_get_quarter_billing(args: dict, db: Session, user: User):
    from app.api.sessions import get_quarter_billing
    try:
        data = _call_sync_coro(get_quarter_billing(int(args.get("year")), int(args.get("quarter")), user, db))
    except HTTPException as e:
        return {"error": e.detail}, None
    except Exception as e:  # noqa: BLE001
        return {"error": f"Konnte Quartalsabrechnung nicht laden: {e}"}, None
    return data, None


def _tool_get_supervision_highlights(args: dict, db: Session, user: User):
    from app.api.supervision import list_highlights
    try:
        return {"highlights": list_highlights(args.get("session_id"), db, user)}, None
    except HTTPException as e:
        return {"error": e.detail}, None


def _tool_compare_protocols(args: dict, db: Session, user: User):
    from app.db.model.model import Diagnose
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    limit = max(1, min(int(args.get("limit") or 5), 12))
    session_ids = [r[0] for r in db.query(SessionPatient.session_id).filter(
        SessionPatient.patient_id == patient.id).all()]
    protos = []
    if session_ids:
        protos = db.query(SessionProtocol).join(SessionLog).filter(
            SessionProtocol.session_id.in_(session_ids), SessionLog.user_id == user.id,
        ).order_by(SessionLog.date.desc()).limit(limit).all()
    diagnoses = db.query(Diagnose).filter(Diagnose.patient_id == patient.id, Diagnose.is_active == True).all()  # noqa: E712
    return {
        "pseudonym": patient.pseudonym,
        "diagnoses": [{"icd10_code": d.icd10_code, "title": d.title} for d in diagnoses],
        "protocols": [{
            "date": str(p.session.date) if p.session else None,
            "title": p.protocol_title,
            "excerpt": _strip_html(p.protocol_text)[:600],
        } for p in protos],
        "hint": "Vergleiche die Protokolle chronologisch und beschreibe den Verlauf.",
    }, None


def _tool_get_supervisors(args: dict, db: Session, user: User):
    from app.db.model.model import Supervisor
    rows = db.query(Supervisor).filter(Supervisor.user_id == user.id).order_by(Supervisor.name).all()
    return {"supervisors": [{"supervisor_id": s.id, "name": s.name, "cost_per_hour": s.cost_per_hour,
                             "is_active": s.is_active} for s in rows]}, None


def _tool_get_session_recordings(args: dict, db: Session, user: User):
    from app.db.model.model import SessionRecording
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"), SessionLog.user_id == user.id).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None
    recs = db.query(SessionRecording).filter(
        SessionRecording.session_id == session.id, SessionRecording.user_id == user.id).all()
    if not recs:
        return {"info": "Für diese Sitzung sind keine Aufnahmen vorhanden."}, None
    return {"session_id": session.id, "recordings": [{
        "id": r.id,
        "media_type": getattr(r, "media_type", None) or "audio",
        "transcript_status": r.transcript_status,
        "transcript": (r.transcript or "")[:4000] or None,
    } for r in recs]}, None


def _tool_draft_amdp_befund(args: dict, db: Session, user: User):
    from app.db.model.model import Diagnose, PatientSummary
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    summary = db.query(PatientSummary).filter(PatientSummary.patient_id == patient.id).first()
    diagnoses = db.query(Diagnose).filter(Diagnose.patient_id == patient.id).all()
    session_ids = [r[0] for r in db.query(SessionPatient.session_id).filter(
        SessionPatient.patient_id == patient.id).all()]
    excerpts = []
    if session_ids:
        for p in db.query(SessionProtocol).join(SessionLog).filter(
            SessionProtocol.session_id.in_(session_ids), SessionLog.user_id == user.id,
        ).order_by(SessionLog.date.desc()).limit(4).all():
            excerpts.append({"date": str(p.session.date) if p.session else None,
                             "excerpt": _strip_html(p.protocol_text)[:600]})
    from app.services.patient_summary_service import summary_context_text
    return {
        "pseudonym": patient.pseudonym,
        "summary": summary_context_text(summary) or None,
        "diagnoses": [{"icd10_code": d.icd10_code, "title": d.title, "severity": d.severity} for d in diagnoses],
        "recent_protocols": excerpts,
        "hint": ("Formuliere aus diesem Material einen strukturierten psychopathologischen Befund nach AMDP-System "
                 "(Bewusstsein, Orientierung, Aufmerksamkeit/Gedächtnis, formales/inhaltliches Denken, "
                 "Wahrnehmung, Ich-Störungen, Affekt, Antrieb/Psychomotorik, Suizidalität). "
                 "Nenne nur, was durch das Material belegt ist, und achte strikt auf Pseudonymisierung."),
    }, None


def _tool_propose_create_diagnose(args: dict, db: Session, user: User):
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    title = (args.get("title") or "").strip()
    if not title:
        return {"error": "title ist erforderlich."}, None
    payload = {
        "patient_id": patient.id,
        "icd10_code": (args.get("icd10_code") or "").strip() or None,
        "title": title,
        "description": (args.get("description") or "").strip() or None,
        "severity": (args.get("severity") or "").strip() or None,
        "is_active": True,
    }
    summary = f"Diagnose {payload['icd10_code'] or ''} {title} für {patient.pseudonym}".strip()
    action = {"type": "create_diagnose", "payload": payload, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_create_antrag(args: dict, db: Session, user: User):
    patient = db.query(Patient).filter(Patient.id == args.get("patient_id"), Patient.user_id == user.id).first()
    if not patient:
        return {"error": "Patient nicht gefunden."}, None
    atype = (args.get("antrag_type") or "").strip().upper()
    valid = {"SPRECHSTUNDE", "PROBATORIK", "KZT1", "KZT2", "LZT"}
    if atype not in valid:
        return {"error": f"Ungültiger antrag_type. Erlaubt: {', '.join(sorted(valid))}."}, None
    try:
        count = int(args.get("session_count"))
    except (TypeError, ValueError):
        return {"error": "session_count muss eine Zahl sein."}, None
    payload = {"patient_id": patient.id, "antrag_type": atype, "session_count": count,
               "status": "DRAFT", "notes": (args.get("notes") or "").strip() or None}
    summary = f"Antrag {atype} über {count} Sitzungen für {patient.pseudonym}"
    action = {"type": "create_antrag", "payload": payload, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_assign_supervisor(args: dict, db: Session, user: User):
    from app.db.model.model import Supervisor
    session = db.query(SessionLog).filter(
        SessionLog.id == args.get("session_id"), SessionLog.user_id == user.id).first()
    if not session:
        return {"error": "Sitzung nicht gefunden."}, None
    supervisor = db.query(Supervisor).filter(
        Supervisor.id == args.get("supervisor_id"), Supervisor.user_id == user.id).first()
    if not supervisor:
        return {"error": "Supervisor:in nicht gefunden. Nutze get_supervisors."}, None
    cost = (supervisor.cost_per_hour or 0) * (session.duration_hours or 0)
    summary = (f"{supervisor.name} der Supervision am {session.date.strftime('%d.%m.%Y')} zuordnen "
               f"(Kosten dann {cost:.2f} €)")
    action = {"type": "assign_supervisor",
              "payload": {"session_id": session.id, "data": {"supervisor_id": supervisor.id}},
              "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_schedule_recurring(args: dict, db: Session, user: User):
    try:
        start = datetime.strptime(str(args.get("date", "")), "%Y-%m-%d").date()
    except ValueError:
        return {"error": "Ungültiges Datum, erwartet YYYY-MM-DD."}, None
    session_type = db.query(SessionType).filter(SessionType.id == args.get("session_type_id")).first()
    if not session_type:
        return {"error": "Unbekannte session_type_id. Nutze eine ID aus der Referenzliste."}, None
    interval = (args.get("recurrence_interval") or "").strip().lower()
    if interval not in ("daily", "weekly", "monthly", "custom"):
        return {"error": "recurrence_interval muss daily, weekly, monthly oder custom sein."}, None
    patient_names = []
    for pid in args.get("patient_ids") or []:
        p = db.query(Patient).filter(Patient.id == pid, Patient.user_id == user.id).first()
        if not p:
            return {"error": f"Patient mit ID {pid} nicht gefunden."}, None
        patient_names.append(p.pseudonym)
    payload = {
        "session_type_id": session_type.id,
        "date": str(start),
        "duration_hours": float(args.get("duration_hours") or 1.0),
        "patient_ids": args.get("patient_ids") or None,
        "recurrence_interval": interval,
        "recurrence_interval_days": args.get("recurrence_interval_days"),
        "recurrence_end_date": args.get("recurrence_end_date"),
        "notes": (args.get("notes") or "").strip() or None,
    }
    label = {"daily": "täglich", "weekly": "wöchentlich", "monthly": "monatlich", "custom": "benutzerdefiniert"}[interval]
    summary = f"{session_type.name}-Serie ({label}) ab {start.strftime('%d.%m.%Y')}"
    if patient_names:
        summary += f", Patient(en): {', '.join(patient_names)}"
    action = {"type": "create_recurring", "payload": payload, "summary": summary}
    return {"status": "proposal_created", "summary": summary,
            "hint": "Der Vorschlag wird dem Nutzer mit Bestätigen/Abbrechen angezeigt."}, action


def _tool_propose_document_edit(args: dict, db: Session, user: User):
    """No-op executor — the actual HTML assembly from block edits is handled
    by the caller in ai_completion.py which has the original_blocks context.
    This executor only exists so the tool loop doesn't error on an unknown name."""
    return {"status": "edit_proposed", "summary": args.get("summary", "")}, None


ASSISTANT_TOOL_EXECUTORS = {
    "list_sessions": _tool_list_sessions,
    "get_session_details": _tool_get_session_details,
    "propose_create_session": _tool_propose_create_session,
    "propose_update_session": _tool_propose_update_session,
    "propose_delete_session": _tool_propose_delete_session,
    "list_patients": _tool_list_patients,
    "propose_create_patient": _tool_propose_create_patient,
    "propose_update_patient": _tool_propose_update_patient,
    "get_patient_protocols": _tool_get_patient_protocols,
    "get_protocol": _tool_get_protocol,
    "get_patient_diagnoses": _tool_get_patient_diagnoses,
    "propose_create_protocol": _tool_propose_create_protocol,
    "search_protocols": _tool_search_protocols,
    "get_statistics": _tool_get_statistics,
    "list_session_attachments": _tool_list_session_attachments,
    "lookup_icd10": _tool_lookup_icd10,
    "get_patient_summary": _tool_get_patient_summary,
    "ask_wiki": _tool_ask_wiki,
    "list_supervisions": _tool_list_supervisions,
    "get_supervision_prep": _tool_get_supervision_prep,
    "get_patients_near_limit": _tool_get_patients_near_limit,
    "get_patient_antraege": _tool_get_patient_antraege,
    "get_education_progress": _tool_get_education_progress,
    "check_supervision_due": _tool_check_supervision_due,
    "suggest_epm_billing_code": _tool_suggest_epm_billing_code,
    "propose_add_highlight": _tool_propose_add_highlight,
    "propose_add_supervision_todo": _tool_propose_add_supervision_todo,
    "propose_draft_bericht": _tool_propose_draft_bericht,
    "get_agenda": _tool_get_agenda,
    "get_finance_summary": _tool_get_finance_summary,
    "get_quarter_billing": _tool_get_quarter_billing,
    "get_supervision_highlights": _tool_get_supervision_highlights,
    "compare_protocols": _tool_compare_protocols,
    "get_supervisors": _tool_get_supervisors,
    "get_session_recordings": _tool_get_session_recordings,
    "draft_amdp_befund": _tool_draft_amdp_befund,
    "propose_create_diagnose": _tool_propose_create_diagnose,
    "propose_create_antrag": _tool_propose_create_antrag,
    "propose_assign_supervisor": _tool_propose_assign_supervisor,
    "propose_schedule_recurring": _tool_propose_schedule_recurring,
    "propose_document_edit": _tool_propose_document_edit,
}

# Small local models silently return an *empty*
# completion — no text, no tool call — once the tool list grows past ~20
# definitions. Anthropic/Azure/Google handle the full 39-tool set fine, so this
# cap only applies to the local provider: expose a curated essential subset that
# covers the common therapist workflows and keeps the count safely under the
# limit. Any tool not in this set is simply unavailable when chatting locally.
LOCAL_ASSISTANT_TOOL_NAMES = {
    "list_sessions", "get_session_details", "list_patients",
    "get_patient_protocols", "get_protocol", "get_patient_diagnoses", "get_patient_summary",
    "get_patient_antraege", "search_protocols", "lookup_icd10", "ask_wiki", "get_agenda",
    "propose_create_session", "propose_update_session", "propose_delete_session",
    "propose_create_patient", "propose_create_protocol", "propose_add_highlight",
}
LOCAL_ASSISTANT_TOOLS = [
    t for t in ASSISTANT_TOOLS if t["function"]["name"] in LOCAL_ASSISTANT_TOOL_NAMES
]

# The one tool a local model may call in a second, otherwise-forbidden round —
# see local_step_tools() below.
GET_PROTOCOL_TOOL = [t for t in ASSISTANT_TOOLS if t["function"]["name"] == "get_protocol"]


def local_step_tools(messages: list[dict], base_tools: list[dict]) -> list[dict] | None:
    """Tool exposure for one local-model step.

    Full base_tools while gathering (first step). If the *only* call made so
    far was get_patient_summary, allow exactly one more round exposing only
    get_protocol — the summary's citation tags ([P12 - date]) name a
    protocol_id, so the model can pull that one document's full text without
    re-fetching or re-injecting the whole summary. Every other case strips
    tools entirely: weak local models blank out or answer generically when
    handed a large tool list alongside results they should be summarising.
    """
    tool_rounds = [m for m in messages if m.get("role") == "assistant" and m.get("tool_calls")]
    if not tool_rounds:
        return base_tools
    if len(tool_rounds) == 1:
        names = {tc.get("function", {}).get("name") for tc in tool_rounds[0]["tool_calls"]}
        if names == {"get_patient_summary"}:
            return GET_PROTOCOL_TOOL
    return None


def _assistant_tools_for(provider: str) -> list[dict]:
    """Full toolset for cloud providers; a capped subset for local models."""
    return LOCAL_ASSISTANT_TOOLS if provider == "local" else ASSISTANT_TOOLS
