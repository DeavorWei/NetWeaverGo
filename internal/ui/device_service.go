package ui

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/NetWeaverGo/core/internal/security"
	"github.com/NetWeaverGo/core/internal/sshutil"
	"github.com/wailsapp/wails/v3/pkg/application"
	"gorm.io/gorm"
)

// DeviceService 设备管理服务 - 负责设备的增删改查
type DeviceService struct {
	wailsApp *application.App
	repo     repository.DeviceRepository
}

// BatchUpdateDeviceConnectionRequest 批量修改设备连接属性请求
// 各连接属性字段均为指针类型：nil 表示保持原值不变，非 nil 表示按新值覆盖。
type BatchUpdateDeviceConnectionRequest struct {
	DeviceIDs   []uint  `json:"deviceIds"`
	Protocol    *string `json:"protocol,omitempty"`
	Port        *int    `json:"port,omitempty"`
	Username    *string `json:"username,omitempty"`
	Password    *string `json:"password,omitempty"`
	ConnectMode *string `json:"connectMode,omitempty"`
	JumpHostID  *uint   `json:"jumpHostID,omitempty"`
	Charset     *string `json:"charset,omitempty"`
}

func cloneUintPtr(v *uint) *uint {
	if v == nil {
		return nil
	}
	copied := *v
	return &copied
}

// NewDeviceService 创建设备服务实例
func NewDeviceService(db *gorm.DB) *DeviceService {
	return NewDeviceServiceWithRepo(repository.NewDeviceRepositoryWithDB(db))
}

// NewDeviceServiceWithRepo 使用指定 Repository 创建设备服务实例（用于测试）
func NewDeviceServiceWithRepo(repo repository.DeviceRepository) *DeviceService {
	return &DeviceService{
		repo: repo,
	}
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *DeviceService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	return nil
}

// ListDevices 获取设备列表（不含密码）
// 列表场景不返回密码，密码仅在单设备详情接口中返回
func (s *DeviceService) ListDevices() ([]models.DeviceAssetListItem, error) {
	devices, err := s.repo.FindAll()
	if err != nil {
		logger.Error("DeviceService", "-", "查询设备列表失败: %v", err)
		return nil, err
	}

	items := make([]models.DeviceAssetListItem, len(devices))
	for i, d := range devices {
		items[i] = d.ToListItem()
	}
	return items, nil
}

// GetDeviceByID 根据 ID 获取单个设备详情（包含解密后的密码，用于编辑）
func (s *DeviceService) GetDeviceByID(id uint) (*models.DeviceAssetResponse, error) {
	device, err := s.repo.FindByID(id)
	if err != nil {
		logger.Error("DeviceService", "-", "查询设备详情失败: id=%d, err=%v", id, err)
		return nil, err
	}
	resp := device.ToResponse()
	return resp, nil
}

// ResetDeviceSSHHostKey 清理指定设备在 known_hosts 中的主机密钥记录。
func (s *DeviceService) ResetDeviceSSHHostKey(id uint) error {
	if id == 0 {
		logger.Warn("DeviceService", "-", "重置 SSH 主机密钥失败：无效的设备 ID")
		return fmt.Errorf("无效的设备 ID")
	}

	device, err := s.repo.FindByID(id)
	if err != nil {
		logger.Error("DeviceService", "-", "重置 SSH 主机密钥失败，设备不存在: id=%d, err=%v", id, err)
		return fmt.Errorf("设备不存在")
	}

	knownHostsPath := config.GetPathManager().GetSSHKnownHostsPath()
	removed, err := sshutil.RemoveKnownHost(knownHostsPath, device.IP)
	if err != nil {
		logger.Error("DeviceService", device.IP, "重置设备 SSH 主机密钥失败: id=%d, err=%v", id, err)
		return fmt.Errorf("重置 SSH 主机密钥失败")
	}
	if !removed {
		logger.Warn("DeviceService", device.IP, "重置 SSH 主机密钥跳过：未找到主机密钥记录 (id=%d)", id)
		return fmt.Errorf("未找到可清理的 SSH 主机密钥记录")
	}
	logger.Info("DeviceService", device.IP, "已重置设备 SSH 主机密钥: id=%d", id)
	return nil
}

