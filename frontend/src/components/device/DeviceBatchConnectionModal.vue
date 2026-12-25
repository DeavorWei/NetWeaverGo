<template>
  <Dialog
    v-model:open="dialogOpen"
    :title="dialogTitle"
    description="勾选需要批量修改的连接属性，未勾选的字段将保持各设备原有配置不变。"
    size="lg"
  >
    <form v-if="show" class="space-y-3" novalidate @submit.prevent="handleSubmit">
      <!-- 协议 & 端口 -->
      <div class="grid gap-3 sm:grid-cols-2">
        <!-- 连接协议 -->
        <div :class="fieldCardClass(enabled.protocol)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.protocol" label="连接协议" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.protocol ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <Select
            v-model="protocolModel"
            :options="protocolOptions"
            :disabled="!enabled.protocol"
            placeholder="请选择协议"
            aria-label="连接协议"
          />
          <p
            v-if="enabled.protocol && !enabled.port"
            class="text-[11px] text-muted-foreground"
          >
            {{ values.protocol }} 默认端口为 {{ currentProtocolDefaultPort }}，如需同步修改请勾选“连接端口”
          </p>
        </div>

        <!-- 连接端口 -->
        <div :class="fieldCardClass(enabled.port)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.port" label="连接端口" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.port ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <Input
            v-model="portInput"
            type="number"
            :min="1"
            :max="65535"
            step="1"
            :disabled="!enabled.port"
            placeholder="1 - 65535"
            aria-label="连接端口"
            :aria-invalid="Boolean(fieldErrors.port)"
            @blur="normalizePortInput"
          />
          <p v-if="fieldErrors.port" class="text-xs text-error" role="alert">
            {{ fieldErrors.port }}
          </p>
        </div>
      </div>

      <!-- 用户名 & 密码 -->
      <div class="grid gap-3 sm:grid-cols-2">
        <!-- 用户名 -->
        <div :class="fieldCardClass(enabled.username)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.username" label="用户名" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.username ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <Input
            v-model="values.username"
            :disabled="!enabled.username"
            placeholder="输入新用户名（留空则清空原用户名）"
            aria-label="用户名"
          />
        </div>

        <!-- 密码 -->
        <div :class="fieldCardClass(enabled.password)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.password" label="密码" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.password ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <div class="relative">
            <Input
              v-model="values.password"
              :type="showPassword ? 'text' : 'password'"
              :disabled="!enabled.password"
              autocomplete="off"
              placeholder="输入新密码（留空则清空原密码）"
              aria-label="密码"
              class="pr-10"
            />
            <Button
              v-if="enabled.password"
              type="button"
              variant="ghost"
              size="sm"
              class="absolute top-1/2 right-1 -translate-y-1/2 px-1.5 text-muted-foreground"
              :aria-label="showPassword ? '隐藏密码' : '显示密码'"
              :aria-pressed="showPassword"
              @mousedown.prevent
              @click="showPassword = !showPassword"
            >
              <EyeOff v-if="showPassword" class="size-4" aria-hidden="true" />
              <Eye v-else class="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>

      <!-- 连接模式 & 字符集 -->
      <div class="grid gap-3 sm:grid-cols-2">
        <!-- 连接模式 -->
        <div :class="fieldCardClass(enabled.connectMode)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.connectMode" label="连接模式" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.connectMode ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <Select
            v-model="values.connectMode"
            :options="connectModeOptions"
            :disabled="!enabled.connectMode"
            placeholder="请选择连接模式"
            aria-label="连接模式"
          />
          <template v-if="enabled.connectMode">
            <div v-if="values.connectMode === 'jumphost'" class="space-y-1.5 pt-1">
              <span class="block text-xs font-medium text-foreground">跳板机设备</span>
              <Select
                v-model="jumpHostModel"
                :options="jumpHostOptions"
                :disabled="loadingJumpHosts || jumpHostOptions.length === 0"
                :placeholder="loadingJumpHosts ? '正在加载设备列表...' : '请选择跳板机设备'"
                aria-label="跳板机设备"
              />
              <p
                v-if="!loadingJumpHosts && jumpHostOptions.length === 0"
                class="text-[11px] text-warning"
              >
                暂无可选跳板机（所选目标设备不能指向自身作为跳板机）
              </p>
              <p v-if="fieldErrors.jumpHostID" class="text-xs text-error" role="alert">
                {{ fieldErrors.jumpHostID }}
              </p>
            </div>
            <p v-else-if="values.connectMode === 'proxy'" class="text-[11px] text-muted-foreground">
              将使用“系统设置”中的全局代理地址进行连接
            </p>
            <p v-else class="text-[11px] text-muted-foreground">
              切换为直连后将自动清除原跳板机关联
            </p>
          </template>
        </div>

        <!-- 字符集 -->
        <div :class="fieldCardClass(enabled.charset)">
          <div class="flex items-center justify-between">
            <Checkbox v-model="enabled.charset" label="字符集" />
            <span class="text-[11px] text-muted-foreground">
              {{ enabled.charset ? '将覆盖' : '保持原值' }}
            </span>
          </div>
          <Select
            v-model="values.charset"
            :options="charsetOptions"
            :disabled="!enabled.charset"
            placeholder="默认（UTF-8 直通）"
            aria-label="字符集"
          />
          <p class="text-[11px] text-muted-foreground">
            中文设备回显乱码时可批量选择 GBK / GB18030 或“自动探测”
          </p>
        </div>
      </div>

      <!-- 修改摘要 -->
      <div
        v-if="enabledFieldLabels.length > 0"
        class="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-foreground"
      >
        将为选中的 <strong>{{ selectedCount }}</strong> 台设备批量更新
        <strong>{{ enabledFieldLabels.length }}</strong> 项连接属性：{{ enabledFieldLabels.join('、') }}
      </div>

      <!-- 错误提示 -->
      <div
        v-if="errorMessage"
        class="rounded-lg border border-error/30 bg-error-bg px-3 py-2 text-sm text-error"
        role="alert"
      >
        {{ errorMessage }}
      </div>
    </form>

    <template #footer>
      <div v-if="show" class="flex justify-end gap-2">
        <Button type="button" variant="secondary" @click="$emit('close')">取消</Button>
        <Button
          type="button"
          variant="default"
          :loading="isSaving"
          :disabled="isSaving"
          @click="handleSubmit"
        >
          确认修改
        </Button>
      </div>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from "vue";
