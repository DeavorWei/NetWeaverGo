package taskexec

import (
	"context"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/models"
)

func TestSuspendManager_RegisterAndResolve(t *testing.T) {
	mgr := &SuspendManager{
		requests: make(map[string]*SuspendRequest),
	}

	req := &SuspendRequest{
		ID:        "req-001",
		RunID:     "run-123",
		DeviceIP:  "192.168.1.1",
		Prompt:    "Continue? [Y/N]:",
		Command:   "reset saved-configuration",
		CreatedAt: time.Now(),
	}

	mgr.Register(req)

	pending := mgr.ListPending()
	if len(pending) != 1 {
		t.Fatalf("期望待处理请求为 1，实际为 %d", len(pending))
	}
	if pending[0].ID != "req-001" {
		t.Errorf("期望请求 ID 为 req-001，实际为 %s", pending[0].ID)
	}

	// 异步等待决议
	done := make(chan executor.ErrorAction, 1)
	go func() {
		action := mgr.WaitDecision(context.Background(), req, 2*time.Second)
		done <- action
	}()

	// 决议为 Continue
	time.Sleep(50 * time.Millisecond)
	resolved := mgr.Resolve("req-001", executor.ActionContinue)
	if !resolved {
		t.Fatalf("期望决议成功，但返回 false")
	}

	select {
	case act := <-done:
		if act != executor.ActionContinue {
			t.Errorf("期望决议动作为 Continue，实际得到 %v", act)
		}
	case <-time.After(1 * time.Second):
		t.Fatalf("等待决议超时")
	}

	// 决议后从待处理列表中移除
	if len(mgr.ListPending()) != 0 {
		t.Errorf("决议后待处理列表应为空，实际为 %d", len(mgr.ListPending()))
	}
}

func TestSuspendManager_WaitDecision_ContextCancel(t *testing.T) {
	mgr := &SuspendManager{
		requests: make(map[string]*SuspendRequest),
	}

	req := &SuspendRequest{
		ID:        "req-cancel",
		RunID:     "run-cancel",
		DeviceIP:  "192.168.1.2",
		Prompt:    "Are you sure?",
		Command:   "reboot",
		CreatedAt: time.Now(),
	}

	mgr.Register(req)

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // 立即取消

	action := mgr.WaitDecision(ctx, req, 1*time.Second)
	if action != executor.ActionAbort {
		t.Errorf("上下文取消后期望动作为 ActionAbort，实际得到 %v", action)
	}
}

func TestBuildDefaultSuspendHandler_Policies(t *testing.T) {
	ctx := context.Background()

	// 1. errorMode == "skip" 自动放行
	skipHandler := BuildDefaultSuspendHandler("run-test", "skip")
	action := skipHandler(ctx, "10.0.0.1", "Warning prompt", "disp cur")
	if action != executor.ActionContinue {
		t.Errorf("skip 模式期望 ActionContinue，实际得到 %v", action)
	}

	// 2. errorMode == "abort" 直接终止
	abortHandler := BuildDefaultSuspendHandler("run-test", "abort")
	action = abortHandler(ctx, "10.0.0.1", "Warning prompt", "disp cur")
	if action != executor.ActionAbort {
		t.Errorf("abort 模式期望 ActionAbort，实际得到 %v", action)
	}
}

func TestBuildDefaultDecisionHandler_SkipCannotBypassSecurityGuards(t *testing.T) {
	skipDecision := BuildDefaultDecisionHandler("run-sec", "skip")

	// 1. Regular device error -> auto skip (allowed)
	act := skipDecision(context.Background(), executor.DecisionRequest{
		Kind:     executor.DecisionDeviceError,
		DeviceIP: "10.0.0.1",
		Command:  "display bogus",
		Detail:   "Unrecognized command",
	})
	if act != executor.ActionContinue {
		t.Fatalf("errorMode=skip should continue ordinary DecisionDeviceError, got %v", act)
	}

	// 2. View shift failure -> MUST abort even under skip!
	act = skipDecision(context.Background(), executor.DecisionRequest{
		Kind:     executor.DecisionViewShiftFailed,
		DeviceIP: "10.0.0.1",
		Command:  "interface GE0/0/99",
		Detail:   "Error: wrong interface",
	})
	if act != executor.ActionAbort {
		t.Fatalf("errorMode=skip MUST abort DecisionViewShiftFailed, got %v", act)
	}

	// 3. Timeout -> MUST abort!
	act = skipDecision(context.Background(), executor.DecisionRequest{
		Kind:     executor.DecisionTimeout,
		DeviceIP: "10.0.0.1",
		Command:  "display hang",
		Detail:   "timeout",
	})
	if act != executor.ActionAbort {
		t.Fatalf("DecisionTimeout MUST always abort, got %v", act)
	}

	// 4. Risk approval under skip -> MUST register in SuspendManager and wait for human, NOT auto-continue!
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan executor.ErrorAction, 1)
	go func() {
		done <- skipDecision(ctx, executor.DecisionRequest{
			Kind:     executor.DecisionRiskApproval,
			DeviceIP: "10.0.0.1",
			Command:  "reboot",
			Detail:   "高危命令人工审批",
		})
	}()
	time.Sleep(30 * time.Millisecond)
	cancel()
	select {
	case got := <-done:
		if got == executor.ActionContinue {
			t.Fatal("errorMode=skip MUST NOT auto-approve DecisionRiskApproval")
		}
	case <-time.After(time.Second):
		t.Fatal("DecisionRiskApproval did not honor context cancel")
	}

	// 5. Interactive confirm under skip -> MUST wait for human, NOT auto-send Y!
	ctx2, cancel2 := context.WithCancel(context.Background())
	done2 := make(chan executor.ErrorAction, 1)
	go func() {
		done2 <- skipDecision(ctx2, executor.DecisionRequest{
			Kind:     executor.DecisionInteractiveConfirm,
			DeviceIP: "10.0.0.1",
			Command:  "reset saved-configuration",
			Prompt:   "Continue? [Y/N]:",
		})
	}()
	time.Sleep(30 * time.Millisecond)
	cancel2()
	select {
	case got := <-done2:
		if got == executor.ActionContinue {
			t.Fatal("errorMode=skip MUST NOT auto-approve DecisionInteractiveConfirm")
		}
	case <-time.After(time.Second):
		t.Fatal("DecisionInteractiveConfirm did not honor context cancel")
	}
}

