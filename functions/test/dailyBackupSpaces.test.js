const test = require('node:test')
const assert = require('node:assert/strict')
const admin = require('firebase-admin')

if (admin.apps.length === 0) admin.initializeApp({ projectId: 'demo-backup' })
const db = admin.firestore()
const storage = admin.storage()
const { runDailyBackup } = require('../lib/scheduledBackup')

const today = '2026-06-15'
const backupPath = directory => `backups/${directory}/${today}.json`

function setup(t, { documents, files = new Map(), failRead, failSave }) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(`${today}T12:00:00Z`) })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})

  function collection(path) {
    const prefix = `${path}/`
    return {
      id: path.split('/').pop(),
      async get() {
        if (path === failRead) throw new Error('読み取り失敗')
        const docs = []
        for (const [name, data] of Object.entries(documents)) {
          if (!name.startsWith(prefix)) continue
          const id = name.slice(prefix.length)
          if (id.includes('/')) continue
          docs.push({
            id,
            data: () => structuredClone(data),
            ref: {
              collection: child => collection(`${name}/${child}`),
              async listCollections() {
                const children = new Set()
                for (const key of Object.keys(documents)) {
                  if (key.startsWith(`${name}/`)) {
                    children.add(key.slice(name.length + 1).split('/')[0])
                  }
                }
                return Array.from(children, child => collection(`${name}/${child}`))
              },
            },
          })
        }
        return { docs }
      },
    }
  }

  t.mock.method(db, 'collection', collection)
  t.mock.method(storage, 'bucket', () => ({
    file: name => ({
      async save(body) {
        if (name === failSave) throw new Error('保存失敗')
        files.set(name, body)
      },
    }),
    async getFiles({ prefix }) {
      const names = [...files.keys()].filter(name => name.startsWith(prefix))
      return [names.map(name => ({ name, delete: async () => files.delete(name) }))]
    },
  }))

  return directory => JSON.parse(files.get(backupPath(directory)))
}

test('各スペースの情報と直下の全コレクションを空のコレクションも含めて保存する', async t => {
  const read = setup(t, {
    documents: {
      'spaces/blue': { name: '青' },
      'spaces/blue/tasks/t1': { done: false },
      'spaces/blue/tasks/t2': { done: true },
      'spaces/blue/lists/l1': { name: '買い物' },
      'spaces/blue/tags/g1': { name: '週末' },
      'spaces/blue/notes/n1': { text: 'メモ' },
      'spaces/green': { name: '緑' },
      'spaces/green/notes/n2': { text: '下書き' },
      // 親ドキュメントがなくても子孫があるとコレクションは列挙される。
      'spaces/green/documents/missing/suggestions/s1': { text: '提案' },
    },
  })
  await runDailyBackup()
  const blue = read('spaces/blue')
  assert.equal(blue.spaceId, 'blue')
  assert.deepEqual(blue.space, { name: '青' })
  assert.deepEqual(blue.collections, {
    tasks: [{ id: 't1', data: { done: false } }, { id: 't2', data: { done: true } }],
    lists: [{ id: 'l1', data: { name: '買い物' } }],
    tags: [{ id: 'g1', data: { name: '週末' } }],
    notes: [{ id: 'n1', data: { text: 'メモ' } }],
  })
  const green = read('spaces/green')
  assert.equal(green.spaceId, 'green')
  assert.deepEqual(green.space, { name: '緑' })
  assert.deepEqual(green.collections, {
    notes: [{ id: 'n2', data: { text: '下書き' } }],
    documents: [],
  })
})

test('documents の各ドキュメントの下に suggestions を保存する', async t => {
  const read = setup(t, {
    documents: {
      'spaces/blue': {},
      'spaces/blue/documents/d1': { title: '草稿' },
      'spaces/blue/documents/d1/suggestions/s1': { text: '提案' },
      'spaces/blue/documents/d2': { title: '完成稿' },
    },
  })
  await runDailyBackup()
  assert.deepEqual(read('spaces/blue').collections.documents, [
    {
      id: 'd1',
      data: { title: '草稿' },
      collections: { suggestions: [{ id: 's1', data: { text: '提案' } }] },
    },
    { id: 'd2', data: { title: '完成稿' }, collections: { suggestions: [] } },
  ])
})

