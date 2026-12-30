<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="任务创建"
      description="配置执行目标设备与操作指令，发布采集、备份或交互命令任务"
    >
      <template #actions>
        <Button variant="outline" @click="goToTaskExecution">
          <Send class="size-4" aria-hidden="true" />
          前往任务执行
        </Button>
        <Button
          :disabled="!canCreate"
          @click="openCreateModal"
        >
          <Plus class="size-4" aria-hidden="true" />
          创建任务
        </Button>
      </template>
    </PageHeader>

    <!-- 顶部一行式任务配置条 -->
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5">
      <div class="flex flex-wrap items-center gap-3">
        <!-- 任务类型 -->
        <div class="flex items-center gap-2">
          <span class="text-xs font-medium text-text-secondary">任务类型</span>
          <div role="radiogroup" aria-label="任务类型" class="flex gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5">
            <label class="cursor-pointer text-center text-xs font-medium">
              <input v-model="selectedTaskType" type="radio" name="task-type" value="normal" class="peer sr-only" />
              <span class="block rounded-md px-2.5 py-1 text-text-secondary transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40">普通任务</span>
            </label>
            <label class="cursor-pointer text-center text-xs font-medium">
              <input v-model="selectedTaskType" type="radio" name="task-type" value="topology" class="peer sr-only" />
              <span class="block rounded-md px-2.5 py-1 text-text-secondary transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40">拓扑采集</span>
            </label>
            <label class="cursor-pointer text-center text-xs font-medium">
              <input v-model="selectedTaskType" type="radio" name="task-type" value="backup" class="peer sr-only" />
              <span class="block rounded-md px-2.5 py-1 text-text-secondary transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40">配置备份</span>
            </label>
          </div>
        </div>

        <template v-if="selectedTaskType === 'normal'">
          <div class="hidden h-5 w-px bg-border sm:block" aria-hidden="true"></div>
          <div class="flex items-center gap-2">
            <span class="text-xs font-medium text-text-secondary">绑定方式</span>
            <div role="radiogroup" aria-label="绑定方式" class="flex gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5">
              <label class="cursor-pointer text-center text-xs font-medium">
                <input v-model="normalMode" type="radio" name="normal-mode" value="group" class="peer sr-only" />
                <span class="block rounded-md px-2.5 py-1 text-text-secondary transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40">统一执行 (模式A)</span>
              </label>
              <label class="cursor-pointer text-center text-xs font-medium">
                <input v-model="normalMode" type="radio" name="normal-mode" value="binding" class="peer sr-only" />
                <span class="block rounded-md px-2.5 py-1 text-text-secondary transition-colors peer-checked:bg-card peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:ring-2 peer-focus-visible:ring-ring/40">分别绑定 (模式B)</span>
              </label>
            </div>
          </div>
        </template>
      </div>

      <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary" data-testid="task-config-summary">
        <template v-if="selectedTaskType === 'normal' && normalMode === 'binding'">
          <span class="tabular-nums">{{ bindingSummary.totalItems }} 个子任务 · {{ bindingSummary.uniqueDeviceCount }} 台设备 · {{ bindingSummary.totalCommandCount }} 条命令</span>
          <Badge v-if="bindingSummary.duplicateDeviceCount > 0" size="sm" variant="info">
            {{ bindingSummary.duplicateDeviceCount }} 台合并
          </Badge>
          <button
            v-if="bindingSummary.invalidCount > 0"
            type="button"
            data-testid="jump-invalid-binding"
            class="inline-flex h-7 items-center gap-1 rounded-md border border-warning/40 bg-warning-bg px-2 text-[11px] font-medium text-warning transition-colors hover:bg-warning-bg/70"
            @click="focusFirstInvalidBinding"
          >
            <Info class="size-3.5" aria-hidden="true" />
            {{ bindingSummary.invalidCount }} 项待完善
          </button>
        </template>
        <template v-else-if="selectedTaskType === 'normal'">
          <span class="tabular-nums">已选 {{ selectedDevices.length }} 台设备</span>
          <span v-if="activeCommandGroup" class="text-text-muted">
            {{ activeCommandGroup.name }} · {{ activeCommandGroup.commands.length }} 条命令
          </span>
        </template>
        <template v-else>
          <span class="tabular-nums">已选 {{ selectedDevices.length }} 台设备</span>
        </template>
      </div>
    </div>

    <!-- 模式B：分别绑定 -->
    <div
      v-if="selectedTaskType === 'normal' && normalMode === 'binding'"
      class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <BindingItemsEditor
        ref="bindingEditorRef"
        v-model="bindingDrafts"
        v-model:active-index="bindingActiveIndex"
        :all-devices="deviceList"
        :command-groups="commandGroupList"
      />
    </div>

    <!-- 模式A / 拓扑采集 / 配置备份：左右双栏布局 -->
    <div v-else class="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-hidden lg:grid-cols-12">
      <!-- 左侧面板: 目标设备选择 -->
      <div class="flex min-h-0 flex-col gap-4 lg:col-span-4">
        <!-- 目标设备 -->
        <Card
          class="flex min-h-0 flex-1 flex-col [&>div:last-child]:flex [&>div:last-child]:min-h-0 [&>div:last-child]:flex-1 [&>div:last-child]:flex-col"
        >
          <template #header>
            <div class="flex items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2">
                <span class="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">1</span>
                <span class="text-sm font-semibold">目标设备</span>
                <Badge v-if="selectedDevices.length > 0" variant="info" size="sm" class="font-mono tabular-nums">
                  已选 {{ selectedDevices.length }}
                </Badge>
              </div>
              <div class="flex shrink-0 items-center gap-2">
                <Button variant="link" size="sm" class="h-auto p-0 text-xs" @click="goToDevices">
                  管理资产
                </Button>
                <Button variant="outline" size="sm" @click="showDeviceSelector = true">
                  <Plus class="size-3.5" aria-hidden="true" />
                  选择设备
                </Button>
              </div>
            </div>
          </template>
          
          <div class="flex flex-col h-full flex-1 min-h-0">
            <!-- 已选设备列表 -->
            <div v-if="selectedDevices.length > 0" class="flex-1 overflow-y-auto scrollbar-custom border border-border rounded-lg bg-bg-panel/20 p-2 min-h-0">
              <div class="space-y-1.5">
                <div
                  v-for="(dev, idx) in selectedDevices"
                  :key="dev.ip"
                  class="group flex items-center justify-between p-2 rounded bg-bg-card hover:bg-bg-panel border border-border/40 transition-colors text-xs"
                >
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="font-mono font-medium truncate text-text-primary">{{ dev.ip }}</span>
                    <Badge variant="secondary" size="sm" class="flex-shrink-0">{{ dev.protocol }}</Badge>
                  </div>
                  <div class="flex items-center gap-2">
                    <span class="text-[10px] text-text-muted truncate max-w-[80px]" :title="dev.group">{{ dev.group || '默认分组' }}</span>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="移除设备"
                      class="size-6 hover:text-destructive opacity-60 group-hover:opacity-100 transition-opacity"
                      @click="selectedDevices.splice(idx, 1)"
                    >
                      <Trash2 :size="14" />
                    </Button>
                  </div>
                </div>
              </div>
            </div>
            <EmptyState
              v-else
              description="暂未选择任何执行目标设备"
              class="flex-1 flex flex-col justify-center items-center py-6"
            />
          </div>
        </Card>

      </div>

      <!-- 右侧面板: 核心业务参数配置 -->
      <div class="lg:col-span-8 flex flex-col min-h-0">
        
        <!-- 步骤2: 普通任务命令组 -->
        <Card
          v-if="selectedTaskType === 'normal'"
          class="border-border rounded-xl h-full flex flex-col [&>div:last-child]:flex [&>div:last-child]:flex-col [&>div:last-child]:flex-1 [&>div:last-child]:min-h-0"
        >
          <template #header>
            <div class="flex items-center gap-2">
              <span class="inline-flex size-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">2</span>
              <span class="text-sm font-semibold">选择命令组</span>
            </div>
          </template>
          <div class="flex-1 min-h-0">
            <CommandGroupSelector
              v-model="selectedCommandGroupId"
              @selectionChange="onCommandGroupChange"
            />
          </div>
        </Card>

        <!-- 步骤2: 备份采集参数 -->
        <Card
          v-else-if="selectedTaskType === 'backup'"
          class="border-border rounded-xl h-full flex flex-col [&>div:last-child]:flex [&>div:last-child]:flex-col [&>div:last-child]:flex-1 [&>div:last-child]:min-h-0"
        >
          <template #header>
            <div class="flex items-center gap-2">
              <span class="inline-flex size-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">2</span>
              <span class="text-sm font-semibold">配置备份参数</span>
            </div>
          </template>
          <div class="flex-1 flex flex-col gap-4 min-h-0 overflow-y-auto scrollbar-custom pr-1">
            <Alert variant="info" title="配置备份说明" class="flex-shrink-0">
              <span class="text-xs">
                此任务类型将自动连接目标设备下载启动配置（通常为 startup-config 或 saved-configuration）。默认参数将在创建任务时自动生成，您也可以在任务列表中点击编辑进行详情配置。
              </span>
            </Alert>
            
            <div class="rounded-xl border border-border bg-bg-panel/40 p-4 flex items-center justify-between gap-4">
              <div>
                <div class="text-sm font-semibold text-text-primary">SFTP 下载超时 (秒)</div>
                <div class="text-xs text-text-muted mt-1">SFTP 下载大配置文件时的独立超时时间。设置为 0 时，自动使用普通命令超时的 2 倍。</div>
              </div>
              <div class="w-32 flex-shrink-0">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  aria-label="SFTP 下载超时（秒）"
                  :model-value="backupSftpTimeoutSec"
                  @update:model-value="(val) => (backupSftpTimeoutSec = val === '' ? 0 : Math.max(0, Number(val) || 0))"
                />
              </div>
            </div>

            <!-- 备份操作逻辑说明 -->
            <div class="rounded-xl border border-border bg-bg-panel/40 p-4 space-y-3">
              <div class="text-sm font-semibold text-text-primary flex items-center gap-2">
                <Info :size="16" />
                备份操作逻辑说明
              </div>
              <div class="text-xs text-text-muted leading-relaxed space-y-2">
                <p><strong>1. 查询启动配置：</strong> 系统首先通过 SSH 登录目标设备，执行预设的查询命令（默认为 <code class="font-mono bg-bg-card px-1 py-0.5 rounded border border-border text-primary">display startup</code>），获取设备的启动配置信息。</p>
                <p><strong>2. 解析文件路径：</strong> 系统自动解析命令回显结果，从中提取出启动配置文件的具体名称及路径（例如 <code class="font-mono bg-bg-card px-1 py-0.5 rounded border border-border text-primary">vrpcfg.zip</code> 或 <code class="font-mono bg-bg-card px-1 py-0.5 rounded border border-border text-primary">startup.cfg</code> 等）。</p>
                <p><strong>3. 文件下载备份：</strong> 提取成功后，系统会通过 SFTP 协议建立文件传输通道，将该配置文件安全下载至执行器的本地存储中，完成闭环备份。</p>
              </div>
            </div>
          </div>
        </Card>

        <!-- 步骤2: 拓扑参数 -->
        <Card
          v-else
          class="border-border rounded-xl h-full flex flex-col [&>div:last-child]:flex [&>div:last-child]:flex-col [&>div:last-child]:flex-1 [&>div:last-child]:min-h-0"
        >
          <template #header>
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2">
                <span class="inline-flex size-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground">2</span>
                <span class="text-sm font-semibold">拓扑采集参数</span>
              </div>
              <div class="flex items-center gap-2">
                <Button :loading="topologyPreviewLoading" @click="loadTopologyPreview" size="sm">
                  <RefreshCw v-if="!topologyPreviewLoading" :size="14" />
                  刷新预览
                </Button>
                <Button variant="outline" @click="goToTopologyCommandConfig" size="sm">
                  <Settings :size="14" />
                  配置中心
                </Button>
              </div>
            </div>
          </template>
          
          <div class="flex-1 flex flex-col gap-4 min-h-0">
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 flex-shrink-0">
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-text-secondary">目标厂商</label>
                <Select
                  :model-value="topologyVendor"
                  :options="topologyVendorOptions"
                  placeholder="按设备资产（默认华为）"
                  class="w-full"
                  @update:model-value="(val) => (topologyVendor = String(val))"
                />
              </div>
              
              <div class="space-y-1.5">
                <label class="block text-xs font-medium text-text-secondary">自动构建拓扑</label>
                <div class="w-full flex items-center justify-between h-8 px-3 rounded-lg border border-border bg-bg-panel/20">
                  <span class="text-xs text-text-muted">采集完成后自动触发拓扑构建</span>
                  <Switch v-model="autoBuildTopology" />
                </div>
              </div>
            </div>
            
            <div class="flex-1 flex flex-col min-h-0 rounded-xl border border-border bg-bg-panel/20 p-4 gap-3">
              <div class="flex items-center justify-between flex-shrink-0">
                <h4 class="text-xs font-semibold text-text-primary">字段级命令覆盖</h4>
                <div class="text-[10px] text-text-muted">
                  在任务维度覆盖默认命令，执行前将按覆盖结果重新生成采集计划
                </div>
              </div>

              <Alert v-if="topologyPreviewError" variant="destructive" class="py-2 flex-shrink-0">
                {{ topologyPreviewError }}
              </Alert>

              <!-- 预览加载/空状态 -->
              <div v-if="topologyPreviewLoading && topologyPreviewCommands.length === 0" class="flex-1 flex flex-col justify-center items-center text-xs text-text-muted py-8">
                <Loader2 :size="20" class="animate-spin mb-2" />
                正在加载拓扑命令预览...
              </div>

              <EmptyState
                v-else-if="topologyPreviewCommands.length === 0"
                title="暂无预览命令"
                description="请先选择设备并刷新预览。"
                class="flex-1 flex flex-col justify-center items-center py-6 bg-bg-card/40 rounded-lg border border-dashed border-border"
              />

              <!-- 命令列表 -->
              <div v-else class="flex-1 overflow-y-auto scrollbar-custom pr-1 space-y-3 min-h-0">
                <div
                  v-for="cmd in topologyPreviewCommands"
                  :key="cmd.fieldKey"
                  class="rounded-xl border border-border bg-bg-card p-3 space-y-3 shadow-sm hover:shadow-md transition-shadow"
                >
                  <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 flex-wrap mb-1">
                        <span class="text-xs font-semibold text-text-primary">{{ cmd.displayName }}</span>
                        <Badge variant="outline" size="sm" class="font-mono text-[10px]">{{ cmd.fieldKey }}</Badge>
                        <Badge :variant="cmd.required ? 'warning' : 'secondary'" size="sm" class="text-[10px]">
                          {{ cmd.required ? "关键" : "可选" }}
                        </Badge>
                        <Badge variant="success" size="sm" class="text-[10px]">{{ cmd.commandSource || "unknown" }}</Badge>
                      </div>
                      <div class="text-[11px] text-text-muted leading-relaxed">
                        {{ cmd.description || "无描述" }}
                      </div>
                    </div>
                    <Checkbox
                      :model-value="topologyEnabledValue(cmd.fieldKey, cmd.enabled)"
                      label="启用"
                      @update:model-value="(val) => onTopologyEnabledChange(cmd.fieldKey, val === true)"
                    />
                  </div>

                  <div class="flex gap-2 items-start">
                    <Textarea
                      :rows="1"
                      placeholder="请输入命令内容"
                      :model-value="topologyCommandValue(cmd.fieldKey, cmd.command)"
                      @update:model-value="(val) => onTopologyCommandInput(cmd.fieldKey, val)"
                      class="flex-1 font-mono text-xs min-h-9 py-1.5"
                    />
                    <div class="flex flex-col gap-1 items-end w-24 flex-shrink-0">
                      <Input
                        type="number"
                        size="sm"
                        min="0"
                        step="1"
                        aria-label="超时(秒)"
                        :model-value="topologyTimeoutValue(cmd.fieldKey, cmd.timeoutSec)"
                        @update:model-value="(val) => onTopologyTimeoutInput(cmd.fieldKey, val === '' ? 0 : Number(val))"
                        class="text-xs font-mono"
                      />
                      <span class="text-[9px] text-text-muted">超时(秒)</span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      class="border-warning/40 text-warning hover:bg-warning-bg"
                      @click="resetTopologyOverride(cmd.fieldKey)"
                    >
                      重置
                    </Button>
                  </div>
                </div>
              </div>

              <div class="flex items-center justify-between text-xs pt-2 border-t border-border flex-shrink-0">
                <span class="text-text-muted">已覆盖 {{ topologyOverrides.length }} 个字段</span>
                <span v-if="topologyInvalidCount > 0" class="text-error font-medium">
                  存在 {{ topologyInvalidCount }} 项已启用但命令为空的覆盖
                </span>
                <span v-else class="text-success font-medium flex items-center gap-1">
                  <Check :size="14" /> 校验通过
                </span>
              </div>
            </div>
          </div>
        </Card>

      </div>
    </div>

    <!-- 创建任务弹窗 -->
    <Dialog
      v-model:open="createModal.show"
      title="创建任务"
      size="md"
      class="max-w-[500px]"
    >
      <div class="space-y-4">
        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">
            任务名称 <span class="text-destructive">*</span>
          </label>
          <Input
            :model-value="createModal.name"
            placeholder="输入任务名称"
            @update:model-value="(val) => (createModal.name = String(val))"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">描述（可选）</label>
          <Textarea
            v-model="createModal.description"
            :rows="2"
            placeholder="输入任务描述"
            class="min-h-16"
          />
        </div>

        <div class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">标签</label>
          <div class="flex flex-col gap-2 w-full">
            <div v-if="createModal.tags.length > 0" class="flex flex-wrap gap-2">
              <Badge
                v-for="(tag, idx) in createModal.tags"
                :key="idx"
                variant="secondary"
                class="gap-1 pr-1"
              >
                <span>{{ tag }}</span>
                <button
                  type="button"
                  :aria-label="`移除标签 ${tag}`"
                  class="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  @click="createModal.tags.splice(idx, 1)"
                >
                  <X :size="12" />
                </button>
              </Badge>
            </div>
            <div class="flex gap-2">
              <div class="flex-1">
                <Input
                  :model-value="createModal.newTag"
                  placeholder="输入标签后点击添加"
                  @update:model-value="(val) => (createModal.newTag = String(val))"
                  @keyup.enter="addTag"
                />
              </div>
              <Button variant="outline" @click="addTag">添加</Button>
            </div>
          </div>
        </div>

        <div v-if="selectedTaskType === 'normal'" class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">错误处理策略</label>
          <Select v-model="createModal.errorMode" :options="errorModeOptions" />
          <p
            v-if="createModal.errorMode === '' || createModal.errorMode === 'pause'"
            class="text-[11px] text-muted-foreground"
          >
            挂起审批期间会占用并发槽；定时调度触发时将自动转为非阻塞处理。
          </p>
        </div>

        <div v-if="selectedTaskType === 'normal'" class="space-y-1.5">
          <label class="block text-xs font-medium text-text-secondary">单设备总超时（秒）</label>
          <Input
            v-model.number="createModal.timeout"
            type="number"
            min="0"
            placeholder="默认 300，0 表示不限"
          />
          <p class="text-[11px] text-muted-foreground">
            单台设备完整执行的总超时上限，0 表示不限；单条命令超时在系统设置中配置。
          </p>
        </div>

        <div class="bg-bg-panel border border-border rounded-lg p-3 space-y-2 w-full">
          <h4 class="text-sm font-medium">绑定预览</h4>
          <template v-if="selectedTaskType === 'normal' && normalMode === 'binding'">
            <div class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
              <span class="tabular-nums">
                共 {{ bindingSummary.totalItems }} 个子任务 · {{ bindingSummary.uniqueDeviceCount }} 台设备 · {{ bindingSummary.totalCommandCount }} 条命令
              </span>
              <Badge v-if="bindingSummary.duplicateDeviceCount > 0" variant="info" size="sm">
                含 {{ bindingSummary.duplicateDeviceCount }} 台跨子任务合并设备
              </Badge>
            </div>
            <div class="max-h-40 overflow-y-auto scrollbar-custom space-y-1.5" data-testid="binding-preview-list">
              <div
                v-for="(status, idx) in bindingSummary.itemStatuses"
                :key="status.uid"
                class="flex items-center gap-2 text-xs"
                data-testid="binding-preview-item"
              >
                <span class="shrink-0 font-mono text-text-muted">#{{ idx + 1 }}</span>
                <span class="min-w-0 truncate text-text-secondary">{{ bindingItemDeviceSummary(bindingDrafts[idx]) }}</span>
                <ArrowRight :size="12" class="shrink-0 text-text-muted" />
                <span class="min-w-0 truncate text-text-muted">{{ status.sourceLabel }}</span>
              </div>
            </div>
          </template>
          <template v-else>
            <div class="flex items-center gap-2 text-sm">
              <Badge variant="secondary">{{ previewPrimaryLabel }}</Badge>
              <ArrowRight :size="14" class="text-text-muted" />
              <span class="text-text-secondary">{{ selectedDevices.length }} 台设备</span>
            </div>
            <div class="flex flex-wrap gap-1 mt-1">
              <span
                v-for="dev in selectedDevices.slice(0, 10)"
                :key="dev.ip"
                class="text-xs font-mono px-1.5 py-0.5 rounded bg-bg-card border border-border text-text-muted"
              >{{ dev.ip }}</span>
              <span v-if="selectedDevices.length > 10" class="text-xs text-text-muted">
                +{{ selectedDevices.length - 10 }} 台
              </span>
            </div>
          </template>
        </div>

        <div class="bg-bg-panel border border-border rounded-lg p-3 flex items-center justify-between w-full">
          <div>
            <div class="text-sm font-medium">原始日志</div>
            <div class="text-xs text-text-muted mt-1">默认关闭。开启后会额外保存完整 SSH 字节流。</div>
          </div>
          <Switch v-model="createModal.enableRawLog" />
        </div>
      </div>

      <template #footer>
        <Button variant="outline" @click="createModal.show = false">取消</Button>
        <Button :disabled="!createModal.name.trim()" @click="confirmCreate">
          确认创建
        </Button>
      </template>
    </Dialog>

    <!-- 设备选择弹窗 -->
    <DeviceSelectorModal
      v-model:visible="showDeviceSelector"
      :devices="deviceList"
      :selected-i-ps="selectedDevices.map(d => d.ip)"
      title="选择目标设备"
      @confirm="onDeviceSelectionConfirm"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import { useRouter } from "vue-router";
