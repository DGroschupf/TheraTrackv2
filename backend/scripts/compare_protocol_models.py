#!/usr/bin/env python3
"""Vergleicht lokale Modelle für die Protokoll-Generierung.

Schickt dieselben Testprotokolle (Therapeuten-Stichpunkte) an mehrere Modelle
und gibt die Outputs nacheinander samt Laufzeit aus, zusätzlich als Markdown-
Datei zum bequemen Vergleichen.

Verwendung:
    python scripts/compare_protocol_models.py                      # eingebaute Testfälle
    python scripts/compare_protocol_models.py notizen1.txt notizen2.txt
    python scripts/compare_protocol_models.py --models mlx-community/Qwen3-14B-4bit

Voraussetzung: der lokale Server läuft und die Modelle sind vorhanden — MLX auf
localhost:8080 (`mlx_lm.server --model mlx-community/Qwen3-14B-4bit --port 8080`)
bzw. Ollama auf localhost:11434 (`ollama pull qwen3:14b`). Die Basis-URL kommt aus
local_backend, lässt sich aber mit --base-url überschreiben.
"""

import argparse
import ast
import sys
import time
from pathlib import Path

from openai import OpenAI

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services import local_backend  # noqa: E402

OLLAMA_BASE_URL = local_backend.BASE_URL
DEFAULT_MODELS = [local_backend.MODEL_PROTOCOL, local_backend.MODEL_INLINE]
OUTPUT_FILE = Path(__file__).parent / "model_comparison_output.md"

# Modelle, die Ollamas natives Thinking unterstützen (think=false erzwingen,
# sonst denkt das Modell standardmäßig und wird 5-10x langsamer). Unter MLX ist
# das leer — dort steuert der Prompt das Nachdenken.
NATIVE_THINK_PREFIXES = local_backend.NATIVE_THINK_PREFIXES

SAMPLE_TRANSCRIPTS = {
    "Depression / Schlafprobleme": (
        "Patient kommt erschöpft, berichtet weiter Schlafprobleme, grübelt nachts über "
        "Arbeit. Macht sich Vorwürfe wegen Fehler letzten Monat, weint kurz beim Thema "
        "Vater. Antrieb etwas besser als letzte Woche, hat einmal Sport gemacht. "
        "Medikamente nimmt er regelmäßig, Suizidalität verneint. Hausaufgabe "
        "(Aktivitätenplan) nur teilweise gemacht, sagt 'keine Kraft'. Heute weiter an "
        "negativen automatischen Gedanken gearbeitet, kognitive Umstrukturierung "
        "'ich bin ein Versager'. Diagnose F32.1."
    ),
    "Soziale Phobie / Exposition": (
        "Patientin berichtet von starker Anspannung vor Teammeeting am Dienstag, "
        "Herzrasen, Zittern, Angst sich zu blamieren. Hat Meeting durchgestanden "
        "(Exposition vereinbart letzte Stunde), danach starke Erleichterung. "
        "Vermeidung beim Mittagessen in der Kantine weiterhin. SUDS in der Situation "
        "bei 75, nach 20 Min auf 40 gefallen. Heute Psychoedukation Angstkurve "
        "wiederholt, neue Expositionsübung geplant: Wortmeldung im nächsten Meeting. "
        "Hausaufgabe: Angsttagebuch weiterführen. Diagnose F40.1."
    ),
}


def load_system_prompt() -> str:
    """PROTOCOL_SYSTEM_PROMPT aus ai_service.py lesen, ohne das Modul zu
    importieren (der Import würde German-MedBERT laden, ~400 MB)."""
    source_path = Path(__file__).parents[1] / "app" / "services" / "ai_service.py"
    tree = ast.parse(source_path.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == "PROTOCOL_SYSTEM_PROMPT":
                    return node.value.value
    raise RuntimeError("PROTOCOL_SYSTEM_PROMPT nicht in ai_service.py gefunden")


def run_model(client: OpenAI, model: str, system_prompt: str, transcript: str) -> tuple[str, float]:
    extra_body = {"think": False} if model.startswith(NATIVE_THINK_PREFIXES) else {}
    start = time.perf_counter()
    response = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": transcript},
        ],
        temperature=0.3,
        extra_body=extra_body,
    )
    duration = time.perf_counter() - start
    return (response.choices[0].message.content or "").strip(), duration


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("transcripts", nargs="*", help="Textdateien mit Therapeuten-Notizen (optional)")
    parser.add_argument("--models", nargs="+", default=DEFAULT_MODELS, help=f"Zu vergleichende Ollama-Modelle (Standard: {' '.join(DEFAULT_MODELS)})")
    args = parser.parse_args()

    if args.transcripts:
        cases = {Path(p).name: Path(p).read_text(encoding="utf-8").strip() for p in args.transcripts}
    else:
        cases = SAMPLE_TRANSCRIPTS
        print("Keine Dateien angegeben – verwende die eingebauten Testfälle.\n")

    system_prompt = load_system_prompt()
    client = OpenAI(base_url=OLLAMA_BASE_URL, api_key="ollama")

    report = ["# Modellvergleich Protokoll-Generierung\n"]
    timings: list[tuple[str, str, float, int]] = []

    for case_name, transcript in cases.items():
        header = f"## Testfall: {case_name}"
        print(f"\n{'=' * 70}\n{header}\n{'=' * 70}")
        report.append(f"\n{header}\n\n**Input:**\n\n> {transcript}\n")

        for model in args.models:
            print(f"\n--- {model} (läuft…) ---")
            try:
                output, duration = run_model(client, model, system_prompt, transcript)
            except Exception as e:
                print(f"FEHLER bei {model}: {e}")
                print("Ist das Modell gepullt? (ollama pull " + model + ")")
                report.append(f"\n### {model}\n\nFEHLER: {e}\n")
                continue
            print(f"--- {model} ({duration:.1f}s, {len(output)} Zeichen) ---\n")
            print(output)
            report.append(f"\n### {model} ({duration:.1f}s)\n\n{output}\n")
            timings.append((case_name, model, duration, len(output)))

    if timings:
        print(f"\n{'=' * 70}\nZusammenfassung\n{'=' * 70}")
        report.append("\n## Zusammenfassung\n\n| Testfall | Modell | Dauer | Länge |\n|---|---|---|---|")
        for case_name, model, duration, length in timings:
            line = f"{case_name:<35} {model:<22} {duration:6.1f}s {length:6d} Zeichen"
            print(line)
            report.append(f"| {case_name} | {model} | {duration:.1f}s | {length} |")

    OUTPUT_FILE.write_text("\n".join(report), encoding="utf-8")
    print(f"\nVollständiger Bericht: {OUTPUT_FILE}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
