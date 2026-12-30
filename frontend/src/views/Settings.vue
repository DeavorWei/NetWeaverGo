<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="系统设置"
      description="管理全局执行参数、运行时热更新、拓扑采集命令与风险拦截策略"
    >
      <template #actions>
        <template v-if="activeTab === 'general'">
          <Badge v-if="hasGeneralChanges" variant="warning" size="sm">未保存更改</Badge>
          <Button variant="outline" :disabled="loading || saving" @click="resetSettings">
            <RotateCcw class="size-3.5" aria-hidden="true" />
            重置默认
          </Button>
          <Button variant="default" :disabled="loading" :loading="saving" @click="saveSettings">
            <Save v-if="!saving" class="size-3.5" aria-hidden="true" />
            保存设置
          </Button>
        </template>

        <template v-else-if="activeTab === 'runtime'">
          <Badge v-if="runtimePanelRef?.hasChanges" variant="warning" size="sm">未保存更改</Badge>
          <Button variant="outline" :disabled="runtimePanelRef?.saving" @click="runtimePanelRef?.reloadConfig()">
            <RefreshCw class="size-3.5" aria-hidden="true" />
            刷新
          </Button>
          <Button variant="outline" :disabled="runtimePanelRef?.saving" @click="runtimePanelRef?.openResetConfirm()">
            <RotateCcw class="size-3.5" aria-hidden="true" />
            重置默认
          </Button>
          <Button variant="default" :loading="runtimePanelRef?.saving" :disabled="!runtimePanelRef?.hasChanges" @click="runtimePanelRef?.saveConfig()">
            <Save v-if="!runtimePanelRef?.saving" class="size-3.5" aria-hidden="true" />
            保存配置
          </Button>
        </template>

        <template v-else-if="activeTab === 'topologyCmd'">
          <Badge v-if="topologyPanelRef?.isDirty" variant="warning" size="sm">未保存更改</Badge>
          <Button variant="outline" :disabled="topologyPanelRef?.loadingConfig" @click="topologyPanelRef?.refreshCurrentVendor()">
            <RefreshCw class="size-3.5" aria-hidden="true" />
            刷新
          </Button>
          <Button variant="outline" :disabled="!topologyPanelRef?.selectedVendor || topologyPanelRef?.loadingConfig || topologyPanelRef?.resetting" @click="topologyPanelRef?.resetVendor()">
            <RotateCcw class="size-3.5" aria-hidden="true" />
            {{ topologyPanelRef?.resetting ? '重置中...' : '重置默认' }}
          </Button>
          <Button variant="default" :loading="topologyPanelRef?.saving" :disabled="!topologyPanelRef?.canSave" @click="topologyPanelRef?.saveVendor()">
            <Save v-if="!topologyPanelRef?.saving" class="size-3.5" aria-hidden="true" />
            保存配置
          </Button>
        </template>

        <template v-else-if="activeTab === 'riskCmd'">
          <Badge v-if="riskPanelRef?.hasPolicyChanges" variant="warning" size="sm">未保存更改</Badge>
          <Button variant="outline" :loading="riskPanelRef?.loading" @click="riskPanelRef?.fetchRules()">
            <RefreshCw v-if="!riskPanelRef?.loading" class="size-3.5" aria-hidden="true" />
            刷新规则
          </Button>
          <Button variant="default" :loading="riskPanelRef?.savingPolicy" @click="riskPanelRef?.savePolicySettings()">
            <Save v-if="!riskPanelRef?.savingPolicy" class="size-3.5" aria-hidden="true" />
            保存门禁配置
          </Button>
        </template>
      </template>
    </PageHeader>

    <Tabs
      v-model="activeTab"
      variant="underline"
      class="shrink-0"
      :tabs="[
        { label: '常规设置', value: 'general' },
        { label: '运行时配置', value: 'runtime' },
        { label: '拓扑命令配置', value: 'topologyCmd' },
        { label: '风险命令拦截', value: 'riskCmd' }
      ]"
    />

    <div class="min-h-0 flex-1">
      <!-- 常规设置 -->
      <div v-show="activeTab === 'general'" class="scrollbar-custom h-full overflow-y-auto pt-0.5 pr-1 pb-2">
        <Card v-if="loading" class="flex min-h-[220px] items-center justify-center">
          <div class="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Loader2 class="size-5 animate-spin text-primary" aria-hidden="true" />
            <span>加载设置中...</span>
          </div>
        </Card>

        <div v-else class="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          <!-- 左列 -->
          <div class="flex flex-col gap-4">
            <Card>
              <template #header>
                <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <SlidersHorizontal class="size-4 text-primary" aria-hidden="true" />
                  执行与超时
                </h3>
              </template>
              <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <!-- 错误处理模式 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">错误处理模式 <HelpTip text="命令执行出错时的处理策略：挂起询问、跳过继续或终止执行。" /></label>
                  <Select
                    v-model="settings.errorMode"
                    class="w-full"
                    :options="[
                      { label: '挂起询问', value: 'pause' },
                      { label: '跳过继续', value: 'skip' },
                      { label: '终止执行', value: 'abort' }
                    ]"
                  />
                  <p class="text-xs leading-relaxed text-muted-foreground">
                    挂起询问期间设备会阻塞等待审批并占用并发槽；定时调度任务在无人值守时将自动采用非阻塞中止策略。
                  </p>
                </div>

                <!-- 挂起审批超时 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">挂起审批超时（秒） <HelpTip text="挂起询问模式下等待人工审批的最长时间（默认 300 秒），超时后该设备将自动中止。" /></label>
                  <Input v-model.number="settings.suspendTimeoutSec" type="number" min="10" max="3600" placeholder="300" />
                </div>

                <!-- 连接超时 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">连接超时 <HelpTip text="SSH/SFTP 连接阶段允许等待的最长时间，例如 10s。" /></label>
                  <Input v-model="settings.connectTimeout" placeholder="如: 10s" />
                </div>

                <!-- 命令超时 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">命令超时 <HelpTip text="单条命令执行允许持续的最长时间，例如 30s。" /></label>
                  <Input v-model="settings.commandTimeout" placeholder="如: 30s" />
                </div>
              </div>
            </Card>

            <Card>
              <template #header>
                <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Lock class="size-4 text-primary" aria-hidden="true" />
                  SSH 算法配置
                </h3>
              </template>
              <div class="space-y-4">
                <!-- 预设模式选择 -->
                <div class="space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">预设模式 <HelpTip :text="presetModeDescription || '选择 SSH 算法策略：安全优先、兼容模式或自定义。'" /></label>
                  <Select
                    v-model="settings.sshAlgorithms.presetMode"
                    class="w-full"
                    :options="[
                      { label: '安全优先', value: 'secure' },
                      { label: '兼容模式（推荐）', value: 'compatible' },
                      { label: '自定义', value: 'custom' }
                    ]"
                  />
                </div>

                <!-- 预设模式说明 -->
                <div class="rounded-lg border border-border/70 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed">
                  <p v-if="settings.sshAlgorithms.presetMode === 'secure'" class="text-success">
                    <span class="font-medium">安全优先：</span>仅使用现代安全算法（AEAD加密、椭圆曲线密钥交换、ED25519主机密钥），适用于新设备和追求最高安全性的场景。
                  </p>
                  <p v-else-if="settings.sshAlgorithms.presetMode === 'compatible'" class="text-accent">
                    <span class="font-medium">兼容模式：</span>包含老旧设备支持的算法（CBC加密、SHA1密钥交换、RSA/DSA主机密钥），兼容性最佳，推荐用于网络设备管理。
                  </p>
                  <p v-else class="text-warning">
                    <span class="font-medium">自定义：</span>手动指定所有算法配置，适用于特殊场景。请确保了解每个算法的安全性和兼容性影响。
                  </p>
                </div>

                <!-- 自定义算法配置（仅自定义模式时显示） -->
                <div v-if="settings.sshAlgorithms.presetMode === 'custom'" class="space-y-3">
                  <Alert variant="warning">
                    <p class="text-xs leading-relaxed">自定义算法配置可能导致连接失败或安全风险。不安全算法会被显式标注；历史算法会保留并标记。</p>
                  </Alert>

                  <div class="space-y-3 rounded-lg border border-border/70 bg-muted/30 p-3">
                    <div class="grid grid-cols-2 gap-2.5">
                      <div
                        v-for="section in algorithmSections"
                        :key="section.key"
                        class="min-w-0 rounded-md border border-border/70 bg-card px-2.5 py-2"
                      >
                        <div class="text-xs leading-tight text-text-secondary">
                          {{ section.label }}
                        </div>
                        <div class="mt-1 text-xs text-muted-foreground tabular-nums">
                          已选 {{ getSelectedCount(section.key) }} / {{ getAlgorithmOptions(section.key).length }}
                        </div>
                      </div>
                    </div>
                    <Button variant="outline" size="sm" @click="openCustomAlgorithmModal">
                      <SlidersHorizontal class="size-3.5" aria-hidden="true" />
                      打开算法选择窗口
                    </Button>
                  </div>
                </div>
              </div>
            </Card>
          </div>

          <!-- 右列 -->
          <div class="flex flex-col gap-4">
            <Card>
              <template #header>
                <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <Palette class="size-4 text-primary" aria-hidden="true" />
                  外观与存储
                </h3>
              </template>
              <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <!-- 系统主题 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">系统主题 <HelpTip text="选择系统外观的主题：浅色模式、深色模式或跟随系统主题。" /></label>
                  <Select
                    v-model="settings.theme"
                    class="w-full"
                    :options="[
                      { label: '浅色模式', value: 'light' },
                      { label: '深色模式', value: 'dark' },
                      { label: '跟随系统', value: 'system' }
                    ]"
                    @update:model-value="handleThemeChange"
                  />
                </div>

                <!-- 数据根目录 -->
                <div class="min-w-0 space-y-2">
                  <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">数据根目录 <HelpTip text="统一数据根目录，系统会在其下自动创建 db/logs/execution/backup 子目录。" /></label>
                  <Input v-model="settings.storageRoot" placeholder="如: ./netWeaverGoData" />
                </div>
              </div>
            </Card>

            <Card>
              <template #header>
                <h3 class="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <FileText class="size-4 text-info" aria-hidden="true" />
                  程序运行日志
                </h3>
              </template>
              <div class="space-y-4">
                <p class="text-xs leading-relaxed text-muted-foreground">
                  仅作用于程序运行日志（app.log、frontend.log 及 logfiles 历史归档），不包含任务执行的设备回显与业务信息日志。
                </p>

                <!-- 日志开关 -->
                <div class="space-y-2.5">
                  <div class="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5">
                    <div class="flex min-w-0 items-center gap-2">
                      <span class="text-sm font-medium text-foreground">启用 Debug 日志</span>
                      <HelpTip text="输出一般调试信息，适用于常规问题排查。" />
                      <Badge variant="info" size="sm">Debug</Badge>
                    </div>
                    <Switch v-model="settings.debug" />
                  </div>
                  <div class="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5">
                    <div class="flex min-w-0 items-center gap-2">
                      <span class="text-sm font-medium text-foreground">启用 Verbose 日志</span>
                      <HelpTip text="输出全量详细日志，包含底层通信数据，日志体积会显著增加。" />
                      <Badge variant="warning" size="sm">Verbose</Badge>
                    </div>
                    <Switch v-model="settings.verbose" @update:model-value="onVerboseChange" />
                  </div>
                </div>

                <!-- 历史日志保留与容量限制 -->
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div class="min-w-0 space-y-2">
                    <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                      日志保存周期（天）
                      <HelpTip text="历史归档日志的自动保留天数，超过后自动清理；填 0 表示永久保留（默认 30 天）。" />
                    </label>
                    <Input v-model.number="settings.logRetentionDays" type="number" min="0" max="3650" placeholder="30" />
                    <p class="text-xs leading-relaxed text-muted-foreground">
                      填 0 表示永久保留；程序启动、触发归档及保存设置时自动清理超期文件。
                    </p>
                  </div>
                  <div class="min-w-0 space-y-2">
                    <label class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                      历史日志总大小限制（MB）
                      <HelpTip text="logs/logfiles 目录所有历史归档日志的总容量上限，超限后按时间优先删除最旧文件；填 0 表示不限制（默认 200 MB）。" />
                    </label>
                    <Input v-model.number="settings.logMaxArchiveSizeMB" type="number" min="0" max="102400" placeholder="200" />
                    <p class="text-xs leading-relaxed text-muted-foreground">
                      单文件固定达到 10 MB 或重启时自动归档；填 0 表示不限制总大小。
                    </p>
                  </div>
                </div>

                <!-- 提示信息 -->
                <Alert variant="info">
                  <p class="text-xs leading-relaxed">
                    启用 Verbose 会自动同时启用 Debug。实时日志保存在 <code class="rounded bg-card px-1 py-0.5 font-mono text-foreground break-all">{{ settings.storageRoot || './netWeaverGoData' }}/logs/</code>（app.log / frontend.log），历史归档保存在 <code class="rounded bg-card px-1 py-0.5 font-mono text-foreground break-all">{{ settings.storageRoot || './netWeaverGoData' }}/logs/logfiles/</code>。
                  </p>
                </Alert>
              </div>
            </Card>
          </div>
        </div>
      </div>

      <!-- 运行时配置 -->
      <div v-show="activeTab === 'runtime'" class="scrollbar-custom h-full overflow-y-auto pt-0.5 pr-1 pb-2">
        <RuntimeConfigPanel ref="runtimePanelRef" hide-actions />
      </div>

      <!-- 拓扑命令配置 -->
      <div v-show="activeTab === 'topologyCmd'" class="h-full min-h-0">
        <TopologyCommandConfig ref="topologyPanelRef" hide-header />
      </div>

      <!-- 风险命令拦截 -->
      <div v-show="activeTab === 'riskCmd'" class="scrollbar-custom h-full overflow-y-auto pt-0.5 pr-1 pb-2">
        <RiskCommandPanel ref="riskPanelRef" hide-policy-actions />
      </div>
    </div>

    <Dialog
      v-model:open="showCustomAlgorithmModal"
      title="自定义 SSH 算法"
      description="按算法类别进行筛选与多选"
      size="xl"
      class="h-[86vh]"
      body-class="flex flex-col overflow-hidden"
    >
      <div class="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 md:grid-rows-2">
        <div
          v-for="section in algorithmSections"
          :key="section.key"
          class="flex min-h-0 flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3"
        >
          <div class="flex shrink-0 items-center justify-between gap-2">
            <label class="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              {{ section.label }}
              <HelpTip :text="section.help" />
            </label>
            <span class="font-mono text-[11px] text-muted-foreground tabular-nums">
              {{ getSelectedCount(section.key) }} / {{ getAlgorithmOptions(section.key).length }}
            </span>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            <Input
              v-model="sshAlgorithmSearch[section.key]"
              :placeholder="section.searchPlaceholder"
              clearable
              size="sm"
              class="min-w-0 flex-1"
            />
            <Button variant="ghost" size="sm" @click="selectAllAlgorithms(section.key)">
              全选
            </Button>
            <Button variant="ghost" size="sm" @click="clearAllAlgorithms(section.key)">
              清空
            </Button>
          </div>

          <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-card">
            <label
              v-for="option in getFilteredAlgorithmOptions(section.key)"
              :key="option.name"
              class="flex cursor-pointer items-center gap-2 border-b border-border/60 px-2.5 py-1.5 last:border-b-0 hover:bg-accent-bg/50"
            >
              <input
                type="checkbox"
                class="size-3.5 shrink-0 accent-primary"
                :checked="isAlgorithmSelected(section.key, option.name)"
                @change="toggleAlgorithm(section.key, option.name)"
              />
              <span class="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{{ option.name }}</span>
              <Badge
                size="sm"
                :variant="option.security === 'insecure' ? 'warning' : option.security === 'legacy' ? 'info' : 'success'"
              >
                {{ option.security === 'insecure' ? '不安全' : option.security === 'legacy' ? '历史' : '安全' }}
              </Badge>
            </label>

            <div v-if="getFilteredAlgorithmOptions(section.key).length === 0" class="p-4 text-center text-xs text-muted-foreground">
              未匹配到算法
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <Button variant="outline" @click="closeCustomAlgorithmModal">关闭</Button>
      </template>
    </Dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { SlidersHorizontal, Palette, FileText, Lock, RotateCcw, Save, RefreshCw, Loader2 } from '@lucide/vue'
