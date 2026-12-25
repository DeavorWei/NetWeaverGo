<template>
  <Dialog v-model:open="dialogOpen" :title="dialogTitle" size="sm">
    <div v-if="show">
      <div class="mb-4 text-sm text-text-secondary">
        将选中的设备的{{ batchFieldLabel }}修改为：
      </div>

      <form class="mb-4" novalidate @submit.prevent="handleSubmit">
        <Select
          v-if="field === 'protocol'"
          v-model="inputValue"
          :options="protocolOptions"
          class="w-full"
        />

        <Input
          v-else-if="field === 'port'"
          v-model="inputValue"
          type="number"
          :min="1"
          :max="65535"
          placeholder="端口号"
          class="w-full"
          @blur="normalizePortValue"
        />

        <Input
          v-else-if="field === 'password'"
          v-model="inputValue"
          type="password"
          show-password
          :placeholder="`请输入${batchFieldLabel}`"
        />

        <div v-else-if="field === 'tag'" class="w-full">
          <Input
            v-model="inputValue"
            :placeholder="`请输入${batchFieldLabel} (多个用逗号分隔)`"
          />
          <div class="mt-1 text-[10px] text-text-muted leading-tight">
            提示：输入多个标签时请使用英文或中文逗号分隔。
          </div>
        </div>

        <Input
          v-else
          v-model="inputValue"
          :placeholder="`请输入${batchFieldLabel}`"
        />
      </form>

      <div v-if="errorMessage" class="mb-4 px-3 py-2 text-sm text-error bg-error-bg border border-error/30 rounded-lg">
        {{ errorMessage }}
      </div>
    </div>

    <template #footer>
      <Button type="button" variant="outline" @click="$emit('close')">取消</Button>
      <Button type="button" variant="default" :loading="isSaving" @click="handleSubmit">
        确定
      </Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch } from "vue";
import { Button, Dialog, Input, Select } from "@/shared/components/ui";

// 批量编辑字段类型
export type BatchField =
  | "group"
  | "protocol"
  | "port"
  | "username"
  | "password"
  | "tag";

// Props
interface Props {
  show: boolean;
  field: BatchField | null;
  selectedCount: number;
  validProtocols?: string[];
}

const props = withDefaults(defineProps<Props>(), {
  validProtocols: () => ["SSH", "SNMP", "TELNET"],
});

// Emits
interface Emits {
  (e: "close"): void;
  (e: "save", field: BatchField, value: string | number): void;
}

const emit = defineEmits<Emits>();

// 本地状态
const localValue = ref<string | number>("");
const errorMessage = ref("");
const isSaving = ref(false);

// 字段标签映射
const fieldLabels: Record<BatchField, string> = {
  protocol: "协议",
  port: "端口",
  username: "用户名",
  password: "密码",
  group: "分组",
  tag: "标签",
};

// 计算属性
const dialogOpen = computed({
  get: () => props.show,
  set: () => emit("close"),
});

const batchFieldLabel = computed(() => {
  return props.field ? fieldLabels[props.field] : "";
});

const dialogTitle = computed(() => {
  const count = props.selectedCount > 0 ? ` (${props.selectedCount} 台设备)` : "";
  return `批量修改${batchFieldLabel.value}${count}`;
});

const protocolOptions = computed(() =>
  props.validProtocols.map((protocol) => ({ label: protocol, value: protocol })),
);

const inputValue = computed({
  get: () => String(localValue.value),
  set: (value: string | number) => {
    localValue.value =
      props.field === "port" && value !== "" ? Number(value) : value;
  },
});

// 监听 show 变化，重置状态
watch(
  () => props.show,
  (newShow) => {
    if (newShow) {
      localValue.value = "";
      errorMessage.value = "";
      isSaving.value = false;
    }
  },
);

// 保持端口输入失焦时的范围约束。
function normalizePortValue() {
  if (localValue.value === "") return;

  const port = Number(localValue.value);
  if (!Number.isNaN(port)) {
    localValue.value = Math.min(65535, Math.max(1, port));
  }
}

// 提交表单
function handleSubmit() {
  if (!props.field) return;

  // 验证
  if (props.field === "port") {
    const port = Number(localValue.value);
    if (isNaN(port) || port < 1 || port > 65535) {
      errorMessage.value = "端口号必须在 1-65535 之间";
      return;
    }
  }

  if (props.field === "tag" && !localValue.value) {
    errorMessage.value = "请输入标签";
    return;
  }

  emit("save", props.field, localValue.value);
}

// 暴露方法供父组件使用
defineExpose({
  setSaving: (value: boolean) => {
    isSaving.value = value;
  },
  setError: (value: string) => {
    errorMessage.value = value;
  },
});
</script>
