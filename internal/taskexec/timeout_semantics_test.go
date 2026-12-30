package taskexec

import (
	"context"
	"net"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestResolveDeviceCommandTimeouts_DoesNotOverrideCommandTimeout(t *testing.T) {
	t.Run("global command timeout wins over unit timeout", func(t *testing.T) {
		settings := &models.GlobalSettings{ConnectTimeout: "12s", CommandTimeout: "10s"}
		conn, cmd, unitDeadline := resolveDeviceCommandTimeouts("run-1", settings, 60*time.Second)
		assert.Equal(t, 12*time.Second, conn)
		assert.Equal(t, 10*time.Second, cmd)
		assert.Equal(t, 60*time.Second, unitDeadline)
	})

	t.Run("empty global command timeout defaults to 30s", func(t *testing.T) {
		settings := &models.GlobalSettings{}
		conn, cmd, unitDeadline := resolveDeviceCommandTimeouts("run-2", settings, 300*time.Second)
		assert.Equal(t, 30*time.Second, conn)
		assert.Equal(t, 30*time.Second, cmd)
		assert.Equal(t, 300*time.Second, unitDeadline)
	})

	t.Run("zero unit timeout means no unit deadline", func(t *testing.T) {
		settings := &models.GlobalSettings{CommandTimeout: "10s"}
		_, cmd, unitDeadline := resolveDeviceCommandTimeouts("run-3", settings, 0)
		assert.Equal(t, 10*time.Second, cmd)
		assert.Equal(t, time.Duration(0), unitDeadline)
	})

	t.Run("nil settings and invalid durations fall back to defaults", func(t *testing.T) {
		conn, cmd, unitDeadline := resolveDeviceCommandTimeouts("run-4", nil, 45*time.Second)
		assert.Equal(t, 30*time.Second, conn)
		assert.Equal(t, 30*time.Second, cmd)
		assert.Equal(t, 45*time.Second, unitDeadline)

		bad := &models.GlobalSettings{ConnectTimeout: "not-a-duration", CommandTimeout: "also-bad"}
		conn, cmd, unitDeadline = resolveDeviceCommandTimeouts("run-5", bad, 25*time.Second)
		assert.Equal(t, 30*time.Second, conn)
		assert.Equal(t, 30*time.Second, cmd)
		assert.Equal(t, 25*time.Second, unitDeadline)
	})
}

// startBlockingSSHBannerListener 启动本地 TCP listener，接受连接后不发送 SSH banner，
// 模拟对端无响应、握手一直阻塞的设备，直到测试清理或 Unit deadline/cancel 关闭连接。
func startBlockingSSHBannerListener(t *testing.T) (host string, port int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	var mu sync.Mutex
	var conns []net.Conn
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			mu.Lock()
			conns = append(conns, conn)
			mu.Unlock()
			// 故意不写任何数据，保持连接打开以阻塞 SSH 握手
		}
	}()

	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		for _, c := range conns {
			_ = c.Close()
		}
		mu.Unlock()
		<-acceptDone
	})

	h, p, err := net.SplitHostPort(ln.Addr().String())
	require.NoError(t, err)
	portNum, err := strconv.Atoi(p)
	require.NoError(t, err)
	return h, portNum
}

type timeoutSemanticsEnv struct {
	exec      *DeviceCommandExecutor
	rtCtx     *defaultRuntimeContext
	cancel    context.CancelFunc
	taskRepo  *GormRepository
	stagePlan *StagePlan
}

