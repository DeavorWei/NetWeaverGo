package executor

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/matcher"
)

func TestConfirmPrompt_TripleProtection(t *testing.T) {
	m := matcher.NewStreamMatcher()
	m.SetConfirmPatterns(matcher.DefaultConfirmPatterns)

	line1 := "Warning: The operation will take effect immediately. Continue? [Y/N]:"
	if matched, prompt := m.CheckConfirmPrompt(line1); !matched || prompt == "" {
		t.Fatalf("期望命中确认提示符: %s (matched=%v prompt=%q)", line1, matched, prompt)
	}

	line2 := "Do you want to proceed? (yes/no)"
	if matched, _ := m.CheckConfirmPrompt(line2); !matched {
		t.Fatalf("期望命中确认提示符: %s", line2)
	}

	line3 := "The option [Y/N] is used to configure port status on interface GigabitEthernet0/0/1"
	if matched, _ := m.CheckConfirmPrompt(line3); matched {
		t.Fatalf("正文中包含 [Y/N] 但非行尾，不应误触发: %s", line3)
	}

	if matched, _ := m.CheckConfirmPrompt(""); matched {
		t.Fatalf("空文本不应触发确认匹配")
	}
}

func TestConfirmPrompt_CLIChannelPolicies(t *testing.T) {
	runPolicyCase := func(t *testing.T, policy string, handler ConfirmHandler, wantAnswer string, wantErr error) {
		t.Helper()
		serverConn, clientConn := newPipePair()
		defer serverConn.Close()
		defer clientConn.Close()

		var gotReply string
		done := make(chan struct{})
		go func() {
			defer close(done)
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
							_, _ = serverConn.Write([]byte("reset saved-configuration\r\nContinue? [Y/N]:"))
						case "Y", "N":
							gotReply = line
							_, _ = serverConn.Write([]byte("\r\nInfo: done\r\n<SW1>"))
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
			Matcher:             matcher.NewStreamMatcher(),
			Vendor:              "huawei",
			ConfirmQuiescenceMs: 15,
		})
		defer ch.Close()

		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()

		if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}

		_, err := ch.SendCommand(ctx, "reset saved-configuration", SendOptions{
			Index:          0,
			TotalTimeout:   time.Second,
			ConfirmPolicy:  policy,
			ConfirmHandler: handler,
		})
		if wantErr != nil {
			if !errors.Is(err, wantErr) {
				t.Fatalf("expected error %v, got %v", wantErr, err)
			}
			return
		}
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotReply != wantAnswer {
			t.Fatalf("policy=%s: expected device reply %q, got %q", policy, wantAnswer, gotReply)
		}
	}

	t.Run("auto_yes sends Y", func(t *testing.T) {
		runPolicyCase(t, "auto_yes", nil, "Y", nil)
	})
	t.Run("auto_no sends N", func(t *testing.T) {
		runPolicyCase(t, "auto_no", nil, "N", nil)
	})
	t.Run("ask_user approve sends Y", func(t *testing.T) {
		runPolicyCase(t, "ask_user", func(ctx context.Context, prompt string, view matcher.View) ConfirmAnswer {
			return ConfirmAnswerYes
		}, "Y", nil)
	})
	t.Run("ask_user abort returns ErrConfirmRejected", func(t *testing.T) {
		runPolicyCase(t, "ask_user", func(ctx context.Context, prompt string, view matcher.View) ConfirmAnswer {
			return ConfirmAnswerAbort
		}, "N", ErrConfirmRejected)
	})
}

func TestConfirmPrompt_MultiRoundSaveAndTimerPause(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	var replies []string
	go func() {
		_, _ = serverConn.Write([]byte("<SW1>"))
		buf := make([]byte, 1024)
		var pending string
		stage := 0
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
					switch {
					case line == "":
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					case line == "save":
						stage = 1
						_, _ = serverConn.Write([]byte("save\r\nAre you sure to continue? [Y/N]:"))
					case line == "Y" && stage == 1:
						replies = append(replies, line)
						stage = 2
						_, _ = serverConn.Write([]byte("\r\nOverwrite the file? [Y/N]:"))
					case line == "Y" && stage == 2:
						replies = append(replies, line)
						stage = 3
						_, _ = serverConn.Write([]byte("\r\nSaved successfully.\r\n<SW1>"))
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
		Matcher:             matcher.NewStreamMatcher(),
		Vendor:              "huawei",
		ConfirmQuiescenceMs: 10,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	// Simulate human approval taking LONGER than TotalTimeout (120ms > 80ms) — must NOT timeout because timers pause!
	var seenPrompts []string
	ex, err := ch.SendCommand(ctx, "save", SendOptions{
		TotalTimeout:  120 * time.Millisecond,
		ConfirmPolicy: "ask_user",
		ConfirmHandler: func(ctx context.Context, prompt string, view matcher.View) ConfirmAnswer {
			seenPrompts = append(seenPrompts, prompt)
			time.Sleep(150 * time.Millisecond)
			return ConfirmAnswerYes
		},
	})
	if err != nil {
		t.Fatalf("multi-round save failed: %v", err)
	}
	if !ex.Result.Success {
		t.Fatalf("expected save to succeed, got %+v", ex.Result)
	}
	if len(seenPrompts) != 2 {
		t.Fatalf("expected 2 distinct confirm prompts, got %d: %v", len(seenPrompts), seenPrompts)
	}
}

func TestCommandContext_RawBufferLimitEnforcement(t *testing.T) {
	ctx := NewCommandContext(0, "disp cur")
	ctx.SetMaxBufferSize(50)
	largeChunk := []byte(strings.Repeat("1234567890", 6))
	ctx.AppendRawData(largeChunk)

	if len(ctx.RawBuffer) > 50 {
		t.Fatalf("RawBuffer 大小超过了上限 50 字节: %d", len(ctx.RawBuffer))
	}
	if !ctx.Truncated {
		t.Fatalf("期望 Truncated 标志被置为 true")
	}
}
