package executor

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
)

// 1. Same-packet error + prompt in pause mode:
//   - DecisionHandler MUST be called ONCE (not twice for '^' + 'Error:').
//   - Choosing Continue MUST NOT deadlock.
//   - Failed command MUST stay Success=false / Outcome=OutcomeDeviceError.
//   - Subsequent command MUST execute cleanly.
func TestRunner_SamePacketErrorAndPrompt_PauseModeNoDeadlock(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"bad cmd\r\n          ^\r\nError: Unrecognized command found at '^' position.\r\n<SW1>",
			"display version\r\nVRP 8.0\r\n<SW1>",
		},
	}
	writer := &writeBuffer{}

	var decisions []DecisionRequest
	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{
		Vendor:    "huawei",
		ErrorMode: "pause",
		DecisionHandler: func(ctx context.Context, req DecisionRequest) ErrorAction {
			decisions = append(decisions, req)
			return ActionContinue
		},
	})
	e.conn = &mockDeviceConnection{reader: reader, writer: writer}
	defer e.Close()

	rep, err := e.ExecutePlaybookWithReport(context.Background(), []string{"bad cmd", "display version"}, 2*time.Second, nil)
	if err != nil {
		t.Fatalf("pause+continue should not fail run: %v", err)
	}
	if len(decisions) != 1 {
		t.Fatalf("expected exactly 1 DecisionHandler call (deduplicated '^' + 'Error:'), got %d: %+v", len(decisions), decisions)
	}
	if decisions[0].Kind != DecisionDeviceError {
		t.Fatalf("expected DecisionDeviceError, got %s", decisions[0].Kind)
	}
	if len(rep.Results) != 2 {
		t.Fatalf("expected 2 results, got %d", len(rep.Results))
	}
	if rep.Results[0].Success {
		t.Fatalf("failed command MUST stay Success=false after user continues: %+v", rep.Results[0])
	}
	if rep.Results[0].Outcome != OutcomeDeviceError {
		t.Fatalf("expected OutcomeDeviceError, got %s", rep.Results[0].Outcome)
	}
	if !rep.Results[1].Success || !strings.Contains(rep.Results[1].NormalizedText, "VRP 8.0") {
		t.Fatalf("second command should execute cleanly: %+v", rep.Results[1])
	}
}

