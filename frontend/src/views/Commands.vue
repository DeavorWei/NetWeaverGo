<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="命令管理"
      description="维护可复用的设备 CLI 命令组与标签分类"
    >
      <template #actions>
        <Button @click="openCreateModal">
          <Plus class="size-4" aria-hidden="true" />
          新建命令组
        </Button>
      </template>
    </PageHeader>

    <!-- 搜索和筛选栏 -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-3">
        <div class="w-72">
          <Input
            v-model="searchKeyword"
            placeholder="搜索命令组名称或描述..."
            clearable
            class="w-full"
          >
            <template #prefix>
              <Search class="size-3.5" aria-hidden="true" />
            </template>
          </Input>
        </div>
        <div class="flex items-center gap-2">
          <span class="whitespace-nowrap text-xs text-muted-foreground">标签</span>
          <Select v-model="selectedTag" :options="tagOptions" placeholder="全部" class="w-32" />
        </div>
      </div>
      <span class="text-xs text-muted-foreground tabular-nums">
        共 <strong class="font-medium text-foreground">{{ filteredGroups.length }}</strong> 个命令组
      </span>
    </div>

    <!-- 命令组列表 -->
    <div class="scrollbar-custom relative min-h-0 flex-1 overflow-auto" :aria-busy="loading">
      <div
        v-if="loading"
        class="absolute inset-0 z-10 flex items-center justify-center bg-card/75"
        role="status"
        aria-live="polite"
      >
        <LoaderCircle class="size-5 animate-spin text-primary" aria-hidden="true" />
        <span class="sr-only">加载中...</span>
      </div>
      <EmptyState
        v-if="!loading && filteredGroups.length === 0"
        title="暂无命令组"
        description="点击「新建命令组」开始创建"
      />
      <div v-else class="grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <Card
          v-for="group in filteredGroups"
          :key="group.id"
          :padded="false"
          class="group/card flex flex-col overflow-hidden transition-colors hover:border-text-muted/40"
        >
          <!-- 卡片头部 -->
          <div class="flex items-start justify-between gap-2 px-4 py-3">
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <FileText class="size-4 shrink-0 text-primary" aria-hidden="true" />
                <h3 class="truncate text-sm font-semibold text-foreground">{{ group.name }}</h3>
              </div>
              <p class="mt-1 line-clamp-1 text-xs text-muted-foreground">{{ group.description || '暂无描述' }}</p>
            </div>
            <div class="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover/card:opacity-100 focus-within:opacity-100">
              <Tooltip content="编辑">
                <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-primary" aria-label="编辑" @click="openEditModal(group)">
                  <Pencil class="size-3.5" />
                </Button>
              </Tooltip>
              <Tooltip content="复制">
                <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-primary" aria-label="复制" @click="duplicateGroup(group.id)">
                  <Copy class="size-3.5" />
                </Button>
              </Tooltip>
              <Tooltip content="删除">
                <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-destructive" aria-label="删除" @click="confirmDelete(group)">
                  <Trash2 class="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </div>

          <!-- 命令预览 -->
          <div class="flex-1 px-4 pb-3">
            <div class="mb-1.5 flex items-center justify-between text-xs text-muted-foreground">
              <span class="tabular-nums">共 {{ group.commands.length }} 条命令</span>
              <Button variant="link" size="sm" class="h-auto p-0 text-xs" @click="openPreviewModal(group)">
                <Eye class="size-3.5" />
                预览
              </Button>
            </div>
            <div class="line-clamp-2 rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs text-text-secondary">
              {{ group.commands.slice(0, 2).join('; ') }}{{ group.commands.length > 2 ? '...' : '' }}
            </div>
          </div>

          <!-- 卡片底部 -->
          <div class="flex items-center justify-between gap-2 border-t border-border/70 px-4 py-2 text-xs text-muted-foreground">
            <div class="flex min-w-0 flex-wrap gap-1">
              <Badge v-for="tag in group.tags?.slice(0, 2)" :key="tag" variant="secondary" size="sm">{{ tag }}</Badge>
              <Badge v-if="group.tags && group.tags.length > 2" variant="secondary" size="sm">+{{ group.tags.length - 2 }}</Badge>
            </div>
            <span class="shrink-0 tabular-nums">{{ formatDate(group.updatedAt) }}</span>
          </div>
        </Card>
      </div>
    </div>

    <!-- 编辑/创建弹窗 -->
    <Dialog
      v-model:open="editModal.show"
      :title="editModal.isCreate ? '新建命令组' : '编辑命令组'"
      size="lg"
    >
      <div v-if="editModal.show" class="space-y-4">
        <div class="space-y-2">
          <label for="command-group-name" class="text-sm font-medium text-foreground">
            名称 <span class="text-destructive" aria-hidden="true">*</span>
          </label>
          <Input id="command-group-name" v-model="editModal.form.name" placeholder="输入命令组名称" aria-required="true" />
        </div>
        <div class="space-y-2">
          <label for="command-group-description" class="text-sm font-medium text-foreground">描述</label>
          <Input id="command-group-description" v-model="editModal.form.description" placeholder="输入命令组描述（可选）" />
        </div>
        <div class="space-y-2">
          <label for="command-group-tag" class="text-sm font-medium text-foreground">标签</label>
          <div class="flex flex-col gap-2 w-full">
            <div class="flex flex-wrap gap-2">
              <Badge v-for="(tag, idx) in editModal.form.tags" :key="idx" class="gap-1">
                {{ tag }}
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-4 w-4 p-0"
                  :aria-label="`移除标签 ${tag}`"
                  @click="removeTag(idx)"
                >
                  <X class="h-3 w-3" />
                </Button>
              </Badge>
            </div>
            <div class="flex gap-2">
              <Input
                id="command-group-tag"
                v-model="newTag"
                placeholder="添加标签"
                @keyup.enter="addTag"
                class="flex-1"
              />
              <Button variant="secondary" @click="addTag">添加</Button>
            </div>
          </div>
        </div>
        <div class="space-y-2">
          <label for="command-group-commands" class="text-sm font-medium text-foreground">
            命令列表 <span class="text-destructive" aria-hidden="true">*</span>
          </label>
          <Textarea
            id="command-group-commands"
            v-model="editModal.form.commandsText"
            :rows="10"
            class="font-mono text-sm"
            aria-required="true"
            aria-describedby="command-group-commands-help"
          />
          <p id="command-group-commands-help" class="text-xs text-muted-foreground">每行输入一条命令；以 # 开头的行为注释；空行将被忽略</p>
        </div>
      </div>
      <template #footer>
        <div class="flex justify-end gap-2">
          <Button variant="secondary" @click="closeEditModal">取消</Button>
          <Button :loading="editModal.saving" @click="saveGroup">
            保存
          </Button>
        </div>
      </template>
    </Dialog>

    <!-- 命令预览弹窗 -->
    <Dialog
      v-model:open="previewModal.show"
      title="命令组预览"
      :description="previewModal.group?.name"
      size="xl"
    >
      <div v-if="previewModal.show" class="space-y-4">
        <div class="flex gap-4">
          <div class="flex-1 space-y-1">
            <span class="text-xs font-medium text-muted-foreground uppercase">描述</span>
            <p class="text-sm text-foreground">{{ previewModal.group?.description || '暂无描述' }}</p>
          </div>
          <div class="flex-1 space-y-1">
            <span class="text-xs font-medium text-muted-foreground uppercase">标签</span>
            <div class="flex flex-wrap gap-1">
              <Badge v-for="tag in previewModal.group?.tags" :key="tag" size="sm">{{ tag }}</Badge>
              <span v-if="!previewModal.group?.tags || previewModal.group.tags.length === 0" class="text-xs text-muted-foreground">无标签</span>
            </div>
          </div>
        </div>

        <div class="space-y-1 flex h-64 flex-col">
          <span class="text-xs font-medium text-muted-foreground uppercase">命令列表 ({{ previewModal.group?.commands.length }} 条)</span>
          <div class="min-h-0 flex-1 border border-border rounded-lg overflow-auto bg-background p-2 font-mono text-sm">
            <div
              v-for="(cmd, idx) in previewModal.group?.commands"
              :key="idx"
              class="group/cmd flex items-start gap-2 px-2 py-1.5 hover:bg-muted transition-colors"
            >
              <span class="text-muted-foreground/50 w-6 text-right select-none mt-0.5">{{ idx + 1 }}</span>
              <span class="flex-1 text-foreground break-all mt-0.5">{{ cmd }}</span>
              <Tooltip content="复制命令">
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-7 w-7 shrink-0 p-0 text-primary opacity-0 group-hover/cmd:opacity-100 focus-visible:opacity-100"
                  aria-label="复制命令"
                  @click="copyCommand(cmd)"
                >
                  <Copy class="h-4 w-4" />
                </Button>
              </Tooltip>
            </div>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="flex justify-between items-center w-full">
          <span class="text-xs text-muted-foreground">更新于 {{ formatDate(previewModal.group?.updatedAt || '') }}</span>
          <div class="flex gap-2">
            <Button variant="secondary" @click="closePreviewModal">关闭</Button>
            <Button @click="copyAllCommands">
              <Copy class="h-4 w-4" />
              复制全部
            </Button>
          </div>
        </div>
      </template>
    </Dialog>

    <ConfirmDialog
      v-model:open="deleteModal.show"
      title="确认删除"
      :message="`确定要删除命令组「${deleteModal.group?.name || ''}」吗？此操作无法撤销。`"
      variant="destructive"
      @confirm="deleteGroup"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { Plus, Search, FileText, Pencil, Copy, Trash2, Eye, X, LoaderCircle } from '@lucide/vue'
