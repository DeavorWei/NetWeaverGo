package report

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSanitizeDirName(t *testing.T) {
	assert.Equal(t, "巡检", SanitizeDirName("巡检"))
	assert.Equal(t, "核心交换机_日常巡检", SanitizeDirName("核心交换机/日常巡检"))
	assert.Equal(t, "a_b_c_d_e_f_g_h_i", SanitizeDirName(`a/b\c:d*e?f"g<h>i`))
	assert.Equal(t, "巡检", SanitizeDirName("  巡检.  "))
	assert.Equal(t, "_CON", SanitizeDirName("CON"))
	assert.Equal(t, "_nul", SanitizeDirName("nul"))
	assert.Equal(t, "", SanitizeDirName("   ///   "))
}

func TestExecutionLogStore_DirNamingAndLayeredFiles(t *testing.T) {
	pm := config.GetPathManager()
	origRoot := pm.StorageRoot
	tmpRoot := t.TempDir()
	pm.StorageRoot = tmpRoot
	t.Cleanup(func() {
		pm.StorageRoot = origRoot
	})

	ts := time.Date(2026, 12, 25, 17, 4, 27, 123_000_000, time.Local)

	store1, err := NewExecutionLogStore("日常巡检/核心", ts)
	require.NoError(t, err)
	defer store1.Close()

	expectedDir1 := filepath.Join(tmpRoot, "execution", "日常巡检_核心-20261225_170427")
	assert.Equal(t, expectedDir1, store1.StorageDir())

	// 同秒同名任务冲突应自动追加毫秒后缀，不覆盖原目录
	store2, err := NewExecutionLogStore("日常巡检/核心", ts)
	require.NoError(t, err)
	defer store2.Close()

	expectedDir2 := filepath.Join(tmpRoot, "execution", "日常巡检_核心-20261225_170427_123")
	assert.Equal(t, expectedDir2, store2.StorageDir())

	// 验证设备回显放根目录且无 _detail 后缀，summary/journal/raw 统一放 system_logs 子目录
	_, err = store1.EnsureDevice("192.168.58.200", true)
	require.NoError(t, err)

	paths := store1.GetDeviceLogPaths("192.168.58.200")
	assert.Equal(t, filepath.Join(expectedDir1, "192.168.58.200.log"), paths.DetailPath)
	assert.Equal(t, filepath.Join(expectedDir1, SystemLogsSubDir, "192.168.58.200_summary.log"), paths.SummaryPath)
	assert.Equal(t, filepath.Join(expectedDir1, SystemLogsSubDir, "192.168.58.200_journal.log"), paths.JournalPath)
	assert.Equal(t, filepath.Join(expectedDir1, SystemLogsSubDir, "192.168.58.200_raw.log"), paths.RawPath)

	for _, p := range []string{paths.DetailPath, paths.SummaryPath, paths.JournalPath, paths.RawPath} {
		_, statErr := os.Stat(p)
		assert.NoError(t, statErr, "expected log file to exist: %s", p)
	}
}
