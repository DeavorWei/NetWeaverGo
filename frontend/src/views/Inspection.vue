<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="设备巡检"
      description="自动化指标采集、阈值判定与处置建议"
    >
      <template #actions>
        <Select
          :model-value="selectedRunID"
          placeholder="选择巡检执行记录"
          class="w-[240px]"
          :options="runOptions"
          @update:model-value="handleRunSelect"
        />

        <Button variant="default" @click="openLaunchModal">
          <Play class="size-4" aria-hidden="true" />
          发起巡检
        </Button>

        <details class="relative" @keydown.esc="($event.currentTarget as HTMLDetailsElement).open = false">
          <summary class="list-none cursor-pointer inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[13px] font-medium text-foreground transition-colors hover:bg-bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            <Download class="size-4" aria-hidden="true" />
            导出报告 <ChevronDown class="size-3.5 text-muted-foreground" aria-hidden="true" />
          </summary>
          <div
            class="absolute right-0 top-full z-30 mt-1.5 min-w-max rounded-xl border border-border bg-popover p-1 shadow-lg"
            @click="($event.currentTarget as HTMLElement).closest('details')?.removeAttribute('open')"
          >
            <button type="button" class="block w-full rounded-lg px-3 py-1.5 text-left text-[13px] text-foreground hover:bg-bg-hover" @click="handleExportCommand('csv:zh')">导出为 CSV（中文，含 UTF-8 BOM）</button>
            <button type="button" class="block w-full rounded-lg px-3 py-1.5 text-left text-[13px] text-foreground hover:bg-bg-hover" @click="handleExportCommand('csv:en')">Export as CSV (English)</button>
            <button type="button" class="block w-full rounded-lg px-3 py-1.5 text-left text-[13px] text-foreground hover:bg-bg-hover" @click="handleExportCommand('json:zh')">导出为 JSON（中文结构化数据）</button>
            <button type="button" class="block w-full rounded-lg px-3 py-1.5 text-left text-[13px] text-foreground hover:bg-bg-hover" @click="handleExportCommand('json:en')">Export as JSON (English)</button>
          </div>
        </details>

        <Button variant="outline" :loading="loading" @click="handleRefreshAll">
          <RefreshCw v-if="!loading" class="size-4" aria-hidden="true" />
          刷新
        </Button>
      </template>
    </PageHeader>

    <!-- 顶部指标统计看板 -->
    <div class="grid shrink-0 grid-cols-2 gap-2.5 md:grid-cols-4 lg:grid-cols-8">
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="text-[11px] text-muted-foreground">总巡检设备</div>
        <div class="mt-1 font-mono text-lg font-semibold text-foreground tabular-nums">{{ summary.totalDevices }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span class="size-1.5 rounded-full bg-success" aria-hidden="true" />正常设备
        </div>
        <div class="mt-1 font-mono text-lg font-semibold text-success tabular-nums">{{ summary.passDevices }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />告警设备
        </div>
        <div class="mt-1 font-mono text-lg font-semibold text-warning tabular-nums">{{ summary.warnDevices }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span class="size-1.5 rounded-full bg-destructive" aria-hidden="true" />异常设备
        </div>
        <div class="mt-1 font-mono text-lg font-semibold text-destructive tabular-nums">{{ summary.failDevices + summary.exceptDevices }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="text-[11px] text-muted-foreground">总检查项</div>
        <div class="mt-1 font-mono text-lg font-semibold text-foreground tabular-nums">{{ summary.totalItems }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="text-[11px] text-muted-foreground">Blocker (致命)</div>
        <div class="mt-1 font-mono text-lg font-semibold text-destructive tabular-nums">{{ summary.blockerCount }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="text-[11px] text-muted-foreground">Major (严重)</div>
        <div class="mt-1 font-mono text-lg font-semibold text-orange-500 tabular-nums">{{ summary.majorCount }}</div>
      </div>
      <div class="rounded-xl border border-border bg-card px-3.5 py-2.5 shadow-card">
        <div class="text-[11px] text-muted-foreground">Minor (一般)</div>
        <div class="mt-1 font-mono text-lg font-semibold text-warning tabular-nums">{{ summary.minorCount }}</div>
      </div>
    </div>

    <!-- 核心标签页区域 -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div class="flex h-full min-h-0 flex-col">
        <div class="flex shrink-0 items-center gap-5 border-b border-border px-5" role="tablist" aria-label="巡检工作区">
          <button
            id="inspection-matrix-tab"
            type="button"
            role="tab"
            :aria-selected="activeTab === 'matrix'"
            aria-controls="inspection-matrix-panel"
            class="-mb-px border-b-2 px-0.5 py-2.5 text-[13px] font-medium transition-colors"
            :class="activeTab === 'matrix' ? 'border-accent text-foreground' : 'border-transparent text-text-secondary hover:text-foreground'"
            @click="switchTab('matrix')"
          >
            巡检报告与明细矩阵
          </button>
          <button
            id="inspection-templates-tab"
            type="button"
            role="tab"
            :aria-selected="activeTab === 'templates'"
            aria-controls="inspection-templates-panel"
            class="-mb-px border-b-2 px-0.5 py-2.5 text-[13px] font-medium transition-colors"
            :class="activeTab === 'templates' ? 'border-accent text-foreground' : 'border-transparent text-text-secondary hover:text-foreground'"
            @click="switchTab('templates')"
          >
            巡检模板与规则库
          </button>
        </div>

        <!-- 标签页 1: 巡检结果与矩阵 -->
        <div
          v-show="activeTab === 'matrix'"
          id="inspection-matrix-panel"
          role="tabpanel"
          aria-labelledby="inspection-matrix-tab"
          class="flex-1 min-h-0"
        >
          <div class="h-full flex flex-col p-4 space-y-3">
            <!-- 过滤筛选栏 -->
            <div class="flex items-center justify-between gap-3 flex-wrap bg-bg-secondary/40 p-3 rounded-lg border border-border/50">
              <div class="flex items-center gap-2.5 flex-wrap">
                <div class="w-[170px]">
                  <Input
                    :model-value="searchFilter.deviceIP"
                    placeholder="搜索设备 IP..."
                    clearable
                    size="sm"
                    @update:model-value="handleDeviceIPUpdate"
                    @change="loadResults"
                    @keyup.enter="loadResults"
                  />
                </div>
                <Select
                  :model-value="searchFilter.status"
                  placeholder="结果状态"
                  size="sm"
                  class="w-[140px]"
                  :options="statusFilterOptions"
                  @update:model-value="handleStatusFilterChange"
                />
                <Select
                  :model-value="searchFilter.severity"
                  placeholder="严重度"
                  size="sm"
                  class="w-[130px]"
                  :options="severityFilterOptions"
                  @update:model-value="handleSeverityFilterChange"
                />
                <Select
                  :model-value="searchFilter.category"
                  placeholder="分类"
                  size="sm"
                  class="w-[130px]"
                  :options="categoryFilterOptions"
                  @update:model-value="handleCategoryFilterChange"
                />
                <div class="w-[200px]">
                  <Input
                    :model-value="searchFilter.keyword"
                    placeholder="关键词 (项名/命令/建议)..."
                    clearable
                    size="sm"
                    @update:model-value="handleKeywordUpdate"
                  />
                </div>
              </div>
              <div class="text-xs text-text-muted">
                共 <span class="font-mono font-semibold text-text-primary">{{ filteredResults.length }}</span> 条检查记录
              </div>
            </div>

            <!-- 结果列表表格 -->
            <div class="relative flex-1 min-h-0 overflow-auto border border-border rounded-lg scrollbar-custom">
              <div
                v-if="loading"
                class="absolute inset-0 z-20 flex items-center justify-center bg-card/80"
              >
                <div class="flex items-center gap-2 text-xs text-text-muted">
                  <Loader2 class="size-4 animate-spin text-accent" aria-hidden="true" />
                  <span>正在加载巡检结果...</span>
                </div>
              </div>

              <table v-if="filteredResults.length > 0" class="w-full border-collapse text-left text-xs">
                <thead class="sticky top-0 z-10 bg-bg-secondary text-text-secondary border-b border-border">
                  <tr>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[135px]">设备 IP</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap min-w-[170px]">检查项</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[95px]">分类</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[115px] text-center">判定状态</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[95px] text-center">严重度</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap min-w-[160px]">实际采集值 / 判定基准</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap min-w-[220px]">问题描述与修复建议</th>
                    <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[100px] text-center sticky right-0 bg-bg-secondary">操作</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border/60">
                  <tr
                    v-for="row in filteredResults"
                    :key="row.id || `${row.deviceIp}-${row.itemCode}`"
                    class="odd:bg-bg-panel even:bg-bg-secondary/25 hover:bg-bg-hover/70 transition-colors"
                  >
                    <td class="px-3 py-2.5 align-middle whitespace-nowrap">
                      <span class="font-mono font-semibold text-accent">{{ row.deviceIp }}</span>
                    </td>
                    <td class="px-3 py-2.5 align-middle">
                      <div class="flex flex-col">
                        <span class="font-medium text-text-primary">{{ row.itemName }}</span>
                        <span class="font-mono text-[10px] text-text-muted">{{ row.itemCode }}</span>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 align-middle whitespace-nowrap">
                      <Badge variant="outline" size="sm" class="capitalize text-[11px]">
                        {{ formatCategory(row.category) }}
                      </Badge>
                    </td>
                    <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap">
                      <Badge
                        :variant="getResultBadgeVariant(row.status)"
                        size="sm"
                        class="font-mono font-bold text-[11px]"
                      >
                        {{ row.status }}
                      </Badge>
                    </td>
                    <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap">
                      <Badge
                        :variant="getSeverityBadgeVariant(row.severity)"
                        size="sm"
                        class="capitalize text-[11px]"
                      >
                        {{ row.severity }}
                      </Badge>
                    </td>
                    <td class="px-3 py-2.5 align-middle max-w-[240px]">
                      <div class="flex flex-col text-xs">
                        <div class="flex items-center gap-1">
                          <span class="text-text-muted shrink-0">采集值:</span>
                          <span class="font-mono font-semibold text-text-primary truncate">{{ row.actualValue || '-' }}</span>
                        </div>
                        <div class="text-[11px] text-text-muted truncate" :title="row.thresholdHit">
                          基准: {{ row.thresholdHit || '无阈值要求' }}
                        </div>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 align-middle max-w-[320px]">
                      <div class="flex flex-col text-xs space-y-0.5">
                        <div v-if="row.problem" class="text-destructive truncate" :title="row.problem">
                          {{ row.problem }}
                        </div>
                        <div v-if="row.advice" class="text-text-muted truncate" :title="row.advice">
                          {{ row.advice }}
                        </div>
                        <div v-if="!row.problem && !row.advice" class="text-success text-[11px]">
                          指标正常，无需处理
                        </div>
                      </div>
                    </td>
                    <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap sticky right-0 bg-inherit">
                      <Button variant="link" size="sm" class="h-auto px-1 py-0" @click="openEvidenceDrawer(row)">
                        举证详情
                      </Button>
                    </td>
                  </tr>
                </tbody>
              </table>

              <EmptyState
                v-else-if="!loading"
                title="暂无巡检结果数据"
                description="请先选择设备发起巡检，或调整上方筛选条件"
                class="h-full"
              />
            </div>
          </div>
        </div>

        <!-- 标签页 2: 巡检模板与规则库 -->
        <div
          v-show="activeTab === 'templates'"
          id="inspection-templates-panel"
          role="tabpanel"
          aria-labelledby="inspection-templates-tab"
          class="flex-1 min-h-0"
        >
          <div class="h-full flex divide-x divide-border">
            <!-- 左侧：模板列表 -->
            <div class="w-80 shrink-0 flex flex-col h-full bg-bg-panel/50">
              <div class="p-3 border-b border-border flex items-center justify-between">
                <span class="text-xs font-semibold text-text-primary">巡检模板 ({{ templates.length }})</span>
                <Button variant="link" size="sm" class="h-auto px-1 py-0" @click="openTemplateModal(null)">
                  <Plus class="size-3.5" aria-hidden="true" />
                  新建模板
                </Button>
              </div>

              <div class="flex-1 overflow-y-auto divide-y divide-border/60 scrollbar-custom">
                <div
                  v-for="tpl in templates"
                  :key="tpl.id"
                  class="p-3.5 cursor-pointer transition-colors duration-150 hover:bg-bg-hover"
                  :class="{ 'bg-accent/10 border-l-4 border-l-accent': selectedTemplate?.id === tpl.id }"
                  @click="selectTemplate(tpl)"
                >
                  <div class="flex items-center justify-between mb-1 gap-2">
                    <span class="font-medium text-sm text-text-primary truncate">{{ tpl.name }}</span>
                    <Badge variant="outline" size="sm" class="capitalize text-[10px] shrink-0">
                      {{ tpl.category }}
                    </Badge>
                  </div>
                  <div class="text-xs text-text-muted line-clamp-1 mb-2">
                    {{ tpl.description || '无模板说明' }}
                  </div>
                  <div class="flex items-center justify-between text-[11px] text-text-muted">
                    <span class="font-mono">{{ tpl.vendor }}</span>
                    <div class="flex items-center gap-2">
                      <Button variant="link" size="sm" class="h-auto px-1 py-0 text-xs" @click.stop="openTemplateModal(tpl)">
                        编辑
                      </Button>
                      <Button
                        variant="link"
                        size="sm"
                        class="h-auto px-1 py-0 text-xs text-destructive hover:text-destructive/80"
                        @click.stop="handleDeleteTemplate(tpl)"
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                </div>

                <EmptyState
                  v-if="templates.length === 0"
                  title="暂无巡检模板"
                  description="点击上方「新建模板」创建巡检模板"
                />
              </div>
            </div>

            <!-- 右侧：当前模板项列表 -->
            <div class="flex-1 flex flex-col h-full min-w-0 bg-bg-panel p-4 space-y-3">
              <template v-if="selectedTemplate">
                <div class="flex items-center justify-between border-b border-border pb-3">
                  <div>
                    <h3 class="text-base font-bold text-text-primary">{{ selectedTemplate.name }} - 检查规则项</h3>
                    <p class="text-xs text-text-muted mt-0.5">
                      {{ selectedTemplate.description || '支持动态配置阈值与前置执行' }}
                    </p>
                  </div>
                  <Button variant="default" size="sm" @click="openItemModal(null)">
                    <Plus class="size-3.5" aria-hidden="true" />
                    添加检查项
                  </Button>
                </div>

                <!-- 检查项分组树（报表/展示分层，不影响检查项执行逻辑） -->
                <div class="shrink-0">
                  <InspectionGroupTree
                    :groups="templateGroups"
                    :item-codes="templateItemCodes"
                    @update:groups="templateGroups = $event"
                  />
                  <div class="flex items-center justify-between mt-1.5">
                    <span class="text-[11px] text-text-muted">
                      分组仅用于报表与展示分层，不改变检查项执行顺序；旧模板可保持为空（按扁平列表展示）。
                    </span>
                    <Button variant="default" size="sm" :loading="savingGroups" @click="saveTemplateGroups">
                      保存分组
                    </Button>
                  </div>
                </div>

                <div class="relative flex-1 min-h-0 overflow-auto border border-border rounded-lg scrollbar-custom">
                  <div
                    v-if="itemsLoading"
                    class="absolute inset-0 z-20 flex items-center justify-center bg-card/80"
                  >
                    <div class="flex items-center gap-2 text-xs text-text-muted">
                      <Loader2 class="size-4 animate-spin text-accent" aria-hidden="true" />
                      <span>正在加载模板检查项...</span>
                    </div>
                  </div>

                  <table v-if="templateItems.length > 0" class="w-full border-collapse text-left text-xs">
                    <thead class="sticky top-0 z-10 bg-bg-secondary text-text-secondary border-b border-border">
                      <tr>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[65px] text-center">启用</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[55px] text-center">权重</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[80px] text-center">前置采集</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap min-w-[160px]">检查项名称 / 编码</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[90px]">分类</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap min-w-[140px]">执行命令</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[105px]">判定方式</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[90px] text-center">默认严重度</th>
                        <th class="px-3 py-2.5 font-semibold whitespace-nowrap w-[110px] text-center sticky right-0 bg-bg-secondary">操作</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-border/60">
                      <tr
                        v-for="row in templateItems"
                        :key="row.id || row.code"
                        class="odd:bg-bg-panel even:bg-bg-secondary/25 hover:bg-bg-hover/70 transition-colors"
                      >
                        <td class="px-3 py-2.5 align-middle text-center">
                          <Switch
                            :model-value="row.enabled"
                            @update:model-value="(val) => handleToggleItem(row, Boolean(val))"
                          />
                        </td>
                        <td class="px-3 py-2.5 align-middle text-center font-mono text-text-secondary">
                          {{ row.order }}
                        </td>
                        <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap">
                          <Badge
                            v-if="row.isPreCollect"
                            variant="success"
                            size="sm"
                            class="text-[10px]"
                          >
                            前置项
                          </Badge>
                          <span v-else class="text-text-muted text-[11px]">-</span>
                        </td>
                        <td class="px-3 py-2.5 align-middle">
                          <div class="flex flex-col">
                            <span class="font-medium text-text-primary">{{ row.name }}</span>
                            <span class="font-mono text-[10px] text-text-muted">{{ row.code }}</span>
                          </div>
                        </td>
                        <td class="px-3 py-2.5 align-middle whitespace-nowrap">
                          <Badge variant="outline" size="sm" class="capitalize text-[11px]">
                            {{ formatCategory(row.category) }}
                          </Badge>
                        </td>
                        <td class="px-3 py-2.5 align-middle">
                          <code class="font-mono text-xs bg-bg-secondary px-1.5 py-0.5 rounded text-accent">
                            {{ row.commandKey }}
                          </code>
                        </td>
                        <td class="px-3 py-2.5 align-middle whitespace-nowrap">
                          <span class="text-xs font-mono text-text-secondary">{{ row.checkType }}</span>
                        </td>
                        <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap">
                          <Badge
                            :variant="getSeverityBadgeVariant(row.severity)"
                            size="sm"
                            class="capitalize text-[10px]"
                          >
                            {{ row.severity }}
                          </Badge>
                        </td>
                        <td class="px-3 py-2.5 align-middle text-center whitespace-nowrap sticky right-0 bg-inherit">
                          <div class="inline-flex items-center gap-2">
                            <Button variant="link" size="sm" class="h-auto px-1 py-0 text-xs" @click="openItemModal(row)">
                              编辑
                            </Button>
                            <Button
                              variant="link"
                              size="sm"
                              class="h-auto px-1 py-0 text-xs text-destructive hover:text-destructive/80"
                              @click="handleDeleteItem(row)"
                            >
                              删除
                            </Button>
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>

                  <EmptyState
                    v-else-if="!itemsLoading"
                    title="暂无检查项"
                    description="点击右上角「添加检查项」为当前模板配置规则"
                    class="h-full"
                  />
                </div>
              </template>
              <div v-else class="h-full flex items-center justify-center text-text-muted">
                请在左侧选择巡检模板
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 举证与指导建议抽屉 -->
    <Drawer
      v-model:open="evidenceDrawerVisible"
      title="巡检结果举证与处置建议"
      size="lg"
      body-class="flex flex-col overflow-hidden"
    >
      <div v-if="selectedResult" class="flex min-h-0 flex-1 flex-col gap-3.5 text-xs">
        <div class="shrink-0 space-y-2 rounded-lg border border-border bg-bg-secondary p-3">
          <div class="flex items-center justify-between">
            <span class="text-text-muted">设备 IP:</span>
            <span class="font-mono font-bold text-accent text-sm">{{ selectedResult.deviceIp }}</span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-text-muted">检查项目:</span>
            <span class="font-medium text-text-primary">{{ selectedResult.itemName }}</span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-text-muted">状态与等级:</span>
            <div class="flex items-center gap-1.5">
              <Badge :variant="getResultBadgeVariant(selectedResult.status)" size="sm" class="font-mono font-bold">
                {{ selectedResult.status }}
              </Badge>
              <Badge :variant="getSeverityBadgeVariant(selectedResult.severity)" size="sm" class="capitalize">
                {{ selectedResult.severity }}
              </Badge>
            </div>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-text-muted">实测采集值:</span>
            <span class="font-mono font-semibold text-text-primary">{{ selectedResult.actualValue || '-' }}</span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-text-muted">触发判定规则:</span>
            <span class="font-mono text-text-muted">{{ selectedResult.thresholdHit || '基准匹配' }}</span>
          </div>
        </div>

        <div v-if="selectedResult.problem" class="shrink-0 rounded border-l-4 border-destructive bg-destructive/10 p-3">
          <div class="font-semibold text-destructive mb-1">异常问题描述:</div>
          <div class="text-text-primary whitespace-pre-wrap">{{ selectedResult.problem }}</div>
        </div>

        <div v-if="selectedResult.advice" class="shrink-0 rounded border-l-4 border-accent bg-accent/10 p-3">
          <div class="font-semibold text-accent mb-1">专家修复建议 (eDesk Pro 知识库):</div>
          <div class="text-text-primary leading-relaxed whitespace-pre-wrap">{{ selectedResult.advice }}</div>
        </div>

        <div class="flex min-h-0 flex-1 flex-col">
          <div class="mb-2 flex shrink-0 items-center justify-between font-semibold text-text-primary">
            <span>关键举证输出 (Evidence Trace):</span>
            <span class="text-text-muted text-[11px] font-normal">共 {{ parsedEvidenceLines.length }} 行</span>
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 overflow-y-auto rounded-lg border border-border bg-terminal-bg p-3 font-mono text-[11px] leading-5 text-terminal-text">
            <div v-for="(line, idx) in parsedEvidenceLines" :key="idx" class="whitespace-pre hover:bg-bg-hover/40 px-1 rounded">
              <span class="text-text-muted mr-2 select-none">{{ idx + 1 }}.</span>
              <span>{{ line }}</span>
            </div>
            <div v-if="parsedEvidenceLines.length === 0" class="text-text-muted italic">
              无关联的上下文行或未触发异常
            </div>
          </div>
        </div>
      </div>
    </Drawer>

    <!-- 发起巡检弹窗 -->
    <Dialog
      v-model:open="launchModalVisible"
      title="发起设备巡检任务"
      size="lg"
      class="h-[84vh]"
      body-class="flex flex-col overflow-hidden"
    >
      <div class="flex min-h-0 flex-1 flex-col gap-3.5">
        <div class="shrink-0">
          <label class="block text-xs font-semibold text-text-primary mb-1.5">选择巡检模板</label>
          <Select
            :model-value="launchForm.templateId"
            placeholder="请选择巡检模板"
            :options="templateSelectOptions"
            @update:model-value="(val) => { launchForm.templateId = String(val) }"
          />
        </div>

        <div class="flex min-h-0 flex-1 flex-col">
          <div class="mb-1.5 flex shrink-0 items-center justify-between">
            <label class="text-xs font-semibold text-text-primary">
              选择巡检目标设备 (已选 {{ launchForm.deviceIps.length }} / {{ allDevices.length }})
            </label>
            <div class="flex items-center gap-2">
              <Button variant="link" size="sm" class="h-auto px-1 py-0 text-xs" @click="selectAllDevices">
                全选
              </Button>
              <Button variant="link" size="sm" class="h-auto px-1 py-0 text-xs text-text-muted" @click="launchForm.deviceIps = []">
                清空
              </Button>
            </div>
          </div>
          <div class="relative mb-2 shrink-0">
            <Search class="pointer-events-none absolute left-2.5 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              :model-value="deviceSearchInModal"
              placeholder="搜索设备 IP / 分组 / 款型..."
              size="sm"
              clearable
              class="pl-8"
              @update:model-value="(val) => { deviceSearchInModal = String(val) }"
            />
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 divide-y divide-border/50 overflow-y-auto rounded-lg border border-border p-2">
            <div
              v-for="dev in modalFilteredDevices"
              :key="dev.ip"
              class="py-1.5 px-2 flex items-center justify-between hover:bg-bg-hover rounded text-xs cursor-pointer"
              @click="toggleDeviceSelection(dev.ip)"
            >
              <div class="flex items-center gap-2.5">
                <Checkbox
                  :model-value="launchForm.deviceIps.includes(dev.ip)"
                  @click.stop
                  @update:model-value="() => toggleDeviceSelection(dev.ip)"
                />
                <span class="font-mono font-medium text-text-primary">{{ dev.ip }}</span>
                <span class="text-text-muted text-[11px]">{{ dev.model || dev.group || '-' }}</span>
              </div>
              <Badge variant="outline" size="sm" class="capitalize text-[10px]">
                {{ dev.vendor || '通用' }}
              </Badge>
            </div>
            <div v-if="modalFilteredDevices.length === 0" class="p-4 text-center text-text-muted text-xs">
              无匹配设备
            </div>
          </div>
        </div>

        <div class="shrink-0">
          <div class="flex items-center justify-between text-xs mb-1">
            <span class="font-semibold text-text-primary">执行并发数</span>
            <span class="font-mono text-accent font-bold">{{ launchForm.concurrency }}</span>
          </div>
          <input
            type="range"
            min="1"
            max="30"
            step="1"
            :value="launchForm.concurrency"
            aria-label="执行并发数"
            class="w-full accent-primary cursor-pointer"
            @input="launchForm.concurrency = Number(($event.target as HTMLInputElement).value)"
          />
        </div>
      </div>

      <template #footer>
        <Button variant="outline" @click="launchModalVisible = false">取消</Button>
        <Button
          variant="default"
          :loading="launching"
          :disabled="launchForm.deviceIps.length === 0"
          @click="handleLaunchInspection"
        >
          开始执行巡检
        </Button>
      </template>
    </Dialog>

    <!-- 模板编辑弹窗 -->
    <Dialog
      v-model:open="templateModalVisible"
      :title="editingTemplate.id ? '编辑巡检模板' : '新建巡检模板'"
      size="md"
    >
      <form class="space-y-3" @submit.prevent="handleSaveTemplate">
        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">
            模板名称 <span class="text-destructive">*</span>
          </label>
          <Input
            :model-value="editingTemplate.name"
            size="sm"
            placeholder="如：华为交换机日常深度巡检"
            @update:model-value="(val) => { editingTemplate.name = String(val) }"
          />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">适用厂商</label>
          <Select
            :model-value="editingTemplate.vendor"
            size="sm"
            :options="vendorOptions"
            @update:model-value="(val) => { editingTemplate.vendor = String(val) }"
          />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">分类</label>
          <Select
            :model-value="editingTemplate.category"
            size="sm"
            :options="templateCategoryOptions"
            @update:model-value="(val) => { editingTemplate.category = String(val) }"
          />
        </div>
        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">说明描述</label>
          <Textarea
            v-model="editingTemplate.description"
            :rows="2"
            placeholder="模板适用范围与用途说明"
          />
        </div>
      </form>
      <template #footer>
        <Button variant="outline" @click="templateModalVisible = false">取消</Button>
        <Button variant="default" @click="handleSaveTemplate">保存</Button>
      </template>
    </Dialog>

    <!-- 检查项编辑弹窗 -->
    <Dialog
      v-model:open="itemModalVisible"
      :title="editingItem.id ? '编辑巡检检查项' : '添加巡检检查项'"
      size="lg"
    >
      <form class="space-y-3" @submit.prevent="handleSaveItem">
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">
              项目编码 (Code) <span class="text-destructive">*</span>
            </label>
            <Input
              :model-value="editingItem.code"
              size="sm"
              placeholder="如: CHECK_CPU_USAGE"
              @update:model-value="(val) => { editingItem.code = String(val) }"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">
              项目名称 <span class="text-destructive">*</span>
            </label>
            <Input
              :model-value="editingItem.name"
              size="sm"
              placeholder="如: CPU利用率检查"
              @update:model-value="(val) => { editingItem.name = String(val) }"
            />
          </div>
        </div>

        <div class="grid grid-cols-3 gap-3">
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">分类</label>
            <Select
              :model-value="editingItem.category"
              size="sm"
              :options="itemCategoryOptions"
              @update:model-value="(val) => { editingItem.category = String(val) }"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">判定方式</label>
            <Select
              :model-value="editingItem.checkType"
              size="sm"
              :options="checkTypeOptions"
              @update:model-value="(val) => { editingItem.checkType = String(val) }"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">默认严重度</label>
            <Select
              :model-value="editingItem.severity"
              size="sm"
              :options="itemSeverityOptions"
              @update:model-value="(val) => { editingItem.severity = String(val) }"
            />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">
              执行 CLI 命令 <span class="text-destructive">*</span>
            </label>
            <Input
              :model-value="editingItem.commandKey"
              size="sm"
              placeholder="如: display cpu-usage"
              @update:model-value="(val) => { editingItem.commandKey = String(val) }"
            />
          </div>
          <div class="space-y-1">
            <label class="block text-xs font-semibold text-text-primary">判定字段 (Field)</label>
            <Input
              :model-value="editingItem.field"
              size="sm"
              placeholder="如: cpu_usage / status"
              @update:model-value="(val) => { editingItem.field = String(val) }"
            />
          </div>
        </div>

        <div class="flex items-center gap-6 p-2.5 bg-bg-secondary rounded border border-border">
          <div class="flex items-center gap-2">
            <Switch v-model="editingItem.isPreCollect" />
            <span class="text-xs font-semibold text-text-primary">前置优先采集 (IsPreCollect)</span>
          </div>
          <span class="text-[11px] text-text-muted">优先执行并进入会话缓存，避免重复发命令</span>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">阈值配置 JSON (Thresholds)</label>
          <Textarea
            v-model="editingItem.thresholdsJson"
            :rows="2"
            placeholder='[{"name":"cpu_max","rangeType":"bound","maxValue":"80","unit":"%"}]'
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">异常默认描述 (Problem)</label>
          <Input
            :model-value="editingItem.problem"
            size="sm"
            placeholder="如: 设备当前 CPU 负载超过安全阈值"
            @update:model-value="(val) => { editingItem.problem = String(val) }"
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-semibold text-text-primary">
            专家处置建议 (Advice - 来源于 eDesk Pro 知识库)
          </label>
          <Textarea
            v-model="editingItem.advice"
            :rows="2"
            placeholder="指导运维人员排查具体进程与降载动作"
          />
        </div>
      </form>
      <template #footer>
        <Button variant="outline" @click="itemModalVisible = false">取消</Button>
        <Button variant="default" @click="handleSaveItem">保存</Button>
      </template>
    </Dialog>

    <!-- 删除确认弹窗 -->
    <ConfirmDialog
      v-model:open="confirmDialog.open"
      :title="confirmDialog.title"
      :message="confirmDialog.message"
      :confirm-text="confirmDialog.confirmText"
      cancel-text="取消"
      variant="destructive"
      :loading="confirmDialog.loading"
      @confirm="executeConfirmAction"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { createModuleLogger } from '@/utils/logger'
import { isLoggedError } from '@/shared/api/invoke'

const log = createModuleLogger('Inspection')
import {
  Play,
  RefreshCw,
  Download,
  Search,
  Plus,
  ChevronDown,
  Loader2,
} from '@lucide/vue'
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Drawer,
  EmptyState,
  Input,
  Select,
  Switch,
  Textarea,
  PageHeader,
} from '@/shared/components/ui'
import { toast } from '@/shared/composables/useToast'
import { InspectionTemplate, InspectionItem } from '@/bindings/github.com/NetWeaverGo/core/internal/models/models'
import {
  InspectionAPI,
  type InspectionResult,
  type InspectionGroup,
  type InspectionSummaryVO,
  type TaskRun,
} from '@/services/inspectionApi'
import { DeviceAPI, type DeviceAsset } from '@/services/api'
import InspectionGroupTree from '@/components/inspection/InspectionGroupTree.vue'

const route = useRoute()

// 静态下拉选项
const statusFilterOptions = [
  { label: '全部状态', value: '' },
  { label: '通过 (PASS)', value: 'TEST_PASS' },
  { label: '失败 (FAIL)', value: 'TEST_FAIL' },
  { label: '告警 (WARNING)', value: 'TEST_WARNING' },
  { label: '异常 (EXCEPT)', value: 'TEST_EXCEPT' },
]

const severityFilterOptions = [
  { label: '全部严重度', value: '' },
  { label: 'Blocker (致命)', value: 'blocker' },
  { label: 'Major (严重)', value: 'major' },
  { label: 'Minor (一般)', value: 'minor' },
  { label: 'Info (提示)', value: 'info' },
]

const categoryFilterOptions = [
  { label: '全部分类', value: '' },
  { label: '系统基础', value: 'system' },
  { label: '运行环境', value: 'environment' },
  { label: '性能负载', value: 'performance' },
  { label: '接口链路', value: 'interface' },
  { label: '路由协议', value: 'routing' },
  { label: '安全合规', value: 'security' },
]

const vendorOptions = [
  { label: 'Huawei (华为)', value: 'huawei' },
  { label: 'H3C (华三)', value: 'h3c' },
  { label: 'Cisco (思科)', value: 'cisco' },
  { label: '通用', value: 'general' },
]

const templateCategoryOptions = [
  { label: '数据中心 (CE)', value: 'ce' },
  { label: '园区接入/汇聚 (S)', value: 's' },
  { label: '路由器/网关 (AR)', value: 'ar' },
  { label: '防火墙 (FW)', value: 'fw' },
  { label: '通用日常 (General)', value: 'general' },
]

const itemCategoryOptions = [
  { label: '系统基础', value: 'system' },
  { label: '运行环境', value: 'environment' },
  { label: '性能负载', value: 'performance' },
  { label: '接口链路', value: 'interface' },
  { label: '路由协议', value: 'routing' },
  { label: '安全合规', value: 'security' },
]

const checkTypeOptions = [
  { label: '外置阈值 (threshold)', value: 'threshold' },
  { label: '必须包含 (must_contain)', value: 'must_contain' },
  { label: '不可包含 (must_not_contain)', value: 'must_not_contain' },
  { label: '正则匹配 (regex)', value: 'regex' },
  { label: '等于合格 (equals)', value: 'equals' },
]

const itemSeverityOptions = [
  { label: 'Blocker', value: 'blocker' },
  { label: 'Major', value: 'major' },
  { label: 'Minor', value: 'minor' },
  { label: 'Info', value: 'info' },
]

// 状态控制
const activeTab = ref<'matrix' | 'templates'>('matrix')
const loading = ref(false)
const itemsLoading = ref(false)
const launching = ref(false)
const launchModalVisible = ref(false)
const templateModalVisible = ref(false)
const itemModalVisible = ref(false)
const evidenceDrawerVisible = ref(false)

const confirmDialog = reactive<{
  open: boolean
  title: string
  message: string
  confirmText: string
  loading: boolean
  onConfirm: (() => Promise<void>) | null
}>({
  open: false,
  title: '删除确认',
  message: '',
  confirmText: '删除',
  loading: false,
  onConfirm: null,
})

// 数据源
const recentRuns = ref<TaskRun[]>([])
const selectedRunID = ref('')
const summary = reactive<InspectionSummaryVO>({
  totalDevices: 0,
  passDevices: 0,
  failDevices: 0,
  warnDevices: 0,
  exceptDevices: 0,
  totalItems: 0,
  passItems: 0,
  failItems: 0,
  warnItems: 0,
  exceptItems: 0,
  ignoreItems: 0,
  manualItems: 0,
  untestItems: 0,
  unaccordItems: 0,
  blockerCount: 0,
  majorCount: 0,
  minorCount: 0,
  infoCount: 0,
})
const allResults = ref<InspectionResult[]>([])
const templates = ref<InspectionTemplate[]>([])
const selectedTemplate = ref<InspectionTemplate | null>(null)
const templateItems = ref<InspectionItem[]>([])
// 分组树（方案 §5.3 / §8.2 P4-1）：仅用于报表与展示分层，不改变检查项执行逻辑
const templateGroups = ref<InspectionGroup[]>([])
const savingGroups = ref(false)
// 当前模板可用检查项编码（供分组归属选择）
const templateItemCodes = computed(() => templateItems.value.map((item) => item.code))
const selectedResult = ref<InspectionResult | null>(null)
const allDevices = ref<DeviceAsset[]>([])

// 动态下拉选项
const runOptions = computed(() => [
  { label: '全局最新巡检结果', value: '' },
  ...recentRuns.value.map((run) => ({
    label: `${run.name} (${formatTime(run.createdAt)})`,
    value: run.id,
  })),
])

const templateSelectOptions = computed(() =>
  templates.value.map((tpl) => ({
    label: `${tpl.name} (${tpl.vendor} · ${tpl.category})`,
    value: tpl.id,
  }))
)

// 搜索与过滤
const searchFilter = reactive({
  deviceIP: '',
  status: '',
  severity: '',
  category: '',
  keyword: '',
})

// 弹窗表单数据
const deviceSearchInModal = ref('')
const launchForm = reactive({
  templateId: 'tpl-huawei-general',
  deviceIps: [] as string[],
  concurrency: 10,
})

const editingTemplate = reactive({
  id: '',
  name: '',
  vendor: 'huawei',
  category: 'general',
  description: '',
  enabled: true,
  groups: undefined as InspectionGroup[] | undefined,
  createdAt: '',
  updatedAt: '',
})

const editingItem = reactive({
  id: 0,
  templateId: '',
  code: '',
  name: '',
  category: 'system',
  commandKey: '',
  isPreCollect: false,
  checkType: 'threshold',
  field: '',
  thresholdsJson: '[]',
  description: '',
  severity: 'major',
  order: 0,
  enabled: true,
  problem: '',
  advice: '',
  createdAt: '',
  updatedAt: '',
})

// 计算属性
const filteredResults = computed(() => {
  return allResults.value.filter((r) => {
    if (searchFilter.category && r.category !== searchFilter.category) {
      return false
    }
    if (searchFilter.keyword) {
      const kw = searchFilter.keyword.toLowerCase()
      const matchName = r.itemName?.toLowerCase().includes(kw)
      const matchCode = r.itemCode?.toLowerCase().includes(kw)
      const matchAdvice = r.advice?.toLowerCase().includes(kw)
      const matchProblem = r.problem?.toLowerCase().includes(kw)
      if (!matchName && !matchCode && !matchAdvice && !matchProblem) {
        return false
      }
    }
    return true
  })
})

const modalFilteredDevices = computed(() => {
  if (!deviceSearchInModal.value) return allDevices.value
  const q = deviceSearchInModal.value.toLowerCase()
  return allDevices.value.filter(
    (d) =>
      d.ip.toLowerCase().includes(q) ||
      d.model?.toLowerCase().includes(q) ||
      d.group?.toLowerCase().includes(q) ||
      d.vendor?.toLowerCase().includes(q)
  )
})

const parsedEvidenceLines = computed(() => {
  if (!selectedResult.value?.evidenceJson) return []
  try {
    const lines = JSON.parse(selectedResult.value.evidenceJson)
    return Array.isArray(lines) ? lines : []
  } catch {
    return [selectedResult.value.evidenceJson]
  }
})

// 初始化与加载方法
onMounted(async () => {
  await Promise.all([
    loadRecentRuns(),
    loadTemplates(),
    loadDevices(),
  ])

  // 支持路由 query 参数自动填充
  const queryIP = route.query.ip as string
  if (queryIP) {
    searchFilter.deviceIP = queryIP
    launchForm.deviceIps = [queryIP]
  }

  // 默认选中最新运行记录，避免无选择时混淆历史批次
  if (recentRuns.value.length > 0 && !selectedRunID.value && recentRuns.value[0]) {
    selectedRunID.value = recentRuns.value[0].id
  }

  await loadResults()
  await loadSummary()
})

async function loadRecentRuns() {
  try {
    recentRuns.value = await InspectionAPI.listRecentRuns(20)
  } catch (err) {
    if (!isLoggedError(err)) log.error('加载最近巡检运行记录失败', err)
    toast.error('加载最近巡检运行记录失败')
  }
}

let launchRefreshTimer: ReturnType<typeof setTimeout> | null = null

onUnmounted(() => {
  if (launchRefreshTimer !== null) {
    clearTimeout(launchRefreshTimer)
    launchRefreshTimer = null
  }
})

async function loadTemplates() {
  try {
    templates.value = await InspectionAPI.listTemplates()
    if (selectedTemplate.value) {
      const updated = templates.value.find((t) => t.id === selectedTemplate.value?.id)
      if (updated) {
        selectedTemplate.value = updated
        templateGroups.value = updated.groups ? [...updated.groups] : []
      }
    } else if (templates.value[0]) {
      selectTemplate(templates.value[0])
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error('加载巡检模板失败', err)
    toast.error('加载巡检模板失败')
  }
}

async function loadDevices() {
  try {
    allDevices.value = await DeviceAPI.listDevices()
  } catch (err) {
    if (!isLoggedError(err)) log.error('加载设备列表失败', err)
    toast.error('加载设备列表失败')
  }
}

async function loadResults() {
  loading.value = true
  try {
    allResults.value = await InspectionAPI.getResults(
      selectedRunID.value,
      searchFilter.deviceIP,
      searchFilter.status,
      searchFilter.severity
    )
  } catch (err) {
    if (!isLoggedError(err)) log.error('查询巡检结果明细失败', err)
    toast.error('查询巡检结果明细失败')
  } finally {
    loading.value = false
  }
}

async function loadSummary() {
  try {
    const res = await InspectionAPI.getSummary(selectedRunID.value)
    if (res) {
      Object.assign(summary, res)
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error('获取巡检汇总指标失败', err)
  }
}

function handleRunSelect(val: string | number) {
  selectedRunID.value = String(val)
  loadResults()
  loadSummary()
}

function switchTab(tabName: 'matrix' | 'templates') {
  activeTab.value = tabName
  if (tabName === 'templates' && selectedTemplate.value) {
    loadTemplateItems(selectedTemplate.value.id)
  }
}

function handleDeviceIPUpdate(val: string | number) {
  const prev = searchFilter.deviceIP
  const next = String(val)
  searchFilter.deviceIP = next
  if (next === '' && prev !== '') {
    loadResults()
  }
}

function handleStatusFilterChange(val: string | number) {
  searchFilter.status = String(val)
  loadResults()
}

function handleSeverityFilterChange(val: string | number) {
  searchFilter.severity = String(val)
  loadResults()
}

function handleCategoryFilterChange(val: string | number) {
  searchFilter.category = String(val)
}

function handleKeywordUpdate(val: string | number) {
  searchFilter.keyword = String(val)
}

function handleRefreshAll() {
  loadRecentRuns()
  loadResults()
  loadSummary()
  if (selectedTemplate.value) {
    loadTemplateItems(selectedTemplate.value.id)
  }
}

// 模板与项管理
function selectTemplate(tpl: InspectionTemplate) {
  selectedTemplate.value = tpl
  templateGroups.value = tpl.groups ? [...tpl.groups] : []
  loadTemplateItems(tpl.id)
}

// 保存分组树（整树提交，落 inspection_templates.groups JSON 列）
async function saveTemplateGroups() {
  if (!selectedTemplate.value) return
  savingGroups.value = true
  try {
    await InspectionAPI.saveTemplate({
      ...selectedTemplate.value,
      groups: templateGroups.value,
    } as InspectionTemplate)
    selectedTemplate.value.groups = templateGroups.value
    toast.success('分组树已保存')
  } catch (err) {
    if (!isLoggedError(err)) log.error('保存分组失败', err)
    toast.error(`保存分组失败: ${err}`)
  } finally {
    savingGroups.value = false
  }
}

async function loadTemplateItems(templateId: string) {
  itemsLoading.value = true
  try {
    templateItems.value = await InspectionAPI.listItems(templateId)
  } catch (err) {
    if (!isLoggedError(err)) log.error(`加载模板项失败: templateId=${templateId}`, err)
    toast.error('加载模板项失败')
  } finally {
    itemsLoading.value = false
  }
}

function openTemplateModal(tpl: InspectionTemplate | null) {
  editingTemplate.id = ''
  editingTemplate.name = ''
  editingTemplate.vendor = 'huawei'
  editingTemplate.category = 'general'
  editingTemplate.description = ''
  editingTemplate.enabled = true
  editingTemplate.groups = undefined
  editingTemplate.createdAt = ''
  editingTemplate.updatedAt = ''
  if (tpl) {
    Object.assign(editingTemplate, tpl)
  }
  templateModalVisible.value = true
}

async function handleSaveTemplate() {
  if (!editingTemplate.name) {
    toast.warning('请输入模板名称')
    return
  }
  try {
    await InspectionAPI.saveTemplate(
      new InspectionTemplate({
        ...editingTemplate,
        createdAt: editingTemplate.createdAt || '0001-01-01T00:00:00.000Z',
        updatedAt: editingTemplate.updatedAt || '0001-01-01T00:00:00.000Z',
      })
    )
    toast.success('模板保存成功')
    templateModalVisible.value = false
    await loadTemplates()
  } catch (err) {
    if (!isLoggedError(err)) log.error('保存巡检模板失败', err)
    toast.error(`保存失败: ${err}`)
  }
}

function handleDeleteTemplate(tpl: InspectionTemplate) {
  confirmDialog.title = '删除确认'
  confirmDialog.message = `确定要删除模板 [${tpl.name}] 及其关联项吗？`
  confirmDialog.confirmText = '删除'
  confirmDialog.onConfirm = async () => {
    try {
      await InspectionAPI.deleteTemplate(tpl.id)
      toast.success('模板已删除')
      if (selectedTemplate.value?.id === tpl.id) {
        selectedTemplate.value = null
        templateItems.value = []
      }
      await loadTemplates()
    } catch (err) {
      if (!isLoggedError(err)) log.error(`删除巡检模板失败: id=${tpl.id}`, err)
      toast.error(`删除失败: ${err}`)
    }
  }
  confirmDialog.open = true
}

function openItemModal(item: InspectionItem | null) {
  if (item) {
    Object.assign(editingItem, item)
  } else {
    editingItem.id = 0
    editingItem.templateId = selectedTemplate.value?.id || 'tpl-huawei-general'
    editingItem.code = ''
    editingItem.name = ''
    editingItem.category = 'system'
    editingItem.commandKey = ''
    editingItem.isPreCollect = false
    editingItem.checkType = 'threshold'
    editingItem.field = ''
    editingItem.thresholdsJson = '[]'
    editingItem.description = ''
    editingItem.severity = 'major'
    editingItem.order = (templateItems.value.length + 1) * 10
    editingItem.enabled = true
    editingItem.problem = ''
    editingItem.advice = ''
    editingItem.createdAt = ''
    editingItem.updatedAt = ''
  }
  itemModalVisible.value = true
}

async function handleSaveItem() {
  if (!editingItem.name || !editingItem.code || !editingItem.commandKey) {
    toast.warning('名称、编码和命令均必填')
    return
  }
  try {
    await InspectionAPI.saveItem(
      new InspectionItem({
        ...editingItem,
        createdAt: editingItem.createdAt || '0001-01-01T00:00:00.000Z',
        updatedAt: editingItem.updatedAt || '0001-01-01T00:00:00.000Z',
      })
    )
    toast.success('检查项保存成功')
    itemModalVisible.value = false
    if (selectedTemplate.value) {
      await loadTemplateItems(selectedTemplate.value.id)
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error('保存巡检检查项失败', err)
    toast.error(`保存检查项失败: ${err}`)
  }
}

function handleDeleteItem(item: InspectionItem) {
  confirmDialog.title = '删除确认'
  confirmDialog.message = `确定要删除检查项 [${item.name}] 吗？`
  confirmDialog.confirmText = '删除'
  confirmDialog.onConfirm = async () => {
    try {
      await InspectionAPI.deleteItem(item.id)
      toast.success('已删除检查项')
      if (selectedTemplate.value) {
        await loadTemplateItems(selectedTemplate.value.id)
      }
    } catch (err) {
      if (!isLoggedError(err)) log.error(`删除巡检检查项失败: id=${item.id}`, err)
      toast.error(`删除失败: ${err}`)
    }
  }
  confirmDialog.open = true
}

async function executeConfirmAction() {
  if (!confirmDialog.onConfirm) return
  confirmDialog.loading = true
  try {
    await confirmDialog.onConfirm()
  } finally {
    confirmDialog.loading = false
    confirmDialog.open = false
    confirmDialog.onConfirm = null
  }
}

async function handleToggleItem(item: InspectionItem, enabled: boolean) {
  const prev = item.enabled
  item.enabled = enabled
  try {
    await InspectionAPI.toggleItemEnabled(item.id, enabled)
    toast.success(`检查项 [${item.name}] 已${enabled ? '启用' : '禁用'}`)
  } catch (err) {
    item.enabled = prev
    if (!isLoggedError(err)) log.error(`切换检查项启用状态失败: id=${item.id}, enabled=${enabled}`, err)
    toast.error(`切换状态失败: ${err}`)
  }
}

// 举证抽屉
function openEvidenceDrawer(row: InspectionResult) {
  selectedResult.value = row
  evidenceDrawerVisible.value = true
}

// 巡检发起向导
function openLaunchModal() {
  if (selectedTemplate.value) {
    launchForm.templateId = selectedTemplate.value.id
  }
  launchModalVisible.value = true
}

function toggleDeviceSelection(ip: string) {
  const idx = launchForm.deviceIps.indexOf(ip)
  if (idx >= 0) {
    launchForm.deviceIps.splice(idx, 1)
  } else {
    launchForm.deviceIps.push(ip)
  }
}

function selectAllDevices() {
  launchForm.deviceIps = allDevices.value.map((d) => d.ip)
}

async function handleLaunchInspection() {
  if (launchForm.deviceIps.length === 0) {
    toast.warning('请至少选择一台设备')
    return
  }
  launching.value = true
  try {
    const runID = await InspectionAPI.triggerInspection(
      launchForm.templateId,
      launchForm.deviceIps,
      launchForm.concurrency
    )
    log.info(`巡检任务已启动: runId=${runID}, templateId=${launchForm.templateId}, devices=${launchForm.deviceIps.length}, concurrency=${launchForm.concurrency}`)
    toast.success(`巡检任务已启动 (RunID: ${runID})`)
    launchModalVisible.value = false
    selectedRunID.value = runID
    activeTab.value = 'matrix'
    await loadRecentRuns()
    if (launchRefreshTimer !== null) {
      clearTimeout(launchRefreshTimer)
    }
    launchRefreshTimer = setTimeout(() => {
      launchRefreshTimer = null
      loadResults()
      loadSummary()
    }, 1500)
  } catch (err) {
    if (!isLoggedError(err)) log.error('启动巡检失败', err)
    toast.error(`启动巡检失败: ${err}`)
  } finally {
    launching.value = false
  }
}

// 报告导出（命令格式：<csv|json>:<zh|en>）
async function handleExportCommand(cmd: string) {
  const [kind, lang] = cmd.split(':')
  const locale = lang === 'en' ? 'en-US' : ''
  const suffix = lang === 'en' ? '-en' : ''
  const dateTag = new Date().toISOString().slice(0, 10)
  try {
    if (kind === 'csv') {
      const csvData = await InspectionAPI.exportCSVWithLocale(selectedRunID.value, locale)
      downloadFile(csvData, `inspection-report-${dateTag}${suffix}.csv`, 'text/csv;charset=utf-8')
      log.info(`导出巡检 CSV 报告: runId=${selectedRunID.value || 'latest'}, locale=${locale || 'zh-CN'}`)
      toast.success(locale ? 'Exported CSV report successfully' : '已成功导出 CSV 巡检报告')
    } else if (kind === 'json') {
      const jsonData = await InspectionAPI.exportJSONWithLocale(selectedRunID.value, locale)
      downloadFile(jsonData, `inspection-report-${dateTag}${suffix}.json`, 'application/json')
      log.info(`导出巡检 JSON 报告: runId=${selectedRunID.value || 'latest'}, locale=${locale || 'zh-CN'}`)
      toast.success(locale ? 'Exported JSON report successfully' : '已成功导出 JSON 巡检报告')
    }
  } catch (err) {
    if (!isLoggedError(err)) log.error(`导出巡检报告失败: kind=${kind}`, err)
    toast.error(`导出失败: ${err}`)
  }
}

function downloadFile(content: string, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// 格式化辅助函数
function formatTime(t: string | Date | number | null | undefined): string {
  if (!t) return '-'
  try {
    const d = new Date(t)
    return d.toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(t)
  }
}

function formatCategory(cat: string): string {
  const map: Record<string, string> = {
    system: '系统基础',
    environment: '运行环境',
    performance: '性能负载',
    interface: '接口链路',
    routing: '路由协议',
    security: '安全合规',
  }
  return map[cat] || cat || '常规'
}

function getResultBadgeVariant(status: string): 'success' | 'destructive' | 'warning' | 'info' {
  switch (status) {
    case 'TEST_PASS':
      return 'success'
    case 'TEST_FAIL':
      return 'destructive'
    case 'TEST_WARNING':
      return 'warning'
    default:
      return 'info'
  }
}

function getSeverityBadgeVariant(sev: string): 'destructive' | 'warning' | 'info' | 'secondary' {
  switch (sev) {
    case 'blocker':
      return 'destructive'
    case 'major':
      return 'warning'
    case 'minor':
      return 'info'
    default:
      return 'secondary'
  }
}
</script>