import {
  ArrowRight,
  Check,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Trash2,
  X,
} from "@lucide/vue";
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  EmptyState,
  Input,
  Select,
  Switch,
  Textarea,
  PageHeader,
} from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import {
  CommandGroupAPI,
  DeviceAPI,
  SaveTaskGroupRequest,
  TaskGroupAPI,
  TopologyCommandAPI,
  TopologyCommandConfigAPI,
} from "../services/api";
import type {
  DeviceAsset,
  CommandGroup,
  TopologyCommandPreviewView,
  TopologyTaskFieldOverride,
} from "../services/api";
import DeviceSelectorModal from "../components/task/DeviceSelectorModal.vue";
import CommandGroupSelector from "../components/task/CommandGroupSelector.vue";
import BindingItemsEditor from "../components/task/BindingItemsEditor.vue";
import {
  bindingDraftsToTaskItems,
  createEmptyBindingDraft,
  isDraftEmpty,
  validateBindingDrafts,
} from "../components/task/bindingUtils";
import type { BindingDraftItem } from "../components/task/bindingUtils";
import { getLogger } from '@/utils/logger'

const logger = getLogger()

const router = useRouter();

// 设备列表和选择状态
const deviceList = ref<DeviceAsset[]>([]);
const selectedDevices = ref<DeviceAsset[]>([]);
const showDeviceSelector = ref(false);
const selectedTaskType = ref<"normal" | "topology" | "backup">("normal");
const selectedCommandGroupId = ref<number>(0);
const selectedCommandGroup = ref<CommandGroup | null>(null);
const normalMode = ref<"group" | "binding">("group");
const commandGroupList = ref<CommandGroup[]>([]);
const bindingDrafts = ref<BindingDraftItem[]>([createEmptyBindingDraft("custom")]);
const bindingActiveIndex = ref(0);
const bindingEditorRef = ref<InstanceType<typeof BindingItemsEditor> | null>(null);
const activeCommandGroup = computed<CommandGroup | null>(
  () =>
    selectedCommandGroup.value ??
    commandGroupList.value.find((group) => group.id === selectedCommandGroupId.value) ??
    null,
);
const bindingSummary = computed(() =>
  validateBindingDrafts(bindingDrafts.value, commandGroupList.value),
);
const supportedVendors = ref<string[]>([]);
const topologyVendor = ref("");
const topologyVendorOptions = computed(() => [
  { label: "按设备资产（默认华为）", value: "" },
  ...supportedVendors.value.map((vendor) => ({ label: vendor, value: vendor })),
]);
const autoBuildTopology = ref(true);
const backupSftpTimeoutSec = ref(0);

