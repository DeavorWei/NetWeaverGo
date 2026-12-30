import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './styles/index.css'
import App from './App.vue'
import router from './router'

// ==================== 日志系统初始化 ====================
import { configureLogger, setupGlobalErrorCapture, getLogger } from './utils/logger'

// 配置日志系统
configureLogger({
  enableBackendLog: true,
  enableConsole: import.meta.env.DEV, // 开发环境启用控制台输出
  captureGlobalErrors: true,
})

// 设置全局错误捕获 (window.onerror, unhandledrejection)
setupGlobalErrorCapture()

// ==================== Vue 应用初始化 ====================
const app = createApp(App)
app.use(createPinia())

// 全局错误处理器 - 捕获 Vue 组件渲染错误，并记录到日志系统（DEV 与 PROD 统一）
app.config.errorHandler = (err, instance, info) => {
  const componentName =
    instance?.$options?.name ||
    (instance?.$options as { __name?: string } | undefined)?.__name ||
    'Anonymous'
  const msg = err instanceof Error ? err.message : String(err)
  getLogger().error(
    `[component=${componentName}] [hook=${String(info)}] ${msg}`,
    'Vue',
    err,
  )
}

// 全局警告处理器（仅在开发环境）
if (import.meta.env.DEV) {
  app.config.warnHandler = (msg, _instance, trace) => {
    getLogger().warn(trace ? `${msg}\n${trace}` : msg, 'Vue')
  }
}

app.use(router)
app.mount('#app')

// 应用启动完成日志
getLogger().info('Vue application mounted successfully', 'App')
