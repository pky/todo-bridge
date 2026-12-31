import { defineStore } from 'pinia'
import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { buildPersonalSpaceId, useSpaceStore } from '@/stores/space'
import { auth } from '@/services/firebase'
import { deleteDraft, recoverDrafts, persistDraft, screenId } from '@/services/noteDraftStorage'
import { isNetworkFailure, readBody, saveNote, subscribeNotes } from '@/services/noteRepository'
import { exceedsBodyLimit, limitNoteText, type NoteDraft, type NoteSummary, type SaveResult } from '@/types/note'

interface Entry extends NoteSummary {
  draftId: string
  contentJson?: string
  invalid?: boolean
  composing?: boolean
  conflict?: Extract<SaveResult, { kind: 'conflict' }>
  loading?: symbol
  draft?: NoteDraft
  saving?: NoteDraft
  failed?: boolean
  blocked?: boolean
  queued?: boolean
  timer?: number
  firstInput?: number
  retryDelay?: number
  persisted?: Promise<boolean>
  storageFailed?: boolean
}

const emptyBody = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] })

function nextDelay(previous = 1000) {
  return Math.min(30000, previous * 2)
}

function readRetry() {
  let timer: number | undefined
  let delay: number | undefined
  let retry: (() => void) | undefined
  function reset() {
    window.clearTimeout(timer)
    timer = undefined
    delay = undefined
    retry = undefined
  }
  function schedule(action: () => void) {
    if (timer !== undefined) return
    delay = nextDelay(delay)
    retry = () => {
      window.clearTimeout(timer)
      timer = undefined
      retry = undefined
      action()
    }
    timer = window.setTimeout(retry, delay)
  }
  return { schedule, reset, retryNow: () => retry?.(), pending: () => timer !== undefined }
}