func newTimeoutSemanticsEnv(t *testing.T, runID, stageID, unitID, deviceIP string, port int, unitTimeout time.Duration) *timeoutSemanticsEnv {
	t.Helper()
	db := setupTestDB(t)
	taskRepo := NewGormRepository(db)
	eventBus := NewEventBus(100)
	eventBus.Start()
	t.Cleanup(eventBus.Stop)
	snapshotHub := NewSnapshotHub(eventBus)
	t.Cleanup(snapshotHub.Close)

	deviceRepo := repository.NewMockDeviceRepository()
	deviceRepo.Devices[1] = models.DeviceAsset{
		ID:       1,
		IP:       deviceIP,
		Port:     port,
		Protocol: "SSH",
		Username: "test",
		Password: "test",
		Vendor:   "huawei",
	}
	exec := &DeviceCommandExecutor{
		repo: deviceRepo,
		settings: &models.GlobalSettings{
			ConnectTimeout: "5s",
			CommandTimeout: "5s",
		},
	}

	now := time.Now()
	run := &TaskRun{
		ID:        runID,
		Name:      "timeout-semantics",
		RunKind:   string(RunKindNormal),
		Status:    string(RunStatusRunning),
		CreatedAt: now,
		UpdatedAt: now,
	}
	require.NoError(t, taskRepo.CreateRun(context.Background(), run))

	stageModel := &TaskRunStage{
		ID:         stageID,
		TaskRunID:  run.ID,
		StageKind:  string(StageKindDeviceCommand),
		StageName:  "cmd",
		StageOrder: 1,
		Status:     string(StageStatusRunning),
		TotalUnits: 1,
		CreatedAt:  now,
		UpdatedAt:  now,
	}
	require.NoError(t, taskRepo.CreateStage(context.Background(), stageModel))

	unitModel := &TaskRunUnit{
		ID:             unitID,
		TaskRunID:      run.ID,
		TaskRunStageID: stageModel.ID,
		UnitKind:       string(UnitKindDevice),
		TargetType:     "device_ip",
		TargetKey:      deviceIP,
		Status:         string(UnitStatusPending),
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	require.NoError(t, taskRepo.CreateUnit(context.Background(), unitModel))

	ctx, cancel := context.WithCancel(context.Background())
	rtCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         ctx,
		cancel:      cancel,
		repo:        taskRepo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	stagePlan := &StagePlan{
		ID:          stageModel.ID,
		Kind:        string(StageKindDeviceCommand),
		Name:        "cmd",
		Order:       1,
		Concurrency: 1,
		Units: []UnitPlan{{
			ID:      unitID,
			Kind:    string(UnitKindDevice),
			Target:  TargetRef{Type: "device_ip", Key: deviceIP},
			Timeout: unitTimeout,
			Steps: []StepPlan{{
				ID:         "step-1",
				Kind:       "command",
				Name:       "display version",
				Command:    "display version",
				CommandKey: "cmd-1",
			}},
		}},
	}

	return &timeoutSemanticsEnv{
		exec:      exec,
		rtCtx:     rtCtx,
		cancel:    cancel,
		taskRepo:  taskRepo,
		stagePlan: stagePlan,
	}
}

func TestDeviceCommandExecutor_UnitDeadlineExceededMarkedFailedNotCancelled(t *testing.T) {
	host, port := startBlockingSSHBannerListener(t)
	env := newTimeoutSemanticsEnv(t, "run-unit-deadline", "stage-unit-deadline", "unit-deadline", host, port, 120*time.Millisecond)
	defer env.cancel()

	start := time.Now()
	err := env.exec.Run(env.rtCtx, env.stagePlan)
	elapsed := time.Since(start)

	require.Error(t, err, "Unit 总超时后 Stage.Run 应返回失败错误")
	assert.False(t, env.rtCtx.IsCancelled(), "Unit 总超时不得取消 Run 上下文")
	assert.Less(t, elapsed, 2*time.Second, "Unit 总超时应在远小于 ConnectTimeout(5s) 的时间内生效")

	units, qerr := env.taskRepo.GetUnitsByStage(context.Background(), env.stagePlan.ID)
	require.NoError(t, qerr)
	require.Len(t, units, 1)
	assert.Equal(t, string(UnitStatusFailed), units[0].Status, "单设备总超时必须落库为 failed，而不是 cancelled")
	assert.NotEqual(t, string(UnitStatusCancelled), units[0].Status)
	assert.Contains(t, units[0].ErrorMessage, "设备执行总超时")
}

func TestDeviceCommandExecutor_RunCancelStillMarkedCancelled(t *testing.T) {
	host, port := startBlockingSSHBannerListener(t)
	env := newTimeoutSemanticsEnv(t, "run-cancel", "stage-cancel", "unit-cancel", host, port, 5*time.Second)
	defer env.cancel()

	done := make(chan error, 1)
	go func() {
		done <- env.exec.Run(env.rtCtx, env.stagePlan)
	}()

	time.Sleep(80 * time.Millisecond)
	env.cancel()

	select {
	case err := <-done:
		assert.Error(t, err, "Run 被取消时应返回错误")
	case <-time.After(3 * time.Second):
		t.Fatal("Run 在取消后未及时返回")
	}

	assert.True(t, env.rtCtx.IsCancelled())
	units, qerr := env.taskRepo.GetUnitsByStage(context.Background(), env.stagePlan.ID)
	require.NoError(t, qerr)
	require.Len(t, units, 1)
	assert.Equal(t, string(UnitStatusCancelled), units[0].Status, "Run 主动取消时 Unit 仍应落库为 cancelled")
}
