package report

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
)

// SystemLogsSubDir 存放辅助日志（summary/journal/raw）的子目录名。
const SystemLogsSubDir = "system_logs"

// RawTranscriptSink 为 SSH 原始流提供统一的写入接口。
type RawTranscriptSink interface {
	Write([]byte) (int, error)
	WriteMarker(format string, args ...interface{})
}

// DeviceLogPaths 记录单台设备的三类日志路径。
type DeviceLogPaths struct {
	SummaryPath string
	DetailPath  string
	RawPath     string
	JournalPath string
}

// DeviceLogSession 表示单台设备的一次执行日志会话。
type DeviceLogSession struct {
	IP      string
	Summary *SummaryLogger
	Detail  *DetailLogger
	Raw     *RawLogger
	Journal *JournalLogger
}

// WriteSummary 追加简略日志。
func (s *DeviceLogSession) WriteSummary(message string) error {
	if s == nil || s.Summary == nil {
		return nil
	}
	return s.Summary.WriteLine(message)
}

// WriteDetailCommand 记录发送命令。
func (s *DeviceLogSession) WriteDetailCommand(command string) error {
	if s == nil || s.Detail == nil {
		return nil
	}
	return s.Detail.WriteCommand(command)
}

// WriteDetailChunk 记录规范化后的 SSH 输出文本。
func (s *DeviceLogSession) WriteDetailChunk(chunk string) error {
	if s == nil || s.Detail == nil {
		return nil
	}
	return s.Detail.WriteNormalizedText(chunk)
}

// FlushDetail 刷新详细日志尾部缓冲。
func (s *DeviceLogSession) FlushDetail() error {
	if s == nil || s.Detail == nil {
		return nil
	}
	return s.Detail.FlushPending()
}

// RawSink 返回原始日志 sink。
func (s *DeviceLogSession) RawSink() RawTranscriptSink {
	if s == nil {
		return nil
	}
	return s.Raw
}

// WriteJournalRecord 追加结构化事件。
func (s *DeviceLogSession) WriteJournalRecord(record interface{}) error {
	if s == nil || s.Journal == nil {
		return nil
	}
	return s.Journal.WriteRecord(record)
}

// closedDeviceLogMeta 保存已关闭写句柄设备的只读元数据，供 CloseDevice 后继续查询路径、行数与尾部摘要（L-25）。
type closedDeviceLogMeta struct {
	paths        DeviceLogPaths
	summaryLines int
	detailLines  int
	summaryTail  []string
	hasRaw       bool
}

// ExecutionLogStore 统一管理单次执行中的所有设备日志。
type ExecutionLogStore struct {
	mu         sync.RWMutex
	storageDir string
	startTime  time.Time
	sessions   map[string]*DeviceLogSession
	closedMeta map[string]closedDeviceLogMeta
}

// NewExecutionLogStore 创建日志存储管理器。
func NewExecutionLogStore(taskName string, startTime time.Time) (*ExecutionLogStore, error) {
	if startTime.IsZero() {
		startTime = time.Now()
	}

	taskNameSafe := SanitizeDirName(taskName)
	if taskNameSafe == "" {
		taskNameSafe = "task"
	}
	timeStr := startTime.Format("20060102_150405")
	dirName := fmt.Sprintf("%s-%s", taskNameSafe, timeStr)

	baseRoot := filepath.Join(config.GetPathManager().GetStorageRoot(), "execution")
	storageDir := filepath.Join(baseRoot, dirName)
	// 防止同秒同名任务冲突覆盖日志目录
	if _, err := os.Stat(storageDir); err == nil {
		suffix := fmt.Sprintf("%03d", startTime.Nanosecond()/1e6)
		candidate := filepath.Join(baseRoot, fmt.Sprintf("%s-%s_%s", taskNameSafe, timeStr, suffix))
		for idx := 1; ; idx++ {
			if _, statErr := os.Stat(candidate); os.IsNotExist(statErr) {
				storageDir = candidate
				break
			}
			candidate = filepath.Join(baseRoot, fmt.Sprintf("%s-%s_%s_%d", taskNameSafe, timeStr, suffix, idx))
		}
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("LogStore", "-", "日志目录同名冲突，已追加后缀避让: dir=%s", storageDir)
		}
	}
	if err := os.MkdirAll(storageDir, 0755); err != nil {
		return nil, fmt.Errorf("创建日志目录失败: %v", err)
	}
	logger.Info("LogStore", "-", "创建执行日志存储目录: task=%s dir=%s", taskNameSafe, storageDir)

	return &ExecutionLogStore{
		storageDir: storageDir,
		startTime:  startTime,
		sessions:   make(map[string]*DeviceLogSession),
		closedMeta: make(map[string]closedDeviceLogMeta),
	}, nil
}

