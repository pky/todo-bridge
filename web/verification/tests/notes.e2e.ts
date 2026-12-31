import type { Browser } from '@e2e-dev/web'
import { expect, type Screen } from 'e2e'
import { commitDocuments, firestoreOrigin, readCollection, seedDocument, test } from './fixture'

const title = '観察記録'
const initialText = '最初の記録'
const noteId = 'original'
const firestoreRequests = `${firestoreOrigin}/**`
const functionsOrigin = 'http://127.0.0.1:15001'
const corsHeaders = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function paragraph(text: string) {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
}

async function prepareSpace(uid: string, browser: Browser) {
  await browser.route(`${functionsOrigin}/**/migrateCurrentUserToPersonalSpace`, async (route) => {
    await route.fulfill({ json: { data: { success: true } }, headers: corsHeaders })
  })
  const spaceId = `personal_${uid}`
  const space = `spaces/${spaceId}`
  const membership = { role: 'owner', status: 'active' }
  await seedDocument(space, { type: 'personal', ownerUid: uid, name: '検証スペース' })
  await seedDocument(`${space}/members/${uid}`, { ...membership, uid })
  await seedDocument(`users/${uid}/memberships/${spaceId}`, { ...membership, spaceId })
  return space
}

async function seedNote(space: string, uid: string) {
  const now = new Date()
  await seedDocument(`${space}/notes/${noteId}`, {
    title, excerpt: initialText, revision: 1, lastWriteId: 'initial', conflictOf: null,
    createdBy: uid, createdAt: now, updatedAt: now, trashedAt: null,
    visibleToMemberIds: [uid], editableByMemberIds: [uid],
  })
  await seedDocument(`${space}/noteContents/${noteId}`, {
    contentJson: JSON.stringify(paragraph(initialText)), schemaVersion: 1, revision: 1,
  })
}

function editor(screen: Screen) {
  return {
    title: screen.getByRole('textbox', 'ノートの題名'),
    body: screen.getByRole('textbox', 'ノートの本文'),
    status: screen.getByRole('status'),
  }
}

async function readNotes(space: string) {
  const notes = await readCollection(`${space}/notes`)
  const bodies = await readCollection(`${space}/noteContents`)
  return notes.map(({ name, fields }) => {
    const id = name.split('/').at(-1)
    const body = bodies.find(doc => doc.name.endsWith(`/${id}`))?.fields
    if (!body || !('stringValue' in body.contentJson)) throw new Error('本文がありません')
    return {
      id, title: fields.title, conflictOf: fields.conflictOf, revision: fields.revision,
      bodyRevision: body.revision, schemaVersion: body.schemaVersion, content: JSON.parse(body.contentJson.stringValue),
    }
  })
}

async function resumeFirestore(browser: Browser) {
  await browser.unroute(firestoreRequests)
  await browser.evaluate(() => window.dispatchEvent(new Event('online')))
}

test('見出し・箇条書き・太字を自動保存し、再読み込み後も表示する', async ({ app, browser, screen, demoUser }) => {
  const space = await prepareSpace(demoUser.uid, browser)
  await app.open('/notes')
  await screen.getByRole('button', '新しいノート').tap()
  const note = editor(screen)
  await note.title.fill(title)
  await note.body.tap()
  await screen.getByRole('button', '見出し').tap()
  await browser.keyboard.type('春の観察')
  await browser.keyboard.press('Enter')
  await screen.getByRole('button', '箇条書き').tap()
  await screen.getByRole('button', '太字').tap()
  await browser.keyboard.type('桜が開花')

  const content = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '春の観察' }] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{
        type: 'paragraph', content: [{ type: 'text', text: '桜が開花', marks: [{ type: 'bold' }] }],
      }] }] },
    ],
  }
  await expect.poll(() => readNotes(space), { timeout: 15_000 }).toMatchObject([{
    title: { stringValue: title }, conflictOf: { nullValue: null }, schemaVersion: { integerValue: '1' }, content,
  }])
  const [saved] = await readNotes(space)
  expect(saved.revision).toMatchObject({ integerValue: expect.stringMatching(/^[1-9]\d*$/) })
  expect(saved.bodyRevision).toEqual(saved.revision)
  await expect(note.status).toHaveText('保存済み')
  await expect(browser).toHaveURL(`/notes/${saved.id}`)
  await browser.reload()
  await expect(note.title).toHaveValue(title)
  await expect(browser.locator('[role="textbox"] h2').filter({ hasText: '春の観察' })).toHaveText('春の観察')
  await expect(browser.locator('[role="textbox"] ul li strong').filter({ hasText: '桜が開花' })).toHaveText('桜が開花')
})

