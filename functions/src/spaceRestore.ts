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
  if (Object.keys(value).length === 2 &&
    typeof _seconds === 'number' && Number.isInteger(_seconds) &&
    _seconds >= -62135596800 && _seconds <= 253402300799 &&
    typeof _nanoseconds === 'number' && Number.isInteger(_nanoseconds) &&
    _nanoseconds >= 0 && _nanoseconds <= 999999999) {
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

function canEdit(data: Data, uid: string) {
  return Array.isArray(data.editableByMemberIds) && data.editableByMemberIds.includes(uid)
}

function prepareRestore(
  name: Collection, saved: Data, current: Data | undefined, uid: string, personal: boolean
) {
  if (saved.deleted === true) return
  if (!personal && (!canEdit(saved, uid) || (current && !canEdit(current, uid)))) return

  const data = { ...saved }
  if (current) {
    for (const field of ['visibleToMemberIds', 'editableByMemberIds']) {
      if (field in current) data[field] = current[field]
      else delete data[field]
    }
  }
  if (name === 'lists') {
    // 未完了件数はタスクの更新トリガーが管理する
    data.incompleteTaskCount = current?.incompleteTaskCount ?? 0
    if (current) current = { ...current, incompleteTaskCount: data.incompleteTaskCount }
  }
  if (!current || current.deleted === true) return { kind: 'missing', data }
  if (!isDeepStrictEqual(data, current)) return { kind: 'changed', data }
  return undefined
}

function logFailure(operation: string, error: unknown) {
  // エラーメッセージには書き込み対象の値が含まれることがある
  const code = isMap(error) && error.code
  console.error(operation, {
    name: error instanceof Error ? error.name : 'Error',
    code: typeof code === 'number' || (typeof code === 'string' && /^[A-Z_\d-]+$/.test(code))
      ? code : undefined,
  })
}

async function processBackup(
  space: FirebaseFirestore.DocumentReference,
  member: FirebaseFirestore.DocumentReference,
  entries: Record<Collection, Entry[]>,
  personal: boolean,
  restore?: { readTime: FirebaseFirestore.Timestamp; includeChanged: boolean }
) {
  const missing = counts()
  const changed = counts()
  const restored = counts()
  let skipped = 0
  for (const name of collections) {
    const collection = space.collection(name)
    for (let start = 0; start < entries[name].length; start += 200) {
      const group = entries[name].slice(start, start + 200)
      const refs = group.map(doc => collection.doc(doc.id))
      if (!restore) {
        const snapshots = await db.getAll(...refs)
        snapshots.forEach((snapshot, index) => {
          const result = prepareRestore(name, group[index].data, snapshot.data(), member.id, personal)
          if (result?.kind === 'missing') missing[name]++
          if (result?.kind === 'changed') changed[name]++
        })
        continue
      }

      const beforeRestore = await db.runTransaction(
        tx => tx.getAll(...refs),
        { readOnly: true, readTime: restore.readTime }
      )
      // 再試行で二重に数えないよう、確定したトランザクションの件数だけを加算する
      const result = await db.runTransaction(async tx => {
        requireOwner(await tx.get(member))
        const snapshots = await tx.getAll(...refs)
        let written = 0
        let skipped = 0
        snapshots.forEach((snapshot, index) => {
          const target = prepareRestore(name, group[index].data, snapshot.data(), member.id, personal)
          if (!target || (target.kind === 'changed' && !restore.includeChanged)) return
          const deletedAfterBackup = !snapshot.exists && beforeRestore[index].exists
          if (deletedAfterBackup ||
            (snapshot.updateTime && snapshot.updateTime.valueOf() > restore.readTime.valueOf())) {
            skipped++
            return
          }
          tx.set(snapshot.ref, target.data)
          written++
        })
        return { written, skipped }
      })
      restored[name] += result.written
      skipped += result.skipped
    }
  }
  return { missing, changed, restored, skipped }
}

export const previewSpaceRestore = callable.https.onCall(async (data, context) => {
  const { space, member, backupId } = await authorize(data, context, true)
  const entries = await readBackup(space.id, backupId)
  const personal = (await space.get()).get('type') === 'personal'
  const { missing, changed } = await processBackup(space, member, entries, personal)
  return { missing, changed }
})

export const restoreSpaceBackup = callable.https.onCall(async (data, context) => {
  const { space, backupId, member, includeChanged } = await authorize(data, context, true)
  const entries = await readBackup(space.id, backupId)
  const snapshot = await space.get()
  if (!snapshot.exists) throw new HttpsError('failed-precondition', 'スペースが見つかりません。')
  const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, '') + 'Z'
  try {
    await backupSpace(snapshot, timestamp)
  } catch (error) {
    logFailure('復元前の保存に失敗しました', error)
    if (error instanceof HttpsError) throw error
    throw new HttpsError('unavailable', '今の状態を保存できなかったため、復元を中止しました。')
  }
  try {
    const personal = snapshot.get('type') === 'personal'
    const { restored, skipped } = await processBackup(space, member, entries, personal, {
      readTime: snapshot.readTime, includeChanged,
    })
    return { restored, skipped }
  } catch (error) {
    logFailure('復元の書き込みに失敗しました', error)
    if (error instanceof HttpsError) throw error
    throw new HttpsError('aborted', '復元が途中で止まりました。もう一度復元すると、残りが戻ります。')
  }
})
