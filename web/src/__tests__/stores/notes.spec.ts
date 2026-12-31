import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useNotesStore } from '@/stores/notes'
import { recoverDrafts } from '@/services/noteDraftStorage'
import { saveNote, subscribeNotes } from '@/services/noteRepository'
import { useSpaceStore } from '@/stores/space'
import type { NoteDraft } from '@/types/note'

const { user, initSpace } = vi.hoisted(() => ({
  user: { uid: 'user' },
  initSpace: vi.fn<() => Promise<void>>(),
}))
const draft: NoteDraft = {
  uid: user.uid, spaceId: 'personal_user', screenId: 'screen', draftId: 'draft',
  noteId: 'note', baseRevision: 1, title: '編集中', excerpt: '',
  contentJson: '{"type":"doc","content":[{"type":"paragraph"}]}',
  writeId: 'write', attemptedWriteIds: [], trashOnly: false, conflictOf: null,
  trashed: false, updatedAt: 1,
}

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ user, accessMode: 'normal' }),
}))
vi.mock('@/services/firebase', () => ({
  auth: { currentUser: user, authStateReady: async () => {} },
}))
vi.mock('@/stores/space', () => ({
  buildPersonalSpaceId: (uid: string) => `personal_${uid}`,
  useSpaceStore: () => ({ initSpace }),
}))

vi.mock('@/services/noteDraftStorage', () => ({
  screenId: 'screen',
  recoverDrafts: vi.fn(),
  persistDraft: vi.fn(async () => true),
  deleteDraft: vi.fn(async () => {}),
}))
vi.mock('@/services/noteRepository', () => ({
  subscribeNotes: vi.fn(() => () => {}),
  saveNote: vi.fn(),
}))

let pinia: ReturnType<typeof createPinia>

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.useFakeTimers()
  initSpace.mockResolvedValue(undefined)
  vi.mocked(recoverDrafts).mockResolvedValue([draft])
  vi.mocked(saveNote).mockResolvedValue({ kind: 'saved', revision: 2 })
})

afterEach(() => {
  disposePinia(pinia)
  vi.useRealTimers()
  vi.resetAllMocks()
})

async function settle() {
  await vi.advanceTimersByTimeAsync(0)
  await vi.dynamicImportSettled()
}

it('下書きの読み取りに失敗しても再試行し、復旧した下書きを保存する', async () => {
  vi.mocked(recoverDrafts).mockRejectedValueOnce(new Error('読み取り失敗'))
  const notes = useNotesStore()
  notes.open(draft.noteId)
  await settle()

  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(30000)
  await settle()

  expect(vi.mocked(recoverDrafts).mock.calls.length).toBeGreaterThan(1)
  expect(notes.current?.title).toBe(draft.title)
  expect(saveNote).toHaveBeenCalledWith(expect.objectContaining({ writeId: draft.writeId }))
})

it('下書きが0件でも個人スペースの初期化が完了するまで購読を始めない', async () => {
  vi.mocked(recoverDrafts).mockResolvedValue([])
  const initialization = Promise.withResolvers<void>()
  initSpace.mockReturnValue(initialization.promise)
  useNotesStore().open()
  await settle()

  expect(subscribeNotes).not.toHaveBeenCalled()
  initialization.resolve()
  await settle()
  expect(subscribeNotes).toHaveBeenCalledWith(draft.spaceId, user.uid, expect.any(Function), expect.any(Function))
})

it('個人スペースの初期化が完了するまで復元した下書きを送信しない', async () => {
  const initialization = Promise.withResolvers<void>()
  initSpace.mockReturnValue(initialization.promise)
  const notes = useNotesStore()
  notes.open(draft.noteId)
  await settle()

  expect(saveNote).not.toHaveBeenCalled()
  expect(notes.status).toBe('未保存')
  initialization.resolve()
  await settle()
  expect(saveNote).toHaveBeenCalledWith(expect.objectContaining({ writeId: draft.writeId }))
})

it('オフラインで初期化に失敗しても下書きを未保存で表示し、オンラインで初期化と保存を再試行する', async () => {
  let initialized = false
  initSpace.mockRejectedValueOnce(new Error('オフライン')).mockImplementation(async () => {
    initialized = true
  })
  vi.mocked(saveNote).mockImplementation(async () =>
    initialized ? { kind: 'saved', revision: 2 } : { kind: 'permission' },
  )
  const notes = useNotesStore()
  notes.open(draft.noteId)
  await settle()

  expect(notes.current?.contentJson).toBe(draft.contentJson)
  expect(notes.status).toBe('未保存')
  expect(saveNote).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('online'))
  await settle()
  expect(initialized).toBe(true)
  expect(notes.status).toBe('保存済み')
})
