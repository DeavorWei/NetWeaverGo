<template>
  <div class="animate-slide-in flex h-full flex-col gap-4">
    <PageHeader
      title="硬件清单"
      description="电子标签层级解析、框板卡视图与 BOM 批次隐患预警"
    >
      <template #actions>
        <Button variant="default" @click="openCollectModal">
          <Play class="size-4" aria-hidden="true" />
          新建采集任务
        </Button>
        <Button variant="outline" @click="showHistoryDrawer = true">
          <History class="size-4" aria-hidden="true" />
          采集历史
        </Button>
        <Button variant="outline" :loading="loading" @click="handleRefreshAll">
          <RefreshCw v-if="!loading" class="size-4" aria-hidden="true" />
          刷新
        </Button>
      </template>
    </PageHeader>

    <!-- 核心标签页切换 -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card">
      <div class="flex h-full flex-col">
        <div role="tablist" aria-label="硬件清单视图" class="flex shrink-0 items-center gap-5 border-b border-border px-5">
          <button
            id="hardware-tree-tab"
            type="button"
            role="tab"
            aria-controls="hardware-tree-panel"
            :aria-selected="activeTab === 'tree'"
            class="-mb-px border-b-2 px-0.5 py-2.5 text-[13px] font-medium transition-colors"
            :class="activeTab === 'tree' ? 'border-accent text-foreground' : 'border-transparent text-text-secondary hover:text-foreground'"
            @click="handleTabChange('tree')"
          >硬件拓扑树</button>
          <button
            id="hardware-alerts-tab"
            type="button"
            role="tab"
            aria-controls="hardware-alerts-panel"
            :aria-selected="activeTab === 'alerts'"
            class="-mb-px border-b-2 px-0.5 py-2.5 text-[13px] font-medium transition-colors"
            :class="activeTab === 'alerts' ? 'border-accent text-foreground' : 'border-transparent text-text-secondary hover:text-foreground'"
            @click="handleTabChange('alerts')"
          >BOM 批次预警矩阵</button>
          <button
            id="hardware-watchlist-tab"
            type="button"
            role="tab"
            aria-controls="hardware-watchlist-panel"
            :aria-selected="activeTab === 'watchlist'"
            class="-mb-px border-b-2 px-0.5 py-2.5 text-[13px] font-medium transition-colors"
            :class="activeTab === 'watchlist' ? 'border-accent text-foreground' : 'border-transparent text-text-secondary hover:text-foreground'"
            @click="handleTabChange('watchlist')"
          >BOM 观察清单维护</button>
        </div>

        <!-- 标签页 1: 硬件拓扑树 -->
        <div
          v-show="activeTab === 'tree'"
          id="hardware-tree-panel"
          role="tabpanel"
          aria-labelledby="hardware-tree-tab"
          class="flex-1 min-h-0"
        >
          <div class="h-full flex divide-x divide-border">
            <!-- 左侧：设备列表 -->
            <div class="w-80 flex flex-col h-full bg-bg-panel/50">
              <div class="p-3 border-b border-border space-y-2">
                <div class="relative">
                  <Search class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none z-10" />
                  <Input
                    :model-value="deviceSearchQuery"
                    type="search"
                    clearable
                    placeholder="搜索 IP / 厂商 / 款型..."
                    class="pl-9"
                    @update:model-value="deviceSearchQuery = String($event)"
                  />
                </div>
                <div class="flex items-center justify-between text-xs text-text-muted px-1">
                  <span>设备 ({{ filteredDevices.length }})</span>
                  <span>{{ collectedDeviceCount }} 台已采集</span>
                </div>
              </div>

              <!-- 设备列表滚动区 -->
              <div class="flex-1 overflow-y-auto divide-y divide-border/60 scrollbar-custom">
                <div
                  v-for="dev in filteredDevices"
                  :key="dev.ip"
                  class="border-l-2 p-3 cursor-pointer transition-colors duration-150 hover:bg-bg-hover/60"
                  :class="selectedDeviceIP === dev.ip ? 'border-l-accent bg-accent-bg' : 'border-l-transparent'"
                  @click="selectDevice(dev.ip)"
                >
                  <div class="flex items-center justify-between mb-1.5">
                    <span class="font-mono text-sm font-semibold text-text-primary">{{ dev.ip }}</span>
                    <Badge
                      :variant="dev.hasCeasData ? 'success' : 'secondary'"
                      size="sm"
                      class="text-[11px]"
                    >
                      {{ dev.hasCeasData ? `${dev.nodeCount} 节点` : '未采集' }}
                    </Badge>
                  </div>
                  <div class="flex items-center justify-between text-xs text-text-muted">
                    <div class="flex items-center gap-1.5">
                      <span class="capitalize font-medium">{{ dev.vendor || '通用' }}</span>
                      <span v-if="dev.model" class="text-text-secondary">· {{ dev.model }}</span>
                    </div>
                    <Badge
                      v-if="dev.alertCount > 0"
                      variant="destructive"
                      size="sm"
                      class="font-mono text-[10px] px-1.5 py-0 h-4 bg-destructive text-destructive-foreground border-destructive"
                    >
                      {{ dev.alertCount }} 预警
                    </Badge>
                  </div>
                </div>

                <div v-if="filteredDevices.length === 0" class="p-8 text-center text-text-muted text-xs">
                  未匹配到相关设备
                </div>
              </div>
            </div>

            <!-- 右侧：硬件树拓扑与详情 -->
            <div class="flex-1 flex flex-col h-full min-w-0 bg-bg-panel">
              <template v-if="selectedDevice">
                <!-- 设备基本信息卡片条 -->
                <div class="p-4 border-b border-border bg-bg-panel flex items-center justify-between flex-wrap gap-3">
                  <div class="flex items-center gap-6">
                    <div>
                      <div class="text-xs text-text-muted">设备 IP</div>
                      <div class="font-mono font-bold text-accent text-base">{{ selectedDevice.ip }}</div>
                    </div>
                    <div>
                      <div class="text-xs text-text-muted">设备款型 / 系列</div>
                      <div class="text-sm font-medium text-text-primary">
                        {{ selectedDevice.model || '-' }}
                        <span v-if="selectedDevice.modelSeries" class="text-xs text-text-muted">({{ selectedDevice.modelSeries }})</span>
                      </div>
                    </div>
                    <div>
                      <div class="text-xs text-text-muted">主机序列号 (ESN)</div>
                      <div class="font-mono text-sm text-text-secondary flex items-center gap-1">
                        {{ currentTree?.chassisEsn || selectedDevice.esn || '-' }}
                        <Button
                          v-if="currentTree?.chassisEsn || selectedDevice.esn"
                          variant="ghost"
                          size="sm"
                          @click="copyText(currentTree?.chassisEsn || selectedDevice.esn)"
                          title="复制序列号"
                          aria-label="复制序列号"
                        >
                          <Copy class="w-3.5 h-3.5 text-accent" />
                        </Button>
                      </div>
                    </div>
                    <div>
                      <div class="text-xs text-text-muted">硬件节点总数</div>
                      <div class="font-mono text-sm font-semibold text-text-primary">{{ currentTree?.totalNodes || 0 }}</div>
                    </div>
                    <div v-if="selectedDevice.alertCount > 0">
                      <div class="text-xs text-text-muted">BOM 预警数</div>
                      <div class="font-mono text-sm font-bold text-destructive">{{ selectedDevice.alertCount }} 处隐患</div>
                    </div>
                  </div>

                  <div class="flex items-center gap-2">
                    <Button variant="secondary" size="sm" @click="exportCurrentDeviceCSV" :disabled="!currentTree?.totalNodes">
                      <Download class="w-4 h-4" />
                      导出硬件清单 CSV
                    </Button>
                    <Button size="sm" variant="default" @click="triggerSingleCollect(selectedDevice.ip)">
                      <Play class="w-4 h-4" />
                      重新采集
                    </Button>
                  </div>
                </div>

                <!-- 树与详情分栏（只要设备已采集 CEAS 数据，工具栏始终保持可见，避免 onlyWatchlist 过滤为空时陷入死胡同） -->
                <div v-if="selectedDevice.hasCeasData || (currentTree && currentTree.roots && currentTree.roots.length > 0)" class="flex-1 flex min-h-0 divide-x divide-border">
                  <!-- 树组件区域 -->
                  <div class="w-1/2 p-4 flex flex-col h-full overflow-hidden">
                    <div class="mb-3 flex items-center gap-3">
                      <div class="relative flex-1 min-w-0">
                        <Search class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted pointer-events-none z-10" />
                        <Input
                          :model-value="treeFilterText"
                          type="search"
                          clearable
                          placeholder="过滤节点 (名称 / BOM / 槽位 / 端口)..."
                          class="pl-9"
                          @update:model-value="treeFilterText = String($event)"
                        />
                      </div>
                      <div class="flex items-center gap-1.5 flex-shrink-0" title="仅显示命中 BOM 观察清单的物料及其祖先路径">
                        <Switch v-model="onlyWatchlist" aria-label="仅看 BOM 预警物料" />
                        <span class="text-xs text-text-muted whitespace-nowrap">仅看 BOM 预警物料</span>
                      </div>
                    </div>
                    <div v-if="currentTree && currentTree.roots && currentTree.roots.length > 0" class="flex-1 overflow-auto scrollbar-custom border border-border/70 rounded-lg p-2 bg-bg-panel/40">
                      <div role="tree" aria-label="设备硬件拓扑">
                        <div
                          v-for="{ data, depth, hasChildren } in visibleTreeNodes"
                          :key="data.id"
                          role="treeitem"
                          :aria-level="depth + 1"
                          :aria-selected="selectedNode?.id === data.id"
                          :aria-expanded="hasChildren ? !isNodeCollapsed(data.id) : undefined"
                          tabindex="0"
                          class="flex items-center rounded cursor-pointer hover:bg-bg-hover focus-visible:outline focus-visible:outline-accent"
                          :class="{ 'bg-accent/10': selectedNode?.id === data.id }"
                          :style="{ paddingLeft: `${depth * 18}px` }"
                          @click="handleNodeClick(data)"
                          @keydown.enter.self="handleNodeClick(data)"
                          @keydown.space.prevent.self="handleNodeClick(data)"
                        >
                          <button
                            v-if="hasChildren"
                            type="button"
                            class="p-0.5 shrink-0 text-text-muted"
                            :aria-label="`${isNodeCollapsed(data.id) ? '展开' : '折叠'} ${data.name}`"
                            :aria-expanded="!isNodeCollapsed(data.id)"
                            @click.stop="toggleNodeCollapse(data.id)"
                          >
                            <ChevronRight class="w-4 h-4 transition-transform" :class="{ 'rotate-90': !isNodeCollapsed(data.id) }" />
                          </button>
                          <span v-else class="w-5 shrink-0" />
                          <div class="flex items-center justify-between w-full min-w-0 py-0.5 pr-2 gap-2 text-xs">
                            <div class="flex items-center gap-1.5 min-w-0">
                              <Badge :variant="getNodeTypeBadgeVariant(data.type)" size="sm" class="scale-90 origin-left">
                                {{ data.type }}
                              </Badge>
                              <span class="font-medium text-text-primary truncate">{{ data.name }}</span>
                              <span v-if="data.slot" class="text-[11px] text-text-muted font-mono">#{{ data.slot }}</span>
                              <span v-if="data.path" class="text-[11px] text-accent font-mono">({{ data.path }})</span>
                            </div>
                            <div class="flex items-center gap-1 flex-shrink-0">
                              <Badge
                                v-if="isBOMHit(data.item)"
                                variant="destructive"
                                size="sm"
                                class="h-4 text-[10px] px-1 font-mono animate-pulse bg-destructive text-destructive-foreground border-destructive"
                              >
                                BOM 预警
                              </Badge>
                              <span v-if="data.item" class="text-[11px] text-text-secondary font-mono">{{ data.item }}</span>
                            </div>
                          </div>
                        </div>
                        <div v-if="visibleTreeNodes.length === 0" class="p-6 text-center text-xs text-text-muted">未匹配到相关节点</div>
                      </div>
                    </div>
                    <div v-else-if="onlyWatchlist" class="flex-1 flex flex-col items-center justify-center border border-border/70 rounded-lg p-6 bg-bg-panel/40 text-center">
                      <EmptyState title="未命中 BOM 预警物料" description="该设备当前没有命中启用观察清单的硬件节点">
                        <template #action>
                          <Button variant="secondary" size="sm" @click="onlyWatchlist = false">
                            关闭过滤，查看完整硬件树
                          </Button>
                        </template>
                      </EmptyState>
                    </div>
                    <div v-else class="flex-1 flex flex-col items-center justify-center border border-border/70 rounded-lg p-6 bg-bg-panel/40 text-center">
                      <EmptyState title="暂无硬件数据" description="该设备暂无已采集的电子标签硬件数据">
                        <template #action>
                          <Button variant="default" size="sm" @click="triggerSingleCollect(selectedDevice.ip)">
                            <Play class="w-4 h-4" />
                            立即执行硬件清单采集
                          </Button>
                        </template>
                      </EmptyState>
                    </div>
                  </div>

                  <!-- 节点详情属性面板 -->
                  <div class="w-1/2 p-5 flex flex-col h-full overflow-y-auto scrollbar-custom">
                    <template v-if="selectedNode">
                      <div class="flex items-center justify-between mb-4">
                        <div class="flex items-center gap-2">
                          <Badge :variant="getNodeTypeBadgeVariant(selectedNode.type)">
                            {{ selectedNode.type }}
                          </Badge>
                          <h2 class="text-base font-bold text-text-primary">{{ selectedNode.name }}</h2>
                        </div>
                        <Badge v-if="selectedNode.level" variant="outline" class="text-text-muted">
                          第 {{ selectedNode.level }} 级
                        </Badge>
                      </div>

                      <!-- 命中预警横幅 -->
                      <div v-if="getNodeAlert(selectedNode.item)" class="mb-4 p-3 bg-destructive/10 border border-destructive/30 rounded-lg flex items-start gap-2.5">
                        <TriangleAlert class="text-destructive w-5 h-5 mt-0.5 shrink-0" />
                        <div class="text-xs">
                          <div class="font-bold text-destructive flex items-center gap-2">
                            <span>BOM 批次隐患命中</span>
                            <Badge variant="destructive" size="sm" class="bg-destructive text-destructive-foreground border-destructive">
                              {{ getNodeAlert(selectedNode.item)?.severity?.toUpperCase() }}
                            </Badge>
                            <span v-if="getNodeAlert(selectedNode.item)?.batchNo" class="font-mono text-text-muted">
                              {{ getNodeAlert(selectedNode.item)?.batchNo }}
                            </span>
                          </div>
                          <div class="text-text-primary mt-1">
                            {{ getNodeAlert(selectedNode.item)?.description || '该物料已被列入批次安全预警清单，请注意核实硬件质量情况。' }}
                          </div>
                        </div>
                      </div>

                      <!-- 核心属性表 -->
                      <div class="bg-bg-panel/60 border border-border rounded-lg overflow-hidden mb-4">
                        <table class="w-full text-xs">
                          <tbody class="divide-y divide-border">
                            <tr>
                              <td class="w-28 px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">BOM 编码</td>
                              <td class="px-3 py-2 font-mono font-bold text-accent">{{ selectedNode.item || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">条形码 / 电子标签号</td>
                              <td class="px-3 py-2 font-mono text-text-primary">{{ selectedNode.barCode || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">单板型号 (BoardType)</td>
                              <td class="px-3 py-2 text-text-primary">{{ selectedNode.boardType || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">物理位置 (Path)</td>
                              <td class="px-3 py-2 font-mono text-text-primary">{{ selectedNode.path || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">归属主槽位 (Slot)</td>
                              <td class="px-3 py-2 font-mono text-text-primary">{{ selectedNode.slot || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">生产日期</td>
                              <td class="px-3 py-2 text-text-secondary">{{ selectedNode.manufactured || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">厂商名称</td>
                              <td class="px-3 py-2 text-text-secondary">{{ selectedNode.vendorName || '-' }}</td>
                            </tr>
                            <tr>
                              <td class="px-3 py-2 text-text-muted bg-bg-panel/40 font-medium">物料详细描述</td>
                              <td class="px-3 py-2 text-text-secondary leading-relaxed">{{ selectedNode.description || '-' }}</td>
                            </tr>
                          </tbody>
                        </table>
                      </div>

                      <!-- 扩展属性 -->
                      <div v-if="selectedNode.attrs && Object.keys(selectedNode.attrs).length > 0">
                        <div class="text-xs font-semibold text-text-muted uppercase tracking-wider mb-2">扩展属性 (Attrs)</div>
                        <div class="grid grid-cols-2 gap-2">
                          <div
                            v-for="(val, key) in selectedNode.attrs"
                            :key="String(key)"
                            class="p-2 bg-bg-panel/40 border border-border/80 rounded flex flex-col"
                          >
                            <span class="text-[10px] text-text-muted truncate" :title="String(key)">{{ key }}</span>
                            <span class="text-xs font-mono text-text-primary truncate" :title="String(val ?? '')">{{ val }}</span>
                          </div>
                        </div>
                      </div>
                    </template>

                    <div v-else class="h-full flex flex-col items-center justify-center text-text-muted text-xs">
                      <Info class="w-8 h-8 mb-2" />
                      <span>在左侧硬件树中点击节点查看完整物料与属性明细</span>
                    </div>
                  </div>
                </div>

                <!-- 无硬件数据提示 -->
                <div v-else class="flex-1 flex flex-col items-center justify-center p-12 text-center">
                  <EmptyState title="暂无硬件数据" description="该设备暂无已采集的电子标签硬件数据">
                    <template #action>
                      <Button variant="default" @click="triggerSingleCollect(selectedDevice.ip)">
                        <Play class="w-4 h-4" />
                        立即执行硬件清单采集
                      </Button>
                    </template>
                  </EmptyState>
                </div>
              </template>

              <!-- 未选择设备提示 -->
              <div v-else class="h-full flex flex-col items-center justify-center p-12 text-center text-text-muted">
                <Monitor class="w-10 h-10 mb-3 text-text-muted/60" />
                <div class="text-sm font-medium">请在左侧列表中选择一台设备</div>
                <div class="text-xs mt-1">查看其机框、单板、子卡与端口等层级拓扑</div>
              </div>
            </div>
          </div>
        </div>

        <!-- 标签页 2: BOM 批次预警矩阵 -->
        <div
          v-show="activeTab === 'alerts'"
          id="hardware-alerts-panel"
          role="tabpanel"
          aria-labelledby="hardware-alerts-tab"
          class="flex-1 min-h-0"
        >
          <div class="h-full flex flex-col p-5 space-y-4 overflow-hidden">
            <!-- 统计卡片与筛选行 -->
            <div class="flex items-center justify-between flex-wrap gap-4">
              <div class="flex items-center gap-3">
                <div class="relative w-64">
                  <Search class="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted pointer-events-none z-10" />
                  <Input
                    :model-value="alertSearchItem"
                    type="search"
                    clearable
                    size="sm"
                    placeholder="搜索 BOM / 序列号 / 设备..."
                    class="pl-8"
                    @update:model-value="alertSearchItem = String($event)"
                  />
                </div>
                <Select
                  :model-value="alertSeverityFilter"
                  :options="alertSeverityOptions"
                  placeholder="严重度筛选"
                  size="sm"
                  class="w-36"
                  @update:model-value="alertSeverityFilter = String($event)"
                />
              </div>

              <div class="flex items-center gap-3">
                <div class="flex items-center gap-2 text-xs font-medium">
                  <span class="text-text-muted">命中总计:</span>
                  <Badge variant="destructive" size="sm" class="font-mono bg-destructive text-destructive-foreground border-destructive">
                    {{ filteredAlerts.length }} 处
                  </Badge>
                </div>
                <Button variant="secondary" size="sm" @click="exportAlertsCSV">
                  <Download class="w-3.5 h-3.5" />
                  导出预警报表 CSV
                </Button>
              </div>
            </div>

            <!-- 预警表格 -->
            <div class="flex-1 min-h-0 border border-border rounded-xl overflow-hidden shadow-sm bg-bg-panel relative">
              <div
                v-if="loadingAlerts"
                class="absolute inset-0 z-20 flex items-center justify-center gap-2 bg-card/80 text-xs text-text-muted"
              >
                <Loader2 class="w-4 h-4 animate-spin text-accent" />
                <span>正在加载 BOM 预警数据...</span>
              </div>

              <div class="h-full overflow-auto scrollbar-custom">
                <table class="w-full text-xs text-left border-collapse">
                  <thead class="sticky top-0 z-10 bg-bg-panel border-b border-border text-text-muted">
                    <tr>
                      <th class="px-3 py-2.5 font-medium text-center w-28 whitespace-nowrap">风险等级</th>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">设备 IP</th>
                      <th class="px-3 py-2.5 font-medium text-center w-20 whitespace-nowrap">槽位</th>
                      <th class="px-3 py-2.5 font-medium w-32 whitespace-nowrap">物理位置 (Path)</th>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">节点名称</th>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">命中 BOM 编码</th>
                      <th class="px-3 py-2.5 font-medium w-44 whitespace-nowrap">序列号 / 条形码</th>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">批次编号</th>
                      <th class="px-3 py-2.5 font-medium min-w-[240px]">隐患说明 / 处置建议</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border/60">
                    <tr
                      v-for="(row, idx) in filteredAlerts"
                      :key="`${row.deviceIp}-${row.slot}-${row.path}-${row.item}-${idx}`"
                      class="odd:bg-bg-panel even:bg-bg-panel/40 hover:bg-bg-hover/60 transition-colors"
                    >
                      <td class="px-3 py-2 text-center whitespace-nowrap">
                        <Badge
                          :variant="getSeverityBadgeVariant(row.severity)"
                          size="sm"
                          class="uppercase font-mono"
                        >
                          {{ row.severity }}
                        </Badge>
                      </td>
                      <td class="px-3 py-2 whitespace-nowrap">
                        <button
                          type="button"
                          class="font-mono text-accent font-semibold hover:underline cursor-pointer"
                          @click="jumpToDeviceTree(row.deviceIp)"
                        >
                          {{ row.deviceIp }}
                        </button>
                      </td>
                      <td class="px-3 py-2 text-center font-mono whitespace-nowrap">#{{ row.slot || '-' }}</td>
                      <td class="px-3 py-2 font-mono text-text-secondary whitespace-nowrap">{{ row.path || '-' }}</td>
                      <td class="px-3 py-2 text-text-primary whitespace-nowrap">{{ row.nodeName || '-' }}</td>
                      <td class="px-3 py-2 font-mono font-bold text-destructive whitespace-nowrap">{{ row.item }}</td>
                      <td class="px-3 py-2 font-mono text-text-muted whitespace-nowrap">{{ row.barCode || '-' }}</td>
                      <td class="px-3 py-2 font-mono text-text-secondary whitespace-nowrap">{{ row.batchNo || '-' }}</td>
                      <td class="px-3 py-2 text-text-secondary max-w-xs truncate" :title="row.description || ''">
                        {{ row.description || '-' }}
                      </td>
                    </tr>
                    <tr v-if="!loadingAlerts && filteredAlerts.length === 0">
                      <td colspan="9" class="p-0">
                        <EmptyState title="暂无 BOM 预警记录" description="当前筛选条件下未命中任何批次安全隐患物料" />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        <!-- 标签页 3: BOM 观察清单维护 -->
        <div
          v-show="activeTab === 'watchlist'"
          id="hardware-watchlist-panel"
          role="tabpanel"
          aria-labelledby="hardware-watchlist-tab"
          class="flex-1 min-h-0"
        >
          <div class="h-full flex flex-col p-5 space-y-4 overflow-hidden">
            <!-- 筛选与添加 -->
            <div class="flex items-center justify-between flex-wrap gap-4">
              <div class="flex items-center gap-3">
                <div class="relative w-64">
                  <Search class="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted pointer-events-none z-10" />
                  <Input
                    :model-value="watchlistSearch"
                    type="search"
                    clearable
                    size="sm"
                    placeholder="搜索 BOM 编码 / 部件 / 描述..."
                    class="pl-8"
                    @update:model-value="watchlistSearch = String($event)"
                  />
                </div>
                <Select
                  :model-value="watchlistCategoryFilter"
                  :options="watchlistCategoryFilterOptions"
                  placeholder="产品类别"
                  size="sm"
                  class="w-36"
                  @update:model-value="watchlistCategoryFilter = String($event)"
                />
              </div>

              <div class="flex items-center gap-3">
                <span class="text-xs text-text-muted">已收录 {{ filteredWatchlist.length }} 条规则</span>
                <Button variant="default" size="sm" @click="openAddWatchlistModal">
                  <Plus class="w-3.5 h-3.5" />
                  新增观察物料
                </Button>
              </div>
            </div>

            <!-- 清单表格 -->
            <div class="flex-1 min-h-0 border border-border rounded-xl overflow-hidden shadow-sm bg-bg-panel relative">
              <div
                v-if="loadingWatchlist"
                class="absolute inset-0 z-20 flex items-center justify-center gap-2 bg-card/80 text-xs text-text-muted"
              >
                <Loader2 class="w-4 h-4 animate-spin text-accent" />
                <span>正在加载 BOM 观察清单...</span>
              </div>

              <div class="h-full overflow-auto scrollbar-custom">
                <table class="w-full text-xs text-left border-collapse">
                  <thead class="sticky top-0 z-10 bg-bg-panel border-b border-border text-text-muted">
                    <tr>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">BOM 编码</th>
                      <th class="px-3 py-2.5 font-medium w-32 whitespace-nowrap">分类来源</th>
                      <th class="px-3 py-2.5 font-medium w-40 whitespace-nowrap">款型 / 部件名称</th>
                      <th class="px-3 py-2.5 font-medium text-center w-28 whitespace-nowrap">风险等级</th>
                      <th class="px-3 py-2.5 font-medium w-36 whitespace-nowrap">批次 / 通告号</th>
                      <th class="px-3 py-2.5 font-medium min-w-[220px]">隐患预警说明</th>
                      <th class="px-3 py-2.5 font-medium text-center w-24 whitespace-nowrap">启用状态</th>
                      <th class="px-3 py-2.5 font-medium text-center w-28 whitespace-nowrap">操作</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border/60">
                    <tr
                      v-for="row in filteredWatchlist"
                      :key="row.id"
                      class="odd:bg-bg-panel even:bg-bg-panel/40 hover:bg-bg-hover/60 transition-colors"
                    >
                      <td class="px-3 py-2 font-mono font-bold text-accent whitespace-nowrap">{{ row.item }}</td>
                      <td class="px-3 py-2 whitespace-nowrap">
                        <Badge variant="outline" size="sm">{{ getCategoryLabel(row.category) }}</Badge>
                      </td>
                      <td class="px-3 py-2 text-text-primary max-w-[160px] truncate" :title="row.model || ''">
                        {{ row.model || '-' }}
                      </td>
                      <td class="px-3 py-2 text-center whitespace-nowrap">
                        <Badge
                          :variant="getSeverityBadgeVariant(row.severity)"
                          size="sm"
                          class="uppercase font-mono"
                        >
                          {{ row.severity }}
                        </Badge>
                      </td>
                      <td class="px-3 py-2 font-mono text-text-secondary whitespace-nowrap">{{ row.batchNo || '-' }}</td>
                      <td class="px-3 py-2 text-text-secondary max-w-xs truncate" :title="row.description || ''">
                        {{ row.description || '-' }}
                      </td>
                      <td class="px-3 py-2 text-center whitespace-nowrap">
                        <Switch
                          :model-value="row.enabled"
                          :aria-label="`切换 ${row.item} 启用状态`"
                          @update:model-value="(val) => handleToggleWatchlist(row, Boolean(val))"
                        />
                      </td>
                      <td class="px-3 py-2 text-center whitespace-nowrap">
                        <div class="flex items-center justify-center gap-1">
                          <Button variant="link" size="sm" class="h-auto px-1.5 py-0.5" @click="openEditWatchlistModal(row)">
                            编辑
                          </Button>
                          <Button
                            variant="link"
                            size="sm"
                            class="h-auto px-1.5 py-0.5 text-destructive hover:text-destructive"
                            @click="requestDeleteWatchlist(row)"
                          >
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                    <tr v-if="!loadingWatchlist && filteredWatchlist.length === 0">
                      <td colspan="8" class="p-0">
                        <EmptyState title="暂无 BOM 观察物料" description="可点击右上角“新增观察物料”添加自定义预警规则" />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 1: 新建采集任务弹窗 -->
    <Dialog
      v-model:open="collectModalVisible"
      title="新建 CEAS 电子标签硬件采集任务"
      size="lg"
      class="h-[82vh] max-w-[600px]"
      body-class="flex flex-col overflow-hidden"
    >
      <div class="flex min-h-0 flex-1 flex-col gap-3">
        <div class="shrink-0 text-xs text-text-muted leading-relaxed">
          将向选中的设备下发 <code class="font-mono bg-bg-panel px-1 py-0.5 rounded text-accent">display elabel</code>（必要时提权至 diagnose 视图）并抓取 ESN，结构化提取硬件树与匹配 BOM 批次安全隐患。
        </div>

        <div class="flex min-h-0 flex-1 flex-col">
          <div class="mb-2 flex shrink-0 items-center justify-between">
            <span class="text-xs font-semibold text-text-primary">选择采集目标设备</span>
            <div class="flex items-center gap-1">
              <Button variant="link" size="sm" class="h-auto px-1.5 py-0.5" @click="selectAllDevices">全选</Button>
              <Button variant="link" size="sm" class="h-auto px-1.5 py-0.5" @click="selectUncollectedDevices">仅未采集</Button>
              <Button variant="ghost" size="sm" class="h-auto px-1.5 py-0.5 text-text-muted" @click="clearSelectedDevices">清空</Button>
            </div>
          </div>
          <div class="scrollbar-custom min-h-0 flex-1 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border bg-bg-panel/40 p-2">
            <div
              v-for="d in devices"
              :key="d.ip"
              class="flex items-center gap-2.5 py-2 px-1.5 cursor-pointer hover:bg-bg-hover/60 rounded transition-colors"
              @click="toggleCollectIP(d.ip, !selectedCollectIPs.includes(d.ip))"
            >
              <div @click.stop>
                <Checkbox
                  :model-value="selectedCollectIPs.includes(d.ip)"
                  :aria-label="`选择设备 ${d.ip}`"
                  @update:model-value="(checked) => toggleCollectIP(d.ip, checked === true)"
                />
              </div>
              <div class="flex items-center justify-between w-full text-xs">
                <span class="font-mono font-medium text-text-primary">{{ d.ip }}</span>
                <span class="text-text-muted">({{ d.vendor || '通用' }} {{ d.model }})</span>
              </div>
            </div>
            <div v-if="devices.length === 0" class="py-6 text-center text-xs text-text-muted">
              暂无可选设备
            </div>
          </div>
        </div>
      </div>

      <template #footer-left>
        <span class="tabular-nums">已选择 {{ selectedCollectIPs.length }} 台设备</span>
      </template>
      <template #footer>
        <Button variant="outline" @click="collectModalVisible = false">取消</Button>
        <Button
          variant="default"
          :loading="submittingCollect"
          :disabled="selectedCollectIPs.length === 0"
          @click="submitCollectTask"
        >
          立即执行采集
        </Button>
      </template>
    </Dialog>

    <!-- 弹窗 2: BOM 观察清单编辑弹窗 -->
    <Dialog
      v-model:open="watchlistModalVisible"
      :title="editingWatchlist.id ? '编辑 BOM 预警物料' : '新增 BOM 预警物料'"
      size="md"
      class="max-w-[480px]"
    >
      <form class="space-y-3" @submit.prevent="submitSaveWatchlist">
        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">
            BOM 编码 <span class="text-destructive">*</span>
          </label>
          <Input
            :model-value="editingWatchlist.item"
            size="sm"
            placeholder="如 02311UHE"
            @update:model-value="editingWatchlist.item = String($event)"
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">所属类别 / 产品线</label>
          <Select
            :model-value="editingWatchlist.category"
            :options="watchlistCategoryEditOptions"
            size="sm"
            @update:model-value="editingWatchlist.category = String($event)"
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">对应部件 / 款型名称</label>
          <Input
            :model-value="editingWatchlist.model"
            size="sm"
            placeholder="如 CE6800 主板"
            @update:model-value="editingWatchlist.model = String($event)"
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">风险等级</label>
          <div role="radiogroup" aria-label="风险等级" class="inline-flex rounded-md border border-border bg-bg-panel/40 p-0.5 gap-0.5">
            <button
              v-for="opt in severityRadioOptions"
              :key="opt.value"
              type="button"
              role="radio"
              :aria-checked="editingWatchlist.severity === opt.value"
              class="px-3 py-1 text-xs font-medium rounded transition-colors"
              :class="editingWatchlist.severity === opt.value
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'text-text-muted hover:text-text-primary hover:bg-bg-hover'"
              @click="editingWatchlist.severity = opt.value"
            >
              {{ opt.label }}
            </button>
          </div>
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">批次通知号 (BatchNo)</label>
          <Input
            :model-value="editingWatchlist.batchNo"
            size="sm"
            placeholder="如 PCN-2026-001"
            @update:model-value="editingWatchlist.batchNo = String($event)"
          />
        </div>

        <div class="space-y-1">
          <label class="block text-xs font-medium text-text-secondary">预警隐患描述 / 处置建议</label>
          <Textarea
            v-model="editingWatchlist.description"
            :rows="3"
            placeholder="说明批次原因与处置建议..."
          />
        </div>
      </form>

      <template #footer>
        <Button variant="outline" @click="watchlistModalVisible = false">取消</Button>
        <Button variant="default" :loading="savingWatchlist" @click="submitSaveWatchlist">保存</Button>
      </template>
    </Dialog>

    <!-- 确认弹窗 1: 采集任务已启动 -->
    <ConfirmDialog
      v-model:open="collectSuccessDialogOpen"
      title="任务已启动"
      :message="collectSuccessMessage"
      confirm-text="查看任务执行"
      cancel-text="留在此页"
      variant="default"
      @confirm="goToTaskExecution"
    />

    <!-- 确认弹窗 2: 删除 BOM 观察物料 -->
    <ConfirmDialog
      v-model:open="deleteConfirmOpen"
      title="删除确认"
      :message="deleteConfirmMessage"
      confirm-text="删除"
      cancel-text="取消"
      variant="destructive"
      :loading="deletingWatchlist"
      @confirm="confirmDeleteWatchlist"
      @cancel="pendingDeleteWatchlist = null"
    />

    <!-- CEAS 采集历史抽屉 -->
    <ExecutionHistoryDrawer
      v-model="showHistoryDrawer"
      run-kind="ceas"
      task-group-name="CEAS 硬件采集"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { createModuleLogger } from '@/utils/logger';
import { isLoggedError } from '@/shared/api/invoke';

const log = createModuleLogger('HardwareInventory');
import {
  Play,
  History,
  RefreshCw,
  Search,
  Download,
  Copy,
  ChevronRight,
  TriangleAlert,
  Info,
  Monitor,
  Plus,
  Loader2,
} from '@lucide/vue';
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Input,
  Select,
  Switch,
  Textarea,
  PageHeader,
} from '@/shared/components/ui';
import { toast } from '@/shared/composables/useToast';
import { BOMWatchlistItem } from '@/bindings/github.com/NetWeaverGo/core/internal/models/models';
import {
  HardwareInventoryAPI,
  type CEASDeviceOverviewVO,
  type HardwareTreeVO,
  type NodeVO,
  type BOMAlertVO,
} from '@/services/hardwareInventoryApi';
import ExecutionHistoryDrawer from '@/components/task/ExecutionHistoryDrawer.vue';

type TabName = 'tree' | 'alerts' | 'watchlist';
type BadgeVariant = 'default' | 'secondary' | 'outline' | 'success' | 'warning' | 'destructive' | 'info';

interface FlatTreeNode {
  data: NodeVO;
  depth: number;
  hasChildren: boolean;
}

interface WatchlistFormState {
  id: number;
  item: string;
  category: string;
  model: string;
  severity: string;
  batchNo: string;
  description: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

const alertSeverityOptions = [
  { label: '全部等级', value: '' },
  { label: 'Critical (严重)', value: 'critical' },
  { label: 'Danger (危险)', value: 'danger' },
  { label: 'Warning (警告)', value: 'warning' },
];

const watchlistCategoryFilterOptions = [
  { label: '全部类别', value: '' },
  { label: 'AR 路由物料', value: 'ar_items' },
  { label: '园区交换物料', value: 's_items' },
  { label: '数据中心物料', value: 'ce_items' },
  { label: '核心路由物料', value: 'ne_items' },
  { label: '自定义物料', value: 'user_custom' },
];

const watchlistCategoryEditOptions = [
  { label: '自定义物料 (user_custom)', value: 'user_custom' },
  { label: 'AR 路由物料 (ar_items)', value: 'ar_items' },
  { label: '园区交换物料 (s_items)', value: 's_items' },
  { label: '数据中心物料 (ce_items)', value: 'ce_items' },
  { label: '核心路由物料 (ne_items)', value: 'ne_items' },
];

const severityRadioOptions = [
  { label: 'Critical', value: 'critical' },
  { label: 'Danger', value: 'danger' },
  { label: 'Warning', value: 'warning' },
] as const;

const route = useRoute();
const router = useRouter();

// 全局状态
const activeTab = ref<TabName>('tree');
const loading = ref(false);
const showHistoryDrawer = ref(false);
const devices = ref<CEASDeviceOverviewVO[]>([]);
const selectedDeviceIP = ref('');
const currentTree = ref<HardwareTreeVO | null>(null);
const selectedNode = ref<NodeVO | null>(null);
const treeFilterText = ref('');
const onlyWatchlist = ref(false);
const collapsedNodeIds = ref<Set<string>>(new Set());

// 搜索与过滤
const deviceSearchQuery = ref('');
const alertSearchItem = ref('');
const alertSeverityFilter = ref('');
const watchlistSearch = ref('');
const watchlistCategoryFilter = ref('');

// 数据列表
const alerts = ref<BOMAlertVO[]>([]);
const watchlist = ref<BOMWatchlistItem[]>([]);
const loadingAlerts = ref(false);
const loadingWatchlist = ref(false);

// 弹窗状态
const collectModalVisible = ref(false);
const selectedCollectIPs = ref<string[]>([]);
const submittingCollect = ref(false);
const collectSuccessDialogOpen = ref(false);
const lastCollectRunID = ref('');

const watchlistModalVisible = ref(false);
const savingWatchlist = ref(false);
const editingWatchlist = ref<WatchlistFormState>(createEmptyWatchlistForm());

const deleteConfirmOpen = ref(false);
const pendingDeleteWatchlist = ref<BOMWatchlistItem | null>(null);
const deletingWatchlist = ref(false);

function createEmptyWatchlistForm(): WatchlistFormState {
  return {
    id: 0,
    item: '',
    category: 'user_custom',
    model: '',
    severity: 'warning',
    batchNo: '',
    description: '',
    enabled: true,
    createdAt: '',
    updatedAt: '',
  };
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

// 计算属性
const filteredDevices = computed(() => {
  const q = deviceSearchQuery.value.trim().toLowerCase();
  if (!q) return devices.value;
  return devices.value.filter(d =>
    d.ip.toLowerCase().includes(q) ||
    (d.vendor && d.vendor.toLowerCase().includes(q)) ||
    (d.model && d.model.toLowerCase().includes(q)) ||
    (d.groupName && d.groupName.toLowerCase().includes(q))
  );
});

const collectedDeviceCount = computed(() => {
  return devices.value.filter(d => d.hasCeasData).length;
});

const selectedDevice = computed(() => {
  return devices.value.find(d => d.ip === selectedDeviceIP.value) || null;
});

const filteredAlerts = computed(() => {
  let list = alerts.value;
  if (alertSeverityFilter.value) {
    list = list.filter(a => a.severity === alertSeverityFilter.value);
  }
  const q = alertSearchItem.value.trim().toLowerCase();
  if (q) {
    list = list.filter(a =>
      a.item.toLowerCase().includes(q) ||
      a.deviceIp.toLowerCase().includes(q) ||
      (a.barCode && a.barCode.toLowerCase().includes(q)) ||
      (a.description && a.description.toLowerCase().includes(q))
    );
  }
  return list;
});

const filteredWatchlist = computed(() => {
  let list = watchlist.value;
  if (watchlistCategoryFilter.value) {
    list = list.filter(w => w.category === watchlistCategoryFilter.value);
  }
  const q = watchlistSearch.value.trim().toLowerCase();
  if (q) {
    list = list.filter(w =>
      w.item.toLowerCase().includes(q) ||
      (w.model && w.model.toLowerCase().includes(q)) ||
      (w.description && w.description.toLowerCase().includes(q))
    );
  }
  return list;
});

const collectSuccessMessage = computed(() =>
  `CEAS 硬件清单采集任务已提交成功 (RunID: ${lastCollectRunID.value})。是否立即前往任务执行监控页面？`
);

const deleteConfirmMessage = computed(() =>
  pendingDeleteWatchlist.value
    ? `确定删除 BOM 预警编码 "${pendingDeleteWatchlist.value.item}" 吗？`
    : ''
);

function filterTreeNode(value: string, data: NodeVO): boolean {
  if (!value) return true;
  const q = value.toLowerCase();
  return Boolean(
    (data.name && data.name.toLowerCase().includes(q)) ||
    (data.item && data.item.toLowerCase().includes(q)) ||
    (data.slot && data.slot.toLowerCase().includes(q)) ||
    (data.path && data.path.toLowerCase().includes(q)) ||
    (data.barCode && data.barCode.toLowerCase().includes(q))
  );
}

function hasMatchingDescendant(node: NodeVO, query: string): boolean {
  if (filterTreeNode(query, node)) return true;
  const children = node.children || [];
  for (const child of children) {
    if (child && hasMatchingDescendant(child, query)) {
      return true;
    }
  }
  return false;
}

function isNodeCollapsed(nodeId: string): boolean {
  return treeFilterText.value.trim() === '' && collapsedNodeIds.value.has(nodeId);
}

function toggleNodeCollapse(nodeId: string) {
  const next = new Set(collapsedNodeIds.value);
  if (next.has(nodeId)) {
    next.delete(nodeId);
  } else {
    next.add(nodeId);
  }
  collapsedNodeIds.value = next;
}

const visibleTreeNodes = computed<FlatTreeNode[]>(() => {
  const roots = currentTree.value?.roots;
  if (!roots || roots.length === 0) return [];
  const query = treeFilterText.value.trim();
  const result: FlatTreeNode[] = [];

  const visit = (nodes: (NodeVO | null)[], depth: number) => {
    for (const node of nodes) {
      if (!node) continue;
      if (query && !hasMatchingDescendant(node, query)) {
        continue;
      }
      const validChildren = (node.children || []).filter((c): c is NodeVO => c !== null);
      const visibleChildren = query
        ? validChildren.filter(c => hasMatchingDescendant(c, query))
        : validChildren;
      const hasChildren = visibleChildren.length > 0;
      result.push({ data: node, depth, hasChildren });
      if (hasChildren && (query !== '' || !collapsedNodeIds.value.has(node.id))) {
        visit(visibleChildren, depth + 1);
      }
    }
  };

  visit(roots, 0);
  return result;
});

// 初始化
onMounted(async () => {
  await loadDevices();
  await loadWatchlist();
  await loadAlerts();

  // 若 URL 查询参数带有特定 IP，优先定位
  const targetIP = route.query.ip as string;
  if (targetIP) {
    selectDevice(targetIP);
  } else if (devices.value.length > 0) {
    // 默认选中第一台已有数据的设备
    const firstCollected = devices.value.find(d => d.hasCeasData);
    if (firstCollected) {
      selectDevice(firstCollected.ip);
    } else if (devices.value[0]) {
      selectDevice(devices.value[0].ip);
    }
  }
});

// 方法实现
async function loadDevices() {
  loading.value = true;
  try {
    devices.value = await HardwareInventoryAPI.listCEASDevices();
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('加载 CEAS 设备列表失败', err);
    toast.error(`加载设备列表失败: ${getErrorMessage(err)}`);
  } finally {
    loading.value = false;
  }
}

async function loadWatchlist() {
  loadingWatchlist.value = true;
  try {
    watchlist.value = await HardwareInventoryAPI.listBOMWatchlist();
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('加载 BOM 观察清单失败', err);
    toast.error(`加载 BOM 观察清单失败: ${getErrorMessage(err)}`);
  } finally {
    loadingWatchlist.value = false;
  }
}

async function loadAlerts() {
  loadingAlerts.value = true;
  try {
    alerts.value = await HardwareInventoryAPI.listBOMAlerts('', '');
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('加载 BOM 预警失败', err);
    toast.error(`加载 BOM 预警失败: ${getErrorMessage(err)}`);
  } finally {
    loadingAlerts.value = false;
  }
}

async function loadCurrentTree(ip: string) {
  selectedNode.value = null;
  if (!ip) {
    currentTree.value = null;
    return;
  }
  try {
    if (onlyWatchlist.value) {
      // 按启用的 BOM 观察清单 Items 过滤硬件树（规划方案 §7.2 P3-1）
      const list = await HardwareInventoryAPI.listBOMWatchlist();
      const items = Array.from(new Set(
        (list || [])
          .filter((w: BOMWatchlistItem) => w.enabled)
          .map((w: BOMWatchlistItem) => (w.item || '').trim())
          .filter(Boolean)
      ));
      currentTree.value = await HardwareInventoryAPI.getHardwareTreeFiltered(ip, items, []);
    } else {
      currentTree.value = await HardwareInventoryAPI.getHardwareTree(ip);
    }
    if (currentTree.value && currentTree.value.roots && currentTree.value.roots.length > 0) {
      selectedNode.value = currentTree.value.roots.find((n): n is NodeVO => n !== null) || null;
    }
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error(`加载设备硬件树失败: ip=${ip}`, err);
    toast.error(`加载设备硬件树失败: ${getErrorMessage(err)}`);
  }
}

async function selectDevice(ip: string) {
  selectedDeviceIP.value = ip;
  treeFilterText.value = '';
  collapsedNodeIds.value = new Set();
  await loadCurrentTree(ip);
}

watch(onlyWatchlist, async () => {
  await loadCurrentTree(selectedDeviceIP.value);
});

function handleNodeClick(data: NodeVO) {
  selectedNode.value = data;
}

function isBOMHit(item?: string): boolean {
  if (!item) return false;
  const norm = item.trim().toUpperCase();
  return watchlist.value.some(w => w.enabled && w.item.trim().toUpperCase() === norm);
}

function getNodeAlert(item?: string): BOMWatchlistItem | undefined {
  if (!item) return undefined;
  const norm = item.trim().toUpperCase();
  return watchlist.value.find(w => w.enabled && w.item.trim().toUpperCase() === norm);
}

function getNodeTypeBadgeVariant(type: string): BadgeVariant {
  switch (type?.toLowerCase()) {
    case 'frame':
      return 'default';
    case 'slot':
      return 'success';
    case 'card':
    case 'mainboard':
    case 'motherboard':
      return 'warning';
    case 'daughterboard':
    case 'subcard':
      return 'info';
    case 'power':
      return 'destructive';
    case 'fanframe':
      return 'info';
    default:
      return 'secondary';
  }
}

function getSeverityBadgeVariant(sev: string): BadgeVariant {
  switch (sev?.toLowerCase()) {
    case 'critical':
      return 'destructive';
    case 'danger':
      return 'warning';
    case 'warning':
      return 'info';
    default:
      return 'secondary';
  }
}

function getCategoryLabel(cat: string): string {
  const map: Record<string, string> = {
    ar_items: 'AR 路由',
    s_items: '园区交换',
    ce_items: '数据中心',
    ne_items: '核心路由',
    user_custom: '自定义',
  };
  return map[cat] || cat || '默认';
}

async function copyText(text?: string) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast.success('已复制到剪贴板');
  } catch (err) {
    log.warn('复制到剪贴板失败', err);
    toast.error('复制失败，请手动复制');
  }
}

async function handleRefreshAll() {
  await loadDevices();
  await loadWatchlist();
  await loadAlerts();
  if (selectedDeviceIP.value) {
    await selectDevice(selectedDeviceIP.value);
  }
  toast.success('数据已刷新');
}

function handleTabChange(tabName: TabName) {
  activeTab.value = tabName;
  if (tabName === 'alerts') {
    loadAlerts();
  } else if (tabName === 'watchlist') {
    loadWatchlist();
  }
}

function jumpToDeviceTree(ip: string) {
  activeTab.value = 'tree';
  selectDevice(ip);
}

// 导出 CSV
async function exportCurrentDeviceCSV() {
  if (!selectedDeviceIP.value) return;
  try {
    const csvContent = await HardwareInventoryAPI.exportHardwareInventoryCSV(selectedDeviceIP.value);
    downloadCSV(csvContent, `硬件清单_${selectedDeviceIP.value}.csv`);
    log.info(`导出设备硬件清单 CSV: ip=${selectedDeviceIP.value}`);
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error(`导出设备硬件清单 CSV 失败: ip=${selectedDeviceIP.value}`, err);
    toast.error(`导出失败: ${getErrorMessage(err)}`);
  }
}

async function exportAlertsCSV() {
  try {
    const csvContent = await HardwareInventoryAPI.exportBOMAlertsCSV('', alertSeverityFilter.value);
    downloadCSV(csvContent, `BOM批次预警矩阵_${new Date().toISOString().slice(0, 10)}.csv`);
    log.info(`导出 BOM 预警矩阵 CSV: severity=${alertSeverityFilter.value || 'all'}`);
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('导出 BOM 预警矩阵 CSV 失败', err);
    toast.error(`导出失败: ${getErrorMessage(err)}`);
  }
}

function downloadCSV(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  toast.success('报表导出成功');
}

// 采集弹窗
function openCollectModal() {
  selectedCollectIPs.value = [];
  collectModalVisible.value = true;
}

function triggerSingleCollect(ip: string) {
  selectedCollectIPs.value = [ip];
  collectModalVisible.value = true;
}

function toggleCollectIP(ip: string, checked: boolean) {
  if (checked) {
    if (!selectedCollectIPs.value.includes(ip)) {
      selectedCollectIPs.value = [...selectedCollectIPs.value, ip];
    }
  } else {
    selectedCollectIPs.value = selectedCollectIPs.value.filter(item => item !== ip);
  }
}

function selectAllDevices() {
  selectedCollectIPs.value = devices.value.map(d => d.ip);
}

function selectUncollectedDevices() {
  selectedCollectIPs.value = devices.value.filter(d => !d.hasCeasData).map(d => d.ip);
}

function clearSelectedDevices() {
  selectedCollectIPs.value = [];
}

async function submitCollectTask() {
  if (selectedCollectIPs.value.length === 0) {
    toast.warning('请选择至少一台设备');
    return;
  }
  submittingCollect.value = true;
  try {
    const runID = await HardwareInventoryAPI.triggerCEASCollect(selectedCollectIPs.value);
    log.info(`提交 CEAS 硬件采集任务: runId=${runID}, devices=${selectedCollectIPs.value.length}`);
    collectModalVisible.value = false;
    lastCollectRunID.value = runID;
    collectSuccessDialogOpen.value = true;
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('提交 CEAS 硬件采集任务失败', err);
    toast.error(`任务提交失败: ${getErrorMessage(err)}`);
  } finally {
    submittingCollect.value = false;
  }
}

function goToTaskExecution() {
  const runID = lastCollectRunID.value;
  collectSuccessDialogOpen.value = false;
  if (runID) {
    router.push(`/task-execution?runId=${runID}`);
  }
}

// Watchlist CRUD
function openAddWatchlistModal() {
  editingWatchlist.value = createEmptyWatchlistForm();
  watchlistModalVisible.value = true;
}

function openEditWatchlistModal(item: BOMWatchlistItem) {
  editingWatchlist.value = {
    id: item.id,
    item: item.item || '',
    category: item.category || 'user_custom',
    model: item.model || '',
    severity: item.severity || 'warning',
    batchNo: item.batchNo || '',
    description: item.description || '',
    enabled: Boolean(item.enabled),
    createdAt: item.createdAt || '',
    updatedAt: item.updatedAt || '',
  };
  watchlistModalVisible.value = true;
}

async function submitSaveWatchlist() {
  if (!editingWatchlist.value.item.trim()) {
    toast.warning('BOM 编码不能为空');
    return;
  }
  savingWatchlist.value = true;
  try {
    await HardwareInventoryAPI.saveBOMWatchlistItem(
      new BOMWatchlistItem({
        ...editingWatchlist.value,
        createdAt: editingWatchlist.value.createdAt || '0001-01-01T00:00:00.000Z',
        updatedAt: editingWatchlist.value.updatedAt || '0001-01-01T00:00:00.000Z',
      })
    );
    toast.success('BOM 预警物料保存成功');
    watchlistModalVisible.value = false;
    await loadWatchlist();
    await loadAlerts();
    await loadDevices();
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error('保存 BOM 预警物料失败', err);
    toast.error(`保存失败: ${getErrorMessage(err)}`);
  } finally {
    savingWatchlist.value = false;
  }
}

async function handleToggleWatchlist(row: BOMWatchlistItem, nextEnabled: boolean) {
  const prevEnabled = row.enabled;
  row.enabled = nextEnabled;
  try {
    await HardwareInventoryAPI.toggleBOMWatchlistEnabled(row.id, nextEnabled);
    toast.success(`已${nextEnabled ? '启用' : '禁用'} BOM 编码 ${row.item}`);
    await loadAlerts();
    await loadDevices();
  } catch (err: unknown) {
    row.enabled = prevEnabled;
    if (!isLoggedError(err)) log.error(`切换 BOM 观察清单状态失败: id=${row.id}, enabled=${nextEnabled}`, err);
    toast.error(`操作失败: ${getErrorMessage(err)}`);
  }
}

function requestDeleteWatchlist(row: BOMWatchlistItem) {
  pendingDeleteWatchlist.value = row;
  deleteConfirmOpen.value = true;
}

async function confirmDeleteWatchlist() {
  const target = pendingDeleteWatchlist.value;
  if (!target) return;
  deletingWatchlist.value = true;
  try {
    await HardwareInventoryAPI.deleteBOMWatchlistItem(target.id);
    toast.success('删除成功');
    deleteConfirmOpen.value = false;
    pendingDeleteWatchlist.value = null;
    await loadWatchlist();
    await loadAlerts();
    await loadDevices();
  } catch (err: unknown) {
    if (!isLoggedError(err)) log.error(`删除 BOM 观察清单失败: id=${target.id}`, err);
    toast.error(`删除失败: ${getErrorMessage(err)}`);
  } finally {
    deletingWatchlist.value = false;
  }
}
</script>