const previewPrimaryLabel = computed(() => {
  if (selectedTaskType.value === "normal") {
    return activeCommandGroup.value?.name || "未选择命令组";
  }
  if (selectedTaskType.value === "topology") {
    return topologyVendor.value || "按设备资产（默认华为）";
  }
  return "配置备份";
});

const topologyOverrides = ref<TopologyTaskFieldOverride[]>([]);
const baseTopologyOverrides = ref<TopologyTaskFieldOverride[]>([]);
const topologyPreview = ref<TopologyCommandPreviewView | null>(null);
const topologyPreviewLoading = ref(false);
const topologyPreviewError = ref("");


const selectedDeviceIDsSignature = computed(() =>
  [...selectedDevices.value]
    .map((item) => item.id)
    .sort((a, b) => a - b)
    .join(","),
);

const topologyPreviewCommands = computed(
  () => topologyPreview.value?.defaultResolution?.commands || [],
);

const topologyInvalidCount = computed(
  () =>
    topologyPreviewCommands.value.filter((cmd: any) => {
      const isEnabled = topologyEnabledValue(cmd.fieldKey, cmd.enabled);
      const commandStr = topologyCommandValue(cmd.fieldKey, cmd.command);
      return isEnabled && String(commandStr).trim() === "";
    }).length,
);

