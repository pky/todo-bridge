/**
 * 毎日自動バックアップを実行するスケジュール関数
 *
 * - 毎日AM3:00（JST）に実行
 * - 全ユーザーの旧データと、全スペースのデータをCloud Storageにエクスポート
 * - 7日分のバックアップを保持
 */
import * as functions from 'firebase-functions/v1'
import * as admin from 'firebase-admin'
import { resolveCallerUserId } from './sharedTypes'

const db = admin.firestore()
const storage = admin.storage()
export const backupIdPattern = /^\d{4}-\d{2}-\d{2}(?:T\d{6}Z)?$/

interface BackupResult {
  userId: string
  tasksCount: number
  listsCount: number
  tagsCount: number
  filePath: string
}

interface BackupDocument {
  id: string
  data: FirebaseFirestore.DocumentData
  collections?: Record<string, BackupDocument[]>
}

// スペース直下の一覧には出ない、ドキュメントの下のコレクション
const NESTED_COLLECTIONS: Record<string, string[]> = { documents: ['suggestions'] }

/**
 * ユーザーのデータをエクスポート
 */
async function exportUserData(userId: string): Promise<{
  lists: FirebaseFirestore.DocumentData[]
  tasks: FirebaseFirestore.DocumentData[]
  tags: FirebaseFirestore.DocumentData[]
}> {
  const [tasksDocs, listsDocs, tagsDocs] = await Promise.all([
    db.collection(`users/${userId}/tasks`).get(),
    db.collection(`users/${userId}/lists`).get(),
    db.collection(`users/${userId}/tags`).get(),
  ])

  const tasks = tasksDocs.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }))

  const lists = listsDocs.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }))

  const tags = tagsDocs.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  }))

  return { lists, tasks, tags }
}

async function exportCollection(
  collection: FirebaseFirestore.CollectionReference
): Promise<BackupDocument[]> {
  const snapshot = await collection.get()
  const nestedNames = NESTED_COLLECTIONS[collection.id] ?? []
  return Promise.all(snapshot.docs.map(async (doc) => {
    const data = doc.data()
    // 旧カレンダー連携の認証情報はバックアップに残さない
    delete data.calendarRefreshToken
    if (nestedNames.length === 0) return { id: doc.id, data }
    const nested = await Promise.all(nestedNames.map(async (name) => (
      [name, await exportCollection(doc.ref.collection(name))] as const
    )))
    return { id: doc.id, data, collections: Object.fromEntries(nested) }
  }))
}

/**
 * スペースの全コレクションをCloud Storageに保存
 */
export async function backupSpace(
  space: Pick<FirebaseFirestore.DocumentSnapshot, 'id' | 'ref' | 'data'>,
  date: string
): Promise<Record<string, number>> {
  const collections: Record<string, BackupDocument[]> = {}
  for (const collection of await space.ref.listCollections()) {
    collections[collection.id] = await exportCollection(collection)
  }

  await saveJson(`backups/spaces/${space.id}/${date}.json`, {
    exportedAt: new Date().toISOString(),
    spaceId: space.id,
    space: space.data(),
    collections,
  }, date.includes('T'))

  return Object.fromEntries(
    Object.entries(collections).map(([name, documents]) => [name, documents.length])
  )
}

async function saveJson(filePath: string, data: unknown, createOnly = false): Promise<void> {
  await storage.bucket().file(filePath).save(JSON.stringify(data, null, 2), {
    contentType: 'application/json',
    // 同じ秒に始まった復元で、先に保存した退避ファイルを上書きしない
    ...(createOnly && { preconditionOpts: { ifGenerationMatch: 0 } }),
    metadata: {
      cacheControl: 'no-cache',
    },
  })
}

/**
 * Cloud Storageにバックアップを保存
 */
async function saveBackupToStorage(
  userId: string,
  data: { lists: unknown[]; tasks: unknown[]; tags: unknown[] },
  date: string
): Promise<string> {
  const filePath = `backups/${userId}/${date}.json`
  await saveJson(filePath, {
    exportedAt: new Date().toISOString(),
    userId,
    ...data,
  })
  return filePath
}

/**
 * 7日より古いバックアップを削除
 */
async function cleanupOldBackups(directory: string): Promise<number> {
  const bucket = storage.bucket()
  const [files] = await bucket.getFiles({ prefix: `backups/${directory}/` })

  const cutoff = new Date()
  cutoff.setUTCDate(cutoff.getUTCDate() - 6)
  const firstRetainedDay = cutoff.toISOString().slice(0, 10)

  let deletedCount = 0

  for (const file of files) {
    const name = file.name.slice(`backups/${directory}/`.length)
    const id = name.slice(0, -5)
    if (name.endsWith('.json') && backupIdPattern.test(id) && id.slice(0, 10) < firstRetainedDay) {
      await file.delete()
      deletedCount++
    }
  }

  return deletedCount
}

/**
 * 毎日AM3:00（JST）に全ユーザーと全スペースのデータをバックアップ
 * 1件でも失敗したら、残りを終えてからエラーにする
 */
