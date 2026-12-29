# 批量Ping模块功能和逻辑说明书

> 适用版本：v1.1.0。本文依据 `internal/icmp/`、`internal/ui/ping_service.go`、`internal/smartping/`、`internal/ui/smartping_service.go`、`internal/desktop/events/`、`cmd/netweaver/main.go` 以及 `frontend/src/views/Tools/BatchPing.vue`、`frontend/src/components/tools/PingSettingsModal.vue` 当前源码整理。

## 1 模块概述

### 1.1 整体架构

批量 Ping 模块采用分层架构，并额外接入**智能 Ping 诊断引擎**：

```text
┌────────────────────────────────────────────────────────────────────┐
│ UI Layer（frontend/src）                                            │
│  BatchPing.vue（主视图） + PingSettingsModal.vue（设置弹窗）          │
│  - 目标输入、语法糖展开输入、设备导入                                │
│  - 进度/统计面板、结果表、列配置（localStorage: pingColumns）         │
│  - 监听 ping:progress / ping:host-update；2 秒轮询兜底               │
└────────────────────────────────────────────────────────────────────┘
                              │ Wails 绑定 / Events
                              ▼
┌────────────────────────────────────────────────────────────────────┐
│ Service Layer（internal/ui，仅 Windows 构建）                       │
│  PingService                                                        │
│  - 目标解析（单个 IP / CIDR / 范围 / 设备导入去重）                   │
│  - 配置/选项合并与边界限制、并发自动收敛                              │
│  - DNS 反向预解析与 5 分钟缓存                                       │
│  - 进度/主机更新事件、2 秒前端轮询兜底数据                            │
│  - CSV 导出、批量结束后 SmartPing 诊断、退出清理                      │
│  - 直接持有 repository.DeviceRepository 查询设备 IP                  │
└────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌────────────────────────────────────────────────────────────────────┐
│ Engine Layer（internal/icmp）                                       │
│  BatchPingEngine                                                    │
│  - channel 信号量并发控制、每个 IP 独立 goroutine                    │
│  - Count 次探测、Interval 间隔、RTT/丢包统计                         │
│  - Run / RunWithOptions 回调（OnUpdate / OnSinglePing / OnHostUpdate）│
│  - context 取消、运行状态互斥保护                                    │
└────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌────────────────────────────────────────────────────────────────────┐
│ Backend Layer（internal/icmp）                                      │
│  icmpBackend 接口：pingOne / pingOneWithTTL / close / name          │
│  - Windows 默认：iphlpapi.dll（IcmpSendEcho），免管理员提权           │
│  - -tags rawicmp 或非 Windows：Raw Socket 后端（可能需管理员/root）  │
│  - 初始化失败：errorBackend 返回错误，不 panic                       │
└────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────┐
│ 智能诊断（internal/smartping + internal/ui/smartping_service.go）    │
│  内置规则 JSON（embed）+ 规则匹配 + 指标评分 + 根因/建议推断          │
└────────────────────────────────────────────────────────────────────┘
```

### 1.2 核心数据流

1. **启动流程**：用户输入目标 → `PingService.StartBatchPing` 解析目标 → 合并默认配置/选项 → 创建引擎 → 后台 goroutine 执行（可选 DNS 预解析）→ 事件推送进度。
2. **执行流程**：引擎并发调度 → 信号量限流 → 每个 IP 循环 `Count` 次调用 `PingOne` → 统计聚合 → `OnUpdate` / `OnHostUpdate` 回调。
3. **实时更新**：`PingService` 在 `EnableRealtime=true` 时发送 `ping:host-update`；整体进度始终发送 `ping:progress`；`BatchPing.vue` 用 `requestAnimationFrame` 批处理主机更新，并在超过 3 秒未收到事件时由 2 秒轮询兜底。
4. **完成流程**：引擎返回最终 `BatchPingProgress` → 服务层深拷贝并合并 DNS 主机名 → 最后推送 `ping:progress` → 调用 `analyzeWithSmartPing(finalProgress, "default")` 保存最近一次诊断报告。
5. **停止流程**：`StopBatchPing` 先取消 DNS 预解析，再取消任务 context、调用 `engine.Stop()`，最多等待 5 秒确认运行状态收敛。

### 1.3 模块职责划分

| 模块 | 路径 | 主要职责 |
|------|------|----------|
| **主视图** | `frontend/src/views/Tools/BatchPing.vue` | UI 渲染、事件处理、轮询兜底、列配置、CSV 下载、设备选择 |
| **设置弹窗** | `frontend/src/components/tools/PingSettingsModal.vue` | 目标语法糖展开、参数/选项编辑、限制提示 |
| **Service** | `internal/ui/ping_service.go`（`//go:build windows`） | 目标解析、DNS 预解析、配置合并、事件推送、CSV 导出、智能诊断接入 |
| **Engine** | `internal/icmp/engine.go` | 并发控制、探测调度、统计聚合、回调 |
| **Backend** | `internal/icmp/icmp_backend.go`、`icmp_selector_default.go`、`icmp_selector_raw.go` | ICMP 后端抽象与平台选择 |
| **Types** | `internal/icmp/types.go` | 配置、结果、进度、回调选项、Tracert 类型（共享文件） |
| **智能诊断** | `internal/smartping/`、`internal/ui/smartping_service.go` | 规则匹配、健康度评分、根因/建议、规则列表 |
| **类型化事件** | `internal/desktop/events/` | 事件注册、批量发布器、序号/时间戳封装 |

---

## 2 核心数据结构

### 2.1 后端配置与默认值

#### 2.1.1 PingConfig（`internal/icmp/types.go`）

```go
type PingConfig struct {
    Timeout     uint32 // 单次探测超时（毫秒）
    DataSize    uint16 // ICMP 数据载荷大小（字节）
    Count       int    // 每个 IP 的探测次数
    Interval    uint32 // 同一 IP 两次探测间隔（毫秒）
    Concurrency int    // 最大并发数；0 在服务层表示自动
}

func DefaultPingConfig() PingConfig {
    return PingConfig{
        Timeout:     1000, // 1 秒
        DataSize:    32,   // 32 字节
        Count:       1,    // 1 次尝试
        Interval:    1000, // 两次探测间隔 1000ms
        Concurrency: 64,   // 64 个 worker
    }
}
```

**必须区分三层默认值**：

