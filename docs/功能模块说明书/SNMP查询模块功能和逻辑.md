# SNMP 查询模块功能和逻辑

> 适用版本：v1.1.0。本文依据 `internal/snmp/`、`internal/repository/credential_repository.go`、`internal/config/snmp_db.go`、`internal/bootstrap/database.go`、`internal/ui/snmp_query_service.go`、`cmd/netweaver/main.go` 以及 `frontend/src/views/SNMP/SNMPQuery.vue`、`frontend/src/services/snmpApi.ts`、`frontend/src/types/snmp.ts` 当前源码整理。

## 1 模块概述

SNMP 查询模块面向**交付现场的一次性采集场景**：设备上架后的上线确认、资产信息（型号/版本/序列号）核对。

模块刻意**不提供**周期性轮询调度、Trap 值守监听和 MIB 库管理 —— 这些属于长期值守型网管系统（Zabbix/Prometheus）的职责，交付工具一旦承担会带来部署负担（固定 IP、162 特权端口长期占用、数据留存策略）却无法替代专业 NMS。

### 1.1 架构位置

```text
前端 SNMPQuery.vue（项目共享 UI 组件，@/shared/components/ui）
  → frontend/src/services/snmpApi.ts
  → Wails 生成的 SNMPQueryService 绑定（frontend/src/bindings/github.com/NetWeaverGo/core/internal/ui/）
      → internal/ui.SNMPQueryService
          → internal/snmp.Querier.Get / Walk / GetDeviceInfo / BatchGetDeviceInfo
              → Querier.connect() 分发 connectV1V2 / connectV3
              → gosnmp.Get / Walk
          → internal/repository.CredentialRepository
              → GormCredentialRepository（独立数据库 <StorageRoot>/db/snmp.db）
          → internal/snmp.CredentialCrypto（AES-256-GCM 凭据加解密）
```

启动装配（`cmd/netweaver/main.go`）：

1. `bootstrap.InitDatabases` 打开主库并独立打开 SNMP 库：`config.OpenSNMPDB(pm.GetSNMPDBPath())`，随后 `config.MigrateSNMPDB(snmpDB)` 自动迁移 `snmp_credentials` 表；`dbs.SNMP` 与 `dbs.Main` 相互独立。
2. `snmp.GetCredentialCrypto()` 获取全局凭据加密器单例（AES-256-GCM）。
3. `repository.NewGormCredentialRepository(dbs.SNMP)` 创建凭据仓库。
4. `snmp.NewQuerier(snmpCrypto)` 创建默认配置的查询器。
5. `ui.NewSNMPQueryService(snmpQuerier, credRepo, snmpCrypto)` 创建服务并通过 `application.NewService(snmpQueryService)` 暴露为 Wails 服务。

SNMP 凭据数据库路径为 `<StorageRoot>/db/snmp.db`（`PathManager.SNMPDBPath`），与主业务库分离；密钥文件路径为 `<StorageRoot>/snmp/snmp_key.bin`。

### 1.2 职责边界

| 职责 | 归属 |
|------|------|
| 单次 GET / WALK、设备信息采集、批量上线确认、凭据管理 | 本模块 |
| 周期性轮询、趋势图、历史留存 | 不提供（交由专业监控系统） |
| Trap 接收与告警 | 不提供（交由专业监控系统） |
| MIB 文件导入与 OID 树浏览 | 不提供（OID 含义查阅外部文档） |

---

## 2 核心数据结构

### 2.1 后端运行时结构（`internal/snmp/querier.go`）

```go
const (
    DefaultPort        = 161
    DefaultTimeout     = 5 * time.Second
    DefaultConcurrency = 10
)

// OIDEntry OID 条目
type OIDEntry struct {
    OID  string `json:"oid"`
    Name string `json:"name"`
}

// DeviceInfoOIDs 设备基本信息 OID 集合
var DeviceInfoOIDs = []OIDEntry{
    {OID: "1.3.6.1.2.1.1.1.0", Name: "sysDescr"},
    {OID: "1.3.6.1.2.1.1.3.0", Name: "sysUpTime"},
    {OID: "1.3.6.1.2.1.1.5.0", Name: "sysName"},
}

// QuerierConfig 查询器配置
type QuerierConfig struct {
    Timeout     time.Duration // 单次 SNMP 请求超时（默认 5s）
    Concurrency int           // 批量查询并发数（默认 10）
}

var DefaultQuerierConfig = QuerierConfig{
    Timeout:     DefaultTimeout,
    Concurrency: DefaultConcurrency,
}

// Querier SNMP 查询器，无状态、无后台任务
type Querier struct {
    crypto *CredentialCrypto
    config QuerierConfig
}

func NewQuerier(crypto *CredentialCrypto, config ...QuerierConfig) *Querier
```

