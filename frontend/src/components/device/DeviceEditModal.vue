<template>
  <Dialog
    v-model:open="dialogOpen"
    :title="isEditing ? '编辑设备' : '新增设备'"
    size="lg"
  >
    <form class="space-y-3.5" novalidate @submit.prevent="handleSubmit">
      <div class="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary" @focusout="validateField('ip')">
            IP 地址 <span class="text-destructive">*</span>
          </label>
          <Input
            v-model="localForm.ip"
            placeholder="例如: 192.168.1.10 或 192.168.1.10-20"
            :aria-invalid="Boolean(fieldErrors.ip)"
          />
          <p v-if="fieldErrors.ip" class="text-[11px] text-error" role="alert">
            {{ fieldErrors.ip }}
          </p>
          <p v-else-if="ipRangeHint" class="text-[11px] text-accent">
            将新增 {{ ipRangeHint.count }} 台设备 ({{ ipRangeHint.start }} - {{ ipRangeHint.end }})
          </p>
        </div>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-text-secondary">分组</span>
          <Input v-model="localForm.group" placeholder="设备分组名称 (可选)" />
        </label>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">
            协议 <span class="text-destructive">*</span>
          </label>
          <Select
            v-model="protocolModel"
            :options="protocolOptions"
            placeholder="请选择协议"
            :aria-invalid="Boolean(fieldErrors.protocol)"
          />
          <p v-if="fieldErrors.protocol" class="text-[11px] text-error" role="alert">
            {{ fieldErrors.protocol }}
          </p>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary" @focusout="validateField('port')">
            端口 <span class="text-destructive">*</span>
          </label>
          <Input
            v-model="portModel"
            type="number"
            :min="1"
            :max="65535"
            step="1"
            placeholder="请输入端口"
            :aria-invalid="Boolean(fieldErrors.port)"
            @change="normalizePort"
          />
          <p v-if="fieldErrors.port" class="text-[11px] text-error" role="alert">
            {{ fieldErrors.port }}
          </p>
        </div>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-text-secondary">用户名</span>
          <Input v-model="localForm.username" placeholder="登录用户名 (可选)" />
        </label>

        <label class="block space-y-1">
          <span class="text-xs font-medium text-text-secondary">密码</span>
          <Input
            v-model="localForm.password"
            type="password"
            show-password
            placeholder="登录密码 (可选)"
            autocomplete="off"
          />
        </label>

        <div class="space-y-1">
          <span class="block text-xs font-medium text-text-secondary">厂商</span>
          <div class="grid grid-cols-2 gap-1.5">
            <Select
              v-model="localForm.vendor"
              :options="vendorOptions"
              placeholder="选择厂商"
              aria-label="选择设备厂商"
            />
            <Input
              v-model="localForm.vendor"
              placeholder="或手动输入"
              aria-label="输入设备厂商，留空清除"
            />
          </div>
        </div>

        <div class="space-y-1">
          <span class="block text-xs font-medium text-text-secondary">设备类型</span>
          <div class="grid grid-cols-2 gap-1.5">
            <Select
              v-model="localForm.role"
              :options="roleOptions"
              placeholder="选择类型"
              aria-label="选择设备类型或角色"
            />
            <Input
              v-model="localForm.role"
              placeholder="或手动输入"
              aria-label="输入设备类型或角色，留空清除"
            />
          </div>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">连接模式</label>
          <Select
            v-model="localForm.connectMode"
            :options="connectModeOptions"
            placeholder="直连 (direct)"
          />
          <p v-if="localForm.connectMode === 'proxy'" class="text-[11px] text-muted-foreground">
            将使用“系统设置”中的全局代理地址连接
          </p>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">字符集</label>
          <Select
            v-model="localForm.charset"
            :options="charsetOptions"
            placeholder="默认（UTF-8 直通）"
          />
          <p class="text-[11px] text-muted-foreground">
            中文回显乱码时选择 GBK/GB18030 或自动探测
          </p>
        </div>

        <div v-if="localForm.connectMode === 'jumphost'" class="space-y-1 sm:col-span-2">
          <label class="block text-xs font-medium text-text-secondary">跳板机设备</label>
          <Select
            v-model="jumpHostModel"
            :options="jumpHostOptions"
            :disabled="jumpHostOptions.length === 0"
            placeholder="请选择跳板机设备"
            :aria-invalid="Boolean(fieldErrors.jumpHostID)"
          />
          <p v-if="fieldErrors.jumpHostID" class="text-[11px] text-error" role="alert">
            {{ fieldErrors.jumpHostID }}
          </p>
          <p v-else-if="jumpHostOptions.length === 0" class="text-[11px] text-muted-foreground">
            暂无可选跳板机设备
          </p>
        </div>

        <div class="space-y-1.5 sm:col-span-2">
          <span class="block text-xs font-medium text-text-secondary">标签</span>
          <div v-if="localForm.tags.length > 0" class="flex flex-wrap gap-1.5">
            <Badge v-for="(tag, index) in localForm.tags" :key="index" variant="secondary" size="sm" class="gap-1 pr-1">
              <span>{{ tag }}</span>
              <button
                type="button"
                class="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                :aria-label="`移除标签 ${tag}`"
                @click="removeTag(index)"
              >
                <X class="size-3" aria-hidden="true" />
              </button>
            </Badge>
          </div>
          <div class="flex items-center gap-2">
            <Input
              v-model="newTag"
              placeholder="输入标签后按回车添加"
              aria-label="添加标签"
              class="min-w-0 flex-1"
              @keydown.enter.prevent="addTag"
            />
            <Button type="button" variant="outline" @click="addTag">
              添加
            </Button>
          </div>
        </div>
      </div>

      <div
        v-if="errorMessage"
        class="rounded-lg border border-error/30 bg-error-bg px-3 py-2 text-xs text-error"
        role="alert"
      >
        {{ errorMessage }}
      </div>
    </form>

    <template #footer-left>
      <Button
        v-if="isEditing && localForm.protocol === 'SSH'"
        type="button"
        variant="outline"
        size="sm"
        class="border-error/30 text-error hover:bg-error-bg"
        :loading="isSaving"
        @click="emit('reset-ssh-host-key')"
      >
        重置主机SSH密钥
      </Button>
    </template>
    <template #footer>
      <Button type="button" variant="outline" @click="emit('close')">
        取消
      </Button>
      <Button
        type="button"
        variant="default"
        :loading="isSaving"
        :disabled="isSaving"
        @click="handleSubmit"
      >
        确定
      </Button>
    </template>
  </Dialog>
