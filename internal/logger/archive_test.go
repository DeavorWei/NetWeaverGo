package logger

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestArchiveLogFile_ModTimeNamingAndCollision(t *testing.T) {
	tempDir := t.TempDir()
	logPath := filepath.Join(tempDir, "app.log")
	archiveDir := ResolveLogArchiveDir(logPath)

	fixedTime := time.Date(2026, 12, 30, 12, 30, 12, 0, time.Local)

	// 1. 首次归档：以文件 ModTime 命名
	if err := os.WriteFile(logPath, []byte("boot-1 log content\n"), 0640); err != nil {
		t.Fatalf("write app.log failed: %v", err)
	}
	if err := os.Chtimes(logPath, fixedTime, fixedTime); err != nil {
		t.Fatalf("chtimes failed: %v", err)
	}

	archived1, err := ArchiveLogFile(logPath)
	if err != nil {
		t.Fatalf("ArchiveLogFile #1 failed: %v", err)
	}
	want1 := filepath.Join(archiveDir, "app_20261230_123012.log")
	if archived1 != want1 {
		t.Fatalf("archived1 = %q, want %q", archived1, want1)
	}
	if _, err := os.Stat(logPath); !os.IsNotExist(err) {
		t.Fatalf("expected source app.log to be moved, stat err=%v", err)
	}
	data1, err := os.ReadFile(archived1)
	if err != nil || string(data1) != "boot-1 log content\n" {
		t.Fatalf("archived1 content mismatch: err=%v, data=%q", err, string(data1))
	}

	// 2. 同秒重名冲突：自动追加 _1 后缀
	if err := os.WriteFile(logPath, []byte("boot-2 log content\n"), 0640); err != nil {
		t.Fatalf("write app.log #2 failed: %v", err)
	}
	if err := os.Chtimes(logPath, fixedTime, fixedTime); err != nil {
		t.Fatalf("chtimes #2 failed: %v", err)
	}

	archived2, err := ArchiveLogFile(logPath)
	if err != nil {
		t.Fatalf("ArchiveLogFile #2 failed: %v", err)
	}
	want2 := filepath.Join(archiveDir, "app_20261230_123012_1.log")
	if archived2 != want2 {
		t.Fatalf("archived2 = %q, want %q", archived2, want2)
	}
}

func TestArchiveLogFile_SkipsMissingAndEmptyFile(t *testing.T) {
	tempDir := t.TempDir()
	missingPath := filepath.Join(tempDir, "missing.log")

	archived, err := ArchiveLogFile(missingPath)
	if err != nil {
		t.Fatalf("missing file should not error: %v", err)
	}
	if archived != "" {
		t.Fatalf("expected empty archived path for missing file, got %q", archived)
	}

	emptyPath := filepath.Join(tempDir, "frontend.log")
	if err := os.WriteFile(emptyPath, nil, 0640); err != nil {
		t.Fatalf("write empty file failed: %v", err)
	}
	archived, err = ArchiveLogFile(emptyPath)
	if err != nil {
		t.Fatalf("empty file should not error: %v", err)
	}
	if archived != "" {
		t.Fatalf("expected empty file to be skipped, got %q", archived)
	}

	archiveDir := ResolveLogArchiveDir(emptyPath)
	if entries, err := os.ReadDir(archiveDir); err == nil && len(entries) > 0 {
		t.Fatalf("expected no archived files for 0-byte log, got %d", len(entries))
	}
}

