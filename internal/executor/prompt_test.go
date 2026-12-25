package executor

import (
	"os"
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/matcher"
)

func TestPrompt_LinuxAndCustomProfile(t *testing.T) {
	m := matcher.NewStreamMatcher()
	promptSuffixes := []string{"$", "#", ">"}
	promptPatterns := []string{`[\w\-]+@[\w\-]+:[~/\w\-]*\$\s*$`}
	pagerPatterns := []string{"--More--"}

	m.ConfigureFromProfile(promptSuffixes, promptPatterns, pagerPatterns)

	linuxPrompt := "user@ubuntu-server:~$ "
	if !m.IsPrompt(linuxPrompt) {
		t.Fatalf("期望命中注入正则提示符: %s", linuxPrompt)
	}
	if !m.IsPromptStrict("user@ubuntu-server:~$") {
		t.Fatalf("期望严格命中注入正则提示符: user@ubuntu-server:~$")
	}

	rec := matcher.NewPromptRecognizer(m, "linux")
	matched, prompt := rec.Match("user@ubuntu-server:~$", false)
	if !matched {
		t.Fatal("期望 PromptRecognizer 识别 Linux 提示符")
	}
	if prompt != "user@ubuntu-server:~$" {
		t.Errorf("期望提取提示符 'user@ubuntu-server:~$'，实际得到 %s", prompt)
	}
}

func TestPrompt_H3CAndHuaweiAngleBrackets(t *testing.T) {
	m := matcher.NewStreamMatcher()
	m.ConfigureFromProfile([]string{">", "]", "#"}, nil, []string{"---- More ----"})

	if !m.IsPromptStrict("<HUAWEI>") {
		t.Errorf("期望严格识别华为尖括号提示符")
	}
	if !m.IsPromptStrict("[H3C-GigabitEthernet0/0/1]") {
		t.Errorf("期望严格识别方括号系统视图提示符")
	}
}

func TestPrompt_LinuxTestdataNoFalsePagination(t *testing.T) {
	data, err := os.ReadFile("../../testdata/executor/linux_echo.txt")
	if err != nil {
		t.Fatalf("读取 linux_echo.txt 失败: %v", err)
	}

	m := matcher.NewStreamMatcher()
	linuxProfile := config.GetDeviceProfile("linux")
	if linuxProfile == nil {
		t.Fatalf("未找到 linux 画像配置")
	}
	m.ConfigureFromProfile(
		linuxProfile.Prompt.Suffixes,
		linuxProfile.Prompt.Patterns,
		linuxProfile.Pager.Patterns,
	)

	lines := strings.Split(string(data), "\n")
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if m.IsPaginationPrompt(trimmed) {
			t.Fatalf("行 %d: %q 包含冒号，被错误识别为分页符！", i+1, trimmed)
		}
	}
}

func TestPrompt_HuaweiTestdataConfirm(t *testing.T) {
	data, err := os.ReadFile("../../testdata/executor/huawei_confirm.txt")
	if err != nil {
		t.Fatalf("读取 huawei_confirm.txt 失败: %v", err)
	}

	m := matcher.NewStreamMatcher()
	m.SetConfirmPatterns(matcher.DefaultConfirmPatterns)

	lines := strings.Split(string(data), "\n")
	var lastLine string
	for i := len(lines) - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		if t != "" {
			lastLine = t
			break
		}
	}

	matched, prompt := m.CheckConfirmPrompt(lastLine)
	if !matched {
		t.Fatalf("期望华为确认行被识别，实际未识别: %s", lastLine)
	}
	if prompt == "" {
		t.Errorf("期望识别到提示符文本")
	}
}

func TestPromptStrict_RejectsPureSymbols(t *testing.T) {
	m := matcher.NewStreamMatcher()
	for _, line := range []string{"###", "--->", "====#", "[---]", "<--->"} {
		if m.IsPromptStrict(line) {
			t.Errorf("纯符号行 %q 不应被 IsPromptStrict 识别为提示符", line)
		}
	}
}