const canCreate = computed(() => {
  if (selectedTaskType.value === "normal" && normalMode.value === "binding") {
    return bindingSummary.value.valid;
  }
  if (selectedTaskType.value === "topology") {
    return selectedDevices.value.length > 0 && topologyInvalidCount.value === 0;
  }
  if (selectedTaskType.value === "backup") {
    return selectedDevices.value.length > 0;
  }
  return selectedDevices.value.length > 0 && selectedCommandGroupId.value > 0;
});

// 创建任务弹窗
const createModal = ref({
  show: false,
  name: "",
  description: "",
  tags: [] as string[],
  newTag: "",
  enableRawLog: false,
  errorMode: "",
  timeout: 300,
});

const errorModeOptions = [
  { label: "跟随全局设置", value: "" },
  { label: "挂起询问", value: "pause" },
  { label: "跳过继续", value: "skip" },
  { label: "终止执行", value: "abort" },
];

function generateDefaultName() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const h = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const s = String(now.getSeconds()).padStart(2, "0");
  return `Task_${y}${m}${d}_${h}${mi}${s}`;
}

function openCreateModal() {
  if (!canCreate.value) return;

  createModal.value = {
    show: true,
    name: generateDefaultName(),
    description: "",
    tags: [],
    newTag: "",
    enableRawLog: false,
    errorMode: "",
    timeout: 300,
  };
}

