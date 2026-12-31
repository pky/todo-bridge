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

it('下書きの一覧取得後に別タブが保存した最新版を引き継ぐ', async () => {
  vi.resetModules()
  const { recoverDrafts, screenId } = await import('@/services/noteDraftStorage')
  const draft = {
    uid: 'user',
    screenId: 'previous',
    draftId: 'draft',
    title: '初稿',
    contentJson: '{"text":"初稿"}',
    updatedAt: 1,
    writeId: 'first',
  }
  const latest = {
    ...draft,
    title: '改訂版',
    contentJson: '{"text":"改訂版"}',
    updatedAt: 2,
    writeId: 'second',
  }
  const keyOf = (record: typeof draft) => JSON.stringify([record.uid, record.screenId, record.draftId])
  const records = new Map([[keyOf(draft), draft]])
  const store = {
    index: () => ({
      getAll: () => {
        const request = { result: [...records.values()], onsuccess: vi.fn() }
        queueMicrotask(() => request.onsuccess())
        return request
      },
    }),
    get: (key: string[]) => {
      const request = { result: records.get(JSON.stringify(key)), onsuccess: vi.fn() }
      queueMicrotask(() => {
        request.onsuccess()
        tx.oncomplete()
      })
      return request
    },
    put: (record: typeof draft) => records.set(keyOf(record), record),
    delete: (key: string[]) => records.delete(JSON.stringify(key)),
  }
  const tx = { objectStore: () => store, oncomplete: vi.fn() }
  const db = {
    transaction: () => tx,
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
        records.set(keyOf(draft), latest)
        return callback?.({})
      },
    },
  })

  const claimed = await recoverDrafts(draft.uid)
  const expected = { ...latest, screenId }
  expect(records.has(keyOf(draft))).toBe(false)
  expect({ claimed, persisted: records.get(keyOf(expected)) }).toEqual({
    claimed: [expected],
    persisted: expected,
  })
})
