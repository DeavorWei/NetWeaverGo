package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

const (
	defaultStorageRootName = "netWeaverGoData"
	storageBootstrapFile   = "storage_root.json"
	sqliteFileName         = "netweaver.db"
)

type storageRootBootstrap struct {
	StorageRoot string `json:"storageRoot"`
}

// PathManager 统一管理应用所有运行时路径
type PathManager struct {
	mu sync.RWMutex

	WorkDir            string
	DefaultStorageRoot string
	StorageRoot        string

	DBDir             string
	DBPath            string
	AppLogDir         string
	AppLogPath        string
	FrontendLogDir    string
	FrontendLogPath   string
	LogArchiveDir     string
	BackupConfigDir   string
	DBBackupDir       string
	SSHDir            string
	SSHKnownHostsPath string

	// 拓扑发现相关路径
	TopologyRawDir string // 原始 CLI 输出目录

	// SNMP 相关路径
	SNMPDBPath string // SNMP 独立数据库路径（仅存储查询凭据）

	bootstrapPath   string
	pendingWarnings []string
}

// 全局路径管理器
var (
	pathManager     *PathManager
	pathManagerOnce sync.Once
)

// GetPathManager 获取全局路径管理器（单例）
func GetPathManager() *PathManager {
	pathManagerOnce.Do(func() {
		pathManager = newPathManager()
	})
	return pathManager
}

// NormalizeStorageRoot 将用户输入路径标准化为绝对路径；空字符串时回退默认根目录
func NormalizeStorageRoot(candidate string) string {
	pm := GetPathManager()
	pm.mu.RLock()
	workDir := pm.WorkDir
	pm.mu.RUnlock()
	return normalizeStorageRootCandidate(workDir, candidate)
}

// ValidateStorageRootWritable 校验目录可写
func ValidateStorageRootWritable(candidate string) error {
	normalized := NormalizeStorageRoot(candidate)
	if err := os.MkdirAll(normalized, 0755); err != nil {
		return fmt.Errorf("创建数据根目录失败: %w", err)
	}

	fp, err := os.CreateTemp(normalized, ".write-check-*")
	if err != nil {
		return fmt.Errorf("数据根目录不可写: %w", err)
	}
	path := fp.Name()
	_ = fp.Close()
	if rmErr := os.Remove(path); rmErr != nil && !os.IsNotExist(rmErr) {
		logger.Warn("Config", "-", "清理目录可写性探测临时文件失败: path=%s, err=%v", path, rmErr)
	}
	return nil
}

// newPathManager 创建路径管理器
func newPathManager() *PathManager {
	var cwd string
	var initWarnings []string
	exePath, err := os.Executable()
	if err == nil {
		cwd = filepath.Dir(exePath)
	} else {
		initWarnings = append(initWarnings, fmt.Sprintf("获取可执行文件路径失败，回退当前工作目录: %v", err))
		cwd, err = os.Getwd()
		if err != nil {
			initWarnings = append(initWarnings, fmt.Sprintf("获取当前工作目录失败，回退相对目录 '.': %v", err))
			cwd = "."
		}
	}

	defaultRoot := filepath.Join(cwd, defaultStorageRootName)
	pm := &PathManager{
		WorkDir:            cwd,
		DefaultStorageRoot: defaultRoot,
		StorageRoot:        defaultRoot,
		bootstrapPath:      filepath.Join(defaultRoot, storageBootstrapFile),
		pendingWarnings:    initWarnings,
	}

	if storageRoot, loadErr := pm.loadBootstrapStorageRoot(); loadErr == nil && strings.TrimSpace(storageRoot) != "" {
		pm.StorageRoot = normalizeStorageRootCandidate(cwd, storageRoot)
	} else if loadErr != nil && !os.IsNotExist(loadErr) {
		pm.pendingWarnings = append(pm.pendingWarnings, fmt.Sprintf("读取 storage root bootstrap 失败，回退默认目录: %v", loadErr))
	}

	pm.rebuildDerivedPathsLocked()
	return pm
}

