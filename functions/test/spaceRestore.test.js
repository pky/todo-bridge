const test = require('node:test')
const assert = require('node:assert/strict')
const admin = require('firebase-admin')

if (!admin.apps.length) admin.initializeApp({ projectId: 'demo-backup' })
const db = admin.firestore()
const storage = admin.storage()
const { Timestamp } = admin.firestore
const { runDailyBackup } = require('../lib/scheduledBackup')

const spaceId = 'blue'
const root = 'spaces/blue'
const prefix = 'backups/spaces/blue/'
const backupId = '2026-06-14'
const daily = prefix + backupId + '.json'
const beforeRestore = prefix + '2026-06-15T123456Z.json'
const owner = { auth: { uid: 'u1' } }
const member = { status: 'active', role: 'owner' }
const request = { spaceId, backupId }
const includeChanged = { ...request, includeChanged: true }
const empty = { tasks: 0, lists: 0, tags: 0 }

function run(name, data = request, context = owner) {
  const callable = require('../lib/spaceRestore')[name]
  return callable.run(data, context)
}

function clone(value) {
  if (value instanceof Timestamp) return value
  if (Array.isArray(value)) return value.map(clone)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))
  }
  return value
}

function setup(t, collections = {}, current = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T12:34:56Z') })
  const documents = new Map(Object.entries({
    [root]: { name: '青', type: 'personal' },
    [root + '/members/u1']: member,
    ...current,
  }))
  const files = new Map([[daily, JSON.stringify({
    spaceId, space: documents.get(root), exportedAt: '2026-06-14T18:00:00Z',
    collections: { lists: [], tags: [], tasks: [], ...collections },
  })]])
  const initialUpdate = new Timestamp(Timestamp.now().seconds - 1, 0)
  const updateTimes = new Map()
  const snapshotsByTime = new Map()
  const state = { documents, files, storageUsed: false, wrote: false }

  function saveDocument(path, data) {
    documents.set(path, clone(data))
    updateTimes.set(path, Timestamp.now())
  }

  state.editAfterBackup = (path, data) => {
    t.mock.timers.tick(1)
    saveDocument(path, data)
  }

  function collection(path) {
    const ref = {
      path, id: path.split('/').pop(),
      doc: id => document(path + '/' + id),
      async get() {
        const docs = []
        for (const key of documents.keys()) {
          if (key.startsWith(path + '/') && !key.slice(path.length + 1).includes('/')) {
            docs.push(snapshot(document(key)))
          }
        }
        return {
          docs, readTime: Timestamp.now(), size: docs.length, empty: !docs.length,
          forEach: fn => docs.forEach(fn),
        }
      },
    }
    return ref
  }

  function snapshot(ref, source = documents) {
    const data = clone(source.get(ref.path))
    const readTime = Timestamp.now()
    if (ref.path === root) snapshotsByTime.set(readTime.valueOf(), new Map(documents))
    return {
      ref, id: ref.id, exists: data !== undefined,
      readTime,
      updateTime: data && (updateTimes.get(ref.path) ?? initialUpdate),
      data: () => clone(data), get: field => clone(data?.[field]),
    }
  }

  function document(path) {
    const ref = {
      path, id: path.split('/').pop(),
      collection: name => collection(path + '/' + name),
      async listCollections() {
        const names = new Set()
        for (const key of documents.keys()) {
          if (key.startsWith(path + '/')) names.add(key.slice(path.length + 1).split('/')[0])
        }
        return Array.from(names, ref.collection)
      },
      async get() { return snapshot(ref) },
      async set() { throw new Error('復元にはトランザクションが必要') },
      async create() { throw new Error('復元にはトランザクションが必要') },
      async update() { throw new Error('復元にはトランザクションが必要') },
      async delete() { throw new Error('復元にはトランザクションが必要') },
    }
    return ref
  }

  function write(ref, data, options = {}) {
    state.wrote = true
    state.beforeWrite?.(ref, data)
    if (options.create && documents.has(ref.path)) throw new Error('既存のドキュメント')
    if (data === undefined) return documents.delete(ref.path)
    const previous = options.merge ? documents.get(ref.path) : {}
    saveDocument(ref.path, { ...previous, ...data })
  }

  async function getAll(...refs) {
    return refs.map(ref => snapshot(ref))
  }

  t.mock.method(db, 'doc', document)
  t.mock.method(db, 'collection', collection)
  t.mock.method(db, 'getAll', getAll)
  t.mock.method(db, 'batch', () => { throw new Error('復元にはトランザクションが必要') })
  t.mock.method(db, 'runTransaction', async (callback, options) => {
    if (options?.readOnly && options.readTime) {
      const source = snapshotsByTime.get(options.readTime.valueOf())
      assert.ok(source, '指定時点のスナップショットが必要')
      return callback({
        getAll: async (...refs) => refs.map(ref => snapshot(ref, source)),
      })
    }
    state.beforeTransaction?.()
    const pending = []
    const tx = {
      get: ref => ref.get(),
      getAll,
      set(ref, data, options) {
        pending.push(() => write(ref, data, options))
        return tx
      },
      create(ref, data) {
        pending.push(() => write(ref, data, { create: true }))
        return tx
      },
      delete(ref) {
        pending.push(() => write(ref))
        return tx
      },
    }
    const result = await callback(tx)
    assert.ok(pending.length <= 200, '1トランザクションは200件以下')
    if (state.failCommit && pending.length) throw new Error('書き込み失敗')
    for (const commit of pending) commit()
    return result
  })

  function file(name) {
    return {
      name,
      async exists() { return [files.has(name)] },
      async download() {
        if (!files.has(name)) throw Object.assign(new Error('ファイルなし'), { code: 404 })
        return [Buffer.from(files.get(name))]
      },
      async save(body) {
        if (state.failSave) {
          state.saveFailed = true
          throw new Error('保存失敗')
        }
        files.set(name, body.toString())
        state.afterSave?.()
      },
      async delete() { files.delete(name) },
    }
  }

  t.mock.method(storage, 'bucket', () => {
    state.storageUsed = true
    return {
      file,
      async getFiles({ prefix }) {
        return [[...files.keys()].filter(name => name.startsWith(prefix)).map(file)]
      },
    }
  })
  return state
}

