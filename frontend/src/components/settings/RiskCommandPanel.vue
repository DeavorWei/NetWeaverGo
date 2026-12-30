<template>
  <div class="w-full space-y-4">
    <Card>
      <template #header>
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <ShieldAlert class="size-4 text-destructive" aria-hidden="true" />
            <h3 class="text-sm font-semibold text-foreground">高危风险命令拦截体系</h3>
          </div>
          <div v-if="!props.hidePolicyActions" class="flex items-center gap-2">
            <Button variant="outline" size="sm" :loading="loading" @click="fetchRules">
              <RefreshCw class="size-3.5" aria-hidden="true" />
              刷新规则
            </Button>
            <Button variant="default" size="sm" :loading="savingPolicy" @click="savePolicySettings">
              保存门禁配置
            </Button>
          </div>
        </div>
      </template>
      <p class="text-xs leading-relaxed text-muted-foreground">
        命令下发前会由执行引擎（StreamEngine）进行实时安全校验，防止格式化、清空启动配置、核心进程意外删除等灾难性故障。
      </p>

      <!-- 灰度策略与安全开关配置区 -->
      <div class="mt-4 grid grid-cols-1 gap-4 rounded-lg border border-border/70 bg-muted/30 p-3.5 md:grid-cols-3 lg:grid-cols-5">
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">拦截灰度模式</label>
          <Select
            v-model="policySettings.riskCommandMode"
            :options="riskModeOptions"
            size="sm"
          />
        </div>
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">交互确认策略 [Y/N]</label>
          <Select
            v-model="policySettings.confirmPolicy"
            :options="confirmPolicyOptions"
            size="sm"
          />
        </div>
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">解析引擎灰度模式</label>
          <Select
            v-model="policySettings.parserEngineMode"
            :options="parserModeOptions"
            size="sm"
          />
        </div>
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">单设备命令缓存</label>
          <div class="flex h-7 items-center gap-2">
            <Switch v-model="policySettings.commandCacheEnabled" />
            <span class="text-xs text-muted-foreground">命中复用回显</span>
          </div>
        </div>
        <div>
          <label class="mb-1.5 block text-xs font-medium text-muted-foreground">单命令内存防爆上限</label>
          <div class="flex items-center gap-1.5">
            <Input
              v-model="policySettings.rawBufferLimitMB"
              type="number"
              min="1"
              max="64"
              size="sm"
            />
            <span class="text-xs text-muted-foreground">MB</span>
          </div>
        </div>
      </div>

      <div class="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
        <div class="rounded-lg border border-destructive/20 bg-error-bg p-2.5 text-xs">
          <span class="font-bold text-destructive">阻断 (Block)：</span>
          <span class="text-muted-foreground">拒绝物理下发并降为单命令失败，不终止整机 Run，遵循 ContinueOnCmdError。</span>
        </div>
        <div class="rounded-lg border border-warning/20 bg-warning-bg p-2.5 text-xs">
          <span class="font-bold text-warning">确认 (Confirm)：</span>
          <span class="text-muted-foreground">挂起任务触发工程师人工审批，如重启设备、关闭接口、删除核心协议。</span>
        </div>
        <div class="rounded-lg border border-info/20 bg-info-bg p-2.5 text-xs">
          <span class="font-bold text-info">告警 (Warn)：</span>
          <span class="text-muted-foreground">输出高危审计警告日志后放行，如全局调试 (debugging) 等。</span>
        </div>
      </div>
    </Card>

    <!-- 规则表格 -->
    <Card>
      <template #header>
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <h4 class="text-sm font-semibold text-foreground">风险命令规则清单</h4>
            <Badge variant="secondary" size="sm" class="font-mono tabular-nums">{{ rules.length }}</Badge>
          </div>
          <div class="flex items-center gap-2">
            <Button size="sm" @click="openCreateDialog">
              <Plus class="size-3.5" aria-hidden="true" />
              新建规则
            </Button>
            <Button variant="outline" size="sm" :loading="resetting" @click="confirmResetOpen = true">
              <RotateCcw class="size-3.5" aria-hidden="true" />
              重置内置
            </Button>
          </div>
        </div>
      </template>

      <div class="relative overflow-x-auto rounded-lg border border-border">
        <div
          v-if="loading"
          class="absolute inset-0 z-10 flex items-center justify-center bg-background/60"
        >
          <Loader2 class="size-5 animate-spin text-primary" />
        </div>
        <table class="w-full border-collapse text-left text-sm">
          <thead class="border-b border-border bg-muted/60 text-xs font-medium text-muted-foreground">
            <tr>
              <th class="w-14 px-3 py-2 text-center">ID</th>
              <th class="w-28 px-3 py-2">适用厂商</th>
              <th class="min-w-[220px] px-3 py-2">匹配正则 (Pattern)</th>
              <th class="w-24 px-3 py-2 text-center">拦截动作</th>
              <th class="min-w-[220px] px-3 py-2">拦截说明 / 风险理由</th>
              <th class="w-20 px-3 py-2 text-center">启用</th>
              <th class="w-24 px-3 py-2 text-center">属性</th>
              <th class="w-28 px-3 py-2 text-center">操作</th>
            </tr>
          </thead>
          <tbody v-if="rules.length > 0" class="divide-y divide-border">
            <tr v-for="row in rules" :key="row.id" class="transition-colors hover:bg-muted/40">
              <td class="px-3 py-2 text-center font-mono text-xs text-muted-foreground">{{ row.id }}</td>
              <td class="px-3 py-2">
                <Badge :variant="row.vendor === '*' ? 'secondary' : 'info'" size="sm">
                  {{ row.vendor === '*' ? '全局通用 (*)' : row.vendor.toUpperCase() }}
                </Badge>
              </td>
              <td class="px-3 py-2">
                <code class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-primary">{{ row.pattern }}</code>
              </td>
              <td class="px-3 py-2 text-center">
                <Badge
                  :variant="row.action === 'block' ? 'destructive' : row.action === 'confirm' ? 'warning' : 'info'"
                  size="sm"
                >
                  {{ row.action === 'block' ? '阻断' : row.action === 'confirm' ? '人工审批' : '告警' }}
                </Badge>
              </td>
              <td class="max-w-xs truncate px-3 py-2 text-xs text-muted-foreground" :title="row.reason">
                {{ row.reason || '-' }}
              </td>
              <td class="px-3 py-2 text-center">
                <Switch
                  :model-value="row.enabled"
                  @update:model-value="toggleEnabled(row, $event)"
                />
              </td>
              <td class="px-3 py-2 text-center">
                <Badge :variant="row.builtin ? 'success' : 'outline'" size="sm">
                  {{ row.builtin ? '内置种子' : '自定义' }}
                </Badge>
              </td>
              <td class="px-3 py-2 text-center">
                <div class="flex items-center justify-center gap-1">
                  <Button variant="link" size="sm" @click="openEditDialog(row)">编辑</Button>
                  <Button
                    variant="link"
                    size="sm"
                    class="text-destructive"
                    :disabled="row.builtin"
                    @click="requestRemoveRule(row)"
                  >
                    删除
                  </Button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!loading && rules.length === 0" class="py-8">
          <EmptyState title="暂无风险命令规则" />
        </div>
      </div>
    </Card>

    <!-- 规则编辑弹窗 -->
    <Dialog
      v-model:open="dialogVisible"
      :title="editingRule.id ? '编辑风险命令规则' : '新建风险命令规则'"
      size="md"
    >
      <div class="space-y-3">
        <div>
          <label class="mb-1 block text-xs font-medium text-muted-foreground">适用厂商（支持输入自定义厂商或 *）</label>
          <div class="flex gap-2">
            <Select
              :model-value="vendorPresetValue"
              :options="vendorPresetOptions"
              size="sm"
              class="w-40 shrink-0"
              @update:model-value="applyVendorPreset(String($event ?? '*'))"
            />
            <Input
              v-model="editingRule.vendor"
              placeholder="* 表示全局通用，如 huawei / h3c / cisco"
              size="sm"
            />
          </div>
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-muted-foreground">产品分类</label>
          <Input v-model="editingRule.category" placeholder="如 s / ce / ar / fw / wlan / *（可留空）" size="sm" />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-muted-foreground">匹配正则</label>
          <Textarea
            v-model="editingRule.pattern"
            :rows="2"
            placeholder="如 (?i)^\s*undo\s+ipsec\s+policy\b"
          />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-muted-foreground">拦截动作</label>
          <Select v-model="editingRule.action" :options="actionOptions" size="sm" />
        </div>
        <div>
          <label class="mb-1 block text-xs font-medium text-muted-foreground">风险理由</label>
          <Textarea v-model="editingRule.reason" :rows="2" placeholder="面向工程师的拦截理由与处置建议" />
        </div>
        <div class="flex items-center gap-2 pt-1">
          <Switch v-model="editingRule.enabled" />
          <span class="text-xs text-foreground">启用该规则</span>
        </div>
      </div>

      <template #footer>
        <Button variant="outline" @click="dialogVisible = false">取消</Button>
        <Button :loading="savingRule" @click="submitRule">保存</Button>
      </template>
    </Dialog>

    <ConfirmDialog
      v-model:open="confirmDeleteOpen"
      title="删除确认"
      :message="pendingDeleteRule ? `确认删除自定义规则「${pendingDeleteRule.pattern}」？` : ''"
      confirm-text="删除"
      variant="destructive"
      @confirm="confirmRemoveRule"
    />

    <ConfirmDialog
      v-model:open="confirmResetOpen"
      title="重置内置规则"
      message="将清空并恢复全部内置风险命令种子规则（自定义规则不受影响），确认继续？"
      confirm-text="重置"
      variant="destructive"
      :loading="resetting"
      @confirm="resetBuiltinRules"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { createModuleLogger } from '@/utils/logger'