function addTag() {
  const tag = createModal.value.newTag.trim();
  if (tag && !createModal.value.tags.includes(tag)) {
    createModal.value.tags.push(tag);
  }
  createModal.value.newTag = "";
}

function focusFirstInvalidBinding() {
  const index = bindingSummary.value.firstInvalidIndex;
  if (index < 0) return;
  bindingActiveIndex.value = index;
  bindingEditorRef.value?.focusItem?.(index);
}

function bindingItemDeviceSummary(draft?: BindingDraftItem): string {
  if (!draft) return "未选择设备";
  const seen = new Set<number>();
  const ids: number[] = [];
  for (const rawID of draft.deviceIDs) {
    if (typeof rawID !== "number" || !Number.isInteger(rawID) || rawID <= 0) continue;
    if (seen.has(rawID)) continue;
    seen.add(rawID);
    ids.push(rawID);
  }
  if (ids.length === 0) return "未选择设备";
  const firstID = ids[0]!;
  const firstIP = deviceList.value.find((device) => device.id === firstID)?.ip ?? `ID: ${firstID}`;
  return ids.length > 1 ? `${firstIP} 等 ${ids.length} 台` : firstIP;
}

async function confirmCreate() {
  if (!createModal.value.name.trim()) return;
  const isBindingMode =
    selectedTaskType.value === "normal" && normalMode.value === "binding";
  if (isBindingMode) {
    if (!bindingSummary.value.valid) {
      createModal.value.show = false;
      focusFirstInvalidBinding();
      toast.error("存在未完善的子任务，请修正后重试");
      return;
    }
  } else if (!canCreate.value) {
    return;
  }
  if (selectedTaskType.value === "topology") {
    if (topologyInvalidCount.value > 0) {
      toast.error("存在无效拓扑覆盖项，请修正后重试");
      return;
    }

  }

  try {
    const taskItems = isBindingMode
      ? bindingDraftsToTaskItems(bindingDrafts.value)
      : selectedTaskType.value === "topology" || selectedTaskType.value === "backup"
        ? [
            {
              commandGroupId: "",
              commands: [] as string[],
              deviceIDs: selectedDevices.value.map((d: DeviceAsset) => d.id),
            },
          ]
        : [
            {
              commandGroupId: String(selectedCommandGroupId.value),
              commands: [] as string[],
              deviceIDs: selectedDevices.value.map((d: DeviceAsset) => d.id),
            },
          ];

    const taskGroup = new SaveTaskGroupRequest({
      name: createModal.value.name.trim(),
      description: createModal.value.description.trim(),
      deviceGroup: "",
      commandGroup: isBindingMode ? "" : selectedCommandGroup.value?.name || "",
      maxWorkers: 10,
      timeout:
        selectedTaskType.value === "normal"
          ? Math.max(
              0,
              Number.isFinite(Number(createModal.value.timeout))
                ? Number(createModal.value.timeout)
                : 300,
            )
          : 60,
      errorMode: selectedTaskType.value === "normal" ? createModal.value.errorMode : "",
      taskType: selectedTaskType.value,
      topologyVendor:
        selectedTaskType.value === "topology" ? topologyVendor.value : "",
      topologyFieldOverrides:
        selectedTaskType.value === "topology"
          ? cloneTopologyOverrides(topologyOverrides.value)
          : [],
      autoBuildTopology:
        selectedTaskType.value === "topology" ? autoBuildTopology.value : false,
      mode: isBindingMode ? "binding" : "group",
      items: taskItems,
      tags: [...createModal.value.tags],
      enableRawLog: createModal.value.enableRawLog,
      backupSaveRootPath: "",
      backupDirNamePattern: selectedTaskType.value === 'backup' ? "%Y-%M-%D" : "",
      backupFileNamePattern: selectedTaskType.value === 'backup' ? "%H_startup_%h%m%s.cfg" : "",
      backupStartupCommand: selectedTaskType.value === 'backup' ? "display startup" : "",
      backupSftpTimeoutSec: selectedTaskType.value === 'backup' ? backupSftpTimeoutSec.value : 0,
    });

    const createdTask = await TaskGroupAPI.createTaskGroup(taskGroup);
    logger.info(`任务创建成功，id=${createdTask?.id}`, 'Tasks');
    createModal.value.show = false;
    toast.success("任务创建成功，正在跳转任务执行页");
    router.push({
      path: "/task-execution",
      query: { refresh: String(Date.now()) },
    });
  } catch (err: any) {
    logger.error('创建任务失败', 'Tasks', err);
    toast.error(`创建失败: ${err?.message || err}`);
  }
}

