import * as admin from 'firebase-admin'
import * as functions from 'firebase-functions/v1'
import { isDeepStrictEqual } from 'node:util'
import { backupIdPattern, backupSpace } from './scheduledBackup'

const db = admin.firestore()
const callable = functions.region('asia-northeast1').runWith({ timeoutSeconds: 540, memory: '512MB' })
const { HttpsError } = functions.https
const collections = ['lists', 'tags', 'tasks'] as const
type Collection = typeof collections[number]
type Counts = Record<Collection, number>
type Data = Record<string, unknown>
type Entry = { id: string; data: Data }

function counts(): Counts {
  return { lists: 0, tags: 0, tasks: 0 }
}

function isMap(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isDocumentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('/') &&
    value !== '.' && value !== '..' && !/^__.*__$/.test(value) && Buffer.byteLength(value) <= 1500
}

function requireOwner(member: FirebaseFirestore.DocumentSnapshot) {
  if (member.get('status') !== 'active' || member.get('role') !== 'owner') {
    throw new HttpsError('permission-denied', 'スペースの所有者だけが操作できます。')
  }
}

async function authorize(data: unknown, context: functions.https.CallableContext, needsBackup: boolean) {
  if (!context.auth) throw new HttpsError('unauthenticated', 'ログインしてください。')
  if (!isMap(data) || !isDocumentId(data.spaceId)) {
    throw new HttpsError('invalid-argument', 'スペースを確認してください。')
  }
  const { spaceId, backupId, includeChanged = false } = data
  if (needsBackup && (typeof backupId !== 'string' || !backupIdPattern.test(backupId))) {
    throw new HttpsError('invalid-argument', 'バックアップの日付を確認してください。')
  }
  if (typeof includeChanged !== 'boolean') {
    throw new HttpsError('invalid-argument', '復元する範囲を確認してください。')
  }
  const space = db.doc(`spaces/${spaceId}`)
  const member = space.collection('members').doc(context.auth.uid)
  requireOwner(await member.get())
  return { space, member, backupId, includeChanged }
}

export const listSpaceBackups = callable.https.onCall(async (data, context) => {
  const { space } = await authorize(data, context, false)
  const prefix = `backups/spaces/${space.id}/`
  const [files] = await admin.storage().bucket().getFiles({ prefix })
  const backups = files.flatMap(({ name }) => {
    const id = name.slice(prefix.length, -5)
    if (!name.endsWith('.json') || !backupIdPattern.test(id)) return []
    return [{ id, beforeRestore: id.includes('T') }]
  })
  backups.sort((a, b) => b.id.localeCompare(a.id))
  return { backups }
})

function restoreTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(restoreTimestamps)
  if (!isMap(value)) return value
  const { _seconds, _nanoseconds } = value
  if (Object.keys(value).length === 2 && typeof _seconds === 'number' && typeof _nanoseconds === 'number') {
    return new admin.firestore.Timestamp(_seconds, _nanoseconds)
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restoreTimestamps(item)]))
}

function parseBackup(content: Buffer, spaceId: string) {
  const backup: unknown = JSON.parse(content.toString())
  if (!isMap(backup) || backup.spaceId !== spaceId || !isMap(backup.collections)) {
    throw new Error()
  }
  const entries: Record<Collection, Entry[]> = { lists: [], tags: [], tasks: [] }
  for (const name of collections) {
    // 空のコレクションは日次バックアップに含まれない
    const documents = backup.collections[name]
    if (documents === undefined) continue
    if (!Array.isArray(documents)) throw new Error()
    const ids = new Set<string>()
    for (const doc of documents) {
      if (!isMap(doc) || !isDocumentId(doc.id) || ids.has(doc.id) || !isMap(doc.data)) {
        throw new Error()
      }
      ids.add(doc.id)
      const data = restoreTimestamps(doc.data)
      if (!isMap(data) || data instanceof admin.firestore.Timestamp) throw new Error()
      entries[name].push({ id: doc.id, data })
    }
  }
  return entries
}

async function readBackup(spaceId: string, backupId: unknown) {
  const file = admin.storage().bucket().file(`backups/spaces/${spaceId}/${backupId}.json`)
  const [content] = await file.download().catch((error: unknown) => {
    if (isMap(error) && error.code === 404) {
      throw new HttpsError('not-found', 'バックアップが見つかりません。')
    }
    throw error
  })
  try {
    return parseBackup(content, spaceId)
  } catch {
    throw new HttpsError('failed-precondition', 'バックアップの内容を読み取れません。')
  }
}

function classify(name: Collection, saved: Data, current: Data | undefined) {
  if (!current) return saved.deleted === true ? 'same' : 'missing'
  if (current.deleted === true && saved.deleted !== true) return 'missing'
  if (name === 'lists') {
    // 未完了件数はタスクの更新トリガーが管理する
    saved = { ...saved, incompleteTaskCount: current.incompleteTaskCount }
    current = { ...current, incompleteTaskCount: current.incompleteTaskCount }
  }
  return isDeepStrictEqual(saved, current) ? 'same' : 'changed'
}

async function processBackup(
  space: FirebaseFirestore.DocumentReference,
  entries: Record<Collection, Entry[]>,
  restore?: { member: FirebaseFirestore.DocumentReference; includeChanged: boolean }
) {
  const missing = counts()
  const changed = counts()
  const restored = counts()
  for (const name of collections) {
    const collection = space.collection(name)
    for (let start = 0; start < entries[name].length; start += 200) {
      const group = entries[name].slice(start, start + 200)
      const refs = group.map(doc => collection.doc(doc.id))
      if (!restore) {
        const snapshots = await db.getAll(...refs)
        snapshots.forEach((snapshot, index) => {
          const result = classify(name, group[index].data, snapshot.data())
          if (result === 'missing') missing[name]++
          if (result === 'changed') changed[name]++
        })
        continue
      }

      // 再試行で二重に数えないよう、確定したトランザクションの件数だけを加算する
      restored[name] += await db.runTransaction(async tx => {
        requireOwner(await tx.get(restore.member))
        const snapshots = await tx.getAll(...refs)
        let written = 0
        snapshots.forEach((snapshot, index) => {
          const saved = group[index].data
          const current = snapshot.data()
          const result = classify(name, saved, current)
          if (result === 'same' || (result === 'changed' && !restore.includeChanged)) return
          const data = name === 'lists'
            ? { ...saved, incompleteTaskCount: current?.incompleteTaskCount ?? 0 }
            : saved
          tx.set(snapshot.ref, data)
          written++
        })
        return written
      })
    }
  }
  return { missing, changed, restored }
}

export const previewSpaceRestore = callable.https.onCall(async (data, context) => {
  const { space, backupId } = await authorize(data, context, true)
  const entries = await readBackup(space.id, backupId)
  const { missing, changed } = await processBackup(space, entries)
  return { missing, changed }
})

export const restoreSpaceBackup = callable.https.onCall(async (data, context) => {
  const { space, backupId, member, includeChanged } = await authorize(data, context, true)
  const entries = await readBackup(space.id, backupId)
  const snapshot = await space.get()
  if (!snapshot.exists) throw new HttpsError('failed-precondition', 'スペースが見つかりません。')
  const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '') + 'Z'
  await backupSpace(snapshot, timestamp)
  const { restored } = await processBackup(space, entries, { member, includeChanged })
  return { restored }
})