</template>

<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from "vue";
import { X } from "@lucide/vue";
import { Badge, Button, Dialog, Input, Select } from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import type { DeviceFormData, IpRangeHint } from "@/composables/useDeviceForm";
import type { DeviceAssetListItem } from "@/bindings/github.com/NetWeaverGo/core/internal/models/models";

interface Props {
  show: boolean;
  isEditing: boolean;
  editingDeviceId?: number | null;
  formData?: DeviceFormData;
  validProtocols?: string[];
  protocolDefaultPorts?: Record<string, number>;
  jumpHostCandidates?: DeviceAssetListItem[];
}

const props = withDefaults(defineProps<Props>(), {
  editingDeviceId: null,
  formData: undefined,
  validProtocols: () => ["SSH", "SNMP", "TELNET"],
  protocolDefaultPorts: () => ({ SSH: 22, SNMP: 161, TELNET: 23 }),
  jumpHostCandidates: () => [],
});

interface Emits {
  (e: "close"): void;
  (e: "save", data: DeviceFormData): void;
  (e: "reset-ssh-host-key"): void;
}

interface SelectOption {
  label: string;
  value: string;
}

type ValidatedField = "ip" | "protocol" | "port" | "jumpHostID";

const emit = defineEmits<Emits>();
const dialogOpen = computed({
  get: () => props.show,
  set: (open: boolean) => {
    if (!open) emit("close");
  },
});

const localForm = ref<DeviceFormData>(createEmptyForm());
const errorMessage = ref("");
const isSaving = ref(false);
const newTag = ref("");
const lastProtocol = ref("SSH");
const ipRangeHint = ref<IpRangeHint | null>(null);
const fieldErrors = reactive<Record<ValidatedField, string>>({
  ip: "",
  protocol: "",
  port: "",
  jumpHostID: "",
});
const portInput = ref(String(localForm.value.port));

