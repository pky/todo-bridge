import type { NoteDraft } from '@/types/note'

export const screenId = crypto.randomUUID()
const storeName = 'drafts'
const lockName = (id: string) => 'notes:screen:' + id

function openDatabase(discard: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('note-drafts', 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: ['uid', 'screenId', 'draftId'] })
      store.createIndex('uid', 'uid')
    }
    request.onsuccess = () => {
      const db = request.result
      db.onclose = discard
      db.onversionchange = () => {
        discard()
        db.close()
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('IndexedDB blocked'))
  })
}

function transaction(db: IDBDatabase, update: (store: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    update(tx.objectStore(storeName))
  })
}

async function claimDrafts(db: IDBDatabase, uid: string) {
  const drafts = await new Promise<NoteDraft[]>((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).index('uid').getAll(uid)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const claimed: NoteDraft[] = []
  for (const draft of drafts) {
    if (draft.screenId === screenId) {
      claimed.push(draft)
      continue
    }
    await navigator.locks.request(lockName(draft.screenId), { ifAvailable: true }, async lock => {
      if (!lock) return
      let next: NoteDraft | undefined
      await transaction(db, store => {
        const key = [uid, draft.screenId, draft.draftId]
        const existing = store.get(key)
        existing.onsuccess = () => {
          if (!existing.result) return
          next = { ...draft, screenId }
          store.put(next)
          store.delete(key)
        }
      }).catch(() => {
        next = undefined
      })
      if (next) claimed.push(next)
    })
  }
  return claimed
}

let database: Promise<IDBDatabase> | undefined
let screenLock: Promise<void> | undefined

function getDatabase() {
  if (!database) {
    screenLock ??= new Promise<void>((resolve, reject) => {
      navigator.locks.request(lockName(screenId), () => {
        resolve()
        // ページの破棄まで、この画面の下書きを他のタブに引き継がせない。
        return new Promise<void>(() => {})
      }).catch(reject)
    }).catch(error => {
      screenLock = undefined
      throw error
    })
    const discard = () => {
      if (database === connection) database = undefined
    }
    const connection = screenLock.then(() => openDatabase(discard)).catch(error => {
      discard()
      throw error
    })
    database = connection
  }
  return database
}

async function writeTransaction(update: (store: IDBObjectStore) => void) {
  const connection = getDatabase()
  const db = await connection
  try {
    await transaction(db, update)
  } catch (error) {
    if (database === connection) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error
      database = undefined
      db.close()
    }
    await transaction(await getDatabase(), update)
  }
}

export async function recoverDrafts(uid: string): Promise<NoteDraft[]> {
  const db = await getDatabase()
  return navigator.locks.request('notes:claim', async () => {
    await Promise.all([...pending.values()].filter(write => write.draft.uid === uid).map(write => write.done))
    return claimDrafts(db, uid)
  })
}

interface PendingWrite {
  draft: NoteDraft
  done: Promise<boolean>
}

const pending = new Map<string, PendingWrite>()

async function drain(id: string): Promise<boolean> {
  while (true) {
    const write = pending.get(id)!
    let success = false
    try {
      await writeTransaction(store => store.put(write.draft))
      success = true
    } catch {
      // 保存先の容量不足でも、サーバーへの保存は続ける。
    }
    if (pending.get(id) === write) {
      pending.delete(id)
      return success
    }
  }
}

export function persistDraft(draft: NoteDraft) {
  const previous = pending.get(draft.draftId)
  const done = previous?.done ?? Promise.resolve().then(() => drain(draft.draftId))
  // Vue の Proxy を IndexedDB に渡さないよう、配列も含めて値をコピーする。
  const snapshot = { ...draft, attemptedWriteIds: [...draft.attemptedWriteIds] }
  pending.set(draft.draftId, { draft: snapshot, done })
  return done
}

export async function deleteDraft(draft: NoteDraft) {
  const key = [draft.uid, draft.screenId, draft.draftId]
  await pending.get(draft.draftId)?.done
  await writeTransaction(store => {
    const request = store.get(key)
    request.onsuccess = () => {
      if (request.result?.writeId === draft.writeId) store.delete(key)
    }
  })
}
