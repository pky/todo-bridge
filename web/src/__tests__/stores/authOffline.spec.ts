import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { watch } from 'vue'
import { useAuthStore } from '@/stores/auth'

const mocks = vi.hoisted(() => ({
  popup: vi.fn(), anonymous: vi.fn(), signOut: vi.fn(), token: vi.fn(), validate: vi.fn(),
  listener: null as null | ((user: unknown) => Promise<void>),
}))
vi.mock('firebase/auth', () => ({
  signInWithPopup: mocks.popup, signInAnonymously: mocks.anonymous, signOut: mocks.signOut,
  getIdTokenResult: mocks.token,
  onAuthStateChanged: vi.fn((_auth, callback) => { mocks.listener = callback; return vi.fn() }),
}))
vi.mock('@/services/firebaseAuth', () => ({ auth: {}, googleProvider: {} }))
vi.mock('@/services/cloudFunctionsService', () => ({ validateCurrentUserAccessApi: mocks.validate }))
vi.mock('@/services/documentSearchCache', () => ({ clearDocumentSearchCache: vi.fn() }))

const allowed = { success: true, allowed: true }
const viewer = { claims: { newsRole: 'viewer' } }
const offline = Object.assign(new Error('通信に失敗しました'), { code: 'functions/internal' })
const denied = 'functions/permission-denied'
const unauthenticated = 'functions/unauthenticated'