async function rejectsWithoutWrites(state, action, code) {
  const documents = new Map(state.documents)
  const files = new Map(state.files)
  await assert.rejects(action, typeof code === 'string' ? { code } : code)
  assert.equal(state.wrote, false)
  assert.deepEqual(state.documents, documents)
  assert.deepEqual(state.files, files)
}

const readers = ['previewSpaceRestore', 'restoreSpaceBackup']
for (const name of ['listSpaceBackups', ...readers]) {
  const input = name === 'listSpaceBackups' ? { spaceId } : request
  for (const [label, context, code, membership] of [
    ['未ログイン', {}, 'unauthenticated', member],
    ['所属なし', owner, 'permission-denied', undefined],
    ['一般メンバー', owner, 'permission-denied', { ...member, role: 'member' }],
    ['無効な所有者', owner, 'permission-denied', { ...member, status: 'inactive' }],
  ]) {
    test('1 ' + name + ' は' + label + 'を拒否する', async t => {
      const state = setup(t)
      const path = root + '/members/u1'
      if (membership) state.documents.set(path, membership)
      else state.documents.delete(path)
      await rejectsWithoutWrites(state, () => run(name, input, context), code)
      assert.equal(state.storageUsed, false)
    })
  }

  test('1 ' + name + ' は不正な引数を拒否する', async t => {
    const state = setup(t)
    const inputs = [undefined, 1, '', '../x', 'blue/red'].map(spaceId => ({ ...input, spaceId }))
    if (readers.includes(name)) {
      for (const backupId of [undefined, 1, '', '../x', 'a/b', '2026-06-14.json', '2026-06-14T12:34:56Z']) {
        inputs.push({ ...input, backupId })
      }
    }
    if (name === 'restoreSpaceBackup') {
      for (const includeChanged of [null, 1, 'false']) inputs.push({ ...input, includeChanged })
    }
    for (const data of inputs) {
      await rejectsWithoutWrites(state, () => run(name, data), 'invalid-argument')
      assert.equal(state.storageUsed, false)
    }
  })
}

