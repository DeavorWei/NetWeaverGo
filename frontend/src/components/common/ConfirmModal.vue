<template>
  <Teleport to="body">
    <div
      v-if="show"
      class="fixed inset-0 z-[1100] flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
    >
      <!-- 背景遮罩 -->
      <div
        class="absolute inset-0 bg-black/45 dark:bg-black/65"
        @click="handleCancel"
      ></div>

      <!-- 弹窗内容 -->
      <div
        class="animate-slide-in relative mx-4 w-full max-w-sm rounded-xl border border-border bg-card p-5 text-foreground shadow-xl"
      >
        <!-- 图标和标题 -->
        <div class="mb-3 flex items-start gap-3">
          <div :class="iconWrapperClass">
            <component :is="iconComponent" class="size-4" aria-hidden="true" />
          </div>
          <div class="min-w-0 flex-1">
            <h3 :id="titleId" class="text-base font-semibold text-foreground">{{ title }}</h3>
            <p v-if="subtitle" class="mt-0.5 text-xs text-muted-foreground">
              {{ subtitle }}
            </p>
          </div>
        </div>

        <!-- 提示信息 -->
        <div class="mb-5 text-sm leading-relaxed text-text-secondary">
          <slot>{{ message }}</slot>
        </div>

        <!-- 操作按钮 -->
        <div class="flex items-center justify-end gap-2">
          <Button variant="outline" :disabled="isLoading" @click="handleCancel">
            {{ cancelText }}
          </Button>
          <Button
            :variant="type === 'danger' ? 'destructive' : 'default'"
            :loading="isLoading"
            @click="handleConfirm"
          >
            {{ isLoading ? loadingText : confirmText }}
          </Button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, watch, ref, useId } from "vue";
import { AlertCircle, AlertTriangle, Info } from "@lucide/vue";
import { Button } from "@/shared/components/ui";

interface Props {
  show: boolean;
  type?: "danger" | "warning" | "info";
  title: string;
  subtitle?: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  loadingText?: string;
  loading?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  type: "warning",
  subtitle: "",
  message: "",
  confirmText: "确认",
  cancelText: "取消",
  loadingText: "处理中...",
  loading: false,
});

interface Emits {
  (e: "update:show", value: boolean): void;
  (e: "confirm"): void;
  (e: "cancel"): void;
}

const emit = defineEmits<Emits>();
const titleId = useId();

const internalLoading = ref(false);
const isLoading = computed(() => props.loading || internalLoading.value);

const iconComponent = computed(() => {
  const icons = {
    danger: AlertCircle,
    warning: AlertTriangle,
    info: Info,
  };
  return icons[props.type];
});

const iconWrapperClass = computed(() => {
  const classes = {
    danger: "flex size-8 shrink-0 items-center justify-center rounded-lg bg-error-bg text-error",
    warning: "flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-bg text-warning",
    info: "flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent-bg text-accent",
  };
  return classes[props.type];
});

const handleCancel = () => {
  if (isLoading.value) return;
  emit("update:show", false);
  emit("cancel");
};

const handleConfirm = () => {
  if (isLoading.value) return;
  emit("confirm");
};

watch(
  () => props.show,
  (newShow) => {
    if (!newShow) {
      internalLoading.value = false;
    }
  },
);

defineExpose({
  setLoading: (value: boolean) => {
    internalLoading.value = value;
  },
});
</script>
