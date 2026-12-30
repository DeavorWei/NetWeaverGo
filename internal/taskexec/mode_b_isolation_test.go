package taskexec

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestModeBCompiler_ThreeItemsSameDeviceIndependentUnits 验证模式 B 同一设备出现在多个任务项时
// 每个（子任务项 × 设备）生成独立 Unit，各自保留 Label、步骤与 CommandKey 归因。
func TestModeBCompiler_ThreeItemsSameDeviceIndependentUnits(t *testing.T) {
	cfg := NormalTaskConfig{
		Mode:       "binding",
		TimeoutSec: 30,
		Items: []NormalTaskItem{
			{DeviceIPs: []string{"10.0.0.1"}, Commands: []string{"display version"}},
			{DeviceIPs: []string{"10.0.0.1"}, Commands: []string{"display clock", "display arp"}},
			{DeviceIPs: []string{"10.0.0.1", "10.0.0.1"}, Commands: []string{"display interface brief"}},
		},
	}
	raw, err := json.Marshal(cfg)
	require.NoError(t, err)

	compiler := NewNormalTaskCompiler(nil)
	plan, err := compiler.Compile(context.Background(), &TaskDefinition{
		ID:     "def-mode-b-isolation",
		Name:   "mode-b-isolation",
		Kind:   string(RunKindNormal),
		Config: raw,
	})
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)

	units := plan.Stages[0].Units
	// 第 3 个任务项重复写同一设备 IP，去重后仍应为 3 个独立 Unit
	require.Len(t, units, 3)

	assert.Equal(t, "unit-item0-0-10.0.0.1", units[0].ID)
	assert.Equal(t, "10.0.0.1", units[0].Target.Key)
	assert.Equal(t, "子任务 #1", units[0].Label)
	require.Len(t, units[0].Steps, 1)
	assert.Equal(t, "item0_cmd0", units[0].Steps[0].CommandKey)

	assert.Equal(t, "unit-item1-0-10.0.0.1", units[1].ID)
	assert.Equal(t, "10.0.0.1", units[1].Target.Key)
	assert.Equal(t, "子任务 #2", units[1].Label)
	require.Len(t, units[1].Steps, 2)
	assert.Equal(t, "item1_cmd0", units[1].Steps[0].CommandKey)
	assert.Equal(t, "item1_cmd1", units[1].Steps[1].CommandKey)

	assert.Equal(t, "unit-item2-0-10.0.0.1", units[2].ID)
	assert.Equal(t, "10.0.0.1", units[2].Target.Key)
	assert.Equal(t, "子任务 #3", units[2].Label)
	require.Len(t, units[2].Steps, 1)
	assert.Equal(t, "item2_cmd0", units[2].Steps[0].CommandKey)

	// 物化后 TaskRunUnit 上的 UnitLabel 与 TotalSteps 独立归因
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	rtCtx := &defaultRuntimeContext{runID: "run-mode-b-compile", ctx: context.Background(), repo: repo}
	manager := &RuntimeManager{repo: repo}
	_, err = manager.materializeStageUnits(rtCtx, "run-mode-b-compile", "stage-mode-b-compile", &plan.Stages[0])
	require.NoError(t, err)
	stored, err := repo.GetUnitsByStage(context.Background(), "stage-mode-b-compile")
	require.NoError(t, err)
	require.Len(t, stored, 3)
	byLabel := make(map[string]TaskRunUnit, len(stored))
	for _, unit := range stored {
		byLabel[unit.UnitLabel] = unit
	}
	require.Contains(t, byLabel, "子任务 #1")
	require.Contains(t, byLabel, "子任务 #2")
	require.Contains(t, byLabel, "子任务 #3")
	assert.Equal(t, 1, byLabel["子任务 #1"].TotalSteps)
	assert.Equal(t, 2, byLabel["子任务 #2"].TotalSteps)
	assert.Equal(t, 1, byLabel["子任务 #3"].TotalSteps)
}

type modeBSchedulerUnitSpec struct {
	id    string
	ip    string
	label string
}