// FlushBootstrapWarnings 将日志系统初始化前缓存的路径启动警告补写入全局日志。
func (pm *PathManager) FlushBootstrapWarnings() {
	if pm == nil {
		return
	}
	pm.mu.Lock()
	warnings := pm.pendingWarnings
	pm.pendingWarnings = nil
	pm.mu.Unlock()

	for _, msg := range warnings {
		logger.Warn("Config", "-", "%s", msg)
	}
}

func normalizeStorageRootCandidate(workDir, candidate string) string {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		trimmed = filepath.Join(workDir, defaultStorageRootName)
	}
	if !filepath.IsAbs(trimmed) {
		trimmed = filepath.Join(workDir, trimmed)
	}
	return filepath.Clean(trimmed)
}

func (pm *PathManager) rebuildDerivedPathsLocked() {
	pm.DBDir = filepath.Join(pm.StorageRoot, "db")
	pm.DBPath = filepath.Join(pm.DBDir, sqliteFileName)
	pm.AppLogDir = filepath.Join(pm.StorageRoot, "logs")
	pm.AppLogPath = filepath.Join(pm.AppLogDir, "app.log")
	pm.FrontendLogDir = filepath.Join(pm.StorageRoot, "logs")
	pm.FrontendLogPath = filepath.Join(pm.FrontendLogDir, "frontend.log")
	pm.LogArchiveDir = filepath.Join(pm.AppLogDir, logger.LogArchiveDirName)
	pm.BackupConfigDir = filepath.Join(pm.StorageRoot, "backup", "config")
	pm.DBBackupDir = filepath.Join(pm.StorageRoot, "backup", "db")
	pm.SSHDir = filepath.Join(pm.StorageRoot, "ssh")
	pm.SSHKnownHostsPath = filepath.Join(pm.SSHDir, "known_hosts")

	// 拓扑发现相关路径
	pm.TopologyRawDir = filepath.Join(pm.StorageRoot, "topology", "raw")

	// SNMP 相关路径
	pm.SNMPDBPath = filepath.Join(pm.DBDir, "snmp.db")
}

func (pm *PathManager) ensureDirectoriesLocked() error {
	if strings.TrimSpace(pm.LogArchiveDir) == "" && strings.TrimSpace(pm.AppLogDir) != "" {
		pm.LogArchiveDir = filepath.Join(pm.AppLogDir, logger.LogArchiveDirName)
	}
	dirs := []string{
		pm.DBDir,
		pm.AppLogDir,
		pm.FrontendLogDir,
		pm.LogArchiveDir,
		pm.BackupConfigDir,
		pm.DBBackupDir,
		pm.SSHDir,
		filepath.Dir(pm.bootstrapPath),
		// 拓扑发现相关目录
		pm.TopologyRawDir,
	}
	for _, dir := range dirs {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		if err := os.MkdirAll(dir, 0755); err != nil {
			logger.Error("Config", "-", "创建存储目录失败: path=%s, err=%v", dir, err)
			return err
		}
	}
	return nil
}

func (pm *PathManager) loadBootstrapStorageRoot() (string, error) {
	data, err := os.ReadFile(pm.bootstrapPath)
	if err != nil {
		return "", err
	}
	var bootstrap storageRootBootstrap
	if err := json.Unmarshal(data, &bootstrap); err != nil {
		return "", err
	}
	return bootstrap.StorageRoot, nil
}

func (pm *PathManager) persistBootstrapLocked() error {
	if err := os.MkdirAll(filepath.Dir(pm.bootstrapPath), 0755); err != nil {
		return err
	}
	payload := storageRootBootstrap{StorageRoot: pm.StorageRoot}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(pm.bootstrapPath, data, 0644)
}

// EnsureDirectories 确保所有必要目录存在
func (pm *PathManager) EnsureDirectories() error {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	return pm.ensureDirectoriesLocked()
}

// UpdateStorageRoot 更新数据根目录，并持久化 bootstrap
func (pm *PathManager) UpdateStorageRoot(candidate string) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	pm.StorageRoot = normalizeStorageRootCandidate(pm.WorkDir, candidate)
	pm.rebuildDerivedPathsLocked()

	if err := pm.ensureDirectoriesLocked(); err != nil {
		logger.Error("Config", "-", "更新存储根目录创建目录失败: root=%s, err=%v", pm.StorageRoot, err)
		return err
	}
	if err := pm.persistBootstrapLocked(); err != nil {
		logger.Error("Config", "-", "持久化 storage root bootstrap 失败: path=%s, err=%v", pm.bootstrapPath, err)
		return err
	}
	return nil
}

