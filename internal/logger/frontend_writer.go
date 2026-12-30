package logger

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// FrontendLogEntry 前端日志条目
type FrontendLogEntry struct {
	Level     string  `json:"level"`     // 日志级别: error, warn, info, debug
	Message   string  `json:"message"`   // 日志消息
	Timestamp string  `json:"timestamp"` // ISO 8601 时间戳 (前端生成)
	Module    string  `json:"module"`    // 来源模块 (可选)
	Stack     *string `json:"stack"`     // 堆栈信息 (可选，错误时提供)
	URL       *string `json:"url"`       // 当前页面 URL (可选)
	UserAgent *string `json:"userAgent"` // 用户代理 (可选)
}

// FrontendLogWriterConfig 前端日志写入器配置
type FrontendLogWriterConfig struct {
	BufferSize     int           // 缓冲队列大小，默认 1000
	FlushInterval  time.Duration // 刷新间隔，默认 500ms
	MaxFileSize    int64         // 单文件最大大小，固定默认 10MB
	MaxBackupFiles int           // 已废弃：保留用于结构兼容，实际清理策略由 LogRetentionPolicy 统一控制
}

// DefaultFrontendLogWriterConfig 默认配置
var DefaultFrontendLogWriterConfig = FrontendLogWriterConfig{
	BufferSize:     1000,
	FlushInterval:  500 * time.Millisecond,
	MaxFileSize:    DefaultLogArchiveMaxFileSize, // 10MB
	MaxBackupFiles: 5,
}

// FrontendLogWriter 前端日志写入器
type FrontendLogWriter struct {
	mu            sync.Mutex
	file          *os.File
	filePath      string
	currentSize   int64
	buffer        chan string
	bufferSize    int
	flushInterval time.Duration
	maxFileSize   int64
	maxBackups    int
	stopCh        chan struct{}
	doneCh        chan struct{}
	flushCh       chan struct{}
	closeOnce     sync.Once
	closed        atomic.Bool
	droppedCount  atomic.Uint64
}

// 全局前端日志写入器实例
var globalFrontendWriter *FrontendLogWriter
var frontendWriterMu sync.Mutex

// InitFrontendLogWriter 初始化前端日志写入器。
// 当 archiveExisting 为 true（程序启动）时，先将已有非空日志归档到同级 logfiles/ 目录，再创建新日志文件。
func InitFrontendLogWriter(logPath string, config FrontendLogWriterConfig, archiveExisting bool) error {
	if logPath == "" {
		return fmt.Errorf("日志路径不能为空")
	}

	// 应用默认值
	if config.BufferSize <= 0 {
		config.BufferSize = DefaultFrontendLogWriterConfig.BufferSize
	}
	if config.FlushInterval <= 0 {
		config.FlushInterval = DefaultFrontendLogWriterConfig.FlushInterval
	}
	if config.MaxFileSize <= 0 {
		config.MaxFileSize = DefaultLogArchiveMaxFileSize
	}

	// 确保日志与历史归档目录存在
	dir := filepath.Dir(logPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return fmt.Errorf("无法创建前端日志目录: %w", err)
	}
	archiveDir := ResolveLogArchiveDir(logPath)
	if archiveDir != "" {
		if err := os.MkdirAll(archiveDir, 0755); err != nil {
			return fmt.Errorf("无法创建前端历史日志目录: %w", err)
		}
	}

	frontendWriterMu.Lock()
	defer frontendWriterMu.Unlock()

	// 先关闭旧实例，避免 Windows 上同一路径归档/重开时句柄冲突
	if globalFrontendWriter != nil {
		globalFrontendWriter.Close()
		globalFrontendWriter = nil
	}

	var archivedPath string
	if archiveExisting {
		var archiveErr error
		archivedPath, archiveErr = ArchiveLogFile(logPath)
		if archiveErr != nil {
			Warn("FrontendLog", "-", "启动归档前端日志文件失败 (%s): %v", logPath, archiveErr)
		}
	}

	// 打开文件
	flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
	if archiveExisting {
		flags = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	}
	file, err := os.OpenFile(logPath, flags, 0640)
	if err != nil {
		return fmt.Errorf("无法打开前端日志文件: %w", err)
	}

	// 获取当前文件大小
	stat, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return fmt.Errorf("无法获取前端日志文件信息: %w", err)
	}

	writer := &FrontendLogWriter{
		file:          file,
		filePath:      logPath,
		currentSize:   stat.Size(),
		buffer:        make(chan string, config.BufferSize),
		bufferSize:    config.BufferSize,
		flushInterval: config.FlushInterval,
		maxFileSize:   config.MaxFileSize,
		maxBackups:    config.MaxBackupFiles,
		stopCh:        make(chan struct{}),
		doneCh:        make(chan struct{}),
		flushCh:       make(chan struct{}, 1),
	}

	// 启动后台刷新协程
	go writer.flushLoop()

	globalFrontendWriter = writer

	if archivedPath != "" {
		_ = CleanupLogArchives(archiveDir, GetLogRetentionPolicy())
	}

	return nil
}