const protocolOptions = computed<SelectOption[]>(() =>
  props.validProtocols.map((protocol) => ({ label: protocol, value: protocol })),
);
const protocolModel = computed({
  get: () => localForm.value.protocol,
  set: (protocol: string) => {
    localForm.value.protocol = protocol;
    onProtocolChange();
    validateField("protocol");
  },
});
const portModel = computed({
  get: () => portInput.value,
  set: (value: string | number) => {
    portInput.value = String(value);
    localForm.value.port = portInput.value.trim() ? Number(value) : Number.NaN;
  },
});

const vendorChoices: SelectOption[] = [
  { label: "未设置", value: "" },
  { label: "Huawei (华为)", value: "huawei" },
  { label: "H3C (华三)", value: "h3c" },
  { label: "Cisco (思科)", value: "cisco" },
  { label: "Ruijie (锐捷)", value: "ruijie" },
  { label: "Arista", value: "arista" },
  { label: "Juniper", value: "juniper" },
  { label: "Linux", value: "linux" },
  { label: "Server", value: "server" },
];
const roleChoices: SelectOption[] = [
  { label: "未设置", value: "" },
  { label: "核心交换机 (Core)", value: "core" },
  { label: "汇聚交换机 (Aggregation)", value: "aggregation" },
  { label: "接入交换机 (Access)", value: "access" },
  { label: "路由器 (Router)", value: "router" },
  { label: "防火墙 (Firewall)", value: "firewall" },
  { label: "无线控制器 (WLC)", value: "wlc" },
  { label: "无线AP (AP)", value: "ap" },
  { label: "服务器 (Server)", value: "server" },
];
const vendorOptions = computed(() => withCustomOption(vendorChoices, localForm.value.vendor));
const roleOptions = computed(() => withCustomOption(roleChoices, localForm.value.role));
const connectModeOptions: SelectOption[] = [
  { label: "直连 (direct)", value: "direct" },
  { label: "跳板机 (jumphost)", value: "jumphost" },
  { label: "全局代理 (proxy)", value: "proxy" },
];
const jumpHostOptions = computed(() =>
  props.jumpHostCandidates
    .filter((device) => device.id !== props.editingDeviceId)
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
const jumpHostModel = computed({
  get: () => localForm.value.jumpHostID ?? undefined,
  set: (value: string | number | undefined) => {
    localForm.value.jumpHostID = value ? Number(value) : null;
    fieldErrors.jumpHostID = "";
  },
});
const charsetOptions: SelectOption[] = [
  { label: "默认（UTF-8 直通）", value: "" },
  { label: "自动探测 (auto)", value: "auto" },
  { label: "UTF-8", value: "utf-8" },
  { label: "GBK", value: "gbk" },
  { label: "GB18030", value: "gb18030" },
  { label: "Big5", value: "big5" },
];

watch(
  () => localForm.value.port,
  (port) => {
    portInput.value = Number.isFinite(port) ? String(port) : "";
  },
  { flush: "sync" },
);

watch(
  () => props.formData,
  (newData) => {
    if (newData) {
      localForm.value = {
        ...newData,
        tags: [...newData.tags],
      };
      lastProtocol.value = newData.protocol;
    } else {
      resetForm();
    }
  },
  { immediate: true },
);

watch(
  () => props.show,
  (newShow) => {
    if (!newShow) {
      localForm.value.password = "";
      errorMessage.value = "";
      ipRangeHint.value = null;
      clearValidation();
    }
  },
);

onUnmounted(() => {
  localForm.value.password = "";
});

watch(
  () => localForm.value.connectMode,
  (mode) => {
    if (mode !== "jumphost") {
      localForm.value.jumpHostID = null;
      fieldErrors.jumpHostID = "";
    }
  },
);

watch(
  () => localForm.value.ip,
  (newIp) => {
    ipRangeHint.value = parseIpRange(newIp);
  },
);

function createEmptyForm(): DeviceFormData {
  return {
    ip: "",
    port: 22,
    protocol: "SSH",
    username: "",
    password: "",
    group: "",
    tags: [],
    vendor: "",
    role: "",
    site: "",
    displayName: "",
    description: "",
    connectMode: "direct",
    jumpHostID: null,
    charset: "",
  };
}

function withCustomOption(options: SelectOption[], value: string | undefined): SelectOption[] {
  if (!value || options.some((option) => option.value === value)) return options;
  return [...options, { label: value, value }];
}

function isValidIp(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (part === "" || part.length > 3) return false;
    const num = parseInt(part, 10);
    return !isNaN(num) && num >= 0 && num <= 255 && part === num.toString();
  });
}

