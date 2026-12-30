// Package models 包含所有数据库模型定义
// 该包独立于业务逻辑，避免循环导入问题
package models

import "time"

// ============================================================================
// 设备资产相关模型
// ============================================================================

// DeviceAsset 设备资产表
type DeviceAsset struct {
	ID           uint      `json:"id" gorm:"primaryKey;autoIncrement"`
	IP           string    `json:"ip" gorm:"uniqueIndex;not null"`
	Port         int       `json:"port"`
	Username     string    `json:"username"`
	Password     string    `json:"password" gorm:"column:password"`
	Protocol     string    `json:"protocol"`
	Group        string    `json:"group" gorm:"column:group_name"` // 映射到数据库的 group_name 列
	DisplayName  string    `json:"displayName"`
	Vendor       string    `json:"vendor"`
	Role         string    `json:"role"`
	Site         string    `json:"site"`
	Description  string    `json:"description"`
	Tags         []string  `json:"tags" gorm:"serializer:json"`                         // 标签列表
	Model        string    `json:"model"`                                               // 设备具体型号
	ModelSeries  string    `json:"modelSeries"`                                         // 归一化系列（如 S5700、CE6800）
	Version      string    `json:"version"`                                             // 软件版本
	PatchVersion string    `json:"patchVersion"`                                        // 补丁版本
	ESN          string    `json:"esn" gorm:"column:esn"`                               // 设备序列号 (ESN)
	FormFactor   string    `json:"formFactor,omitempty" gorm:"size:32"`                 // 形态 (hardware | software)
	ConnectMode  string    `json:"connectMode,omitempty" gorm:"size:32;default:direct"` // direct | jumphost | proxy
	JumpHostID   *uint     `json:"jumpHostID,omitempty" gorm:"index"`                   // 跳板机设备ID
	Charset      string    `json:"charset,omitempty" gorm:"size:32"`                    // 字符集: "" | utf-8 | gbk | gb18030 | big5 | auto
	LastSeen     time.Time `json:"lastSeen"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// DeviceAssetListItem 设备列表项（不含敏感信息）
// 用于列表和分页查询接口返回，密码字段始终为空
type DeviceAssetListItem struct {
	ID           uint      `json:"id"`
	IP           string    `json:"ip"`
	Port         int       `json:"port"`
	Username     string    `json:"username"`
	Password     string    `json:"password"` // 列表场景始终为空字符串
	Protocol     string    `json:"protocol"`
	ConnectMode  string    `json:"connectMode,omitempty"`
	JumpHostID   *uint     `json:"jumpHostID,omitempty"`
	Charset      string    `json:"charset,omitempty"`
	Group        string    `json:"group"`
	DisplayName  string    `json:"displayName"`
	Vendor       string    `json:"vendor"`
	Role         string    `json:"role"`
	Site         string    `json:"site"`
	Description  string    `json:"description"`
	Tags         []string  `json:"tags"`
	Model        string    `json:"model"`
	ModelSeries  string    `json:"modelSeries"`
	Version      string    `json:"version"`
	PatchVersion string    `json:"patchVersion"`
	ESN          string    `json:"esn"`
	FormFactor   string    `json:"formFactor,omitempty"`
	LastSeen     time.Time `json:"lastSeen"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// ToListItem 将 DeviceAsset 转换为列表项（清除密码）
func (d *DeviceAsset) ToListItem() DeviceAssetListItem {
	return DeviceAssetListItem{
		ID:           d.ID,
		IP:           d.IP,
		Port:         d.Port,
		Username:     d.Username,
		Password:     "", // 显式清空密码，不在列表中暴露
		Protocol:     d.Protocol,
		ConnectMode:  d.ConnectMode,
		JumpHostID:   d.JumpHostID,
		Charset:      d.Charset,
		Group:        d.Group,
		DisplayName:  d.DisplayName,
		Vendor:       d.Vendor,
		Role:         d.Role,
		Site:         d.Site,
		Description:  d.Description,
		Tags:         d.Tags,
		Model:        d.Model,
		ModelSeries:  d.ModelSeries,
		Version:      d.Version,
		PatchVersion: d.PatchVersion,
		ESN:          d.ESN,
		FormFactor:   d.FormFactor,
		LastSeen:     d.LastSeen,
		CreatedAt:    d.CreatedAt,
		UpdatedAt:    d.UpdatedAt,
	}
}

// DeviceAssetResponse 设备响应结构（包含密码，用于编辑场景）
type DeviceAssetResponse struct {
	DeviceAsset
	Password string `json:"password,omitempty"`
}

// ToResponse 将 DeviceAsset 转换为包含密码的响应结构
func (d *DeviceAsset) ToResponse() *DeviceAssetResponse {
	return &DeviceAssetResponse{
		DeviceAsset: *d,
		Password:    d.Password,
	}
}

// TableName 指定表名
func (DeviceAsset) TableName() string {
	return "device_assets"
}

// ============================================================================
// 全局设置相关模型
// ============================================================================

// SSHAlgorithmSettings SSH算法配置
type SSHAlgorithmSettings struct {
	// 加密算法 (Ciphers)
	Ciphers []string `json:"ciphers"`
	// 密钥交换算法
	KeyExchanges []string `json:"keyExchanges"`
	// 消息认证码
	MACs []string `json:"macs"`
	// 主机密钥算法
	HostKeyAlgorithms []string `json:"hostKeyAlgorithms"`

	// 预设模式: "secure" | "compatible" | "custom"
	PresetMode string `json:"presetMode"`
}

// GlobalSettings 全局运行参数
type GlobalSettings struct {
	ID             uint   `json:"id" gorm:"primaryKey"`
	ConnectTimeout string `json:"connectTimeout"` // SSH/SFTP 连接超时 (如 "10s")
	CommandTimeout string `json:"commandTimeout"` // 单条命令默认超时 (如 "30s")
	StorageRoot    string `json:"storageRoot"`    // 统一数据根目录
	ErrorMode      string `json:"errorMode"`      // "pause" | "skip" | "abort"

	// 调试日志开关与程序运行日志归档保留策略（仅作用于 app.log / frontend.log，不包含任务执行日志）
	Debug               bool `json:"debug"`                                              // 启用 DEBUG 级别日志
	Verbose             bool `json:"verbose"`                                            // 启用 VERBOSE 级别日志（包含详细调试信息）
	LogRetentionDays    int  `json:"logRetentionDays" gorm:"not null;default:30"`        // 历史运行日志保存周期（天），0 表示永久保留
	LogMaxArchiveSizeMB int  `json:"logMaxArchiveSizeMB" gorm:"not null;default:200"`    // logfiles 历史日志总容量上限（MB），0 表示不限制

	// SSH算法配置
	SSHAlgorithms SSHAlgorithmSettings `json:"sshAlgorithms" gorm:"type:text;serializer:json"`
	// SSH主机密钥校验策略: strict / accept_new / insecure
	SSHHostKeyPolicy string `json:"sshHostKeyPolicy"`
	// known_hosts 文件路径（为空时使用默认路径）
	SSHKnownHostsPath string `json:"sshKnownHostsPath"`

	// UI 主题设置
	Theme string `json:"theme"` // 主题设置: "light" | "dark" | "system"

	// P1 阶段可靠性与灰度控制开关
	RiskCommandMode string `json:"riskCommandMode"`        // "warn"（默认，仅告警） | "enforce"（强制阻断/审批） | "off"（关闭）
	ConfirmPolicy   string `json:"confirmPolicy"`          // "ask_user"（默认） | "auto_yes" | "auto_no" | "off"
	ProxyAddress    string `json:"proxyAddress,omitempty"` // 全局默认代理服务器 (SOCKS5/HTTP 如 127.0.0.1:1080)

	CommandCacheEnabled bool `json:"commandCacheEnabled"` // 任务级命令缓存开关，默认 false
	RawBufferLimitMB    int  `json:"rawBufferLimitMB"`    // 单命令缓冲区内存上限（MB），默认 8

	// §10.3 解析引擎灰度模式与应急回退开关 (auto / tree_only / legacy_only)
	ParserEngineMode string `json:"parserEngineMode"`

	// A6 Shadow 影子对比模式: "" 或 "record"（默认，只记录差异率） | "off"（关闭）
	MatcherShadowMode string `json:"matcherShadowMode"`

	// A2 业务比对数值漂移阈值（绝对差值）：<=0 表示任意数值差异均视为漂移
	BizCompareDriftThreshold float64 `json:"bizCompareDriftThreshold"`

	// 巡检编排模式：single（默认，单阶段内联） | three_stage（采集/解析/判定三阶段）
	InspectionPipelineMode string `json:"inspectionPipelineMode"`

	// 挂起审批等待超时秒数（默认 300 秒）
	SuspendTimeoutSec int `json:"suspendTimeoutSec"`
}

// TableName 指定表名
func (GlobalSettings) TableName() string {
	return "global_settings"
}

// ============================================================================
// 命令组相关模型
// ============================================================================

// CommandGroup 命令组
type CommandGroup struct {
	ID          uint      `json:"id" gorm:"primaryKey;autoIncrement"`
	Name        string    `json:"name" gorm:"uniqueIndex;not null"`
	Description string    `json:"description"`
	Commands    []string  `json:"commands" gorm:"serializer:json"` // 命令列表
	Tags        []string  `json:"tags" gorm:"serializer:json"`     // 标签列表
	CreatedAt   time.Time `json:"createdAt"`
	UpdatedAt   time.Time `json:"updatedAt"`
}

// TableName 指定表名
func (CommandGroup) TableName() string {
	return "command_groups"
}

// ============================================================================
// 任务组相关模型
// ============================================================================

// TaskGroup 任务组
type TaskGroup struct {
	ID                     uint                        `json:"id" gorm:"primaryKey;autoIncrement"`
	Name                   string                      `json:"name" gorm:"uniqueIndex;not null"`
	Description            string                      `json:"description"`
	DeviceGroup            string                      `json:"deviceGroup"`
	CommandGroup           string                      `json:"commandGroup"`
	MaxWorkers             int                         `json:"maxWorkers"`
	Timeout                int                         `json:"timeout"`
	TaskType               string                      `json:"taskType"`       // "normal" | "topology" | "backup"
	TopologyVendor         string                      `json:"topologyVendor"` // 拓扑采集厂商（可选，空=自动）
	TopologyFieldOverrides []TopologyTaskFieldOverride `json:"topologyFieldOverrides" gorm:"serializer:json"`
	AutoBuildTopology      bool                        `json:"autoBuildTopology"`            // 拓扑采集完成后自动构建拓扑
	ErrorMode              string                      `json:"errorMode"`                    // 任务级错误处理模式："" 跟随全局 / "pause" / "skip" / "abort"
	Mode                   string                      `json:"mode"`                         // "group" 模式A | "binding" 模式B
	Items                  []TaskItem                  `json:"items" gorm:"serializer:json"` // 任务项列表
	Status                 string                      `json:"status"`                       // "pending" | "running" | "completed" | "failed"
	Tags                   []string                    `json:"tags" gorm:"serializer:json"`
	EnableRawLog           bool                        `json:"enableRawLog"`
	BackupSaveRootPath     string                      `json:"backupSaveRootPath"`
	BackupDirNamePattern   string                      `json:"backupDirNamePattern"`
	BackupFileNamePattern  string                      `json:"backupFileNamePattern"`
	BackupStartupCommand   string                      `json:"backupStartupCommand"`
	BackupSftpTimeoutSec   int                         `json:"backupSftpTimeoutSec"` // SFTP下载独立超时(秒)，0时使用命令超时的2倍
	// ===== 调度相关字段 =====
	ScheduleEnabled    bool       `json:"scheduleEnabled"`
	CronExpression     string     `json:"cronExpression"`
	ScheduleType       string     `json:"scheduleType"`
	OnceScheduledAt    *time.Time `json:"onceScheduledAt,omitempty"`
	NextRunAt          *time.Time `json:"nextRunAt,omitempty"`
	LastScheduledRunID string     `json:"lastScheduledRunId,omitempty"`
	LastScheduledAt    *time.Time `json:"lastScheduledAt,omitempty"`
	ScheduleError      string     `json:"scheduleError,omitempty"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
}

// TableName 指定表名
func (TaskGroup) TableName() string {
	return "task_groups"
}

// ============================================================================
// 运行时配置相关模型
// ============================================================================

// RuntimeSetting 运行时配置表
type RuntimeSetting struct {
	ID        uint      `json:"id" gorm:"primaryKey;autoIncrement"`
	Category  string    `json:"category" gorm:"index"`
	Key       string    `json:"key" gorm:"uniqueIndex;not null"`
	Value     string    `json:"value"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// TableName 指定表名
func (RuntimeSetting) TableName() string {
	return "runtime_settings"
}

// ============================================================================
// 任务组相关辅助类型
// ============================================================================

// TaskItem 单个任务项（一组命令绑定一组设备）
type TaskItem struct {
	CommandGroupID string   `json:"commandGroupId"` // 命令组ID（模式A使用）
	Commands       []string `json:"commands"`       // 直接命令列表（模式B使用）
	DeviceIDs      []uint   `json:"deviceIDs"`      // 绑定的设备ID列表
}

// ============================================================================
// 文件服务器配置模型
// ============================================================================

// FileServerConfig 文件服务器配置表
// 支持 SFTP、FTP、TFTP 三种协议的配置持久化
type FileServerConfig struct {
	ID        uint      `json:"id" gorm:"primaryKey;autoIncrement"`
	Protocol  string    `json:"protocol" gorm:"uniqueIndex;not null"` // sftp, ftp, tftp
	Enabled   bool      `json:"enabled"`                              // 是否开机自启
	BindHost  string    `json:"bindHost"`                             // 监听地址（为空时默认 0.0.0.0）
	Port      int       `json:"port"`                                 // 监听端口
	HomeDir   string    `json:"homeDir"`                              // 根目录
	Username  string    `json:"username"`                             // 登录用户名
	Password  string    `json:"password" gorm:"column:password"`      // 登录密码
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`

	// FTP 专用权限控制
	AllowGet    bool `json:"allowGet"`    // 允许下载
	AllowPut    bool `json:"allowPut"`    // 允许上传
	AllowDel    bool `json:"allowDel"`    // 允许删除
	AllowRename bool `json:"allowRename"` // 允许重命名
}

// TableName 指定表名
func (FileServerConfig) TableName() string {
	return "file_server_configs"
}

// FileServerLog 文件服务器日志条目（用于前端展示）
type FileServerLog struct {
	Timestamp int64  `json:"timestamp"` // 毫秒级时间戳
	Level     string `json:"level"`     // info, warn, error, success
	Protocol  string `json:"protocol"`  // sftp, ftp, tftp
	ClientIP  string `json:"clientIp"`  // 客户端IP
	Action    string `json:"action"`    // CONNECT, DISCONNECT, UPLOAD, DOWNLOAD, DELETE, ERROR
	Message   string `json:"message"`   // 日志详情
	File      string `json:"file"`      // 可选，涉及文件操作时附带
}