// validateDeviceSecurityParams 对设备关键入参执行 security 包统一校验（C3 入参校验接线）
func validateDeviceSecurityParams(device *models.DeviceAsset) error {
	if device.IP != "" && !security.ValidateIPv4(device.IP) {
		return fmt.Errorf("IP 地址格式非法: %s", device.IP)
	}
	if device.Port != 0 && !security.ValidatePort(device.Port) {
		return fmt.Errorf("端口号非法(应在 1-65535): %d", device.Port)
	}
	return nil
}

// validateJumpHostExists 校验跳板机设备是否存在且未指向自身
func (s *DeviceService) validateJumpHostExists(deviceID uint, connectMode string, jumpHostID *uint) error {
	if !strings.EqualFold(strings.TrimSpace(connectMode), "jumphost") {
		return nil
	}
	if jumpHostID == nil || *jumpHostID == 0 {
		return fmt.Errorf("跳板机连接模式必须指定有效的跳板机设备")
	}
	if deviceID != 0 && *jumpHostID == deviceID {
		return fmt.Errorf("设备的跳板机不能指向自身")
	}
	if _, err := s.repo.FindByID(*jumpHostID); err != nil {
		return fmt.Errorf("关联的跳板机设备不存在 (ID: %d)", *jumpHostID)
	}
	return nil
}

// AddDevice 新增设备
func (s *DeviceService) AddDevice(device models.DeviceAsset) error {
	// 标准化设备信息
	config.NormalizeDevice(&device)

	// C3 入参安全校验（security 包统一校验函数）
	if err := validateDeviceSecurityParams(&device); err != nil {
		logger.Warn("DeviceService", device.IP, "新增设备参数校验失败: %v", err)
		return err
	}

	// 校验设备信息
	if err := config.ValidateDevice(&device); err != nil {
		logger.Warn("DeviceService", device.IP, "新增设备配置校验失败: %v", err)
		return err
	}

	// 校验跳板机是否存在
	if err := s.validateJumpHostExists(0, device.ConnectMode, device.JumpHostID); err != nil {
		logger.Warn("DeviceService", device.IP, "新增设备跳板机校验失败: %v", err)
		return err
	}

	// 检查 IP 是否已存在
	exists, err := s.repo.ExistsByIP(device.IP)
	if err != nil {
		logger.Error("DeviceService", device.IP, "新增设备检查 IP 唯一性失败: %v", err)
		return err
	}
	if exists {
		logger.Warn("DeviceService", device.IP, "新增设备失败，IP 已存在: %s", device.IP)
		return fmt.Errorf("IP 地址已存在")
	}

	if err := s.repo.Create(&device); err != nil {
		logger.Error("DeviceService", device.IP, "新增设备写入数据库失败: %v", err)
		return err
	}
	logger.Info("DeviceService", device.IP, "新增设备成功: id=%d, protocol=%s, port=%d, connectMode=%s, passwordSet=%v",
		device.ID, device.Protocol, device.Port, device.ConnectMode, strings.TrimSpace(device.Password) != "")
	return nil
}