| 参数 | `DefaultPingConfig()`（引擎/Wails 默认） | `PingService.mergeWithDefaultPingConfig`（请求中为 0 时） | 页面挂载后实际值 |
|------|------------------------------------------|--------------------------------------------------------|------------------|
| `Timeout` | 1000ms | 0 → 1000；>30000 截断为 30000 | 1000ms |
| `DataSize` | 32 | 0 → 32；>65500 截断为 65500 | 32 |
| `Count` | 1 | 0 → **3**；>1000 截断为 1000 | 1（页面挂载时调用 `GetPingDefaultConfig()` 覆盖初始值） |
| `Interval` | 1000ms | 0 → 1000；>5000 截断为 5000 | 1000ms |
| `Concurrency` | 64 | 0 保留为「自动」；>256 记录警告但不在服务层截断 | 64（同上，被 `GetPingDefaultConfig()` 覆盖） |

> 说明：`BatchPing.vue` 源码初始 `config` 为 `{Timeout:1000, Interval:1000, Count:3, DataSize:32, Concurrency:0}`，但 `onMounted` 会调用 `PingService.GetPingDefaultConfig()`，若返回值非空就整体替换为 `icmp.DefaultPingConfig()`（`Count=1`、`Concurrency=64`）。因此页面在用户未修改时的实际默认配置是上表最后一列。
>
> `PingService.StartBatchPing` 在 `config.Concurrency == 0` 时将其设为 `len(ips)` 并收敛到上限 256；`NewBatchPingEngine` 对传入的 `Concurrency > 256` 同样截断为 256。`PingSettingsModal` 允许输入 `Concurrency` 且提示 `0=自动`。

#### 2.1.2 PingOptions 与默认值

```go
type PingOptions struct {
    ResolveHostName  bool          `json:"resolveHostName"`
    DNSTimeout       time.Duration `json:"dnsTimeout"`
    EnableRealtime   bool          `json:"enableRealtime"`
    RealtimeThrottle time.Duration `json:"realtimeThrottle"`
}

func DefaultPingOptions() PingOptions {
    return PingOptions{
        ResolveHostName:  false,
        DNSTimeout:       2 * time.Second,
        EnableRealtime:   false,
        RealtimeThrottle: 100 * time.Millisecond,
    }
}
```

`PingService.mergeWithDefaultPingOptions`：`DNSTimeout == 0` 回退 `2s`、上限 `30s`；`RealtimeThrottle == 0` 回退 `100ms`、下限 `10ms`。

**页面实际发送的选项**（`BatchPing.vue`）：`resolveHostName` 初始 `false`；`enableRealtime` 初始 **`true`**（页面不会调用 `GetPingDefaultOptions` 覆盖）；`realtimeThrottle` 初始 `100`（ms）；`dnsTimeout` 固定发送 `2s`（`2 * SECOND`）。因此页面默认请求通常启用实时主机更新。

#### 2.1.3 PingConfig 边界

| 字段 | 类型 | 引擎默认 | 服务层合并/限制 | 前端设置弹窗范围 |
|------|------|----------|-----------------|------------------|
| `Timeout` | uint32 | 1000 | 0 用默认；>30000 → 30000 | 100-30000ms |
| `DataSize` | uint16 | 32 | 0 用默认；>65500 → 65500 | 32-65500 字节 |
| `Count` | int | 1 | 0 → 3；>1000 → 1000 | 1-1000 |
| `Interval` | uint32 | 1000 | 0 用默认；>5000 → 5000 | 0-5000ms |
| `Concurrency` | int | 64 | 0 表示自动（=目标数，上限 256）；>256 仅警告，引擎最终截断为 256 | 0 起，提示 0=自动 |

数据包大小提示常量（前后端一致）：`MaxAllowedDataSize = 65500`、`MaxRecommendedDataSize = 8000`、`MTULimit = 1472`。服务层在 `DataSize > 8000` 记录大数据包警告（可能因 MTU/系统资源失败），`>1472` 记录需要 IP 分片的警告；`>65500` 直接返回错误。

#### 2.1.4 PingOptions 的 DNS/实时参数

| 字段 | 默认 | 限制/行为 |
|------|------|-----------|
| `ResolveHostName` | false | 为 true 时在 ICMP 探测前并发反向 DNS 解析，结果合并进进度/最终结果 |
| `DNSTimeout` | 2s | 服务层上限 30s；0 回退 2s |
| `EnableRealtime` | false（引擎默认；页面默认 true） | 为 true 时把 `HostPingUpdate` 推到前端 |
| `RealtimeThrottle` | 100ms | 服务层下限 10ms；按目标数量自适应提高（见 3.3） |

### 2.2 结果与进度模型

#### 2.2.1 PingResult（单次 ICMP 探测）

```go
type PingResult struct {
    IP            string
    Success       bool
    RoundTripTime float64 // 毫秒，支持亚毫秒精度
    TTL           uint8
    Status        string  // 如 Success / Timeout / Network Unreachable
    Error         string
}
```

#### 2.2.2 PingHostResult（单主机聚合结果）

```go
type PingHostResult struct {
    IP       string `json:"ip"`
    HostName string `json:"hostName,omitempty"`

    Alive    bool   `json:"alive"`
    Status   string `json:"status"` // online / offline / error / pending
    ErrorMsg string `json:"errorMsg,omitempty"`

    SentCount   int `json:"sentCount"`
    RecvCount   int `json:"recvCount"`
    FailedCount int `json:"failedCount"`

    LossRate float64 `json:"lossRate"` // 0-100

    MinRtt  float64 `json:"minRtt"`            // -1 表示无效
    MaxRtt  float64 `json:"maxRtt"`
    AvgRtt  float64 `json:"avgRtt"`
    LastRtt float64 `json:"lastRtt,omitempty"`

    TTL uint8 `json:"ttl"`

    LastSucceedAt int64 `json:"lastSucceedAt,omitempty"`
    LastFailedAt  int64 `json:"lastFailedAt,omitempty"`
}
```

状态判定：初始 `pending`、`MinRtt=-1`、`SentCount=Count`；只要 `successCount > 0` 最终为 `online`（`Alive=true`），否则 `offline`；IP 无效或取消时为 `error`。`ErrorMsg` 在全部失败时取最后一次错误/状态文本。

#### 2.2.3 BatchPingProgress（批量进度）