export async function runDailyBackup(): Promise<{ success: true; results: BackupResult[] }> {
  const today = new Date().toISOString().split('T')[0]
  console.log(`Starting daily backup for ${today}`)

  let failedCount = 0

  // 旧データ側の障害で今のデータが欠けないように、スペースを先に保存する
  let spaceDocs: FirebaseFirestore.QueryDocumentSnapshot[] = []
  try {
    spaceDocs = (await db.collection('spaces').get()).docs
  } catch (error) {
    failedCount++
    console.error('Failed to list spaces:', error)
  }
  let spacesCount = 0

  for (const space of spaceDocs) {
    try {
      const counts = await backupSpace(space, today)
      await cleanupOldBackups(`spaces/${space.id}`)
      spacesCount++
      console.log(`Backup completed for space ${space.id}: ${JSON.stringify(counts)}`)
    } catch (error) {
      failedCount++
      console.error(`Backup failed for space ${space.id}:`, error)
    }
  }

  // 全ユーザーを取得
  const usersSnapshot = await db.collection('users').get()
  const results: BackupResult[] = []

  for (const userDoc of usersSnapshot.docs) {
    const userId = userDoc.id

    try {
      // ユーザーデータをエクスポート
      const data = await exportUserData(userId)

      // Cloud Storageに保存
      const filePath = await saveBackupToStorage(userId, data, today)

      // 古いバックアップを削除
      await cleanupOldBackups(userId)

      results.push({
        userId,
        tasksCount: data.tasks.length,
        listsCount: data.lists.length,
        tagsCount: data.tags.length,
        filePath,
      })

      console.log(`Backup completed for user ${userId}: ${data.tasks.length} tasks`)
    } catch (error) {
      failedCount++
      console.error(`Backup failed for user ${userId}:`, error)
    }
  }

  console.log(`Daily backup completed. ${results.length} users and ${spacesCount} spaces backed up.`)
  if (failedCount > 0) throw new Error(`Daily backup failed for ${failedCount} targets`)
  return { success: true, results }
}

/**
 * 手動バックアップ（テスト・緊急時用）
 */
export const manualBackup = functions
  .region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const userId = resolveCallerUserId(data?.userId, context)

    const today = new Date().toISOString().split('T')[0]

    try {
      const exportData = await exportUserData(userId)
      const filePath = await saveBackupToStorage(userId, exportData, today)

      return {
        success: true,
        filePath,
        tasksCount: exportData.tasks.length,
        listsCount: exportData.lists.length,
        tagsCount: exportData.tags.length,
      }
    } catch (error) {
      throw new functions.https.HttpsError(
        'internal',
        error instanceof Error ? error.message : 'Backup failed'
      )
    }
  })

/**
 * バックアップ一覧を取得
 */
export const listBackups = functions
  .region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const userId = resolveCallerUserId(data?.userId, context)

    const bucket = storage.bucket()
    const [files] = await bucket.getFiles({ prefix: `backups/${userId}/` })

    const backups = files.map((file) => {
      const fileName = file.name.split('/').pop() || ''
      const dateStr = fileName.replace('.json', '')
      return {
        date: dateStr,
        filePath: file.name,
        size: file.metadata.size,
      }
    })

    // 日付で降順ソート
    backups.sort((a, b) => b.date.localeCompare(a.date))

    return { backups }
  })

/**
 * バックアップからリストア
 */
export const restoreFromBackup = functions
  .region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const userId = resolveCallerUserId(data?.userId, context)
    const { date } = data ?? {}
    if (!date) {
      throw new functions.https.HttpsError('invalid-argument', 'date is required')
    }

    const bucket = storage.bucket()
    const filePath = `backups/${userId}/${date}.json`
    const file = bucket.file(filePath)

    const [exists] = await file.exists()
    if (!exists) {
      throw new functions.https.HttpsError('not-found', 'Backup not found')
    }

    const [content] = await file.download()
    const backupData = JSON.parse(content.toString())

    // 現在のデータを削除
    const batch = db.batch()
    const collections = ['tasks', 'lists', 'tags'] as const

    for (const collectionName of collections) {
      const snapshot = await db.collection(`users/${userId}/${collectionName}`).get()
      snapshot.docs.forEach((doc) => batch.delete(doc.ref))
    }
    await batch.commit()

    // バックアップからリストア
    for (const list of backupData.lists || []) {
      const { id, ...listData } = list
      await db.collection(`users/${userId}/lists`).doc(id).set(listData)
    }

    for (const task of backupData.tasks || []) {
      const { id, ...taskData } = task
      await db.collection(`users/${userId}/tasks`).doc(id).set(taskData)
    }

    for (const tag of backupData.tags || []) {
      const { id, ...tagData } = tag
      await db.collection(`users/${userId}/tags`).doc(id).set(tagData)
    }

    return {
      success: true,
      restored: {
        lists: (backupData.lists || []).length,
        tasks: (backupData.tasks || []).length,
        tags: (backupData.tags || []).length,
      },
    }
  })