`NewQuerier` 在未传入配置时使用 `DefaultQuerierConfig`；传入配置时，`Timeout <= 0` 回退 `5s`、`Concurrency <= 0` 回退 `10`。

GoSNMP 客户端固定参数：`Transport: "udp"`、`Retries: 0`、`MaxOids: 60`、`MaxRepetitions: 50`；目标地址缺省端口为 `161`。

### 2.2 传输类型（`internal/snmp/types.go`）

```go
// SNMPResult 单条查询结果
type SNMPResult struct {
    OID       string `json:"oid"`
    OIDName   string `json:"oidName"`
    Value     string `json:"value"`
    ValueType string `json:"valueType"`
    Error     string `json:"error,omitempty"`
}

// BatchQueryResult 批量查询中单台设备的结果
type BatchQueryResult struct {
    Address   string       `json:"address"`
    Reachable bool         `json:"reachable"`
    Results   []SNMPResult `json:"results,omitempty"`
    Error     string       `json:"error,omitempty"`
    Latency   int64        `json:"latencyMs"`
}
```

### 2.3 UI 视图模型（`internal/ui/snmp_query_service.go`）

```go
type SNMPResultVM struct {
    OID       string `json:"oid"`
    OIDName   string `json:"oidName"`
    Value     string `json:"value"`
    ValueType string `json:"valueType"`
    Error     string `json:"error,omitempty"`
}

type SNMPCredentialVM struct {
    ID              uint   `json:"id"`
    Name            string `json:"name"`
    Version         string `json:"version"`
    Community       string `json:"community,omitempty"`
    SecurityLevel   string `json:"securityLevel"`
    Username        string `json:"username"`
    AuthProtocol    string `json:"authProtocol"`
    AuthPassword    string `json:"authPassword,omitempty"`
    PrivProtocol    string `json:"privProtocol"`
    PrivPassword    string `json:"privPassword,omitempty"`
    ContextName     string `json:"contextName"`
    ContextEngineID string `json:"contextEngineId"`
    CreatedAt       string `json:"createdAt"`
}

type SNMPCredentialInputVM struct {
    Version         string `json:"version"`
    Community       string `json:"community"`
    SecurityLevel   string `json:"securityLevel"`
    Username        string `json:"username"`
    AuthProtocol    string `json:"authProtocol"`
    AuthPassword    string `json:"authPassword"`
    PrivProtocol    string `json:"privProtocol"`
    PrivPassword    string `json:"privPassword"`
    ContextName     string `json:"contextName"`
    ContextEngineID string `json:"contextEngineId"`
}

type SNMPQueryRequest struct {
    Address        string                 `json:"address"`
    Operation      string                 `json:"operation"`      // device_info / get / walk
    OID            string                 `json:"oid"`            // get: 多个 OID 分隔；walk: 根 OID
    CredentialID   *uint                  `json:"credentialId"`   // 已保存凭据 ID，为空则使用临时凭据
    TempCredential *SNMPCredentialInputVM `json:"tempCredential"` // 临时凭据
}

type SNMPQueryResponse struct {
    Address string         `json:"address"`
    Results []SNMPResultVM `json:"results"`
    Latency int64          `json:"latencyMs"`
}

type SNMPBatchQueryRequest struct {
    Addresses      []string               `json:"addresses"`
    CredentialID   *uint                  `json:"credentialId"`
    TempCredential *SNMPCredentialInputVM `json:"tempCredential"`
}

type SNMPBatchQueryResponse struct {
    Results   []SNMPBatchResultVM `json:"results"`
    Total     int                 `json:"total"`
    Reachable int                 `json:"reachable"`
    Latency   int64               `json:"latencyMs"`
}

type SNMPBatchResultVM struct {
    Address   string         `json:"address"`
    Reachable bool           `json:"reachable"`
    Results   []SNMPResultVM `json:"results,omitempty"`
    Error     string         `json:"error,omitempty"`
    Latency   int64          `json:"latencyMs"`
}
```

