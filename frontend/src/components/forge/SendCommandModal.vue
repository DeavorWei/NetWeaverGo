<script setup lang="ts">
import { ref, computed } from "vue";
import { CommandGroupAPI } from "../../services/api";
import type { CommandGroup } from "../../services/api";
import { getLogger } from '@/utils/logger'
import { Badge, Alert, Button, Dialog, Input } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import { FolderOpen, Package, X } from "@lucide/vue";

const logger = getLogger()

const props = defineProps<{
  show: boolean;
  outputBlocks: string[];
}>();

const emit = defineEmits<{
  close: [];
  success: [message: string, count: number, ids: string[]];
}>();

const dialogOpen = computed({
  get: () => props.show,
  set: () => emit("close"),
});

const saving = ref(false);
const mode = ref<"merge" | "split">("merge");
const form = ref({
  name: "",
  description: "从 ConfigForge 生成的配置",
  tags: ["ConfigForge"],
});
const newTag = ref("");

// 默认名称
const defaultGroupName = computed(() => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const hour = String(now.getHours()).padStart(2, "0");
  const minute = String(now.getMinutes()).padStart(2, "0");
  const second = String(now.getSeconds()).padStart(2, "0");
  return `ConfigForge_${year}${month}${day}_${hour}${minute}${second}`;
});

// 发送预览
const sendPreview = computed(() => {
  const count = props.outputBlocks.length;
  if (mode.value === "merge") {
    return {
      type: "merge",
      commandCount: count,
      message: `共 ${count} 条命令将被添加`,
      examples: [],
    };
  } else {
    const examples: string[] = [];
    const prefix = form.value.name || "ConfigForge_";
    for (let i = 0; i < Math.min(count, 3); i++) {
      examples.push(`${prefix}${String(i + 1).padStart(2, "0")}`);
    }
    return {
      type: "split",
      groupCount: count,
      message: `将创建 ${count} 个命令组`,
      examples,
    };
  }
});

// 重置表单
const resetForm = () => {
  mode.value = "merge";
  form.value = {
    name: defaultGroupName.value,
    description: "从 ConfigForge 生成的配置",
    tags: ["ConfigForge"],
  };
  newTag.value = "";
};

// 添加标签
const addTag = () => {
  const tag = newTag.value.trim();
  if (tag && !form.value.tags.includes(tag)) {
    form.value.tags.push(tag);
  }
  newTag.value = "";
};

// 删除标签
const removeTag = (index: number) => {
  form.value.tags.splice(index, 1);
};

// 执行发送
const executeSend = async () => {
  if (saving.value) return;

  const { name, description, tags } = form.value;
  if (!name.trim()) {
    toast.warning("请输入命令组名称");
    return;
  }

  if (props.outputBlocks.length === 0) {
    toast.warning("没有可发送的配置");
    return;
  }

  saving.value = true;

  try {
    if (mode.value === "merge") {
      const allLines: string[] = [];
      props.outputBlocks.forEach((block: string) => {
        if (block) {
          const lines = block
            .split("\n")
            .map((l: string) => l.trim())
            .filter((l: string) => l !== "");
          allLines.push(...lines);
        }
      });

      const groupData: Partial<CommandGroup> = {
        name: name.trim(),
        description: description.trim(),
        tags: tags,
        commands: allLines,
      };

      await CommandGroupAPI.createCommandGroup(groupData as CommandGroup);
      emit("success", `命令组「${name.trim()}」创建成功`, 1, []);
    } else {
      const createdIds: string[] = [];
      const prefix = name.trim();

      for (let i = 0; i < props.outputBlocks.length; i++) {
        const block = props.outputBlocks[i];
        if (!block) continue;

        const blockLines = block
          .split("\n")
          .map((l: string) => l.trim())
          .filter((l: string) => l !== "");
        if (blockLines.length === 0) continue;

        const seq = String(i + 1).padStart(2, "0");

        const groupData: Partial<CommandGroup> = {
          name: `${prefix}${seq}`,
          description: description.trim(),
          tags: tags,
          commands: blockLines,
        };

        const result = await CommandGroupAPI.createCommandGroup(
          groupData as CommandGroup,
        );
        createdIds.push(String(result?.id ?? ""));
      }

      emit(
        "success",
        `成功创建 ${createdIds.length} 个命令组`,
        createdIds.length,
        createdIds,
      );
    }

    emit("close");
  } catch (err: unknown) {
    logger.error("创建命令组失败", 'SendCommandModal', err);
    const message =
      err !== null &&
      (typeof err === "object" || typeof err === "function") &&
      "message" in err
        ? err.message || err
        : err;
    toast.error("创建失败: " + String(message));
  } finally {
    saving.value = false;
  }
};

