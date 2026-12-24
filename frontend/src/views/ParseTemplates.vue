<template>
  <div class="h-full flex flex-col p-6 space-y-4">
    <!-- 顶部标题与操作栏 -->
    <div class="flex items-center justify-between">
      <div>
        <h1 class="text-xl font-bold text-text-primary flex items-center gap-2">
          <span>解析模板管理 (Parse Templates)</span>
          <span class="text-xs px-2 py-0.5 rounded bg-blue-500/10 text-blue-400 border border-blue-500/20">P0 声明式规则树</span>
        </h1>
        <p class="text-xs text-text-muted mt-1">
          管理与配置 CLI 原始回显的结构化提取模板。支持单正则 (regex)、多行聚合 (aggregate) 与二维规则树 (tree) 引擎。
        </p>
      </div>
      <div class="flex items-center gap-3">
        <div class="inline-flex gap-1" role="group" aria-label="选择厂商">
          <Button
            v-for="vendor in [
              { label: '华为 (Huawei)', value: 'huawei' },
              { label: '新华三 (H3C)', value: 'h3c' },
              { label: '思科 (Cisco)', value: 'cisco' },
            ]"
            :key="vendor.value"
            :variant="selectedVendor === vendor.value ? 'default' : 'secondary'"
            size="sm"
            :aria-pressed="selectedVendor === vendor.value"
            @click="selectedVendor = vendor.value; loadTemplates()"
          >{{ vendor.label }}</Button>
        </div>
        <Button variant="default" size="sm" @click="openCreateDialog">
          + 新增解析模板
        </Button>
      </div>
    </div>

    <!-- 主工作区：左侧模板列表，右侧在线实时测试工作台 -->
    <div class="flex-1 grid grid-cols-12 gap-4 min-h-0">
      <!-- 模板列表（组件化，方案 §4.3.6） -->
      <TemplateList
        :templates="templates"
        :selected-id="selectedTpl?.id"
        @refresh="loadTemplates"
        @select="selectTemplate"
        @edit="openEditDialog"
        @delete="handleDelete"
      />

      <!-- 右侧在线测试台（组件化，方案 §4.3.6） -->
      <EchoTestPane
        v-model:raw="rawEchoInput"
        v-model:view-mode="resultViewMode"
        :selected-tpl="selectedTpl"
        :result="testResult"
        :testing="testing"
        :columns="resultColumns"
        @run="runTest"
      />
    </div>

    <!-- 模板新增/编辑弹窗 (支持 groupIndex 编辑、清空 aggregate、M5 锁定、边改边测) -->
    <Dialog
      v-model:open="dialogVisible"
      :title="isEdit ? '编辑解析模板' : '新建解析模板'"
      size="xl"
    >
      <div v-if="dialogVisible" class="space-y-4 text-sm">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">厂商</span>
              <Select
                v-model="formData.vendor"
                class="w-full"
                :disabled="isEdit"
                :options="[
                  { label: '华为 (Huawei)', value: 'huawei' },
                  { label: '新华三 (H3C)', value: 'h3c' },
                  { label: '思科 (Cisco)', value: 'cisco' },
                ]"
              />
            </label>
          </div>
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">命令标识 (Key)</span>
              <Input
                v-model="formData.commandKey"
                placeholder="如 display_device、display_interface 等"
                :disabled="isEdit"
              />
              <span v-if="isEdit" class="text-[11px] text-text-muted">
                * 模板唯一标识，已锁定不可篡改
              </span>
            </label>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">解析引擎</span>
              <Select
                v-model="formData.engine"
                class="w-full"
                :options="[
                  { label: 'tree (二维规则树，推荐表格/分块型回显)', value: 'tree' },
                  { label: 'regex (单条纯正则，支持命名捕获组)', value: 'regex' },
                  { label: 'aggregate (多行状态机聚合)', value: 'aggregate' },
                ]"
              />
            </label>
          </div>
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">启用状态</span>
              <span class="flex items-center gap-2">
                <Switch v-model="formData.enabled" />
                <span>{{ formData.enabled ? '已启用' : '已停用' }}</span>
              </span>
            </label>
          </div>
        </div>

        <label class="block space-y-1.5">
          <span class="text-xs text-text-muted">描述说明</span>
          <Input v-model="formData.description" placeholder="模板用途或版本说明" />
        </label>

        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">适用款型 (Models)</span>
              <Input
                v-model="appliesToModelsInput"
                placeholder="如 S57*, CE68*, NE40E (逗号分隔，留空适用全款型)"
                clearable
              />
            </label>
          </div>
          <div>
            <label class="block space-y-1.5">
              <span class="text-xs text-text-muted">适用版本 (Versions)</span>
              <Input
                v-model="appliesToVersionsInput"
                placeholder="如 V200*, V300R019* (逗号分隔，留空适用全版本)"
                clearable
              />
            </label>
          </div>
        </div>

        <!-- Tree 规则树配置区（组件化，方案 §4.3.6） -->
        <div v-if="formData.engine === 'tree'" class="mb-3">
          <RuleTableEditor
            v-model:max-level="maxOutputLevel"
            :rules="treeRules"
            @add="addTreeRule"
            @remove="removeTreeRule"
            @move="moveTreeRule"
          />
        </div>

        <!-- Regex 正则配置区（组件化） -->
        <div v-if="formData.engine === 'regex'" class="mb-3">
          <RegexPlayground
            v-model:pattern="formData.pattern"
            v-model:multiline="formData.multiline"
          />
        </div>

        <!-- Aggregate 聚合配置区 -->
        <div v-if="formData.engine === 'aggregate'" class="border border-border rounded p-3 bg-bg-secondary/40 mb-3 space-y-2">
          <div class="flex items-center justify-between">
            <span class="font-medium text-xs text-text-primary">多行聚合状态机配置 (JSON)</span>
            <span class="text-[11px] text-text-muted">清空文本框并保存即可清除旧聚合配置</span>
          </div>
          <label class="block space-y-1.5">
            <span class="text-xs text-text-muted">聚合 JSON</span>
            <Textarea
              v-model="aggregateJsonStr"
              :rows="4"
              class="font-mono text-xs"
              placeholder='{\n  "recordStart": ["^Eth-Trunk"],\n  "captureRules": [\n    {"pattern": "Eth-Trunk(?P<trunkId>\\d+)", "mode": "set"}\n  ]\n}'
            />
          </label>
        </div>

        <!-- 字段映射配置折叠区 -->
        <details class="mb-3">
          <summary class="cursor-pointer py-2 text-sm text-text-primary">字段重命名映射 (Field Mapping, 可选)</summary>
            <div class="space-y-2 p-2 bg-bg-secondary/30 rounded">
              <div class="flex justify-between items-center text-xs text-text-muted">
                <span>将提取的原始字段名重命名为标准字段名</span>
                <Button size="sm" variant="ghost" class="text-blue-400" @click="addFieldMappingRow">+ 添加映射项</Button>
              </div>
              <div v-for="(item, idx) in fieldMappingList" :key="idx" class="flex items-center gap-2">
                <Input v-model="item.src" size="sm" placeholder="原始提取字段 (如 1 或 slotId)" class="flex-1" />
                <span class="text-text-muted">➔</span>
                <Input v-model="item.dest" size="sm" placeholder="重命名输出 (如 slot_id)" class="flex-1" />
                <Button size="sm" variant="ghost" class="text-rose-400" @click="removeFieldMappingRow(idx)">删</Button>
              </div>
              <div v-if="fieldMappingList.length === 0" class="text-xs text-text-muted text-center py-1">
                暂无映射配置，保持原始提取字段名输出。
              </div>
            </div>
        </details>

        <!-- 边改边测 (Live Test) 折叠自测区 -->
        <details>
          <summary class="cursor-pointer py-2 text-sm text-text-primary">🧪 边改边测 (无需保存，直接自测当前表单规则)</summary>
            <div class="space-y-2 p-2 bg-bg-secondary/30 rounded">
              <div class="flex justify-between items-center">
                <span class="text-xs text-text-muted">粘贴测试回显：</span>
                <Button variant="default" size="sm" :loading="liveTesting" @click="runLiveTest">
                  ⚡ 立即测试当前规则
                </Button>
              </div>
              <Textarea
                v-model="liveTestInput"
                :rows="3"
                placeholder="粘贴一段简短的 CLI 回显文本以验证上方编辑的规则..."
                class="font-mono text-xs"
              />
              <div v-if="liveTestResult" class="p-2 rounded border border-border/50 bg-bg-primary text-xs font-mono">
                <div v-if="!liveTestResult.success" class="text-rose-400">
                  ❌ 测试失败: {{ liveTestResult.error }}
                </div>
                <div v-else class="text-emerald-400">
                  ✔ 测试通过: 成功解析出 {{ liveTestResult.count }} 行数据
                  <div class="max-h-36 overflow-auto mt-1 border-t border-border/30 pt-1 text-text-primary">
                    <pre>{{ JSON.stringify(liveTestResult.results, null, 2) }}</pre>
                  </div>
                </div>
              </div>
            </div>
        </details>
      </div>

      <template #footer>
        <span class="dialog-footer flex justify-end gap-2">
          <Button variant="secondary" @click="dialogVisible = false">取消</Button>
          <Button variant="default" :loading="saving" @click="handleSave">保存模板</Button>
        </span>
      </template>
    </Dialog>
    <ConfirmDialog
      v-model:open="deleteDialogVisible"
      title="删除确认"
      :message="`确定要删除模板「${pendingDeleteTpl?.commandKey || ''}」吗？`"
      confirm-text="删除"
      variant="destructive"
      :loading="deleting"
      @confirm="confirmDelete"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { Button, Input, Textarea, Select, Switch, Dialog, ConfirmDialog } from '@/shared/components/ui';