### 2.4 持久化模型（`internal/models/snmp.go`）

仅一张表 `snmp_credentials`（存于独立 `snmp.db`）：

| 字段 | 类型 | 说明 |
|------|------|------|
| `ID` | uint | 主键，自增 |
| `Name` | string | 唯一索引、非空 |
| `Version` | string | `v1/v2c/v3` |
| `Community` | string | v1/v2c community（加密存储） |
| `SecurityLevel` | string | `noAuthNoPriv/authNoPriv/authPriv` |
| `Username` | string | v3 用户名 |
| `AuthProtocol` | string | MD5/SHA/SHA224/SHA256/SHA384/SHA512 |
| `AuthPassword` | string | 加密存储 |
| `PrivProtocol` | string | DES/AES/AES192/AES256/AES192C/AES256C |
| `PrivPassword` | string | 加密存储 |
| `ContextName` | string | v3 上下文名称 |
| `ContextEngineID` | string | v3 上下文引擎 ID |
| `CreatedAt` / `UpdatedAt` | time.Time | 创建/更新时间 |

`CredentialRepository` 接口（`internal/repository/interfaces.go`）提供：`CreateCredential`、`GetCredential`、`GetCredentialByName`、`ListCredentials`、`UpdateCredential`、`DeleteCredential`。`GormCredentialRepository` 的列表按 `name ASC` 排序；按 ID/名称查询不到时返回 `nil, nil`。

---

## 3 工作流程

### 3.1 单次查询时序

```text
用户填写地址/操作/OID/凭据
  → SNMPQueryService.Query(req)
      → 校验 Address 非空
      → resolveCredential()     凭据 ID 优先，其次临时凭据，都没有则为 nil（默认 public）
      → context.WithTimeout(30s)（snmpQueryTimeout）
      → 按 operation（已 lower + trim）分派：
            get         → parseOIDList(req.OID) → Querier.Get()
            walk        → Querier.Walk()（根 OID 必填）
            其他/device_info → Querier.GetDeviceInfo()（不读取 OID）
      → 记录 latency = time.Since(start).Milliseconds()
      → 出错返回 nil, err；成功返回 SNMPQueryResponse
```

`operation` 取值：`device_info` / `get` / `walk`；除 `get`、`walk` 外的值都走 `device_info` 分支。`get` 的 OID 由 `parseOIDList` 按逗号、分号、换行、回车、空格、制表符切分并去除空白；`get`/`walk` 缺少 OID 分别返回“GET 操作需要至少指定一个 OID”和“WALK 操作需要指定根 OID”。

### 3.2 设备信息采集的容错策略

`Querier.GetDeviceInfo` 逐个采集三个默认 OID（顺序执行）：

- 单个 OID 失败不影响其余；失败项仍占据一行，`Value` 为空、`Error` 为 `noSuchObject 或请求失败`；
- **全部三个都失败**时返回 `results` 同时返回错误“设备 <addr> 无响应，SNMP 查询全部失败”；此时服务层 `Query` 因 err 非空返回错误；批量路径仍把 `results` 带入 `BatchQueryResult.Results`；
- 这样即使设备未配置 `sysName`，也能拿到 `sysDescr` 用于版本核对。

### 3.3 批量上线确认（`BatchQueryDeviceInfo`）

`Querier.BatchGetDeviceInfo` 使用 **channel 信号量** 而非 worker pool：

- 并发上限取 `QuerierConfig.Concurrency`（默认 10）；
- 每台设备一个 goroutine，互相隔离；单台失败不影响整体；
- 全流程受 `context` 控制：服务层总超时 `10 分钟`（`snmpBatchQueryTimeout`）；
- 等待信号量期间收到取消信号的地址直接写入 `{Address, Reachable:false, Error:"任务已取消"}`；
- 返回数组与入参地址顺序一致（按 index 回填），每台设备单独记录 `Latency`（毫秒）；
- 服务层 `BatchQueryDeviceInfo` 校验地址列表非空，汇总 `Total`、`Reachable`、总 `Latency`，并将 `Results` 转换为 `SNMPBatchResultVM`。

批量结果中的 `Reachable = (GetDeviceInfo err == nil)`；单台 `Error` 为错误文本，成功时为空。

### 3.4 结果转换（`pduToResult`）

