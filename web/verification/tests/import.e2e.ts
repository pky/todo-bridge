import { expect } from 'e2e'
import { readCollection, seedDocument, test } from './fixture'

test('データタブで取り込んだリストとタグ付きタスクを個人スペースのホームに表示する', async ({
  app, browser, screen, demoUser,
}) => {
  const { uid } = demoUser
  const spaceId = `personal_${uid}`
  const space = `spaces/${spaceId}`
  const user = `users/${uid}`
  const membership = { role: 'owner', status: 'active', displayName: '個人スペース' }
  await seedDocument(space, { type: 'personal', ownerUid: uid, name: membership.displayName })
  await seedDocument(`${space}/members/${uid}`, { ...membership, uid })
  await seedDocument(`${user}/memberships/${spaceId}`, { ...membership, spaceId })

  // 専用EmulatorではFunctionsを起動しないため、画面初期化に必要な応答を用意する。
  const functions = 'http://127.0.0.1:15001/**'
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type,authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  }
  await browser.route(`${functions}/migrateCurrentUserToPersonalSpace`, async (route) => {
    await route.fulfill({ headers, json: { data: { success: true, migrated: false, spaceId } } })
  })
  await browser.route(`${functions}/refreshSmartListCounts`, async (route) => {
    await route.fulfill({ headers, json: { data: { today: 0, tomorrow: 0, overdue: 0, thisWeek: 0, noDate: 1 } } })
  })
  await browser.route(`${functions}/listSpaceBackups`, async (route) => {
    await route.fulfill({ headers, json: { data: { backups: [] } } })
  })
  await browser.route(`${functions}/getGoogleCalendarServiceConfig`, async (route) => {
    await route.fulfill({ headers, json: { data: { serviceAccountEmail: '' } } })
  })

  await app.open('/import')
  await expect(screen.getByRole('heading', '設定')).toBeVisible()
  await expect(screen.getByRole('tab', 'データ')).toHaveAttribute('aria-selected', 'true')
  const dataTab = screen.getByTestId('settings-data')
  await expect(dataTab.getByText('個人スペース', { exact: true })).toBeVisible()
  // 認証用fixtureの空配列を外し、取り込み後の再購読でFirestoreを読む。
  await browser.evaluate(() => {
    localStorage.removeItem('mock-lists-data')
    localStorage.removeItem('mock-tasks-data')
    return null
  })
  const file = browser.locator('[data-testid="settings-data"] input[type="file"][accept=".json"]')
  await file.setInputFiles('verification/tests/import.fixture.json')
  await dataTab.getByRole('button', 'インポート開始', { exact: true }).tap()
  await expect(dataTab.getByText('リスト 1 件、タスク 1 件、タグ 1 件を取り込みました', { exact: true })).toBeVisible()
  await app.screenshot('import-complete')

  await screen.getByRole('button', '← 戻る').tap()
  await expect(browser).toHaveURL('/')
  await screen.getByRole('button', 'メニュー').tap()
  const list = screen.getByRole('listitem').filter({ has: screen.getByText('星空観察', { exact: true }) })
  await expect(list).toBeVisible()
  await list.tap()
  await expect(screen.getByText('双眼鏡を準備する', { exact: true })).toBeVisible()
  await app.screenshot('imported-task')

  const [lists, tasks, tags, oldLists, oldTasks] = await Promise.all([
    readCollection(`${space}/lists`),
    readCollection(`${space}/tasks`),
    readCollection(`${space}/tags`),
    readCollection(`${user}/lists`),
    readCollection(`${user}/tasks`),
  ])
  const importedLists = lists.filter(({ fields }) =>
    'stringValue' in fields.name && fields.name.stringValue === '星空観察',
  )
  expect(importedLists).toHaveLength(1)
  expect(tasks).toHaveLength(1)
  expect(tasks[0].fields).toMatchObject({
    name: { stringValue: '双眼鏡を準備する' },
    listId: { stringValue: importedLists[0].name.split('/').pop() },
    tags: { arrayValue: { values: [{ stringValue: '持ち物' }] } },
  })
  expect(tags.map(({ fields }) => fields.name)).toEqual([{ stringValue: '持ち物' }])
  expect(oldLists).toEqual([])
  expect(oldTasks).toEqual([])
})