const log = createModuleLogger('RiskCommandPanel')
import { Loader2, Plus, RefreshCw, RotateCcw, ShieldAlert } from '@lucide/vue'
import {
  DeleteRiskCommand,
  GetRiskCommands,
  LoadSettings,
  ResetRiskCommandRules,
  SaveRiskCommand,
  SaveSettings,
} from '@/bindings/github.com/NetWeaverGo/core/internal/ui/settingsservice'
import {
  GlobalSettings,
  RiskCommand,
  RiskCommandAction,
} from '@/bindings/github.com/NetWeaverGo/core/internal/models/models'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Input,
  Select,
  Switch,
  Textarea,
} from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'

const props = withDefaults(defineProps<{
  hidePolicyActions?: boolean
}>(), { hidePolicyActions: false })

const riskModeOptions = [
  { label: '灰度告警 (warn - 默认)', value: 'warn' },
  { label: '严格拦截 (enforce)', value: 'enforce' },
  { label: '关闭校验 (off)', value: 'off' },
]

const confirmPolicyOptions = [
  { label: '人工挂起审批 (ask_user - 默认)', value: 'ask_user' },
  { label: '自动确认 (auto_yes)', value: 'auto_yes' },
  { label: '自动取消 (auto_no)', value: 'auto_no' },
  { label: '关闭自动应答 (off)', value: 'off' },
]

