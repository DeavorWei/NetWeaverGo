package logger

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

var (
	appLogPath       = filepath.Join("logs", "app.log")
	appLogFile       *os.File
	appLogSize       int64
	appLogMu         sync.Mutex
	appLogWriteErrs  atomic.Uint64
	maxAppLogSize    int64 = 20 * 1024 * 1024 // 20MB
	maxAppLogBackups int   = 5

	enableDebug   atomic.Bool // 调试日志开关 (Debug级别)
	enableVerbose atomic.Bool // 详细日志开关 (Verbose级别，包含所有Debug日志)
	consoleMuted  atomic.Bool // 终端输出静音开关
)

// 日志级别常量
const (
	LevelError   = "Error"
	LevelWarn    = "Warn"
	LevelInfo    = "Info"
	LevelDebug   = "Debug"
	LevelVerbose = "Verbose"
)

// SetDebugEnabled 线程安全地设置 Debug 日志开关
func SetDebugEnabled(enabled bool) {
	enableDebug.Store(enabled)
}

// IsDebugEnabled 线程安全地读取 Debug 日志开关
func IsDebugEnabled() bool {
	return enableDebug.Load()
}

// SetVerboseEnabled 线程安全地设置 Verbose 日志开关
func SetVerboseEnabled(enabled bool) {
	enableVerbose.Store(enabled)
}

// IsVerboseEnabled 线程安全地读取 Verbose 日志开关
func IsVerboseEnabled() bool {
	return enableVerbose.Load()
}

// SetConsoleMuted 线程安全地设置终端日志输出静音开关
func SetConsoleMuted(muted bool) {
	consoleMuted.Store(muted)
}

// IsConsoleMuted 线程安全地读取终端日志输出静音开关
func IsConsoleMuted() bool {
	return consoleMuted.Load()
}

// InitGlobalLogger 初始化全局应用日志文件（首次启动调用）
func InitGlobalLogger(logPath string) error {
	return openGlobalLogFile(logPath, true)
}

// ReconfigureGlobalLogger 重新配置日志文件路径（切换 storageRoot 时调用）
func ReconfigureGlobalLogger(logPath string) error {
	return openGlobalLogFile(logPath, false)
}

// CloseGlobalLogger 关闭全局应用日志文件
func CloseGlobalLogger() error {
	appLogMu.Lock()
	defer appLogMu.Unlock()
	if appLogFile == nil {
		appLogSize = 0
		return nil
	}
	err := appLogFile.Close()
	appLogFile = nil
	appLogSize = 0
	return err
}

func openGlobalLogFile(logPath string, truncate bool) error {
	appLogMu.Lock()
	defer appLogMu.Unlock()

	if logPath == "" {
		logPath = appLogPath
	}
	dir := filepath.Dir(logPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return fmt.Errorf("无法创建日志目录: %w", err)
	}

	// 若目标路径与当前已打开日志文件为同一文件，先关闭旧句柄再重新打开，避免 Windows 下截断/句柄冲突
	if appLogFile != nil {
		sameFile := false
		if oldInfo, err1 := appLogFile.Stat(); err1 == nil {
			if newInfo, err2 := os.Stat(logPath); err2 == nil && os.SameFile(oldInfo, newInfo) {
				sameFile = true
			}
		}
		if sameFile {
			_ = appLogFile.Close()
			appLogFile = nil
			appLogSize = 0
		}
	}

	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if truncate {
		flags = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	}

	file, err := os.OpenFile(logPath, flags, 0640)
	if err != nil {
		return fmt.Errorf("无法打开全局日志文件: %w", err)
	}

	stat, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return fmt.Errorf("无法获取全局日志文件信息: %w", err)
	}

	if appLogFile != nil {
		_ = appLogFile.Close()
	}
	appLogFile = file
	appLogPath = logPath
	appLogSize = stat.Size()
	appLogWriteErrs.Store(0)

	return nil
}

// GetGlobalLogPath 返回当前全局日志文件路径
func GetGlobalLogPath() string {
	appLogMu.Lock()
	defer appLogMu.Unlock()
	return appLogPath
}