import { SettingsAPI } from '../services/api'
import { useTheme } from '@/composables/useTheme'
import type { GlobalSettings as BackendSettings } from '../services/api'
import RuntimeConfigPanel from '../components/settings/RuntimeConfigPanel.vue'
import HelpTip from '../components/common/HelpTip.vue'
import TopologyCommandConfig from './TopologyCommandConfig.vue'
import RiskCommandPanel from '../components/settings/RiskCommandPanel.vue'
import { Alert, Badge, Button, Card, Dialog, Input, PageHeader, Select, Switch, Tabs } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import { getLogger } from '@/utils/logger'

const logger = getLogger()

type AlgorithmField = 'ciphers' | 'keyExchanges' | 'macs' | 'hostKeyAlgorithms'
type AlgorithmSecurity = 'secure' | 'insecure' | 'legacy'
type AlgorithmSource = 'supported' | 'insecure' | 'legacy'

interface SSHAlgorithmOption {
  name: string
  security: AlgorithmSecurity
  source: AlgorithmSource
}

// SSH 算法配置接口
interface SSHAlgorithmSettings {
  ciphers: string[]
  keyExchanges: string[]
  macs: string[]
  hostKeyAlgorithms: string[]
  presetMode: string
}

interface SSHAlgorithmOptions {
  ciphers: SSHAlgorithmOption[]
  keyExchanges: SSHAlgorithmOption[]
  macs: SSHAlgorithmOption[]
  hostKeyAlgorithms: SSHAlgorithmOption[]
}