test('2 対象スペースの2形式のファイルだけを新しい順に返す', async t => {
  const { files } = setup(t)
  for (const name of [
    'notes.json', '2026-06-15.txt', '2026-06-15T123456.json', '2026-06-15.json.bak',
    'nested/2026-06-16.json', '2026-06-13T000000Z.json', '2026-06-14T010203Z.json',
    '2026-06-14T230000Z.json', '2026-06-15.json',
  ]) files.set(prefix + name, '{}')
  files.set('backups/spaces/red/2026-06-16.json', '{}')
  assert.deepEqual(await run('listSpaceBackups', { spaceId }), {
    backups: [
      { id: '2026-06-15', beforeRestore: false },
      { id: '2026-06-14T230000Z', beforeRestore: true },
      { id: '2026-06-14T010203Z', beforeRestore: true },
      { id: backupId, beforeRestore: false },
      { id: '2026-06-13T000000Z', beforeRestore: true },
    ],
  })
})

test('2 復元直前のファイルを指定してプレビューと復元を実行できる', async t => {
  const { files, documents } = setup(t)
  const backupId = '2026-06-13T010203Z'
  const tag = { id: 'g1', data: { name: '退避したタグ' } }
  const backup = JSON.parse(files.get(daily))
  backup.collections.tags.push(tag)
  files.set(prefix + backupId + '.json', JSON.stringify(backup))
  const data = { spaceId, backupId }
  const counts = { ...empty, tags: 1 }
  assert.deepEqual(await run('previewSpaceRestore', data), { missing: counts, changed: empty })
  assert.deepEqual(await run('restoreSpaceBackup', data), { restored: counts, skipped: 0 })
  assert.deepEqual(documents.get(root + '/tags/g1'), tag.data)
})

function fixture(t) {
  const task = { listId: 'l1', completed: false, name: '元のタスク' }
  const list = { name: '元のリスト', incompleteTaskCount: 8 }
  const tag = { name: '元のタグ' }
  const collections = {
    lists: [
      { id: 'l1', data: list },
      { id: 'l2', data: list },
      { id: 'count', data: list },
    ],
    tags: [
      { id: 'g1', data: tag },
      { id: 'g2', data: { ...tag, deleted: true } },
    ],
    tasks: [
      { id: 'absent', data: task },
      { id: 'deleted', data: task },
      { id: 'changed', data: task },
      { id: 'same', data: task },
      { id: 'reordered', data: { ...task, detail: { a: 1, b: 2 } } },
      { id: 'gone', data: { ...task, deleted: true } },
    ],
    notes: [{ id: 'n1', data: { text: '対象外' } }],
  }
  const current = {
    'spaces/blue/lists/l2': { name: '変更後', incompleteTaskCount: 3 },
    'spaces/blue/lists/count': { ...list, incompleteTaskCount: 5 },
    'spaces/blue/tags/g2': tag,
    'spaces/blue/tasks/deleted': { ...task, deleted: true },
    'spaces/blue/tasks/changed': { ...task, name: '変更後', extra: true },
    'spaces/blue/tasks/same': task,
    'spaces/blue/tasks/reordered': { detail: { b: 2, a: 1 }, ...task },
    'spaces/blue/tasks/new': { ...task, name: '追加分' },
    'spaces/blue/lists/new': { name: '追加分' },
    'spaces/blue/tags/new': { name: '追加分' },
    'spaces/red/tasks/absent': { name: '別スペース' },
    'spaces/blue/notes/n1': { text: '現在のメモ' },
  }
  const state = setup(t, collections, current)
  const missing = new Map(state.documents)
  missing.set(root + '/lists/l1', { ...list, incompleteTaskCount: 0 })
  missing.set(root + '/tags/g1', tag)
  missing.set(root + '/tasks/absent', task)
  missing.set(root + '/tasks/deleted', task)
  const changed = new Map(missing)
  changed.set(root + '/lists/l2', { ...list, incompleteTaskCount: 3 })
  changed.set(root + '/tasks/changed', task)
  return { state, missing, changed }
}