// AddDevices 批量新增设备
func (s *DeviceService) AddDevices(devices []models.DeviceAsset) error {
	if len(devices) == 0 {
		return nil
	}

	expandedDevices := make([]models.DeviceAsset, 0, len(devices))

	for i := range devices {
		config.NormalizeDevice(&devices[i])

		if err := s.validateJumpHostExists(0, devices[i].ConnectMode, devices[i].JumpHostID); err != nil {
			logger.Warn("DeviceService", devices[i].IP, "批量新增第 %d 台设备跳板机校验失败: %v", i+1, err)
			return fmt.Errorf("第 %d 台设备: %v", i+1, err)
		}

		rangeResult, rangeErr := parseIPv4LastOctetRange(devices[i].IP)
		if rangeErr != nil {
			logger.Warn("DeviceService", devices[i].IP, "批量新增第 %d 台设备 IP 范围解析失败: %v", i+1, rangeErr)
			return fmt.Errorf("第 %d 台设备: %v", i+1, rangeErr)
		}

		if rangeResult != nil {
			for _, ip := range rangeResult.List {
				newDevice := devices[i]
				newDevice.IP = ip
				newDevice.JumpHostID = cloneUintPtr(devices[i].JumpHostID)
				if err := config.ValidateDevice(&newDevice); err != nil {
					logger.Warn("DeviceService", ip, "批量新增第 %d 台设备展开后校验失败: %v", i+1, err)
					return fmt.Errorf("第 %d 台设备: 展开后 IP %s 校验失败: %v", i+1, ip, err)
				}
				expandedDevices = append(expandedDevices, newDevice)
			}
			continue
		}

		if strings.Contains(devices[i].IP, "-") || strings.Contains(devices[i].IP, "~") {
			logger.Warn("DeviceService", devices[i].IP, "批量新增第 %d 台设备 IP 范围格式非法", i+1)
			return fmt.Errorf("第 %d 台设备: 无法识别IP范围格式，期望格式如: 192.168.1.10-20", i+1)
		}

		if err := config.ValidateDevice(&devices[i]); err != nil {
			logger.Warn("DeviceService", devices[i].IP, "批量新增第 %d 台设备校验失败: %v", i+1, err)
			return fmt.Errorf("第 %d 台设备: %v", i+1, err)
		}
		expandedDevices = append(expandedDevices, devices[i])
	}

	// 检查展开后的重复 IP
	ipSet := make(map[string]struct{}, len(expandedDevices))
	for _, d := range expandedDevices {
		if _, exists := ipSet[d.IP]; exists {
			logger.Warn("DeviceService", d.IP, "批量新增设备失败，请求中存在重复 IP: %s", d.IP)
			return fmt.Errorf("存在重复的 IP 地址: %s", d.IP)
		}
		ipSet[d.IP] = struct{}{}
	}

	// 检查 IP 是否已存在数据库中
	ips := make([]string, 0, len(expandedDevices))
	for _, d := range expandedDevices {
		ips = append(ips, d.IP)
	}
	existing, err := s.repo.FindByIPs(ips)
	if err != nil {
		logger.Error("DeviceService", "-", "批量新增设备检查现有 IP 失败: count=%d, err=%v", len(ips), err)
		return err
	}
	if len(existing) > 0 {
		logger.Warn("DeviceService", existing[0].IP, "批量新增设备失败，IP 已存在: %s", existing[0].IP)
		return fmt.Errorf("IP 地址已存在")
	}

	if err := s.repo.CreateBatch(expandedDevices); err != nil {
		logger.Error("DeviceService", "-", "批量新增设备写入数据库失败: count=%d, err=%v", len(expandedDevices), err)
		return err
	}
	logger.Info("DeviceService", "-", "批量新增设备成功: inputCount=%d, expandedCount=%d", len(devices), len(expandedDevices))
	return nil
}