func setupModeBSchedulerStage(
	t *testing.T,
	runID string,
	stageID string,
	specs []modeBSchedulerUnitSpec,
	concurrency int,
) (*GormRepository, *defaultRuntimeContext, *StagePlan, *TaskRunStage, context.CancelFunc) {
	t.Helper()

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(200)
	eventBus.Start()
	t.Cleanup(func() { eventBus.Stop() })
	snapshotHub := NewSnapshotHub(eventBus)
	t.Cleanup(func() { snapshotHub.Close() })

	now := time.Now()
	run := &TaskRun{ID: runID, Name: runID, RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), run))

	stageModel := &TaskRunStage{
		ID:         stageID,
		TaskRunID:  runID,
		StageKind:  string(StageKindDeviceCommand),
		StageName:  "cmd",
		StageOrder: 1,
		Status:     string(StageStatusRunning),
		TotalUnits: len(specs),
		CreatedAt:  now,
		UpdatedAt:  now,
	}
	require.NoError(t, repo.CreateStage(context.Background(), stageModel))

	units := make([]UnitPlan, 0, len(specs))
	for _, spec := range specs {
		dbUnit := &TaskRunUnit{
			ID:             spec.id,
			TaskRunID:      runID,
			TaskRunStageID: stageID,
			UnitKind:       string(UnitKindDevice),
			TargetType:     "device_ip",
			TargetKey:      spec.ip,
			UnitLabel:      spec.label,
			Status:         string(UnitStatusPending),
			TotalSteps:     1,
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		require.NoError(t, repo.CreateUnit(context.Background(), dbUnit))
		units = append(units, UnitPlan{
			ID:     spec.id,
			Kind:   string(UnitKindDevice),
			Target: TargetRef{Type: "device_ip", Key: spec.ip},
			Label:  spec.label,
			Steps: []StepPlan{{
				ID:         "step-0",
				Kind:       "command",
				Name:       "cmd",
				Command:    "display version",
				CommandKey: "item0_cmd0",
			}},
		})
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	rtCtx := &defaultRuntimeContext{
		runID:       runID,
		ctx:         ctx,
		cancel:      cancel,
		repo:        repo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}
	stagePlan := &StagePlan{
		ID:          stageID,
		Kind:        string(StageKindDeviceCommand),
		Name:        "cmd",
		Order:       1,
		Concurrency: concurrency,
		Units:       units,
	}
	return repo, rtCtx, stagePlan, stageModel, cancel
}

// TestModeBStageScheduler_SerialPerDeviceConcurrentAcrossDevices 验证调度层：
// 同一 IP 严格串行且保持子任务顺序，不同 IP 真正并发；前一个子任务失败不影响同设备后续子任务继续执行。
func TestModeBStageScheduler_SerialPerDeviceConcurrentAcrossDevices(t *testing.T) {
	specs := []modeBSchedulerUnitSpec{
		{id: "u1-1", ip: "10.0.0.1", label: "子任务 #1"},
		{id: "u1-2", ip: "10.0.0.1", label: "子任务 #2"},
		{id: "u1-3", ip: "10.0.0.1", label: "子任务 #3"},
		{id: "u2-1", ip: "10.0.0.2", label: "子任务 #1"},
		{id: "u2-2", ip: "10.0.0.2", label: "子任务 #2"},
		{id: "u3-1", ip: "10.0.0.3", label: "子任务 #1"},
	}
	_, rtCtx, stagePlan, _, _ := setupModeBSchedulerStage(t, "run-mode-b-sched", "stage-mode-b-sched", specs, 4)

	var mu sync.Mutex
	inFlightByIP := make(map[string]int)
	peakByIP := make(map[string]int)
	hookCallsByIP := make(map[string]int)
	executedOrderByIP := make(map[string][]string)
	globalInFlight := 0
	globalPeak := 0
	firstWave := make(chan struct{})
	var firstWaveOnce sync.Once
	waveStarted := 0

	exec := &DeviceCommandExecutor{
		repo: repository.NewMockDeviceRepository(),
		unitRunner: func(ctx RuntimeContext, stageID string, unit *UnitPlan, reportProgress func(doneSteps, totalSteps int)) (string, error) {
			ip := unit.Target.Key
			mu.Lock()
			inFlightByIP[ip]++
			if inFlightByIP[ip] > peakByIP[ip] {
				peakByIP[ip] = inFlightByIP[ip]
			}
			globalInFlight++
			if globalInFlight > globalPeak {
				globalPeak = globalInFlight
			}
			hookCallsByIP[ip]++
			isFirst := hookCallsByIP[ip] == 1
			if isFirst {
				waveStarted++
				if waveStarted == 3 {
					firstWaveOnce.Do(func() { close(firstWave) })
				}
			}
			executedOrderByIP[ip] = append(executedOrderByIP[ip], "start:"+unit.Label)
			mu.Unlock()

			if isFirst {
				select {
				case <-firstWave:
				case <-time.After(time.Second):
				}
			}
			time.Sleep(30 * time.Millisecond)

			mu.Lock()
			executedOrderByIP[ip] = append(executedOrderByIP[ip], "end:"+unit.Label)
			inFlightByIP[ip]--
			globalInFlight--
			mu.Unlock()

			// 同设备第一个子任务失败，后续子任务仍应在独立 Unit 中继续隔离执行
			if ip == "10.0.0.1" && unit.Label == "子任务 #1" {
				return string(UnitStatusFailed), errors.New("simulated failure on subtask #1")
			}
			if reportProgress != nil {
				reportProgress(1, 1)
			}
			return string(UnitStatusCompleted), nil
		},
	}

	err := exec.Run(rtCtx, stagePlan)
	require.NoError(t, err)

	mu.Lock()
	defer mu.Unlock()

	for _, ip := range []string{"10.0.0.1", "10.0.0.2", "10.0.0.3"} {
		assert.Equal(t, 1, peakByIP[ip], "同一 IP 的并发在途数峰值应恒为 1: %s", ip)
	}
	assert.Greater(t, globalPeak, 1, "不同 IP 之间应真正并发执行")

	assert.Equal(t, 3, hookCallsByIP["10.0.0.1"], "同设备前序子任务失败不应阻止后续子任务执行")
	assert.Equal(t, []string{
		"start:子任务 #1", "end:子任务 #1",
		"start:子任务 #2", "end:子任务 #2",
		"start:子任务 #3", "end:子任务 #3",
	}, executedOrderByIP["10.0.0.1"], "同一 IP 应严格按子任务顺序串行执行")
	assert.Equal(t, []string{
		"start:子任务 #1", "end:子任务 #1",
		"start:子任务 #2", "end:子任务 #2",
	}, executedOrderByIP["10.0.0.2"])
	assert.Equal(t, []string{
		"start:子任务 #1", "end:子任务 #1",
	}, executedOrderByIP["10.0.0.3"])
}

// TestModeBStageScheduler_CancellationMarksRemainingSubtasksCancelled 验证取消时
// 同设备尚未启动的后续子任务 Unit 被显式标为 cancelled，而非遗留 pending。
func TestModeBStageScheduler_CancellationMarksRemainingSubtasksCancelled(t *testing.T) {
	specs := []modeBSchedulerUnitSpec{
		{id: "uc-1", ip: "10.0.0.1", label: "子任务 #1"},
		{id: "uc-2", ip: "10.0.0.1", label: "子任务 #2"},
		{id: "uc-3", ip: "10.0.0.1", label: "子任务 #3"},
	}
	repo, rtCtx, stagePlan, stageModel, cancel := setupModeBSchedulerStage(t, "run-mode-b-cancel", "stage-mode-b-cancel", specs, 2)

	startedCh := make(chan struct{}, 1)
	var hookCalls atomic.Int32
	exec := &DeviceCommandExecutor{
		repo: repository.NewMockDeviceRepository(),
		unitRunner: func(ctx RuntimeContext, stageID string, unit *UnitPlan, reportProgress func(doneSteps, totalSteps int)) (string, error) {
			hookCalls.Add(1)
			select {
			case startedCh <- struct{}{}:
			default:
			}
			<-ctx.Context().Done()
			return string(UnitStatusCancelled), ctx.Context().Err()
		},
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- exec.Run(rtCtx, stagePlan)
	}()

	select {
	case <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("等待第一个子任务启动超时")
	}
	cancel()

	err := <-errCh
	assert.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, int32(1), hookCalls.Load(), "取消后同设备剩余未启动子任务不应再调用执行逻辑")

	units, err := repo.GetUnitsByStage(context.Background(), stageModel.ID)
	require.NoError(t, err)
	require.Len(t, units, 3)
	statusByID := make(map[string]string, len(units))
	for _, unit := range units {
		statusByID[unit.ID] = unit.Status
	}
	assert.Equal(t, string(UnitStatusCancelled), statusByID["uc-2"])
	assert.Equal(t, string(UnitStatusCancelled), statusByID["uc-3"])

	stageAfter, err := repo.GetStage(context.Background(), stageModel.ID)
	require.NoError(t, err)
	assert.Equal(t, 3, stageAfter.CancelledUnits)
}

