<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Dialogs } from '@wailsio/runtime'
import { FolderOpen } from '@lucide/vue'
import { Button, Checkbox, Input, PageHeader, Select } from '@/shared/components/ui'
import { onDesktopEvent, type DesktopEventMap } from '@/shared/api/events'
import { toast } from '@/shared/composables/useToast'
import { getLogger } from '@/utils/logger'
import * as FileServerService from '@/bindings/github.com/NetWeaverGo/core/internal/ui/fileserverservice'
import { FileServerConfig } from '@/bindings/github.com/NetWeaverGo/core/internal/models/models'

const logger = getLogger()

interface LogEvent {
  timestamp: number
  level: string
  protocol: string
  clientIp: string
  action: string
  message: string
  file?: string
}

const activeProtocol = ref<string>('sftp')
const configs = ref<Record<string, FileServerConfig>>({})
const runningStatus = ref<Record<string, boolean>>({ sftp: false, ftp: false, tftp: false, http: false })
const logs = ref<LogEvent[]>([])
const maxLogs = 1000
const autoScroll = ref(true)
const logsContainer = ref<HTMLElement | null>(null)

function getDefaultConfig(protocol: string): FileServerConfig {
  const cfg = new FileServerConfig({
    protocol,
    enabled: false,
    port: 2121,
    homeDir: '',
    username: 'huawei',
    password: 'Huawei@5tgb',
    allowGet: true,
    allowPut: true,
    allowDel: true,
    allowRename: true,
  })
  if (protocol === 'sftp') cfg.port = 2222
  if (protocol === 'tftp') { cfg.port = 6969; cfg.username = ''; cfg.password = '' }
  if (protocol === 'http') { cfg.port = 8080; cfg.allowRename = false }
  return cfg
}

async function initConfigs() {
  for (const p of ['sftp', 'ftp', 'tftp', 'http']) {
    configs.value[p] = getDefaultConfig(p)
  }
  await fillDefaultHomeDirForAll()
}

async function fillDefaultHomeDirForAll() {
  try {
    const defaultDir = await FileServerService.GetDefaultHomeDir()
    for (const p of ['sftp', 'ftp', 'tftp', 'http']) {
      if (configs.value[p] && !configs.value[p].homeDir) {
        configs.value[p].homeDir = defaultDir
      }
    }
  } catch (err) {
    logger.warn('获取默认根目录失败', 'FileServers', err)
  }
}

async function selectHomeDir() {
  if (isRunning.value) return
  try {
    const result = await Dialogs.OpenFile({
      CanChooseDirectories: true,
      CanChooseFiles: false,
      CanCreateDirectories: true,
      Title: '选择文件服务器根目录',
      ButtonText: '选择',
      Directory: currentConfig.value?.homeDir || '',
    })
    if (result && typeof result === 'string' && result !== '') {
      currentConfig.value!.homeDir = result
    }
  } catch (err) {
    logger.warn('选择目录失败', 'FileServers', err)
  }
}

const currentConfig = computed(() => configs.value[activeProtocol.value])
const isRunning = computed(() => runningStatus.value[activeProtocol.value])
const isFTP = computed(() => activeProtocol.value === 'ftp')
const isHTTP = computed(() => activeProtocol.value === 'http')
const httpAuthEnabled = ref(false)

const httpAuthOptions = [
  { label: '无认证', value: 'none' },
  { label: '基本认证', value: 'basic' },
]

function syncHttpAuthEnabled() {
  const cfg = configs.value.http
  httpAuthEnabled.value = Boolean(cfg && (cfg.username || cfg.password))
}

const protocols = [
  { key: 'sftp', label: 'SFTP' },
  { key: 'ftp', label: 'FTP' },
  { key: 'tftp', label: 'TFTP' },
  { key: 'http', label: 'HTTP' },
]

