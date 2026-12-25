package executor

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/matcher"
)

func TestCLIChannel_CurrentViewPersistsAcrossCommands(t *testing.T) {
	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"display version\r\nVRP\r\n<SW1>",
			"system-view\r\n[SW1]",
			"interface GigabitEthernet0/0/1\r\n[SW1-GigabitEthernet0/0/1]",
			"display this\r\n#\r\n[SW1-GigabitEthernet0/0/1]",
		},
	}
	writer := &writeBuffer{}
	tr := connutil.NewStreamTransport(&mockDeviceConnection{reader: reader, writer: writer}, 1024)
	ch := NewCLIChannel(CLIChannelConfig{
		Transport: tr,
		Matcher:   matcher.NewStreamMatcher(),
		Vendor:    "huawei",
	})
	defer ch.Close()

	ctx := context.Background()
	if err := ch.Open(ctx, OpenConfig{Timeout: time.Second}); err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	if ch.CurrentView() != matcher.ViewUser {
		t.Fatalf("expected initial view=user, got %s", ch.CurrentView())
	}

	if _, err := ch.SendCommand(ctx, "display version", SendOptions{TotalTimeout: time.Second}); err != nil {
		t.Fatalf("display version failed: %v", err)
	}
	if ch.CurrentView() != matcher.ViewUser {
		t.Fatalf("expected view=user after display version, got %s", ch.CurrentView())
	}

	if _, err := ch.SendCommand(ctx, "system-view", SendOptions{TotalTimeout: time.Second}); err != nil {
		t.Fatalf("system-view failed: %v", err)
	}
	if ch.CurrentView() != matcher.ViewSystem {
		t.Fatalf("expected view=system after system-view, got %s", ch.CurrentView())
	}

	if _, err := ch.SendCommand(ctx, "interface GigabitEthernet0/0/1", SendOptions{TotalTimeout: time.Second}); err != nil {
		t.Fatalf("interface failed: %v", err)
	}
	if ch.CurrentView() != matcher.ViewInterface {
		t.Fatalf("expected view=interface, got %s", ch.CurrentView())
	}

	ex, err := ch.SendCommand(ctx, "display this", SendOptions{TotalTimeout: time.Second})
	if err != nil {
		t.Fatalf("display this failed: %v", err)
	}
	if ch.CurrentView() != matcher.ViewInterface {
		t.Fatalf("expected view=interface persisted, got %s", ch.CurrentView())
	}
	if !strings.Contains(ex.Result.NormalizedText, "#") {
		t.Fatalf("expected '#' config separator to remain in output, got %q", ex.Result.NormalizedText)
	}
}

func TestRunner_CacheKeyIsViewScoped(t *testing.T) {
	ch := NewCLIChannel(CLIChannelConfig{Vendor: "huawei"})
	r := NewRunner(RunnerConfig{Channel: ch})

	ch.SetCurrentView(matcher.ViewInterface)
	keyInterface := r.currentCacheKey("display this")

	ch.SetCurrentView(matcher.ViewRouting)
	keyRouting := r.currentCacheKey("display this")

	if keyInterface == keyRouting {
		t.Fatalf("不同视图的缓存键必须不同，实际都是 %q", keyInterface)
	}

	cache := DefaultCommandCache()
	cache.Put(keyInterface, &CommandResult{Command: "display this"})
	if _, found := cache.Get(keyRouting); found {
		t.Fatal("跨视图不应命中同一命令的缓存")
	}
	if _, found := cache.Get(keyInterface); !found {
		t.Fatal("同视图同命令应命中缓存")
	}
}

func TestRunner_CommandCache_ReadHitAndWriteInvalidation(t *testing.T) {
	if !IsReadOnlyCommand("display version") || !IsReadOnlyCommand("show ip int brief") {
		t.Fatal("只读查询命令应被判定为可缓存")
	}
	if IsReadOnlyCommand("quit") || IsReadOnlyCommand("system-view") || IsReadOnlyCommand("display version > flash:/v.txt") {
		t.Fatal("写/视图切换/重定向命令绝不应被判定为可缓存")
	}

	st := *config.GetGlobalSettings()
	oldCache := st.CommandCacheEnabled
	st.CommandCacheEnabled = true
	config.SetGlobalSettings(st)
	defer func() {
		st.CommandCacheEnabled = oldCache
		config.SetGlobalSettings(st)
	}()

	reader := &scriptReader{
		chunks: []string{
			"<SW1>",
			"\r\n<SW1>",
			"display version\r\nVersion 1\r\n<SW1>",
			"system-view\r\n[SW1]",
			"quit\r\n<SW1>",
			"display version\r\nVersion 2\r\n<SW1>",
		},
	}
	writer := &writeBuffer{}
	e := NewDeviceExecutor("10.0.0.1", 22, "admin", "pass", ExecutorOptions{Vendor: "huawei"})
	e.conn = &mockDeviceConnection{reader: reader, writer: writer}
	defer e.Close()

	rep, err := e.ExecutePlaybookWithReport(context.Background(), []string{
		"display version",
		"system-view",
		"quit",
		"display version",
	}, 2*time.Second, nil)
	if err != nil {
		t.Fatalf("执行失败: %v", err)
	}
	if len(rep.Results) != 4 {
		t.Fatalf("应有 4 条结果，实际 %d", len(rep.Results))
	}
	if rep.Results[3].Cached {
		t.Fatalf("经过 system-view/quit 后缓存应已失效，不应命中缓存: %+v", rep.Results[3])
	}
	if !strings.Contains(rep.Results[3].NormalizedText, "Version 2") {
		t.Fatalf("应读取到最新回显 Version 2，实际: %q", rep.Results[3].NormalizedText)
	}
	if strings.Count(writer.String(), "display version\n") != 2 {
		t.Fatalf("display version 应物理下发 2 次，实际写入: %q", writer.String())
	}
}
