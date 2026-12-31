<script setup lang="ts">
import { computed, defineAsyncComponent, ref, onMounted, onUnmounted, watch } from 'vue'
import { collection, doc, getDoc, getDocs, getDocsFromServer, query, where } from 'firebase/firestore'
import type { SpaceMember, SpaceMeta } from '@/types'
import { useCalendarStore } from '@/stores/calendar'
import { useAuthStore } from '@/stores/auth'
import { useSpaceStore } from '@/stores/space'
import { useListsStore } from '@/stores/lists'
import { useTasksStore } from '@/stores/tasks'
import { useRoute, useRouter } from 'vue-router'
import { getFunctions, httpsCallable } from 'firebase/functions'
import {
  createFamilySpaceApi,
  updateFamilySpaceNameApi,
} from '@/services/cloudFunctionsService'
import { db } from '@/services/firebase'
import ThemeSection from '@/components/settings/ThemeSection.vue'
import SpaceRestoreSection from '@/components/settings/SpaceRestoreSection.vue'
import {
  clearAllUserData,
  exportUserData,
  importRTMData,
  parseRTMExportFile,
  type ClearResult,
  type ImportProgress,
  type ImportResult,
} from '@/services/importService'

const calendarStore = useCalendarStore()
const authStore = useAuthStore()
const spaceStore = useSpaceStore()
const listsStore = useListsStore()
const tasksStore = useTasksStore()
const router = useRouter()
const route = useRoute()
const NewsPreferencesSection = defineAsyncComponent(() => import('@/components/settings/NewsPreferencesSection.vue'))
const MobileNotificationSection = defineAsyncComponent(() => import('@/components/settings/MobileNotificationSection.vue'))
const DocumentOcrSettingsSection = defineAsyncComponent(() => import('@/components/settings/DocumentOcrSettingsSection.vue'))
const familySpaceName = ref('家族スペース')
const currentSpaceNameInput = ref('')
const familySpaceLoading = ref(false)
const currentSpaceMembers = ref<SpaceMember[]>([])
const currentSpaceMeta = ref<SpaceMeta | null>(null)
const membersLoading = ref(false)
const spaceNameSaving = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const selectedFile = ref<File | null>(null)
const importing = ref(false)
const clearing = ref(false)
const exporting = ref(false)
const migrating = ref(false)
const progress = ref<ImportProgress | null>(null)
const importResult = ref<ImportResult | null>(null)
const clearResult = ref<ClearResult | null>(null)
const maintenanceError = ref<string | null>(null)
const spaceConfirmationError = 'スペースを確認できませんでした。もう一度お試しください。'
const migrationMessage = ref('')
const calendarIdInput = ref('')
const calendarAutomationSaved = ref(false)
const calendarAutoCategoryOptions = [
  { value: 'school_childcare', label: '学校・保育' },
  { value: 'medical', label: '医療' },
  { value: 'insurance_tax', label: '保険・税金' },
  { value: 'home_warranty', label: '住居・家電・保証' },
  { value: 'billing_receipt', label: '請求・領収' },
] as const
const settingsTabs = [
  { id: 'account', label: 'アカウント' },
  { id: 'integrations', label: '書類・連携' },
  { id: 'notifications', label: '通知' },
  { id: 'data', label: 'データ' },
] as const
type SettingsTab = (typeof settingsTabs)[number]['id']
const requestedSettingsTab = typeof route.query.tab === 'string' ? route.query.tab : ''
const activeSettingsTab = ref<SettingsTab>(
  settingsTabs.some((tab) => tab.id === requestedSettingsTab)
    ? requestedSettingsTab as SettingsTab
    : route.name === 'import' ? 'data' : 'account'
)

const currentSpaceName = computed(() => {
  if (!spaceStore.currentSpaceId) return '未設定'
  const membership = spaceStore.memberships.find((item) => item.spaceId === spaceStore.currentSpaceId)
  if (membership?.displayName) return membership.displayName
  if (spaceStore.currentSpaceId.startsWith('personal_')) return '個人スペース'
  return spaceStore.currentSpaceId
})

const currentSpaceTypeLabel = computed(() => {
  if (!spaceStore.currentSpaceId) return '未選択'
  return spaceStore.currentSpaceId.startsWith('personal_') ? '個人' : '共有'
})

const isSharedSpaceSelected = computed(() =>
  !!spaceStore.currentSpaceId && !spaceStore.currentSpaceId.startsWith('personal_') && !spaceStore.useLegacyPath
)

const currentMembership = computed(() =>
  spaceStore.memberships.find((item) => item.spaceId === spaceStore.currentSpaceId) ?? null
)

const canManageCurrentSpace = computed(() =>
  isSharedSpaceSelected.value && currentMembership.value?.role === 'owner'
)

