<script setup lang="ts">
import { computed, ref } from "vue";
import { Link2, X } from "@lucide/vue";
import { Alert, Badge, Button, Dialog, Input } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import { TaskGroupAPI, DeviceAPI } from "../../services/api";
import { getLogger } from "@/utils/logger";

const logger = getLogger();

const props = defineProps<{
  show: boolean;
  bindingPreview: { ip: string; commands: string }[];
  hasInvalidIP: boolean;
  invalidIPs: string[];
}>();

const emit = defineEmits<{
  close: [];
  success: [message: string, count: number];
}>();

const dialogOpen = computed({
  get: () => props.show,
  set: () => emit("close"),
});

const saving = ref(false);
const name = ref("");
const description = ref("从 ConfigForge (IP绑定) 生成的任务");
const tags = ref(["ConfigForge", "IPBinding"]);
const newTag = ref("");

// 重置表单
const resetForm = () => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const h = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const s = String(now.getSeconds()).padStart(2, "0");
  name.value = `ConfigForge_${y}${m}${d}_${h}${mi}${s}`;
  description.value = "从 ConfigForge (IP绑定) 生成的任务";
  tags.value = ["ConfigForge", "IPBinding"];
  newTag.value = "";
};

// 添加标签
const addTag = () => {
  const tag = newTag.value.trim();
  if (tag && !tags.value.includes(tag)) {
    tags.value.push(tag);
  }
  newTag.value = "";
};

// 删除标签
const removeTag = (index: number) => {
  tags.value.splice(index, 1);
};

// 执行发送
const executeSend = async () => {
  if (saving.value) return;
  if (!name.value.trim()) {
    toast.warning("请输入任务名称");
    return;
  }
  if (props.bindingPreview.length === 0) {
    toast.warning("没有可发送的绑定配置");
    return;
  }

  saving.value = true;
  try {
    // 获取设备映射
    const devices: { ip: string; id: number }[] = await DeviceAPI.listDevices();
    const deviceMap = new Map(
      devices.map((device) => [device.ip, device.id] as const),
    );

    const items = props.bindingPreview.map(
      (b: { ip: string; commands: string }) => {
        const deviceID = deviceMap.get(b.ip);
        if (!deviceID) {
          throw new Error(`设备 ${b.ip} 不存在于设备列表中`);
        }
        return {
          commandGroupId: "",
          commands: b.commands
            .split("\n")
            .map((l: string) => l.trim())
            .filter((l: string) => l !== ""),
          deviceIDs: [deviceID],
        };
      },
    );

    const taskGroup = {
      id: 0,
      name: name.value.trim(),
      description: description.value.trim(),
      deviceGroup: "",
      commandGroup: "",
      maxWorkers: 10,
      timeout: 60,
      taskType: "normal",
      topologyVendor: "",
      topologyFieldOverrides: [],
      autoBuildTopology: false,
      mode: "binding" as const,
      items,
      tags: tags.value,
      enableRawLog: false,
      backupSaveRootPath: "",
      backupDirNamePattern: "",
      backupFileNamePattern: "",
      backupStartupCommand: "",
      backupSftpTimeoutSec: 0,
      status: "",
      createdAt: "",
      updatedAt: "",
      scheduleEnabled: false,
      cronExpression: "",
      scheduleType: "",
    };

    await TaskGroupAPI.createTaskGroup(taskGroup);
    emit(
      "success",
      `任务「${name.value.trim()}」已发送到任务执行`,
      props.bindingPreview.length,
    );
    emit("close");
  } catch (err: unknown) {
    logger.error("发送到任务执行失败", "SendTaskModal", err);
    const errorMessage =
      typeof err === "object" && err !== null && "message" in err
        ? err.message || err
        : err;
    toast.error("发送失败: " + errorMessage);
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
    title="发送到任务执行"
    size="xl"
  >
    <div class="space-y-5">
      <!-- 无效 IP 警告 -->
      <Alert
        v-if="hasInvalidIP"
        variant="destructive"
        title="检测到无效 IP 地址"
      >
        <p class="text-xs text-text-muted">
          以下 IP 格式无效，将被过滤：{{ invalidIPs.slice(0, 3).join(", ")
          }}{{ invalidIPs.length > 3 ? ` 等 ${invalidIPs.length} 个` : "" }}
        </p>
      </Alert>
      <!-- 名称 -->
      <div class="space-y-1.5">
        <label class="text-sm font-medium text-text-primary">
          任务名称 <span class="text-error">*</span>
        </label>
        <Input v-model="name" class="w-full" />
      </div>
      <!-- 描述 -->
      <div class="space-y-1.5">
        <label class="text-sm font-medium text-text-primary">描述</label>
        <Input v-model="description" class="w-full" />
      </div>
      <!-- 标签 -->
      <div class="space-y-1.5">
        <label class="text-sm font-medium text-text-primary">标签</label>
        <div class="mb-2 flex flex-wrap gap-2">
          <Badge
            v-for="(tag, idx) in tags"
            :key="idx"
            size="sm"
            class="gap-1 border-accent/20 bg-accent/10 text-accent"
          >
            {{ tag }}
            <Button
              variant="ghost"
              size="sm"
              class="size-4 p-0 hover:text-error"
              :aria-label="`移除标签 ${tag}`"
              @click="removeTag(idx)"
            >
              <X class="size-3" aria-hidden="true" />
            </Button>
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
      <!-- 绑定预览 -->
      <div
        class="flex items-start gap-3 rounded-xl border border-info/20 bg-info/10 p-4"
      >
        <Link2 class="mt-0.5 size-5 shrink-0 text-info" aria-hidden="true" />
        <div class="min-w-0 flex-1">
          <span class="text-sm text-text-secondary">
            共
            <strong class="text-warning">{{ bindingPreview.length }}</strong>
            台设备的 IP 绑定任务
          </span>
          <div class="scrollbar-custom mt-2 max-h-32 space-y-1 overflow-auto">
            <div
              v-for="(b, i) in bindingPreview.slice(0, 5)"
              :key="i"
              class="flex items-center gap-2 text-xs"
            >
              <span class="font-mono text-warning">{{ b.ip }}</span>
              <span class="text-text-muted">→</span>
              <span class="truncate text-text-secondary">
                {{ b.commands.split("\n").length }} 行命令
              </span>
            </div>
            <div
              v-if="bindingPreview.length > 5"
              class="text-xs text-text-muted"
            >
              +{{ bindingPreview.length - 5 }} 台设备...
            </div>
          </div>
        </div>
      </div>
    </div>
    <template #footer>
      <Button variant="secondary" @click="emit('close')">取消</Button>
      <Button variant="default" :loading="saving" @click="executeSend">
        {{ saving ? "发送中..." : "确认发送" }}
      </Button>
    </template>
  </Dialog>
</template>