import { toast } from '@/shared/composables/useToast';
import {
  ParseTemplateAPI,
  type UserParseTemplateVO,
  type SaveParseTemplateRequest,
  type TestParseTemplateResult,
  type TreeRule
} from '@/services/parseTemplateApi';
// 解析模板工作台子组件（方案 §4.3.6 组件化）
import TemplateList from '@/components/parsetpl/TemplateList.vue';
import EchoTestPane from '@/components/parsetpl/EchoTestPane.vue';
import RuleTableEditor from '@/components/parsetpl/RuleTableEditor.vue';
import RegexPlayground from '@/components/parsetpl/RegexPlayground.vue';

const selectedVendor = ref('huawei');
const templates = ref<UserParseTemplateVO[]>([]);
const selectedTpl = ref<UserParseTemplateVO | null>(null);

const rawEchoInput = ref('');
const testing = ref(false);
const testResult = ref<TestParseTemplateResult | null>(null);
const resultViewMode = ref<'table' | 'tree' | 'json' | 'highlight'>('table');

const dialogVisible = ref(false);
const isEdit = ref(false);
const saving = ref(false);
const deleteDialogVisible = ref(false);
const pendingDeleteTpl = ref<UserParseTemplateVO | null>(null);
const deleting = ref(false);

// 保持底层原数据的副本，防止更新时字段被意外清空 (H1 修复)
const originalEditingTpl = ref<UserParseTemplateVO | null>(null);

