import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { useListsStore } from '@/stores/lists'
import { buildPersonalSpaceId, useSpaceStore } from '@/stores/space'

const mocks = vi.hoisted(() => ({
  cache: vi.fn(), server: vi.fn(), fallback: vi.fn(), migrate: vi.fn(), addDoc: vi.fn(),
}))

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, ...path: string[]) => path),
  doc: vi.fn(), query: vi.fn(), where: vi.fn(), orderBy: vi.fn(),
  getDocsFromCache: mocks.cache, getDocsFromServer: mocks.server, getDocs: mocks.fallback,
  addDoc: mocks.addDoc, onSnapshot: vi.fn(() => vi.fn()),
  serverTimestamp: vi.fn(), Timestamp: { now: vi.fn() },
}))
vi.mock('@/services/firebase', () => ({ db: {} }))
vi.mock('@/services/cloudFunctionsService', () => ({
  migrateCurrentUserToPersonalSpaceApi: mocks.migrate,
  refreshSmartListCounts: vi.fn(async () => ({})),
}))

const uid = 'first-user'
const savedSpace = 'shared-space'
const cachedEmpty = { empty: true, docs: [], metadata: { fromCache: true } }
const serverEmpty = { empty: true, docs: [], metadata: { fromCache: false } }
const memberships = {
  empty: false,
  metadata: { fromCache: false },
  docs: [buildPersonalSpaceId(uid), savedSpace].map((id) => ({
    id, data: () => ({ spaceId: id, role: 'owner', status: 'active' }),
  })),
}

function setUser(id: string) {
  useAuthStore().$patch({
    user: { uid: id, email: null, displayName: null, photoURL: null },
    loading: false, accessMode: 'full',
  })
}

async function online() {
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
}

