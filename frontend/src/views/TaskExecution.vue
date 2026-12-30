<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      :compact="shouldShowExecutionView"
      :title="shouldShowExecutionView ? (executionView.taskName || '任务执行') : '任务执行'"
      :description="shouldShowExecutionView ? executionHeaderDescription : '管理和调度已创建的任务组合，实时监控执行进度与日志'"
    >
      <template v-if="shouldShowExecutionView" #badge>
        <span
          class="flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium"
          :class="taskStatusBadge(executionRunStatus)"
        >
          <span
            class="size-1.5 rounded-full"
            :class="taskStatusDot(executionRunStatus)"
          ></span>
          {{ taskStatusLabel(executionRunStatus) }}
        </span>
        <Badge v-if="executionTaskTypeLabel" variant="info" size="sm">
          {{ executionTaskTypeLabel }}
        </Badge>
        <span
          v-if="currentExecutionRunId"
          class="max-w-[220px] truncate rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-text-muted"
          :title="currentExecutionRunId"
        >
          {{ currentExecutionRunId }}
        </span>
      </template>
      <template #actions>
        <template v-if="shouldShowExecutionView">
          <Button
            v-if="executionView.active && isRunning"
            variant="destructive"
            @click="stopExecution"
          >
            停止任务
          </Button>
          <Button
            v-if="executionView.taskType === 'topology' && isExecutionTerminal"
            variant="outline"
            @click="router.push('/topology')"
          >
            查看拓扑图谱
          </Button>
          <Button
            v-if="isExecutionTerminal && currentExecutionRunId"
            variant="outline"
            :loading="openingOutputFolder"
            @click="handleOpenOutputFolder"
          >
            <FolderOpen class="size-4" aria-hidden="true" />
            打开回显文件夹
          </Button>
          <Button
            variant="outline"
            :disabled="isRunning || awaitingSnapshot"
            @click="closeExecutionView"
          >
            <ArrowLeft class="size-4" aria-hidden="true" />
            返回任务列表
          </Button>
        </template>
        <template v-else>
          <Button
            variant="default"
            @click="goToTaskCreate"
          >
            <Plus class="size-4" aria-hidden="true" />
            创建新任务
          </Button>
          <Button
            variant="outline"
            @click="refreshTaskList"
          >
            <RefreshCw class="size-4" aria-hidden="true" />
            刷新
          </Button>
        </template>
      </template>
    </PageHeader>

    <!-- ==================== 任务执行内容 ==================== -->
    <div class="flex min-h-0 flex-1 flex-col gap-3">
      <!-- 执行视图（正在运行或查看执行结果时显示） -->
      <template v-if="shouldShowExecutionView">
        <div class="flex min-h-0 flex-1 flex-col gap-3">
          <!-- 统一执行进度面板（单一进度条 + 实时设备状态统计/筛选 + 多阶段流程条） -->
          <div class="shrink-0 rounded-xl border border-border bg-card/80 px-4 py-3 shadow-card">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  v-for="chip in executionStatusChips"
                  :key="chip.key"
                  type="button"
                  class="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors"
                  :class="
                    deviceStatusFilter === chip.key
                      ? 'border-accent/50 bg-accent-bg font-medium text-accent'
                      : 'border-border/70 bg-bg-secondary/50 text-text-secondary hover:border-border hover:text-text-primary'
                  "
                  @click="deviceStatusFilter = chip.key"
                >
                  <span v-if="chip.dotClass" class="size-1.5 rounded-full" :class="chip.dotClass"></span>
                  <span>{{ chip.label }}</span>
                  <span class="font-mono text-[11px] tabular-nums">{{ chip.count }}</span>
                </button>
              </div>

              <div class="flex items-center gap-3">
                <div v-if="deviceCardUnits.length > 6" class="w-44">
                  <Input
                    :model-value="deviceSearchQuery"
                    placeholder="筛选设备 IP..."
                    clearable
                    size="sm"
                    @update:model-value="deviceSearchQuery = String($event)"
                  >
                    <template #prefix>
                      <Search class="size-3.5" aria-hidden="true" />
                    </template>
                  </Input>
                </div>
                <span v-if="deviceCardUnits.length > 0" class="text-xs text-text-muted tabular-nums">
                  {{ finishedDeviceUnitCount }}/{{ deviceCardUnits.length }} 台完成
                </span>
                <span class="font-mono text-sm font-semibold text-text-primary tabular-nums">
                  {{ progressPercent }}%
                </span>
              </div>
            </div>

            <div
              role="progressbar"
              :aria-valuenow="progressPercent"
              aria-valuemin="0"
              aria-valuemax="100"
              class="mt-2 h-2 w-full overflow-hidden rounded-full bg-bg-panel"
            >
              <div
                class="h-full rounded-full transition-all duration-300"
                :class="executionProgressBarClass"
                :style="{ width: `${Math.min(100, Math.max(0, progressPercent))}%` }"
              />
            </div>

            <!-- 仅多阶段任务（如拓扑采集）展示紧凑流程条，避免单阶段重复进度条 -->
            <div v-if="executionStages.length > 1" class="mt-2.5 border-t border-border/60 pt-2.5">
              <StageProgress :stages="executionStages" :units="executionUnits" />
            </div>
          </div>

          <!-- 批量重置 SSH 密钥提示条 -->
          <Alert
            v-if="sshKeyMismatchUnits.length > 0 && !hideSshMismatchBanner"
            variant="warning"
            closable
            class="shrink-0"
            @close="hideSshMismatchBanner = true"
          >
            <div class="flex items-center justify-between gap-2 w-full">
              <span>发现 {{ sshKeyMismatchUnits.length }} 台设备主机密钥不匹配导致连接失败。</span>
              <Button size="sm" @click="sshMismatchModal.show = true">
                批量处理
              </Button>
            </div>
          </Alert>

          <!-- 挂起审批提示条 (交互确认 / 风险命令审批) -->
          <Alert
            v-if="pendingSuspendRequests.length > 0"
            variant="warning"
            class="shrink-0 border border-amber-400 bg-amber-50/90 dark:bg-amber-950/40"
          >
            <div class="flex items-center justify-between w-full flex-wrap gap-2">
              <div class="flex items-center gap-2">
                <span class="font-semibold text-amber-800 dark:text-amber-200">
                  存在 {{ pendingSuspendRequests.length }} 个设备挂起审批待处理
                </span>
                <span class="text-xs text-amber-700 dark:text-amber-300">
                  （遇到执行报错、交互确认或风险命令拦截，设备暂停等待工程师审批决策）
                </span>
              </div>
              <div class="flex items-center gap-2">
                <Button
                  size="sm"
                  @click="suspendDialog.show = true"
                >
                  处理审批 ({{ pendingSuspendRequests.length }})
                </Button>
              </div>
            </div>
          </Alert>

          <!-- 本次运行指标（读取快照 metricsJson，无数据自动隐藏） -->
          <MetricsSummaryCard :metrics-json="executionSnapshot?.metricsJson" />

          <!-- 设备卡片网格 -->
          <div class="flex-1 overflow-auto scrollbar-custom min-h-0 relative" ref="devicesContainer">
            <div v-if="deviceCardUnits.length === 0 && (isRunning || awaitingSnapshot)" class="flex flex-col items-center justify-center h-48 text-text-muted gap-3">
              <div class="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
              <p class="text-sm">正在初始化任务...</p>
            </div>
            <EmptyState
              v-else-if="filteredDeviceCardUnits.length === 0 && deviceCardUnits.length > 0"
              title="无匹配设备"
              description="当前筛选条件下没有设备，可切换为「全部」查看"
            >
              <template #action>
                <Button
                  variant="outline"
                  size="sm"
                  @click="deviceStatusFilter = 'all'; deviceSearchQuery = ''"
                >
                  重置筛选
                </Button>
              </template>
            </EmptyState>
            <div v-else>
              <div v-if="filteredDeviceCardUnits.length > VISIBLE_DEVICE_LIMIT" class="text-xs text-text-muted mb-2 px-1">
                共 {{ filteredDeviceCardUnits.length }} 台设备，当前展示 {{ visibleUnits.length }} 台
                <Button variant="link" size="sm" class="ml-2 h-auto p-0" @click="showAllDevices = !showAllDevices">
                  {{ showAllDevices ? "收起" : "显示全部" }}
                </Button>
              </div>

              <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                <div
                  v-for="unit in visibleUnits"
                  :key="unit.id || unit.targetKey"
                  class="overflow-hidden rounded-xl border bg-card shadow-card transition-colors"
                  :class="statusBorder(unit.status)"
                >
                  <div class="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-3.5 py-2">
                    <div class="flex min-w-0 items-center gap-1.5">
                      <span class="truncate font-mono text-sm font-semibold">{{ unit.targetKey }}</span>
                      <Badge v-if="unit.unitLabel" size="sm" variant="outline" class="shrink-0">{{ unit.unitLabel }}</Badge>
                    </div>
                    <div class="flex shrink-0 items-center gap-2">
                      <span class="font-mono text-xs text-text-muted tabular-nums" title="命令步骤进度">
                        {{ unit.doneSteps }}/{{ unit.totalSteps }}
                      </span>
                      <span class="flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium" :class="statusBadge(unit.status)">
                        <span class="size-1.5 rounded-full" :class="statusDot(unit.status)"></span>
                        {{ statusLabel(unit.status) }}
                      </span>
                    </div>
                  </div>
                  <div
                    v-if="unit.errorMessage"
                    class="border-b border-error/20 bg-error-bg px-3.5 py-1.5 text-xs text-error"
                    :title="unit.errorMessage"
                  >
                    <p class="m-0 line-clamp-2 break-all">{{ unit.errorMessage }}</p>
                  </div>
                  <VirtualLogTerminal :logs="unit.logs || []" :total-count="unit.logCount || 0" :truncated="unit.truncated || false" :device-ip="unit.targetKey" />
                </div>
              </div>

              <div v-if="!showAllDevices && filteredDeviceCardUnits.length > visibleUnits.length" class="text-center py-4 text-text-muted text-sm">
                还有 {{ filteredDeviceCardUnits.length - visibleUnits.length }} 台设备未展开
                <Button variant="link" size="sm" class="ml-2 h-auto p-0" @click="showAllDevices = true">显示全部</Button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- 任务列表视图 -->
      <template v-else>
        <!-- 搜索和筛选（仅在任务列表视图展示） -->
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2.5">
            <div class="w-64">
              <Input
                :model-value="searchQuery"
                placeholder="搜索任务..."
                clearable
                @update:model-value="searchQuery = String($event)"
              >
                <template #prefix>
                  <Search class="size-3.5" aria-hidden="true" />
                </template>
              </Input>
            </div>
            <Select
              :model-value="filterStatus"
              :options="statusFilterOptions"
              placeholder="全部状态"
              class="w-32"
              @update:model-value="filterStatus = String($event)"
            />
            <Select
              :model-value="filterMode"
              :options="modeFilterOptions"
              placeholder="全部模式"
              class="w-44"
              @update:model-value="filterMode = String($event)"
            />
          </div>
          <div class="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              共 <strong class="font-medium text-foreground">{{ filteredTasks.length }}</strong> 个任务
            </span>
          </div>
        </div>

        <div class="flex-1 overflow-auto scrollbar-custom min-h-0 space-y-4">
          <div v-if="loading" class="flex items-center justify-center h-48">
            <div class="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
          </div>
          <EmptyState
            v-else-if="loadError"
            title="任务列表加载失败"
            :description="loadError"
          >
            <template #action>
              <Button variant="outline" @click="loadTasks('retry')">重试加载</Button>
            </template>
          </EmptyState>
          <EmptyState
            v-else-if="filteredTasks.length === 0"
            title="暂无任务"
            description="请前往「任务创建」页面创建"
          />
          <div v-else class="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card
              v-for="task in filteredTasks"
              :key="task.id"
              :padded="false"
              class="group/card overflow-hidden transition-colors hover:border-text-muted/40"
            >
              <!-- 卡片头部 -->
              <div class="flex items-start justify-between border-b border-border/80 px-4 py-3">
                <div class="min-w-0 flex-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="truncate text-sm font-semibold text-foreground">{{ task.name }}</h3>
                    <Badge size="sm" :variant="isTopologyTask(task) ? 'info' : 'secondary'">{{ isTopologyTask(task) ? "拓扑采集" : "普通任务" }}</Badge>
                    <Badge size="sm" :variant="task.mode === 'group' ? 'success' : 'warning'">{{ task.mode === "group" ? "模式A" : "模式B" }}</Badge>
                    <span
                      class="flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium"
                      :class="taskStatusBadge(task.latestRunStatus || task.status)"
                    >
                      <span class="size-1.5 rounded-full" :class="taskStatusDot(task.latestRunStatus || task.status)"></span>
                      {{ taskStatusLabel(task.latestRunStatus || task.status) }}
                    </span>
                  </div>
                  <p class="mt-1 line-clamp-1 text-xs text-muted-foreground">{{ task.description || "暂无描述" }}</p>
                </div>
                <!-- 操作按钮 -->
                <div class="ml-2 flex shrink-0 items-center gap-0.5">
                  <Tooltip content="查看详情">
                    <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-foreground" aria-label="查看详情" @click="openTaskDetail(task)">
                      <FileText class="size-3.5" />
                    </Button>
                  </Tooltip>
                  <Tooltip :content="!task.canEdit ? '任务存在活跃运行，不可编辑' : isTopologyTask(task) ? '编辑拓扑任务（支持字段级覆盖）' : '编辑任务'">
                    <span class="inline-flex">
                      <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-foreground" aria-label="编辑任务" :disabled="!task.canEdit" @click="openTaskEdit(task)">
                        <Pencil class="size-3.5" />
                      </Button>
                    </span>
                  </Tooltip>
                  <Tooltip content="查看执行历史">
                    <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:text-foreground" aria-label="查看执行历史" @click="showExecutionHistory(task)">
                      <ArrowUpRight class="size-3.5" />
                    </Button>
                  </Tooltip>
                  <Tooltip content="执行">
                    <span class="inline-flex">
                      <Button variant="ghost" size="icon" class="size-7 bg-accent-bg text-accent hover:bg-accent/20 hover:text-accent" aria-label="执行任务" :disabled="isRunning || awaitingSnapshot" @click="executeTask(task)">
                        <Play class="size-3.5" />
                      </Button>
                    </span>
                  </Tooltip>
                  <Tooltip content="删除">
                    <Button variant="ghost" size="icon" class="size-7 text-text-secondary hover:bg-error-bg hover:text-destructive" aria-label="删除任务" @click="confirmDelete(task)">
                      <Trash2 class="size-3.5" />
                    </Button>
                  </Tooltip>
                </div>
              </div>

              <!-- 绑定详情 -->
              <div class="px-4 py-3">
                <template v-if="isTopologyTask(task)">
                  <div class="flex items-center gap-2 text-xs">
                    <Badge size="sm" variant="secondary">厂商: {{ topologyVendorLabel(task) }}</Badge>
                    <span class="text-text-secondary">{{ topologyDeviceCount(task) }} 台设备</span>
                  </div>
                </template>
                <template v-else-if="task.mode === 'group'">
                  <div v-for="(item, idx) in task.items || []" :key="idx" class="flex items-center gap-2 text-xs">
                    <Badge size="sm" variant="secondary" class="max-w-[200px] truncate">命令组: {{ commandGroupMapById.get(Number(item.commandGroupId))?.name || task.commandGroup || item.commandGroupId || '-' }}</Badge>
                    <ArrowRight class="size-3.5 shrink-0 text-text-muted" />
                    <span class="text-text-secondary">{{ Array.isArray(item.deviceIDs) ? item.deviceIDs.length : 0 }} 台设备</span>
                  </div>
                </template>
                <template v-else>
                  <div class="space-y-1">
                    <div v-for="(item, idx) in (task.items || []).slice(0, 3)" :key="idx" class="flex items-center gap-2 text-xs">
                      <span class="min-w-0 flex-1 truncate font-mono text-text-secondary">{{ bindingDeviceSummary(item) }}</span>
                      <ArrowRight class="size-3.5 shrink-0 text-text-muted" />
                      <span class="max-w-[55%] shrink-0 truncate text-right text-text-muted">{{ bindingCommandSummary(item) }}</span>
                    </div>
                    <div v-if="(task.items || []).length > 3" class="text-xs text-text-muted">
                      + 还有 {{ (task.items || []).length - 3 }} 个子任务 · 共 {{ uniqueDeviceIdCount(task) }} 台设备
                    </div>
                    <div v-else-if="(task.items || []).length > 1" class="text-xs text-text-muted">
                      共 {{ (task.items || []).length }} 个子任务 · {{ uniqueDeviceIdCount(task) }} 台去重设备
                    </div>
                  </div>
                </template>
              </div>

              <!-- 标签和时间 -->
              <div class="px-4 py-2 border-t border-border bg-bg-secondary/30 text-xs text-text-muted flex items-center justify-between">
                <div class="flex items-center gap-1.5 overflow-hidden">
                  <Badge v-for="tag in (task.tags || []).slice(0, 3)" :key="tag" size="sm" variant="secondary">{{ tag }}</Badge>
                </div>
                <span class="flex-shrink-0 ml-2">{{ formatDate(task.updatedAt) }}</span>
              </div>
            </Card>
          </div>
        </div>
      </template>
    </div>

    <!-- SSH 密钥重置冲突弹窗 -->
    <Dialog
      v-model:open="sshMismatchModal.show"
      title="主机密钥不匹配"
      size="md"
      class="max-w-[500px]"
      body-class="flex flex-col overflow-hidden"
    >
      <div class="flex min-h-0 flex-1 flex-col gap-3.5">
        <Alert variant="warning" class="shrink-0">
          检测到以下设备的 SSH 主机密钥发生改变，可能是由于设备重装或网络变更导致。
        </Alert>
        <div class="scrollbar-custom min-h-0 flex-1 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-bg-panel p-3">
          <div
            v-for="unit in sshKeyMismatchUnits"
            :key="unit.targetKey"
            class="flex items-center gap-2 text-sm"
          >
            <span class="font-mono text-text-primary">{{ unit.targetKey }}</span>
            <Badge size="sm" variant="destructive">指纹冲突</Badge>
          </div>
        </div>
        <p class="shrink-0 text-xs text-text-muted">
          您可以选择批量清理这些设备的已知指纹记录，重置后下次连接会自动接受新密钥。
        </p>
      </div>
      <template #footer>
        <Button variant="outline" @click="sshMismatchModal.show = false">取消</Button>
        <Button
          variant="secondary"
          :loading="sshMismatchModal.processing"
          @click="handleResetSSHAndRetry(false)"
        >
          仅重置密钥
        </Button>
        <Button
          :loading="sshMismatchModal.processing"
          @click="handleResetSSHAndRetry(true)"
        >
          重置并重试任务
        </Button>
      </template>
    </Dialog>

    <!-- 设备挂起审批弹窗 -->
    <Dialog
      v-model:open="suspendDialog.show"
      title="设备交互挂起与风险审批"
      size="lg"
      body-class="flex flex-col overflow-hidden"
    >
      <div class="flex min-h-0 flex-1 flex-col gap-3.5">
        <Alert variant="info" class="shrink-0">
          以下设备在执行过程中遇到命令报错、交互确认提示或命中高危风险策略，已局部挂起等待处理。单机等待决策超时默认为 5 分钟。
        </Alert>
        <div
          v-if="pendingSuspendRequests.length > 0"
          class="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2"
        >
          <span class="text-xs text-text-secondary">
            当前共有 <strong class="font-semibold text-text-primary">{{ pendingSuspendRequests.length }}</strong> 台设备等待审批
          </span>
          <div class="flex items-center gap-2">
            <Button
              size="sm"
              :loading="suspendDialog.batchSubmittingAction === 'continue'"
              :disabled="isSuspendSubmitting"
              @click="handleBatchResolveSuspend('continue')"
            >
              <CheckCheck class="size-3.5" aria-hidden="true" />
              一键通过 ({{ pendingSuspendRequests.length }})
            </Button>
            <Button
              size="sm"
              variant="destructive"
              :loading="suspendDialog.batchSubmittingAction === 'abort'"
              :disabled="isSuspendSubmitting"
              @click="handleBatchResolveSuspend('abort')"
            >
              <XCircle class="size-3.5" aria-hidden="true" />
              一键拒绝 ({{ pendingSuspendRequests.length }})
            </Button>
          </div>
        </div>
        <div class="scrollbar-custom min-h-0 flex-1 space-y-3 overflow-y-auto">
          <div
            v-for="req in pendingSuspendRequests"
            :key="req.id"
            class="p-3 border border-border rounded-lg bg-bg-panel space-y-2"
          >
            <div class="flex items-center justify-between">
              <div class="flex items-center gap-2">
                <span class="font-bold text-sm text-text-primary">{{ req.deviceIp }}</span>
                <Badge size="sm" variant="warning">等待决策</Badge>
              </div>
              <div class="flex items-center gap-2">
                <Button
                  size="sm"
                  :loading="suspendDialog.submittingId === req.id"
                  :disabled="isSuspendSubmitting"
                  @click="handleResolveSuspend(req.id, 'continue')"
                >
                  批准放行 (Continue)
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  :loading="suspendDialog.submittingId === req.id"
                  :disabled="isSuspendSubmitting"
                  @click="handleResolveSuspend(req.id, 'abort')"
                >
                  终止执行 (Abort)
                </Button>
              </div>
            </div>
            <div v-if="req.command" class="text-xs bg-bg-card p-2 rounded font-mono text-text-secondary">
              <span class="text-text-muted">待执行命令: </span>{{ req.command }}
            </div>
            <div v-if="req.prompt" class="text-xs text-text-muted bg-bg-card/50 p-2 rounded">
              <span class="text-text-muted">挂起原因/提示: </span>{{ req.prompt }}
            </div>
          </div>
          <div v-if="pendingSuspendRequests.length === 0" class="text-center py-6 text-sm text-text-muted">
            暂无挂起等待中的审批
          </div>
        </div>
      </div>
      <template #footer>
        <Button variant="outline" @click="suspendDialog.show = false">关闭</Button>
        <Button
          v-if="pendingSuspendRequests.length > 0"
          variant="secondary"
          :disabled="isSuspendSubmitting"
          @click="fetchPendingSuspendRequests"
        >
          刷新列表
        </Button>
      </template>
    </Dialog>

    <!-- 删除确认弹窗 -->
    <ConfirmDialog
      v-model:open="deleteConfirm.open"
      title="确认删除"
      :message="deleteConfirm.task ? `确定要删除任务「${deleteConfirm.task.name}」吗？此操作不可撤销。` : ''"
      confirm-text="删除"
      cancel-text="取消"
      variant="destructive"
      :loading="deleteConfirm.loading"
      @confirm="handleConfirmDelete"
      @cancel="handleCancelDelete"
    />

    <!-- 停止任务确认弹窗 -->
    <ConfirmDialog
      v-model:open="stopConfirm.open"
      title="停止任务"
      message="确定要停止当前执行任务吗？"
      confirm-text="停止任务"
      cancel-text="取消"
      variant="destructive"
      :loading="stopConfirm.loading"
      @confirm="handleConfirmStopExecution"
      @cancel="handleCancelStopExecution"
    />

    <!-- 执行历史抽屉 -->
    <ExecutionHistoryDrawer
      v-model="historyDrawer.show"
      :task-group-id="historyDrawer.taskGroupId"
      :task-group-name="historyDrawer.taskGroupName"
    />

    <TaskDetailModal
      v-model="detailModal.show"
      :loading="detailModal.loading"
      :detail="detailModal.detail"
      @edit="editFromDetail"
    />

    <TaskEditModal
      v-model="editModal.show"
      :task="editModal.task"
      :loading="editModal.loading"
      :saving="editModal.saving"
      :all-devices="editReferences.devices"
      :command-groups="editReferences.commandGroups"
      @save="saveTaskEdit"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import { useRouter, useRoute } from "vue-router";
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Input,
  Select,
  Tooltip,
  PageHeader,
} from "@/shared/components/ui";
import { toast } from "@/shared/composables/useToast";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CheckCheck,
  FileText,
  FolderOpen,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  XCircle,
} from "@lucide/vue";
import {
  CommandGroupAPI,
  DeviceAPI,
  ExecutionHistoryAPI,
  TaskExecutionAPI,
  TaskGroupAPI,
} from "../services/api";
import type {
  CommandGroup,
  DeviceAsset,
  SaveTaskGroupRequest,
  TaskGroup,
  TaskGroupDetailViewModel,
  TaskGroupListView,
} from "../services/api";
import { useTaskexecStore } from "../stores/taskexecStore";
import VirtualLogTerminal from "../components/task/VirtualLogTerminal.vue";
import ExecutionHistoryDrawer from "../components/task/ExecutionHistoryDrawer.vue";
import TaskDetailModal from "../components/task/TaskDetailModal.vue";
import TaskEditModal from "../components/task/TaskEditModal.vue";
import StageProgress from "../components/task/StageProgress.vue";
import MetricsSummaryCard from "../components/MetricsSummaryCard.vue";
import type { StageSnapshot, UnitSnapshot } from "../types/taskexec";
import { createModuleLogger } from '@/utils/logger'
import { isLoggedError } from '@/shared/api/invoke'