```go
type BatchPingProgress struct {
    TotalIPs     int              `json:"totalIPs"`
    CompletedIPs int              `json:"completedIPs"`
    OnlineCount  int              `json:"onlineCount"`
    OfflineCount int              `json:"offlineCount"`
    ErrorCount   int              `json:"errorCount"`
    Progress     float64          `json:"progress"`
    IsRunning    bool             `json:"isRunning"`
    StartTime    time.Time        `json:"startTime"`
    ElapsedMs    int64            `json:"elapsedMs"`
    Results      []PingHostResult `json:"results"`
}
```

- `NewBatchPingProgress(ips)` 预分配 `Results` 并保持输入顺序，预填 `IP`、`Status="pending"`、`MinRtt=-1`；
- `SetResult(index, result)` 只接受 `Status` 为空或 `pending` 的槽位，递增 `CompletedIPs` 并按状态累加 `OnlineCount`/`OfflineCount`/`ErrorCount`，同时更新进度百分比与 `ElapsedMs`；
- `Finish()` 置 `IsRunning=false` 并更新耗时；`Clone()` 深拷贝（复制 `Results` 切片）；
- 引擎调用 `SetResult` 时由 `progressMu` 串行保护。

#### 2.2.4 HostPingUpdate 与 PartialStats

```go
type PartialStats struct {
    SentCount     int     `json:"sentCount"`
    RecvCount     int     `json:"recvCount"`
    FailedCount   int     `json:"failedCount"`
    LossRate      float64 `json:"lossRate"`
    LastRtt       float64 `json:"lastRtt"`
    MinRtt        float64 `json:"minRtt"`
    MaxRtt        float64 `json:"maxRtt"`
    AvgRtt        float64 `json:"avgRtt"`
    ErrorMsg      string  `json:"errorMsg,omitempty"`
    LastSucceedAt int64   `json:"lastSucceedAt,omitempty"`
    LastFailedAt  int64   `json:"lastFailedAt,omitempty"`
    TTL           uint8   `json:"ttl"`
}

type HostPingUpdate struct {
    IP           string       `json:"ip"`
    Index        int          `json:"index"`
    CurrentSeq   int          `json:"currentSeq"`
    PartialStats PartialStats `json:"partialStats"`
    IsComplete   bool         `json:"isComplete"`
    Timestamp    int64        `json:"timestamp"`
}
```

`SinglePingResult`（`ip`、`seq`、`success`、`roundTripTime`、`ttl`、`status`、`error`、`timestamp`）用于单次探测回调；当前 `PingService` 调用 `RunWithOptions` 时把 `OnSinglePing` 置为 nil，因此不再通过该回调发送前端事件。

#### 2.2.5 RunOptions

```go
type RunOptions struct {
    OnUpdate     func(*BatchPingProgress)
    OnSinglePing func(SinglePingResult)
    OnHostUpdate func(HostPingUpdate)
}
```

### 2.3 前端数据结构

#### 2.3.1 PingRequest

```go
// internal/ui/ping_service.go
type PingRequest struct {
    Targets   string           `json:"targets"`
    Config    icmp.PingConfig  `json:"config"`
    DeviceIDs []uint           `json:"deviceIds"`
    Options   icmp.PingOptions `json:"options"`
}
```

页面实际构造 `PingRequest` 时 `deviceIds` 固定传 `[]`：设备导入是先调用 `GetDeviceIPsForPing` 把 IP 追加到 `targetInput`，再作为 `targets` 文本提交。

#### 2.3.2 ColumnConfig 与默认列

```typescript
interface ColumnConfig {
  key: string
  label: string
  visible: boolean
  width?: number
}
```

默认列：`index`、`ip`、`hostName`（**默认隐藏**）、`status`、`successFailed`、`minLatency`、`maxLatency`、`avgLatency`、`lastLatency`、`ttl`、`lossRate`、`lastSucceedAt`（**默认隐藏**）、`lastFailedAt`（**默认隐藏**）、`errorMsg`。可见性持久化在 `localStorage` 的 `pingColumns` 键；点击保存才写入，重置会移除该键并恢复默认。

#### 2.3.3 RealtimeOverlayItem

```typescript
interface RealtimeOverlayItem {
  lastUpdateTimestamp: number
  status: 'pinging' | 'completed'
}
```

用于在 `ping:host-update` 事件期间跟踪“检测中/已完成”，按 `ip` 存储并用时间戳防乱序；`isComplete` 后固定为 `completed`，非完成事件不回退。

---

## 3 工作流程

### 3.1 启动批量 Ping 时序

```mermaid
sequenceDiagram
    participant User as 用户
    participant UI as BatchPing.vue
    participant Service as PingService
    participant Engine as BatchPingEngine
    participant Backend as icmpBackend
    participant DNS as DNS Resolver
    participant Smart as SmartPing

    User->>UI: 输入目标，点击开始
    UI->>Service: StartBatchPing(request)
    Service->>Service: resolveTargets() / 校验数量与 DataSize
    Service->>Service: mergeWithDefaultPingConfig/Options
    Service->>Engine: NewBatchPingEngine(config)
    Service-->>UI: 返回初始 BatchPingProgress
    Service->>Service: 后台 goroutine 启动
    opt ResolveHostName = true
        Service->>DNS: resolveHostNames() 并发反向解析（32 并发）
        DNS-->>Service: hostNameMap
    end
    Service->>Engine: RunWithOptions(ctx, ips, opts)
    loop 每个 IP（信号量限流）
        Engine->>Backend: PingOne(ip, timeout, dataSize) 重复 Count 次
        Backend-->>Engine: PingResult
        Engine->>Engine: 聚合 RTT/丢包统计
        Engine-->>Service: OnHostUpdate（可选）
        Service-->>UI: emit("ping:host-update")（节流）
        Engine-->>Service: OnUpdate
        Service-->>UI: emit("ping:progress")
    end
    Engine-->>Service: 最终 BatchPingProgress
    Service->>Service: Clone + 合并 DNS 主机名
    Service-->>UI: emit("ping:progress") 最终结果
    Service->>Smart: analyzeWithSmartPing(finalProgress, "default")
    Smart-->>Service: []AnalysisReport，保存为最近报告
```

### 3.2 目标解析

`PingService.resolveTargets(targets, deviceIDs)`：

