package report

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// L-25: 验证 CloseDevice 立即释放设备全部写句柄（Windows 下可直接重命名文件无占用锁），
// 同时保留只读元数据供后续读取路径/行数/尾部日志；且后续再次 EnsureDevice 会以追加模式续写而非截断前序日志。
func TestExecutionLogStoreCloseDeviceReleasesHandlesWhilePreservingReads(t *testing.T) {
	pm := config.GetPathManager()
	origRoot := pm.GetStorageRoot()
	tmpRoot := t.TempDir()
	require.NoError(t, pm.UpdateStorageRoot(tmpRoot))
	t.Cleanup(func() { _ = pm.UpdateStorageRoot(origRoot) })

	store, err := NewExecutionLogStore("l25-close-device", time.Now())
	require.NoError(t, err)
	defer store.Close()

	ip := "10.25.0.1"
	sess, err := store.EnsureDevice(ip, true)
	require.NoError(t, err)
	require.NoError(t, sess.WriteSummary("stage-1 start"))
	require.NoError(t, sess.WriteSummary("stage-1 done"))
	require.NoError(t, sess.WriteDetailCommand("display version"))
	require.NoError(t, sess.WriteDetailChunk("VRP Version 8.0\n"))
	_, err = sess.RawSink().Write([]byte("raw-stage-1\n"))
	require.NoError(t, err)
	require.NoError(t, sess.WriteJournalRecord(map[string]string{"event": "stage1"}))

	pathsBefore := store.GetDeviceLogPaths(ip)
	require.NotEmpty(t, pathsBefore.SummaryPath)
	require.NotEmpty(t, pathsBefore.DetailPath)
	require.NotEmpty(t, pathsBefore.RawPath)
	require.NotEmpty(t, pathsBefore.JournalPath)

	// 关闭单设备写句柄
	store.CloseDevice(ip)

	// 1. 活跃会话表已移除该设备，不再持有打开句柄
	assert.Nil(t, store.GetDeviceSession(ip))

	// 2. 在 Windows 下对 4 个文件执行重命名再改回，验证底层 OS 文件句柄确已彻底释放（若仍打开会报共享冲突）
	for _, p := range []string{pathsBefore.SummaryPath, pathsBefore.DetailPath, pathsBefore.RawPath, pathsBefore.JournalPath} {
		tmp := p + ".renamed"
		require.NoError(t, os.Rename(p, tmp), "CloseDevice 后文件不应仍被句柄占用: %s", p)
		require.NoError(t, os.Rename(tmp, p))
	}

	// 3. 关闭后所有只读查询接口继续无缝工作
	pathsAfter := store.GetDeviceLogPaths(ip)
	assert.Equal(t, pathsBefore, pathsAfter)
	assert.Equal(t, 2, store.GetSummaryLogCount(ip))
	assert.Equal(t, 2, store.GetDetailLogCount(ip))

	summaryTail, err := store.GetSummaryLastLogs(ip, 10)
	require.NoError(t, err)
	require.Len(t, summaryTail, 2)
	assert.Contains(t, summaryTail[0], "stage-1 start")
	assert.Contains(t, summaryTail[1], "stage-1 done")

	detailTail, err := store.GetDetailLastLogs(ip, 10)
	require.NoError(t, err)
	require.Len(t, detailTail, 2)
	assert.Contains(t, detailTail[1], "VRP Version 8.0")

	// 4. 多阶段同设备再次 EnsureDevice：应以追加模式续写而非截断前序日志
	sess2, err := store.EnsureDevice(ip, true)
	require.NoError(t, err)
	require.NoError(t, sess2.WriteSummary("stage-2 done"))
	require.NoError(t, sess2.WriteDetailChunk("Stage 2 Line\n"))
	store.CloseDevice(ip)

	assert.Equal(t, 3, store.GetSummaryLogCount(ip))
	assert.Equal(t, 3, store.GetDetailLogCount(ip))
	summaryAfterReopen, err := store.GetSummaryLastLogs(ip, 10)
	require.NoError(t, err)
	require.Len(t, summaryAfterReopen, 3)
	assert.Contains(t, summaryAfterReopen[0], "stage-1 start")
	assert.Contains(t, summaryAfterReopen[2], "stage-2 done")

	rawContent, err := os.ReadFile(pathsBefore.DetailPath)
	require.NoError(t, err)
	assert.True(t, strings.Contains(string(rawContent), "VRP Version 8.0"), "重开追加不得截断前序 detail 日志")
	assert.True(t, strings.Contains(string(rawContent), "Stage 2 Line"))
}
