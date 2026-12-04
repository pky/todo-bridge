import { readonly, ref } from 'vue'

const cacheBroken = ref(false)
export const firestoreCacheBroken = readonly(cacheBroken)

export function isFirestoreCacheBrokenError(value: unknown): boolean {
  return value instanceof Error
    && value.message.includes('FIRESTORE')
    && value.message.includes('INTERNAL ASSERTION FAILED')
}

export function watchFirestoreCacheErrors(target: Window): () => void {
  function reportError(value: unknown) {
    if (isFirestoreCacheBrokenError(value)) cacheBroken.value = true
  }

  function onUnhandledRejection(event: PromiseRejectionEvent) {
    reportError(event.reason)
  }

  function onError(event: ErrorEvent) {
    reportError(event.error)
  }

  target.addEventListener('unhandledrejection', onUnhandledRejection)
  target.addEventListener('error', onError)

  return () => {
    target.removeEventListener('unhandledrejection', onUnhandledRejection)
    target.removeEventListener('error', onError)
  }
}
