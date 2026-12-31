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
