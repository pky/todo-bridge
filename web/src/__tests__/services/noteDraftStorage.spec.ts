import { afterEach, expect, it, vi } from 'vitest'
import { recoverDrafts } from '@/services/noteDraftStorage'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('前の画面の下書きを引き継ぐトランザクションが中断したら復元も失敗する', async () => {
  const draft = { uid: 'user', screenId: 'previous', draftId: 'draft' }
  const error = new DOMException('引き継ぎ失敗', 'AbortError')
  const read = { result: [draft], onsuccess: vi.fn() }
  const existing = { result: draft, onsuccess: vi.fn() }
  const claim = {
    error,
    onabort: vi.fn(),
    objectStore: () => ({
      get: () => existing,
      put: vi.fn(),
      delete: vi.fn(),
    }),
  }
  const db = {
    transaction: (_store: string, mode?: string) => {
      if (mode === 'readwrite') {
        queueMicrotask(() => {
          existing.onsuccess()
          claim.onabort()
        })
        return claim
      }
      queueMicrotask(() => read.onsuccess())
      return { objectStore: () => ({ index: () => ({ getAll: () => read }) }) }
    },
  }
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request = { result: db, onsuccess: vi.fn() }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  })
  vi.stubGlobal('navigator', {
    locks: {
      request: async (_name: string, options: unknown, callback?: (lock: object) => unknown) => {
        if (typeof options === 'function') return options({})
        return callback?.({})
      },
    },
  })

  await expect(recoverDrafts(draft.uid)).rejects.toBe(error)
})