func (pm *PathManager) GetStorageRoot() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.StorageRoot
}

func (pm *PathManager) GetDBPath() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.DBPath
}

func (pm *PathManager) GetAppLogPath() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.AppLogPath
}

func (pm *PathManager) GetFrontendLogPath() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.FrontendLogPath
}

// GetLogArchiveDir 获取程序运行日志历史归档目录（<StorageRoot>/logs/logfiles）
func (pm *PathManager) GetLogArchiveDir() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	if strings.TrimSpace(pm.LogArchiveDir) == "" && strings.TrimSpace(pm.AppLogDir) != "" {
		return filepath.Join(pm.AppLogDir, logger.LogArchiveDirName)
	}
	return pm.LogArchiveDir
}

func (pm *PathManager) GetBackupDir() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.BackupConfigDir
}

// GetDBBackupDir 获取主数据库升级前自动备份目录（<StorageRoot>/backup/db）
func (pm *PathManager) GetDBBackupDir() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.DBBackupDir
}

func (pm *PathManager) GetSSHKnownHostsPath() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.SSHKnownHostsPath
}

// GetSNMPDBPath 获取 SNMP 独立数据库路径
func (pm *PathManager) GetSNMPDBPath() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.SNMPDBPath
}

func (pm *PathManager) GetBackupFilePath(subDir, fileName string) string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	if strings.TrimSpace(subDir) == "" {
		return filepath.Join(pm.BackupConfigDir, fileName)
	}
	return filepath.Join(pm.BackupConfigDir, subDir, fileName)
}

func resolvePathPattern(pattern, deviceIP string, t time.Time) string {
	res := pattern

	cleanIP := strings.ReplaceAll(deviceIP, ":", "-")

	res = strings.ReplaceAll(res, "%H", cleanIP)
	res = strings.ReplaceAll(res, "%Y", fmt.Sprintf("%04d", t.Year()))
	res = strings.ReplaceAll(res, "%M", fmt.Sprintf("%02d", t.Month()))
	res = strings.ReplaceAll(res, "%D", fmt.Sprintf("%02d", t.Day()))
	res = strings.ReplaceAll(res, "%h", fmt.Sprintf("%02d", t.Hour()))
	res = strings.ReplaceAll(res, "%m", fmt.Sprintf("%02d", t.Minute()))
	res = strings.ReplaceAll(res, "%s", fmt.Sprintf("%02d", t.Second()))

	return filepath.Clean(res)
}

// isPathWithinRoot 判断 path 是否在 root 目录下（含 root 本身）。
// 仅对 root 调用 EvalSymlinks 解析符号链接（root 应已存在），
// path 是新创建的路径，不存在符号链接，仅做 filepath.Clean。
// 在 Windows 上做大小写不敏感比较。
func isPathWithinRoot(path, root string) bool {
	// 仅解析 root 的符号链接（root 应已存在）
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		// EvalSymlinks 失败（root 不存在等），回退到原始路径
		realRoot = root
	}

	// path 是新创建的路径，不存在符号链接，直接 Clean
	cleanPath := filepath.Clean(path)
	cleanRoot := filepath.Clean(realRoot)

	if cleanPath == cleanRoot {
		return true
	}

	prefix := cleanRoot + string(filepath.Separator)
	// Windows 文件系统不区分大小写，使用 EqualFold 做前缀比较
	if filepath.IsAbs(cleanRoot) && len(cleanPath) >= len(prefix) {
		candidate := cleanPath[:len(prefix)]
		if strings.EqualFold(candidate, prefix) {
			return true
		}
	}
	// 非 Windows 或路径长度不足，回退到精确匹配
	return strings.HasPrefix(cleanPath, prefix)
}