async function loadConfigAndStatus() {
  for (const p of ['sftp', 'ftp', 'tftp', 'http']) {
    try {
      const cfg = await FileServerService.GetServerConfig(p)
      if (cfg) {
        configs.value[p] = cfg
        if (!cfg.homeDir || cfg.homeDir === '') {
          try {
            const defaultDir = await FileServerService.GetDefaultHomeDir()
            if (configs.value[p]) {
              configs.value[p].homeDir = defaultDir
            }
          } catch (err) { logger.warn('获取默认目录失败', 'FileServers', err) }
        }
      }
    } catch (err) { logger.warn(`加载 ${p} 配置失败`, 'FileServers', err) }
    try {
      runningStatus.value[p] = await FileServerService.GetServerStatus(p)
    } catch (err) { logger.warn(`获取 ${p} 状态失败`, 'FileServers', err) }
  }
  syncHttpAuthEnabled()
}

async function saveConfig() {
  if (!currentConfig.value) return
  try {
    await FileServerService.SaveServerConfig(currentConfig.value)
    logger.info(`保存文件服务器配置: protocol=${activeProtocol.value}, port=${currentConfig.value.port}`, 'FileServers')
    toast.success('配置已保存')
  } catch (err) {
    logger.error(`保存文件服务器配置失败: protocol=${activeProtocol.value}`, 'FileServers', err)
    toast.error('保存配置失败')
  }
}

async function toggleServer() {
  if (!currentConfig.value) return
  const start = !isRunning.value
  try {
    if (start) {
      await FileServerService.SaveServerConfig(currentConfig.value)
    }
    await FileServerService.ToggleServer(activeProtocol.value, start)
    runningStatus.value[activeProtocol.value] = start

    if (start) {
      const cfg = await FileServerService.GetServerConfig(activeProtocol.value)
      if (cfg) {
        configs.value[activeProtocol.value] = cfg
        if (activeProtocol.value === 'http') {
          syncHttpAuthEnabled()
        }
      }
    }

    logger.info(`${activeProtocol.value.toUpperCase()} 文件服务器已${start ? '启动' : '停止'}: port=${currentConfig.value.port}`, 'FileServers')
    toast.success(start ? `${activeProtocol.value.toUpperCase()} 服务器已启动` : `${activeProtocol.value.toUpperCase()} 服务器已停止`)
  } catch (error) {
    logger.error(`切换文件服务器状态失败: protocol=${activeProtocol.value}, start=${start}`, 'FileServers', error)
    toast.error(`操作失败: ${error}`)
  }
}

async function disconnectAll() {
  try {
    await FileServerService.DisconnectAll(activeProtocol.value)
    logger.info(`已断开 ${activeProtocol.value.toUpperCase()} 文件服务器所有连接`, 'FileServers')
    toast.success('所有连接已断开')
  } catch (err) {
    logger.error(`断开 ${activeProtocol.value.toUpperCase()} 文件服务器连接失败`, 'FileServers', err)
    toast.error('断开连接失败')
  }
}

const enableAuth = computed<boolean>({
  get: () => isHTTP.value && httpAuthEnabled.value,
  set: (val: boolean) => {
    if (!isHTTP.value || !currentConfig.value) return
    httpAuthEnabled.value = val
    if (val) {
      if (!currentConfig.value.username && !currentConfig.value.password) {
        currentConfig.value.username = 'huawei'
        currentConfig.value.password = 'Huawei@5tgb'
      }
    } else {
      currentConfig.value.username = ''
      currentConfig.value.password = ''
    }
  },
})

const httpAuthMode = computed<string>({
  get: () => (enableAuth.value ? 'basic' : 'none'),
  set: (val: string) => {
    enableAuth.value = val === 'basic'
  },
})

function clearLogs() { logs.value = [] }

