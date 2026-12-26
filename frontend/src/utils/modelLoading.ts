// Polls the local-model residency view so the UI can say "Modell wird geladen"
// instead of showing an unexplained pause.
//
// A cold model load is tens of seconds off disk, during which the server
// sends nothing at all and the app looks stuck.
//
// On the Ollama fallback the model may not even be on disk the first time:
// the installer only ships the chat model, and that download is minutes long.
// The same view reports it. MLX reports no downloads (weights come from the
// Hugging Face cache), so only the loading branch fires there.
//
// One poller is shared by every subscriber: the widgets that care are mounted
// at the same time, and each one polling separately would triple the requests.

import { useEffect, useState } from 'react'
import { aiService, modelDisplayName, type ModelResidency } from '../services/api'

const POLL_INTERVAL_MS = 2000

let subscribers = new Set<(state: ModelResidency | null) => void>()
let timer: ReturnType<typeof setInterval> | null = null
let latest: ModelResidency | null = null

async function poll(): Promise<void> {
  try {
    const res = await aiService.getLocalQueue()
    latest = res.data.models ?? null
  } catch {
    // Backend unreachable or locked — report "unknown", never a stale claim
    // that a model is loading.
    latest = null
  }
  subscribers.forEach(fn => fn(latest))
}

function subscribe(fn: (state: ModelResidency | null) => void): () => void {
  subscribers.add(fn)
  fn(latest)
  if (!timer) {
    void poll()
    timer = setInterval(() => void poll(), POLL_INTERVAL_MS)
  }
  return () => {
    subscribers.delete(fn)
    if (subscribers.size === 0 && timer) {
      clearInterval(timer)
      timer = null
      latest = null
    }
  }
}

/** Residency state, or null while unknown. Polls only while something is mounted. */
export function useModelResidency(enabled: boolean = true): ModelResidency | null {
  const [state, setState] = useState<ModelResidency | null>(null)

  useEffect(() => {
    if (!enabled) {
      setState(null)
      return
    }
    return subscribe(setState)
  }, [enabled])

  return state
}

/**
 * German status line for a model load in progress, or null when nothing is
 * loading. Naming the model matters: the wait is the model's size, so "Qwen 3
 * wird geladen" explains a delay that a bare spinner does not.
 */
export function modelLoadingMessage(state: ModelResidency | null): string | null {
  if (!state) return null

  // A download outranks a load: it is the far longer wait, and it only happens
  // once per model, so saying so is what keeps the delay from looking like a bug.
  const downloads = Object.entries(state.downloading ?? {})
  if (downloads.length > 0) {
    return downloads
      .map(([tag, p]) => {
        const pct = typeof p?.percent === 'number' ? ` ${Math.round(p.percent)} %` : ''
        return `${modelDisplayName(tag)} wird heruntergeladen…${pct}`
      })
      .join(' · ')
  }

  if (state.loading.length === 0) return null
  const names = state.loading.map(modelDisplayName)
  return `${names.join(', ')} wird geladen…`
}