1. 先遍历 `deviceIDs` 调用 `repo.FindByID`，取出非空设备 IP（查询失败的 ID 跳过）；
2. 用 `strings.FieldsFunc` 同时按换行、`,`、空格、`\t`、`;` 切分 `targets` 文本；
3. 每个片段交给 `parseTargetLine`：
   - 含 `/`：先 `security.ValidateIPOrCIDR`，再 `expandCIDR`；
   - 含 `-` 或 `~`：`parseIPRange`；
   - 其他：`security.ValidateIPv4`，仅接受单个 IPv4 地址；
4. 对所有结果按字符串去重并保持首次出现顺序；
5. `StartBatchPing` 要求最终 IP 数不为 0 且不超过 **10000**。

**CIDR 展开**（`expandCIDR`）：解析 `netip.Prefix`；地址数 `1 << (32 - bits)` 超过 **65536**（即小于 `/16`）时拒绝，提示最大支持 `/16`；`/32` 保留 1 个 IP、`/31` 保留 2 个 IP（不跳过网络/广播），`/30` 及更小前缀跳过网络地址与广播地址。

**IP 范围**（`parseIPRange`）：支持 `192.168.1.1-10`、`192.168.1.1~10` 以及完整结束 IP（如 `192.168.1.1-192.168.1.100`）；完整结束 IP 不同时要求前三段（同一 `/24`）一致；结束段必须不小于起始段；单次范围最多 256 个地址（差值 >255 报错）。

`ExpandPingTargets(targets)` 是面向 Wails 绑定的展开方法，复用 `resolveTargets` 返回 `{ips, count, message}`；不限制 10000 总数（仅受 CIDR 65536 与范围 256 限制），但会提示展开数量较多。设置弹窗在目标输入框失焦且包含 `-~/,` 时调用它，成功后把 `ips` 以换行写回输入框。

### 3.3 `StartBatchPing` 详细步骤

1. 解析目标；无有效 IP 返回错误；IP 数 >10000 返回错误；
2. 合并配置：`mergeWithDefaultPingConfig`；若 `Concurrency == 0` 则设为目标数并收敛到 `maxAutoPingConcurrency = 256`；
3. 校验 `DataSize > 65500` 返回错误；按阈值记录警告；
4. 合并选项：`mergeWithDefaultPingOptions`；
5. 加 `engineMu` 检查 `isRunningLocked()`（服务标记或当前引擎运行），已在运行则返回“批量 Ping 正在运行中，请先停止当前任务”；
6. 创建 `icmp.NewBatchPingEngine(config)`、独立的可取消 `context.Background()`、递增 `runSeq`；保存 engine/cancel/isRunning，初始化 `NewBatchPingProgress(ips)` 并尽快释放锁；
7. 启动后台 goroutine：
   - defer 中取消任务、清理 engine/cancel/isRunning（仅当 `runSeq` 仍匹配，避免旧任务清理新任务状态）；
   - 可选 DNS 预解析（`resolveHostNames`，受 `DNSTimeout` 控制；可被 `StopBatchPing` 的 `dnsCancel` 取消）；DNS 阶段若任务已被取消，克隆进度、`Finish()`、推送后直接结束；
   - 计算自适应节流；
   - 设置 `OnHostUpdate`（仅 `EnableRealtime=true`）：非 `isComplete` 事件按 IP 节流（见下），`isComplete` 事件豁免节流，最终状态始终送达；
   - 调用 `engine.RunWithOptions(taskCtx, ips, icmp.RunOptions{...})`：`OnUpdate` 中先 `Clone()`，把 DNS 主机名按 IP 合并到结果，再 `setProgress` 并 `emitProgress`；`OnSinglePing` 为 nil；
   - 引擎返回后再次深拷贝并合并主机名，设置并推送最终进度；
   - 调用 `analyzeWithSmartPing(finalProgress, "default")` 并保存诊断报告；
8. 同步方法立即返回 `GetPingProgress()`（初始进度深拷贝）。

**自适应节流**（`calculateAdaptiveThrottle`）：以 `options.RealtimeThrottle` 为基线，目标数 `<100` 时下限 50ms、`<500` 时下限 100ms、其余下限 200ms；最终取 `max(基线, 下限)`。

### 3.4 `RunWithOptions` 执行流程（`internal/icmp/engine.go`）

1. 记录日志；基于传入 ctx 派生可取消上下文；
2. 加 `runningMu`：若引擎已 `running`，拒绝新任务，释放并返回一个新的空进度（不执行探测）；否则置 `running=true`、保存 `cancel`；
3. 初始化 `NewBatchPingProgress(ips)`；defer 中统一置 `running=false`、清空 cancel、`Finish()` 进度、记录汇总日志并调用一次 `OnUpdate`；
4. IP 列表为空直接返回；
5. 并发控制：`concurrency` 取 `e.config.Concurrency`，<=0 时取 `len(ips)`，仍 <=0 时取 1；创建 channel 信号量；
6. 遍历 IP：检查取消；等待信号量时同时 select 取消信号；每个 IP 启动 goroutine：
   - 启动前若已取消，写入 `{Status:"error", ErrorMsg:"Cancelled", SentCount:1, LossRate:100}` 并回调；
   - `net.ParseIP` 失败写入 `{Status:"error", ErrorMsg:"Invalid IP address", SentCount:1, LossRate:100}`；
   - 调用 `pingHostWithOptions`；
   - 按 index `SetResult` 保持顺序；非取消状态下触发 `OnUpdate`；
7. `wg.Wait()` 后触发最终 `OnUpdate` 并返回进度；回调通过 `safeCallback` 捕获 panic。

`pingHostWithOptions`：

- 初始化结果（`SentCount=Count`、`MinRtt=-1`）；
- 循环 `Count` 次：检查取消 → 调用 `PingOne(ip, Timeout, DataSize)` → 成功累加 `successCount`、RTT 和（`rttSum`、min/max、last）、最后成功时间/TTL；失败累加 `failedCount`、最后失败时间/错误；更新 `SinglePingResult`（若回调存在）→ 每次调用后发出 `HostPingUpdate`（`SentCount=currentSeq`、部分丢包率/平均 RTT、`IsComplete=false`）；
- 若 `i < Count-1 && Interval > 0`，等待 Interval，期间可被 context 取消（取消时设置 `Cancelled` 并返回）；
- 循环结束计算 `RecvCount`/`FailedCount`/`LossRate`/`Last*`/`TTL`；有成功则 `online`，否则 `offline`；最后发出一条 `IsComplete=true` 的主机更新。

