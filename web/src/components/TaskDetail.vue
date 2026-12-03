<script setup lang="ts">
import { ref, watch, computed, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { useTasksStore } from '@/stores/tasks'
import { useListsStore } from '@/stores/lists'
import { useDocumentsStore } from '@/stores/documents'
import { useDocumentTaskLinksStore } from '@/stores/documentTaskLinks'
import { useCalendarStore } from '@/stores/calendar'
import { useSpaceStore } from '@/stores/space'
import TaskItem from '@/components/TaskItem.vue'
import DocumentAttachmentPicker from '@/components/documents/DocumentAttachmentPicker.vue'
// import { useCalendarStore } from '@/stores/calendar' // TODO: カレンダー自動登録機能を一時無効化
import { Timestamp } from 'firebase/firestore'
import { parseTaskInput } from '@/utils/parseTaskInput'
import { isSafeExternalUrl } from '@/utils/safeUrl'
import { isTextDocumentMimeType } from '@/utils/documentMimeTypes'
import { useToast } from '@/composables/useToast'
import { getDocumentSuggestionsApi } from '@/services/documentService'

withDefaults(defineProps<{
  showHeader?: boolean
}>(), {
  showHeader: true
})
const emit = defineEmits<{
  focusDetail: []
}>()

const router = useRouter()
const tasksStore = useTasksStore()
const listsStore = useListsStore()
const documentsStore = useDocumentsStore()
const documentTaskLinksStore = useDocumentTaskLinksStore()
const calendarStore = useCalendarStore()
const spaceStore = useSpaceStore()
const { showError, showInfo } = useToast()
// const calendarStore = useCalendarStore() // TODO: カレンダー自動登録機能を一時無効化

const editingName = ref(false)
const editName = ref('')
const editingNotes = ref(false)
const newNote = ref('')
const editingNoteIndex = ref<number | null>(null)
const editNoteContent = ref('')
const addingSubtask = ref(false)
const newSubtaskName = ref('')
const isSubmittingSubtask = ref(false)
const showCompletedSubtasks = ref(false)
const editingTags = ref(false)
const newTag = ref('')
const editingUrl = ref(false)
const editUrl = ref('')
const noteFormRef = ref<HTMLElement | null>(null)
const editDueTime = ref('')
const calendarSaving = ref(false)
const suggestionLoadingDocumentId = ref<string | null>(null)
const suggestionApplying = ref(false)
const suggestionPreview = ref<{
  documentId: string
  documentName: string
  title: string
  date: string | null
  time: string | null
  endTime: string | null
  location: string | null
  sourceExcerpt: string
} | null>(null)
const applySuggestionName = ref(true)
const applySuggestionDate = ref(true)
const applySuggestionNotes = ref(true)

const task = computed(() => tasksStore.selectedTask)
const isFamilyTask = computed(() => {
  const spaceId = task.value?.spaceId ?? spaceStore.currentSpaceId
  return !!spaceId && !spaceId.startsWith('personal_')
})
const relatedDocuments = computed(() => {
  const linkedIds = new Set(documentTaskLinksStore.documentIds)
  return documentsStore.documents.filter((document) => linkedIds.has(document.id))
})

const incompleteChildTasks = computed(() => {
  if (!task.value) return []
  return tasksStore.getIncompleteSubtasks(task.value.id)
})

// 完了済みサブタスクを取得
const completedSubtasks = computed(() => {
  if (!task.value) return []
  return tasksStore.tasks.filter(t => t.parentId === task.value?.id && t.completed)
})

// 親タスクを取得（サブタスクの場合のみ）
const parentTask = computed(() => {
  if (!task.value?.parentId) return null
  return tasksStore.tasks.find((t) => t.id === task.value?.parentId) ?? null
})

function handleBackToParent() {
  if (parentTask.value) {
    tasksStore.selectTask(parentTask.value.id)
  }
}

function handleSelectSubtask(taskId: string) {
  tasksStore.selectTask(taskId)
  emit('focusDetail')
}

function handleFocusDetail() {
  // テキストを選択してコピーする操作ではレイアウトを切り替えない
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.toString() !== '') return
  emit('focusDetail')
}

watch(
  () => tasksStore.selectedTask,
  (newTask) => {
    if (newTask) {
      editName.value = newTask.name
      // 時刻指定タスクの場合、時刻を復元
      if (newTask.dueDate && !newTask.allDay) {
        editDueTime.value = formatTimeForInput(newTask.dueDate)
      } else {
        editDueTime.value = ''
      }
    }
  },
  { immediate: true }
)

