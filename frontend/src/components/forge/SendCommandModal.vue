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
    size="md"
  >
    <div class="space-y-4">
      <!-- 模式选择 -->
      <div class="space-y-1.5">
        <label class="block text-xs font-medium text-text-secondary">创建模式</label>
        <div class="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            class="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            :class="mode === 'merge'
              ? 'border-accent bg-accent-bg'
              : 'border-border bg-muted/20 hover:border-accent/40'"
            :aria-pressed="mode === 'merge'"
            @click="mode = 'merge'"
          >
            <Package class="size-4 shrink-0 text-accent" aria-hidden="true" />
            <div class="min-w-0">
              <div class="text-xs font-semibold text-foreground">合并为一个命令组</div>
              <div class="text-[11px] text-muted-foreground">所有配置块合并</div>
            </div>
          </button>
          <button
            type="button"
            class="flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            :class="mode === 'split'
              ? 'border-accent bg-accent-bg'
              : 'border-border bg-muted/20 hover:border-accent/40'"
            :aria-pressed="mode === 'split'"
            @click="mode = 'split'"
          >
            <FolderOpen class="size-4 shrink-0 text-accent" aria-hidden="true" />
            <div class="min-w-0">
              <div class="text-xs font-semibold text-foreground">分开创建多个命令组</div>
              <div class="text-[11px] text-muted-foreground">每个配置块独立</div>
            </div>
          </button>
        </div>
      </div>

      <!-- 基本信息 -->
      <div class="space-y-3">
        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">
            {{ mode === "merge" ? "命令组名称" : "名称前缀" }}
            <span class="text-error">*</span>
          </label>
          <Input v-model="form.name" class="w-full" />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">描述</label>
          <Input v-model="form.description" class="w-full" />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">标签</label>
          <div v-if="form.tags.length > 0" class="flex flex-wrap gap-1.5">
            <Badge v-for="(tag, idx) in form.tags" :key="idx" variant="secondary" size="sm" class="gap-1 pr-1">
              {{ tag }}
              <button
                type="button"
                :aria-label="`删除标签 ${tag}`"
                class="inline-flex rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                @click="removeTag(idx)"
              >
                <X class="size-3" aria-hidden="true" />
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
            <Button variant="outline" @click="addTag">添加</Button>
          </div>
        </div>

        <Alert variant="info" class="py-2 text-xs" :title="sendPreview.message" />
      </div>
    </div>

    <template #footer>
      <Button variant="outline" @click="emit('close')">取消</Button>
      <Button
        variant="default"
        :loading="saving"
        @click="executeSend"
      >
        {{ saving ? "创建中..." : "确认创建" }}
      </Button>
    </template>
  </Dialog>
</template>
