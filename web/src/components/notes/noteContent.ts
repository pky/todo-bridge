import { createDocument, getSchema } from '@tiptap/core'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import StarterKit from '@tiptap/starter-kit'

export const extensions = [
  StarterKit.configure({ link: false, trailingNode: false }),
  TaskList,
  TaskItem.configure({ nested: true }),
]

const schema = getSchema(extensions)

function preservesValues(original: unknown, restored: unknown): boolean {
  if (Array.isArray(original)) {
    return Array.isArray(restored) && original.length === restored.length &&
      original.every((value, index) => preservesValues(value, restored[index]))
  }
  if (original === null || typeof original !== 'object') return original === restored
  if (restored === null || typeof restored !== 'object' || Array.isArray(restored)) return false
  return Object.entries(original).every(([key, value]) =>
    Object.prototype.hasOwnProperty.call(restored, key) &&
    preservesValues(value, Reflect.get(restored, key)),
  )
}

export function validContent(contentJson: string) {
  try {
    const json = JSON.parse(contentJson)
    if (json?.type !== 'doc') return false
    const doc = createDocument(json, schema, {}, { errorOnInvalidContent: true })
    return doc.type === schema.topNodeType && preservesValues(json, doc.toJSON())
  } catch {
    return false
  }
}