test('3 プレビューは削除・変更・同一・順序・件数の差を判定し書き込まない', async t => {
  const { state } = fixture(t)
  const documents = new Map(state.documents)
  const files = new Map(state.files)
  assert.deepEqual(await run('previewSpaceRestore'), {
    missing: { tasks: 2, lists: 1, tags: 1 },
    changed: { tasks: 1, lists: 1, tags: 0 },
  })
  assert.equal(state.wrote, false)
  assert.deepEqual(state.documents, documents)
  assert.deepEqual(state.files, files)
})

test('4 既定では消えた分だけ復元し追加分と他スペースを保つ', async t => {
  const { state, missing } = fixture(t)
  const result = await run('restoreSpaceBackup')
  assert.deepEqual(state.documents, missing)
  assert.deepEqual(result, { restored: { tasks: 2, lists: 1, tags: 1 }, skipped: 0 })
})

test('5 includeChanged で変更分を全体置換し余分なフィールドを消す', async t => {
  const { state, changed } = fixture(t)
  const result = await run('restoreSpaceBackup', includeChanged)
  assert.deepEqual(state.documents, changed)
  assert.deepEqual(result, { restored: { tasks: 3, lists: 2, tags: 1 }, skipped: 0 })
})

function familySpace(t) {
  const editable = { editableByMemberIds: ['u1'] }
  const restricted = { editableByMemberIds: ['u2'] }
  const saved = { name: '保存時', ...editable }
  const current = { name: '現在', ...editable }
  return setup(t, {
    lists: [{ id: 'l1', data: { ...saved, ...restricted } }],
    tags: [{ id: 'g1', data: saved }],
    tasks: [
      { id: 't1', data: { ...saved, ...restricted } },
      { id: 't2', data: saved },
      { id: 't3', data: { name: '権限の指定なし' } },
    ],
  }, {
    [root]: { type: 'family' },
    [root + '/lists/l1']: current,
    [root + '/tags/g1']: { ...current, ...restricted },
    [root + '/tasks/t2']: { ...current, deleted: true },
  })
}

test('レビュー1 家族スペースでは保存時と現在の編集権限でプレビューを絞る', async t => {
  familySpace(t)
  assert.deepEqual(await run('previewSpaceRestore'), { missing: { ...empty, tasks: 1 }, changed: empty })
})

test('レビュー1 家族スペースでは変更分を含めても編集権限のない文書を復元しない', async t => {
  const { documents } = familySpace(t)
  const expected = new Map(documents)
  expected.set(root + '/tasks/t2', { name: '保存時', editableByMemberIds: ['u1'] })
  const result = await run('restoreSpaceBackup', includeChanged)
  assert.deepEqual(documents, expected)
  assert.deepEqual(result, { restored: { ...empty, tasks: 1 }, skipped: 0 })
})

const savedSharing = { visibleToMemberIds: ['u1', 'u2'], editableByMemberIds: ['u1', 'u2'] }
const currentSharing = { visibleToMemberIds: ['u1', 'u3'], editableByMemberIds: ['u1'] }