watch(editingNotes, (isEditing) => {
  if (isEditing) {
    nextTick(() => {
      noteFormRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
  }
})

async function handleUpdateName() {
  if (!task.value || !editName.value.trim()) return
  await tasksStore.updateTask(task.value.id, { name: editName.value.trim() })
  editingName.value = false
}

async function handleUpdatePriority(priority: 1 | 2 | 3 | 4) {
  if (!task.value) return
  await tasksStore.updateTask(task.value.id, { priority })
}

// 日付入力を組み立てて dueDate を更新する
async function handleUpdateDueDateInput(event: Event) {
  if (!task.value) return
  const dateInput = event.target as HTMLInputElement
  if (!dateInput.value) {
    // 日付を消した場合は期日ごとクリア
    await tasksStore.updateTask(task.value.id, { dueDate: null, addToCalendar: false, calendarEventId: null })
    return
  }
  const dueDate = buildDueTimestamp(dateInput.value, editDueTime.value, task.value.allDay)
  await tasksStore.updateTask(task.value.id, { dueDate })
}

// 時刻入力から dueDate を更新する
async function handleUpdateDueTimeInput(event: Event) {
  if (!task.value?.dueDate) return
  const timeInput = event.target as HTMLInputElement
  editDueTime.value = timeInput.value
  const dateStr = formatDateForInput(task.value.dueDate)
  const dueDate = buildDueTimestamp(dateStr, timeInput.value, false)
  await tasksStore.updateTask(task.value.id, { dueDate })
}

// 終日フラグを切り替える
async function handleToggleAllDay(event: Event) {
  if (!task.value) return
  const checkbox = event.target as HTMLInputElement
  const allDay = checkbox.checked
  // 終日ONにしたとき時刻をリセット
  if (allDay) editDueTime.value = ''
  await tasksStore.updateTask(task.value.id, { allDay })
}

// TODO: カレンダー自動登録機能を一時無効化
// async function handleToggleAddToCalendar(event: Event) {
//   if (!task.value) return
//   const checkbox = event.target as HTMLInputElement
//   await tasksStore.updateTask(task.value.id, { addToCalendar: checkbox.checked })
// }

async function handleClearDueDate() {
  if (!task.value) return
  editDueTime.value = ''
  await tasksStore.updateTask(task.value.id, { dueDate: null, addToCalendar: false, calendarEventId: null })
}

async function handleRegisterCalendar() {
  if (!task.value || !task.value.dueDate || calendarSaving.value) return
  const wasRegistered = !!task.value.calendarEventId
  calendarSaving.value = true
  try {
    await calendarStore.registerTask(task.value.id)
    showInfo(wasRegistered
      ? 'Google Calendarの予定を更新しました'
      : 'Google Calendarに登録しました')
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Google Calendarへ登録できませんでした')
  } finally {
    calendarSaving.value = false
  }
}

// 日付文字列と時刻文字列から Timestamp を生成する
function buildDueTimestamp(dateStr: string, timeStr: string, isAllDay: boolean): Timestamp {
  if (isAllDay || !timeStr) {
    // 終日 or 時刻未入力: ローカル日付の開始時刻（00:00）
    const [year, month, day] = dateStr.split('-').map(Number)
    return Timestamp.fromDate(new Date(year!, month! - 1, day!))
  }
  return Timestamp.fromDate(new Date(`${dateStr}T${timeStr}`))
}

function handleStartEditUrl() {
  if (!task.value) return
  editUrl.value = task.value.url || ''
  editingUrl.value = true
}

async function handleUpdateUrl() {
  if (!task.value) return
  const url = editUrl.value.trim() || null
  await tasksStore.updateTask(task.value.id, { url })
  editingUrl.value = false
}

async function handleClearUrl() {
  if (!task.value) return
  await tasksStore.updateTask(task.value.id, { url: null })
  editingUrl.value = false
}

async function handleCopyUrl() {
  if (!task.value?.url) return

  try {
    await navigator.clipboard.writeText(task.value.url)
    showInfo('URLをコピーしました')
  } catch (error) {
    console.error('URL copy error:', error)
    showError('URLのコピーに失敗しました')
  }
}

async function handleDocumentSelection(documentIds: string[]) {
  if (!task.value) return
  const taskId = task.value.id
  const currentIds = [...documentTaskLinksStore.documentIds]
  const addedIds = documentIds.filter((documentId) => !currentIds.includes(documentId))
  const removedIds = currentIds.filter((documentId) => !documentIds.includes(documentId))
  try {
    await documentTaskLinksStore.linkDocuments(taskId, addedIds)
    await Promise.all(removedIds.map((documentId) => (
      documentTaskLinksStore.unlinkDocument(taskId, documentId)
    )))
  } catch {
    showError(documentTaskLinksStore.error || '関連書類を更新できませんでした')
  }
}

async function handleUnlinkDocument(documentId: string) {
  if (!task.value) return
  try {
    await documentTaskLinksStore.unlinkDocument(task.value.id, documentId)
  } catch {
    showError(documentTaskLinksStore.error || '書類の紐づけを解除できませんでした')
  }
}

async function handleOpenDocument(documentId: string) {
  try {
    // charset 不明のテキストは新しいタブだと文字化けするため、復号して表示する書類画面で開く
    const document = relatedDocuments.value.find((item) => item.id === documentId)
    if (document && isTextDocumentMimeType(document.mimeType)) {
      await router.push({ name: 'documents', query: { document: documentId } })
      return
    }
    const result = await documentsStore.getAccessUrl(documentId)
    window.open(result.url, '_blank', 'noopener')
  } catch (error) {
    showError(error instanceof Error ? error.message : '書類を開けませんでした')
  }
}

async function prepareDocumentSuggestion(documentId: string) {
  if (suggestionLoadingDocumentId.value) return
  const document = relatedDocuments.value.find((item) => item.id === documentId)
  if (!document) return
  suggestionLoadingDocumentId.value = documentId
  try {
    const suggestions = await getDocumentSuggestionsApi(document.spaceId, documentId)
    const activeSuggestions = suggestions.filter((item) => item.status !== 'dismissed')
    const suggestion = activeSuggestions.find((item) => item.type === 'task')
      ?? activeSuggestions.find((item) => item.type === 'calendar_event')
      ?? activeSuggestions.find((item) => typeof item.value.date === 'string')
    if (!suggestion) {
      showError('この書類にはタスクへ反映できる読み取り候補がありません')
      return
    }
    suggestionPreview.value = {
      documentId,
      documentName: document.name,
      title: suggestion.title,
      date: typeof suggestion.value.date === 'string' ? suggestion.value.date : null,
      time: typeof suggestion.value.time === 'string' ? suggestion.value.time : null,
      endTime: typeof suggestion.value.endTime === 'string' ? suggestion.value.endTime : null,
      location: typeof suggestion.value.location === 'string' ? suggestion.value.location : null,
      sourceExcerpt: suggestion.sourceExcerpt,
    }
    applySuggestionName.value = !!suggestion.title.trim()
    applySuggestionDate.value = !!suggestionPreview.value.date
    applySuggestionNotes.value = !!(
      suggestionPreview.value.location || suggestionPreview.value.sourceExcerpt
    )
  } catch (error) {
    showError(error instanceof Error ? error.message : '読み取り候補を取得できませんでした')
  } finally {
    suggestionLoadingDocumentId.value = null
  }
}

function buildSuggestionTaskDates(preview: NonNullable<typeof suggestionPreview.value>): {
  startDate: Timestamp | null
  dueDate: Timestamp
  allDay: boolean
} | null {
  if (!preview.date || !/^\d{4}-\d{2}-\d{2}$/.test(preview.date)) return null
  const [year, month, day] = preview.date.split('-').map(Number)
  if (!preview.time || !/^\d{2}:\d{2}$/.test(preview.time)) {
    return {
      startDate: null,
      dueDate: Timestamp.fromDate(new Date(year!, month! - 1, day!)),
      allDay: true,
    }
  }
  const start = new Date(`${preview.date}T${preview.time}`)
  if (Number.isNaN(start.getTime())) return null
  const end = preview.endTime && /^\d{2}:\d{2}$/.test(preview.endTime)
    ? new Date(`${preview.date}T${preview.endTime}`)
    : new Date(start.getTime() + 60 * 60 * 1000)
  if (Number.isNaN(end.getTime())) return null
  if (end <= start) end.setDate(end.getDate() + 1)
  return {
    startDate: Timestamp.fromDate(start),
    dueDate: Timestamp.fromDate(end),
    allDay: false,
  }
}

async function applyPreparedDocumentSuggestion() {
  const currentTask = task.value
  const preview = suggestionPreview.value
  if (!currentTask || !preview || suggestionApplying.value) return
  const update: Parameters<typeof tasksStore.updateTask>[1] = {}
  if (applySuggestionName.value && preview.title.trim()) {
    update.name = preview.title.trim()
  }
  if (applySuggestionDate.value) {
    const dates = buildSuggestionTaskDates(preview)
    if (!dates) {
      showError('読み取り候補の日時が不正です')
      return
    }
    Object.assign(update, dates)
  }
  if (applySuggestionNotes.value) {
    const generatedNotes = [
      preview.location ? `場所: ${preview.location}` : null,
      preview.sourceExcerpt || null,
    ].filter((value): value is string => !!value)
    update.notes = [...currentTask.notes]
    generatedNotes.forEach((note) => {
      if (!update.notes!.includes(note)) update.notes!.push(note)
    })
  }
  if (Object.keys(update).length === 0) {
    showError('反映する項目を選んでください')
    return
  }
  suggestionApplying.value = true
  try {
    await tasksStore.updateTask(currentTask.id, update)
    suggestionPreview.value = null
    showInfo('書類の読み取り候補をタスクへ反映しました')
  } catch (error) {
    showError(error instanceof Error ? error.message : '読み取り候補を反映できませんでした')
  } finally {
    suggestionApplying.value = false
  }
}

async function handleUpdateList(event: Event) {
  if (!task.value) return
  const select = event.target as HTMLSelectElement
  await tasksStore.updateTask(task.value.id, { listId: select.value })
}

async function handleAddNote() {
  if (!task.value || !newNote.value.trim()) return
  const notes = [...task.value.notes, newNote.value.trim()]
  await tasksStore.updateTask(task.value.id, { notes })
  newNote.value = ''
  editingNotes.value = false
}

async function handleDeleteNote(index: number) {
  if (!task.value) return
  const notes = task.value.notes.filter((_, i) => i !== index)
  await tasksStore.updateTask(task.value.id, { notes })
}

async function handleCopyNote(note: string) {
  try {
    await navigator.clipboard.writeText(note)
    showInfo('メモをコピーしました')
  } catch (error) {
    console.error('Note copy error:', error)
    showError('メモのコピーに失敗しました')
  }
}

function handleStartEditNote(index: number) {
  if (!task.value) return
  editingNoteIndex.value = index
  editNoteContent.value = task.value.notes[index] ?? ''
}

async function handleUpdateNote() {
  if (!task.value || editingNoteIndex.value === null) return
  if (!editNoteContent.value.trim()) {
    // 空になったら削除
    await handleDeleteNote(editingNoteIndex.value)
  } else {
    const notes = [...task.value.notes]
    notes[editingNoteIndex.value] = editNoteContent.value.trim()
    await tasksStore.updateTask(task.value.id, { notes })
  }
  editingNoteIndex.value = null
  editNoteContent.value = ''
}

function handleCancelEditNote() {
  editingNoteIndex.value = null
  editNoteContent.value = ''
}

async function handleAddSubtask() {
  if (!task.value || !newSubtaskName.value.trim() || isSubmittingSubtask.value) return
  isSubmittingSubtask.value = true
  try {
    const { name, url } = parseTaskInput(newSubtaskName.value)
    await tasksStore.createTask({
      name,
      url,
      parentId: task.value.id,
    })
    newSubtaskName.value = ''
    addingSubtask.value = false
  } finally {
    isSubmittingSubtask.value = false
  }
}

async function handleDelete() {
  if (!task.value) return
  if (!confirm('このタスクを削除しますか？')) return
  await tasksStore.deleteTask(task.value.id)
}

async function handleToggleComplete() {
  if (!task.value) return
  const parentId = task.value.parentId
  const wasCompleted = task.value.completed
  await tasksStore.toggleComplete(task.value.id)
  // 未完了→完了にしたとき、サブタスクなら親へ、通常タスクなら一覧へ戻す
  if (!wasCompleted) {
    if (parentId) {
      tasksStore.selectTask(parentId)
      return
    }
    tasksStore.selectTask(null)
  }
}

async function handleAddTag() {
  if (!task.value || !newTag.value.trim()) return
  const tagName = newTag.value.trim()
  if (task.value.tags.includes(tagName)) {
    newTag.value = ''
    return
  }
  const tags = [...task.value.tags, tagName]
  await tasksStore.updateTask(task.value.id, { tags })
  newTag.value = ''
  editingTags.value = false
}

async function handleRemoveTag(tagToRemove: string) {
  if (!task.value) return
  const tags = task.value.tags.filter((t) => t !== tagToRemove)
  await tasksStore.updateTask(task.value.id, { tags })
}

function formatDateForInput(timestamp: Timestamp | null): string {
  if (!timestamp) return ''
  const date = timestamp.toDate()
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function formatTimeForInput(timestamp: Timestamp | null): string {
  if (!timestamp) return ''
  const date = timestamp.toDate()
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${min}`
}

const priorityOptions = [
  { value: 1, label: '高', color: 'bg-priority-high' },
  { value: 2, label: '中', color: 'bg-priority-medium' },
  { value: 3, label: '低', color: 'bg-priority-low' },
  { value: 4, label: 'なし', color: 'bg-surface-stronger' },
]
</script>

<template>
  <aside class="h-full flex flex-col overflow-x-hidden">
    <!-- 未選択状態 -->
    <div v-if="!task" class="flex items-center justify-center h-full text-fg-subtle text-sm">
      タスクを選択してください
    </div>

    <!-- 選択状態 -->
    <template v-else>
      <!-- ヘッダー（デスクトップのみ） -->
      <div v-if="showHeader" class="flex items-center justify-between mb-3 sm:mb-4">
        <h2 class="font-semibold text-fg-secondary text-sm sm:text-base">詳細</h2>
        <button
          @click="tasksStore.selectTask(null)"
          class="text-fg-faint hover:text-fg-muted"
        >
          ✕
        </button>
      </div>

      <!-- 親タスクへ戻るボタン（サブタスクの場合のみ） -->
      <button
        v-if="parentTask"
        @click="handleBackToParent"
        class="flex items-center gap-1 text-xs sm:text-sm text-accent hover:text-accent-strong mb-3 sm:mb-4 truncate"
      >
        <span>←</span>
        <span class="truncate">{{ parentTask.name }}</span>
      </button>

      <!-- 完了/未完了ボタン -->
      <div class="mb-3 sm:mb-4">
        <button
          @click="handleToggleComplete"
          class="px-2.5 sm:px-3 py-1 sm:py-1.5 rounded text-xs sm:text-sm font-medium transition-colors"
          :class="task.completed
            ? 'bg-surface-alt text-fg-secondary hover:bg-surface-strong'
            : 'bg-success text-on-solid hover:bg-success-hover'"
        >
          {{ task.completed ? '未完了に戻す' : '完了にする' }}
        </button>
      </div>

      <div class="flex-1 overflow-y-auto overflow-x-hidden space-y-3 sm:space-y-4">
        <!-- タスク名 -->
        <div>
          <label class="block text-xs text-fg-subtle mb-1">タスク名</label>
          <div v-if="!editingName" @click="editingName = true" class="cursor-pointer">
            <p class="text-fg hover:bg-surface-hover px-2 py-1 rounded -mx-2 text-sm sm:text-base break-words">
              {{ task.name }}
            </p>
          </div>
          <div v-else>
            <input
              v-model="editName"
              @keyup.enter="handleUpdateName"
              @keyup.escape="editingName = false"
              @blur="handleUpdateName"
              type="text"
              class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-sm sm:text-base"
              autofocus
            />
          </div>
        </div>

        <!-- リスト -->
        <div>
          <label class="block text-xs text-fg-subtle mb-1">リスト</label>
          <select
            :value="task.listId"
            @change="handleUpdateList"
            class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-sm sm:text-base"
          >
            <option v-for="list in listsStore.lists" :key="list.id" :value="list.id">
              {{ list.name }}
            </option>
          </select>
        </div>

        <!-- 優先度 -->
        <div>
          <label class="block text-xs text-fg-subtle mb-1">優先度</label>
          <div class="flex gap-1 sm:gap-2">
            <button
              v-for="option in priorityOptions"
              :key="option.value"
              @click="handleUpdatePriority(option.value as 1 | 2 | 3 | 4)"
              class="px-2 sm:px-3 py-1 rounded text-xs sm:text-sm transition-colors"
              :class="[
                task.priority === option.value
                  ? `${option.color} text-on-solid`
                  : 'bg-surface-alt text-fg-muted hover:bg-surface-strong'
              ]"
            >
              {{ option.label }}
            </button>
          </div>
        </div>

        <!-- 期限 -->
        <div>
          <label class="block text-xs text-fg-subtle mb-1">期限</label>
          <!-- 日付 + 時刻 + クリア -->
          <div class="flex items-center gap-1.5">
            <input
              type="date"
              :value="formatDateForInput(task.dueDate)"
              @change="handleUpdateDueDateInput"
              class="flex-1 min-w-0 px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-sm"
            />
            <input
              v-if="task.dueDate && !task.allDay"
              type="time"
              :value="editDueTime"
              @change="handleUpdateDueTimeInput"
              class="w-24 px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-sm"
            />
            <button
              v-if="task.dueDate"
              @click="handleClearDueDate"
              class="px-1.5 py-1 text-fg-faint hover:text-danger flex-shrink-0 text-xs"
              title="期限をクリア"
            >
              ✕
            </button>
          </div>
          <!-- 終日チェックボックス -->
          <label v-if="task.dueDate" class="flex items-center gap-1.5 mt-1.5 cursor-pointer">
            <input
              type="checkbox"
              :checked="task.allDay"
              @change="handleToggleAllDay"
              class="rounded text-accent focus:ring-accent"
            />
            <span class="text-xs text-fg-muted">終日</span>
          </label>
          <button
            v-if="isFamilyTask && task.dueDate && calendarStore.configured"
            type="button"
            :disabled="calendarSaving"
            class="mt-2 rounded border border-accent-line px-2.5 py-1.5 text-xs font-medium text-accent-strong disabled:opacity-50"
            @click="handleRegisterCalendar"
          >{{ calendarSaving
            ? '登録中...'
            : task.calendarEventId
              ? 'Google Calendarに再登録'
              : 'Google Calendarに登録' }}</button>
          <!-- TODO: カレンダー自動登録機能を一時無効化
          <label v-if="calendarStore.connected && task.dueDate" class="flex items-center gap-1.5 mt-1.5 cursor-pointer">
            <input
              type="checkbox"
              :checked="task.addToCalendar"
              @change="handleToggleAddToCalendar"
              class="rounded text-accent focus:ring-accent"
            />
            <span class="text-xs text-fg-muted">Googleカレンダーに登録</span>
            <span v-if="task.calendarEventId" class="text-xs text-success">✓ 登録済み</span>
          </label>
          -->
        </div>

        <!-- タグ -->
        <div>
          <div class="flex items-center justify-between mb-1">
            <label class="block text-xs text-fg-subtle">タグ</label>
            <button
              v-if="!editingTags"
              @click="editingTags = true"
              class="text-xs text-accent hover:text-accent-strong"
            >
              + 追加
            </button>
          </div>
          <div class="flex flex-wrap gap-1">
            <span
              v-for="tag in task.tags"
              :key="tag"
              class="group inline-flex items-center gap-1 px-2 py-0.5 bg-surface-alt text-fg-muted text-xs sm:text-sm rounded-full"
            >
              #{{ tag }}
              <button
                @click="handleRemoveTag(tag)"
                class="text-fg-faint hover:text-danger opacity-0 group-hover:opacity-100 transition-opacity"
              >
                ✕
              </button>
            </span>
            <span v-if="task.tags.length === 0 && !editingTags" class="text-xs text-fg-faint">
              タグなし
            </span>
          </div>
          <div v-if="editingTags" class="mt-2">
            <input
              v-model="newTag"
              @keyup.enter="handleAddTag"
              @keyup.escape="editingTags = false"
              type="text"
              placeholder="タグ名（#なしで入力）"
              class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-xs sm:text-sm"
              autofocus
            />
            <div class="flex gap-1 sm:gap-2 mt-2">
              <button
                @click="handleAddTag"
                class="px-2 sm:px-3 py-1 bg-accent text-on-solid rounded text-xs sm:text-sm hover:bg-accent-hover"
              >
                追加
              </button>
              <button
                @click="editingTags = false"
                class="px-2 sm:px-3 py-1 text-fg-muted hover:text-fg text-xs sm:text-sm"
              >
                キャンセル
              </button>
            </div>
          </div>
        </div>

        <!-- URL -->
        <div>
          <div class="flex items-center justify-between mb-1">
            <label class="block text-xs text-fg-subtle">URL</label>
            <div class="flex items-center gap-3">
              <button
                v-if="!editingUrl && task.url"
                @click="handleCopyUrl"
                class="text-xs text-accent hover:text-accent-strong"
              >
                コピー
              </button>
              <button
                v-if="!editingUrl && !task.url"
                @click="handleStartEditUrl"
                class="text-xs text-accent hover:text-accent-strong"
              >
                + 追加
              </button>
              <button
                v-if="!editingUrl && task.url"
                @click="handleStartEditUrl"
                class="text-xs text-fg-subtle hover:text-fg-secondary"
              >
                編集
              </button>
            </div>
          </div>
          <!-- 編集モード -->
          <div v-if="editingUrl" class="space-y-2">
            <input
              v-model="editUrl"
              type="url"
              placeholder="https://..."
              class="w-full px-2 sm:px-3 py-1.5 sm:py-2 border border-line-strong rounded text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              @keyup.enter="handleUpdateUrl"
              @keyup.escape="editingUrl = false"
              autofocus
            />
            <div class="flex gap-2">
              <button
                @click="handleUpdateUrl"
                class="px-2 sm:px-3 py-1 bg-accent text-on-solid rounded text-xs sm:text-sm hover:bg-accent-hover"
              >
                保存
              </button>
              <button
                v-if="task.url"
                @click="handleClearUrl"
                class="px-2 sm:px-3 py-1 text-danger hover:text-danger-strong text-xs sm:text-sm"
              >
                削除
              </button>
              <button
                @click="editingUrl = false"
                class="px-2 sm:px-3 py-1 text-fg-muted hover:text-fg text-xs sm:text-sm"
              >
                キャンセル
              </button>
            </div>
          </div>
          <!-- 表示モード -->
          <a
            v-else-if="task.url && isSafeExternalUrl(task.url, { allowFtp: true })"
            :href="task.url"
            target="_blank"
            rel="noopener noreferrer"
            class="text-accent hover:text-accent-strong text-xs sm:text-sm break-all"
          >
            {{ task.url }}
          </a>
          <span v-else-if="task.url" class="text-fg-muted text-xs sm:text-sm break-all">{{ task.url }}</span>
          <span v-else class="text-fg-faint text-xs">なし</span>
        </div>

        <!-- 関連書類 -->
        <div>
          <div class="flex items-center justify-between gap-2 mb-1">
            <label class="block text-xs text-fg-subtle">関連書類</label>
            <DocumentAttachmentPicker
              :selected-ids="documentTaskLinksStore.documentIds"
              button-label="+ 追加"
              @confirm="handleDocumentSelection"
            />
          </div>
          <p v-if="documentTaskLinksStore.loading" class="text-xs text-fg-faint">読み込み中...</p>
          <p v-else-if="documentTaskLinksStore.error" class="text-xs text-danger">{{ documentTaskLinksStore.error }}</p>
          <p v-else-if="relatedDocuments.length === 0" class="text-xs text-fg-faint">関連書類なし</p>
          <div v-else class="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <article
              v-for="document in relatedDocuments"
              :key="document.id"
              class="min-w-0 rounded-lg border border-line p-2"
            >
              <button
                type="button"
                class="block w-full text-left"
                @click="handleOpenDocument(document.id)"
              >
                <div class="flex h-20 items-center justify-center overflow-hidden rounded bg-surface-alt">
                  <img
                    v-if="documentsStore.thumbnailUrls[document.id]"
                    :src="documentsStore.thumbnailUrls[document.id]"
                    :alt="`${document.name}のサムネイル`"
                    class="h-full w-full object-cover"
                  />
                  <span v-else class="text-2xl">{{ document.mimeType.startsWith('image/') ? '🖼️' : isTextDocumentMimeType(document.mimeType) ? '📝' : '📄' }}</span>
                </div>
                <p class="mt-1 truncate text-xs text-fg-secondary">{{ document.name }}</p>
              </button>
              <button
                type="button"
                :disabled="documentTaskLinksStore.mutatingDocumentIds.includes(document.id)"
                class="mt-1 text-[11px] text-danger disabled:text-fg-faint"
                @click="handleUnlinkDocument(document.id)"
              >紐づけを解除</button>
              <button
                v-if="document.classificationVersion != null"
                type="button"
                :disabled="suggestionLoadingDocumentId !== null"
                class="mt-1 block text-[11px] font-medium text-accent disabled:text-fg-faint"
                @click="prepareDocumentSuggestion(document.id)"
              >{{ suggestionLoadingDocumentId === document.id ? '候補を取得中...' : '読み取り候補を反映' }}</button>
              <p
                v-else-if="document.ocrStatus === 'pending' || document.ocrStatus === 'processing'"
                class="mt-1 text-[11px] text-fg-faint"
              >読み取り中...</p>
            </article>
          </div>
        </div>

        <!-- 子タスク（未完了のみ表示） -->
        <div>
          <div class="flex items-center justify-between mb-1">
            <label class="block text-xs text-fg-subtle">サブタスク</label>
            <button
              v-if="!addingSubtask"
              @click="addingSubtask = true"
              class="text-xs text-accent hover:text-accent-strong"
            >
              + 追加
            </button>
          </div>
          <div class="space-y-1">
            <!-- 追加フォーム（上部） -->
            <div v-if="addingSubtask" class="mb-2">
              <input
                v-model="newSubtaskName"
                @keyup.escape="addingSubtask = false"
                type="text"
                placeholder="サブタスク名"
                class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-xs sm:text-sm"
                autofocus
              />
              <div class="flex gap-1 sm:gap-2 mt-2">
                <button
                  @click="handleAddSubtask"
                  class="px-2 sm:px-3 py-1 bg-accent text-on-solid rounded text-xs sm:text-sm hover:bg-accent-hover"
                >
                  追加
                </button>
                <button
                  @click="addingSubtask = false"
                  class="px-2 sm:px-3 py-1 text-fg-muted hover:text-fg text-xs sm:text-sm"
                >
                  キャンセル
                </button>
              </div>
            </div>
            <!-- 未完了サブタスク -->
            <TaskItem
              v-for="subtask in incompleteChildTasks"
              :key="subtask.id"
              :task="subtask"
              :selected="tasksStore.selectedTaskId === subtask.id"
              @select="handleSelectSubtask(subtask.id)"
              @complete="tasksStore.toggleComplete(subtask.id)"
            />
            <div
              v-if="!addingSubtask && incompleteChildTasks.length === 0"
              class="text-xs text-fg-faint"
            >
              サブタスクなし
            </div>
          </div>
        </div>

        <!-- メモ -->
        <div @click="handleFocusDetail">
          <label class="block text-xs text-fg-subtle mb-1">メモ</label>
          <div class="space-y-2">
            <div
              v-for="(note, index) in task.notes"
              :key="index"
              class="bg-surface-muted p-2 rounded"
            >
              <!-- 編集モード -->
              <div v-if="editingNoteIndex === index" class="space-y-2">
                <textarea
                  v-model="editNoteContent"
                  @keyup.escape="handleCancelEditNote"
                  rows="3"
                  class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-xs sm:text-sm"
                  autofocus
                ></textarea>
                <div class="flex gap-1 sm:gap-2">
                  <button
                    @click="handleUpdateNote"
                    class="px-2 sm:px-3 py-1 bg-accent text-on-solid rounded text-xs sm:text-sm hover:bg-accent-hover"
                  >
                    保存
                  </button>
                  <button
                    @click="handleCancelEditNote"
                    class="px-2 sm:px-3 py-1 text-fg-muted hover:text-fg text-xs sm:text-sm"
                  >
                    キャンセル
                  </button>
                </div>
              </div>
              <!-- 表示モード -->
              <div v-else class="flex items-start gap-2">
                <p
                  class="flex-1 min-w-0 text-xs sm:text-sm text-fg-secondary whitespace-pre-wrap wrap-anywhere select-text"
                >
                  {{ note }}
                </p>
                <button
                  @click.stop="handleStartEditNote(index)"
                  class="text-xs text-fg-subtle hover:text-fg flex-shrink-0"
                >
                  編集
                </button>
                <button
                  @click.stop="handleCopyNote(note)"
                  class="text-xs text-accent hover:text-accent-strong flex-shrink-0"
                >
                  コピー
                </button>
                <button
                  @click.stop="handleDeleteNote(index)"
                  class="text-fg-faint hover:text-danger flex-shrink-0"
                >
                  ✕
                </button>
              </div>
            </div>

            <div v-if="editingNotes" ref="noteFormRef" class="space-y-2">
              <textarea
                v-model="newNote"
                @keyup.escape="editingNotes = false"
                placeholder="メモを追加"
                rows="5"
                class="w-full px-2 py-1 border border-line-strong rounded focus:outline-none focus:ring-2 focus:ring-accent text-xs sm:text-sm"
                autofocus
              ></textarea>
              <div class="flex gap-1 sm:gap-2">
                <button
                  @click="handleAddNote"
                  class="px-2 sm:px-3 py-1 bg-accent text-on-solid rounded text-xs sm:text-sm hover:bg-accent-hover"
                >
                  追加
                </button>
                <button
                  @click="editingNotes = false"
                  class="px-2 sm:px-3 py-1 text-fg-muted hover:text-fg text-xs sm:text-sm"
                >
                  キャンセル
                </button>
              </div>
            </div>

            <button
              v-if="!editingNotes"
              @click="editingNotes = true"
              class="text-xs sm:text-sm text-accent hover:text-accent-strong"
            >
              + メモを追加
            </button>
          </div>
        </div>

        <!-- 完了済みサブタスク（折りたたみ式） -->
        <div v-if="completedSubtasks.length > 0" class="pt-3 sm:pt-4 border-t border-line-subtle">
          <button
            @click="showCompletedSubtasks = !showCompletedSubtasks"
            class="flex items-center gap-2 text-xs text-fg-subtle hover:text-fg-secondary"
          >
            <span class="text-[10px]">{{ showCompletedSubtasks ? '▼' : '▶' }}</span>
            <span>完了済みサブタスク ({{ completedSubtasks.length }})</span>
          </button>
          <div v-if="showCompletedSubtasks" class="mt-2 space-y-1">
            <div
              v-for="subtask in completedSubtasks"
              :key="subtask.id"
              @click="handleSelectSubtask(subtask.id)"
              class="px-2 py-1 rounded cursor-pointer hover:bg-surface-hover text-xs sm:text-sm line-through text-fg-faint truncate"
            >
              {{ subtask.name }}
            </div>
          </div>
        </div>
      </div>

      <!-- 削除ボタン -->
      <div class="pt-3 sm:pt-4 border-t border-line mt-3 sm:mt-4">
        <button
          @click="handleDelete"
          class="w-full px-3 sm:px-4 py-1.5 sm:py-2 text-danger hover:bg-danger-soft rounded transition-colors text-sm"
        >
          タスクを削除
        </button>
      </div>

      <div
        v-if="suggestionPreview"
        data-testid="task-suggestion-dialog"
        class="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40 p-4"
        @click.self="suggestionPreview = null"
      >
        <div class="w-full max-w-md rounded-xl bg-surface p-4 shadow-xl">
          <h3 class="font-semibold text-fg">読み取り候補をタスクへ反映</h3>
          <p class="mt-1 truncate text-xs text-fg-subtle">{{ suggestionPreview.documentName }}</p>
          <div class="mt-4 space-y-3 text-sm">
            <label class="flex items-start gap-2">
              <input v-model="applySuggestionName" data-testid="apply-suggestion-name" type="checkbox" class="mt-1 rounded text-accent" />
              <span><span class="block text-xs text-fg-subtle">タスク名</span>{{ suggestionPreview.title }}</span>
            </label>
            <label v-if="suggestionPreview.date" class="flex items-start gap-2">
              <input v-model="applySuggestionDate" data-testid="apply-suggestion-date" type="checkbox" class="mt-1 rounded text-accent" />
              <span>
                <span class="block text-xs text-fg-subtle">日時</span>
                {{ suggestionPreview.date }}
                <template v-if="suggestionPreview.time"> {{ suggestionPreview.time }}<template v-if="suggestionPreview.endTime">〜{{ suggestionPreview.endTime }}</template></template>
              </span>
            </label>
            <label v-if="suggestionPreview.location || suggestionPreview.sourceExcerpt" class="flex items-start gap-2">
              <input v-model="applySuggestionNotes" data-testid="apply-suggestion-notes" type="checkbox" class="mt-1 rounded text-accent" />
              <span class="min-w-0">
                <span class="block text-xs text-fg-subtle">メモへ追加</span>
                <span v-if="suggestionPreview.location" class="block">場所: {{ suggestionPreview.location }}</span>
                <span class="block whitespace-pre-wrap break-words text-xs text-fg-muted">{{ suggestionPreview.sourceExcerpt }}</span>
              </span>
            </label>
          </div>
          <p class="mt-3 rounded bg-warning-soft px-3 py-2 text-xs text-warning-strong">選択した項目だけを変更します。確認するまでタスクは更新されません。</p>
          <div class="mt-4 flex justify-end gap-2">
            <button type="button" :disabled="suggestionApplying" class="px-3 py-2 text-sm text-fg-muted" @click="suggestionPreview = null">キャンセル</button>
            <button
              type="button"
              data-testid="confirm-task-suggestion"
              :disabled="suggestionApplying"
              class="rounded bg-accent px-3 py-2 text-sm font-medium text-on-solid disabled:bg-surface-stronger"
              @click="applyPreparedDocumentSuggestion"
            >{{ suggestionApplying ? '反映中...' : '選択した内容を反映' }}</button>
          </div>
        </div>
      </div>
    </template>
  </aside>
</template>