interface AlgorithmSection {
  key: AlgorithmField
  label: string
  help: string
  searchPlaceholder: string
}

// 前端使用的设置接口（小写字段名，与后端绑定类保持一致）
interface GlobalSettings {
  connectTimeout: string
  commandTimeout: string
  storageRoot: string
  errorMode: string
  suspendTimeoutSec: number
  debug: boolean
  verbose: boolean
  logRetentionDays: number
  logMaxArchiveSizeMB: number
  theme: string
  sshAlgorithms: SSHAlgorithmSettings
}

const route = useRoute()
const VALID_SETTINGS_TABS = new Set(['general', 'runtime', 'topologyCmd', 'riskCmd'])
function resolveSettingsTab(tab: unknown): string {
  return typeof tab === 'string' && VALID_SETTINGS_TABS.has(tab) ? tab : 'general'
}

const loading = ref(true)
const saving = ref(false)
const activeTab = ref(resolveSettingsTab(route.query.tab))
const originalGeneralSnapshot = ref('')

const runtimePanelRef = ref<InstanceType<typeof RuntimeConfigPanel> | null>(null)
const topologyPanelRef = ref<InstanceType<typeof TopologyCommandConfig> | null>(null)
const riskPanelRef = ref<InstanceType<typeof RiskCommandPanel> | null>(null)

