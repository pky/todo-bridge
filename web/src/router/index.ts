import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore } from '@/stores/auth'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { requiresGuest: true },
    },
    {
      path: '/',
      name: 'home',
      component: () => import('@/views/HomeView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/import',
      name: 'import',
      component: () => import('@/views/SettingsView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/SettingsView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/documents',
      name: 'documents',
      component: () => import('@/views/DocumentsView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/notes',
      name: 'notes',
      component: () => import('@/views/NotesView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/notes/:noteId',
      name: 'note',
      component: () => import('@/views/NotesView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/news',
      name: 'news',
      component: () => import('@/views/NewsHubView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/news/ai',
      name: 'news-ai',
      component: () => import('@/views/NewsView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/news/mobile',
      name: 'news-mobile',
      component: () => import('@/views/NewsView.vue'),
      meta: { requiresAuth: true },
    },
  ],
})

router.beforeEach(async (to, _from, next) => {
  const authStore = useAuthStore()

  // 認証状態の初期化を待つ
  if (authStore.loading) {
    await authStore.initAuth()
  }

  const isAuthenticated = authStore.isAuthenticated

  if (to.meta.requiresAuth && !isAuthenticated) {
    next({ name: 'login' })
  } else if (to.meta.requiresAuth && authStore.accessMode === 'newsViewer' && to.name !== 'news-ai') {
    next({ name: 'news-ai' })
  } else if (to.meta.requiresGuest && isAuthenticated) {
    next({ name: authStore.accessMode === 'newsViewer' ? 'news-ai' : 'home' })
  } else {
    if (isAuthenticated && authStore.accessMode !== 'newsViewer') {
      // ホームにログインした場合も、前回の未保存の下書きを再送する。
      void import('@/stores/notes')
        .then(({ useNotesStore }) => useNotesStore())
        .catch(() => console.warn('ノートの下書き復旧を開始できませんでした'))
    }
    next()
  }
})

export default router
