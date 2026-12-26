import { useEffect, useRef, useCallback } from 'react'
import api from './api'

export async function generateProtocol(transcript: string, label_hint?: string): Promise<string> {
  const response = await api.post('/api/ai/generate-protocol', { transcript, label_hint })
  return response.data.protocol
}

export function useInlineSuggest(
  context: string,
  onSuggestion: (suggestion: string) => void,
) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestContext = useRef(context)
  latestContext.current = context

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    cancel()

    if (context.length < 20) {
      onSuggestion('')
      return
    }

    timerRef.current = setTimeout(async () => {
      if (latestContext.current !== context) return
      try {
        const response = await api.post('/api/ai/inline-suggest', { context })
        if (latestContext.current === context) {
          onSuggestion(response.data.suggestion)
        }
      } catch {
        // silently fail — inline suggestions are best-effort
      }
    }, 400)

    return cancel
  }, [context, onSuggestion, cancel])
}