watch(
  () => route.query.tab,
  (tab) => {
    if (typeof tab === 'string' && VALID_SETTINGS_TABS.has(tab)) {
      activeTab.value = tab
    }
  }
)
const showCustomAlgorithmModal = ref(false)
const initialPresetMode = ref<string | null>(null)
const sshAlgorithmOptions = ref<SSHAlgorithmOptions>({
  ciphers: [],
  keyExchanges: [],
  macs: [],
  hostKeyAlgorithms: []
})
const sshAlgorithmSearch = ref<Record<AlgorithmField, string>>({
  ciphers: '',
  keyExchanges: '',
  macs: '',
  hostKeyAlgorithms: ''
})

const algorithmSections: AlgorithmSection[] = [
  {
    key: 'ciphers',
    label: '加密算法 (Ciphers)',
    help: 'SSH 会话加密算法，支持多选。',
    searchPlaceholder: '搜索加密算法...'
  },
  {
    key: 'keyExchanges',
    label: '密钥交换算法 (Key Exchanges)',
    help: 'SSH 密钥交换算法，支持多选。',
    searchPlaceholder: '搜索密钥交换算法...'
  },
  {
    key: 'macs',
    label: 'MAC 算法 (Message Authentication Codes)',
    help: 'SSH 消息认证码算法，支持多选。',
    searchPlaceholder: '搜索 MAC 算法...'
  },
  {
    key: 'hostKeyAlgorithms',
    label: '主机密钥算法 (Host Key Algorithms)',
    help: '主机密钥验证算法，支持多选。',
    searchPlaceholder: '搜索主机密钥算法...'
  }
]