func TestBuildDecisionHandlerWithMode_UnattendedNeverBlocks(t *testing.T) {
	ctx := context.Background()

	// pause + unattended 遇到普通设备错误必须毫秒级立即返回 ActionAbort，绝不挂起等待人工。
	pauseDecision := BuildDecisionHandlerWithMode("run-unattended-pause", "pause", true)
	start := time.Now()
	act := pauseDecision(ctx, executor.DecisionRequest{
		Kind:     executor.DecisionDeviceError,
		DeviceIP: "10.0.0.1",
		Command:  "display bogus",
		Detail:   "Unrecognized command",
	})
	if act != executor.ActionAbort {
		t.Fatalf("unattended pause DecisionDeviceError should abort immediately, got %v", act)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("unattended pause DecisionDeviceError should return immediately, took %s", elapsed)
	}

	// skip + unattended 仅普通设备错误放行。
	skipDecision := BuildDecisionHandlerWithMode("run-unattended-skip", "skip", true)
	act = skipDecision(ctx, executor.DecisionRequest{
		Kind:     executor.DecisionDeviceError,
		DeviceIP: "10.0.0.1",
		Command:  "display bogus",
		Detail:   "Unrecognized command",
	})
	if act != executor.ActionContinue {
		t.Fatalf("unattended skip DecisionDeviceError should continue, got %v", act)
	}

	// skip + unattended 对安全敏感决策绝不挂起也绝不放行，立即安全中止。
	sensitiveKinds := []executor.DecisionKind{
		executor.DecisionRiskApproval,
		executor.DecisionInteractiveConfirm,
		executor.DecisionViewShiftFailed,
		executor.DecisionTimeout,
	}
	for _, kind := range sensitiveKinds {
		start := time.Now()
		act := skipDecision(ctx, executor.DecisionRequest{
			Kind:     kind,
			DeviceIP: "10.0.0.1",
			Command:  "reboot",
			Prompt:   "Continue? [Y/N]:",
			Detail:   "high risk",
		})
		if act != executor.ActionAbort {
			t.Fatalf("unattended skip %v MUST abort immediately, got %v", kind, act)
		}
		if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
			t.Fatalf("unattended skip %v should return immediately, took %s", kind, elapsed)
		}
	}
}

func TestBuildSuspendHandlerWithMode_UnattendedNeverBlocks(t *testing.T) {
	ctx := context.Background()

	skipHandler := BuildSuspendHandlerWithMode("run-unattended-suspend-skip", "skip", true)
	if act := skipHandler(ctx, "10.0.0.1", "prompt", "cmd"); act != executor.ActionContinue {
		t.Fatalf("unattended skip suspend should continue, got %v", act)
	}

	for _, mode := range []string{"pause", "abort", ""} {
		handler := BuildSuspendHandlerWithMode("run-unattended-suspend", mode, true)
		start := time.Now()
		if act := handler(ctx, "10.0.0.1", "prompt", "cmd"); act != executor.ActionAbort {
			t.Fatalf("unattended %q suspend should abort, got %v", mode, act)
		}
		if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
			t.Fatalf("unattended %q suspend should return immediately, took %s", mode, elapsed)
		}
	}
}

