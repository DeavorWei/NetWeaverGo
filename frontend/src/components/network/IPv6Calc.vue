<script setup lang="ts">
import { ref, watch } from 'vue'
import { createModuleLogger } from '@/utils/logger'
import { isLoggedError } from '@/shared/api/invoke'

const log = createModuleLogger('IPv6Calc')
import { Copy, Cpu, LayoutGrid, ListChecks } from '@lucide/vue'
import { Alert, Badge, Button, Input } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import { ForgeAPI } from '../../services/api'

type CalcRecord = { label: string; value: string }
type InclusionState = { isIncluded: boolean; message: string } | null
type IPv6SubnetRow = {
  index: number
  network: string
  cidr: number
  isIncluded: boolean
}

const ipv6Str = ref('')
const prefixStr = ref('')
const v6CheckIpStr = ref('')
const v6NewPrefixStr = ref('')

const evaluation = ref<{ error: string | null; records: CalcRecord[] }>({
  error: null,
  records: [],
})

const inclusionCheck = ref<InclusionState>(null)

const v6SubnetEvaluation = ref<{
  error: string | null
  warning: string | null
  subnets: IPv6SubnetRow[]
  total: number
}>({
  error: null,
  warning: null,
  subnets: [],
  total: 0,
})

let calcTicket = 0
const calculateFromBackend = async () => {
  const ticket = ++calcTicket
  try {
    const result = await ForgeAPI.calculateIPv6({
      ip: ipv6Str.value,
      prefix: prefixStr.value,
      checkIp: v6CheckIpStr.value,
      newPrefix: v6NewPrefixStr.value,
    })

    if (ticket !== calcTicket) return

    if (!result) {
      evaluation.value = { error: null, records: [] }
      inclusionCheck.value = null
      v6SubnetEvaluation.value = {
        error: null,
        warning: null,
        subnets: [],
        total: 0,
      }
      return
    }

    evaluation.value = {
      error: result.baseError || null,
      records: result.baseRecords || [],
    }
    inclusionCheck.value = result.inclusionCheck || null
    v6SubnetEvaluation.value = {
      error: result.subnetError || null,
      warning: result.subnetWarning || null,
      subnets: result.subnets || [],
      total: result.totalSubnets || 0,
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error('IPv6 子网计算失败', err)
    if (ticket !== calcTicket) return
    evaluation.value = { error: '后端计算失败，请重试', records: [] }
    inclusionCheck.value = null
    v6SubnetEvaluation.value = {
      error: null,
      warning: null,
      subnets: [],
      total: 0,
    }
  }
}

watch(
  [ipv6Str, prefixStr, v6CheckIpStr, v6NewPrefixStr],
  () => {
    void calculateFromBackend()
  },
  { immediate: true },
)

const copyText = async (val: string) => {
  if (!val || val === 'N/A') return
  try {
    await navigator.clipboard.writeText(val)
    toast.success('已复制到剪贴板')
  } catch (err) {
    log.warn('复制到剪贴板失败', err)
    toast.error('复制失败，请手动复制')
  }
}
</script>

<template>
  <div class="space-y-4">
    <section class="rounded-xl border border-border bg-card p-4 shadow-card">
      <h2 class="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
        <Cpu class="size-4 text-accent" aria-hidden="true" />
        IPv6 参数输入
      </h2>
      <div class="grid grid-cols-1 gap-3.5 md:grid-cols-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">IPv6 地址</label>
          <Input v-model="ipv6Str" placeholder="例如: 2001:db8::1" class="font-mono" clearable />
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">前缀长度 (/n)</label>
          <Input v-model="prefixStr" placeholder="例如: 64" class="font-mono" clearable />
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">子网划分：目标新前缀</label>
          <Input v-model="v6NewPrefixStr" placeholder="例如: 68" class="font-mono" clearable />
          <p class="text-[11px] text-muted-foreground">单次最多分配 16 位深度</p>
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">地址包含关系检查 (可选)</label>
          <Input v-model="v6CheckIpStr" placeholder="待检查的 IPv6 地址" class="font-mono" clearable />
          <p
            v-if="inclusionCheck"
            class="text-xs font-medium"
            :class="inclusionCheck.isIncluded ? 'text-success' : 'text-error'"
          >
            {{ inclusionCheck.message }}
          </p>
        </div>
      </div>
    </section>

    <Alert v-if="evaluation.error" variant="destructive">
      {{ evaluation.error }}
    </Alert>

    <Alert v-if="v6SubnetEvaluation.error" variant="destructive">
      {{ v6SubnetEvaluation.error }}
    </Alert>

    <!-- 划分子网结果展示 -->
    <section
      v-if="v6SubnetEvaluation.subnets.length > 0"
      class="rounded-xl border border-border bg-card p-4 shadow-card"
    >
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-sm font-semibold text-foreground">
          <LayoutGrid class="size-4 text-accent" aria-hidden="true" />
          IPv6 子网划分列表
        </h2>
        <Badge variant="secondary" class="font-mono tabular-nums">
          共 {{ v6SubnetEvaluation.total.toLocaleString() }} 个网段
        </Badge>
      </div>

      <Alert v-if="v6SubnetEvaluation.warning" variant="warning" class="mb-3 text-xs">
        {{ v6SubnetEvaluation.warning }}
      </Alert>

      <div class="scrollbar-custom grid max-h-[55vh] grid-cols-1 gap-2 overflow-y-auto md:grid-cols-2">
        <div
          v-for="item in v6SubnetEvaluation.subnets"
          :key="item.index"
          class="group flex items-center justify-between gap-2 rounded-lg border px-3 py-2 transition-colors"
          :class="
            item.isIncluded
              ? 'border-success/30 bg-success-bg hover:border-success/50'
              : 'border-border bg-muted/30 hover:border-accent/40'
          "
        >
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <span class="flex w-9 shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
              <span v-if="item.isIncluded" class="size-1.5 rounded-full bg-success" />
              #{{ item.index }}
            </span>
            <span
              class="truncate font-mono text-xs"
              :class="item.isIncluded ? 'font-semibold text-success' : 'text-foreground'"
              :title="item.network"
            >
              {{ item.network }}<span class="opacity-75">/{{ item.cidr }}</span>
            </span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            class="shrink-0 text-accent opacity-0 transition-opacity hover:bg-accent-bg hover:text-accent group-hover:opacity-100 focus-visible:opacity-100"
            @click="copyText(item.network + '/' + item.cidr)"
          >
            <Copy class="size-3.5" aria-hidden="true" />
            复制
          </Button>
        </div>
      </div>
    </section>

    <!-- 基础计算结果 -->
    <section
      v-if="evaluation.records.length > 0"
      class="rounded-xl border border-border bg-card p-4 shadow-card"
    >
      <h2 class="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
        <ListChecks class="size-4 text-info" aria-hidden="true" />
        分析结果
      </h2>
      <div class="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <div
          v-for="(record, idx) in evaluation.records"
          :key="idx"
          class="group flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5 transition-colors hover:border-accent/40"
        >
          <div class="min-w-0 flex-1">
            <div class="text-xs text-muted-foreground">{{ record.label }}</div>
            <div class="mt-0.5 truncate font-mono text-xs font-medium text-foreground" :title="record.value">
              {{ record.value }}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            class="shrink-0 text-accent opacity-0 transition-opacity hover:bg-accent-bg hover:text-accent group-hover:opacity-100 focus-visible:opacity-100"
            @click="copyText(record.value || '')"
          >
            <Copy class="size-3.5" aria-hidden="true" />
            复制
          </Button>
        </div>
      </div>
    </section>
  </div>
</template>