test('古い版からの保存は元の本文を保持し、控えを1件だけ作る', async ({ app, browser, screen, demoUser }) => {
  const space = await prepareSpace(demoUser.uid, browser)
  await seedNote(space, demoUser.uid)
  await browser.setViewport({ width: 1440, height: 900 })
  await app.open(`/notes/${noteId}`)
  const note = editor(screen)
  await expect(note.body).toHaveText(initialText)
  await browser.route(firestoreRequests, route => route.abort())
  const later = '後から書いた記録'
  await note.body.fill(later)
  await expect(note.body).toHaveText(later)

  // 操作できるタブは1つなので、別画面の先行保存をEmulatorの原子的な書き込みで再現する。
  const first = '先に保存した記録'
  const [metadata] = await readCollection(`${space}/notes`)
  const [body] = await readCollection(`${space}/noteContents`)
  const revision = { integerValue: '2' }
  await commitDocuments([
    { name: metadata.name, fields: {
      ...metadata.fields, revision, lastWriteId: { stringValue: 'first-save' },
      excerpt: { stringValue: first }, updatedAt: { timestampValue: new Date().toISOString() },
    } },
    { name: body.name, fields: {
      ...body.fields, revision, contentJson: { stringValue: JSON.stringify(paragraph(first)) },
    } },
  ])
  await resumeFirestore(browser)
  await expect(screen.getByText('別の画面で先に変更されたため、ここからは控えに書いています')).toBeVisible({ timeout: 15_000 })
  await expect(note.body).toHaveText(later)
  await expect(note.status).toHaveText('保存済み')
  await screen.getByRole('button', '元のノートを開く').tap()
  await expect(note.body).toHaveText(first)
  const copyTitle = `${title}（控え）`
  const list = screen.getByRole('navigation', 'ノート一覧')
  await list.getByRole('link', copyTitle).tap()
  await expect(note.body).toHaveText(later)
  const notes = await readNotes(space)
  expect(notes).toHaveLength(2)
  expect(notes.find(item => item.id === noteId)).toMatchObject({
    revision, bodyRevision: revision, conflictOf: { nullValue: null }, content: paragraph(first),
  })
  const copy = notes.find(item => item.id !== noteId)
  expect(copy).toMatchObject({
    title: { stringValue: copyTitle }, conflictOf: { stringValue: noteId }, content: paragraph(later),
  })
  expect(copy?.revision).toEqual({ integerValue: '1' })
  expect(copy?.bodyRevision).toEqual(copy?.revision)
  expect(await readCollection(`${space}/noteContents`)).toHaveLength(2)
})

test('通信断の下書きを再読み込み後も保持し、復旧すると保存する', async ({ app, browser, screen, demoUser }) => {
  const space = await prepareSpace(demoUser.uid, browser)
  await seedNote(space, demoUser.uid)
  await app.open(`/notes/${noteId}`)
  const note = editor(screen)
  await expect(note.body).toHaveText(initialText)
  await browser.route(firestoreRequests, route => route.abort())
  const draft = '通信が切れた間の記録'
  await note.body.fill(draft)
  await expect(note.status).toHaveText('未保存', { timeout: 15_000 })
  await browser.reload()
  await expect(note.body).toHaveText(draft)
  await expect(note.status).toHaveText('未保存')
  expect(await readNotes(space)).toMatchObject([{ id: noteId, content: paragraph(initialText) }])
  await resumeFirestore(browser)
  await expect(note.status).toHaveText('保存済み', { timeout: 15_000 })
  expect(await readNotes(space)).toMatchObject([{
    id: noteId, content: paragraph(draft), revision: { integerValue: '2' }, bodyRevision: { integerValue: '2' },
  }])
})

