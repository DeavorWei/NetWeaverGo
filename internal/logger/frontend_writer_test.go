package logger

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func TestFrontendLogWriter_TruncateAndAppend(t *testing.T) {
	tempDir, err := os.MkdirTemp("", "frontend_writer_test_*")
	if err != nil {
		t.Fatalf("failed to create temp dir: %v", err)
	}
	defer os.RemoveAll(tempDir)

	logPath := filepath.Join(tempDir, "frontend.log")

	// 1. Initial write with truncate = true
	config := DefaultFrontendLogWriterConfig
	config.FlushInterval = 50 * time.Millisecond
	err = InitFrontendLogWriter(logPath, config, true)
	if err != nil {
		t.Fatalf("failed to init log writer: %v", err)
	}

	writer := GetFrontendLogWriter()
	if writer == nil {
		t.Fatalf("writer is nil")
	}

	entry1 := FrontendLogEntry{
		Level:     "info",
		Message:   "First message",
		Timestamp: "2026/05/23 12:00:00",
		Module:    "Test",
	}
	writer.WriteImmediate(entry1)
	CloseFrontendLogWriter()

	// Verify file content
	content, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("failed to read log file: %v", err)
	}
	expected1 := "[2026/05/23 12:00:00] [Info] [Test] First message\n"
	if string(content) != expected1 {
		t.Errorf("expected %q, got %q", expected1, string(content))
	}

	// 2. Re-init with archiveExisting = true (should archive previous file into logfiles/ and start fresh)
	err = InitFrontendLogWriter(logPath, config, true)
	if err != nil {
		t.Fatalf("failed to init log writer with archive: %v", err)
	}
	writer = GetFrontendLogWriter()
	entry2 := FrontendLogEntry{
		Level:     "info",
		Message:   "Second message",
		Timestamp: "2026/05/23 12:00:01",
		Module:    "Test",
	}
	writer.WriteImmediate(entry2)
	CloseFrontendLogWriter()

	// Verify file content (should only have the second message)
	content, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("failed to read log file: %v", err)
	}
	expected2 := "[2026/05/23 12:00:01] [Info] [Test] Second message\n"
	if string(content) != expected2 {
		t.Errorf("expected %q, got %q", expected2, string(content))
	}
	// Verify first message was archived in logfiles/
	archivedEntries, err := os.ReadDir(ResolveLogArchiveDir(logPath))
	if err != nil {
		t.Fatalf("failed to read archive dir: %v", err)
	}
	if len(archivedEntries) != 1 {
		t.Fatalf("expected 1 archived frontend log, got %d", len(archivedEntries))
	}
	archivedContent, err := os.ReadFile(filepath.Join(ResolveLogArchiveDir(logPath), archivedEntries[0].Name()))
	if err != nil {
		t.Fatalf("failed to read archived frontend log: %v", err)
	}
	if string(archivedContent) != expected1 {
		t.Errorf("expected archived content %q, got %q", expected1, string(archivedContent))
	}

	// 3. Re-init with truncate = false (should append)
	err = InitFrontendLogWriter(logPath, config, false)
	if err != nil {
		t.Fatalf("failed to init log writer without truncate: %v", err)
	}
	writer = GetFrontendLogWriter()
	entry3 := FrontendLogEntry{
		Level:     "info",
		Message:   "Third message",
		Timestamp: "2026/05/23 12:00:02",
		Module:    "Test",
	}
	writer.WriteImmediate(entry3)
	CloseFrontendLogWriter()

	// Verify file content (should have second and third messages)
	content, err = os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("failed to read log file: %v", err)
	}
	expected3 := expected2 + "[2026/05/23 12:00:02] [Info] [Test] Third message\n"
	if string(content) != expected3 {
		t.Errorf("expected %q, got %q", expected3, string(content))
	}
}

func TestFrontendLogWriter_DoubleCloseIdempotent(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "frontend.log")
	cfg := DefaultFrontendLogWriterConfig
	cfg.FlushInterval = 20 * time.Millisecond

	if err := InitFrontendLogWriter(logPath, cfg, true); err != nil {
		t.Fatalf("InitFrontendLogWriter failed: %v", err)
	}
	writer := GetFrontendLogWriter()
	if writer == nil {
		t.Fatal("writer is nil")
	}

	writer.Write(FrontendLogEntry{
		Level:     "info",
		Message:   "buffered before close",
		Timestamp: "2026/05/23 12:00:00",
		Module:    "Test",
	})

	// 并发与重复调用 Close 必须幂等且不 panic
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			writer.Close()
		}()
	}
	wg.Wait()

	// 再次重复关闭
	writer.Close()
	CloseFrontendLogWriter()
	CloseFrontendLogWriter()

	content, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log file failed: %v", err)
	}
	if !strings.Contains(string(content), "buffered before close") {
		t.Errorf("expected buffered log to be flushed on Close, got %q", string(content))
	}
}