const formData = ref<SaveParseTemplateRequest>({
  vendor: 'huawei',
  commandKey: '',
  engine: 'tree',
  pattern: '',
  multiline: false,
  description: '',
  enabled: true,
  aggregation: {},
  parseRules: {},
  fieldMapping: {},
});

const maxOutputLevel = ref<number>(0);
const treeRules = ref<TreeRule[]>([]);
const aggregateJsonStr = ref('');
const fieldMappingList = ref<{ src: string; dest: string }[]>([]);
const appliesToModelsInput = ref('');
const appliesToVersionsInput = ref('');

// 边改边测状态
const liveTestInput = ref('');
const liveTesting = ref(false);
const liveTestResult = ref<TestParseTemplateResult | null>(null);

const resultColumns = computed(() => {
  if (!testResult.value || testResult.value.results.length === 0) return [];
  const keys = new Set<string>();
  testResult.value.results.forEach(row => {
    Object.keys(row).forEach(k => keys.add(k));
  });
  return Array.from(keys);
});

async function loadTemplates() {
  try {
    templates.value = await ParseTemplateAPI.listTemplates(selectedVendor.value);
    if (templates.value.length > 0 && templates.value[0] && (!selectedTpl.value || selectedTpl.value.vendor !== selectedVendor.value)) {
      selectTemplate(templates.value[0]);
    } else if (selectedTpl.value) {
      const found = templates.value.find(t => t.id === selectedTpl.value?.id);
      if (found) selectTemplate(found);
    }
  } catch (err: any) {
    toast.error(`加载模板列表失败: ${err.message || err}`);
  }
}