// rotateAppLogLocked 按大小轮转全局日志文件（调用前必须持有 appLogMu）
func rotateAppLogLocked() {
	if appLogFile == nil {
		return
	}

	if err := appLogFile.Close(); err != nil {
		fmt.Fprintf(os.Stderr, "[Logger] 轮转关闭全局日志文件失败: %v\n", err)
	}
	appLogFile = nil
	appLogSize = 0

	if maxAppLogBackups > 0 {
		oldestBackup := fmt.Sprintf("%s.%d", appLogPath, maxAppLogBackups)
		if err := os.Remove(oldestBackup); err != nil && !os.IsNotExist(err) {
			fmt.Fprintf(os.Stderr, "[Logger] 删除最旧全局日志备份失败 (%s): %v\n", oldestBackup, err)
		}

		for i := maxAppLogBackups - 1; i >= 1; i-- {
			oldPath := fmt.Sprintf("%s.%d", appLogPath, i)
			newPath := fmt.Sprintf("%s.%d", appLogPath, i+1)
			if err := os.Rename(oldPath, newPath); err != nil && !os.IsNotExist(err) {
				fmt.Fprintf(os.Stderr, "[Logger] 重命名全局日志备份失败 (%s -> %s): %v\n", oldPath, newPath, err)
			}
		}

		backupPath := fmt.Sprintf("%s.1", appLogPath)
		if err := os.Rename(appLogPath, backupPath); err != nil && !os.IsNotExist(err) {
			fmt.Fprintf(os.Stderr, "[Logger] 轮转全局日志文件失败 (%s -> %s): %v\n", appLogPath, backupPath, err)
		}
	}

	file, err := os.OpenFile(appLogPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0640)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[Logger] 轮转后无法创建新全局日志文件 (%s): %v\n", appLogPath, err)
		return
	}
	appLogFile = file
	appLogSize = 0
}

// writeGlobalLog 写入全局日志，同时输出到终端
func writeGlobalLog(level string, module string, ip string, format string, args ...interface{}) {
	msg := fmt.Sprintf(format, args...)

	// 统一脱敏处理：所有日志输出都经过脱敏器
	msg = globalSanitizer.Sanitize(msg)

	timestamp := time.Now().Format("2006/01/02 15:04:05")
	if module == "" {
		module = "-"
	}
	if ip == "" {
		ip = "-"
	}
	logLine := fmt.Sprintf("[%s] [%s] [%s] [%s] %s\n", timestamp, level, module, ip, msg)

	// 终端输出
	if !IsConsoleMuted() {
		fmt.Print(logLine)
	}

	// 文件落盘
	appLogMu.Lock()
	defer appLogMu.Unlock()
	if appLogFile != nil {
		n, err := appLogFile.WriteString(logLine)
		if err != nil {
			count := appLogWriteErrs.Add(1)
			if count == 1 || count%100 == 0 {
				fmt.Fprintf(os.Stderr, "[Logger] 写入全局日志文件失败 (已发生 %d 次): %v\n", count, err)
			}
			return
		}
		appLogSize += int64(n)
		if maxAppLogSize > 0 && appLogSize >= maxAppLogSize {
			rotateAppLogLocked()
		}
	}
}

// Info 输出信息级别日志
func Info(module string, ip string, format string, args ...interface{}) {
	writeGlobalLog(LevelInfo, module, ip, format, args...)
}

// Warn 输出警告级别日志
func Warn(module string, ip string, format string, args ...interface{}) {
	writeGlobalLog(LevelWarn, module, ip, format, args...)
}

// Error 输出错误级别日志
func Error(module string, ip string, format string, args ...interface{}) {
	writeGlobalLog(LevelError, module, ip, format, args...)
}

// Debug 输出调试级别日志
func Debug(module string, ip string, format string, args ...interface{}) {
	if !IsDebugEnabled() && !IsVerboseEnabled() {
		return
	}
	writeGlobalLog(LevelDebug, module, ip, format, args...)
}

// Verbose 输出详细级别日志（仅在 Verbose 开关开启时生效）
// Verbose 级别包含最详细的日志信息，如底层通信数据、完整输出内容等
func Verbose(module string, ip string, format string, args ...interface{}) {
	if !IsVerboseEnabled() {
		return
	}
	writeGlobalLog(LevelVerbose, module, ip, format, args...)
}