import { Eye, EyeOff } from "@lucide/vue";
import { Button, Checkbox, Dialog, Input, Select } from "@/shared/components/ui";
import type { DeviceAssetListItem } from "@/bindings/github.com/NetWeaverGo/core/internal/models/models";

export interface BatchConnectionPatch {
  protocol?: string;
  port?: number;
  username?: string;
  password?: string;
  connectMode?: string;
  jumpHostID?: number | null;
  charset?: string;
}

interface Props {
  show: boolean;
  selectedCount: number;
  selectedIds: Set<number>;
  validProtocols?: string[];
  protocolDefaultPorts?: Record<string, number>;
  jumpHostCandidates?: DeviceAssetListItem[];
  loadingJumpHosts?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  validProtocols: () => ["SSH", "SNMP", "TELNET"],
  protocolDefaultPorts: () => ({ SSH: 22, SNMP: 161, TELNET: 23 }),
  jumpHostCandidates: () => [],
  loadingJumpHosts: false,
});

interface Emits {
  (e: "close"): void;
  (e: "save", patch: BatchConnectionPatch, labels: string[]): void;
}

const emit = defineEmits<Emits>();

const enabled = reactive({
  protocol: false,
  port: false,
  username: false,
  password: false,
  connectMode: false,
  charset: false,
});

const values = reactive({
  protocol: "SSH",
  port: 22,
  username: "",
  password: "",
  connectMode: "direct",
  jumpHostID: 0,
  charset: "",
});

const portInput = ref("22");
const lastProtocol = ref("SSH");
const showPassword = ref(false);
const isSaving = ref(false);
const errorMessage = ref("");
const fieldErrors = reactive({
  port: "",
  jumpHostID: "",
});

const dialogOpen = computed({
  get: () => props.show,
  set: (open: boolean) => {
    if (!open) emit("close");
  },
});

const dialogTitle = computed(() =>
  props.selectedCount > 0
    ? `批量修改连接属性 (${props.selectedCount} 台设备)`
    : "批量修改连接属性",
);

const protocolOptions = computed(() =>
  props.validProtocols.map((protocol) => ({ label: protocol, value: protocol })),
);

const currentProtocolDefaultPort = computed(
  () => props.protocolDefaultPorts[values.protocol] ?? 22,
);

const connectModeOptions = [
  { label: "直连 (direct)", value: "direct" },
  { label: "跳板机 (jumphost)", value: "jumphost" },
  { label: "全局代理 (proxy)", value: "proxy" },
];

const charsetOptions = [
  { label: "默认（UTF-8 直通）", value: "" },
  { label: "自动探测 (auto)", value: "auto" },
  { label: "UTF-8", value: "utf-8" },
  { label: "GBK", value: "gbk" },
  { label: "GB18030", value: "gb18030" },
  { label: "Big5", value: "big5" },
];

const jumpHostOptions = computed(() =>
  props.jumpHostCandidates
    .filter((device) => !props.selectedIds.has(device.id))
    .map((device) => {
      const suffix = device.displayName
        ? ` - ${device.displayName}`
        : device.group
          ? ` (${device.group})`
          : "";
      return {
        label: `${device.ip}${suffix}`,
        value: device.id,
      };
    }),
);

const protocolModel = computed({
  get: () => values.protocol,
  set: (next: string | number) => {
    const nextProtocol = String(next);
    const oldDefault = props.protocolDefaultPorts[lastProtocol.value] ?? 22;
    const newDefault = props.protocolDefaultPorts[nextProtocol] ?? 22;
    values.protocol = nextProtocol;

    if (enabled.port && Number(portInput.value) === oldDefault) {
      values.port = newDefault;
      portInput.value = String(newDefault);
    }
    lastProtocol.value = nextProtocol;
  },
});