// 默认 SSH 算法配置
const defaultSSHAlgorithms: SSHAlgorithmSettings = {
  ciphers: [],
  keyExchanges: [],
  macs: [],
  hostKeyAlgorithms: [],
  presetMode: 'compatible'
}

const settings = ref<GlobalSettings>({
  connectTimeout: '10s',
  commandTimeout: '30s',
  storageRoot: './netWeaverGoData',
  errorMode: 'pause',
  suspendTimeoutSec: 300,
  debug: false,
  verbose: false,
  logRetentionDays: 30,
  logMaxArchiveSizeMB: 200,
  theme: 'system',
  sshAlgorithms: { ...defaultSSHAlgorithms }
})

const defaultSettings: GlobalSettings = {
  connectTimeout: '10s',
  commandTimeout: '30s',
  storageRoot: './netWeaverGoData',
  errorMode: 'pause',
  suspendTimeoutSec: 300,
  debug: false,
  verbose: false,
  logRetentionDays: 30,
  logMaxArchiveSizeMB: 200,
  theme: 'system',
  sshAlgorithms: { ...defaultSSHAlgorithms }
}

const hasGeneralChanges = computed(() =>
  !loading.value &&
  originalGeneralSnapshot.value !== '' &&
  JSON.stringify(settings.value) !== originalGeneralSnapshot.value
)