test('別画面の保存を反映した後に取り消しても、最新の本文を保持する', async ({ app, browser, screen, demoUser }) => {
  const space = await prepareSpace(demoUser.uid, browser)
  await seedNote(space, demoUser.uid)
  await app.open(`/notes/${noteId}`)
  const note = editor(screen)
  await expect(note.body).toHaveText(initialText)
  await note.body.tap()
  await browser.keyboard.press('End')
  await browser.keyboard.type('追記')
  await expect(note.body).toHaveText(`${initialText}追記`)
  await expect(note.status).toHaveText('保存済み', { timeout: 15_000 })

  const [metadata] = await readCollection(`${space}/notes`)
  const [body] = await readCollection(`${space}/noteContents`)
  expect(metadata.fields.revision).toEqual({ integerValue: '2' })
  expect(body.fields.revision).toEqual(metadata.fields.revision)
  const remoteText = '別の画面で更新した記録'
  const revision = { integerValue: '3' }
  await commitDocuments([
    { name: metadata.name, fields: {
      ...metadata.fields, revision, lastWriteId: { stringValue: 'remote-edit' },
      excerpt: { stringValue: remoteText }, updatedAt: { timestampValue: new Date().toISOString() },
    } },
    { name: body.name, fields: {
      ...body.fields, revision, contentJson: { stringValue: JSON.stringify(paragraph(remoteText)) },
    } },
  ])
  await expect(note.body).toHaveText(remoteText, { timeout: 15_000 })
  await note.body.tap()
  await browser.keyboard.press('ControlOrMeta+z')
  await expect(note.body).toHaveText(remoteText)
  expect(await readNotes(space)).toMatchObject([{
    id: noteId, revision, bodyRevision: revision, content: paragraph(remoteText),
  }])

  // 題名の自動保存を待ち、取り消しによる余分な更新がないことも確認する。
  const newTitle = '更新した観察記録'
  await note.title.fill(newTitle)
  await expect(note.status).toHaveText('保存済み', { timeout: 15_000 })
  await expect(note.body).toHaveText(remoteText)
  expect(await readNotes(space)).toMatchObject([{
    id: noteId, title: { stringValue: newTitle }, content: paragraph(remoteText),
    revision: { integerValue: '4' }, bodyRevision: { integerValue: '4' },
  }])
})

test('古い版からごみ箱に入れると、控えを作らず最新の本文を保持する', async ({ app, browser, screen, demoUser }) => {
  const space = await prepareSpace(demoUser.uid, browser)
  await seedNote(space, demoUser.uid)
  await browser.setViewport({ width: 1440, height: 900 })
  await app.open(`/notes/${noteId}`)
  const note = editor(screen)
  await expect(note.body).toHaveText(initialText)
  await browser.route(firestoreRequests, route => route.abort())
  await screen.getByRole('button', 'ごみ箱に入れる').tap()
  await expect(screen.getByRole('button', 'ノートを戻す')).toBeVisible()

  const remoteText = '先に保存した記録'
  const [metadata] = await readCollection(`${space}/notes`)
  const [body] = await readCollection(`${space}/noteContents`)
  const revision = { integerValue: '2' }
  await commitDocuments([
    { name: metadata.name, fields: {
      ...metadata.fields, revision, lastWriteId: { stringValue: 'remote-edit' },
      excerpt: { stringValue: remoteText }, updatedAt: { timestampValue: new Date().toISOString() },
    } },
    { name: body.name, fields: {
      ...body.fields, revision, contentJson: { stringValue: JSON.stringify(paragraph(remoteText)) },
    } },
  ])
  await resumeFirestore(browser)
  await expect(note.status).toHaveText('保存済み', { timeout: 15_000 })
  const [trashed] = await readCollection(`${space}/notes`)
  expect(trashed.fields.trashedAt).toMatchObject({ timestampValue: expect.any(String) })
  expect(await readNotes(space)).toMatchObject([{
    id: noteId, title: { stringValue: title }, conflictOf: { nullValue: null },
    revision: { integerValue: '3' }, bodyRevision: { integerValue: '3' }, content: paragraph(remoteText),
  }])
  expect(await readCollection(`${space}/noteContents`)).toHaveLength(1)
})