// UpdateDevice 更新设备
func (s *DeviceService) UpdateDevice(id uint, device models.DeviceAsset) error {
	if id == 0 {
		logger.Warn("DeviceService", "-", "更新设备失败：无效的设备 ID")
		return fmt.Errorf("无效的设备 ID")
	}

	// 获取现有设备
	existing, err := s.repo.FindByID(id)
	if err != nil {
		logger.Error("DeviceService", "-", "更新设备失败，设备不存在: id=%d, err=%v", id, err)
		return fmt.Errorf("设备不存在")
	}

	passwordUpdated := strings.TrimSpace(device.Password) != ""
	// 字段合并：非零值覆盖，零值保留原值
	mergeDeviceFields(existing, device)

	// 标准化
	config.NormalizeDevice(existing)

	// C3 入参安全校验（security 包统一校验函数）
	if err := validateDeviceSecurityParams(existing); err != nil {
		logger.Warn("DeviceService", existing.IP, "更新设备参数校验失败: id=%d, err=%v", id, err)
		return err
	}

	// 校验
	if err := config.ValidateDevice(existing); err != nil {
		logger.Warn("DeviceService", existing.IP, "更新设备配置校验失败: id=%d, err=%v", id, err)
		return err
	}

	// 校验跳板机是否存在且未指向自身
	if err := s.validateJumpHostExists(existing.ID, existing.ConnectMode, existing.JumpHostID); err != nil {
		logger.Warn("DeviceService", existing.IP, "更新设备跳板机校验失败: id=%d, err=%v", id, err)
		return err
	}

	// IP 冲突检查
	if strings.TrimSpace(device.IP) != "" {
		conflict, err := s.repo.FindByIP(existing.IP)
		if err == nil && conflict.ID != id {
			logger.Warn("DeviceService", existing.IP, "更新设备失败，IP 冲突: %s (设备 %d 与 %d)", existing.IP, id, conflict.ID)
			return fmt.Errorf("IP 地址已被其他设备使用")
		}
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			logger.Error("DeviceService", existing.IP, "更新设备检查 IP 冲突失败: id=%d, err=%v", id, err)
			return err
		}
	}

	if err := s.repo.Update(existing); err != nil {
		logger.Error("DeviceService", existing.IP, "更新设备写入数据库失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("DeviceService", existing.IP, "更新设备成功: id=%d, protocol=%s, port=%d, connectMode=%s, passwordUpdated=%v",
		id, existing.Protocol, existing.Port, existing.ConnectMode, passwordUpdated)
	return nil
}

// mergeDeviceFields 字段合并：非零值覆盖，零值保留原值（供单设备及批量更新使用）
func mergeDeviceFields(existing *models.DeviceAsset, incoming models.DeviceAsset) {
	if strings.TrimSpace(incoming.IP) != "" {
		existing.IP = incoming.IP
	}
	if strings.TrimSpace(incoming.Protocol) != "" {
		existing.Protocol = incoming.Protocol
	}
	if incoming.Port != 0 {
		existing.Port = incoming.Port
	}
	if strings.TrimSpace(incoming.Username) != "" {
		existing.Username = incoming.Username
	}
	// Password: 使用统一密码合并规则
	pwdResult := config.MergePassword(existing.Password, strings.TrimSpace(incoming.Password))
	existing.Password = pwdResult.Password
	if strings.TrimSpace(incoming.Group) != "" {
		existing.Group = incoming.Group
	}
	if incoming.DisplayName != "" {
		existing.DisplayName = incoming.DisplayName
	}
	if incoming.Vendor != "" {
		existing.Vendor = incoming.Vendor
	}
	if strings.TrimSpace(incoming.Charset) != "" {
		existing.Charset = incoming.Charset
	}
	if strings.TrimSpace(incoming.ConnectMode) != "" {
		mode := strings.ToLower(strings.TrimSpace(incoming.ConnectMode))
		existing.ConnectMode = mode
		if mode == "jumphost" {
			existing.JumpHostID = cloneUintPtr(incoming.JumpHostID)
		} else {
			existing.JumpHostID = nil
		}
	} else if incoming.JumpHostID != nil {
		existing.JumpHostID = cloneUintPtr(incoming.JumpHostID)
	}
	if incoming.Role != "" {
		existing.Role = incoming.Role
	}
	if incoming.Site != "" {
		existing.Site = incoming.Site
	}
	if incoming.Description != "" {
		existing.Description = incoming.Description
	}
	if len(incoming.Tags) > 0 {
		existing.Tags = incoming.Tags
	}
}

