package logger

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// LogArchiveDirName 历史程序运行日志归档目录名（位于 logs/ 下）
	LogArchiveDirName = "logfiles"
	// DefaultLogArchiveMaxFileSize 单文件归档触发阈值（固定 10MB）
	DefaultLogArchiveMaxFileSize int64 = 10 * 1024 * 1024
	// DefaultLogRetentionDays 历史归档日志默认保存周期（天），0 表示永久保留
	DefaultLogRetentionDays = 30
	// DefaultLogMaxArchiveSizeMB logfiles 历史归档目录默认总容量上限（MB），0 表示不限制
	DefaultLogMaxArchiveSizeMB = 200
)

// LogRetentionPolicy 程序运行日志历史归档保留策略
type LogRetentionPolicy struct {
	RetentionDays    int // 历史归档保存周期（天），0 表示永久保留
	MaxArchiveSizeMB int // logfiles 历史归档总容量上限（MB），0 表示不限制
}

var (
	retentionPolicyMu     sync.RWMutex
	globalRetentionPolicy = LogRetentionPolicy{
		RetentionDays:    DefaultLogRetentionDays,
		MaxArchiveSizeMB: DefaultLogMaxArchiveSizeMB,
	}
	archiveCleanupMu sync.Mutex
)

// SetLogRetentionPolicy 线程安全地设置历史日志保留策略
func SetLogRetentionPolicy(policy LogRetentionPolicy) {
	if policy.RetentionDays < 0 {
		policy.RetentionDays = 0
	}
	if policy.MaxArchiveSizeMB < 0 {
		policy.MaxArchiveSizeMB = 0
	}
	retentionPolicyMu.Lock()
	globalRetentionPolicy = policy
	retentionPolicyMu.Unlock()
}

// GetLogRetentionPolicy 线程安全地获取当前历史日志保留策略
func GetLogRetentionPolicy() LogRetentionPolicy {
	retentionPolicyMu.RLock()
	defer retentionPolicyMu.RUnlock()
	return globalRetentionPolicy
}

// ResolveLogArchiveDir 根据日志文件路径计算其历史归档目录（同级 logfiles 目录）
func ResolveLogArchiveDir(logPath string) string {
	if strings.TrimSpace(logPath) == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(logPath), LogArchiveDirName)
}

// ArchiveLogFile 将已有非空日志文件移动至同级 logfiles/ 目录，并以文件最后写入时间（ModTime）重命名。
// 例如: app.log -> logfiles/app_20261230_123012.log；同秒重名时自动追加 _1/_2 后缀。
// 文件不存在或大小为 0 字节时跳过归档并返回 ("", nil)。
// 调用方须确保已关闭该文件的打开句柄（Windows 下打开中的文件无法 Rename）。
func ArchiveLogFile(logPath string) (string, error) {
	if strings.TrimSpace(logPath) == "" {
		return "", nil
	}

	info, err := os.Stat(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", fmt.Errorf("检查日志文件状态失败 (%s): %w", logPath, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("日志路径不能是目录: %s", logPath)
	}
	// 0 字节空文件不归档，避免产生大量无意义历史空文件
	if info.Size() == 0 {
		return "", nil
	}

	archiveDir := ResolveLogArchiveDir(logPath)
	if err := os.MkdirAll(archiveDir, 0755); err != nil {
		return "", fmt.Errorf("创建历史日志目录失败 (%s): %w", archiveDir, err)
	}

	targetPath, err := buildUniqueArchivePath(archiveDir, filepath.Base(logPath), info.ModTime())
	if err != nil {
		return "", err
	}

	if err := moveFilePreservingModTime(logPath, targetPath, info.ModTime()); err != nil {
		return "", fmt.Errorf("归档日志文件失败 (%s -> %s): %w", logPath, targetPath, err)
	}

	return targetPath, nil
}

func buildUniqueArchivePath(archiveDir, baseName string, modTime time.Time) (string, error) {
	ext := filepath.Ext(baseName)
	stem := strings.TrimSuffix(baseName, ext)
	if stem == "" {
		stem = "log"
	}
	ts := modTime.Format("20060102_150405")

	candidate := filepath.Join(archiveDir, fmt.Sprintf("%s_%s%s", stem, ts, ext))
	if _, err := os.Stat(candidate); os.IsNotExist(err) {
		return candidate, nil
	}

	for idx := 1; idx < 100000; idx++ {
		candidate = filepath.Join(archiveDir, fmt.Sprintf("%s_%s_%d%s", stem, ts, idx, ext))
		if _, err := os.Stat(candidate); os.IsNotExist(err) {
			return candidate, nil
		}
	}

	return "", fmt.Errorf("无法为日志文件生成唯一归档名称: %s", baseName)
}