`BatchPingEngine.Stop()` 只在锁内取出 cancel 并在锁外调用取消，不直接修改 `running`；`running` 由 `RunWithOptions` 的 defer 统一清理。`GetConfig`/`SetConfig` 可用，`SetConfig` 在运行中返回错误。

### 3.5 ICMP 后端选择

- **Windows 默认构建**（`windows && !rawicmp`，`icmp_selector_default.go`）：初始化 `initWindowsBackend()`（`iphlpapi.dll` / `IcmpSendEcho`），`backendType=BackendWindowsAPI`；源码注释说明默认后端避免启动时 UAC 弹窗或 `os.Exit(0)` 强制重启；
- **`-tags rawicmp` 或非 Windows**（`icmp_selector_raw.go`）：初始化 `initRawSocketBackend()`；失败时使用 `errorBackend`，所有探测返回错误文本“ICMP Raw Socket 需要管理员/root 权限: …”；
- `privilege_windows.go` 提供 `IsAdmin()` 与 `RequestElevation()`（ShellExecuteW `runas`，成功会 `os.Exit(0)`）；当前默认后端选择逻辑不依赖管理员权限；
- 公共入口：`PingOne(ip, timeout, dataSize)` 与 `PingOneWithTTL(ip, timeout, dataSize, ttl)`；`BatchPingEngine` 的批量 Ping 仅调用 `PingOne`（不指定 TTL）。

### 3.6 DNS 反向预解析

- 在 `StartBatchPing` 后台 goroutine 中，`ResolveHostName=true` 时调用 `resolveHostNames(ctx, ips, options.DNSTimeout)`；
- 使用 `net.Resolver.LookupAddr`，每个 IP 查询受 `DNSTimeout` 控制；
- 并发上限 32（信号量），避免万级 IP 协程风暴；
- 缓存 `dnsCache map[string]dnsCacheEntry`，TTL 为 **5 分钟**；`ServiceStartup` 启动每 1 分钟清理过期条目的 goroutine，`ServiceShutdown` 停止该 goroutine；
- 解析成功写入缓存并合并到进度/最终结果；失败不写入主机名（保持空，前端显示 `-`）。

### 3.7 CSV 导出

`ExportPingResultCSV()`：

- 无进度或结果为空返回“没有可导出的结果”；
- 输出带 UTF-8 BOM（`\xEF\xBB\xBF`），使用 `encoding/csv`；
- 表头 16 列：序号、IP 地址、主机名、状态、发送次数、成功次数、失败次数、丢包率(%)、最小延迟(ms)、最大延迟(ms)、平均延迟(ms)、最后延迟(ms)、TTL、最后成功时间、最后失败时间、错误信息；
- 状态映射：`online`→在线、`error`→错误、其余（含 `offline`）→离线；
- IP/主机名/状态/错误信息经 `report.SanitizeCSVCell` 脱敏/防公式注入；RTT 负数输出 `-`，否则保留 3 位小数；时间戳为 0 输出空，否则 `2006-01-02 15:04:05`；
- 文件名：`ping_result_<YYYYMMDD_HHMMSS>.csv`；返回 `{fileName, content}`。

前端 `exportCSV()` 调用该方法后以 `text/csv;charset=utf-8;` 触发浏览器下载；无内容时提示“没有可导出的数据”。

### 3.8 事件模型（当前接线事实）

#### 3.8.1 当前运行链路：旧事件名仍在使用

| 事件名 | 数据类型 | 发送位置 | 前端监听 |
|--------|----------|----------|----------|
| `ping:progress` | `*icmp.BatchPingProgress` | `PingService.emitProgress`（`wailsApp.Event.Emit`） | `BatchPing.vue` 的 `handleProgressEvent` |
| `ping:host-update` | `icmp.HostPingUpdate` | `PingService.emitHostUpdate`（`EnableRealtime=true` 时） | `BatchPing.vue` 的 `handleHostUpdateEvent` |

`PingService` 当前仍直接通过 `wailsApp.Event.Emit("ping:progress", progress)` 和 `wailsApp.Event.Emit("ping:host-update", update)` 发送；`OnSinglePing` 为 nil，不存在单次 ping 事件。`GetPingEventTypes()` 返回 `SinglePingResult`、`HostPingUpdate`、`PartialStats` 的零值实例，仅用于促使 Wails 生成这些类型的 TypeScript 绑定。

#### 3.8.2 类型化事件基础设施（已定义/注册，当前 PingService 尚未走这条链路）

`internal/desktop/events/` 定义了：

```go
type PingHostItem struct {
    IP           string            `json:"ip"`
    Index        int               `json:"index"`
    CurrentSeq   int               `json:"currentSeq"`
    PartialStats icmp.PartialStats `json:"partialStats"`
    IsComplete   bool              `json:"isComplete"`
    Timestamp    int64             `json:"timestamp"`
}

type PingBatchUpdateEvent struct {
    Seq       uint64         `json:"seq"`
    SessionID string         `json:"sessionId"`
    Completed int            `json:"completed"`
    Total     int            `json:"total"`
    Hosts     []PingHostItem `json:"hosts"`
    Timestamp int64          `json:"timestamp"`
}
```

- 注册表（`registry.go`）注册类型化主题 `TopicPingBatchUpdate = "ping:batch-update"`（`PingBatchUpdateEvent`），**同时**保留旧事件注册：`*icmp.BatchPingProgress` → `ping:progress`、`icmp.HostPingUpdate` → `ping:host-update`；
- `BatchPublisher` 默认窗口 `80ms`，`PublishPingBatch` 在发布前统一填充单调递增 `Seq` 与 Unix 毫秒 `Timestamp`；该类还提供 `PublishTask*`、`PublishTracertUpdate` 等；
- 前端 `frontend/src/shared/api/events.ts` 的 `DesktopEventMap` 已声明 `ping:batch-update: PingBatchUpdateEvent`，但 `BatchPing.vue` 使用 `Events.On` 直接监听旧事件；
- **现状核对**：`PingService` 没有调用 `PublishPingBatch`，项目中除测试外没有 `ping:batch-update` 生产者；`PingBatchUpdateEvent` 的 `SessionID` 字段在 PingService 中尚无对应会话 ID。因此不能把 `ping:batch-update` 记作当前页面实际消费的事件。