// UpdateDevices 批量更新设备（支持部分字段更新）
func (s *DeviceService) UpdateDevices(devices []models.DeviceAsset) error {
	if len(devices) == 0 {
		return nil
	}

	// 校验阶段
	ids := make([]uint, 0, len(devices))
	for i := range devices {
		if devices[i].ID == 0 {
			logger.Warn("DeviceService", "-", "批量更新设备失败：存在无效设备 ID (index=%d)", i)
			return fmt.Errorf("批量更新时存在无效设备 ID")
		}
		ids = append(ids, devices[i].ID)
	}

	// 单次批量查询现有设备
	existingDevices, err := s.repo.FindByIDs(ids)
	if err != nil {
		logger.Error("DeviceService", "-", "批量查询设备失败: %v", err)
		return fmt.Errorf("查询设备失败")
	}

	// 构建 ID -> Device 映射
	existingMap := make(map[uint]*models.DeviceAsset, len(existingDevices))
	for i := range existingDevices {
		existingMap[existingDevices[i].ID] = &existingDevices[i]
	}

	// 字段合并 + 标准化 + 校验
	merged := make([]models.DeviceAsset, 0, len(devices))
	for i := range devices {
		existing, ok := existingMap[devices[i].ID]
		if !ok {
			logger.Error("DeviceService", "-", "批量更新失败，设备不存在: id=%d", devices[i].ID)
			return fmt.Errorf("设备不存在 (ID: %d)", devices[i].ID)
		}
		mergeDeviceFields(existing, devices[i])
		config.NormalizeDevice(existing)
		if err := validateDeviceSecurityParams(existing); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量更新第 %d 台设备参数校验失败: id=%d, err=%v", i+1, existing.ID, err)
			return fmt.Errorf("第 %d 台设备校验失败: %v", i+1, err)
		}
		if err := config.ValidateDevice(existing); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量更新第 %d 台设备配置校验失败: id=%d, err=%v", i+1, existing.ID, err)
			return fmt.Errorf("第 %d 台设备校验失败: %v", i+1, err)
		}
		if err := s.validateJumpHostExists(existing.ID, existing.ConnectMode, existing.JumpHostID); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量更新第 %d 台设备跳板机校验失败: id=%d, err=%v", i+1, existing.ID, err)
			return fmt.Errorf("第 %d 台设备校验失败: %v", i+1, err)
		}
		merged = append(merged, *existing)
	}

	if err := s.repo.UpdateBatch(merged); err != nil {
		logger.Error("DeviceService", "-", "批量更新设备写入数据库失败: count=%d, err=%v", len(merged), err)
		return err
	}
	logger.Info("DeviceService", "-", "批量更新设备成功: count=%d", len(merged))
	return nil
}

