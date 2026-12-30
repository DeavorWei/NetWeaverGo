package logger

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

func saveAndRestoreLoggerState(t *testing.T) {
	t.Helper()
	origDebug := IsDebugEnabled()
	origVerbose := IsVerboseEnabled()
	origMuted := IsConsoleMuted()
	origPolicy := GetLogRetentionPolicy()

	appLogMu.Lock()
	origPath := appLogPath
	origMaxSize := maxAppLogSize
	appLogMu.Unlock()

	t.Cleanup(func() {
		_ = CloseGlobalLogger()
		appLogMu.Lock()
		appLogPath = origPath
		maxAppLogSize = origMaxSize
		appLogMu.Unlock()

		SetLogRetentionPolicy(origPolicy)
		SetDebugEnabled(origDebug)
		SetVerboseEnabled(origVerbose)
		SetConsoleMuted(origMuted)
	})
}

func TestAtomicFlags_Concurrent(t *testing.T) {
	saveAndRestoreLoggerState(t)

	// 测试单线程读写语义
	SetDebugEnabled(true)
	if !IsDebugEnabled() {
		t.Fatal("expected IsDebugEnabled() == true")
	}
	SetDebugEnabled(false)
	if IsDebugEnabled() {
		t.Fatal("expected IsDebugEnabled() == false")
	}

	SetVerboseEnabled(true)
	if !IsVerboseEnabled() {
		t.Fatal("expected IsVerboseEnabled() == true")
	}
	SetVerboseEnabled(false)
	if IsVerboseEnabled() {
		t.Fatal("expected IsVerboseEnabled() == false")
	}

	SetConsoleMuted(true)
	if !IsConsoleMuted() {
		t.Fatal("expected IsConsoleMuted() == true")
	}

	tempDir := t.TempDir()
	logPath := filepath.Join(tempDir, "concurrent.log")
	if err := InitGlobalLogger(logPath); err != nil {
		t.Fatalf("InitGlobalLogger failed: %v", err)
	}

	// 并发读写标志与日志写入（-race 校验无数据竞争）
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				SetDebugEnabled(j%2 == 0)
				SetVerboseEnabled(j%3 == 0)
				SetConsoleMuted(true)
				_ = IsDebugEnabled()
				_ = IsVerboseEnabled()
				_ = IsConsoleMuted()

				Debug("ConcurrentTest", "127.0.0.1", "worker=%d iter=%d", id, j)
				Verbose("ConcurrentTest", "127.0.0.1", "worker=%d iter=%d", id, j)
				Info("ConcurrentTest", "127.0.0.1", "worker=%d iter=%d", id, j)
			}
		}(i)
	}
	wg.Wait()

	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("CloseGlobalLogger failed: %v", err)
	}
}

func TestGlobalLogger_InitReconfigureClose(t *testing.T) {
	saveAndRestoreLoggerState(t)
	SetConsoleMuted(true)

	tempDir := t.TempDir()
	logPath1 := filepath.Join(tempDir, "logs1", "app.log")
	logPath2 := filepath.Join(tempDir, "logs2", "app.log")

	// 1. 首次初始化写入
	if err := InitGlobalLogger(logPath1); err != nil {
		t.Fatalf("InitGlobalLogger(logPath1) failed: %v", err)
	}
	if got := GetGlobalLogPath(); got != logPath1 {
		t.Fatalf("GetGlobalLogPath() = %q, want %q", got, logPath1)
	}
	Info("TestMod", "10.0.0.1", "first boot message")

	// 2. 同一路径再次 InitGlobalLogger（应先将首次日志归档到 logfiles/，再创建新 app.log）
	if err := InitGlobalLogger(logPath1); err != nil {
		t.Fatalf("re-InitGlobalLogger(logPath1) failed: %v", err)
	}
	Info("TestMod", "10.0.0.1", "second boot message")

	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("CloseGlobalLogger failed: %v", err)
	}
	content1, err := os.ReadFile(logPath1)
	if err != nil {
		t.Fatalf("read logPath1 failed: %v", err)
	}
	if strings.Contains(string(content1), "first boot message") {
		t.Errorf("expected logPath1 to contain only new boot log, got: %s", string(content1))
	}
	if !strings.Contains(string(content1), "second boot message") {
		t.Errorf("expected second boot message in logPath1, got: %s", string(content1))
	}
	archivedEntries, err := os.ReadDir(ResolveLogArchiveDir(logPath1))
	if err != nil {
		t.Fatalf("read archive dir failed: %v", err)
	}
	if len(archivedEntries) != 1 {
		t.Fatalf("expected 1 archived log from first boot, got %d", len(archivedEntries))
	}
	archivedData, err := os.ReadFile(filepath.Join(ResolveLogArchiveDir(logPath1), archivedEntries[0].Name()))
	if err != nil {
		t.Fatalf("read archived log failed: %v", err)
	}
	if !strings.Contains(string(archivedData), "first boot message") {
		t.Errorf("expected archived log to preserve first boot message, got: %s", string(archivedData))
	}

	// 3. ReconfigureGlobalLogger 切换到新路径（append 模式）
	if err := ReconfigureGlobalLogger(logPath2); err != nil {
		t.Fatalf("ReconfigureGlobalLogger(logPath2) failed: %v", err)
	}
	if got := GetGlobalLogPath(); got != logPath2 {
		t.Fatalf("GetGlobalLogPath() = %q, want %q", got, logPath2)
	}
	Info("TestMod", "10.0.0.2", "reconfigured message 1")

	// 4. 同一路径再次 ReconfigureGlobalLogger（应保留原内容并追加）
	if err := ReconfigureGlobalLogger(logPath2); err != nil {
		t.Fatalf("re-ReconfigureGlobalLogger(logPath2) failed: %v", err)
	}
	Info("TestMod", "10.0.0.2", "reconfigured message 2")

	// 5. 关闭与幂等关闭
	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("CloseGlobalLogger failed: %v", err)
	}
	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("second CloseGlobalLogger failed: %v", err)
	}

	// 关闭后写日志不崩溃且不再写入文件
	Info("TestMod", "10.0.0.2", "after close message")

	content2, err := os.ReadFile(logPath2)
	if err != nil {
		t.Fatalf("read logPath2 failed: %v", err)
	}
	s2 := string(content2)
	if !strings.Contains(s2, "reconfigured message 1") || !strings.Contains(s2, "reconfigured message 2") {
		t.Errorf("expected both reconfigured messages in logPath2, got: %s", s2)
	}
	if strings.Contains(s2, "after close message") {
		t.Errorf("did not expect message written after CloseGlobalLogger, got: %s", s2)
	}
}

