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

func newTestHuaweiMatcher(t *testing.T) *matcher.StreamMatcher {
	t.Helper()
	pm := matcher.NewPolicyMatcher()
	if err := pm.LoadEmbedded(); err != nil {
		t.Fatalf("LoadEmbedded failed: %v", err)
	}
	return matcher.NewStreamMatcherWithPolicy(pm.Resolve("*", "huawei", "*"))
}

// 1. Open calibration with trailing space "<SW1> " split across chunks must NOT fake warmup or cause off-by-one.
func TestCLIChannel_OpenTrailingSpaceNoFalseWarmup(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	go func() {
		// Send initial prompt followed by a trailing space in a separate chunk!
		_, _ = serverConn.Write([]byte("Login OK\r\n<SW1>"))
		time.Sleep(15 * time.Millisecond)
		_, _ = serverConn.Write([]byte(" "))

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
					case "display clock":
						_, _ = serverConn.Write([]byte("display clock\r\n2026-12-25 10:00:00\r\n<SW1>"))
					case "display version":
						_, _ = serverConn.Write([]byte("display version\r\nVRP 8.0\r\n<SW1>"))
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
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	ex1, err := ch.SendCommand(ctx, "display clock", SendOptions{Index: 0, TotalTimeout: time.Second})
	if err != nil || !ex1.Result.Success {
		t.Fatalf("display clock failed: ex=%+v err=%v", ex1, err)
	}
	if !strings.Contains(ex1.Result.NormalizedText, "2026-12-25") {
		t.Fatalf("off-by-one detected! display clock got %q", ex1.Result.NormalizedText)
	}

	ex2, err := ch.SendCommand(ctx, "display version", SendOptions{Index: 1, TotalTimeout: time.Second})
	if err != nil || !ex2.Result.Success {
		t.Fatalf("display version failed: ex=%+v err=%v", ex2, err)
	}
	if !strings.Contains(ex2.Result.NormalizedText, "VRP 8.0") {
		t.Fatalf("off-by-one detected! display version got %q", ex2.Result.NormalizedText)
	}
}

// 2. TCP fragmentation stopping at [Slot_0], [BackPlane_1], #, Info: [OK] must NOT prematurely finish command.
func TestCLIChannel_FragmentedFakePromptsNeverTruncate(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"display elabel\r\n[BackPlane_1]",
			"\r\nBarCode=111\r\n[Slot_0]",
			"\r\n#",
			"\r\nInfo: Completed [OK]",
			"\r\n[Main_Board]\r\nBoardType=CE6800\r\n<SW1>",
		},
	}
	writer := &writeBuffer{}
	tr := connutil.NewStreamTransport(&mockDeviceConnection{reader: reader, writer: writer}, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	ex, err := ch.SendCommand(ctx, "display elabel", SendOptions{TotalTimeout: time.Second})
	if err != nil || !ex.Result.Success {
		t.Fatalf("display elabel failed: ex=%+v err=%v", ex, err)
	}
	out := ex.Result.NormalizedText
	for _, want := range []string{"[BackPlane_1]", "[Slot_0]", "#", "[OK]", "[Main_Board]", "BoardType=CE6800"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output was prematurely truncated! missing %q in %q", want, out)
		}
	}
}

