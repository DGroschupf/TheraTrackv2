/**
 * Curated local-model choices offered in Settings → KI & Automatisierung.
 *
 * MLX only (see local_backend.py) — Ollama already has its own model library
 * with its own pull/delete semantics and is the secondary (Windows) path, so
 * it is not part of this picker. Sizes are the published mlx-community repo
 * size; `reasoning` is informational only (shown in the UI), never a filter —
 * an always-on- or no-reasoning model is a legitimate choice, not a disqualifier.
 *
 * `rank` orders the picker within a role, best-fit first (lower = more
 * recommended); it is a judgment call, not a benchmark score, and ties are
 * broken by list order. `recommendedFor` is the one-line "pick me if…" shown
 * above the fold — `note` carries the fuller reasoning/caveats.
 *
 * Keep in sync with the research behind this list (docs/AI_TOOLS.md /
 * conversation history); re-review periodically as mlx-lm and mlx-community
 * both move fast.
 */

const CHAT_MODELS = [
  {
    tag: 'mlx-community/Qwen3-14B-4bit',
    label: 'Qwen 3 · 14B (4-bit)',
    role: 'protocol',
    bytes: 8.31e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 1,
    recommendedFor: 'Standardwahl — bester geprüfter Tool-Calling-Erfolg, für 24 GB+ Macs.',
    note: 'Aktueller Standard. Beste bisher geprüfte Tool-Calling-Zuverlässigkeit; seit dem Rückbau von Qwen3.8-27B stabil auf 24 GB. Klassische Full-Attention — KV-Cache wächst bei sehr langen Protokollen linear mit, im Rahmen des 32k-Kontextlimits der App aber unkritisch.',
  },
  {
    tag: 'mlx-community/Qwen3.5-9B-4bit',
    label: 'Qwen 3.5 · 9B (4-bit)',
    role: 'protocol',
    bytes: 5.95e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 2,
    recommendedFor: 'Wenn mehr RAM-Puffer gewünscht ist oder Protokolle lang werden.',
    note: 'Leichtere Alternative zum 14B-Standard (2,4 GB kleiner), offizieller mlx-community-Quant. Hybrid-Architektur mit linearer Aufmerksamkeit in 3 von 4 Layern — KV-Cache wächst bei langen Protokollen deutlich langsamer als bei den anderen (klassische Full-Attention). Für Agenten-/Tool-Einsatz RL-trainiert, nicht nur Chat-Template. (Das kursierende "Qwen 3.8 9B" ist kein Alibaba-Modell, sondern ein ungeprüfter Drittanbieter-Distill dieser Basis — deshalb hier die offizielle Basis statt jenes Quants.)',
  },
  {
    tag: 'mlx-community/Ministral-3-14B-Instruct-2512-4bit',
    label: 'Ministral 3 · 14B (4-bit)',
    role: 'protocol',
    bytes: 8.42e9,
    license: 'Apache 2.0',
    reasoning: 'separate-model',
    rank: 3,
    recommendedFor: 'Wenn explizit auf Deutsch/EU-Sprachen optimiert wichtiger ist als KV-Cache-Effizienz.',
    note: 'Natives Tool-Calling, von Mistral explizit mit Deutsch-Unterstützung beworben. Denkmodus ist ein eigenes Checkpoint (kein Umschalter) — Reasoning-An/Aus in der UI wirkt hier nicht. Klassische Full-Attention, größter Speicherbedarf der Liste.',
  },
  {
    tag: 'mlx-community/Ministral-3-8B-Instruct-2512-4bit',
    label: 'Ministral 3 · 8B (4-bit)',
    role: 'protocol',
    bytes: 5.6e9,
    license: 'Apache 2.0',
    reasoning: 'separate-model',
    rank: 4,
    recommendedFor: 'Leichteste Option bei knappem Speicher (16 GB Macs) mit Deutsch-Fokus.',
    note: 'Leichtere Ministral-Variante (2,8 GB kleiner als die 14B), gleiche Architektur und Deutsch-/Europa-Sprachstärke. Tool-Calling-Zuverlässigkeit in dieser Größe noch nicht selbst benchmarkt — vor produktivem Einsatz mit den eigenen Tools testen.',
  },
  {
    tag: 'mlx-community/gemma-4-12B-it-4bit',
    label: 'Gemma 4 · 12B (4-bit)',
    role: 'protocol',
    bytes: 6.74e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 5,
    recommendedFor: 'Nur zum Ausprobieren — kein Tool-Calling-Nachweis für diese Größe.',
    note: 'Neuere Architektur, kleinster Speicherbedarf der Liste, natives Denk-Umschalten. Kein Tool-Calling-Benchmark für die 12B-Größe gefunden — vor produktivem Einsatz selbst mit den eigenen Tools testen.',
  },
]

const INLINE_MODELS = [
  {
    tag: 'mlx-community/Qwen3.5-2B-4bit',
    label: 'Qwen 3.5 · 2B (4-bit)',
    role: 'inline',
    bytes: 1.4e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 1,
    recommendedFor: 'Standardwahl für Inline-Vorschläge.',
    note: 'Aktueller Standard. Architektur mit viel linearer Aufmerksamkeit — bleibt bei wachsendem Notiztext schneller als ein klassisches Modell dieser Größe.',
  },
  {
    tag: 'mlx-community/Qwen3-1.7B-4bit',
    label: 'Qwen 3 · 1.7B (4-bit)',
    role: 'inline',
    bytes: 0.97e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 2,
    recommendedFor: 'Kleinster Speicherbedarf, wenn jedes GB zählt.',
    note: 'Konservative Alternative aus derselben, lange bewährten Modellfamilie wie das Hauptmodell.',
  },
  {
    tag: 'mlx-community/SmolLM3-3B-Base-4bit',
    label: 'SmolLM3 · 3B Base (4-bit)',
    role: 'inline',
    bytes: 1.73e9,
    license: 'Apache 2.0',
    reasoning: 'toggle',
    rank: 3,
    recommendedFor: 'Wenn Deutsch-Qualität bei Inline-Vorschlägen konkret belegt sein soll.',
    note: 'Bisher einziges Modell dieser Größe mit direkt belegtem Deutsch-Benchmark (Flores-200). Etwas größer, klassische Architektur ohne den Langkontext-Vorteil von Qwen 3.5.',
  },
]

const ALL_MODELS = [...CHAT_MODELS, ...INLINE_MODELS]

const DEFAULT_TAG = { protocol: 'mlx-community/Qwen3-14B-4bit', inline: 'mlx-community/Qwen3.5-2B-4bit' }

module.exports = { ALL_MODELS, CHAT_MODELS, INLINE_MODELS, DEFAULT_TAG }