func buildBackupLocalPath(saveRoot, dirPattern, filePattern, deviceIP string, timestamp time.Time) string {
	dirName := resolvePathPattern(dirPattern, deviceIP, timestamp)
	fileName := resolvePathPattern(filePattern, deviceIP, timestamp)

	// saveRoot 为空时拒绝生成路径，避免写入不可预期的位置
	if strings.TrimSpace(saveRoot) == "" {
		logger.Warn("Config", "-", "buildBackupLocalPath: saveRoot 为空，使用 fallback 路径")
		return filepath.Join("escape_prevented", fileName)
	}

	fullPath := filepath.Join(saveRoot, dirName, fileName)

	if !isPathWithinRoot(fullPath, saveRoot) {
		cleanRoot := filepath.Clean(saveRoot)
		logger.Warn("Config", "-", "路径逃逸防护触发: fullPath=%s, saveRoot=%s, 重定向到 escape_prevented", fullPath, saveRoot)
		return filepath.Join(cleanRoot, "escape_prevented", fileName)
	}

	return filepath.Clean(fullPath)
}

func (pm *PathManager) GetBackupConfigFilePath(saveRoot, dirPattern, filePattern, deviceIP string, timestamp time.Time) string {
	root := saveRoot
	if strings.TrimSpace(root) == "" {
		pm.mu.RLock()
		root = pm.BackupConfigDir
		pm.mu.RUnlock()
	}
	return buildBackupLocalPath(root, dirPattern, filePattern, deviceIP, timestamp)
}

// GetTopologyRawDir 获取拓扑原始输出目录
func (pm *PathManager) GetTopologyRawDir() string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return pm.TopologyRawDir
}

// GetDiscoveryRawFilePath 获取发现任务原始审计输出文件路径
// 格式: <TopologyRawDir>/<taskID>/<deviceIP>/<commandKey>.txt
// 用于保存原始字节流，供审计和排障使用
func (pm *PathManager) GetDiscoveryRawFilePath(taskID, deviceIP, commandKey string) string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return filepath.Join(pm.TopologyRawDir, taskID, deviceIP, commandKey+".txt")
}

// GetDiscoveryNormalizedFilePath 获取发现任务规范化输出文件路径
// 格式: <TopologyRawDir>/../normalized/<taskID>/<deviceIP>/<commandKey>.txt
// 用于保存规范化后的输出，供 parser 读取
func (pm *PathManager) GetDiscoveryNormalizedFilePath(taskID, deviceIP, commandKey string) string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	normalizedDir := filepath.Join(pm.StorageRoot, "topology", "normalized")
	return filepath.Join(normalizedDir, taskID, deviceIP, commandKey+".txt")
}

// GetCEASRawFilePath 获取 CEAS 硬件清单任务原始命令输出文件路径
// 格式: <StorageRoot>/ceas/<taskID>/<deviceIP>/<commandKey>.txt
func (pm *PathManager) GetCEASRawFilePath(taskID, deviceIP, commandKey string) string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return filepath.Join(pm.StorageRoot, "ceas", taskID, deviceIP, commandKey+".txt")
}

// GetInspectionRawFilePath 获取巡检任务原始命令输出与报告文件路径
// 格式: <StorageRoot>/inspection/<taskID>/<deviceIP>/<filename>
func (pm *PathManager) GetInspectionRawFilePath(taskID, deviceIP, filename string) string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	cleanFilename := strings.ReplaceAll(filename, " ", "_")
	return filepath.Join(pm.StorageRoot, "inspection", taskID, deviceIP, cleanFilename)
}

// GetAllPaths 获取全部路径（调试用）
func (pm *PathManager) GetAllPaths() map[string]string {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return map[string]string{
		"workDir":            pm.WorkDir,
		"defaultStorageRoot": pm.DefaultStorageRoot,
		"storageRoot":        pm.StorageRoot,
		"dbPath":             pm.DBPath,
		"appLogPath":         pm.AppLogPath,
		"frontendLogPath":    pm.FrontendLogPath,
		"logArchiveDir":      pm.LogArchiveDir,
		"backupConfigDir":    pm.BackupConfigDir,
		"sshKnownHostsPath":  pm.SSHKnownHostsPath,
	}
}