func sanitizeFrontendEntry(entry FrontendLogEntry) FrontendLogEntry {
	entry.Message = globalSanitizer.Sanitize(entry.Message)
	entry.Module = globalSanitizer.Sanitize(entry.Module)
	if entry.Stack != nil && *entry.Stack != "" {
		sanitized := globalSanitizer.Sanitize(*entry.Stack)
		entry.Stack = &sanitized
	}
	if entry.URL != nil && *entry.URL != "" {
		sanitized := globalSanitizer.Sanitize(*entry.URL)
		entry.URL = &sanitized
	}
	return entry
}

// Write 写入日志条目 (非阻塞)
func (w *FrontendLogWriter) Write(entry FrontendLogEntry) {
	if w.closed.Load() {
		return
	}

	// 脱敏处理
	entry = sanitizeFrontendEntry(entry)

	// 格式化日志行
	logLine := w.formatLogLine(entry)

	if w.closed.Load() {
		return
	}

	// 非阻塞写入缓冲区
	select {
	case w.buffer <- logLine:
		// 成功写入缓冲区
	default:
		// 缓冲区满，丢弃日志 (避免阻塞，限频告警)
		c := w.droppedCount.Add(1)
		if c == 1 || c%100 == 0 {
			Warn("FrontendLog", "-", "缓冲区已满，已累计丢弃 %d 条日志，样本: %s", c, truncateString(logLine, 100))
		}
	}
}

// WriteImmediate 立即写入日志条目（用于 error 级别）
func (w *FrontendLogWriter) WriteImmediate(entry FrontendLogEntry) {
	if w.closed.Load() {
		return
	}

	// 脱敏处理
	entry = sanitizeFrontendEntry(entry)

	// 格式化日志行
	logLine := w.formatLogLine(entry)

	// 直接写入文件
	w.writeToFile([]string{logLine})
}

// WriteBatch 批量写入日志条目
func (w *FrontendLogWriter) WriteBatch(entries []FrontendLogEntry) {
	if w.closed.Load() {
		return
	}
	for _, entry := range entries {
		w.Write(entry)
	}
}

// formatLogLine 格式化日志行
func (w *FrontendLogWriter) formatLogLine(entry FrontendLogEntry) string {
	timestamp := entry.Timestamp
	if timestamp == "" {
		timestamp = time.Now().Format("2006/01/02 15:04:05")
	}

	module := entry.Module
	if module == "" {
		module = "Frontend"
	}

	// 标准化日志级别（首字母大写）
	level := normalizeLevel(entry.Level)

	logLine := fmt.Sprintf("[%s] [%s] [%s] %s", timestamp, level, module, entry.Message)

	if entry.Stack != nil && *entry.Stack != "" {
		logLine += "\n  Stack: " + *entry.Stack
	}

	return logLine + "\n"
}

// normalizeLevel 标准化日志级别
func normalizeLevel(level string) string {
	trimmed := strings.TrimSpace(level)
	switch strings.ToLower(trimmed) {
	case "error":
		return LevelError
	case "warn":
		return LevelWarn
	case "info":
		return LevelInfo
	case "debug":
		return LevelDebug
	case "verbose":
		return LevelVerbose
	default:
		return trimmed
	}
}

// truncateString 按 UTF-8 rune 截断字符串，避免截断多字节字符
func truncateString(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	return string(runes[:maxLen]) + "..."
}

