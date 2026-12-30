<script setup lang="ts">
import { ref, watch } from 'vue'
import { createModuleLogger } from '@/utils/logger'
import { isLoggedError } from '@/shared/api/invoke'

const log = createModuleLogger('IPv4Calc')
import { Copy, Cpu, Download, LayoutGrid, ListChecks } from '@lucide/vue'
import { Alert, Badge, Button, Input } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import { ForgeAPI } from '../../services/api'

type CalcRecord = { label: string; value: string }
type IPv4SubnetRow = {
  index: number
  network: string
  cidr: number
  firstUsable: string
  lastUsable: string
  broadcast: string
  mask: string
}

const ipStr = ref('')
const maskStr = ref('')
const hostCountStr = ref('')
const subnetCountStr = ref('')
const forceDisplayAllSubnets = ref(false)

const evaluation = ref<{ error: string | null; records: CalcRecord[] }>({
  error: null,
  records: [],
})

const subnettingEvaluation = ref<{
  error: string | null
  warning: string | null
  showForceButton: boolean
  subnets: IPv4SubnetRow[]
  totalSubnets: number
}>({
  error: null,
  warning: null,
  showForceButton: false,
  subnets: [],
  totalSubnets: 0,
})

let calcTicket = 0
const calculateFromBackend = async () => {
  const ticket = ++calcTicket
  try {
    const result = await ForgeAPI.calculateIPv4({
      ip: ipStr.value,
      mask: maskStr.value,
      hostCount: hostCountStr.value,
      subnetCount: subnetCountStr.value,
      forceDisplayAllSubnets: forceDisplayAllSubnets.value,
    })

    if (ticket !== calcTicket) return

    if (!result) {
      evaluation.value = { error: null, records: [] }
      subnettingEvaluation.value = {
        error: null,
        warning: null,
        showForceButton: false,
        subnets: [],
        totalSubnets: 0,
      }
      return
    }

    evaluation.value = {
      error: result.baseError || null,
      records: result.baseRecords || [],
    }

    subnettingEvaluation.value = {
      error: result.subnetError || null,
      warning: result.subnetWarning || null,
      showForceButton: !!result.showForceButton,
      subnets: result.subnets || [],
      totalSubnets: result.totalSubnets || 0,
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error('IPv4 子网计算失败', err)
    if (ticket !== calcTicket) return
    evaluation.value = { error: '后端计算失败，请重试', records: [] }
    subnettingEvaluation.value = {
      error: null,
      warning: null,
      showForceButton: false,
      subnets: [],
      totalSubnets: 0,
    }
  }
}

watch([ipStr, maskStr, hostCountStr, subnetCountStr], () => {
  forceDisplayAllSubnets.value = false
})

watch(
  [ipStr, maskStr, hostCountStr, subnetCountStr, forceDisplayAllSubnets],
  () => {
    void calculateFromBackend()
  },
  { immediate: true },
)

watch(ipStr, (newVal) => {
  if (!newVal) return
  const sanitized = newVal.replace(/[^0-9.]/g, '')
  if (sanitized !== newVal) ipStr.value = sanitized
})

watch(hostCountStr, (newVal) => {
  if (!newVal) return
  const sanitized = newVal.replace(/[^0-9]/g, '')
  if (sanitized !== newVal) hostCountStr.value = sanitized
})

watch(subnetCountStr, (newVal) => {
  if (!newVal) return
  const sanitized = newVal.replace(/[^0-9]/g, '')
  if (sanitized !== newVal) subnetCountStr.value = sanitized
})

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

const exportToCSV = () => {
  void (async () => {
    try {
      const exportResult = await ForgeAPI.exportIPv4SubnetsCSV({
        ip: ipStr.value,
        mask: maskStr.value,
        hostCount: hostCountStr.value,
        subnetCount: subnetCountStr.value,
        forceDisplayAllSubnets: forceDisplayAllSubnets.value,
      })

      if (!exportResult || !exportResult.content) return

      const blob = new Blob([exportResult.content], { type: 'text/csv;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.setAttribute('href', url)
      link.setAttribute('download', exportResult.fileName || '子网划分明细.csv')
      link.style.visibility = 'hidden'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
      log.info(`导出 IPv4 子网 CSV: file=${exportResult.fileName || '子网划分明细.csv'}`)
    } catch (err) {
      if (!isLoggedError(err)) log.error('导出 IPv4 子网 CSV 失败', err)
      toast.error('导出 CSV 失败')
    }
  })()
}
</script>

<template>
  <div class="space-y-4">
    <!-- 输入模块 -->
    <section class="rounded-xl border border-border bg-card p-4 shadow-card">
      <h2 class="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
        <Cpu class="size-4 text-accent" aria-hidden="true" />
        参数输入
      </h2>
      <div class="grid grid-cols-1 gap-3.5 md:grid-cols-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">IP 地址</label>
          <Input v-model="ipStr" placeholder="例如: 192.168.1.10" class="font-mono" clearable />
        </div>
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">
            子网掩码 <span class="font-normal text-muted-foreground">(CIDR/十进制/反掩码)</span>
          </label>
          <Input v-model="maskStr" placeholder="例如: 24 或 255.255.255.0" class="font-mono" clearable />
        </div>
        <div class="space-y-1.5">
          <label class="flex items-center justify-between text-xs font-medium text-text-secondary">
            <span>选项一：需划分的主机数</span>
            <span v-if="subnetCountStr.length > 0" class="text-[11px] font-medium text-warning">已互斥</span>
          </label>
          <Input
            v-model="hostCountStr"
            :disabled="subnetCountStr.length > 0"
            placeholder="例如: 50"
            class="font-mono"
            clearable
          />
        </div>
        <div class="space-y-1.5">
          <label class="flex items-center justify-between text-xs font-medium text-text-secondary">
            <span>选项二：需划分的小子网数</span>
            <span v-if="hostCountStr.length > 0" class="text-[11px] font-medium text-warning">已互斥</span>
          </label>
          <Input
            v-model="subnetCountStr"
            :disabled="hostCountStr.length > 0"
            placeholder="例如: 4"
            class="font-mono"
            clearable
          />
        </div>
      </div>
    </section>

    <Alert v-if="evaluation.error" variant="destructive">
      {{ evaluation.error }}
    </Alert>

    <Alert v-if="subnettingEvaluation.error" variant="destructive">
      {{ subnettingEvaluation.error }}
    </Alert>

    <!-- 划分子网结果展示 -->
    <section
      v-if="subnettingEvaluation.subnets.length > 0"
      class="rounded-xl border border-border bg-card p-4 shadow-card"
    >
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 class="flex items-center gap-2 text-sm font-semibold text-foreground">
          <LayoutGrid class="size-4 text-accent" aria-hidden="true" />
          子网划分列表
        </h2>
        <div class="flex items-center gap-2">
          <Badge variant="secondary" class="font-mono tabular-nums">
            共 {{ subnettingEvaluation.totalSubnets.toLocaleString() }} 个网段
          </Badge>
          <Button size="sm" @click="exportToCSV">
            <Download class="size-3.5" aria-hidden="true" />
            下载报表
          </Button>
        </div>
      </div>

      <Alert v-if="subnettingEvaluation.warning" variant="warning" class="mb-3 text-xs">
        <div class="flex items-center justify-between gap-3">
          <span>{{ subnettingEvaluation.warning }}</span>
          <Button
            v-if="subnettingEvaluation.showForceButton"
            variant="outline"
            size="sm"
            class="shrink-0 border-warning/40 text-warning hover:bg-warning-bg"
            @click="forceDisplayAllSubnets = true"
          >
            强制展示
          </Button>
        </div>
      </Alert>

      <div class="scrollbar-custom max-h-[55vh] overflow-auto rounded-lg border border-border">
        <table class="w-full min-w-[700px] border-collapse text-left text-xs">
          <thead class="sticky top-0 z-10 border-b border-border bg-muted text-text-secondary">
            <tr>
              <th class="px-3 py-2 font-medium">#</th>
              <th class="px-3 py-2 font-medium">网络号</th>
              <th class="px-3 py-2 font-medium">CIDR</th>
              <th class="px-3 py-2 font-medium">首个可用 IP</th>
              <th class="px-3 py-2 font-medium">最后可用 IP</th>
              <th class="px-3 py-2 font-medium">广播地址</th>
              <th class="px-3 py-2 font-medium">子网掩码</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-border/70">
            <tr
              v-for="item in subnettingEvaluation.subnets"
              :key="item.index"
              class="transition-colors hover:bg-bg-hover/40"
            >
              <td class="px-3 py-1.5 text-muted-foreground tabular-nums">{{ item.index }}</td>
              <td class="px-3 py-1.5 font-mono font-medium text-foreground">{{ item.network }}</td>
              <td class="px-3 py-1.5 font-mono text-foreground">{{ item.cidr }}</td>
              <td class="px-3 py-1.5 font-mono text-foreground">{{ item.firstUsable }}</td>
              <td class="px-3 py-1.5 font-mono text-foreground">{{ item.lastUsable }}</td>
              <td class="px-3 py-1.5 font-mono text-foreground">{{ item.broadcast }}</td>
              <td class="px-3 py-1.5 font-mono text-foreground">{{ item.mask }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 基础计算结果 -->
    <section
      v-if="evaluation.records.length > 0"
      class="rounded-xl border border-border bg-card p-4 shadow-card"
    >
      <h2 class="mb-3 flex items-center gap-2 text-sm font-semibold text-foreground">
        <ListChecks class="size-4 text-info" aria-hidden="true" />
        计算结果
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