test('レビュー2 共有範囲だけが違う文書は変更分に数えない', async t => {
  setup(t, {
    tags: [{ id: 'g1', data: { name: '同じタグ', ...savedSharing } }],
  }, {
    [root + '/tags/g1']: { name: '同じタグ', ...currentSharing },
  })
  assert.deepEqual(await run('previewSpaceRestore'), { missing: empty, changed: empty })
})

const savedTask = { name: '保存時', ...savedSharing }
const currentTask = { name: '現在', extra: true, ...currentSharing }
const restoredTask = { name: '保存時', ...currentSharing }

for (const [label, current, expected] of [
  ['変更済み', currentTask, restoredTask],
  ['削除済み', { ...currentTask, deleted: true }, restoredTask],
  ['共有範囲の指定なし', { name: '現在' }, { name: '保存時' }],
  ['文書なし', undefined, savedTask],
]) {
  test('レビュー2 ' + label + 'のタスクを復元したときの共有範囲と内容を確認する', async t => {
    const path = root + '/tasks/t1'
    const { documents } = setup(t, {
      tasks: [{ id: 't1', data: savedTask }],
    }, current ? { [path]: current } : {})
    await run('restoreSpaceBackup', includeChanged)
    assert.deepEqual(documents.get(path), expected)
  })
}

test('レビュー3 保存時に削除済みのタスクで現在の有効なタスクを上書きしない', async t => {
  const active = { name: '現在', deleted: false }
  const path = root + '/tasks/t1'
  const { documents } = setup(t, {
    tasks: [{ id: 't1', data: { name: '保存時', deleted: true } }],
  }, { [path]: active })
  const result = await run('restoreSpaceBackup', includeChanged)
  assert.deepEqual(documents.get(path), active)
  assert.deepEqual(result, { restored: empty, skipped: 0 })
})

for (const [label, later] of [
  ['編集', { name: '退避後' }],
  ['削除', { name: '退避前', deleted: true }],
]) {
  test('レビュー4 退避後の' + label + 'はスキップし、退避前の変更は復元する', async t => {
    const saved = { name: '保存時' }
    const earlier = { name: '退避前' }
    const path = root + '/tasks/later'
    const state = setup(t, {
      tasks: ['earlier', 'later'].map(id => ({ id, data: saved })),
    }, {
      [root + '/tasks/earlier']: earlier,
      [path]: earlier,
    })
    state.afterSave = () => state.editAfterBackup(path, later)
    const result = await run('restoreSpaceBackup', includeChanged)
    assert.deepEqual(state.documents.get(root + '/tasks/earlier'), saved)
    assert.deepEqual(state.documents.get(path), later)
    assert.deepEqual(result, { restored: { ...empty, tasks: 1 }, skipped: 1 })
  })
}

for (const [collection, label] of [['tags', 'タグ'], ['lists', 'リスト']]) {
  test('退避後に物理削除された' + label + 'は再作成せずスキップに数える', async t => {
    const path = root + '/' + collection + '/item'
    const state = setup(t, {
      [collection]: [{ id: 'item', data: { name: '保存時' } }],
    }, { [path]: { name: '退避時' } })
    state.afterSave = () => {
      t.mock.timers.tick(1)
      assert.ok(state.documents.delete(path))
    }

    const result = await run('restoreSpaceBackup')
    assert.deepEqual({ exists: state.documents.has(path), ...result }, {
      exists: false, restored: empty, skipped: 1,
    })
  })
}

test('6 入れ子と配列の日時だけを Timestamp に復元する', async t => {
  const time = { _seconds: 1234567890, _nanoseconds: 123456789 }
  const map = { ...time, label: 'メモ' }
  const text = { ...time, _seconds: '1234567890' }
  const { documents } = setup(t, {
    tags: [{ id: 'g1', data: { nested: { time }, items: [time, { time }, map, text] } }],
  })
  await run('restoreSpaceBackup')
  const expected = new Timestamp(time._seconds, time._nanoseconds)
  assert.deepEqual(documents.get(root + '/tags/g1'), {
    nested: { time: expected }, items: [expected, { time: expected }, map, text],
  })
  assert.deepEqual(await run('previewSpaceRestore'), { missing: empty, changed: empty })
})

