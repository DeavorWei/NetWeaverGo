package icmp

import (
	"context"
	"testing"
	"time"

	"golang.org/x/net/icmp"
)

func TestTracertEngine_RunRound_CancelledContextReturnsImmediately(t *testing.T) {
	tests := []struct {
		name    string
		maxHops int
	}{
		{name: "single_hop", maxHops: 1},
		{name: "default_hops", maxHops: 30},
		{name: "many_hops", maxHops: 64},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			engine := NewTracertEngine(TracertConfig{
				MaxHops: tt.maxHops,
				Timeout: 1500,
			})
			progress := NewTracertProgress("127.0.0.1", tt.maxHops)

			ctx, cancel := context.WithCancel(context.Background())
			cancel()

			done := make(chan struct{})
			go func() {
				defer close(done)
				engine.runRound(ctx, "127.0.0.1", progress, TracertRunOptions{})
			}()

			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatalf("runRound deadlocked or blocked with cancelled context (maxHops=%d)", tt.maxHops)
			}

			if len(progress.Hops) != tt.maxHops {
				t.Fatalf("expected %d hops, got %d", tt.maxHops, len(progress.Hops))
			}
			for i, hop := range progress.Hops {
				if hop.TTL != i+1 {
					t.Errorf("hop[%d].TTL = %d, want %d", i, hop.TTL, i+1)
				}
				if hop.Status != "cancelled" {
					t.Errorf("hop[%d].Status = %q, want %q", i, hop.Status, "cancelled")
				}
			}
		})
	}
}

func TestTracertEngine_RunRoundPublic_CancelledContextReturnsImmediately(t *testing.T) {
	const maxHops = 30
	engine := NewTracertEngine(TracertConfig{
		MaxHops: maxHops,
		Timeout: 1500,
	})
	// 标记 socket 组已初始化，验证公共 RunRound 入口在已取消 ctx 下立即返回且不死锁
	engine.socketsMu.Lock()
	engine.sockets = make([]*icmp.PacketConn, maxHops)
	engine.socketsMu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	resultCh := make(chan *TracertProgress, 1)
	go func() {
		resultCh <- engine.RunRound(ctx, "127.0.0.1", "127.0.0.1", TracertRunOptions{})
	}()

	var progress *TracertProgress
	select {
	case progress = <-resultCh:
	case <-time.After(2 * time.Second):
		t.Fatal("RunRound deadlocked or blocked with cancelled context")
	}

	if progress == nil {
		t.Fatal("expected non-nil progress")
	}
	if len(progress.Hops) != maxHops {
		t.Fatalf("expected %d hops, got %d", maxHops, len(progress.Hops))
	}
	for i, hop := range progress.Hops {
		if hop.Status != "cancelled" {
			t.Errorf("hop[%d].Status = %q, want %q", i, hop.Status, "cancelled")
		}
	}
}
