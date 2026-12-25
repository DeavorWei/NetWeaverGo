<template>
  <Dialog
    v-model:open="dialogOpen"
    title="编辑任务"
    size="2xl"
    :padded="false"
    class="h-[86vh]"
    body-class="flex flex-1 flex-col overflow-hidden"
  >
    <template #title-extra>
      <Badge v-if="task" size="sm" :variant="isTopologyTaskValue ? 'info' : isBackupTaskValue ? 'warning' : 'secondary'">
        {{ taskTypeLabel }}
      </Badge>
      <Badge v-if="task" size="sm" variant="outline">
        {{ modeLabel(task.mode) }}
      </Badge>
    </template>

    <template #header-extra>
      <div
        v-if="task && !loading"
        role="tablist"
        aria-label="编辑任务分区"
        class="inline-flex h-7 items-center gap-0.5 rounded-lg border border-border/60 bg-muted p-0.5"
      >
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          role="tab"
          :aria-selected="activeTab === tab.key"
          class="inline-flex h-full items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          :class="activeTab === tab.key ? 'bg-card text-foreground shadow-xs' : 'text-text-secondary hover:text-foreground'"
          @click="selectTab(tab.key)"
        >
          <span>{{ tab.label }}</span>
          <span
            v-if="tab.badge !== undefined"
            class="rounded bg-bg-hover px-1 py-0 font-mono text-[10px] leading-4 text-text-secondary tabular-nums"
          >
            {{ tab.badge }}
          </span>
        </button>
      </div>
    </template>

    <div v-if="loading" class="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 class="size-4 animate-spin text-accent" aria-hidden="true" />
      <span>正在加载任务配置...</span>
    </div>

    <EmptyState
      v-else-if="!task"
      title="暂无可编辑任务"
      class="flex-1"
    />

    <template v-else>
      <!-- Tab 1: 基础参数 -->
      <section
        v-show="activeTab === 'basic'"
        class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-[1fr_300px] lg:divide-x lg:divide-y-0"
      >
        <!-- 左栏：核心信息与专属参数 -->
        <div class="scrollbar-custom min-h-0 space-y-4 overflow-y-auto p-5">
          <div class="space-y-3">
            <div class="space-y-1">
              <label class="block text-xs font-medium text-text-secondary">
                任务名称 <span class="text-destructive">*</span>
              </label>
              <Input v-model="form.name" placeholder="输入任务名称" />
            </div>

            <div class="space-y-1">
              <label class="block text-xs font-medium text-text-secondary">任务描述</label>
              <Textarea v-model="form.description" :rows="2" placeholder="输入任务描述（可选）" class="min-h-16" />
            </div>

            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-text-secondary">标签</label>
              <div v-if="form.tags.length > 0" class="flex flex-wrap gap-1.5">
                <Badge v-for="(tag, index) in form.tags" :key="`${tag}-${index}`" variant="secondary" size="sm" class="gap-1 pr-1">
                  <span>{{ tag }}</span>
                  <button
                    type="button"
                    :aria-label="`移除标签 ${tag}`"
                    class="rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
                    @click="removeTag(index)"
                  >
                    <X class="size-3" aria-hidden="true" />
                  </button>
                </Badge>
              </div>
              <div class="flex gap-2">
                <Input
                  v-model="newTag"
                  placeholder="添加新标签后按回车"
                  class="flex-1"
                  @keydown.enter.prevent="addTag"
                />
                <Button variant="outline" @click="addTag">添加</Button>
              </div>
            </div>
          </div>

          <!-- 拓扑任务专属配置 -->
          <div v-if="isTopologyTaskValue" class="space-y-3 border-t border-border/70 pt-4">
            <h4 class="text-xs font-semibold text-foreground">拓扑采集设定</h4>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">目标厂商</label>
                <Select
                  v-model="topologyForm.vendor"
                  :options="topologyVendorSelectOptions"
                  placeholder="按设备资产（默认华为）"
                />
              </div>
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">自动构图</label>
                <div class="flex h-8 items-center justify-between rounded-lg border border-border bg-muted/20 px-3">
                  <span class="text-xs text-muted-foreground">采集完成后自动构图</span>
                  <Switch v-model="topologyForm.autoBuildTopology" />
                </div>
              </div>
            </div>
          </div>

          <!-- 备份任务专属配置 -->
          <div v-if="isBackupTaskValue" class="space-y-3 border-t border-border/70 pt-4">
            <h4 class="text-xs font-semibold text-foreground">备份路径与规则</h4>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">根保存路径（相对执行器）</label>
                <Input v-model="backupForm.saveRootPath" />
              </div>
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">SFTP 下载超时（秒）</label>
                <Input v-model.number="backupForm.sftpTimeoutSec" type="number" min="0" placeholder="0 表示自动" />
              </div>
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">目录名模板</label>
                <Input v-model="backupForm.dirNamePattern" />
              </div>
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">文件名模板</label>
                <Input v-model="backupForm.fileNamePattern" />
              </div>
            </div>
          </div>
        </div>

        <!-- 右栏：执行参数与概览 -->
        <aside class="scrollbar-custom min-h-0 space-y-5 overflow-y-auto bg-muted/20 p-5">
          <div class="space-y-3">
            <h4 class="text-xs font-semibold text-foreground">执行参数</h4>
            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">最大并发</label>
                <Input v-model.number="executionForm.maxWorkers" type="number" min="1" />
              </div>
              <div class="space-y-1">
                <label class="block text-xs font-medium text-text-secondary">全局超时(秒)</label>
                <Input v-model.number="executionForm.timeout" type="number" min="1" />
              </div>
            </div>
            <div class="flex items-center justify-between gap-3 rounded-lg border border-border/80 bg-card px-3 py-2.5">
              <div class="min-w-0">
                <div class="text-xs font-medium text-foreground">保留原始日志</div>
                <p class="mt-0.5 text-[11px] text-muted-foreground">额外保存 SSH 字节流用于排障</p>
              </div>
              <Switch v-model="form.enableRawLog" />
            </div>
          </div>

          <div class="space-y-2 border-t border-border/70 pt-4">
            <h4 class="text-xs font-semibold text-foreground">任务概况</h4>
            <dl class="divide-y divide-border/60 text-xs">
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">运行模式</dt>
                <dd class="font-medium text-foreground">{{ modeLabel(task.mode) }}</dd>
              </div>
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">对象类型</dt>
                <dd class="font-medium text-foreground">{{ taskTypeLabel }}</dd>
              </div>
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">设备库存总数</dt>
                <dd class="font-mono text-foreground tabular-nums">{{ allDevices.length }}</dd>
              </div>
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">可选命令组</dt>
                <dd class="font-mono text-foreground tabular-nums">{{ commandGroups.length }}</dd>
              </div>
            </dl>
          </div>
        </aside>
      </section>

      <!-- Tab 2: 目标与指令 / 目标与预览 -->
      <section
        v-show="activeTab === 'config'"
        class="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <!-- 普通群组模式 -->
        <div
          v-if="task.mode === 'group' && !isTopologyTaskValue && !isBackupTaskValue"
          class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-2 lg:divide-x lg:divide-y-0"
        >
          <!-- 左栏：执行指令 -->
          <div class="flex min-h-0 flex-col overflow-hidden">
            <div class="flex shrink-0 items-center gap-2.5 border-b border-border/80 bg-muted/20 px-4 py-2.5">
              <span class="shrink-0 text-xs font-semibold text-foreground">执行指令</span>
              <Select
                :model-value="groupForm.commandGroupId"
                :options="commandGroupOptions"
                placeholder="请选择命令组"
                size="sm"
                class="min-w-0 flex-1"
                @update:model-value="groupForm.commandGroupId = Number($event)"
              />
              <span class="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                {{ selectedGroupCommands.length }} 条
              </span>
            </div>
            <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto bg-terminal-bg/40 p-2 font-mono text-xs">
              <div
                v-for="(command, index) in selectedGroupCommands"
                :key="`${groupForm.commandGroupId}-${index}`"
                class="flex items-start gap-2.5 rounded px-2 py-1.5 text-foreground transition-colors hover:bg-bg-hover/50"
              >
                <span class="w-5 shrink-0 text-right text-muted-foreground select-none tabular-nums">{{ index + 1 }}.</span>
                <span class="min-w-0 flex-1 break-all">{{ command }}</span>
              </div>
              <EmptyState
                v-if="selectedGroupCommands.length === 0"
                title="当前命令组暂无命令"
                class="h-full"
              />
            </div>
          </div>

          <!-- 右栏：执行目标 -->
          <div class="flex min-h-0 flex-col overflow-hidden">
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-muted/20 px-4 py-2.5">
              <div class="flex min-w-0 items-center gap-2">
                <span class="shrink-0 text-xs font-semibold text-foreground">执行目标</span>
                <Badge size="sm" variant="info" class="font-mono tabular-nums">
                  已选 {{ groupForm.deviceIDs.length }} 台
                </Badge>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <Button variant="outline" size="sm" @click="openDeviceSelector">
                  <Search class="size-3.5" aria-hidden="true" />
                  选择设备
                </Button>
                <Button
                  v-if="groupForm.deviceIDs.length > 0"
                  variant="ghost"
                  size="sm"
                  class="text-muted-foreground hover:text-destructive"
                  @click="clearGroupDevices"
                >
                  清空
                </Button>
              </div>
            </div>
            <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-2">
              <div v-if="selectedTopologyDevices.length > 0" class="space-y-1">
                <div
                  v-for="device in selectedTopologyDevices"
                  :key="device.id"
                  class="group flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors hover:bg-bg-hover/60"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="whitespace-nowrap font-mono font-medium text-foreground">{{ device.ip }}</span>
                    <Badge size="sm" variant="secondary" class="shrink-0">{{ device.protocol }}</Badge>
                    <span class="truncate text-[11px] text-muted-foreground">{{ device.group || '默认分组' }}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-6 shrink-0 text-muted-foreground opacity-60 hover:text-destructive group-hover:opacity-100"
                    :aria-label="`移除设备 ${device.ip}`"
                    @click="removeGroupDevice(device.id)"
                  >
                    <X class="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <EmptyState
                v-else
                title="尚未选择目标设备"
                description="点击右上角「选择设备」添加执行目标"
                class="h-full"
              />
            </div>
          </div>
        </div>

        <!-- 拓扑群组模式 -->
        <div
          v-else-if="isTopologyTaskValue"
          class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-[1fr_300px] lg:divide-x lg:divide-y-0"
        >
          <!-- 左栏：目标设备与解析预览 -->
          <div class="flex min-h-0 flex-col overflow-hidden">
            <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-muted/20 px-4 py-2.5">
              <div class="flex min-w-0 items-center gap-2">
                <span class="shrink-0 text-xs font-semibold text-foreground">执行目标与解析预览</span>
                <Badge size="sm" variant="info" class="font-mono tabular-nums">
                  已选 {{ groupForm.deviceIDs.length }} 台
                </Badge>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <Button variant="outline" size="sm" @click="openDeviceSelector">
                  <Search class="size-3.5" aria-hidden="true" />
                  选择设备
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  :loading="topologyPreviewLoading"
                  @click="loadTopologyPreview"
                >
                  <RotateCcw v-if="!topologyPreviewLoading" class="size-3.5" aria-hidden="true" />
                  刷新预览
                </Button>
              </div>
            </div>
            <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-2">
              <div v-if="selectedTopologyDevices.length > 0" class="divide-y divide-border/60">
                <div
                  v-for="device in selectedTopologyDevices"
                  :key="`preview-${device.id}`"
                  class="group flex items-center justify-between gap-3 px-2.5 py-2 text-xs transition-colors hover:bg-bg-hover/50"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="whitespace-nowrap font-mono font-medium text-foreground">{{ device.ip }}</span>
                    <Badge size="sm" variant="outline" class="shrink-0">{{ device.vendor || '未知厂商' }}</Badge>
                  </div>
                  <div class="flex shrink-0 items-center gap-3">
                    <span class="flex items-center gap-1.5 text-muted-foreground">
                      <span
                        class="size-1.5 rounded-full"
                        :class="findDevicePreview(device.id)?.resolution?.resolvedVendor ? 'bg-success' : 'bg-warning'"
                      />
                      <span class="font-medium text-foreground">
                        {{ findDevicePreview(device.id)?.resolution?.resolvedVendor || topologyPreview?.defaultResolution?.resolvedVendor || topologyForm.vendor || 'huawei' }}
                      </span>
                      <span class="text-[11px] opacity-70">
                        ({{ findDevicePreview(device.id)?.resolution?.vendorSource || topologyPreview?.defaultResolution?.vendorSource || 'fallback_default' }})
                      </span>
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-6 text-muted-foreground opacity-60 hover:text-destructive group-hover:opacity-100"
                      :aria-label="`移除设备 ${device.ip}`"
                      @click="removeGroupDevice(device.id)"
                    >
                      <X class="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              </div>
              <EmptyState
                v-else
                title="尚未选择目标设备"
                description="点击右上角「选择设备」添加拓扑采集目标"
                class="h-full"
              />
            </div>
          </div>

          <!-- 右栏：覆盖摘要与提示 -->
          <aside class="scrollbar-custom min-h-0 space-y-4 overflow-y-auto bg-muted/20 p-4">
            <Alert variant="info" class="text-xs">
              拓扑采集采用「固定字段 + 任务级覆盖」模式，点击下方按钮可直接在当前窗口内切换到「命令覆盖」标签进行定制。
            </Alert>

            <dl class="divide-y divide-border/60 text-xs">
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">默认解析厂商</dt>
                <dd class="font-mono font-medium text-foreground">
                  {{ topologyPreview?.defaultResolution?.resolvedVendor || topologyForm.vendor || 'huawei' }}
                </dd>
              </div>
              <div class="flex items-center justify-between py-2">
                <dt class="text-muted-foreground">已配置覆盖项</dt>
                <dd class="font-mono font-semibold text-accent tabular-nums">
                  {{ topologyOverrides.length }} 项
                </dd>
              </div>
            </dl>

            <div class="flex flex-col gap-2">
              <Button variant="outline" size="sm" class="w-full" @click="selectTab('overrides')">
                <Cpu class="size-3.5" aria-hidden="true" />
                配置命令覆盖 ({{ topologyOverrides.length }})
              </Button>
              <Button
                v-if="topologyOverrides.length > 0"
                variant="ghost"
                size="sm"
                class="w-full text-destructive hover:text-destructive"
                @click="clearAllTopologyOverrides"
              >
                清除全部覆盖项
              </Button>
            </div>

            <Alert v-if="topologyPreviewDirty" variant="warning" class="text-xs">
              检测到覆盖配置有变更，请点击「刷新预览」更新解析策略。
            </Alert>
            <Alert v-if="topologyInvalidCount > 0" variant="destructive" class="text-xs">
              存在 {{ topologyInvalidCount }} 条已启用但内容为空的定制命令，保存前必须修正。
            </Alert>
            <Alert v-if="topologyPreviewError" variant="destructive" class="text-xs">
              {{ topologyPreviewError }}
            </Alert>
          </aside>
        </div>

        <!-- 配置备份群组模式 -->
        <div
          v-else-if="isBackupTaskValue"
          class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden lg:grid-cols-2 lg:divide-x lg:divide-y-0"
        >
          <div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
            <Alert variant="info" class="text-xs">
              配置备份任务将执行下方查询命令，解析启动配置路径后通过 SFTP 下载保存。
            </Alert>
            <div class="space-y-1.5">
              <label class="block text-xs font-medium text-text-secondary">配置查询命令</label>
              <Input v-model="backupForm.startupCommand" class="font-mono" placeholder="例如: display startup" />
            </div>
          </div>

          <div class="flex min-h-0 flex-col overflow-hidden">
            <div class="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-muted/20 px-4 py-2.5">
              <div class="flex min-w-0 items-center gap-2">
                <span class="shrink-0 text-xs font-semibold text-foreground">执行目标</span>
                <Badge size="sm" variant="info" class="font-mono tabular-nums">
                  已选 {{ groupForm.deviceIDs.length }} 台
                </Badge>
              </div>
              <div class="flex shrink-0 items-center gap-1.5">
                <Button variant="outline" size="sm" @click="openDeviceSelector">
                  <Search class="size-3.5" aria-hidden="true" />
                  选择设备
                </Button>
                <Button
                  v-if="groupForm.deviceIDs.length > 0"
                  variant="ghost"
                  size="sm"
                  class="text-muted-foreground hover:text-destructive"
                  @click="clearGroupDevices"
                >
                  清空
                </Button>
              </div>
            </div>
            <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto p-2">
              <div v-if="selectedTopologyDevices.length > 0" class="space-y-1">
                <div
                  v-for="device in selectedTopologyDevices"
                  :key="device.id"
                  class="group flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors hover:bg-bg-hover/60"
                >
                  <div class="flex min-w-0 items-center gap-2">
                    <span class="whitespace-nowrap font-mono font-medium text-foreground">{{ device.ip }}</span>
                    <Badge size="sm" variant="secondary" class="shrink-0">{{ device.protocol }}</Badge>
                    <span class="truncate text-[11px] text-muted-foreground">{{ device.group || '默认分组' }}</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="size-6 shrink-0 text-muted-foreground opacity-60 hover:text-destructive group-hover:opacity-100"
                    :aria-label="`移除设备 ${device.ip}`"
                    @click="removeGroupDevice(device.id)"
                  >
                    <X class="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
              <EmptyState
                v-else
                title="尚未选择目标设备"
                description="点击右上角「选择设备」添加备份目标"
                class="h-full"
              />
            </div>
          </div>
        </div>

        <!-- 分别绑定模式 (模式B) -->
        <div v-else class="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div class="flex shrink-0 items-center justify-between gap-3 border-b border-border/80 bg-muted/20 px-4 py-2.5">
            <span class="text-xs text-muted-foreground">
              分别绑定模式下，可为不同设备组合配置独立执行命令集
            </span>
            <Button size="sm" @click="addBindingItem">
              <Plus class="size-3.5" aria-hidden="true" />
              新增组合项
            </Button>
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            <div
              v-for="(item, index) in bindingForm.items"
              :key="`binding-item-${index}`"
              class="overflow-hidden rounded-xl border border-border bg-card"
            >
              <div class="flex items-center justify-between border-b border-border/70 bg-muted/20 px-3.5 py-2">
                <div class="flex items-center gap-2">
                  <span class="inline-flex size-5 items-center justify-center rounded-full bg-accent-bg font-mono text-[11px] font-semibold text-accent">
                    {{ index + 1 }}
                  </span>
                  <span class="text-xs font-semibold text-foreground">组合配置项</span>
                  <Badge size="sm" variant="secondary" class="font-mono tabular-nums">
                    已选 {{ item.deviceIDs.length }} 台
                  </Badge>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  class="text-destructive hover:bg-error-bg hover:text-destructive"
                  @click="removeBindingItem(index)"
                >
                  移除
                </Button>
              </div>
              <div class="grid grid-cols-1 divide-y divide-border/70 lg:grid-cols-[280px_1fr] lg:divide-x lg:divide-y-0">
                <div class="flex flex-col gap-2 p-3">
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-medium text-text-secondary">目标设备</span>
                    <Button variant="outline" size="sm" @click="openBindingDeviceSelector(index)">
                      <Search class="size-3.5" aria-hidden="true" />
                      选择设备
                    </Button>
                  </div>
                  <div v-if="item.deviceIDs.length > 0" class="scrollbar-custom flex max-h-[24vh] flex-wrap gap-1.5 overflow-y-auto pt-1">
                    <Badge
                      v-for="device in devicesByIds(item.deviceIDs)"
                      :key="`${index}-${device.id}`"
                      variant="secondary"
                      size="sm"
                      class="gap-1 pr-1 font-mono"
                    >
                      <span>{{ device.ip }}</span>
                      <button
                        type="button"
                        :aria-label="`移除设备 ${device.ip}`"
                        class="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive"
                        @click="toggleBindingDevice(index, device.id)"
                      >
                        <X class="size-3" aria-hidden="true" />
                      </button>
                    </Badge>
                  </div>
                  <p v-else class="py-4 text-center text-xs text-muted-foreground">
                    尚未选择设备
                  </p>
                </div>
                <div class="flex flex-col gap-1.5 p-3">
                  <label class="text-xs font-medium text-text-secondary">执行命令内容</label>
                  <Textarea
                    v-model="item.commandsText"
                    :rows="6"
                    placeholder="每行输入一条命令"
                    class="min-h-44 flex-1 bg-terminal-bg/60 font-mono text-xs text-terminal-text"
                  />
                </div>
              </div>
            </div>

            <EmptyState
              v-if="bindingForm.items.length === 0"
              title="暂无组合项"
              description="点击右上角「新增组合项」开始配置设备与命令"
            />
          </div>
        </div>
      </section>

      <!-- Tab 3: 命令覆盖（仅拓扑任务，内联消除弹窗套弹窗） -->
      <section
        v-show="activeTab === 'overrides' && isTopologyTaskValue"
        class="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-muted/20 px-4 py-2">
          <span class="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Info class="size-3.5 shrink-0 text-accent" aria-hidden="true" />
            任务级覆盖优先级高于全局默认；如需退回厂商默认，点击右侧「恢复继承」。
          </span>
          <div class="flex shrink-0 items-center gap-2">
            <span v-if="topologyPreviewDirty" class="text-[11px] font-medium text-warning">
              存在未刷新的覆盖变更
            </span>
            <Button
              v-if="topologyOverrides.length > 0"
              variant="ghost"
              size="sm"
              class="text-destructive hover:text-destructive"
              @click="clearAllTopologyOverrides"
            >
              清空覆盖
            </Button>
            <Button
              variant="outline"
              size="sm"
              :loading="topologyPreviewLoading"
              @click="loadTopologyPreview"
            >
              <RotateCcw v-if="!topologyPreviewLoading" class="size-3.5" aria-hidden="true" />
              刷新解析预览
            </Button>
          </div>
        </div>

        <div class="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border overflow-hidden md:grid-cols-[260px_1fr] md:divide-x md:divide-y-0">
          <!-- 左栏：字段列表 -->
          <div class="flex min-h-0 flex-col overflow-hidden bg-muted/10">
            <div class="shrink-0 space-y-2 border-b border-border/70 p-2.5">
              <div class="flex items-center justify-between px-0.5 text-[11px] text-muted-foreground tabular-nums">
                <span>总字段 <strong class="font-semibold text-foreground">{{ topologyPreviewCommands.length }}</strong></span>
                <span>已覆盖 <strong class="font-semibold text-accent">{{ topologyOverrides.length }}</strong></span>
              </div>
              <Input
                v-model="overrideSearchQuery"
                placeholder="搜索字段或 Key..."
                clearable
                size="sm"
              >
                <template #prefix>
                  <Search class="size-3.5" aria-hidden="true" />
                </template>
              </Input>
            </div>
            <div class="scrollbar-custom min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              <button
                v-for="command in filteredPreviewCommands"
                :key="command.fieldKey"
                type="button"
                class="flex w-full flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors"
                :class="
                  selectedOverrideFieldKey === command.fieldKey
                    ? 'border-accent/50 bg-accent-bg'
                    : 'border-transparent hover:bg-bg-hover/60'
                "
                @click="selectedOverrideFieldKey = command.fieldKey"
              >
                <div class="flex items-center justify-between gap-2">
                  <span
                    class="truncate text-xs font-medium"
                    :class="selectedOverrideFieldKey === command.fieldKey ? 'text-accent' : 'text-foreground'"
                  >
                    {{ command.displayName || command.fieldKey }}
                  </span>
                  <span
                    class="size-1.5 shrink-0 rounded-full"
                    :class="topologyEnabledValue(command.fieldKey, command.enabled) ? 'bg-success' : 'bg-text-muted/30'"
                  />
                </div>
                <div class="flex items-center justify-between gap-1.5">
                  <span class="truncate font-mono text-[10px] text-muted-foreground">{{ command.fieldKey }}</span>
                  <div class="flex shrink-0 items-center gap-1">
                    <Badge v-if="command.required" size="sm" variant="warning" class="px-1 text-[10px] leading-4">必填</Badge>
                    <Badge v-if="findTopologyOverride(command.fieldKey)" size="sm" variant="destructive" class="px-1 text-[10px] leading-4">已覆盖</Badge>
                  </div>
                </div>
              </button>
              <div v-if="filteredPreviewCommands.length === 0" class="py-8 text-center text-xs text-muted-foreground">
                {{ topologyPreviewCommands.length === 0 ? '请先在「目标与预览」中选择设备' : '未找到匹配字段' }}
              </div>
            </div>
          </div>

          <!-- 右栏：字段详情编辑 -->
          <div class="flex min-h-0 flex-col overflow-hidden">
            <template v-if="currentOverrideField">
              <div class="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-4 py-3">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <h4 class="text-sm font-semibold text-foreground">
                      {{ currentOverrideField.displayName || currentOverrideField.fieldKey }}
                    </h4>
                    <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-text-secondary">
                      {{ currentOverrideField.fieldKey }}
                    </span>
                    <Badge v-if="currentOverrideField.required" size="sm" variant="warning">必填</Badge>
                    <Badge size="sm" :variant="sourceType(currentOverrideField.commandSource)">
                      {{ sourceLabel(currentOverrideField.commandSource) }}
                    </Badge>
                  </div>
                  <p class="mt-1 text-xs text-muted-foreground">
                    {{ currentOverrideField.description || '暂无描述说明。' }}
                  </p>
                </div>
                <Button
                  v-if="findTopologyOverride(currentOverrideField.fieldKey)"
                  variant="outline"
                  size="sm"
                  @click="resetTopologyOverride(currentOverrideField.fieldKey)"
                >
                  <RotateCcw class="size-3.5" aria-hidden="true" />
                  恢复继承
                </Button>
              </div>

              <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4">
                <div class="flex min-h-0 flex-1 flex-col gap-1.5">
                  <div class="flex shrink-0 items-center justify-between">
                    <label class="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
                      <Cpu class="size-3.5" aria-hidden="true" />
                      定制采集命令
                    </label>
                    <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      绑定: {{ currentOverrideField.parserBinding || '无' }}
                    </span>
                  </div>
                  <Textarea
                    :model-value="topologyCommandValue(currentOverrideField.fieldKey, currentOverrideField.command)"
                    placeholder="输入该任务专属的采集命令；留空表示继承厂商默认配置"
                    class="min-h-0 flex-1 resize-none bg-terminal-bg/60 font-mono text-xs leading-relaxed text-terminal-text"
                    @update:model-value="onTopologyCommandUpdate(currentOverrideField.fieldKey, $event)"
                  />
                </div>

                <div class="grid shrink-0 grid-cols-1 gap-4 sm:grid-cols-2">
                  <div class="space-y-1">
                    <label class="block text-xs font-medium text-text-secondary">采集超时（秒）</label>
                    <Input
                      type="number"
                      size="sm"
                      :min="1"
                      :max="3600"
                      :model-value="topologyTimeoutValue(currentOverrideField.fieldKey, currentOverrideField.timeoutSec)"
                      @update:model-value="(val: string | number) => onTopologyTimeoutChange(currentOverrideField!.fieldKey, val === '' ? null : Math.min(3600, Math.max(1, Number(val) || 1)))"
                    />
                  </div>
                  <div class="space-y-1">
                    <label class="block text-xs font-medium text-text-secondary">启用状态</label>
                    <div class="flex h-7 items-center gap-2 rounded-lg border border-border bg-muted/20 px-2.5">
                      <Switch
                        :model-value="topologyEnabledValue(currentOverrideField.fieldKey, currentOverrideField.enabled)"
                        @update:model-value="(val: boolean) => onTopologyEnabledChangeDirect(currentOverrideField!.fieldKey, val)"
                      />
                      <span class="truncate text-xs text-muted-foreground">
                        {{ topologyEnabledValue(currentOverrideField.fieldKey, currentOverrideField.enabled) ? '任务中执行此字段采集' : '跳过此字段' }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </template>
            <EmptyState
              v-else
              title="请在左侧选择字段"
              description="选择字段后可在此处定制采集命令、超时与启用状态"
              class="h-full"
            />
          </div>
        </div>
      </section>
    </template>

    <template #footer-left>
      <span v-if="formError" class="font-medium text-destructive" role="alert">{{ formError }}</span>
      <span v-else>{{ footerHint }}</span>
    </template>
    <template #footer>
      <Button variant="outline" @click="closeModal">取消</Button>
      <Button
        variant="default"
        :loading="saving"
        :disabled="loading || !task"
        @click="submit"
      >
        {{ saving ? '保存中...' : '保存任务' }}
      </Button>
    </template>
  </Dialog>

  <!-- 设备选择弹窗 -->
  <DeviceSelectorModal
    v-model:visible="showDeviceSelector"
    :devices="allDevices"
    :selected-i-ps="selectorInitialIPs"
    title="选择目标设备"
    @confirm="handleDeviceConfirm"
  />
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { Cpu, Info, Loader2, Plus, RotateCcw, Search, X } from '@lucide/vue'
import {
  Alert,
  Badge,
  Button,
  Dialog,
  EmptyState,
  Input,
  Select,
  Switch,
  Textarea,
} from '@/shared/components/ui'
import { TopologyCommandAPI } from '../../services/api'
import type {
  CommandGroup,
  DeviceAsset,
  TaskGroup,
  TaskItem,
  TopologyCommandPreviewView,
  TopologyTaskFieldOverride,
} from '../../services/api'
import DeviceSelectorModal from './DeviceSelectorModal.vue'

type TaskGroupWithTopologyOverrides = TaskGroup & {
  topologyFieldOverrides?: TopologyTaskFieldOverride[]
}

type BindingItemForm = {
  deviceIDs: number[]
  commandsText: string
}

type TabKey = 'basic' | 'config' | 'overrides'

const props = defineProps<{
  modelValue: boolean
  task: TaskGroup | null
  allDevices: DeviceAsset[]
  commandGroups: CommandGroup[]
  loading: boolean
  saving: boolean
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void
  (e: 'save', payload: TaskGroup): void
}>()

const dialogOpen = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const activeTab = ref<TabKey>('basic')

const form = reactive({
  name: '',
  description: '',
  tags: [] as string[],
  enableRawLog: false,
})

const executionForm = reactive({
  maxWorkers: 10,
  timeout: 60,
})

const topologyForm = reactive({
  vendor: '',
  autoBuildTopology: true,
})

const groupForm = reactive({
  commandGroupId: 0,
  deviceIDs: [] as number[],
})

const backupForm = reactive({
  startupCommand: 'display startup',
  saveRootPath: '',
  dirNamePattern: '%Y-%M-%D',
  fileNamePattern: '%H_startup_%h%m%s.cfg',
  sftpTimeoutSec: 0,
})

const bindingForm = reactive({
  items: [] as BindingItemForm[],
})

const newTag = ref('')
const formError = ref('')
const topologyOverrides = ref<TopologyTaskFieldOverride[]>([])
const topologyPreview = ref<TopologyCommandPreviewView | null>(null)
const topologyPreviewLoading = ref(false)
const topologyPreviewError = ref('')
const topologyPreviewDirty = ref(false)

const selectedOverrideFieldKey = ref('')
const overrideSearchQuery = ref('')

const showDeviceSelector = ref(false)
const activeBindingIndex = ref<number | null>(null)

const isTopologyTaskValue = computed(() => props.task?.taskType === 'topology')
const isBackupTaskValue = computed(() => props.task?.taskType === 'backup')

const taskTypeLabel = computed(() =>
  isTopologyTaskValue.value ? '拓扑任务' : isBackupTaskValue.value ? '配置备份' : '普通执行',
)

const footerHint = computed(() =>
  isTopologyTaskValue.value
    ? '拓扑任务支持编辑基础配置、设备范围与内联命令覆盖'
    : '任务执行中不可编辑 · 模式不可切换',
)

const tabs = computed<Array<{ key: TabKey; label: string; badge?: number }>>(() => {
  if (isTopologyTaskValue.value) {
    return [
      { key: 'basic', label: '基础参数' },
      { key: 'config', label: '目标与预览' },
      {
        key: 'overrides',
        label: '命令覆盖',
        badge: topologyOverrides.value.length > 0 ? topologyOverrides.value.length : undefined,
      },
    ]
  }
  return [
    { key: 'basic', label: '基础参数' },
    { key: 'config', label: '目标与指令' },
  ]
})

const commandGroupOptions = computed(() => [
  { label: '请选择命令组', value: 0 },
  ...props.commandGroups.map((group) => ({
    label: `${group.name} (${group.commands.length} 条命令)`,
    value: group.id,
  })),
])

const selectedGroupCommands = computed(() => {
  const current = props.commandGroups.find(
    (group) => group.id === groupForm.commandGroupId,
  )
  return current?.commands ?? []
})

const topologyVendorOptions = computed(() => {
  const values = new Set<string>(['huawei', 'h3c', 'cisco'])
  for (const device of props.allDevices as Array<{ vendor?: string }>) {
    const vendor = String(device?.vendor || '').trim().toLowerCase()
    if (vendor) values.add(vendor)
  }
  if (topologyForm.vendor) {
    values.add(topologyForm.vendor.trim().toLowerCase())
  }
  return Array.from(values).filter(Boolean).sort()
})

const topologyVendorSelectOptions = computed(() => [
  { label: '按设备资产（默认华为）', value: '' },
  ...topologyVendorOptions.value.map((vendor) => ({ label: vendor, value: vendor })),
])

const selectedTopologyDevices = computed(() =>
  props.allDevices.filter((device) => groupForm.deviceIDs.includes(device.id)),
)

const selectorInitialIPs = computed(() => {
  if (activeBindingIndex.value !== null) {
    const item = bindingForm.items[activeBindingIndex.value]
    if (!item) return []
    return devicesByIds(item.deviceIDs).map((d) => d.ip)
  }
  return selectedTopologyDevices.value.map((d) => d.ip)
})

const topologyPreviewCommands = computed(
  () => topologyPreview.value?.defaultResolution?.commands || [],
)

const currentOverrideField = computed(() =>
  topologyPreviewCommands.value.find((item) => item.fieldKey === selectedOverrideFieldKey.value),
)

const filteredPreviewCommands = computed(() => {
  const query = overrideSearchQuery.value.trim().toLowerCase()
  if (!query) return topologyPreviewCommands.value
  return topologyPreviewCommands.value.filter((item) => {
    const keyMatch = String(item.fieldKey || '').toLowerCase().includes(query)
    const nameMatch = String(item.displayName || '').toLowerCase().includes(query)
    const descMatch = String(item.description || '').toLowerCase().includes(query)
    return keyMatch || nameMatch || descMatch
  })
})

const topologyInvalidCount = computed(
  () =>
    topologyPreviewCommands.value.filter((cmd) => {
      const isEnabled = topologyEnabledValue(cmd.fieldKey, cmd.enabled)
      const commandStr = topologyCommandValue(cmd.fieldKey, cmd.command)
      return isEnabled && String(commandStr).trim() === ''
    }).length,
)

function selectTab(key: TabKey) {
  activeTab.value = key
  if (key === 'overrides') {
    ensureOverrideFieldSelected()
  }
}

function ensureOverrideFieldSelected() {
  if (topologyPreviewCommands.value.length > 0) {
    if (!topologyPreviewCommands.value.some((item) => item.fieldKey === selectedOverrideFieldKey.value)) {
      selectedOverrideFieldKey.value = topologyPreviewCommands.value[0]?.fieldKey || ''
    }
  } else {
    selectedOverrideFieldKey.value = ''
  }
}

function devicesByIds(ids: number[]): DeviceAsset[] {
  return props.allDevices.filter((device) => ids.includes(device.id))
}

function openDeviceSelector() {
  activeBindingIndex.value = null
  showDeviceSelector.value = true
}

function openBindingDeviceSelector(index: number) {
  activeBindingIndex.value = index
  showDeviceSelector.value = true
}

function handleDeviceConfirm(devices: DeviceAsset[]) {
  const ids = devices.map((d) => d.id)
  if (activeBindingIndex.value !== null) {
    const item = bindingForm.items[activeBindingIndex.value]
    if (item) item.deviceIDs = ids
    activeBindingIndex.value = null
    return
  }
  groupForm.deviceIDs = ids
}

function removeGroupDevice(deviceId: number) {
  groupForm.deviceIDs = groupForm.deviceIDs.filter((id) => id !== deviceId)
}

function clearGroupDevices() {
  groupForm.deviceIDs = []
}

function clearAllTopologyOverrides() {
  topologyOverrides.value = []
  markTopologyPreviewDirty()
  void loadTopologyPreview()
}

function onTopologyTimeoutChange(fieldKey: string, val: number | null) {
  const value = val || 0
  const override = ensureTopologyOverride(fieldKey)
  override.timeoutSec = value > 0 ? value : 0
  compactTopologyOverride(fieldKey)
  markTopologyPreviewDirty()
}

function onTopologyEnabledChangeDirect(fieldKey: string, val: boolean) {
  const override = ensureTopologyOverride(fieldKey)
  override.enabled = val
  compactTopologyOverride(fieldKey)
  markTopologyPreviewDirty()
}

watch(
  () => props.modelValue,
  (value) => {
    if (value) {
      activeTab.value = 'basic'
    } else {
      showDeviceSelector.value = false
      activeBindingIndex.value = null
    }
  },
)

watch(
  () => [props.task, props.modelValue] as const,
  ([task, visible]) => {
    if (!visible || !task) return
    hydrateForm(task)
    if (task.taskType === 'topology') {
      void loadTopologyPreview()
    }
  },
  { immediate: true },
)

watch(
  () => [
    props.modelValue,
    props.task?.taskType,
    topologyForm.vendor,
    [...groupForm.deviceIDs].sort((a, b) => a - b).join(','),
  ],
  ([visible, taskType]) => {
    if (!visible || taskType !== 'topology') return
    void loadTopologyPreview()
  },
)

function hydrateForm(task: TaskGroup) {
  const topologyTask = task as TaskGroupWithTopologyOverrides
  form.name = task.name
  form.description = task.description
  form.tags = [...task.tags]
  form.enableRawLog = Boolean(task.enableRawLog)
  executionForm.maxWorkers = Number(task.maxWorkers || 10)
  executionForm.timeout = Number(task.timeout || 60)
  topologyForm.vendor = task.topologyVendor || ''
  topologyForm.autoBuildTopology = Boolean(task.autoBuildTopology)
  topologyOverrides.value = cloneTopologyOverrides(topologyTask.topologyFieldOverrides)
  topologyPreview.value = null
  topologyPreviewError.value = ''
  topologyPreviewDirty.value = false
  overrideSearchQuery.value = ''
  selectedOverrideFieldKey.value = ''
  newTag.value = ''
  formError.value = ''

  backupForm.startupCommand = task.backupStartupCommand || 'display startup'
  backupForm.saveRootPath = task.backupSaveRootPath || ''
  backupForm.dirNamePattern = task.backupDirNamePattern || '%Y-%M-%D'
  backupForm.fileNamePattern = task.backupFileNamePattern || '%H_startup_%h%m%s.cfg'
  backupForm.sftpTimeoutSec = task.backupSftpTimeoutSec || 0

  if (task.mode === 'group') {
    const normalized = normalizeGroupTask(task.items)
    groupForm.commandGroupId = normalized.commandGroupId
    groupForm.deviceIDs = normalized.deviceIDs
    bindingForm.items = []
    return
  }

  groupForm.commandGroupId = 0
  groupForm.deviceIDs = []
  bindingForm.items = task.items.map((item) => ({
    deviceIDs: [...item.deviceIDs],
    commandsText: item.commands.join('\n'),
  }))

  if (bindingForm.items.length === 0) {
    bindingForm.items = [{ deviceIDs: [], commandsText: '' }]
  }
}

function normalizeGroupTask(items: TaskItem[]) {
  const deviceSet = new Set<number>()
  let commandGroupId = 0

  items.forEach((item) => {
    if (!commandGroupId && item.commandGroupId) {
      commandGroupId = parseInt(item.commandGroupId, 10) || 0
    }
    item.deviceIDs.forEach((id) => deviceSet.add(id))
  })

  return {
    commandGroupId,
    deviceIDs: Array.from(deviceSet),
  }
}

function closeModal() {
  emit('update:modelValue', false)
}

function addTag() {
  const tag = newTag.value.trim()
  if (tag && !form.tags.includes(tag)) {
    form.tags.push(tag)
  }
  newTag.value = ''
}

function removeTag(index: number) {
  form.tags.splice(index, 1)
}

function addBindingItem() {
  bindingForm.items.push({ deviceIDs: [], commandsText: '' })
}

function removeBindingItem(index: number) {
  if (bindingForm.items.length === 1) {
    bindingForm.items[0] = { deviceIDs: [], commandsText: '' }
    return
  }
  bindingForm.items.splice(index, 1)
}

function toggleBindingDevice(index: number, deviceID: number) {
  const item = bindingForm.items[index]
  if (!item) return
  if (item.deviceIDs.includes(deviceID)) {
    item.deviceIDs.splice(item.deviceIDs.indexOf(deviceID), 1)
    return
  }
  item.deviceIDs.push(deviceID)
}

function cloneTopologyOverrides(
  overrides?: TopologyTaskFieldOverride[],
): TopologyTaskFieldOverride[] {
  return (overrides || []).map((item) => ({
    fieldKey: String(item.fieldKey || '').trim(),
    command: String(item.command || ''),
    timeoutSec: Number(item.timeoutSec || 0),
    enabled: typeof item.enabled === 'boolean' ? item.enabled : undefined,
  }))
}

function findTopologyOverride(fieldKey: string) {
  return topologyOverrides.value.find((item) => item.fieldKey === fieldKey)
}

function findTopologyOverrideIndex(fieldKey: string) {
  return topologyOverrides.value.findIndex((item) => item.fieldKey === fieldKey)
}

function ensureTopologyOverride(fieldKey: string) {
  const normalizedFieldKey = fieldKey.trim()
  let item = findTopologyOverride(normalizedFieldKey)
  if (item) return item
  item = {
    fieldKey: normalizedFieldKey,
    command: '',
    timeoutSec: 0,
  }
  topologyOverrides.value = [...topologyOverrides.value, item]
  return item
}

function compactTopologyOverride(fieldKey: string) {
  const index = findTopologyOverrideIndex(fieldKey)
  if (index < 0) return
  const current = topologyOverrides.value[index]
  if (!current) return
  const hasCommand = String(current.command || '').trim() !== ''
  const hasTimeout = Number(current.timeoutSec || 0) > 0
  const hasEnabled = typeof current.enabled === 'boolean'
  if (hasCommand || hasTimeout || hasEnabled) return
  topologyOverrides.value = topologyOverrides.value.filter(
    (item) => item.fieldKey !== fieldKey,
  )
}

function markTopologyPreviewDirty() {
  topologyPreviewDirty.value = true
}

function topologyCommandValue(fieldKey: string, fallback: string) {
  const override = findTopologyOverride(fieldKey)
  if (override && String(override.command || '').trim() !== '') {
    return override.command
  }
  return fallback || ''
}

function topologyTimeoutValue(fieldKey: string, fallback: number) {
  const override = findTopologyOverride(fieldKey)
  if (override && Number(override.timeoutSec || 0) > 0) {
    return Number(override.timeoutSec)
  }
  return Number(fallback || 0)
}

function topologyEnabledValue(fieldKey: string, fallback: boolean) {
  const override = findTopologyOverride(fieldKey)
  if (override && typeof override.enabled === 'boolean') {
    return override.enabled
  }
  return Boolean(fallback)
}

function onTopologyCommandUpdate(fieldKey: string, value: string) {
  const override = ensureTopologyOverride(fieldKey)
  override.command = value
  compactTopologyOverride(fieldKey)
  markTopologyPreviewDirty()
}

function resetTopologyOverride(fieldKey: string) {
  topologyOverrides.value = topologyOverrides.value.filter(
    (item) => item.fieldKey !== fieldKey,
  )
  markTopologyPreviewDirty()
  void loadTopologyPreview()
}

function findDevicePreview(deviceID: number) {
  return topologyPreview.value?.devices?.find(
    (item: { deviceId: number }) => item.deviceId === deviceID,
  )
}

async function loadTopologyPreview() {
  if (!props.modelValue || !isTopologyTaskValue.value) return
  if (groupForm.deviceIDs.length === 0) {
    topologyPreview.value = null
    topologyPreviewError.value = ''
    topologyPreviewDirty.value = false
    selectedOverrideFieldKey.value = ''
    return
  }
  topologyPreviewLoading.value = true
  topologyPreviewError.value = ''
  try {
    const nextPreview = await TopologyCommandAPI.previewTopologyCommands(
      topologyForm.vendor,
      [...groupForm.deviceIDs],
      cloneTopologyOverrides(topologyOverrides.value),
    )
    topologyPreview.value = nextPreview
    topologyOverrides.value = cloneTopologyOverrides(nextPreview?.taskOverrides || [])
    topologyPreviewDirty.value = false
    ensureOverrideFieldSelected()
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    topologyPreviewError.value = `命令预览加载失败: ${message}`
  } finally {
    topologyPreviewLoading.value = false
  }
}

function submit() {
  if (!props.task) return

  const name = form.name.trim()
  if (!name) {
    formError.value = '任务名称不能为空'
    activeTab.value = 'basic'
    return
  }

  const tags = form.tags
    .map((tag) => tag.trim())
    .filter((tag, index, array) => tag !== '' && array.indexOf(tag) === index)

  let items: TaskItem[]
  if (executionForm.maxWorkers <= 0) {
    formError.value = '最大并发必须大于 0'
    activeTab.value = 'basic'
    return
  }
  if (executionForm.timeout <= 0) {
    formError.value = '超时时间必须大于 0'
    activeTab.value = 'basic'
    return
  }

  if (props.task.mode === 'group') {
    if (groupForm.deviceIDs.length === 0) {
      formError.value = '请至少选择一台设备'
      activeTab.value = 'config'
      return
    }

    if (isTopologyTaskValue.value) {
      if (topologyInvalidCount.value > 0) {
        formError.value = '存在已启用但命令为空的拓扑覆盖项，请先修正'
        activeTab.value = 'overrides'
        return
      }
      if (topologyPreviewDirty.value) {
        formError.value = '拓扑命令存在未刷新的变更，请先刷新命令预览'
        activeTab.value = 'overrides'
        return
      }
      items = [
        {
          commandGroupId: props.task.items?.[0]?.commandGroupId || '',
          commands: props.task.items?.[0]?.commands
            ? [...props.task.items[0].commands]
            : [],
          deviceIDs: [...groupForm.deviceIDs],
        },
      ]
    } else if (isBackupTaskValue.value) {
      if (!backupForm.startupCommand.trim()) {
        formError.value = '配置查询命令不能为空'
        activeTab.value = 'config'
        return
      }
      if (!backupForm.saveRootPath.trim()) {
        formError.value = '根保存路径不能为空'
        activeTab.value = 'basic'
        return
      }
      items = [
        {
          commandGroupId: '',
          commands: [],
          deviceIDs: [...groupForm.deviceIDs],
        },
      ]
    } else {
      if (!groupForm.commandGroupId) {
        formError.value = '请选择命令组'
        activeTab.value = 'config'
        return
      }
      items = [
        {
          commandGroupId: String(groupForm.commandGroupId),
          commands: [],
          deviceIDs: [...groupForm.deviceIDs],
        },
      ]
    }
  } else {
    items = bindingForm.items
      .map((item) => ({
        commandGroupId: '',
        commands: item.commandsText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== ''),
        deviceIDs: [...item.deviceIDs],
      }))
      .filter((item) => item.deviceIDs.length > 0 && item.commands.length > 0)

    if (items.length === 0) {
      formError.value = '请至少保留一个包含设备和命令的任务项'
      activeTab.value = 'config'
      return
    }
  }

  formError.value = ''
  const taskWithTopology = props.task as TaskGroupWithTopologyOverrides
  const payload: TaskGroupWithTopologyOverrides = {
    id: props.task.id,
    name,
    description: form.description.trim(),
    deviceGroup: props.task.deviceGroup,
    commandGroup: props.task.commandGroup,
    maxWorkers: executionForm.maxWorkers,
    timeout: executionForm.timeout,
    taskType: props.task.taskType,
    topologyVendor: isTopologyTaskValue.value
      ? topologyForm.vendor
      : props.task.topologyVendor,
    topologyFieldOverrides: isTopologyTaskValue.value
      ? cloneTopologyOverrides(topologyOverrides.value)
      : taskWithTopology.topologyFieldOverrides
        ? [...taskWithTopology.topologyFieldOverrides]
        : [],
    autoBuildTopology: isTopologyTaskValue.value
      ? topologyForm.autoBuildTopology
      : props.task.autoBuildTopology,
    mode: props.task.mode,
    items,
    tags,
    enableRawLog: form.enableRawLog,
    backupSaveRootPath: backupForm.saveRootPath.trim(),
    backupDirNamePattern: backupForm.dirNamePattern.trim(),
    backupFileNamePattern: backupForm.fileNamePattern.trim(),
    backupStartupCommand: backupForm.startupCommand.trim(),
    backupSftpTimeoutSec: backupForm.sftpTimeoutSec || 0,
    status: '',
    createdAt: props.task.createdAt,
    updatedAt: props.task.updatedAt,
    scheduleEnabled: props.task.scheduleEnabled,
    cronExpression: props.task.cronExpression,
    scheduleType: props.task.scheduleType,
  }
  emit('save', payload)
}

function sourceLabel(source: string) {
  switch (source) {
    case 'vendor_config':
      return '厂商配置'
    case 'profile_seed':
      return '画像种子'
    case 'field_default':
      return '字段默认'
    case 'task_override':
      return '任务覆盖'
    default:
      return source || '未知'
  }
}

function sourceType(source: string): 'success' | 'info' | 'destructive' {
  switch (source) {
    case 'vendor_config':
      return 'success'
    case 'profile_seed':
      return 'info'
    case 'task_override':
      return 'destructive'
    default:
      return 'info'
  }
}

function modeLabel(mode: string) {
  return mode === 'group' ? '模式A' : mode === 'binding' ? '模式B' : mode
}
</script>