### 3.9 前端页面行为（`BatchPing.vue` + `PingSettingsModal.vue`）

- 页面使用共享组件 `@/shared/components/ui`（`Button`、`Dialog`、`EmptyState`、`PageHeader`、`Switch`、`Input`、`Textarea`、`Alert` 等）及 `@/components/common/DualListSelector`，采用项目统一共享 UI 组件体系；
- 页头操作：设置（运行中禁用）、开始/停止；首次加载且目标为空时自动打开设置弹窗；
- 设置弹窗：目标地址 Textarea（支持单个 IP、CIDR、范围、逗号分隔，失焦自动展开语法糖）、导入设备按钮；参数：超时 100-30000ms、重试次数 1-1000、并发数（0=自动）、包大小 32-65500、发包间隔 0-5000ms；启用实时进度时显示刷新间隔 10-5000ms；解析主机名/实时进度两个开关；大数据包/高并发告警；
- 进度面板：完成数/总数、耗时、百分比进度条、在线/离线/错误计数；启用实时进度时展示 8 项统计（总 Ping 次数、成功次数、失败次数、检测中、最小/最大/平均延迟、总丢包率）；
- 结果表：按列配置显示，状态列对正在探测的主机显示“检测中”；支持列配置弹窗、导出 CSV、清空（运行中禁用列配置/清空）；
- 设备导入：`DeviceService.ListDevices()` 加载列表到 `DualListSelector`，确认后调用 `PingService.GetDeviceIPsForPing(selectedIds)`，把 IP 追加到目标文本；
- 事件与兜底：`onMounted` 订阅 `ping:progress` 与 `ping:host-update`；`ping:host-update` 以 `pendingHostUpdates` + `requestAnimationFrame` 合并应用；`ping:progress` 只覆盖已完成（`status` 非 `pending`）的槽位；轮询间隔 2 秒，若距上次事件超过 3 秒用 `GetPingProgress()` 覆盖；`onUnmounted` 取消订阅、停止轮询、清空 overlay；
- 无 SmartPing 界面：页面未引用 `smartping`、`GetSmartPingReports` 或任何诊断组件（详见第 4 节）。

### 3.10 优雅退出清理钩子（`cmd/netweaver/main.go`）

`run()` 与 `runGUI()` 注册 defer，按注释与实际 LIFO 顺序清理：

1. `taskScheduler.Stop()`（`runGUI` 中最后注册的 defer，最先执行）；
2. `fileServerService.ServiceShutdown()`；
3. `pingService.StopBatchPing()`；
4. `tracertService.StopTracert()`；
5. `taskExecutionService.Stop()`；
6. `logger.CloseFrontendLogWriter()`（`run()` 中注册）；
7. `dbs.Close()`（关闭 SNMP 与主库，`Databases.Close` 先 SNMP 后主库）。

另外，`PingService` 作为 Wails 服务实现 `ServiceStartup` / `ServiceShutdown`：启动时缓存 `application.Get()` 并启动 DNS 缓存清理 goroutine；关闭时调用 `StopBatchPing()` 并停止 DNS 清理 goroutine。`main.go` 显式注册的 `defer pingService.StopBatchPing()` 是应用退出时的兜底清理。`StopBatchPing()` 会取消 DNS、取消任务 context、调用 `engine.Stop()`，并在最多 5 秒内等待服务标记与引擎状态停止（超时只记录 WARN）。

---

## 4 智能 Ping 诊断（SmartPing）

### 4.1 引擎设计

位置：`internal/smartping/engine.go`、`rule.go`、`rules/builtin.json`；Wails 暴露层：`internal/ui/smartping_service.go`。

- 规则文件通过 `//go:embed rules/*.json` 嵌入二进制；每个 JSON 文件是 `[]SmartPingRule` 数组；
- `Engine` 使用 `sync.RWMutex` 保护规则切片；
- `NewEngine()` 创建空引擎；`LoadBuiltin()` 读取并追加所有内置规则；解析失败的文件被静默跳过；
- `GetGlobalEngine()` 是进程级单例（`sync.Once`），首次调用创建并加载内置规则（忽略 `LoadBuiltin` 错误）；
- `RegisterRule(rule)` 按 `RuleID` 覆盖已有规则或追加新规则（仅内存，不持久化）；`GetRules()` 返回规则切片副本；
- `matchRule(scene)`：先大小写不敏感精确匹配 `scene`（空场景按 `default`），再匹配 `default`，最后返回硬编码兜底 `FALLBACK-001`（丢包 1.0%、平均 RTT 80ms、抖动 30ms、失败包 1、severity=major）；
- `Analyze(res *PingHostMetric, scene)` 单目标诊断，`AnalyzeBatch(results, scene)` 批量诊断；入参 nil 返回 nil。

#### 4.1.1 规则与指标结构

```go
type Severity string
const (
    SeverityCritical Severity = "critical"
    SeverityMajor    Severity = "major"
    SeverityMinor    Severity = "minor"
    SeverityInfo     Severity = "info"
)

type PingHostMetric struct {
    IP          string  `json:"ip"`
    HostName    string  `json:"hostName,omitempty"`
    Alive       bool    `json:"alive"`
    SentCount   int     `json:"sentCount"`
    RecvCount   int     `json:"recvCount"`
    FailedCount int     `json:"failedCount"`
    LossRate    float64 `json:"lossRate"`
    MinRtt      float64 `json:"minRtt"`
    MaxRtt      float64 `json:"maxRtt"`
    AvgRtt      float64 `json:"avgRtt"`
}

type SmartPingRule struct {
    RuleID            string   `json:"ruleId"`
    Scene             string   `json:"scene"` // lan | wan | datacenter | leased_line | default | *
    Name              string   `json:"name"`
    Description       string   `json:"description"`
    MaxLossRate       float64  `json:"maxLossRate"`
    MaxAvgRTT         float64  `json:"maxAvgRtt"`
    MaxJitter         float64  `json:"maxJitter"`
    MaxFailedCount    int      `json:"maxFailedCount"`
    Severity          Severity `json:"severity"`
    DiagnosisTemplate string   `json:"diagnosisTemplate"`
    AdviceTemplate    string   `json:"adviceTemplate"`
}

type AnomalyItem struct {
    RuleID   string   `json:"ruleId"`
    Metric   string   `json:"metric"` // loss_rate | avg_rtt | jitter | failed_count
    Actual   float64  `json:"actual"`
    Limit    float64  `json:"limit"`
    Severity Severity `json:"severity"`
    Message  string   `json:"message"`
}

type AnalysisReport struct {
    IP          string        `json:"ip"`
    HostName    string        `json:"hostName,omitempty"`
    Scene       string        `json:"scene"`
    HealthScore int           `json:"healthScore"` // 0 - 100
    Status      string        `json:"status"`      // healthy | degraded | critical | unreachable
    LossRate    float64       `json:"lossRate"`
    AvgRTT      float64       `json:"avgRtt"`
    MinRTT      float64       `json:"minRtt"`
    MaxRTT      float64       `json:"maxRtt"`
    Jitter      float64       `json:"jitter"`
    Anomalies   []AnomalyItem `json:"anomalies"`
    RootCause   string        `json:"rootCause"`
    Advice      string        `json:"advice"`
}
```