// 创建模块专用logger，统一日志入口
const log = createModuleLogger('TaskExecution')

const router = useRouter();
const route = useRoute();
const taskexecStore = useTaskexecStore();

// ================== 任务执行状态 ==================
const loading = ref(false);
const loadError = ref("");
const tasks = ref<TaskGroupListView[]>([]);
const searchQuery = ref("");
const filterStatus = ref("");
const filterMode = ref("");

const statusFilterOptions = [
  { label: "全部状态", value: "" },
  { label: "待执行", value: "pending" },
  { label: "执行中", value: "running" },
  { label: "已完成", value: "completed" },
  { label: "部分成功", value: "partial" },
  { label: "失败", value: "failed" },
];

const modeFilterOptions = [
  { label: "全部模式", value: "" },
  { label: "模式A（统一执行）", value: "group" },
  { label: "模式B（分别绑定）", value: "binding" },
];

// 执行视图状态 (阶段3: 统一执行框架 - 使用runId驱动)
const executionView = ref({
  active: false,
  taskId: 0 as number,
  runId: "" as string, // 统一运行时runId
  taskName: "",
  taskType: "normal" as "normal" | "topology" | "inspection" | "ceas",
});
const awaitingSnapshot = ref(false);
let snapshotTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
const SNAPSHOT_TIMEOUT = 10000;
let snapshotPollTimer: ReturnType<typeof setInterval> | null = null;
const SNAPSHOT_POLL_INTERVAL = 1000;