function handleLogBatch(batch: DesktopEventMap['fileserver:log-batch']) {
  const entries = batch?.entries
  if (!entries || entries.length === 0) return

  const nextLogs: LogEvent[] = entries.map((entry) => ({
    timestamp: entry.timestamp || Date.now(),
    level: entry.level || 'info',
    protocol: entry.protocol || '',
    clientIp: entry.clientIp || '',
    action: entry.action || '',
    message: entry.message || '',
    file: entry.file,
  }))

  logs.value.push(...nextLogs)
  if (logs.value.length > maxLogs) {
    logs.value.splice(0, logs.value.length - maxLogs)
  }
  if (autoScroll.value && logsContainer.value) {
    setTimeout(() => { logsContainer.value?.scrollTo({ top: logsContainer.value?.scrollHeight || 0, behavior: 'smooth' }) }, 50)
  }
}

function getLevelClass(level: string): string {
  const m: Record<string, string> = { info: 'text-info', warn: 'text-warning', error: 'text-error', success: 'text-success' }
  return m[level] || 'text-text-muted'
}

function getActionClass(action: string): string {
  const m: Record<string, string> = { CONNECT: 'text-info', DISCONNECT: 'text-text-muted', UPLOAD: 'text-success', DOWNLOAD: 'text-accent', DELETE: 'text-error', ERROR: 'text-error', BROWSE: 'text-warning' }
  return m[action] || 'text-text-muted'
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
}

let unlistenLogBatch: (() => void) | null = null
let isUnmounted = false

onMounted(async () => {
  initConfigs()
  await loadConfigAndStatus()
  if (isUnmounted) return
  unlistenLogBatch = onDesktopEvent('fileserver:log-batch', (batch) => {
    handleLogBatch(batch)
  })
})

onUnmounted(() => {
  isUnmounted = true
  unlistenLogBatch?.()
  unlistenLogBatch = null
})
</script>

