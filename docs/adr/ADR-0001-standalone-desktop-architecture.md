# ADR-0001：纯单机桌面端规范化重构架构决策

| 字段 | 内容 |
| :--- | :--- |
| **编号** | ADR-0001 |
| **状态** | 已采纳并落地（Accepted & Implemented） |
| **决策日期** | 2026-12-23 |
| **覆盖范围** | NetWeaverGo 桌面端整体架构（Phase 0 ~ Phase 3） |
| **关联文档** | [规范化重构架构方案与目录蓝图](../规范化重构架构方案与目录蓝图.md)、[项目架构说明书](../项目架构说明书.md) |

---

## 1. 背景（Context）

NetWeaverGo 是面向网络工程师的纯单机 Windows 桌面自动化工具，核心用于批量 SSH/Telnet/SNMP 巡检、配置下发、LLDP 拓扑发现、CEAS 硬件清单采集、配置比对与内置局域网文件服务（HTTP/FTP/TFTP/SFTP）。

在本次规范化重构启动前（2026-12 基线），代码库已积累相当成熟的协议与业务资产（Go 生产代码 243 个文件 / 58,826 行，覆盖 31 个 `internal/` 包；Go 测试 136 个文件 / 20,885 行，测试/生产比 35.5%；前端 105 个文件 / 29,316 行，18 个视图页面），但同时暴露出 5 类制约长期演进的真实结构问题：

1. **框架版本漂移**：后端依赖 `wails/v3 v3.0.0-alpha.95`，前端依赖 `@wailsio/runtime ^3.0.0-alpha.79`，长期停留在 Alpha 阶段且缺乏编译期事件契约校验。
2. **启动装配与数据依赖耦合**：`internal/config/db.go` 持有全局 `config.DB`（全仓存在 46 处 `config.DB/GetDB/SetDB` 引用）并反向 `import` 了 `alarm`、`ceas`、`inspection`、`optical` 四个业务包；`internal/fileserver/server.go` 在基础设施包内直接调用 Wails 发送事件。
3. **单文件过载与事件推送风暴**：`internal/taskexec`（`executor_impl.go` 1,545 行、`topology_builder.go` 1,457 行、`runtime.go` 1,180 行、`eventbus.go` 1,026 行）与 `internal/fileserver/web_server.go`（1,201 行）单文件过长；14 个零散事件通道存在 `map[string]interface{}` 弱类型、同事件双发以及高频逐条查库推送风险。
4. **缺少机器级架构守卫**：边界依赖人工记忆与代码评审，后端未启用自动化架构检查，前端缺失 ESLint 与单元测试。
5. **前端包体积与样式体系失控**：Element Plus 与自定义样式混用导致主包 JS 达 **1,034 kB**、CSS 达 **477 kB**，暗黑模式与组件视觉难以统一，且实际未使用 `el-date-picker`、`el-tree`、`el-cascader`、`el-transfer`、`el-upload` 等重型控件。

项目由个人/小团队长期维护，目标用户是企业内网终端上的网络工程师，因此所有架构决策必须坚持**务实、低运维故障面、高可维护性、保护现有回归测试资产**原则。

---

## 2. 核心决策（Decisions）

### 决策 1：保留纯 Go 零 CGO 协议栈与原地模块化单体

- **决定**：保持 Go 1.26 纯 Go 零 CGO 技术栈（`CGO_ENABLED=0`，使用 `glebarez/sqlite` / `modernc.org/sqlite`、`golang.org/x/crypto`、`gosnmp`、`pkg/sftp`、`ftpserverlib`、`pin/tftp` 等纯 Go 协议栈），沿用扁平的 `internal/<module>` 模块化单体结构，原地拆分巨型文件与清理边界，不重写语言、不做 31 个包跨目录四层大搬家，也不强行将 `internal/models` 的 123 处引用拆分为独立的 Domain Struct + GORM DTO。
- **落地方式**：
  - 将 `internal/fileserver/web_server.go`（1,201 行）按职责原地拆分为 `web_server.go`（307 行）、`web_handlers.go`（288 行）、`web_assets.go`（241 行）、`web_template.go`（358 行），并通过 `internal/eventport.Publisher` 解除 Wails 依赖。
  - 将 `internal/taskexec` 四个千行巨型文件原地拆分为职责单一的子文件（`executor_impl/collect/parse/artifact`、`topology_builder/edge_resolver/graph_assembly`、`runtime/runtime_control/runtime_stage_runner`、`eventbus/eventbus_projection/eventbus_snapshot`），拆分后单文件均收敛至 ≤ 455 行，完整保留全部历史单测保护网。
  - 新增 `internal/apperror` 统一结构化错误模型（`AppError{Code, Message, Details, TraceID}`）与 `internal/eventport` 传输无关事件端口。

