<template>
  <div class="space-y-3 rounded-lg border border-border bg-muted/30 p-3">
    <div class="flex items-center justify-between">
      <span class="text-xs font-semibold text-foreground">检查项分组树</span>
      <div class="flex items-center gap-2">
        <Badge size="sm">共 {{ totalGroups }} 组</Badge>
        <Button type="button" variant="ghost" size="sm" class="text-primary" @click="addRootGroup">
          <Plus class="size-3.5" aria-hidden="true" />
          新增根分组
        </Button>
      </div>
    </div>

    <div class="flex gap-3">
      <!-- 分组树 -->
      <div class="max-h-64 w-60 shrink-0 overflow-auto rounded border border-border bg-card p-2">
        <div
          v-if="groups.length > 0"
          role="tree"
          aria-label="检查项分组树"
        >
          <div
            v-for="entry in visibleTreeNodes"
            :key="entry.node.code"
            role="treeitem"
            :aria-level="entry.depth + 1"
            :aria-expanded="entry.node.children?.length ? !collapsedCodes.has(entry.node.code) : undefined"
            :aria-selected="currentCode === entry.node.code"
            :tabindex="focusableCode === entry.node.code ? 0 : -1"
            class="flex cursor-pointer items-center gap-1 rounded-sm py-1 pr-2 text-xs outline-none select-none focus-visible:ring-2 focus-visible:ring-ring"
            :class="currentCode === entry.node.code ? 'bg-primary/10 text-primary' : 'text-foreground hover:bg-muted'"
            :style="{ paddingLeft: `${entry.depth * 16 + 4}px` }"
            @click="handleNodeClick(entry.node)"
            @focus="focusedCode = entry.node.code"
            @keydown="handleTreeKeydown($event, entry)"
          >
            <Button
              v-if="entry.node.children?.length"
              type="button"
              variant="ghost"
              size="sm"
              tabindex="-1"
              class="size-5 shrink-0 p-0 text-muted-foreground"
              :aria-label="`${collapsedCodes.has(entry.node.code) ? '展开' : '折叠'} ${entry.node.name || entry.node.code}`"
              @click.stop="toggleNode(entry.node.code)"
            >
              <ChevronRight v-if="collapsedCodes.has(entry.node.code)" class="size-3.5" aria-hidden="true" />
              <ChevronDown v-else class="size-3.5" aria-hidden="true" />
            </Button>
            <span v-else class="size-5 shrink-0" aria-hidden="true" />
            <span class="whitespace-nowrap">
              {{ entry.node.name || entry.node.code }}
              <span class="text-muted-foreground">({{ (entry.node.itemCodes || []).length }})</span>
            </span>
          </div>
        </div>
        <div v-else class="p-2 text-[11px] text-muted-foreground">
          暂无分组，旧模板按扁平列表展示。
        </div>
      </div>

      <!-- 节点编辑区 -->
      <div v-if="current" class="min-w-0 flex-1 space-y-2">
        <div class="grid grid-cols-2 gap-2">
          <label class="block">
            <span class="mb-1 block text-[11px] text-muted-foreground">分组编码（唯一）</span>
            <Input :model-value="current.code" size="sm" disabled />
          </label>
          <label class="block">
            <span class="mb-1 block text-[11px] text-muted-foreground">分组名称</span>
            <Input v-model="form.name" size="sm" placeholder="如 系统资源" />
          </label>
        </div>

        <div class="space-y-2">
          <div class="text-[11px] text-muted-foreground">归属检查项</div>
          <div v-if="form.itemCodes.length" class="flex flex-wrap gap-1">
            <Badge v-for="code in form.itemCodes" :key="code" size="sm" class="gap-1">
              {{ code }}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class="size-4 p-0"
                :aria-label="`移除检查项 ${code}`"
                @click="setItemSelected(code, false)"
              >
                <X class="size-3" aria-hidden="true" />
              </Button>
            </Badge>
          </div>
          <Input
            v-model="itemCodeQuery"
            size="sm"
            placeholder="选择该分组下的检查项编码（可筛选）"
            aria-label="筛选检查项编码"
          />
          <div
            role="group"
            aria-label="归属检查项"
            class="max-h-32 space-y-1 overflow-auto rounded-md border border-border bg-background p-2"
          >
            <div v-for="code in filteredItemCodes" :key="code">
              <Checkbox
                :model-value="form.itemCodes.includes(code)"
                :label="code"
                @update:model-value="setItemSelected(code, Boolean($event))"
              />
            </div>
            <p v-if="!filteredItemCodes.length" class="text-[11px] text-muted-foreground">
              {{ itemCodes.length ? '无匹配检查项' : '暂无检查项' }}
            </p>
          </div>
        </div>

        <label class="block">
          <span class="mb-1 block text-[11px] text-muted-foreground">父分组（变更即移动节点）</span>
          <select
            v-model="form.parentCode"
            class="h-8 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">留空为根分组</option>
            <option v-for="opt in parentOptions" :key="opt.code" :value="opt.code">{{ opt.name }}</option>
          </select>
        </label>

        <div class="flex items-center gap-2 pt-1">
          <Button type="button" size="sm" @click="saveCurrent">应用修改</Button>
          <Button type="button" variant="ghost" size="sm" class="border border-border" @click="addChildGroup">
            新增子分组
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="border border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
            @click="deleteCurrent"
          >
            删除该分组
          </Button>
        </div>
      </div>
      <div v-else class="flex-1 text-[11px] text-muted-foreground">
        选择左侧分组节点进行编辑。
      </div>
    </div>
    <p v-if="statusMessage" role="status" class="text-xs text-muted-foreground">{{ statusMessage }}</p>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch } from 'vue'