// FormatRunDirName 生成本次运行的目录名：<任务名>-<YYYYMMDD_HHMMSS>。
func FormatRunDirName(taskName string, startTime time.Time) string {
	if startTime.IsZero() {
		startTime = time.Now()
	}
	taskNameSafe := SanitizeDirName(taskName)
	if taskNameSafe == "" {
		taskNameSafe = "task"
	}
	return fmt.Sprintf("%s-%s", taskNameSafe, startTime.Format("20060102_150405"))
}

// StorageDir 返回本次运行对应的日志存储目录（供报告 CSV 同目录输出）。
func (ls *ExecutionLogStore) StorageDir() string {
	if ls == nil {
		return ""
	}
	ls.mu.RLock()
	defer ls.mu.RUnlock()
	return ls.storageDir
}

// EnsureDevice 初始化单台设备的日志会话。
// L-25: 若该设备此前已通过 CloseDevice 关闭句柄，则以追加模式重开并延续行数与尾部缓存，避免多阶段截断前序日志。
func (ls *ExecutionLogStore) EnsureDevice(ip string, enableRaw bool) (*DeviceLogSession, error) {
	ls.mu.Lock()
	defer ls.mu.Unlock()

	if err := os.MkdirAll(filepath.Join(ls.storageDir, SystemLogsSubDir), 0755); err != nil {
		return nil, fmt.Errorf("创建辅助日志目录失败: %v", err)
	}

	if session, exists := ls.sessions[ip]; exists {
		if session.Journal == nil {
			journalLogger, err := NewJournalLogger(ls.buildFilePath(ip, "journal"))
			if err != nil {
				return nil, err
			}
			session.Journal = journalLogger
		}
		if enableRaw && session.Raw == nil {
			rawLogger, err := NewRawLogger(ls.buildFilePath(ip, "raw"))
			if err != nil {
				return nil, err
			}
			session.Raw = rawLogger
		}
		return session, nil
	}

	if meta, wasClosed := ls.closedMeta[ip]; wasClosed {
		summaryPath := meta.paths.SummaryPath
		if summaryPath == "" {
			summaryPath = ls.buildFilePath(ip, "summary")
		}
		detailPath := meta.paths.DetailPath
		if detailPath == "" {
			detailPath = ls.buildFilePath(ip, "detail")
		}
		journalPath := meta.paths.JournalPath
		if journalPath == "" {
			journalPath = ls.buildFilePath(ip, "journal")
		}

		summaryLogger, err := newSummaryLoggerAppend(summaryPath, meta.summaryLines, meta.summaryTail)
		if err != nil {
			return nil, err
		}
		detailLogger, err := newDetailLoggerAppend(detailPath, meta.detailLines)
		if err != nil {
			_ = summaryLogger.Close()
			return nil, err
		}
		journalLogger, err := newJournalLoggerAppend(journalPath)
		if err != nil {
			_ = detailLogger.Close()
			_ = summaryLogger.Close()
			return nil, err
		}

		session := &DeviceLogSession{
			IP:      ip,
			Summary: summaryLogger,
			Detail:  detailLogger,
			Journal: journalLogger,
		}
		if enableRaw || meta.hasRaw {
			rawPath := meta.paths.RawPath
			if rawPath == "" {
				rawPath = ls.buildFilePath(ip, "raw")
			}
			rawLogger, rawErr := newRawLoggerAppend(rawPath)
			if rawErr != nil {
				_ = journalLogger.Close()
				_ = detailLogger.Close()
				_ = summaryLogger.Close()
				return nil, rawErr
			}
			session.Raw = rawLogger
		}

		delete(ls.closedMeta, ip)
		ls.sessions[ip] = session
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("LogStore", ip, "以追加模式重开设备日志会话: summaryLines=%d detailLines=%d hasRaw=%t", meta.summaryLines, meta.detailLines, session.Raw != nil)
		}
		return session, nil
	}

	summaryLogger, err := NewSummaryLogger(ls.buildFilePath(ip, "summary"))
	if err != nil {
		return nil, err
	}

	detailLogger, err := NewDetailLogger(ls.buildFilePath(ip, "detail"))
	if err != nil {
		_ = summaryLogger.Close()
		return nil, err
	}

	session := &DeviceLogSession{
		IP:      ip,
		Summary: summaryLogger,
		Detail:  detailLogger,
	}

	journalLogger, err := NewJournalLogger(ls.buildFilePath(ip, "journal"))
	if err != nil {
		_ = detailLogger.Close()
		_ = summaryLogger.Close()
		return nil, err
	}
	session.Journal = journalLogger

	if enableRaw {
		rawLogger, rawErr := NewRawLogger(ls.buildFilePath(ip, "raw"))
		if rawErr != nil {
			_ = journalLogger.Close()
			_ = detailLogger.Close()
			_ = summaryLogger.Close()
			return nil, rawErr
		}
		session.Raw = rawLogger
	}

	ls.sessions[ip] = session
	return session, nil
}

