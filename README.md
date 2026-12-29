<div align="center">

# 🕸️ NetWeaverGo

**面向网络工程师的桌面级网络自动化编排与配置集散引擎**

基于 Go + Vue 3 + Wails v3 构建，支持批量管理网络设备（交换机/路由器），提供大规模并发命令执行、配置备份、配置生成、拓扑发现、设备巡检、硬件清单、报文解码、SNMP 即时查询以及智能异常干预能力。

[![Go](https://img.shields.io/badge/Go-1.26-00ADD8?style=flat-square&logo=go&logoColor=white)](https://go.dev/)
[![Vue.js](https://img.shields.io/badge/Vue.js-3.5-4FC08D?style=flat-square&logo=vue.js&logoColor=white)](https://vuejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Wails](https://img.shields.io/badge/Wails-v3.1.0-FF6B6B?style=flat-square&logo=wails&logoColor=white)](https://wails.io/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.2-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Reka UI](https://img.shields.io/badge/Reka_UI-2.12-1F2937?style=flat-square)](https://reka-ui.com/)
[![SQLite](https://img.shields.io/badge/SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://www.sqlite.org/)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](https://opensource.org/licenses/MIT)

`v1.1.0` · [核心特性](#-核心特性) · [快速开始](#-快速开始) · [架构概览](#-架构概览) · [项目结构](#-项目结构) · [文档](#-文档) · [贡献指南](#-贡献指南)

</div>

---

## 📖 项目简介

**NetWeaverGo** 是一款基于 Go + Vue 3 开发的桌面级网络自动化编排与配置集散引擎，专为网络工程师设计。采用 Wails v3 框架实现前后端一体化桌面应用，支持批量管理网络设备（交换机/路由器），提供大规模并发命令执行、配置备份、配置生成、拓扑发现、设备巡检、硬件清单、报文解码、SNMP 即时查询以及智能异常干预功能。

### 🎯 目标用户

- **网络工程师** — 日常设备管理与配置
- **网络运维团队** — 批量设备维护、巡检与交付验收
- **网络架构师** — 网络拓扑发现、配置比对与规划核对

### 💡 核心价值

- **高效并发** — Worker Pool / 信号量并发模型 + 令牌桶限流，轻松管理数百台设备
- **智能交互** — 全自动终端交互、智能翻页检测、提示符识别、单设备级挂起与人工决策
- **可视化拓扑** — 基于 LLDP/CDP/ARP/FDB 多源融合的网络拓扑自动构建、候选评分与决策追溯
- **全链路可观测** — 任务事件总线、实时快照、RunID 分桶指标、脱敏日志与升级前自动备份
- **本地化桌面体验** — 基于 Wails v3.1.0 的 Windows 桌面应用，前端采用 Reka UI + Tailwind CSS v4

---

## ✨ 核心特性

| 模块 | 能力说明 |
|------|----------|
| **设备管理** | 设备资产 CRUD、批量导入/导出、设备画像（厂商级 PTY/提示符/分页/初始化命令）、SSH/Telnet 双协议、跳板机/代理/字符集支持 |
| **任务编排与执行** | 统一任务运行时，支持 6 类任务（normal/topology/backup/ceas/inspection/bizcompare）；10 个阶段执行器；定时调度（5 字段 Cron + 一次性调度）；EventBus 事件系统 + SnapshotHub 实时快照；状态机与单设备挂起决策 |
| **命令组与任务模板** | 命令模板的创建、编辑、标签分类；支持多行命令、分隔符配置；任务组绑定设备组/命令组或任务项 |
| **设备巡检** | 内置 4 套模板（General/CE/S/AR）与 12 条专家检查项，另有 62 条内置 DSL 规则；支持单阶段与三阶段编排（采集 → 解析 → 判定，采集完成即释放设备连接）；8 种标准结论码、多语言（中/EN）CSV/JSON 报表、分组树与举证追因 |
| **硬件清单（CEAS）** | 网络设备电子标签（`display elabel`）层级化解析、机框/槽位/板卡/端口物理树、ESN 序列号提取、BOM 批次预警（内置 36 条观察清单种子）、CSV 报表与即时任务下发 |
| **报文解码** | 5 层 73 个已注册协议解析器（链路 20 / MPLS 3 / 网络 20 / 传输 3 / 应用 27）；链路优先评分式自动识别；内置华为《报文详细介绍》219 篇文档与 64 张配图；支持 PCAP/PCAPNG 导入与样本库 |
| **拓扑发现与可视化** | 多源融合：LLDP/CDP 邻居 → ARP 表 → FDB 表 → 接口/聚合信息；候选边评分、冲突消解、决策轨迹与证据链；Cytoscape.js 可视化 |
| **配置生成（ConfigForge）** | 模板 + 变量 → 范围/等差数列展开 → 精确变量替换 → 批量配置块生成 |
| **配置比对（Plan Compare）** | 导入 CSV 规划文件 → 解析规划链路 → 与实际拓扑匹配；输出 missing_link / unexpected_link / interface_mismatch 等差异报告，支持 JSON/CSV/HTML 导出 |
| **业务变更比对** | 变更前后设备快照（S / NE-SR / CE 三个产品域、3 套内置场景）；added/deleted/modified/drift 差异类型；接口/路由/二层影响分级；数值漂移阈值可配置；CSV 导出 |
| **SNMP 即时查询** | v1/v2c/v3 GET/WALK/设备信息采集；批量上线确认（并发限流 + 逐项容错）；凭据 AES-256-GCM 加密存储于独立 `snmp.db` |
| **文件服务器** | 统一管理 SFTP、FTP、TFTP、HTTP（Web 文件浏览）4 种协议；路径安全校验；实时日志事件批量推送 |
| **网络工具** | 批量 Ping（并发/超时/包大小/次数可配）、智能 Ping 诊断（5 条内置规则、健康评分与根因建议）、路径探测（Traceroute + GeoIP）、IPv4/IPv6 子网计算器、报文解码 |
| **告警与专项分析** | 19 条内置告警规则、10 分钟时间窗归并、故障现象持久化与幂等重算；光模块弱光/健康检测（绝对 dBm 与百分比偏离双模式）；硬件清单 BOM 预警 |
| **安全与治理** | 28 条内置高危命令规则（block/confirm/warn）、信任清单、一次性临时放行、审批留痕；分厂商敏感信息脱敏（585 条规则）与导出前 CRITICAL 阻断；SSH 主机密钥校验；OSBridge 文件类型白名单与 URL 协议限制；PCAP 导入路径安全校验 |
| **运行可观测与加固** | RunID 分桶指标（缓存命中、风险命令、解析引擎、巡检结果等）；类型化桌面事件按 80ms 批处理；执行回显目录按「任务名-时间戳」命名，辅助日志归档至 `system_logs/`，按设备释放日志写句柄；升级前主库自动备份（保留 5 份） |

---

## 🛠️ 技术栈

### 后端

| 技术 | 版本 | 用途 |
|------|------|------|
| [Go](https://go.dev/) | 1.26.0 | 主要编程语言 |
| [Wails](https://wails.io/) | v3.1.0（GA） | 桌面应用框架（Go ↔ WebView 桥接） |
| [GORM](https://gorm.io/) | v1.31.1 | ORM 框架 |
| [SQLite (glebarez/sqlite)](https://github.com/glebarez/sqlite) | v1.11.0 | 嵌入式数据库（主库 + SNMP 凭据库） |
| [golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto) | v0.57.0 | SSH/SFTP 客户端实现 |
| [github.com/pkg/sftp](https://github.com/pkg/sftp) | v1.13.10 | SFTP 文件传输 |
| [github.com/gosnmp/gosnmp](https://github.com/gosnmp/gosnmp) | v1.43.2 | SNMP v1/v2c/v3 协议 |
| [github.com/robfig/cron/v3](https://github.com/robfig/cron) | v3.0.1 | Cron 调度器（任务定时执行） |
| [github.com/fclairamb/ftpserverlib](https://github.com/fclairamb/ftpserverlib) | v0.30.0 | FTP 服务器 |
| [github.com/pin/tftp/v3](https://github.com/pin/tftp) | v3.2.0 | TFTP 服务器 |
| [github.com/spf13/afero](https://github.com/spf13/afero) | v1.15.0 | 文件系统抽象 |
| [golang.org/x/net](https://pkg.go.dev/golang.org/x/net) | v0.60.0 | 网络协议基础库（含文档构建工具依赖） |
| [golang.org/x/text](https://pkg.go.dev/golang.org/x/text) | v0.42.0 | 字符编码/文本处理（文档构建工具依赖） |
| [golang.org/x/time](https://pkg.go.dev/golang.org/x/time) | v0.15.0 | 令牌桶限流 |
| [github.com/google/uuid](https://github.com/google/uuid) | v1.6.0 | UUID 生成 |

### 前端

| 技术 | 版本 | 用途 |
|------|------|------|
| [Vue.js](https://vuejs.org/) | 3.5.25 | 前端框架（Composition API） |
| [TypeScript](https://www.typescriptlang.org/) | 5.9.3 | 类型安全 |
| [Vite](https://vitejs.dev/) | 7.3.1 | 构建工具 |
| [Tailwind CSS](https://tailwindcss.com/) | 4.2.1 | 原子化 CSS 框架 |
| [Reka UI](https://reka-ui.com/) | 2.12.0 | 无样式可访问性原语（shadcn-vue 风格基础组件） |
| [Pinia](https://pinia.vuejs.org/) | 3.0.4 | 状态管理 |
| [Vue Router](https://router.vuejs.org/) | 4.6.4 | 路由管理（Hash 模式） |
| [@tanstack/vue-table](https://tanstack.com/table) | 8.21.3 | 表格状态与排序/筛选 |
| [@tanstack/vue-virtual](https://tanstack.com/virtual) | 3.14.4 | 虚拟滚动（大表格/日志场景） |
| [zod](https://zod.dev/) | 4.6.7 | 运行时表单/数据校验 |
| [@lucide/vue](https://lucide.dev/) | 1.96.0 | 图标库 |
| [Cytoscape.js](https://js.cytoscape.org/) | 3.33.1 | 拓扑图可视化引擎 |
| [@wailsio/runtime](https://www.npmjs.com/package/@wailsio/runtime) | 3.1.0 | Wails 前端运行时（Go ↔ WebView 通信） |
| [Vitest](https://vitest.dev/) | 5.1.2 | 前端单元测试 |

> 前端已完成 UI 体系升级：**已彻底移除 Element Plus**，统一使用 `shared/components/ui` 下基于 Reka UI 的 shadcn-vue 风格基础组件。

---

## 📡 厂商支持

| 厂商 | 设备画像 | 内置 CLI 解析模板 | XML 配置解析（第四引擎） |
|------|----------|-------------------|--------------------------|
| **华为 (Huawei)** | ✅ | `huawei.json` | ✅ 15 条 `display` 命令规则 |
| **华三 (H3C)** | ✅ | `h3c.json` | ✅ 8 条 `display` 命令规则 |
| **思科 (Cisco)** | ✅ | `cisco.json` | — |
| **锐捷 (Ruijie)** | — | — | ✅ 8 条 `show` 命令规则 |
| **中兴 (ZTE)** | — | — | ✅ 13 条 `show` 命令规则 |
| **Linux / 通用设备** | ✅（画像兜底） | `default.json` | — |

设备画像内置 huawei、h3c、cisco、linux、generic、default 六类；解析引擎还包含 `default.json` 通用兜底模板。

---

## 🚀 快速开始

### 环境要求

| 依赖 | 版本要求 | 说明 |
|------|----------|------|
| **Go** | >= 1.26 | 后端运行环境 |
| **Node.js** | >= 22（Vite 7 最低 20.19+ / 22.12+） | 前端构建环境；发布工作流固定使用 Node 22 |
| **npm** | >= 9 | 前端包管理 |
| **Wails CLI** | v3.1.0（命令为 `wails3`） | 桌面应用框架与绑定/资源生成 |

### 安装步骤

1. **克隆仓库**

```bash
git clone https://github.com/your-username/NetWeaverGo.git
cd NetWeaverGo
```

2. **安装 Wails CLI**（如未安装）

```bash
go install github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0
```

3. **安装前端依赖**

```bash
cd frontend && npm ci && cd ..
```

4. **构建与运行**（Windows 一键编译）

```bat
:: 生产构建（默认，隐藏控制台窗口，注入版本号）
build.bat

:: 调试构建（显示控制台窗口，保留调试信息）
build.bat debug
```

脚本会自动完成：停止旧进程 → 检查/安装前端依赖 → 生成 Wails TypeScript 绑定 → 运行前端 ESLint 与 Vitest 质量门禁 → 构建前端（`vue-tsc` + `vite build`）→ 生成 Windows 图标与 `.syso` 资源 → 编译 Go 可执行文件，产物输出至 `build\bin\netweavergo.exe`。

### GitHub Release 自动发布

[`.github/workflows/release.yml`](.github/workflows/release.yml) 提供 Windows amd64 自动发布流水线：

- 触发方式：推送 `v*` 标签，或在 Actions 中手动指定已有标签（如 `v1.1.0`）
- 安装 Go（读取 `go.mod`）、Node 22、Wails CLI v3.1.0
- 生成绑定、`npm ci`、`npm run lint`、`npm run test`、`npm run build`
- 生成图标与 `amd64` `.syso` 资源，以 `-tags production -trimpath -ldflags="-w -s -H windowsgui -X main.version=<tag版本>"` 编译
- 打包 `NetWeaverGo-<tag>-windows-amd64.zip` 与 `SHA256SUMS.txt`，通过 `gh release create/upload` 发布

### 运行时数据目录

应用运行后在可执行文件所在目录生成 `netWeaverGoData/` 数据目录（可通过系统设置切换并持久化到 `storage_root.json`）：

```
netWeaverGoData/
├── db/
│   ├── netweaver.db                 # 主库（设备/任务/巡检/告警/拓扑/配置等）
│   └── snmp.db                      # SNMP 凭据独立库
├── logs/
│   ├── app.log                      # 后端日志（统一脱敏）
│   └── frontend.log                 # 前端日志（10MB 轮转，保留 5 份）
├── backup/
│   ├── config/                      # 配置备份
│   └── db/                          # 升级前主库自动备份（netweaver_<版本>_<时间戳>.db）
├── execution/
│   └── <任务名>-<YYYYMMDD_HHMMSS>/   # 设备回显 detail 位于根目录；summary/journal/raw 归档于 system_logs/
├── topology/
│   ├── raw/                         # 拓扑原始输出
│   └── normalized/                  # 规范化输出
├── ceas/<taskID>/<deviceIP>/        # CEAS 硬件清单原始回显
├── inspection/
│   ├── <taskID>/<deviceIP>/         # 巡检原始回显/报告
│   └── dsl_rules_imported.json      # 持久化的导入 DSL 规则（重启恢复）
├── snmp/snmp_key.bin                # SNMP 凭据加密密钥（需与数据一并备份）
├── ssh/known_hosts                  # SSH 主机密钥
└── storage_root.json                # 数据根目录引导配置
```

### 升级与回滚

- **升级（旧库 → 新程序）**：直接替换程序并启动即可。启动时会先检测既有主库，在**执行任何表结构迁移之前**自动备份到 `netWeaverGoData/backup/db/`，随后执行版本化 SQL 迁移与 GORM 自动迁移（只增不减，旧数据不受影响）。
- 备份文件保留最近 **5** 份，命名为 `netweaver_<版本>_<时间戳>.db`（并含一致性所需的 `-wal/-shm`）。
- 备份失败（如磁盘不可写）**不会阻断启动**，仅记录告警日志；迁移全部成功后才回写「已备份版本」标记，避免迁移失败时误判。
- **回滚（新库 → 旧程序）不承诺兼容**：新版写入的新表/新列会被旧程序忽略。若确需回滚，请先停止程序，用 `backup/db/` 中对应备份覆盖 `db/netweaver.db`（同时删除同目录下的 `netweaver.db-wal` / `netweaver.db-shm`）后再运行旧程序。

---

## 📂 项目结构

```
NetWeaverGo/
├── cmd/netweaver/              # 应用入口（main.go，注册 25 个 Wails 服务）
├── internal/                   # 37 个后端包
│   ├── alarm/                  # 告警规则匹配、时间窗归并与故障现象持久化
│   ├── apperror/               # 跨层应用错误（code/message/details/traceId）
│   ├── archguard/              # 架构边界守卫（仅测试：Wails/config/DB 依赖约束）
│   ├── bizcompare/             # 业务变更前后快照、差异与影响分析
│   ├── bootstrap/              # 启动装配、双库初始化、迁移前备份与种子加载
│   ├── ceas/                   # 硬件清单（elabel/ESN/BOM 批次预警）
│   ├── config/                 # 路径、设置、数据库、迁移、设备画像、运行时配置、备份
│   ├── connutil/               # SSH/Telnet 统一连接接口、工厂、跳板机与代理
│   ├── desktop/                # OSBridge 原生桌面能力与类型化桌面事件
│   ├── device/                 # 设备形态认知、系列归一化与画像/能力注册表
│   ├── eventport/              # 传输无关的事件发布端口（Publisher 抽象）
│   ├── executor/               # 设备命令执行引擎（CLIChannel/StreamTransport/命令缓存/风险校验）
│   ├── fileserver/             # SFTP/FTP/TFTP/HTTP 文件服务器与路径安全
│   ├── forge/                  # 配置生成器（ConfigForge 模板引擎）
│   ├── icmp/                   # ICMP 引擎（批量 Ping + Traceroute）
│   ├── inspection/             # 设备巡检结果模型、判定引擎、DSL 解释器与导出
│   ├── logger/                 # 多级日志、前端日志写入与全局脱敏
│   ├── matcher/                # 提示符/分页/确认/错误匹配与影子对比
│   ├── metrics/                # RunID 分桶运行指标（零外部依赖）
│   ├── models/                 # GORM 数据模型与表定义
│   ├── normalize/              # 接口名与 ifType 归一化
│   ├── optical/                # 光模块弱光与健康检测
│   ├── packetdoc/              # 内嵌协议文档仓库与 PCAP/PCAPNG 解析
│   ├── parser/                 # CLI 解析引擎（regex/aggregate/tree/XML 四引擎）
│   ├── plancompare/            # 规划链路导入与拓扑差异比对
│   ├── report/                 # 执行报告/日志会话、分厂商脱敏与导出校验
│   ├── repository/             # 数据访问层（Repository 模式）
│   ├── security/               # 参数校验（IP/CIDR/端口/VLAN/接口/命令/路径/槽位）
│   ├── sftputil/               # SFTP 客户端封装
│   ├── smartping/              # 智能 Ping 诊断规则、评分与建议
│   ├── snmp/                   # SNMP 即时查询与凭据 AES-256-GCM 加密
│   ├── sshutil/                # SSH 客户端（算法预设、主机密钥、字符集、跳板）
│   ├── taskexec/               # 统一任务执行运行时、调度器与拓扑构建（核心引擎）
│   ├── telnetutil/             # Telnet 协议客户端
│   ├── terminal/               # 终端仿真（ANSI 解析、行缓冲、重放器）
│   ├── ui/                     # 24 个 Wails UI 服务
│   └── utils/                  # 通用工具（timeutil）
├── tools/                      # 4 个离线工具
│   ├── build_packet_docs/      # 华为 HedEx 报文文档 → 可 embed 资产
│   ├── convert_profiles/       # eDeskPro 设备画像/能力 XML/JSON → 内置注册表
│   ├── convert_sensitive/      # 敏感命令 XML → 分厂商脱敏规则 JSON
│   └── re2scan/                # Go RE2 正则兼容性静态扫描器
├── frontend/                   # Vue 3 前端
│   └── src/
│       ├── App.vue/main.ts     # 壳层（标题栏 + 侧边栏 + 路由视图）
│       ├── bindings/           # Wails 自动生成的 Go→TS 绑定
│       ├── components/         # 业务组件（common/device/task/topology/forge/network/tools/settings/inspection）
│       ├── composables/        # 组合式函数（9 个）
│       ├── config/             # 导航配置（16 个导航页）
│       ├── features/           # 特性模块（packet-decoder：引擎/解析器/组件/样本/测试）
│       ├── router/             # Vue Router 路由（Hash 模式，含重定向）
│       ├── services/           # API 服务层（api/snmp/inspection/hardwareInventory）
│       ├── shared/             # 共享 API（invoke/events/os/packetDecoder）、UI 基础组件、组合式函数与工具
│       ├── stores/             # Pinia 状态管理（taskexecStore）
│       ├── styles/             # Tailwind v4 分层样式（foundation/themes/utilities）
│       ├── types/              # 前端视图/表单类型
│       ├── utils/              # 日志、错误处理与指标工具
│       └── views/              # 路由页面（Devices/Tasks/Inspection/HardwareInventory/Settings/SNMPQuery/Tools 等）
├── docs/                       # 项目文档
│   ├── 项目架构说明书.md
│   └── 功能模块说明书/          # 18 份功能模块文档
├── build/                      # 构建配置、图标与 Windows 清单
├── testdata/                   # 测试数据（parser/device/executor/topology/ceas/regression）
├── .github/workflows/          # GitHub Actions（release.yml）
├── config.yml                  # Wails 应用配置
├── build.bat                   # Windows 一键编译脚本
├── go.mod                      # Go 模块定义
└── README.md
```

---

## 🏗️ 架构概览

### 整体架构

```mermaid
graph TB
    subgraph Frontend["前端层（Vue 3 + TypeScript）"]
        Views[路由页面 / Views]
        Shared[shared 基础组件与 API]
        Feature[packet-decoder 特性模块]
        Store[Pinia Store]
        Router[Vue Router]
    end

    subgraph Bridge["Wails v3 桥接"]
        Bindings[自动生成的 TS 绑定]
        Events[类型化桌面事件]
    end

    subgraph Services["服务层"]
        OSBridge[OSBridge 桌面桥接]
        UI[24 个 UI 服务]
    end

    subgraph Core["核心引擎层"]
        Bootstrap[Bootstrap 双库初始化]
        Runtime[TaskExecutionService / RuntimeManager]
        Compiler[编译器注册表]
        EventBus[EventBus + SnapshotHub]
        Inspection[巡检引擎 + DSL]
        PacketDoc[PacketDoc 文档与 PCAP]
        OtherModules[告警 / 弱光 / 业务比对 / 智能 Ping / CEAS]
    end

    subgraph Executor["设备执行层"]
        DeviceExec[DeviceExecutor]
        Channel[CLIChannel + StreamTransport]
        Parser[ParserManager 四引擎]
        Builder[TopologyBuilder]
    end

    subgraph Infra["基础设施层"]
        Conn[connutil / SSH / Telnet / SFTP]
        DB[(SQLite 主库 + snmp.db)]
        Log[Logger / Report / 脱敏]
        Metrics[RunID 指标]
    end

    Views --> Shared
    Views --> Feature
    Shared --> Bindings
    Feature --> Bindings
    Bindings --> OSBridge
    Bindings --> UI
    Events --> Store
    UI --> Core
    OSBridge --> Core
    Core --> Executor
    Core --> Infra
    Executor --> Conn
    Executor --> Log
    Core --> DB
    Core --> Metrics
```

### 关键架构设计

| 设计要点 | 说明 |
|----------|------|
| **前后端通信** | Wails 桥接：前端通过自动生成的 TypeScript 绑定调用 Go 方法；`shared/api/invoke.ts` 统一错误解析、日志与 Toast 提示 |
| **类型化事件** | `internal/desktop/events` 注册 6 类类型化事件（任务生命周期/快照批/调度/Ping 批/Tracert/文件服务器日志批），由 `BatchPublisher` 按 80ms 窗口批量推送；保留 5 个兼容旧事件 |
| **双数据库** | 主库（设备、任务、巡检、告警、拓扑、配置等 51 张表）+ SNMP 凭据独立库（`snmp_credentials`，AES-256-GCM） |
| **双库初始化** | `bootstrap.InitDatabases` 固定「打开 → 迁移前备份 → 版本化 SQL 迁移 → GORM 迁移 → 提交版本 → 种子 → SNMP 库 → 运行时配置」顺序 |
| **统一任务运行时** | 6 类任务编译器、10 个阶段执行器、EventBus + SnapshotHub、单设备挂起与人工决策、RunID 指标 |
| **连接协议抽象** | `connutil.DeviceConnection` 统一 SSH/Telnet；支持跳板机模板、代理、字符集与主机密钥策略 |
| **解析引擎** | regex / aggregate / tree / XML 配置四引擎，内置华为/华三/思科模板与锐捷/中兴等 XML 配置，支持用户模板与灰度模式 |
| **巡检与 DSL** | 4 套内置模板 + 12 条检查项 + 62 条 DSL 规则；单阶段/三阶段编排；采集阶段结束即释放设备连接 |
| **安全防线** | 高危命令治理（阻断/审批/告警 + 信任清单 + 一次性放行 + 审计）、分厂商脱敏、导出阻断、OSBridge/PCAP 路径与 URL 安全校验 |
| **日志加固** | 回显目录按任务名+时间戳命名，detail 在根目录，summary/journal/raw 归档 `system_logs/`；按设备引用计数释放写句柄并保留只读元数据 |
| **架构守卫** | `internal/archguard` 测试约束 Wails、config 依赖与全局数据库边界，防止分层回退 |

---

## 📚 文档

项目提供详细的文档体系：

- [`docs/项目架构说明书.md`](docs/项目架构说明书.md) — 整体架构、后端 37 包、前端分层、数据库、构建发布与数据流
- [`docs/功能模块说明书/`](docs/功能模块说明书/) — 18 份功能模块详细文档

### 功能模块说明书（18 份）

| # | 文档文件名 |
|---|------------|
| 1 | `SNMP查询模块功能和逻辑.md` |
| 2 | `任务执行模块功能和逻辑.md` |
| 3 | `任务模板管理模块功能和逻辑.md` |
| 4 | `报文解码模块功能和逻辑.md` |
| 5 | `命令组管理模块功能和逻辑.md` |
| 6 | `巡检模块功能和逻辑.md` |
| 7 | `批量Ping模块功能和逻辑.md` |
| 8 | `拓扑命令配置模块功能和逻辑.md` |
| 9 | `拓扑还原工具模块功能和逻辑.md` |
| 10 | `文件服务模块功能和逻辑.md` |
| 11 | `硬件清单模块功能和逻辑.md` |
| 12 | `系统设置模块功能和逻辑.md` |
| 13 | `网络计算模块功能和逻辑.md` |
| 14 | `解析模板模块功能和逻辑.md` |
| 15 | `设备管理模块功能和逻辑.md` |
| 16 | `路由追踪模块功能和逻辑.md` |
| 17 | `配置构建模块功能和逻辑.md` |
| 18 | `配置比对模块功能和逻辑.md` |

> 说明：解析模板模块的前端工作台已下线，该文档现对应后端解析引擎体系（模板模型、用户模板数据源与四引擎解析能力）；报文解码模块已取代旧「协议参考」模块。

---

## 🧪 测试

项目采用多层次测试策略：

| 测试类型 | 覆盖范围 |
|----------|----------|
| **后端单元测试** | `*_test.go` 覆盖 alarm、bizcompare、bootstrap、config、connutil、device、executor、fileserver、forge、icmp、inspection、matcher、metrics、packetdoc、parser、plancompare、report、repository、security、smartping、snmp、sshutil、taskexec、telnetutil、terminal、ui 等包 |
| **架构守卫** | `internal/archguard` 扫描全部 Go 源码的依赖边界（Wails/config/全局 DB） |
| **前端单元测试** | 31 个 Vitest 测试文件（共享组件、设备/任务组件、packet-decoder 引擎与 73 个解析器回归、stores、utils） |
| **Golden 测试** | `testdata/regression/vendor_golden/` 与 `testdata/parser/tree/` 覆盖 huawei/h3c/cisco 厂商解析输出 |
| **回归测试** | `testdata/regression/bug_fixes/` 记录特定 bug 修复验证（分页截断/提示符错位/覆盖损坏等） |
| **集成测试** | `taskexec/integration_test.go` 验证完整任务执行流程 |

```bash
# 后端全部测试（含架构守卫）
go test ./...

# 前端质量门禁与测试
cd frontend
npm run lint
npm run test
npm run typecheck
```

---

## 🤝 贡献指南

欢迎贡献代码、报告问题或提出改进建议！

### 贡献流程

1. **Fork** 本仓库
2. 创建特性分支 (`git checkout -b feature/amazing-feature`)
3. 提交更改 (`git commit -m 'feat: 添加某项功能'`)
4. 推送到分支 (`git push origin feature/amazing-feature`)
5. 创建 **Pull Request**

### 开发环境设置

```bash
# 1. Fork 并克隆仓库
git clone https://github.com/your-username/NetWeaverGo.git

# 2. 安装前端依赖
cd NetWeaverGo/frontend && npm ci && cd ..

# 3. 编译应用
build.bat

# 4. 运行测试
go test ./...
cd frontend && npm run test
```

### 问题反馈

- 使用 [GitHub Issues](https://github.com/your-username/NetWeaverGo/issues) 报告问题
- 提供详细的复现步骤和环境信息
- 包含相关的日志信息

---

## 📄 许可证

本项目采用 MIT License。

---

## 🙏 致谢

- [Wails](https://wails.io/) — 优秀的 Go 桌面应用框架
- [Vue.js](https://vuejs.org/) — 渐进式 JavaScript 框架
- [Reka UI](https://reka-ui.com/) — 无样式可访问性组件原语
- [Cytoscape.js](https://js.cytoscape.org/) — 强大的图形可视化库
- [Tailwind CSS](https://tailwindcss.com/) — 实用优先的 CSS 框架
- [gosnmp](https://github.com/gosnmp/gosnmp) — Go 语言 SNMP 协议库
- [华为 HedEx](https://support.huawei.com/) — 报文协议文档来源

---

<div align="center">

**[⬆ 回到顶部](#-netweavergo)**

Made with ❤️ by NetWeaverGo Team

</div>
