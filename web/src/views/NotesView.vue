<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useNotesStore } from '@/stores/notes'
import NoteEditor from '@/components/notes/NoteEditor.vue'

const route = useRoute()
const router = useRouter()
const notes = useNotesStore()
const titleId = useId()
const titleInput = ref<HTMLInputElement>()
let compositionTimer: number | undefined
const showingTrash = ref(false)

watch([() => route.params.noteId, () => notes.ready], ([id]) => {
  notes.open(typeof id === 'string' ? id : undefined)
}, { immediate: true, flush: 'sync' })

watch(() => notes.current?.noteId, id => {
  window.clearTimeout(compositionTimer)
  const input = titleInput.value
  if (notes.switchedToCopy && input && document.activeElement === input) {
    const start = input.selectionStart
    const end = input.selectionEnd
    const direction = input.selectionDirection
    void nextTick(() => {
      if (document.activeElement !== input || start === null || end === null) return
      const limit = input.value.length - '（控え）'.length
      input.setSelectionRange(Math.min(start, limit), Math.min(end, limit), direction ?? undefined)
    })
  }
  if (id && id !== route.params.noteId) void router.replace({ name: 'note', params: { noteId: id } })
})
watch(() => notes.current?.trashed, trashed => {
  if (trashed !== undefined) showingTrash.value = trashed
})
onBeforeUnmount(() => {
  window.clearTimeout(compositionTimer)
  notes.close()
})

function create() {
  showingTrash.value = false
  void router.push({ name: 'note', params: { noteId: notes.create() } })
}

function updateTitle(event: Event) {
  if (event.target instanceof HTMLInputElement) notes.edit({ title: event.target.value })
}

function startTitleComposition() {
  window.clearTimeout(compositionTimer)
  notes.setComposing(true)
}

function finishTitleComposition() {
  // 変換確定に伴う最後の input を処理してから、控えの題名に切り替える。
  compositionTimer = window.setTimeout(() => notes.setComposing(false), 0)
}

function updateBody(contentJson: string, excerpt: string) {
  notes.edit({ contentJson, excerpt })
}
</script>

<template>
  <main class="flex h-dvh flex-col bg-canvas text-fg">
    <header class="flex h-16 shrink-0 items-center gap-4 border-b border-line bg-surface px-4">
      <router-link to="/" class="text-sm text-fg-muted hover:text-accent">← Todo</router-link>
      <h1 class="text-lg font-semibold">ノート</h1>
      <button
        v-if="route.params.noteId"
        type="button"
        class="ml-auto min-h-10 text-sm text-accent md:hidden"
        @click="router.push('/notes')"
      >
        一覧へ戻る
      </button>
    </header>
    <div class="flex min-h-0 flex-1">
      <aside
        class="w-full shrink-0 overflow-y-auto border-line bg-surface md:block md:w-1/3 md:max-w-96 md:border-r"
        :class="{ hidden: route.params.noteId }"
      >
        <div class="flex items-center justify-between gap-2 p-4">
          <button
            type="button"
            class="min-h-10 rounded-lg bg-accent px-4 text-sm font-medium text-on-solid hover:bg-accent-hover disabled:opacity-50"
            :disabled="!notes.ready"
            @click="create"
          >
            新しいノート
          </button>
          <button
            type="button"
            :aria-pressed="showingTrash"
            class="min-h-10 rounded-lg px-2 text-sm text-fg-muted hover:bg-surface-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-strong"
            @click="showingTrash = !showingTrash"
          >
            ごみ箱
          </button>
        </div>
        <nav aria-label="ノート一覧" class="px-2">
          <router-link
            v-for="item in notes.list.filter(note => note.trashed === showingTrash)"
            :key="item.draftId"
            :to="{ name: 'note', params: { noteId: item.noteId } }"
            class="block rounded-lg px-4 py-3 hover:bg-surface-hover aria-[current=page]:bg-accent-soft"
          >
            <span class="block truncate font-medium">{{ item.title || '無題のノート' }}</span>
            <span aria-hidden="true" class="block h-5 truncate text-sm text-fg-muted">{{ item.excerpt }}</span>
          </router-link>
        </nav>
      </aside>
      <section
        v-if="route.params.noteId"
        class="min-w-0 flex-1 overflow-y-auto bg-surface px-4 md:px-6"
      >
        <div v-if="notes.current" :key="notes.current.draftId" class="mx-auto max-w-3xl">
          <div class="flex h-14 items-center justify-between gap-2 text-sm">
            <span role="status" class="text-fg-muted">{{ notes.status }}</span>
            <button
              type="button"
              class="min-h-10 rounded px-2 text-fg-muted hover:bg-surface-hover"
              :disabled="!notes.current.contentJson || notes.current.invalid"
              @click="notes.trash(!notes.current.trashed)"
            >
              {{ notes.current.trashed ? 'ノートを戻す' : 'ごみ箱に入れる' }}
            </button>
          </div>
          <div v-if="notes.current.conflictOf" class="mb-4 rounded-lg bg-warning-soft p-4 text-sm">
            <p v-if="notes.switchedToCopy" role="alert">別の画面で先に変更されたため、ここからは控えに書いています</p>
            <button
              type="button"
              class="min-h-10 text-accent-strong"
              @click="router.push({ name: 'note', params: { noteId: notes.current.conflictOf } })"
            >
              元のノートを開く
            </button>
          </div>
          <label :for="titleId" class="sr-only">ノートの題名</label>
          <input
            ref="titleInput"
            :id="titleId"
            class="mb-4 h-12 w-full rounded bg-surface text-xl font-semibold placeholder:text-fg-subtle focus-visible:outline-accent"
            :value="notes.current.title"
            :disabled="!notes.current.contentJson || notes.current.trashed || notes.current.invalid"
            maxlength="500"
            placeholder="無題のノート"
            @input="updateTitle"
            @compositionstart="startTitleComposition"
            @compositionend="finishTitleComposition"
          />
          <p v-if="notes.current.invalid" role="alert" class="text-danger-strong">
            この版では編集できません。ページを再読み込みしてください
          </p>
          <NoteEditor
            v-else-if="notes.current.contentJson"
            :content-json="notes.current.contentJson"
            :disabled="notes.current.trashed"
            @edit="updateBody"
            @composing="notes.setComposing"
            @invalid="notes.markInvalid"
          />
        </div>
        <p v-else-if="notes.missing" class="mx-auto max-w-3xl py-6 text-fg-muted">
          ノートが見つかりません
        </p>
      </section>
    </div>
  </main>
</template>
