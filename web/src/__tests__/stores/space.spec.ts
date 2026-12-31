import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { buildPersonalSpaceId, useSpaceStore } from '@/stores/space'

vi.mock('firebase/firestore', () => ({
  collection: vi.fn(),
  doc: vi.fn((...segments: string[]) => segments),
  getDocs: vi.fn(),
  getDocsFromCache: vi.fn(),
  getDocsFromServer: vi.fn(),
}))

vi.mock('@/services/firebase', () => ({
  db: {},
}))

const migrateCurrentUserToPersonalSpaceApiMock = vi.hoisted(() => vi.fn())

vi.mock('@/services/cloudFunctionsService', () => ({
  migrateCurrentUserToPersonalSpaceApi: migrateCurrentUserToPersonalSpaceApiMock,
}))

describe('Space Store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()

    const authStore = useAuthStore()
    authStore.$patch({
      user: { uid: 'test-user-id', email: 'test@example.com', displayName: 'Test', photoURL: null },
      loading: false,
    })

    localStorage.clear()
    migrateCurrentUserToPersonalSpaceApiMock.mockResolvedValue({
      success: true,
      migrated: false,
      spaceId: 'personal_test-user-id',
      lists: { sourceCount: 0, targetCount: 0 },
      tasks: { sourceCount: 0, targetCount: 0 },
      tags: { sourceCount: 0, targetCount: 0 },
    })
  })

  it('membership がない場合は personal space を既定にする', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockRejectedValueOnce(new Error('cache-miss'))
    vi.mocked(getDocsFromServer).mockResolvedValueOnce({
      empty: true,
      docs: [],
    } as never)

    const store = useSpaceStore()
    await store.initSpace()

    expect(store.currentSpaceId).toBe(buildPersonalSpaceId('test-user-id'))
    expect(store.useLegacyPath).toBe(true)
  })

  it('membership がある場合は spaces パスへ切り替える', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockRejectedValueOnce(new Error('cache-miss'))
    vi.mocked(getDocsFromServer).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: 'personal_test-user-id',
          data: () => ({
            spaceId: 'personal_test-user-id',
            role: 'owner',
            status: 'active',
            displayName: 'Personal',
            joinedAt: null,
          }),
        },
      ],
    } as never)

    const store = useSpaceStore()
    await store.initSpace()

    expect(store.currentSpaceId).toBe('personal_test-user-id')
    expect(store.useLegacyPath).toBe(false)
    expect(store.getCollectionPath('lists')).toEqual(['spaces', 'personal_test-user-id', 'lists'])
    expect(store.getSmartListCountsDocPath()).toEqual(['spaces', 'personal_test-user-id'])
  })

  it('selectSpace で current space を切り替える', () => {
    const store = useSpaceStore()
    store.selectSpace('family-space')

    expect(store.currentSpaceId).toBe('family-space')
    expect(store.useLegacyPath).toBe(false)
    expect(localStorage.getItem('rertm-current-space-id')).toBe('family-space')
  })

  it('legacy データが personal space より多い場合は移行する', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockRejectedValueOnce(new Error('cache-miss'))
    vi.mocked(getDocsFromServer).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: 'personal_test-user-id',
          data: () => ({
            spaceId: 'personal_test-user-id',
            role: 'owner',
            status: 'active',
            displayName: 'Personal',
            joinedAt: null,
          }),
        },
      ],
    } as never)

    const store = useSpaceStore()
    await store.initSpace()

    expect(migrateCurrentUserToPersonalSpaceApiMock).toHaveBeenCalledTimes(1)
    expect(store.currentSpaceId).toBe('personal_test-user-id')
  })

  it('個人メンバー登録があっても移行を試み、失敗してもノートの初期化を完了する', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockResolvedValueOnce({ empty: true, docs: [] } as never)
    vi.mocked(getDocsFromServer).mockResolvedValueOnce({
      empty: false,
      docs: [{
        id: buildPersonalSpaceId('test-user-id'),
        data: () => ({ status: 'active', role: 'owner' }),
      }],
    } as never)
    migrateCurrentUserToPersonalSpaceApiMock.mockRejectedValueOnce(new Error('移行失敗'))

    const store = useSpaceStore()
    await expect(store.initSpace(false, { requirePersonal: true })).resolves.toBeUndefined()
    expect(migrateCurrentUserToPersonalSpaceApiMock).toHaveBeenCalledTimes(1)
  })

  it('別ユーザーへ切り替わったら再初期化する', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache)
      .mockRejectedValueOnce(new Error('cache-miss'))
      .mockRejectedValueOnce(new Error('cache-miss'))
    vi.mocked(getDocsFromServer)
      .mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'family-space-a',
            data: () => ({
              spaceId: 'family-space-a',
              role: 'member',
              status: 'active',
              displayName: 'Family A',
              joinedAt: null,
            }),
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        empty: false,
        docs: [
          {
            id: 'family-space-b',
            data: () => ({
              spaceId: 'family-space-b',
              role: 'member',
              status: 'active',
              displayName: 'Family B',
              joinedAt: null,
            }),
          },
        ],
      } as never)

    const authStore = useAuthStore()
    const store = useSpaceStore()

    await store.initSpace()
    expect(store.currentSpaceId).toBe('family-space-a')

    authStore.$patch({
      user: { uid: 'other-user-id', email: 'other@example.com', displayName: 'Other', photoURL: null },
    })

    await store.initSpace()
    expect(store.currentSpaceId).toBe('family-space-b')
  })

  it('membership のサーバー取得に失敗した場合はキャッシュ取得へフォールバックする', async () => {
    const { getDocs, getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockRejectedValueOnce(new Error('cache-miss'))
    vi.mocked(getDocsFromServer).mockRejectedValueOnce(new Error('offline'))
    vi.mocked(getDocs).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: 'personal_test-user-id',
          data: () => ({
            spaceId: 'personal_test-user-id',
            role: 'owner',
            status: 'active',
            displayName: 'Personal',
            joinedAt: null,
          }),
        },
      ],
    } as never)

    const store = useSpaceStore()
    await store.initSpace()

    expect(getDocsFromServer).toHaveBeenCalledTimes(1)
    expect(getDocs).toHaveBeenCalledTimes(1)
    expect(store.currentSpaceId).toBe('personal_test-user-id')
    expect(store.useLegacyPath).toBe(false)
  })

  it('membership キャッシュがあればサーバー待ちせず初期化する', async () => {
    const { getDocsFromCache, getDocsFromServer } = await import('firebase/firestore')
    vi.mocked(getDocsFromCache).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: 'personal_test-user-id',
          data: () => ({
            spaceId: 'personal_test-user-id',
            role: 'owner',
            status: 'active',
            displayName: 'Personal',
            joinedAt: null,
          }),
        },
      ],
    } as never)
    vi.mocked(getDocsFromServer).mockResolvedValueOnce({
      empty: false,
      docs: [
        {
          id: 'personal_test-user-id',
          data: () => ({
            spaceId: 'personal_test-user-id',
            role: 'owner',
            status: 'active',
            displayName: 'Personal',
            joinedAt: null,
          }),
        },
      ],
    } as never)

    const store = useSpaceStore()
    await store.initSpace()

    expect(store.currentSpaceId).toBe('personal_test-user-id')
    expect(store.useLegacyPath).toBe(false)
    expect(getDocsFromCache).toHaveBeenCalledTimes(1)
    expect(getDocsFromServer).toHaveBeenCalledTimes(1)
  })
})