#### 4.1.2 内置规则（`internal/smartping/rules/builtin.json`）

| RuleID | Scene | 名称 | MaxLossRate | MaxAvgRTT | MaxJitter | MaxFailedCount | Severity |
|--------|-------|------|-------------|-----------|-----------|----------------|----------|
| `DC-SLA-001` | `datacenter` | 数据中心超低时延与零丢包检查 | 0 | 3ms | 2ms | 0 | critical |
| `LAN-CAMPUS-001` | `lan` | 园区局域网链路质量检查 | 0 | 15ms | 10ms | 1 | major |
| `LEASED-LINE-001` | `leased_line` | 跨地域政企专线 SLA 监控 | 0.5 | 50ms | 20ms | 1 | major |
| `WAN-INTERNET-001` | `wan` | 广域网公网出口质量判定 | 3 | 120ms | 40ms | 3 | minor |
| `DEFAULT-GENERAL-001` | `default` | 通用默认连通性与抖动检查 | 1 | 60ms | 25ms | 1 | major |

### 4.2 诊断规则与评分逻辑（`Engine.Analyze`）

1. 按场景选规则；`Scene` 字段优先保留调用方传入的非空场景值；
2. 初始化报告：`HealthScore=100`、`Status="healthy"`；抖动 `Jitter = round((MaxRtt - MinRtt) * 100) / 100`（仅当 `MinRtt >= 0 && MaxRtt >= MinRtt`，否则为 0）；
3. **完全不可达**：`!Alive || LossRate >= 100.0` → `HealthScore=0`、`Status="unreachable"`、固定根因“目标节点完全不响应 ICMP (离线或沿途核心阻断)”与建议“检查对端设备电源、管理接口物理状态以及防火墙 ACL 策略”，追加一条 `loss_rate` 异常（Actual=100、Severity=critical、Limit=rule.MaxLossRate），直接返回；
4. **丢包**：`LossRate > MaxLossRate` → 扣分 `LossRate * 1.5`；严重度取规则 severity，若 `LossRate >= 10.0` 升级为 `critical`；追加 `loss_rate` 异常；
5. **平均时延**：`AvgRtt > MaxAvgRTT` → 扣分 `(AvgRtt - MaxAvgRTT) * 0.4`；严重度取规则 severity；追加 `avg_rtt` 异常；
6. **抖动**：`Jitter > MaxJitter` → 扣分 `(Jitter - MaxJitter) * 0.3`；严重度固定 `minor`；追加 `jitter` 异常；
7. **失败包数**：`MaxFailedCount >= 0 && FailedCount > MaxFailedCount` → 扣分 `FailedCount * 2.0`；严重度固定 `minor`；追加 `failed_count` 异常；
8. 健康度：`clamp(100 - deduct, 0, 100)` 取整；
9. 结论：
   - 无异常 → `healthy`，根因“各项网络质量指标均在 SLA 合规基线内”，建议“链路正常，保持周期性例行监控即可”；
   - 有异常且最终分 `<60` → `critical`，否则 `degraded`；
   - 根因/建议优先级：`LossRate > 5.0 && Jitter > MaxJitter` → 交换机拥塞/突发丢包建议查端口峰值与 QoS；`LossRate > 0 && Jitter <= MaxJitter` → 物理介质光衰/误码建议查光模块与接头；`Jitter > MaxJitter && LossRate == 0` → ECMP/路由震荡建议查下一跳均衡与 CPU；否则使用命中规则的 `DiagnosisTemplate` / `AdviceTemplate`。

### 4.3 前后端接入现状

- **后端服务**：`main.go` 创建 `smartPingService := ui.NewSmartPingService()` 并注册到 Wails 服务列表；`SmartPingService` 提供：
  - `AnalyzePing(metric *smartping.PingHostMetric, scene string) (*smartping.AnalysisReport, error)`：引擎未初始化或 metric 为 nil 返回错误；
  - `ListRules() []smartping.SmartPingRule`：返回当前加载规则副本，引擎为 nil 返回 nil；
  - `BatchAnalyze(items []BatchAnalyzeItem) ([]smartping.AnalysisReport, error)`：逐项调用 `Analyze`，`BatchAnalyzeItem` 为 `{Metric PingHostMetric, Scene string}`；
- **批量 Ping 自动诊断**：`PingService` 保存 `smartPingReports []*smartping.AnalysisReport`；每次批量完成调用 `analyzeWithSmartPing(finalProgress, "default")`，跳过空 IP，将 `PingHostResult` 转为 `PingHostMetric` 后批量诊断，保存报告；`GetSmartPingReports()` 是 Wails 可绑定方法，返回最近一次报告的切片副本（报告对象指针本身不深拷贝）；不会发送事件；
- **前端现状**：`frontend/src` 中没有 `smartping` / `SmartPing` / `GetSmartPingReports` 的引用（全局检索结果为空）；`BatchPing.vue` 未展示诊断评分、异常项或根因建议，也没有独立 SmartPing 页面/设置；审计说明：**当前尚无独立的智能 Ping 前端界面，批量 Ping 页面也未消费诊断结果**，前端仅可借助 Wails 生成的绑定在后续接入；
- 测试覆盖：`internal/smartping/engine_test.go`、`internal/ui/smartping_service_test.go`、`internal/ui/ping_smart_test.go` 验证引擎分析、规则列表、批量诊断与 `GetSmartPingReports` 存取。

---

## 5 配置与错误处理汇总

### 5.1 配置参数