- `normalizeOID`：去除首尾空白和第一个前导 `.`；
- `oidName` 为空时使用标准化后的 OID 本身；设备信息场景使用 `OIDEntry.Name`；
- `formatPDUValue`：
  - OctetString：字节内容全部为可打印 ASCII（允许 `\t`/`\n`/`\r`）时按字符串输出，否则输出十六进制；
  - ObjectIdentifier、IPAddress：直接输出；
  - TimeTicks：输出 `ticks (duration)`，例如 `12345 (2m3.45s)`；
  - NoSuchObject / NoSuchInstance / EndOfMibView：空字符串；
  - 其他类型：`gosnmp.ToBigInt` 转字符串；
- `getPDUTypeString`：`integer`、`string`、`oid`、`ipaddress`、`counter32`、`gauge32`、`timeticks`、`counter64`、`uinteger32`、`float`、`double`、`null`、`noSuchObject`、`noSuchInstance`、`endOfMibView`，未知类型为 `unknown(<n>)`。

### 3.5 凭据加解密（`internal/snmp/crypto.go`）

- 算法：AES-256-GCM，32 字节密钥；每次加密使用随机 12 字节 nonce；
- 密文格式：`ENC1:` + Base64(nonce || ciphertext || GCM tag)；`EncryptedPrefix = "ENC1:"`；
- `IsEncrypted` 仅识别带 `ENC1:` 前缀、载荷为合法 Base64 且解码长度至少 28 字节（12 nonce + 16 tag）的值，避免把恰好符合 Base64 字符集的明文口令误判为密文；
- `DecryptCredential` 同时兼容无前缀旧格式密文；空串返回空串；
- `EncryptCredential` 对空串直接返回空串。

密钥加载优先级（`loadOrGenerateKeyAt`）：

1. 环境变量 `NETWEAVER_SNMP_KEY`：必须是 Base64 编码的 32 字节密钥；格式无效时记录 WARN 并尝试文件；
2. 密钥文件 `<StorageRoot>/snmp/snmp_key.bin`：长度必须为 32 字节；文件存在但读取失败或长度损坏时直接返回错误，**绝不覆写已有密钥文件**；
3. 文件不存在时生成随机 32 字节密钥，并以 `O_CREATE|O_EXCL|O_WRONLY`、权限 `0600` 独占写入；并发创建冲突（`os.ErrExist`）时回读已有密钥。

全局加密器通过 `GetCredentialCrypto()` 单例初始化；若密钥初始化失败，`globalCrypto` 为 nil、错误可通过 `GetCredentialCryptoErr()` 诊断。注意：`SNMPQueryService.encryptCredential` 在 `crypto == nil` 时直接返回 nil，不会加密字段；`Querier` 在 `crypto == nil` 时也按明文使用。因此部署时必须确保密钥可加载，否则凭据保护会失效（失败开放）。

服务层写入凭据时（`encryptCredential`）：`Community`、`AuthPassword`、`PrivPassword` 非空且 `!snmp.IsEncrypted(...)` 才加密，已加密则跳过（幂等）；加密失败返回对应中文错误。读取时：`getCommunity` 在凭据为 nil 或 Community 为空时返回默认 `"public"`；`q.crypto != nil && IsEncrypted(...)` 才解密，否则直接使用原值；`decrypt` 对空值返回空，非加密值直接返回，否则解密。`connect` 仅对 v1/v2c 调用 `getCommunity`，v3 不因 Community 字段阻断。

辅助能力：`RotateKey()` 生成并返回新的 32 字节随机密钥（不自动重加密数据）；`SetKey(newKey)` 要求 32 字节并加写锁更新；`GenerateKeyForExport()` 返回 Base64 编码的新密钥。当前 UI 服务未暴露密钥轮换接口。

### 3.6 凭据 CRUD 语义

- **CreateCredential**：校验 `Name` trim 后非空、`Version` trim 后非空；通过 `GetCredentialByName` 检查重名（重名返回“凭据名称已存在”）；`Version` 转小写；敏感字段加密后写入；返回不含敏感字段的 `SNMPCredentialVM`；
- **UpdateCredential**：`ID == 0` 报错；按 ID 查询不存在报错；`Name`/`Version` 非空才更新（Version 转小写），`SecurityLevel`、`Username`、`AuthProtocol`、`PrivProtocol`、`ContextName`、`ContextEngineID` 每次覆盖；`Community`/`AuthPassword`/`PrivPassword` 仅在传入非空值时更新，留空表示保持原值；重新执行幂等加密后保存；
- **GetCredentials / GetCredential**：`toCredentialVM(cred, false)` 清空 `Community`/`AuthPassword`/`PrivPassword`，列表和单项查询都不返回敏感字段明文；`GetCredential(id)` 不存在返回错误；
- **DeleteCredential**：按 ID 删除，仓库层删除不存在的 ID 不额外报错。