// GetDeviceSession 获取设备日志会话。
func (ls *ExecutionLogStore) GetDeviceSession(ip string) *DeviceLogSession {
	ls.mu.RLock()
	defer ls.mu.RUnlock()
	return ls.sessions[ip]
}

// CloseDevice 关闭并释放单台设备的写文件句柄，同时保留路径、行数与尾部摘要元数据以支持后续只读查询（L-25）。
// 完成后活跃 FD 峰值仅受并发度约束，与总设备数彻底解耦。
func (ls *ExecutionLogStore) CloseDevice(ip string) {
	if ls == nil || strings.TrimSpace(ip) == "" {
		return
	}
	ls.mu.Lock()
	defer ls.mu.Unlock()

	session, ok := ls.sessions[ip]
	if !ok || session == nil {
		return
	}
	closeSessionHandles(ip, session)
	if ls.closedMeta == nil {
		ls.closedMeta = make(map[string]closedDeviceLogMeta)
	}
	ls.closedMeta[ip] = snapshotSessionMeta(session)
	delete(ls.sessions, ip)
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("LogStore", ip, "已关闭并释放设备日志写句柄")
	}
}

// GetDetailLogCount 获取详细日志总行数。
func (ls *ExecutionLogStore) GetDetailLogCount(ip string) int {
	ls.mu.RLock()
	session := ls.sessions[ip]
	meta, hasClosed := ls.closedMeta[ip]
	ls.mu.RUnlock()
	if session != nil && session.Detail != nil {
		return session.Detail.LineCount()
	}
	if hasClosed {
		return meta.detailLines
	}
	return 0
}

// GetSummaryLogCount 获取简略日志总行数。
func (ls *ExecutionLogStore) GetSummaryLogCount(ip string) int {
	ls.mu.RLock()
	session := ls.sessions[ip]
	meta, hasClosed := ls.closedMeta[ip]
	ls.mu.RUnlock()
	if session != nil && session.Summary != nil {
		return session.Summary.LineCount()
	}
	if hasClosed {
		return meta.summaryLines
	}
	return 0
}