const jumpHostModel = computed({
  get: () => (values.jumpHostID > 0 ? values.jumpHostID : undefined),
  set: (next: string | number | undefined) => {
    values.jumpHostID = next ? Number(next) : 0;
    fieldErrors.jumpHostID = "";
  },
});

const enabledFieldLabels = computed(() => {
  const labels: string[] = [];
  if (enabled.protocol) labels.push("协议");
  if (enabled.port) labels.push("端口");
  if (enabled.username) labels.push("用户名");
  if (enabled.password) labels.push("密码");
  if (enabled.connectMode) {
    labels.push(values.connectMode === "jumphost" ? "连接模式/跳板机" : "连接模式");
  }
  if (enabled.charset) labels.push("字符集");
  return labels;
});

function fieldCardClass(active: boolean): string {
  return active
    ? "space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-2.5 transition-colors"
    : "space-y-2 rounded-lg border border-border bg-muted/20 p-2.5 transition-colors";
}

function resetState() {
  enabled.protocol = false;
  enabled.port = false;
  enabled.username = false;
  enabled.password = false;
  enabled.connectMode = false;
  enabled.charset = false;

  const defaultProtocol = props.validProtocols[0] ?? "SSH";
  const defaultPort = props.protocolDefaultPorts[defaultProtocol] ?? 22;
  values.protocol = defaultProtocol;
  values.port = defaultPort;
  values.username = "";
  values.password = "";
  values.connectMode = "direct";
  values.jumpHostID = 0;
  values.charset = "";

  portInput.value = String(defaultPort);
  lastProtocol.value = defaultProtocol;
  showPassword.value = false;
  isSaving.value = false;
  errorMessage.value = "";
  fieldErrors.port = "";
  fieldErrors.jumpHostID = "";
}

watch(
  () => props.show,
  (open) => {
    if (open) {
      resetState();
    } else {
      values.password = "";
      showPassword.value = false;
    }
  },
);

watch(
  () => enabled.port,
  (isEnabled) => {
    if (isEnabled) {
      if (enabled.protocol) {
        const targetPort = props.protocolDefaultPorts[values.protocol] ?? 22;
        values.port = targetPort;
        portInput.value = String(targetPort);
      }
      fieldErrors.port = "";
    }
  },
);

watch(
  () => values.connectMode,
  (mode) => {
    if (mode !== "jumphost") {
      values.jumpHostID = 0;
      fieldErrors.jumpHostID = "";
    }
  },
);

onUnmounted(() => {
  values.password = "";
});

function normalizePortInput() {
  const trimmed = String(portInput.value ?? "").trim();
  if (!trimmed) {
    fieldErrors.port = "请输入端口号 (1-65535)";
    return;
  }
  const num = Math.round(Number(trimmed));
  if (!Number.isFinite(num) || num < 1 || num > 65535) {
    fieldErrors.port = "端口号必须在 1-65535 之间";
    return;
  }
  values.port = num;
  portInput.value = String(num);
  fieldErrors.port = "";
}

function handleSubmit() {
  if (isSaving.value) return;

  errorMessage.value = "";
  fieldErrors.port = "";
  fieldErrors.jumpHostID = "";

  if (enabledFieldLabels.value.length === 0) {
    errorMessage.value = "请至少勾选一项需要修改的连接属性";
    return;
  }

  const patch: BatchConnectionPatch = {};

  if (enabled.protocol) {
    if (!values.protocol) {
      errorMessage.value = "请选择有效的连接协议";
      return;
    }
    patch.protocol = values.protocol;
  }

  if (enabled.port) {
    normalizePortInput();
    if (fieldErrors.port) {
      return;
    }
    patch.port = values.port;
  }

  if (enabled.username) {
    patch.username = values.username.trim();
  }

  if (enabled.password) {
    patch.password = values.password.trim();
  }

  if (enabled.connectMode) {
    patch.connectMode = values.connectMode;
    if (values.connectMode === "jumphost") {
      if (!values.jumpHostID || values.jumpHostID <= 0) {
        fieldErrors.jumpHostID = "请选择跳板机设备";
        return;
      }
      if (props.selectedIds.has(values.jumpHostID)) {
        fieldErrors.jumpHostID = "跳板机不能是当前待修改的目标设备之一";
        return;
      }
      patch.jumpHostID = values.jumpHostID;
    } else {
      patch.jumpHostID = null;
    }
  }

  if (enabled.charset) {
    patch.charset = values.charset;
  }

  emit("save", patch, [...enabledFieldLabels.value]);
}

defineExpose({
  setSaving: (value: boolean) => {
    isSaving.value = value;
  },
  setError: (value: string) => {
    errorMessage.value = value;
  },
});
</script>