<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="文件服务器"
      description="本地 SFTP / FTP / TFTP / HTTP 服务配置与实时传输日志"
    >
      <template #actions>
        <span class="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-xs text-text-secondary">
          <span class="size-1.5 rounded-full" :class="isRunning ? 'bg-success' : 'bg-text-muted/60'" aria-hidden="true" />
          {{ isRunning ? '运行中' : '已停止' }} · 端口 <span class="font-mono tabular-nums">{{ currentConfig?.port || 0 }}</span>
        </span>
      </template>
    </PageHeader>

    <!-- 控制面板 -->
    <div class="shrink-0 rounded-xl border border-border bg-card p-5 shadow-card">
      <!-- 协议切换 -->
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div
          class="inline-flex h-8 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
          role="group"
          aria-label="文件服务协议"
        >
          <button
            v-for="p in protocols"
            :key="p.key"
            type="button"
            :aria-pressed="activeProtocol === p.key"
            class="inline-flex h-full items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors"
            :class="activeProtocol === p.key ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
            @click="activeProtocol = p.key"
          >
            <span v-if="runningStatus[p.key]" class="size-1.5 rounded-full bg-success" aria-hidden="true" />
            {{ p.label }}
          </button>
        </div>
      </div>

      <!-- 配置表单 -->
      <div v-if="currentConfig" class="mb-4 grid grid-cols-1 gap-3 md:grid-cols-12">
        <div class="space-y-1.5" :class="activeProtocol === 'tftp' ? 'md:col-span-3' : 'md:col-span-2'">
          <label class="text-xs font-medium text-text-secondary">监听端口</label>
          <Input
            v-model.number="currentConfig.port"
            type="number"
            class="font-mono tabular-nums"
            :disabled="isRunning"
          />
        </div>

        <div v-if="isHTTP" class="space-y-1.5 md:col-span-2">
          <label class="text-xs font-medium text-text-secondary">基本认证</label>
          <Select
            v-model="httpAuthMode"
            :options="httpAuthOptions"
            :disabled="isRunning"
          />
        </div>

        <div v-if="activeProtocol !== 'tftp' && (!isHTTP || enableAuth)" class="space-y-1.5 md:col-span-2">
          <label class="text-xs font-medium text-text-secondary">用户名</label>
          <Input
            v-model="currentConfig.username"
            :disabled="isRunning || (isHTTP && !enableAuth)"
          />
        </div>

        <div v-if="activeProtocol !== 'tftp' && (!isHTTP || enableAuth)" class="space-y-1.5 md:col-span-2">
          <label class="text-xs font-medium text-text-secondary">密码</label>
          <Input
            v-model="currentConfig.password"
            type="password"
            show-password
            :disabled="isRunning || (isHTTP && !enableAuth)"
          />
        </div>

        <div
          class="space-y-1.5"
          :class="activeProtocol === 'tftp' ? 'md:col-span-9' : isHTTP ? (enableAuth ? 'md:col-span-4' : 'md:col-span-8') : 'md:col-span-6'"
        >
          <label class="text-xs font-medium text-text-secondary">根目录</label>
          <div class="flex gap-2">
            <Input
              v-model="currentConfig.homeDir"
              class="min-w-0 flex-1 font-mono text-xs"
              :disabled="isRunning"
              placeholder="文件服务根目录"
            />
            <Button variant="outline" :disabled="isRunning" title="浏览目录" @click="selectHomeDir">
              <FolderOpen class="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>

      <!-- FTP 权限控制 -->
      <div v-if="isFTP && currentConfig" class="mb-4 flex flex-wrap gap-5">
        <Checkbox v-model="currentConfig.allowGet" :disabled="isRunning" label="允许下载 (GET)" />
        <Checkbox v-model="currentConfig.allowPut" :disabled="isRunning" label="允许上传 (PUT)" />
        <Checkbox v-model="currentConfig.allowDel" :disabled="isRunning" label="允许删除 (DEL)" />
        <Checkbox v-model="currentConfig.allowRename" :disabled="isRunning" label="允许重命名 (RENAME)" />
      </div>

      <!-- HTTP 权限控制 -->
      <div v-if="isHTTP && currentConfig" class="mb-4 flex flex-wrap gap-5">
        <Checkbox v-model="currentConfig.allowGet" :disabled="isRunning" label="允许 GET（下载/浏览）" />
        <Checkbox v-model="currentConfig.allowPut" :disabled="isRunning" label="允许 PUT/POST（上传）" />
        <Checkbox v-model="currentConfig.allowDel" :disabled="isRunning" label="允许 DELETE（删除）" />
      </div>

      <!-- 操作按钮 -->
      <div class="flex flex-wrap items-center gap-2">
        <Button :variant="isRunning ? 'destructive' : 'default'" @click="toggleServer">
          {{ isRunning ? '停止服务' : '启动服务' }}
        </Button>
        <Button variant="outline" :disabled="isRunning" @click="saveConfig">
          保存配置
        </Button>
        <Button variant="outline" :disabled="!isRunning" @click="disconnectAll">
          断开所有连接
        </Button>
      </div>
    </div>

    <!-- 日志面板 -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
        <span class="text-sm font-semibold text-foreground">服务日志</span>
        <div class="flex items-center gap-3">
          <Checkbox v-model="autoScroll" label="自动滚动" />
          <Button variant="ghost" size="sm" @click="clearLogs">清除日志</Button>
        </div>
      </div>
      <div ref="logsContainer" class="scrollbar-custom flex-1 overflow-auto bg-terminal-bg p-3 font-mono text-xs text-terminal-text">
        <div v-if="logs.length === 0" class="py-10 text-center text-text-muted">暂无日志记录</div>
        <div v-for="(log, index) in logs" :key="index" class="flex gap-2 rounded px-2 py-1 transition-colors hover:bg-bg-hover/30">
          <span class="text-text-muted tabular-nums">{{ formatTime(log.timestamp) }}</span>
          <span :class="getLevelClass(log.level)">[{{ log.level.toUpperCase() }}]</span>
          <span class="text-accent">[{{ log.protocol.toUpperCase() }}]</span>
          <span v-if="log.clientIp" class="text-warning">{{ log.clientIp }}</span>
          <span :class="getActionClass(log.action)">{{ log.action }}</span>
          <span class="text-terminal-text">{{ log.message }}</span>
          <span v-if="log.file" class="text-info">{{ log.file }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