// GetDetailLastLogs 获取详细日志最后 N 条。
func (ls *ExecutionLogStore) GetDetailLastLogs(ip string, n int) ([]string, error) {
	ls.mu.RLock()
	session := ls.sessions[ip]
	meta, hasClosed := ls.closedMeta[ip]
	ls.mu.RUnlock()
	if session != nil && session.Detail != nil {
		return readLastLogLines(session.Detail.Path(), n)
	}
	if hasClosed && meta.paths.DetailPath != "" {
		return readLastLogLines(meta.paths.DetailPath, n)
	}
	return []string{}, nil
}

// GetSummaryLastLogs 获取简略日志最后 N 条（L-13 & L-25：活跃或已关闭设备均优先直读内存尾部缓冲，超范围按需读盘即关）。
func (ls *ExecutionLogStore) GetSummaryLastLogs(ip string, n int) ([]string, error) {
	if n <= 0 {
		return []string{}, nil
	}
	ls.mu.RLock()
	session := ls.sessions[ip]
	meta, hasClosed := ls.closedMeta[ip]
	ls.mu.RUnlock()
	if session != nil && session.Summary != nil {
		if lines, ok := session.Summary.TailLines(n); ok {
			return lines, nil
		}
		return readLastLogLines(session.Summary.Path(), n)
	}
	if hasClosed {
		if len(meta.summaryTail) > 0 && (n <= len(meta.summaryTail) || meta.summaryLines <= len(meta.summaryTail)) {
			start := 0
			if len(meta.summaryTail) > n {
				start = len(meta.summaryTail) - n
			}
			out := make([]string, len(meta.summaryTail)-start)
			copy(out, meta.summaryTail[start:])
			return out, nil
		}
		if meta.summaryLines == 0 {
			return []string{}, nil
		}
		if meta.paths.SummaryPath != "" {
			return readLastLogLines(meta.paths.SummaryPath, n)
		}
	}
	return []string{}, nil
}

// GetDeviceLogPaths 获取设备日志路径集合。
func (ls *ExecutionLogStore) GetDeviceLogPaths(ip string) DeviceLogPaths {
	ls.mu.RLock()
	session := ls.sessions[ip]
	meta, hasClosed := ls.closedMeta[ip]
	ls.mu.RUnlock()
	if session != nil {
		return sessionLogPaths(session)
	}
	if hasClosed {
		return meta.paths
	}
	return DeviceLogPaths{}
}

// Close 关闭全部仍在打开的日志句柄，并保留只读元数据。
func (ls *ExecutionLogStore) Close() {
	ls.mu.Lock()
	defer ls.mu.Unlock()

	if ls.closedMeta == nil {
		ls.closedMeta = make(map[string]closedDeviceLogMeta)
	}
	for ip, session := range ls.sessions {
		if session == nil {
			continue
		}
		closeSessionHandles(ip, session)
		ls.closedMeta[ip] = snapshotSessionMeta(session)
	}

	ls.sessions = make(map[string]*DeviceLogSession)
}

func sessionLogPaths(session *DeviceLogSession) DeviceLogPaths {
	if session == nil {
		return DeviceLogPaths{}
	}
	paths := DeviceLogPaths{}
	if session.Summary != nil {
		paths.SummaryPath = session.Summary.Path()
	}
	if session.Detail != nil {
		paths.DetailPath = session.Detail.Path()
	}
	if session.Raw != nil {
		paths.RawPath = session.Raw.Path()
	}
	if session.Journal != nil {
		paths.JournalPath = session.Journal.Path()
	}
	return paths
}

