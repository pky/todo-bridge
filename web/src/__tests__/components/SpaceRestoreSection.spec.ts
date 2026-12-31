import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import SpaceRestoreSection from '@/components/settings/SpaceRestoreSection.vue'

const calls = vi.hoisted(() => ({
  listSpaceBackups: vi.fn(),
  previewSpaceRestore: vi.fn(),
  restoreSpaceBackup: vi.fn(),
}))

vi.mock('@/services/firebaseFunctions', () => ({ functions: {} }))
vi.mock('@/stores/space', () => ({ useSpaceStore: vi.fn() }))
vi.mock('firebase/functions', () => ({
  httpsCallable: (_functions: unknown, name: keyof typeof calls) => calls[name],
}))

it('日付を選び直しても最新の件数で確認し、復元後に表示を更新する', async () => {
  const missing = { tasks: 3, lists: 1, tags: 0 }
  const changed = { tasks: 5, lists: 0, tags: 0 }
  const oldPreview = Promise.withResolvers<{ data: { missing: typeof missing; changed: typeof changed } }>()
  const pending = Promise.withResolvers<{ data: { restored: typeof missing } }>()
  const reloadScopedData = vi.fn()
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  vi.stubGlobal('confirm', confirm)
  calls.listSpaceBackups.mockResolvedValue({ data: { backups: [
    { id: '2026-06-15', beforeRestore: false },
    { id: '2026-06-14', beforeRestore: false },
  ] } })
  calls.previewSpaceRestore.mockReturnValueOnce(oldPreview.promise).mockResolvedValue({ data: { missing, changed } })
  calls.restoreSpaceBackup.mockReturnValue(pending.promise)
  const wrapper = mount(SpaceRestoreSection, { props: { spaceId: 'blue', reloadScopedData } })
  try {
    await flushPromises()
    expect(wrapper.text()).toContain('6月16日 3:00')
    expect(wrapper.text()).toContain('6月15日 3:00')
    const select = wrapper.get('select')
    await select.setValue('2026-06-14')
    await select.setValue('2026-06-15')
    await flushPromises()
    oldPreview.resolve({ data: { missing: { ...missing, tasks: 99 }, changed } })
    await flushPromises()
    expect(wrapper.text()).toContain('消えたもの：タスク 3件、リスト 1件、タグ 0件')
    expect(wrapper.text()).toContain('あとで変更したものも、その日の内容に戻す（タスク 5件、リスト 0件、タグ 0件）')
    expect(wrapper.text()).not.toContain('99件')

    const button = wrapper.get('button')
    expect(button.text()).toBe('復元する')
    await button.trigger('click')
    const message = '6月16日 3:00 の内容から復元しますか？今の状態は、復元の前に保存されます。'
    expect(confirm).toHaveBeenCalledWith(message)
    expect(calls.restoreSpaceBackup).not.toHaveBeenCalled()
    await wrapper.get('input[type="checkbox"]').setValue(true)
    await button.trigger('click')
    expect(confirm).toHaveBeenLastCalledWith(message + 'その日よりあとの変更は失われます。')
    expect(calls.restoreSpaceBackup).toHaveBeenCalledWith({
      spaceId: 'blue', backupId: '2026-06-15', includeChanged: true,
    })
    expect(select.attributes('disabled')).toBeDefined()
    expect(button.attributes('disabled')).toBeDefined()
    pending.resolve({ data: { restored: { ...missing, tasks: 8 } } })
    await flushPromises()
    expect(wrapper.text()).toContain('タスク 8件、リスト 1件、タグ 0件を戻しました')
    expect(reloadScopedData).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})

async function restoreAndReadStatus() {
  const backup = { id: '2026-06-15', beforeRestore: false }
  calls.listSpaceBackups.mockResolvedValueOnce({ data: { backups: [backup] } })
  calls.previewSpaceRestore.mockResolvedValueOnce({ data: {
    missing: { tasks: 5, lists: 1, tags: 0 },
    changed: { tasks: 0, lists: 0, tags: 0 },
  } })
  vi.stubGlobal('confirm', () => true)
  const wrapper = mount(SpaceRestoreSection, {
    props: { spaceId: 'blue', reloadScopedData: vi.fn() },
  })
  try {
    await flushPromises()
    await wrapper.get('select').setValue(backup.id)
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    return wrapper.get('[role="status"]').text()
  } finally {
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
}

it.each([false, true])('復元後に直前のバックアップを選べる（途中で中断 %s）', async aborted => {
  const backup = { id: '2026-06-15', beforeRestore: false }
  const recovery = { id: '2026-06-16T123456Z', beforeRestore: true }
  const restored = { tasks: 1, lists: 0, tags: 0 }
  const failure = '復元が途中で止まりました。'
  calls.listSpaceBackups
    .mockResolvedValueOnce({ data: { backups: [backup] } })
    .mockResolvedValueOnce({ data: { backups: [recovery, backup] } })
  calls.previewSpaceRestore.mockResolvedValueOnce({ data: { missing: restored, changed: restored } })
  if (aborted) {
    calls.restoreSpaceBackup.mockRejectedValueOnce(Object.assign(new Error(failure), { code: 'functions/aborted' }))
  } else {
    calls.restoreSpaceBackup.mockResolvedValueOnce({ data: { restored, skipped: 0 } })
  }
  vi.stubGlobal('confirm', () => true)
  const wrapper = mount(SpaceRestoreSection, { props: { spaceId: 'blue', reloadScopedData: vi.fn() } })
  try {
    await flushPromises()
    const select = wrapper.get('select')
    await select.setValue(backup.id)
    await flushPromises()
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="status"]').text()).toContain(aborted ? failure : '1件、リスト 0件、タグ 0件を戻しました')
    expect(select.get(`option[value="${recovery.id}"]`).text()).toContain('復元の直前')
    await select.setValue(recovery.id)
    expect(calls.previewSpaceRestore).toHaveBeenLastCalledWith({ spaceId: 'blue', backupId: recovery.id })
  } finally {
    calls.listSpaceBackups.mockReset()
    wrapper.unmount()
    vi.unstubAllGlobals()
  }
})

it.each([
  { skipped: 0, notice: '' },
  { skipped: 1, notice: '復元中に変更された 1件は、そのまま残しました。' },
  { skipped: 2, notice: '復元中に変更された 2件は、そのまま残しました。' },
])('復元中の変更が$skipped件のとき、完了文に続けて必要な案内だけを表示する', async ({ skipped, notice }) => {
  const restored = { tasks: 5 - skipped, lists: 1, tags: 0 }
  calls.restoreSpaceBackup.mockResolvedValueOnce({ data: { restored, skipped } })
  const status = await restoreAndReadStatus()
  expect(status.replace(/\s+/g, '')).toBe(
    (`タスク ${restored.tasks}件、リスト 1件、タグ 0件を戻しました` + notice).replace(/\s+/g, ''),
  )
})

it.each(['internal', 'deadline-exceeded'])('サーバーの文がない %s では再試行を案内する', async code => {
  calls.restoreSpaceBackup.mockRejectedValueOnce(Object.assign(new Error(code), {
    code: `functions/${code}`,
  }))
  expect(await restoreAndReadStatus()).toBe('処理に失敗しました。時間をおいて、もう一度試してください。')
})

it.each([
  { code: 'unavailable', message: '今の状態を保存できなかったため、復元を中止しました。' },
  { code: 'aborted', message: '復元が途中で止まりました。もう一度復元すると、残りが戻ります。' },
])('復元が $code で失敗したらサーバーの文を表示する', async ({ code, message }) => {
  calls.restoreSpaceBackup.mockRejectedValueOnce(Object.assign(new Error(message), {
    code: `functions/${code}`,
  }))
  expect(await restoreAndReadStatus()).toBe(message)
})
