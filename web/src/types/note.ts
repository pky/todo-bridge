export interface NoteSummary {
  noteId: string
  title: string
  excerpt: string
  conflictOf: string | null
  revision: number
  lastWriteId: string
  trashed: boolean
  updatedAt: number
}

export interface NoteBody {
  contentJson: string
  schemaVersion: number
  revision: number
}

export interface NoteDraft {
  uid: string
  spaceId: string
  screenId: string
  draftId: string
  noteId: string
  baseRevision: number
  title: string
  excerpt: string
  contentJson: string
  writeId: string
  attemptedWriteIds: string[]
  trashOnly: boolean
  conflictOf: string | null
  trashed: boolean
  updatedAt: number
}

export type SaveResult =
  | { kind: 'saved'; revision: number }
  | { kind: 'advanced'; revision: number; writeId: string }
  | { kind: 'conflict'; latest?: NoteSummary & NoteBody }
  | { kind: 'network' }
  | { kind: 'permission' }
  | { kind: 'invalid' }

export function exceedsBodyLimit(draft: NoteDraft) {
  const encoder = new TextEncoder()
  const stringSize = (value: string) => encoder.encode(value).byteLength + 1
  // Firestore は文書名、フィールド名、整数2個と文書の固定サイズも含めて計算する。
  const path = ['spaces', draft.spaceId, 'noteContents', draft.noteId]
  const fields = ['contentJson', 'schemaVersion', 'revision']
  const overhead = 16 + 32 + 2 * 8 + [...path, ...fields].reduce((sum, name) => sum + stringSize(name), 0)
  return stringSize(draft.contentJson) + overhead > 1024 * 1024
}

export function limitNoteText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text
  const last = text.charCodeAt(maxLength - 1)
  const splitPair = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, splitPair ? maxLength - 1 : maxLength)
}