async function loadTopologyVendors() {
  try {
    supportedVendors.value =
      (await TopologyCommandAPI.getTaskTopologyVendors()) || [];
  } catch (err) {
    logger.error('加载拓扑厂商列表失败', 'Tasks', err);
    try {
      supportedVendors.value =
        (await TopologyCommandConfigAPI.getSupportedTopologyVendors()) || [];
    } catch (fallbackErr) {
      logger.error('加载默认拓扑厂商列表兜底失败', 'Tasks', fallbackErr);
      supportedVendors.value = [];
    }
  }
}

function cloneTopologyOverrides(
  overrides?: TopologyTaskFieldOverride[],
): TopologyTaskFieldOverride[] {
  return (overrides || []).map((item) => ({
    fieldKey: String(item.fieldKey || "").trim(),
    command: item.command !== undefined ? String(item.command) : "",
    timeoutSec: item.timeoutSec !== undefined ? Number(item.timeoutSec) : 0,
    enabled: typeof item.enabled === "boolean" ? item.enabled : undefined,
  }));
}

function findTopologyOverride(fieldKey: string) {
  return topologyOverrides.value.find(
    (item: TopologyTaskFieldOverride) => item.fieldKey === fieldKey,
  );
}

function findTopologyOverrideIndex(fieldKey: string) {
  return topologyOverrides.value.findIndex(
    (item: TopologyTaskFieldOverride) => item.fieldKey === fieldKey,
  );
}