import { ChevronDown, ChevronRight, Plus, X } from '@lucide/vue'
import { Badge, Button, Checkbox, Input } from '@/shared/components/ui'
import type { InspectionGroup } from '@/services/inspectionApi'

const props = defineProps<{
  groups: InspectionGroup[]
  itemCodes: string[]
}>()

const emit = defineEmits<{
  (e: 'update:groups', groups: InspectionGroup[]): void
}>()

type VisibleTreeNode = {
  node: InspectionGroup
  depth: number
  parentCode: string | null
}

const currentCode = ref('')
const focusedCode = ref('')
const collapsedCodes = ref(new Set<string>())
const itemCodeQuery = ref('')
const statusMessage = ref('')
const form = reactive<{ name: string; itemCodes: string[]; parentCode: string }>({
  name: '',
  itemCodes: [],
  parentCode: '',
})

const current = computed<InspectionGroup | null>(() => findNode(props.groups, currentCode.value))
const totalGroups = computed(() => countNodes(props.groups))
const filteredItemCodes = computed(() => {
  const query = itemCodeQuery.value.toLowerCase()
  return props.itemCodes.filter((code) => code.toLowerCase().includes(query))
})
const visibleTreeNodes = computed<VisibleTreeNode[]>(() => {
  const out: VisibleTreeNode[] = []
  function visit(nodes: InspectionGroup[], depth: number, parentCode: string | null) {
    for (const node of nodes) {
      out.push({ node, depth, parentCode })
      if (!collapsedCodes.value.has(node.code)) visit(node.children ?? [], depth + 1, node.code)
    }
  }
  visit(props.groups, 0, null)
  return out
})
const focusableCode = computed(() => {
  const nodes = visibleTreeNodes.value
  return (
    nodes.find(({ node }) => node.code === focusedCode.value)?.node.code ??
    nodes.find(({ node }) => node.code === currentCode.value)?.node.code ??
    nodes[0]?.node.code ??
    ''
  )
})

// 数据整体替换时与默认全部展开的树保持一致。
watch(
  () => props.groups,
  () => {
    collapsedCodes.value = new Set<string>()
  },
)

// 父分组候选：排除自身及其子树，避免形成环路
const parentOptions = computed(() => {
  const excluded = new Set<string>()
  if (current.value) collectCodes([current.value], excluded)
  const out: { code: string; name: string }[] = []
  flatten(props.groups, (node) => {
    if (!excluded.has(node.code)) out.push({ code: node.code, name: node.name || node.code })
  })
  return out
})

watch(
  current,
  (node) => {
    if (!node) {
      form.name = ''
      form.itemCodes = []
      form.parentCode = ''
      return
    }
    form.name = node.name || ''
    form.itemCodes = [...(node.itemCodes ?? [])]
    form.parentCode = findParentCode(props.groups, node.code) ?? ''
  },
  { immediate: true },
)

function handleNodeClick(data: InspectionGroup) {
  currentCode.value = data.code
  if (data.children?.length) toggleNode(data.code)
}

function toggleNode(code: string) {
  const next = new Set(collapsedCodes.value)
  if (next.has(code)) next.delete(code)
  else next.add(code)
  collapsedCodes.value = next
}

function handleTreeKeydown(event: KeyboardEvent, entry: VisibleTreeNode) {
  if (event.target !== event.currentTarget) return

  const nodes = visibleTreeNodes.value
  const index = nodes.findIndex(({ node }) => node.code === entry.node.code)
  let nextIndex = index

  switch (event.key) {
    case 'ArrowDown':
      nextIndex = Math.min(index + 1, nodes.length - 1)
      break
    case 'ArrowUp':
      nextIndex = Math.max(index - 1, 0)
      break
    case 'ArrowRight':
      if (entry.node.children?.length) {
        if (collapsedCodes.value.has(entry.node.code)) toggleNode(entry.node.code)
        else nextIndex = Math.min(index + 1, nodes.length - 1)
      }
      break
    case 'ArrowLeft':
      if (entry.node.children?.length && !collapsedCodes.value.has(entry.node.code)) {
        toggleNode(entry.node.code)
      } else if (entry.parentCode !== null) {
        nextIndex = nodes.findIndex(({ node }) => node.code === entry.parentCode)
      }
      break
    case 'Home':
      nextIndex = 0
      break
    case 'End':
      nextIndex = nodes.length - 1
      break
    case 'Enter':
    case ' ':
      handleNodeClick(entry.node)
      break
    default:
      return
  }

  event.preventDefault()
  if (nextIndex !== index && nextIndex >= 0 && event.currentTarget instanceof HTMLElement) {
    event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="treeitem"]')[nextIndex]?.focus()
  }
}

