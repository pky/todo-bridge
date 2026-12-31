import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore'

const projectId = 'demo-rertm'
const currentDir = dirname(fileURLToPath(import.meta.url))
const rules = readFileSync(resolve(currentDir, '../../firestore.rules'), 'utf8')
const describeWithEmulator = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip

let testEnv: RulesTestEnvironment

async function seedSpace(spaceId: string, ownerUid: string): Promise<void> {
  await seedDoc(`spaces/${spaceId}`, {
    name: 'テスト用家族スペース',
    type: 'family',
    ownerUid,
    memberCount: 1,
    createdAt: Timestamp.fromMillis(1),
    updatedAt: Timestamp.fromMillis(1),
  })
}

async function seedSpaceMember(
  spaceId: string,
  uid: string,
  email: string,
  role: 'owner' | 'member' = 'member'
): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore()
    await setDoc(doc(db, `spaces/${spaceId}/members/${uid}`), {
      uid,
      email,
      displayName: uid,
      role,
      status: 'active',
    })
  })
}

async function seedDoc(path: string, data: Record<string, unknown>): Promise<void> {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore()
    await setDoc(doc(db, path), data)
  })
}

function createFamilyDocument(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Timestamp.fromMillis(1)
  return {
    id: 'document-1',
    spaceId: 'documents-space',
    name: '学校のお知らせ.pdf',
    category: 'school_childcare',
    status: 'ready',
    source: 'file',
    mimeType: 'application/pdf',
    sizeBytes: 1024,
    pageCount: 1,
    originalObjectKey: 'spaces/documents-space/documents/document-1/original/object-1',
    thumbnailObjectKey: null,
    sha256: 'a'.repeat(64),
    uploadedBy: 'alice',
    documentDate: now,
    ocrStatus: 'completed',
    analysisVersion: 1,
    searchIndexVersion: 1,
    calendarEventIds: [],
    createdAt: now,
    updatedAt: now,
    trashedAt: null,
    trashedBy: null,
    ...overrides,
  }
}

function createDocumentSuggestion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Timestamp.fromMillis(1)
  return {
    id: 'suggestion-1',
    type: 'task',
    status: 'pending',
    title: '提出物を準備する',
    value: { dueDate: '2026-07-20' },
    pageNumber: 1,
    sourceExcerpt: '7月20日までに提出',
    confidence: 0.95,
    generatedByVersion: 1,
    acceptedBy: null,
    acceptedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function createDocumentTaskLink(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'link-1',
    spaceId: 'links-space',
    documentId: 'document-1',
    taskId: 'task-1',
    relation: 'attachment',
    pageNumber: null,
    suggestionId: null,
    sourceExcerpt: null,
    createdBy: 'alice',
    createdAt: Timestamp.fromMillis(1),
    ...overrides,
  }
}