| 参数 | 默认值 | 范围/约束 | 说明 |
|------|--------|-----------|------|
| `Timeout` | 1000ms | 服务层 0 用默认、>30000 截断；弹窗 100-30000ms | 单次 ICMP 探测超时 |
| `DataSize` | 32 | 0-65500；>8000 警告；>1472 提示分片 | ICMP 载荷大小 |
| `Count` | 引擎 1 / 服务层请求为 0 时 3 / 页面挂载后 1 | 服务层上限 1000；弹窗 1-1000 | 每个 IP 的探测次数 |
| `Interval` | 1000ms | 0-5000ms | 同一 IP 相邻两次探测等待 |
| `Concurrency` | 引擎 64 / 服务层 0=自动 / 页面挂载后 64 | 0=自动；自动与引擎最终上限 256；>256 服务层仅警告 | 并发探测数 |
| `ResolveHostName` | false（页面 false） | - | 反向 DNS 解析 |
| `DNSTimeout` | 2s | 0-30s | 单个反向解析超时 |
| `EnableRealtime` | 引擎 false / 页面 true | - | 是否推送主机中间更新 |
| `RealtimeThrottle` | 100ms | ≥10ms；按目标数自适应提高 | 主机更新节流基线 |

### 5.2 性能与限制

| 项目 | 数值/实现 | 说明 |
|------|-----------|------|
| 最大 IP 数 | 10000 | `StartBatchPing` 校验 |
| 最大 CIDR | /16（65536 地址） | `expandCIDR` 校验；/31、/32 不跳过端点 |
| 单次 IP 范围 | 同 /24，最多 256 个地址 | `parseIPRange` |
| 最大并发 | 256 | 自动并发与引擎配置上限 |
| DNS 缓存 TTL | 5 分钟 | 每 1 分钟清理；32 并发解析 |
| 前端轮询 | 2 秒 | 距上次事件 >3 秒才用轮询覆盖 |
| CSV | UTF-8 BOM | 16 列，含时间戳 |

### 5.3 错误处理

| 错误场景 | 处理方式 | 表现 |
|----------|----------|------|
| 目标为空/无有效 IP | `StartBatchPing` 返回错误 | 前端 toast 启动失败 |
| 无效 CIDR/范围/IP | 解析阶段返回错误 | 错误信息包含具体片段 |
| CIDR 小于 /16 | 拒绝 | “CIDR 范围过大…最大支持 /16” |
| IP 数 >10000 | 拒绝 | “IP 数量超过限制 (最大 10000)…” |
| DataSize >65500 | 拒绝 | “数据包大小超过 Windows API 限制…” |
| 数据包 >8000 / >1472 | 警告但执行 | 日志与前端提示/Alert |
| 目标不可达/超时 | 计入失败包与丢包率 | 结果 `offline` 或 `online`（部分成功） |
| 取消任务 | context 取消；未完成 IP 标记 `error`/`Cancelled` | 进度完成/前端停止 |
| 引擎初始化失败/无管理员权限（raw 后端） | `errorBackend` 返回错误 | 每 IP 状态 error，错误信息说明权限 |
| 已在运行再启动 | 服务层拒绝 | “批量 Ping 正在运行中，请先停止当前任务” |

### 5.4 并发与内存要点

- 引擎状态用 `runningMu` 保护；进度写入在 `RunWithOptions` 中用 `progressMu` 串行化；
- 回调由 `safeCallback` 捕获 panic，避免后台 goroutine 崩溃影响进程；
- DNS 缓存用 `dnsCacheMu` 保护；缓存清理 goroutine 用 `cleanupMu` 防重复启动；
- 进度每次事件通过 `Clone()` 深拷贝，`GetPingProgress()` 也返回深拷贝，避免前端/调用方与引擎共享切片竞争；
- 前端用 `requestAnimationFrame` 合并主机更新，结果表按列配置条件渲染。

---

## 6 关键文件索引

| 文件 | 职责 |
|------|------|
| `internal/icmp/engine.go` | `BatchPingEngine`、`Run`/`RunWithOptions`、并发信号量、单机聚合、`Stop`/`IsRunning` |
| `internal/icmp/types.go` | Ping/Tracert 配置、结果、进度、更新类型、默认值、`RunOptions` |
| `internal/icmp/icmp_backend.go` | `icmpBackend` 接口、`PingOne`/`PingOneWithTTL`、`errorBackend`、后端类型 |
| `internal/icmp/icmp_selector_default.go` | Windows 默认 iphlpapi 后端选择 |
| `internal/icmp/icmp_selector_raw.go` | `rawicmp`/非 Windows 的 Raw Socket 后端选择 |
| `internal/icmp/privilege_windows.go` / `privilege_other.go` | 管理员检测与 UAC/提权辅助 |
| `internal/ui/ping_service.go` | `PingService`：目标解析、配置合并、DNS、事件、CSV、SmartPing 接入 |
| `internal/smartping/engine.go` | 规则匹配、单目标/批量诊断、评分与根因推断 |
| `internal/smartping/rule.go` | SmartPing 指标/规则/异常/报告类型 |
| `internal/smartping/rules/builtin.json` | 5 条内置场景规则 |
| `internal/ui/smartping_service.go` | `AnalyzePing`/`ListRules`/`BatchAnalyze` Wails 服务 |
| `internal/ui/ping_smart_test.go`、`internal/smartping/engine_test.go`、`internal/ui/smartping_service_test.go` | 智能诊断与报告存取测试 |
| `internal/desktop/events/types.go` | `PingHostItem`、`PingBatchUpdateEvent`、`TracertUpdateEvent` 等类型化事件结构 |
| `internal/desktop/events/registry.go` | `ping:batch-update`、旧 `ping:*` 等事件注册 |
| `internal/desktop/events/publisher.go` | `BatchPublisher`（默认 80ms 窗口、`PublishPingBatch`、Seq/Timestamp 填充） |
| `cmd/netweaver/main.go` | `PingService`/`SmartPingService` 装配、Wails 注册、LIFO 退出钩子 |
| `frontend/src/views/Tools/BatchPing.vue` | 批量 Ping 页面 |
| `frontend/src/components/tools/PingSettingsModal.vue` | Ping 检测设置弹窗与语法糖展开 |
| `frontend/src/shared/api/events.ts` | 类型化桌面事件映射（含 `ping:batch-update`，页面当前未使用） |
