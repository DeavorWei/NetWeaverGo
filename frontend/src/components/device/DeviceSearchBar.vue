<template>
  <div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
    <!-- 搜索组件 -->
    <div class="flex items-center gap-2">
      <Select
        v-model="localSearchType"
        :options="searchOptions"
        class="w-28"
      />

      <div class="relative w-64">
        <Input
          v-model="localSearchQuery"
          :placeholder="'搜索' + currentSearchLabel + '...'"
          clearable
          class="w-full"
          @clear="handleReset"
        >
          <template #prefix>
            <Search class="size-3.5" aria-hidden="true" />
          </template>
        </Input>
      </div>
    </div>

    <div class="flex items-center gap-3">
      <span v-if="total !== undefined" class="text-xs text-muted-foreground tabular-nums">
        共 <strong class="font-medium text-foreground">{{ total }}</strong> 台设备
      </span>
      <Button v-if="showAdd" variant="default" @click="$emit('add')">
        <Plus class="size-4" aria-hidden="true" />
        新增设备
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { Search, Plus } from "@lucide/vue";
import { Button, Input, Select } from "@/shared/components/ui";
import type { SearchType, SearchOption } from "@/composables/useDeviceSearch";

interface Props {
  searchType: SearchType;
  searchQuery: string;
  searchOptions: SearchOption[];
  total?: number;
  showAdd?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  total: undefined,
  showAdd: true,
});

interface Emits {
  (e: "update:searchType", value: SearchType): void;
  (e: "update:searchQuery", value: SearchQuery): void;
  (e: "reset"): void;
  (e: "add"): void;
}

type SearchQuery = string;

const emit = defineEmits<Emits>();

const localSearchType = ref<SearchType>(props.searchType);
const localSearchQuery = ref<string>(props.searchQuery);

const currentSearchLabel = computed(() => {
  const opt = props.searchOptions.find((o) => o.value === localSearchType.value);
  return opt ? opt.label : "";
});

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

watch(localSearchType, (val) => {
  emit("update:searchType", val);
});
watch(localSearchQuery, (val) => {
  emit("update:searchQuery", val);
});

function handleReset() {
  localSearchQuery.value = "";
  emit("reset");
}
</script>