// 2. errorMode=skip with legacy SuspendHandler MUST NOT auto-approve RiskActionConfirm or [Y/N] confirm!
func TestRunner_ErrorModeSkip_CannotBypassRiskOrConfirm(t *testing.T) {
	st := *config.GetGlobalSettings()
	oldMode := st.RiskCommandMode
	st.RiskCommandMode = "enforce"
	config.SetGlobalSettings(st)
	defer func() {
		st.RiskCommandMode = oldMode
		config.SetGlobalSettings(st)
	}()

	validator := GetGlobalRiskValidator()
	validator.ReloadRules([]models.RiskCommand{
		{ID: 9901, Vendor: "*", Pattern: `^reboot\b`, Action: models.RiskActionConfirm, Reason: "重启设备", Enabled: true},
	})
	defer InitGlobalRiskValidator(nil)

	t.Run("legacy skip handler blocked from approving RiskActionConfirm", func(t *testing.T) {
		reader := &scriptReader{chunks: []string{"<SW1>", "\r\n<SW1>"}}
		writer := &writeBuffer{}
		e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{
			Vendor:    "huawei",
			ErrorMode: "skip",
			SuspendHandler: func(ctx context.Context, ip, log, cmd string) ErrorAction {
				return ActionContinue // legacy blind skip!
			},
		})
		e.conn = &mockDeviceConnection{reader: reader, writer: writer}
		defer e.Close()

		rep, _ := e.ExecutePlaybookWithReport(context.Background(), []string{"reboot"}, 2*time.Second, nil)
		if strings.Contains(writer.String(), "reboot") {
			t.Fatalf("errorMode=skip MUST NOT send high-risk command 'reboot': %q", writer.String())
		}
		if len(rep.Results) != 1 || rep.Results[0].Success {
			t.Fatalf("expected reboot to be blocked/failed, got %+v", rep.Results)
		}
	})

	t.Run("legacy skip handler blocked from answering Y to confirm", func(t *testing.T) {
		// Reload rules without blocking "reset saved-configuration" so the command reaches the device [Y/N] prompt.
		validator.ReloadRules([]models.RiskCommand{
			{ID: 9902, Vendor: "*", Pattern: `^reset saved-configuration\b`, Action: models.RiskActionWarn, Reason: "测试确认弹窗", Enabled: true},
		})
		serverConn, clientConn := newPipePair()
		defer serverConn.Close()
		defer clientConn.Close()

		gotAnswer := ""
		go func() {
			_, _ = serverConn.Write([]byte("<SW1>"))
			buf := make([]byte, 1024)
			for {
				n, err := serverConn.Read(buf)
				if n > 0 {
					data := string(buf[:n])
					if data == "\n" {
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					} else if strings.HasPrefix(data, "reset saved-configuration") {
						_, _ = serverConn.Write([]byte("reset saved-configuration\r\nContinue? [Y/N]:"))
					} else {
						gotAnswer = strings.TrimSpace(data)
						_, _ = serverConn.Write([]byte("\r\nAborted\r\n<SW1>"))
					}
				}
				if err != nil {
					return
				}
			}
		}()

		e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{
			Vendor:    "huawei",
			ErrorMode: "skip",
			SuspendHandler: func(ctx context.Context, ip, log, cmd string) ErrorAction {
				return ActionContinue // legacy blind skip!
			},
		})
		e.conn = clientConn
		defer e.Close()

		_, err := e.ExecutePlaybookWithReport(context.Background(), []string{"reset saved-configuration"}, 2*time.Second, nil)
		if !errors.Is(err, ErrConfirmRejected) {
			t.Fatalf("expected ErrConfirmRejected, got %v", err)
		}
		if gotAnswer == "Y" {
			t.Fatal("errorMode=skip MUST NEVER auto-answer 'Y' to interactive confirm prompt")
		}
	})
}

// 3. ConfigViewGuard: when interface GE0/0/99 fails, shutdown MUST NOT be sent to parent [SW1] view!
func TestRunner_ConfigViewGuard_BlocksChildCommandsEvenUnderContinue(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"system-view\r\n[SW1]",
			"interface GE0/0/99\r\nError: Wrong parameter found at '^' position.\r\n[SW1]",
		},
	}
	writer := &writeBuffer{}

	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{
		Vendor:    "huawei",
		ErrorMode: "skip",
	})
	e.conn = &mockDeviceConnection{reader: reader, writer: writer}
	defer e.Close()

	rep, err := e.ExecutePlan(context.Background(), ExecutionPlan{
		Name: "config-push",
		Commands: []PlannedCommand{
			{Key: "sys", Command: "system-view", ContinueOnError: true},
			{Key: "intf", Command: "interface GE0/0/99", ContinueOnError: true},
			{Key: "shut", Command: "shutdown", ContinueOnError: true},
		},
		ContinueOnCmdError:    true,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
	})
	if !errors.Is(err, ErrViewShiftFailed) {
		t.Fatalf("expected ErrViewShiftFailed, got %v", err)
	}
	if strings.Contains(writer.String(), "shutdown") {
		t.Fatalf("ConfigViewGuard FAILED! 'shutdown' was sent after failed interface view shift: %q", writer.String())
	}
	if len(rep.Results) != 3 {
		t.Fatalf("expected 3 results (with unsent 'shutdown' backfilled as failed), got %d", len(rep.Results))
	}
	if rep.Results[2].Success {
		t.Fatalf("unsent child command 'shutdown' must be marked failed: %+v", rep.Results[2])
	}
}

