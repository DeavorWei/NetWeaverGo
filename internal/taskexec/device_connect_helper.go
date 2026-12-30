package taskexec

import (
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/NetWeaverGo/core/internal/sshutil"
)

// resolveDeviceConnectionRouting 统一解析设备的连接模式 (direct | jumphost | proxy)。
// 跳板机模式使用底层 SSH 隧道（JumpHostConfig），不再向 PreCommands 注入脆弱的 CLI 二次登录命令。
func resolveDeviceConnectionRouting(
	repo repository.DeviceRepository,
	device *models.DeviceAsset,
	settings *models.GlobalSettings,
) (jumpHostCfg *sshutil.JumpHostConfig, proxyAddr string, err error) {
	if device == nil {
		return nil, "", fmt.Errorf("device is nil")
	}

	mode := strings.ToLower(strings.TrimSpace(device.ConnectMode))
	switch mode {
	case "jumphost":
		if repo == nil {
			return nil, "", fmt.Errorf("设备 %s 配置为跳板机连接模式，但设备仓库未初始化", device.IP)
		}
		if device.JumpHostID == nil || *device.JumpHostID == 0 {
			return nil, "", fmt.Errorf("设备 %s 配置为跳板机连接模式，但未关联有效跳板机(JumpHostID)", device.IP)
		}
		if *device.JumpHostID == device.ID && device.ID != 0 {
			return nil, "", fmt.Errorf("设备 %s 的跳板机不能指向自身(ID: %d)", device.IP, device.ID)
		}
		jumpHost, findErr := repo.FindByID(*device.JumpHostID)
		if findErr != nil || jumpHost == nil {
			return nil, "", fmt.Errorf("设备 %s 关联的跳板机(ID: %d)不存在: %v", device.IP, *device.JumpHostID, findErr)
		}
		if strings.TrimSpace(jumpHost.IP) == "" {
			return nil, "", fmt.Errorf("设备 %s 关联的跳板机(ID: %d)缺少IP地址", device.IP, *device.JumpHostID)
		}
		port := jumpHost.Port
		if port <= 0 {
			port = config.DefaultSSHPort
		}
		var timeout time.Duration
		if settings != nil && settings.ConnectTimeout != "" {
			if d, parseErr := time.ParseDuration(settings.ConnectTimeout); parseErr == nil {
				timeout = d
			} else {
				logger.Warn("TaskExec", device.IP, "跳板机 ConnectTimeout 配置格式无效，将使用默认超时: value=%q, err=%v", settings.ConnectTimeout, parseErr)
			}
		}
		hostKeyPolicy, knownHostsPath := config.ResolveSSHHostKeyPolicy()
		jumpProxy := ""
		if strings.EqualFold(jumpHost.ConnectMode, "proxy") && settings != nil {
			jumpProxy = settings.ProxyAddress
		}
		return &sshutil.JumpHostConfig{
			IP:             jumpHost.IP,
			Port:           port,
			Username:       jumpHost.Username,
			Password:       jumpHost.Password,
			Timeout:        timeout,
			ProxyAddr:      jumpProxy,
			HostKeyPolicy:  hostKeyPolicy,
			KnownHostsPath: knownHostsPath,
		}, "", nil

	case "proxy":
		if settings != nil {
			proxyAddr = strings.TrimSpace(settings.ProxyAddress)
		}
		if proxyAddr == "" && strings.HasPrefix(device.Description, "proxy=") {
			proxyAddr = strings.TrimSpace(strings.TrimPrefix(device.Description, "proxy="))
		}
		if proxyAddr == "" {
			logger.Warn("TaskExec", device.IP, "设备配置为 proxy 模式，但未解析到有效代理地址")
		}
		return nil, proxyAddr, nil

	default:
		return nil, "", nil
	}
}

// buildDeviceExecutorOptions 统一构造 DeviceExecutor 配置（连接路由 + DeviceProfile + 日志 + 错误策略）。
func buildDeviceExecutorOptions(
	repo repository.DeviceRepository,
	device *models.DeviceAsset,
	settings *models.GlobalSettings,
	logSession *report.DeviceLogSession,
	runID string,
	errorMode string,
	profileOverride *config.DeviceProfile,
) (executor.ExecutorOptions, error) {
	return buildDeviceExecutorOptionsWithUnattended(repo, device, settings, logSession, runID, errorMode, profileOverride, false)
}

// buildDeviceExecutorOptionsWithUnattended 在 buildDeviceExecutorOptions 基础上支持无人值守决策策略。
func buildDeviceExecutorOptionsWithUnattended(
	repo repository.DeviceRepository,
	device *models.DeviceAsset,
	settings *models.GlobalSettings,
	logSession *report.DeviceLogSession,
	runID string,
	errorMode string,
	profileOverride *config.DeviceProfile,
	unattended bool,
) (executor.ExecutorOptions, error) {
	if device == nil {
		return executor.ExecutorOptions{}, fmt.Errorf("device is nil")
	}
	if settings == nil {
		settings = config.GetGlobalSettings()
	}

	jumpHost, proxyAddr, err := resolveDeviceConnectionRouting(repo, device, settings)
	if err != nil {
		return executor.ExecutorOptions{}, err
	}

	profile := profileOverride
	vendor := strings.TrimSpace(device.Vendor)
	if profile != nil && strings.TrimSpace(profile.Vendor) != "" {
		vendor = profile.Vendor
	} else if profile == nil && vendor != "" {
		profile, _ = config.ResolveProfile(device.Vendor, device.Model, device.Version)
	}

	opts := executor.ExecutorOptions{
		Vendor:        vendor,
		DeviceProfile: profile,
		LogSession:    logSession,
		Protocol:      device.Protocol,
		RunID:         runID,
		Charset:       device.Charset,
		ProxyAddr:     proxyAddr,
		JumpHost:      jumpHost,
		ErrorMode:     errorMode,
	}
	if errorMode != "" {
		opts.DecisionHandler = BuildDecisionHandlerWithMode(runID, errorMode, unattended)
		opts.SuspendHandler = BuildSuspendHandlerWithMode(runID, errorMode, unattended)
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("TaskExec", runID, "已解析设备连接配置: device=%s, mode=%s, vendor=%s, protocol=%s, hasJumpHost=%t, hasProxy=%t, hasProfile=%t",
			device.IP, device.ConnectMode, vendor, device.Protocol, jumpHost != nil, proxyAddr != "", profile != nil)
	}
	return opts, nil
}