---

## 4 UI 服务接口（`internal/ui/snmp_query_service.go`）

| 分类 | 方法（均为 Wails 可绑定导出方法） |
|------|-------------------------------|
| 查询 | `Query(req SNMPQueryRequest) (*SNMPQueryResponse, error)`、`BatchQueryDeviceInfo(req SNMPBatchQueryRequest) (*SNMPBatchQueryResponse, error)`、`GetDeviceInfoOIDs() []SNMPResultVM` |
| 凭据 | `GetCredentials() ([]SNMPCredentialVM, error)`、`GetCredential(id uint) (*SNMPCredentialVM, error)`、`CreateCredential(vm SNMPCredentialVM) (*SNMPCredentialVM, error)`、`UpdateCredential(vm SNMPCredentialVM) error`、`DeleteCredential(id uint) error` |

前端封装（`frontend/src/services/snmpApi.ts`）目前包装了：`query`、`batchQueryDeviceInfo`、`getDeviceInfoOIDs`、`getCredentials`、`createCredential`、`updateCredential`、`deleteCredential`；**未包装** `GetCredential` 单项查询（Wails 绑定方法本身仍存在）。

---

## 5 前端实现（`frontend/src/views/SNMP/SNMPQuery.vue`）

### 5.1 组件与 UI 库

页面使用项目共享组件：`@/shared/components/ui` 的 `Button`、`Input`、`Textarea`、`Select`、`Checkbox`、`Tabs`、`Dialog`、`ConfirmDialog`、`PageHeader`，配合 `useToast` 与 `getLogger`；采用项目统一共享 UI 组件体系。

### 5.2 三个标签页

1. **设备查询**：
   - 默认 `queryOperation = "device_info"`；地址支持 `192.168.1.1` 或 `192.168.1.1:161`（端口缺省由后端补 161）；
   - `device_info` 时 OID 输入框禁用，提示使用内置 OID；`get` 使用 Textarea 支持多个 OID（页面提示逗号或换行，后端实际支持逗号、分号、换行、空白）；`walk` 输入根 OID；
   - 凭据选择：勾选“使用临时凭据（不保存）”后显示临时凭据表单；否则下拉选择已保存凭据，值为 0 表示“不使用凭据（默认 public）”；
   - 结果表显示 `oid`、`oidName`、`value`（`error` 存在时红色显示错误，否则空值显示 `-`）、`valueType`，并显示目标地址与总耗时；
2. **批量上线确认**：
   - 地址文本按 `[,;\s]+` 切分；支持已保存凭据或临时凭据；
   - 临时 v3 表单当前仅展示版本、用户名、安全级别、认证密码、加密密码（协议选择、Context 字段在凭据管理弹窗完整提供）；
   - 结果表列：地址、状态（可达/不可达）、sysName、sysDescr（超过 60 字符截断展示，title 保留全文）、sysUpTime、耗时；显示可达计数与总耗时；
3. **凭据管理**：
   - 列表列：名称、版本、用户名/Community（v3 显示用户名或 `-`，非 v3 固定显示 `••••••`）、安全级别（v3 显示，否则 `-`）、操作（编辑/删除）；
   - 新增/编辑对话框按版本显示 v1/v2c 的 Community 或 v3 的用户名、安全级别、认证协议、认证密码、加密协议、加密密码、Context Name、Engine ID；编辑时敏感字段清空，占位提示“留空表示保持原值不变”；
   - 删除前使用 `ConfirmDialog` 确认；若删除的是当前单台/批量查询选中的凭据，同时清空对应选择；
   - 页面挂载时并行加载凭据列表与设备信息 OID 列表（OID 列表当前仅保存在组件状态）。

### 5.3 前端类型与默认值（`frontend/src/types/snmp.ts`）

