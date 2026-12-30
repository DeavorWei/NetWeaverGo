package taskexec

import (
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/report"
)

// LogScope 日志作用域
type LogScope struct {
	RunID   string
	StageID string
	UnitID  string
	UnitKey string // 设备IP或其他标识
}

// LogScopeBuilder 日志作用域构建器
type LogScopeBuilder struct {
	basePath string
}

// NewLogScopeBuilder 创建日志作用域构建器
func NewLogScopeBuilder(basePath string) *LogScopeBuilder {
	return &LogScopeBuilder{basePath: basePath}
}

// BuildRunScope 构建Run级日志作用域
func (b *LogScopeBuilder) BuildRunScope(runID string) LogScope {
	return LogScope{
		RunID: runID,
	}
}

// BuildStageScope 构建Stage级日志作用域
func (b *LogScopeBuilder) BuildStageScope(runID, stageID, stageName string) LogScope {
	return LogScope{
		RunID:   runID,
		StageID: stageID,
		UnitKey: stageName,
	}
}

// BuildUnitScope 构建Unit级日志作用域
func (b *LogScopeBuilder) BuildUnitScope(runID, stageID, unitID, unitKey string) LogScope {
	return LogScope{
		RunID:   runID,
		StageID: stageID,
		UnitID:  unitID,
		UnitKey: unitKey,
	}
}

// GetLogPath 获取日志路径
func (s LogScope) GetLogPath(basePath string) string {
	now := time.Now()
	timestamp := now.Format("20060102_150405")

	if s.UnitID != "" {
		// Unit级日志
		return filepath.Join(
			basePath,
			"execution",
			"live-logs",
			fmt.Sprintf("%s_%s_%s", timestamp, s.RunID[:8], s.UnitKey),
		)
	}

	if s.StageID != "" {
		// Stage级日志
		return filepath.Join(
			basePath,
			"execution",
			"live-logs",
			fmt.Sprintf("%s_%s_%s_stage", timestamp, s.RunID[:8], s.UnitKey),
		)
	}

	// Run级日志
	return filepath.Join(
		basePath,
		"execution",
		"live-logs",
		fmt.Sprintf("%s_%s_run", timestamp, s.RunID[:8]),
	)
}

// LoggerFactory 日志工厂接口
type LoggerFactory interface {
	CreateLogger(scope LogScope) *report.DeviceLogSession
}

// LoggerCloser 可选日志关闭接口（L-25：支持单设备单元完成后立即释放文件句柄）。
type LoggerCloser interface {
	CloseLogger(scope LogScope) error
}

// DefaultLoggerFactory 默认日志工厂
type DefaultLoggerFactory struct {
	basePath  string
	store     *report.ExecutionLogStore
	enableRaw bool
}

// NewDefaultLoggerFactory 创建默认日志工厂
func NewDefaultLoggerFactory(basePath string, store *report.ExecutionLogStore, enableRaw bool) *DefaultLoggerFactory {
	return &DefaultLoggerFactory{
		basePath:  basePath,
		store:     store,
		enableRaw: enableRaw,
	}
}

func normalizeScopeUnitKey(scope LogScope) string {
	if scope.UnitKey == "" {
		return "default"
	}
	return scope.UnitKey
}

// CreateLogger 创建日志记录器
func (f *DefaultLoggerFactory) CreateLogger(scope LogScope) *report.DeviceLogSession {
	if f == nil || f.store == nil {
		return nil
	}

	// 使用ExecutionLogStore确保设备日志会话
	unitKey := normalizeScopeUnitKey(scope)

	session, err := f.store.EnsureDevice(unitKey, f.enableRaw)
	if err != nil {
		logger.Error("TaskExecLog", unitKey, "创建设备日志会话失败: %v", err)
		return nil
	}

	logger.Verbose("TaskExecLog", unitKey, "日志会话已就绪: run=%s, stage=%s, unit=%s, raw=%t", scope.RunID, scope.StageID, scope.UnitID, f.enableRaw)
	return session
}

// CloseLogger 关闭单台设备的日志写句柄并保留只读元数据（L-25）。
func (f *DefaultLoggerFactory) CloseLogger(scope LogScope) error {
	if f == nil || f.store == nil {
		return nil
	}
	unitKey := normalizeScopeUnitKey(scope)
	f.store.CloseDevice(unitKey)
	logger.Verbose("TaskExecLog", unitKey, "已释放设备日志写句柄: run=%s, stage=%s, unit=%s", scope.RunID, scope.StageID, scope.UnitID)
	return nil
}

// RuntimeLogger Runtime日志接口 - 供StageExecutor使用
type RuntimeLogger interface {
	// 获取或创建日志会话
	Session(scope LogScope) *report.DeviceLogSession
	// 写结构化事件日志
	WriteJournal(scope LogScope, record interface{})
	// 写summary日志
	WriteSummary(scope LogScope, message string)
	// 写detail日志
	WriteDetail(scope LogScope, message string)
	// 写raw日志
	WriteRaw(scope LogScope, data []byte)
	// 关闭日志
	Close(scope LogScope) error
}

// DefaultRuntimeLogger 默认Runtime日志实现
type DefaultRuntimeLogger struct {
	mu           sync.Mutex
	factory      LoggerFactory
	sessions     map[string]*report.DeviceLogSession
	scopeUnitKey map[string]string // sessionKey -> unitKey
	activeByKey  map[string]int    // unitKey -> 当前活跃引用该设备日志的 Unit 数量（L-25 防并发误关）
	writeErrWarn atomic.Bool
}