// ==================== M5: CommandKey 透传 ====================

type modeBTestPipeEnd struct {
	ch     chan []byte
	closed chan struct{}
	buf    []byte
}

func (p *modeBTestPipeEnd) Read(b []byte) (int, error) {
	if len(p.buf) > 0 {
		n := copy(b, p.buf)
		p.buf = p.buf[n:]
		return n, nil
	}
	select {
	case data := <-p.ch:
		n := copy(b, data)
		if n < len(data) {
			p.buf = append([]byte(nil), data[n:]...)
		}
		return n, nil
	case <-p.closed:
		return 0, io.EOF
	}
}

func (p *modeBTestPipeEnd) Write(b []byte) (int, error) {
	cp := append([]byte(nil), b...)
	select {
	case p.ch <- cp:
		return len(b), nil
	case <-p.closed:
		return 0, errors.New("closed")
	}
}

type modeBTestConn struct {
	r       *modeBTestPipeEnd
	w       *modeBTestPipeEnd
	closeFn func() error
}

func (c *modeBTestConn) Read(b []byte) (int, error)  { return c.r.Read(b) }
func (c *modeBTestConn) Write(b []byte) (int, error) { return c.w.Write(b) }
func (c *modeBTestConn) Close() error                { return c.closeFn() }
func (c *modeBTestConn) SendCommand(cmd string) (string, error) {
	if _, err := c.Write([]byte(cmd + "\n")); err != nil {
		return "", err
	}
	return "", nil
}
func (c *modeBTestConn) SendRawBytes(data []byte) error  { _, err := c.Write(data); return err }
func (c *modeBTestConn) SetReadDeadline(time.Time) error { return nil }
func (c *modeBTestConn) CancelRead()                     {}
func (c *modeBTestConn) IsClosed() bool                  { return false }
func (c *modeBTestConn) RemoteAddr() string              { return "pipe:22" }