describe('圏外での所属とリストの取得', () => {
  const cleanupListeners: Array<() => void> = []

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    vi.useFakeTimers()
    localStorage.clear()
    setUser(uid)
    mocks.cache.mockResolvedValue(cachedEmpty)
    mocks.server.mockRejectedValue({ code: 'unavailable' })
    mocks.fallback.mockResolvedValue(cachedEmpty)
    mocks.addDoc.mockResolvedValue({ id: 'new-list' })
    const registrations = vi.spyOn(window, 'addEventListener')
    cleanupListeners.push(() => {
      for (const [type, listener, options] of registrations.mock.calls) {
        window.removeEventListener(type, listener, options)
      }
    })
  })

  afterEach(() => {
    for (const cleanup of cleanupListeners.splice(0)) cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each(['online', '30秒経過'])('圏外でノートが先に初期化を試みると、%sによる再取得まで個人スペースを使う', async (trigger) => {
    const store = useSpaceStore()
    const personalId = buildPersonalSpaceId(uid)

    await expect(store.initSpace(false, { requirePersonal: true })).rejects.toMatchObject({ code: 'unavailable' })
    expect.soft(store.currentSpaceId).toBe(personalId)
    expect.soft(store.useLegacyPath).toBe(false)
    expect(store.initialized).toBe(false)

    await store.initSpace()
    expect(mocks.cache).toHaveBeenCalledOnce()
    expect(mocks.server).toHaveBeenCalledOnce()
    expect(mocks.fallback).not.toHaveBeenCalled()
    for (const name of ['tasks', 'lists', 'tags'] as const) {
      expect.soft(store.getCollectionPath(name)).toEqual(['spaces', personalId, name])
    }

    mocks.migrate.mockResolvedValueOnce({ success: true })
    mocks.server.mockResolvedValueOnce(memberships)
    if (trigger === 'online') {
      await online()
    } else {
      await vi.advanceTimersByTimeAsync(29_999)
      expect(mocks.server).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(mocks.server).toHaveBeenCalledTimes(2)
    expect(store.initialized).toBe(true)
    expect(store.currentSpaceId).toBe(personalId)
    expect(store.useLegacyPath).toBe(false)
    expect(store.memberships.map(member => member.spaceId)).toEqual([personalId, savedSpace])
  })

  it('A 空のキャッシュでは個人スペースを使い、再取得に失敗したら次のonlineを待つ', async () => {
    useSpaceStore().selectSpace(savedSpace)
    setActivePinia(createPinia())
    setUser(uid)
    const store = useSpaceStore()
    const saved = Object.entries(localStorage).filter(([, value]) => value === savedSpace)
    expect(saved).toHaveLength(1)
    await store.initSpace()
    expect(mocks.fallback).toHaveBeenCalledOnce()
    expect.soft(store.currentSpaceId).toBe(buildPersonalSpaceId(uid))
    expect.soft(store.useLegacyPath).toBe(false)
    expect.soft(store.getCollectionPath('lists')).toEqual(['spaces', buildPersonalSpaceId(uid), 'lists'])
    expect.soft(store.initialized).toBe(false)
    expect.soft(Object.entries(localStorage)).toEqual(expect.arrayContaining(saved))
    expect.soft(mocks.migrate).not.toHaveBeenCalled()

    await online()
    expect.soft(mocks.server).toHaveBeenCalledTimes(2)
    expect.soft(store.initialized).toBe(false)
    expect.soft(Object.entries(localStorage)).toEqual(expect.arrayContaining(saved))
    expect.soft(mocks.migrate).not.toHaveBeenCalled()
    mocks.server.mockResolvedValueOnce(memberships)
    await online()
    expect.soft(store.currentSpaceId).toBe(savedSpace)
    expect.soft(store.initialized).toBe(true)
    expect.soft(store.useLegacyPath).toBe(false)
    await online()
    expect(mocks.server).toHaveBeenCalledTimes(3)
  })

  it('online がなくても所属を30秒ごとに再取得し、成功すると保存済みのスペースに切り替えて停止する', async () => {
    useSpaceStore().selectSpace(savedSpace)
    setActivePinia(createPinia())
    setUser(uid)
    const store = useSpaceStore()
    try {
      await store.initSpace()
      expect(store.initialized).toBe(false)
      expect(store.currentSpaceId).toBe(buildPersonalSpaceId(uid))
      expect(mocks.server).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(29_999)
      expect(mocks.server).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.server).toHaveBeenCalledTimes(2)
      expect(store.initialized).toBe(false)

      mocks.server.mockResolvedValueOnce(memberships)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(mocks.server).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.server).toHaveBeenCalledTimes(3)
      expect(store.initialized).toBe(true)
      expect(store.currentSpaceId).toBe(savedSpace)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(mocks.server).toHaveBeenCalledTimes(3)
    } finally {
      vi.clearAllTimers()
    }
  })

  it('所属の再取得を待つ間に clear() を呼ぶと、30秒経っても再取得しない', async () => {
    const store = useSpaceStore()
    try {
      await store.initSpace()
      expect(store.initialized).toBe(false)
      expect(mocks.server).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(15_000)
      store.clear()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(mocks.server).toHaveBeenCalledOnce()
    } finally {
      vi.clearAllTimers()
    }
  })

  it.each(['clear', '利用者変更'])('A 再取得中の%s後は古い所属を反映せず、次のonlineでも取得しない', async (action) => {
    const store = useSpaceStore()
    await store.initSpace()
    let resolve!: (value: typeof memberships) => void
    mocks.server.mockReturnValueOnce(new Promise<typeof memberships>((res) => { resolve = res }))
    await online()
    expect(mocks.server).toHaveBeenCalledTimes(2)
    if (action === 'clear') {
      store.clear()
    } else {
      setUser('second-user')
    }
    const state = {
      currentSpaceId: store.currentSpaceId, initialized: store.initialized,
      useLegacyPath: store.useLegacyPath, memberships: store.memberships,
    }
    mocks.migrate.mockClear()
    resolve(memberships)
    await vi.advanceTimersByTimeAsync(0)
    expect(store).toMatchObject(state)
    await online()
    expect(store).toMatchObject(state)
    expect(mocks.migrate).not.toHaveBeenCalled()
    expect(mocks.server).toHaveBeenCalledTimes(2)
  })

  it.each(['キャッシュ', 'サーバー'])('B %sから空のリストを取得したときのInbox作成を確認する', async (source) => {
    useSpaceStore().selectSpace(savedSpace)
    if (source === 'サーバー') mocks.server.mockResolvedValueOnce(serverEmpty)
    const store = useListsStore()
    await store.subscribe()
    expect(store.error).toBeNull()
    expect(mocks.server).toHaveBeenCalledOnce()
    if (source === 'キャッシュ') {
      expect(mocks.fallback).toHaveBeenCalledOnce()
      expect(mocks.addDoc).not.toHaveBeenCalled()
      expect(store.lists).toEqual([])
    } else {
      expect(mocks.addDoc).toHaveBeenCalledOnce()
      expect(mocks.addDoc).toHaveBeenCalledWith(['spaces', savedSpace, 'lists'], expect.objectContaining({ name: 'Inbox' }))
      expect(store.lists.map((list) => list.name)).toEqual(['Inbox'])
    }
  })

  async function readSpaceAfterInit(store: ReturnType<typeof useSpaceStore>) {
    await store.initSpace()
    return { useLegacyPath: store.useLegacyPath, currentSpaceId: store.currentSpaceId }
  }

  it('所属キャッシュがあるとき、同時に初期化した両方の呼び出し元が個人スペースを使える', async () => {
    const store = useSpaceStore()
    const cached = { ...memberships, metadata: { fromCache: true } }
    let resolve!: (value: typeof cached) => void
    mocks.cache.mockResolvedValueOnce(cached)
    mocks.cache.mockReturnValue(new Promise<typeof cached>((res) => { resolve = res }))
    mocks.server.mockResolvedValue(memberships)

    const first = readSpaceAfterInit(store)
    const second = readSpaceAfterInit(store)
    await vi.advanceTimersByTimeAsync(0)
    resolve(cached)

    const expected = { useLegacyPath: false, currentSpaceId: buildPersonalSpaceId(uid) }
    expect(await Promise.all([first, second])).toEqual([expected, expected])
  })

  it('所属キャッシュがなくサーバーの応答を待つとき、両方の初期化が所属の反映後に完了する', async () => {
    const store = useSpaceStore()
    mocks.cache.mockRejectedValue(new Error('cache-miss'))
    let resolve!: (value: typeof memberships) => void
    mocks.server.mockReturnValue(new Promise<typeof memberships>((res) => { resolve = res }))

    const first = readSpaceAfterInit(store)
    const second = readSpaceAfterInit(store)
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.server).toHaveBeenCalled()
    resolve(memberships)

    const expected = { useLegacyPath: false, currentSpaceId: buildPersonalSpaceId(uid) }
    expect(await Promise.all([first, second])).toEqual([expected, expected])
  })

  it('同時に初期化して空の所属キャッシュを取得しても、online 1回でサーバーへの再取得は1回だけ', async () => {
    const store = useSpaceStore()
    await Promise.all([store.initSpace(), store.initSpace()])
    expect(store.initialized).toBe(false)
    mocks.server.mockClear()
    mocks.server.mockResolvedValue(memberships)

    await online()

    expect(mocks.server).toHaveBeenCalledOnce()
    expect(store.initialized).toBe(true)
  })
})
