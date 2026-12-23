<template>
  <div class="flex items-center justify-between">
    <!-- 搜索组件 -->
    <div class="flex items-center gap-2">
      <Select
        v-model="localSearchType"
        :options="searchOptions"
        class="w-30"
      />

      <div class="relative w-65 [&_input]:pl-9">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          v-model="localSearchQuery"
          :placeholder="'搜索' + currentSearchLabel + '...'"
          clearable
          class="w-full"
          @clear="handleReset"
        />
      </div>
    </div>

    <!-- 新增按钮 -->
    <Button variant="default" class="gap-2" @click="$emit('add')">
      <Plus class="size-4" aria-hidden="true" />
      新增设备
    </Button>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { Search, Plus } from "@lucide/vue";
import { Button, Input, Select } from "@/shared/components/ui";
import type { SearchType, SearchOption } from "@/composables/useDeviceSearch";

// Props
interface Props {
  searchType: SearchType;
  searchQuery: string;
  searchOptions: SearchOption[];
}

const props = defineProps<Props>();

// Emits
interface Emits {
  (e: "update:searchType", value: SearchType): void;
  (e: "update:searchQuery", value: string): void;
  (e: "reset"): void;
  (e: "add"): void;
}

const emit = defineEmits<Emits>();

// 本地状态
const localSearchType = ref<SearchType>(props.searchType);
const localSearchQuery = ref(props.searchQuery);

// 当前搜索类型的标签
const currentSearchLabel = computed(() => {
  const opt = props.searchOptions.find(
    (o) => o.value === localSearchType.value,
  );
  return opt ? opt.label : "";
});

// 同步外部 props
watch(
  () => props.searchType,
  (val) => {
    localSearchType.value = val;
  },
);
watch(
  () => props.searchQuery,
  (val) => {
    localSearchQuery.value = val;
  },
);

// 同步内部状态到外部
watch(localSearchType, (val) => {
  emit("update:searchType", val);
});
watch(localSearchQuery, (val) => {
  emit("update:searchQuery", val);
});

// 重置搜索
function handleReset() {
  localSearchQuery.value = "";
  emit("reset");
}
</script>