function parseIpRange(ip: string): IpRangeHint | null {
  if (!ip) return null;
  const match = ip.match(
    /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.)(\d{1,3})([-~])(\d{1,3})$/,
  );
  if (match && match[1] && match[2] && match[4]) {
    const prefix = match[1];
    const start = parseInt(match[2], 10);
    const end = parseInt(match[4], 10);
    if (start <= end && start >= 0 && end <= 255) {
      return {
        count: end - start + 1,
        start: prefix + start,
        end: prefix + end,
      };
    }
  }
  return null;
}

function validateIpInput(ip: string): { valid: boolean; error: string } {
  if (!ip) return { valid: false, error: "IP不能为空" };
  if (isValidIp(ip)) return { valid: true, error: "" };
  if (parseIpRange(ip)) return { valid: true, error: "" };

  const rangeMatch = ip.match(
    /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.)(\d{1,3})([-~])(\d{1,3})$/,
  );
  if (rangeMatch && rangeMatch[2] && rangeMatch[4]) {
    const start = parseInt(rangeMatch[2], 10);
    const end = parseInt(rangeMatch[4], 10);
    if (start > 255 || end > 255) {
      return { valid: false, error: "IP 段值必须在 0-255 范围内" };
    }
    if (start > end) {
      return { valid: false, error: "起始值必须小于或等于结束值" };
    }
  }

  return {
    valid: false,
    error: "请输入有效 IP（如 192.168.1.10）或范围格式（如 192.168.1.10-20）",
  };
}

function normalizePort() {
  if (!portInput.value.trim() || !Number.isFinite(localForm.value.port)) return;
  localForm.value.port = Math.min(65535, Math.max(1, Math.round(localForm.value.port)));
  portInput.value = String(localForm.value.port);
}

function validateField(field: ValidatedField): boolean {
  if (field === "ip") {
    fieldErrors.ip = validateIpInput(localForm.value.ip).error;
  } else if (field === "protocol") {
    fieldErrors.protocol = localForm.value.protocol ? "" : "请选择协议";
  } else if (field === "jumpHostID") {
    if (localForm.value.connectMode === "jumphost") {
      fieldErrors.jumpHostID =
        localForm.value.jumpHostID && localForm.value.jumpHostID > 0
          ? ""
          : "请选择跳板机设备";
    } else {
      fieldErrors.jumpHostID = "";
    }
  } else {
    normalizePort();
    fieldErrors.port = portInput.value.trim() && Number.isFinite(localForm.value.port)
      ? ""
      : "请输入端口";
  }
  return !fieldErrors[field];
}

function clearValidation() {
  fieldErrors.ip = "";
  fieldErrors.protocol = "";
  fieldErrors.port = "";
  fieldErrors.jumpHostID = "";
}

function onProtocolChange() {
  const oldDefaultPort = props.protocolDefaultPorts[lastProtocol.value] || 22;
  const newDefaultPort = props.protocolDefaultPorts[localForm.value.protocol] || 22;

  if (localForm.value.port === oldDefaultPort) {
    localForm.value.port = newDefaultPort;
  }

  lastProtocol.value = localForm.value.protocol;
}

function addTag() {
  const tag = newTag.value.trim();
  if (tag && !localForm.value.tags.includes(tag)) {
    localForm.value.tags.push(tag);
  }
  newTag.value = "";
}

function removeTag(index: number) {
  localForm.value.tags.splice(index, 1);
}

function resetForm() {
  localForm.value = createEmptyForm();
  newTag.value = "";
  lastProtocol.value = "SSH";
  clearValidation();
}

function handleSubmit() {
  if (isSaving.value) return;
  const fields: ValidatedField[] = ["ip", "protocol", "port", "jumpHostID"];
  const results = fields.map((field) => validateField(field));
  if (results.some((valid) => !valid)) return;
  emit("save", { ...localForm.value, tags: [...localForm.value.tags] });
}

defineExpose({
  setSaving: (value: boolean) => {
    isSaving.value = value;
  },
  setError: (value: string) => {
    errorMessage.value = value;
    if (value) toast.error(value);
  },
  resetForm,
});
</script>