func newModeBTestConnPair() (*modeBTestConn, *modeBTestConn) {
	aToB := &modeBTestPipeEnd{ch: make(chan []byte, 64), closed: make(chan struct{})}
	bToA := &modeBTestPipeEnd{ch: make(chan []byte, 64), closed: make(chan struct{})}
	var once sync.Once
	closeAll := func() error {
		once.Do(func() {
			close(aToB.closed)
			close(bToA.closed)
		})
		return nil
	}
	client := &modeBTestConn{r: bToA, w: aToB, closeFn: closeAll}
	server := &modeBTestConn{r: aToB, w: bToA, closeFn: closeAll}
	return client, server
}

type modeBTestConnFactory struct {
	conn connutil.DeviceConnection
	err  error
}

func (f *modeBTestConnFactory) Connect(ctx context.Context, cfg connutil.ConnectionConfig) (connutil.DeviceConnection, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.conn, nil
}

func runModeBTestDeviceServer(conn *modeBTestConn) {
	go func() {
		_, _ = conn.Write([]byte("<SW1>"))
		buf := make([]byte, 4096)
		pending := ""
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				pending += string(buf[:n])
				for {
					idx := strings.Index(pending, "\n")
					if idx < 0 {
						break
					}
					line := strings.TrimSpace(pending[:idx])
					pending = pending[idx+1:]
					if line == "" {
						_, _ = conn.Write([]byte("\r\n<SW1>"))
					} else {
						_, _ = conn.Write([]byte(line + "\r\nok\r\n<SW1>"))
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()
}

// TestM5_PlannedCommandsPreserveCommandKey 验证 ExecutePlannedCommandsWithReport /
// buildPlaybookPlanFromPlanned 完整保留 StepPlan.CommandKey（如 item1_cmd0），不被 cmd_0 覆盖；
// 仅当 Key 为空时才回退为 cmd_<index>。
func TestM5_PlannedCommandsPreserveCommandKey(t *testing.T) {
	client, server := newModeBTestConnPair()
	runModeBTestDeviceServer(server)
	defer client.Close()

	exec := executor.NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", executor.ExecutorOptions{
		Vendor:            "huawei",
		ConnectionFactory: &modeBTestConnFactory{conn: client},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	require.NoError(t, exec.Connect(ctx, time.Second))
	defer exec.Close()

	plannedCmds := []executor.PlannedCommand{
		{Key: "item1_cmd0", Command: "display version"},
		{Key: "item1_cmd1", Command: "display clock"},
		{Key: "", Command: "display arp"},
	}
	var mu sync.Mutex
	var eventKeys []string
	report, err := exec.ExecutePlannedCommandsWithReport(ctx, plannedCmds, time.Second, func(event executor.ExecutionEvent) {
		if event.Key == "" {
			return
		}
		mu.Lock()
		eventKeys = append(eventKeys, event.Key)
		mu.Unlock()
	})
	require.NoError(t, err)
	require.NotNil(t, report)
	require.Len(t, report.Results, 3)

	assert.Equal(t, "item1_cmd0", report.Results[0].CommandKey)
	assert.Equal(t, "item1_cmd1", report.Results[1].CommandKey)
	assert.Equal(t, "cmd_2", report.Results[2].CommandKey, "仅当 Key 为空时才回退为 cmd_<index>")
	assert.NotEqual(t, "cmd_0", report.Results[0].CommandKey)

	mu.Lock()
	defer mu.Unlock()
	assert.Contains(t, eventKeys, "item1_cmd0")
	assert.Contains(t, eventKeys, "item1_cmd1")
}