// flushLoop 后台刷新循环
func (w *FrontendLogWriter) flushLoop() {
	ticker := time.NewTicker(w.flushInterval)
	defer ticker.Stop()
	defer close(w.doneCh)

	var pending []string

	for {
		select {
		case logLine := <-w.buffer:
			pending = append(pending, logLine)
			// 达到批量写入阈值时立即刷新
			if len(pending) >= 10 {
				w.writeToFile(pending)
				pending = nil
			}
		case <-ticker.C:
			if len(pending) > 0 {
				w.writeToFile(pending)
				pending = nil
			}
		case <-w.flushCh:
			// 强制刷新信号
			if len(pending) > 0 {
				w.writeToFile(pending)
				pending = nil
			}
		case <-w.stopCh:
			// 退出前收集缓冲区剩余日志并一次性刷新落盘
			for {
				select {
				case logLine := <-w.buffer:
					pending = append(pending, logLine)
				default:
					if len(pending) > 0 {
						w.writeToFile(pending)
					}
					return
				}
			}
		}
	}
}

// writeToFile 写入文件
func (w *FrontendLogWriter) writeToFile(lines []string) {
	if len(lines) == 0 {
		return
	}

	w.mu.Lock()
	defer w.mu.Unlock()

	if w.file == nil {
		if w.closed.Load() {
			return
		}
		file, err := os.OpenFile(w.filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0640)
		if err != nil {
			Error("FrontendLog", "-", "重新打开前端日志文件失败 (%s): %v", w.filePath, err)
			return
		}
		if stat, statErr := file.Stat(); statErr == nil {
			w.currentSize = stat.Size()
		}
		w.file = file
	}

	for _, line := range lines {
		n, err := w.file.WriteString(line)
		if err != nil {
			Error("FrontendLog", "-", "写入前端日志文件失败: %v", err)
			return
		}
		w.currentSize += int64(n)

		// 检查是否需要归档（单文件大于阈值时触发归档）
		if w.maxFileSize > 0 && w.currentSize > w.maxFileSize {
			w.rotateFileLocked()
			if w.file == nil {
				return
			}
		}
	}
}

// rotateFileLocked 按大小归档前端日志文件到 logfiles 目录（调用前必须持有锁）
func (w *FrontendLogWriter) rotateFileLocked() {
	if w.file == nil {
		return
	}

	// 关闭当前文件以释放句柄
	_ = w.file.Close()
	w.file = nil
	w.currentSize = 0

	if _, err := ArchiveLogFile(w.filePath); err != nil {
		Warn("FrontendLog", "-", "归档前端日志文件失败 (%s): %v", w.filePath, err)
	} else {
		_ = CleanupLogArchives(ResolveLogArchiveDir(w.filePath), GetLogRetentionPolicy())
	}

	// 创建新文件
	file, err := os.OpenFile(w.filePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0640)
	if err != nil {
		Error("FrontendLog", "-", "无法创建新前端日志文件 (%s): %v", w.filePath, err)
		return
	}

	w.file = file
	w.currentSize = 0
}

// Flush 强制刷新缓冲区
func (w *FrontendLogWriter) Flush() {
	if w.closed.Load() {
		return
	}
	select {
	case w.flushCh <- struct{}{}:
		// 发送刷新信号
	default:
		// 已有待处理的刷新信号
	}
}

// Close 关闭写入器（幂等安全）
func (w *FrontendLogWriter) Close() {
	w.closeOnce.Do(func() {
		w.closed.Store(true)
		close(w.stopCh)
		<-w.doneCh // 等待刷新协程退出

		w.mu.Lock()
		defer w.mu.Unlock()
		if w.file != nil {
			_ = w.file.Close()
			w.file = nil
		}
	})
}

// GetFrontendLogWriter 获取全局前端日志写入器
func GetFrontendLogWriter() *FrontendLogWriter {
	frontendWriterMu.Lock()
	defer frontendWriterMu.Unlock()
	return globalFrontendWriter
}

// GetFrontendLogPath 返回当前全局前端日志文件路径
func GetFrontendLogPath() string {
	frontendWriterMu.Lock()
	defer frontendWriterMu.Unlock()
	if globalFrontendWriter == nil {
		return ""
	}
	return globalFrontendWriter.filePath
}

// CloseFrontendLogWriter 关闭全局前端日志写入器
func CloseFrontendLogWriter() {
	frontendWriterMu.Lock()
	defer frontendWriterMu.Unlock()

	if globalFrontendWriter != nil {
		globalFrontendWriter.Close()
		globalFrontendWriter = nil
	}
}