// 暴露方法供父组件调用
defineExpose({ resetForm });
</script>

<template>
  <Dialog
    v-model:open="dialogOpen"
    title="发送到命令管理"
    size="lg"
  >
    <div class="space-y-5">
      <!-- 模式选择 -->
      <div class="space-y-3">
        <label class="text-sm font-medium text-text-primary">创建模式</label>
        <div class="grid grid-cols-2 gap-3">
          <button
            type="button"
            class="relative cursor-pointer rounded-xl border p-4 text-left transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            :class="mode === 'merge'
              ? 'border-accent bg-accent/10 ring-1 ring-accent/20'
              : 'border-border bg-bg-secondary/50 hover:border-accent/30 hover:bg-bg-secondary/80'"
            :aria-pressed="mode === 'merge'"
            @click="mode = 'merge'"
          >
            <Package class="mb-2 h-6 w-6 text-accent" aria-hidden="true" />
            <span class="block text-sm font-semibold text-text-primary">合并为一个命令组</span>
            <span class="mt-1 block text-xs text-text-muted">所有配置块合并</span>
          </button>
          <button
            type="button"
            class="relative cursor-pointer rounded-xl border p-4 text-left transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            :class="mode === 'split'
              ? 'border-accent bg-accent/10 ring-1 ring-accent/20'
              : 'border-border bg-bg-secondary/50 hover:border-accent/30 hover:bg-bg-secondary/80'"
            :aria-pressed="mode === 'split'"
            @click="mode = 'split'"
          >
            <FolderOpen class="mb-2 h-6 w-6 text-accent" aria-hidden="true" />
            <span class="block text-sm font-semibold text-text-primary">分开创建多个命令组</span>
            <span class="mt-1 block text-xs text-text-muted">每个配置块独立</span>
          </button>
        </div>
      </div>

      <!-- 基本信息 -->
      <div class="space-y-4">
        <div class="space-y-1.5">
          <label class="text-sm font-medium text-text-primary">
            {{ mode === "merge" ? "命令组名称" : "名称前缀" }}
            <span class="text-error">*</span>
          </label>
          <Input v-model="form.name" class="w-full" />
        </div>

        <div class="space-y-1.5">
          <label class="text-sm font-medium text-text-primary">描述</label>
          <Input v-model="form.description" class="w-full" />
        </div>

        <div class="space-y-1.5">
          <label class="text-sm font-medium text-text-primary">标签</label>
          <div class="mb-2 flex flex-wrap gap-2">
            <Badge v-for="(tag, idx) in form.tags" :key="idx" size="sm" class="gap-1">
              {{ tag }}
              <button
                type="button"
                :aria-label="`删除标签 ${tag}`"
                class="inline-flex rounded-sm transition-colors hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                @click="removeTag(idx)"
              >
                <X class="h-3 w-3" aria-hidden="true" />
              </button>
            </Badge>
          </div>
          <div class="flex gap-2">
            <Input
              v-model="newTag"
              class="min-w-0 flex-1"
              placeholder="添加标签"
              @keyup.enter="addTag"
            />
            <Button variant="secondary" @click="addTag">添加</Button>
          </div>
        </div>

        <Alert variant="info" :title="sendPreview.message" />
      </div>
    </div>

    <template #footer>
      <Button variant="secondary" @click="emit('close')">取消</Button>
      <Button
        variant="default"
        @click="executeSend"
        :loading="saving"
      >
        {{ saving ? "创建中..." : "确认创建" }}
      </Button>
    </template>
  </Dialog>
</template>