function normalizeNonNegativeInt(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback
  const num = Number(val)
  if (!Number.isFinite(num) || num < 0) return fallback
  return Math.floor(num)
}

// 预设模式说明
const presetModeDescription = computed(() => {
  switch (settings.value.sshAlgorithms.presetMode) {
    case 'secure':
      return '仅使用现代安全算法，适用于新设备'
    case 'compatible':
      return '兼容老旧设备，推荐用于网络设备管理'
    case 'custom':
      return '手动指定算法配置'
    default:
      return ''
  }
})

const { setTheme, followSystemTheme } = useTheme()

function handleThemeChange(val: string | number) {
  const theme = String(val)
  if (theme === 'system') {
    followSystemTheme()
  } else {
    setTheme(theme)
  }
}

// Verbose 变更处理：启用 Verbose 时自动启用 Debug
function onVerboseChange() {
  if (settings.value.verbose) {
    settings.value.debug = true
  }
}

function normalizeAlgorithmOptions(raw: any): SSHAlgorithmOptions {
  const normalizeList = (list: any): SSHAlgorithmOption[] => {
    if (!Array.isArray(list)) return []
    return list
      .map(item => ({
        name: String(item?.name || ''),
        security: item?.security === 'insecure' ? 'insecure' : 'secure',
        source: item?.source === 'insecure' ? 'insecure' : 'supported'
      }) as SSHAlgorithmOption)
      .filter(item => item.name.length > 0)
  }

  return {
    ciphers: normalizeList(raw?.ciphers),
    keyExchanges: normalizeList(raw?.keyExchanges),
    macs: normalizeList(raw?.macs),
    hostKeyAlgorithms: normalizeList(raw?.hostKeyAlgorithms)
  }
}