function setItemSelected(code: string, selected: boolean) {
  if (selected) {
    if (!form.itemCodes.includes(code)) form.itemCodes.push(code)
  } else {
    form.itemCodes = form.itemCodes.filter((itemCode) => itemCode !== code)
  }
}

// ==================== 纯函数（不可变树操作） ====================

function cloneTree(nodes: InspectionGroup[]): InspectionGroup[] {
  return (nodes ?? []).map((node) => ({
    code: node.code,
    name: node.name,
    itemCodes: [...(node.itemCodes ?? [])],
    children: cloneTree(node.children ?? []),
  }))
}

function findNode(nodes: InspectionGroup[], code: string): InspectionGroup | null {
  for (const node of nodes ?? []) {
    if (node.code === code) return node
    const hit = findNode(node.children ?? [], code)
    if (hit) return hit
  }
  return null
}

function findParentCode(nodes: InspectionGroup[], code: string): string | null {
  for (const node of nodes ?? []) {
    if ((node.children ?? []).some((child) => child.code === code)) return node.code
    const hit = findParentCode(node.children ?? [], code)
    if (hit !== null) return hit
  }
  return null
}

function removeNode(nodes: InspectionGroup[], code: string): InspectionGroup[] {
  return (nodes ?? [])
    .filter((node) => node.code !== code)
    .map((node) => ({ ...node, children: removeNode(node.children ?? [], code) }))
}

function appendChild(nodes: InspectionGroup[], parentCode: string, child: InspectionGroup): InspectionGroup[] {
  return (nodes ?? []).map((node) => {
    if (node.code === parentCode) {
      return { ...node, children: [...(node.children ?? []), child] }
    }
    return { ...node, children: appendChild(node.children ?? [], parentCode, child) }
  })
}

function countNodes(nodes: InspectionGroup[]): number {
  return (nodes ?? []).reduce((sum, node) => sum + 1 + countNodes(node.children ?? []), 0)
}

function collectCodes(nodes: InspectionGroup[], acc: Set<string>) {
  for (const node of nodes ?? []) {
    acc.add(node.code)
    collectCodes(node.children ?? [], acc)
  }
}

function flatten(nodes: InspectionGroup[], visit: (node: InspectionGroup) => void) {
  for (const node of nodes ?? []) {
    visit(node)
    flatten(node.children ?? [], visit)
  }
}

function uniqueCode(nodes: InspectionGroup[]): string {
  const used = new Set<string>()
  collectCodes(nodes, used)
  let i = 1
  while (used.has(`group_${i}`)) i++
  return `group_${i}`
}

// ==================== 交互动作 ====================

function commit(next: InspectionGroup[], focusCode = '') {
  emit('update:groups', next)
  if (focusCode) currentCode.value = focusCode
}

function addRootGroup() {
  const tree = cloneTree(props.groups)
  const code = uniqueCode(tree)
  tree.push({ code, name: `新分组 ${countNodes(tree) + 1}`, itemCodes: [], children: [] })
  commit(tree, code)
}

function addChildGroup() {
  if (!current.value) return
  const tree = cloneTree(props.groups)
  const code = uniqueCode(tree)
  const parentCode = current.value.code
  const next = appendChild(tree, parentCode, {
    code,
    name: `新子分组 ${countNodes(tree) + 1}`,
    itemCodes: [],
    children: [],
  })
  commit(next, code)
}

function saveCurrent() {
  const node = current.value
  if (!node) return

  const tree = cloneTree(props.groups)
  const moved = findNode(tree, node.code)
  if (!moved) return

  moved.name = form.name.trim() || moved.code
  moved.itemCodes = [...form.itemCodes]

  const targetParent = form.parentCode || ''
  const pruned = removeNode(tree, node.code)
  const next =
    targetParent && findNode(pruned, targetParent)
      ? appendChild(pruned, targetParent, moved)
      : [...pruned, moved]

  commit(next, node.code)
  statusMessage.value = '分组已更新，请点击「保存分组」持久化'
}

function deleteCurrent() {
  const node = current.value
  if (!node) return
  const next = removeNode(cloneTree(props.groups), node.code)
  currentCode.value = ''
  commit(next)
  statusMessage.value = '分组已删除，请点击「保存分组」持久化'
}
</script>