function ensureTopologyOverride(fieldKey: string) {
  const normalizedFieldKey = fieldKey.trim();
  let item = findTopologyOverride(normalizedFieldKey);
  if (item) {
    return item;
  }
  const newItem: TopologyTaskFieldOverride = {
    fieldKey: normalizedFieldKey,
    command: "",
    timeoutSec: 0,
  };
  topologyOverrides.value = [...topologyOverrides.value, newItem];
  return newItem;
}

function compactTopologyOverride(fieldKey: string) {
  const index = findTopologyOverrideIndex(fieldKey);
  if (index < 0) {
    return;
  }
  const current = topologyOverrides.value[index];
  if (!current) {
    return;
  }
  const hasCommand = String(current.command || "").trim() !== "";
  const hasTimeout = current.timeoutSec !== undefined && Number(current.timeoutSec) > 0;
  const hasEnabled = typeof current.enabled === "boolean";
  if (hasCommand || hasTimeout || hasEnabled) {
    return;
  }
  topologyOverrides.value = topologyOverrides.value.filter(
    (item: TopologyTaskFieldOverride) => item.fieldKey !== fieldKey,
  );
}

let previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
function markTopologyPreviewDirty() {
  if (previewDebounceTimer) {
    clearTimeout(previewDebounceTimer);
  }
  previewDebounceTimer = setTimeout(() => {
    loadTopologyPreview();
  }, 500);
}

function topologyCommandValue(fieldKey: string, fallback: string) {
  const override = findTopologyOverride(fieldKey);
  if (override && String(override.command || "").trim() !== "") {
    return override.command;
  }
  return fallback || "";
}

function topologyTimeoutValue(fieldKey: string, fallback: number) {
  const override = findTopologyOverride(fieldKey);
  if (override && Number(override.timeoutSec || 0) > 0) {
    return Number(override.timeoutSec);
  }
  return Number(fallback || 0);
}