import { Button, Input, Textarea, Select, Badge, Card, Dialog, ConfirmDialog, EmptyState, Tooltip, PageHeader } from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import type { CommandGroup } from '../services/api'
import { CommandGroupAPI } from '../services/api'
import { getLogger } from '@/utils/logger'

const logger = getLogger()

// 提取错误消息的辅助函数（修复问题08：前端错误处理不完整）
function extractErrorMessage(err: unknown): string {
  if (!err) return '未知错误'
  
  // 标准 Error 对象
  if (err instanceof Error) return err.message
  
  // 带 message 属性的对象
  if (typeof err === 'object' && 'message' in err && err.message) return String(err.message)
  
  // 字符串
  if (typeof err === 'string') return err
  
  // 其他情况：尝试 JSON 序列化
  try {
    return JSON.stringify(err) ?? '未知错误'
  } catch {
    return '未知错误'
  }
}

const loading = ref(true)
const groups = ref<CommandGroup[]>([])
const searchKeyword = ref('')
const selectedTag = ref('')

// 编辑弹窗状态
const editModal = ref({
  show: false,
  isCreate: true,
  editingId: 0 as number,
  form: {
    name: '',
    description: '',
    tags: [] as string[],
    commandsText: ''
  },
  saving: false
})

const newTag = ref('')

