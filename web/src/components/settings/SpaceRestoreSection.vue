<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  listSpaceBackups,
  previewSpaceRestore,
  restoreSpaceBackup,
  type RestoreCounts,
  type RestorePreview,
  type SpaceBackup,
} from '@/services/cloudFunctionsService'

const props = withDefaults(defineProps<{
  spaceId: string
  active?: boolean
  reloadScopedData: () => Promise<void>
}>(), { active: true })

const backups = ref<SpaceBackup[]>([])
const backupId = ref('')
const preview = ref<RestorePreview>()
const includeChanged = ref(false)
const restoring = ref(false)
const message = ref('')
const skipped = ref(0)
const error = ref('')
let request = 0

function formatDate({ id, beforeRestore }: SpaceBackup) {
  if (!beforeRestore) {
    const date = new Date(id)
    date.setUTCDate(date.getUTCDate() + 1)
    return `${date.getUTCMonth() + 1}月${date.getUTCDate()}日 3:00`
  }
  const date = new Date(`${id.slice(0, 13)}:${id.slice(13, 15)}:${id.slice(15)}`)
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${date.getMonth() + 1}月${date.getDate()}日 ${date.getHours()}:${minutes}（復元の直前）`
}

function formatCounts({ tasks, lists, tags }: RestoreCounts) {
  return `タスク ${tasks}件、リスト ${lists}件、タグ ${tags}件`
}

function hasItems({ tasks, lists, tags }: RestoreCounts) {
  return tasks + lists + tags > 0
}

const canRestore = computed(() => preview.value && !restoring.value &&
  (hasItems(preview.value.missing) || (includeChanged.value && hasItems(preview.value.changed))))

function showError(reason: unknown) {
  message.value = ''
  const detail = reason instanceof Error ? reason.message.trim() : ''
  const code = reason instanceof Error && 'code' in reason && typeof reason.code === 'string'
    ? reason.code.toLowerCase().replace(/^functions\//, '')
    : ''
  error.value = !detail || detail.toLowerCase() === code
    ? '処理に失敗しました。時間をおいて、もう一度試してください。'
    : detail
}

function resetSelection() {
  preview.value = undefined
  includeChanged.value = false
  message.value = ''
  skipped.value = 0
  error.value = ''
}

async function loadBackups(current: number, refresh = false) {
  try {
    const result = await listSpaceBackups(props.spaceId)
    if (current !== request) return
    backups.value = result.backups
    if (!refresh) message.value = backups.value.length ? '' : 'まだバックアップがありません'
  } catch (reason) {
    if (current === request && !refresh) showError(reason)
  }
}

watch(() => props.active, active => {
  if (!active || restoring.value) return
  resetSelection()
  backupId.value = ''
  backups.value = []
  message.value = '読み込み中…'
  return loadBackups(++request)
}, { immediate: true })

async function loadPreview() {
  const current = ++request
  resetSelection()
  if (!backupId.value) return
  message.value = '読み込み中…'
  try {
    const result = await previewSpaceRestore(props.spaceId, backupId.value)
    if (current !== request) return
    preview.value = result
    message.value = ''
  } catch (reason) {
    if (current === request) showError(reason)
  }
}

async function restore() {
  const selected = backups.value.find(item => item.id === backupId.value)
  if (!selected || !canRestore.value) return
  let confirmation = `${formatDate(selected)} の内容から復元しますか？今の状態は、復元の前に保存されます。`
  if (includeChanged.value) confirmation += 'その日よりあとの変更は失われます。'
  if (!window.confirm(confirmation)) return

  const current = ++request
  restoring.value = true
  error.value = ''
  try {
    const result = await restoreSpaceBackup(props.spaceId, selected.id, includeChanged.value)
    if (current !== request) return
    resetSelection()
    backupId.value = ''
    message.value = `${formatCounts(result.restored)}を戻しました`
    skipped.value = result.skipped
    await props.reloadScopedData()
  } catch (reason) {
    if (current === request) {
      if (message.value) {
        error.value = '表示の更新に失敗しました。'
      } else {
        showError(reason)
      }
    }
  } finally {
    if (current === request) await loadBackups(current, true)
    restoring.value = false
  }
}

onBeforeUnmount(() => { request++ })
</script>

<template>
  <section class="bg-surface rounded-lg border border-line overflow-hidden">
    <div class="px-4 py-3 border-b border-line-subtle">
      <h2 class="text-sm font-semibold text-fg-secondary">バックアップから復元</h2>
    </div>
    <div class="p-4 space-y-4 text-sm text-fg">
      <select
        v-if="backups.length"
        v-model="backupId"
        aria-label="バックアップの日付"
        class="w-full px-2 py-2 bg-surface border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent disabled:opacity-50"
        :disabled="restoring"
        @change="loadPreview"
      >
        <option value="">日付を選ぶ</option>
        <option v-for="backup in backups" :key="backup.id" :value="backup.id">
          {{ formatDate(backup) }}
        </option>
      </select>
      <template v-if="preview">
        <p>消えたもの：{{ formatCounts(preview.missing) }}</p>
        <label class="flex items-start gap-2">
          <input v-model="includeChanged" type="checkbox" class="mt-1" :disabled="restoring" />
          <span>あとで変更したものも、その日の内容に戻す（{{ formatCounts(preview.changed) }}）</span>
        </label>
        <button
          type="button"
          class="w-full bg-accent text-on-solid rounded-lg py-2 hover:bg-accent-hover disabled:opacity-50"
          :disabled="!canRestore"
          @click="restore"
        >
          {{ restoring ? '復元中…' : '復元する' }}
        </button>
      </template>
      <div role="status" class="min-h-5">
        <p v-if="preview && !canRestore && !restoring">戻すものはありません</p>
        <p v-if="message">{{ message }}</p>
        <p v-if="skipped > 0">復元中に変更された {{ skipped }}件は、そのまま残しました。</p>
        <p v-if="error" class="text-danger">{{ error }}</p>
      </div>
    </div>
  </section>
</template>