func TestGlobalLogger_DebugVerboseFiltering(t *testing.T) {
	saveAndRestoreLoggerState(t)
	SetConsoleMuted(true)

	logPath := filepath.Join(t.TempDir(), "levels.log")
	if err := InitGlobalLogger(logPath); err != nil {
		t.Fatalf("InitGlobalLogger failed: %v", err)
	}

	// 均关闭
	SetDebugEnabled(false)
	SetVerboseEnabled(false)
	Debug("Mod", "-", "debug-off")
	Verbose("Mod", "-", "verbose-off")
	Info("Mod", "-", "info-always")

	// 仅开 Debug
	SetDebugEnabled(true)
	SetVerboseEnabled(false)
	Debug("Mod", "-", "debug-on")
	Verbose("Mod", "-", "verbose-still-off")

	// 仅开 Verbose（Verbose 包含 Debug）
	SetDebugEnabled(false)
	SetVerboseEnabled(true)
	Debug("Mod", "-", "debug-via-verbose")
	Verbose("Mod", "-", "verbose-on")

	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("CloseGlobalLogger failed: %v", err)
	}

	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read levels.log failed: %v", err)
	}
	text := string(data)

	for _, unexpected := range []string{"debug-off", "verbose-off", "verbose-still-off"} {
		if strings.Contains(text, unexpected) {
			t.Errorf("unexpected log %q in output:\n%s", unexpected, text)
		}
	}
	for _, expected := range []string{"info-always", "debug-on", "debug-via-verbose", "verbose-on"} {
		if !strings.Contains(text, expected) {
			t.Errorf("expected log %q in output:\n%s", expected, text)
		}
	}
}

func TestGlobalLogger_SizeRotation(t *testing.T) {
	saveAndRestoreLoggerState(t)
	SetConsoleMuted(true)
	SetLogRetentionPolicy(LogRetentionPolicy{RetentionDays: 30, MaxArchiveSizeMB: 200})

	// 临时调小单文件上限，确定性验证超过阈值归档至 logfiles/
	appLogMu.Lock()
	maxAppLogSize = 180
	appLogMu.Unlock()

	logPath := filepath.Join(t.TempDir(), "app.log")
	if err := InitGlobalLogger(logPath); err != nil {
		t.Fatalf("InitGlobalLogger failed: %v", err)
	}

	// 写入足够多的日志触发多次归档（含敏感信息验证脱敏）
	for i := 1; i <= 25; i++ {
		Info("RotateTest", "192.168.1.10", "rotation entry #%02d payload password=SecretVal%d padding-0123456789abcdef", i, i)
	}

	if err := CloseGlobalLogger(); err != nil {
		t.Fatalf("CloseGlobalLogger failed: %v", err)
	}

	// 当前文件应存在
	if _, err := os.Stat(logPath); err != nil {
		t.Errorf("expected active log file %s to exist: %v", logPath, err)
	}

	// 旧式 .1 备份不应产生
	legacyBackup := logPath + ".1"
	if _, err := os.Stat(legacyBackup); !os.IsNotExist(err) {
		t.Errorf("expected legacy backup %s not to exist, got err=%v", legacyBackup, err)
	}

	archiveDir := ResolveLogArchiveDir(logPath)
	entries, err := os.ReadDir(archiveDir)
	if err != nil {
		t.Fatalf("read archiveDir failed: %v", err)
	}
	if len(entries) < 3 {
		t.Fatalf("expected multiple archived logs in %s, got %d", archiveDir, len(entries))
	}

	namePattern := regexp.MustCompile(`^app_\d{8}_\d{6}(_\d+)?\.log$`)
	var foundSanitized bool
	for _, entry := range entries {
		if !namePattern.MatchString(entry.Name()) {
			t.Errorf("unexpected archive filename %q", entry.Name())
		}
		data, readErr := os.ReadFile(filepath.Join(archiveDir, entry.Name()))
		if readErr != nil {
			t.Fatalf("read archive %s failed: %v", entry.Name(), readErr)
		}
		text := string(data)
		if strings.Contains(text, "SecretVal") {
			t.Errorf("archive %s leaked raw password: %s", entry.Name(), text)
		}
		if strings.Contains(text, "password=****") {
			foundSanitized = true
		}
	}
	if !foundSanitized {
		t.Errorf("expected archived logs to contain sanitized marker password=****")
	}
}
