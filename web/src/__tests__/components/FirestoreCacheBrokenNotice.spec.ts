import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, type App } from 'vue'

let app: App
let container: HTMLElement

vi.mock('@/router', () => ({
  default: {
    install(instance: App) {
      app = instance
      instance.component('RouterView', { template: '<p>タスクはありません</p>' })
    },
  },
}))
vi.mock('vue-router', () => ({ useRoute: () => ({ name: 'home' }), useRouter: () => ({}) }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ loading: false, initAuth: async () => {} }),
}))
vi.mock('@/composables/useTheme', () => ({ initTheme: () => {} }))

const heading = '端末の保存データが壊れている可能性があります'
const assertionMessage = 'FIRESTORE (4.10.0) INTERNAL ASSERTION FAILED: Unexpected state'

function unhandledRejection(reason: unknown) {
  return Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason })
}

beforeEach(async () => {
  vi.resetModules()
  container = document.createElement('div')
  container.id = 'app'
  document.body.append(container)
  await import('@/main')
})

afterEach(() => {
  app?.unmount()
  container.remove()
})

describe('Firestore の端末キャッシュ破損通知', () => {
  it('未処理の内部アサーションで復旧手順と未送信の変更について表示する', async () => {
    const event = unhandledRejection(new Error(assertionMessage))
    window.dispatchEvent(event)
    await nextTick()

    expect(container.querySelector('h2')?.textContent).toBe(heading)
    expect(container.textContent).toContain('タスクを読み込めません。サーバーのデータは消えていません。まずページを再読み込みしてください。直らないときは、下の手順でこのサイトの保存データを消してから再読み込みしてください。')
    expect(container.textContent).toContain('オフライン中に保存して、まだ送られていない変更は消えます。消したあとはログインし直してください。')
    expect(Array.from(container.querySelectorAll('li'), step => step.textContent?.trim())).toEqual([
      'Chrome（パソコン）: アドレスバー左端のアイコンを押し、「サイトの設定」を開いて「データを削除」を押す',
      'Safari（Mac）: 「設定」の「プライバシー」で「Webサイトデータを管理」を開き、このサイトを選んで「削除」を押す',
      'Safari（iPhone）: 設定アプリの「アプリ」から「Safari」、「詳細」、「Webサイトデータ」を開き、このサイトを左にスワイプして削除する',
    ])
    expect(event.defaultPrevented).toBe(false)

    window.dispatchEvent(unhandledRejection(new Error('Network request failed')))
    await nextTick()
    expect(container.querySelector('h2')?.textContent).toBe(heading)
  })

  it('同期の内部アサーションでも通知を表示する', async () => {
    const event = new ErrorEvent('error', { error: new Error(assertionMessage), cancelable: true })
    window.dispatchEvent(event)
    await nextTick()

    expect(container.querySelector('h2')?.textContent).toBe(heading)
    expect(event.defaultPrevented).toBe(false)
  })

  it.each([
    { kind: '権限エラー', reason: Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }) },
    { kind: '通信エラー', reason: new Error('FIRESTORE: Network request failed') },
    { kind: 'Firestore 以外のアサーション', reason: new Error('INTERNAL ASSERTION FAILED: Unexpected state') },
    { kind: '文字列', reason: assertionMessage },
  ])('$kind では通知を表示しない', async ({ reason }) => {
    window.dispatchEvent(unhandledRejection(reason))
    await nextTick()

    expect(container.textContent).not.toContain(heading)
  })

  it('エラーがなくタスクが0件の画面に通知を表示しない', () => {
    expect(container.textContent).toContain('タスクはありません')
    expect(container.textContent).not.toContain(heading)
  })
})