const canManageDocumentOcr = computed(() =>
  !spaceStore.useLegacyPath && currentMembership.value?.role === 'owner'
)

const canManageCalendar = computed(() =>
  !spaceStore.useLegacyPath && currentMembership.value?.role === 'owner'
)

const progressPercent = computed(() => {
  if (!progress.value || progress.value.total === 0) return 0
  return Math.round((progress.value.current / progress.value.total) * 100)
})

const goBack = () => {
  if (window.history.state && window.history.state.back) {
    router.back()
  } else {
    router.push({ name: 'home' })
  }
}

async function handleSaveCalendarConfig() {
  await calendarStore.saveConfig(calendarIdInput.value.trim())
}

async function handleClearCalendarConfig() {
  if (!confirm('Google Calendarの登録先設定を解除しますか？')) return
  await calendarStore.clearConfig()
  calendarIdInput.value = ''
}

async function handleSaveCalendarAutomationConfig() {
  calendarAutomationSaved.value = false
  await calendarStore.saveAutomationConfig()
  calendarAutomationSaved.value = true
}

onMounted(async () => {
  await spaceStore.initSpace()
  await loadCurrentSpaceDetails()
  calendarStore.subscribe()
})

onUnmounted(() => calendarStore.unsubscribe())

watch(
  () => spaceStore.currentSpaceId,
  () => {
    loadCurrentSpaceDetails()
    calendarStore.subscribe()
  }
)

watch(() => calendarStore.calendarId, (calendarId) => {
  calendarIdInput.value = calendarId
})

async function handleCreateFamilySpace(): Promise<void> {
  const name = familySpaceName.value.trim()
  if (!name) return

  familySpaceLoading.value = true
  try {
    const result = await createFamilySpaceApi(name, authStore.user?.displayName ?? null)
    await spaceStore.initSpace(true)
    spaceStore.selectSpace(result.spaceId)
    currentSpaceNameInput.value = result.name
    alert(`共有スペース「${result.name}」を作成しました`)
  } catch (error) {
    alert(error instanceof Error ? error.message : '共有スペースの作成に失敗しました')
  } finally {
    familySpaceLoading.value = false
  }
}

async function loadCurrentSpaceDetails(): Promise<void> {
  if (!spaceStore.currentSpaceId || spaceStore.useLegacyPath) {
    currentSpaceMembers.value = []
    currentSpaceMeta.value = null
    return
  }

  membersLoading.value = true
  try {
    const [spaceSnapshot, membersSnapshot] = await Promise.all([
      getDoc(doc(db, 'spaces', spaceStore.currentSpaceId)),
      getDocs(collection(db, 'spaces', spaceStore.currentSpaceId, 'members')),
    ])

    currentSpaceMeta.value = spaceSnapshot.exists()
      ? {
          id: spaceSnapshot.id,
          ...(spaceSnapshot.data() as Omit<SpaceMeta, 'id'>),
        }
      : null
    currentSpaceNameInput.value = currentSpaceMeta.value?.name ?? ''

    currentSpaceMembers.value = membersSnapshot.docs
      .map((documentSnapshot) => ({
        uid: documentSnapshot.id,
        ...(documentSnapshot.data() as Omit<SpaceMember, 'uid'>),
      }))
      .sort((a, b) => {
        if (a.role === 'owner' && b.role !== 'owner') return -1
        if (a.role !== 'owner' && b.role === 'owner') return 1
        return (a.displayName || a.email || a.uid).localeCompare(b.displayName || b.email || b.uid, 'ja')
      })
  } finally {
    membersLoading.value = false
  }
}

async function handleUpdateSpaceName(): Promise<void> {
  if (!spaceStore.currentSpaceId || !canManageCurrentSpace.value) return
  const name = currentSpaceNameInput.value.trim()
  if (!name) return

  spaceNameSaving.value = true
  try {
    await updateFamilySpaceNameApi(spaceStore.currentSpaceId, name)
    await Promise.all([
      spaceStore.initSpace(true),
      loadCurrentSpaceDetails(),
    ])
    alert('スペース名を更新しました')
  } catch (error) {
    alert(error instanceof Error ? error.message : 'スペース名の更新に失敗しました')
  } finally {
    spaceNameSaving.value = false
  }
}

function handleFileSelect(event: Event): void {
  const input = event.target as HTMLInputElement
  if (!input.files?.[0]) return
  selectedFile.value = input.files[0]
  maintenanceError.value = null
  importResult.value = null
}

async function reloadScopedData(): Promise<void> {
  listsStore.unsubscribe()
  tasksStore.unsubscribe()
  await listsStore.subscribe()
  tasksStore.subscribe()
}

