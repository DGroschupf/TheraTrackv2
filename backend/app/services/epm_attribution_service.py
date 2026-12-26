"""AI-based extraction of antrag-phase + in-phase session number out of a
protocol header's "Sitzung Nr..." field, for headers the plain regex parser
couldn't resolve to a cumulative session number (e.g. "Sitzung Nr.: KZT 1; S4").

The LLM only does the flexible text-extraction part (arbitrary header
phrasing); turning the extracted (antrag_type, phase_session_no) pair into a
canonical EPM code is fixed arithmetic — see app.utils.epm.epm_from_antrag_phase.
Never raises: any provider/parse failure just leaves those entries unattributed
so /import/preview* stays usable without AI configured.
"""
import json

from fastapi import Request

from app.utils.epm import epm_from_antrag_phase, epm_from_session_no

CHUNK_SIZE = 25

_SYSTEM_PROMPT = """\
Du bist ein Extraktionsassistent für eine Psychotherapie-Praxissoftware.
Du bekommst eine Liste roher "Sitzung Nr..."-Kopfzeilen-Ausschnitte aus importierten
Word-Protokollen. Jeder Ausschnitt beschreibt entweder:
- eine laufende Sitzungsnummer ohne Antrags-Phase (z.B. "Sitzung Nr.: 15") — dann ist
  KEINE Phase erkennbar; antrag_type und phase_session_no sind beide null.
- ODER einen Antrags-Phasen-Code mit einer Sitzung innerhalb dieser Phase (z.B.
  "Sitzung Nr.: KZT 1; S4" bedeutet: Phase KZT1 (erste Kurzzeittherapie), 4. Sitzung
  innerhalb dieser Phase → antrag_type="KZT1", phase_session_no=4).

## Gültige antrag_type-Werte
- "PROBATORIK" (Probatorik-Sitzungen, P1-P6)
- "KZT1" (Kurzzeittherapie 1)
- "KZT2" (Kurzzeittherapie 2)
- "LZT" (Langzeittherapie)
- null, wenn keine Phase erkennbar ist (reine laufende Nummer)

## Beispiele
- "Sitzung Nr.: 15" → antrag_type=null, phase_session_no=null
- "Sitzung Nr.: KZT 1; S4" → antrag_type="KZT1", phase_session_no=4
- "Sitzung Nr.: KZT1 S4" → antrag_type="KZT1", phase_session_no=4
- "Sitzung Nr.: 43; LZT S13" → antrag_type="LZT", phase_session_no=13
- "Sitzung Nr.: KZT 2; S9" → antrag_type="KZT2", phase_session_no=9

Errechne NICHTS (keine EPM-Codes, keine Additionen) — extrahiere nur antrag_type und
phase_session_no wörtlich aus dem Text.

## Ausgabeformat
Antworte AUSSCHLIESSLICH mit einem JSON-Array. Kein Markdown, keine Erklärungen, keine
Codeblöcke. Jedes Element:
- "index": int (0-basiert, Position im Input-Array)
- "antrag_type": string oder null
- "phase_session_no": int oder null
"""


def _parse_chunk(raw: str) -> list:
    """Strip optional code fences and parse the JSON array from one chunk."""
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        first_nl = cleaned.index("\n")
        cleaned = cleaned[first_nl + 1:]
    if cleaned.endswith("```"):
        cleaned = cleaned[:-3]
    return json.loads(cleaned.strip())


def _default_attribution() -> dict:
    return {"antrag_type_detected": None, "phase_session_no": None, "epm_computed": None}


async def attribute_epm_for_texts(texts: list[str | None], http_request: Request) -> list[dict]:
    """Per input text: {antrag_type_detected, phase_session_no, epm_computed}.

    Entries whose text is falsy pass straight through with all-None defaults —
    no AI call spent on protocols the regex parser already resolved cleanly.
    Any provider/JSON failure leaves that chunk's entries at defaults; callers
    never need their own try/except.
    """
    results = [_default_attribution() for _ in texts]
    pending = [(i, t) for i, t in enumerate(texts) if t]
    if not pending:
        return results

    from app.api.ai_completion import _dispatch_text, get_provider
    provider = get_provider(http_request)

    for start in range(0, len(pending), CHUNK_SIZE):
        chunk = pending[start:start + CHUNK_SIZE]
        chunk_for_prompt = [{"index": li, "text": t} for li, (_, t) in enumerate(chunk)]
        user_msg = (
            f"Extrahiere antrag_type und phase_session_no aus diesen {len(chunk_for_prompt)} "
            f"Kopfzeilen-Ausschnitten:\n\n{json.dumps(chunk_for_prompt, ensure_ascii=False, indent=2)}"
        )
        try:
            raw = await _dispatch_text(provider, http_request, _SYSTEM_PROMPT, user_msg, max_tokens=1024)
            for item in _parse_chunk(raw):
                li = item.get("index", -1)
                if not (0 <= li < len(chunk)):
                    continue
                orig_index, _ = chunk[li]
                antrag_type = item.get("antrag_type")
                if not isinstance(antrag_type, str):
                    antrag_type = None
                try:
                    phase_no = int(item.get("phase_session_no"))
                except (TypeError, ValueError):
                    phase_no = None
                results[orig_index] = {
                    "antrag_type_detected": antrag_type,
                    "phase_session_no": phase_no,
                    "epm_computed": epm_from_antrag_phase(antrag_type, phase_no),
                }
        except Exception as e:  # noqa: BLE001 - best-effort enrichment, never blocks the import
            print(f"epm_attribution_service chunk {start}-{start + len(chunk)} error: {e}")
            continue

    return results


async def attribute_protocols(protocols: list[dict], http_request: Request) -> list[dict]:
    """Enrich parsed protocols with a canonical EPM code (epm_computed).

    Two paths, both ending in the same fixed arithmetic (never LLM math):
    - A plain cumulative "Sitzung Nr.: N" (session_no resolved by the regex
      parser) maps deterministically via epm_from_session_no — no AI call.
    - An antrag-phase marker the regex couldn't resolve to a number (e.g.
      "Sitzung Nr.: KZT 1; S4", session_no is None but session_marker_raw is
      set) needs the AI to read out (antrag_type, phase_session_no) from the
      free-text field before epm_from_antrag_phase can run.

    Returns a new list; does not mutate the input dicts.
    """
    deterministic: list[dict | None] = [None] * len(protocols)
    texts: list[str | None] = [None] * len(protocols)
    for i, p in enumerate(protocols):
        session_no = p.get("session_no")
        if session_no is not None:
            deterministic[i] = {
                "antrag_type_detected": None,
                "phase_session_no": None,
                "epm_computed": epm_from_session_no(session_no),
            }
        else:
            texts[i] = p.get("session_marker_raw")

    attributions = await attribute_epm_for_texts(texts, http_request)
    merged = [d if d is not None else a for d, a in zip(deterministic, attributions)]
    return [{**p, **a} for p, a in zip(protocols, merged)]
