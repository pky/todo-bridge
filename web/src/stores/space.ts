import { defineStore } from 'pinia'
import { ref } from 'vue'
import { collection, doc, getDocs, getDocsFromCache, getDocsFromServer } from 'firebase/firestore'
import { db } from '@/services/firebase'
import { useAuthStore } from './auth'
import type { UserMembership } from '@/types'
import {
  migrateCurrentUserToPersonalSpaceApi,
} from '@/services/cloudFunctionsService'
import { deleteCachedDocumentSearchIndex } from '@/services/documentSearchCache'

const CURRENT_SPACE_KEY = 'rertm-current-space-id'
const PERSONAL_SPACE_MIGRATION_KEY_PREFIX = 'rertm-personal-space-migrated'
type ScopedCollectionName = 'lists' | 'tasks' | 'tags'
type ScopedCollectionPath<T extends ScopedCollectionName> =
  ['users', string, T] | ['spaces', string, T]
type SmartListCountsDocPath =
  ['users', string] | ['spaces', string]

export function buildPersonalSpaceId(uid: string): string {
  return `personal_${uid}`
}

export const useSpaceStore = defineStore('space', () => {
  const currentSpaceId = ref<string | null>(null)
  const memberships = ref<UserMembership[]>([])
  const initialized = ref(false)
  const useLegacyPath = ref(true)
  const personalSpaceMigrationChecked = ref(false)
  const initializedUserId = ref<string | null>(null)
  let initializationGeneration = 0

  function isCurrentUser(userId: string, generation: number): boolean {
    const authStore = useAuthStore()
    return generation === initializationGeneration
      && authStore.user?.uid === userId && authStore.accessMode !== 'newsViewer'
  }

  async function getCachedSnapshot(collectionRef: ReturnType<typeof collection>) {
    try {
      return await getDocsFromCache(collectionRef)
    } catch (error) {
      console.warn('[spaceStore] Cache fetch failed:', error)
      return null
    }
  }

  async function getServerFirstSnapshot(collectionRef: ReturnType<typeof collection>, userId: string, generation: number) {
    try {
      return await getDocsFromServer(collectionRef)
    } catch (error) {
      if (!isCurrentUser(userId, generation)) return null
      console.warn('[spaceStore] Server fetch failed, falling back to cached snapshot:', error)
      return await getDocs(collectionRef)
    }
  }

  function applyMembershipSnapshot(snapshot: Awaited<ReturnType<typeof getDocs>>, userId: string) {
    const previousSpaceIds = new Set(memberships.value.map((membership) => membership.spaceId))
    if (snapshot.empty) {
      previousSpaceIds.forEach((spaceId) => void deleteCachedDocumentSearchIndex(spaceId))
      memberships.value = []
      currentSpaceId.value = buildPersonalSpaceId(userId)
      useLegacyPath.value = true
      initialized.value = true
      initializedUserId.value = userId
      return
    }

    memberships.value = snapshot.docs.map((documentSnapshot) => ({
      ...(documentSnapshot.data() as UserMembership),
      spaceId: documentSnapshot.id,
    }))
    const currentSpaceIds = new Set(memberships.value.map((membership) => membership.spaceId))
    previousSpaceIds.forEach((spaceId) => {
      if (!currentSpaceIds.has(spaceId)) void deleteCachedDocumentSearchIndex(spaceId)
    })

    const savedSpaceId = localStorage.getItem(CURRENT_SPACE_KEY)
    const defaultSpaceId =
      memberships.value.find((membership) => membership.spaceId === savedSpaceId)?.spaceId
      ?? memberships.value.find((membership) => membership.spaceId === buildPersonalSpaceId(userId))?.spaceId
      ?? memberships.value[0]?.spaceId
      ?? buildPersonalSpaceId(userId)

    currentSpaceId.value = defaultSpaceId
    useLegacyPath.value = false
    initialized.value = true
    initializedUserId.value = userId
    localStorage.setItem(CURRENT_SPACE_KEY, defaultSpaceId)
  }

  async function refreshMembershipsInBackground(userId: string, force = false) {
    const generation = initializationGeneration
    if (!isCurrentUser(userId, generation)) return

    const membershipCollection = collection(db, 'users', userId, 'memberships')
    const snapshot = await getServerFirstSnapshot(membershipCollection, userId, generation)

    if (!snapshot || !isCurrentUser(userId, generation)) return

    applyMembershipSnapshot(snapshot, userId)

    try {
      await maybeMigratePersonalSpace(userId, generation, force)
    } catch (error) {
      console.warn('[spaceStore] Failed to migrate personal space:', error)
    }
  }

  function hasPersonalMembership(userId: string) {
    return memberships.value.some(member =>
      member.spaceId === buildPersonalSpaceId(userId) && member.status === 'active')
  }

  async function initSpace(force = false, { requirePersonal = false } = {}) {
    const authStore = useAuthStore()
    if (!authStore.user || authStore.accessMode === 'newsViewer') {
      clear()
      return
    }

    if (initializedUserId.value && initializedUserId.value !== authStore.user.uid) {
      clear()
    }

    const userId = authStore.user.uid
    if (initialized.value && !force && (!requirePersonal || hasPersonalMembership(userId))) {
      return
    }

    const generation = initializationGeneration
    const membershipCollection = collection(db, 'users', userId, 'memberships')

    if (!force) {
      const cachedSnapshot = await getCachedSnapshot(membershipCollection)
      if (!isCurrentUser(userId, generation)) return
      if (cachedSnapshot && !cachedSnapshot.empty) {
        applyMembershipSnapshot(cachedSnapshot, userId)
        if (!requirePersonal || hasPersonalMembership(userId)) {
          void refreshMembershipsInBackground(userId)
          return
        }
      }
    }

    // キャッシュが空でも、サーバーにメンバー登録がないとは限らない。
    const snapshot = requirePersonal
      ? await getDocsFromServer(membershipCollection)
      : await getServerFirstSnapshot(membershipCollection, userId, generation)
    if (!snapshot || !isCurrentUser(userId, generation)) return
    applyMembershipSnapshot(snapshot, userId)

    // ノートは個人スペースのメンバー登録が必要なため、移行の失敗を呼び出し元に返す。
    if (requirePersonal && hasPersonalMembership(userId)) return
    try {
      await maybeMigratePersonalSpace(userId, generation, force)
    } catch (error) {
      if (requirePersonal) throw error
      console.warn('[spaceStore] Failed to migrate personal space:', error)
    }
  }

  function selectSpace(spaceId: string) {
    currentSpaceId.value = spaceId
    useLegacyPath.value = false
    initialized.value = true
    localStorage.setItem(CURRENT_SPACE_KEY, spaceId)
  }

  function clear() {
    initializationGeneration += 1
    currentSpaceId.value = null
    memberships.value = []
    initialized.value = false
    useLegacyPath.value = true
    personalSpaceMigrationChecked.value = false
    initializedUserId.value = null
    localStorage.removeItem(CURRENT_SPACE_KEY)
  }

  async function maybeMigratePersonalSpace(userId: string, generation: number, force = false) {
    if (!isCurrentUser(userId, generation)) return

    const migrationKey = `${PERSONAL_SPACE_MIGRATION_KEY_PREFIX}-${userId}`
    const alreadyMigrated = localStorage.getItem(migrationKey) === 'true'

    if ((personalSpaceMigrationChecked.value || alreadyMigrated) && !force) {
      return
    }

    const result = await migrateCurrentUserToPersonalSpaceApi()
    if (!isCurrentUser(userId, generation)) return
    if (!result.success) throw new Error('個人スペースへの移行に失敗しました')

    personalSpaceMigrationChecked.value = true
    localStorage.setItem(migrationKey, 'true')
  }

  function getCollectionPath<T extends ScopedCollectionName>(name: T): ScopedCollectionPath<T> {
    const authStore = useAuthStore()
    if (!authStore.user) throw new Error('認証が必要です')

    if (useLegacyPath.value || !currentSpaceId.value) {
      return ['users', authStore.user.uid, name]
    }

    return ['spaces', currentSpaceId.value, name]
  }

  function getCollectionPathForSpace<T extends ScopedCollectionName>(
    name: T,
    spaceId?: string | null
  ): ScopedCollectionPath<T> {
    const authStore = useAuthStore()
    if (!authStore.user) throw new Error('認証が必要です')

    const personalSpaceId = buildPersonalSpaceId(authStore.user.uid)

    if ((useLegacyPath.value || !currentSpaceId.value) && (!spaceId || spaceId === personalSpaceId)) {
      return ['users', authStore.user.uid, name]
    }

    if (!spaceId) {
      return getCollectionPath(name)
    }

    return ['spaces', spaceId, name]
  }

  function getSmartListCountsDocPath(): SmartListCountsDocPath {
    const authStore = useAuthStore()
    if (!authStore.user) throw new Error('認証が必要です')

    if (useLegacyPath.value || !currentSpaceId.value) {
      return ['users', authStore.user.uid]
    }

    return ['spaces', currentSpaceId.value]
  }

  function getCollectionRef<T extends ScopedCollectionName>(name: T) {
    const path = getCollectionPath(name)
    return collection(db, path[0], path[1], path[2])
  }

  function getCollectionRefForSpace<T extends ScopedCollectionName>(name: T, spaceId?: string | null) {
    const path = getCollectionPathForSpace(name, spaceId)
    return collection(db, path[0], path[1], path[2])
  }

  function getSmartListCountsDocRef() {
    const path = getSmartListCountsDocPath()
    return doc(db, path[0], path[1])
  }

  function getScopedStorageKey(baseKey: string): string {
    const authStore = useAuthStore()
    const uid = authStore.user?.uid ?? 'guest'
    const scope = useLegacyPath.value || !currentSpaceId.value
      ? `legacy-${uid}`
      : currentSpaceId.value
    return `${baseKey}-${scope}`
  }

  return {
    currentSpaceId,
    memberships,
    initialized,
    useLegacyPath,
    initSpace,
    selectSpace,
    clear,
    getCollectionPath,
    getCollectionPathForSpace,
    getSmartListCountsDocPath,
    getCollectionRef,
    getCollectionRefForSpace,
    getSmartListCountsDocRef,
    getScopedStorageKey,
  }
})