// 4. Risk block on the LAST command in the queue MUST finish immediately without timeout deadlock!
func TestRunner_LastCommandRiskBlock_NoDeadlock(t *testing.T) {
	st := *config.GetGlobalSettings()
	oldMode := st.RiskCommandMode
	st.RiskCommandMode = "enforce"
	config.SetGlobalSettings(st)
	defer func() {
		st.RiskCommandMode = oldMode
		config.SetGlobalSettings(st)
	}()

	reader := &scriptReader{chunks: []string{"<SW1>", "\r\n<SW1>"}}
	writer := &writeBuffer{}
	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{Vendor: "huawei"})
	e.conn = &mockDeviceConnection{reader: reader, writer: writer}
	defer e.Close()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	rep, err := e.ExecutePlan(ctx, ExecutionPlan{
		Name: "last-blocked",
		Commands: []PlannedCommand{
			{Key: "fmt", Command: "format flash:", ContinueOnError: true},
		},
		ContinueOnCmdError:    true,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
	})
	if err != nil {
		t.Fatalf("ContinueOnCmdError risk block on last command should not fail run: %v", err)
	}
	if len(rep.Results) != 1 || rep.Results[0].Success {
		t.Fatalf("expected 1 failed blocked result, got %+v", rep.Results)
	}
	if rep.Results[0].Outcome != OutcomeBlocked {
		t.Fatalf("expected OutcomeBlocked, got %s", rep.Results[0].Outcome)
	}
	if strings.Contains(writer.String(), "format flash:") {
		t.Fatalf("blocked command MUST NOT be written to device: %q", writer.String())
	}
}