for (const [label, seconds, nanos] of [
  ['秒の下限未満', -62135596801, 0],
  ['秒の上限超過', 253402300800, 0],
  ['ナノ秒の下限未満', 0, -1],
  ['ナノ秒の上限超過', 0, 1000000000],
  ['小数の秒', 0.5, 0],
  ['小数のナノ秒', 0, 0.5],
]) {
  test('レビュー5 ' + label + 'はマップのまま全件復元し再実行は0件になる', async t => {
    const time = { _seconds: seconds, _nanoseconds: nanos }
    const tasks = [
      { id: 't1', data: { name: '通常のタスク' } },
      { id: 't2', data: { time } },
    ]
    const { documents } = setup(t, { tasks })
    const result = await run('restoreSpaceBackup')
    for (const { id, data } of tasks) assert.deepEqual(documents.get(root + '/tasks/' + id), data)
    assert.deepEqual(result, { restored: { ...empty, tasks: 2 }, skipped: 0 })
    assert.deepEqual(await run('restoreSpaceBackup'), { restored: empty, skipped: 0 })
  })
}

test('7 タスク書き込み前にリストを保存し既存の件数を保ち新規は0にする', async t => {
  const { state } = fixture(t)
  state.beforeWrite = (ref, data) => {
    if (ref.path.startsWith(root + '/tasks/')) {
      assert.ok(state.documents.has(root + '/lists/' + data.listId))
      assert.ok(state.documents.has(root + '/tags/g1'))
    }
  }
  await run('restoreSpaceBackup', includeChanged)
  assert.equal(state.documents.get(root + '/lists/l1').incompleteTaskCount, 0)
  assert.equal(state.documents.get(root + '/lists/l2').incompleteTaskCount, 3)
})

test('8 書き込み前に現在のスペースを退避し日次ファイルを保つ', async t => {
  const { state } = fixture(t)
  const original = state.files.get(daily)
  const current = new Map(state.documents)
  state.beforeWrite = () => {
    const saved = JSON.parse(state.files.get(beforeRestore))
    assert.equal(saved.spaceId, spaceId)
    assert.deepEqual(saved.space, current.get(root))
    for (const [path, data] of current) {
      if (!path.startsWith(root + '/')) continue
      const [, , collection, id] = path.split('/')
      assert.deepEqual(saved.collections[collection].find(doc => doc.id === id), { id, data })
    }
    assert.deepEqual(state.files.get(daily), original)
  }
  await run('restoreSpaceBackup')
  assert.equal(state.wrote, true)
  assert.equal(state.files.get(daily), original)
  assert.ok(state.files.has(beforeRestore))
})

test('8 退避の保存に失敗したら復元を中止する', async t => {
  const { state } = fixture(t)
  state.failSave = true
  await rejectsWithoutWrites(state, () => run('restoreSpaceBackup'), {
    code: 'unavailable',
    message: '今の状態を保存できなかったため、復元を中止しました。',
  })
  assert.equal(state.saveFailed, true)
})

test('9 トランザクション開始前に追加されたタスクを古い判定で上書きしない', async t => {
  const { state } = fixture(t)
  const path = root + '/tasks/absent'
  const concurrent = { name: '同時に追加', listId: 'l1' }
  assert.equal((await run('previewSpaceRestore')).missing.tasks, 2)
  state.beforeTransaction = () => {
    state.editAfterBackup(path, concurrent)
    state.beforeTransaction = undefined
  }
  const result = await run('restoreSpaceBackup')
  assert.deepEqual(state.documents.get(path), concurrent)
  assert.deepEqual(result, { restored: { tasks: 1, lists: 1, tags: 1 }, skipped: 0 })
})