export const useNotesStore = defineStore('notes', () => {
  const account = useAuthStore()
  const spaces = useSpaceStore()
  const entries = reactive(new Map<string, Entry>())
  const selected = ref<string>()
  const switchedToCopy = ref(false)
  const bodyRetry = readRetry()
  const listRetry = readRetry()
  const recoveryRetry = readRetry()
  const spaceRetry = readRetry()
  const receivedList = ref(false)
  const current = computed(() => selected.value ? entries.get(selected.value) : undefined)
  const missing = computed(() => receivedList.value && !!selected.value && !current.value)
  const list = computed(() => [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt))
  const status = computed(() => {
    const entry = current.value
    if (!entry?.contentJson || entry.invalid) return ''
    if (!entry.draft) return '保存済み'
    if (entry.storageFailed) return '未保存（この端末にも残せていません）'
    if (exceedsBodyLimit(entry.draft)) return '長すぎるため保存できません'
    if (entry.failed) return '未保存'
    return entry.saving ? '保存中' : '未保存'
  })
  const ready = ref(false)
  let generation = 0
  let uid = ''
  let spaceId = ''
  let spaceReady = false
  let spaceAttempt: symbol | undefined
  let unsubscribe: (() => void) | undefined
  let viewing = false
  let remote = new Map<string, NoteSummary>()
  let validateContent: ((contentJson: string) => boolean) | undefined

  async function getValidator() {
    validateContent ??= (await import('@/components/notes/noteContent')).validContent
    return validateContent
  }

  function stopSubscription() {
    receivedList.value = false
    listRetry.reset()
    unsubscribe?.()
    unsubscribe = undefined
  }

  function reset() {
    generation++
    stopSubscription()
    bodyRetry.reset()
    recoveryRetry.reset()
    spaceRetry.reset()
    spaceReady = false
    spaceAttempt = undefined
    switchedToCopy.value = false
    for (const entry of entries.values()) window.clearTimeout(entry.timer)
    entries.clear()
    remote.clear()
    selected.value = undefined
    ready.value = false
    uid = ''
    spaceId = ''
  }

  function live(entry: Entry) {
    return entries.get(entry.noteId) === entry && account.user?.uid === uid
  }

  function reconcile(entry: Entry) {
    const summary = remote.get(entry.noteId)
    if (!summary || entry.draft || entry.composing || summary.revision < entry.revision) return
    if (summary.revision > entry.revision) {
      if (current.value !== entry) entry.contentJson = undefined
      entry.invalid = false
    }
    if (entry.contentJson === undefined || entry.revision === summary.revision) {
      Object.assign(entry, summary)
    }
    if (current.value === entry && !entry.loading && !entry.invalid && !bodyRetry.pending() &&
      (entry.contentJson === undefined || summary.revision > entry.revision)) {
      void load(entry, summary)
    }
  }

  async function load(entry: Entry, summary: NoteSummary) {
    const token = Symbol()
    entry.loading = token
    try {
      const [body, validContent] = await Promise.all([readBody(spaceId, entry.noteId), getValidator()])
      if (entry.loading !== token || !live(entry) || current.value !== entry || entry.draft || entry.composing) return
      if (remote.get(entry.noteId)?.revision !== summary.revision) return
      if (!body || body.revision !== summary.revision) return
      bodyRetry.reset()
      Object.assign(entry, summary)
      entry.invalid = body.schemaVersion !== 1 || !validContent(body.contentJson)
      entry.contentJson = entry.invalid ? undefined : body.contentJson
    } catch (error) {
      if (entry.loading === token && live(entry) && current.value === entry && !entry.draft &&
        remote.get(entry.noteId)?.revision === summary.revision && isNetworkFailure(error)) {
        bodyRetry.schedule(() => reconcile(entry))
      }
    } finally {
      if (entry.loading === token) {
        entry.loading = undefined
        if (live(entry) && current.value === entry && remote.get(entry.noteId)?.revision !== summary.revision) {
          reconcile(entry)
        }
      }
    }
  }

  function receive(summaries: NoteSummary[]) {
    listRetry.reset()
    receivedList.value = true
    remote = new Map(summaries.map(summary => [summary.noteId, summary]))
    for (const summary of summaries) {
      let entry = entries.get(summary.noteId)
      if (!entry) {
        entry = reactive({ ...summary, draftId: crypto.randomUUID() })
        entries.set(summary.noteId, entry)
      }
      if (entry.draft && summary.lastWriteId === entry.saving?.writeId) {
        // 購読がトランザクションの完了より先に届いても、編集中の内容を維持する。
        entry.updatedAt = summary.updatedAt
      } else {
        reconcile(entry)
      }
    }
  }

  async function initializeSpace() {
    if (spaceAttempt || spaceRetry.pending()) return
    const attempt = Symbol()
    spaceAttempt = attempt
    try {
      await spaces.initSpace(false, { requirePersonal: true })
    } catch {
      if (spaceAttempt === attempt) {
        spaceAttempt = undefined
        spaceRetry.schedule(() => void initializeSpace())
      }
      return
    }
    if (spaceAttempt !== attempt) return
    spaceAttempt = undefined
    spaceRetry.reset()
    spaceReady = true
    subscribe()
    flushAll()
  }

  function subscribe() {
    if (!viewing || !ready.value || unsubscribe || listRetry.pending()) return
    if (!spaceReady) {
      void initializeSpace()
      return
    }
    const session = generation
    const stop = subscribeNotes(spaceId, uid, summaries => {
      if (session === generation && unsubscribe === stop) receive(summaries)
    }, error => {
      if (session !== generation || unsubscribe !== stop) return
      unsubscribe = undefined
      if (isNetworkFailure(error)) listRetry.schedule(subscribe)
    })
    unsubscribe = stop
  }

  function persist(entry: Entry, draft: NoteDraft) {
    const persisted = persistDraft(draft)
    entry.persisted = persisted
    void persisted.then(success => {
      if (entry.persisted === persisted) entry.storageFailed = !success
    })
  }

  function change(entry: Entry, trashOnly = false) {
    if (!entry.contentJson) return
    if (current.value === entry) bodyRetry.reset()
    entry.updatedAt = Date.now()
    const draft: NoteDraft = {
      uid, spaceId, screenId, draftId: entry.draftId, noteId: entry.noteId,
      title: entry.title, excerpt: entry.excerpt, contentJson: entry.contentJson,
      baseRevision: entry.revision, conflictOf: entry.conflictOf, trashed: entry.trashed,
      updatedAt: entry.updatedAt, writeId: crypto.randomUUID(),
      attemptedWriteIds: [...(entry.draft?.attemptedWriteIds ?? [])],
      trashOnly: trashOnly && (!entry.draft || entry.draft.trashOnly),
    }
    entry.draft = draft
    persist(entry, draft)
    if (entry.blocked || entry.conflict) return
    entry.firstInput ??= Date.now()
    const delay = Math.min(1500, 10000 - (Date.now() - entry.firstInput))
    schedule(entry, Math.max(0, delay))
  }

  function schedule(entry: Entry, delay: number) {
    window.clearTimeout(entry.timer)
    entry.timer = window.setTimeout(() => void flush(entry), delay)
  }

  function makeCopy(entry: Entry) {
    const original = entry.noteId
    const summary = remote.get(original)
    const wasOpen = current.value === entry
    if (entries.get(original) === entry) {
      entries.delete(original)
      if (summary) entries.set(original, { ...summary, draftId: crypto.randomUUID() })
    }
    entry.noteId = crypto.randomUUID()
    entry.conflictOf = original
    const suffix = '（控え）'
    entry.title = limitNoteText(entry.title, 500 - suffix.length) + suffix
    entry.revision = 0
    entry.lastWriteId = ''
    entry.trashed = false
    entry.draft = undefined
    entries.set(entry.noteId, entry)
    if (wasOpen) {
      selected.value = entry.noteId
      switchedToCopy.value = true
    }
    change(entry)
  }

  function resolveConflict(entry: Entry) {
    const conflict = entry.conflict
    if (!conflict || entry.composing) return
    entry.conflict = undefined
    const latest = conflict.latest
    if (entry.draft?.trashOnly && latest) {
      if (latest.schemaVersion !== 1 || !validateContent?.(latest.contentJson)) {
        entry.invalid = true
        return
      }
      // 操作したのはごみ箱の状態だけなので、最新版の題名と本文に対して再試行する。
      const trashed = entry.trashed
      Object.assign(entry, latest, { trashed, draft: undefined })
      change(entry, true)
    } else {
      makeCopy(entry)
    }
    void flush(entry)
  }

  function advance(entry: Entry, saved: NoteDraft, result: Extract<SaveResult, { revision: number }>) {
    const confirmed = result.kind === 'saved'
    entry.revision = result.revision
    entry.lastWriteId = confirmed ? saved.writeId : result.writeId
    entry.retryDelay = undefined
    entry.failed = false
    if (confirmed && entry.draft?.writeId === saved.writeId && !saved.baseRevision && saved.trashed) {
      // 作成時は trashedAt が null のため、ごみ箱への移動を次の revision に分ける。
      entry.draft = undefined
      change(entry, true)
    } else if (confirmed && entry.draft?.writeId === saved.writeId) {
      entry.draft = undefined
      reconcile(entry)
    } else if (entry.draft) {
      const trashOnly = confirmed && entry.draft.title === saved.title && entry.draft.contentJson === saved.contentJson
      entry.draft = { ...entry.draft, baseRevision: result.revision, attemptedWriteIds: [], trashOnly }
      persist(entry, entry.draft)
    }
  }

  async function save(draft: NoteDraft): Promise<SaveResult> {
    const result = await saveNote(draft)
    if (result.kind !== 'conflict' || !result.latest) return result
    try {
      // 最新版の本文の検査に使う。読み込めないときは、読めない本文とせずに再試行する。
      await getValidator()
      return result
    } catch {
      return { kind: 'network' }
    }
  }

  async function flush(entry: Entry) {
    if (!live(entry) || !entry.draft || entry.blocked || entry.invalid || entry.conflict) return
    window.clearTimeout(entry.timer)
    entry.firstInput = undefined
    if (exceedsBodyLimit(entry.draft)) return
    if (!spaceReady) {
      void initializeSpace()
      return
    }
    if (entry.saving) {
      entry.queued = true
      return
    }
    const draft = entry.draft
    entry.saving = draft
    entry.failed = false
    // 控えの ID を含む下書きの書き込み完了を待つ。容量不足でもサーバー保存は試みる。
    if (draft.conflictOf && !draft.baseRevision) await entry.persisted
    await auth.authStateReady()
    if (!live(entry) || auth.currentUser?.uid !== draft.uid) {
      entry.saving = undefined
      return
    }
    // 応答が失われても、同じ revision から送信した ID を再読み込み後に照合できるようにする。
    if (entry.draft) {
      if (!entry.draft.attemptedWriteIds.includes(draft.writeId)) {
        const attemptedWriteIds = [...entry.draft.attemptedWriteIds, draft.writeId]
        entry.draft = { ...entry.draft, attemptedWriteIds }
        persist(entry, entry.draft)
      } else if (entry.storageFailed) {
        persist(entry, entry.draft)
      }
    }
    const result = await save(draft)
    if (result.kind === 'saved' && (draft.baseRevision || !draft.trashed)) {
      // ログアウト後でも、保存した版と一致する下書きだけを削除する。
      void deleteDraft(draft).catch(() => console.warn('保存済みの下書きを削除できませんでした'))
    }
    if (!live(entry)) return
    entry.saving = undefined
    const queued = entry.queued
    entry.queued = false
    if (result.kind === 'saved' || result.kind === 'advanced') {
      advance(entry, draft, result)
    } else if (result.kind === 'conflict') {
      entry.conflict = result
      resolveConflict(entry)
      return
    } else {
      entry.failed = true
      entry.blocked = result.kind === 'permission'
      if (result.kind === 'network') {
        entry.retryDelay = nextDelay(entry.retryDelay)
        schedule(entry, queued ? 0 : entry.retryDelay)
      } else if (result.kind === 'invalid' && entry.draft?.writeId !== draft.writeId) {
        void flush(entry)
      }
      return
    }
    if (entry.draft) void flush(entry)
  }

  function start(userId: string) {
    reset()
    if (!userId) return
    uid = userId
    spaceId = buildPersonalSpaceId(uid)
    void recover(generation)
  }

  async function recover(session: number, drafts?: NoteDraft[]) {
    try {
      drafts ??= await recoverDrafts(uid)
      if (session !== generation) return
      if (drafts.length) await getValidator()
    } catch {
      if (session === generation) recoveryRetry.schedule(() => void recover(session, drafts))
      return
    }
    if (session !== generation) return
    recoveryRetry.reset()
    restore(drafts)
  }

  function restore(drafts: NoteDraft[]) {
    for (const draft of drafts) {
      if (draft.uid !== uid || draft.spaceId !== spaceId) continue
      const entry = reactive<Entry>({
        ...draft, draft, revision: draft.baseRevision, lastWriteId: '',
        invalid: !validateContent?.(draft.contentJson),
      })
      if (entries.has(entry.noteId)) {
        if (entry.invalid) continue
        makeCopy(entry)
      } else {
        entries.set(entry.noteId, entry)
      }
      void flush(entry)
    }
    ready.value = true
    subscribe()
  }

  function create() {
    const noteId = crypto.randomUUID()
    const entry = reactive<Entry>({
      noteId, draftId: crypto.randomUUID(), title: '', excerpt: '', conflictOf: null,
      revision: 0, lastWriteId: '', trashed: false, updatedAt: Date.now(), contentJson: emptyBody,
    })
    entries.set(noteId, entry)
    change(entry)
    return noteId
  }

  function select(id?: string) {
    if (id === selected.value) return
    bodyRetry.reset()
    switchedToCopy.value = false
    const previous = current.value
    selected.value = id
    if (previous) {
      previous.loading = undefined
      previous.composing = false
      if (previous.conflict) resolveConflict(previous)
      else void flush(previous)
    }
    if (current.value) reconcile(current.value)
  }

  function edit(fields: Partial<Pick<Entry, 'title' | 'excerpt' | 'contentJson'>>) {
    const entry = current.value
    if (!entry || !entry.contentJson || entry.invalid || entry.trashed) return
    Object.assign(entry, fields)
    change(entry)
  }

  function setComposing(value: boolean) {
    const entry = current.value
    if (!entry) return
    entry.composing = value
    if (!value) {
      if (entry.conflict) resolveConflict(entry)
      else reconcile(entry)
    }
  }

  function markInvalid() {
    const entry = current.value
    if (entry) entry.invalid = true
  }

  function trash(trashed: boolean) {
    const entry = current.value
    if (!entry?.contentJson || entry.invalid) return
    entry.trashed = trashed
    change(entry, true)
    void flush(entry)
  }

  function open(id?: string) {
    viewing = true
    recoveryRetry.retryNow()
    spaceRetry.retryNow()
    select(id)
    subscribe()
    if (current.value?.blocked) {
      current.value.blocked = false
      void flush(current.value)
    }
  }

  function close() {
    select()
    viewing = false
    stopSubscription()
    remote.clear()
    for (const entry of entries.values()) {
      if (!entry.draft) entries.delete(entry.noteId)
    }
  }

  function flushAll() {
    for (const entry of entries.values()) void flush(entry)
  }

  function online() {
    recoveryRetry.retryNow()
    // オフラインで応答待ちの初期化は、再接続後の試行で置き換える。
    spaceAttempt = undefined
    spaceRetry.reset()
    listRetry.reset()
    bodyRetry.reset()
    subscribe()
    if (current.value) reconcile(current.value)
    for (const entry of entries.values()) entry.blocked = false
    flushAll()
  }

  function visibilityChanged() {
    if (document.hidden) flushAll()
  }

  function confirmLeave(event: BeforeUnloadEvent) {
    event.preventDefault()
    event.returnValue = true
  }

  const unsafeToLeave = computed(() => [...entries.values()].some(entry => entry.draft && entry.storageFailed))
  watch(unsafeToLeave, unsafe => {
    if (unsafe) window.addEventListener('beforeunload', confirmLeave)
    else window.removeEventListener('beforeunload', confirmLeave)
  }, { flush: 'sync' })

  watch(() => account.accessMode === 'newsViewer' ? '' : account.user?.uid ?? '', start,
    { immediate: true, flush: 'sync' })
  window.addEventListener('online', online)
  window.addEventListener('pagehide', flushAll)
  document.addEventListener('visibilitychange', visibilityChanged)
  onScopeDispose(() => {
    reset()
    window.removeEventListener('beforeunload', confirmLeave)
    window.removeEventListener('online', online)
    window.removeEventListener('pagehide', flushAll)
    document.removeEventListener('visibilitychange', visibilityChanged)
  })

  return { list, current, missing, status, ready, switchedToCopy, create, open, close, edit, setComposing, markInvalid, trash }
})
