import { AsyncLocalStorage } from 'node:async_hooks'

interface GoogleRetryHint {
  status?: number
  delayMs?: number
}

export interface GoogleImageRequestContext extends GoogleRetryHint {
  timeoutMs: number
}

export const googleImageRequestContext = new AsyncLocalStorage<GoogleImageRequestContext>()

export function isGoogleImagePost(method: string, path: string) {
  return method === 'POST' && /:(?:generateContent|streamGenerateContent)(?:\?|$)/.test(path)
}