const parserModeOptions = [
  { label: '自适应 (auto - 默认)', value: 'auto' },
  { label: '强制 tree 引擎 (tree_only)', value: 'tree_only' },
  { label: '应急回退 legacy (legacy_only)', value: 'legacy_only' },
]

const vendorPresetOptions = [
  { label: '* (全局通用)', value: '*' },
  { label: 'HUAWEI', value: 'huawei' },
  { label: 'H3C', value: 'h3c' },
  { label: 'CISCO', value: 'cisco' },
]

const actionOptions = [
  { label: '阻断 (block)', value: RiskCommandAction.RiskActionBlock },
  { label: '人工审批 (confirm)', value: RiskCommandAction.RiskActionConfirm },
  { label: '告警 (warn)', value: RiskCommandAction.RiskActionWarn },
]

const rules = ref<RiskCommand[]>([])
const loading = ref(false)
const savingPolicy = ref(false)
const resetting = ref(false)

const policySettings = ref({
  riskCommandMode: 'warn',
  confirmPolicy: 'ask_user',
  parserEngineMode: 'auto',
  commandCacheEnabled: false,
  rawBufferLimitMB: 8,
})
const originalPolicySnapshot = ref('')

const hasPolicyChanges = computed(
  () => originalPolicySnapshot.value !== '' && JSON.stringify(policySettings.value) !== originalPolicySnapshot.value,
)

const dialogVisible = ref(false)
const savingRule = ref(false)
const editingRule = ref<RiskCommand>(new RiskCommand({
  vendor: '*',
  action: RiskCommandAction.RiskActionWarn,
  enabled: true,
}))

const confirmDeleteOpen = ref(false)
const pendingDeleteRule = ref<RiskCommand | null>(null)
const confirmResetOpen = ref(false)

const vendorPresetValue = computed(() => {
  const known = vendorPresetOptions.find((item) => item.value === editingRule.value.vendor)
  return known ? known.value : undefined
})

function applyVendorPreset(value: string): void {
  editingRule.value.vendor = value
}

function getErrMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

const fetchPolicySettings = async (): Promise<void> => {
  try {
    const raw = await LoadSettings()
    if (raw) {
      if (raw.riskCommandMode) policySettings.value.riskCommandMode = raw.riskCommandMode
      if (raw.confirmPolicy) policySettings.value.confirmPolicy = raw.confirmPolicy
      if (raw.parserEngineMode) policySettings.value.parserEngineMode = raw.parserEngineMode
      if (typeof raw.commandCacheEnabled === 'boolean') {
        policySettings.value.commandCacheEnabled = raw.commandCacheEnabled
      }
      if (typeof raw.rawBufferLimitMB === 'number' && raw.rawBufferLimitMB > 0) {
        policySettings.value.rawBufferLimitMB = raw.rawBufferLimitMB
      }
    }
  } catch (err) {
    log.warn('加载风险命令策略配置失败，回退默认值', err)
  }
  originalPolicySnapshot.value = JSON.stringify(policySettings.value)
}