func TestFrontendLogWriter_WriteAfterClose(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "frontend_closed.log")
	cfg := DefaultFrontendLogWriterConfig
	cfg.FlushInterval = 20 * time.Millisecond

	if err := InitFrontendLogWriter(logPath, cfg, true); err != nil {
		t.Fatalf("InitFrontendLogWriter failed: %v", err)
	}
	writer := GetFrontendLogWriter()
	writer.WriteImmediate(FrontendLogEntry{
		Level:     "error",
		Message:   "before close",
		Timestamp: "2026/05/23 12:00:00",
		Module:    "Test",
	})

	CloseFrontendLogWriter()

	// Close 之后的 Write / WriteImmediate / WriteBatch / Flush 均应安全忽略
	writer.Write(FrontendLogEntry{Level: "info", Message: "after close async", Module: "Test"})
	writer.WriteImmediate(FrontendLogEntry{Level: "error", Message: "after close immediate", Module: "Test"})
	writer.WriteBatch([]FrontendLogEntry{{Level: "warn", Message: "after close batch", Module: "Test"}})
	writer.Flush()

	content, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log file failed: %v", err)
	}
	text := string(content)
	if !strings.Contains(text, "before close") {
		t.Errorf("expected 'before close' in log, got %q", text)
	}
	if strings.Contains(text, "after close") {
		t.Errorf("did not expect any log written after Close, got %q", text)
	}
}

func TestFrontendLogWriter_TruncateStringUTF8(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		maxLen   int
		expected string
	}{
		{
			name:     "ASCII within limit",
			input:    "hello",
			maxLen:   10,
			expected: "hello",
		},
		{
			name:     "ASCII truncated",
			input:    "hello world",
			maxLen:   5,
			expected: "hello...",
		},
		{
			name:     "Chinese UTF-8 truncated cleanly by rune",
			input:    "你好世界测试日志内容",
			maxLen:   4,
			expected: "你好世界...",
		},
		{
			name:     "Mixed Chinese and ASCII",
			input:    "错误Error日志123",
			maxLen:   7,
			expected: "错误Error...",
		},
		{
			name:     "Zero maxLen",
			input:    "你好",
			maxLen:   0,
			expected: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := truncateString(tt.input, tt.maxLen)
			if !utf8.ValidString(got) {
				t.Errorf("truncateString(%q, %d) produced invalid UTF-8: %q", tt.input, tt.maxLen, got)
			}
			if got != tt.expected {
				t.Errorf("truncateString(%q, %d) = %q, want %q", tt.input, tt.maxLen, got, tt.expected)
			}
		})
	}
}

func TestFrontendLogWriter_NormalizeLevel(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{"error", "Error"},
		{"ERROR", "Error"},
		{" Error ", "Error"},
		{"warn", "Warn"},
		{"WARN", "Warn"},
		{"info", "Info"},
		{"Info", "Info"},
		{"debug", "Debug"},
		{"DEBUG", "Debug"},
		{"verbose", "Verbose"},
		{"VERBOSE", "Verbose"},
		{" Verbose ", "Verbose"},
		{"custom", "custom"},
		{"  custom  ", "custom"},
	}

	for _, tt := range tests {
		if got := normalizeLevel(tt.input); got != tt.expected {
			t.Errorf("normalizeLevel(%q) = %q, want %q", tt.input, got, tt.expected)
		}
	}
}

func TestFrontendLogWriter_SanitizeModuleAndReinitSamePath(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "frontend_reinit.log")
	cfg := DefaultFrontendLogWriterConfig
	cfg.FlushInterval = 20 * time.Millisecond

	if err := InitFrontendLogWriter(logPath, cfg, true); err != nil {
		t.Fatalf("first InitFrontendLogWriter failed: %v", err)
	}
	w1 := GetFrontendLogWriter()
	w1.WriteImmediate(FrontendLogEntry{
		Level:     "verbose",
		Message:   "old log entry",
		Timestamp: "2026/05/23 12:00:00",
		Module:    "Mod",
	})

	// 不手动 Close 直接以 truncate=true 重新初始化同一路径（验证 Windows 无句柄冲突）
	if err := InitFrontendLogWriter(logPath, cfg, true); err != nil {
		t.Fatalf("re-InitFrontendLogWriter on same path failed: %v", err)
	}
	w2 := GetFrontendLogWriter()
	w2.WriteImmediate(FrontendLogEntry{
		Level:     "VERBOSE",
		Message:   "new entry with Password:Secret123",
		Timestamp: "2026/05/23 12:00:01",
		Module:    "Auth token=SecretTok",
	})
	CloseFrontendLogWriter()

	content, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log file failed: %v", err)
	}
	text := string(content)
	if strings.Contains(text, "old log entry") {
		t.Errorf("expected old log entry to be truncated, got %q", text)
	}
	if strings.Contains(text, "Secret123") || strings.Contains(text, "SecretTok") {
		t.Errorf("expected secrets to be sanitized in message and module, got %q", text)
	}
	expected := "[2026/05/23 12:00:01] [Verbose] [Auth token=****] new entry with Password:****\n"
	if text != expected {
		t.Errorf("expected %q, got %q", expected, text)
	}
}