// 预览弹窗状态
const previewModal = ref({
  show: false,
  group: null as CommandGroup | null
})

// 删除确认弹窗状态
const deleteModal = ref({
  show: false,
  group: null as CommandGroup | null
})

// 计算所有标签
const allTags = computed(() => {
  const tagSet = new Set<string>()
  groups.value.forEach(g => {
    g.tags?.forEach(t => tagSet.add(t))
  })
  return Array.from(tagSet)
})

const tagOptions = computed(() => [
  { label: '全部', value: '' },
  ...allTags.value.map(tag => ({ label: tag, value: tag }))
])

// 过滤后的命令组列表
const filteredGroups = computed(() => {
  let result = groups.value
  
  if (searchKeyword.value) {
    const keyword = searchKeyword.value.toLowerCase()
    result = result.filter(g => 
      g.name.toLowerCase().includes(keyword) ||
      g.description?.toLowerCase().includes(keyword)
    )
  }
  
  if (selectedTag.value) {
    result = result.filter(g => g.tags?.includes(selectedTag.value))
  }
  
  return result
})

// 格式化日期
function formatDate(dateStr: string) {
  if (!dateStr) return '-'
  try {
    const date = new Date(dateStr)
    return date.toLocaleString('zh-CN', { 
      year: 'numeric', 
      month: '2-digit', 
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return dateStr
  }
}

// 加载命令组列表
async function loadGroups() {
  loading.value = true
  try {
    const result = await CommandGroupAPI.listCommandGroups()
    groups.value = result || []
  } catch (err: unknown) {
    logger.error('加载命令组失败', 'Commands', err)
    groups.value = []
  } finally {
    loading.value = false
  }
}

// 打开创建弹窗
function openCreateModal() {
  editModal.value = {
    show: true,
    isCreate: true,
    editingId: 0,
    form: {
      name: '',
      description: '',
      tags: [],
      commandsText: ''
    },
    saving: false
  }
  newTag.value = ''
}

// 打开编辑弹窗
function openEditModal(group: CommandGroup) {
  editModal.value = {
    show: true,
    isCreate: false,
    editingId: group.id,
    form: {
      name: group.name,
      description: group.description || '',
      tags: [...(group.tags || [])],
      commandsText: group.commands.join('\n')
    },
    saving: false
  }
  newTag.value = ''
}

// 关闭编辑弹窗
function closeEditModal() {
  editModal.value.show = false
}

// 添加标签（修复问题12：前端标签验证不完整）
function addTag() {
  const tag = newTag.value.trim()
  
  // 验证标签
  if (!tag) return
  
  // 长度验证
  if (tag.length > 20) {
    toast.warning('标签长度不能超过20个字符')
    return
  }
  
  // 字符集验证（中文、英文、数字、下划线、短横线）
  const validPattern = /^[\u4e00-\u9fa5a-zA-Z0-9_-]+$/
  if (!validPattern.test(tag)) {
    toast.warning('标签只能包含中文、英文、数字、下划线和短横线')
    return
  }
  
  // 去重验证
  if (editModal.value.form.tags.includes(tag)) {
    toast.warning('标签已存在')
    return
  }
  
  editModal.value.form.tags.push(tag)
  newTag.value = ''
}

// 移除标签
function removeTag(index: number) {
  editModal.value.form.tags.splice(index, 1)
}

// 保存命令组
async function saveGroup() {
  if (editModal.value.saving) return
  
  const { name, description, tags, commandsText } = editModal.value.form
  
  if (!name.trim()) {
    toast.warning('请输入命令组名称')
    return
  }
  
  // 解析命令
  const commands = commandsText.split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
  
  if (commands.length === 0) {
    toast.warning('命令列表不能为空')
    return
  }
  
  editModal.value.saving = true
  
  try {
    const groupData = {
      name: name.trim(),
      description: description.trim(),
      tags: tags,
      commands: commands
    } as Partial<CommandGroup>
    
    if (editModal.value.isCreate) {
      await CommandGroupAPI.createCommandGroup(groupData as CommandGroup)
      toast.success('命令组创建成功')
    } else {
      await CommandGroupAPI.updateCommandGroup(editModal.value.editingId, groupData as CommandGroup)
      toast.success('命令组更新成功')
    }
    
    closeEditModal()
    await loadGroups()
  } catch (err: unknown) {
    logger.error('保存命令组失败', 'Commands', err)
    toast.error('保存失败: ' + extractErrorMessage(err))
  } finally {
    editModal.value.saving = false
  }
}

// 复制命令组
async function duplicateGroup(id: number) {
  try {
    await CommandGroupAPI.duplicateCommandGroup(id)
    toast.success('命令组复制成功')
    await loadGroups()
  } catch (err: unknown) {
    logger.error('复制命令组失败', 'Commands', err)
    toast.error('复制失败: ' + extractErrorMessage(err))
  }
}

// 确认删除
function confirmDelete(group: CommandGroup) {
  deleteModal.value = {
    show: true,
    group: group
  }
}

async function deleteGroup() {
  const group = deleteModal.value.group
  if (!group) return
  deleteModal.value.show = false

  try {
    await CommandGroupAPI.deleteCommandGroup(group.id)
    toast.success('命令组删除成功')
    await loadGroups()
  } catch (err: unknown) {
    logger.error('删除命令组失败', 'Commands', err)
    toast.error('删除失败: ' + extractErrorMessage(err))
  }
}

// 打开预览弹窗
function openPreviewModal(group: CommandGroup) {
  previewModal.value = {
    show: true,
    group: group
  }
}

// 关闭预览弹窗
function closePreviewModal() {
  previewModal.value.show = false
}

// 复制单条命令
async function copyCommand(command: string) {
  try {
    await navigator.clipboard.writeText(command)
    toast.success('命令已复制到剪贴板')
  } catch (err: unknown) {
    logger.error('复制失败', 'Commands', err)
    toast.error('复制失败')
  }
}

// 复制全部命令
async function copyAllCommands() {
  if (!previewModal.value.group) return
  try {
    const commands = previewModal.value.group.commands.join('\n')
    await navigator.clipboard.writeText(commands)
    toast.success('已复制全部命令')
  } catch (err: unknown) {
    logger.error('复制失败', 'Commands', err)
    toast.error('复制失败')
  }
}

onMounted(() => {
  loadGroups()
})
</script>
