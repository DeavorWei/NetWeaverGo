<template>
  <div class="relative">
    <div
      ref="terminalRef"
      class="h-60 overflow-y-auto scrollbar-custom bg-terminal-bg p-3 font-mono text-xs leading-relaxed"
      @scroll="handleScroll"
    >
      <!-- 顶部占位 -->
      <div v-if="topPlaceholderHeight > 0" :style="{ height: `${topPlaceholderHeight}px` }"></div>

      <!-- 可见日志 -->
      <div
        v-for="(log, idx) in visibleLogs"
        :key="startIndex + idx"
        class="break-all leading-[20px] py-[2px]"
        :class="getLogColor(log)"
        :title="log"
      >
        {{ log }}
      </div>

      <!-- 底部占位 -->
      <div v-if="bottomPlaceholderHeight > 0" :style="{ height: `${bottomPlaceholderHeight}px` }"></div>

      <!-- 截断提示 -->
      <div v-if="truncated && logs.length > 0" class="text-warning text-xs mt-2 sticky bottom-0 bg-terminal-bg/90 py-1">
        [共 {{ totalCount }} 条日志，显示 {{ logs.length }} 条]
      </div>

      <!-- 空状态 -->
      <div v-if="logs.length === 0" class="text-text-muted/50 italic h-full flex items-center justify-center">
        等待日志输出...
      </div>
    </div>

    <!-- 用户手动上滑查看历史日志时，提供快捷回到底部按钮 -->
    <button
      v-if="!autoScroll && logs.length > 0"
      type="button"
      class="absolute bottom-2 right-3 inline-flex items-center gap-1 rounded-full border border-border/80 bg-bg-panel/95 px-2.5 py-1 text-[11px] font-medium text-text-secondary shadow-sm backdrop-blur transition-colors hover:border-accent/50 hover:text-text-primary"
      @click="resumeAutoScroll"
    >
      <ArrowDown class="size-3" aria-hidden="true" />
      <span>回到底部</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { ArrowDown } from '@lucide/vue'

const props = defineProps<{
  logs: string[]
  totalCount: number
  truncated: boolean
  deviceIp: string
}>()

const terminalRef = ref<HTMLElement>()
const scrollTop = ref(0)
const autoScroll = ref(true)
let isProgrammaticScroll = false
let expectedScrollTop = 0
let releaseFrameId: number | null = null
let releaseTimeoutId: ReturnType<typeof setTimeout> | null = null

// 虚拟滚动配置
const ITEM_HEIGHT = 24 // 每行估算高度（leading-[20px] + py-[2px]）
const CONTAINER_HEIGHT = 240 // 60 * 4 = 240px (h-60)
const BUFFER_SIZE = 10 // 上下缓冲行数
const VIRTUALIZE_THRESHOLD = 120 // 日志条数较少时直接渲染，避免折行估算误差
const BOTTOM_THRESHOLD = 16 // 距底部该像素范围内视为已回到底部并自动吸附

const isVirtualized = computed(() => props.logs.length > VIRTUALIZE_THRESHOLD)

const windowSize = computed(() => {
  const containerHeight = terminalRef.value?.clientHeight || CONTAINER_HEIGHT
  const visibleCount = Math.ceil(containerHeight / ITEM_HEIGHT)
  return visibleCount + BUFFER_SIZE * 2
})

// 计算可见范围
const startIndex = computed(() => {
  if (!isVirtualized.value) return 0
  const maxStart = Math.max(0, props.logs.length - windowSize.value)
  if (autoScroll.value) {
    return maxStart
  }
  const rawStart = Math.floor(scrollTop.value / ITEM_HEIGHT) - BUFFER_SIZE
  return Math.min(Math.max(0, rawStart), maxStart)
})

const endIndex = computed(() => {
  if (!isVirtualized.value) return props.logs.length
  return Math.min(props.logs.length, startIndex.value + windowSize.value)
})

// 可见日志
const visibleLogs = computed(() => {
  return props.logs.slice(startIndex.value, endIndex.value)
})