func moveFilePreservingModTime(src, dst string, modTime time.Time) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}

	// 跨设备或特殊文件系统下兜底使用复制+删除，并保留原 ModTime
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0640)
	if err != nil {
		_ = in.Close()
		return err
	}
	if _, copyErr := io.Copy(out, in); copyErr != nil {
		_ = out.Close()
		_ = in.Close()
		_ = os.Remove(dst)
		return copyErr
	}
	closeOutErr := out.Close()
	_ = in.Close()
	if closeOutErr != nil {
		_ = os.Remove(dst)
		return closeOutErr
	}
	_ = os.Chtimes(dst, modTime, modTime)
	if rmErr := os.Remove(src); rmErr != nil && !os.IsNotExist(rmErr) {
		return rmErr
	}
	return nil
}

type archiveFileEntry struct {
	path    string
	name    string
	modTime time.Time
	size    int64
}

func isManagedArchiveLogFile(name string) bool {
	return strings.HasSuffix(strings.ToLower(name), ".log")
}

// CleanupLogArchives 按保留周期与历史总容量上限清理指定 logfiles 目录。
// 注意：本函数可能被日志写入锁内触发，内部严禁调用 logger.Info/Warn/Error，以免递归死锁。
func CleanupLogArchives(archiveDir string, policy LogRetentionPolicy) error {
	return cleanupLogArchivesAt(archiveDir, policy, time.Now())
}

func cleanupLogArchivesAt(archiveDir string, policy LogRetentionPolicy, now time.Time) error {
	if strings.TrimSpace(archiveDir) == "" {
		return nil
	}
	if policy.RetentionDays <= 0 && policy.MaxArchiveSizeMB <= 0 {
		return nil
	}

	archiveCleanupMu.Lock()
	defer archiveCleanupMu.Unlock()

	entries, err := os.ReadDir(archiveDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("读取历史日志目录失败 (%s): %w", archiveDir, err)
	}

	files := make([]archiveFileEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !isManagedArchiveLogFile(entry.Name()) {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			if os.IsNotExist(infoErr) {
				continue
			}
			continue
		}
		files = append(files, archiveFileEntry{
			path:    filepath.Join(archiveDir, entry.Name()),
			name:    entry.Name(),
			modTime: info.ModTime(),
			size:    info.Size(),
		})
	}

	var errs []error

	// 1. 按保存周期清理超期日志
	if policy.RetentionDays > 0 {
		cutoff := now.Add(-time.Duration(policy.RetentionDays) * 24 * time.Hour)
		remaining := make([]archiveFileEntry, 0, len(files))
		for _, f := range files {
			if f.modTime.Before(cutoff) {
				if rmErr := os.Remove(f.path); rmErr != nil && !os.IsNotExist(rmErr) {
					fmt.Fprintf(os.Stderr, "[Logger] 清理超期历史日志失败 (%s): %v\n", f.path, rmErr)
					errs = append(errs, rmErr)
					remaining = append(remaining, f)
				}
				continue
			}
			remaining = append(remaining, f)
		}
		files = remaining
	}

	// 2. 按 logfiles 历史总容量上限清理（超限时优先删除最旧文件）
	if policy.MaxArchiveSizeMB > 0 {
		maxBytes := int64(policy.MaxArchiveSizeMB) * 1024 * 1024
		var totalBytes int64
		for _, f := range files {
			totalBytes += f.size
		}
		if totalBytes > maxBytes {
			sort.Slice(files, func(i, j int) bool {
				if !files[i].modTime.Equal(files[j].modTime) {
					return files[i].modTime.Before(files[j].modTime)
				}
				return files[i].name < files[j].name
			})
			for _, f := range files {
				if totalBytes <= maxBytes {
					break
				}
				if rmErr := os.Remove(f.path); rmErr != nil && !os.IsNotExist(rmErr) {
					fmt.Fprintf(os.Stderr, "[Logger] 清理超容量历史日志失败 (%s): %v\n", f.path, rmErr)
					errs = append(errs, rmErr)
					continue
				}
				totalBytes -= f.size
			}
		}
	}

	return errors.Join(errs...)
}

// CleanupActiveLogArchives 对当前活跃的 app.log 与 frontend.log 对应的归档目录执行清理
func CleanupActiveLogArchives() error {
	policy := GetLogRetentionPolicy()
	seen := make(map[string]struct{}, 2)
	var dirs []string

	if appDir := ResolveLogArchiveDir(GetGlobalLogPath()); appDir != "" {
		key := strings.ToLower(filepath.Clean(appDir))
		seen[key] = struct{}{}
		dirs = append(dirs, appDir)
	}
	if feDir := ResolveLogArchiveDir(GetFrontendLogPath()); feDir != "" {
		key := strings.ToLower(filepath.Clean(feDir))
		if _, exists := seen[key]; !exists {
			seen[key] = struct{}{}
			dirs = append(dirs, feDir)
		}
	}

	var errs []error
	for _, dir := range dirs {
		if err := CleanupLogArchives(dir, policy); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