// 删除确认弹窗
const deleteConfirm = ref({
  open: false,
  loading: false,
  task: null as TaskGroupListView | null,
});

const stopConfirm = ref<{
  open: boolean;
  loading: boolean;
  runId: string;
  resolver: ((stopped: boolean) => void) | null;
}>({
  open: false,
  loading: false,
  runId: "",
  resolver: null,
});

// 执行历史抽屉
const historyDrawer = ref({
  show: false,
  taskGroupId: "",
  taskGroupName: "",
});

// 任务详情弹窗
const detailModal = ref({
  show: false,
  loading: false,
  detail: null as TaskGroupDetailViewModel | null,
});

// 任务编辑弹窗
const editModal = ref({
  show: false,
  loading: false,
  saving: false,
  task: null as TaskGroup | null,
});

const editReferences = ref({
  devices: [] as DeviceAsset[],
  commandGroups: [] as CommandGroup[],
});

const deviceMapById = computed(() => {
  const map = new Map<number, DeviceAsset>();
  for (const device of editReferences.value.devices || []) {
    map.set(Number(device.id), device);
  }
  return map;
});

const commandGroupMapById = computed(() => {
  const map = new Map<number, CommandGroup>();
  for (const group of editReferences.value.commandGroups || []) {
    map.set(Number(group.id), group);
  }
  return map;
});