func TestCleanupLogArchives_RetentionDaysAndTotalSize(t *testing.T) {
	archiveDir := filepath.Join(t.TempDir(), LogArchiveDirName)
	if err := os.MkdirAll(archiveDir, 0755); err != nil {
		t.Fatalf("mkdir archiveDir failed: %v", err)
	}

	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.Local)
	oneMB := make([]byte, 1024*1024)

	createArchive := func(name string, modTime time.Time, sizeBytes int) string {
		t.Helper()
		p := filepath.Join(archiveDir, name)
		data := make([]byte, sizeBytes)
		copy(data, oneMB)
		if err := os.WriteFile(p, data, 0640); err != nil {
			t.Fatalf("write %s failed: %v", name, err)
		}
		if err := os.Chtimes(p, modTime, modTime); err != nil {
			t.Fatalf("chtimes %s failed: %v", name, err)
		}
		return p
	}

	expiredFile := createArchive("app_20261101_100000.log", now.AddDate(0, 0, -40), 1024*1024)
	olderKept := createArchive("app_20261220_100000.log", now.AddDate(0, 0, -10), 1024*1024)
	middleKept := createArchive("frontend_20261225_100000.log", now.AddDate(0, 0, -5), 1024*1024)
	newestKept := createArchive("app_20261229_100000.log", now.AddDate(0, 0, -1), 1024*1024)
	// 非 .log 文件不应被误删
	unrelatedFile := filepath.Join(archiveDir, "readme.txt")
	if err := os.WriteFile(unrelatedFile, []byte("keep me"), 0640); err != nil {
		t.Fatalf("write readme.txt failed: %v", err)
	}

	// 策略：保留 30 天 + 总容量上限 2MB
	// 预期：expiredFile 超期被删；剩余 3 个共 3MB 超 2MB，最旧的 olderKept 被删；保留 middleKept 与 newestKept
	policy := LogRetentionPolicy{
		RetentionDays:    30,
		MaxArchiveSizeMB: 2,
	}
	if err := cleanupLogArchivesAt(archiveDir, policy, now); err != nil {
		t.Fatalf("cleanupLogArchivesAt failed: %v", err)
	}

	for _, removed := range []string{expiredFile, olderKept} {
		if _, err := os.Stat(removed); !os.IsNotExist(err) {
			t.Errorf("expected %s to be deleted, stat err=%v", removed, err)
		}
	}
	for _, kept := range []string{middleKept, newestKept, unrelatedFile} {
		if _, err := os.Stat(kept); err != nil {
			t.Errorf("expected %s to be kept, stat err=%v", kept, err)
		}
	}
}

func TestCleanupLogArchives_ZeroMeansUnlimited(t *testing.T) {
	archiveDir := filepath.Join(t.TempDir(), LogArchiveDirName)
	if err := os.MkdirAll(archiveDir, 0755); err != nil {
		t.Fatalf("mkdir archiveDir failed: %v", err)
	}

	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.Local)
	oldFile := filepath.Join(archiveDir, "app_20250101_000000.log")
	if err := os.WriteFile(oldFile, make([]byte, 2*1024*1024), 0640); err != nil {
		t.Fatalf("write oldFile failed: %v", err)
	}
	oldTime := now.AddDate(-1, 0, 0)
	if err := os.Chtimes(oldFile, oldTime, oldTime); err != nil {
		t.Fatalf("chtimes failed: %v", err)
	}

	if err := cleanupLogArchivesAt(archiveDir, LogRetentionPolicy{RetentionDays: 0, MaxArchiveSizeMB: 0}, now); err != nil {
		t.Fatalf("cleanup failed: %v", err)
	}
	if _, err := os.Stat(oldFile); err != nil {
		t.Fatalf("expected oldFile to remain when policy is 0/0, err=%v", err)
	}
}

func TestFrontendLogWriter_ArchiveOnStartupAndSizeLimit(t *testing.T) {
	origPolicy := GetLogRetentionPolicy()
	SetLogRetentionPolicy(LogRetentionPolicy{RetentionDays: 30, MaxArchiveSizeMB: 200})
	t.Cleanup(func() {
		CloseFrontendLogWriter()
		SetLogRetentionPolicy(origPolicy)
	})

	tempDir := t.TempDir()
	logPath := filepath.Join(tempDir, "frontend.log")
	archiveDir := ResolveLogArchiveDir(logPath)

	cfg := DefaultFrontendLogWriterConfig
	cfg.FlushInterval = 20 * time.Millisecond
	cfg.MaxFileSize = 180 // 缩小阈值，验证运行期超过阈值自动归档至 logfiles/

	if err := InitFrontendLogWriter(logPath, cfg, true); err != nil {
		t.Fatalf("InitFrontendLogWriter #1 failed: %v", err)
	}
	w := GetFrontendLogWriter()
	for i := 0; i < 10; i++ {
		w.WriteImmediate(FrontendLogEntry{
			Level:     "info",
			Message:   strings.Repeat("x", 60),
			Timestamp: "2026/12/30 12:30:12",
			Module:    "FrontendTest",
		})
	}
	CloseFrontendLogWriter()

	entries, err := os.ReadDir(archiveDir)
	if err != nil {
		t.Fatalf("ReadDir archiveDir failed: %v", err)
	}
	if len(entries) == 0 {
		t.Fatalf("expected archived frontend logs in %s", archiveDir)
	}

	namePattern := regexp.MustCompile(`^frontend_\d{8}_\d{6}(_\d+)?\.log$`)
	for _, entry := range entries {
		if !namePattern.MatchString(entry.Name()) {
			t.Errorf("unexpected archive filename %q", entry.Name())
		}
	}
}