func snapshotSessionMeta(session *DeviceLogSession) closedDeviceLogMeta {
	meta := closedDeviceLogMeta{
		paths:  sessionLogPaths(session),
		hasRaw: session != nil && session.Raw != nil,
	}
	if session == nil {
		return meta
	}
	if session.Summary != nil {
		meta.summaryLines = session.Summary.LineCount()
		if tail, ok := session.Summary.TailLines(defaultSummaryTailCapacity); ok {
			meta.summaryTail = tail
		}
	}
	if session.Detail != nil {
		meta.detailLines = session.Detail.LineCount()
	}
	return meta
}

func closeSessionHandles(ip string, session *DeviceLogSession) {
	if session == nil {
		return
	}
	if session.Detail != nil {
		if err := session.Detail.Close(); err != nil {
			logger.Error("LogStore", ip, "关闭详细日志失败: %v", err)
		}
	}
	if session.Summary != nil {
		if err := session.Summary.Close(); err != nil {
			logger.Error("LogStore", ip, "关闭简略日志失败: %v", err)
		}
	}
	if session.Raw != nil {
		if err := session.Raw.Close(); err != nil {
			logger.Error("LogStore", ip, "关闭原始日志失败: %v", err)
		}
	}
	if session.Journal != nil {
		if err := session.Journal.Close(); err != nil {
			logger.Error("LogStore", ip, "关闭结构化事件日志失败: %v", err)
		}
	}
}

func (ls *ExecutionLogStore) buildFilePath(ip string, suffix string) string {
	stem := SanitizeLogName(ip)
	if stem == "" {
		stem = "unknown"
	}
	// 设备实际回显（detail）放在运行根目录并去掉 _detail 后缀，其他辅助日志统一归档至 system_logs 子目录。
	if suffix == "detail" {
		return filepath.Join(ls.storageDir, fmt.Sprintf("%s.log", stem))
	}
	return filepath.Join(ls.storageDir, SystemLogsSubDir, fmt.Sprintf("%s_%s.log", stem, suffix))
}

// SanitizeDirName 清理任务目录名：保留中文等合法 Unicode 字符，过滤各平台路径非法字符与控制字符。
func SanitizeDirName(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}

	const maxRunes = 64
	var builder strings.Builder
	runeCount := 0
	lastUnderscore := false

	for _, r := range trimmed {
		if runeCount >= maxRunes {
			break
		}
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) || strings.ContainsRune(`\/:*?"<>|`, r) {
			if !lastUnderscore && builder.Len() > 0 {
				builder.WriteRune('_')
				runeCount++
				lastUnderscore = true
			}
			continue
		}
		builder.WriteRune(r)
		runeCount++
		lastUnderscore = (r == '_')
	}

	cleaned := strings.Trim(builder.String(), " ._")
	if cleaned == "" {
		return ""
	}

	// 避免命中 Windows 保留设备名（即使后面还会拼接时间戳，独立调用时也保持安全）
	upper := strings.ToUpper(cleaned)
	switch upper {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		cleaned = "_" + cleaned
	}

	return cleaned
}

func SanitizeLogName(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}

	var builder strings.Builder
	for _, r := range trimmed {
		switch {
		case r >= 'a' && r <= 'z':
			builder.WriteRune(r)
		case r >= 'A' && r <= 'Z':
			builder.WriteRune(r)
		case r >= '0' && r <= '9':
			builder.WriteRune(r)
		case r == '-' || r == '_' || r == '.':
			builder.WriteRune(r)
		default:
			builder.WriteRune('_')
		}
	}

	return strings.Trim(builder.String(), "_")
}

func readLastLogLines(filePath string, n int) ([]string, error) {
	if strings.TrimSpace(filePath) == "" || n <= 0 {
		return []string{}, nil
	}

	file, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	lines := make([]string, 0, n)
	scanner := bufio.NewScanner(file)
	// 放宽单行上限至 1MB，避免超长配置/回显行触发 bufio.ErrTooLong
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		lines = append(lines, scanner.Text())
		if len(lines) > n {
			lines = lines[1:]
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	return lines, nil
}
