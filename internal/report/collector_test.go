package report

import (
	"encoding/csv"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoggers_WriteAfterCloseNoPanic(t *testing.T) {
	tmpDir := t.TempDir()

	// 1. DetailLogger
	dl, err := NewDetailLogger(filepath.Join(tmpDir, "detail.log"))
	require.NoError(t, err)
	require.NoError(t, dl.Close())
	assert.ErrorIs(t, dl.WriteCommand("display version"), os.ErrClosed)
	assert.ErrorIs(t, dl.WriteNormalizedText("hello"), os.ErrClosed)
	assert.ErrorIs(t, dl.WriteNormalizedLines([]string{"line1"}), os.ErrClosed)
	assert.ErrorIs(t, dl.FlushPending(), os.ErrClosed)
	assert.ErrorIs(t, dl.writeLine("direct"), os.ErrClosed)

	// 2. RawLogger
	rl, err := NewRawLogger(filepath.Join(tmpDir, "raw.log"))
	require.NoError(t, err)
	require.NoError(t, rl.Close())
	n, err := rl.Write([]byte("after close\n"))
	assert.Equal(t, 0, n)
	assert.ErrorIs(t, err, os.ErrClosed)
	assert.NotPanics(t, func() {
		rl.WriteMarker("marker after close %d\n", 1)
	})

	// 3. SummaryLogger
	sl, err := NewSummaryLogger(filepath.Join(tmpDir, "summary.log"))
	require.NoError(t, err)
	require.NoError(t, sl.Close())
	assert.ErrorIs(t, sl.WriteLine("after close"), os.ErrClosed)

	// 4. JournalLogger
	jl, err := NewJournalLogger(filepath.Join(tmpDir, "journal.log"))
	require.NoError(t, err)
	require.NoError(t, jl.Close())
	assert.ErrorIs(t, jl.WriteRecord(map[string]string{"event": "after_close"}), os.ErrClosed)
}

func TestProgressTracker_ExportCSV_SanitizeAndFormulaInjection(t *testing.T) {
	pm := config.GetPathManager()
	origRoot := pm.StorageRoot
	tmpRoot := t.TempDir()
	pm.StorageRoot = tmpRoot
	defer func() { pm.StorageRoot = origRoot }()

	tracker := NewProgressTracker(7)
	defer tracker.Close()
	tracker.SetTaskName("csv-security-test")

	cases := []struct {
		ip       string
		errMsg   string
		wantCell string
	}{
		{"10.0.0.1", "password simple TopSecret123", "password ****"},
		{"10.0.0.2", "=CMD|' /C calc'!A0", "'=CMD|' /C calc'!A0"},
		{"10.0.0.3", "+1+1", "'+1+1"},
		{"10.0.0.4", "-2+3", "'-2+3"},
		{"10.0.0.5", "@SUM(1+1)", "'@SUM(1+1)"},
		{"10.0.0.6", "\t=1+1", "'\t=1+1"},
		{"10.0.0.7", "\r=1+1", "'=1+1"},
	}

	for _, tc := range cases {
		tracker.RegisterDevice(tc.ip, 1)
		tracker.mu.Lock()
		tracker.status[tc.ip].Status = "Error"
		tracker.status[tc.ip].ErrorMsg = tc.errMsg
		tracker.mu.Unlock()
	}

	// 并发 SetTaskName 与 ExportCSV 验证无数据竞争
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			tracker.SetTaskName("csv-security-test")
		}
	}()

	csvPath, err := tracker.ExportCSV()
	wg.Wait()
	require.NoError(t, err)

	rawBytes, err := os.ReadFile(csvPath)
	require.NoError(t, err)
	// 剥离 UTF-8 BOM
	content := strings.TrimPrefix(string(rawBytes), "\xEF\xBB\xBF")
	assert.NotContains(t, content, "TopSecret123")

	rows, err := csv.NewReader(strings.NewReader(content)).ReadAll()
	require.NoError(t, err)
	require.Len(t, rows, len(cases)+1)

	gotByIP := make(map[string]string, len(cases))
	for _, row := range rows[1:] {
		gotByIP[row[0]] = row[4]
	}
	for _, tc := range cases {
		assert.Equal(t, tc.wantCell, gotByIP[tc.ip], "IP=%s", tc.ip)
	}
}

func TestProgressTracker_ChineseLogTruncationUTF8Valid(t *testing.T) {
	pm := config.GetPathManager()
	origRoot := pm.StorageRoot
	pm.StorageRoot = t.TempDir()
	defer func() { pm.StorageRoot = origRoot }()

	tracker := NewProgressTracker(1)
	defer tracker.Close()
	tracker.RegisterDevice("10.0.0.9", 1)

	maxLen := getMaxLogLength()
	if maxLen <= 0 {
		maxLen = 200
	}
	longChinese := strings.Repeat("核心交换机配置巡检日志", maxLen)
	tracker.mu.Lock()
	tracker.addDeviceLogLocked("10.0.0.9", longChinese)
	tracker.mu.Unlock()

	logs, err := tracker.logStore.GetSummaryLastLogs("10.0.0.9", 5)
	require.NoError(t, err)
	require.NotEmpty(t, logs)
	lastLine := logs[len(logs)-1]
	assert.True(t, utf8.ValidString(lastLine), "按 rune 截断中文日志后必须是合法 UTF-8")
	assert.Contains(t, lastLine, "...[截断]")
}

func TestProgressTracker_RegisterDevice_Idempotent(t *testing.T) {
	pm := config.GetPathManager()
	origRoot := pm.StorageRoot
	pm.StorageRoot = t.TempDir()
	defer func() { pm.StorageRoot = origRoot }()

	tracker := NewProgressTracker(2)
	defer tracker.Close()

	tracker.RegisterDevice("10.0.0.1", 5)
	tracker.TrackEvent(ExecutorEvent{
		Type:     EventDeviceCmd,
		IP:       "10.0.0.1",
		CmdIndex: 2,
		TotalCmd: 5,
		Message:  "display version",
	})

	// 重复注册同一设备不得覆盖已有状态或导致 sortedIPs 出现重复项
	tracker.RegisterDevice("10.0.0.1", 5)
	tracker.RegisterDevice("10.0.0.1", 10)

	snap := tracker.GetSnapshot()
	require.Len(t, snap.Devices, 1)
	assert.Equal(t, "10.0.0.1", snap.Devices[0].IP)
	assert.Equal(t, "running", snap.Devices[0].Status)
	assert.Equal(t, 2, snap.Devices[0].CmdIndex)
	assert.Equal(t, 5, snap.Devices[0].TotalCmd)
	assert.False(t, tracker.GetStartTime().IsZero())
	_ = time.Second
}