function selectTemplate(tpl: UserParseTemplateVO) {
  selectedTpl.value = tpl;
}

function openCreateDialog() {
  isEdit.value = false;
  originalEditingTpl.value = null;
  formData.value = {
    vendor: selectedVendor.value,
    commandKey: '',
    engine: 'tree',
    pattern: '',
    multiline: false,
    description: '',
    enabled: true,
    aggregation: {},
    parseRules: {},
    fieldMapping: {},
  };
  appliesToModelsInput.value = '';
  appliesToVersionsInput.value = '';
  maxOutputLevel.value = 0;
  treeRules.value = [
    { parseItem: 'slot', parentItem: '', isList: true, splitRegex: '(?m)^Slot\\s+(\\d+):', groupIndex: 1, isOutput: true, order: 1 },
    { parseItem: 'boardType', parentItem: 'slot', isList: false, parseRegex: 'Board Type\\s*:\\s*(\\S+)', groupIndex: 1, isOutput: true, defaultValue: 'N/A', order: 2 },
  ];
  aggregateJsonStr.value = '';
  fieldMappingList.value = [];
  liveTestInput.value = rawEchoInput.value;
  liveTestResult.value = null;
  dialogVisible.value = true;
}

function openEditDialog(tpl: UserParseTemplateVO) {
  isEdit.value = true;
  originalEditingTpl.value = JSON.parse(JSON.stringify(tpl));
  formData.value = {
    vendor: tpl.vendor,
    commandKey: tpl.commandKey,
    engine: tpl.engine,
    pattern: tpl.pattern || '',
    multiline: tpl.multiline || false,
    description: tpl.description || '',
    enabled: tpl.enabled,
    aggregation: tpl.aggregation || {},
    parseRules: tpl.parseRules || {},
    fieldMapping: tpl.fieldMapping || {},
  };
  appliesToModelsInput.value = tpl.appliesTo?.models ? tpl.appliesTo.models.join(', ') : '';
  appliesToVersionsInput.value = tpl.appliesTo?.versions ? tpl.appliesTo.versions.join(', ') : '';

  // 回填 tree 规则 (含 groupIndex)
  if (tpl.parseRules?.rules) {
    treeRules.value = tpl.parseRules.rules.map(r => ({
      ...r,
      groupIndex: r.groupIndex || 1,
    }));
    maxOutputLevel.value = tpl.parseRules.maxOutputLevel || 0;
  } else {
    treeRules.value = [];
    maxOutputLevel.value = 0;
  }

  // 回填 aggregate 规则
  if (tpl.aggregation && Object.keys(tpl.aggregation).length > 0) {
    aggregateJsonStr.value = JSON.stringify(tpl.aggregation, null, 2);
  } else {
    aggregateJsonStr.value = '';
  }

  // 回填 fieldMapping
  fieldMappingList.value = [];
  if (tpl.fieldMapping) {
    for (const [src, dest] of Object.entries(tpl.fieldMapping)) {
      if (dest) {
        fieldMappingList.value.push({ src, dest });
      }
    }
  }

  liveTestInput.value = rawEchoInput.value;
  liveTestResult.value = null;
  dialogVisible.value = true;
}

