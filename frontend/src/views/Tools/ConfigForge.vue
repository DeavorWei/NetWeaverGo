<script setup lang="ts">
import { ref } from 'vue'
import { BookOpen, HelpCircle } from '@lucide/vue'
import { useRouter } from 'vue-router'
import { Button, PageHeader } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'

// Composables
import { useColumnResize } from '@/composables/useColumnResize'
import { useConfigBuilder } from '@/composables/useConfigBuilder'
import { useIPBinding } from '@/composables/useIPBinding'

// Logger
import { getLogger } from '@/utils/logger'
const logger = getLogger()

// Components
import TemplateEditor from '@/components/forge/TemplateEditor.vue'
import VariablesPanel from '@/components/forge/VariablesPanel.vue'
import OutputPreview from '@/components/forge/OutputPreview.vue'
import SendCommandModal from '@/components/forge/SendCommandModal.vue'
import SendTaskModal from '@/components/forge/SendTaskModal.vue'
import SyntaxHelpModal from '@/components/forge/SyntaxHelpModal.vue'
import UsageHelpModal from '@/components/forge/UsageHelpModal.vue'

import type { VarInput } from '../../services/api'

const router = useRouter()

// ==================== Composables ====================
const resize = useColumnResize()
const { windowWidth, leftColWidth, midColWidth, rightColWidth, startResize } = resize

const {
  templateText,
  variables,
  isBuilding,
  isCopied,
  outputBlocks,
  addVariable,
  removeVariable,
  expandSyntaxSugar,
  copyAll,
} = useConfigBuilder()

const { ipBindingEnabled, invalidIPs, hasInvalidIP, bindingPreview } =
  useIPBinding(variables, templateText)

// ==================== Modal 状态 ====================
const showSyntaxHelp = ref(false)
const showUsageHelp = ref(false)
const showSendModal = ref(false)
const showTaskModal = ref(false)

const sendCommandModalRef = ref<InstanceType<typeof SendCommandModal> | null>(null)
const sendTaskModalRef = ref<InstanceType<typeof SendTaskModal> | null>(null)

// ==================== 结果提示 ====================
const sendResult = ref({
  show: false,
  message: '',
  target: 'commands' as 'commands' | 'tasks',
})

let sendResultTimer: ReturnType<typeof setTimeout> | null = null

const showSendResult = (message: string, target: 'commands' | 'tasks') => {
  toast.success(message)
  sendResult.value = { show: true, message, target }
  if (sendResultTimer) clearTimeout(sendResultTimer)
  sendResultTimer = setTimeout(() => {
    sendResult.value.show = false
  }, 6000)
}

// ==================== 事件处理 ====================
const handleAddVariable = () => {
  addVariable()
}

const handleRemoveVariable = (index: number) => {
  if (index === 0 && ipBindingEnabled.value) {
    ipBindingEnabled.value = false
  }
  removeVariable(index)
}

const handleExpandSyntax = (v: VarInput) => {
  expandSyntaxSugar(v)
}

const openSendModal = () => {
  sendCommandModalRef.value?.resetForm()
  showSendModal.value = true
}

const closeSendModal = () => {
  showSendModal.value = false
}

const handleSendSuccess = (message: string) => {
  showSendResult(message, 'commands')
}

const openTaskModal = () => {
  sendTaskModalRef.value?.resetForm()
  showTaskModal.value = true
}

const closeTaskModal = () => {
  showTaskModal.value = false
}

const handleTaskSuccess = (message: string) => {
  showSendResult(message, 'tasks')
}

const goToCommands = () => {
  router.push('/commands')
}

const goToTaskExecution = () => {
  router.push('/task-execution')
}

// ==================== 下载功能 ====================
const downloadAll = async () => {
  if (outputBlocks.value.length === 0) return
  const text = outputBlocks.value.join('\n\n')

  try {
    if ('showSaveFilePicker' in window) {
      const handle = await (window as unknown as { showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle> }).showSaveFilePicker({
        suggestedName: 'ConfigForge_All.txt',
        types: [{ description: 'Text Files', accept: { 'text/plain': ['.txt'] } }],
      })
      const writable = await handle.createWritable()
      await writable.write(text)
      await writable.close()
      toast.success('配置文件已成功保存到本地！')
    } else {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'ConfigForge_All.txt'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
      toast.success('配置文件已开始下载！')
    }
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === 'AbortError')) {
      logger.error('Failed to save file', 'ConfigForge', err)
      toast.error('保存文件失败，请检查浏览器授权。')
    }
  }
}

