import { expect } from 'e2e'
import { test } from './fixture'

const longUrl = `https://example.test/${'a'.repeat(300)}`
const baseTask = {
  listId: 'list-1', parentId: null, priority: 4, tags: [], dueDate: null, startDate: null,
  repeat: null, url: null, completed: false, dateCompleted: null,
  dateCreated: 1700000001000, dateModified: 1700000001000,
}
const tasks = [
  { ...baseTask, id: 'task-long', name: '長いURLのメモ', notes: [longUrl] },
  { ...baseTask, id: 'task-short', name: '短いメモ', notes: ['短いメモです'], dateCreated: 1700000002000, dateModified: 1700000002000 },
]

// 指定のメモ行の編集・コピーボタンが、詳細ペイン(aside)の内側に収まっているか測る。
async function noteButtonsInsideAside(browser: { evaluate: (fn: (arg: { text: string }) => unknown, arg: { text: string }) => Promise<unknown> }, text: string) {
  return await browser.evaluate((arg: { text: string }) => {
    const note = Array.from(document.querySelectorAll('aside p')).find((p) => p.textContent?.trim() === arg.text)
    const aside = note?.closest('aside')
    const row = note?.parentElement
    if (!aside || !row) return { found: false }
    const paneBox = aside.getBoundingClientRect()
    const result: Record<string, unknown> = { found: true, paneRight: paneBox.right }
    for (const label of ['編集', 'コピー', '✕']) {
      const button = Array.from(row.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)
      const box = button?.getBoundingClientRect()
      result[label] = box ? { left: box.left, right: box.right, inside: box.width > 0 && box.left >= paneBox.left && box.right <= paneBox.right } : null
    }
    return result
  }, { text }) as Record<string, unknown>
}

test('空白のない長いURLのメモでも編集とコピーのボタンが詳細ペイン内に見える', async ({ app, screen, browser, demoUser }) => {
  expect(demoUser.uid.length).toBeGreaterThan(0)
  await browser.setViewport({ width: 1440, height: 900 })
  await browser.addInitScript((data) => {
    localStorage.setItem(`rertm-personal-space-migrated-${data.uid}`, 'true')
    localStorage.setItem('mock-lists-data', JSON.stringify([{ id: 'list-1', name: 'Inbox', position: 0 }]))
    localStorage.setItem('mock-tasks-data', JSON.stringify(data.tasks))
  }, { tasks, uid: demoUser.uid })
  // 詳細ペインの検証に不要なFunctions呼び出しは、専用Functions無しでローカル応答する。
  await browser.route('http://127.0.0.1:15001/**/getGoogleCalendarServiceConfig', async (route) => {
    await route.fulfill({
      json: { data: { serviceAccountEmail: '' } },
      headers: {
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,authorization',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      },
    })
  })
  // スペース初期化後の再購読(HomeViewのwatch)は、tasksStore.unsubscribeで選択を外したあと、
  // 個人スペースの書類購読を始める。この購読の開始を観測してから、タスクを選択する。
  let resubscribed: () => void = () => {}
  const resubscribeDone = new Promise<void>((resolve) => { resubscribed = resolve })
  await browser.route('http://127.0.0.1:18080/**/Listen/channel**', async (route) => {
    // 本文はURLエンコードされているため、復号してから個人スペースの書類購読(addTarget)を探す。
    const body = decodeURIComponent(route.request.postData ?? '')
    if (body.includes('"addTarget"') && body.includes(`/documents/spaces/personal_${demoUser.uid}`)) resubscribed()
    await route.continue()
  })
  await app.open('/')
  await resubscribeDone

  await screen.getByText('短いメモ', { exact: true }).tap()
  await expect(screen.getByText('短いメモです', { exact: true })).toBeVisible()
  await expect(screen.getByRole('button', '編集')).toBeVisible()
  const short = await noteButtonsInsideAside(browser, '短いメモです') as Record<string, { inside: boolean } | null>
  expect(short['編集']?.inside).toBe(true)
  expect(short['コピー']?.inside).toBe(true)
  expect(short['✕']?.inside).toBe(true)

  await screen.getByText('長いURLのメモ', { exact: true }).tap()
  await expect(screen.getByText(longUrl, { exact: true })).toBeVisible()
  await expect(screen.getByRole('button', '編集')).toBeVisible()
  await app.screenshot('task-notes-long-url')
  const long = await noteButtonsInsideAside(browser, longUrl) as Record<string, { inside: boolean } | null>
  expect(long['編集']?.inside, `長いURLのメモの「編集」ボタンが詳細ペインの内側にある ${JSON.stringify(long)}`).toBe(true)
  expect(long['コピー']?.inside, '長いURLのメモの「コピー」ボタンが詳細ペインの内側にある').toBe(true)
  expect(long['✕']?.inside, '長いURLのメモの「✕」ボタンが詳細ペインの内側にある').toBe(true)
})