// 虚拟滚动优化状态
const showAllDevices = ref(false);
const VISIBLE_DEVICE_LIMIT = 30;
const deviceStatusFilter = ref<"all" | "running" | "completed" | "partial" | "failed" | "pending">("all");
const deviceSearchQuery = ref("");

// SSH 主机密钥不匹配处理状态
const hideSshMismatchBanner = ref(false);
const sshMismatchModal = ref({
  show: false,
  processing: false
});

// 交互挂起与风险审批状态
const pendingSuspendRequests = ref<any[]>([]);
const suspendDialog = ref({
  show: false,
  submittingId: "",
  batchSubmittingAction: "" as "" | "continue" | "abort",
});
const isSuspendSubmitting = computed(
  () =>
    suspendDialog.value.submittingId !== "" ||
    suspendDialog.value.batchSubmittingAction !== "",
);
const openingOutputFolder = ref(false);

function triggerToast(msg: string, type: "success" | "error" = "success") {
  if (type === "success") {
    toast.success(msg);
  } else {
    toast.error(msg);
  }
}

// ================== 计算属性 - 从 Store 获取 ==================
const executionSnapshot = computed(() => taskexecStore.currentSnapshot);
const currentExecutionRunId = computed(
  () => executionView.value.runId || taskexecStore.currentRunId || "",
);
const isRunning = computed(() => taskexecStore.isRunning);
const shouldShowExecutionView = computed(() => {
  return (
    executionView.value.active &&
    (awaitingSnapshot.value || isRunning.value || !!executionSnapshot.value)
  );
});
const progressPercent = computed(() => {
  const snapshot = executionSnapshot.value;
  if (!snapshot) {
    return 0;
  }

  const runProgress = snapshot.progress ?? 0;
  // L-18: 终态下直接采信后端权威计算的 run.progress，避免多阶段中止/取消时被已落库子阶段均值拉高到 100%
  if (
    ["completed", "partial", "failed", "cancelled", "aborted"].includes(
      String(snapshot.status || ""),
    )
  ) {
    return runProgress;
  }
  if (Array.isArray(snapshot.stages) && snapshot.stages.length > 0) {
    const total = snapshot.stages.reduce(
      (sum, stage) => sum + (stage.progress || 0),
      0,
    );
    const stageProgress = Math.round(total / snapshot.stages.length);
    return Math.max(runProgress, stageProgress);
  }

  return runProgress;
});
// ================== 统一运行时 Stage/Unit 数据 (新增) ==================
const executionStages = computed<StageSnapshot[]>(() => {
  return (executionSnapshot.value as any)?.stages || [];
});

const executionUnits = computed<UnitSnapshot[]>(() => {
  return (executionSnapshot.value as any)?.units || [];
});

const executionRunStatus = computed(() => {
  const snapshot = executionSnapshot.value;
  if (snapshot?.status) {
    return snapshot.status;
  }
  if (awaitingSnapshot.value) {
    return "pending";
  }
  return isRunning.value ? "running" : "pending";
});

function isDeviceExecutionUnit(unit: UnitSnapshot): boolean {
  // 基本条件：必须是设备类型单元且有有效目标
  if (
    normalizeString(unit.kind) !== "device" ||
    normalizeString(unit.targetType) !== "device_ip" ||
    normalizeString(unit.targetKey) === ""
  ) {
    return false;
  }

  // 拓扑任务特殊处理：只显示 device_collect 阶段的设备单元
  if (executionView.value.taskType === "topology") {
    const stage = executionStages.value.find((s) => s.id === unit.stageId);
    if (stage && normalizeString(stage.kind) !== "device_collect") {
      return false;
    }
  }

  return true;
}

function deviceUnitPriority(
  unit: UnitSnapshot,
  stageOrderMap: Map<string, number>,
): number {
  const statusPriority: Record<string, number> = {
    running: 700,
    failed: 600,
    partial: 550,
    cancelled: 500,
    pending: 300,
    completed: 200,
  };
  const stageOrder = stageOrderMap.get(unit.stageId) ?? 0;
  const progress = Number(unit.progress || 0);
  const doneSteps = Number(unit.doneSteps || 0);
  return (
    (statusPriority[unit.status] || 0) * 1000000 +
    stageOrder * 10000 +
    progress * 100 +
    doneSteps
  );
}

const deviceCardUnits = computed<UnitSnapshot[]>(() => {
  const stages = executionStages.value;
  const stageOrderMap = new Map<string, number>(
    stages.map((stage) => [stage.id, stage.order]),
  );
  const groups = new Map<string, UnitSnapshot[]>();

  for (const unit of executionUnits.value) {
    if (!isDeviceExecutionUnit(unit)) {
      continue;
    }
    const key = normalizeString(unit.targetKey);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key)!.push(unit);
  }

  const compareUnitOrder = (left: UnitSnapshot, right: UnitSnapshot): number => {
    const targetDiff = normalizeString(left.targetKey).localeCompare(
      normalizeString(right.targetKey),
    );
    if (targetDiff !== 0) {
      return targetDiff;
    }
    const labelDiff = normalizeString(left.unitLabel).localeCompare(
      normalizeString(right.unitLabel),
    );
    if (labelDiff !== 0) {
      return labelDiff;
    }
    return normalizeString(left.id).localeCompare(normalizeString(right.id));
  };

  const compareCollapsedPriority = (left: UnitSnapshot, right: UnitSnapshot): number => {
    const priorityDiff =
      deviceUnitPriority(right, stageOrderMap) -
      deviceUnitPriority(left, stageOrderMap);
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    return normalizeString(left.id).localeCompare(normalizeString(right.id));
  };

  const projected: UnitSnapshot[] = [];
  for (const group of groups.values()) {
    const stageIds = new Set(
      group.map((unit) => normalizeString(unit.stageId)),
    );
    const keepAllSameStageUnits =
      executionView.value.taskType !== "topology" && stageIds.size <= 1;
    if (keepAllSameStageUnits) {
      projected.push(...[...group].sort(compareUnitOrder));
      continue;
    }
    const representative = [...group].sort(compareCollapsedPriority)[0];
    if (representative) {
      projected.push(representative);
    }
  }

  return projected.sort(compareUnitOrder);
});

const sshKeyMismatchUnits = computed(() => {
  const seenTargetKeys = new Set<string>();
  return deviceCardUnits.value.filter((unit) => {
    const matched =
      unit.status === "failed" &&
      (normalizeString(unit.errorMessage).includes("knownhosts: key mismatch") ||
        normalizeString(unit.errorMessage).includes("主机密钥不匹配"));
    if (!matched) {
      return false;
    }
    const targetKey = normalizeString(unit.targetKey);
    if (seenTargetKeys.has(targetKey)) {
      return false;
    }
    seenTargetKeys.add(targetKey);
    return true;
  });
});

const failedExecutionUnitCount = computed(() => {
  return deviceCardUnits.value.filter((unit) =>
    ["failed", "partial", "cancelled"].includes(unit.status),
  ).length;
});

const firstExecutionError = computed(() => {
  return (
    deviceCardUnits.value.find((unit) => normalizeString(unit.errorMessage))
      ?.errorMessage ??
    executionUnits.value.find((unit) => normalizeString(unit.errorMessage))
      ?.errorMessage ??
    ""
  );
});

const isExecutionTerminal = computed(() => {
  return ["completed", "partial", "failed", "cancelled", "aborted"].includes(
    executionRunStatus.value,
  );
});

const executionTaskTypeLabel = computed(() => {
  switch (executionView.value.taskType) {
    case "topology":
      return "拓扑采集";
    case "inspection":
      return "智能巡检";
    case "ceas":
      return "CEAS 硬件采集";
    default:
      return "";
  }
});

const executionHeaderDescription = computed(() => {
  const failedCount = failedExecutionUnitCount.value;
  const firstError = normalizeString(firstExecutionError.value);
  switch (executionRunStatus.value) {
    case "pending":
      return "正在初始化执行环境并等待首个快照返回...";
    case "running":
      return executionView.value.taskType === "topology"
        ? "执行链路：设备采集 → 数据解析 → 拓扑构建"
        : "实时同步各设备执行进度与回显日志";
    case "completed":
      return executionView.value.taskType === "topology"
        ? "拓扑采集已完成，可查看拓扑图谱或打开回显文件夹。"
        : "所有设备已执行完成，可在右上角打开回显文件夹查看完整日志。";
    case "partial":
      return failedCount > 0
        ? `任务部分完成，共有 ${failedCount} 台设备存在异常，请检查设备错误信息。`
        : "任务部分完成，请检查异常设备与阶段详情。";
    case "failed":
    case "aborted":
      return firstError || "任务执行失败，请检查设备错误日志。";
    case "cancelled":
      return "任务已停止，未完成的步骤不会继续执行。";
    default:
      return "";
  }
});