function addTreeRule() {
  treeRules.value.push({
    parseItem: '',
    parentItem: '',
    isList: false,
    parseRegex: '',
    splitRegex: '',
    groupIndex: 1,
    isOutput: true,
    defaultValue: '',
    order: treeRules.value.length + 1,
  });
}

function removeTreeRule(idx: number) {
  treeRules.value.splice(idx, 1);
}

// 上移/下移规则项：数组顺序即执行次序，重排后按新顺序回写 order 字段
function moveTreeRule(idx: number, delta: -1 | 1) {
  const list = treeRules.value;
  const target = idx + delta;
  if (idx < 0 || target < 0 || idx >= list.length || target >= list.length) return;
  const moving = list[idx];
  const displaced = list[target];
  if (!moving || !displaced) return;
  list[idx] = displaced;
  list[target] = moving;
  list.forEach((rule, i) => {
    rule.order = i + 1;
  });
}

function addFieldMappingRow() {
  fieldMappingList.value.push({ src: '', dest: '' });
}

function removeFieldMappingRow(idx: number) {
  fieldMappingList.value.splice(idx, 1);
}

// 组装完整的请求体（严格保留未编辑字段与格式转换，支持显式清空）
function buildRequestPayload(): SaveParseTemplateRequest {
  const req: SaveParseTemplateRequest = {
    ...formData.value,
  };

  // 处理引擎特定规则
  if (formData.value.engine === 'tree') {
    req.parseRules = {
      rules: treeRules.value,
      maxOutputLevel: maxOutputLevel.value > 0 ? maxOutputLevel.value : undefined,
    };
    if (originalEditingTpl.value?.aggregation) {
      req.aggregation = originalEditingTpl.value.aggregation;
    }
  } else if (formData.value.engine === 'aggregate') {
    if (aggregateJsonStr.value.trim()) {
      try {
        req.aggregation = JSON.parse(aggregateJsonStr.value);
      } catch (err: any) {
        const error = new Error(`聚合 JSON 格式非法: ${err instanceof Error ? err.message : String(err)}`);
        (error as Error & { cause?: unknown }).cause = err;
        throw error;
      }
    } else {
      // 用户显式清空了 aggregate 文本，传递空对象以触发后端清空
      req.aggregation = {};
    }
    if (originalEditingTpl.value?.parseRules) {
      req.parseRules = originalEditingTpl.value.parseRules;
    }
  } else if (formData.value.engine === 'regex') {
    req.pattern = formData.value.pattern;
    if (originalEditingTpl.value?.parseRules) {
      req.parseRules = originalEditingTpl.value.parseRules;
    }
    if (originalEditingTpl.value?.aggregation) {
      req.aggregation = originalEditingTpl.value.aggregation;
    }
  }

  // 转换 fieldMapping
  const mappingMap: Record<string, string> = {};
  for (const item of fieldMappingList.value) {
    if (item.src.trim() && item.dest.trim()) {
      mappingMap[item.src.trim()] = item.dest.trim();
    }
  }
  req.fieldMapping = mappingMap;

  // 转换 appliesTo
  const models = appliesToModelsInput.value
    .split(/[,，\s]+/)
    .map(s => s.trim())
    .filter(Boolean);
  const versions = appliesToVersionsInput.value
    .split(/[,，\s]+/)
    .map(s => s.trim())
    .filter(Boolean);
  if (models.length > 0 || versions.length > 0) {
    req.appliesTo = { models, versions };
  } else {
    req.appliesTo = undefined;
  }

  return req;
}

