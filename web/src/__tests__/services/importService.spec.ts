import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { RTMExport } from '@/types/rtm'

const setDocument = vi.hoisted(() => vi.fn())
const readDocs = vi.hoisted(() => vi.fn())
const readServer = vi.hoisted(() => vi.fn((path: string) => readDocs(path)))
const createBatch = vi.hoisted(() => vi.fn(() => ({
  set: setDocument,
  delete: vi.fn(),
  commit: vi.fn().mockResolvedValue(undefined),
})))

// Firebase Firestore のモック
vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, ...segments: string[]) => segments.join('/')),
  getDocs: readDocs,
  getDocsFromServer: readServer,
  writeBatch: createBatch,
  doc: vi.fn((path: string) => ({ path, id: path.split('/').at(-1) })),
  Timestamp: { fromDate: (date: Date) => date.getTime() },
}))

vi.mock('@/services/firebase', () => ({
  db: {},
}))

describe('Import Service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('importRTMData', () => {
    const uid = 'member-1'
    const dates = { date_created: 1000, date_modified: 2000 }
    const data: RTMExport = {
      config: {
        username: '', first_name: '', last_name: '', email: '', timezone_id: 'UTC',
        date_format_month_first: false, time_format_24hr: true,
      },
      lists: [{ id: 'list-1', name: 'リスト', ...dates }],
      tasks: [{
        id: 'task-1', series_id: 'series-1', list_id: 'list-1', name: 'タスク',
        priority: 'PN', tags: ['タグ'], date_added: 1000, ...dates,
      }],
      tags: [],
      notes: [],
    }

    const timestamps = { dateCreated: 1000, dateModified: 2000 }
    const legacyDocuments = {
      lists: { name: 'リスト', rtmId: 'list-1', ...timestamps },
      tasks: {
        name: 'タスク', rtmId: 'task-1', listId: 'lists', parentId: null,
        priority: 4, tags: ['タグ'], dueDate: null, startDate: null, repeat: null,
        notes: [], url: null, completed: false, dateCompleted: null, ...timestamps,
      },
      tags: { name: 'タグ' },
    }

    async function importDocuments(scope: { spaceId?: string; useLegacyPath: boolean }) {
      const { importRTMData } = await import('@/services/importService')
      const result = await importRTMData(uid, data, undefined, scope)
      expect(result.success).toBe(true)
      expect(setDocument).toHaveBeenCalledTimes(3)
    }

    it.each(['lists', 'tasks', 'tags'] as const)('スペースの %s に公開範囲と編集権限を保存する', async (name) => {
      const spaceId = 'shared-space'
      await importDocuments({ spaceId, useLegacyPath: false })
      expect(setDocument).toHaveBeenCalledWith({ path: `spaces/${spaceId}/${name}`, id: name }, expect.objectContaining({
        spaceId,
        visibleToMemberIds: [uid],
        editableByMemberIds: [uid],
        ...(name === 'tasks' ? { deleted: false } : {}),
      }))
    })

    it.each([
      { spaceId: 'shared-space', useLegacyPath: true },
      { useLegacyPath: false },
    ])('旧保存先では既存の項目だけを保存する %j', async (scope) => {
      await importDocuments(scope)
      for (const name of ['lists', 'tasks', 'tags'] as const) {
        expect(setDocument).toHaveBeenCalledWith({ path: `users/${uid}/${name}`, id: name }, legacyDocuments[name])
      }
    })
  })

  describe('サーバーからの取得に失敗した場合', () => {
    const uid = 'member-1'
    const scope = { spaceId: 'shared-space', useLegacyPath: false }
    const offline = new Error('サーバーに接続できません')
    const snapshot = {
      empty: false,
      docs: [{ id: 'item-1', ref: { id: 'item-1' }, data: () => ({ name: '保存済みの項目' }) }],
    }
    const batch = { set: setDocument, delete: vi.fn(), commit: vi.fn().mockResolvedValue(undefined) }

    afterEach(() => {
      readDocs.mockReset()
      readServer.mockReset()
      createBatch.mockReset()
    })

    function failServerRead(name: string) {
      // 通常の取得では圏外でもキャッシュが返る。
      readDocs.mockResolvedValue(snapshot)
      readServer.mockImplementation(async (path: string) => {
        if (path === `spaces/${scope.spaceId}/${name}`) throw offline
        return snapshot
      })
    }

    it.each(['tasks', 'lists', 'tags'])('%s を取得できないときはバックアップを返さない', async (name) => {
      failServerRead(name)
      const { exportUserData } = await import('@/services/importService')
      await expect(exportUserData(uid, scope)).rejects.toThrow(offline.message)
    })

    it.each(['tasks', 'lists', 'tags'])('%s を取得できないときは1件も削除しない', async (name) => {
      failServerRead(name)
      createBatch.mockReturnValue(batch)
      const { clearAllUserData } = await import('@/services/importService')
      const result = await clearAllUserData(uid, scope)
      expect(batch.delete).not.toHaveBeenCalled()
      expect(batch.commit).not.toHaveBeenCalled()
      expect(result.success).toBe(false)
    })
  })

  describe('clearAllUserData', () => {
    it('タスク、リスト、タグを全て削除する', async () => {
      const { getDocs, writeBatch, collection } = await import('firebase/firestore')

      // 各コレクションのドキュメントをモック
      const mockDocs = [
        { ref: { id: 'doc1' } },
        { ref: { id: 'doc2' } },
      ]
      vi.mocked(getDocs).mockResolvedValue({
        docs: mockDocs,
        empty: false,
      } as any)

      const mockBatch = {
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      }
      vi.mocked(writeBatch).mockReturnValue(mockBatch as any)

      const { clearAllUserData } = await import('@/services/importService')
      const result = await clearAllUserData('test-user-id')

      // collectionが3回呼ばれる（tasks, lists, tags）
      expect(collection).toHaveBeenCalledTimes(3)
      expect(result.success).toBe(true)
    })

    it('spaceId 指定時は spaces 配下を使ってエクスポートする', async () => {
      const { getDocs, collection } = await import('firebase/firestore')
      vi.mocked(getDocs).mockResolvedValue({
        docs: [],
        empty: true,
      } as any)

      const { exportUserData } = await import('@/services/importService')
      await exportUserData('test-user-id', { spaceId: 'personal_test-user-id', useLegacyPath: false })

      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'personal_test-user-id', 'tasks')
      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'personal_test-user-id', 'lists')
      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'personal_test-user-id', 'tags')
    })

    it('spaceId 指定時は spaces 配下を削除対象にする', async () => {
      const { getDocs, collection, writeBatch } = await import('firebase/firestore')

      vi.mocked(getDocs).mockResolvedValue({
        docs: [],
        empty: true,
      } as any)

      const mockBatch = {
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      }
      vi.mocked(writeBatch).mockReturnValue(mockBatch as any)

      const { clearAllUserData } = await import('@/services/importService')
      await clearAllUserData('test-user-id', { spaceId: 'family-space', useLegacyPath: false })

      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'family-space', 'tasks')
      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'family-space', 'lists')
      expect(collection).toHaveBeenCalledWith({}, 'spaces', 'family-space', 'tags')
    })

    it('削除するデータがない場合も成功する', async () => {
      const { getDocs, writeBatch } = await import('firebase/firestore')

      vi.mocked(getDocs).mockResolvedValue({
        docs: [],
        empty: true,
      } as any)

      const mockBatch = {
        delete: vi.fn(),
        commit: vi.fn().mockResolvedValue(undefined),
      }
      vi.mocked(writeBatch).mockReturnValue(mockBatch as any)

      const { clearAllUserData } = await import('@/services/importService')
      const result = await clearAllUserData('test-user-id')

      expect(result.success).toBe(true)
      expect(result.tasksDeleted).toBe(0)
      expect(result.listsDeleted).toBe(0)
      expect(result.tagsDeleted).toBe(0)
    })

    it('エラー時はsuccessがfalseになる', async () => {
      const { getDocs } = await import('firebase/firestore')

      vi.mocked(getDocs).mockRejectedValue(new Error('削除エラー'))

      const { clearAllUserData } = await import('@/services/importService')
      const result = await clearAllUserData('test-user-id')

      expect(result.success).toBe(false)
      expect(result.error).toBe('削除エラー')
    })
  })
})