const executionProgressBarClass = computed(() => {
  switch (executionRunStatus.value) {
    case "completed":
      return "bg-success";
    case "partial":
      return "bg-warning";
    case "failed":
    case "aborted":
      return "bg-error";
    case "cancelled":
      return "bg-text-muted/50";
    default:
      return "bg-primary";
  }
});

const finishedDeviceUnitCount = computed(() => {
  return deviceCardUnits.value.filter((unit) =>
    ["completed", "partial", "failed", "cancelled"].includes(unit.status),
  ).length;
});

const executionStatusChips = computed(() => {
  const units = deviceCardUnits.value;
  const running = units.filter((u) => u.status === "running").length;
  const completed = units.filter((u) => u.status === "completed").length;
  const partial = units.filter((u) => u.status === "partial").length;
  const failed = units.filter((u) => u.status === "failed" || u.status === "cancelled").length;
  const pending = units.filter((u) => u.status === "pending").length;

  const chips: Array<{
    key: "all" | "running" | "completed" | "partial" | "failed" | "pending";
    label: string;
    count: number;
    dotClass?: string;
  }> = [{ key: "all", label: "全部", count: units.length }];

  if (running > 0) chips.push({ key: "running", label: "执行中", count: running, dotClass: "bg-accent animate-pulse" });
  if (completed > 0) chips.push({ key: "completed", label: "成功", count: completed, dotClass: "bg-success" });
  if (partial > 0) chips.push({ key: "partial", label: "部分完成", count: partial, dotClass: "bg-warning" });
  if (failed > 0) chips.push({ key: "failed", label: "失败", count: failed, dotClass: "bg-error" });
  if (pending > 0) chips.push({ key: "pending", label: "等待中", count: pending, dotClass: "bg-text-muted" });

  return chips;
});

watch(executionStatusChips, (chips) => {
  if (
    deviceStatusFilter.value !== "all" &&
    !chips.some((chip) => chip.key === deviceStatusFilter.value)
  ) {
    deviceStatusFilter.value = "all";
  }
});

const filteredDeviceCardUnits = computed<UnitSnapshot[]>(() => {
  let units = deviceCardUnits.value;
  const statusFilter = deviceStatusFilter.value;
  if (statusFilter !== "all") {
    units = units.filter((u) => {
      if (statusFilter === "failed") {
        return u.status === "failed" || u.status === "cancelled";
      }
      return u.status === statusFilter;
    });
  }
  const q = deviceSearchQuery.value.trim().toLowerCase();
  if (q) {
    units = units.filter(
      (u) =>
        normalizeString(u.targetKey).toLowerCase().includes(q) ||
        normalizeString(u.unitLabel).toLowerCase().includes(q) ||
        normalizeString(u.errorMessage).toLowerCase().includes(q),
    );
  }
  return units;
});

// ================== 虚拟滚动优化计算属性 ==================
const visibleUnits = computed(() => {
  const units = filteredDeviceCardUnits.value;

  if (showAllDevices.value) {
    return units;
  }

  const activeStatuses = ["running", "failed", "partial", "pending"];
  const active = units.filter((unit: UnitSnapshot) =>
    activeStatuses.includes(unit.status),
  );
  const inactive = units.filter(
    (unit: UnitSnapshot) => !activeStatuses.includes(unit.status),
  );

  if (active.length >= VISIBLE_DEVICE_LIMIT) {
    return active.slice(0, VISIBLE_DEVICE_LIMIT);
  }

  return [...active, ...inactive].slice(0, VISIBLE_DEVICE_LIMIT);
});

// ================== 生命周期 ==================
onMounted(() => {
  void syncExecutionView();
  void taskexecStore.loadRunHistory(50);
  void loadTasks("mounted");
  void preloadEditReferences("mounted");
});

onUnmounted(() => {
  clearSnapshotTimeout();
  stopSnapshotPolling();
  settleStopConfirm(false);
});

watch(isRunning, (running, wasRunning) => {
  if (!running && wasRunning && executionView.value.active) {
    stopSnapshotPolling();
    void fetchPendingSuspendRequests();
    void taskexecStore.loadRunHistory(50);
    void loadTasks("run-finished");
  }
});

watch(
  () => route.query.runId,
  (runId, previousRunId) => {
    const normalized = normalizeString(runId);
    if (!normalized || normalized === normalizeString(previousRunId)) {
      return;
    }
    log.debug(`检测到路由 runId 参数，切换到执行视图: runId=${normalized}`);
    void syncExecutionView();
  },
);

watch(
  () => route.query.refresh,
  (refreshToken, previousToken) => {
    if (!refreshToken || refreshToken === previousToken) {
      return;
    }
    log.debug(
      `检测到路由刷新信号，重新加载任务列表，token=${refreshToken}`,
    );
    void loadTasks("route-refresh");
  },
);

function normalizeString(value: unknown, fallback: string = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item) && item > 0);
}

function normalizeTaskItem(item: any) {
  return {
    commandGroupId: normalizeString(item?.commandGroupId),
    commands: normalizeStringArray(item?.commands),
    deviceIDs: normalizeNumberArray(item?.deviceIDs),
  };
}

function normalizeTaskListEntry(task: any): TaskGroupListView {
  const normalized = {
    ...(task || {}),
    id: Number(task?.id || 0),
    name: normalizeString(task?.name, "未命名任务"),
    description: normalizeString(task?.description, "暂无描述"),
    deviceGroup: normalizeString(task?.deviceGroup),
    commandGroup: normalizeString(task?.commandGroup),
    taskType: normalizeString(task?.taskType, "normal"),
    topologyVendor: normalizeString(task?.topologyVendor),
    mode: normalizeString(task?.mode, "group"),
    status: normalizeString(task?.status, "pending"),
    latestRunId: normalizeString(task?.latestRunId),
    latestRunStatus: normalizeString(task?.latestRunStatus),
    latestRunStartedAt: normalizeString(task?.latestRunStartedAt),
    latestRunFinishedAt: normalizeString(task?.latestRunFinishedAt),
    activeRunCount: Number(task?.activeRunCount || 0),
    canEdit: task?.canEdit !== false,
    tags: normalizeStringArray(task?.tags),
    items: Array.isArray(task?.items)
      ? task.items.map((item: any) => normalizeTaskItem(item))
      : [],
    createdAt: normalizeString(task?.createdAt),
    updatedAt: normalizeString(task?.updatedAt || task?.createdAt),
    enableRawLog: Boolean(task?.enableRawLog),
  };
  return normalized as TaskGroupListView;
}

function matchesTaskQuery(task: TaskGroupListView, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return true;
  }
  const name = normalizeString(task.name).toLowerCase();
  const description = normalizeString(task.description).toLowerCase();
  const tags = normalizeStringArray(task.tags);
  return (
    name.includes(q) ||
    description.includes(q) ||
    tags.some((tag) => tag.toLowerCase().includes(q))
  );
}

// ================== 过滤逻辑（任务列表） ==================
const filteredTasks = computed(() => {
  let result = tasks.value.filter((task) => task && task.id > 0);
  if (searchQuery.value) {
    result = result.filter((task) => matchesTaskQuery(task, searchQuery.value));
  }
  if (filterStatus.value) {
    result = result.filter(
      (task) => normalizeString(task.status, "pending") === filterStatus.value,
    );
  }
  if (filterMode.value) {
    result = result.filter(
      (task) => normalizeString(task.mode, "group") === filterMode.value,
    );
  }
  return result;
});

function refreshTaskList() {
  void loadTasks("manual-refresh");
}

function resetExecutionViewState(reason: string) {
  log.debug(
    `重置执行视图状态，reason=${reason}, active=${executionView.value.active}, runId=${executionView.value.runId}`,
  );
  executionView.value.active = false;
  executionView.value.runId = "";
  executionView.value.taskName = "";
  executionView.value.taskType = "normal";
  awaitingSnapshot.value = false;
  clearSnapshotTimeout();
  stopSnapshotPolling();
  taskexecStore.setCurrentRunId(null);
  hideSshMismatchBanner.value = false;
  pendingSuspendRequests.value = [];
  suspendDialog.value.show = false;
  deviceStatusFilter.value = "all";
  deviceSearchQuery.value = "";
  showAllDevices.value = false;
}

// 加载任务列表
async function loadTasks(reason: string = "manual") {
  loading.value = true;
  loadError.value = "";
  void preloadEditReferences(`tasks:${reason}`);
  try {
    log.debug(`开始加载任务列表，reason=${reason}`);
    const result = await TaskGroupAPI.listTaskGroups();
    if (!Array.isArray(result)) {
      throw new Error("任务列表接口返回非数组数据");
    }
    tasks.value = result
      .filter(Boolean)
      .map((item) => normalizeTaskListEntry(item));
    log.debug(
      `任务列表加载完成，count=${tasks.value.length}, reason=${reason}`,
    );
  } catch (err: any) {
    const message = err?.message || String(err);
    if (!isLoggedError(err)) {
      log.error('加载任务列表失败', err);
    }
    loadError.value = message;
    tasks.value = [];
  } finally {
    loading.value = false;
  }
}