test('settings から calendarRefreshToken だけを除いて保存する', async t => {
  const read = setup(t, {
    documents: {
      'spaces/blue': {},
      'spaces/blue/settings/calendar': { calendarRefreshToken: '架空の値', enabled: true },
    },
  })
  await runDailyBackup()
  assert.deepEqual(read('spaces/blue').collections.settings, [
    { id: 'calendar', data: { enabled: true } },
  ])
})

test('スペースではドキュメント ID とデータ内の id を両方保存する', async t => {
  const read = setup(t, {
    documents: {
      'spaces/blue': {},
      'spaces/blue/tasks/t1': { id: '別の値' },
    },
  })
  await runDailyBackup()
  assert.deepEqual(read('spaces/blue').collections.tasks, [
    { id: 't1', data: { id: '別の値' } },
  ])
})

test('旧ユーザーデータを従来のパスに lists、tasks、tags の形式で保存する', async t => {
  const read = setup(t, {
    documents: {
      'users/u1': {},
      'users/u1/lists/l1': { name: '買い物' },
      'users/u1/tasks/t1': { done: false },
      'users/u1/tags/g1': { name: '週末' },
    },
  })
  await runDailyBackup()
  const { exportedAt, ...backup } = read('u1')
  assert.ok(Number.isFinite(Date.parse(exportedAt)))
  assert.deepEqual(backup, {
    userId: 'u1',
    lists: [{ id: 'l1', name: '買い物' }],
    tasks: [{ id: 't1', done: false }],
    tags: [{ id: 'g1', name: '週末' }],
  })
})

for (const [label, failure, directory] of [
  ['スペースの読み取り', { failRead: 'spaces/blue/tasks' }, 'spaces/blue'],
  ['スペースの保存', { failSave: backupPath('spaces/blue') }, 'spaces/blue'],
  ['ユーザーの読み取り', { failRead: 'users/u1/tasks' }, 'u1'],
  ['ユーザーの保存', { failSave: backupPath('u1') }, 'u1'],
]) {
  test(`${label}が失敗しても残りを保存してからエラーにし、失敗した対象の古いファイルを残す`, async t => {
    const old = `backups/${directory}/2026-06-01.json`
    const files = new Map([[old, '{}']])
    const read = setup(t, {
      documents: {
        'users/u1': {},
        'users/u2': {},
        'spaces/blue': {},
        'spaces/blue/tasks/t1': { done: false },
        'spaces/green': {},
      },
      files,
      ...failure,
    })
    await assert.rejects(runDailyBackup(), Error)
    assert.equal(files.get(old), '{}')
    assert.equal(files.has(backupPath(directory)), false)
    assert.equal(read('u2').userId, 'u2')
    assert.equal(read('spaces/green').spaceId, 'green')
    if (directory === 'u1') assert.equal(read('spaces/blue').spaceId, 'blue')
    else assert.equal(read('u1').userId, 'u1')
  })
}

test('スペース一覧の取得が失敗しても旧ユーザーデータを保存してからエラーにする', async t => {
  const read = setup(t, {
    documents: { 'users/u1': {}, 'spaces/blue': {} },
    failRead: 'spaces',
  })
  await assert.rejects(runDailyBackup(), Error)
  assert.equal(read('u1').userId, 'u1')
})

for (const directory of ['spaces/blue', 'u1']) {
  test(`${directory} では当日を含む7日分のバックアップを残し、それより古い日付の JSON だけを削除する`, async t => {
    const prefix = `backups/${directory}/`
    const files = new Map()
    const retained = ['2026-06-09.json', 'notes.json', '2026-06-01.txt']
    for (const name of ['2026-06-07.json', '2026-06-08.json', ...retained]) files.set(prefix + name, '{}')
    const unrelated = 'backups/other/2026-06-01.json'
    files.set(unrelated, '{}')
    setup(t, { documents: { 'users/u1': {}, 'spaces/blue': {} }, files })
    await runDailyBackup()
    assert.deepEqual(new Set(files.keys()), new Set([
      ...retained.map(name => prefix + name),
      unrelated,
      backupPath('u1'),
      backupPath('spaces/blue'),
    ]))
  })
}