async function handleSave() {
  if (!formData.value.commandKey) {
    toast.warning('请输入命令标识');
    return;
  }
  saving.value = true;
  try {
    const req = buildRequestPayload();
    if (isEdit.value && originalEditingTpl.value) {
      await ParseTemplateAPI.updateTemplate(originalEditingTpl.value.id, req);
      toast.success('模板更新成功并已同步加载到解析器快照！');
    } else {
      await ParseTemplateAPI.createTemplate(req);
      toast.success('模板创建成功并已热加载！');
    }
    dialogVisible.value = false;
    await loadTemplates();
  } catch (err: any) {
    toast.error(`保存模板失败: ${err.message || err}`);
  } finally {
    saving.value = false;
  }
}

function handleDelete(tpl: UserParseTemplateVO) {
  pendingDeleteTpl.value = tpl;
  deleteDialogVisible.value = true;
}

async function confirmDelete() {
  const tpl = pendingDeleteTpl.value;
  if (!tpl || deleting.value) return;
  deleting.value = true;
  try {
    await ParseTemplateAPI.deleteTemplate(tpl.id);
    toast.success('模板已删除');
    if (selectedTpl.value?.id === tpl.id) {
      selectedTpl.value = null;
    }
    deleteDialogVisible.value = false;
    pendingDeleteTpl.value = null;
    await loadTemplates();
  } catch (err: any) {
    toast.error(`删除模板失败: ${err.message || err}`);
  } finally {
    deleting.value = false;
  }
}

// 主界面测试：完整传递全部参数
async function runTest() {
  if (!selectedTpl.value) {
    toast.warning('请先从左侧选择一个模板');
    return;
  }
  if (!rawEchoInput.value.trim()) {
    toast.warning('请粘贴原始 CLI 回显内容');
    return;
  }
  testing.value = true;
  testResult.value = null;
  try {
    const res = await ParseTemplateAPI.testTemplate({
      vendor: selectedTpl.value.vendor,
      commandKey: selectedTpl.value.commandKey,
      engine: selectedTpl.value.engine,
      pattern: selectedTpl.value.pattern,
      multiline: selectedTpl.value.multiline,
      parseRules: selectedTpl.value.parseRules,
      aggregation: selectedTpl.value.aggregation,
      appliesTo: selectedTpl.value.appliesTo,
      fieldMapping: selectedTpl.value.fieldMapping,
      rawText: rawEchoInput.value,
    });
    testResult.value = res;
    if (!res.success) {
      toast.error(`解析失败: ${res.error}`);
    } else {
      toast.success(`解析成功，生成 ${res.count} 行数据`);
    }
  } catch (err: any) {
    toast.error(`测试执行异常: ${err.message || err}`);
  } finally {
    testing.value = false;
  }
}

// 弹窗内边改边测
async function runLiveTest() {
  if (!liveTestInput.value.trim()) {
    toast.warning('请先输入待测的回显文本');
    return;
  }
  liveTesting.value = true;
  liveTestResult.value = null;
  try {
    const req = buildRequestPayload();
    const res = await ParseTemplateAPI.testTemplate({
      vendor: req.vendor,
      commandKey: req.commandKey || 'test_key',
      engine: req.engine,
      pattern: req.pattern,
      multiline: req.multiline,
      parseRules: req.parseRules,
      aggregation: req.aggregation,
      appliesTo: req.appliesTo,
      fieldMapping: req.fieldMapping,
      rawText: liveTestInput.value,
    });
    liveTestResult.value = res;
    if (res.success) {
      toast.success(`自测成功，得到 ${res.count} 行结果`);
    } else {
      toast.warning(`自测失败: ${res.error}`);
    }
  } catch (err: any) {
    liveTestResult.value = {
      success: false,
      results: [],
      count: 0,
      error: err.message || String(err),
    };
  } finally {
    liveTesting.value = false;
  }
}

onMounted(() => {
  loadTemplates();
});
</script>
