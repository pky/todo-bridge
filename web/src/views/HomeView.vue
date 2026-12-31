<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useListsStore } from '@/stores/lists'
import { buildPersonalSpaceId, useSpaceStore } from '@/stores/space'
import { useTasksStore } from '@/stores/tasks'
import { useDocumentsStore } from '@/stores/documents'
import { useDocumentTaskLinksStore } from '@/stores/documentTaskLinks'
import { useCalendarStore } from '@/stores/calendar'
import { useRoute, useRouter } from 'vue-router'
import Sidebar from '@/components/Sidebar.vue'
import TaskList from '@/components/TaskList.vue'
import TaskDetail from '@/components/TaskDetail.vue'

const authStore = useAuthStore()
const listsStore = useListsStore()
const spaceStore = useSpaceStore()
const tasksStore = useTasksStore()
const documentsStore = useDocumentsStore()
const documentTaskLinksStore = useDocumentTaskLinksStore()
const calendarStore = useCalendarStore()
const router = useRouter()
const route = useRoute()
let reloadSequence = 0
let hiddenAt: number | null = null
const BACKGROUND_RELOAD_THRESHOLD_MS = 30 * 1000

// リスト選択が変更されたらタスクを再購読
// immediate: trueで初回ロード時も処理（リスナー登録の一元管理）
watch(
  () => listsStore.selectedListId,
  (newListId) => {
    if (newListId) {
      listsStore.selectSmartList(null) // スマートリスト選択を解除
      tasksStore.subscribeToList(newListId)
    }
  },
  { immediate: true }
)

// 検索入力（ローカルキャッシュから検索、サーバー読み込みなし）
function handleSearchInput(value: string) {
  tasksStore.setSearchQuery(value)
}

// モバイル用の状態管理
const isSidebarOpen = ref(false)
const isMobile = ref(false)
const desktopTaskListTarget = ref<HTMLElement | null>(null)
const mobileTaskListTarget = ref<HTMLElement | null>(null)
const taskListTarget = computed(() => isMobile.value || isDesktopDetailExpanded.value
  ? mobileTaskListTarget.value : desktopTaskListTarget.value)
const isSearchOpen = ref(false)

// 画面サイズの検出
function checkMobile() {
  isMobile.value = window.innerWidth < 768
  // デスクトップではサイドバーを閉じない
  if (!isMobile.value) {
    isSidebarOpen.value = false
  }
}

// タスク詳細がモバイルで開いているか
const isDetailOpen = computed(() => isMobile.value && tasksStore.selectedTaskId !== null)
// デスクトップでは、タスク選択時に一覧を閉じて詳細を広げる
const isDesktopDetailExpanded = ref(false)
const selectedTaskName = computed(() => tasksStore.selectedTask?.name ?? 'タスク一覧')

async function reloadHomeData(): Promise<boolean> {
  const userId = authStore.user?.uid
  const isCurrentUser = () => !!userId && authStore.user?.uid === userId && authStore.accessMode !== 'newsViewer'
  if (!isCurrentUser()) return false

  const currentSequence = ++reloadSequence
  listsStore.unsubscribe()
  tasksStore.unsubscribe()

  try {
    await listsStore.subscribe()
    if (currentSequence !== reloadSequence || !isCurrentUser()) return false
    tasksStore.subscribe()
    return true
  } catch (error) {
    if (currentSequence !== reloadSequence || !isCurrentUser()) return false
    console.error('[HomeView] Reload error:', error)
    return true
  }
}

async function applyRequestedNavigationTarget() {
  const target = typeof route.query.target === 'string' ? route.query.target : null
  if (target !== 'read-later' || !authStore.user) return

  const personalSpaceId = buildPersonalSpaceId(authStore.user.uid)
  if (!spaceStore.useLegacyPath && spaceStore.currentSpaceId !== personalSpaceId) {
    spaceStore.selectSpace(personalSpaceId)
    if (!await reloadHomeData()) return
  }

  const readLaterList = listsStore.lists.find((list) => list.name === 'あとで読む')
  const inboxList = listsStore.lists.find((list) => list.name === 'Inbox')

  listsStore.selectSmartList(null)

  if (readLaterList) {
    listsStore.selectList(readLaterList.id)
  } else if (inboxList) {
    listsStore.selectList(inboxList.id)
  }

  await router.replace({ name: 'home' })
}