func TestResolveSuspendTimeout_Configurable(t *testing.T) {
	oldSettings := *config.GetGlobalSettings()
	t.Cleanup(func() { config.SetGlobalSettings(oldSettings) })

	// 1. 全局配置 1 秒生效
	custom := oldSettings
	custom.SuspendTimeoutSec = 1
	config.SetGlobalSettings(custom)
	if got := resolveSuspendTimeout(nil); got != time.Second {
		t.Fatalf("expected 1s from global settings, got %s", got)
	}

	// 2. 显式传入 settings 优先
	if got := resolveSuspendTimeout(&models.GlobalSettings{SuspendTimeoutSec: 2}); got != 2*time.Second {
		t.Fatalf("expected 2s from explicit settings, got %s", got)
	}

	// 3. <=0 回退 300 秒
	if got := resolveSuspendTimeout(&models.GlobalSettings{SuspendTimeoutSec: 0}); got != 5*time.Minute {
		t.Fatalf("expected 5m fallback for 0, got %s", got)
	}
	if got := resolveSuspendTimeout(&models.GlobalSettings{SuspendTimeoutSec: -10}); got != 5*time.Minute {
		t.Fatalf("expected 5m fallback for negative, got %s", got)
	}

	// 4. waitViaSuspendManager 实际按配置超时返回 ActionAbortTimeout
	start := time.Now()
	act := waitViaSuspendManager(context.Background(), "run-suspend-timeout-test", "10.0.0.99", "等待审批", "display version")
	elapsed := time.Since(start)
	if act != executor.ActionAbortTimeout {
		t.Fatalf("expected ActionAbortTimeout, got %v", act)
	}
	if elapsed < 700*time.Millisecond || elapsed > 5*time.Second {
		t.Fatalf("expected timeout around 1s, took %s", elapsed)
	}
}

func TestSuspendManager_ResolveBatchAndStableOrder(t *testing.T) {
	mgr := &SuspendManager{
		requests: make(map[string]*SuspendRequest),
	}

	baseTime := time.Date(2026, 12, 25, 16, 0, 0, 0, time.UTC)
	req1 := &SuspendRequest{
		ID:        "req-1",
		RunID:     "run-batch",
		DeviceIP:  "10.0.0.2",
		Prompt:    "err 1",
		Command:   "cmd1",
		CreatedAt: baseTime.Add(2 * time.Second),
	}
	req2 := &SuspendRequest{
		ID:        "req-2",
		RunID:     "run-batch",
		DeviceIP:  "10.0.0.1",
		Prompt:    "err 2",
		Command:   "cmd2",
		CreatedAt: baseTime.Add(1 * time.Second),
	}
	req3 := &SuspendRequest{
		ID:        "req-3",
		RunID:     "run-batch",
		DeviceIP:  "10.0.0.3",
		Prompt:    "err 3",
		Command:   "cmd3",
		CreatedAt: baseTime.Add(3 * time.Second),
	}

	mgr.Register(req1)
	mgr.Register(req2)
	mgr.Register(req3)

	// 验证 ListPending 按创建时间稳定排序
	pending := mgr.ListPending()
	if len(pending) != 3 {
		t.Fatalf("期望待处理请求为 3，实际为 %d", len(pending))
	}
	if pending[0].ID != "req-2" || pending[1].ID != "req-1" || pending[2].ID != "req-3" {
		t.Fatalf("期望稳定排序 [req-2, req-1, req-3]，实际为 [%s, %s, %s]", pending[0].ID, pending[1].ID, pending[2].ID)
	}

	res1 := make(chan executor.ErrorAction, 1)
	res2 := make(chan executor.ErrorAction, 1)
	res3 := make(chan executor.ErrorAction, 1)
	go func() { res1 <- mgr.WaitDecision(context.Background(), req1, 2*time.Second) }()
	go func() { res2 <- mgr.WaitDecision(context.Background(), req2, 2*time.Second) }()
	go func() { res3 <- mgr.WaitDecision(context.Background(), req3, 2*time.Second) }()

	time.Sleep(30 * time.Millisecond)

	// 批量通过前两个（含重复/不存在 ID 应安全忽略）
	count := mgr.ResolveBatch([]string{"req-1", "req-2", "req-1", "non-existent"}, executor.ActionContinue)
	if count != 2 {
		t.Fatalf("期望批量生效 2 条，实际为 %d", count)
	}

	for idx, ch := range []chan executor.ErrorAction{res1, res2} {
		select {
		case act := <-ch:
			if act != executor.ActionContinue {
				t.Errorf("请求 %d 期望 ActionContinue，实际为 %v", idx+1, act)
			}
		case <-time.After(time.Second):
			t.Fatalf("等待请求 %d 批量决议超时", idx+1)
		}
	}

	// req-3 仍应保持挂起
	remaining := mgr.ListPending()
	if len(remaining) != 1 || remaining[0].ID != "req-3" {
		t.Fatalf("期望剩余 [req-3]，实际为 %d 条", len(remaining))
	}

	// 批量拒绝剩余请求
	abortCount := mgr.ResolveBatch([]string{"req-3"}, executor.ActionAbort)
	if abortCount != 1 {
		t.Fatalf("期望批量拒绝生效 1 条，实际为 %d", abortCount)
	}
	select {
	case act := <-res3:
		if act != executor.ActionAbort {
			t.Errorf("req-3 期望 ActionAbort，实际为 %v", act)
		}
	case <-time.After(time.Second):
		t.Fatalf("等待 req-3 拒绝决议超时")
	}

	if len(mgr.ListPending()) != 0 {
		t.Errorf("全部决议后待处理列表应为空，实际为 %d", len(mgr.ListPending()))
	}
}