const downloadSplit = async () => {
  if (outputBlocks.value.length === 0) return

  try {
    if ('showDirectoryPicker' in window) {
      const dirHandle = await (window as unknown as { showDirectoryPicker: (opts: unknown) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({
        mode: 'readwrite',
      })

      for (let i = 0; i < outputBlocks.value.length; i++) {
        const block = outputBlocks.value[i]
        const fileHandle = await dirHandle.getFileHandle(`ConfigForge_Block_${i + 1}.txt`, { create: true })
        const writable = await fileHandle.createWritable()
        await writable.write(block ?? '')
        await writable.close()
      }
      toast.success(`成功在指定目录下生成并保存 ${outputBlocks.value.length} 个配置文件！`)
    } else {
      outputBlocks.value.forEach((block, idx) => {
        setTimeout(() => {
          const blob = new Blob([block], { type: 'text/plain;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `ConfigForge_Block_${idx + 1}.txt`
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
          URL.revokeObjectURL(url)
        }, idx * 200)
      })
      toast.success('分块配置文件已开始下载！')
    }
  } catch (err: unknown) {
    if (!(err instanceof DOMException && err.name === 'AbortError')) {
      logger.error('Failed to save files', 'ConfigForge', err)
      toast.error('批量保存文件失败，请检查浏览器授权。')
    }
  }
}

const handleCopyAll = async () => {
  await copyAll()
}
</script>

<template>
  <div class="animate-slide-in relative flex h-full w-full flex-col gap-4">
    <PageHeader
      title="配置生成"
      description="基于配置模板与变量映射批量渲染设备脚本，支持下发命令组或任务"
    >
      <template #actions>
        <Button v-if="sendResult.show" variant="link" size="sm" @click="sendResult.target === 'tasks' ? goToTaskExecution() : goToCommands()">
          {{ sendResult.target === 'tasks' ? '前往任务执行 →' : '前往命令管理 →' }}
        </Button>
        <Button variant="outline" size="sm" @click="showSyntaxHelp = true">
          <BookOpen class="size-3.5" aria-hidden="true" />
          语法说明
        </Button>
        <Button variant="outline" size="sm" @click="showUsageHelp = true">
          <HelpCircle class="size-3.5" aria-hidden="true" />
          使用说明
        </Button>
      </template>
    </PageHeader>

    <!-- Main Workspace -->
    <main
      :ref="(el) => (resize.workspaceRef.value = el as HTMLElement)"
      class="z-10 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto md:flex-row md:overflow-hidden"
    >
      <TemplateEditor
        v-model="templateText"
        class="w-full md:w-auto"
        :style="{ flex: windowWidth < 768 ? 'none' : `${leftColWidth} 1 0%` }"
      />

      <div
        class="z-20 hidden w-1 flex-shrink-0 cursor-col-resize rounded-full transition-colors hover:bg-accent/40 active:bg-accent/70 md:flex"
        @mousedown="startResize('left')"
      />

      <VariablesPanel
        v-model:variables="variables"
        v-model:ipBindingEnabled="ipBindingEnabled"
        class="w-full md:w-auto"
        :style="{ flex: windowWidth < 768 ? 'none' : `${midColWidth} 1 0%` }"
        @add-variable="handleAddVariable"
        @remove-variable="handleRemoveVariable"
        @expand-syntax="handleExpandSyntax"
        @show-syntax-help="showSyntaxHelp = true"
      />

      <div
        class="z-20 hidden w-1 flex-shrink-0 cursor-col-resize rounded-full transition-colors hover:bg-accent/40 active:bg-accent/70 md:flex"
        @mousedown="startResize('right')"
      />

      <OutputPreview
        :output-blocks="outputBlocks"
        :is-building="isBuilding"
        :ip-binding-enabled="ipBindingEnabled"
        :is-copied="isCopied"
        class="w-full md:w-auto"
        :style="{ flex: windowWidth < 768 ? 'none' : `${rightColWidth} 1 0%` }"
        @send-command="openSendModal"
        @send-task="openTaskModal"
        @download-all="downloadAll"
        @download-split="downloadSplit"
        @copy-all="handleCopyAll"
      />
    </main>

    <!-- 发送到命令管理弹窗 -->
    <SendCommandModal
      ref="sendCommandModalRef"
      :show="showSendModal"
      :output-blocks="outputBlocks"
      @close="closeSendModal"
      @success="handleSendSuccess"
    />

    <!-- 发送到任务执行弹窗 -->
    <SendTaskModal
      ref="sendTaskModalRef"
      :show="showTaskModal"
      :binding-preview="bindingPreview"
      :has-invalid-i-p="hasInvalidIP"
      :invalid-i-ps="invalidIPs"
      @close="closeTaskModal"
      @success="handleTaskSuccess"
    />

    <!-- 使用简介弹窗 -->
    <UsageHelpModal :show="showUsageHelp" @close="showUsageHelp = false" />

    <!-- 语法说明弹窗 -->
    <SyntaxHelpModal :show="showSyntaxHelp" @close="showSyntaxHelp = false" />
  </div>
</template>