- 操作选项：`device_info`（设备信息 sysDescr / sysUpTime / sysName）、`get`（指定 OID）、`walk`（指定根 OID）；
- 版本选项：`v1`、`v2c`、`v3`；
- 安全级别选项：`noAuthNoPriv`、`authNoPriv`、`authPriv`；
- 认证协议选项：`MD5`、`SHA`、`SHA224`、`SHA256`、`SHA384`、`SHA512`；
- 加密协议选项：`DES`、`AES`、`AES192`、`AES256`、`AES192C`、`AES256C`；
- `createEmptyCredentialInput()`：`version: "v2c"`、`community: "public"`、`securityLevel: "authNoPriv"`、`username: ""`、`authProtocol: "SHA"`、`authPassword: ""`、`privProtocol: "AES"`、`privPassword: ""`、`contextName: ""`、`contextEngineId: ""`；
- `createEmptyCredentialForm()`：`id: 0`、`name: ""`、`version: "v2c"`、`community: ""`、`securityLevel: "authNoPriv"`、其余 v3 字段同上、`createdAt: ""`。

---

## 6 关键设计权衡

| 设计点 | 取舍理由 |
|--------|----------|
| 返回 `SNMPResult`/视图模型而非数据库实体 | 查询结果无需持久化，避免引入数据留存与清理负担 |
| 不依赖 `OIDResolver` | OID 名称由调用方预置（如 `DeviceInfoOIDs`），去掉 MIB 解析依赖 |
| 不依赖 `EventNotifier` | 即时查询同步返回结果，无需 Wails 事件推送 |
| 批量用 channel 信号量 | 场景简单，避免引入 worker pool 的生命周期管理复杂度 |
| 凭据独立 `snmp.db` | 敏感凭据与主库业务数据解耦，密钥文件独立存放 |
| 明文口令不落库、不回显 | 写入前加密，列表/详情 VM 默认清空敏感字段 |
| 加密失败时保留幂等跳过逻辑 | 避免更新凭据时把已加密字段二次加密；但密钥不可用时不会加密（见 3.5 风险提示） |

---

## 7 关键文件索引

| 文件 | 职责 |
|------|------|
| `internal/snmp/querier.go` | 查询器：GET/WALK/设备信息/批量采集/客户端构造/结果转换/协议映射 |
| `internal/snmp/types.go` | `SNMPResult`、`BatchQueryResult`、`CredentialCrypto` 结构定义 |
| `internal/snmp/crypto.go` | AES-256-GCM 凭据加解密、密钥加载/生成、`ENC1:` 前缀与密钥轮换辅助 |
| `internal/models/snmp.go` | `SNMPCredential` 模型与 `snmp_credentials` 表名 |
| `internal/repository/credential_repository.go` | `GormCredentialRepository` 凭据 CRUD |
| `internal/repository/interfaces.go` | `CredentialRepository` 接口定义 |
| `internal/config/snmp_db.go` | SNMP 独立库连接、迁移、关闭（`OpenSNMPDB`/`MigrateSNMPDB` 等） |
| `internal/bootstrap/database.go` | 启动时打开并迁移 SNMP 独立库、统一关闭 |
| `internal/ui/snmp_query_service.go` | Wails UI 服务层、视图模型、凭据加密与业务校验 |
| `cmd/netweaver/main.go` | SNMP 加密器、仓库、查询器、服务装配与 Wails 注册 |
| `frontend/src/views/SNMP/SNMPQuery.vue` | 查询页面（设备查询 / 批量上线确认 / 凭据管理） |
| `frontend/src/services/snmpApi.ts` | 前端 API 封装（调用生成的 SNMPQueryService 绑定） |
| `frontend/src/types/snmp.ts` | 前端类型与选项常量、空白凭据工厂函数 |

---

## 8 安全建议与运行提示

1. 生产环境优先使用 SNMPv3（`authPriv`），避免 community 明文在网内传输；
2. 确需 v2c 时，不要沿用默认 `public` / `private`；
3. 凭据密文与密钥文件（`<StorageRoot>/snmp/snmp_key.bin`）随数据目录一同备份；密钥丢失将导致已存凭据不可解密；同时确认密钥文件可读、长度正确，避免程序在密钥初始化失败后以不加密方式运行；
4. 查询目标建议限定在管理网段，避免对业务网设备发起高频 WALK；
5. 批量上线确认单次最多在 10 分钟总超时内执行（服务层 `snmpBatchQueryTimeout`），单台失败不会中断整体，但需关注 `Error` 字段与可达数；
6. 单次查询/批量查询均为前端主动调用、同步或一次性 Wails 响应，不产生轮询事件。