async function handleVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now()
    return
  }

  if (!hiddenAt) return

  const hiddenDurationMs = Date.now() - hiddenAt
  hiddenAt = null

  if (hiddenDurationMs < BACKGROUND_RELOAD_THRESHOLD_MS) return
  if (!authStore.isAuthenticated || !spaceStore.initialized) return

  console.log('[HomeView] Resuming after background, rebuilding subscriptions', {
    hiddenDurationMs,
    currentSpaceId: spaceStore.currentSpaceId,
    selectedListId: listsStore.selectedListId,
  })
  await reloadHomeData()
}

onMounted(async () => {
  checkMobile()
  window.addEventListener('resize', checkMobile)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  if (!await reloadHomeData()) return
  documentsStore.subscribe()
  calendarStore.subscribe()
  await applyRequestedNavigationTarget()
})

onUnmounted(() => {
  window.removeEventListener('resize', checkMobile)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  reloadSequence++
  listsStore.unsubscribe()
  tasksStore.unsubscribe()
  documentsStore.unsubscribe()
  documentTaskLinksStore.unsubscribe()
  calendarStore.unsubscribe()
})

watch(
  () => tasksStore.selectedTaskId,
  (taskId) => {
    if (taskId === null) {
      isDesktopDetailExpanded.value = false
    }
  }
)

watch(
  () => tasksStore.committedSelectedTaskId,
  (taskId) => documentTaskLinksStore.subscribe(taskId),
  { immediate: true }
)

watch(
  () => [
    authStore.isAuthenticated,
    spaceStore.initialized,
    spaceStore.currentSpaceId,
    spaceStore.useLegacyPath,
  ],
  async ([isAuthenticated, initialized]) => {
    if (!isAuthenticated) {
      reloadSequence++
      listsStore.unsubscribe()
      tasksStore.unsubscribe()
      documentsStore.unsubscribe()
      documentTaskLinksStore.unsubscribe()
      calendarStore.unsubscribe()
      return
    }

    if (!initialized) return
    if (!await reloadHomeData()) return
    documentsStore.subscribe()
    calendarStore.subscribe()
    documentTaskLinksStore.subscribe(tasksStore.committedSelectedTaskId)
  }
)

watch(
  () => route.query.target,
  async (target) => {
    if (target !== 'read-later' || !authStore.isAuthenticated || !spaceStore.initialized) return
    await applyRequestedNavigationTarget()
  }
)

async function handleLogout() {
  reloadSequence++
  listsStore.unsubscribe()
  tasksStore.unsubscribe()
  await authStore.logout()
  router.push({ name: 'login' })
}

function toggleSidebar() {
  isSidebarOpen.value = !isSidebarOpen.value
}

function closeSidebar() {
  isSidebarOpen.value = false
}

function closeDetail() {
  tasksStore.selectTask(null)
}

function showTaskList() {
  isDesktopDetailExpanded.value = false
}

function expandTaskDetail() {
  isDesktopDetailExpanded.value = true
}
</script>