// 3. Pagination split across chunks + "\r" short line overwrite "vlan 10\r\n" sends space ONCE and preserves "vlan 10".
func TestCLIChannel_PaginationFragmentAndCROverwrite(t *testing.T) {
	serverConn, clientConn := newPipePair()
	defer serverConn.Close()
	defer clientConn.Close()

	pagerSpaces := 0
	go func() {
		_, _ = serverConn.Write([]byte("<SW1>"))
		buf := make([]byte, 1024)
		for {
			n, err := serverConn.Read(buf)
			if n > 0 {
				data := string(buf[:n])
				switch {
				case data == "\n":
					_, _ = serverConn.Write([]byte("\r\n<SW1>"))
				case strings.HasPrefix(data, "display vlan"):
					_, _ = serverConn.Write([]byte("display vlan\r\nvlan 1\r\n---- Mo"))
					time.Sleep(15 * time.Millisecond)
					_, _ = serverConn.Write([]byte("re ----"))
				case data == " ":
					pagerSpaces++
					// Classic switch behavior: "\r" + shorter text without clearing old pager tail.
					_, _ = serverConn.Write([]byte("\rvlan 10\r\n<SW1>"))
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	ex, err := ch.SendCommand(ctx, "display vlan", SendOptions{TotalTimeout: time.Second})
	if err != nil || !ex.Result.Success {
		t.Fatalf("display vlan failed: ex=%+v err=%v", ex, err)
	}
	if pagerSpaces != 1 {
		t.Fatalf("expected exactly 1 pager continuation space, got %d", pagerSpaces)
	}
	if !strings.Contains(ex.Result.NormalizedText, "vlan 10") {
		t.Fatalf("expected 'vlan 10' preserved without pager residue, got %q", ex.Result.NormalizedText)
	}
	if strings.Contains(ex.Result.NormalizedText, "More") {
		t.Fatalf("pager residue leaked into normalized output: %q", ex.Result.NormalizedText)
	}
}

// 4. MaxPaginationCount exceeded returns ErrPaginationLimitExceeded and marks channel tainted.
func TestCLIChannel_PaginationLimitTaintsChannel(t *testing.T) {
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
				} else if strings.HasPrefix(data, "display loop") || data == " " {
					_, _ = serverConn.Write([]byte("line\r\n---- More ----"))
				}
			}
			if err != nil {
				return
			}
		}
	}()

	tr := connutil.NewStreamTransport(clientConn, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:          tr,
		Matcher:            newTestHuaweiMatcher(t),
		Vendor:             "huawei",
		MaxPaginationCount: 2,
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	_, err := ch.SendCommand(ctx, "display loop", SendOptions{TotalTimeout: time.Second})
	if !errors.Is(err, ErrPaginationLimitExceeded) {
		t.Fatalf("expected ErrPaginationLimitExceeded, got %v", err)
	}
	if !ch.IsTainted() {
		t.Fatal("expected channel to be marked tainted after pagination limit exceeded")
	}
}

// 5. Echo alignment & stripping for both bare echo and prompt-prefixed echo.
func TestCLIChannel_EchoAlignmentAndStripping(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"<SW1>display version\r\nVRP Version 8\r\n<SW1>",
			"display clock\r\n2026-12-25\r\n<SW1>",
		},
	}
	writer := &writeBuffer{}
	tr := connutil.NewStreamTransport(&mockDeviceConnection{reader: reader, writer: writer}, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	ex1, err := ch.SendCommand(ctx, "display version", SendOptions{TotalTimeout: time.Second})
	if err != nil {
		t.Fatalf("display version failed: %v", err)
	}
	if !ex1.Result.EchoAligned || !ex1.Result.EchoConsumed {
		t.Fatalf("expected prompt-prefixed echo '<SW1>display version' to align & strip, got %+v", ex1.Result)
	}
	if strings.Contains(ex1.Result.NormalizedText, "display version") {
		t.Fatalf("echo line leaked into NormalizedText: %q", ex1.Result.NormalizedText)
	}

	ex2, err := ch.SendCommand(ctx, "display clock", SendOptions{TotalTimeout: time.Second})
	if err != nil {
		t.Fatalf("display clock failed: %v", err)
	}
	if !ex2.Result.EchoAligned || !ex2.Result.EchoConsumed {
		t.Fatalf("expected bare echo to align & strip, got %+v", ex2.Result)
	}
	if ex2.Result.NormalizedText != "2026-12-25" {
		t.Fatalf("expected '2026-12-25', got %q", ex2.Result.NormalizedText)
	}
}

