import { expect } from 'e2e'
import { test, seedDocument } from './fixture'

const functionsOrigin = 'http://127.0.0.1:15001'
const corsHeaders = {
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

test('保存完了前に開いた新規タスクでも関連書類を権限エラーなしで読み込む', async ({ app, screen, browser, demoUser }) => {
  const uid = demoUser.uid
  const spaceId = `personal_${uid}`
  const now = new Date()
  const counts = { today: 0, tomorrow: 0, overdue: 0, thisWeek: 0, noDate: 0 }
  const shared = { spaceId, visibleToMemberIds: [uid], editableByMemberIds: [uid], dateCreated: now, dateModified: now }
  const existingTask = {
    ...shared, name: '既存の検証タスク', listId: 'verification-inbox', completed: false, deleted: false,
    parentId: null, priority: 4, tags: [], notes: [], dueDate: null, startDate: null,
    repeat: null, url: null, dateCompleted: null, allDay: false, addToCalendar: false, calendarEventId: null,
  }
  await seedDocument(`spaces/${spaceId}`, { type: 'personal', ownerUid: uid, name: '検証スペース', smartListCounts: counts })
  await seedDocument(`spaces/${spaceId}/members/${uid}`, { status: 'active', role: 'owner' })
  await seedDocument(`users/${uid}/memberships/${spaceId}`, { spaceId, role: 'owner', status: 'active' })
  await seedDocument(`spaces/${spaceId}/lists/verification-inbox`, { ...shared, name: 'Inbox', position: 0, incompleteTaskCount: 1 })
  await seedDocument(`spaces/${spaceId}/tasks/verification-task`, existingTask)
  await browser.setViewport({ width: 1440, height: 900 })
  await browser.addInitScript(() => {
    localStorage.removeItem('mock-lists-data')
    localStorage.removeItem('mock-tasks-data')
  })
  await browser.route(`${functionsOrigin}/**/migrateCurrentUserToPersonalSpace`, async (route) => {
    await route.fulfill({ json: { data: {} }, headers: corsHeaders })
  })
  await browser.route(`${functionsOrigin}/**/getGoogleCalendarServiceConfig`, async (route) => {
    await route.fulfill({ json: { data: { serviceAccountEmail: '' } }, headers: corsHeaders })
  })
  await browser.route(`${functionsOrigin}/**/refreshSmartListCounts`, async (route) => {
    await route.fulfill({ json: { data: counts }, headers: corsHeaders })
  })

  // タスクの保存要求だけを止め、サーバーに存在しないタスクを開いた状態を作る。
  let releaseSave: () => void = () => {}
  const saveReleased = new Promise<void>((resolve) => { releaseSave = resolve })
  await browser.route('http://127.0.0.1:18080/**/Write/channel**', async (route) => {
    await saveReleased
    await route.continue()
  })
  let saved = false
  let requestedBeforeSave = false
  let linksRequested: () => void = () => {}
  const linksRequestedAfterSave = new Promise<void>((resolve) => { linksRequested = resolve })
  await browser.route('http://127.0.0.1:18080/**/Listen/channel**', async (route) => {
    const body = decodeURIComponent(route.request.postData ?? '')
    if (body.includes('"addTarget"') && body.includes('documentTaskLinks')) {
      if (saved) linksRequested()
      else requestedBeforeSave = true
    }
    await route.continue()
  })

  try {
    await app.open('/')
    await expect(screen.getByText('既存の検証タスク', { exact: true })).toBeVisible()
    await screen.getByRole('button', '+ タスクを追加').tap()
    await screen.getByPlaceholder('タスク名を入力').fill('追加直後の検証タスク')
    await screen.getByTestId('submit-task').tap()
    await screen.getByText('追加直後の検証タスク', { exact: true }).tap()
    await expect(screen.getByText('関連書類なし', { exact: true })).toBeVisible()

    // 別タスクの更新が反映されるまで待ち、選択後の購読要求がサーバーと往復したことを保証する。
    await seedDocument(`spaces/${spaceId}/tasks/verification-task`, { ...existingTask, name: '更新後の検証タスク' })
    await expect(screen.getByText('更新後の検証タスク', { exact: true })).toBeVisible()
    await expect(screen.getByText('Missing or insufficient permissions.')).toBeHidden()
    expect(requestedBeforeSave).toBe(false)
  } finally {
    saved = true
    releaseSave()
  }

  await linksRequestedAfterSave
  await expect(screen.getByText('関連書類なし', { exact: true })).toBeVisible()
  await expect(screen.getByText('Missing or insufficient permissions.')).toBeHidden()
  await app.screenshot('task-related-documents-after-save')
})
