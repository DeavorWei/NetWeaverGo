<script setup lang="ts" generic="T extends object">
import { computed, ref } from 'vue'
import { ArrowUpDown, ArrowUp, ArrowDown, Loader2, Search } from '@lucide/vue'
import { FlexRender, getCoreRowModel, getSortedRowModel, getFilteredRowModel, useVueTable, type ColumnDef, type SortingState, type RowSelectionState } from '@tanstack/vue-table'
import EmptyState from '../ui/EmptyState.vue'
import { cn } from '@/shared/utils/cn'

const props = withDefaults(defineProps<{
  data: T[]
  columns: ColumnDef<T, unknown>[]
  selectable?: boolean
  selectedKeys?: (string | number)[]
  rowKey?: string | ((row: T) => string | number)
  loading?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  class?: string
}>(), { selectable: false, selectedKeys: () => [], rowKey: 'id', loading: false, searchable: true, searchPlaceholder: '搜索…', class: '' })
const emit = defineEmits<{ 'update:selectedKeys': [keys: (string | number)[]] }>()
const sorting = ref<SortingState>([])
const search = ref('')
function keyFor(row: T, index: number): string | number {
  if (typeof props.rowKey === 'function') return props.rowKey(row)
  const key: unknown = Reflect.get(row, props.rowKey)
  return typeof key === 'string' || typeof key === 'number' ? key : index
}
const selection = computed<RowSelectionState>(() => Object.fromEntries(props.selectedKeys.map(key => [String(key), true])))
const table = useVueTable({
  get data() { return props.data },
  get columns() { return props.columns },
  getRowId: (row, index) => String(keyFor(row, index)),
  get enableRowSelection() { return props.selectable },
  state: {
    get sorting() { return sorting.value },
    get globalFilter() { return search.value },
    get rowSelection() { return selection.value },
  },
  onSortingChange: updater => { sorting.value = typeof updater === 'function' ? updater(sorting.value) : updater },
  onGlobalFilterChange: updater => { search.value = typeof updater === 'function' ? String(updater(search.value)) : String(updater) },
  onRowSelectionChange: updater => {
    const next = typeof updater === 'function' ? updater(selection.value) : updater
    const keys = new Map(props.data.map((row, index) => [String(keyFor(row, index)), keyFor(row, index)]))
    for (const key of props.selectedKeys) if (!keys.has(String(key))) keys.set(String(key), key)
    emit('update:selectedKeys', Object.keys(next).filter(key => next[key]).map(key => keys.get(key) ?? key))
  },
  globalFilterFn: 'includesString',
  getCoreRowModel: getCoreRowModel(),
  getSortedRowModel: getSortedRowModel(),
  getFilteredRowModel: getFilteredRowModel(),
})
</script>

<template>
  <section :class="cn('min-w-0 overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-card', props.class)" :aria-busy="loading">
    <div v-if="searchable || $slots.toolbar" class="flex flex-wrap items-center gap-2 border-b border-border p-2.5">
      <label v-if="searchable" class="relative">
        <Search class="absolute left-2.5 top-2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <input v-model="search" type="search" aria-label="搜索表格" :placeholder="searchPlaceholder" class="h-7 w-56 max-w-full rounded-lg border border-input bg-card pl-8 pr-2 text-xs outline-none focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-accent/15" />
      </label>
      <slot name="toolbar" :table="table" />
    </div>
    <div class="overflow-x-auto">
      <table class="w-full text-left text-xs">
        <thead class="border-b border-border bg-muted/60 text-text-secondary">
          <tr v-for="group in table.getHeaderGroups()" :key="group.id">
            <th v-if="selectable" scope="col" class="w-8 px-2 py-2">
              <input type="checkbox" aria-label="选择全部行" :checked="table.getIsAllRowsSelected()" :indeterminate="table.getIsSomeRowsSelected()" :disabled="loading || !table.getRowModel().rows.length" class="accent-primary" @change="table.toggleAllRowsSelected(($event.target as HTMLInputElement).checked)" />
            </th>
            <th v-for="header in group.headers" :key="header.id" :colspan="header.colSpan" :aria-sort="header.column.getIsSorted() === 'asc' ? 'ascending' : header.column.getIsSorted() === 'desc' ? 'descending' : undefined" class="px-2 py-2 font-medium">
              <template v-if="!header.isPlaceholder">
                <button v-if="header.column.getCanSort()" type="button" class="inline-flex items-center gap-1 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" @click="header.column.toggleSorting()">
                  <FlexRender :render="header.column.columnDef.header" :props="header.getContext()" />
                  <ArrowUp v-if="header.column.getIsSorted() === 'asc'" class="size-3" aria-hidden="true" />
                  <ArrowDown v-else-if="header.column.getIsSorted() === 'desc'" class="size-3" aria-hidden="true" />
                  <ArrowUpDown v-else class="size-3" aria-hidden="true" />
                </button>
                <FlexRender v-else :render="header.column.columnDef.header" :props="header.getContext()" />
              </template>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="loading"><td :colspan="Math.max(table.getVisibleLeafColumns().length + Number(selectable), 1)" class="p-8 text-center text-muted-foreground"><span role="status" class="inline-flex items-center gap-2"><Loader2 class="size-4 animate-spin" aria-hidden="true" />加载中…</span></td></tr>
          <template v-else>
            <tr v-for="row in table.getRowModel().rows" :key="row.id" :class="cn('border-b border-border last:border-0 hover:bg-muted/50', row.getIsSelected() && 'bg-accent-bg')" :aria-selected="selectable ? row.getIsSelected() : undefined">
              <td v-if="selectable" class="px-2 py-1.5"><input type="checkbox" :aria-label="`选择行 ${row.id}`" :checked="row.getIsSelected()" class="accent-primary" @change="row.toggleSelected(($event.target as HTMLInputElement).checked)" /></td>
              <td v-for="cell in row.getVisibleCells()" :key="cell.id" class="px-2 py-1.5"><FlexRender :render="cell.column.columnDef.cell" :props="cell.getContext()" /></td>
            </tr>
            <tr v-if="!table.getRowModel().rows.length"><td :colspan="Math.max(table.getVisibleLeafColumns().length + Number(selectable), 1)"><slot name="empty"><EmptyState /></slot></td></tr>
          </template>
        </tbody>
      </table>
    </div>
  </section>
</template>
