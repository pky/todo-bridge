<script setup lang="ts">
import { onBeforeUnmount, triggerRef, watch } from 'vue'
import { EditorState } from '@tiptap/pm/state'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { limitNoteText } from '@/types/note'
import { extensions } from './noteContent'

const props = defineProps<{ contentJson: string; disabled: boolean }>()
const emit = defineEmits<{
  edit: [contentJson: string, excerpt: string]
  composing: [value: boolean]
  invalid: []
}>()

let compositionTimer: number | undefined
onBeforeUnmount(() => window.clearTimeout(compositionTimer))

const editor = useEditor({
  extensions,
  content: JSON.parse(props.contentJson),
  editable: !props.disabled,
  enableContentCheck: true,
  injectCSS: false,
  editorProps: {
    attributes: { role: 'textbox', 'aria-label': 'ノートの本文', 'aria-multiline': 'true' },
    handleDOMEvents: {
      compositionstart() {
        window.clearTimeout(compositionTimer)
        emit('composing', true)
        return false
      },
      compositionend() {
        // ProseMirror が変換確定の入力を反映してから、他の画面の変更を適用する。
        compositionTimer = window.setTimeout(() => emit('composing', false), 0)
        return false
      },
    },
  },
  onContentError({ editor }) {
    editor.setEditable(false, false)
    emit('invalid')
  },
  onUpdate({ editor }) {
    const text = editor.getText({ blockSeparator: ' ' })
    emit('edit', JSON.stringify(editor.getJSON()), limitNoteText(text, 200))
  },
})

watch(() => props.disabled, disabled => editor.value?.setEditable(!disabled, false))
watch(() => props.contentJson, json => {
  const instance = editor.value
  if (!instance || JSON.stringify(instance.getJSON()) === json) return
  // 外部の変更に以前の取り消し履歴を引き継ぐと、古い本文を再保存してしまう。
  const doc = instance.schema.nodeFromJSON(JSON.parse(json))
  instance.view.updateState(EditorState.create({ doc, plugins: instance.state.plugins }))
  triggerRef(editor)
})

const formats = [
  { label: '見出し', type: 'heading', action: () => editor.value?.chain().focus().toggleHeading({ level: 2 }).run() },
  { label: '太字', type: 'bold', action: () => editor.value?.chain().focus().toggleBold().run() },
  { label: '斜体', type: 'italic', action: () => editor.value?.chain().focus().toggleItalic().run() },
  { label: '箇条書き', type: 'bulletList', action: () => editor.value?.chain().focus().toggleBulletList().run() },
  { label: '番号付きリスト', type: 'orderedList', action: () => editor.value?.chain().focus().toggleOrderedList().run() },
  { label: 'チェックリスト', type: 'taskList', action: () => editor.value?.chain().focus().toggleTaskList().run() },
]
</script>

<template>
  <div class="flex flex-wrap gap-1 border-y border-line py-2 text-sm text-fg-secondary">
    <button
      v-for="format in formats"
      :key="format.type"
      type="button"
      :disabled="disabled"
      :aria-pressed="editor?.isActive(format.type, format.type === 'heading' ? { level: 2 } : {}) ?? false"
      class="min-h-10 rounded px-2 hover:bg-surface-hover aria-pressed:bg-accent-soft aria-pressed:text-accent-strong"
      @mousedown.prevent
      @click="format.action"
    >
      {{ format.label }}
    </button>
    <button
      type="button"
      :disabled="disabled || !editor?.can().undo()"
      class="min-h-10 rounded px-2 hover:bg-surface-hover disabled:text-fg-faint"
      @mousedown.prevent
      @click="editor?.chain().focus().undo().run()"
    >
      取り消す
    </button>
    <button
      type="button"
      :disabled="disabled || !editor?.can().redo()"
      class="min-h-10 rounded px-2 hover:bg-surface-hover disabled:text-fg-faint"
      @mousedown.prevent
      @click="editor?.chain().focus().redo().run()"
    >
      やり直す
    </button>
  </div>
  <EditorContent :editor="editor" class="note-body flex-1" />
</template>

<style scoped>
.note-body :deep(.ProseMirror) {
  min-height: 50dvh;
  padding: 16px 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.75;
  outline: none;
}
.note-body :deep(h1),
.note-body :deep(h2) {
  font-size: 1.375rem;
  font-weight: 600;
  margin: 16px 0 8px;
}
.note-body :deep(h1) {
  font-size: 1.5rem;
}
.note-body :deep(ul) {
  list-style: disc;
  padding-left: 24px;
}
.note-body :deep(ol) {
  list-style: decimal;
  padding-left: 24px;
}
.note-body :deep(ul[data-type="taskList"]) {
  list-style: none;
  padding-left: 0;
}
.note-body :deep(ul[data-type="taskList"] > li) {
  display: flex;
  gap: 8px;
}
.note-body :deep(ul[data-type="taskList"] > li > div) {
  min-width: 0;
  flex: 1;
}
.note-body :deep(input[type="checkbox"]) {
  accent-color: var(--color-accent);
}
.note-body :deep(pre) {
  white-space: pre-wrap;
}
</style>
