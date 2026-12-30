package ui

import (
	"context"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// FrontendLogService 前端日志接收服务
type FrontendLogService struct {
	wailsApp          *application.App
	nilWriterWarnOnce sync.Once
}

// NewFrontendLogService 创建前端日志服务实例
func NewFrontendLogService() *FrontendLogService {
	return &FrontendLogService{}
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *FrontendLogService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	return nil
}

func normalizeFrontendLogLevel(level string) string {
	return strings.ToLower(strings.TrimSpace(level))
}

func (s *FrontendLogService) dispatchEntry(writer *logger.FrontendLogWriter, entry logger.FrontendLogEntry) {
	lvl := normalizeFrontendLogLevel(entry.Level)
	if writer == nil {
		s.nilWriterWarnOnce.Do(func() {
			logger.Warn("FrontendLogService", "-", "前端日志写入器未初始化，后续前端日志将被丢弃")
		})
		if lvl == "error" {
			logger.Error("Frontend", "-", "[fallback] [%s] %s", entry.Module, entry.Message)
		}
		return
	}

	switch lvl {
	case "error":
		writer.WriteImmediate(entry)
	case "debug":
		if !logger.IsDebugEnabled() && !logger.IsVerboseEnabled() {
			return
		}
		writer.Write(entry)
	case "verbose":
		if !logger.IsVerboseEnabled() {
			return
		}
		writer.Write(entry)
	default:
		writer.Write(entry)
	}
}

// Log 接收单条前端日志
func (s *FrontendLogService) Log(entry logger.FrontendLogEntry) {
	writer := logger.GetFrontendLogWriter()
	s.dispatchEntry(writer, entry)
}

// LogBatch 接收批量前端日志
func (s *FrontendLogService) LogBatch(entries []logger.FrontendLogEntry) {
	if len(entries) == 0 {
		return
	}
	writer := logger.GetFrontendLogWriter()
	for _, entry := range entries {
		s.dispatchEntry(writer, entry)
	}
}

// Flush 强制刷新日志缓冲区
func (s *FrontendLogService) Flush() {
	writer := logger.GetFrontendLogWriter()
	if writer != nil {
		writer.Flush()
	}
}