// NewDefaultRuntimeLogger 创建默认Runtime日志
func NewDefaultRuntimeLogger(factory LoggerFactory) *DefaultRuntimeLogger {
	return &DefaultRuntimeLogger{
		factory:      factory,
		sessions:     make(map[string]*report.DeviceLogSession),
		scopeUnitKey: make(map[string]string),
		activeByKey:  make(map[string]int),
	}
}

// getSessionKey 获取session key
func (l *DefaultRuntimeLogger) getSessionKey(scope LogScope) string {
	if scope.UnitID != "" {
		return fmt.Sprintf("%s:%s:%s", scope.RunID, scope.StageID, scope.UnitID)
	}
	if scope.StageID != "" {
		return fmt.Sprintf("%s:%s", scope.RunID, scope.StageID)
	}
	return scope.RunID
}

// getOrCreateSession 获取或创建session
func (l *DefaultRuntimeLogger) getOrCreateSession(scope LogScope) *report.DeviceLogSession {
	l.mu.Lock()
	defer l.mu.Unlock()

	key := l.getSessionKey(scope)
	if session, ok := l.sessions[key]; ok {
		return session
	}
	if l.factory == nil {
		return nil
	}

	session := l.factory.CreateLogger(scope)
	if session != nil {
		unitKey := normalizeScopeUnitKey(scope)
		l.sessions[key] = session
		l.scopeUnitKey[key] = unitKey
		l.activeByKey[unitKey]++
	}
	return session
}

// Session 获取或创建日志会话
func (l *DefaultRuntimeLogger) Session(scope LogScope) *report.DeviceLogSession {
	return l.getOrCreateSession(scope)
}

func (l *DefaultRuntimeLogger) warnWriteErrorOnce(scope LogScope, kind string, err error) {
	if err == nil {
		return
	}
	if l.writeErrWarn.CompareAndSwap(false, true) {
		logger.Warn("TaskExecLog", normalizeScopeUnitKey(scope), "写入 %s 日志失败 (本会话仅告警一次): run=%s, stage=%s, unit=%s, err=%v",
			kind, scope.RunID, scope.StageID, scope.UnitID, err)
	}
}

// WriteJournal 写结构化事件日志
func (l *DefaultRuntimeLogger) WriteJournal(scope LogScope, record interface{}) {
	session := l.getOrCreateSession(scope)
	if session != nil {
		if err := session.WriteJournalRecord(record); err != nil {
			l.warnWriteErrorOnce(scope, "journal", err)
		}
	}
}

// WriteSummary 写summary日志
func (l *DefaultRuntimeLogger) WriteSummary(scope LogScope, message string) {
	session := l.getOrCreateSession(scope)
	if session != nil {
		if err := session.WriteSummary(message); err != nil {
			l.warnWriteErrorOnce(scope, "summary", err)
		}
	}
}

// WriteDetail 写detail日志
func (l *DefaultRuntimeLogger) WriteDetail(scope LogScope, message string) {
	session := l.getOrCreateSession(scope)
	if session != nil {
		if err := session.WriteDetailChunk(message); err != nil {
			l.warnWriteErrorOnce(scope, "detail", err)
		}
	}
}

// WriteRaw 写raw日志
func (l *DefaultRuntimeLogger) WriteRaw(scope LogScope, data []byte) {
	session := l.getOrCreateSession(scope)
	if session != nil && session.Raw != nil {
		if _, err := session.Raw.Write(data); err != nil {
			l.warnWriteErrorOnce(scope, "raw", err)
		}
	}
}

// Close 关闭单元作用域日志；当该设备（unitKey）的最后一个活跃作用域退出时，同步释放底层文件写句柄（L-25）。
func (l *DefaultRuntimeLogger) Close(scope LogScope) error {
	l.mu.Lock()
	key := l.getSessionKey(scope)
	_, exists := l.sessions[key]
	var shouldCloseDevice bool
	if exists {
		delete(l.sessions, key)
		unitKey := l.scopeUnitKey[key]
		delete(l.scopeUnitKey, key)
		if unitKey != "" {
			if cnt := l.activeByKey[unitKey] - 1; cnt <= 0 {
				delete(l.activeByKey, unitKey)
				shouldCloseDevice = true
			} else {
				l.activeByKey[unitKey] = cnt
			}
		}
	}
	factory := l.factory
	l.mu.Unlock()

	if shouldCloseDevice {
		if closer, ok := factory.(LoggerCloser); ok {
			return closer.CloseLogger(scope)
		}
	}
	return nil
}

// CloseAll 关闭所有日志
func (l *DefaultRuntimeLogger) CloseAll() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sessions = make(map[string]*report.DeviceLogSession)
	l.scopeUnitKey = make(map[string]string)
	l.activeByKey = make(map[string]int)
}

// noopRuntimeLogger 在日志链路不可用时提供空实现，避免执行器判空分支四散。
type noopRuntimeLogger struct{}

func (l *noopRuntimeLogger) Session(scope LogScope) *report.DeviceLogSession {
	return nil
}

func (l *noopRuntimeLogger) WriteJournal(scope LogScope, record interface{}) {}

func (l *noopRuntimeLogger) WriteSummary(scope LogScope, message string) {}

func (l *noopRuntimeLogger) WriteDetail(scope LogScope, message string) {}

func (l *noopRuntimeLogger) WriteRaw(scope LogScope, data []byte) {}

func (l *noopRuntimeLogger) Close(scope LogScope) error { return nil }

func newNoopRuntimeLogger() RuntimeLogger {
	return &noopRuntimeLogger{}
}