// 5. Reused connection with empty command slice returns cleanly immediately (no deadlock).
func TestRunner_ReusedConnectionEmptyPlan_NoDeadlock(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	go func() {
		_, _ = serverConn.Write([]byte("<SW1>"))
		buf := make([]byte, 1024)
		for {
			n, err := serverConn.Read(buf)
			if n > 0 {
				data := string(buf[:n])
				if data == "\n" {
					_, _ = serverConn.Write([]byte("\r\n<SW1>"))
				} else {
					_, _ = serverConn.Write([]byte(strings.TrimSpace(data) + "\r\nok\r\n<SW1>"))
				}
			}
			if err != nil {
				return
			}
		}
	}()

	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{Vendor: "huawei"})
	e.conn = clientConn
	defer e.Close()

	if _, err := e.ExecuteCommandSync(context.Background(), "display clock", time.Second); err != nil {
		t.Fatalf("first command failed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	rep, err := e.ExecutePlan(ctx, ExecutionPlan{Name: "empty"})
	if err != nil {
		t.Fatalf("empty plan on reused connection failed: %v", err)
	}
	if len(rep.Results) != 0 {
		t.Fatalf("expected 0 results, got %d", len(rep.Results))
	}
}

// 6. 4-tier timeout precedence (inline > explicit > profile > default).
func TestRunner_FourTierTimeoutPrecedence(t *testing.T) {
	e := &DeviceExecutor{
		IP: "10.0.0.1",
		deviceProfile: &config.DeviceProfile{
			Vendor: "huawei",
			Commands: []config.CommandSpec{
				{Command: "display version", CommandKey: "version", TimeoutSec: 75},
			},
		},
	}
	r := NewRunner(RunnerConfig{Executor: e})

	// Tier 1: inline
	if got := r.resolveCommandTimeout(PlannedCommand{Key: "version", Timeout: 50 * time.Second}, "display version", 12*time.Second, 30*time.Second); got != 12*time.Second {
		t.Fatalf("inline timeout should win: got %v", got)
	}
	// Tier 2: explicit command timeout
	if got := r.resolveCommandTimeout(PlannedCommand{Key: "version", Timeout: 50 * time.Second}, "display version", 0, 30*time.Second); got != 50*time.Second {
		t.Fatalf("explicit command timeout should win: got %v", got)
	}
	// Tier 3: device profile timeout (when PlannedCommand.Timeout == 0, as in ExecutePlaybook!)
	if got := r.resolveCommandTimeout(PlannedCommand{Key: "version", Timeout: 0}, "display version", 0, 30*time.Second); got != 75*time.Second {
		t.Fatalf("profile timeout should win: got %v", got)
	}
	// Tier 4: plan default
	if got := r.resolveCommandTimeout(PlannedCommand{Key: "other", Timeout: 0}, "display clock", 0, 20*time.Second); got != 20*time.Second {
		t.Fatalf("plan default timeout should win: got %v", got)
	}
}

// 7. 50 sequential ExecuteCommandSync calls on one connection: zero goroutine leaks & single init.
func TestDeviceExecutor_50SequentialSyncCallsNoGoroutineLeak(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	initCount := 0
	go func() {
		_, _ = serverConn.Write([]byte("<SW1>"))
		buf := make([]byte, 1024)
		var pending string
		for {
			n, err := serverConn.Read(buf)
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
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					} else if line == "screen-length 0 temporary" {
						initCount++
						_, _ = serverConn.Write([]byte(line + "\r\nInfo: ok\r\n<SW1>"))
					} else {
						_, _ = serverConn.Write([]byte(fmt.Sprintf("%s\r\nreply-%s\r\n<SW1>", line, line)))
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()

	before := runtime.NumGoroutine()
	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{
		Vendor: "huawei",
		DeviceProfile: &config.DeviceProfile{
			Vendor: "huawei",
			Init:   config.InitConfig{DisablePagerCommands: []string{"screen-length 0 temporary"}},
		},
	})
	e.conn = clientConn

	for i := 0; i < 50; i++ {
		cmd := fmt.Sprintf("display item %d", i)
		out, err := e.ExecuteCommandSync(context.Background(), cmd, time.Second)
		if err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
		if !strings.Contains(out, fmt.Sprintf("reply-%s", cmd)) {
			t.Fatalf("call %d wrong reply: %q", i, out)
		}
	}

	if initCount != 1 {
		t.Fatalf("expected init command to run exactly once, ran %d times", initCount)
	}
	e.Close()
	time.Sleep(30 * time.Millisecond)
	after := runtime.NumGoroutine()
	// Allow tiny scheduler jitter, but 50 leaked stderr/readPump goroutines would jump by +50.
	if after > before+5 {
		t.Fatalf("possible goroutine leak: before=%d after=%d", before, after)
	}
}

// 8. Transport error messages containing Chinese "失败"/"错误" MUST classify as Transport, not Command.
func TestClassifyRunError_SentinelsNotMisclassifiedByChinese(t *testing.T) {
	if got := classifyRunError(fmt.Errorf("发送命令失败: %w", ErrTransportIO)); got != ErrorClassTransport {
		t.Fatalf("expected ErrorClassTransport, got %s", got)
	}
	if got := classifyRunError(fmt.Errorf("读取错误: %w", ErrTransportClosed)); got != ErrorClassTransport {
		t.Fatalf("expected ErrorClassTransport, got %s", got)
	}
	if got := classifyRunError(fmt.Errorf("%w: timeout", ErrSessionTainted)); got != ErrorClassTransport {
		t.Fatalf("expected ErrorClassTransport, got %s", got)
	}
	if got := classifyRunError(fmt.Errorf("%w: cmd", ErrCommandTotalTimeout)); got != ErrorClassTimeout {
		t.Fatalf("expected ErrorClassTimeout, got %s", got)
	}
	if got := classifyRunError(fmt.Errorf("%w: cmd", ErrCommandIdleTimeout)); got != ErrorClassTimeout {
		t.Fatalf("expected ErrorClassTimeout, got %s", got)
	}
}