describeWithEmulator('firestore rules', () => {
  beforeAll(async () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST
    if (!host) {
      throw new Error('FIRESTORE_EMULATOR_HOST is not set')
    }

    const [emulatorHost, emulatorPort] = host.split(':')
    testEnv = await initializeTestEnvironment({
      projectId,
      firestore: {
        host: emulatorHost,
        port: Number(emulatorPort),
        rules,
      },
    })
  })

  afterAll(async () => {
    await testEnv.cleanup()
  })

  it('可視メンバーは共有リストを読める', async () => {
    await seedSpaceMember('space-1', 'alice', 'alice@example.com')
    await seedDoc('spaces/space-1/lists/list-1', {
      name: '家族の買い物',
      visibleToMemberIds: ['alice'],
      editableByMemberIds: ['alice'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(getDoc(doc(db, 'spaces/space-1/lists/list-1')))
  })

  it('非可視メンバーは共有リストを読めない', async () => {
    await seedSpaceMember('space-1', 'bob', 'bob@example.com')
    await seedDoc('spaces/space-1/lists/list-2', {
      name: 'Aだけ見えるリスト',
      visibleToMemberIds: ['alice'],
      editableByMemberIds: ['alice'],
    })

    const db = testEnv.authenticatedContext('bob', { email: 'bob@example.com' }).firestore()
    await assertFails(getDoc(doc(db, 'spaces/space-1/lists/list-2')))
  })

  it('編集可能メンバーは共有タスクを作成できる', async () => {
    await seedSpaceMember('space-2', 'alice', 'alice@example.com')

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(setDoc(doc(db, 'spaces/space-2/tasks/task-1'), {
      name: '牛乳を買う',
      listId: 'list-1',
      visibleToMemberIds: ['alice'],
      editableByMemberIds: ['alice'],
    }))
  })

  it('非メンバーは共有タスクを作成できない', async () => {
    const db = testEnv.authenticatedContext('mallory', { email: 'mallory@example.com' }).firestore()
    await assertFails(setDoc(doc(db, 'spaces/space-3/tasks/task-1'), {
      name: '侵入テスト',
      listId: 'list-1',
      visibleToMemberIds: ['mallory'],
      editableByMemberIds: ['mallory'],
    }))
  })

  it('activeメンバーは自分のmember文書のroleをownerに変更できない', async () => {
    await seedSpace('member-self-role', 'bob')
    await seedSpaceMember('member-self-role', 'alice', 'alice@example.com')

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/member-self-role/members/alice'), {
      role: 'owner',
    }))
  })

  it('activeメンバーは自分のmember文書のstatusを変更できない', async () => {
    await seedSpace('member-self-status', 'bob')
    await seedSpaceMember('member-self-status', 'alice', 'alice@example.com')

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/member-self-status/members/alice'), {
      status: 'inactive',
    }))
  })

  it('activeメンバーは他人のmember文書を作成できない', async () => {
    await seedSpace('member-other-create', 'alice')
    await seedSpaceMember('member-other-create', 'alice', 'alice@example.com')

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(setDoc(doc(db, 'spaces/member-other-create/members/bob'), {
      uid: 'bob',
      email: 'bob@example.com',
      displayName: 'bob',
      role: 'member',
      status: 'active',
    }))
  })

  it('activeメンバーは他人のmember文書を更新できない', async () => {
    await seedSpace('member-other-update', 'bob')
    await seedSpaceMember('member-other-update', 'alice', 'alice@example.com')
    await seedSpaceMember('member-other-update', 'bob', 'bob@example.com', 'owner')

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/member-other-update/members/bob'), {
      role: 'member',
    }))
  })

  it('編集権限のないactiveメンバーは家族タスクの編集ACLに自分を追加できない', async () => {
    await seedSpace('acl-self-add-tasks', 'bob')
    await seedSpaceMember('acl-self-add-tasks', 'alice', 'alice@example.com')
    await seedSpaceMember('acl-self-add-tasks', 'bob', 'bob@example.com', 'owner')
    await seedDoc('spaces/acl-self-add-tasks/tasks/resource-1', {
      name: '閲覧専用のタスク',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['bob'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/acl-self-add-tasks/tasks/resource-1'), {
      editableByMemberIds: ['bob', 'alice'],
    }))
  })

  it('編集権限のないactiveメンバーは家族リストの編集ACLに自分を追加できない', async () => {
    await seedSpace('acl-self-add-lists', 'bob')
    await seedSpaceMember('acl-self-add-lists', 'alice', 'alice@example.com')
    await seedSpaceMember('acl-self-add-lists', 'bob', 'bob@example.com', 'owner')
    await seedDoc('spaces/acl-self-add-lists/lists/resource-1', {
      name: '閲覧専用のリスト',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['bob'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/acl-self-add-lists/lists/resource-1'), {
      editableByMemberIds: ['bob', 'alice'],
    }))
  })

  it('編集権限のないactiveメンバーは家族タグの編集ACLに自分を追加できない', async () => {
    await seedSpace('acl-self-add-tags', 'bob')
    await seedSpaceMember('acl-self-add-tags', 'alice', 'alice@example.com')
    await seedSpaceMember('acl-self-add-tags', 'bob', 'bob@example.com', 'owner')
    await seedDoc('spaces/acl-self-add-tags/tags/resource-1', {
      name: '閲覧専用のタグ',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['bob'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(updateDoc(doc(db, 'spaces/acl-self-add-tags/tags/resource-1'), {
      editableByMemberIds: ['bob', 'alice'],
    }))
  })

  it('編集者はリストを共有から非公開に変更できる', async () => {
    await seedSpace('list-shared-to-private', 'bob')
    await seedSpaceMember('list-shared-to-private', 'alice', 'alice@example.com')
    await seedSpaceMember('list-shared-to-private', 'bob', 'bob@example.com', 'owner')
    await seedDoc('spaces/list-shared-to-private/lists/list-1', {
      name: '公開範囲を変更するリスト',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['alice', 'bob'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(updateDoc(doc(db, 'spaces/list-shared-to-private/lists/list-1'), {
      visibleToMemberIds: ['alice'],
      editableByMemberIds: ['alice'],
    }))
  })

  it('編集者はリストを非公開から共有に変更できる', async () => {
    await seedSpace('list-private-to-shared', 'bob')
    await seedSpaceMember('list-private-to-shared', 'alice', 'alice@example.com')
    await seedSpaceMember('list-private-to-shared', 'bob', 'bob@example.com', 'owner')
    await seedDoc('spaces/list-private-to-shared/lists/list-1', {
      name: '公開範囲を変更するリスト',
      visibleToMemberIds: ['alice'],
      editableByMemberIds: ['alice'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(updateDoc(doc(db, 'spaces/list-private-to-shared/lists/list-1'), {
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['alice', 'bob'],
    }))
  })

  it('編集者は家族タスクの名前を変更できる', async () => {
    await seedSpace('task-editor-update', 'bob')
    await seedSpaceMember('task-editor-update', 'alice', 'alice@example.com')
    await seedDoc('spaces/task-editor-update/tasks/task-1', {
      name: '変更前のタスク',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['alice', 'bob'],
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(updateDoc(doc(db, 'spaces/task-editor-update/tasks/task-1'), {
      name: '変更後のタスク',
    }))
  })

  it('個人スペースの本人はACLのないタスクを更新できる', async () => {
    await seedDoc('spaces/personal_alice-update', {
      type: 'personal',
      ownerUid: 'alice',
    })
    await seedSpaceMember('personal_alice-update', 'alice', 'alice@example.com', 'owner')
    await seedDoc('spaces/personal_alice-update/tasks/task-1', {
      name: '変更前の個人タスク',
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertSucceeds(updateDoc(doc(db, 'spaces/personal_alice-update/tasks/task-1'), {
      name: '変更後の個人タスク',
    }))
  })

  it('家族メンバーは書類情報を読めるが非メンバーは読めない', async () => {
    await seedSpace('documents-space', 'alice')
    await seedSpaceMember('documents-space', 'alice', 'alice@example.com', 'owner')
    await seedDoc(
      'spaces/documents-space/documents/document-1',
      createFamilyDocument()
    )
    await seedDoc(
      'spaces/documents-space/documents/document-1/suggestions/suggestion-1',
      createDocumentSuggestion()
    )
    await seedDoc('spaces/documents-space/usage/documents', {
      originalBytes: 1024,
      derivedBytes: 256,
      documentCount: 1,
      processingPageCountThisMonth: 1,
      limitBytes: 10 * 1024 * 1024 * 1024,
      warningBytes: 8 * 1024 * 1024 * 1024,
      updatedAt: Timestamp.fromMillis(1),
    })

    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const malloryDb = testEnv.authenticatedContext('mallory', { email: 'mallory@example.com' }).firestore()
    const paths = [
      'spaces/documents-space/documents/document-1',
      'spaces/documents-space/documents/document-1/suggestions/suggestion-1',
      'spaces/documents-space/usage/documents',
    ]

    for (const path of paths) {
      await assertSucceeds(getDoc(doc(aliceDb, path)))
      await assertFails(getDoc(doc(malloryDb, path)))
    }

    await assertSucceeds(getDocs(collection(aliceDb, 'spaces/documents-space/documents')))
    await assertFails(getDocs(collection(malloryDb, 'spaces/documents-space/documents')))
  })

  it('家族メンバーは書類の利用者編集項目だけを更新できる', async () => {
    await seedSpace('documents-edit-space', 'alice')
    await seedSpaceMember('documents-edit-space', 'alice', 'alice@example.com', 'owner')
    await seedDoc(
      'spaces/documents-edit-space/documents/document-1',
      createFamilyDocument({ spaceId: 'documents-edit-space' })
    )

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const documentRef = doc(db, 'spaces/documents-edit-space/documents/document-1')

    await assertSucceeds(updateDoc(documentRef, {
      name: '更新したお知らせ.pdf',
      category: 'other',
      documentDate: null,
      updatedAt: Timestamp.fromMillis(2),
    }))
    await assertFails(updateDoc(documentRef, {
      status: 'trashed',
      updatedAt: Timestamp.fromMillis(3),
    }))
    await assertFails(updateDoc(documentRef, {
      originalObjectKey: 'spaces/attacker/object',
      updatedAt: Timestamp.fromMillis(3),
    }))
    await assertFails(deleteDoc(documentRef))
  })

  it('書類の作成、容量更新、監査記録はクライアントから実行できない', async () => {
    await seedSpace('documents-write-space', 'alice')
    await seedSpaceMember('documents-write-space', 'alice', 'alice@example.com', 'owner')
    await seedDoc('spaces/documents-write-space/usage/documents', {
      originalBytes: 1024,
      derivedBytes: 256,
      documentCount: 1,
      processingPageCountThisMonth: 1,
      limitBytes: 10 * 1024 * 1024 * 1024,
      warningBytes: 8 * 1024 * 1024 * 1024,
      updatedAt: Timestamp.fromMillis(1),
    })

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    await assertFails(setDoc(
      doc(db, 'spaces/documents-write-space/documents/document-1'),
      createFamilyDocument({ spaceId: 'documents-write-space' })
    ))
    await assertFails(updateDoc(doc(db, 'spaces/documents-write-space/usage/documents'), {
      originalBytes: 0,
      limitBytes: 0,
      updatedAt: Timestamp.fromMillis(2),
    }))
    await assertFails(setDoc(doc(db, 'spaces/documents-write-space/documentActivity/activity-1'), {
      type: 'upload_completed',
      createdAt: Timestamp.fromMillis(1),
    }))
  })

  it('抽出候補は採否と修正値だけを更新できる', async () => {
    await seedSpace('suggestions-space', 'alice')
    await seedSpaceMember('suggestions-space', 'alice', 'alice@example.com', 'owner')
    await seedDoc(
      'spaces/suggestions-space/documents/document-1',
      createFamilyDocument({ spaceId: 'suggestions-space' })
    )
    await seedDoc(
      'spaces/suggestions-space/documents/document-1/suggestions/suggestion-1',
      createDocumentSuggestion()
    )

    const db = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const suggestionRef = doc(
      db,
      'spaces/suggestions-space/documents/document-1/suggestions/suggestion-1'
    )

    await assertSucceeds(updateDoc(suggestionRef, {
      status: 'accepted',
      title: '修正した提出物を準備する',
      value: { dueDate: '2026-07-21' },
      acceptedBy: 'alice',
      acceptedAt: Timestamp.fromMillis(2),
      updatedAt: Timestamp.fromMillis(2),
    }))
    await assertFails(updateDoc(suggestionRef, {
      generatedByVersion: 999,
      updatedAt: Timestamp.fromMillis(3),
    }))
    await assertFails(setDoc(
      doc(db, 'spaces/suggestions-space/documents/document-1/suggestions/suggestion-2'),
      createDocumentSuggestion({ id: 'suggestion-2' })
    ))
    await assertFails(deleteDoc(suggestionRef))
  })

  it('Taskを編集できる家族メンバーだけが書類との関連を変更できる', async () => {
    await seedSpace('links-space', 'alice')
    await seedSpaceMember('links-space', 'alice', 'alice@example.com', 'owner')
    await seedSpaceMember('links-space', 'bob', 'bob@example.com')
    await seedDoc(
      'spaces/links-space/documents/document-1',
      createFamilyDocument({ spaceId: 'links-space' })
    )
    await seedDoc('spaces/links-space/tasks/task-1', {
      name: '提出物を準備する',
      listId: 'list-1',
      visibleToMemberIds: ['alice', 'bob'],
      editableByMemberIds: ['alice'],
    })

    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const bobDb = testEnv.authenticatedContext('bob', { email: 'bob@example.com' }).firestore()
    const malloryDb = testEnv.authenticatedContext('mallory', { email: 'mallory@example.com' }).firestore()
    const linkPath = 'spaces/links-space/documentTaskLinks/link-1'

    await assertSucceeds(setDoc(doc(aliceDb, linkPath), createDocumentTaskLink()))
    await assertSucceeds(getDoc(doc(bobDb, linkPath)))
    await assertFails(getDoc(doc(malloryDb, linkPath)))
    const bobTaskLinksQuery = query(
      collection(bobDb, 'spaces/links-space/documentTaskLinks'),
      where('taskId', '==', 'task-1')
    )
    const malloryTaskLinksQuery = query(
      collection(malloryDb, 'spaces/links-space/documentTaskLinks'),
      where('taskId', '==', 'task-1')
    )
    await assertSucceeds(getDocs(bobTaskLinksQuery))
    await assertFails(getDocs(malloryTaskLinksQuery))
    await assertFails(setDoc(
      doc(aliceDb, 'spaces/links-space/documentTaskLinks/link-mismatch'),
      createDocumentTaskLink({ id: 'different-id' })
    ))
    await assertFails(setDoc(
      doc(bobDb, 'spaces/links-space/documentTaskLinks/link-2'),
      createDocumentTaskLink({ id: 'link-2', createdBy: 'bob' })
    ))
    await assertSucceeds(updateDoc(doc(aliceDb, linkPath), {
      relation: 'reference',
      pageNumber: 1,
      suggestionId: 'suggestion-1',
      sourceExcerpt: '提出期限の記載',
    }))
    await assertFails(updateDoc(doc(bobDb, linkPath), { relation: 'source' }))
    await assertSucceeds(deleteDoc(doc(aliceDb, linkPath)))
  })

  it('公開連携設定は家族が読めるが直接更新できず秘密情報はownerにも見せない', async () => {
    await seedSpace('integrations-space', 'alice')
    await seedSpaceMember('integrations-space', 'alice', 'alice@example.com', 'owner')
    await seedSpaceMember('integrations-space', 'bob', 'bob@example.com')
    await seedDoc('spaces/integrations-space/settings/documentIntegrations', {
      r2Enabled: true,
      ocrEnabled: false,
      driveConnected: false,
      calendarConnected: false,
    })
    await seedDoc('privateIntegrations/integrations-space/providers/google', {
      encryptedRefreshToken: '暗号化済みデータ',
    })

    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const bobDb = testEnv.authenticatedContext('bob', { email: 'bob@example.com' }).firestore()
    const publicPath = 'spaces/integrations-space/settings/documentIntegrations'
    const privatePath = 'privateIntegrations/integrations-space/providers/google'

    await assertSucceeds(getDoc(doc(aliceDb, publicPath)))
    await assertSucceeds(getDoc(doc(bobDb, publicPath)))
    await assertFails(updateDoc(doc(aliceDb, publicPath), { r2Enabled: false }))
    await assertFails(updateDoc(doc(bobDb, publicPath), { r2Enabled: false }))
    await assertFails(getDoc(doc(aliceDb, privatePath)))
    await assertFails(getDoc(doc(bobDb, privatePath)))
  })

  it('既存のスペース設定はownerだけが直接更新できる', async () => {
    await seedSpace('settings-space', 'alice')
    await seedSpaceMember('settings-space', 'alice', 'alice@example.com', 'owner')
    await seedSpaceMember('settings-space', 'bob', 'bob@example.com')
    await seedDoc('spaces/settings-space/settings/integrations', {
      calendarId: 'primary',
    })

    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const bobDb = testEnv.authenticatedContext('bob', { email: 'bob@example.com' }).firestore()
    const settingsPath = 'spaces/settings-space/settings/integrations'

    await assertSucceeds(updateDoc(doc(aliceDb, settingsPath), { calendarId: 'family-calendar' }))
    await assertFails(updateDoc(doc(bobDb, settingsPath), { calendarId: 'attacker-calendar' }))
  })

  it('Google CalendarのOAuth秘密情報は認証済みクライアントにも見せない', async () => {
    await seedDoc('appConfig/googleCalendar', {
      clientId: '公開可能なID',
      clientSecret: 'クライアントへ返さない値',
    })
    await seedDoc('appConfig/authAccess', { allowedEmails: [] })
    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()

    await assertFails(getDoc(doc(aliceDb, 'appConfig/googleCalendar')))
    await assertSucceeds(getDoc(doc(aliceDb, 'appConfig/authAccess')))
  })

  it('要対応記事の集約ドキュメントはサインイン済みなら読めるが未サインインは読めない', async () => {
    await seedDoc('topics/mobile/meta/actionItems', { items: {}, updatedAt: Timestamp.fromMillis(1) })
    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const anonymousDb = testEnv.unauthenticatedContext().firestore()

    await assertSucceeds(getDoc(doc(aliceDb, 'topics/mobile/meta/actionItems')))
    await assertFails(getDoc(doc(anonymousDb, 'topics/mobile/meta/actionItems')))
  })

  it('要対応記事の集約ドキュメントにはサインイン済みでも書き込めない', async () => {
    await seedDoc('topics/mobile/meta/actionItems', { items: {}, updatedAt: Timestamp.fromMillis(1) })
    const aliceDb = testEnv.authenticatedContext('alice', { email: 'alice@example.com' }).firestore()
    const path = 'topics/mobile/meta/actionItems'

    await assertFails(setDoc(doc(aliceDb, path), { items: { injected: { url: 'https://example.com/x' } } }))
    await assertFails(updateDoc(doc(aliceDb, path), { updatedAt: Timestamp.fromMillis(2) }))
    await assertFails(deleteDoc(doc(aliceDb, path)))
    await assertFails(setDoc(doc(aliceDb, 'topics/mobile/meta/other'), { items: {} }))
  })

  describe('ノート', () => {
    const author = 'note-author'
    const member = 'note-member'
    const outsider = 'note-outsider'
    const createdAt = Timestamp.fromMillis(1)
    const contentJson = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] })

    function note(uid: string, revision: number, created = serverTimestamp()) {
      return {
        title: '検証用ノート', excerpt: '', revision, lastWriteId: `write-${revision}`,
        conflictOf: null, createdBy: uid, createdAt: created,
        updatedAt: serverTimestamp(), trashedAt: null,
        visibleToMemberIds: [uid], editableByMemberIds: [uid],
      }
    }

    function contents(revision: number) {
      return { contentJson, schemaVersion: 1, revision }
    }

    for (const [label, spaceId] of [['個人', `personal_${author}`], ['共有', 'notes-family']]) {
      const space = `spaces/${spaceId}`
      const notes = `${space}/notes`
      const bodies = `${space}/noteContents`
      const ownerDb = () => testEnv.authenticatedContext(author).firestore()

      async function seedNote(id: string, trashedAt: Timestamp | null = null) {
        await seedDoc(`${notes}/${id}`, { ...note(author, 1), createdAt, updatedAt: createdAt, trashedAt })
        await seedDoc(`${bodies}/${id}`, contents(1))
      }

      function save(
        db: ReturnType<typeof ownerDb>,
        id: string,
        metadata: Record<string, unknown>,
        body: Record<string, unknown>,
      ) {
        const batch = writeBatch(db)
        batch.set(doc(db, notes, id), metadata)
        batch.set(doc(db, bodies, id), body)
        return batch.commit()
      }

      describe(`${label}スペース`, () => {
        beforeAll(async () => {
          if (label === '個人') await seedDoc(space, { type: 'personal', ownerUid: author })
          else await seedSpace(spaceId, author)
          await seedSpaceMember(spaceId, author, 'author@example.test', 'owner')
          if (label === '共有') await seedSpaceMember(spaceId, member, 'member@example.test')
          await seedNote('original')
        })

        for (const [role, uid] of [
          ['本人', author], ['未ログイン', ''], ['非メンバー', outsider], ['他のメンバー', member],
        ]) {
          if (label === '個人' && uid === member) continue
          const check = uid === author ? assertSucceeds : assertFails
          const db = () => (uid ? testEnv.authenticatedContext(uid) : testEnv.unauthenticatedContext()).firestore()
          const actor = uid || 'anonymous'

          describe(role, () => {
            for (const path of [notes, bodies]) {
              const name = path === notes ? 'notes' : 'noteContents'
              it(`${name}の個別取得`, async () => {
                await check(getDoc(doc(db(), path, 'original')))
              })

              it(`${name}の無条件の一覧取得を拒否する`, async () => {
                await assertFails(getDocs(collection(db(), path)))
              })

              it(`${name}の完全削除を拒否する`, async () => {
                await assertFails(deleteDoc(doc(db(), path, 'original')))
              })
            }

            it('本人の可視ACLで絞ったnotesの一覧取得', async () => {
              await check(getDocs(query(collection(db(), notes), where('visibleToMemberIds', 'array-contains', author))))
            })

            it('notesとnoteContentsの同時作成', async () => {
              await check(save(db(), `new-${actor}`, note(author, 1), contents(1)))
            })

            it('notesとnoteContentsの同時更新', async () => {
              const id = `edit-${actor}`
              await seedNote(id)
              await check(save(db(), id, { ...note(author, 2, createdAt), title: '変更後' }, contents(2)))
            })

            for (const [action, id, before, after] of [
              ['ごみ箱に入れる', 'trash', null, serverTimestamp()],
              ['ごみ箱から戻す', 'restore', createdAt, null],
            ] as const) {
              it(action, async () => {
                const target = `${id}-${actor}`
                await seedNote(target, before)
                await check(save(db(), target, { ...note(author, 2, createdAt), trashedAt: after }, contents(2)))
              })
            }
          })
        }

        it('非メンバーは自分を作成者にしても作成できない', async () => {
          const db = testEnv.authenticatedContext(outsider).firestore()
          await assertFails(save(db, 'outside', note(outsider, 1), contents(1)))
        })

        if (label === '共有') {
          it('他のメンバーも自分のノートだけは作成できる', async () => {
            const db = testEnv.authenticatedContext(member).firestore()
            await assertSucceeds(save(db, 'own', note(member, 1), contents(1)))
          })
        }

        for (const [name, path, data] of [
          ['notes', notes, note(author, 1)], ['noteContents', bodies, contents(1)],
        ] as const) {
          it(`${name}だけの作成を拒否する`, async () => {
            await assertFails(setDoc(doc(ownerDb(), path, 'single-create'), data))
          })
          it(`${name}だけの更新を拒否する`, async () => {
            const update = name === 'notes' ? note(author, 2, createdAt) : contents(2)
            await assertFails(setDoc(doc(ownerDb(), path, 'original'), update))
          })
        }

        it('本文だけを同じrevisionで上書きできない', async () => {
          const changed = JSON.stringify({ type: 'doc', content: [{
            type: 'paragraph', content: [{ type: 'text', text: '変更後の本文' }],
          }] })
          await assertFails(updateDoc(doc(ownerDb(), bodies, 'original'), { contentJson: changed }))
        })

        it.each([
          ['作成時に1以外', 'invalid-create', 2, 2], ['作成時に不一致', 'invalid-create', 1, 2],
          ['更新時に据え置き', 'original', 1, 1], ['更新時に2増加', 'original', 3, 3],
          ['更新時に本文だけ据え置き', 'original', 2, 1], ['更新時に一覧だけ据え置き', 'original', 1, 2],
        ] as const)('revisionが%sなら拒否する', async (_, id, revision, bodyRevision) => {
          const metadata = note(author, revision, id === 'original' ? createdAt : serverTimestamp())
          await assertFails(save(ownerDb(), id, metadata, contents(bodyRevision)))
        })

        it.each([
          ['createdBy', { createdBy: member }], ['createdAt', { createdAt: Timestamp.fromMillis(2) }],
          ['conflictOf', { conflictOf: 'another' }],
          ['visibleToMemberIds', { visibleToMemberIds: [author, member] }],
          ['editableByMemberIds', { editableByMemberIds: [author, member] }],
        ] as const)('更新時の%sの変更を拒否する', async (_, change) => {
          await assertFails(save(ownerDb(), 'original', { ...note(author, 2, createdAt), ...change }, contents(2)))
        })

        for (const field of ['visibleToMemberIds', 'editableByMemberIds']) {
          it(`作成時に${field}へ他人を追加すると拒否する`, async () => {
            await assertFails(save(ownerDb(), 'invalid-acl', { ...note(author, 1), [field]: [author, member] }, contents(1)))
          })
        }

        for (const [action, id, revision] of [['作成', 'invalid', 1], ['更新', 'original', 2]] as const) {
          it.each([
            ['題名が501文字', { title: 'あ'.repeat(501) }, {}],
            ['notesに余分なフィールド', { extra: true }, {}],
            ['noteContentsに余分なフィールド', {}, { extra: true }],
          ] as const)(`${action}時に%sなら拒否する`, async (_, change, bodyChange) => {
            const metadata = note(author, revision, revision === 1 ? serverTimestamp() : createdAt)
            await assertFails(save(ownerDb(), id, { ...metadata, ...change }, { ...contents(revision), ...bodyChange }))
          })
        }
      })
    }
  })
})

describeWithEmulator('ニュース操作イベントと確定結果のクライアント権限', () => {
  let newsEnv: RulesTestEnvironment
  const ownerUid = 'fiction-news-owner'
  const otherUid = 'fiction-news-other'

  beforeAll(async () => {
    const host = process.env.FIRESTORE_EMULATOR_HOST
    if (!host) throw new Error('FIRESTORE_EMULATOR_HOST が必要です')
    const [emulatorHost, emulatorPort] = host.split(':')
    newsEnv = await initializeTestEnvironment({
      projectId,
      firestore: { host: emulatorHost, port: Number(emulatorPort), rules },
    })
  })

  afterAll(async () => {
    await newsEnv.cleanup()
  })

  async function seedNewsDoc(path: string): Promise<void> {
    await newsEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), path), {
        topic: 'ai', articleId: 'fiction-article', action: 'readLater',
        receivedAt: Timestamp.fromMillis(1), title: '架空のニュース',
      })
    })
  }

  for (const collectionName of ['newsActionEvents', 'newsActionReceipts']) {
    // 再帰ワイルドカード配下の子文書にも同じ保護を適用する。
    for (const nested of [false, true]) {
      const suffix = nested ? '/metadata/child' : ''
      const label = `${collectionName}${nested ? 'の子文書' : 'の文書'}`

      it(`本人も${label}をcreateできない`, async () => {
        const db = newsEnv.authenticatedContext(ownerUid).firestore()
        const path = `users/${ownerUid}/${collectionName}/create-test${suffix}`
        await assertFails(setDoc(doc(db, path), {
          topic: 'ai', articleId: 'fiction-article', action: 'dismiss', receivedAt: Timestamp.fromMillis(1),
        }))
      })

      it(`本人も${label}をupdateできない`, async () => {
        const path = `users/${ownerUid}/${collectionName}/update-test${suffix}`
        await seedNewsDoc(path)
        const db = newsEnv.authenticatedContext(ownerUid).firestore()
        await assertFails(updateDoc(doc(db, path), { action: 'dismiss' }))
      })

      it(`本人も${label}をdeleteできない`, async () => {
        const path = `users/${ownerUid}/${collectionName}/delete-test${suffix}`
        await seedNewsDoc(path)
        const db = newsEnv.authenticatedContext(ownerUid).firestore()
        await assertFails(deleteDoc(doc(db, path)))
      })

      it(`本人は${label}をgetできる`, async () => {
        const path = `users/${ownerUid}/${collectionName}/owner-read-test${suffix}`
        await seedNewsDoc(path)
        const db = newsEnv.authenticatedContext(ownerUid).firestore()
        await assertSucceeds(getDoc(doc(db, path)))
      })

      it(`他人は${label}をgetできない`, async () => {
        const path = `users/${ownerUid}/${collectionName}/other-read-test${suffix}`
        await seedNewsDoc(path)
        const db = newsEnv.authenticatedContext(otherUid).firestore()
        await assertFails(getDoc(doc(db, path)))
      })
    }
  }

  for (const collectionName of ['tasks', 'lists', 'newsInteractions', 'newsPreferences', 'memberships']) {
    it(`本人の${collectionName}への既存のcreate・update・delete権限を維持する`, async () => {
      const db = newsEnv.authenticatedContext(ownerUid).firestore()
      const ref = doc(db, `users/${ownerUid}/${collectionName}/existing-access-test`)
      await assertSucceeds(setDoc(ref, { name: '架空のデータ', topic: 'ai' }))
      await assertSucceeds(updateDoc(ref, { name: '更新後の架空データ' }))
      await assertSucceeds(deleteDoc(ref))
    })
  }
})