const savePolicySettings = async (): Promise<void> => {
  savingPolicy.value = true
  try {
    const raw = (await LoadSettings()) ?? new GlobalSettings()
    raw.riskCommandMode = policySettings.value.riskCommandMode
    raw.confirmPolicy = policySettings.value.confirmPolicy
    raw.parserEngineMode = policySettings.value.parserEngineMode
    raw.commandCacheEnabled = policySettings.value.commandCacheEnabled
    raw.rawBufferLimitMB = Math.min(64, Math.max(1, Number(policySettings.value.rawBufferLimitMB) || 8))
    await SaveSettings(raw)
    log.info(`保存安全门禁策略: mode=${raw.riskCommandMode}, confirm=${raw.confirmPolicy}, parser=${raw.parserEngineMode}`)
    toast.success('安全门禁与灰度策略配置已保存并即时生效')
    originalPolicySnapshot.value = JSON.stringify(policySettings.value)
  } catch (err: unknown) {
    log.error('保存策略配置失败', err)
    toast.error(`保存策略配置失败: ${getErrMessage(err)}`)
  } finally {
    savingPolicy.value = false
  }
}

const fetchRules = async (): Promise<void> => {
  loading.value = true
  try {
    const res = await GetRiskCommands()
    if (Array.isArray(res)) {
      rules.value = res
    }
  } catch (err: unknown) {
    log.error('获取风险命令规则列表失败', err)
    toast.error(`获取风险命令规则列表失败: ${getErrMessage(err)}`)
  } finally {
    loading.value = false
  }
}

const openCreateDialog = (): void => {
  editingRule.value = new RiskCommand({
    vendor: '*',
    action: RiskCommandAction.RiskActionWarn,
    enabled: true,
  })
  dialogVisible.value = true
}

const openEditDialog = (row: RiskCommand): void => {
  editingRule.value = new RiskCommand(row)
  dialogVisible.value = true
}

const submitRule = async (): Promise<void> => {
  const rule = editingRule.value
  if (!rule.pattern.trim()) {
    toast.warning('匹配正则为必填项')
    return
  }
  if (!rule.vendor.trim()) {
    rule.vendor = '*'
  }
  savingRule.value = true
  try {
    await SaveRiskCommand(new RiskCommand(rule))
    log.info(`保存风险命令规则: vendor=${rule.vendor}, action=${rule.action}, enabled=${rule.enabled}`)
    toast.success('风险命令规则已保存并热重载')
    dialogVisible.value = false
    await fetchRules()
  } catch (err: unknown) {
    log.error('保存风险命令规则失败', err)
    toast.error(`保存风险命令规则失败: ${getErrMessage(err)}`)
  } finally {
    savingRule.value = false
  }
}

const toggleEnabled = async (row: RiskCommand, value: boolean): Promise<void> => {
  const prev = row.enabled
  row.enabled = value
  try {
    await SaveRiskCommand(new RiskCommand({ ...row, enabled: value }))
    log.info(`切换风险命令规则状态: id=${row.id}, enabled=${value}`)
    toast.success(value ? '规则已启用' : '规则已停用')
  } catch (err: unknown) {
    row.enabled = prev
    log.error(`切换风险命令规则状态失败: id=${row.id}`, err)
    toast.error(`切换规则状态失败: ${getErrMessage(err)}`)
  }
}

const requestRemoveRule = (row: RiskCommand): void => {
  pendingDeleteRule.value = row
  confirmDeleteOpen.value = true
}

const confirmRemoveRule = async (): Promise<void> => {
  const row = pendingDeleteRule.value
  confirmDeleteOpen.value = false
  if (!row) return
  try {
    await DeleteRiskCommand(row.id)
    log.info(`删除风险命令规则: id=${row.id}`)
    toast.success('规则已删除')
    await fetchRules()
  } catch (err: unknown) {
    log.error(`删除风险命令规则失败: id=${row.id}`, err)
    toast.error(`删除规则失败: ${getErrMessage(err)}`)
  } finally {
    pendingDeleteRule.value = null
  }
}

const resetBuiltinRules = async (): Promise<void> => {
  resetting.value = true
  try {
    await ResetRiskCommandRules()
    log.info('内置风险命令规则已重置')
    toast.success('内置风险命令规则已重置')
    confirmResetOpen.value = false
    await fetchRules()
  } catch (err: unknown) {
    log.error('重置内置风险命令规则失败', err)
    toast.error(`重置内置规则失败: ${getErrMessage(err)}`)
  } finally {
    resetting.value = false
  }
}

onMounted(() => {
  void fetchRules()
  void fetchPolicySettings()
})

defineExpose({
  loading,
  savingPolicy,
  hasPolicyChanges,
  fetchRules,
  savePolicySettings,
})
</script>