// BatchUpdateDeviceConnections 批量修改设备连接属性（协议、端口、用户名、密码、连接模式、跳板机、字符集）
// 仅覆盖请求中非 nil 的连接属性字段，未选中的字段保持原值不变；整体在事务中原子提交。
func (s *DeviceService) BatchUpdateDeviceConnections(req BatchUpdateDeviceConnectionRequest) error {
	if len(req.DeviceIDs) == 0 {
		logger.Warn("DeviceService", "-", "批量修改连接属性失败：未选择设备")
		return fmt.Errorf("请选择至少一台设备")
	}

	hasUpdates := req.Protocol != nil ||
		req.Port != nil ||
		req.Username != nil ||
		req.Password != nil ||
		req.ConnectMode != nil ||
		req.JumpHostID != nil ||
		req.Charset != nil
	if !hasUpdates {
		logger.Warn("DeviceService", "-", "批量修改连接属性失败：未指定修改字段 (deviceCount=%d)", len(req.DeviceIDs))
		return fmt.Errorf("请至少选择一项需要修改的连接属性")
	}

	// 去重并校验设备 ID
	uniqueIDs := make([]uint, 0, len(req.DeviceIDs))
	seenIDs := make(map[uint]struct{}, len(req.DeviceIDs))
	for _, id := range req.DeviceIDs {
		if id == 0 {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：存在无效设备 ID")
			return fmt.Errorf("批量修改时存在无效设备 ID")
		}
		if _, exists := seenIDs[id]; !exists {
			seenIDs[id] = struct{}{}
			uniqueIDs = append(uniqueIDs, id)
		}
	}

	// 前置校验连接属性入参
	var normalizedProtocol string
	if req.Protocol != nil {
		normalizedProtocol = strings.ToUpper(strings.TrimSpace(*req.Protocol))
		if !config.IsValidProtocol(normalizedProtocol) {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：无效协议类型=%s", *req.Protocol)
			return fmt.Errorf("无效的协议类型: %s", *req.Protocol)
		}
	}

	if req.Port != nil {
		if !security.ValidatePort(*req.Port) {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：端口越界=%d", *req.Port)
			return fmt.Errorf("端口号必须在 1-65535 之间")
		}
	}

	var normalizedCharset string
	if req.Charset != nil {
		normalizedCharset = strings.ToLower(strings.TrimSpace(*req.Charset))
		if !config.IsValidCharset(normalizedCharset) {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：无效字符集=%s", *req.Charset)
			return fmt.Errorf("无效的字符集: %s", *req.Charset)
		}
	}

	var normalizedConnectMode string
	if req.ConnectMode != nil {
		normalizedConnectMode = strings.ToLower(strings.TrimSpace(*req.ConnectMode))
		if normalizedConnectMode == "" {
			normalizedConnectMode = "direct"
		}
		if !config.IsValidConnectMode(normalizedConnectMode) {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：无效连接模式=%s", *req.ConnectMode)
			return fmt.Errorf("无效的连接模式: %s", *req.ConnectMode)
		}
		if normalizedConnectMode == "jumphost" {
			if req.JumpHostID == nil || *req.JumpHostID == 0 {
				logger.Warn("DeviceService", "-", "批量修改连接属性失败：跳板机模式未指定跳板机 ID")
				return fmt.Errorf("跳板机连接模式必须指定有效的跳板机设备")
			}
		}
	}

	// 若指定了跳板机，提前校验跳板机存在性及自引用
	shouldValidateJumpHost := (req.ConnectMode != nil && normalizedConnectMode == "jumphost") ||
		(req.ConnectMode == nil && req.JumpHostID != nil && *req.JumpHostID > 0)
	if shouldValidateJumpHost && req.JumpHostID != nil {
		if _, exists := seenIDs[*req.JumpHostID]; exists {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：跳板机自引用 (jumpHostID=%d)", *req.JumpHostID)
			return fmt.Errorf("跳板机设备不能包含在当前待修改的设备列表中")
		}
		if _, err := s.repo.FindByID(*req.JumpHostID); err != nil {
			logger.Warn("DeviceService", "-", "批量修改连接属性失败：跳板机不存在 (jumpHostID=%d, err=%v)", *req.JumpHostID, err)
			return fmt.Errorf("关联的跳板机设备不存在 (ID: %d)", *req.JumpHostID)
		}
	}

	// 单次批量查询现有设备
	existingDevices, err := s.repo.FindByIDs(uniqueIDs)
	if err != nil {
		logger.Error("DeviceService", "-", "批量修改连接属性查询设备失败: %v", err)
		return fmt.Errorf("查询设备失败")
	}

	existingMap := make(map[uint]*models.DeviceAsset, len(existingDevices))
	for i := range existingDevices {
		existingMap[existingDevices[i].ID] = &existingDevices[i]
	}

	merged := make([]models.DeviceAsset, 0, len(uniqueIDs))
	for _, id := range uniqueIDs {
		existing, ok := existingMap[id]
		if !ok {
			logger.Error("DeviceService", "-", "批量修改连接属性失败，设备不存在: id=%d", id)
			return fmt.Errorf("设备不存在 (ID: %d)", id)
		}

		if req.Protocol != nil {
			existing.Protocol = normalizedProtocol
		}
		if req.Port != nil {
			existing.Port = *req.Port
		}
		if req.Username != nil {
			existing.Username = strings.TrimSpace(*req.Username)
		}
		if req.Password != nil {
			existing.Password = strings.TrimSpace(*req.Password)
		}
		if req.ConnectMode != nil {
			existing.ConnectMode = normalizedConnectMode
			if normalizedConnectMode == "jumphost" {
				existing.JumpHostID = cloneUintPtr(req.JumpHostID)
			} else {
				existing.JumpHostID = nil
			}
		} else if req.JumpHostID != nil {
			if *req.JumpHostID == 0 {
				existing.JumpHostID = nil
			} else {
				if !strings.EqualFold(strings.TrimSpace(existing.ConnectMode), "jumphost") {
					logger.Warn("DeviceService", existing.IP, "批量修改连接属性失败：设备非跳板机模式无法设置跳板机 (id=%d)", id)
					return fmt.Errorf("设备 %s 当前非跳板机连接模式，请同时修改连接模式为跳板机", existing.IP)
				}
				existing.JumpHostID = cloneUintPtr(req.JumpHostID)
			}
		}
		if req.Charset != nil {
			existing.Charset = normalizedCharset
		}

		config.NormalizeDevice(existing)
		if err := validateDeviceSecurityParams(existing); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量修改连接属性参数校验失败: id=%d, err=%v", id, err)
			return fmt.Errorf("设备 %s 校验失败: %v", existing.IP, err)
		}
		if err := config.ValidateDevice(existing); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量修改连接属性配置校验失败: id=%d, err=%v", id, err)
			return fmt.Errorf("设备 %s 校验失败: %v", existing.IP, err)
		}
		if err := s.validateJumpHostExists(existing.ID, existing.ConnectMode, existing.JumpHostID); err != nil {
			logger.Warn("DeviceService", existing.IP, "批量修改连接属性跳板机校验失败: id=%d, err=%v", id, err)
			return fmt.Errorf("设备 %s 校验失败: %v", existing.IP, err)
		}

		merged = append(merged, *existing)
	}

	if err := s.repo.UpdateBatch(merged); err != nil {
		logger.Error("DeviceService", "-", "批量修改设备连接属性写入数据库失败: count=%d, err=%v", len(merged), err)
		return err
	}
	logger.Info("DeviceService", "-", "批量修改设备连接属性成功: count=%d, protocolUpdated=%v, portUpdated=%v, usernameUpdated=%v, passwordUpdated=%v, connectModeUpdated=%v, jumpHostUpdated=%v, charsetUpdated=%v",
		len(merged), req.Protocol != nil, req.Port != nil, req.Username != nil, req.Password != nil, req.ConnectMode != nil, req.JumpHostID != nil, req.Charset != nil)
	return nil
}

// DeleteDevice 删除设备
func (s *DeviceService) DeleteDevice(id uint) error {
	if err := s.repo.Delete(id); err != nil {
		logger.Error("DeviceService", "-", "删除设备失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("DeviceService", "-", "删除设备成功: id=%d", id)
	return nil
}

// DeleteDevices 批量删除设备
func (s *DeviceService) DeleteDevices(ids []uint) error {
	if err := s.repo.DeleteBatch(ids); err != nil {
		logger.Error("DeviceService", "-", "批量删除设备失败: count=%d, err=%v", len(ids), err)
		return err
	}
	logger.Info("DeviceService", "-", "批量删除设备成功: count=%d", len(ids))
	return nil
}

// GetProtocolDefaultPorts 获取协议默认端口映射
func (s *DeviceService) GetProtocolDefaultPorts() map[string]int {
	return config.ProtocolDefaultPorts
}

// GetValidProtocols 获取有效协议列表
func (s *DeviceService) GetValidProtocols() []string {
	return config.ValidProtocols
}