// 占位高度
const topPlaceholderHeight = computed(() => {
  if (!isVirtualized.value) return 0
  return startIndex.value * ITEM_HEIGHT
})

const bottomPlaceholderHeight = computed(() => {
  if (!isVirtualized.value) return 0
  return Math.max(0, (props.logs.length - endIndex.value) * ITEM_HEIGHT)
})

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD
}

function clearPendingProgrammaticRelease() {
  if (releaseFrameId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(releaseFrameId)
    releaseFrameId = null
  }
  if (releaseTimeoutId !== null) {
    clearTimeout(releaseTimeoutId)
    releaseTimeoutId = null
  }
}

function scheduleReleaseProgrammaticScroll() {
  clearPendingProgrammaticRelease()
  const release = () => {
    isProgrammaticScroll = false
    releaseFrameId = null
    releaseTimeoutId = null
  }
  if (typeof requestAnimationFrame === 'function') {
    releaseFrameId = requestAnimationFrame(release)
  } else {
    releaseTimeoutId = setTimeout(release, 0)
  }
}

// 处理滚动事件
function handleScroll() {
  const el = terminalRef.value
  if (!el) return

  scrollTop.value = el.scrollTop

  if (isProgrammaticScroll) {
    if (isNearBottom(el)) {
      autoScroll.value = true
      return
    }
    // 若在程序滚动尚未释放帧内用户主动向上滑动，立即解除自动滚动
    if (el.scrollTop < expectedScrollTop - BOTTOM_THRESHOLD) {
      clearPendingProgrammaticRelease()
      isProgrammaticScroll = false
      autoScroll.value = false
    }
    return
  }

  // 用户手动滚动：离开底部时暂停自动滚动；再次滚回底部时自动吸附恢复自动滚动
  autoScroll.value = isNearBottom(el)
}

// 自动滚动到底部
async function scrollToBottom(force = false) {
  if (!force && !autoScroll.value) return
  if (force) {
    autoScroll.value = true
  }

  isProgrammaticScroll = true
  await nextTick()

  const el = terminalRef.value
  if (!el) {
    isProgrammaticScroll = false
    return
  }

  el.scrollTop = el.scrollHeight
  scrollTop.value = el.scrollTop
  expectedScrollTop = el.scrollTop

  // 虚拟窗口更新后可能因长行折行引起高度变化，补齐一次滚底确保严格贴底
  await nextTick()
  if (terminalRef.value && (force || autoScroll.value)) {
    terminalRef.value.scrollTop = terminalRef.value.scrollHeight
    scrollTop.value = terminalRef.value.scrollTop
    expectedScrollTop = terminalRef.value.scrollTop
  }

  scheduleReleaseProgrammaticScroll()
}

function resumeAutoScroll() {
  void scrollToBottom(true)
}

// 仅在日志条数或尾部内容变化时触发滚底，避免快照轮询克隆数组导致的无效重滚
const logTailSignature = computed(() => {
  const len = props.logs.length
  const last = len > 0 ? props.logs[len - 1] : ''
  return `${props.totalCount}:${len}:${last}`
})

watch(logTailSignature, () => {
  if (autoScroll.value && props.logs.length > 0) {
    void scrollToBottom()
  }
})

watch(() => props.deviceIp, () => {
  autoScroll.value = true
  if (props.logs.length > 0) {
    void scrollToBottom(true)
  }
})

onMounted(() => {
  if (props.logs.length > 0) {
    void scrollToBottom(true)
  }
})

onUnmounted(() => {
  clearPendingProgrammaticRelease()
})

// 获取日志颜色
function getLogColor(log: string): string {
  const l = log.toLowerCase()
  if (l.includes('error') || l.includes('失败') || l.includes('错误')) return 'text-error'
  if (l.includes('warn') || l.includes('警告')) return 'text-warning'
  if (l.includes('success') || l.includes('成功') || l.includes('完成')) return 'text-success'
  if (log.startsWith('[')) return 'text-info'
  return 'text-text-muted'
}

defineExpose({
  scrollToBottom,
  resumeAutoScroll,
  autoScroll,
})
</script>
