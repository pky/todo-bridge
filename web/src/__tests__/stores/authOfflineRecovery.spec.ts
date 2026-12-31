import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, getActivePinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'

const mocks = vi.hoisted(() => ({
  popup: vi.fn(), signOut: vi.fn(), token: vi.fn(), validate: vi.fn(),
  listener: null as null | ((user: unknown) => Promise<void>),
}))

vi.mock('firebase/auth', () => ({
  signInWithPopup: mocks.popup, signInAnonymously: vi.fn(), signOut: mocks.signOut,
  getIdTokenResult: mocks.token,
  onAuthStateChanged: vi.fn((_auth, callback) => { mocks.listener = callback; return vi.fn() }),
}))
vi.mock('@/services/firebaseAuth', () => ({ auth: {}, googleProvider: {} }))
vi.mock('@/services/cloudFunctionsService', () => ({ validateCurrentUserAccessApi: mocks.validate }))
vi.mock('@/services/documentSearchCache', () => ({ clearDocumentSearchCache: vi.fn() }))

const user = {
  uid: 'first-user', email: null, displayName: null, photoURL: null, getIdTokenResult: mocks.token,
}
const offline = Object.assign(new Error('通信に失敗しました'), { code: 'functions/unavailable' })
const unauthenticated = { code: 'functions/unauthenticated' }
const allowed = { success: true, allowed: true }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function initialize(currentUser: typeof user | null = user) {
  const store = useAuthStore()
  const ready = store.initAuth()
  if (!mocks.listener) throw new Error('認証リスナーが登録されていません')
  await mocks.listener(currentUser)
  await ready
  return store
}

async function online() {
  window.dispatchEvent(new Event('online'))
  await vi.advanceTimersByTimeAsync(0)
}

function expectRetained() {
  const store = useAuthStore()
  expect(store.user?.uid).toBe(user.uid)
  expect(store.accessMode).toBe('full')
  expect(store.loading).toBe(false)
  expect(mocks.signOut).not.toHaveBeenCalled()
}

describe('圏外で復元したログインの利用許可確認', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    vi.useFakeTimers()
    localStorage.clear()
    mocks.listener = null
    mocks.token.mockResolvedValue({ claims: {} })
    mocks.validate.mockResolvedValue(allowed)
    mocks.signOut.mockResolvedValue(undefined)
  })

  afterEach(() => {
    const pinia = getActivePinia()
    if (pinia) disposePinia(pinia)
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('C ふたつの確認が失敗しても保持し、claim取得後のunauthenticatedでログアウトする', async () => {
    mocks.token.mockRejectedValueOnce(offline)
    mocks.validate.mockRejectedValue(unauthenticated)
    const store = await initialize()
    expect(mocks.validate).toHaveBeenCalledOnce()
    expectRetained()
    await online()
    expect(mocks.token).toHaveBeenCalledTimes(2)
    expect(mocks.validate).toHaveBeenCalledTimes(2)
    expect(mocks.signOut).toHaveBeenCalledOnce()
    expect(store.user).toBeNull()
    expect(store.accessMode).toBeNull()
  })

  it('C claim取得に失敗してもpermission-deniedならログアウトする', async () => {
    mocks.token.mockRejectedValueOnce(offline)
    mocks.validate.mockRejectedValueOnce({ code: 'functions/permission-denied' })
    const store = await initialize()
    expect(mocks.signOut).toHaveBeenCalledOnce()
    expect(store.user).toBeNull()
    expect(store.error).toBe('このアカウントは利用を許可されていません')
  })

  it('C ボタンからのログインはclaim取得失敗後のunauthenticatedでもログアウトする', async () => {
    const store = await initialize(null)
    mocks.popup.mockResolvedValueOnce({ user })
    mocks.token.mockRejectedValueOnce(offline)
    mocks.validate.mockRejectedValueOnce(unauthenticated)
    await expect(store.loginWithGoogle()).rejects.toThrow()
    expect(mocks.validate).toHaveBeenCalledOnce()
    expect(mocks.signOut).toHaveBeenCalledOnce()
    expect(store.user).toBeNull()
  })

  it.each(['初回', '再確認'])('D %sの確認中にonlineが重なっても失敗後の再確認は1回だけ', async (phase) => {
    const access = deferred<typeof allowed>()
    mocks.validate.mockRejectedValue(offline)
    if (phase === '再確認') {
      await initialize()
      expectRetained()
    }
    mocks.validate.mockReturnValueOnce(access.promise)
    const checking = phase === '初回' ? initialize() : online()
    await vi.advanceTimersByTimeAsync(0)
    const calls = phase === '初回' ? 1 : 2
    expect(mocks.validate).toHaveBeenCalledTimes(calls)
    await online()
    await online()
    expect(mocks.validate).toHaveBeenCalledTimes(calls)
    access.reject(offline)
    await checking
    await vi.advanceTimersByTimeAsync(0)
    expectRetained()
    expect(mocks.token).toHaveBeenCalledTimes(calls + 1)
    expect(mocks.validate).toHaveBeenCalledTimes(calls + 1)
  })

  it('E 未確認のままログアウトに失敗したら次のonlineで再確認する', async () => {
    mocks.validate.mockRejectedValueOnce(offline)
    const store = await initialize()
    mocks.signOut.mockRejectedValueOnce(offline)
    await expect(store.logout()).rejects.toThrow(offline.message)
    expect(store.user?.uid).toBe(user.uid)
    expect(mocks.validate).toHaveBeenCalledOnce()
    await online()
    expect(mocks.token).toHaveBeenCalledTimes(2)
    expect(mocks.validate).toHaveBeenCalledTimes(2)
    expect(mocks.signOut).toHaveBeenCalledOnce()
  })

  it('F 先のログインが失敗しても後のログインは利用許可を確認し、通信失敗でログアウトする', async () => {
    const store = await initialize(null)
    const first = deferred<{ user: typeof user }>()
    const second = deferred<{ user: typeof user }>()
    mocks.popup.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    mocks.validate.mockRejectedValueOnce(offline)
    const firstLogin = store.loginWithGoogle()
    const secondLogin = store.loginWithGoogle()
    first.reject(new Error('ログインを中止しました'))
    await expect(firstLogin).rejects.toThrow('ログインを中止しました')
    second.resolve({ user })
    await expect(secondLogin).rejects.toThrow(offline.message)
    expect(mocks.validate).toHaveBeenCalledOnce()
    expect(mocks.signOut).toHaveBeenCalledOnce()
    expect(store.user).toBeNull()
    expect(store.error).toBe(offline.message)
  })

  it('G ログインを保持したときはエラーのcodeだけを警告に出す', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mocks.validate.mockRejectedValueOnce({ ...offline, uid: user.uid, token: 'dummy' })
    await initialize()
    expectRetained()
    expect(warn.mock.calls).toEqual([[offline.code]])
  })
})