async function syncExecutionView() {
  try {
    void fetchPendingSuspendRequests();
    const requestedRunId = normalizeString(route.query.runId);
    const running = await TaskExecutionAPI.listRunningTasks();
    log.debug(`同步执行视图: running=${running.length}, requestedRunId=${requestedRunId || '-'}`);

    if (!running.length) {
      // 没有运行中的任务，优先检查路由 deep link 指定的 runId，其次检查当前任务是否已完成
      const currentRunId =
        requestedRunId || executionView.value.runId || taskexecStore.currentRunId;

      if (awaitingSnapshot.value && !currentRunId) {
        return;
      }

      if (currentRunId) {
        // 主动刷新当前 runId 的快照，确认是否终态
        const snapshot = await taskexecStore.refreshSnapshot(currentRunId);
        if (snapshot) {
          // 检查刷新后的快照是否终态
          const terminalStatuses = [
            "completed",
            "partial",
            "failed",
            "cancelled",
            "aborted",
          ];
          if (terminalStatuses.includes(snapshot.status) || requestedRunId) {
            // 任务已完成（终态）或通过 deep link 指定查看，保留在执行详情页面
            log.debug(
              `保留执行视图以查看结果，runId=${snapshot.runId}, status=${snapshot.status}`,
            );
            taskexecStore.updateSnapshot(snapshot.runId, snapshot);
            taskexecStore.setCurrentRunId(snapshot.runId);
            executionView.value.active = true;
            executionView.value.runId = snapshot.runId;
            executionView.value.taskName = snapshot.taskName || executionView.value.taskName || "任务执行";
            executionView.value.taskType =
              snapshot.runKind === "topology" ? "topology" : (snapshot.runKind === "inspection" ? "inspection" : (snapshot.runKind === "ceas" ? "ceas" : "normal"));
            if (!terminalStatuses.includes(snapshot.status)) {
              startSnapshotPolling();
            }
            return;
          }
        }
      }

      // 没有当前 runId 或快照刷新失败或非终态，重置执行视图
      resetExecutionViewState("no-running-snapshots");
      return;
    }

    for (const snapshot of running) {
      taskexecStore.updateSnapshot(snapshot.runId, snapshot);
    }

    const preferredRunId =
      requestedRunId && running.some((item) => item.runId === requestedRunId)
        ? requestedRunId
        : (taskexecStore.currentRunId &&
          running.some((item) => item.runId === taskexecStore.currentRunId)
            ? taskexecStore.currentRunId
            : running[0].runId);
    const snapshot =
      running.find((item) => item.runId === preferredRunId) ?? running[0];

    taskexecStore.setCurrentRunId(snapshot.runId);
    executionView.value.active = true;
    executionView.value.runId = snapshot.runId;
    executionView.value.taskName = snapshot.taskName || "任务执行";
    const matchedRun = taskexecStore.runHistory.find(
      (r) => r.runId === snapshot.runId,
    );
    const matchedTask =
      (matchedRun?.taskGroupId
        ? tasks.value.find((t) => t.id === matchedRun.taskGroupId)
        : undefined) ||
      (snapshot.taskName
        ? tasks.value.find((t) => t.name === snapshot.taskName)
        : undefined);
    if (
      matchedTask &&
      (executionView.value.taskId === 0 ||
        !tasks.value.some((t) => t.id === executionView.value.taskId))
    ) {
      executionView.value.taskId = matchedTask.id;
    }
    executionView.value.taskType =
      snapshot.runKind === "topology" ? "topology" : (snapshot.runKind === "inspection" ? "inspection" : (snapshot.runKind === "ceas" ? "ceas" : "normal"));
    // 中途进入运行中任务页面时自动启动轮询兜底，确保进度与挂起审批持续刷新
    startSnapshotPolling();
    log.debug(
      `已切换到执行视图，runId=${snapshot.runId}, taskName=${snapshot.taskName}, runKind=${snapshot.runKind}`,
    );
  } catch (err) {
    if (!isLoggedError(err)) {
      log.error('同步执行视图失败', err);
    }
    resetExecutionViewState("sync-error");
  }
}

function startSnapshotPolling() {
  if (snapshotPollTimer) return;
  snapshotPollTimer = setInterval(() => {
    if (!executionView.value.active) {
      stopSnapshotPolling();
      return;
    }
    // 任务完成后停止轮询（终态不再变化）
    if (!awaitingSnapshot.value && isExecutionTerminal.value) {
      stopSnapshotPolling();
      return;
    }
    if (!awaitingSnapshot.value && !isRunning.value) {
      stopSnapshotPolling();
      return;
    }
    void syncExecutionView();
  }, SNAPSHOT_POLL_INTERVAL);
}

function stopSnapshotPolling() {
  if (snapshotPollTimer) {
    clearInterval(snapshotPollTimer);
    snapshotPollTimer = null;
  }
}

async function handleSnapshotTimeout() {
  if (!awaitingSnapshot.value) return;

  const runId = executionView.value.runId || taskexecStore.currentRunId || "";
  const snapshot = runId ? await taskexecStore.refreshSnapshot(runId) : null;
  if (snapshot) {
    awaitingSnapshot.value = false;
    clearSnapshotTimeout();
    executionView.value.active = true;
    executionView.value.runId = snapshot.runId;
    executionView.value.taskName =
      snapshot?.taskName || executionView.value.taskName || "任务执行";
    startSnapshotPolling();
    return;
  }

  log.warn('快照超时，重置UI状态');
  awaitingSnapshot.value = false;
  triggerToast("任务执行超时，请检查设备连接配置", "error");
  executionView.value.active = false;
  stopSnapshotPolling();
}

function startSnapshotTimeout() {
  if (snapshotTimeoutTimer) {
    clearTimeout(snapshotTimeoutTimer);
  }
  snapshotTimeoutTimer = setTimeout(() => {
    void handleSnapshotTimeout();
  }, SNAPSHOT_TIMEOUT);
}

function clearSnapshotTimeout() {
  if (snapshotTimeoutTimer) {
    clearTimeout(snapshotTimeoutTimer);
    snapshotTimeoutTimer = null;
  }
}

// 执行任务 (阶段3: 统一执行框架 - 统一使用runId驱动)
async function executeTask(task: TaskGroupListView) {
  if (isRunning.value || awaitingSnapshot.value) return;

  executionView.value = {
    active: true,
    taskId: task.id,
    runId: "",
    taskName: task.name,
    taskType: isTopologyTask(task) ? "topology" : "normal",
  };

  taskexecStore.clearEventLogs();
  taskexecStore.setCurrentRunId(null);
  awaitingSnapshot.value = true;

  startSnapshotTimeout();

  try {
    const runId = await TaskGroupAPI.startTaskGroup(task.id);
    log.info(`启动任务成功: taskId=${task.id}, name=${task.name}, runId=${runId}`);
    executionView.value.runId = runId;
    taskexecStore.setCurrentRunId(runId);
    startSnapshotPolling();
    await taskexecStore.refreshSnapshot(runId);
    await taskexecStore.loadRunHistory(50);
    await loadTasks("task-started");
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error('执行任务失败', err);
    }
    triggerToast(`执行失败: ${err?.message || err}`, "error");
    awaitingSnapshot.value = false;
    executionView.value.active = false;
    clearSnapshotTimeout();
    stopSnapshotPolling();
  }
}



// 监听快照变化（仅在 runId 或 status 跃迁时记录日志，避免 delta 风暴）
let lastObservedRunId = ''
let lastObservedStatus = ''
watch(executionSnapshot, (snapshot) => {
  if (snapshot) {
    if (snapshot.runId !== lastObservedRunId || snapshot.status !== lastObservedStatus) {
      lastObservedRunId = snapshot.runId
      lastObservedStatus = snapshot.status
      log.debug(
        `快照状态跃迁: runId=${snapshot.runId}, status=${snapshot.status}, runKind=${snapshot.runKind}, stages=${snapshot.stages?.length || 0}, units=${snapshot.units?.length || 0}`,
      )
    }

    awaitingSnapshot.value = false;
    clearSnapshotTimeout();
    executionView.value.active = true;
    executionView.value.runId = snapshot.runId;
    const newTaskType =
      snapshot.runKind === "topology" ? "topology" : (snapshot.runKind === "inspection" ? "inspection" : (snapshot.runKind === "ceas" ? "ceas" : "normal"));
    executionView.value.taskType = newTaskType;
    if (snapshot.taskName) {
      executionView.value.taskName = snapshot.taskName;
    }
  }
});

// 删除任务
function confirmDelete(task: TaskGroupListView) {
  deleteConfirm.value = {
    open: true,
    loading: false,
    task,
  };
}