async function loadSSHAlgorithmOptions() {
  try {
    const result = await SettingsAPI.getSSHAlgorithmOptions()
    sshAlgorithmOptions.value = normalizeAlgorithmOptions(result)
  } catch (err) {
    logger.error('加载 SSH 算法候选失败', 'Settings', err)
    showToast('加载 SSH 算法候选失败，将保留已有配置', 'error')
  }
}

function getAlgorithmOptions(field: AlgorithmField): SSHAlgorithmOption[] {
  const currentOptions = [...sshAlgorithmOptions.value[field]]
  const selected = settings.value.sshAlgorithms[field] || []
  const optionMap = new Map<string, SSHAlgorithmOption>()

  for (const option of currentOptions) {
    optionMap.set(option.name, option)
  }

  for (const name of selected) {
    if (!optionMap.has(name)) {
      optionMap.set(name, {
        name,
        security: 'legacy',
        source: 'legacy'
      })
    }
  }

  const rank: Record<AlgorithmSecurity, number> = {
    secure: 0,
    insecure: 1,
    legacy: 2
  }

  return Array.from(optionMap.values()).sort((a, b) => {
    if (a.security !== b.security) {
      return rank[a.security] - rank[b.security]
    }
    return a.name.localeCompare(b.name)
  })
}

function getFilteredAlgorithmOptions(field: AlgorithmField): SSHAlgorithmOption[] {
  const keyword = sshAlgorithmSearch.value[field].trim().toLowerCase()
  const options = getAlgorithmOptions(field)
  if (!keyword) return options
  return options.filter(option => option.name.toLowerCase().includes(keyword))
}

function isAlgorithmSelected(field: AlgorithmField, name: string): boolean {
  return settings.value.sshAlgorithms[field].includes(name)
}

function toggleAlgorithm(field: AlgorithmField, name: string) {
  const current = new Set(settings.value.sshAlgorithms[field])
  if (current.has(name)) {
    current.delete(name)
  } else {
    current.add(name)
  }
  settings.value.sshAlgorithms[field] = Array.from(current)
}

function selectAllAlgorithms(field: AlgorithmField) {
  settings.value.sshAlgorithms[field] = getAlgorithmOptions(field).map(item => item.name)
}

function clearAllAlgorithms(field: AlgorithmField) {
  settings.value.sshAlgorithms[field] = []
}

function getSelectedCount(field: AlgorithmField): number {
  return settings.value.sshAlgorithms[field].length
}

function openCustomAlgorithmModal() {
  showCustomAlgorithmModal.value = true
}

function closeCustomAlgorithmModal() {
  showCustomAlgorithmModal.value = false
}

function showToast(message: string, type: 'success' | 'error' = 'success') {
  if (type === 'success') {
    toast.success(message)
  } else {
    toast.error(message)
  }
}

async function loadSettings() {
  try {
    loading.value = true
    const result: BackendSettings | null = await SettingsAPI.loadSettings()
    if (result) {
      // 后端返回小写字段名，直接赋值给前端（现在统一使用小写）
      const rawResult = result as any
      const loadedPresetMode = rawResult.sshAlgorithms?.presetMode || 'compatible'
      // 保存初始值，用于判断是否是用户主动切换
      initialPresetMode.value = loadedPresetMode
      settings.value = {
        connectTimeout: result.connectTimeout || '10s',
        commandTimeout: result.commandTimeout || '30s',
        storageRoot: rawResult.storageRoot || './netWeaverGoData',
        errorMode: result.errorMode || 'pause',
        suspendTimeoutSec: Number(rawResult.suspendTimeoutSec) || 300,
        debug: rawResult.debug || false,
        verbose: rawResult.verbose || false,
        logRetentionDays: normalizeNonNegativeInt(rawResult.logRetentionDays, 30),
        logMaxArchiveSizeMB: normalizeNonNegativeInt(rawResult.logMaxArchiveSizeMB, 200),
        theme: rawResult.theme || 'system',
        sshAlgorithms: rawResult.sshAlgorithms || { ...defaultSSHAlgorithms }
      }
      originalGeneralSnapshot.value = JSON.stringify(settings.value)
      logger.configure({ minLevel: settings.value.debug || settings.value.verbose ? 'debug' : 'info' })
    }
  } catch (err) {
    logger.error('加载设置失败', 'Settings', err)
    showToast('加载设置失败', 'error')
  } finally {
    loading.value = false
  }
}

