import { afterEach, describe, expect, it, vi } from 'vitest'
import { getEntities, onSessionLost } from './client'

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

describe('api client session loss', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('notifies listeners when the backend answers 409 Not connected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'Not connected' }, 409)),
    )
    const listener = vi.fn()
    const unsubscribe = onSessionLost(listener)
    try {
      await expect(getEntities()).rejects.toThrow('Not connected')
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })
})
