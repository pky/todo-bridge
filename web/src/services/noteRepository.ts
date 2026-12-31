import {
  collection, doc, getDocFromServer, onSnapshot, query, runTransaction, serverTimestamp, where,
  type DocumentData,
} from 'firebase/firestore'
import { auth, db } from '@/services/firebase'
import type { NoteBody, NoteDraft, NoteSummary, SaveResult } from '@/types/note'

function summaryOf(noteId: string, data: DocumentData): NoteSummary {
  return {
    noteId, title: data.title, excerpt: data.excerpt, revision: data.revision,
    lastWriteId: data.lastWriteId, conflictOf: data.conflictOf,
    trashed: data.trashedAt !== null, updatedAt: data.updatedAt.toMillis(),
  }
}

export function subscribeNotes(spaceId: string, uid: string, receive: (notes: NoteSummary[]) => void,
  failed: (error: unknown) => void) {
  const visible = query(collection(db, 'spaces', spaceId, 'notes'), where('visibleToMemberIds', 'array-contains', uid))
  return onSnapshot(visible, { includeMetadataChanges: true }, snapshot => {
    if (snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites) return
    receive(snapshot.docs.map(item => summaryOf(item.id, item.data())))
  }, failed)
}

export async function readBody(spaceId: string, noteId: string): Promise<NoteBody | null> {
  const snapshot = await getDocFromServer(doc(db, 'spaces', spaceId, 'noteContents', noteId))
  const data = snapshot.data()
  return data ? { contentJson: data.contentJson, schemaVersion: data.schemaVersion, revision: data.revision } : null
}

function compare(draft: NoteDraft, current: DocumentData): SaveResult | undefined {
  if (current.lastWriteId === draft.writeId) return { kind: 'saved', revision: current.revision }
  if (current.revision === draft.baseRevision + 1 && draft.attemptedWriteIds.includes(current.lastWriteId)) {
    return { kind: 'advanced', revision: current.revision, writeId: current.lastWriteId }
  }
  if (current.revision !== draft.baseRevision) return { kind: 'conflict' }
}

function failure(error: unknown): SaveResult {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 'permission-denied' || code === 'unauthenticated') return { kind: 'permission' }
  if (code === 'invalid-argument' || code === 'out-of-range') return { kind: 'invalid' }
  return { kind: 'network' }
}

export function isNetworkFailure(error: unknown) {
  return failure(error).kind === 'network'
}

export async function saveNote(draft: NoteDraft): Promise<SaveResult> {
  const { spaceId, noteId, uid, baseRevision, title, excerpt, writeId, conflictOf, contentJson } = draft
  const note = doc(db, 'spaces', spaceId, 'notes', noteId)
  const body = doc(db, 'spaces', spaceId, 'noteContents', noteId)
  const revision = baseRevision + 1
  try {
    return await runTransaction<SaveResult>(db, async tx => {
      if (auth.currentUser?.uid !== uid) return { kind: 'permission' }
      // 新規作成では未作成の文書を読めないため、ルールで revision 1 の作成を保証する。
      const current = baseRevision ? (await tx.get(note)).data() : undefined
      if (baseRevision && !current) return { kind: 'permission' }
      if (current) {
        const result = compare(draft, current)
        if (result?.kind === 'conflict' && draft.trashOnly) {
          const latestBody = (await tx.get(body)).data()
          if (!latestBody || latestBody.revision !== current.revision) return { kind: 'invalid' }
          return {
            kind: 'conflict',
            latest: {
              ...summaryOf(noteId, current),
              contentJson: latestBody.contentJson, schemaVersion: latestBody.schemaVersion,
            },
          }
        }
        if (result) return result
      }
      if (auth.currentUser?.uid !== uid) return { kind: 'permission' }
      tx.set(note, {
        title, excerpt, revision, lastWriteId: writeId, conflictOf,
        createdBy: uid, createdAt: current?.createdAt ?? serverTimestamp(), updatedAt: serverTimestamp(),
        trashedAt: current && draft.trashed ? current.trashedAt ?? serverTimestamp() : null,
        visibleToMemberIds: [uid], editableByMemberIds: [uid],
      })
      tx.set(body, { contentJson, schemaVersion: 1, revision })
      return { kind: 'saved', revision }
    }, { maxAttempts: 1 })
  } catch (error) {
    const result = failure(error)
    if (baseRevision || result.kind !== 'permission' || auth.currentUser?.uid !== uid) return result
    // 作成の応答が失われた場合、同じ ID への再作成は更新ルールで拒否される。
    try {
      const current = (await getDocFromServer(note)).data()
      return current ? compare(draft, current) ?? result : result
    } catch (readError) {
      return failure(readError)
    }
  }
}