### 决策 2：升级 Wails v3.1.0 正式版，采用原生 `application.RegisterEvent[T]` + `-tags strictevents` + 80ms `BatchPublisher`

- **决定**：放弃在进程内架设本地 Loopback HTTP/WebSocket 服务，直接升级至 **Wails `v3.1.0` 正式版**（前后端统一对齐 `v3.1.0`），基于 Wails v3 原生 Service Bindings 与强类型事件构建 IPC 通信层：
  1. 在 `internal/desktop/events/registry.go` 中通过 `application.RegisterEvent[T]` 集中声明 6 个规范强类型事件主题（`task:lifecycle`、`task:snapshot-batch`、`task:schedule`、`ping:batch-update`、`tracert:update`、`fileserver:log-batch`），并在过渡期显式保留旧事件精确负载类型注册。
  2. 在 Windows 开发构建（`build/windows/Taskfile.yml`）中默认启用 `-tags dev,strictevents`，在编译/运行期严格校验所有发射事件的名称与载荷类型一致性。
  3. 在 `internal/desktop/events/publisher.go` 实现 `BatchPublisher`（默认 **80ms** 聚合窗口 `DefaultBatchWindow = 80 * time.Millisecond`）：
     - 维护单调递增 `Seq`（`atomic.Uint64`）与串行发射保证；
     - 在时间窗口内按 `RunID` 合并 `TaskEventItem` 并归并 `SnapshotDelta.Ops`，对文件服务器日志执行批量聚合；
     - 对生命周期边界、人工决策等高优事件支持 `urgent` 立即 `Flush()`，停机 `Close()` 时排空积压事件后再退出。
  4. 将窗口与原生系统能力（定位文件、默认应用打开、原生文件/目录选择框）统一收口至 `internal/desktop/os_bridge.go`。

### 决策 3：建立 `internal/bootstrap` 唯一装配根，固化两阶段升级备份提交，消灭全局 `config.DB` 与 `config` 反向业务依赖

- **决定**：设立 `internal/bootstrap` 作为应用数据库、迁移与业务种子初始化的唯一装配根，彻底剥离 `internal/config` 对业务包的反向依赖，并推行 `*gorm.DB` 显式构造注入：
  1. **两阶段升级备份提交防线**（`internal/bootstrap/database.go`）：
     - 打开 SQLite 前先执行 `IsExistingDatabaseFile(dbPath)` 判断是否存量库；
     - 建立主库连接后先执行 `EnsurePreUpgradeBackup`，但不提前标记版本；
     - 依次执行 `config.MigrateMainDB` 与 `taskexec.AutoMigrate`；
     - **仅在所有主库迁移全部成功后**，才调用 `CommitPreUpgradeBackupVersion(mainDB)`，确保任一迁移异常时下次启动仍保留安全备份窗口；
     - 随后初始化 SNMP 独立凭据库、运行时配置管理器、高危命令校验器与业务比对快照存储，并在 `Databases.Close()` 中确保双库有序关闭。
  2. **解除 `config` 反向依赖**（`internal/bootstrap/seeds.go`）：将风险命令、BOM 观察清单、巡检模板与多语言文案、设备能力、告警规则、弱光检测规则等 8 项种子初始化统一收口到 `bootstrap.SeedAll(db)`，`internal/config` 不再 `import` `alarm`、`ceas`、`inspection`、`optical` 任何业务包。
  3. **消除生产代码全局 DB 访问**：业务服务与仓储改为显式传入 `*gorm.DB`，禁止在生产代码中新增或散落访问 `config.DB` / `config.GetDB` / `config.SetDB` / `config.SNMPDB`（由架构守卫强制拦截）。

### 决策 4：建立 `internal/archguard` + `.golangci.yml`（`depguard`）双层机器守卫