function manyTasks(t) {
  const tasks = Array.from({ length: 401 }, (_, i) => ({
    id: 't' + i, data: { name: 'タスク' + i, listId: 'l1' },
  }))
  const state = setup(t, { tasks }, { 'spaces/blue/lists/l1': { name: 'リスト' } })
  return { tasks, state }
}

test('10 401件を200件以下の組で全件復元し再実行は0件になる', async t => {
  const { tasks, state: { documents } } = manyTasks(t)
  const result = await run('restoreSpaceBackup')
  for (const { id, data } of tasks) assert.deepEqual(documents.get(root + '/tasks/' + id), data)
  assert.deepEqual(result, { restored: { ...empty, tasks: tasks.length }, skipped: 0 })
  assert.deepEqual(await run('restoreSpaceBackup'), { restored: empty, skipped: 0 })
})

test('10 途中の組で失敗したら再実行で残りだけを復元する', async t => {
  const { tasks, state } = manyTasks(t)
  state.beforeTransaction = () => { state.failCommit = state.wrote }
  await assert.rejects(() => run('restoreSpaceBackup'), {
    code: 'aborted',
    message: '復元が途中で止まりました。もう一度復元すると、残りが戻ります。',
  })
  const saved = tasks.filter(({ id }) => state.documents.has(root + '/tasks/' + id))
  assert.ok(saved.length > 0 && saved.length <= 200)
  state.beforeTransaction = undefined
  state.failCommit = false
  assert.deepEqual(await run('restoreSpaceBackup'), {
    restored: { ...empty, tasks: tasks.length - saved.length },
    skipped: 0,
  })
  for (const { id, data } of tasks) assert.deepEqual(state.documents.get(root + '/tasks/' + id), data)
})

test('レビュー6 復元途中で所有者権限を失ったら permission-denied で残りの書き込みを止める', async t => {
  const { tasks, state } = manyTasks(t)
  state.beforeTransaction = () => {
    if (state.wrote) state.documents.set(root + '/members/u1', { ...member, role: 'member' })
  }
  await assert.rejects(() => run('restoreSpaceBackup'), { code: 'permission-denied' })
  const saved = tasks.filter(({ id }) => state.documents.has(root + '/tasks/' + id))
  assert.ok(saved.length > 0 && saved.length <= 200)
  for (const { id, data } of saved) assert.deepEqual(state.documents.get(root + '/tasks/' + id), data)
})

for (const name of readers) {
  for (const [label, body, code] of [
    ['ファイルなし', undefined, 'not-found'],
    ['別スペース', { spaceId: 'red', collections: {} }, 'failed-precondition'],
    ['collections なし', { spaceId }, 'failed-precondition'],
    ['配列でないタスク', { spaceId, collections: { tasks: {} } }, 'failed-precondition'],
    ['data なし', { spaceId, collections: { tasks: [{ id: 't1' }] } }, 'failed-precondition'],
  ]) {
    test('11 ' + name + ' は' + label + 'で書き込まずエラーを返す', async t => {
      const state = setup(t)
      if (body) state.files.set(daily, JSON.stringify(body))
      else state.files.delete(daily)
      await rejectsWithoutWrites(state, () => run(name), code)
    })
  }
}

test('12 日次整理は復元直前のファイルも当日を含む7日分だけ残す', async t => {
  const { files } = setup(t)
  const retained = ['2026-06-09T000000Z.json', '2026-06-15T010203Z.json', 'notes.json', '2026-06-01.txt']
  for (const name of ['2026-06-08T235959Z.json', '2026-06-01T123456Z.json', ...retained]) {
    files.set(prefix + name, '{}')
  }
  await runDailyBackup()
  assert.deepEqual(new Set(files.keys()), new Set([
    daily, prefix + '2026-06-15.json', ...retained.map(name => prefix + name),
  ]))
})