function topologyEnabledValue(fieldKey: string, fallback: boolean) {
  const override = findTopologyOverride(fieldKey);
  if (override && typeof override.enabled === "boolean") {
    return override.enabled;
  }
  return Boolean(fallback);
}

function onTopologyCommandInput(fieldKey: string, value: string) {
  const override = ensureTopologyOverride(fieldKey);
  if (override) override.command = value;
  compactTopologyOverride(fieldKey);
  markTopologyPreviewDirty();
}

function onTopologyTimeoutInput(fieldKey: string, value: number | undefined) {
  const override = ensureTopologyOverride(fieldKey);
  const v = Number(value || 0);
  if (override) override.timeoutSec = Number.isFinite(v) && v > 0 ? v : 0;
  compactTopologyOverride(fieldKey);
  markTopologyPreviewDirty();
}

function onTopologyEnabledChange(fieldKey: string, value: boolean) {
  const override = ensureTopologyOverride(fieldKey);
  if (override) override.enabled = value;
  compactTopologyOverride(fieldKey);
  markTopologyPreviewDirty();
}

async function resetTopologyOverride(fieldKey: string) {
  topologyOverrides.value = topologyOverrides.value.filter(
    (item: TopologyTaskFieldOverride) => item.fieldKey !== fieldKey,
  );
  markTopologyPreviewDirty();
}

async function loadTopologyPreview() {
  if (selectedTaskType.value !== "topology") {
    return;
  }
  topologyPreviewLoading.value = true;
  topologyPreviewError.value = "";
  try {
    const nextPreview = await TopologyCommandAPI.previewTopologyCommands(
      topologyVendor.value,
      selectedDevices.value.map((item) => item.id),
      cloneTopologyOverrides(topologyOverrides.value),
    );
    topologyPreview.value = nextPreview;
    const cloned = cloneTopologyOverrides(
      nextPreview?.taskOverrides || [],
    );
    
    const isSame = 
      topologyOverrides.value.length === cloned.length &&
      cloned.every((c) => {
        const o = topologyOverrides.value.find(x => x.fieldKey === c.fieldKey);
        return o && o.command === c.command && o.timeoutSec === c.timeoutSec && o.enabled === c.enabled;
      });
      
    if (!isSame) {
      topologyOverrides.value = cloned;
    }
    
    baseTopologyOverrides.value = cloneTopologyOverrides(
      nextPreview?.taskOverrides || [],
    );
  } catch (err: any) {
    logger.error('加载拓扑命令预览失败', 'Tasks', err);
    topologyPreviewError.value = `命令预览加载失败: ${err?.message || err}`;
  } finally {
    topologyPreviewLoading.value = false;
  }
}

function onDeviceSelectionConfirm(devs: DeviceAsset[]) {
  selectedDevices.value = devs;
}

function onCommandGroupChange(group: CommandGroup | null) {
  selectedCommandGroup.value = group;
}

function goToDevices() {
  router.push("/devices");
}

function goToTaskExecution() {
  router.push("/task-execution");
}

function goToTopologyCommandConfig() {
  router.push({ path: "/settings", query: { tab: "topologyCmd" } });
}

async function loadDevices() {
  try {
    const result = await DeviceAPI.listDevices();
    deviceList.value = result || [];
  } catch (err) {
    logger.error('加载设备列表失败', 'Tasks', err);
    deviceList.value = [];
  }
}

async function loadCommandGroups() {
  try {
    const result = await CommandGroupAPI.listCommandGroups();
    commandGroupList.value = result || [];
  } catch (err) {
    logger.error('加载命令组列表失败', 'Tasks', err);
    commandGroupList.value = [];
  }
}

watch(normalMode, (mode) => {
  if (mode !== "binding") return;
  const firstDraft = bindingDrafts.value[0];
  if (
    bindingDrafts.value.length === 1 &&
    firstDraft &&
    isDraftEmpty(firstDraft) &&
    selectedDevices.value.length > 0
  ) {
    const hasGroup = selectedCommandGroupId.value > 0;
    bindingDrafts.value = [
      {
        ...firstDraft,
        deviceIDs: selectedDevices.value.map((device) => device.id),
        sourceType: hasGroup ? "group" : "custom",
        commandGroupId: hasGroup ? selectedCommandGroupId.value : 0,
        commandsText: "",
      },
    ];
    bindingActiveIndex.value = 0;
    toast.info("已将当前设备与命令组带入子任务 #1，可继续新增子任务");
  }
});

watch(
  () => [
    selectedTaskType.value,
    topologyVendor.value,
    selectedDeviceIDsSignature.value,
  ],
  async ([taskType]) => {
    if (taskType !== "topology" || selectedDevices.value.length === 0) {
      topologyPreview.value = null;
      baseTopologyOverrides.value = [];
      topologyOverrides.value = [];
      topologyPreviewError.value = "";
      return;
    }
    await loadTopologyPreview();
  },
);

onMounted(() => {
  void Promise.all([loadDevices(), loadTopologyVendors(), loadCommandGroups()]);
});

onUnmounted(() => {
  if (previewDebounceTimer) {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = null;
  }
});
</script>

<style scoped>
</style>