- **决定**：将架构红线固化为自动化测试与静态分析门禁，而非依赖口头规范：
  1. **`internal/archguard/arch_guard_test.go`（零外部工具依赖的 AST 守卫）**：直接集成在 `go test ./...` 中，使用标准库 `go/parser` + `go/ast` 扫描全仓非测试 `.go` 生产源码，自动拦截三类违规：
     - Wails 依赖越界：仅允许 `cmd/netweaver`、`internal/desktop`（及过渡期登记的 `internal/ui`）引入 `github.com/wailsapp/wails`；
     - `internal/config` 反向业务依赖：仅允许引入 `config`/`logger`/`models`/`security` 基础包（且已将既有 `device` 依赖冻结到单个文件 `device_profile.go`）；
     - 生产代码全局 DB 访问：禁止业务包引用 `config.DB`/`GetDB`/`SetDB`/`SNMPDB`（仅 `internal/config`、`internal/bootstrap` 与登记的过渡兼容点放行）。
  2. **`.golangci.yml`（golangci-lint v2 配置）**：启用 `depguard`、`errcheck`、`errorlint`、`gocognit`（复杂度阈值 30）、`govet`、`revive`、`staticcheck`，通过 `task lint:go:strict` 与 CI 联动强化静态约束。
  3. **前端同步补齐门禁**：在 `frontend/eslint.config.js` 中使用 ESLint Flat Config 强制新架构目录禁止 `any`、禁止业务代码绕过 `src/shared/api` 直接引入 `@wailsio/runtime`、禁止 `src/shared` 反向依赖 `src/features`，并接入 `vue-tsc` 类型检查与 `Vitest` 单测。

### 决策 5：前端全面清退 Element Plus，迁至 `Vue 3 + shadcn-vue (Reka UI) + Tailwind CSS v4 + @lucide/vue + TanStack Table/Virtual + Zod + Vitest`

- **决定**：彻底移除 `element-plus` 与 `@element-plus/icons-vue`，统一收口到以语义化 Design Tokens 为核心的轻量现代前端技术栈：
  - **基础组件原语**：基于 `Reka UI`（`reka-ui`）+ `Tailwind CSS v4` + `class-variance-authority` + `tailwind-merge` 在 `frontend/src/shared/components/ui/` 下建设 15 个自主可控原语组件（`Alert`、`Badge`、`Button`、`Card`、`Checkbox`、`ConfirmDialog`、`Dialog`、`EmptyState`、`Input`、`Select`、`Switch`、`Tabs`、`Textarea`、`Toaster`、`Tooltip`），图标统一迁至 `@lucide/vue`。
  - **共享复杂组件与底座**：封装 `DataTable.vue`（`@tanstack/vue-table` + `@tanstack/vue-virtual`）、`LogViewer.vue`、`CodeDiff.vue`，统一 `shared/api/{invoke,events,os}.ts` 与 `shared/composables/{useAsyncAction,useToast,useZodForm}.ts`（基于 `Zod` 校验）。
  - **克制选型减法**：不引入 VeeValidate（以轻量 `useZodForm` 替代）、不引入 Vue Query（进程内 IPC 延迟 <1ms，避免与 Pinia 实时快照两套缓存冲突）、不引入重型 E2E 框架（以高速 `Vitest + @vue/test-utils + happy-dom` 保障核心模块质量）。
  - **实测瘦身收益**：全仓 18 个视图彻底清除 Element Plus 引用（`0` 处残留），构建产物主包 JS 从 **1,034 kB 降至 161 kB**（约 `-84.4%`），主包 CSS 从 **477 kB 降至 134 kB**（约 `-71.9%`）。

---

## 3. 备选方案与否决原因（Alternatives Considered & Rejected）

| 决策领域 | 被否决的备选方案 | 否决原因 |
| :--- | :--- | :--- |
| **后端语言与包结构** | 全量迁移至 Rust（如 Tauri + Rust 重写协议栈） | 现有纯 Go 零 CGO 网络协议栈（SSH 兼容老旧交换机算法协商、SNMP、ICMP、Telnet、SFTP/FTP/TFTP、CLI 解析与 136+ 单元测试）已是高价值成熟资产；全量迁移成本极高、风险不可控且无真实性能瓶颈需要 Rust 解决。 |
| **后端目录重构** | 将 31 个 `internal/` 包按 Clean/DDD 强拆为 `domain / application / infrastructure / interfaces` 四层目录并拆分 123 处 `models` | 大规模文件搬家会破坏 git 历史追溯、引爆大面积 import 冲突与数千行机械 struct 互转样板代码，对个人/小团队维护属于典型过度设计。 |
| **桌面端前后端通信** | 内嵌本地 Loopback HTTP/WebSocket 服务器 + Huma/OpenAPI/JSON Schema 生成链 + Session Token 鉴权 | 网工企业内网 Windows 环境普遍存在 **PAC/HTTP 代理劫持 `127.0.0.1`**、EDR/终端防火墙弹窗拦截与端口冲突风险；同时额外增加握手启动瀑布流和多套契约工具链维护成本，在纯单机桌面定位下弊远大于利。 |
| **数据库与初始化管理** | 保留全局 `config.DB` 与 `config.InitDB()` 隐式串行初始化 | 全局隐式状态导致测试并发串扰与初始化顺序脆弱；`config` 反向依赖多个业务包造成循环依赖隐患，且难以在单测中验证“迁移失败不提前标记备份版本”的两阶段安全语义。 |
| **架构约束手段** | 仅靠文档约定与人工 Code Review 把控分层边界 | 人工约束在迭代数月后必然退化；没有集成进 `go test` 与 linter 的红线无法阻断新代码回流全局 DB 或在业务包里偷引 Wails。 |
| **前端 UI 与生态选型** | ① 继续保留 Element Plus；② 引入全套 VeeValidate + TanStack Vue Query + Playwright | ① Element Plus 导致 1 MB+ 级主包膨胀且与 Tailwind v4 样式/暗黑变量冲突；② 纯单机进程内 IPC 无需重型 HTTP 缓存层，表单与测试规模亦无需重型框架堆砌，精简组合更易长期演进。 |