function firebaseUser(uid = 'first-user') {
  return { uid, email: null, displayName: 'テストユーザー', photoURL: null, getIdTokenResult: mocks.token }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function emit(user: ReturnType<typeof firebaseUser> | null) {
  if (!mocks.listener) throw new Error('認証リスナーが登録されていません')
  return mocks.listener(user)
}

async function initialize(user: ReturnType<typeof firebaseUser> | null = firebaseUser()) {
  const store = useAuthStore()
  const ready = store.initAuth()
  await emit(user)
  await ready
  return store
}

async function reloadOffline() {
  mocks.validate.mockRejectedValueOnce(offline)
  const store = await initialize()
  expect(store.user?.uid).toBe('first-user')
  expect(store.accessMode).toBe('full')
  expect(store.loading).toBe(false)
  expect(mocks.signOut).not.toHaveBeenCalled()
  return store
}

async function online() {
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
}

async function changeVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(state === 'hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  await vi.advanceTimersByTimeAsync(0)
}

function expectSignedOut(store: ReturnType<typeof useAuthStore>) {
  expect(mocks.signOut).toHaveBeenCalledOnce()
  expect(store.user).toBeNull()
  expect(store.accessMode).toBeNull()
  expect(store.loading).toBe(false)
}

describe('再読み込み時の利用許可確認', () => {
  const cleanupListeners: Array<() => void> = []

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    vi.useFakeTimers()
    localStorage.clear()
    mocks.listener = null
    mocks.token.mockResolvedValue({ claims: {} })
    mocks.validate.mockResolvedValue(allowed)
    mocks.signOut.mockResolvedValue(undefined)

    // ストアが登録したリスナーをテストごとに解除する。
    for (const target of [window, document]) {
      const registrations = vi.spyOn(target, 'addEventListener')
      cleanupListeners.push(() => {
        for (const [type, listener, options] of registrations.mock.calls) {
          target.removeEventListener(type, listener, options)
        }
      })
    }
  })

  afterEach(() => {
    for (const cleanup of cleanupListeners.splice(0)) cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each([
    ['functions/internal', offline, false],
    ['functions/unavailable', { code: 'functions/unavailable' }, false],
    ['functions/deadline-exceeded', { code: 'functions/deadline-exceeded' }, false],
    ['codeのないError', new Error('通信に失敗しました'), false],
    ['claim取得と利用許可確認の両方が失敗', offline, true],
  ] as const)('%sでもログイン状態を保持する', async (_, failure, claimFailed) => {
    if (claimFailed) mocks.token.mockRejectedValueOnce(new Error('claim取得失敗'))
    mocks.validate.mockRejectedValueOnce(failure)
    const store = await initialize()
    expect(mocks.validate).toHaveBeenCalledOnce()
    expect.soft(mocks.signOut).not.toHaveBeenCalled()
    expect.soft(store.user).toEqual({
      uid: 'first-user', email: null, displayName: 'テストユーザー', photoURL: null,
    })
    expect.soft(store.accessMode).toBe('full')
    expect(store.loading).toBe(false)
  })

  it('onlineとvisibleが重なっても再確認は1回で、成功後は再確認しない', async () => {
    const store = await reloadOffline()
    const claim = deferred<{ claims: object }>()
    const access = deferred<typeof allowed>()
    mocks.token.mockReturnValueOnce(claim.promise)
    mocks.validate.mockReturnValueOnce(access.promise)
    const changes: unknown[] = []
    const stop = watch(() => [store.user?.uid, store.loading], (state) => changes.push(state), { flush: 'sync' })
    try {
      await online()
      await changeVisibility('visible')
      expect(mocks.token).toHaveBeenCalledTimes(2)
      expect(mocks.validate).toHaveBeenCalledOnce()
      claim.resolve({ claims: {} })
      await vi.advanceTimersByTimeAsync(0)
      await online()
      expect(mocks.token).toHaveBeenCalledTimes(2)
      expect(mocks.validate).toHaveBeenCalledTimes(2)
      access.resolve(allowed)
      await vi.advanceTimersByTimeAsync(0)
      await online()
      await changeVisibility('visible')
      expect(mocks.token).toHaveBeenCalledTimes(2)
      expect(mocks.validate).toHaveBeenCalledTimes(2)
      expect(changes).toEqual([])
      expect(store.accessMode).toBe('full')
      expect(mocks.signOut).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('hiddenでは再確認せず、visibleで再び通信に失敗したら次のonlineを待つ', async () => {
    const store = await reloadOffline()
    mocks.validate.mockRejectedValueOnce({ code: 'functions/unavailable' })
    await changeVisibility('hidden')
    expect(mocks.token).toHaveBeenCalledOnce()
    expect(mocks.validate).toHaveBeenCalledOnce()
    await changeVisibility('visible')
    expect(mocks.token).toHaveBeenCalledTimes(2)
    expect(mocks.validate).toHaveBeenCalledTimes(2)
    expect(store.user?.uid).toBe('first-user')
    expect(store.accessMode).toBe('full')
    expect(store.loading).toBe(false)
    expect(mocks.signOut).not.toHaveBeenCalled()
    await online()
    expect(mocks.token).toHaveBeenCalledTimes(3)
    expect(mocks.validate).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['初回', denied], ['初回', unauthenticated],
    ['再確認', denied], ['再確認', unauthenticated],
  ] as const)('%sに%sが返ればログアウトする', async (phase, code) => {
    if (phase === '再確認') await reloadOffline()
    mocks.validate.mockRejectedValueOnce({ code })
    const store = useAuthStore()
    if (phase === '初回') await initialize()
    else await online()
    expectSignedOut(store)
    if (code === denied) expect(store.error).toBe('このアカウントは利用を許可されていません')
  })

  it('再確認でviewer claimを取得したら利用許可APIを呼ばず閲覧専用に切り替える', async () => {
    const store = await reloadOffline()
    mocks.token.mockResolvedValueOnce(viewer)
    await online()
    expect(store.user?.uid).toBe('first-user')
    expect(store.accessMode).toBe('newsViewer')
    expect(store.loading).toBe(false)
    expect(mocks.token).toHaveBeenCalledTimes(2)
    expect(mocks.validate).toHaveBeenCalledOnce()
    expect(mocks.signOut).not.toHaveBeenCalled()
  })

  it.each([
    ['ログアウト', '拒否'], ['ログアウト', '成功'],
    ['UID切り替え', '拒否'], ['UID切り替え', '成功'],
  ] as const)('%s後に前の利用者の%s応答を無視する', async (action, outcome) => {
    const store = await reloadOffline()
    const access = deferred<typeof allowed>()
    mocks.validate.mockReturnValueOnce(access.promise)
    await online()
    expect(mocks.validate).toHaveBeenCalledTimes(2)
    if (action === 'ログアウト') {
      await store.logout()
      expectSignedOut(store)
      await online()
      expect(mocks.token).toHaveBeenCalledTimes(2)
      expect(mocks.validate).toHaveBeenCalledTimes(2)
    } else {
      mocks.token.mockResolvedValueOnce(viewer)
      await emit(firebaseUser('second-user'))
      expect(store.user?.uid).toBe('second-user')
      expect(store.accessMode).toBe('newsViewer')
    }
    const state = { user: store.user, accessMode: store.accessMode, loading: store.loading, error: store.error }
    if (outcome === '拒否') access.reject({ code: denied })
    else access.resolve(allowed)
    await vi.advanceTimersByTimeAsync(0)
    expect(store).toMatchObject(state)
    expect(mocks.signOut).toHaveBeenCalledTimes(action === 'ログアウト' ? 1 : 0)
  })

  it('UID切り替え後に前の利用者のviewer claimを無視する', async () => {
    const store = await reloadOffline()
    const claim = deferred<typeof viewer>()
    mocks.token.mockReturnValueOnce(claim.promise)
    await online()
    expect(mocks.token).toHaveBeenCalledTimes(2)
    await emit(firebaseUser('second-user'))
    claim.resolve(viewer)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.user?.uid).toBe('second-user')
    expect(store.accessMode).toBe('full')
    expect(store.loading).toBe(false)
    expect(store.error).toBeNull()
    expect(mocks.validate).toHaveBeenCalledTimes(2)
    expect(mocks.signOut).not.toHaveBeenCalled()
  })

  it.each([
    ['loginWithGoogle', '通知なし'], ['loginForLocalDevelopment', '通知なし'],
    ['loginWithGoogle', '通知が先行'], ['loginForLocalDevelopment', '通知が先行'],
    ['loginWithGoogle', '通知と失敗が先行'], ['loginForLocalDevelopment', '通知と失敗が先行'],
  ] as const)('%sの通信失敗でログアウトする（%s）', async (method, timing) => {
    const store = await initialize(null)
    const result = deferred<{ user: ReturnType<typeof firebaseUser> }>()
    const signIn = method === 'loginWithGoogle' ? mocks.popup : mocks.anonymous
    signIn.mockReturnValueOnce(result.promise)
    const access = deferred<typeof allowed>()
    mocks.validate.mockReturnValueOnce(access.promise).mockRejectedValue(offline)
    const login = store[method]()
    const rejected = expect(login).rejects.toThrow(offline.message)
    let notification: Promise<void> | undefined
    if (timing !== '通知なし') {
      notification = emit(firebaseUser())
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.validate).toHaveBeenCalledOnce()
    }
    if (timing === '通知と失敗が先行') {
      access.reject(offline)
      await notification
      expectSignedOut(store)
      expect(store.error).toBe(offline.message)
    }
    result.resolve({ user: firebaseUser() })
    await vi.advanceTimersByTimeAsync(0)
    if (timing !== '通知と失敗が先行') access.reject(offline)
    await rejected
    await notification
    expect(mocks.signOut).toHaveBeenCalled()
    expect(store.user).toBeNull()
    expect(store.accessMode).toBeNull()
    expect(store.loading).toBe(false)
    expect(store.error).toBe(offline.message)
    const calls = mocks.validate.mock.calls.length
    await online()
    expect(mocks.validate).toHaveBeenCalledTimes(calls)
  })
})
