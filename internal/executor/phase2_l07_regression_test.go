package executor

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/matcher"
)

// L-07: 验证等待人工确认（ConfirmHandler 阻塞）期间，IsHealthy/CurrentView 毫秒级不阻塞，
// 且外部调用 ch.Close() 可立即打断确认等待并返回 ErrTransportClosed。
func TestCLIChannelConfirmDoesNotBlockCloseOrIsHealthy(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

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
					switch line {
					case "":
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					case "save":
						_, _ = serverConn.Write([]byte("save\r\nAre you sure to continue?[Y/N]:"))
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:           tr,
		Matcher:             newTestHuaweiMatcher(t),
		Vendor:              "huawei",
		ConfirmQuiescenceMs: -1,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	confirmEntered := make(chan struct{})
	confirmExited := make(chan struct{})
	sendDone := make(chan error, 1)

	go func() {
		_, err := ch.SendCommand(ctx, "save", SendOptions{
			Index:         0,
			TotalTimeout:  5 * time.Second,
			ConfirmPolicy: "ask_user",
			ConfirmHandler: func(confirmCtx context.Context, prompt string, view matcher.View) ConfirmAnswer {
				close(confirmEntered)
				<-confirmCtx.Done()
				close(confirmExited)
				return ConfirmAnswerAbort
			},
		})
		sendDone <- err
	}()

	select {
	case <-confirmEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("等待进入 ConfirmHandler 超时")
	}

	// 确认阻塞期间，IsHealthy 与 CurrentView 必须在极短时间内返回（不与 SendCommand 争锁）
	checkDone := make(chan struct{})
	go func() {
		if !ch.IsHealthy() {
			t.Error("确认等待期间通道应保持 healthy")
		}
		if ch.CurrentView() == "" {
			t.Error("CurrentView 不应为空")
		}
		close(checkDone)
	}()
	select {
	case <-checkDone:
	case <-time.After(200 * time.Millisecond):
		t.Fatal("ConfirmHandler 阻塞期间 IsHealthy/CurrentView 被锁阻塞")
	}

	// 外部调用 Close() 应立即打断 ConfirmHandler 等待并结束 SendCommand
	closeStart := time.Now()
	_ = ch.Close()
	if time.Since(closeStart) > 200*time.Millisecond {
		t.Fatalf("Close() 在确认期间阻塞过久: %v", time.Since(closeStart))
	}

	select {
	case <-confirmExited:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Close() 未能打断 ConfirmHandler 等待")
	}

	select {
	case err := <-sendDone:
		if !errors.Is(err, ErrTransportClosed) {
			t.Fatalf("期望返回 ErrTransportClosed，实际=%v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("SendCommand 未在 Close() 后及时退出")
	}
}

// L-07: 验证多次确认不会把 totalTimer 重置为满额（扣除前一次已消耗的执行预算），且墙钟上限能打断卡住的确认。
func TestCLIChannelTotalTimeoutNotResetAndWallTimeoutEnforced(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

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
					switch line {
					case "":
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					case "reboot":
						// 先消耗 120ms 活跃时间再弹确认提示
						time.Sleep(120 * time.Millisecond)
						_, _ = serverConn.Write([]byte("reboot\r\nContinue?[Y/N]:"))
					case "Y":
						// 应答后故意延迟 180ms 才返回提示符；
						// 若 totalTimeout=200ms 正确扣除前 120ms，则剩余预算 ~80ms 会触发超时；
						// 若旧逻辑重置满额 200ms，则 180ms 会错误成功。
						time.Sleep(180 * time.Millisecond)
						_, _ = serverConn.Write([]byte("\r\nDone\r\n<SW1>"))
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:           tr,
		Matcher:             newTestHuaweiMatcher(t),
		Vendor:              "huawei",
		ConfirmQuiescenceMs: -1,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	_, err := ch.SendCommand(ctx, "reboot", SendOptions{
		Index:         0,
		TotalTimeout:  200 * time.Millisecond,
		IdleTimeout:   200 * time.Millisecond,
		ConfirmPolicy: "auto_yes",
	})
	if !errors.Is(err, ErrCommandTotalTimeout) {
		t.Fatalf("确认后未扣除前序耗时导致未按预期超时: got=%v", err)
	}
}

// L-07: 验证 MaxWallTimeout 绝对墙钟上限可强制打断长时间卡住的人工确认等待。
func TestCLIChannelWallTimeoutInterruptsStalledConfirm(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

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
					switch line {
					case "":
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					case "reset saved-configuration":
						_, _ = serverConn.Write([]byte("reset saved-configuration\r\nAre you sure?[Y/N]:"))
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:           tr,
		Matcher:             newTestHuaweiMatcher(t),
		Vendor:              "huawei",
		ConfirmQuiescenceMs: -1,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	start := time.Now()
	_, err := ch.SendCommand(ctx, "reset saved-configuration", SendOptions{
		Index:          0,
		TotalTimeout:   5 * time.Second,
		MaxWallTimeout: 150 * time.Millisecond,
		ConfirmPolicy:  "ask_user",
		ConfirmHandler: func(confirmCtx context.Context, prompt string, view matcher.View) ConfirmAnswer {
			<-confirmCtx.Done()
			return ConfirmAnswerAbort
		},
	})
	elapsed := time.Since(start)
	if !errors.Is(err, ErrCommandTotalTimeout) {
		t.Fatalf("期望命中绝对墙钟超时 ErrCommandTotalTimeout，实际=%v", err)
	}
	if elapsed > time.Second {
		t.Fatalf("墙钟超时打断耗时过长: %v", elapsed)
	}
}

// L-07: 验证进入确认分支时剩余执行预算已耗尽（<=0）时直接返回总超时，不调用 ConfirmHandler 且不向设备发送 Y/N。
func TestCLIChannelZeroRemainingBudgetSkipsConfirmHandler(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	var answerSent atomic.Bool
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
					switch line {
					case "":
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					case "save":
						// 先在 45ms 输出进展重置 idleTimer（使其远晚于 totalTimeout=80ms），
						// 再在 75ms 输出确认提示（叠加 15ms quiescence 耗尽预算），避免 idleTimer 在同刻竞争。
						time.Sleep(45 * time.Millisecond)
						_, _ = serverConn.Write([]byte("save\r\nSaving...\r\n"))
						time.Sleep(30 * time.Millisecond)
						_, _ = serverConn.Write([]byte("Continue?[Y/N]:"))
					case "Y", "N":
						answerSent.Store(true)
					}
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:           tr,
		Matcher:             newTestHuaweiMatcher(t),
		Vendor:              "huawei",
		ConfirmQuiescenceMs: 15,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	var confirmCalled atomic.Bool
	_, err := ch.SendCommand(ctx, "save", SendOptions{
		Index:         0,
		TotalTimeout:  80 * time.Millisecond,
		IdleTimeout:   80 * time.Millisecond,
		ConfirmPolicy: "ask_user",
		ConfirmHandler: func(confirmCtx context.Context, prompt string, view matcher.View) ConfirmAnswer {
			confirmCalled.Store(true)
			return ConfirmAnswerYes
		},
	})
	if !errors.Is(err, ErrCommandTotalTimeout) {
		t.Fatalf("期望命中 ErrCommandTotalTimeout，实际=%v", err)
	}
	if confirmCalled.Load() {
		t.Fatal("剩余预算已耗尽时不应调用 ConfirmHandler")
	}
	if answerSent.Load() {
		t.Fatal("剩余预算已耗尽时不应向设备发送确认应答 Y/N")
	}
}