---

## 4. 影响与约束（Consequences & Constraints）

### 4.1 正向收益

- **构建与交付极简化**：保持 `CGO_ENABLED=0` 单文件 `netweavergo.exe` 编译与 NSIS/MSIX 打包链路，无本地控制端口监听，企业内网终端零代理/防火墙干扰。
- **前端体积与渲染体验跃升**：主包 JS 缩减 **84.4%**（1,034 kB → 161 kB）、CSS 缩减 **71.9%**（477 kB → 134 kB），全站统一 Tailwind v4 语义 Token 与亮/暗主题，高并发任务通过 80ms `BatchPublisher` 避免 WebView2 刷屏卡顿。
- **测试保护网与工程门禁双加强**：Go 测试文件从 136 增至 **144** 个（含 `archguard` 边界测试、`bootstrap` 两阶段备份测试、`BatchPublisher` 节流合并测试等），前端从零建立 **4** 套 Vitest 自动化测试及 ESLint + `vue-tsc` 校验。
- **可维护性显著改善**：`taskexec` 与 `fileserver` 五个千行巨型文件全部拆解至 ≤ 455 行，职责边界与数据流向清晰可追踪。

### 4.2 已知权衡与显式登记的过渡债

本次重构坚持务实渐进原则，以下过渡项被**显式收敛并纳入 `archguard` 白名单受控管理**，禁止扩散，留待后续迭代按需收口：

1. **桌面适配层过渡白名单**：`internal/ui/` 目前仍在 `internal/archguard/arch_guard_test.go` 与 `.golangci.yml` 的过渡白名单中；新增桌面能力应优先沉淀至 `internal/desktop/` 或纯净业务包，严禁在业务/协议包中引入 Wails。
2. **遗留全局 DB 单点白名单**：`internal/repository/device_repository.go` 为唯一保留在 `archguard` 过渡白名单中的仓储文件（用于兼容旧无参构造路径），其余全部生产代码已受 `archguard` 强制阻断。
3. **事件双轨过渡注册**：`internal/desktop/events/registry.go` 在 6 个强类型事件之外保留了旧事件主题注册，以保证 `-tags strictevents` 零告警并兼容尚未彻底下线的旧事件桥接路径；待前端全部消费端切换到强类型批量主题后即可一键移除。

### 4.3 后续演进必须遵守的架构约束

1. **零 CGO 铁律**：新增 Go 依赖不得引入 CGO，保持 `CGO_ENABLED=0` 在 Windows 环境下原生可构建。
2. **依赖方向铁律**：`go test ./internal/archguard/...` 必须持续保持全绿；不得放宽 `internal/config` 导入白名单，不得在业务包中新增 Wails 或全局 `config.DB` 引用。
3. **启动与升级安全铁律**：涉及数据库 Schema 变更必须通过 `internal/bootstrap.InitDatabases` 的两阶段升级备份提交链路，禁止绕过 `bootstrap` 自行打开或迁移主库。
4. **强类型事件铁律**：新增前后端推送事件必须在 `internal/desktop/events/registry.go` 使用 `application.RegisterEvent[T]` 注册，并通过 `dev,strictevents` 编译验证；高频推送事件必须经 `BatchPublisher` 节流合并。
5. **前端边界铁律**：禁止重新引入 Element Plus 或其他重型组件库；新增 UI 优先复用 `frontend/src/shared/components/` 与 `frontend/src/shared/api/`，并满足 `npm run lint`、`npm run typecheck` 与 `npm run test` 门禁。