async function handleConfirmDelete() {
  const target = deleteConfirm.value.task;
  if (!target) return;
  deleteConfirm.value.loading = true;
  try {
    await TaskGroupAPI.deleteTaskGroup(target.id);
    deleteConfirm.value.open = false;
    deleteConfirm.value.task = null;
    triggerToast("任务已删除", "success");
    void loadTasks();
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`删除任务失败: taskId=${target.id}`, err);
    }
    triggerToast(`删除失败: ${err?.message || err}`, "error");
  } finally {
    deleteConfirm.value.loading = false;
  }
}

function handleCancelDelete() {
  deleteConfirm.value.open = false;
  deleteConfirm.value.task = null;
}

// 关闭执行视图：仅解绑当前 run，不删除快照缓存
function closeExecutionView() {
  if (isRunning.value || awaitingSnapshot.value) return;
  log.debug('用户关闭执行视图');
  resetExecutionViewState("close-execution-view");
  void loadTasks("close-execution-view");
}

// 停止执行任务 (阶段3: 使用统一运行时的CancelTask)
async function handleResetSSHAndRetry(retry: boolean) {
  sshMismatchModal.value.processing = true;
  try {
    const mismatchUnits = sshKeyMismatchUnits.value;
    if (mismatchUnits.length === 0) {
      return;
    }
    const failedIps = mismatchUnits.map((u) => normalizeString(u.targetKey));

    // 1. 获取设备列表并匹配 ID
    const allDevices = await DeviceAPI.listDevices();
    const targetDevices = allDevices.filter((d) => failedIps.includes(d.ip));

    // 2. 批量重置 SSH 密钥
    if (targetDevices.length > 0) {
      const resetPromises = targetDevices.map((dev) =>
        DeviceAPI.resetDeviceSSHHostKey(dev.id)
      );
      await Promise.all(resetPromises);
      log.info(`重置 SSH 主机密钥完成: count=${targetDevices.length}, retry=${retry}`);
      triggerToast(`成功重置了 ${targetDevices.length} 台设备的主机密钥`);
    }

    sshMismatchModal.value.show = false;
    hideSshMismatchBanner.value = true;

    // 3. 如果需要重试
    if (retry) {
      if (isRunning.value) {
        const stopped = await stopExecution();
        if (!stopped) return;
        const deadline = Date.now() + 5000;
        while (isRunning.value && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          if (executionView.value.runId) {
            await taskexecStore.refreshSnapshot(executionView.value.runId);
          }
        }
        if (isRunning.value) {
          triggerToast("任务尚未完全停止，请稍后手动重试", "error");
          return;
        }
      }
      const currentTask = tasks.value.find(
        (t) => t.id === executionView.value.taskId
      );
      if (currentTask) {
        // executeTask expect task as param
        await executeTask(currentTask);
      } else {
        triggerToast("未找到当前任务配置，无法重试", "error");
      }
    }
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error('重置 SSH 主机密钥或重试失败', err);
    }
    const msg = err?.message || String(err);
    triggerToast(`处理失败: ${msg}`, "error");
  } finally {
    sshMismatchModal.value.processing = false;
  }
}

// ================== 挂起审批处理 ==================
async function fetchPendingSuspendRequests() {
  try {
    const list = await TaskExecutionAPI.listPendingSuspendRequests();
    const valid = (list || []).filter(Boolean);
    const curRun = executionView.value.runId || taskexecStore.currentRunId;
    if (curRun) {
      pendingSuspendRequests.value = valid.filter((r: any) => !r.runId || r.runId === curRun);
    } else {
      pendingSuspendRequests.value = valid;
    }
  } catch (err) {
    if (!isLoggedError(err)) {
      log.error('获取挂起请求失败', err);
    }
  }
}

async function handleResolveSuspend(requestId: string, action: "continue" | "abort") {
  try {
    suspendDialog.value.submittingId = requestId;
    const ok = await TaskExecutionAPI.submitSuspendDecision(requestId, action);
    if (ok) {
      log.info(`提交挂起决策成功: requestId=${requestId}, action=${action}`);
      triggerToast(action === "continue" ? "已批准设备继续执行" : "已终止该设备执行");
      await fetchPendingSuspendRequests();
      if (pendingSuspendRequests.value.length === 0) {
        suspendDialog.value.show = false;
      }
    } else {
      log.warn(`挂起决策未生效: requestId=${requestId}, action=${action}`);
      triggerToast("决议提交未生效，请求可能已超时或已决议", "error");
      await fetchPendingSuspendRequests();
    }
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`提交挂起决策失败: requestId=${requestId}, action=${action}`, err);
    }
    triggerToast("提交决议失败: " + (err?.message || err), "error");
  } finally {
    suspendDialog.value.submittingId = "";
  }
}

async function handleBatchResolveSuspend(action: "continue" | "abort") {
  const requestIds = pendingSuspendRequests.value
    .map((req) => (req as { id?: unknown })?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (requestIds.length === 0) return;

  try {
    suspendDialog.value.batchSubmittingAction = action;
    const resolvedCount = await TaskExecutionAPI.submitBatchSuspendDecision(
      requestIds,
      action,
    );
    if (resolvedCount > 0) {
      log.info(`批量提交挂起决策成功: action=${action}, requested=${requestIds.length}, resolved=${resolvedCount}`);
      triggerToast(
        action === "continue"
          ? `已一键通过 ${resolvedCount} 台设备继续执行`
          : `已一键拒绝并终止 ${resolvedCount} 台设备执行`,
      );
    } else {
      log.warn(`批量挂起决策未生效: action=${action}, requested=${requestIds.length}`);
      triggerToast("批量决议未生效，请求可能已超时或已决议", "error");
    }
    await fetchPendingSuspendRequests();
    if (pendingSuspendRequests.value.length === 0) {
      suspendDialog.value.show = false;
    }
  } catch (err: unknown) {
    if (!isLoggedError(err)) {
      log.error(`批量提交挂起决策失败: action=${action}, count=${requestIds.length}`, err);
    }
    const message = err instanceof Error ? err.message : String(err);
    triggerToast("批量提交决议失败: " + message, "error");
  } finally {
    suspendDialog.value.batchSubmittingAction = "";
  }
}

async function handleOpenOutputFolder() {
  const runId = currentExecutionRunId.value;
  if (!runId) {
    triggerToast("未找到当前任务的运行记录", "error");
    return;
  }

  openingOutputFolder.value = true;
  try {
    const result = await ExecutionHistoryAPI.openRunOutputFolder({ runId });
    if (result && !result.success) {
      log.warn(`打开回显文件夹返回失败: runId=${runId}, message=${result.message || 'unknown'}`);
      triggerToast(result.message || "打开回显文件夹失败", "error");
    }
  } catch (err: unknown) {
    if (!isLoggedError(err)) {
      log.error(`打开回显文件夹失败: runId=${runId}`, err);
    }
    const message = err instanceof Error ? err.message : String(err);
    triggerToast(`打开回显文件夹失败: ${message}`, "error");
  } finally {
    openingOutputFolder.value = false;
  }
}

function settleStopConfirm(result: boolean) {
  const resolver = stopConfirm.value.resolver;
  stopConfirm.value.resolver = null;
  stopConfirm.value.runId = "";
  stopConfirm.value.open = false;
  stopConfirm.value.loading = false;
  if (resolver) {
    resolver(result);
  }
}

function stopExecution(): Promise<boolean> {
  const runId = executionView.value.runId;
  if (!runId) {
    return Promise.resolve(false);
  }
  if (stopConfirm.value.open || stopConfirm.value.loading) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    stopConfirm.value.runId = runId;
    stopConfirm.value.loading = false;
    stopConfirm.value.resolver = resolve;
    stopConfirm.value.open = true;
  });
}

function handleCancelStopExecution() {
  if (stopConfirm.value.loading) return;
  settleStopConfirm(false);
}

async function handleConfirmStopExecution() {
  if (stopConfirm.value.loading) return;
  const runId = stopConfirm.value.runId || executionView.value.runId;
  if (!runId) {
    settleStopConfirm(false);
    return;
  }

  stopConfirm.value.loading = true;
  let stopped = false;
  try {
    const ok = await taskexecStore.cancelTask(runId);
    if (ok) {
      log.info(`已发送任务停止信号: runId=${runId}`);
      triggerToast("已发送停止信号");
      stopped = true;
    } else {
      log.warn(`任务停止信号返回失败: runId=${runId}`);
      triggerToast("停止失败", "error");
    }
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`停止任务失败: runId=${runId}`, err);
    }
    triggerToast(`停止失败: ${err?.message || err}`, "error");
  } finally {
    settleStopConfirm(stopped);
  }
}

// 导航
function goToTaskCreate() {
  router.push("/tasks");
}

function isTopologyTask(task: TaskGroupListView | TaskGroup) {
  return ((task as any).taskType || "normal") === "topology";
}

function topologyVendorLabel(task: TaskGroupListView | TaskGroup) {
  const vendor = ((task as any).topologyVendor || "").trim();
  return vendor === "" ? "按设备资产（默认华为）" : vendor;
}

function topologyDeviceCount(task: TaskGroupListView | TaskGroup) {
  const set = new Set<number>();
  for (const item of task.items || []) {
    for (const id of item.deviceIDs || []) {
      set.add(id);
    }
  }
  return set.size;
}