async function reloadAfterRestore(): Promise<void> {
  const spaceId = spaceStore.currentSpaceId
  const uid = authStore.user?.uid
  if (!spaceId || !uid || spaceStore.useLegacyPath) return

  // ストアがキャッシュを読む前に、リストとタグをサーバーから取得する
  const visible = where('visibleToMemberIds', 'array-contains', uid)
  await Promise.all([
    getDocsFromServer(query(spaceStore.getCollectionRef('lists'), visible)),
    getDocsFromServer(query(spaceStore.getCollectionRef('tags'), visible)),
  ])
  if (spaceStore.currentSpaceId !== spaceId || authStore.user?.uid !== uid || spaceStore.useLegacyPath) return
  await reloadScopedData()
}

async function getConfirmedScope(userId: string) {
  try {
    await spaceStore.initSpace()
  } catch {
    throw new Error(spaceConfirmationError)
  }
  const { currentSpaceId: spaceId, useLegacyPath, initialized } = spaceStore
  if (useLegacyPath) {
    throw new Error('スペースの準備が終わっていません。ページを読み直してから、もう一度お試しください。')
  }
  if (!initialized || authStore.user?.uid !== userId || !spaceId) {
    throw new Error(spaceConfirmationError)
  }
  return { spaceId, useLegacyPath }
}

async function handleImport(): Promise<void> {
  const file = selectedFile.value
  const userId = authStore.user?.uid
  if (!file || !userId || importing.value) return

  importing.value = true
  maintenanceError.value = null
  importResult.value = null
  clearResult.value = null
  progress.value = null

  try {
    const scope = await getConfirmedScope(userId)
    const content = await file.text()
    const data = parseRTMExportFile(content)
    const result = await importRTMData(
      userId,
      data,
      (nextProgress) => {
        progress.value = nextProgress
      },
      scope
    )

    importResult.value = result
    if (!result.success) {
      maintenanceError.value = result.error ?? 'インポートに失敗しました'
      return
    }

    selectedFile.value = null
    if (fileInput.value) fileInput.value.value = ''
    await reloadScopedData()
  } catch (error) {
    maintenanceError.value = error instanceof Error ? error.message : 'ファイルの読み込みに失敗しました'
  } finally {
    importing.value = false
  }
}

async function handleExport(): Promise<void> {
  const userId = authStore.user?.uid
  if (!userId || exporting.value) return

  exporting.value = true
  maintenanceError.value = null

  try {
    const scope = await getConfirmedScope(userId)
    const data = await exportUserData(userId, scope)
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `rertm-backup-${new Date().toISOString().split('T')[0]}.json`
    link.click()
    URL.revokeObjectURL(url)
  } catch (error) {
    maintenanceError.value = error instanceof Error ? error.message : 'エクスポートに失敗しました'
  } finally {
    exporting.value = false
  }
}

async function handleClear(): Promise<void> {
  const userId = authStore.user?.uid
  if (!userId || clearing.value) return

  clearing.value = true
  maintenanceError.value = null

  try {
    const scope = await getConfirmedScope(userId)
    if (!confirm(`「${currentSpaceName.value}」のデータをすべて削除しますか？この操作は取り消せません。`)) return

    clearResult.value = null
    importResult.value = null
    const result = await clearAllUserData(userId, scope)
    clearResult.value = result
    if (!result.success) {
      maintenanceError.value = result.error ?? '削除に失敗しました'
      return
    }

    await reloadScopedData()
  } catch (error) {
    maintenanceError.value = error instanceof Error ? error.message : '削除に失敗しました'
  } finally {
    clearing.value = false
  }
}

async function handleRunDataMigration(): Promise<void> {
  const userId = authStore.user?.uid
  if (!userId || migrating.value) return
  if (!confirm('現在のスペースの全タスクに deleted: false と parentId: null を補完します。続行しますか？')) return

  migrating.value = true
  maintenanceError.value = null
  migrationMessage.value = '更新を開始しています...'

  try {
    const scope = await getConfirmedScope(userId)
    const tasksRef = collection(db, 'spaces', scope.spaceId, 'tasks')
    const snapshot = await getDocs(tasksRef)

    migrationMessage.value = `総タスク数: ${snapshot.size}`

    const functions = getFunctions(undefined, 'asia-northeast1')
    const migrateTaskCounts = httpsCallable<
      { userId: string; spaceId: string | null; useLegacyPath: boolean },
      { success: boolean; listsUpdated: number }
    >(
      functions,
      'migrateTaskCounts'
    )

    const { writeBatch } = await import('firebase/firestore')

    let updatedCount = 0
    let skippedCount = 0
    let batch = writeBatch(db)
    let batchCount = 0

    for (const taskDoc of snapshot.docs) {
      const taskData = taskDoc.data()
      if (taskData.deleted === undefined || taskData.parentId === undefined) {
        batch.update(taskDoc.ref, {
          ...(taskData.deleted === undefined ? { deleted: false } : {}),
          ...(taskData.parentId === undefined ? { parentId: null } : {}),
        })
        batchCount++
        updatedCount++

        if (batchCount === 500) {
          await batch.commit()
          migrationMessage.value = `${updatedCount}件更新完了...`
          batch = writeBatch(db)
          batchCount = 0
        }
      } else {
        skippedCount++
      }
    }

    if (batchCount > 0) {
      await batch.commit()
    }

    const migrateResponse = await migrateTaskCounts({ userId, ...scope })

    migrationMessage.value = `完了: 補完 ${updatedCount}件 / 既存 ${skippedCount}件 / タスク数更新 ${migrateResponse.data.listsUpdated}件`
    await reloadScopedData()
  } catch (error) {
    maintenanceError.value = error instanceof Error ? error.message : 'データ更新に失敗しました'
    migrationMessage.value = ''
  } finally {
    migrating.value = false
  }
}
</script>