// 6. Dual timers: TotalTimeout fires even under continuous slow-drip bytes; IdleTimeout fires on stall.
func TestCLIChannel_DualTimersAndTaintedFence(t *testing.T) {
	t.Run("TotalTimeout fires under slow drip", func(t *testing.T) {
		serverConn, clientConn := newPipePair()
		defer serverConn.Close()
		defer clientConn.Close()

		stopDrip := make(chan struct{})
		defer close(stopDrip)
		go func() {
			_, _ = serverConn.Write([]byte("<SW1>"))
			buf := make([]byte, 1024)
			for {
				n, err := serverConn.Read(buf)
				if n > 0 {
					data := string(buf[:n])
					if data == "\n" {
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					} else if strings.HasPrefix(data, "display drip") {
						go func() {
							ticker := time.NewTicker(15 * time.Millisecond)
							defer ticker.Stop()
							for {
								select {
								case <-stopDrip:
									return
								case <-ticker.C:
									if _, wErr := serverConn.Write([]byte("x")); wErr != nil {
										return
									}
								}
							}
						}()
					}
				}
				if err != nil {
					return
				}
			}
		}()

		tr := connutil.NewStreamTransport(clientConn, 1024)
		ch := NewCLIChannel(CLIChannelConfig{
			Transport: tr,
			Matcher:   newTestHuaweiMatcher(t),
			Vendor:    "huawei",
		})
		defer ch.Close()

		ctx := context.Background()
		if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}

		_, err := ch.SendCommand(ctx, "display drip", SendOptions{
			TotalTimeout: 90 * time.Millisecond,
			IdleTimeout:  60 * time.Millisecond,
		})
		if !errors.Is(err, ErrCommandTotalTimeout) {
			t.Fatalf("expected ErrCommandTotalTimeout under continuous slow drip, got %v", err)
		}
		if !ch.IsTainted() {
			t.Fatal("expected channel tainted after total timeout")
		}

		// Subsequent command MUST be refused immediately with ErrSessionTainted.
		_, err2 := ch.SendCommand(ctx, "display version", SendOptions{TotalTimeout: time.Second})
		if !errors.Is(err2, ErrSessionTainted) {
			t.Fatalf("expected ErrSessionTainted on subsequent send, got %v", err2)
		}
	})

	t.Run("IdleTimeout fires on stall and blocks further writes", func(t *testing.T) {
		serverConn, clientConn := newPipePair()
		defer serverConn.Close()
		defer clientConn.Close()

		writesAfterTimeout := make(chan string, 4)
		go func() {
			_, _ = serverConn.Write([]byte("<SW1>"))
			buf := make([]byte, 1024)
			for {
				n, err := serverConn.Read(buf)
				if n > 0 {
					data := string(buf[:n])
					if data == "\n" {
						_, _ = serverConn.Write([]byte("\r\n<SW1>"))
					} else if strings.HasPrefix(data, "display stall") {
						// Silent hang — never respond.
					} else {
						writesAfterTimeout <- data
					}
				}
				if err != nil {
					return
				}
			}
		}()

		tr := connutil.NewStreamTransport(clientConn, 1024)
		ch := NewCLIChannel(CLIChannelConfig{
			Transport: tr,
			Matcher:   newTestHuaweiMatcher(t),
			Vendor:    "huawei",
		})
		defer ch.Close()

		ctx := context.Background()
		if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
			t.Fatalf("Open failed: %v", err)
		}

		_, err := ch.SendCommand(ctx, "display stall", SendOptions{
			TotalTimeout: time.Second,
			IdleTimeout:  60 * time.Millisecond,
		})
		if !errors.Is(err, ErrCommandIdleTimeout) {
			t.Fatalf("expected ErrCommandIdleTimeout, got %v", err)
		}

		_, err2 := ch.SendCommand(ctx, "shutdown", SendOptions{TotalTimeout: time.Second})
		if !errors.Is(err2, ErrSessionTainted) {
			t.Fatalf("expected ErrSessionTainted, got %v", err2)
		}
		select {
		case leaked := <-writesAfterTimeout:
			t.Fatalf("tainted channel leaked bytes to device: %q", leaked)
		case <-time.After(30 * time.Millisecond):
		}
	})
}

// 7. Input hygiene rejects embedded CR/LF injection.
func TestCLIChannel_RejectsEmbeddedNewline(t *testing.T) {
	reader := &scriptReader{chunks: []string{"<SW1>", "\r\n<SW1>"}}
	writer := &writeBuffer{}
	tr := connutil.NewStreamTransport(&mockDeviceConnection{reader: reader, writer: writer}, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}

	for _, bad := range []string{"display version\nreboot", "display version\rreboot"} {
		if _, err := ch.SendCommand(ctx, bad, SendOptions{TotalTimeout: time.Second}); !errors.Is(err, ErrInvalidCommandInput) {
			t.Fatalf("expected ErrInvalidCommandInput for %q, got %v", bad, err)
		}
	}
	if strings.Contains(writer.String(), "reboot") {
		t.Fatalf("injected command MUST NOT be written to device: %q", writer.String())
	}
}

// 8. Hostname change command updates PromptIdentity so subsequent prompt matches.
func TestCLIChannel_SysnameRecalibratesPrompt(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<OLD-SW>",
			"\r\n<OLD-SW>",
			"sysname NEW-SW\r\n<NEW-SW>",
			"display version\r\nVRP OK\r\n<NEW-SW>",
		},
	}
	writer := &writeBuffer{}
	tr := connutil.NewStreamTransport(&mockDeviceConnection{reader: reader, writer: writer}, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   newTestHuaweiMatcher(t),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	if _, err := ch.SendCommand(ctx, "sysname NEW-SW", SendOptions{TotalTimeout: time.Second}); err != nil {
		t.Fatalf("sysname failed: %v", err)
	}
	if ch.PromptFingerprint() != "<NEW-SW>" {
		t.Fatalf("expected recalibrated fingerprint <NEW-SW>, got %q", ch.PromptFingerprint())
	}
	ex, err := ch.SendCommand(ctx, "display version", SendOptions{TotalTimeout: time.Second})
	if err != nil || !ex.Result.Success {
		t.Fatalf("display version after sysname failed: ex=%+v err=%v", ex, err)
	}
}