<template>
  <div class="h-screen w-full max-w-full bg-canvas flex flex-col overflow-hidden">
    <!-- Header -->
    <header class="bg-surface shadow flex-shrink-0 z-30">
      <div class="px-2 sm:px-4 py-2 sm:py-3 flex items-center justify-between">
        <div class="flex items-center gap-1 sm:gap-3">
          <!-- ハンバーガーメニュー（モバイルのみ） -->
          <button
            @click="toggleSidebar"
            class="md:hidden p-1.5 sm:p-2 -ml-1 sm:-ml-2 text-fg-muted hover:text-fg hover:bg-surface-alt rounded-lg"
            aria-label="メニュー"
          >
            <svg class="w-5 h-5 sm:w-6 sm:h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <div class="flex items-center gap-2">
            <img src="/icons/icon.svg" alt="TodoBridge" class="h-6 w-6 sm:h-8 sm:w-8" />
            <span class="text-sm font-medium tracking-tight text-fg-secondary sm:text-base">TodoBridge</span>
          </div>
          <!-- 検索バー -->
          <div class="relative hidden md:block">
            <svg class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-fg-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
            <input
              type="text"
              :value="tasksStore.searchQuery"
              @input="handleSearchInput(($event.target as HTMLInputElement).value)"
              placeholder="タスクを検索..."
              class="pl-9 pr-8 py-1.5 w-64 border border-line-strong rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-accent focus:border-transparent"
            />
            <button
              v-if="tasksStore.searchQuery"
              @click="tasksStore.clearSearch()"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-fg-faint hover:text-fg-muted"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
        <div class="flex items-center gap-1 sm:gap-4">
          <!-- モバイル検索ボタン -->
          <button
            @click="isSearchOpen = !isSearchOpen"
            class="md:hidden p-1.5 text-fg-muted hover:text-fg hover:bg-surface-alt rounded-lg"
            aria-label="検索"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
            </svg>
          </button>
          <router-link
            to="/documents"
            class="hidden md:inline text-fg-muted hover:text-accent text-sm"
          >
            書類
          </router-link>
          <router-link
            to="/notes"
            class="hidden md:inline text-fg-muted hover:text-accent text-sm"
          >
            ノート
          </router-link>
          <router-link
            to="/news"
            class="hidden md:inline text-fg-muted hover:text-accent text-sm"
          >
            ニュース
          </router-link>
          <router-link
            to="/settings"
            class="text-fg-muted hover:text-accent text-sm hidden md:inline"
          >
            設定
          </router-link>
          <div class="flex items-center gap-1 md:gap-2">
            <img
              v-if="authStore.user?.photoURL"
              :src="authStore.user.photoURL"
              alt="Profile"
              class="w-7 h-7 md:w-8 md:h-8 rounded-full"
            />
            <span class="text-fg-secondary hidden md:inline">アカウント</span>
          </div>
          <button
            @click="handleLogout"
            class="text-fg-muted hover:text-fg text-sm hidden md:inline"
          >
            ログアウト
          </button>
        </div>
      </div>
      <!-- モバイル検索バー -->
      <div
        v-if="isSearchOpen"
        class="md:hidden px-4 py-2 border-t border-line-subtle"
      >
        <div class="relative">
          <svg class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-fg-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          <input
            type="text"
            :value="tasksStore.searchQuery"
            @input="handleSearchInput(($event.target as HTMLInputElement).value)"
            placeholder="タスクを検索..."
            class="w-full pl-9 pr-8 py-2 border border-line-strong rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-accent focus:border-transparent"
            autofocus
          />
          <button
            v-if="tasksStore.searchQuery"
            @click="tasksStore.clearSearch()"
            class="absolute right-2 top-1/2 -translate-y-1/2 text-fg-faint hover:text-fg-muted"
          >
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>
    </header>

    <!-- Main Content -->
    <main class="flex-1 w-full max-w-full flex flex-col overflow-hidden relative">
      <!-- デスクトップ: 3カラムレイアウト -->
      <div class="hidden md:grid md:grid-cols-12 gap-4 flex-1 min-h-0 py-4 px-4">
        <!-- Sidebar: Lists -->
        <div class="md:col-span-3 lg:col-span-2 bg-surface rounded-lg shadow p-4 overflow-y-auto">
          <Sidebar />
        </div>

        <!-- Task List -->
        <div
          v-if="!isDesktopDetailExpanded"
          ref="desktopTaskListTarget"
          id="desktop-task-list"
          data-testid="desktop-task-list"
          class="md:col-span-4 lg:col-span-4 bg-surface rounded-lg shadow p-4 overflow-y-auto"
        />

        <!-- Task Detail -->
        <div
          class="bg-surface rounded-lg shadow p-4 overflow-y-auto"
          :class="isDesktopDetailExpanded ? 'md:col-span-9 lg:col-span-10' : 'md:col-span-5 lg:col-span-6'"
        >
          <button
            v-if="isDesktopDetailExpanded"
            class="mb-4 flex items-center gap-1 text-sm text-accent hover:text-accent-strong"
            aria-label="タスク一覧へ戻る"
            @click="showTaskList"
          >
            <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m15 19-7-7 7-7" />
            </svg>
            <span class="max-w-64 truncate">{{ selectedTaskName }}</span>
          </button>
          <TaskDetail @focus-detail="expandTaskDetail" />
        </div>
      </div>

      <!-- モバイル: シングルカラム -->
      <div class="md:hidden flex-1 flex flex-col min-h-0 overflow-x-hidden">
        <!-- タスクリスト（常に表示） -->
        <div ref="mobileTaskListTarget" id="mobile-task-list" class="flex-1 bg-surface m-2 sm:m-4 rounded-lg shadow p-3 sm:p-4 overflow-y-auto overflow-x-hidden" />
      </div>

      <!-- モバイル: サイドバーオーバーレイ -->
      <Transition name="fade">
        <div
          v-if="isSidebarOpen && isMobile"
          @click="closeSidebar"
          class="fixed inset-0 bg-scrim/50 z-40 md:hidden"
        />
      </Transition>
      <Transition name="slide-left">
        <div
          v-if="isSidebarOpen && isMobile"
          class="fixed inset-y-0 left-0 w-72 bg-surface shadow-xl z-50 md:hidden flex flex-col"
        >
          <div class="flex items-center justify-between p-4 border-b">
            <h2 class="font-semibold text-fg-secondary">リスト</h2>
            <button
              @click="closeSidebar"
              class="p-2 text-fg-faint hover:text-fg-muted rounded-lg"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div class="flex-1 overflow-y-auto p-4">
            <Sidebar @list-selected="closeSidebar" />
          </div>
          <div class="border-t border-line p-3 flex gap-2">
            <router-link
              to="/documents"
              class="flex-1 text-center text-xs text-fg-muted hover:text-accent py-2 px-1 rounded hover:bg-surface-hover"
              @click="closeSidebar"
            >
              書類
            </router-link>
            <router-link
              to="/notes"
              class="flex-1 text-center text-xs text-fg-muted hover:text-accent py-2 px-1 rounded hover:bg-surface-hover"
              @click="closeSidebar"
            >
              ノート
            </router-link>
            <router-link
              to="/news"
              class="flex-1 text-center text-xs text-fg-muted hover:text-accent py-2 px-1 rounded hover:bg-surface-hover"
              @click="closeSidebar"
            >
              ニュース
            </router-link>
            <router-link
              to="/settings"
              class="flex-1 text-center text-xs text-fg-muted hover:text-accent py-2 px-1 rounded hover:bg-surface-hover"
              @click="closeSidebar"
            >
              設定
            </router-link>
            <button
              @click="handleLogout"
              class="flex-1 text-center text-xs text-fg-muted hover:text-danger py-2 px-1 rounded hover:bg-surface-hover"
            >
              ログアウト
            </button>
          </div>
        </div>
      </Transition>

      <!-- モバイル: タスク詳細オーバーレイ -->
      <Transition name="slide-up">
        <div
          v-if="isDetailOpen"
          class="fixed inset-0 bg-surface z-40 md:hidden flex flex-col"
        >
          <div class="flex items-center justify-between p-4 border-b bg-surface">
            <button
              @click="closeDetail"
              class="flex items-center gap-2 text-accent hover:text-accent-strong"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
              </svg>
              <span>戻る</span>
            </button>
          </div>
          <div class="flex-1 overflow-y-auto p-4">
            <TaskDetail :show-header="false" />
          </div>
        </div>
      </Transition>
      <Teleport :to="taskListTarget || 'body'" :disabled="!taskListTarget">
        <TaskList />
      </Teleport>
    </main>
  </div>
</template>

<style scoped>
/* フェードアニメーション */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

/* 左からスライドイン */
.slide-left-enter-active,
.slide-left-leave-active {
  transition: transform 0.3s ease;
}
.slide-left-enter-from,
.slide-left-leave-to {
  transform: translateX(-100%);
}

/* 下からスライドアップ */
.slide-up-enter-active,
.slide-up-leave-active {
  transition: transform 0.3s ease;
}
.slide-up-enter-from,
.slide-up-leave-to {
  transform: translateY(100%);
}
</style>