function uniqueDeviceIdCount(task: TaskGroupListView | TaskGroup) {
  const set = new Set<number>();
  for (const item of task.items || []) {
    for (const id of item.deviceIDs || []) {
      set.add(Number(id));
    }
  }
  return set.size;
}

function resolveDeviceSummaryLabel(deviceId: number) {
  return deviceMapById.value.get(Number(deviceId))?.ip || `设备#${deviceId}`;
}

function bindingDeviceSummary(item: { deviceIDs?: number[] }) {
  const ids = Array.isArray(item.deviceIDs) ? item.deviceIDs : [];
  const firstId = ids[0];
  if (firstId === undefined) return "未绑定设备";
  if (ids.length === 1) return resolveDeviceSummaryLabel(firstId);
  return `${resolveDeviceSummaryLabel(firstId)} 等 ${ids.length} 台`;
}

function bindingCommandSummary(item: { commands?: string[]; commandGroupId?: string }) {
  const commands = Array.isArray(item.commands) ? item.commands : [];
  if (commands.length > 0) {
    return `自定义 · ${commands.length} 条命令`;
  }
  const commandGroupId = normalizeString(item.commandGroupId);
  if (commandGroupId) {
    const group = commandGroupMapById.value.get(Number(commandGroupId));
    if (group) {
      return `命令组 · ${group.name} (${(group.commands || []).length} 条)`;
    }
    return `命令组 #${commandGroupId}`;
  }
  return "0 条命令";
}



// 查看执行历史
function showExecutionHistory(task: TaskGroupListView) {
  historyDrawer.value = {
    show: true,
    taskGroupId: String(task.id),
    taskGroupName: task.name,
  };
}

let editReferencesLoadPromise: Promise<void> | null = null;

async function fetchEditReferences() {
  const [devices, commandGroups] = await Promise.all([
    DeviceAPI.listDevices(),
    CommandGroupAPI.listCommandGroups(),
  ]);

  editReferences.value = {
    devices: devices || [],
    commandGroups: commandGroups || [],
  };
}

function preloadEditReferences(reason: string): Promise<void> {
  if (editReferencesLoadPromise) {
    return editReferencesLoadPromise;
  }

  editReferencesLoadPromise = fetchEditReferences()
    .then(() => {
      log.debug(
        `设备与命令组引用映射预加载完成，reason=${reason}, devices=${editReferences.value.devices.length}, commandGroups=${editReferences.value.commandGroups.length}`,
      );
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`设备与命令组引用映射预加载失败（已忽略），reason=${reason}, error=${message}`);
    })
    .finally(() => {
      editReferencesLoadPromise = null;
    });
  return editReferencesLoadPromise;
}

async function ensureEditReferences() {
  if (
    editReferences.value.devices.length > 0 &&
    editReferences.value.commandGroups.length > 0
  ) {
    return;
  }

  if (editReferencesLoadPromise) {
    await editReferencesLoadPromise;
    if (
      editReferences.value.devices.length > 0 &&
      editReferences.value.commandGroups.length > 0
    ) {
      return;
    }
  }

  await fetchEditReferences();
}

async function openTaskDetail(task: TaskGroupListView) {
  detailModal.value.show = true;
  detailModal.value.loading = true;
  detailModal.value.detail = null;

  try {
    detailModal.value.detail = await TaskGroupAPI.getTaskGroupDetail(task.id);
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`加载任务详情失败: taskId=${task.id}`, err);
    }
    detailModal.value.show = false;
    triggerToast(`加载任务详情失败: ${err?.message || err}`, "error");
  } finally {
    detailModal.value.loading = false;
  }
}

async function openTaskEdit(task: TaskGroupListView) {
  if (!task.canEdit) {
    triggerToast("任务存在活跃运行，不可编辑", "error");
    return;
  }

  editModal.value.show = true;
  editModal.value.loading = true;
  editModal.value.task = null;

  try {
    const [freshTask] = await Promise.all([
      TaskGroupAPI.getTaskGroup(task.id),
      ensureEditReferences(),
    ]);
    editModal.value.task = {
      ...(freshTask as any),
      status: task.latestRunStatus || task.status || "pending",
    };
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`加载任务编辑数据失败: taskId=${task.id}`, err);
    }
    editModal.value.show = false;
    triggerToast(`加载编辑数据失败: ${err?.message || err}`, "error");
  } finally {
    editModal.value.loading = false;
  }
}

async function editFromDetail() {
  const currentTask = detailModal.value.detail?.task;
  if (!currentTask) return;
  detailModal.value.show = false;
  await openTaskEdit({
    ...currentTask,
    nextRunAt: currentTask.nextRunAt ?? undefined,
    status: detailModal.value.detail?.latestRunStatus || "pending",
    latestRunId: detailModal.value.detail?.latestRunId || "",
    latestRunStatus: detailModal.value.detail?.latestRunStatus || "pending",
    latestRunStartedAt: "",
    latestRunFinishedAt: "",
    activeRunCount: detailModal.value.detail?.activeRunCount || 0,
    canEdit: detailModal.value.detail?.canEdit ?? true,
  });
}

async function saveTaskEdit(payload: SaveTaskGroupRequest) {
  if (!editModal.value.task) return;
  const taskId = editModal.value.task.id;

  editModal.value.saving = true;
  try {
    const updated = await TaskGroupAPI.updateTaskGroup(
      taskId,
      payload,
    );
    if (updated) {
      editModal.value.task = updated;
    }
    editModal.value.show = false;
    triggerToast("任务更新成功", "success");
    await loadTasks();

    if (
      detailModal.value.show &&
      detailModal.value.detail?.task.id === taskId
    ) {
      detailModal.value.loading = true;
      detailModal.value.detail = await TaskGroupAPI.getTaskGroupDetail(
        taskId,
      );
      detailModal.value.loading = false;
    }
  } catch (err: any) {
    if (!isLoggedError(err)) {
      log.error(`保存任务编辑失败: taskId=${taskId}`, err);
    }
    triggerToast(`保存失败: ${err?.message || err}`, "error");
    await loadTasks();

    if (
      detailModal.value.show &&
      detailModal.value.detail?.task.id === taskId
    ) {
      try {
        detailModal.value.detail = await TaskGroupAPI.getTaskGroupDetail(
          taskId,
        );
      } catch (detailErr) {
        if (!isLoggedError(detailErr)) {
          log.error(`刷新任务详情失败: taskId=${taskId}`, detailErr);
        }
      }
    }
  } finally {
    editModal.value.saving = false;
  }
}

// ================== 状态样式 ==================
function statusBorder(s: string) {
  switch (s) {
    case "running":
      return "border-accent/50";
    case "completed":
      return "border-success/50";
    case "failed":
    case "partial":
    case "cancelled":
      return "border-error/50";
    case "pending":
      return "border-warning/40";
    default:
      return "border-border";
  }
}
function statusBadge(s: string) {
  switch (s) {
    case "running":
      return "bg-accent/10 border-accent/30 text-accent";
    case "completed":
      return "bg-success/10 border-success/30 text-success";
    case "failed":
    case "partial":
    case "cancelled":
      return "bg-error/10 border-error/30 text-error";
    case "pending":
      return "bg-warning/10 border-warning/30 text-warning";
    default:
      return "bg-bg-panel border-border text-text-muted";
  }
}
function statusDot(s: string) {
  switch (s) {
    case "running":
      return "bg-accent animate-pulse";
    case "completed":
      return "bg-success";
    case "failed":
    case "partial":
    case "cancelled":
      return "bg-error";
    case "pending":
      return "bg-warning animate-pulse";
    default:
      return "bg-text-muted";
  }
}
function statusLabel(s: string) {
  const map: Record<string, string> = {
    pending: "等待中",
    running: "执行中",
    completed: "成功",
    partial: "部分完成",
    failed: "失败",
    cancelled: "已终止",
  };
  return map[s] ?? s;
}
// 任务状态样式
function taskStatusBadge(s: string) {
  switch (s) {
    case "pending":
      return "bg-bg-panel border-border text-text-muted";
    case "running":
      return "bg-accent/10 border-accent/30 text-accent";
    case "completed":
      return "bg-success/10 border-success/30 text-success";
    case "partial":
      return "bg-warning/10 border-warning/30 text-warning";
    case "failed":
    case "aborted":
      return "bg-error/10 border-error/30 text-error";
    case "cancelled":
      return "bg-bg-panel border-border text-text-muted";
    default:
      return "bg-bg-panel border-border text-text-muted";
  }
}
function taskStatusDot(s: string) {
  switch (s) {
    case "pending":
      return "bg-text-muted";
    case "running":
      return "bg-accent animate-pulse";
    case "completed":
      return "bg-success";
    case "partial":
      return "bg-warning";
    case "failed":
    case "aborted":
      return "bg-error";
    case "cancelled":
      return "bg-text-muted";
    default:
      return "bg-text-muted";
  }
}
function taskStatusLabel(s: string) {
  const map: Record<string, string> = {
    pending: "待执行",
    running: "执行中",
    completed: "已完成",
    partial: "部分成功",
    failed: "失败",
    cancelled: "已取消",
    aborted: "已中止",
  };
  return map[s] ?? s;
}

function formatDate(dateStr: string) {
  if (!dateStr) return "-";
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
</script>