<template>
  <div class="min-h-screen bg-canvas pt-[49px]">
    <!-- ヘッダー -->
    <header class="fixed top-0 left-0 right-0 z-50 bg-surface border-b border-line px-4 py-3 flex items-center gap-3 shadow-sm">
      <button
        @click="goBack"
        class="text-fg-subtle hover:text-fg-secondary text-sm"
      >
        ← 戻る
      </button>
      <h1 class="text-base font-semibold text-fg">設定</h1>
    </header>

    <div class="max-w-lg mx-auto px-4 py-6">

      <nav
        class="mb-6 overflow-x-auto rounded-xl border border-line bg-surface p-1 shadow-sm"
        aria-label="設定カテゴリ"
      >
        <div class="flex min-w-max gap-1" role="tablist">
          <button
            v-for="tab in settingsTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="activeSettingsTab === tab.id"
            :class="[
              'rounded-lg px-4 py-2 text-sm font-medium transition-colors',
              activeSettingsTab === tab.id
                ? 'bg-inverse text-on-solid'
                : 'text-fg-muted hover:bg-surface-alt hover:text-fg',
            ]"
            @click="activeSettingsTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>
      </nav>

      <!-- TODO: カレンダー機能を一時無効化
      <!- - Google Calendar APIキー設定 - ->
      <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">Google Calendar APIキー設定</h2>
          <p class="text-xs text-fg-subtle mt-0.5">
            Google Cloud Console で取得したOAuth 2.0クライアントIDとシークレットを入力してください
          </p>
        </div>
        <div class="px-4 py-4 space-y-3">
          <div>
            <label class="block text-xs text-fg-subtle mb-1">クライアントID</label>
            <input
              v-model="inputClientId"
              type="text"
              placeholder="xxxxx.apps.googleusercontent.com"
              class="w-full px-3 py-1.5 border border-line-strong rounded text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </div>
          <div>
            <label class="block text-xs text-fg-subtle mb-1">クライアントシークレット</label>
            <input
              v-model="inputClientSecret"
              type="password"
              placeholder="設定済みの場合は変更する場合のみ入力"
              class="w-full px-3 py-1.5 border border-line-strong rounded text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </div>
          <button
            @click="handleSaveApiConfig"
            :disabled="calendarStore.apiConfigSaving || !inputClientId"
            class="px-4 py-2 bg-inverse text-on-solid text-sm rounded-lg hover:bg-inverse-strong disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <span v-if="calendarStore.apiConfigSaving">保存中...</span>
            <span v-else-if="calendarStore.apiConfigSaved">保存しました</span>
            <span v-else>保存</span>
          </button>
        </div>
      </section>

      <!- - Google Calendar 連携 - ->
      <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">Google Calendar 連携</h2>
          <p class="text-xs text-fg-subtle mt-0.5">期日を設定したタスクをカレンダーに登録できます</p>
        </div>

        <div class="px-4 py-4">
          <!- - APIキー未設定 - ->
          <div v-if="!calendarStore.apiConfigured" class="text-sm text-fg-subtle">
            上のAPIキー設定を先に完了してください
          </div>

          <!- - 未連携 - ->
          <div v-else-if="!calendarStore.connected">
            <p class="text-sm text-fg-muted mb-3">
              連携すると、タスクの期日をGoogleカレンダーのイベントとして登録できます。
              連携は一度だけ許可するだけで、以降は自動で動作します。
            </p>
            <button
              @click="handleConnect"
              :disabled="calendarStore.loading"
              class="flex items-center gap-2 px-4 py-2 bg-accent text-on-solid text-sm rounded-lg hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <span v-if="calendarStore.loading">連携中...</span>
              <span v-else>Googleカレンダーと連携する</span>
            </button>
            <p v-if="calendarStore.error" class="text-xs text-danger mt-2">
              {{ calendarStore.error }}
            </p>
          </div>

          <!- - 連携済み - ->
          <div v-else class="space-y-3">
            <div class="flex items-center gap-2">
              <span class="text-success text-sm">✓</span>
              <span class="text-sm text-fg-secondary">{{ calendarStore.connectedEmail }} と連携中</span>
            </div>

            <div>
              <label class="block text-xs text-fg-subtle mb-1">保存先カレンダー</label>
              <select
                v-model="calendarStore.calendarId"
                class="w-full px-2 py-1.5 border border-line-strong rounded text-sm focus:outline-none focus:ring-2 focus:ring-accent"
              >
                <option value="primary">マイカレンダー（デフォルト）</option>
              </select>
              <p class="text-xs text-fg-faint mt-1">カレンダーの追加は今後対応予定です</p>
            </div>

            <button
              @click="handleDisconnect"
              :disabled="calendarStore.loading"
              class="text-sm text-danger hover:text-danger-strong disabled:opacity-50 transition-colors"
            >
              連携を解除
            </button>
            <p v-if="calendarStore.error" class="text-xs text-danger">
              {{ calendarStore.error }}
            </p>
          </div>
        </div>
      </section>
      -->

      <div
        v-show="activeSettingsTab === 'account'"
        class="space-y-6"
        data-testid="settings-account"
      >
        <ThemeSection />
        <!-- アカウント -->
        <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">アカウント</h2>
        </div>
        <div class="px-4 py-4 space-y-3">
          <div class="flex items-center gap-3">
            <img
              v-if="authStore.user?.photoURL"
              :src="authStore.user.photoURL"
              class="w-8 h-8 rounded-full"
              alt=""
            />
            <div>
              <p class="text-sm text-fg">{{ authStore.user?.displayName }}</p>
              <p class="text-xs text-fg-subtle">{{ authStore.user?.email }}</p>
            </div>
          </div>
          <button
            @click="authStore.logout()"
            class="text-sm text-fg-subtle hover:text-fg-secondary transition-colors"
          >
            ログアウト
          </button>
        </div>
        </section>

        <!-- 共有スペース -->
        <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">共有スペース</h2>
          <p class="text-xs text-fg-subtle mt-0.5">
            現在の space と、今後追加する家族共有の管理導線
          </p>
        </div>
        <div class="px-4 py-4 space-y-4">
          <div class="rounded-lg border border-line bg-surface-muted px-3 py-3">
            <div class="flex items-center justify-between gap-3">
              <div>
                <p class="text-xs text-fg-subtle">現在のスペース</p>
                <p class="text-sm font-medium text-fg">{{ currentSpaceName }}</p>
                <p
                  v-if="currentSpaceMeta && isSharedSpaceSelected"
                  class="text-xs text-fg-subtle mt-1"
                >
                  メンバー {{ currentSpaceMeta.memberCount }} 人
                </p>
              </div>
              <span class="px-2 py-1 rounded-full bg-accent-soft-strong text-accent-strong text-xs">
                {{ currentSpaceTypeLabel }}
              </span>
            </div>
          </div>

          <div v-if="canManageCurrentSpace" class="space-y-2 border-t border-line-subtle pt-3">
            <p class="text-xs text-fg-subtle">スペース名を変更</p>
            <input
              v-model="currentSpaceNameInput"
              type="text"
              placeholder="共有スペース名"
              class="w-full px-3 py-2 border border-line-strong rounded text-sm"
            />
            <button
              @click="handleUpdateSpaceName"
              :disabled="spaceNameSaving || !currentSpaceNameInput.trim()"
              class="w-full bg-inverse text-on-solid text-sm rounded-lg py-2 hover:bg-inverse-strong disabled:opacity-50"
            >
              {{ spaceNameSaving ? '更新中...' : 'スペース名を保存' }}
            </button>
          </div>

          <div class="space-y-2 border-t border-line-subtle pt-3">
            <div class="flex items-center justify-between gap-3">
              <p class="text-xs text-fg-subtle">現在のメンバー</p>
              <button
                v-if="isSharedSpaceSelected"
                @click="loadCurrentSpaceDetails"
                class="text-[11px] text-accent hover:text-accent-strong"
              >
                再読込
              </button>
            </div>
            <div
              v-if="!isSharedSpaceSelected"
              class="rounded-lg border border-line bg-surface-muted px-3 py-3 text-xs text-fg-subtle"
            >
              個人スペースではメンバー一覧はありません
            </div>
            <div
              v-else-if="membersLoading"
              class="rounded-lg border border-line bg-surface-muted px-3 py-3 text-xs text-fg-subtle"
            >
              メンバーを確認中...
            </div>
            <div
              v-else-if="currentSpaceMembers.length === 0"
              class="rounded-lg border border-line bg-surface-muted px-3 py-3 text-xs text-fg-subtle"
            >
              メンバー情報がありません
            </div>
            <div v-else class="space-y-2">
              <div
                v-for="member in currentSpaceMembers"
                :key="member.uid"
                class="rounded-lg border border-line px-3 py-3"
              >
                <div class="flex items-center justify-between gap-3">
                  <div class="min-w-0">
                    <p class="text-sm font-medium text-fg truncate">
                      {{ member.displayName || member.email || member.uid }}
                    </p>
                    <p class="text-xs text-fg-subtle truncate">{{ member.email || member.uid }}</p>
                  </div>
                  <div class="flex items-center gap-2 flex-shrink-0">
                    <span
                      class="px-2 py-1 rounded-full text-[10px]"
                      :class="member.role === 'owner'
                        ? 'bg-warning-soft-strong text-warning-strong'
                        : 'bg-surface-alt text-fg-muted'"
                    >
                      {{ member.role === 'owner' ? 'owner' : 'member' }}
                    </span>
                    <span
                      class="px-2 py-1 rounded-full text-[10px]"
                      :class="member.status === 'active'
                        ? 'bg-success-soft-strong text-success-strong'
                        : 'bg-surface-alt text-fg-muted'"
                    >
                      {{ member.status }}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="space-y-2 border-t border-line-subtle pt-3">
            <p class="text-xs text-fg-subtle">家族スペースを作成</p>
            <input
              v-model="familySpaceName"
              type="text"
              placeholder="家族スペース名"
              class="w-full px-3 py-2 border border-line-strong rounded text-sm"
            />
            <button
              @click="handleCreateFamilySpace"
              :disabled="familySpaceLoading"
              class="w-full bg-inverse text-on-solid text-sm rounded-lg py-2 hover:bg-inverse-strong disabled:opacity-50"
            >
              {{ familySpaceLoading ? '作成中...' : '家族スペースを作成' }}
            </button>
          </div>

        </div>
        </section>
      </div>

      <div
        v-show="activeSettingsTab === 'integrations'"
        class="space-y-6"
        data-testid="settings-integrations"
      >
        <div
          v-if="!spaceStore.useLegacyPath && spaceStore.currentSpaceId"
          data-testid="document-ocr-settings"
        >
          <Suspense>
            <DocumentOcrSettingsSection
              :space-id="spaceStore.currentSpaceId"
              :can-manage="canManageDocumentOcr"
            />
          </Suspense>
        </div>

        <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">Google Calendar連携</h2>
          <p class="text-xs text-fg-subtle mt-0.5">書類から確認した予定を家族のカレンダーへ登録します</p>
        </div>
        <div class="px-4 py-4 space-y-4">
          <div v-if="canManageCalendar" class="space-y-4">
            <ol class="list-decimal space-y-2 pl-5 text-xs leading-5 text-fg-muted">
              <li>
                <a
                  href="https://calendar.google.com/calendar/u/0/r/settings"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-accent underline"
                >Google Calendarの設定を開き</a>、左側の「マイカレンダーの設定」から家族カレンダーを選びます。
              </li>
              <li>
                左側の「共有する相手」を開き、「ユーザーやグループを追加」に次のサービスアカウントを入力します。
                権限は「予定の変更」を選び、「送信」を押します。
              </li>
              <li>左側の「カレンダーの統合」を開き、カレンダーIDをコピーして下へ貼り付けます。</li>
            </ol>

            <label class="block text-xs font-medium text-fg-muted">
              共有するサービスアカウント
              <input
                :value="calendarStore.serviceAccountEmail"
                type="text"
                readonly
                class="mt-1 w-full rounded-lg border border-line-strong bg-surface-muted px-3 py-2 text-sm"
                @focus="($event.target as HTMLInputElement).select()"
              />
            </label>
            <p v-if="!calendarStore.serviceAccountEmail" class="text-xs text-warning-strong">
              サービスアカウントを確認中です。表示されない場合はGoogle Calendar APIの有効化を確認してください。
            </p>

            <label class="block text-xs font-medium text-fg-muted">
              カレンダーID
              <input
                v-model="calendarIdInput"
                type="text"
                inputmode="text"
                autocomplete="off"
                placeholder="xxxxx@group.calendar.google.com"
                class="mt-1 w-full rounded-lg border border-line-strong px-3 py-2 text-sm"
              />
            </label>
            <div class="flex items-center gap-3">
              <button
                type="button"
                :disabled="calendarStore.loading || !calendarStore.serviceAccountEmail || !calendarIdInput.trim()"
                class="rounded-lg bg-inverse px-4 py-2 text-sm font-medium text-on-solid disabled:opacity-50"
                @click="handleSaveCalendarConfig"
              >{{ calendarStore.loading ? '確認中...' : '共有先を確認して保存' }}</button>
              <button
                v-if="calendarStore.configured"
                type="button"
                :disabled="calendarStore.loading"
                class="text-sm text-danger disabled:opacity-50"
                @click="handleClearCalendarConfig"
              >設定を解除</button>
            </div>
            <p v-if="calendarStore.configured" class="text-sm text-success-strong">
              登録先: {{ calendarStore.calendarName || calendarStore.calendarId }}
            </p>
            <div
              v-if="calendarStore.configured"
              class="space-y-3 rounded-lg border border-line bg-surface-muted px-3 py-3"
            >
              <label class="flex items-start gap-2 text-sm text-fg-secondary">
                <input
                  v-model="calendarStore.autoRegistrationEnabled"
                  type="checkbox"
                  class="mt-0.5 rounded border-line-strong"
                  @change="calendarAutomationSaved = false"
                />
                <span>
                  明確な予定を自動登録する
                  <span class="mt-1 block text-xs leading-5 text-fg-subtle">
                    年月日、予定内容、分類の信頼度が条件を満たす将来の予定だけを登録します。曖昧な候補は確認待ちのまま残します。
                  </span>
                </span>
              </label>

              <fieldset :disabled="!calendarStore.autoRegistrationEnabled" class="space-y-2 disabled:opacity-50">
                <legend class="text-xs font-medium text-fg-muted">自動登録する書類カテゴリ</legend>
                <div class="grid gap-2 sm:grid-cols-2">
                  <label
                    v-for="option in calendarAutoCategoryOptions"
                    :key="option.value"
                    class="flex items-center gap-2 text-xs text-fg-secondary"
                  >
                    <input
                      v-model="calendarStore.autoRegistrationCategories"
                      :value="option.value"
                      type="checkbox"
                      class="rounded border-line-strong"
                      @change="calendarAutomationSaved = false"
                    />
                    {{ option.label }}
                  </label>
                </div>
              </fieldset>

              <label class="block text-xs font-medium text-fg-muted">
                最低信頼度
                <select
                  v-model.number="calendarStore.autoRegistrationMinConfidence"
                  :disabled="!calendarStore.autoRegistrationEnabled"
                  class="mt-1 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm disabled:opacity-50"
                  @change="calendarAutomationSaved = false"
                >
                  <option :value="0.8">80%</option>
                  <option :value="0.85">85%</option>
                  <option :value="0.9">90%（推奨）</option>
                </select>
              </label>

              <button
                type="button"
                :disabled="calendarStore.loading || (calendarStore.autoRegistrationEnabled && calendarStore.autoRegistrationCategories.length === 0)"
                class="rounded-lg bg-inverse px-4 py-2 text-sm font-medium text-on-solid disabled:opacity-50"
                @click="handleSaveCalendarAutomationConfig"
              >{{ calendarStore.loading ? '保存中...' : '自動登録設定を保存' }}</button>
              <p v-if="calendarAutomationSaved" class="text-xs text-success-strong">自動登録設定を保存しました。</p>
            </div>
          </div>
          <div v-else>
            <template v-if="calendarStore.configured">
              <p class="text-sm text-fg-muted">
                登録先: {{ calendarStore.calendarName || calendarStore.calendarId }}
              </p>
              <p
                v-if="calendarStore.autoRegistrationEnabled"
                class="mt-1 text-xs text-success-strong"
              >明確な予定の自動登録が有効です。</p>
            </template>
            <p v-else class="text-sm text-fg-subtle">Google Calendar連携は家族スペースのownerが設定します。</p>
          </div>
          <p v-if="calendarStore.error" class="mt-2 text-xs text-danger">{{ calendarStore.error }}</p>
        </div>
        </section>
      </div>

      <div
        v-show="activeSettingsTab === 'notifications'"
        class="space-y-6"
        data-testid="settings-notifications"
      >
        <Suspense>
          <NewsPreferencesSection />
        </Suspense>

        <Suspense>
          <MobileNotificationSection />
        </Suspense>
      </div>

      <div
        v-show="activeSettingsTab === 'data'"
        class="space-y-6"
        data-testid="settings-data"
      >
        <SpaceRestoreSection
          v-if="spaceStore.currentSpaceId && !spaceStore.useLegacyPath && currentMembership?.role === 'owner' && currentMembership.status === 'active'"
          :key="spaceStore.currentSpaceId"
          :space-id="spaceStore.currentSpaceId"
          :active="activeSettingsTab === 'data'"
          :reload-scoped-data="reloadAfterRestore"
        />
        <!-- インポートとデータ更新 -->
        <section class="bg-surface rounded-lg border border-line overflow-hidden">
        <div class="px-4 py-3 border-b border-line-subtle">
          <h2 class="text-sm font-semibold text-fg-secondary">インポートとデータ更新</h2>
          <p class="text-xs text-fg-subtle mt-0.5">
            現在のスペースに対するインポート、バックアップ、削除、データ補完を実行します
          </p>
        </div>

        <div class="px-4 py-4 space-y-4">
          <div class="rounded-lg border border-line bg-surface-muted px-3 py-3 space-y-3">
            <div>
              <p class="text-xs text-fg-subtle">対象スペース</p>
              <p class="text-sm font-medium text-fg">{{ currentSpaceName }}</p>
            </div>

            <input
              ref="fileInput"
              type="file"
              accept=".json"
              class="hidden"
              @change="handleFileSelect"
            />
            <button
              @click="fileInput?.click()"
              :disabled="importing"
              class="w-full px-3 py-2 border-2 border-dashed border-line-strong rounded text-sm text-fg-muted hover:border-accent hover:text-accent disabled:opacity-50"
            >
              {{ selectedFile ? selectedFile.name : 'RTMエクスポートJSONを選択' }}
            </button>
            <ul class="list-disc list-inside space-y-1 text-sm text-fg-subtle">
              <li>大量のデータのインポートには時間がかかります</li>
              <li>リピートタスクは現在サポートしていません</li>
              <li>インポート中はブラウザを閉じないでください</li>
            </ul>

            <div v-if="importing && progress" class="space-y-2">
              <div class="flex items-center justify-between text-xs text-fg-subtle">
                <span>{{ progress.message }}</span>
                <span>{{ progressPercent }}%</span>
              </div>
              <div class="w-full bg-surface-strong rounded-full h-2">
                <div
                  class="bg-accent h-2 rounded-full transition-all duration-300"
                  :style="{ width: `${progressPercent}%` }"
                />
              </div>
            </div>

            <div v-if="importResult?.success" class="rounded-lg border border-success-line bg-success-soft px-3 py-3 text-sm text-success-strong">
              リスト {{ importResult.listsImported }} 件、タスク {{ importResult.tasksImported }} 件、タグ {{ importResult.tagsImported }} 件を取り込みました
            </div>

            <div v-if="clearResult?.success" class="rounded-lg border border-warning-line bg-warning-soft px-3 py-3 text-sm text-warning-strong">
              タスク {{ clearResult.tasksDeleted }} 件、リスト {{ clearResult.listsDeleted }} 件、タグ {{ clearResult.tagsDeleted }} 件を削除しました
            </div>

            <div v-if="maintenanceError" class="rounded-lg border border-danger-line bg-danger-soft px-3 py-3 text-sm text-danger-strong">
              {{ maintenanceError }}
            </div>

            <button
              @click="handleImport"
              :disabled="!selectedFile || importing || clearing || exporting || migrating"
              class="w-full bg-accent text-on-solid text-sm rounded-lg py-2 hover:bg-accent-hover disabled:opacity-50"
            >
              {{ importing ? 'インポート中...' : 'インポート開始' }}
            </button>

            <button
              @click="handleExport"
              :disabled="importing || clearing || exporting || migrating"
              class="w-full bg-success text-on-solid text-sm rounded-lg py-2 hover:bg-success-hover disabled:opacity-50"
            >
              {{ exporting ? 'エクスポート中...' : 'バックアップをダウンロード' }}
            </button>

            <button
              @click="handleClear"
              :disabled="importing || clearing || exporting || migrating"
              class="w-full bg-danger-soft-strong text-danger-strong text-sm rounded-lg py-2 hover:bg-danger-line disabled:opacity-50"
            >
              {{ clearing ? '削除中...' : 'このスペースのデータを削除' }}
            </button>
          </div>

          <div class="rounded-lg border border-line px-3 py-3 space-y-2">
            <p class="text-sm font-medium text-fg">データ更新</p>
            <p class="text-xs text-fg-subtle">
              現在のスペース内のタスクに `deleted: false` を補完し、リストの未完了件数も再計算します。
            </p>
            <p v-if="migrationMessage" class="text-xs text-fg-muted font-mono">
              {{ migrationMessage }}
            </p>
            <button
              @click="handleRunDataMigration"
              :disabled="importing || clearing || exporting || migrating"
              class="w-full bg-inverse text-on-solid text-sm rounded-lg py-2 hover:bg-inverse-strong disabled:opacity-50"
            >
              {{ migrating ? '更新中...' : 'データ更新を実行' }}
            </button>
          </div>
        </div>
        </section>
      </div>

    </div>
  </div>
</template>