// 类型转换函数：仅将常规设置字段合并到已有后端设置上，避免覆盖 RiskCommandPanel 等其他设置项
function toBackendSettings(frontend: GlobalSettings, existing: BackendSettings | null): BackendSettings {
  return {
    ...(existing || {}),
    id: existing?.id || 1,
    connectTimeout: frontend.connectTimeout,
    commandTimeout: frontend.commandTimeout,
    storageRoot: frontend.storageRoot,
    errorMode: frontend.errorMode,
    suspendTimeoutSec: Math.max(10, Number(frontend.suspendTimeoutSec) || 300),
    debug: frontend.debug,
    verbose: frontend.verbose,
    logRetentionDays: normalizeNonNegativeInt(frontend.logRetentionDays, 30),
    logMaxArchiveSizeMB: normalizeNonNegativeInt(frontend.logMaxArchiveSizeMB, 200),
    theme: frontend.theme,
    sshAlgorithms: {
      presetMode: frontend.sshAlgorithms.presetMode,
      ciphers: [...frontend.sshAlgorithms.ciphers],
      keyExchanges: [...frontend.sshAlgorithms.keyExchanges],
      macs: [...frontend.sshAlgorithms.macs],
      hostKeyAlgorithms: [...frontend.sshAlgorithms.hostKeyAlgorithms]
    }
  } as unknown as BackendSettings
}

async function saveSettings() {
  try {
    saving.value = true
    const existing = await SettingsAPI.loadSettings()
    const backendSettings = toBackendSettings(settings.value, existing)
    await SettingsAPI.saveSettings(backendSettings)
    originalGeneralSnapshot.value = JSON.stringify(settings.value)
    const minLevel = settings.value.debug || settings.value.verbose ? 'debug' : 'info'
    logger.configure({ minLevel })
    logger.info(`保存应用设置成功: errorMode=${settings.value.errorMode}, debug=${settings.value.debug}, verbose=${settings.value.verbose}, logRetentionDays=${settings.value.logRetentionDays}, logMaxArchiveSizeMB=${settings.value.logMaxArchiveSizeMB}, theme=${settings.value.theme}`, 'Settings')
    showToast('设置已保存')
  } catch (err) {
    logger.error('保存设置失败', 'Settings', err)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    showToast(`保存设置失败: ${errorMessage}`, 'error')
  } finally {
    saving.value = false
  }
}

function resetSettings() {
  settings.value = {
    ...defaultSettings,
    sshAlgorithms: {
      ...defaultSettings.sshAlgorithms,
      ciphers: [...defaultSettings.sshAlgorithms.ciphers],
      keyExchanges: [...defaultSettings.sshAlgorithms.keyExchanges],
      macs: [...defaultSettings.sshAlgorithms.macs],
      hostKeyAlgorithms: [...defaultSettings.sshAlgorithms.hostKeyAlgorithms]
    }
  }
  // 重置仅更新表单草稿，不直接写回后端数据库，需由用户点击保存生效
  showToast('已重置为默认设置')
}

watch(
  () => settings.value.sshAlgorithms.presetMode,
  (newMode) => {
    // initialPresetMode.value 为 null 表示还没加载完成
    if (initialPresetMode.value === null) {
      return
    }
    // 如果新值和初始值相同，说明是数据恢复（页面加载），不弹窗
    if (newMode === initialPresetMode.value) {
      return
    }
    // 只有用户主动从其他模式切换到自定义时才弹窗
    if (newMode === 'custom') {
      openCustomAlgorithmModal()
      return
    }
    if (newMode !== 'custom') {
      closeCustomAlgorithmModal()
    }
  }
)

onMounted(() => {
  Promise.all([loadSettings(), loadSSHAlgorithmOptions()])
})
</script>
