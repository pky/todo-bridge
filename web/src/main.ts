import { createApp } from 'vue'
import { createPinia } from 'pinia'
import router from './router'
import App from './App.vue'
import './style.css'
import { initTheme } from './composables/useTheme'
import { watchFirestoreCacheErrors } from './services/firestoreCacheHealth'

initTheme()

const app = createApp(App)
app.onUnmount(watchFirestoreCacheErrors(window))

app.use(createPinia())
app.use(router)

app.mount('#app')
